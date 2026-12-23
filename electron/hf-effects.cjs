'use strict';
// What a HyperFrames composition can put on top of its timeline: color grading, effect chains
// (data-vfx-chain), its motion blur (data-motion-blur), Studio's easings and position edits, and the
// shader transitions of @hyperframes/shader-transitions. The effects themselves are HyperFrames' own
// code (electron/vendor/hyperframes-effects.js); this drives them the way its runtime and its engine
// do (core/runtime/init.ts, engine/services/frameCapture.ts, 0.10.60).
//
// Transitions, chains on DOM content and motion blur draw page elements into a canvas
// (drawElementImage, the CanvasDrawElement feature worker.cjs turns on). An element can only be drawn
// after the browser has painted it, so such a frame takes three steps: prepare the copies, let the
// page paint, draw.
const fs = require('fs');
const path = require('path');

const IN_PAGE = '[data-color-grading],[data-vfx-chain],[data-motion-blur],[data-hf-edit-base-x],[data-hf-edit-base-y]';
const STEP_TIMEOUT_MS = 10000;

function loadBundle(win, file, name) {
  if (win[name]) return win[name];
  const code = `${fs.readFileSync(path.join(__dirname, 'vendor', file), 'utf8')}\n;window.${name}=${name};`;
  try { win.eval(code); } catch (e) {
    if (e.name !== 'EvalError') throw e;
    const el = win.document.createElement('script'); // a CSP without unsafe-eval may still allow this
    el.textContent = code;
    (win.document.head || win.document.documentElement).appendChild(el);
    el.remove();
  }
  return win[name];
}
const loadEffects = (win) => loadBundle(win, 'hyperframes-effects.js', '__hfFx');

// Told that it is rendered, the library only switches the scenes and lists its transitions in
// window.__hf.transitions. Its own compositor stays off: the copy a project carries may be an old
// one that loses the styles of the scenes. The colors are only in what the page passes to init().
function watchShaderLibrary(win) {
  let library;
  Object.defineProperty(win, 'HyperShader', {
    configurable: true, enumerable: true,
    get: () => library,
    set: (value) => {
      library = value;
      if (!value || typeof value.init !== 'function') return;
      const init = (config, ...rest) => { win.__seek2mp4ShaderConfig = config; return value.init(config, ...rest); };
      library = new Proxy(value, { get: (target, prop) => (prop === 'init' ? init : target[prop]) });
    }
  });
}

async function installTransitions(win, timers, duration) {
  const { transitions } = win.__hf;
  const config = win.__seek2mp4ShaderConfig || {};
  const root = win.document.querySelector('[data-composition-id]');
  const size = (name, fallback) => (Number(root.getAttribute(name)) > 0 ? Number(root.getAttribute(name)) : fallback);
  const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  let accentColors = { accent: [1, 0.6, 0.2], dark: [0.4, 0.15, 0], bright: [1, 0.85, 0.5] };
  if (/^#[\da-f]{6}$/i.test(config.accentColor || '')) {
    const accent = channels(config.accentColor);
    accentColors = { accent, dark: accent.map((c) => c * 0.35), bright: accent.map((c) => Math.min(1, c * 1.5 + 0.2)) };
  }
  loadBundle(win, 'hyperframes-transitions.js', '__hfTransitions').installPageSideCompositor({
    // One pair of scenes per transition.
    scenes: [...transitions.map((t) => t.fromScene), transitions[transitions.length - 1].toScene], transitions,
    bgColor: config.bgColor || '#000', accentColors,
    width: size('data-width', 1920), height: size('data-height', 1080), defaultDuration: duration
  });
}

/** Before any script of the page. used: the project's files mention one of these features. */
function primeEffects(win, timers, used) {
  // By these a composition and its libraries know they are being rendered, frame by frame.
  win.__HF_VIRTUAL_TIME__ = {
    originalSetTimeout: timers.setTimeout, originalClearTimeout: timers.clearTimeout,
    originalSetInterval: timers.setInterval, originalClearInterval: timers.clearInterval
  };
  watchShaderLibrary(win);
  if (!win.__hf) win.__hf = {};
  if (!used || !loadEffects(win)) return;
  win.__hfFx.installAuthoredOpacityCapture();
  win.__hfFx.trackAcceleratedCanvases();
  win.__hyperframes.fitTextFontSize = win.__hfFx.fitTextFontSize;
  win.__hyperframes.pretext = win.__hfFx.pretext;
}

const within = (timers, promise, ms, what) => {
  let id = null;
  return Promise.race([promise, new Promise((resolve, reject) => { id = timers.setTimeout(() => reject(new Error(`${what} took more than ${ms / 1000} s`)), ms); })])
    .finally(() => timers.clearTimeout(id));
};

/** After the scripts: a composition may register work that has to end before the first frame. */
async function waitForBuild(win, timers) {
  const work = (win.__hf && win.__hf.buildReady) || {};
  for (const [key, promise] of Object.entries(work)) {
    try { await within(timers, Promise.resolve(promise), 3 * STEP_TIMEOUT_MS, 'it'); } catch (e) {
      const file = e && e.target && (e.target.src || e.target.href); // an <img> or <script> rejects with its error event
      throw new Error(`HyperFrames: window.__hf.buildReady["${key}"] failed: ${file ? `${file} could not be loaded` : (e && e.message) || e}.`);
    }
  }
}

/**
 * host: { root, fps, duration, rootTimeline(), timelines(), seek(t, silent) }. Returns null, or
 * { shown(el, visible), draw(t) }, where draw returns a promise when the frame is not ready yet.
 */
async function createEffects(win, timers, warnings, host) {
  const doc = win.document;
  const hf = win.__hf || (win.__hf = {});
  if (!win.__hfFx && doc.querySelector(IN_PAGE)) loadEffects(win);
  const fx = win.__hfFx;

  // The page-side compositor of a shader transition waits for this and wraps it.
  const ownSeek = () => {};
  if (!hf.seek) hf.seek = ownSeek;
  if (!hf.duration) hf.duration = host.duration || 0;
  const transitions = (hf.transitions || []).filter((t) => t.shader);
  if (transitions.length > 0) {
    await installTransitions(win, timers, 0.7);
    for (let waited = 0; typeof win.__hf_page_composite_prepare === 'function' && hf.seek === ownSeek && waited < 2000; waited += 10) {
      await new Promise((r) => { timers.setTimeout(r, 10); });
    }
    if (hf.seek === ownSeek) {
      warnings.push(`HyperFrames: ${transitions.length} shader transition${transitions.length === 1 ? '' : 's'} (${[...new Set(transitions.map((t) => t.shader))].join(', ')}) cannot be drawn here, so the scenes change with a cut.`);
    }
  }

  let grading = null;
  let now = 0;
  if (fx) {
    fx.applyPositionEdits(doc);
    if (win.gsap) fx.installStudioCustomEase(win.gsap);
    if (doc.querySelector('[data-color-grading]')) grading = fx.createColorGradingRuntime({ lease() {}, release() {} });
    fx.initVfx(doc.body, host.fps);
    fx.initCaptureMotionBlur({
      root: host.root, fps: host.fps,
      durationSeconds: () => host.duration || 0,
      timeline: host.rootTimeline,
      now: () => now,
      seek: host.seek,
      measure: host.seek,
      holdFrame: () => {
        const land = fx.holdFrameMarks({ scenes: host.timelines(), root: host.rootTimeline(), structureOf: () => undefined });
        return (t) => land(() => host.seek(t, true));
      },
      muteCallbacks: () => fx.muteDiscreteCallbacks(host.timelines()),
      ignoreMutations: (write) => write()
    });
    const blur = win.__hfMotionBlur && win.__hfMotionBlur.report();
    if (blur && blur.state === 'off' && blur.reason && host.root.getAttribute('data-motion-blur') === 'on') {
      warnings.push(`HyperFrames: motion blur is off: ${blur.reason}.`);
    }
  }
  if (!fx && hf.seek === ownSeek) return null;

  const painted = () => new Promise((resolve) => { timers.requestAnimationFrame(() => timers.requestAnimationFrame(resolve)); });
  const compose = async (blurred) => {
    if (blurred) await within(timers, blurred, STEP_TIMEOUT_MS, 'HyperFrames motion blur');
    if (grading) await within(timers, grading.waitForActiveLuts(), STEP_TIMEOUT_MS, 'a color lookup table');
    if (!win.__hf_page_composite_pending) return;
    if (typeof win.__hf_page_composite_prepare === 'function') await win.__hf_page_composite_prepare();
    await painted();
    if (typeof win.__hf_page_composite_resolve === 'function') win.__hf_page_composite_resolve();
  };
  let luts = true; // read before the first frame
  return {
    shown: (el, visible) => { if (grading) grading.setSourceVisibility(el, visible); },
    draw: (t) => {
      now = t;
      if (hf.seek !== ownSeek) hf.seek(t);
      let blurred = null;
      if (fx) {
        if (grading) grading.redraw();
        fx.paintVfx(t, { engineMode: true });
        blurred = fx.paintCaptureMotionBlur(t, { engineMode: true });
        fx.releaseCaptureMotionBlurFrame();
      }
      if (!blurred && !win.__hf_page_composite_pending && !(luts && grading)) return undefined;
      luts = false;
      return compose(blurred);
    }
  };
}

module.exports = { primeEffects, waitForBuild, createEffects };
