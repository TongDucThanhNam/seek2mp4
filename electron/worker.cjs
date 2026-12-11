'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, sharedTexture } = require('electron');

const EVENT_PREFIX = '__SEEK2MP4_EVENT__ ';
const emit = (obj) => {
  try { process.stdout.write(EVENT_PREFIX + JSON.stringify(obj) + '\n'); } catch {}
};

const cfgPath = process.env.SEEK2MP4_CFG;
if (!cfgPath) {
  emit({ type: 'error', message: 'Missing SEEK2MP4_CFG environment variable' });
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));

app.setPath('userData', cfg.userDataDir);
// Force Chromium's compositor to wait for all raster tiles before drawing (no 5 ms timeout fallback
// or partial tile reuse under multi-process load), keeping output byte-identical across worker counts.
const compositorSyncArgs = cfg.probeEnvOnly
  ? []
  : [
      '--run-all-compositor-stages-before-draw',
      '--disable-new-content-rendering-timeout',
      '--disable-partial-raster'
    ];
for (const arg of [...(cfg.chromiumArgs || []), ...compositorSyncArgs]) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(arg);
  if (m) {
    if (m[2] !== undefined) app.commandLine.appendSwitch(m[1], m[2]);
    else app.commandLine.appendSwitch(m[1]);
  }
}
app.commandLine.appendSwitch('force-device-scale-factor', '1');
// Prevent Chromium cc from committing #__mk before async image/tile decodes complete under streaming.
app.commandLine.appendSwitch('disable-checker-imaging');

const isHardwareRenderer = (r) =>
  !!String(r || '').trim() && !/swiftshader|llvmpipe|softpipe|software|microsoft basic render/i.test(String(r));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let acc = null;
let src = null;
let closing = false;

const activeTextures = new Map();
let nextCaptureSeq = 0;
let totalTexCaptured = 0;
let totalTexReleased = 0;
let maxActiveTextures = 0;

const releaseCaptureToken = (tokenId, source) => {
  const entry = activeTextures.get(tokenId);
  if (!entry) return;
  if (entry.released) {
    void failAndExit(new Error(`seek2mp4 double texture release for token ${tokenId} (${source})`));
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

const MAX_IN_FLIGHT_CAP = 4;

const resolveEnvMaxInFlight = (fallback) => {
  const def = Math.max(1, Math.min(MAX_IN_FLIGHT_CAP, Number(fallback) || 2));
  const raw = process.env.SEEK2MP4_MAX_IN_FLIGHT;
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_IN_FLIGHT_CAP) return def;
  return n;
};

const failAndExit = async (err) => {
  if (closing) return;
  closing = true;
  const message = err instanceof Error ? err.message : String(err);
  emit({ type: 'error', message });
  try {
    if (acc && !acc.isDestroyed()) {
      await acc.webContents.executeJavaScript('window.__abort && window.__abort()').catch(() => {});
      acc.destroy();
    }
  } catch {}
  releaseAllActiveTextures('failAndExit');
  try { if (src && !src.isDestroyed()) src.destroy(); } catch {}
  app.exit(1);
};

process.on('uncaughtException', (err) => { void failAndExit(err); });
process.on('unhandledRejection', (err) => { void failAndExit(err); });
process.on('SIGTERM', () => { void failAndExit(new Error('SIGTERM')); });
process.on('SIGINT', () => { void failAndExit(new Error('SIGINT')); });
if (typeof cfg.parentPid === 'number' && cfg.parentPid > 0) {
  const parentWatch = setInterval(() => {
    if (closing) return;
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

app.whenReady().then(async () => {
  const started = performance.now();
  try {
    const { W, H, sub, maxInFlight } = cfg;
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
    acc.webContents.on('render-process-gone', (_e, details) => {
      if (!closing) void failAndExit(new Error('seek2mp4 accumulator renderer crashed: ' + details.reason));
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

    if (cfg.probeEnvOnly) {
      closing = true;
      emit({
        type: 'env',
        electronVersion: process.versions.electron || '',
        chromeVersion: process.versions.chrome || '',
        gpuRenderer: loadInfo.gpuRenderer
      });
      try { if (acc && !acc.isDestroyed()) acc.destroy(); } catch {}
      app.exit(0);
      return;
    }

    let activeSegIndex = 0;
    ipcMain.on('ff-spawn', (_e, info) => {
      if (info && info.pid) {
        emit({
          type: 'ffmpeg',
          pid: info.pid,
          segIndex: typeof info.segIndex === 'number' ? info.segIndex : activeSegIndex,
          ...(typeof info.segEpoch === 'number' ? { segEpoch: info.segEpoch } : {})
        });
      }
    });
    ipcMain.on('acc-progress', (_e, info) => {
      if (info && typeof info.frame === 'number') emit({ type: 'progress', segIndex: activeSegIndex, frame: info.frame });
    });

    const accInit = new Promise((resolve) => ipcMain.once('acc-init', (_e, info) => resolve(info)));
    acc.webContents.send('init', {
      W,
      H,
      sub,
      ditherSeed: cfg.ditherSeed
    });
    const initInfo = await accInit;
    if (!initInfo || !initInfo.ok) {
      throw new Error('seek2mp4 accumulator init failed: ' + (initInfo?.error || 'unknown error'));
    }

    src = new BrowserWindow({
      show: false,
      width: W,
      height: H + 1,
      useContentSize: true,
      enableLargerThanScreen: true,
      webPreferences: {
        partition: 'seek2mp4-src',
        offscreen: { useSharedTexture: true },
        backgroundThrottling: false,
        contextIsolation: false,
        sandbox: false,
        preload: path.join(__dirname, 'preload.cjs')
      }
    });
    src.setContentSize(W, H + 1);
    const wc = src.webContents;
    wc.setFrameRate(240);

    let fatalReject = null;
    const fatalPromise = new Promise((_, reject) => { fatalReject = reject; });
    const triggerFatal = (msg) => {
      if (!wc.isDestroyed()) wc.send('ctrl', { type: 'abort', error: msg });
      if (fatalReject) fatalReject(new Error(msg));
    };

    let pendingPaintReq = null;
    const effectiveMaxInFlight = resolveEnvMaxInFlight(maxInFlight);
    const maxActivePoolTokens = Math.max(8, effectiveMaxInFlight + 6);

    wc.on('render-process-gone', (_e, details) => {
      if (!closing) triggerFatal('seek2mp4 source renderer crashed: ' + details.reason);
    });
    ipcMain.on('acc-fatal', (_e, info) => {
      triggerFatal(info?.error || 'seek2mp4 accumulator fatal error');
    });
    ipcMain.on('seek2mp4-painted-req', (_e, info) => {
      if (info && typeof info.id === 'number') {
        pendingPaintReq = {
          id: info.id,
          epoch: (Number(info.epoch) || 0) & 0xf,
          canEarlyUnblock: Boolean(info.canEarlyUnblock),
          maxInFlight: Math.max(1, Number(info.maxInFlight) || effectiveMaxInFlight),
          consumed: false
        };
      } else {
        pendingPaintReq = null;
      }
    });
    ipcMain.on('seek2mp4-invalidate', () => {
      if (!closing && !wc.isDestroyed()) wc.invalidate();
    });
    ipcMain.on('acc-ack', (_e, m) => {
      if (closing || wc.isDestroyed()) return;
      if (m.status === 'ok') {
        wc.send('ctrl', { type: 'ack', id: m.id, epoch: m.epoch, done: m.done });
      } else if (m.status === 'copied') {
        wc.send('ctrl', { type: 'copied', id: m.id, epoch: m.epoch });
      } else if (m.status === 'rewind') {
        pendingPaintReq = null;
        wc.send('ctrl', { type: 'rewind', rewindId: m.rewindId, rewindFrame: m.rewindFrame, epoch: m.epoch });
      }
    });

    wc.on('paint', async (e) => {
      const tex = e.texture;
      if (!tex) return;
      if (closing || !acc || acc.isDestroyed()) {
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
      const req = pendingPaintReq;
      const shouldUnblock = Boolean(
        req
        && !req.consumed
        && req.canEarlyUnblock
        && activeTextures.size <= req.maxInFlight
      );
      if (req && !req.consumed) req.consumed = true;

      let imp = null;
      let sentOk = false;
      try {
        // Release e.texture ONLY inside allReferencesReleased (after acc.html's async marker
        // PBO fence signals, closes VideoFrame, and releases its importedSharedTexture handle).
        imp = sharedTexture.importSharedTexture({
          textureInfo: tex.textureInfo,
          allReferencesReleased: () => {
            releaseCaptureToken(tokenId, 'allReferencesReleased');
          }
        });
        await sharedTexture.sendSharedTexture(
          { frame: acc.webContents.mainFrame, importedSharedTexture: imp },
          { captureSeq: tokenId, syncMarker: !shouldUnblock }
        );
        sentOk = true;
      } catch {
        if (!imp) releaseCaptureToken(tokenId, 'importFailed');
      } finally {
        if (imp) { try { imp.release(); } catch {} }
      }

      if (sentOk && shouldUnblock && !closing && !wc.isDestroyed() && pendingPaintReq === req) {
        wc.send('ctrl', { type: 'captured', id: req.id, epoch: req.epoch });
      }
    });

    const prepareSourcePage = async () => {
      await wc.loadURL(cfg.url);

      // Wait up to 30s for window.seek(t) to be defined.
      const deadline = Date.now() + 30000;
      let hasSeek = false;
      while (Date.now() < deadline) {
        hasSeek = await wc.executeJavaScript('typeof window.seek === "function"');
        if (hasSeek) break;
        await sleep(50);
      }
      if (!hasSeek) {
        throw new Error('Timed out waiting for window.seek(t) on ' + cfg.url + ' (page must define a global window.seek function)');
      }

      // Await optional window.ready if thenable, and always await document.fonts.ready.
      await wc.executeJavaScript(`(async () => {
        if (window.ready && typeof window.ready.then === 'function') {
          await window.ready;
        }
        if (document.fonts && document.fonts.ready) {
          await document.fonts.ready;
        }
        return 1;
      })()`);

      // Keep #__mk/#__mk2 as non-composited divs painted on the root layer (no will-change/contain:strict)
      // so per-frame root-layer paint invalidation stays consistent.
      const css =
        `html{width:${W}px!important;height:${H}px!important;overflow:hidden!important}`
        + `#__mk{position:fixed;left:0;top:${H}px;width:8px;height:1px;z-index:2147483647;background:rgb(0,0,0);pointer-events:none}`
        + `#__mk2{position:fixed;left:8px;top:${H}px;width:1px;height:1px;z-index:2147483647;background:rgb(0,0,0);pointer-events:none}`;
      await wc.insertCSS(css);
      await wc.executeJavaScript(`(() => {
        const d = document.createElement('div'); d.id = '__mk'; document.documentElement.appendChild(d); window.__mk = d;
        const p = document.createElement('div'); p.id = '__mk2'; document.documentElement.appendChild(p); window.__mk2 = p;
        return 1;
      })()`);
    };

    await prepareSourcePage();

    const verifyFinish = (fin, expectedFrames) => {
      if (fin.fatalError) {
        throw new Error(fin.fatalError);
      }
      if (fin.code !== 0) {
        throw new Error(`ffmpeg exited with code ${fin.code}${fin.err ? ': ' + fin.err.trim() : ''}`);
      }
      if (
        typeof fin.syncsCreated === 'number'
        && (fin.syncsCreated !== fin.syncsDeleted || fin.syncsLive !== 0)
      ) {
        throw new Error(
          `seek2mp4 WebGL fenceSync imbalance: created=${fin.syncsCreated}, deleted=${fin.syncsDeleted}, live=${fin.syncsLive}`
        );
      }
      if (fin.frames !== expectedFrames || fin.subframes !== expectedFrames * sub) {
        throw new Error(
          `seek2mp4 segment frame mismatch: expected ${expectedFrames} frames (${expectedFrames * sub} subframes), got ${fin.frames} (${fin.subframes})`
        );
      }
    };

    const warmupAt = async (t0) => {
      // Warm up one settled frame at times[0] before capture starts so Canvas2D MSAA promotion
      // and compositor layers reach a deterministic steady state independent of prior segment state.
      await wc.executeJavaScript(`(async () => {
        if (window.__mk) window.__mk.style.background = 'rgb(0,0,0)';
        await Promise.resolve(window.seek(${Number(t0)}));
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(() => res(1))));
        return 1;
      })()`);
    };

    const resetCompositorForNextSegment = async () => {
      // Destroy and recreate compositor layers between segments (2 RAFs while body is display:none)
      // so raster-scale hysteresis from a prior segment cannot carry over across segment boundaries.
      await wc.executeJavaScript(`(() => new Promise((res) => {
        const body = document.body;
        if (window.__mk) window.__mk.style.background = 'rgb(0,0,0)';
        const prev = body ? body.style.display : '';
        if (body) { body.style.display = 'none'; void body.offsetHeight; }
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (body) { body.style.display = prev; void body.offsetHeight; }
          res(1);
        }));
      }))()`);
    };

    const workerMemMB = () => {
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
      s.once('connect', () => {
        s.removeListener('error', onErr);
        resolve(s);
      });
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
    sock.write(JSON.stringify({ type: 'auth', token: cfg.ipcToken }) + '\n');

    emit({
      type: 'ready',
      electronVersion: process.versions.electron || '',
      chromeVersion: process.versions.chrome || '',
      gpuRenderer: loadInfo.gpuRenderer,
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
        void failAndExit(new Error(`ffmpeg exited with code ${d.code} on segment ${d.segIndex}${d.err ? ': ' + d.err.trim() : ''}`));
        return;
      }
      emit({
        type: 'seg-done',
        ...meta,
        drainMs: d.drainMs,
        totalMs: meta.preDrainTotalMs + d.drainMs
      });
    };
    ipcMain.on('acc-drain-done', (_e, d) => {
      if (!d || typeof d.segEpoch !== 'number') return;
      emitDrainedSegment(d.segEpoch, d);
    });

    while (!closing) {
      if (cmdQueue.length === 0) {
        if (ipcEnded) break;
        await new Promise((resolve) => { wakeReader = resolve; });
        continue;
      }
      const rawLine = cmdQueue.shift();
      let cmd;
      try { cmd = JSON.parse(rawLine); } catch { continue; }
      if (!cmd || cmd.type === 'shutdown') break;
      if (cmd.type !== 'segment') continue;

      const segStarted = performance.now();
      activeSegIndex = cmd.segIndex;
      const segFrames = Number(cmd.frames) || 0;
      const segTimes = Array.isArray(cmd.times) ? cmd.times : [];
      const segMaxInFlight = resolveEnvMaxInFlight(cmd.maxInFlight ?? maxInFlight);
      const segEpoch = nextEpoch & 0xf;
      const drainEpoch = segSeq + 1;

      const beginPayload = {
        segIndex: cmd.segIndex,
        segEpoch: drainEpoch,
        frames: segFrames,
        ffmpegArgs: cmd.ffmpegArgs,
        initialEpoch: segEpoch
      };
      const beginRes = await acc.webContents.executeJavaScript(
        'window.__beginSegment(' + JSON.stringify(beginPayload) + ')'
      );
      if (!beginRes || !beginRes.ok) {
        throw new Error('seek2mp4 accumulator __beginSegment failed: ' + (beginRes?.error || 'unknown error'));
      }

      if (segSeq > 0) {
        await resetCompositorForNextSegment();
      }
      segSeq++;

      if (segTimes.length > 0) {
        await warmupAt(segTimes[0]);
      }

      await acc.webContents.executeJavaScript('window.__startCapture()');
      const tRun = performance.now();
      const streamStats = await Promise.race([
        wc.executeJavaScript(
          'window.__runSegment(' + JSON.stringify({
            times: segTimes,
            sub,
            frames: segFrames,
            maxInFlight: segMaxInFlight,
            initialEpoch: segEpoch
          }) + ')'
        ),
        fatalPromise
      ]);
      const runMs = performance.now() - tRun;

      const fin = await acc.webContents.executeJavaScript('window.__finishAsyncDrain(' + Number(cmd.segIndex) + ',' + drainEpoch + ')');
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
        syncsCreated: fin.syncsCreated || 0,
        syncsDeleted: fin.syncsDeleted || 0,
        leakedTextures: leakedAfterSeg,
        maxActiveTextures,
        loadMs: 0,
        runMs,
        accumMs: fin.accumMs,
        readMs: fin.readMs,
        preDrainTotalMs: performance.now() - segStarted,
        seekAvgMs: streamStats?.seekAvgMs ?? 0
      };
      pendingDrainMeta.set(drainEpoch, segMeta);
      emit({ type: 'seg-captured', segIndex: cmd.segIndex, memMB: workerMemMB() });
      if (earlyDrainResults.has(drainEpoch)) {
        const early = earlyDrainResults.get(drainEpoch);
        earlyDrainResults.delete(drainEpoch);
        emitDrainedSegment(drainEpoch, early);
      }
    }

    if (!closing && acc && !acc.isDestroyed()) {
      try { await acc.webContents.executeJavaScript('window.__waitDrainIdle()'); } catch {}
      const drainDeadline = performance.now() + 2000;
      while (pendingDrainMeta.size > 0 && performance.now() < drainDeadline) {
        await sleep(5);
      }
    }
    closing = true;
    try { sock.end(); } catch {}
    await waitActiveTexturesDrained(250);
    releaseAllActiveTextures('persistentShutdown');
    try { if (src && !src.isDestroyed()) src.destroy(); } catch {}
    try { if (acc && !acc.isDestroyed()) acc.destroy(); } catch {}
    app.exit(0);
  } catch (err) {
    await failAndExit(err);
  }
});
