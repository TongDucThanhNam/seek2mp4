'use strict';

// Redirects pixel reads of seek2mp4-managed <video> elements in Canvas 2D,
// WebGL 1/2, WebGPU, and createImageBitmap() to the active WebCodecs VideoFrame,
// and tracks JS-created / detached <video> elements so they can be driven even
// when never attached to the DOM.
//
// Opt-out: SEEK2MP4_VIDEO_SOURCE_REDIRECT=0.

const STATE_KEY = '__seek2mp4VideoRedirectState';

function isVideoSourceRedirectEnabled() {
  if (typeof process !== 'undefined' && process.env && process.env.SEEK2MP4_VIDEO_SOURCE_REDIRECT === '0') {
    return false;
  }
  return true;
}

function getWindowState(win) {
  if (!win) return null;
  return win[STATE_KEY] || null;
}

function installVideoSourceRedirect(win, opts = {}) {
  if (!win || !isVideoSourceRedirectEnabled()) return null;
  if (win[STATE_KEY]) return win[STATE_KEY];

  const sourceMap = new WeakMap();
  const trackedSet = new WeakSet();
  const trackedRefs = new Set();
  const useWeakRef = typeof WeakRef === 'function';
  let canvasContextUsed = false;
  let videoPixelReadSeen = false;

  const isVideoEl = (v) => Boolean(
    v && (
      (typeof win.HTMLVideoElement === 'function' && v instanceof win.HTMLVideoElement)
      || (typeof v === 'object' && v.nodeType === 1 && v.tagName === 'VIDEO')
    )
  );

  const state = {
    managedCount: 0,
    trackedVersion: 0,
    registerVideoSource: null,
    unregisterVideoSource: null,
    resolveVideoFrame: null,
    trackVideo: null,
    getTrackedVideos: null,
    // Set by media-seek.cjs: told when a <video> gets another file.
    onSourceChange: null,
    // <video> -> the time the page's code sent it to, since the seek of the current frame began.
    askedTimes: new WeakMap(),
    hasManaged: () => state.managedCount > 0,
    getTrackedVersion: () => state.trackedVersion,
    markCanvasContextUsed: () => { canvasContextUsed = true; },
    markVideoPixelReadSeen: () => { videoPixelReadSeen = true; },
    hasCanvasOrPixelRead: () => {
      if (canvasContextUsed || videoPixelReadSeen) return true;
      try {
        const doc = win.document;
        if (doc && typeof doc.querySelector === 'function') {
          return Boolean(doc.querySelector('canvas:not([data-seek2mp4-video-overlay="1"])'));
        }
      } catch {}
      return false;
    }
  };

  const trackVideo = (el) => {
    if (!isVideoEl(el)) return;
    if (!trackedSet.has(el)) {
      trackedSet.add(el);
      trackedRefs.add(useWeakRef ? new WeakRef(el) : el);
      state.trackedVersion++;
    }
  };

  const getTrackedVideos = () => {
    const out = [];
    for (const ref of trackedRefs) {
      const el = useWeakRef ? ref.deref() : ref;
      if (!el) {
        trackedRefs.delete(ref);
      } else {
        out.push(el);
      }
    }
    return out;
  };

  const registerVideoSource = (videoEl, getFrame) => {
    if (!videoEl || typeof getFrame !== 'function') return;
    const had = sourceMap.has(videoEl);
    sourceMap.set(videoEl, getFrame);
    if (!had) state.managedCount++;
  };

  const unregisterVideoSource = (videoEl) => {
    if (!videoEl) return;
    if (sourceMap.delete(videoEl)) {
      state.managedCount = Math.max(0, state.managedCount - 1);
    }
  };

  const resolveVideoFrame = (src) => {
    if (state.managedCount === 0 || !src || typeof src !== 'object') return null;
    const getter = sourceMap.get(src);
    if (!getter) return null;
    const vf = getter();
    if (!vf || (typeof vf.codedWidth === 'number' && vf.codedWidth === 0)) return null;
    return vf;
  };

  state.registerVideoSource = registerVideoSource;
  state.unregisterVideoSource = unregisterVideoSource;
  state.resolveVideoFrame = resolveVideoFrame;
  state.trackVideo = trackVideo;
  state.getTrackedVideos = getTrackedVideos;

  // --- Patch 1: Track JS-created / detached <video> elements ---
  const DocProto = win.Document && win.Document.prototype;
  if (DocProto) {
    if (typeof DocProto.createElement === 'function') {
      const origCE = DocProto.createElement;
      DocProto.createElement = function createElement(tag) {
        const el = origCE.apply(this, arguments);
        if (typeof tag === 'string' && tag.length === 5 && (tag === 'video' || tag.toLowerCase() === 'video')) {
          trackVideo(el);
        }
        return el;
      };
    }
    if (typeof DocProto.createElementNS === 'function') {
      const origCENS = DocProto.createElementNS;
      DocProto.createElementNS = function createElementNS(ns, tag) {
        const el = origCENS.apply(this, arguments);
        if (typeof tag === 'string' && tag.length === 5 && (tag === 'video' || tag.toLowerCase() === 'video')) {
          trackVideo(el);
        }
        return el;
      };
    }
  }

  const MediaProto = win.HTMLMediaElement && win.HTMLMediaElement.prototype;
  if (MediaProto) {
    for (const m of ['play', 'load']) {
      if (typeof MediaProto[m] === 'function') {
        const origM = MediaProto[m];
        MediaProto[m] = function () {
          if (isVideoEl(this)) {
            trackVideo(this);
            if (m === 'load') {
              state.trackedVersion++;
              if (state.onSourceChange) state.onSourceChange(this);
            }
          }
          return origM.apply(this, arguments);
        };
      }
    }
    const srcDesc = Object.getOwnPropertyDescriptor(MediaProto, 'src');
    if (srcDesc && typeof srcDesc.set === 'function' && srcDesc.configurable) {
      const origSet = srcDesc.set;
      Object.defineProperty(MediaProto, 'src', {
        configurable: true,
        enumerable: srcDesc.enumerable,
        get: srcDesc.get,
        set(val) {
          origSet.call(this, val);
          if (isVideoEl(this)) {
            trackVideo(this);
            state.trackedVersion++;
            if (state.onSourceChange) state.onSourceChange(this);
            state.askedTimes.delete(this); // that was in the file before
          }
        }
      });
    }
    const timeDesc = Object.getOwnPropertyDescriptor(MediaProto, 'currentTime');
    if (timeDesc && typeof timeDesc.set === 'function' && timeDesc.configurable) {
      Object.defineProperty(MediaProto, 'currentTime', {
        configurable: true,
        enumerable: timeDesc.enumerable,
        get: timeDesc.get,
        set(val) {
          timeDesc.set.call(this, val);
          if (isVideoEl(this)) state.askedTimes.set(this, Number(val) || 0);
        }
      });
    }
  }

  // --- Patch 2: createImageBitmap (async: shallow-clone VideoFrame, close clone on settle) ---
  if (typeof win.createImageBitmap === 'function') {
    const origCIB = win.createImageBitmap;
    win.createImageBitmap = function createImageBitmap(source) {
      if (isVideoEl(source)) videoPixelReadSeen = true;
      if (state.managedCount > 0 && arguments.length >= 1) {
        const vf = resolveVideoFrame(source);
        if (vf) {
          let cloned = null;
          try {
            cloned = typeof vf.clone === 'function' ? vf.clone() : vf;
          } catch {
            return origCIB.apply(this, arguments);
          }
          const args = Array.prototype.slice.call(arguments);
          args[0] = cloned;
          const closeClone = () => {
            if (cloned && cloned !== vf) {
              try { cloned.close(); } catch {}
            }
          };
          try {
            const p = origCIB.apply(this, args);
            if (p && typeof p.then === 'function') {
              return p.then(
                (bmp) => { closeClone(); return bmp; },
                (err) => { closeClone(); throw err; }
              );
            }
            closeClone();
            return p;
          } catch (err) {
            closeClone();
            throw err;
          }
        }
      }
      return origCIB.apply(this, arguments);
    };
  }

  // --- Patch 3: WebGL 1 & WebGL 2 texture uploads ---
  const patchWebglTex = (Ctor, specs) => {
    if (!Ctor || !Ctor.prototype) return;
    const proto = Ctor.prototype;
    for (const [method, lenA, lenB] of specs) {
      if (typeof proto[method] !== 'function') continue;
      const orig = proto[method];
      proto[method] = function () {
        if (state.managedCount > 0) {
          const len = arguments.length;
          if (len === lenA || len === lenB) {
            const srcIdx = len - 1;
            const vf = resolveVideoFrame(arguments[srcIdx]);
            if (vf) {
              const args = Array.prototype.slice.call(arguments);
              args[srcIdx] = vf;
              return orig.apply(this, args);
            }
          }
        }
        return orig.apply(this, arguments);
      };
    }
  };
  patchWebglTex(win.WebGLRenderingContext, [
    ['texImage2D', 6, 9],
    ['texSubImage2D', 7, 9]
  ]);
  patchWebglTex(win.WebGL2RenderingContext, [
    ['texImage2D', 6, 9],
    ['texSubImage2D', 7, 9],
    ['texImage3D', 10, -1],
    ['texSubImage3D', 11, -1]
  ]);

  // --- Patch 4: WebGPU external image / external texture ---
  if (win.GPUQueue && win.GPUQueue.prototype && typeof win.GPUQueue.prototype.copyExternalImageToTexture === 'function') {
    const origCopy = win.GPUQueue.prototype.copyExternalImageToTexture;
    win.GPUQueue.prototype.copyExternalImageToTexture = function copyExternalImageToTexture(source, destination, copySize) {
      if (state.managedCount > 0 && source && typeof source === 'object') {
        const vf = resolveVideoFrame(source.source);
        if (vf) {
          return origCopy.call(this, { ...source, source: vf }, destination, copySize);
        }
      }
      return origCopy.apply(this, arguments);
    };
  }
  if (win.GPUDevice && win.GPUDevice.prototype && typeof win.GPUDevice.prototype.importExternalTexture === 'function') {
    const origImport = win.GPUDevice.prototype.importExternalTexture;
    win.GPUDevice.prototype.importExternalTexture = function importExternalTexture(descriptor) {
      if (state.managedCount > 0 && descriptor && typeof descriptor === 'object') {
        const vf = resolveVideoFrame(descriptor.source);
        if (vf) {
          return origImport.call(this, { ...descriptor, source: vf });
        }
      }
      return origImport.apply(this, arguments);
    };
  }

  // --- Patch 5: Standalone Canvas 2D patch (when caller does not fold into its own wrapper) ---
  if (!opts.deferCanvas2dPatch) {
    for (const Ctor of [win.CanvasRenderingContext2D, win.OffscreenCanvasRenderingContext2D]) {
      if (!Ctor || !Ctor.prototype) continue;
      const proto = Ctor.prototype;
      if (typeof proto.drawImage === 'function') {
        const origDraw = proto.drawImage;
        proto.drawImage = function drawImage(source) {
          if (state.managedCount > 0 && arguments.length >= 3) {
            const vf = resolveVideoFrame(source);
            if (vf) {
              const args = Array.prototype.slice.call(arguments);
              args[0] = vf;
              return origDraw.apply(this, args);
            }
          }
          return origDraw.apply(this, arguments);
        };
      }
      if (typeof proto.createPattern === 'function') {
        const origPat = proto.createPattern;
        proto.createPattern = function createPattern(source, repetition) {
          if (state.managedCount > 0 && arguments.length >= 2) {
            const vf = resolveVideoFrame(source);
            if (vf) {
              return origPat.call(this, vf, repetition);
            }
          }
          return origPat.apply(this, arguments);
        };
      }
    }
  }

  Object.defineProperty(win, STATE_KEY, {
    value: state,
    configurable: true,
    enumerable: false,
    writable: false
  });
  return state;
}

module.exports = {
  isVideoSourceRedirectEnabled,
  installVideoSourceRedirect,
  getWindowState
};
