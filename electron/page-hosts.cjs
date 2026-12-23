'use strict';
// Host environments for framework pages, set up by preload.cjs before any page script runs.
//
// Remotion and HyperFrames pages do not define window.seek themselves: their own renderers prepare
// the page first. Remotion's renderer defines render globals before the bundle runs (without them
// the bundle boots the Studio UI); HyperFrames' CLI puts the scene files into the page and injects a
// runtime that creates window.__timelines (hyperframes.cjs does both here). This module sets those
// up, so the adapters in media-seek.cjs find the page in the state those renderers expect.

const fs = require('fs');
const { fileURLToPath } = require('url');
const { primeHyperframes } = require('./hyperframes.cjs');

// The seek mode travels as one string through the pool and daemon: "auto", "remotion", ... or
// "remotion:{json}" when Remotion options (composition, props) are set.
function parseSeekMode(raw) {
  const s = String(raw || 'auto');
  const i = s.indexOf(':');
  if (i < 0) return { mode: s.toLowerCase(), remotion: null, allowStatic: false, element: null, click: null, variables: null, fonts: null, media: null, audioProbe: false, effects: false, fps: null, served: null };
  let extra = null;
  try { extra = JSON.parse(s.slice(i + 1)); } catch {}
  const allowStatic = Boolean(extra && extra.allowStatic);
  const remotion = extra && (extra.composition !== undefined || extra.props !== undefined)
    ? { composition: extra.composition, props: extra.props }
    : null;
  const element = extra && typeof extra.element === 'string' && extra.element ? extra.element : null;
  const click = extra && (extra.click === 'none' || Array.isArray(extra.click)) ? extra.click : null;
  // HyperFrames: values for the composition's variables, the stylesheet of the fonts it names, and the
  // local copies of its media (web address -> file).
  const variables = extra && extra.variables && typeof extra.variables === 'object' ? extra.variables : null;
  const fonts = extra && typeof extra.fonts === 'string' ? extra.fonts : null;
  const media = extra && extra.media && typeof extra.media === 'object' ? extra.media : null;
  const audioProbe = Boolean(extra && extra.audioProbe); // electron/hf-audio.cjs reads volumes, not pictures
  return { mode: s.slice(0, i).toLowerCase(), remotion, allowStatic, element, click, variables, fonts, media, audioProbe, effects: Boolean(extra && extra.effects), fps: (extra && Number(extra.fps)) || null, served: (extra && extra.served) || null };
}

function entryFilePath(href) {
  if (!/^file:/i.test(href)) return null;
  try { return fileURLToPath(new URL(href)); } catch { return null; }
}

function readEntryHtml(href) {
  const file = entryFilePath(href);
  if (!file) return null;
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

const looksLikeRemotionBundle = (html) => /window\.siteVersion\s*=/.test(html) && /window\.remotion_/.test(html);
const looksLikeHyperframes = (html) => /data-composition-id/.test(html) || /window\.__timelines/.test(html);

// Mirrors @remotion/renderer's setPropsAndEnv(): the globals a bundle reads at startup. With
// process.env.NODE_ENV = 'production' and remotion_puppeteerTimeout set, getRemotionEnvironment()
// reports isRendering, which keeps the bundle out of Studio mode.
function primeRemotion(win, opts) {
  const props = opts && opts.props !== undefined ? opts.props : {};
  win.remotion_puppeteerTimeout = 30000;
  win.remotion_isMainTab = true;
  win.remotion_initialFrame = 0;
  win.remotion_attempt = 1;
  win.remotion_inputProps = JSON.stringify(props);
  win.remotion_envVariables = '{}';
  win.remotion_audioEnabled = false; // seek2mp4 does not capture page audio
  win.remotion_videoEnabled = true;
  win.remotion_logLevel = 'warn';
  // Electron deletes the preload's Node globals (process, Buffer, ...) from a page without
  // nodeIntegration once the preload has run (process 'loaded' event), so define the page's
  // process object after that, as the bundle would see it in Remotion's headless Chrome.
  const pageProcess = { env: { NODE_ENV: 'production' } };
  if (typeof process !== 'undefined' && win.process === process && typeof process.once === 'function') {
    process.once('loaded', () => { win.process = pageProcess; });
  } else if (win.process === undefined) {
    win.process = pageProcess;
  } else {
    if (win.process.env === undefined) win.process.env = {};
    win.process.env.NODE_ENV = 'production';
  }

  // Remotion signals "frame complete" by assigning remotion_renderReady = true once every
  // delayRender() handle is released, and remotion_cancelledError on cancelRender(). Trap both
  // assignments so the adapter resolves the moment they happen, without polling.
  let ready;
  let cancelled;
  const waiters = new Set();
  const flush = () => { for (const w of Array.from(waiters)) w(); };
  Object.defineProperty(win, 'remotion_renderReady', {
    configurable: true, enumerable: true,
    get: () => ready,
    set: (v) => { ready = v; if (v === true) flush(); }
  });
  Object.defineProperty(win, 'remotion_cancelledError', {
    configurable: true, enumerable: true,
    get: () => cancelled,
    set: (v) => { cancelled = v; if (v !== undefined) flush(); }
  });
  win.__seek2mp4RemotionReady = (label, timeoutMs = 30000) => new Promise((resolve, reject) => {
    let timer = null;
    const settle = () => {
      if (cancelled !== undefined) {
        reject(new Error(`Remotion cancelled the render while ${label}: ${String(cancelled).split('\n')[0]}`));
      } else if (ready === true) {
        resolve();
      } else {
        return false;
      }
      waiters.delete(settle);
      if (timer) clearTimeout(timer);
      return true;
    };
    if (settle()) return;
    waiters.add(settle);
    timer = setTimeout(() => {
      waiters.delete(settle);
      const open = win.remotion_delayRenderTimeouts || {};
      const labels = Object.keys(open).map((k) => (open[k] && open[k].label) || '(no label)');
      reject(new Error(`Remotion was not ready after ${timeoutMs / 1000} s while ${label}.`
        + (labels.length ? ` Open delayRender() handles: ${labels.join(', ')}.` : '')));
    }, timeoutMs);
  });
  win.__seek2mp4RemotionPrimed = true;
}

// Called by preload.cjs in every page (and atlas cell) before page scripts run.
function primePageHost(win, seekModeWire) {
  const { mode, remotion, variables, fonts, media, audioProbe, effects, fps, served } = parseSeekMode(seekModeWire);
  if (mode !== 'auto' && mode !== 'remotion' && mode !== 'hyperframes') return null;
  const href = String(win.location && win.location.href || '');
  const html = readEntryHtml(href);
  if (mode === 'remotion' || (mode === 'auto' && html && looksLikeRemotionBundle(html))) {
    primeRemotion(win, remotion);
    return 'remotion';
  }
  if (mode === 'hyperframes' || served || (html && looksLikeHyperframes(html))) {
    // A served page cannot be read here, so src/index.ts says what kind it is.
    primeHyperframes(win, html || (served === 'fragment' ? '<div>' : served && '<!doctype html>'), { variables, fonts, media, audioProbe, effects, fps });
    return 'hyperframes';
  }
  return null;
}

module.exports = { parseSeekMode, primePageHost, looksLikeRemotionBundle, looksLikeHyperframes };
