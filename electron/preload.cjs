'use strict';
const hasElectron = typeof process !== 'undefined' && Boolean(process.versions && process.versions.electron);
const ipcRenderer = hasElectron ? require('electron').ipcRenderer : null;
const mediaSeek = hasElectron ? require('./media-seek.cjs') : null;

let curSegGen = 0;
let segSdftUsed = false;
let segTextNotified = false;

// Install WebGL and Canvas 2D hooks BEFORE virtual-time.cjs patches CanvasRenderingContext2D.prototype,
// so virtual-time.disable() restores to our wrappers instead of wiping them out on window.seek pages,
// and virtual-time fast-forward no-op skips do not trigger false SDFT/canvas-to-canvas signals.
if (typeof window !== 'undefined' && ipcRenderer) {
  const sdftGate = require('./sdft-gate.cjs');
  let webglNotified = false;
  let canvasToCanvasNotified = false;
  let lastFontStr = null;
  let lastFontPx = null;
  const isInternalOverlayCanvas = (el) => Boolean(
    el && typeof el.getAttribute === 'function' && el.getAttribute('data-seek2mp4-video-overlay') === '1'
  );
  const isCanvasSource = (src) => Boolean(
    src && (
      (typeof window.HTMLCanvasElement === 'function' && src instanceof window.HTMLCanvasElement)
      || (typeof window.OffscreenCanvas === 'function' && src instanceof window.OffscreenCanvas)
    )
  );
  const noteCanvasToCanvas = (ctx, src) => {
    if (canvasToCanvasNotified || !isCanvasSource(src)) return;
    if (isInternalOverlayCanvas(ctx && ctx.canvas) || isInternalOverlayCanvas(src)) return;
    canvasToCanvasNotified = true;
    try { ipcRenderer.send('seek2mp4-canvas-to-canvas'); } catch {}
  };
  const noteCanvasTextDraw = (ctx) => {
    if (isInternalOverlayCanvas(ctx && ctx.canvas)) return;
    if (!segTextNotified) {
      segTextNotified = true;
      try { ipcRenderer.send('seek2mp4-canvas-text'); } catch {}
    }
    if (segSdftUsed) return;
    let isSdft = true;
    try {
      const fontStr = ctx.font;
      if (fontStr !== lastFontStr) {
        lastFontStr = fontStr;
        lastFontPx = sdftGate.parseFontSizePx(fontStr);
      }
      if (lastFontPx !== null && typeof ctx.getTransform === 'function') {
        const scale = sdftGate.getMatrixMaxScale(ctx.getTransform());
        const dpr = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
        if (scale !== null) {
          isSdft = (lastFontPx * scale * dpr) > sdftGate.SDFT_DEVICE_FONT_PX_THRESHOLD;
        }
      }
    } catch {
      isSdft = true;
    }
    if (isSdft) {
      segSdftUsed = true;
      try { ipcRenderer.send('seek2mp4-sdft-text', { segGen: curSegGen }); } catch {}
    }
  };
  const videoRedirect = require('./video-source-redirect.cjs').installVideoSourceRedirect(window, {
    deferCanvas2dPatch: true
  });
  // Chromium blanks a canvas whose context it loses (GPU process crash, driver reset, more than 16
  // WebGL contexts) and the page keeps running, so the video would be wrong without an error. A
  // context the page gives up itself (three.js does on dispose) is not a loss.
  const watchedCanvases = new WeakSet();
  const givenUp = new WeakSet();
  let webglCanvases = 0;
  const watchContextLoss = (canvas, isWebgl) => {
    if (watchedCanvases.has(canvas) || typeof canvas.addEventListener !== 'function') return;
    watchedCanvases.add(canvas);
    if (isWebgl) webglCanvases++;
    canvas.addEventListener(isWebgl ? 'webglcontextlost' : 'contextlost', () => {
      if (givenUp.has(canvas)) return;
      // Over the limit Chromium drops the oldest context; one that is not in the page may be a leftover probe.
      const tooMany = isWebgl && webglCanvases > 16;
      if (tooMany && !canvas.isConnected) return;
      // A 2D canvas beyond Chromium's size limits reports a loss too; it never had any content.
      if (!isWebgl && (canvas.width > 65535 || canvas.height > 65535 || canvas.width * canvas.height > 16384 * 16384)) return;
      try { ipcRenderer.send('seek2mp4-context-lost', { webgl: isWebgl, tooMany, loadId: pageLoadId }); } catch {}
    });
  };
  for (const Ctor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!Ctor || !Ctor.prototype) continue;
    const orig = Ctor.prototype.getExtension;
    Ctor.prototype.getExtension = function (name) {
      const ext = orig.apply(this, arguments);
      if (ext && typeof ext.loseContext === 'function' && !Object.prototype.hasOwnProperty.call(ext, 'loseContext')) {
        const { canvas } = this;
        const lose = ext.loseContext;
        ext.loseContext = function () { givenUp.add(canvas); return lose.call(ext); };
      }
      return ext;
    };
  }
  const dropPowerPreference = typeof process !== 'undefined' && process.env.SEEK2MP4_ARC_NVIDIA === '1';
  const watchWebgl = (Ctor) => {
    if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getContext !== 'function') return;
    const orig = Ctor.prototype.getContext;
    Ctor.prototype.getContext = function (type, attrs) {
      // NVIDIA zero-copy: with ANGLE on Vulkan the driver gives a 'high-performance' canvas no context. One GPU draws
      // everything there, so the preference changes nothing else.
      const res = dropPowerPreference && attrs && attrs.powerPreference === 'high-performance'
        ? orig.call(this, type, { ...attrs, powerPreference: 'default' })
        : orig.apply(this, arguments);
      if (res) {
        if (type !== 'bitmaprenderer' && type !== 'webgpu') watchContextLoss(this, type !== '2d');
        if (videoRedirect && !isInternalOverlayCanvas(this)) {
          videoRedirect.markCanvasContextUsed();
        }
        if (!webglNotified && (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl')) {
          webglNotified = true;
          try { ipcRenderer.send('seek2mp4-webgl-used'); } catch {}
        }
      }
      return res;
    };
  };
  const watchCanvas2dProto = (Ctor) => {
    if (!Ctor || !Ctor.prototype) return;
    const proto = Ctor.prototype;
    if (typeof proto.drawImage === 'function') {
      const orig = proto.drawImage;
      proto.drawImage = function (source) {
        if (videoRedirect && videoRedirect.managedCount > 0 && arguments.length >= 3) {
          const vf = videoRedirect.resolveVideoFrame(source);
          if (vf) {
            const args = Array.prototype.slice.call(arguments);
            args[0] = vf;
            return orig.apply(this, args);
          }
        }
        noteCanvasToCanvas(this, source);
        return orig.apply(this, arguments);
      };
    }
    if (typeof proto.createPattern === 'function') {
      const orig = proto.createPattern;
      proto.createPattern = function (source, repetition) {
        if (videoRedirect && videoRedirect.managedCount > 0 && arguments.length >= 2) {
          const vf = videoRedirect.resolveVideoFrame(source);
          if (vf) {
            return orig.call(this, vf, repetition);
          }
        }
        noteCanvasToCanvas(this, source);
        return orig.apply(this, arguments);
      };
    }
    for (const method of ['fillText', 'strokeText']) {
      if (typeof proto[method] === 'function') {
        const orig = proto[method];
        proto[method] = function () {
          noteCanvasTextDraw(this);
          return orig.apply(this, arguments);
        };
      }
    }
  };
  watchWebgl(window.HTMLCanvasElement);
  watchWebgl(window.OffscreenCanvas);
  watchCanvas2dProto(window.CanvasRenderingContext2D);
  watchCanvas2dProto(window.OffscreenCanvasRenderingContext2D);
}

// Track transferControlToOffscreen() so pipelined async seeks wait for GPU capture/ack
// before invoking the next worker frame (a worker OffscreenCanvas submits its SurfaceLayer
// directly to Viz, independently of main-thread BeginMainFrame Commit).
let pageTransferredOffscreen = false;
if (typeof window !== 'undefined' && window.HTMLCanvasElement && window.HTMLCanvasElement.prototype
  && typeof window.HTMLCanvasElement.prototype.transferControlToOffscreen === 'function') {
  const origTCO = window.HTMLCanvasElement.prototype.transferControlToOffscreen;
  window.HTMLCanvasElement.prototype.transferControlToOffscreen = function transferControlToOffscreen() {
    const off = origTCO.apply(this, arguments);
    pageTransferredOffscreen = true;
    return off;
  };
}

// Hide internal #__mk / #__mk2 view-transition pseudo animations from document.getAnimations()
// so pages and drivers never observe or mutate seek2mp4 marker animations during View Transitions.
if (typeof window !== 'undefined' && window.Document && window.Document.prototype
  && typeof window.Document.prototype.getAnimations === 'function') {
  const origGetAnimations = window.Document.prototype.getAnimations;
  window.Document.prototype.getAnimations = function getAnimations() {
    const list = origGetAnimations.apply(this, arguments);
    if (!Array.isArray(list) || list.length === 0) return list;
    let hasInternal = false;
    for (let i = 0; i < list.length; i++) {
      const pe = list[i] && list[i].effect && list[i].effect.pseudoElement;
      if (typeof pe === 'string' && pe.includes('__seek2mp4_mk')) {
        hasInternal = true;
        break;
      }
    }
    if (!hasInternal) return list;
    return list.filter((a) => {
      const pe = a && a.effect && a.effect.pseudoElement;
      return !(typeof pe === 'string' && pe.includes('__seek2mp4_mk'));
    });
  };
}

const idleFastPath = (hasElectron && typeof window !== 'undefined')
  ? require('./idle-fast-path.cjs').installIdleFastPath(window, { ipcRenderer })
  : null;

const vtMod = (hasElectron && typeof window !== 'undefined') ? require('./virtual-time.cjs') : null;
const vtInst = vtMod ? vtMod.install(window) : null;
const nativeRAF = vtInst ? vtInst.natives.raf : ((cb) => requestAnimationFrame(cb));
const nativePerfNow = vtInst ? vtInst.natives.perfNow : (() => performance.now());
const nativeSetInterval = vtInst ? vtInst.natives.setInterval : ((fn, ms) => setInterval(fn, ms));
const nativeSetTimeout = vtInst ? vtInst.natives.setTimeout : ((fn, ms) => setTimeout(fn, ms));
const nativeClearInterval = vtInst ? vtInst.natives.clearInterval : ((id) => clearInterval(id));
const nativeMessageChannel = (vtInst && vtInst.natives && vtInst.natives.MessageChannel)
  ? vtInst.natives.MessageChannel
  : (typeof MessageChannel === 'function' ? MessageChannel : null);

// Production run-ahead & rewind state controller (pure & exported for unit testing).
// Enforces: 0 <= inFlight <= effectiveInFlight <= maxInFlight, epoch monotonicity,
// and lockstep fallback on repeated same-frame rewinds.
const MAX_IN_FLIGHT_CAP = 8;
// 3, not 5: dom-motion sub=8 (2 s, 1 worker) busiest time ~2.75 s -> ~1.6 s; motion-reel
// at preset P1 with 2 workers is ~3% slower (2.86 vs 2.76 s). Bytes do not depend on depth.
const DEFAULT_MAX_IN_FLIGHT = 3;
const CLEAN_ACKS_PER_RECOVERY = 64;

function createRunAheadController(opts = {}) {
  const maxInFlight = Math.max(1, Math.min(MAX_IN_FLIGHT_CAP, Number(opts.maxInFlight) || DEFAULT_MAX_IN_FLIGHT));
  let epoch = (Number(opts.initialEpoch) || 0) & 0xf;
  const lockstepFirstFrame = Boolean(opts.lockstepFirstFrame);
  let firstFrameAcked = !lockstepFirstFrame;
  let awaitingPaint = false;
  let lastSentId = 0;
  let rewinds = 0;
  let sameFrameRewinds = 0;
  let lastRewindId = -1;
  let adaptiveCap = maxInFlight;
  let cleanAcksSinceRewind = 0;
  const inFlight = [];

  const effectiveInFlight = () => ((sameFrameRewinds >= 2 || !firstFrameAcked) ? 1 : adaptiveCap);

  const assertBoundedFlight = () => {
    const cap = effectiveInFlight();
    if (inFlight.length < 0 || inFlight.length > maxInFlight || (sameFrameRewinds >= 2 && inFlight.length > cap)) {
      throw new Error(`seek2mp4 run-ahead bound violated: inFlight=${inFlight.length}, effectiveCap=${cap}, max=${maxInFlight}`);
    }
  };

  const canEarlyUnblock = (ctx = {}) => Boolean(
    effectiveInFlight() > 1
    && sameFrameRewinds === 0
    && !ctx.isBarrier
  );

  // Inside requestAnimationFrame (one call per Chromium BeginMainFrame), Blink will not
  // coalesce distinct seeks into the same frame, so we can overlap Blink layout/paint
  // with GPU raster/CopyOutput/accumulation without draining the pipeline every subframe.
  const canPipelineRaf = () => effectiveInFlight() > 1 && sameFrameRewinds === 0;

  const canPump = (ctx = {}) => {
    const needPaintWait = ctx.inRaf ? !canPipelineRaf() : true;
    return (
      !ctx.busy
      && (!needPaintWait || !awaitingPaint)
      && inFlight.length < effectiveInFlight()
      && Boolean(ctx.canPaint)
    );
  };

  const onSent = (item, trackInFlight = true) => {
    if (trackInFlight) {
      if (inFlight.length >= effectiveInFlight()) {
        throw new Error(`seek2mp4 run-ahead overflow on send: inFlight=${inFlight.length}, cap=${effectiveInFlight()}`);
      }
      inFlight.push(item);
    }
    lastSentId = item.id;
    awaitingPaint = true;
    assertBoundedFlight();
  };

  const onCaptured = (msg) => {
    if (!msg || msg.epoch !== epoch) return false;
    if (msg.id === lastSentId && awaitingPaint) {
      awaitingPaint = false;
      return true;
    }
    return false;
  };

  const onCopied = (msg) => {
    if (!msg || msg.epoch !== epoch) return false;
    if (msg.id === lastSentId) {
      awaitingPaint = false;
      return true;
    }
    return false;
  };

  const onAck = (msg) => {
    if (!msg || msg.epoch !== epoch) return { accepted: false, empty: inFlight.length === 0 };
    const pos = inFlight.findIndex((item) => item.id === msg.id);
    if (pos !== -1) inFlight.splice(pos, 1);
    if (!firstFrameAcked && msg.id >= 1) firstFrameAcked = true;
    if (msg.id === lastSentId) awaitingPaint = false;
    if (msg.id > lastRewindId) sameFrameRewinds = 0;
    if (adaptiveCap < maxInFlight) {
      cleanAcksSinceRewind++;
      if (cleanAcksSinceRewind >= CLEAN_ACKS_PER_RECOVERY) {
        adaptiveCap = Math.min(maxInFlight, adaptiveCap + 1);
        cleanAcksSinceRewind = 0;
      }
    }
    assertBoundedFlight();
    return { accepted: true, empty: inFlight.length === 0 };
  };

  const onRewind = (msg, sub) => {
    rewinds++;
    cleanAcksSinceRewind = 0;
    epoch = (Number(msg.epoch) || 0) & 0xf;
    const rewindFrame = typeof msg.rewindFrame === 'number'
      ? msg.rewindFrame
      : Math.floor((msg.rewindId - 1) / sub);
    const rewindId = typeof msg.rewindId === 'number' ? msg.rewindId : (rewindFrame * sub + 1);
    if (rewindId === lastRewindId) {
      sameFrameRewinds++;
    } else {
      lastRewindId = rewindId;
      sameFrameRewinds = 1;
    }
    // Step down run-ahead depth if rewinds recur under heavy GPU load (or unstable flags),
    // down to lockstep (1) if frames keep dropping even at depth 2.
    if (rewinds >= 2 && adaptiveCap > 2) {
      adaptiveCap--;
    } else if (rewinds >= 6 && adaptiveCap > 1) {
      adaptiveCap = 1;
    }
    inFlight.length = 0;
    awaitingPaint = false;
    lastSentId = 0;
    assertBoundedFlight();
    return { rewindFrame, rewindId, epoch, sameFrameRewinds, effectiveInFlight: effectiveInFlight() };
  };

  const clearAwaiting = () => { awaitingPaint = false; };

  return {
    get epoch() { return epoch; },
    get awaitingPaint() { return awaitingPaint; },
    get lastSentId() { return lastSentId; },
    get rewinds() { return rewinds; },
    get sameFrameRewinds() { return sameFrameRewinds; },
    get inFlight() { return inFlight; },
    effectiveInFlight,
    canEarlyUnblock,
    canPipelineRaf,
    canPump,
    onSent,
    onCaptured,
    onCopied,
    onAck,
    onRewind,
    clearAwaiting,
    assertBoundedFlight
  };
}

const runSegmentImpl = (segCfg) => new Promise((resolve, reject) => {
  if (idleFastPath) idleFastPath.stopPump();
  const times = Array.isArray(segCfg.times) ? segCfg.times : [];
  const sub = Number(segCfg.sub) || 1;
  const maxInFlight = Number(segCfg.maxInFlight) || DEFAULT_MAX_IN_FLIGHT;
  const nativeMode = Boolean(segCfg.nativeMode);
  // Shared-memory capture (shm-frames.cjs) reads frame N while this page is already working on N + 1,
  // so nothing may be drawn between N's commit and the end of that read. Chromium runs here with
  // --disable-threaded-animation and --run-all-compositor-stages-before-draw: every draw, also of a CSS
  // animation, waits for a main frame. So in this mode frames are committed only inside our
  // rAF callback, a rAF stays requested while a frame is unread, and that callback does not return
  // before the frame has been read (awaitRead). False again once the worker went back to 'paint'.
  let sharedFrames = Boolean(segCfg.sharedFrames);
  // --hold-frames: window.seek(t) returning exactly false says "nothing changed since the last call",
  // and the worker repeats its last frame. Off by default: pages return false by accident too.
  const canReuseFrame = Boolean(segCfg.canReuseFrame);
  if (times.length === 0) {
    resolve({ producerMs: 0, rewinds: 0, seekAvgMs: 0 });
    return;
  }

  if (mediaSeek) mediaSeek.segmentStarted();
  let targetCount = times.length;
  // Not 0 when the worker loaded the page again after a lost frame: the engine holds the frames before it.
  const startIdx = Math.max(0, Number(segCfg.startIdx) || 0);
  let nextIdx = startIdx;
  let ackedIdx = startIdx;
  const ctrl = createRunAheadController({
    maxInFlight,
    initialEpoch: segCfg.initialEpoch,
    lockstepFirstFrame: Boolean(segCfg.lockstepFirstFrame)
  });
  let busy = false;
  let pendingReuse = null;
  let awaitingReuseAck = false;
  let reuseId = 0; // the frame awaitingReuseAck waits for; acks of earlier frames may still arrive
  let awaitingFallbackRaf = false;
  let lastWasReuse = false;
  // After a rewind or a reset the page has already seen later times, so its "nothing changed" does not
  // refer to the frame the worker holds: draw one frame first.
  let mustPaint = true;
  const isBusy = () => busy || awaitingReuseAck || awaitingFallbackRaf || Boolean(pendingReuse);
  // When an async window.seek Promise resolves outside a rAF turn in pipelined mode,
  // let the next BeginMainFrame paint that state before mutating the DOM for idx + 1.
  let skipNextRaf = false;
  // The async window.seek call currently pending, for the stall message.
  let pendingSeek = { idx: -1, startedAt: 0 };
  let pokeCount = 0;
  let finished = false;
  let seekTotalMs = 0;
  let pokeToggle = false;
  let pumpScheduled = false;
  let rafScheduled = false;
  let watchdogTimer = null;
  let seenAsyncSeek = false;
  let postCommitPending = false;
  let turnMC = null;
  const turnQueue = [];
  const enqueueNativeMacrotask = (fn) => {
    if (!nativeMessageChannel) return false;
    if (!turnMC) {
      turnMC = new nativeMessageChannel();
      turnMC.port1.onmessage = () => {
        const next = turnQueue.shift();
        if (next) next();
      };
    }
    turnQueue.push(fn);
    turnMC.port2.postMessage(null);
    return true;
  };
  const tStart = nativePerfNow();
  let lastProgress = tStart;
  let lastAck = tStart;

  // Demand-driven requestAnimationFrame: only register a rAF callback when the pipeline
  // can actually produce a new frame (or needs one BeginMainFrame to flush an async seek).
  // Eliminates idle 480-960 Hz BeginMainFrame -> DidNotProduceFrame IPC storms while waiting for ack.
  const shouldRequestRaf = () => !finished && ((sharedFrames && ctrl.inFlight.length > 0 && !awaitingReuseAck)
    || (!isBusy() && nextIdx < targetCount
      && (skipNextRaf || ctrl.canPump({ busy: false, canPaint: true, inRaf: true }))));

  // Blocks until the worker has read every frame sent so far.
  const awaitRead = () => {
    // A repeated frame is not drawn, so there is nothing to read (and nobody would answer).
    if (!sharedFrames || ctrl.inFlight.length === 0 || awaitingReuseAck) return;
    const { id } = ctrl.inFlight[ctrl.inFlight.length - 1];
    if (!ipcRenderer.sendSync('seek2mp4-await-read', { id, epoch: ctrl.epoch })) {
      sharedFrames = false;
      return;
    }
    // The 'ack' messages are still queued behind this task; do not wait for them to go on.
    while (ctrl.inFlight.length > 0) ctrl.onAck({ id: ctrl.inFlight[0].id, epoch: ctrl.epoch });
  };

  const ensureRaf = () => {
    if (rafScheduled || !shouldRequestRaf()) return;
    rafScheduled = true;
    nativeRAF(() => {
      rafScheduled = false;
      step(false);
    });
  };

  const schedulePump = () => {
    if (finished || awaitingReuseAck || awaitingFallbackRaf || pendingReuse) return;
    // Shared-memory frames may only be committed inside a rAF callback, so they skip this shortcut.
    if (lastWasReuse && !sharedFrames && ctrl.inFlight.length === 0) {
      if (pumpScheduled) return;
      pumpScheduled = true;
      queueMicrotask(() => {
        pumpScheduled = false;
        step(true);
      });
      return;
    }
    if (sharedFrames || ctrl.canPipelineRaf()) {
      ensureRaf();
      return;
    }
    if (pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      step(true);
    });
  };

  // idx -1: no frame, so the engine ignores what is painted.
  const setMarker = (idx) => {
    let raw = idx < 0 ? 0 : ((ctrl.epoch & 0xf) << 20) | ((idx + 1) & 0xfffff);
    if (idx === testLoseFrame) { testLoseFrame = -1; raw = 0; }
    const rgb = (v) => 'rgb(' + (v & 255) + ',' + ((v >> 8) & 255) + ',' + ((v >> 16) & 255) + ')';
    window.__mk.style.background = rgb(raw);
    // The inverted copy that isFrameMarker (shm-frames.cjs) checks, 16 px to the right.
    if (sharedFrames) window.__mk.style.boxShadow = '16px 0 0 ' + rgb(~raw);
  };

  const commitPaint = (idx) => {
    mustPaint = false;
    markerHidden = false;
    if (flushCompositeTransforms) flushCompositeTransforms();
    if (keepMarkerOnTop && keepMarkerOnTop(sharedFrames)) sharedFrames = false;
    setMarker(idx);
    const id = idx + 1;
    ctrl.onSent({ id, frame: Math.floor(idx / sub), k: idx % sub }, true);
    pokeCount = 0;
    if (!nativeMode) {
      ipcRenderer.send('seek2mp4-painted-req', {
        id,
        epoch: ctrl.epoch,
        canEarlyUnblock: ctrl.canEarlyUnblock({ isBarrier: false }),
        maxInFlight: ctrl.effectiveInFlight()
      });
    }
  };

  const sendReuse = (idx) => {
    const id = idx + 1;
    ctrl.onSent({ id, frame: Math.floor(idx / sub), k: idx % sub }, true);
    awaitingReuseAck = true;
    reuseId = id;
    lastWasReuse = true;
    pokeCount = 0;
    ipcRenderer.send('seek2mp4-reuse-frame', { id, epoch: ctrl.epoch });
  };

  const isHold = (idx, val) => val === false && canReuseFrame && !mustPaint && idx > 0;

  // An async window.seek(t) may change part of the page now and the rest later, and Chromium may draw it
  // in between. The marker still names the frame before, so if that frame was not drawn yet, the half-made
  // picture would be taken for it (macOS CI: 6 of 620 renders). Without a marker it is ignored, and the
  // engine asks for the frame it misses. Shared-memory capture has read that frame by now (awaitRead).
  let markerHidden = false;
  const hideMarker = () => {
    if (sharedFrames || ctrl.inFlight.length === 0 || !hideHalfSeeks) return;
    markerHidden = true;
    setMarker(-1);
  };

  const finishSeek = (idx, fromRaf, resVal) => {
    if (isHold(idx, resVal)) {
      if (markerHidden) setMarker(idx - 1); // the page still shows that frame
      markerHidden = false;
      if (ctrl.inFlight.length === 0) {
        sendReuse(idx);
      } else {
        pendingReuse = { idx, fromRaf };
      }
      return;
    }
    lastWasReuse = false;
    if (!fromRaf && ctrl.canPipelineRaf()) skipNextRaf = true;
    commitPaint(idx);
  };

  const paintIdx = (idx, fromRaf) => {
    let a = nativePerfNow();
    let sameRafTurn = Boolean(fromRaf);
    let turnToken = null;
    if (sameRafTurn && seenAsyncSeek) {
      // Arm macrotask end-of-rAF sentinel BEFORE calling window.seek so it runs strictly AFTER
      // all microtasks of this rAF turn drain (before Blink commits), yet strictly BEFORE any
      // macrotask scheduled inside window.seek (e.g. MessageChannel / Worker / setTimeout).
      turnToken = { active: true };
      const tok = turnToken;
      if (!enqueueNativeMacrotask(() => { tok.active = false; })) {
        queueMicrotask(() => { tok.active = false; });
      }
    }
    const tSeek = times[idx];
    let res;
    if (testSlowSeek && !Array.isArray(tSeek) && Math.abs(Number(tSeek) - testSlowSeek.t) < 1e-4) {
      // SEEK2MP4_TEST_SLOW_SEEK (tests only): this frame is requested late, as on a loaded machine.
      const ms = testSlowSeek.ms;
      testSlowSeek = null;
      res = new Promise((r) => nativeSetTimeout(r, ms)).then(() => window.seek(tSeek));
    } else {
      res = window.seek(tSeek);
    }
    if (sharedFrames) {
      const waitFrom = nativePerfNow();
      awaitRead(); // before this task ends and Blink can commit what seek() changed
      a += nativePerfNow() - waitFrom; // the wait is not seek time
    }
    if (res && typeof res.then === 'function') {
      const myEpoch = ctrl.epoch;
      busy = true;
      pendingSeek = { idx, startedAt: a };
      const wasFirstAsync = !seenAsyncSeek;
      seenAsyncSeek = true;
      hideMarker();
      if (sameRafTurn && wasFirstAsync) {
        queueMicrotask(() => { sameRafTurn = false; });
      }
      res.then((val) => {
        seekTotalMs += nativePerfNow() - a;
        if (sharedFrames && !isHold(idx, val)) {
          nativeRAF(() => {
            busy = false;
            if (finished || myEpoch !== ctrl.epoch) return;
            lastWasReuse = false;
            commitPaint(idx);
            nextIdx = idx + 1;
            lastProgress = nativePerfNow();
            ensureRaf();
          });
          return;
        }
        busy = false;
        if (finished || myEpoch !== ctrl.epoch) return;
        const stillSameRaf = sameRafTurn && (!turnToken || turnToken.active);
        finishSeek(idx, stillSameRaf, val);
        nextIdx = idx + 1;
        lastProgress = nativePerfNow();
        schedulePump();
      }, (err) => {
        busy = false;
        if (!finished) failSeek(err);
      });
      return false;
    }
    if (turnToken) turnToken.active = false;
    seekTotalMs += nativePerfNow() - a;
    finishSeek(idx, fromRaf, res);
    return true;
  };

  const schedulePostCommitPump = () => {
    if (postCommitPending || finished) return;
    postCommitPending = true;
    const run = () => {
      postCommitPending = false;
      if (finished || isBusy() || skipNextRaf || !ctrl.canPipelineRaf()) return;
      if (ctrl.canPump({ busy: false, canPaint: nextIdx < targetCount, inRaf: true })) {
        try {
          const sync = paintIdx(nextIdx, false);
          if (sync) {
            nextIdx++;
            lastProgress = nativePerfNow();
            ensureRaf();
          }
        } catch (err) {
          failSeek(err);
        }
      }
    };
    if (!enqueueNativeMacrotask(run)) {
      postCommitPending = false;
      ensureRaf();
    }
  };

  // Chromium dropped a frame and the page has already stepped past it. A page on the virtual clock
  // cannot go back, so the worker loads it again and steps it to the lost frame.
  const failSeek = (err) => {
    finished = true;
    cleanup();
    if (segCfg.canReplay && err && err.code === 'VT_REWIND') resolve({ replay: true });
    else reject(err instanceof Error ? err : new Error(String(err)));
  };

  const cleanup = () => {
    if (watchdogTimer !== null) {
      nativeClearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    turnQueue.length = 0;
    postCommitPending = false;
    if (turnMC) {
      try { turnMC.port1.onmessage = null; turnMC.port1.close(); turnMC.port2.close(); } catch {}
      turnMC = null;
    }
    ipcRenderer.removeListener('ctrl', onCtrl);
    if (window.__mk) window.__mk.style.background = 'rgb(0,0,0)';
  };

  const onCtrl = (_event, msg) => {
    if (finished) return;
    const now = nativePerfNow();
    lastProgress = now;
    if (msg.type === 'abort') {
      finished = true;
      cleanup();
      reject(new Error(msg.error || 'seek2mp4 stream aborted'));
      return;
    }
    if (msg.type === 'captured') {
      if (ctrl.onCaptured(msg)) {
        pokeCount = 0;
        schedulePump();
      }
    } else if (msg.type === 'copied') {
      if (ctrl.onCopied(msg)) {
        pokeCount = 0;
        schedulePump();
      }
    } else if (msg.type === 'ack') {
      const res = ctrl.onAck(msg);
      if (!res.accepted) return;
      if (awaitingReuseAck && msg.id >= reuseId) awaitingReuseAck = false;
      if (msg.id > ackedIdx) {
        ackedIdx = msg.id;
        lastAck = now;
      }
      pokeCount = 0;
      if (msg.done) {
        finished = true;
        cleanup();
        const vtMetrics = (vtInst && vtInst.isActive()) ? vtInst.getMetrics() : null;
        resolve({
          producerMs: now - tStart,
          rewinds: ctrl.rewinds,
          seekAvgMs: seekTotalMs / Math.max(1, targetCount),
          actualSubframes: targetCount,
          vtLastFrame: vtMetrics ? vtMetrics.lastSteppedFrame : -1,
          vtObservers: vtMetrics && (vtMetrics.intersectionObserverCalls > 0 || vtMetrics.resizeObserverCalls > 0)
            ? { io: vtMetrics.intersectionObserverCalls, ro: vtMetrics.resizeObserverCalls }
            : null,
          vtAudio: vtMetrics && (vtMetrics.audioContextCalls > 0 || vtMetrics.analyserNodeCalls > 0)
            ? { ac: vtMetrics.audioContextCalls, analyser: vtMetrics.analyserNodeCalls }
            : null
        });
        return;
      }
      if (pendingReuse && ctrl.inFlight.length === 0) {
        const pr = pendingReuse;
        pendingReuse = null;
        sendReuse(pr.idx);
        return;
      }
      schedulePump();
    } else if (msg.type === 'reuse-fallback') {
      if (msg.epoch !== ctrl.epoch) return;
      ctrl.onAck(msg);
      awaitingReuseAck = false;
      lastWasReuse = false;
      if (sharedFrames) {
        const myEpoch = ctrl.epoch;
        awaitingFallbackRaf = true;
        nativeRAF(() => {
          awaitingFallbackRaf = false;
          if (finished || myEpoch !== ctrl.epoch) return;
          commitPaint(msg.id - 1);
          lastProgress = nativePerfNow();
          schedulePump();
        });
      } else {
        if (ctrl.canPipelineRaf()) skipNextRaf = true;
        commitPaint(msg.id - 1);
        schedulePump();
      }
    } else if (msg.type === 'rewind') {
      const rw = ctrl.onRewind(msg, sub);
      nextIdx = rw.rewindId - 1;
      ackedIdx = rw.rewindId - 1;
      pendingReuse = null;
      awaitingReuseAck = false;
      awaitingFallbackRaf = false;
      lastWasReuse = false;
      mustPaint = true;
      pokeCount = 0;
      skipNextRaf = false;
      lastAck = now;
      schedulePump();
    } else if (msg.type === 'replay') {
      finished = true;
      cleanup();
      resolve({ replay: true });
    } else if (msg.type === 'truncate') {
      const reqFrames = Math.floor(Number(msg.targetEndFrame) || 0);
      const curSent = busy ? (pendingSeek.idx + 1) : nextIdx;
      const minStopFrames = Math.ceil(curSent / sub) + 2;
      const curTargetFrames = Math.floor(targetCount / sub);
      const clampedFrames = Math.min(curTargetFrames, Math.max(minStopFrames, reqFrames));
      const nonSplittable = segSdftUsed;
      const accepted = !nonSplittable && clampedFrames < curTargetFrames;
      if (accepted) targetCount = clampedFrames * sub;
      try {
        ipcRenderer.sendSync('seek2mp4-truncate-apply', {
          reqId: msg.reqId,
          accepted,
          nonSplittable,
          actualEndFrame: Math.floor(targetCount / sub)
        });
      } catch {}
    }
  };

  ipcRenderer.on('ctrl', onCtrl);

  function checkStall() {
    if (finished) return;
    const now = nativePerfNow();
    if (now - lastAck > 30000) {
      finished = true;
      cleanup();
      // A pending window.seek Promise means the page is stuck, not the capture pipeline.
      reject(new Error(busy
        ? `window.seek(${Array.isArray(times[pendingSeek.idx]) ? JSON.stringify(times[pendingSeek.idx]) : Number(times[pendingSeek.idx].toFixed(6))}) returned a Promise that has not resolved after `
          + `${Math.round((now - pendingSeek.startedAt) / 1000)} s (subframe ${pendingSeek.idx + 1}/${times.length}). `
          + 'An async window.seek must resolve for every t.'
        : 'seek2mp4 stream stalled waiting for subframe ' + (ackedIdx + 1) + '/' + times.length));
      return;
    }
    if (!busy && !awaitingReuseAck && ackedIdx < targetCount && (now - lastProgress) > 1500) {
      pokeToggle = !pokeToggle;
      if (window.__mk2) {
        window.__mk2.style.background = pokeToggle ? 'rgb(255,255,255)' : 'rgb(0,0,0)';
      }
      pokeCount++;
      // Nudge compositor without mutating DOM/canvas for the first 3 pokes.
      if (pokeCount >= 4) {
        nextIdx = ackedIdx;
        ctrl.inFlight.length = 0;
        pendingReuse = null;
        awaitingFallbackRaf = false;
        lastWasReuse = false;
        mustPaint = true;
        pokeCount = 0;
        skipNextRaf = false;
        ctrl.clearAwaiting();
      }
      lastProgress = now;
      ipcRenderer.send('seek2mp4-invalidate');
      schedulePump();
    }
  }

  function step(fromImmediate) {
    if (finished) return;
    const now = nativePerfNow();
    const inRaf = fromImmediate !== true;
    if (skipNextRaf && inRaf) {
      skipNextRaf = false;
      if (!pageTransferredOffscreen && ctrl.canPipelineRaf() && nextIdx < targetCount) {
        schedulePostCommitPump();
        return;
      }
    } else if (ctrl.canPump({ busy: isBusy(), canPaint: nextIdx < targetCount, inRaf })) {
      try {
        const sync = paintIdx(nextIdx, inRaf);
        if (sync) {
          nextIdx++;
          lastProgress = now;
          if (nextIdx - 1 === testOvertakeFrame && !sharedFrames && nextIdx < targetCount) {
            testOvertakeFrame = -1;
            if (!paintIdx(nextIdx, inRaf)) return;
            nextIdx++;
          }
          if (canReuseFrame && !inRaf && !isBusy() && !lastWasReuse) ensureRaf();
        }
      } catch (err) {
        failSeek(err);
        return;
      }
    } else if (inRaf) {
      awaitRead();
    }
    if (fromImmediate !== true) ensureRaf();
  }
  watchdogTimer = nativeSetInterval(checkStall, 250);
  schedulePump();
});

// Steps a freshly loaded page through the frames the engine already has, one per rendering update as in
// the capture loop but without a marker, so none of them is encoded twice.
const replayFramesImpl = async (times) => {
  if (window.__mk) window.__mk.style.background = 'rgb(0,0,0)';
  let lastStep = nativePerfNow();
  let watchdog = null;
  const stuck = new Promise((_, reject) => {
    watchdog = nativeSetInterval(() => {
      if (nativePerfNow() - lastStep > 30000) reject(new Error('seek2mp4: the page stopped responding while it was replayed after a lost frame'));
    }, 1000);
  });
  const run = async () => {
    for (const t of times) {
      await new Promise((resolve, reject) => nativeRAF(() => {
        const done = () => {
          if (flushCompositeTransforms) flushCompositeTransforms();
          resolve();
        };
        try {
          const res = window.seek(t);
          if (res && typeof res.then === 'function') res.then(done, reject);
          else done();
        } catch (err) { reject(err); }
      }));
      lastStep = nativePerfNow();
    }
  };
  try {
    await Promise.race([run(), stuck]);
  } finally {
    nativeClearInterval(watchdog);
  }
};

let flushCompositeTransforms = null;
// SEEK2MP4_TEST_LOSE_FRAME=<idx>[,<idx>...] (tests only): the n-th page load of a worker process sends
// subframe <idx> of a segment without its marker once, as if Chromium had dropped it.
let testLoseFrame = -1;
let pageLoadId = 0; // from 'seek2mp4-page-config'
// SEEK2MP4_TEST_OVERTAKE_FRAME=<idx> (tests only) seeks the subframe after <idx> before Chromium could
// draw <idx>, as happens on a loaded machine.
let testOvertakeFrame = -1;
// SEEK2MP4_HIDE_HALF_SEEKS=0 keeps the marker during an async window.seek, for A/B runs.
const hideHalfSeeks = typeof process === 'undefined' || process.env.SEEK2MP4_HIDE_HALF_SEEKS !== '0';
// SEEK2MP4_TEST_SLOW_SEEK=<t seconds>:<ms> (tests only) delays the seek of the frame at time t by
// ms of real time, so Blink runs rendering updates between that frame and the previous one.
let testSlowSeek = null;

// The frame marker has the highest z-index and sits at the end of <html>, so only the top layer
// (dialogs, popovers, fullscreen), a view transition or an element added after it can be drawn above
// it. Runs before every frame is committed:
// - A modal dialog's ::backdrop covers the whole page, the marker row included, and its tint made the
//   marker unreadable (the render stalled for 30 s and failed). So the marker joins the top layer too,
//   above the dialog.
// - Shared-memory capture (shm-frames.cjs) takes a frame once its marker is visible, which is only
//   safe while the marker is drawn last and nothing is drawn without a main frame of this page. If
//   something may be above it, or draws on its own (video, an animated image, a canvas in a worker, an
//   iframe), ask the worker to go back to 'paint' events first. Returns true once it has asked.
let keepMarkerOnTop = null;
function installMarkerGuard(win) {
  const { HEADER_BYTES, isAnimatedImage, hasAnimatedDataUrl } = require('./animated-image.cjs');
  const doc = win.document;
  const showPopover = win.HTMLElement && win.HTMLElement.prototype.showPopover;
  let topLayerUsed = false;
  let modalOpened = false;
  const videos = doc.getElementsByTagName('video'); // live collections
  const frames = doc.getElementsByTagName('iframe');
  // Animated images: worker.cjs sees every file and HTTP request; data: and blob: URLs show up only here.
  let animatedImage = false;
  let cssChecked = false;
  doc.addEventListener('load', (e) => {
    const el = e.target;
    const url = String((el && (el.currentSrc || (el.href && el.href.baseVal))) || '');
    if ((url.startsWith('blob:') && isAnimatedBlob(url)) || (url.startsWith('data:') && hasAnimatedDataUrl(url))) animatedImage = true;
  }, true);
  // Synchronous, and before the page's own load handler, which often revokes the URL.
  const isAnimatedBlob = (url) => {
    try {
      const xhr = new win.XMLHttpRequest();
      xhr.open('GET', url, false);
      xhr.overrideMimeType('text/plain; charset=x-user-defined');
      xhr.send();
      return isAnimatedImage(Uint8Array.from(xhr.responseText.slice(0, HEADER_BYTES), (c) => c.charCodeAt(0) & 255));
    } catch {
      return true; // cannot tell: use the safe path
    }
  };
  const cssHasAnimatedImage = () => {
    const inRules = (rules) => Array.from(rules).some((r) => (r.cssRules && r.cssRules.length > 0
      ? inRules(r.cssRules)
      : Boolean(r.style) && !(r instanceof win.CSSFontFaceRule) && hasAnimatedDataUrl(r.cssText)));
    return Array.from(doc.styleSheets).some((s) => {
      try { return inRules(s.cssRules); } catch { return false; } // cross-origin sheet
    }) || Array.from(doc.querySelectorAll('[style*="data:image/"]')).some((el) => hasAnimatedDataUrl(el.getAttribute('style')));
  };
  const watch = (proto, name, onCall) => {
    const orig = proto && proto[name];
    if (typeof orig !== 'function') return;
    proto[name] = function (...args) {
      onCall();
      return orig.apply(this, args);
    };
  };
  const top = () => { topLayerUsed = true; };
  const modal = () => { topLayerUsed = true; modalOpened = true; };
  const elementProto = win.Element && win.Element.prototype;
  const htmlProto = win.HTMLElement && win.HTMLElement.prototype;
  watch(win.HTMLDialogElement && win.HTMLDialogElement.prototype, 'showModal', modal);
  watch(htmlProto, 'showPopover', top);
  watch(htmlProto, 'togglePopover', top);
  watch(elementProto, 'requestFullscreen', top);
  watch(elementProto, 'startViewTransition', top);
  // Opened by an invoker button (popovertarget / commandfor) instead of a call.
  win.addEventListener('beforetoggle', (e) => {
    if (e.target && e.target.id === '__mk') return;
    if (win.HTMLDialogElement && e.target instanceof win.HTMLDialogElement) modal(); else top();
  }, true);
  return (sharedFrames) => {
    if (modalOpened && win.__mk) {
      modalOpened = false;
      const mk = win.__mk;
      mk.popover = 'manual';
      if (mk.matches(':popover-open')) mk.hidePopover();
      showPopover.call(mk);
    }
    if (!sharedFrames) return false;
    if (!cssChecked) {
      cssChecked = true;
      if (cssHasAnimatedImage()) animatedImage = true;
    }
    // activeViewTransition, not a wrapper: virtual-time.cjs restores document.startViewTransition.
    if (!topLayerUsed && !doc.activeViewTransition && doc.documentElement.lastElementChild === win.__mk2
      && !pageTransferredOffscreen && !animatedImage && videos.length === 0 && frames.length === 0) return false;
    ipcRenderer.sendSync('seek2mp4-needs-paint');
    return true;
  };
}

if (typeof window !== 'undefined') {
  // Before any page script: set up the host environment Remotion bundles and HyperFrames
  // compositions expect from their own renderers (see page-hosts.cjs).
  if (ipcRenderer) {
    try {
      const pageCfg = ipcRenderer.sendSync('seek2mp4-page-config', window === window.top);
      pageLoadId = (pageCfg && pageCfg.loadId) || 0;
      const seekModeWire = typeof pageCfg === 'string' ? pageCfg : (pageCfg && pageCfg.seekMode);
      if (seekModeWire) require('./page-hosts.cjs').primePageHost(window, seekModeWire);
      if (pageCfg && typeof pageCfg === 'object' && pageCfg.compositeTransforms) {
        const promoter = require('./composite-transforms.cjs').installCompositeTransforms(window, {
          smoothScaleRatio: pageCfg.smoothScaleRatio !== false
        });
        flushCompositeTransforms = promoter.flush;
        window.__seek2mp4FlushCompositeTransforms = promoter.flush;
      }
      if (window === window.top) keepMarkerOnTop = installMarkerGuard(window);
      if (window === window.top && mediaSeek) mediaSeek.hideVideosFromStart();
      if (pageCfg && typeof pageCfg === 'object' && pageCfg.testSlowSeek) {
        const [t, ms] = String(pageCfg.testSlowSeek).split(':').map(Number);
        if (Number.isFinite(t) && ms > 0) testSlowSeek = { t, ms };
      }
      if (window === window.top && pageCfg && typeof pageCfg === 'object' && pageCfg.testLoseFrame) {
        testLoseFrame = Number(pageCfg.testLoseFrame);
      }
      if (window === window.top && pageCfg && typeof pageCfg === 'object' && pageCfg.testOvertakeFrame) {
        testOvertakeFrame = Number(pageCfg.testOvertakeFrame);
      }
    } catch {}
  }
  // Atlas mode also runs this preload in every iframe (for the seek adapters); only the top
  // frame drives the capture loop.
  if (window === window.top) {
    window.__runSegment = runSegmentImpl;
    window.__seek2mp4ReplayFrames = replayFramesImpl;
    window.__seek2mp4StopIdlePump = () => {
      if (idleFastPath) idleFastPath.stopPump();
    };
    window.__runSegment = runSegmentImpl;
    window.__seek2mp4ResetSegState = (segGen) => {
      curSegGen = Number(segGen) || 0;
      segSdftUsed = false;
      segTextNotified = false;
    };
    if (ipcRenderer) {
      window.__seek2mp4NativeVideo = {
        open: (req) => ipcRenderer.invoke('seek2mp4-native-video', { op: 'open', ...req }),
        rect: (req) => ipcRenderer.invoke('seek2mp4-native-video', { op: 'rect', ...req }),
        close: () => ipcRenderer.invoke('seek2mp4-native-video', { op: 'close' })
      };
    }
  }
  let activeSeekAdapter = null;
  window.__seek2mp4InstallAdapter = async (opts) => {
    if (!mediaSeek) return { installed: typeof window.seek === 'function', driver: typeof window.seek === 'function' ? 'window.seek' : null };
    if (activeSeekAdapter) return { installed: true, driver: activeSeekAdapter.driver };
    const res = await mediaSeek.installSeekAdapter(opts);
    if (res && res.installed) activeSeekAdapter = res;
    return { installed: Boolean(res && res.installed), driver: res ? res.driver : null, warnings: (res && res.warnings) || [] };
  };
  window.__seek2mp4PreparePage = (opts) => require('./page-prep.cjs').preparePage(window, opts);
  window.__seek2mp4CleanupAdapter = () => {
    if (activeSeekAdapter) {
      try { activeSeekAdapter.destroy(); } catch {}
      activeSeekAdapter = null;
    }
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createRunAheadController, MAX_IN_FLIGHT_CAP };
}
