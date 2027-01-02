'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, sharedTexture } = require('electron');
require('./page-permissions.cjs').denyPermissionsInApp(require('electron'));
const pageFileAccess = require('./page-files.cjs');
pageFileAccess.guardPageFilesInApp(require('electron'));
const { createNativeAccumulator, releaseNativeShm } = require('./native-acc.cjs');
const { createCpuAddon } = require('./cpu-acc.cjs');
const { createVtAddon } = require('./vt-acc.cjs');
const { createArcAddon } = require('./arc-acc.cjs');
const { shmCaptureSupported, isFrameMarker, createShmFrameSource } = require('./shm-frames.cjs');
const { HEADER_BYTES, isAnimatedImage } = require('./animated-image.cjs');
const { chooseAtlasGrid, chooseTemporalAtlasGrid } = require('./atlas-grid.cjs');
const { resolvePaintRate, collectChromiumSwitches, IDLE_PUMP_PAINT_RATE } = require('./paint-rate.cjs');

const EVENT_PREFIX = '__SEEK2MP4_EVENT__ ';
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
const emitRaw = (obj) => {
  try { process.stdout.write(EVENT_PREFIX + JSON.stringify(obj) + '\n'); } catch {}
};

const cfgPath = process.env.SEEK2MP4_CFG;
if (!cfgPath) {
  emitRaw({ type: 'error', message: 'Missing SEEK2MP4_CFG environment variable' });
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
// 'cpu': portable backend (Linux/macOS/no GPU). Electron paints offscreen into CPU bitmaps and
// electron/cpu-acc.cjs stands in for the D3D11 addon; everything downstream (marker protocol,
// segments, ffmpeg) is shared with the Windows GPU backend.
const cpuBackend = cfg.backend === 'cpu';
if (cpuBackend && (cfg.chromiumArgs || []).includes('--use-angle=gl-egl')) {
  process.env.SEEK2MP4_CPU_WEBGL_ON_GPU = process.env.SEEK2MP4_CPU_WEBGL_VENDOR || '1';
}
if (cpuBackend && (cfg.chromiumArgs || []).includes('--use-angle=metal')) process.env.SEEK2MP4_CPU_WEBGL_ON_GPU = 'metal';
// macOS GPU capture (env.ts MAC_GPU_ARGS): Chromium composites on Metal and paints into an IOSurface,
// which mac-iosurface.node copies into a pooled Buffer. Everything after that is the CPU pipeline.
const macGpu = cpuBackend && process.platform === 'darwin' && (cfg.chromiumArgs || []).includes('--enable-gpu-rasterization');
// --encoder vt skips that copy: the IOSurface goes to Metal and VideoToolbox (electron/vt-acc.cjs), on
// the shared-texture path of the Windows engine.
const macVt = macGpu && cfg.encoder === 'vt';
// Linux Arc zero-copy (env.ts ARC_ARGS): Chromium composites on the GPU and paints into a dma-buf;
// the fd goes straight to VA-API (electron/arc-acc.cjs).
const arcCapture = cpuBackend && process.platform === 'linux' && (cfg.chromiumArgs || []).includes('--use-angle=vulkan');
const gpuEngine = macVt || arcCapture;
// Read finished frames straight from Chromium's shared memory instead of 'paint' (shm-frames.cjs).
const shmCapture = cpuBackend && !arcCapture && shmCaptureSupported();
const macSurface = macGpu && !macVt ? require('./mac-iosurface.node') : null;
const { surfaceFramesSupported, createSurfaceFrame } = require('./mac-surface.cjs');
// Apple Silicon: convert the IOSurface in place. --hold-frames repeats the last bitmap, so it keeps the copy.
const macSurfaceFrames = surfaceFramesSupported(macSurface) && !cfg.holdFrames;
const releaseMacSurfaces = () => { if (macSurface && typeof macSurface.release === 'function') macSurface.release(); };

app.setPath('userData', cfg.userDataDir);
// Force Chromium's compositor to wait for all raster tiles before drawing (no 5 ms timeout fallback
// or partial tile reuse under load), keeping output byte-identical across worker counts.
const compositorSyncArgs = (cfg.probeEnvOnly || cfg.probePage)
  ? []
  : [
      '--run-all-compositor-stages-before-draw',
      '--disable-new-content-rendering-timeout',
      '--disable-partial-raster',
      // Only adds drawElementImage() and its companions to <canvas>: hf-effects.cjs draws with them.
      '--enable-features=CanvasDrawElement'
    ];
const extraEnvChromiumArgs = String(process.env.SEEK2MP4_CHROMIUM_ARGS || '')
  .trim()
  .split(/\s+/)
  .filter((a) => a.startsWith('--'));
const existingFeatureSwitches = {
  'disable-features': app.commandLine.getSwitchValue('disable-features'),
  'enable-features': app.commandLine.getSwitchValue('enable-features')
};
for (const sw of collectChromiumSwitches(
  [...(cfg.chromiumArgs || []), ...compositorSyncArgs, ...extraEnvChromiumArgs],
  existingFeatureSwitches
)) {
  if (sw.value !== undefined) app.commandLine.appendSwitch(sw.name, sw.value);
  else app.commandLine.appendSwitch(sw.name);
}
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('disable-checker-imaging');
app.commandLine.appendSwitch('disable-threaded-animation');

const isHardwareRenderer = (r) =>
  !!String(r || '').trim() && !/swiftshader|llvmpipe|softpipe|software|microsoft basic render/i.test(String(r));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAX_IN_FLIGHT_CAP = 8;
// 3, not 5: dom-motion sub=8 (2 s, 1 worker) busiest time ~2.75 s -> ~1.6 s; motion-reel
// at preset P1 with 2 workers is ~3% slower (2.86 vs 2.76 s). Bytes do not depend on depth.
const DEFAULT_MAX_IN_FLIGHT = 3;
const SEEK_GRACE_MS = 3000;

const resolveEnvMaxInFlight = (fallback) => {
  const def = Math.max(1, Math.min(MAX_IN_FLIGHT_CAP, Number(fallback) || DEFAULT_MAX_IN_FLIGHT));
  const raw = process.env.SEEK2MP4_MAX_IN_FLIGHT;
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_IN_FLIGHT_CAP) return def;
  return n;
};

let globalClosing = false;
// Tracks whether this Electron process's GPU GrDrawOpAtlas may hold SDFT/text state that must be
// purged before the next segment. Persists across navigation/reload because the atlas lives in the
// GPU process; cleared only after a successful CDP critical memory pressure purge.
let processGpuAtlasDirty = false;
const activeCleanups = new Set();
const nativeVideoHandlers = new Map();
ipcMain.handle('seek2mp4-native-video', async (ev, req) => {
  const fn = nativeVideoHandlers.get(ev.sender.id);
  if (!fn) return { ok: false, error: 'no handler' };
  // Media Foundation opens any path or URL it is given: only a clip of a local page, on a local drive
  // (a \\host\share path would also send the user's login to that host).
  if (req && req.op === 'open') {
    let pageIsLocal = false;
    try { pageIsLocal = new URL(ev.sender.getURL()).protocol === 'file:'; } catch {}
    if (!pageIsLocal || typeof req.path !== 'string' || !/^[A-Za-z]:[\\/].*\.(?:mp4|m4v|mov)$/is.test(req.path) || pageFileAccess.isNetworkFile(req.path)) return { ok: false, error: 'not a local clip' };
    if (!pageFileAccess.webContentsMayRead(ev.sender.id, req.path)) return { ok: false, error: 'not a file of this page\'s project' };
  }
  return await fn(req);
});
const MAX_PAGE_REPLAYS = 3; // per segment, see capturePage()
// SEEK2MP4_TEST_KILL_GPU=<idx>[,<idx>...] (tests only): the n-th time a page of this worker process
// starts or resumes a segment, Chromium's GPU process is killed once the engine has subframe <idx>.
// When Chromium's GPU process died in this worker process, within the last hour. After the third death
// Chromium falls back to a mode without WebGL and shared textures, and pages draw something else.
const MAX_GPU_DEATHS = 3;
let gpuDeaths = [];
app.on('child-process-gone', (_e, details) => {
  if (!details || details.type !== 'GPU') return;
  const now = performance.now();
  gpuDeaths = gpuDeaths.filter((t) => now - t < 3600000);
  gpuDeaths.push(now);
});
const testKillGpu = String(process.env.SEEK2MP4_TEST_KILL_GPU || '').split(',').filter(Boolean).map(Number);
const testLoseFrames = String(process.env.SEEK2MP4_TEST_LOSE_FRAME || '').split(',').filter(Boolean); // tests only: preload.cjs
// The seek mode of the page each source window is loading. preload.cjs reads it synchronously,
// before page scripts run, to set up Remotion/HyperFrames host globals (page-hosts.cjs).
const pageSeekModes = new Map();
// Which document each source window shows: a new number for every top-level page load.
const pageLoads = new Map();
let pageLoadCount = 0;
ipcMain.on('seek2mp4-page-config', (ev, isTop) => {
  if (isTop) pageLoads.set(ev.sender.id, ++pageLoadCount);
  ev.returnValue = {
    loadId: pageLoads.get(ev.sender.id) || 0,
    seekMode: pageSeekModes.get(ev.sender.id) || null,
    compositeTransforms: cfg.compositeTransforms !== false,
    smoothScaleRatio: process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE !== '0',
    testSlowSeek: process.env.SEEK2MP4_TEST_SLOW_SEEK || null,
    testLoseFrame: testLoseFrames.shift() || null,
    testOvertakeFrame: process.env.SEEK2MP4_TEST_OVERTAKE_FRAME || null
  };
});
// On-demand OSR idle pump handlers keyed by webContents.id so sendSync never deadlocks
// even across multiple slots or after a slot closes.
const idlePumpHandlers = new Map();
ipcMain.on('seek2mp4-idle-pump-start', (ev) => {
  const handler = idlePumpHandlers.get(ev.sender.id);
  ev.returnValue = handler ? Boolean(handler(true, ev.frameId)) : false;
});
ipcMain.on('seek2mp4-idle-pump-stop', (ev) => {
  const handler = idlePumpHandlers.get(ev.sender.id);
  if (handler) handler(false, ev.frameId);
});

// Slots of one host take turns for their first warm-up. Twice, when two slots started their
// first segment within ~30 ms of each other, one page's compositor stopped producing frames for
// good: requestAnimationFrame never fired again, and invalidate() or toggling painting did not
// bring it back. Later warm-ups still run concurrently.
let firstWarmupTurn = Promise.resolve();
// Warm-up and segment reset wait for page frames; fail instead of waiting forever.
const FRAME_WAIT_TIMEOUT_MS = 30000;

// Atlas mode (--atlas, or SEEK2MP4_ATLAS=1 / a cell cap 2..8): the window holds a grid of page
// copies (electron/atlas.html) and one paint carries one subframe per cell, so Chromium's fixed
// cost per paint is paid once per step of up to 8 subframes. GPU raster tiles start at other
// offsets inside the grid, so gradients can come out 1 level apart from a normal render: atlas
// output is repeatable and the same for any worker count, but not byte-identical to the normal path.
const resolveAtlas = (W, H, sub, url) => {
  const env = String(process.env.SEEK2MP4_ATLAS || '').trim();
  if (!(cfg.atlas || (env && env !== '0'))) return null;
  if (url && !/^file:/i.test(url)) {
    throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
  }
  const cap = Number(env) > 1 ? Number(env) : undefined;
  if (sub >= 2 && cfg.blurMode !== 'optical-flow') {
    return chooseAtlasGrid(W, H, sub, cap);
  }
  return chooseTemporalAtlasGrid(W, H, cap);
};

const uploadAvccSegment = (binPort, tokenHex, segIndex, avcc) => new Promise((resolve, reject) => {
  const sock = net.connect(binPort, '127.0.0.1');
  sock.setNoDelay(true);
  let settled = false;
  const done = (err) => {
    if (settled) return;
    settled = true;
    try { sock.destroy(); } catch {}
    if (err) reject(err);
    else resolve();
  };
  sock.on('error', (err) => done(err));
  sock.on('data', (chunk) => {
    if (chunk && chunk.length > 0 && chunk[0] === 0x4b) done(null); // 'K' ACK
  });
  sock.on('close', () => { if (!settled) done(new Error('Binary AVCC upload socket closed before ACK')); });
  sock.on('connect', () => {
    const tokenBuf = Buffer.from(String(tokenHex || ''), 'ascii');
    const hdr = Buffer.allocUnsafe(28);
    hdr.writeUInt32LE(segIndex >>> 0, 0);
    hdr.writeUInt32LE((avcc.sps ? avcc.sps.length : 0) >>> 0, 4);
    hdr.writeUInt32LE((avcc.pps ? avcc.pps.length : 0) >>> 0, 8);
    hdr.writeUInt32LE((avcc.sampleSizes ? avcc.sampleSizes.length : 0) >>> 0, 12);
    hdr.writeUInt32LE((avcc.syncSamples ? avcc.syncSamples.length : 0) >>> 0, 16);
    hdr.writeUInt32LE((avcc.displayOrder ? avcc.displayOrder.length : 0) >>> 0, 20);
    hdr.writeUInt32LE((avcc.mdat ? avcc.mdat.length : 0) >>> 0, 24);
    sock.write(tokenBuf);
    sock.write(hdr);
    if (avcc.sps && avcc.sps.length) sock.write(avcc.sps);
    if (avcc.pps && avcc.pps.length) sock.write(avcc.pps);
    if (avcc.sampleSizes && avcc.sampleSizes.length) sock.write(avcc.sampleSizes);
    if (avcc.syncSamples && avcc.syncSamples.length) sock.write(avcc.syncSamples);
    if (avcc.displayOrder && avcc.displayOrder.length) sock.write(avcc.displayOrder);
    if (avcc.mdat && avcc.mdat.length) sock.write(avcc.mdat);
  });
});

let detachCleanupRequest = null;

// Drops the engine suffixes (" + NVOF", " + Direct NVENC", " + Media Foundation <encoder name>"):
// only the adapter part is compared with the cached setup. Media Foundation comes last and runs to
// the end because the encoder name may contain "+".
const stripRendererFeatures = (s) => String(s || '')
  .replace(/\s*\+\s*Media Foundation\b.*$/i, '')
  .replace(/(?:\s*\+\s*(?:NVOF|Compute Flow|Direct NVENC|Direct AMF))+$/i, '')
  .trim();

const failAndExit = async (err, workerId) => {
  if (globalClosing) return;
  globalClosing = true;
  const message = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : undefined;
  emitRaw({ type: 'error', ...(typeof workerId === 'number' ? { workerId } : {}), ...(code ? { code } : {}), message });
  for (const fn of Array.from(activeCleanups)) {
    try { await fn(); } catch {}
  }
  releaseNativeShm();
  app.exit(1);
};

process.on('uncaughtException', (err) => { void failAndExit(err); });
process.on('unhandledRejection', (err) => { void failAndExit(err); });
process.on('SIGTERM', () => { void failAndExit(new Error('SIGTERM')); });
process.on('SIGINT', () => { void failAndExit(new Error('SIGINT')); });
if (typeof cfg.parentPid === 'number' && cfg.parentPid > 0) {
  const parentWatch = setInterval(() => {
    if (globalClosing) return;
    try {
      process.kill(cfg.parentPid, 0);
    } catch (err) {
      if (err && err.code === 'ESRCH') {
        void failAndExit(new Error('Parent process exited'));
      }
    }
  }, 2000);
  parentWatch.unref();
}

async function runProbeEnvOnly() {
  if (cpuBackend) {
    // Report which WebGL implementation pages get (SwiftShader, or the GPU when setup tries NVIDIA
    // WebGL on Linux); the setup self-test render proves capture works.
    let webgl = '';
    try {
      const w = new BrowserWindow({ show: false, width: 16, height: 16, webPreferences: { offscreen: true, sandbox: false } });
      await w.loadURL('about:blank');
      webgl = String(await w.webContents.executeJavaScript(`(() => { const g = document.createElement('canvas').getContext('webgl');
        if (!g) return ''; const e = g.getExtension('WEBGL_debug_renderer_info');
        return String(e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER)); })()`) || '');
      w.destroy();
    } catch {}
    globalClosing = true;
    emitRaw({
      type: 'env',
      electronVersion: process.versions.electron || '',
      chromeVersion: process.versions.chrome || '',
      gpuRenderer: webgl || 'no WebGL'
    });
    app.exit(0);
    return;
  }
  const acc = new BrowserWindow({
    show: false, width: 16, height: 16,
    webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false, backgroundThrottling: false }
  });
  const accLoaded = new Promise((resolve) => ipcMain.once('acc-loaded', (_e, info) => resolve(info)));
  await acc.loadFile(path.join(__dirname, 'acc.html'));
  acc.webContents.stopPainting();
  const loadInfo = await accLoaded;
  if (!loadInfo || !loadInfo.ok) {
    throw new Error('seek2mp4 accumulator failed to initialize: ' + (loadInfo?.error || 'unknown error'));
  }
  if (!isHardwareRenderer(loadInfo.gpuRenderer)) {
    throw new Error('seek2mp4 requires a hardware GPU (got WebGL renderer: ' + (loadInfo.gpuRenderer || 'missing') + ')');
  }
  globalClosing = true;
  emitRaw({
    type: 'env',
    electronVersion: process.versions.electron || '',
    chromeVersion: process.versions.chrome || '',
    gpuRenderer: loadInfo.gpuRenderer
  });
  try { if (!acc.isDestroyed()) acc.destroy(); } catch {}
  app.exit(0);
}

// Page probe: load the entry once and read the window.__fx bridge's duration and fps (for a render
// started without --duration or --fps; waits for __fx.ready like a render does) and the own size of
// the --element element (for a render started without --width or --height).
async function runProbePage() {
  const p = cfg.probePage || {};
  const timeoutMs = Math.max(1000, Number(p.loadTimeoutMs) || 30000);
  const w = new BrowserWindow({
    show: false, width: Number(cfg.W) || 640, height: Number(cfg.H) || 360,
    webPreferences: { offscreen: true, sandbox: false, backgroundThrottling: false }
  });
  pageFileAccess.setProbePageFiles(w.webContents.id, String(p.url), Boolean(p.strictFiles));
  const deadline = Date.now() + timeoutMs;
  let timer = null;
  await Promise.race([
    w.loadURL(String(p.url)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Loading ${p.url} timed out after ${timeoutMs} ms (use --load-timeout <ms> to increase).`)), timeoutMs); })
  ]).finally(() => clearTimeout(timer));
  const read = () => w.webContents.executeJavaScript(`(() => {
    const f = window.__fx;
    if (!f || typeof f !== 'object' || f.bridge !== 1) return null;
    return { ready: f.ready === true, duration: Number(f.duration), fps: Number(f.fps) };
  })()`);
  // __fx is normally published while the page's scripts run; allow a short grace for a late one
  // (none when only the --element size is asked for).
  const absentDeadline = Date.now() + (p.fx === false ? 0 : 1000);
  let fx = await read();
  let last = fx;
  while ((!fx || !fx.ready) && Date.now() < (fx ? deadline : Math.min(deadline, absentDeadline))) {
    await sleep(25);
    fx = await read();
    if (fx) last = fx;
  }
  if (last && !last.ready) {
    throw new Error(`window.__fx.ready did not become true within ${timeoutMs} ms on ${p.url} (use --load-timeout <ms> to wait longer).`);
  }
  const num = (v) => (Number.isFinite(v) && v > 0 ? v : null);
  const element = p.element ? await w.webContents.executeJavaScript(require('./page-prep.cjs').elementSizeScript(String(p.element))) : null;
  if (element && element.error) throw new Error(element.error);
  globalClosing = true;
  emitRaw({ type: 'page-info', fx: last ? { duration: num(last.duration), fps: num(last.fps) } : null, element });
  try { if (!w.isDestroyed()) w.destroy(); } catch {}
  app.exit(0);
}

async function runWorkerSlot(slotId) {
  const started = performance.now();
  const { W, H, sub, maxInFlight } = cfg;
  const emit = (obj) => emitRaw({ workerId: slotId, ...obj });

  let acc = null;
  let nativeAcc = null;
  let src = null;
  let slotClosing = false;
  let activeSegIndex = 0;
  let activeReportProgress = false;
  let activeSegFrames = 0;
  let lastProgressEmitMs = 0;
  let currentSeekDriver = 'window.seek';
  let activeCoopChunk = null;
  let pendingTruncateMeta = null;
  const coopFeedQueue = [];
  let wakeCoopFeed = null;
  // Round 18 (A2): skip progress IPC when caller has no onProgress, and throttle to ~50ms otherwise.
  const emitProgress = (frame) => {
    if (!activeReportProgress) return;
    const now = performance.now();
    if (frame >= activeSegFrames || now - lastProgressEmitMs >= 50) {
      lastProgressEmitMs = now;
      emit({
        type: 'progress',
        segIndex: activeSegIndex,
        ...(activeCoopChunk ? { chunkId: activeCoopChunk.chunkId } : {}),
        frame
      });
    }
  };
  const onTruncateApply = (ev, msg) => {
    if (ev.sender !== wc) return;
    ev.returnValue = true;
    const meta = pendingTruncateMeta;
    if (!meta || !msg || msg.reqId !== meta.reqId) return;
    pendingTruncateMeta = null;
    if (msg.accepted && activeCoopChunk && activeCoopChunk.segIndex === meta.segIndex && activeCoopChunk.chunkId === meta.chunkId && nativeAcc) {
      const actualLocal = Math.floor(Number(msg.actualEndFrame) || 0);
      const tRes = nativeAcc.truncateSegment(actualLocal);
      if (tRes && tRes.ok) {
        activeCoopChunk.actualLocalFrames = actualLocal;
        activeSegFrames = actualLocal;
        emit({
          type: 'truncate-ack',
          reqId: meta.reqId,
          segIndex: meta.segIndex,
          chunkId: meta.chunkId,
          accepted: true,
          splitFrame: activeCoopChunk.startFrame + actualLocal
        });
        return;
      }
    }
    emit({
      type: 'truncate-ack',
      reqId: meta.reqId,
      segIndex: meta.segIndex,
      chunkId: meta.chunkId,
      accepted: false,
      ...(msg && msg.nonSplittable ? { nonSplittable: true } : {})
    });
  };
  ipcMain.on('seek2mp4-truncate-apply', onTruncateApply);
  let onNativeDrainDone = null;
  let onNativeFatal = null;

  const activeTextures = new Map();
  let nextCaptureSeq = 0;
  let totalTexCaptured = 0;
  let totalTexReleased = 0;
  let maxActiveTextures = 0;
  let segFrameMs = [];
  let segDoneFrames = 0;
  let segPrevFrameTs = 0;
  let segFrameStep = 1;
  let segAtlasCells = 0;
  // Acks a frame the native engine took. While overlapping ffmpeg processes (QuickSync) the ack waits
  // for room in the read-back queue (native-acc whenBacklogRoom), so capture cannot run unboundedly
  // ahead of the encoder.
  // The subframe the engine takes next and its epoch: where a page loaded again after a lost frame goes on.
  let engineNext = { idx: 0, epoch: 0 };
  const noteAccepted = (id, epoch) => {
    if (epoch !== engineNext.epoch || id > engineNext.idx) engineNext = { idx: id, epoch };
    if (killGpuAt && id >= killGpuAt) {
      killGpuAt = 0;
      const gpu = app.getAppMetrics().find((m) => m.type === 'GPU');
      if (gpu) process.kill(gpu.pid, 'SIGKILL');
    }
  };
  let killGpuAt = 0; // tests only
  const sendRewind = (res) => {
    engineNext = { idx: res.rewindId - 1, epoch: res.epoch };
    wc.send('ctrl', { type: 'rewind', rewindId: res.rewindId, rewindFrame: res.rewindFrame, epoch: res.epoch });
  };
  const sendNativeAck = (res) => {
    noteAccepted(res.id, res.epoch);
    const send = () => {
      if (slotClosing || globalClosing || wc.isDestroyed()) return;
      recordFrameAck(res.id);
      wc.send('ctrl', { type: 'ack', id: res.id, epoch: res.epoch, done: res.done });
    };
    if (nativeAcc && typeof nativeAcc.whenBacklogRoom === 'function') nativeAcc.whenBacklogRoom(send);
    else send();
  };
  const recordFrameAck = (ackId) => {
    if (!segFrameMs.length || ackId <= 0) return;
    const now = performance.now();
    if (segAtlasCells > 1 && segFrameStep === 1) {
      const startF = (ackId - 1) * segAtlasCells;
      const endF = Math.min(segFrameMs.length, startF + segAtlasCells);
      const batch = endF - startF;
      if (batch > 0) {
        const dt = Number(((now - segPrevFrameTs) / batch).toFixed(2));
        for (let f = startF; f < endF; f++) segFrameMs[f] = dt;
        if (endF > segDoneFrames) segDoneFrames = endF;
      }
      segPrevFrameTs = now;
      return;
    }
    if (ackId % segFrameStep === 0) {
      const frameIdx = (ackId / segFrameStep) - 1;
      if (frameIdx >= 0 && frameIdx < segFrameMs.length) {
        segFrameMs[frameIdx] = Number((now - segPrevFrameTs).toFixed(2));
        if (frameIdx + 1 > segDoneFrames) segDoneFrames = frameIdx + 1;
      }
      segPrevFrameTs = now;
    }
  };

  const releaseCaptureToken = (tokenId, source) => {
    const entry = activeTextures.get(tokenId);
    if (!entry) return;
    if (entry.released) {
      void failAndExit(new Error(`seek2mp4 double texture release for token ${tokenId} (${source})`), slotId);
      return;
    }
    entry.released = true;
    activeTextures.delete(tokenId);
    totalTexReleased++;
    try { entry.tex.release(); } catch {}
  };

  const releaseAllActiveTextures = (source) => {
    for (const tokenId of Array.from(activeTextures.keys())) {
      releaseCaptureToken(tokenId, source);
    }
  };

  const waitActiveTexturesDrained = async (timeoutMs = 500) => {
    const deadline = performance.now() + timeoutMs;
    while (activeTextures.size > 0 && performance.now() < deadline) {
      await sleep(5);
    }
    return activeTextures.size;
  };

  const cleanupSlot = async () => {
    slotClosing = true;
    try { if (nativeAcc) { nativeAcc.destroy(); nativeAcc = null; } } catch {}
    releaseMacSurfaces();
    try {
      if (acc && !acc.isDestroyed()) {
        await acc.webContents.executeJavaScript('window.__abort && window.__abort()').catch(() => {});
        acc.destroy();
      }
    } catch {}
    try { if (src && !src.isDestroyed() && src.webContents.debugger.isAttached()) src.webContents.debugger.detach(); } catch {}
    releaseAllActiveTextures('slotCleanup');
    try { if (src && !src.isDestroyed()) src.destroy(); } catch {}
  };
  activeCleanups.add(cleanupSlot);

  const effectiveMaxInFlight = resolveEnvMaxInFlight(maxInFlight);
  const maxActivePoolTokens = Math.max(16, effectiveMaxInFlight * 3);
  let accReady = false;
  let capturing = false;

  // Create source BrowserWindow FIRST with a unique partition so each slot gets its own isolated
  // Renderer process while sharing one Chromium GPU process, and start loadURL immediately so
  // native D3D11/NVENC initialization overlaps with page/font/video-header loading. The partition
  // is on disk ('persist:') when the pool linked this fresh profile's cache folders to a kept
  // cache set (src/cache.ts); cookies and storage still start empty every run.
  const atlas = resolveAtlas(W, H, sub, cfg.url);
  const winW = atlas ? atlas.cols * W : W;
  const winH = atlas ? atlas.rows * (H + 1) : H + 1;
  const createSourceWindow = () => {
    const w = new BrowserWindow({
      show: false,
      width: winW,
      height: winH,
      useContentSize: true,
      enableLargerThanScreen: true,
      ...(cfg.transparent ? { transparent: true, backgroundColor: '#00000000' } : {}),
      webPreferences: {
        partition: (cfg.persistentCache ? 'persist:' : '') + 'seek2mp4-slot-' + slotId,
        offscreen: cpuBackend && !macGpu && !arcCapture ? true : { useSharedTexture: true },
        backgroundThrottling: false,
        contextIsolation: false,
        sandbox: false,
        // Atlas cells are iframes; they need the preload for the media/Remotion seek adapters.
        ...(atlas ? { nodeIntegrationInSubFrames: true } : {}),
        preload: path.join(__dirname, 'preload.cjs')
      }
    });
    w.setContentSize(winW, winH);
    return w;
  };
  src = createSourceWindow();
  let wc = src.webContents;
  let srcWindowLoadedOnce = false;
  let pageUsesWebgl = false;
  let pageUsesCanvasToCanvas = false;
  let pageHasSdftText = false;
  let activeSegGen = 0;
  let activeSegUnsplittable = false;
  let activeWorkers = 1;
  let inSegment = false;
  let preparingPage = false;
  let currentLoadTimeoutMs = (typeof cfg.loadTimeout === 'number' && Number.isFinite(cfg.loadTimeout) && cfg.loadTimeout > 0)
    ? Math.max(100, Math.round(cfg.loadTimeout))
    : 30000;
  let pageLoadWarnings = [];
  let pageLoadWarningSet = new Set();
  const addPageLoadWarning = (msg) => {
    if (!msg || pageLoadWarningSet.has(msg) || pageLoadWarnings.length >= 20) return;
    pageLoadWarningSet.add(msg);
    pageLoadWarnings.push(msg);
  };
  // The page may ask for a web address before hyperframes.cjs points the element to the local copy.
  const isCopied = (u) => { const { media } = require('./page-hosts.cjs').parseSeekMode(pageSeekModes.get(wc.id)); return Boolean(media && media[u]); };
  const isLocalFile = (u) => { try { return fs.statSync(fileURLToPath(u)).isFile(); } catch { return false; } };
  const isIgnoredSubresourceUrl = (u) => !u || typeof u !== 'string' || isCopied(u) || /\/favicon\.ico(?:[?#]|$)/i.test(u);
  // Shared-memory capture is off for the rest of this slot once any page of it has loaded an animated
  // image (animated-image.cjs). For good, because a later page may get the image from Blink's cache.
  let sawAnimatedImage = false;
  const noteImage = async ({ url, responseHeaders }) => {
    try {
      let head;
      if (url.startsWith('file:')) {
        const fh = await fs.promises.open(fileURLToPath(url));
        try { head = (await fh.read(Buffer.alloc(HEADER_BYTES), 0, HEADER_BYTES, 0)); } finally { await fh.close(); }
        head = head.buffer.subarray(0, head.bytesRead);
      } else {
        const type = String(Object.entries(responseHeaders || {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '');
        if (/image\/(jpeg|svg|bmp|x-icon|vnd)/i.test(type)) return;
        const reader = (await wc.session.fetch(url, { cache: 'force-cache' })).body.getReader();
        const parts = [];
        for (let n = 0; n < HEADER_BYTES;) {
          const { value, done } = await reader.read();
          if (done) break;
          parts.push(value);
          n += value.length;
        }
        reader.cancel().catch(() => {});
        head = Buffer.concat(parts);
      }
      if (isAnimatedImage(head)) sawAnimatedImage = true;
    } catch {
      sawAnimatedImage = true; // cannot tell: assume the slower, safe path is needed
    }
  };
  if (wc.session && wc.session.webRequest) {
    wc.session.webRequest.onCompleted((details) => {
      if (details.webContentsId !== wc.id) return;
      if (shmCapture && details.resourceType === 'image' && !sawAnimatedImage) noteImage(details);
      if (!preparingPage) return;
      if (details.statusCode >= 400 && !isIgnoredSubresourceUrl(details.url)) {
        addPageLoadWarning(`seek2mp4: warning — failed to load ${details.url} (HTTP ${details.statusCode})`);
      }
    });
    wc.session.webRequest.onErrorOccurred((details) => {
      if (!preparingPage || details.webContentsId !== wc.id) return;
      if (!details.error || details.error === 'net::ERR_ABORTED' || details.error === 'net::ERR_CACHE_MISS' || isIgnoredSubresourceUrl(details.url)) return;
      // Chromium gives up its own request for a clip that it has read enough of; seek2mp4 decodes the file itself.
      if (details.resourceType === 'media' && details.error === 'net::ERR_FAILED' && isLocalFile(details.url)) return;
      const blockedFile = details.error === 'net::ERR_BLOCKED_BY_CLIENT' && /^file:/i.test(details.url);
      const folder = blockedFile ? pageFileAccess.projectFolderOf(wc.id) : null;
      if (blockedFile && (/^file:\/\/(?!\/|localhost\/)/i.test(details.url) || pageFileAccess.isNetworkUrl(details.url))) addPageLoadWarning(`seek2mp4: warning — ${pageFileAccess.shown(details.url)} is on a network share, which seek2mp4 does not load: on Windows, opening it could send your Windows login to that computer. Copy the file into the project on a local drive (docs/pages.md, "Local files").`);
      else if (blockedFile && !folder) addPageLoadWarning(`seek2mp4: warning — ${pageFileAccess.shown(details.url)} is not a file address that seek2mp4 can check, so it was not loaded (docs/pages.md, "Local files").`);
      else if (folder) addPageLoadWarning(`seek2mp4: warning — --strict-files: ${pageFileAccess.shown(details.url)} is outside the page's project folder ${pageFileAccess.shown(folder)}, so it was not loaded (docs/pages.md, "Local files").`);
      else addPageLoadWarning(`seek2mp4: warning — failed to load ${details.url} (${details.error})`);
    });
  }
  const loadUrlWithTimeout = async (target, timeoutMs) => {
    const ms = Math.max(100, Number(timeoutMs) || 30000);
    const attemptLoad = async () => {
      let tid = null;
      let timedOut = false;
      const loadP = wc.loadURL(target);
      try {
        await Promise.race([
          loadP,
          new Promise((_, reject) => {
            tid = setTimeout(() => {
              timedOut = true;
              try { if (!wc.isDestroyed()) wc.stop(); } catch {}
              reject(new Error(`Page load timed out after ${ms} ms while loading ${target} (use --load-timeout <ms> to increase).`));
            }, ms);
          })
        ]);
      } catch (err) {
        if (timedOut) loadP.catch(() => {});
        throw err;
      } finally {
        if (tid !== null) clearTimeout(tid);
      }
    };
    try {
      await attemptLoad();
    } catch (err) {
      const msg = String((err && err.message) || err || '');
      let canRetry = false;
      if (/^file:/i.test(target) && msg.includes('ERR_FAILED') && !msg.includes('ERR_FILE_NOT_FOUND')) {
        try {
          canRetry = fs.existsSync(require('node:url').fileURLToPath(target));
        } catch {}
      }
      if (!canRetry) throw err;
      await new Promise((r) => setTimeout(r, 150));
      await attemptLoad();
    }
  };
  let idlePumpUsedInPrepare = false;
  let onDroppedPaintProbe = null;
  const idlePumpEnabled = process.env.SEEK2MP4_IDLE_PUMP !== '0';
  const idlePumpFrames = new Set();
  const computePaintRate = () => resolvePaintRate({
    webglUsed: pageUsesWebgl,
    canvasToCanvas: pageUsesCanvasToCanvas,
    activeWorkers,
    subframes: sub,
    atlas: Boolean(atlas),
    envPaintRate: process.env.SEEK2MP4_PAINT_RATE
  });
  let curPaintRate = computePaintRate();
  let idleThrottleTimer = null;
  const setPaintRateFast = (rate) => {
    if (idleThrottleTimer) { clearTimeout(idleThrottleTimer); idleThrottleTimer = null; }
    if (curPaintRate !== rate && !wc.isDestroyed()) {
      wc.setFrameRate(rate);
      curPaintRate = rate;
    }
  };
  // After lowering OSR setFrameRate to 20 Hz during window.ready and restoring 720 Hz,
  // Chromium's FrameSinkVideoCapturer / VideoCaptureOracle can retain its 50 ms throttle window
  // into segment 0, dropping the first f0..f2 paints and triggering a 170 ms refresh delay or
  // a 1,500 ms stall-watchdog poke. Toggling the 1x1 offscreen __mk2 pixel in a native rAF loop
  // until 2 consecutive paints arrive < 15 ms apart (bounded at 250 ms) proves the oracle has
  // exited its 20 Hz throttle window before capture starts (typically 5-45 ms, 0 ms if unused).
  const flushCaptureRateAfterIdlePump = async () => {
    if (slotClosing || globalClosing || wc.isDestroyed() || computePaintRate() <= IDLE_PUMP_PAINT_RATE) return;
    let done = false;
    await new Promise((resolve) => {
      let lastTs = 0;
      let capTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        onDroppedPaintProbe = null;
        if (capTimer) clearTimeout(capTimer);
        resolve();
      };
      onDroppedPaintProbe = (now) => {
        if (lastTs > 0 && (now - lastTs) < 15) {
          finish();
          return;
        }
        lastTs = now;
      };
      capTimer = setTimeout(finish, 250);
      wc.executeJavaScript(`(() => {
        const nraf = window.__seek2mp4VT ? window.__seek2mp4VT.natives.raf : requestAnimationFrame;
        let step = 0;
        window.__seek2mp4FlushingOracle = true;
        const tick = () => {
          if (!window.__seek2mp4FlushingOracle || step >= 60) {
            if (window.__mk2) window.__mk2.style.background = 'rgb(0,0,0)';
            return;
          }
          step++;
          if (window.__mk2) window.__mk2.style.background = (step & 1) ? 'rgb(1,0,0)' : 'rgb(0,0,0)';
          nraf(tick);
        };
        nraf(tick);
      })()`).catch(() => finish());
    });
    if (!slotClosing && !globalClosing && !wc.isDestroyed()) {
      await wc.executeJavaScript(`(() => {
        window.__seek2mp4FlushingOracle = false;
        if (window.__mk2) window.__mk2.style.background = 'rgb(0,0,0)';
      })()`).catch(() => {});
    }
  };
  const idlePumpHandler = (active, frameId) => {
    const key = typeof frameId === 'number' ? frameId : 0;
    const allow = idlePumpEnabled && preparingPage && !inSegment && !capturing && !slotClosing && !globalClosing;
    if (active) {
      if (!allow) return false;
      idlePumpFrames.add(key);
      idlePumpUsedInPrepare = true;
      setPaintRateFast(Math.min(IDLE_PUMP_PAINT_RATE, computePaintRate()));
      return true;
    }
    // Keep 20 Hz active until prepareSourcePage finishes to avoid 20->720->20->720 flapping
    // between sequential idle tasks inside window.ready; prepareSourcePage's finally restores
    // the full paint rate and flushes VideoCaptureOracle once cleanly.
    idlePumpFrames.delete(key);
    return false;
  };
  idlePumpHandlers.set(wc.id, idlePumpHandler);
  const onWebglUsed = (ev) => {
    if (ev.sender !== wc) return;
    if (pageUsesWebgl) return;
    pageUsesWebgl = true;
    if (!slotClosing && !globalClosing && inSegment) {
      setPaintRateFast(computePaintRate());
    }
  };
  ipcMain.on('seek2mp4-webgl-used', onWebglUsed);
  const onContextLost = async (ev, { webgl, tooMany, loadId }) => {
    const current = () => ev.sender === wc && !slotClosing && !globalClosing && loadId === pageLoads.get(wc.id);
    if (!current()) return;
    if (!tooMany) {
      // With the GPU process gone the page is loaded again. Without that, nothing tells which frames
      // were still good, so the render fails.
      if (pageLostGpu()) return;
      capturing = false;
      for (let i = 0; i < 20; i++) {
        await sleep(50);
        if (!current() || pageLostGpu()) return;
      }
    }
    triggerFatal(tooMany
      ? 'The page opened more than 16 WebGL contexts, so Chromium dropped the oldest and its canvas would be blank in the video. Reuse contexts or release them.'
      : `Chromium lost the ${webgl ? 'WebGL' : '2D'} context of a canvas while rendering, so its content would be missing from the video. `
        + 'The GPU process or the graphics driver was probably restarted; render again, with fewer --workers if it repeats.');
  };
  ipcMain.on('seek2mp4-context-lost', onContextLost);
  // Canvas-to-canvas flag applies from the next segment if first seen mid-segment (never mid-capture).
  const onCanvasToCanvas = (ev) => {
    if (ev.sender !== wc || pageUsesCanvasToCanvas) return;
    pageUsesCanvasToCanvas = true;
  };
  ipcMain.on('seek2mp4-canvas-to-canvas', onCanvasToCanvas);
  const onSdftText = (ev, msg) => {
    if (ev.sender !== wc) return;
    pageHasSdftText = true;
    processGpuAtlasDirty = true;
    if (msg && msg.segGen === activeSegGen) {
      activeSegUnsplittable = true;
    }
  };
  ipcMain.on('seek2mp4-sdft-text', onSdftText);
  const onCanvasText = (ev) => {
    if (ev.sender !== wc) return;
    // Once a page uses SDFT text (> 160 px), small text in an intervening segment also occupies
    // slots in the shared GrDrawOpAtlas and shifts later SDFT glyph UV packing.
    if (pageHasSdftText) processGpuAtlasDirty = true;
  };
  ipcMain.on('seek2mp4-canvas-text', onCanvasText);
  const scheduleIdleThrottle = () => {
    if (idleThrottleTimer) clearTimeout(idleThrottleTimer);
    // Only drop to 30 fps after 2 s of true daemon/pool idle so back-to-back warm renders
    // never pay a 1-second Chromium BeginFrame timer wakeup stall.
    idleThrottleTimer = setTimeout(() => {
      idleThrottleTimer = null;
      if (!slotClosing && !globalClosing && !capturing && cmdQueue.length === 0 && !wc.isDestroyed() && curPaintRate !== 30) {
        wc.setFrameRate(30);
        curPaintRate = 30;
      }
    }, 2000);
  };
  wc.setFrameRate(curPaintRate);

  let fatalReject = null;
  const fatalPromise = new Promise((_, reject) => { fatalReject = reject; });
  const withFrameTimeout = (promise, what) => {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(
        `seek2mp4 ${what} stalled: the page produced no frame for ${FRAME_WAIT_TIMEOUT_MS / 1000} s`
      )), FRAME_WAIT_TIMEOUT_MS);
    });
    return Promise.race([promise, fatalPromise, timeout]).finally(() => clearTimeout(timer));
  };
  const triggerFatal = (msg) => {
    if (!wc.isDestroyed()) wc.send('ctrl', { type: 'abort', error: msg });
    if (fatalReject) fatalReject(new Error(msg));
  };

  let pendingPaintReq = null;
  let sendChain = Promise.resolve();

  // The GPU process died (a driver reset, a crash). Chromium starts another one and the page goes on,
  // but every canvas is blank from then on. Painted frames come from that process, so none can arrive
  // between its death and this event: all frames taken so far are good. Stop taking frames, load the
  // page again and go on from the next one (capturePage).
  let segReplays = 0;
  let endPageRun = null; // makes the running capturePage() load the page again
  let gpuLostLoad = -1;
  const pageLostGpu = () => gpuLostLoad === pageLoads.get(wc.id);
  const onChildGone = (_e, details) => {
    if (!details || details.type !== 'GPU' || slotClosing || globalClosing || !nativeAcc || wc.isDestroyed()) return;
    if (gpuDeaths.length >= MAX_GPU_DEATHS) {
      capturing = false;
      triggerFatal(`Chromium's GPU process died ${gpuDeaths.length} times (last: ${details.reason}), so it stopped using the GPU. `
        + 'Check the graphics driver, or render again with fewer --workers.');
      return;
    }
    if (segReplays >= MAX_PAGE_REPLAYS) return;
    gpuLostLoad = pageLoads.get(wc.id) || 0;
    if (endPageRun) endPageRun();
  };
  app.on('child-process-gone', onChildGone);

  // Shared-memory capture (CPU backend, Linux x64): see shm-frames.cjs.
  // (the marker needs 24 px of width)
  const shmFrames = shmCapture && W >= 24 ? createShmFrameSource({ width: W, rows: H + 1 }) : null;
  let pageNeedsPaint = false;
  let shmFailures = 0;
  let onShmProbePaint = null;
  let shmPolling = false;
  let shmPollTimer = null;
  let shmRead = { id: 0, epoch: -1 }; // the last frame read from shared memory
  let shmWaiter = null; // the page's pending 'seek2mp4-await-read'
  let segSharedMemory = false; // whether the whole current segment was read from shared memory
  const stopShmCapture = () => {
    if (!shmPolling) return;
    shmPolling = false;
    if (capturing) segSharedMemory = false; // stopped before the segment was complete
    if (shmPollTimer) { clearTimeout(shmPollTimer); shmPollTimer = null; }
    if (!wc.isDestroyed()) wc.startPainting();
    releaseShmWaiter(false);
  };
  const releaseShmWaiter = (wasRead) => {
    if (!shmWaiter) return;
    const { event, timer } = shmWaiter;
    shmWaiter = null;
    clearTimeout(timer);
    try { event.returnValue = wasRead; } catch {} // the page may be gone
  };
  // sendSync from the page once it has worked out frame N + 1: answered true when frame N has been
  // read, false when capture is back on 'paint' events.
  // If the compositor does not draw N, the page is blocked and cannot nudge it, so after 3 s capture
  // goes back to 'paint' events, which are safe with several frames in flight.
  const onAwaitRead = (event, msg) => {
    if (event.sender !== wc) return;
    if (!shmPolling || msg.epoch !== shmRead.epoch) { event.returnValue = false; return; }
    if (shmRead.id >= msg.id) { event.returnValue = true; return; }
    shmWaiter = {
      event,
      id: msg.id,
      timer: setTimeout(() => { shmFailures++; stopShmCapture(); }, 3000)
    };
  };
  ipcMain.on('seek2mp4-await-read', onAwaitRead);
  // Sent with sendSync before the page commits a frame that may draw above the marker. The page has
  // waited for every earlier frame to be read, so all later ones arrive as 'paint' events.
  const onNeedsPaint = (e) => {
    if (e.sender !== wc) return;
    pageNeedsPaint = true;
    stopShmCapture();
    e.returnValue = true;
  };
  ipcMain.on('seek2mp4-needs-paint', onNeedsPaint);
  const prepareShmCapture = async () => {
    if (!shmFrames || pageNeedsPaint || sawAnimatedImage || shmFailures >= 2 || !nativeAcc) return false;
    try {
      if (shmFrames.isCurrent()) return true;
    } catch {}
    // A 'paint' that comes from a real draw is emitted while viz waits for Electron, so the region
    // still holds that frame. invalidate() would not do: it repeats Electron's old copy while viz may
    // already be drawing the next frame. So draw two frames by flipping the spare pixel.
    const ok = await new Promise((resolve) => {
      const done = (v) => {
        clearTimeout(timer);
        onShmProbePaint = null;
        resolve(v);
      };
      const timer = setTimeout(() => done(false), 1000);
      onShmProbePaint = (image) => {
        try { if (shmFrames.verify(image.toBitmap())) done(true); } catch { done(false); }
      };
      wc.executeJavaScript(`new Promise((res) => {
        const nraf = window.__seek2mp4VT ? window.__seek2mp4VT.natives.raf : requestAnimationFrame;
        const set = (c) => { if (window.__mk2) window.__mk2.style.background = c; };
        nraf(() => { set('rgb(1,0,0)'); nraf(() => { set('rgb(0,0,0)'); nraf(() => nraf(res)); }); });
      })`).then(() => setTimeout(() => done(false), 50), () => done(false));
    });
    if (!ok) shmFailures++;
    return ok;
  };
  const startShmCapture = () => {
    wc.stopPainting();
    shmPolling = true;
    // A timer wake-up costs ~0.12 ms of CPU (Electron's message pump plus libuv), so checking every
    // millisecond would burn over a tenth of a core per worker. Sleep until shortly before the fastest
    // of the last frames would have arrived; waking 1 ms early lets the estimate shrink again.
    const recent = [];
    let ackAt = performance.now();
    let waiting = false;
    const frame = {
      marker: shmFrames.marker,
      readInto: shmFrames.readInto,
      onRead: (res) => {
        if (slotClosing || globalClosing || wc.isDestroyed()) return;
        shmRead = { id: res.id, epoch: res.epoch };
        // An animated image turned up. This frame is done and the page has not sent the next one yet,
        // so 'paint' events take over without losing a frame.
        if (sawAnimatedImage) stopShmCapture();
        else if (shmWaiter && res.id >= shmWaiter.id) releaseShmWaiter(true);
        noteAccepted(res.id, res.epoch);
        recordFrameAck(res.id);
        wc.send('ctrl', { type: 'ack', id: res.id, epoch: res.epoch, done: res.done });
        const now = performance.now();
        if (seenAt > 0) {
          recent.push(seenAt - ackAt);
          if (recent.length > 8) recent.shift();
        }
        ackAt = now;
        waiting = true;
      }
    };
    let seenAt = 0;
    const poll = () => {
      shmPollTimer = null;
      if (!shmPolling || slotClosing || globalClosing || !capturing || !nativeAcc || wc.isDestroyed()) return;
      let m;
      try {
        m = shmFrames.readMarker();
      } catch {
        // The region is gone (Chromium restarted its GPU process or resized the surface). No part of
        // this frame was used yet: the page redraws a frame that gets no ack, and 'paint' delivers it.
        shmFailures++;
        stopShmCapture();
        return;
      }
      try {
        // 'need_drain' (ffmpeg is behind) leaves the frame in place for the next look.
        if (isFrameMarker(m, shmRead.id + 1, shmRead.epoch)) {
          seenAt = performance.now();
          nativeAcc.processPaint(frame, () => {});
        }
      } catch (err) {
        triggerFatal('seek2mp4 shared-memory capture failed: ' + (err && err.message ? err.message : err)
          + ' (set SEEK2MP4_SHM_CAPTURE=0 to use paint events)');
        return;
      }
      if (!shmPolling) return;
      const sleepMs = waiting && recent.length >= 4
        ? Math.min(...recent) - 1 - (performance.now() - ackAt)
        : 1;
      waiting = false;
      shmPollTimer = setTimeout(poll, Math.max(1, Math.min(100, Math.floor(sleepMs))));
    };
    shmPollTimer = setTimeout(poll, 1);
  };

  let onCpuPaint = null;
  if (cpuBackend && !gpuEngine) {
    // Software OSR: `image` is the whole W x (H + 1) view as a BGRA bitmap in system memory.
    // macOS GPU capture: bitmaps the accumulator is done with come back here (cpu-acc's __pool).
    const macPool = [];
    onCpuPaint = (e, _dirty, image) => {
      if (onShmProbePaint && image) onShmProbePaint(image);
      const tex = macGpu ? e.texture : null;
      if (slotClosing || globalClosing || !accReady || !capturing || !nativeAcc) {
        if (tex) try { tex.release(); } catch {}
        if (onDroppedPaintProbe && !slotClosing && !globalClosing) onDroppedPaintProbe(performance.now());
        return;
      }
      let bmp;
      if (macGpu) {
        if (!tex) return;
        const r = tex.textureInfo.visibleRect;
        if (macSurfaceFrames && nativeAcc.surfaceFrames && r.width === W && r.height === H + 1) {
          const frame = createSurfaceFrame(macSurface, tex.textureInfo.handle.ioSurface, r.x, r.y, W, H);
          if (!frame) { tex.release(); return; }
          totalTexCaptured++;
          totalTexReleased++;
          let res;
          try {
            res = nativeAcc.processPaint(frame, () => {});
            if (frame.settle) frame.settle();
          } finally {
            tex.release();
          }
          if (!slotClosing && !globalClosing && !wc.isDestroyed()) {
            if (res.status === 'ok') {
              sendNativeAck(res);
            } else if (res.status === 'rewind') {
              pendingPaintReq = null;
              sendRewind(res);
            }
          }
          return;
        }
        bmp = macPool.pop();
        if (!bmp || bmp.length !== r.width * r.height * 4) {
          bmp = Buffer.allocUnsafeSlow(r.width * r.height * 4);
          bmp.__pool = macPool;
        }
        const copied = macSurface.copy(tex.textureInfo.handle.ioSurface, bmp, r.x, r.y, r.width, r.height);
        tex.release();
        if (!copied) { macPool.push(bmp); return; }
      } else {
        if (!image) return;
        bmp = image.toBitmap();
      }
      totalTexCaptured++;
      totalTexReleased++;
      const res = nativeAcc.processPaint(bmp, () => {});
      if (macGpu && !bmp.__held && !macPool.includes(bmp)) macPool.push(bmp); // cpu-acc may have returned it
      if (!slotClosing && !globalClosing && !wc.isDestroyed()) {
        if (res.status === 'ok') {
          sendNativeAck(res);
        } else if (res.status === 'rewind') {
          pendingPaintReq = null;
          sendRewind(res);
        }
      }
    };
  }
  let gotTexture = false;
  const onGpuPaint = (e) => {
    if (cpuBackend && !gpuEngine) return; // the CPU backend's handler above takes macOS GPU textures too
    const tex = e.texture;
    if (!tex) {
      // Without DRI3 no paint ever has a texture: say so now instead of after the 30 s watchdog. Later on, an
      // overloaded GPU can miss one; the page asks for that frame again.
      if (arcCapture && !gotTexture && accReady && capturing && !slotClosing && !globalClosing) {
        triggerFatal('Arc zero-copy: Chromium painted without a shared texture (no DRI3 on this display?)');
      }
      return;
    }
    gotTexture = true;
    if (slotClosing || globalClosing || !accReady || !capturing || (!nativeAcc && (!acc || acc.isDestroyed()))) {
      if (onDroppedPaintProbe && !slotClosing && !globalClosing) onDroppedPaintProbe(performance.now());
      try { tex.release(); } catch {}
      return;
    }
    const tokenId = ++nextCaptureSeq;
    totalTexCaptured++;
    activeTextures.set(tokenId, { tex, released: false });
    if (activeTextures.size > maxActiveTextures) maxActiveTextures = activeTextures.size;
    if (activeTextures.size > maxActivePoolTokens) {
      releaseCaptureToken(tokenId, 'poolOverflow');
      triggerFatal('seek2mp4 shared texture pool bound exceeded: active=' + activeTextures.size + ' cap=' + maxActivePoolTokens);
      return;
    }
    if (nativeAcc) {
      const handle = tex.textureInfo && tex.textureInfo.handle;
      const ntHandle = arcCapture
        ? tex.textureInfo
        : (macVt
            ? (handle && handle.ioSurface && { ioSurface: handle.ioSurface, ...tex.textureInfo.visibleRect })
            : (handle && handle.ntHandle));
      if (!ntHandle) {
        releaseCaptureToken(tokenId, 'missingNtHandle');
        return;
      }
      const res = nativeAcc.processPaint(ntHandle, () => {
        releaseCaptureToken(tokenId, 'nativeGpuDone');
      });
      if (!slotClosing && !globalClosing && !wc.isDestroyed()) {
        if (res.status === 'ok') {
          sendNativeAck(res);
        } else if (res.status === 'rewind') {
          pendingPaintReq = null;
          sendRewind(res);
        }
      }
      return;
    }
    const req = pendingPaintReq;
    const useAsyncMarker = Boolean(req && req.canEarlyUnblock);
    const shouldUnblock = Boolean(
      req
      && !req.consumed
      && req.canEarlyUnblock
      && activeTextures.size <= req.maxInFlight
    );
    if (req && !req.consumed) req.consumed = true;

    let imp = null;
    try {
      imp = sharedTexture.importSharedTexture({
        textureInfo: tex.textureInfo,
        allReferencesReleased: () => {
          releaseCaptureToken(tokenId, 'allReferencesReleased');
        }
      });
    } catch {
      releaseCaptureToken(tokenId, 'importFailed');
      return;
    }

    if (shouldUnblock && !slotClosing && !globalClosing && !wc.isDestroyed() && pendingPaintReq === req) {
      wc.send('ctrl', { type: 'captured', id: req.id, epoch: req.epoch });
    }

    const myImp = imp;
    const mySyncMarker = !useAsyncMarker;
    sendChain = sendChain.then(async () => {
      try {
        if (!slotClosing && !globalClosing && acc && !acc.isDestroyed()) {
          await sharedTexture.sendSharedTexture(
            { frame: acc.webContents.mainFrame, importedSharedTexture: myImp },
            { captureSeq: tokenId, syncMarker: mySyncMarker }
          );
        }
      } catch {} finally {
        try { myImp.release(); } catch {}
      }
    });
  };
  let nativeVideoHandler = null;
  const attachSourceWebContents = (targetWc) => {
    pageFileAccess.onPageFileWarning(targetWc.id, addPageLoadWarning);
    targetWc.setFrameRate(curPaintRate);
    idlePumpHandlers.set(targetWc.id, idlePumpHandler);
    if (nativeVideoHandler) nativeVideoHandlers.set(targetWc.id, nativeVideoHandler);
    targetWc.on('render-process-gone', (_e, details) => {
      if (targetWc === wc && !slotClosing && !globalClosing) triggerFatal('seek2mp4 source renderer crashed: ' + details.reason);
    });
    if (onCpuPaint) targetWc.on('paint', onCpuPaint);
    targetWc.on('paint', onGpuPaint);
  };
  attachSourceWebContents(wc);
  onNativeFatal = (err) => triggerFatal(err || 'seek2mp4 native D3D11 accumulator fatal error');

  const onPaintedReq = (e, info) => {
    if (e.sender !== wc) return;
    if (info && typeof info.id === 'number') {
      pendingPaintReq = {
        id: info.id,
        epoch: typeof info.epoch === 'number' ? info.epoch : 0,
        canEarlyUnblock: Boolean(info.canEarlyUnblock),
        maxInFlight: typeof info.maxInFlight === 'number' ? info.maxInFlight : effectiveMaxInFlight,
        consumed: false
      };
    }
  };
  const onInvalidate = (e) => {
    if (e.sender !== wc) return;
    if (!slotClosing && !globalClosing && !wc.isDestroyed()) wc.invalidate();
  };
  const onReuseFrame = (e, info) => {
    if (e.sender !== wc) return;
    if (!info || typeof info.id !== 'number') return;
    if (slotClosing || globalClosing || !accReady || !capturing || !nativeAcc || typeof nativeAcc.repeatPaint !== 'function') {
      if (!slotClosing && !globalClosing && !wc.isDestroyed()) {
        wc.send('ctrl', { type: 'reuse-fallback', id: info.id, epoch: info.epoch });
      }
      return;
    }
    const res = nativeAcc.repeatPaint(info.id, info.epoch);
    if (!slotClosing && !globalClosing && !wc.isDestroyed()) {
      if (res && res.status === 'ok') {
        if (shmPolling) {
          shmRead = { id: res.id, epoch: res.epoch };
          if (shmWaiter && res.id >= shmWaiter.id) releaseShmWaiter(true);
        }
        sendNativeAck(res);
      } else if (!res || (res.status !== 'fatal' && res.status !== 'ignore')) {
        wc.send('ctrl', { type: 'reuse-fallback', id: info.id, epoch: info.epoch });
      }
    }
  };
  ipcMain.on('seek2mp4-painted-req', onPaintedReq);
  ipcMain.on('seek2mp4-invalidate', onInvalidate);
  ipcMain.on('seek2mp4-reuse-frame', onReuseFrame);

  // Atlas: load electron/atlas.html, then give every cell what prepareSourcePage gives the page:
  // window.ready, the seek adapter, loaded fonts, the size CSS and the marker pixels. The host's
  // window.__mk / __mk2 fan out to every cell, so the run loop marks all cells with one write.
  let currentUrl = cfg.url || '';
  let currentSeekMode = cfg.seekMode || 'auto';

  const prepareAtlasPage = async (targetUrl, targetSeekMode) => {
    if (!/^file:/i.test(targetUrl)) {
      throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
    }
    const hostUrl = pathToFileURL(path.join(__dirname, 'atlas.html')).href + '?' + new URLSearchParams({
      cols: String(atlas.cols), rows: String(atlas.rows), w: String(W), h: String(H + 1), src: targetUrl
    }).toString();
    pageSeekModes.set(wc.id, targetSeekMode || 'auto');
    pageFileAccess.setPageFiles(wc.id, targetUrl, targetSeekMode);
    await loadUrlWithTimeout(hostUrl, currentLoadTimeoutMs);
    const atlasReadyMs = currentLoadTimeoutMs;
    const atlasNetCapMs = Math.min(5000, currentLoadTimeoutMs);
    await wc.executeJavaScript(`(async () => {
      await window.__atlasLoaded;
      for (const f of window.__atlasCells) {
        const w = f.contentWindow;
        const hadReady = Boolean(w.ready && typeof w.ready.then === 'function');
        if (hadReady) {
          if (w.__seek2mp4VT && typeof w.__seek2mp4VT.awaitReady === 'function') {
            await w.__seek2mp4VT.awaitReady(w.ready, ${atlasReadyMs});
          } else {
            await w.ready;
          }
        }
        if (w.__seek2mp4VT && typeof w.__seek2mp4VT.awaitNetIdle === 'function') {
          await w.__seek2mp4VT.awaitNetIdle({ quietMs: 50, capMs: ${atlasNetCapMs}, onlyIfInflight: hadReady });
        }
      }
      return 1;
    })()`);
    const adapterOpts = JSON.stringify({ fps: Number(cfg.fps) || 60, mode: targetSeekMode || 'auto', width: W, height: H, macGpu });
    const tryInstallAdapter = () => wc.executeJavaScript(`(async () => {
      let installed = true;
      let warnings = [];
      for (const f of window.__atlasCells) {
        const w = f.contentWindow;
        const r = typeof w.__seek2mp4InstallAdapter === 'function'
          ? await w.__seek2mp4InstallAdapter(${adapterOpts})
          : { installed: typeof w.seek === 'function' };
        if (!r || !r.installed) installed = false;
        else if (r.warnings) warnings = r.warnings;
      }
      return { installed, warnings };
    })()`);
    let adapter = await tryInstallAdapter();
    const deadline = Date.now() + SEEK_GRACE_MS;
    while ((!adapter || !adapter.installed) && Date.now() < deadline) {
      await sleep(50);
      adapter = await tryInstallAdapter();
    }
    if (!adapter || !adapter.installed) {
      throw new Error(`window.seek(t) is not defined on ${targetUrl} (atlas mode, checked ${SEEK_GRACE_MS / 1000}s after the page loaded).`);
    }
    for (const w of adapter.warnings || []) addPageLoadWarning(`seek2mp4: warning — ${w}`);
    const eagerImgs = process.env.SEEK2MP4_EAGER_IMAGES !== '0';
    await wc.executeJavaScript(`(async () => {
      const eager = ${eagerImgs ? 'true' : 'false'};
      const nativeST = (window.__seek2mp4VT && window.__seek2mp4VT.natives && window.__seek2mp4VT.natives.setTimeout) || setTimeout;
      const nativeCT = (window.__seek2mp4VT && window.__seek2mp4VT.natives && window.__seek2mp4VT.natives.clearTimeout) || clearTimeout;
      for (const f of window.__atlasCells) {
        const d = f.contentDocument;
        if (d.fonts && d.fonts.ready) await d.fonts.ready;
        if (eager && d.images && d.images.length > 0) {
          const decodes = [];
          for (const img of d.images) {
            if (img.loading === 'lazy' && (img.currentSrc || img.getAttribute('src') || img.getAttribute('srcset') || (img.parentElement && img.parentElement.tagName === 'PICTURE'))) {
              img.loading = 'eager';
              if (typeof img.decode === 'function') decodes.push(img.decode().catch(() => {}));
            }
          }
          if (decodes.length > 0) {
            let tid = null;
            await Promise.race([
              Promise.allSettled(decodes),
              new Promise((r) => { tid = nativeST(r, 5000); })
            ]);
            if (tid !== null) nativeCT(tid);
          }
        }
      }
      return 1;
    })()`);
    const css =
      `html{position:relative;width:${W}px!important;height:${H}px!important;overflow:hidden!important}`
      + `#__mk{position:fixed;left:0;top:${H}px;width:8px;height:1px;z-index:2147483647;background:rgb(0,0,0);pointer-events:none;view-transition-name:__seek2mp4_mk!important${shmCapture ? ';will-change:transform' : ''}}`
      + '#__mk:popover-open{right:auto;bottom:auto;margin:0;border:0;padding:0;overflow:hidden}'
      + `#__mk2{position:fixed;left:8px;top:${H}px;width:1px;height:1px;z-index:2147483647;background:rgb(0,0,0);pointer-events:none;view-transition-name:__seek2mp4_mk2!important}`
      + `::view-transition-group(__seek2mp4_mk),::view-transition-group(__seek2mp4_mk2){animation:none!important;z-index:2147483647!important}`
      + `::view-transition-image-pair(__seek2mp4_mk),::view-transition-image-pair(__seek2mp4_mk2){animation:none!important}`
      + `::view-transition-old(__seek2mp4_mk),::view-transition-old(__seek2mp4_mk2){display:none!important;animation:none!important}`
      + `::view-transition-new(__seek2mp4_mk),::view-transition-new(__seek2mp4_mk2){animation:none!important;mix-blend-mode:normal!important}`;
    await wc.executeJavaScript(`(() => {
      const mks = [], mk2s = [];
      for (const f of window.__atlasCells) {
        const d = f.contentDocument;
        const s = d.createElement('style'); s.textContent = ${JSON.stringify(css)}; d.documentElement.appendChild(s);
        const m = d.createElement('div'); m.id = '__mk'; d.documentElement.appendChild(m); mks.push(m);
        const p = d.createElement('div'); p.id = '__mk2'; d.documentElement.appendChild(p); mk2s.push(p);
      }
      const fanOut = (els) => ({ style: {
        get background() { return els[0].style.background; },
        set background(v) { for (const el of els) el.style.background = v; }
      } });
      window.__mk = fanOut(mks);
      window.__mk2 = fanOut(mk2s);
      return 1;
    })()`);
  };

  const prepareSourcePage = async (targetUrl = currentUrl, targetSeekMode = currentSeekMode) => {
    if (!targetUrl) return;
    currentUrl = targetUrl;
    pageNeedsPaint = false; // the new page starts with nothing above the marker
    currentSeekMode = targetSeekMode || 'auto';
    pageUsesWebgl = false;
    pageUsesCanvasToCanvas = false;
    pageHasSdftText = false;
    activeSegUnsplittable = false;
    activeWorkers = 1;
    preparingPage = true;
    pageLoadWarnings = [];
    pageLoadWarningSet = new Set();
    idlePumpUsedInPrepare = false;
    idlePumpFrames.clear();
    setPaintRateFast(computePaintRate());
    try {
    if (atlas) {
      await prepareAtlasPage(targetUrl, currentSeekMode);
    } else {
    if (cfg.transparent && srcWindowLoadedOnce) {
      // Chromium offscreen transparent windows lose their transparent clear surface across
      // cross-document loadURL navigations (opaque on Linux headless, stale backbuffers on macOS).
      stopShmCapture();
      if (shmFrames) shmFrames.close();
      const prevSrc = src;
      const prevWcId = wc.id;
      nativeVideoHandlers.delete(prevWcId);
      pageSeekModes.delete(prevWcId);
      pageFileAccess.forgetPageFiles(prevWcId);
      idlePumpHandlers.delete(prevWcId);
      src = createSourceWindow();
      wc = src.webContents;
      attachSourceWebContents(wc);
      try { if (prevSrc && !prevSrc.isDestroyed()) prevSrc.destroy(); } catch {}
    }
    pageSeekModes.set(wc.id, currentSeekMode);
    pageFileAccess.setPageFiles(wc.id, targetUrl, currentSeekMode);
    const eagerImgs = process.env.SEEK2MP4_EAGER_IMAGES !== '0';
    const eagerImagesJs = eagerImgs
      ? `if (document.images && document.images.length > 0) {
          const __decodes = [];
          for (const __img of document.images) {
            if (__img.loading === 'lazy' && (__img.currentSrc || __img.getAttribute('src') || __img.getAttribute('srcset') || (__img.parentElement && __img.parentElement.tagName === 'PICTURE'))) {
              __img.loading = 'eager';
              if (typeof __img.decode === 'function') __decodes.push(__img.decode().catch(() => {}));
            }
          }
          if (__decodes.length > 0) {
            const __st = (window.__seek2mp4VT && window.__seek2mp4VT.natives && window.__seek2mp4VT.natives.setTimeout) || setTimeout;
            const __ct = (window.__seek2mp4VT && window.__seek2mp4VT.natives && window.__seek2mp4VT.natives.clearTimeout) || clearTimeout;
            let __tid = null;
            await Promise.race([
              Promise.allSettled(__decodes),
              new Promise((r) => { __tid = __st(r, 5000); })
            ]);
            if (__tid !== null) __ct(__tid);
          }
        }`
      : '';
    const css =
      `html{position:relative;width:${W}px!important;height:${H}px!important;overflow:hidden!important}`
      + `#__mk{position:fixed;left:0;top:${H}px;width:8px;height:1px;z-index:2147483647;background:rgb(0,0,0);pointer-events:none;view-transition-name:__seek2mp4_mk!important${shmCapture ? ';will-change:transform' : ''}}`
      + '#__mk:popover-open{right:auto;bottom:auto;margin:0;border:0;padding:0;overflow:hidden}'
      + `#__mk2{position:fixed;left:8px;top:${H}px;width:1px;height:1px;z-index:2147483647;background:rgb(0,0,0);pointer-events:none;view-transition-name:__seek2mp4_mk2!important}`
      + `::view-transition-group(__seek2mp4_mk),::view-transition-group(__seek2mp4_mk2){animation:none!important;z-index:2147483647!important}`
      + `::view-transition-image-pair(__seek2mp4_mk),::view-transition-image-pair(__seek2mp4_mk2){animation:none!important}`
      + `::view-transition-old(__seek2mp4_mk),::view-transition-old(__seek2mp4_mk2){display:none!important;animation:none!important}`
      + `::view-transition-new(__seek2mp4_mk),::view-transition-new(__seek2mp4_mk2){animation:none!important;mix-blend-mode:normal!important}`;
    const adapterOpts = JSON.stringify({
      fps: Number(cfg.fps) || 60,
      subframes: Math.max(1, Number(cfg.vtSteps || cfg.sub || cfg.subframes) || 1),
      mode: currentSeekMode || 'auto',
      width: W,
      height: H,
      macGpu
    });
    const readyTimeoutMs = currentLoadTimeoutMs;
    const fontsTimeoutMs = Math.min(10000, currentLoadTimeoutMs);
    const netIdleCapMs = Math.min(5000, currentLoadTimeoutMs);
    const awaitFontsReadyJs = `if (document.fonts && document.fonts.ready) {
      const __fst = (window.__seek2mp4VT && window.__seek2mp4VT.natives && window.__seek2mp4VT.natives.setTimeout) || setTimeout;
      const __fct = (window.__seek2mp4VT && window.__seek2mp4VT.natives && window.__seek2mp4VT.natives.clearTimeout) || clearTimeout;
      let __ftid = null;
      try {
        await Promise.race([
          document.fonts.ready,
          new Promise((_, __frej) => {
            __ftid = __fst(() => __frej(new Error('document.fonts.ready timed out after ${fontsTimeoutMs} ms (use --load-timeout <ms> to increase).')), ${fontsTimeoutMs});
          })
        ]);
      } finally {
        if (__ftid !== null) __fct(__ftid);
      }
    }`;
    srcWindowLoadedOnce = true;
    await loadUrlWithTimeout(targetUrl, currentLoadTimeoutMs);
    const cssPromise = wc.insertCSS(css);
    const parsedSeek = require('./page-hosts.cjs').parseSeekMode(currentSeekMode || 'auto');
    const fxWait = ['auto', 'fx-bridge'].includes(parsedSeek.mode);
    // --element / --click (and the automatic play click): applied once the driver is known, at
    // virtual time 0, before fonts settle and before the first frame.
    const prepOpts = JSON.stringify({
      element: parsedSeek.element,
      click: parsedSeek.click,
      mode: parsedSeek.mode,
      transparent: Boolean(cfg.transparent)
    });
    const prepJs = (driverExpr) => `(typeof window.__seek2mp4PreparePage === 'function'
      ? window.__seek2mp4PreparePage(Object.assign(${prepOpts}, { driver: ${driverExpr} })) : null)`;
    let adapter = await wc.executeJavaScript(`(async () => {
      let __readyP = (window.ready && typeof window.ready.then === 'function') ? window.ready : null;
      let __fxReady = false;
      // window.__fx bridge published but not ready yet (async init): wait for an __fx with
      // ready === true like for window.ready, so timers run while the page clock stays at 0.
      if (!__readyP && ${fxWait} && window.__fx && window.__fx.bridge === 1 && window.__fx.ready !== true) {
        const __nst = (window.__seek2mp4VT && window.__seek2mp4VT.natives && window.__seek2mp4VT.natives.setTimeout) || setTimeout;
        __readyP = new Promise((__res) => {
          const __poll = () => { const __f = window.__fx; if (__f && __f.ready === true) __res(); else __nst(__poll, 10); };
          __poll();
        });
        __fxReady = true;
      }
      const __hadReady = Boolean(__readyP);
      if (__hadReady) {
        if (window.__seek2mp4VT && typeof window.__seek2mp4VT.awaitReady === 'function') {
          try {
            await window.__seek2mp4VT.awaitReady(__readyP, ${readyTimeoutMs});
          } catch (__e) {
            if (__fxReady) throw new Error('window.__fx.ready did not become true within ${readyTimeoutMs} ms (the page published window.__fx = { bridge: 1, ready: false } and its init never finished; use --load-timeout <ms> to wait longer).');
            throw __e;
          }
        } else {
          let __rtid = null;
          try {
            await Promise.race([
              __readyP,
              new Promise((_, __rrej) => {
                __rtid = setTimeout(() => __rrej(new Error('window.ready timed out after ${readyTimeoutMs} ms (use --load-timeout <ms> to increase).')), ${readyTimeoutMs});
              })
            ]);
          } finally {
            if (__rtid !== null) clearTimeout(__rtid);
          }
        }
      }
      let __netIdleRes = null;
      if (window.__seek2mp4VT && typeof window.__seek2mp4VT.awaitNetIdle === 'function') {
        __netIdleRes = await window.__seek2mp4VT.awaitNetIdle({ quietMs: 50, capMs: ${netIdleCapMs}, onlyIfInflight: __hadReady });
      }
      const res = await window.__seek2mp4InstallAdapter(${adapterOpts});
      if (res) res._netIdle = __netIdleRes;
      if (res && res.installed) {
        res._prep = ${prepJs('res.driver')};
        ${awaitFontsReadyJs}
        ${eagerImagesJs}
        const d = document.createElement('div'); d.id = '__mk'; document.documentElement.appendChild(d); window.__mk = d;
        const p = document.createElement('div'); p.id = '__mk2'; document.documentElement.appendChild(p); window.__mk2 = p;
        if (typeof window.__seek2mp4SyncNativeVideoRect === 'function') await window.__seek2mp4SyncNativeVideoRect();
        res._finalized = true;
      }
      return res;
    })()`);
    if (adapter && adapter._netIdle && adapter._netIdle.timedOut) {
      addPageLoadWarning(`seek2mp4: warning — initial network requests did not settle within ${netIdleCapMs} ms on ${targetUrl} (proceeding with capture).`);
    }
    if (!adapter || !adapter.installed) {
      const tryInstallAdapter = () => wc.executeJavaScript(
        'window.__seek2mp4InstallAdapter(' + adapterOpts + ')'
      );
      const deadline = Date.now() + SEEK_GRACE_MS;
      let pollMs = 2;
      while ((!adapter || !adapter.installed) && Date.now() < deadline) {
        await sleep(pollMs);
        pollMs = Math.min(50, pollMs * 2);
        adapter = await tryInstallAdapter();
      }
    }
    if (!adapter || !adapter.installed) {
      let diag = '';
      try {
        const info = await wc.executeJavaScript(`(() => {
          const m = window.__seek2mp4VT ? window.__seek2mp4VT.getMetrics() : null;
          return {
            rafCalls: m ? m.rafCalls : 0,
            timerCalls: m ? m.timerCalls : 0,
            errors: m ? m.errors : [],
            videos: document.querySelectorAll('video').length,
            waapi: typeof document.getAnimations === 'function' ? document.getAnimations().length : 0,
            smil: document.querySelectorAll('svg animate, svg animateTransform, svg animateMotion, svg set').length,
            fx: (window.__fx && typeof window.__fx === 'object')
              ? 'bridge=' + String(window.__fx.bridge) + ' ready=' + String(window.__fx.ready) + ' seek=' + typeof window.__fx.seek
              : ''
          };
        })()`);
        diag = ` [signals: raf=${info.rafCalls}, timers=${info.timerCalls}, waapi=${info.waapi}, smil=${info.smil}, videos=${info.videos}`
          + (info.fx ? `, __fx: ${info.fx}` : '')
          + (info.errors && info.errors.length > 0 ? `; JS errors: ${info.errors.join('; ')}` : '')
          + ']';
      } catch {}
      throw new Error(
        `window.seek(t) is not defined and no animation driver was detected on ${targetUrl} (checked ${SEEK_GRACE_MS / 1000}s after load).${diag} `
        + 'Define window.seek(t), use rAF/timers/WAAPI/<video>/Remotion/HyperFrames, or pass --allow-static to render a static page.'
      );
    }

    currentSeekDriver = (adapter && adapter.driver) ? String(adapter.driver) : 'window.seek';
    for (const w of adapter.warnings || []) addPageLoadWarning(`seek2mp4: warning — ${w}`);

    if (!adapter._finalized) {
      await Promise.all([
        cssPromise,
        wc.executeJavaScript(`(async () => {
          window.__seek2mp4LastPrep = ${prepJs(JSON.stringify(adapter.driver || null))};
          ${awaitFontsReadyJs}
          ${eagerImagesJs}
          const d = document.createElement('div'); d.id = '__mk'; document.documentElement.appendChild(d); window.__mk = d;
          const p = document.createElement('div'); p.id = '__mk2'; document.documentElement.appendChild(p); window.__mk2 = p;
          if (typeof window.__seek2mp4SyncNativeVideoRect === 'function') await window.__seek2mp4SyncNativeVideoRect();
          return 1;
        })()`)
      ]);
      adapter._prep = await wc.executeJavaScript('window.__seek2mp4LastPrep || null');
    } else {
      await cssPromise;
    }
    if (adapter._prep && adapter._prep.autoClicked) {
      addPageLoadWarning(`seek2mp4: the page looks like a paused player: clicked ${adapter._prep.autoClicked} at time 0 (pass --click <selector> to choose another control, or --click none to turn this off).`);
    }
    }
    const needFlush = idlePumpUsedInPrepare;
    preparingPage = false;
    idlePumpUsedInPrepare = false;
    idlePumpFrames.clear();
    setPaintRateFast(computePaintRate());
    if (needFlush) await flushCaptureRateAfterIdlePump();
    } finally {
      preparingPage = false;
      idlePumpUsedInPrepare = false;
      idlePumpFrames.clear();
      setPaintRateFast(computePaintRate());
    }
  };

  let bootAccPromise = null;
  nativeVideoHandler = async (req) => {
    if (!req || typeof req !== 'object') return { ok: false };
    if (bootAccPromise) { try { await bootAccPromise; } catch { return { ok: false }; } }
    if (!nativeAcc || !nativeAcc.nvencActive || atlas) return { ok: false };
    if (req.op === 'open') return nativeAcc.openNativeVideo(req);
    if (req.op === 'rect') return { ok: nativeAcc.updateNativeVideoRect(req) };
    if (req.op === 'close') { nativeAcc.closeNativeVideo(); return { ok: true }; }
    return { ok: false };
  };
  nativeVideoHandlers.set(wc.id, nativeVideoHandler);

  // Start page load FIRST, then yield one tick before initializing native D3D11/NVENC so
  // Chromium's network/renderer loadURL runs concurrently with D3D11/NVENC initialization.
  const pageReadyPromise = prepareSourcePage();

  const bootAcc = async () => {
    if (process.env.SEEK2MP4_ASYNC_INIT === '0') {
      await new Promise((r) => setImmediate(r));
    }
    const blurMode = cfg.blurMode === 'optical-flow' ? 'optical-flow' : 'subframe';
    const shutter = typeof cfg.shutter === 'number' ? cfg.shutter : 0.5;
    if (cpuBackend && atlas) throw new Error('--atlas needs the Windows GPU backend (this machine uses the CPU backend).');
    if (cfg.encoder === 'vt' && !macVt) throw new Error('--encoder vt needs macOS GPU capture, which is off for this render.');
    nativeAcc = await createNativeAccumulator({
      addonOverride: arcCapture ? createArcAddon() : (macVt ? createVtAddon() : (cpuBackend ? createCpuAddon() : null)),
      W,
      H,
      sub,
      ditherSeed: cfg.ditherSeed,
      transparent: Boolean(cfg.transparent),
      holdFrames: Boolean(cfg.holdFrames),
      macGpu,
      encoder: cfg.encoder || 'nvenc',
      fps: Number(cfg.fps) || 60,
      qp: Number.isFinite(Number(cfg.qp)) ? Number(cfg.qp) : 11,
      preset: cfg.preset || 'balanced',
      atlasCols: atlas ? atlas.cols : 1,
      atlasRows: atlas ? atlas.rows : 1,
      blurMode,
      shutter,
      onFfmpegSpawn: (info) => {
        if (info && info.pid) {
          emit({
            type: 'ffmpeg',
            pid: info.pid,
            segIndex: typeof info.segIndex === 'number' ? info.segIndex : activeSegIndex,
            ...(typeof info.segEpoch === 'number' ? { segEpoch: info.segEpoch } : {})
          });
        }
      },
      onProgress: (frame) => emitProgress(frame),
      onDrainDone: (d) => { if (onNativeDrainDone) onNativeDrainDone(d); },
      onLiveChunk: (chunk) => { emit({ type: 'seg-chunk', segIndex: chunk.segIndex, chunk }); },
      onFatal: (err) => { if (onNativeFatal) onNativeFatal(err); },
      onPaintResult: (res) => {
        if (!res || slotClosing || globalClosing || wc.isDestroyed()) return;
        if (res.status === 'ok') {
          sendNativeAck(res);
        } else if (res.status === 'rewind') {
          pendingPaintReq = null;
          sendRewind(res);
        }
      }
    });
    if (nativeAcc) {
      accReady = true;
      return { ok: true, gpuRenderer: nativeAcc.gpuRenderer };
    }
    if (blurMode === 'optical-flow') throw new Error('--blur-mode optical-flow (--nvof) requires the native D3D11 addon (native/seek2mp4_gpu.node) on an NVIDIA Turing+ or AMD GPU.');
    if (atlas) throw new Error('SEEK2MP4_ATLAS needs the native D3D11 addon (native/seek2mp4_gpu.node).');

    acc = new BrowserWindow({
      show: false,
      width: 16,
      height: 16,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });
    const accWc = acc.webContents;
    accWc.on('render-process-gone', (_e, details) => {
      if (!slotClosing && !globalClosing) void failAndExit(new Error('seek2mp4 accumulator renderer crashed: ' + details.reason), slotId);
    });
    const accLoaded = new Promise((resolve) => {
      const onLoaded = (ev, info) => {
        if (ev.sender !== accWc) return;
        ipcMain.removeListener('acc-loaded', onLoaded);
        resolve(info);
      };
      ipcMain.on('acc-loaded', onLoaded);
    });
    const accLoadPromise = acc.loadFile(path.join(__dirname, 'acc.html'));

    ipcMain.on('ff-spawn', (ev, info) => {
      if (ev.sender !== accWc) return;
      if (info && info.pid) {
        emit({
          type: 'ffmpeg',
          pid: info.pid,
          segIndex: typeof info.segIndex === 'number' ? info.segIndex : activeSegIndex,
          ...(typeof info.segEpoch === 'number' ? { segEpoch: info.segEpoch } : {})
        });
      }
    });
    ipcMain.on('acc-progress', (ev, info) => {
      if (ev.sender !== accWc) return;
      if (info && typeof info.frame === 'number') emitProgress(info.frame);
    });
    ipcMain.on('acc-fatal', (ev, info) => {
      if (ev.sender !== accWc) return;
      triggerFatal(info?.error || 'seek2mp4 accumulator fatal error');
    });
    ipcMain.on('acc-ack', (ev, m) => {
      if (ev.sender !== accWc) return;
      if (!m || slotClosing || globalClosing || wc.isDestroyed()) return;
      if (m.status === 'ok') {
        noteAccepted(m.id, m.epoch);
        recordFrameAck(m.id);
        wc.send('ctrl', { type: 'ack', id: m.id, epoch: m.epoch, done: m.done });
      } else if (m.status === 'copied') {
        wc.send('ctrl', { type: 'copied', id: m.id, epoch: m.epoch });
      } else if (m.status === 'rewind') {
        pendingPaintReq = null;
        sendRewind(m);
      }
    });

    await accLoadPromise;
    accWc.stopPainting();
    const info = await accLoaded;
    if (!info || !info.ok) {
      throw new Error('seek2mp4 accumulator failed to initialize: ' + (info?.error || 'unknown error'));
    }
    if (!isHardwareRenderer(info.gpuRenderer)) {
      throw new Error('seek2mp4 requires a hardware GPU (got WebGL renderer: ' + (info.gpuRenderer || 'missing') + ')');
    }
    const accInit = new Promise((resolve) => {
      const onInit = (ev, ii) => {
        if (ev.sender !== accWc) return;
        ipcMain.removeListener('acc-init', onInit);
        resolve(ii);
      };
      ipcMain.on('acc-init', onInit);
    });
    accWc.send('init', {
      W,
      H,
      sub,
      ditherSeed: cfg.ditherSeed,
      markerRingSize: Math.max(4, effectiveMaxInFlight)
    });
    const initInfo = await accInit;
    if (!initInfo || !initInfo.ok) {
      throw new Error('seek2mp4 accumulator init failed: ' + (initInfo?.error || 'unknown error'));
    }
    accReady = true;
    return info;
  };

  bootAccPromise = bootAcc();
  const [loadInfo] = await Promise.all([bootAccPromise, pageReadyPromise]);
  if (cfg.expectedDirectNvenc && (!nativeAcc || !nativeAcc.nvencActive)) {
    const err = new Error('GPU_MISMATCH: cached setup expected Direct NVENC, but worker could not initialize it');
    err.code = 'GPU_MISMATCH';
    throw err;
  }
  if (cfg.expectedGpuRenderer && stripRendererFeatures(loadInfo.gpuRenderer) !== stripRendererFeatures(cfg.expectedGpuRenderer)) {
    const err = new Error(`GPU_MISMATCH: cached setup expected "${cfg.expectedGpuRenderer}", but worker initialized "${loadInfo.gpuRenderer}"`);
    err.code = 'GPU_MISMATCH';
    throw err;
  }

  const verifyFinish = (fin, expectedFrames) => {
    if (fin.fatalError) throw new Error(fin.fatalError);
    if (fin.code !== 0) throw new Error(`ffmpeg exited with code ${fin.code}${fin.err ? ': ' + fin.err.trim() : ''}`);
    if (
      typeof fin.syncsCreated === 'number'
      && (fin.syncsCreated !== fin.syncsDeleted || fin.syncsLive !== 0)
    ) {
      throw new Error(`seek2mp4 WebGL fenceSync imbalance: created=${fin.syncsCreated}, deleted=${fin.syncsDeleted}, live=${fin.syncsLive}`);
    }
    if (fin.frames !== expectedFrames || fin.subframes !== expectedFrames * sub) {
      throw new Error(`seek2mp4 segment frame mismatch: expected ${expectedFrames} frames (${expectedFrames * sub} subframes), got ${fin.frames} (${fin.subframes})`);
    }
  };

  const waitNativeRaf = () => wc.executeJavaScript(`new Promise((res) => {
    const nraf = window.__seek2mp4VT ? window.__seek2mp4VT.natives.raf : requestAnimationFrame;
    nraf(() => res(1));
  })`);
  const purgeGpuMemory = async () => {
    if (slotClosing || globalClosing || wc.isDestroyed()) return;
    // resetCompositorForNextSegment already waited 2 native rAFs; 1 drain rAF + critical pressure
    // + 5 ms async GPU-process settle + 1 rAF clears GrAtlasManager deterministically.
    await waitNativeRaf();
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Memory.simulatePressureNotification', { level: 'critical' });
    await sleep(5);
    await waitNativeRaf();
    processGpuAtlasDirty = false;
  };

  const warmupAt = async (t0, segGen) => {
    const seekArg = Array.isArray(t0) ? JSON.stringify(t0) : String(Number(t0));
    const genNum = Number(segGen) || 0;
    await wc.executeJavaScript(`(async () => {
      if (typeof window.__seek2mp4StopIdlePump === 'function') window.__seek2mp4StopIdlePump();
      if (typeof window.__seek2mp4ResetSegState === 'function') window.__seek2mp4ResetSegState(${genNum});
      const nraf = window.__seek2mp4VT ? window.__seek2mp4VT.natives.raf : requestAnimationFrame;
      if (window.__mk) window.__mk.style.background = 'rgb(0,0,0)';
      await Promise.resolve(window.seek(${seekArg}));
      if (typeof window.__seek2mp4FlushCompositeTransforms === 'function') window.__seek2mp4FlushCompositeTransforms();
      await new Promise((res) => nraf(() => nraf(() => res(1))));
      return 1;
    })()`);
  };

  const purgeAndWarmupAt = async (t0) => {
    if (processGpuAtlasDirty) {
      await withFrameTimeout(purgeGpuMemory(), 'gpu purge');
    }
    activeSegGen++;
    activeSegUnsplittable = false;
    await withFrameTimeout(warmupAt(t0, activeSegGen), 'warm-up');
    setPaintRateFast(computePaintRate());
  };

  // Seek the DOM to the incoming segment start time t0 BEFORE tearing down and rebuilding
  // compositor layers (display:none -> display:prev). Otherwise Chromium re-creates GPU layers
  // using stale transforms from the end of the previous segment, snapping subpixel tile/text
  // rasterization differently between warm run 1 (segSeq===0) and warm run 2+ (segSeq>=1).
  // Recovery for a page compositor that stops producing frames during a segment reset: the reset
  // hides <body> and waits for two native requestAnimationFrame callbacks, and sometimes neither ever
  // runs. The one known cause is a <video> that was hidden before its first picture, which Chromium
  // then waits for without a limit; media-seek.cjs (hideVideosFromStart) keeps that from happening,
  // except for a <video> in a shadow tree. invalidate(), setFrameRate() and
  // stopPainting()/startPainting() do not bring frames back; resizing the offscreen window by 1 px and
  // back usually does, within ~150 ms (it allocates a new compositor surface). Only a reset waiting for
  // frames (not one still in window.seek or a virtual-time fast-forward) for COMPOSITOR_KICK_AFTER_MS
  // is kicked.
  //
  // The renderer applies the restored size asynchronously, so a kick is not done when setSize()
  // returns: until the page sees its own size again, window.seek(t) can lay out from the wrong
  // viewport (examples/dom-motion.html reads clientHeight) and the paint still carries a valid
  // marker, and the reset may have rebuilt the layers at the wrong size. So after a kick the worker
  // waits for innerWidth/innerHeight to match the window again and then runs the reset once more
  // from t0, the same state an unkicked reset leaves; output stays byte-identical.
  // SEEK2MP4_TEST_KICK_COMPOSITOR=late (tests only) kicks once at every reset and restores the size
  // 120 ms later without waiting for it, which is how a slow renderer looks from here.
  let compositorKicks = 0;
  const COMPOSITOR_KICK_AFTER_MS = 2000;
  const COMPOSITOR_KICK_MAX = 3;
  const COMPOSITOR_RESET_ROUNDS = 5;
  const testKick = process.env.SEEK2MP4_TEST_KICK_COMPOSITOR === 'late';
  let ownViewport = null; // [innerWidth, innerHeight] the page sees at the window's real size
  const kickCompositor = async () => {
    if (!ownViewport) ownViewport = await wc.executeJavaScript('[innerWidth, innerHeight]');
    compositorKicks++;
    const [w, h] = src.getSize();
    src.setSize(w, h + 1);
    if (testKick) {
      setTimeout(() => { if (!src.isDestroyed()) src.setSize(w, h); }, 120);
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
    if (!src.isDestroyed()) src.setSize(w, h);
  };
  const waitForOwnViewport = async () => {
    const deadline = Date.now() + 5000;
    for (;;) {
      if (slotClosing || globalClosing || wc.isDestroyed()) return;
      const [vw, vh] = ownViewport;
      const ok = await wc.executeJavaScript(`innerWidth === ${vw} && innerHeight === ${vh}`);
      if (ok) return;
      if (Date.now() > deadline) {
        throw new Error(`seek2mp4: the page did not return to ${vw}x${vh} after a compositor kick`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  // Captures subframes `times` of the current page into the engine's open segment. Two things load the
  // page again on the way; the engine and its encoder keep the frames they have:
  // - Chromium drops a frame now and then on a busy machine. Pages with a stateless seek(t) go back to
  //   it, but a page on the virtual clock cannot.
  // - The GPU process died, and every canvas of the page is blank (onChildGone).
  // The new page is stepped from the start of the segment to the first missing frame and goes on there.
  const capturePage = async ({ times, sub: steps, frames, epoch, maxInFlight: depth, sharedMemory = false, canReuseFrame = false, lockstepFirstFrame = false, layerTime = times[0] }) => {
    engineNext = { idx: 0, epoch };
    segReplays = 0;
    let useShm = false;
    // Another worker may have taken over the end of the segment (onTruncateApply).
    const framesLeft = () => (activeCoopChunk ? Math.min(frames, activeCoopChunk.actualLocalFrames) : frames);
    const timesLeft = () => (framesLeft() < frames ? times.slice(0, framesLeft() * steps) : times);
    const mustReplay = () => pageLostGpu() && segReplays < MAX_PAGE_REPLAYS && engineNext.idx < timesLeft().length;
    const startCapture = async () => {
      useShm = sharedMemory && await prepareShmCapture();
      segSharedMemory = useShm;
      capturing = true;
      if (useShm) {
        shmRead = { id: engineNext.idx, epoch: engineNext.epoch };
        startShmCapture();
      }
    };
    const runPage = () => {
      const ended = new Promise((resolve) => {
        endPageRun = () => {
          if (!mustReplay()) return; // every frame is taken: the next segment loads the page again
          capturing = false;
          stopShmCapture();
          if (!wc.isDestroyed()) wc.send('ctrl', { type: 'replay' });
          resolve({ replay: true });
        };
      });
      if (mustReplay()) return { replay: true };
      return Promise.race([
        wc.executeJavaScript(
          'window.__runSegment(' + JSON.stringify({
            times: timesLeft(),
            startIdx: engineNext.idx,
            canReplay: segReplays < MAX_PAGE_REPLAYS,
            sub: steps,
            frames: framesLeft(),
            // One frame at a time after a second loss: a lost frame is then drawn again, never overtaken.
            maxInFlight: segReplays > 1 ? 1 : (useShm ? Math.min(2, depth) : depth),
            sharedFrames: useShm,
            initialEpoch: engineNext.epoch,
            nativeMode: Boolean(nativeAcc),
            canReuseFrame,
            lockstepFirstFrame
          }) + ')'
        ),
        ended,
        fatalPromise
      ]);
    };
    const replayPage = async () => {
      segReplays++;
      capturing = false;
      stopShmCapture();
      rejectPendingTruncate();
      await waitActiveTexturesDrained(500);
      const workers = activeWorkers;
      inSegment = false;
      if (nativeAcc && typeof nativeAcc.closeNativeVideo === 'function') nativeAcc.closeNativeVideo();
      await Promise.race([prepareSourcePage(currentUrl, currentSeekMode), fatalPromise]);
      activeWorkers = workers;
      inSegment = true;
      await withFrameTimeout(resetCompositorForNextSegment(layerTime), 'segment reset');
      await purgeAndWarmupAt(layerTime);
      await Promise.race([
        wc.executeJavaScript('window.__seek2mp4ReplayFrames(' + JSON.stringify(times.slice(0, engineNext.idx)) + ')'),
        fatalPromise
      ]);
      pendingPaintReq = null;
    };
    try {
      for (;;) {
        if (mustReplay()) { await replayPage(); continue; }
        await startCapture();
        killGpuAt = testKillGpu.shift() || 0;
        const stats = await runPage();
        if (!stats || !stats.replay) return stats;
        await replayPage();
      }
    } finally {
      endPageRun = null;
    }
  };
  // The page did not answer a request to end its segment earlier.
  const rejectPendingTruncate = () => {
    const meta = pendingTruncateMeta;
    if (!meta) return;
    pendingTruncateMeta = null;
    emit({ type: 'truncate-ack', reqId: meta.reqId, segIndex: meta.segIndex, chunkId: meta.chunkId, accepted: false });
  };

  const resetCompositorForNextSegment = async (t0) => {
    if (atlas) return resetCompositorInner(t0);
    // The reset after a kick can lose its frames too, so it is watched like the first one.
    for (let round = 0; round < COMPOSITOR_RESET_ROUNDS; round++) {
      const kicks = await resetCompositorWithKicks(t0, testKick && round === 0);
      if (kicks === 0) return;
      await waitForOwnViewport();
    }
    await resetCompositorInner(t0);
  };
  const resetCompositorWithKicks = async (t0, kickAnyway) => {
    const work = resetCompositorInner(t0);
    let settled = false;
    work.then(() => { settled = true; }, () => { settled = true; });
    let kicks = 0;
    let waitingSince = 0;
    if (kickAnyway) {
      kicks++;
      await kickCompositor();
    }
    while (!settled && kicks < COMPOSITOR_KICK_MAX) {
      await Promise.race([work.catch(() => {}), new Promise((r) => setTimeout(r, 250))]);
      if (settled || slotClosing || globalClosing || wc.isDestroyed()) break;
      let stage = '';
      try { stage = await wc.executeJavaScript('window.__seek2mp4ResetStage || ""'); } catch { break; }
      if (settled) break;
      if (stage !== 'frames') { waitingSince = 0; continue; }
      if (!waitingSince) { waitingSince = Date.now(); continue; }
      if (Date.now() - waitingSince < COMPOSITOR_KICK_AFTER_MS) continue;
      kicks++;
      await kickCompositor();
      waitingSince = Date.now();
    }
    await work;
    return kicks;
  };
  const resetCompositorInner = async (t0) => {
    const hasT0 = t0 !== undefined;
    const seekArg = !hasT0 ? '' : (Array.isArray(t0) ? JSON.stringify(t0) : String(Number(t0)));
    const preSeek = hasT0 ? `if (typeof window.__seek2mp4StopIdlePump === 'function') window.__seek2mp4StopIdlePump(); if (typeof window.seek === 'function') await Promise.resolve(window.seek(${seekArg}));` : '';
    if (atlas) {
      await wc.executeJavaScript(`(async () => {
        if (window.__mk) window.__mk.style.background = 'rgb(0,0,0)';
        ${preSeek}
        await new Promise((res) => {
          const bodies = [document.body, ...window.__atlasCells.map((f) => f.contentDocument && f.contentDocument.body)]
            .filter(Boolean);
          const prev = bodies.map((b) => b.style.display);
          for (const b of bodies) { b.style.display = 'none'; void b.offsetHeight; }
          const nraf = window.__seek2mp4VT ? window.__seek2mp4VT.natives.raf : requestAnimationFrame;
          nraf(() => nraf(() => {
            bodies.forEach((b, i) => { b.style.display = prev[i]; void b.offsetHeight; });
            res(1);
          }));
        });
      })()`);
      return;
    }
    await wc.executeJavaScript(`(async () => {
      if (window.__mk) window.__mk.style.background = 'rgb(0,0,0)';
      ${preSeek}
      if (typeof window.__seek2mp4FlushCompositeTransforms === 'function') window.__seek2mp4FlushCompositeTransforms();
      if (window.__seek2mp4VT && typeof window.__seek2mp4VT.beginCompositorReset === 'function') {
        window.__seek2mp4VT.beginCompositorReset();
      }
      window.__seek2mp4ResetStage = 'frames';
      await new Promise((res) => {
        const body = document.body;
        const prev = body ? body.style.display : '';
        if (body) { body.style.display = 'none'; void body.offsetHeight; }
        const nraf = window.__seek2mp4VT ? window.__seek2mp4VT.natives.raf : requestAnimationFrame;
        nraf(() => nraf(() => {
          if (body) { body.style.display = prev; void body.offsetHeight; }
          if (window.__seek2mp4VT && typeof window.__seek2mp4VT.endCompositorReset === 'function') {
            window.__seek2mp4VT.endCompositorReset();
          }
          window.__seek2mp4ResetStage = 'done';
          res(1);
        }));
      });
    })()`);
  };

  const wantMemMetrics = process.env.SEEK2MP4_MEM_METRICS === '1';
  const workerMemMB = () => {
    if (!wantMemMetrics) return 0;
    try {
      const metrics = app.getAppMetrics();
      const totalKb = metrics.reduce((sum, m) => sum + (m?.memory?.workingSetSize || 0), 0);
      return Math.round(totalKb / 1024);
    } catch {
      return Math.round(process.memoryUsage().rss / (1024 * 1024));
    }
  };

  const loadMs = performance.now() - started;
  if (!cfg.ipcPort || !cfg.ipcToken) {
    throw new Error('seek2mp4 worker missing ipcPort or ipcToken');
  }

  const cmdQueue = [];
  let wakeReader = null;
  let ipcEnded = false;
  let ipcBuf = '';

  const sock = await new Promise((resolve, reject) => {
    const s = net.createConnection({ host: '127.0.0.1', port: Number(cfg.ipcPort) });
    const onErr = (err) => reject(err);
    s.once('error', onErr);
    s.once('connect', () => { s.removeListener('error', onErr); resolve(s); });
  });
  sock.setNoDelay(true);
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    ipcBuf += chunk;
    let nl = ipcBuf.indexOf('\n');
    while (nl !== -1) {
      const line = ipcBuf.slice(0, nl).trim();
      ipcBuf = ipcBuf.slice(nl + 1);
      nl = ipcBuf.indexOf('\n');
      if (!line) continue;
      if (line.includes('"release-shm"') || line.includes('"coop-probe"') || line.includes('"truncate"') || line.includes('"feed-coop-chunk"') || line.includes('"finish-coop-segment"')) {
        try {
          const fastCmd = JSON.parse(line);
          if (fastCmd && fastCmd.type === 'release-shm') {
            releaseNativeShm(Array.isArray(fastCmd.names) ? fastCmd.names : undefined);
            continue;
          }
          if (fastCmd && fastCmd.type === 'coop-probe') {
            const active = Boolean(
              activeCoopChunk
              && capturing
              && activeCoopChunk.segIndex === fastCmd.segIndex
              && activeCoopChunk.chunkId === fastCmd.chunkId
            );
            let recentMsPerFrame = 0;
            if (active && segDoneFrames > 0) {
              const win = Math.min(4, segDoneFrames);
              let sum = 0;
              for (let i = segDoneFrames - win; i < segDoneFrames; i++) sum += segFrameMs[i] || 0;
              const avg = sum / win;
              const curElapsed = Math.max(0, performance.now() - segPrevFrameTs);
              recentMsPerFrame = Number(Math.max(avg, curElapsed).toFixed(2));
            }
            emit({
              type: 'coop-probe-ack',
              probeId: fastCmd.probeId,
              segIndex: fastCmd.segIndex,
              chunkId: fastCmd.chunkId,
              active,
              splittable: active && !activeSegUnsplittable,
              doneFrames: active ? segDoneFrames : 0,
              recentMsPerFrame
            });
            continue;
          }
          if (fastCmd && fastCmd.type === 'truncate') {
            if (
              activeCoopChunk
              && capturing
              && nativeAcc
              && !activeSegUnsplittable
              && activeCoopChunk.segIndex === fastCmd.segIndex
              && activeCoopChunk.chunkId === fastCmd.chunkId
              && !pendingTruncateMeta
              && !wc.isDestroyed()
            ) {
              const localTarget = Math.floor(Number(fastCmd.targetEndFrame) || 0) - activeCoopChunk.startFrame;
              pendingTruncateMeta = { reqId: fastCmd.reqId, segIndex: fastCmd.segIndex, chunkId: fastCmd.chunkId };
              wc.send('ctrl', { type: 'truncate', reqId: fastCmd.reqId, targetEndFrame: localTarget });
            } else {
              emit({
                type: 'truncate-ack',
                reqId: fastCmd.reqId,
                segIndex: fastCmd.segIndex,
                chunkId: fastCmd.chunkId,
                accepted: false,
                ...(activeSegUnsplittable ? { nonSplittable: true } : {})
              });
            }
            continue;
          }
          if (fastCmd && (fastCmd.type === 'feed-coop-chunk' || fastCmd.type === 'finish-coop-segment')) {
            coopFeedQueue.push(fastCmd);
            if (wakeCoopFeed) { const w = wakeCoopFeed; wakeCoopFeed = null; w(); }
            continue;
          }
        } catch {}
      }
      cmdQueue.push(line);
      if (wakeReader) { const w = wakeReader; wakeReader = null; w(); }
    }
  });
  const markIpcEnd = () => {
    ipcEnded = true;
    if (wakeReader) { const w = wakeReader; wakeReader = null; w(); }
  };
  sock.on('end', markIpcEnd);
  sock.on('close', markIpcEnd);
  sock.on('error', markIpcEnd);
  sock.write(JSON.stringify({ type: 'auth', token: cfg.ipcToken, workerId: slotId }) + '\n');

  // Cooperative segments work on Direct NVENC, Direct AMF, and Direct Media Foundation (Intel/AMD).
  const isCoopSupported = () => Boolean(
    nativeAcc
    && nativeAcc.nvencActive
    && (nativeAcc.directEncoder === 'nvenc' || nativeAcc.directEncoder === 'mf' || nativeAcc.directEncoder === 'amf')
    && !atlas
    && cfg.blurMode !== 'optical-flow'
    && !String(currentSeekDriver || '').startsWith('virtual-time')
  );

  emit({
    type: 'ready',
    electronVersion: process.versions.electron || '',
    chromeVersion: process.versions.chrome || '',
    gpuRenderer: loadInfo.gpuRenderer,
    coopSupported: isCoopSupported(),
    seekDriver: currentSeekDriver || '',
    loadMs,
    memMB: workerMemMB()
  });

  let nextEpoch = 0;
  let segSeq = 0;
  const pendingDrainMeta = new Map();
  const earlyDrainResults = new Map();
  const emitDrainedSegment = (segEpoch, d) => {
    const meta = pendingDrainMeta.get(segEpoch);
    if (!meta) {
      earlyDrainResults.set(segEpoch, d);
      return;
    }
    if (d.segIndex !== meta.segIndex) return;
    pendingDrainMeta.delete(segEpoch);
    if (d.code !== 0) {
      void failAndExit(new Error(`ffmpeg exited with code ${d.code} on segment ${d.segIndex}${d.err ? ': ' + d.err.trim() : ''}`), slotId);
      return;
    }
    emit({
      type: 'seg-done',
      ...meta,
      drainMs: d.drainMs,
      totalMs: meta.preDrainTotalMs + d.drainMs,
      rawH264: Boolean(d.rawH264),
      inMemoryAvcc: Boolean(d.inMemoryAvcc),
      ...(d.directMeta ? { directMeta: d.directMeta } : {})
    });
  };
  onNativeDrainDone = async (d) => {
    if (!d || typeof d.segEpoch !== 'number') return;
    if (d.code === 0 && !d.directMeta && d.inMemoryAvcc && d.avccSegment && cfg.binPort) {
      try {
        await uploadAvccSegment(cfg.binPort, cfg.ipcToken, d.segIndex, d.avccSegment);
      } catch (err) {
        void failAndExit(err instanceof Error ? err : new Error(String(err)), slotId);
        return;
      }
      d.avccSegment = null;
    }
    emitDrainedSegment(d.segEpoch, d);
  };
  const onAccDrainDone = (ev, d) => {
    if (!acc || ev.sender !== acc.webContents) return;
    if (!d || typeof d.segEpoch !== 'number') return;
    emitDrainedSegment(d.segEpoch, d);
  };
  ipcMain.on('acc-drain-done', onAccDrainDone);

  while (!slotClosing && !globalClosing) {
    if (cmdQueue.length === 0) {
      if (ipcEnded) break;
      scheduleIdleThrottle();
      await new Promise((resolve) => { wakeReader = resolve; });
      continue;
    }
    setPaintRateFast(computePaintRate());
    const rawLine = cmdQueue.shift();
    let cmd;
    try { cmd = JSON.parse(rawLine); } catch { continue; }
    if (!cmd || cmd.type === 'shutdown') {
      if (cmd && cmd.detachCleanup) {
        detachCleanupRequest = {
          tmpDir: typeof cmd.tmpDir === 'string' ? cmd.tmpDir : '',
          cleanerStarted: Boolean(cmd.cleanerStarted) // Windows: the pool started detach-cleanup.cjs itself
        };
      }
      break;
    }
    if (cmd.type === 'navigate') {
      const nextUrl = String(cmd.url || '');
      const nextSeekMode = String(cmd.seekMode || 'auto');
      if (typeof cmd.loadTimeout === 'number' && Number.isFinite(cmd.loadTimeout) && cmd.loadTimeout > 0) {
        currentLoadTimeoutMs = Math.max(100, Math.round(cmd.loadTimeout));
      }
      let needVtReload = Boolean(cmd.forceReload);
      if (!needVtReload && nextUrl && nextUrl === currentUrl && nextSeekMode === currentSeekMode && !atlas) {
        try {
          needVtReload = await wc.executeJavaScript(
            'Boolean(window.__seek2mp4VT && window.__seek2mp4VT.isActive() && window.__seek2mp4VT.getMetrics().lastSteppedFrame >= 0)'
          );
        } catch {}
      }
      let didReload = false;
      if (nextUrl && (nextUrl !== currentUrl || nextSeekMode !== currentSeekMode || needVtReload)) {
        if (atlas || currentSeekDriver !== 'virtual-time') {
          try {
            await src.webContents.executeJavaScript(atlas
              ? '(window.__atlasCells || []).forEach((f) => { try { const w = f.contentWindow; w.__seek2mp4CleanupAdapter && w.__seek2mp4CleanupAdapter(); } catch {} })'
              : 'window.__seek2mp4CleanupAdapter && window.__seek2mp4CleanupAdapter()').catch(() => {});
          } catch {}
        }
        if (nativeAcc && typeof nativeAcc.closeNativeVideo === 'function') nativeAcc.closeNativeVideo();
        await prepareSourcePage(nextUrl, nextSeekMode);
        segSeq = 0;
        didReload = true;
      }
      emit({
        type: 'navigated',
        gpuRenderer: loadInfo.gpuRenderer,
        coopSupported: isCoopSupported(),
        seekDriver: currentSeekDriver || '',
        reloaded: didReload,
        ...(typeof cmd.navGen === 'number' ? { navGen: cmd.navGen } : {})
      });
      continue;
    }
    if (cmd.type === 'coop-chunk') {
      activeWorkers = Math.max(1, Number(cmd.activeWorkers) || 1);
      inSegment = true;
      setPaintRateFast(computePaintRate());
      const segStarted = performance.now();
      activeSegIndex = cmd.segIndex;
      activeReportProgress = Boolean(cmd.reportProgress);
      const chunkFrames = Number(cmd.frames) || 0;
      activeSegFrames = chunkFrames;
      lastProgressEmitMs = 0;
      const chunkTimes = Array.isArray(cmd.times) ? cmd.times : [];
      const segMaxInFlight = resolveEnvMaxInFlight(cmd.maxInFlight ?? maxInFlight);
      const segEpoch = nextEpoch & 0xf;
      const drainEpoch = segSeq + 1;
      activeCoopChunk = {
        segIndex: cmd.segIndex,
        chunkId: cmd.chunkId,
        startFrame: Number(cmd.startFrame) || 0,
        actualLocalFrames: chunkFrames,
        isOwner: false
      };

      const beginRes = nativeAcc.beginSegment({
        segIndex: cmd.segIndex,
        segEpoch: drainEpoch,
        frames: chunkFrames,
        ffmpegArgs: [],
        rawH264Path: '',
        initialEpoch: segEpoch,
        outMode: 4,
        directTarget: String(cmd.shmName || ''),
        directOffset: -1,
        closeDirect: false,
        chunkFrames: 0,
        segTimes: chunkTimes
      });
      if (!beginRes || !beginRes.ok) {
        activeCoopChunk = null;
        inSegment = false;
        throw new Error('seek2mp4 coop-chunk beginSegment failed: ' + (beginRes?.error || 'unknown error'));
      }
      // Build the layers at the segment's first frame, as the segment's own worker did: Chromium
      // keeps the subpixel offset a layer was first rastered with, so layers built at the chunk's
      // first frame draw moving text a fraction of a pixel off, and the bytes follow the split.
      const layerTime = cmd.segStartTime ?? chunkTimes[0];
      if (chunkTimes.length > 0) {
        await withFrameTimeout(resetCompositorForNextSegment(layerTime), 'segment reset');
      }
      segSeq++;
      if (chunkTimes.length > 0) {
        await purgeAndWarmupAt(layerTime);
      }
      pendingPaintReq = null;
      segFrameMs = new Array(chunkFrames).fill(0);
      segDoneFrames = 0;
      segFrameStep = sub;
      segAtlasCells = 0;
      const tRun = performance.now();
      segPrevFrameTs = tRun;
      try {
        await capturePage({ times: chunkTimes, sub, frames: chunkFrames, epoch: segEpoch, maxInFlight: segMaxInFlight, layerTime });
      } finally {
        capturing = false;
        inSegment = false;
        if (pendingTruncateMeta && pendingTruncateMeta.segIndex === cmd.segIndex && pendingTruncateMeta.chunkId === cmd.chunkId) {
          emit({
            type: 'truncate-ack',
            reqId: pendingTruncateMeta.reqId,
            segIndex: pendingTruncateMeta.segIndex,
            chunkId: pendingTruncateMeta.chunkId,
            accepted: false
          });
          pendingTruncateMeta = null;
        }
      }
      const actualFrames = activeCoopChunk.actualLocalFrames;
      activeCoopChunk = null;
      const runMs = performance.now() - tRun;
      const fin = nativeAcc.finishCoopChunk();
      if (!fin || !fin.ok) {
        throw new Error('seek2mp4 coop-chunk finish failed: ' + (fin?.error || 'unknown error'));
      }
      verifyFinish(fin, actualFrames);
      const leakedAfterSeg = await waitActiveTexturesDrained(500);
      if (leakedAfterSeg > 0 || totalTexReleased !== totalTexCaptured) {
        throw new Error(`seek2mp4 shared texture leak after coop chunk ${cmd.segIndex}:${cmd.chunkId}: active=${leakedAfterSeg}, captured=${totalTexCaptured}, released=${totalTexReleased}`);
      }
      nextEpoch = ((typeof fin.finalEpoch === 'number' ? fin.finalEpoch : segEpoch) + 1) & 0xf;
      emit({
        type: 'coop-done',
        segIndex: cmd.segIndex,
        chunkId: cmd.chunkId,
        frames: actualFrames,
        shmName: fin.shmName || String(cmd.shmName || ''),
        runMs,
        totalMs: performance.now() - segStarted
      });
      continue;
    }
    if (cmd.type !== 'segment') continue;

    activeWorkers = Math.max(1, Number(cmd.activeWorkers) || 1);
    inSegment = true;
    setPaintRateFast(computePaintRate());
    const segStarted = performance.now();
    const kicksAtSegStart = compositorKicks;
    activeSegIndex = cmd.segIndex;
    activeReportProgress = Boolean(cmd.reportProgress);
    activeSegFrames = Number(cmd.frames) || 0;
    lastProgressEmitMs = 0;
    const segFrames = Number(cmd.frames) || 0;
    const segTimes = Array.isArray(cmd.times) ? cmd.times : [];
    const segMaxInFlight = resolveEnvMaxInFlight(cmd.maxInFlight ?? maxInFlight);
    const segEpoch = nextEpoch & 0xf;
    const drainEpoch = segSeq + 1;
    coopFeedQueue.length = 0;
    activeCoopChunk = {
      segIndex: cmd.segIndex,
      chunkId: 0,
      startFrame: 0,
      actualLocalFrames: segFrames,
      isOwner: true
    };

    // Without an ffmpeg command the engine itself has to encode. When its encoder had not started,
    // every frame used to be dropped and the segment still reported success (issue #4).
    if (!(nativeAcc && nativeAcc.nvencActive) && !(Array.isArray(cmd.ffmpegArgs) && cmd.ffmpegArgs.length > 0)) {
      throw new Error(`The "${cfg.encoder || 'nvenc'}" encoder did not start on "${loadInfo.gpuRenderer}", and this render was started without ffmpeg as a fallback. `
        + 'If the GPU or its Windows graphics preference changed, run "seek2mp4 setup" again; --encoder x264 encodes with ffmpeg.');
    }

    const beginPayload = {
      segIndex: cmd.segIndex,
      segEpoch: drainEpoch,
      frames: segFrames,
      ffmpegArgs: cmd.ffmpegArgs,
      rawH264Path: cmd.rawH264Path || '',
      initialEpoch: segEpoch,
      outMode: typeof cmd.outMode === 'number' ? cmd.outMode : 0,
      directTarget: typeof cmd.directTarget === 'string' ? cmd.directTarget : '',
      directOffset: typeof cmd.directOffset === 'number' ? cmd.directOffset : -1,
      closeDirect: cmd.closeDirect !== false,
      chunkFrames: typeof cmd.chunkFrames === 'number' ? cmd.chunkFrames : 0,
      segTimes: !atlas ? segTimes : null
    };
    const beginRes = nativeAcc
      ? nativeAcc.beginSegment(beginPayload)
      : await acc.webContents.executeJavaScript('window.__beginSegment(' + JSON.stringify(beginPayload) + ')');
    if (!beginRes || !beginRes.ok) {
      throw new Error('seek2mp4 accumulator __beginSegment failed: ' + (beginRes?.error || 'unknown error'));
    }

    // Atlas: step i shows cells consecutive timestamps (subframes or temporal frames).
    // For Temporal Frame Atlas, pad the final paint with the last valid timestamp when not divisible by cells.
    let runTimes = segTimes;
    if (atlas) {
      const lastT = segTimes.length > 0 ? segTimes[segTimes.length - 1] : 0;
      const paintCount = Math.ceil(segTimes.length / atlas.cells);
      runTimes = Array.from({ length: paintCount }, (_, i) => {
        const g = segTimes.slice(i * atlas.cells, (i + 1) * atlas.cells);
        while (g.length < atlas.cells) g.push(lastT);
        return g;
      });
    }

    const firstSegment = segSeq === 0;
    const isVtSegment = String(currentSeekDriver || '').startsWith('virtual-time');
    if (runTimes.length > 0) {
      await withFrameTimeout(resetCompositorForNextSegment(runTimes[0]), 'segment reset');
    }
    segSeq++;
    if (segTimes.length > 0 && firstSegment) {
      const prevTurn = firstWarmupTurn;
      let endTurn = null;
      firstWarmupTurn = new Promise((r) => { endTurn = r; });
      try {
        await prevTurn;
        await purgeAndWarmupAt(runTimes[0]);
      } finally {
        endTurn();
      }
    } else if (segTimes.length > 0) {
      await purgeAndWarmupAt(runTimes[0]);
    }

    if (!nativeAcc) {
      await acc.webContents.executeJavaScript('window.__startCapture()');
    }
    pendingPaintReq = null;
    segFrameMs = new Array(segFrames).fill(0);
    segDoneFrames = 0;
    segFrameStep = atlas ? atlas.steps : sub;
    segAtlasCells = (atlas && sub === 1) ? atlas.cells : 0;
    const tRun = performance.now();
    segPrevFrameTs = tRun;
    let streamStats;
    try {
      streamStats = await capturePage({
        times: runTimes,
        sub: atlas ? atlas.steps : sub,
        frames: segFrames,
        epoch: segEpoch,
        maxInFlight: segMaxInFlight,
        sharedMemory: segFrames > 0,
        canReuseFrame: Boolean(cfg.holdFrames && cpuBackend && !atlas && !gpuEngine),
        lockstepFirstFrame: isVtSegment
      });
    } finally {
      capturing = false;
      inSegment = false;
      stopShmCapture();
      if (pendingTruncateMeta && pendingTruncateMeta.segIndex === cmd.segIndex && pendingTruncateMeta.chunkId === 0) {
        emit({
          type: 'truncate-ack',
          reqId: pendingTruncateMeta.reqId,
          segIndex: pendingTruncateMeta.segIndex,
          chunkId: pendingTruncateMeta.chunkId,
          accepted: false
        });
        pendingTruncateMeta = null;
      }
    }
    const ownerRenderedFrames = activeCoopChunk ? activeCoopChunk.actualLocalFrames : segFrames;
    activeCoopChunk = null;

    if (nativeAcc && ownerRenderedFrames < segFrames) {
      let encodedFrames = ownerRenderedFrames;
      emit({ type: 'owner-need-next', segIndex: cmd.segIndex, encodedFrames });
      while (!slotClosing && !globalClosing) {
        while (coopFeedQueue.length === 0) {
          if (ipcEnded || slotClosing || globalClosing) break;
          await Promise.race([
            new Promise((resolve) => { wakeCoopFeed = resolve; }),
            fatalPromise
          ]);
        }
        if (slotClosing || globalClosing || coopFeedQueue.length === 0) break;
        const feedCmd = coopFeedQueue.shift();
        if (!feedCmd || feedCmd.segIndex !== cmd.segIndex) continue;
        if (feedCmd.type === 'finish-coop-segment') break;
        if (feedCmd.type === 'feed-coop-chunk') {
          const expected = Number(feedCmd.frameCount) || 0;
          const openDeadline = performance.now() + 10000;
          let openRes = nativeAcc.openCoopInput(feedCmd.shmName, expected);
          while ((!openRes || !openRes.ok) && !slotClosing && !globalClosing && performance.now() < openDeadline) {
            await sleep(2);
            openRes = nativeAcc.openCoopInput(feedCmd.shmName, expected);
          }
          if (!openRes || !openRes.ok) {
            throw new Error('seek2mp4 openCoopInput failed: ' + (openRes?.error || 'unknown error'));
          }
          try {
            const deadline = performance.now() + 60000;
            let done = false;
            while (!done && !slotClosing && !globalClosing) {
              const step = nativeAcc.feedCoopAvailable();
              if (!step || !step.ok) {
                throw new Error('seek2mp4 feedCoopAvailable failed: ' + (step?.error || 'unknown error'));
              }
              done = Boolean(step.done);
              if (!done) {
                if (performance.now() > deadline) {
                  throw new Error(`seek2mp4 coop chunk timed out waiting for helper frames on seg ${cmd.segIndex}`);
                }
                await sleep(2);
              }
            }
          } finally {
            nativeAcc.closeCoopInput();
          }
          encodedFrames += expected;
          emit({ type: 'owner-need-next', segIndex: cmd.segIndex, encodedFrames, consumedShm: feedCmd.shmName });
        }
      }
    }
    const runMs = performance.now() - tRun;
    if (!nativeAcc) await sendChain;

    const fin = nativeAcc
      ? await nativeAcc.finishAsyncDrain(Number(cmd.segIndex), drainEpoch)
      : await acc.webContents.executeJavaScript('window.__finishAsyncDrain(' + Number(cmd.segIndex) + ',' + drainEpoch + ')');
    verifyFinish(fin, segFrames);
    const leakedAfterSeg = await waitActiveTexturesDrained(500);
    if (leakedAfterSeg > 0 || totalTexReleased !== totalTexCaptured) {
      throw new Error(`seek2mp4 shared texture leak after seg ${cmd.segIndex}: active=${leakedAfterSeg}, captured=${totalTexCaptured}, released=${totalTexReleased}`);
    }
    nextEpoch = ((typeof fin.finalEpoch === 'number' ? fin.finalEpoch : segEpoch) + 1) & 0xf;

    const segMeta = {
      segIndex: cmd.segIndex,
      electronVersion: process.versions.electron || '',
      chromeVersion: process.versions.chrome || '',
      gpuRenderer: fin.gpuRenderer || loadInfo.gpuRenderer,
      frames: fin.frames,
      subframes: fin.subframes,
      paints: fin.paints,
      rejectedStale: fin.rejectedStale,
      rewinds: fin.rewinds,
      captureGaps: fin.captureGaps || 0,
      markerDisagreements: fin.markerDisagreements || 0,
      compositorKicks: compositorKicks - kicksAtSegStart,
      pageReplays: segReplays,
      sharedMemory: segSharedMemory,
      syncsCreated: fin.syncsCreated || 0,
      syncsDeleted: fin.syncsDeleted || 0,
      leakedTextures: leakedAfterSeg,
      maxActiveTextures,
      loadMs: 0,
      runMs,
      accumMs: fin.accumMs,
      readMs: fin.readMs,
      reusedFrames: Math.floor((fin.reusedSubframes || 0) / Math.max(1, sub)),
      still: fin.still === undefined ? null : fin.still,
      preDrainTotalMs: performance.now() - segStarted,
      seekAvgMs: streamStats?.seekAvgMs ?? 0,
      frameMs: segFrameMs.slice()
    };
    pendingDrainMeta.set(drainEpoch, segMeta);
    emit({
      type: 'seg-captured',
      segIndex: cmd.segIndex,
      memMB: workerMemMB(),
      ...(typeof streamStats?.vtLastFrame === 'number' ? { vtLastFrame: streamStats.vtLastFrame } : {}),
      ...(streamStats?.vtObservers ? { vtObservers: streamStats.vtObservers } : {}),
      ...(streamStats?.vtAudio ? { vtAudio: streamStats.vtAudio } : {}),
      ...(pageLoadWarnings.length > 0 ? { loadWarnings: pageLoadWarnings.slice() } : {})
    });
    if (earlyDrainResults.has(drainEpoch)) {
      const early = earlyDrainResults.get(drainEpoch);
      earlyDrainResults.delete(drainEpoch);
      emitDrainedSegment(drainEpoch, early);
    }
  }

  if (!slotClosing && !globalClosing && (nativeAcc || (acc && !acc.isDestroyed()))) {
    try {
      if (nativeAcc) await nativeAcc.waitDrainIdle();
      else await acc.webContents.executeJavaScript('window.__waitDrainIdle()');
    } catch {}
    const drainDeadline = performance.now() + 2000;
    while (pendingDrainMeta.size > 0 && performance.now() < drainDeadline) {
      await sleep(5);
    }
  }
  slotClosing = true;
  if (idleThrottleTimer) { clearTimeout(idleThrottleTimer); idleThrottleTimer = null; }
  ipcMain.removeListener('seek2mp4-painted-req', onPaintedReq);
  ipcMain.removeListener('seek2mp4-invalidate', onInvalidate);
  ipcMain.removeListener('seek2mp4-needs-paint', onNeedsPaint);
  ipcMain.removeListener('seek2mp4-await-read', onAwaitRead);
  ipcMain.removeListener('seek2mp4-reuse-frame', onReuseFrame);
  if (shmPollTimer) { clearTimeout(shmPollTimer); shmPollTimer = null; }
  releaseShmWaiter(false);
  if (shmFrames) shmFrames.close();
  ipcMain.removeListener('seek2mp4-webgl-used', onWebglUsed);
  ipcMain.removeListener('seek2mp4-context-lost', onContextLost);
  app.removeListener('child-process-gone', onChildGone);
  ipcMain.removeListener('seek2mp4-canvas-to-canvas', onCanvasToCanvas);
  ipcMain.removeListener('seek2mp4-sdft-text', onSdftText);
  ipcMain.removeListener('seek2mp4-canvas-text', onCanvasText);
  ipcMain.removeListener('seek2mp4-truncate-apply', onTruncateApply);
  ipcMain.removeListener('acc-drain-done', onAccDrainDone);
  try { if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach(); } catch {}
  try { sock.end(); } catch {}
  await waitActiveTexturesDrained(250);
  releaseAllActiveTextures('persistentShutdown');
  if (!detachCleanupRequest) {
    try { if (nativeAcc) { nativeAcc.destroy(); nativeAcc = null; } } catch {}
  }
  // Skip slow executeJavaScript + BrowserWindow teardown; app.exit(0) runs immediately after slots finish.
  try { if (acc && !acc.isDestroyed()) acc.destroy(); } catch {}
  nativeVideoHandlers.delete(wc.id);
  pageSeekModes.delete(wc.id);
  idlePumpHandlers.delete(wc.id);
  activeCleanups.delete(cleanupSlot);
}

app.whenReady().then(async () => {
  try {
    if (cfg.probeEnvOnly) {
      await runProbeEnvOnly();
      return;
    }
    if (cfg.probePage) {
      await runProbePage();
      return;
    }
    const workerIds = Array.isArray(cfg.workerIds) && cfg.workerIds.length > 0
      ? cfg.workerIds
      : [typeof cfg.workerId === 'number' ? cfg.workerId : 0];
    // Developer profiling: SEEK2MP4_TRACE_DIR=<dir> records a Chromium trace of every process of this
    // worker (browser, renderers, GPU) to <dir>/trace-<pid>.pftrace (Perfetto protobuf). Read it with
    // scripts/trace-top.py. The pool waits for the file before killing the worker. Not used normally.
    const traceDir = process.env.SEEK2MP4_TRACE_DIR || '';
    let tracing = null;
    if (traceDir) {
      try {
        tracing = require('electron').contentTracing;
        await tracing.startRecording({
          included_categories: (process.env.SEEK2MP4_TRACE_CATEGORIES
            || 'toplevel,gpu,viz,cc,skia,blink,v8.execute,ipc,disabled-by-default-skia.gpu').split(','),
          recording_mode: 'record-as-much-as-possible'
        });
      } catch { tracing = null; }
    }
    await Promise.all(workerIds.map((id) => runWorkerSlot(id)));
    if (tracing) {
      try { await tracing.stopRecording(path.join(traceDir, `trace-${process.pid}.pftrace`)); } catch {}
    }
    globalClosing = true;
    if (detachCleanupRequest && !detachCleanupRequest.cleanerStarted) {
      try { fs.rmSync(cfgPath, { force: true }); } catch {}
      const lockToken = cfg.cacheLockRand ? `${process.pid}:${cfg.cacheLockRand}` : '';
      const nodeBin = cfg.nodeExecPath || 'node';
      try {
        const cleaner = spawn(
          nodeBin,
          [
            path.join(__dirname, 'detach-cleanup.cjs'),
            String(process.pid),
            cfg.userDataDir || '',
            cfgPath,
            detachCleanupRequest.tmpDir || '',
            cfg.cacheLockPath || '',
            lockToken
          ],
          { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
        );
        cleaner.unref();
      } catch {}
    }
    app.exit(0);
  } catch (err) {
    await failAndExit(err);
  }
});
