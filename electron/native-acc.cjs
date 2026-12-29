'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { parseFragmentedMp4 } = require('./frag-mp4.cjs');

// Native D3D11 + HLSL Compute + Direct NVENC accumulator wrapper running directly inside worker.cjs.
// Zero-copy path (encoder === 'nvenc' on NVIDIA): OpenSharedResource1 -> HLSL NV12 Compute
// -> NVENC hardware H.264 directly in VRAM -> .h264 Annex-B segment file (no PCIe YUV round-trip,
// no per-segment ffmpeg spawn). Falls back cleanly to D3D11 YUV420p staging -> ffmpeg (x264 / non-NVIDIA).

function tryLoadNativeAddon() {
  if (String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() === 'webgl') return null;
  const addonPath = path.resolve(__dirname, '..', 'native', 'seek2mp4_gpu.node');
  try {
    return require(addonPath);
  } catch {
    return null;
  }
}

// macOS: libuv feeds a child's stdin through a socketpair from the event loop, a few KB per wakeup,
// so 3 MB YUV frames held ffmpeg near 40 fps per process (6 at once: 230 fps on an M4, CPU 60% idle).
// A real pipe written by fs.write on the libuv threadpool (blocking) takes them ~2x faster (480 fps).
const macPipe = process.platform === 'darwin' && process.env.SEEK2MP4_MAC_PIPE !== '0'
  ? (() => { try { return require('./mac-iosurface.node').pipe; } catch { return null; } })()
  : null;

function createYuvRing({ frameBytes, poolSize, getStream, isDeferred, isClosed, hasPendingGpu, sharedPool, onWritten }) {
  const pool = sharedPool || [];
  if (!sharedPool) for (let i = 0; i < poolSize; i++) pool.push(Buffer.allocUnsafe(frameBytes));
  const queue = [];
  let writePaused = false;
  let inFlightWrites = 0;
  let aborted = false;
  let drainEpoch = 0;
  const idleResolvers = [];

  const borrow = () => (pool.length > 0 ? pool.pop() : Buffer.allocUnsafe(frameBytes));
  const release = (buf) => {
    if (buf && buf.length === frameBytes && pool.length < poolSize) pool.push(buf);
  };
  const maybeResolveIdle = () => {
    if (aborted || (!hasPendingGpu() && queue.length === 0 && !writePaused && inFlightWrites === 0)) {
      while (idleResolvers.length > 0) {
        const fn = idleResolvers.shift();
        try { fn(); } catch {}
      }
    }
  };
  const pump = () => {
    if (aborted || isDeferred()) return;
    while (!writePaused && queue.length > 0 && !aborted) {
      const w = queue[0];
      const stream = getStream();
      if (isClosed() || !stream || !stream.writable) {
        queue.shift();
        release(w.buf);
        if (w.onDone) { const cb = w.onDone; w.onDone = null; cb(); }
        continue;
      }
      queue.shift();
      inFlightWrites++;
      const ok = stream.write(w.buf, () => {
        inFlightWrites--;
        release(w.buf);
        if (onWritten) onWritten();
        maybeResolveIdle();
      });
      if (w.onDone) { const cb = w.onDone; w.onDone = null; cb(); }
      if (!ok) {
        writePaused = true;
        const myEpoch = drainEpoch;
        stream.once('drain', () => {
          if (myEpoch !== drainEpoch) return;
          writePaused = false;
          pump();
          maybeResolveIdle();
        });
        break;
      }
    }
    maybeResolveIdle();
  };
  const enqueue = (buf, onDone) => {
    if (aborted) {
      release(buf);
      if (onDone) { try { onDone(); } catch {} }
      return;
    }
    queue.push({ buf, onDone: onDone || null });
    pump();
  };
  const abort = () => {
    aborted = true;
    drainEpoch++;
    while (queue.length > 0) {
      const w = queue.shift();
      release(w.buf);
      if (w.onDone) { const cb = w.onDone; w.onDone = null; try { cb(); } catch {} }
    }
    writePaused = false;
    maybeResolveIdle();
  };
  const reset = () => {
    aborted = false;
    drainEpoch++;
    writePaused = false;
  };
  const waitIdle = () => {
    if (aborted || (!hasPendingGpu() && queue.length === 0 && !writePaused && inFlightWrites === 0)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      idleResolvers.push(resolve);
      maybeResolveIdle();
    });
  };
  const size = () => (aborted ? 0 : (queue.length + inFlightWrites));
  return { borrow, release, enqueue, pump, abort, reset, waitIdle, maybeResolveIdle, size };
}

// `addonOverride` swaps in another engine with the same API: electron/cpu-acc.cjs on the CPU backend,
// electron/vt-acc.cjs for --encoder vt on macOS, electron/arc-acc.cjs for SEEK2MP4_ARC=1 on Linux.
async function createNativeAccumulator({ W, H, sub, ditherSeed, transparent = false, holdFrames = false, encoder, fps, qp, preset = 'balanced', atlasCols = 1, atlasRows = 1, blurMode = 'subframe', shutter = 0.5, onFfmpegSpawn, onProgress, onDrainDone, onFatal, onPaintResult, onLiveChunk, addonOverride = null, macGpu = false }) {
  const addon = addonOverride || tryLoadNativeAddon();
  if (!addon) return null;

  const wantDirectNvenc = encoder === 'nvenc'
    && String(process.env.SEEK2MP4_NVENC || '').toLowerCase() !== 'ffmpeg';
  // QuickSync / AMF through the Media Foundation encoder MFT: frames stay on the GPU like Direct
  // NVENC. The addon decides per adapter (Intel by default, and AMD); SEEK2MP4_MF=0
  // keeps ffmpeg.
  const wantDirectMf = (encoder === 'qsv' || encoder === 'amf')
    && String(process.env.SEEK2MP4_MF ?? '').trim() !== '0';
  const wantNvof = blurMode === 'optical-flow';
  const shutterNum = Number.isFinite(Number(shutter)) ? Number(shutter) : 0.5;
  const presetMode = preset === 'fast' ? 1 : preset === 'quality' ? 2 : 0;
  const useAsyncInit = process.env.SEEK2MP4_ASYNC_INIT !== '0' && typeof addon.initAsync === 'function';

  let initRes;
  try {
    initRes = useAsyncInit
      ? await addon.initAsync(
        W, H, sub, ditherSeed >>> 0, wantDirectNvenc,
        Number(fps) || 60, Number.isFinite(Number(qp)) ? Number(qp) : 11,
        atlasCols, atlasRows,
        wantNvof ? 1 : 0, shutterNum, presetMode, wantDirectMf ? 1 : 0
      )
      : addon.init(
        W, H, sub, ditherSeed >>> 0, wantDirectNvenc,
        Number(fps) || 60, Number.isFinite(Number(qp)) ? Number(qp) : 11,
        atlasCols, atlasRows,
        wantNvof ? 1 : 0, shutterNum, presetMode, wantDirectMf ? 1 : 0,
        transparent ? 1 : 0
      );
  } catch (err) {
    if (wantNvof) throw err;
    return null;
  }
  if (addonOverride && (!initRes || !initRes.ok)) {
    throw new Error('seek2mp4 ' + (addonOverride.label || 'CPU backend') + ': ' + ((initRes && initRes.error) || 'engine init failed'));
  }
  if (!initRes || !initRes.ok) return null;

  const engineId = initRes.id;
  const yuvBytes = initRes.yuvBytes;
  const gpuRenderer = initRes.gpuRenderer;
  // True for every encoder the engine drives itself (Direct NVENC, Media Foundation or VideoToolbox).
  const nvencActive = Boolean(initRes.nvencActive);
  const directEncoder = String(initRes.directEncoder || (nvencActive ? 'nvenc' : ''));
  const nvofActive = Boolean(initRes.nvofActive);
  const flowSource = String(initRes.flowSource || '');

  let ff = null;
  let ffExit = null;
  let ffErr = '';
  let ffClosed = false;
  // ffmpeg processes of finished segments that are still encoding their last frames and writing the
  // file. With h264_qsv the next segment's ffmpeg starts while one of them finishes: each QuickSync
  // process spends ~375 ms initialising, and waiting for the old one to exit cost ~0.5 s per segment
  // boundary on an Intel HD 630 with one worker (round 56). Other encoders keep one process per worker
  // unless SEEK2MP4_FF_OVERLAP=N sets how many may still be finishing (0 turns it off for QuickSync).
  // h264_nvenc never overlaps: consumer NVIDIA drivers limit concurrent NVENC sessions.
  // libx264 with macOS GPU capture overlaps too: capture outruns the encoder there, and waiting for
  // each segment's ffmpeg to exit left the cores idle (round 68).
  const drainingFfs = new Set();
  let overlapLimit = 0;
  let pendingFfmpegArgs = null;
  let pendingFfmpegMeta = null;
  let liveFfmpegCount = 0;
  let activeFfEpoch = 0;
  let currentSegIndex = 0;
  let currentCloseDirect = true;
  let totalFrames = 0;
  let lastProgressSent = 0;
  let pollTimer = null;
  let pendingYuvCount = 0;
  // Still-frame check for the segment: CRC-32 of every YUV frame handed to the encoder, until one
  // differs from the first. A page that animates differs at its second frame, so this costs one
  // CRC of a frame (~1 ms at 1080x1920); a segment whose frames are all identical reports the
  // shared CRC, and the pool fails a virtual-time render whose whole output is one still image.
  // With a direct encoder (Direct NVENC, Media Foundation) the frames never reach JavaScript: the
  // engine hashes each NV12 frame on the GPU instead (finishNvencSegment's stillFrames/stillDigest).
  let stillFrames = 0;
  let stillCrc = -1;
  let stillVaries = false;
  const trackStill = (buf) => {
    if (stillVaries) return;
    const c = zlib.crc32(buf);
    if (stillFrames === 0) stillCrc = c;
    else if (c !== stillCrc) { stillVaries = true; return; }
    stillFrames++;
  };
  const stillState = () => (nvencActive ? null : { frames: stillFrames, crc: stillVaries ? null : stillCrc });
  const directStillState = (fRes) => {
    if (!fRes || !fRes.ok || typeof fRes.stillFrames !== 'number' || typeof fRes.stillDigest !== 'number') return null;
    return { frames: fRes.stillFrames, crc: fRes.stillDigest >= 0 ? fRes.stillDigest : null };
  };
  let fatalError = null;
  const heldTextureCallbacks = [];
  const heldTokenMap = new Map();
  let nextPaintTokenId = 0;
  let activeSegGen = 0;
  let asyncPaintActive = false;
  const releasePaintToken = (tid) => {
    const fn = heldTokenMap.get(tid);
    if (fn) {
      heldTokenMap.delete(tid);
      try { fn(); } catch {}
    }
  };
  const releaseAllPaintTokens = () => {
    for (const [tid, fn] of Array.from(heldTokenMap.entries())) {
      heldTokenMap.delete(tid);
      try { fn(); } catch {}
    }
  };
  let segChunksDelivered = 0;
  let chunkWaitNeed = 0;
  let chunkWaitResolve = null;
  const waitForChunksDelivered = (needCount) => {
    if (needCount <= 0 || segChunksDelivered >= needCount) return Promise.resolve();
    chunkWaitNeed = needCount;
    return new Promise((resolve) => {
      chunkWaitResolve = resolve;
      setTimeout(() => { if (chunkWaitResolve === resolve) { chunkWaitResolve = null; resolve(); } }, 5000);
    });
  };
  if (nvencActive && typeof onLiveChunk === 'function' && typeof addon.setChunkCallback === 'function') {
    addon.setChunkCallback(engineId, (ce) => {
      if (!ce || ce.segGen !== activeSegGen) return;
      onLiveChunk({
        segIndex: ce.segIndex,
        chunkIdx: ce.chunkIdx,
        shmName: String(ce.shmName || ''),
        ...(typeof ce.shmOffset === 'number' && ce.shmOffset >= 0 ? { shmOffset: ce.shmOffset } : {}),
        mdatBytes: Number(ce.mdatBytes) || 0,
        spsBase64: ce.sps ? ce.sps.toString('base64') : '',
        ppsBase64: ce.pps ? ce.pps.toString('base64') : '',
        sampleSizesBase64: ce.sampleSizes ? ce.sampleSizes.toString('base64') : '',
        syncSamplesBase64: ce.syncSamples ? ce.syncSamples.toString('base64') : ''
      });
      segChunksDelivered++;
      if (chunkWaitResolve && segChunksDelivered >= chunkWaitNeed) {
        const r = chunkWaitResolve; chunkWaitResolve = null; r();
      }
    });
  }
  const wantAsyncPaint = nvencActive && typeof onPaintResult === 'function'
    && typeof addon.setPaintCallback === 'function' && typeof addon.submitTextureAsync === 'function'
    && String(process.env.SEEK2MP4_ASYNC_PAINT || '') !== '0';
  if (wantAsyncPaint) {
    // (chunk callback registered unconditionally below for all nvencActive engines)
    asyncPaintActive = Boolean(addon.setPaintCallback(engineId, (ev) => {
      if (!ev) return;
      if (Array.isArray(ev.releasedTokens)) {
        for (const tid of ev.releasedTokens) releasePaintToken(tid);
      }
      if (ev.tokenId) releasePaintToken(ev.tokenId);
      if (ev.status === 'release') return;
      if (ev.segGen !== activeSegGen) return;
      if (ev.status === 'fatal') {
        failFatal(ev.error || 'native D3D11 fatal error');
        return;
      }
      if (ev.status === 'ok' && ev.emitted) {
        const now = performance.now();
        if (ev.frames === totalFrames || now - lastProgressSent >= 200) {
          lastProgressSent = now;
          if (onProgress) onProgress(ev.frames);
        }
      }
      onPaintResult(ev);
    }));
  }

  // One write lane per ffmpeg process: a lane's ring writes only to its own process's stdin, so the
  // next segment can feed a new process while the previous one still takes its last frames.
  const yuvPool = [];
  if (!nvencActive) for (let i = 0; i < 10; i++) yuvPool.push(Buffer.allocUnsafe(yuvBytes));
  let curLane = null;
  const makeLane = () => {
    // expect: this segment has ffmpeg args, so frames wait for its (possibly deferred) spawn. Without
    // args there is no process and frames are dropped, as before.
    const lane = { proc: null, exitP: null, closed: false, expect: false, ring: null, spawned: null, resolveSpawned: null };
    lane.spawned = new Promise((r) => { lane.resolveSpawned = r; });
    lane.ring = createYuvRing({
      frameBytes: yuvBytes,
      poolSize: 10,
      sharedPool: yuvPool,
      getStream: () => (lane.proc ? lane.proc.stdin : null),
      isDeferred: () => lane.expect && !lane.proc && !lane.closed,
      isClosed: () => lane.closed,
      hasPendingGpu: () => lane === curLane && pendingYuvCount > 0,
      onWritten: () => checkBacklog()
    });
    return lane;
  };
  // Frames read back but not yet taken by ffmpeg, across lanes. With overlap on, capture no longer waits
  // at segment boundaries, and on the HD 630 the queue reached ~800 MB in the main process. While it is
  // over SEEK2MP4_YUV_BACKLOG_MB (default 256 MB, ~86 frames at 1080x1920, ~21 at 4K) the worker holds
  // the page's next frame. Without overlap the queue is left as it was before 0.2.4, except where capture
  // clearly outruns the encoder: transparent video (ProRes, VP9) and repeated hold frames.
  // macOS GPU capture paints faster than ffmpeg encodes, so without a bound every frame of a segment
  // waited in RAM (8 workers: 4-5 GB on a 16 GB Mac, which then compressed memory). 64 MB there.
  const macBound = process.platform === 'darwin';
  const alwaysBound = macBound || transparent || holdFrames;
  const backlogLimit = Math.max(8, Math.floor((Number(process.env.SEEK2MP4_YUV_BACKLOG_MB) || (macBound ? 64 : 256)) * 1048576 / Math.max(1, yuvBytes || 1)));
  const backlogWaiters = [];
  const yuvBacklog = () => {
    if (!curLane) return 0;
    let n = curLane.ring.size();
    for (const e of drainingFfs) if (e.lane) n += e.lane.ring.size();
    return n;
  };
  const checkBacklog = () => {
    while (backlogWaiters.length > 0 && (fatalError || yuvBacklog() < backlogLimit)) {
      const fn = backlogWaiters.shift();
      try { fn(); } catch {}
    }
  };
  const whenBacklogRoom = (fn) => {
    if (nvencActive || (overlapLimit === 0 && !alwaysBound) || fatalError || yuvBacklog() < backlogLimit) { fn(); return; }
    backlogWaiters.push(fn);
  };
  curLane = nvencActive ? null : makeLane();
  let yuvRing = curLane ? curLane.ring : null;

  const cancelPoll = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const failFatal = (msg) => {
    if (fatalError) return;
    fatalError = String(msg);
    cancelPoll();
    checkBacklog();
    if (onFatal) onFatal(fatalError);
  };

  const drainTexReleases = (blocking = false) => {
    if (heldTextureCallbacks.length === 0) return;
    const n = addon.pollTexReleases(engineId, blocking);
    for (let i = 0; i < n && heldTextureCallbacks.length > 0; i++) {
      const releaseFn = heldTextureCallbacks.shift();
      try { releaseFn(); } catch {}
    }
    const err = addon.lastError ? addon.lastError(engineId) : null;
    if (err) failFatal(err);
  };

  const drainYuv = (blockingOne = false) => {
    if (!yuvRing) return 0;
    let drained = 0;
    while (pendingYuvCount > 0) {
      const buf = yuvRing.borrow();
      const got = addon.readYuvFrame(engineId, buf, blockingOne && drained === 0);
      if (!got) {
        yuvRing.release(buf);
        break;
      }
      pendingYuvCount = Math.max(0, pendingYuvCount - 1);
      drained++;
      trackStill(buf);
      yuvRing.enqueue(buf);
      if (blockingOne) break;
    }
    yuvRing.maybeResolveIdle();
    return drained;
  };

  const schedulePoll = () => {
    if (fatalError || pollTimer !== null) return;
    if (pendingYuvCount === 0 && heldTextureCallbacks.length === 0) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (fatalError) return;
      drainTexReleases(false);
      if (!nvencActive) drainYuv(false);
      if (pendingYuvCount > 0 || heldTextureCallbacks.length > 0) schedulePoll();
    }, 1);
  };

  const spawnFfmpeg = (ffmpegArgs, segIndex, segEpoch) => {
    if (ff || drainingFfs.size > overlapLimit || liveFfmpegCount > drainingFfs.size) {
      failFatal('seek2mp4 invariant violation: attempted concurrent ffmpeg spawn (live=' + liveFfmpegCount + ', draining=' + drainingFfs.size + ')');
      return;
    }
    const errBox = { text: '' };
    ffErr = '';
    ffClosed = false;
    // With 'pipe:1' as output the segment stays in memory and goes to the parent, which writes the
    // final file (src/stream-mux.ts); otherwise ffmpeg writes a segment file.
    const toMemory = ffmpegArgs[ffmpegArgs.length - 1] === 'pipe:1';
    const fds = macPipe ? macPipe() : null;
    const proc = spawn(ffmpegArgs[0], ffmpegArgs.slice(1), {
      stdio: [fds ? fds[0] : 'pipe', toMemory ? 'pipe' : 'ignore', 'pipe'],
      windowsHide: true
    });
    if (fds) {
      fs.closeSync(fds[0]);
      proc.stdin = fs.createWriteStream('', { fd: fds[1], highWaterMark: 4 * yuvBytes });
    }
    if (toMemory) {
      proc.__outChunks = [];
      proc.stdout.on('data', (chunk) => proc.__outChunks.push(chunk));
    }
    proc.__errBox = errBox;
    proc.__segEpoch = segEpoch;
    proc.__segIndex = segIndex;
    proc.__countedExit = false;
    liveFfmpegCount++;
    const markProcExited = () => {
      if (!proc.__countedExit) {
        proc.__countedExit = true;
        liveFfmpegCount = Math.max(0, liveFfmpegCount - 1);
      }
    };
    ff = proc;
    const lane = curLane;
    const markLaneClosed = () => {
      if (lane && lane.proc === proc && !lane.closed) {
        lane.closed = true;
        lane.ring.abort();
        checkBacklog();
      }
    };
    if (proc.pid && onFfmpegSpawn) onFfmpegSpawn({ pid: proc.pid, segIndex, segEpoch });
    proc.stderr.on('data', (chunk) => {
      errBox.text += chunk.toString('utf8');
      if (errBox.text.length > 16384) errBox.text = errBox.text.slice(-16384);
      if (ff === proc && proc.__segEpoch === activeFfEpoch) ffErr = errBox.text;
    });
    let resolveExit = null;
    let exitSettled = false;
    const settleExit = (res) => {
      markProcExited();
      if (!exitSettled) {
        exitSettled = true;
        if (resolveExit) resolveExit(res);
      }
    };
    ffExit = new Promise((resolve) => { resolveExit = resolve; });
    if (lane) {
      lane.proc = proc;
      lane.exitP = ffExit;
      lane.closed = false;
      lane.ring.reset();
      lane.resolveSpawned();
    }
    proc.on('error', (err) => {
      errBox.text += '\n' + (err?.message || String(err));
      if (ff === proc) ffClosed = true;
      markLaneClosed();
      settleExit({ code: -1, sig: null, err: errBox.text });
    });
    proc.on('close', (code, sig) => {
      if (ff === proc) ffClosed = true;
      markLaneClosed();
      settleExit({ code: code ?? -1, sig, err: errBox.text });
    });
    proc.stdin.on('error', () => {
      if (ff === proc) ffClosed = true;
      markLaneClosed();
    });
  };

  const beginSegment = ({ segIndex, segEpoch, frames, ffmpegArgs, rawH264Path, initialEpoch, outMode = 0, directTarget = '', directOffset = -1, closeDirect = true, chunkFrames = 0, segTimes = null }) => {
    cancelPoll();
    drainTexReleases(true);
    while (heldTextureCallbacks.length > 0) {
      const fn = heldTextureCallbacks.shift();
      try { fn(); } catch {}
    }
    releaseAllPaintTokens();
    activeSegGen++;
    segChunksDelivered = 0;
    chunkWaitNeed = 0;
    chunkWaitResolve = null;
    if (yuvRing) {
      yuvRing.abort();
      if (ff && !ffClosed) { try { ff.kill(); } catch {} }
      ff = null;
      ffExit = null;
      ffClosed = false;
      yuvRing.reset();
      curLane.proc = null;
      curLane.exitP = null;
      curLane.closed = false;
      curLane.expect = false;
      curLane.spawned = new Promise((r) => { curLane.resolveSpawned = r; });
    }
    releaseAllPaintTokens();
    pendingFfmpegArgs = null;
    pendingFfmpegMeta = null;
    pendingYuvCount = 0;
    fatalError = null;
    stillFrames = 0;
    stillCrc = -1;
    stillVaries = false;

    activeFfEpoch = typeof segEpoch === 'number' ? segEpoch : (activeFfEpoch + 1);
    currentSegIndex = typeof segIndex === 'number' ? segIndex : currentSegIndex;
    totalFrames = Number(frames) || 0;
    lastProgressSent = 0;

    currentCloseDirect = closeDirect !== false;
    const effOutMode = nvencActive ? (Number(outMode) || 0) : 0;
    if (Array.isArray(segTimes) && typeof addon.setSegmentTimes === 'function') {
      addon.setSegmentTimes(engineId, segTimes);
    }
    const bRes = addon.beginSegment(
      engineId,
      totalFrames,
      (Number(initialEpoch) || 0) & 0xf,
      nvencActive ? String(rawH264Path || '') : '',
      effOutMode,
      effOutMode > 0 ? String(directTarget || '') : '',
      effOutMode === 1 ? Number(directOffset ?? -1) : -1,
      effOutMode === 3 ? (Number(chunkFrames) || 15) : 0,
      Number(segIndex) || 0
    );
    if (!bRes || !bRes.ok) {
      return { ok: false, error: (bRes && bRes.error) || 'native beginSegment failed' };
    }

    if (!nvencActive) {
      const ovEnv = process.env.SEEK2MP4_FF_OVERLAP;
      const args = Array.isArray(ffmpegArgs) ? ffmpegArgs : [];
      overlapLimit = args.includes('h264_nvenc')
        ? 0
        : (ovEnv !== undefined && ovEnv !== '' && Number.isFinite(Number(ovEnv))
            ? Math.min(4, Math.max(0, Math.floor(Number(ovEnv))))
            : (args.includes('h264_qsv') || (macGpu && args.includes('libx264')) ? 1 : 0));
      checkBacklog();
      curLane.expect = args.length > 0;
      if (!curLane.expect) curLane.resolveSpawned();
      if (drainingFfs.size > overlapLimit) {
        pendingFfmpegArgs = ffmpegArgs;
        pendingFfmpegMeta = { segIndex: currentSegIndex, segEpoch: activeFfEpoch };
      } else if (Array.isArray(ffmpegArgs) && ffmpegArgs.length > 0) {
        spawnFfmpeg(ffmpegArgs, currentSegIndex, activeFfEpoch);
      }
    }
    return { ok: true, nvencActive };
  };

  const processPaint = (ntHandleBuf, releaseTextureFn) => {
    if (fatalError) {
      try { releaseTextureFn(); } catch {}
      return { status: 'ignore' };
    }
    if (asyncPaintActive) {
      const tid = (++nextPaintTokenId) >>> 0 || 1;
      heldTokenMap.set(tid, releaseTextureFn);
      if (!addon.submitTextureAsync(engineId, ntHandleBuf, tid)) {
        releasePaintToken(tid);
        return { status: 'ignore' };
      }
      return { status: 'queued' };
    }
    drainTexReleases(false);
    if (!nvencActive) drainYuv(false);

    let r = addon.processTexture(engineId, ntHandleBuf);
    if (!nvencActive && r.status === 'need_drain') {
      drainYuv(true);
      r = addon.processTexture(engineId, ntHandleBuf);
    }

    if (r.holdTex) {
      heldTextureCallbacks.push(releaseTextureFn);
    } else {
      try { releaseTextureFn(); } catch {}
    }

    if (r.status === 'fatal') {
      failFatal(r.error || 'native D3D11 fatal error');
      return r;
    }
    if (r.status === 'ok') {
      pendingYuvCount = r.pendingYuv || 0;
      drainTexReleases(false);
      if (fatalError) return { status: 'fatal', error: fatalError };
      if (!nvencActive) drainYuv(false);
      if (r.emitted) {
        const now = performance.now();
        if (r.frames === totalFrames || now - lastProgressSent >= 200) {
          lastProgressSent = now;
          if (onProgress) onProgress(r.frames);
        }
      }
      if (pendingYuvCount > 0 || heldTextureCallbacks.length > 0) schedulePoll();
    }
    return r;
  };

  const repeatPaint = (fid, ep) => {
    if (fatalError) return { status: 'ignore' };
    if (nvencActive || typeof addon.repeatFrame !== 'function') return { status: 'need_paint' };
    drainYuv(false);

    let r = addon.repeatFrame(engineId, fid, ep);
    if (r.status === 'need_drain') {
      drainYuv(true);
      r = addon.repeatFrame(engineId, fid, ep);
    }
    if (r.status === 'fatal') {
      failFatal(r.error || 'native repeatFrame fatal error');
      return r;
    }
    if (r.status === 'ok') {
      pendingYuvCount = r.pendingYuv || 0;
      drainYuv(false);
      if (r.emitted) {
        const now = performance.now();
        if (r.frames === totalFrames || now - lastProgressSent >= 200) {
          lastProgressSent = now;
          if (onProgress) onProgress(r.frames);
        }
      }
      if (pendingYuvCount > 0) schedulePoll();
    }
    return r;
  };

  const finishAsyncDrain = async (segIndex, segEpoch) => {
    const t0 = performance.now();
    cancelPoll();
    drainTexReleases(true);
    while (heldTextureCallbacks.length > 0) {
      const fn = heldTextureCallbacks.shift();
      try { fn(); } catch {}
    }

    const stampEpoch = typeof segEpoch === 'number' ? segEpoch : activeFfEpoch;

    if (nvencActive) {
      const fRes = addon.finishNvencSegment(engineId, currentCloseDirect);
      releaseAllPaintTokens();
      if (fRes && fRes.ok && fRes.outMode === 3 && Number(fRes.chunkCount) > 0) {
        await waitForChunksDelivered(Number(fRes.chunkCount));
      }
      const st = addon.getStats(engineId);
      const flushMs = performance.now() - t0;
      const outMode = (fRes && typeof fRes.outMode === 'number') ? fRes.outMode : 0;
      const directMeta = (fRes && fRes.ok && (outMode === 1 || outMode === 2 || outMode === 3))
        ? (outMode === 3
            ? { outMode: 3, chunkCount: Number(fRes.chunkCount) || 0, mdatBytes: Number(fRes.mdatBytes) || 0 }
            : {
                outMode,
                spsBase64: fRes.sps ? fRes.sps.toString('base64') : '',
                ppsBase64: fRes.pps ? fRes.pps.toString('base64') : '',
                sampleSizesBase64: fRes.sampleSizes ? fRes.sampleSizes.toString('base64') : '',
                syncSamplesBase64: fRes.syncSamples ? fRes.syncSamples.toString('base64') : '',
                mdatBytes: Number(fRes.mdatBytes) || 0,
                ...(outMode === 1 ? { directEndOffset: Number(fRes.directEndOffset) || 0 } : {}),
                ...(outMode === 2 ? { shmName: String(fRes.shmName || '') } : {})
              })
        : null;
      const avccSegment = (!directMeta && fRes && fRes.ok && fRes.inMemory)
        ? {
            sps: fRes.sps,
            pps: fRes.pps,
            mdat: fRes.mdat,
            sampleSizes: fRes.sampleSizes,
            syncSamples: fRes.syncSamples
          }
        : null;
      if (onDrainDone) {
        await Promise.resolve(onDrainDone({
          segIndex,
          segEpoch: stampEpoch,
          code: fRes && fRes.ok ? 0 : 1,
          sig: null,
          err: fRes && fRes.ok ? '' : (fRes && fRes.error ? fRes.error : 'native NVENC segment flush failed'),
          drainMs: flushMs,
          rawH264: true,
          inMemoryAvcc: Boolean(avccSegment),
          avccSegment,
          directMeta
        }));
      }
      return {
        code: fRes && fRes.ok ? 0 : 1,
        signal: null,
        err: '',
        fatalError: fatalError || (!fRes || !fRes.ok ? ((fRes && fRes.error) || `${directEncoder || 'native'} encoder failed`) : null),
        frames: st.frames,
        subframes: st.subframes,
        paints: st.subframes,
        rejectedStale: st.rejectedStale,
        rewinds: st.rewinds,
        captureGaps: 0,
        markerDisagreements: st.markerDisagreements,
        syncsCreated: 0,
        syncsDeleted: 0,
        syncsLive: 0,
        accumMs: st.accumMs,
        readMs: st.readMs,
        drainMs: flushMs,
        gpuRenderer: st.gpuRenderer || gpuRenderer,
        finalEpoch: st.finalEpoch,
        rawH264: true,
        still: directStillState(fRes)
      };
    }

    const stBefore = addon.getStats(engineId);
    pendingYuvCount = stBefore.pendingYuv || 0;
    while (pendingYuvCount > 0) {
      if (drainYuv(true) === 0) break;
    }
    // The segment's ffmpeg may not exist yet: its spawn waits while older processes finish (always
    // so without overlap). Its frames stay queued in the lane until then.
    const lane = curLane;
    if (lane.expect && !lane.proc && !fatalError) await lane.spawned;
    const proc = lane.proc;
    const exitP = lane.exitP;
    const endInput = () => {
      if (proc && proc.stdin && proc.stdin.writable) {
        try { proc.stdin.end(); } catch {}
      }
    };
    let written;
    let doneLane = null;
    if (overlapLimit > 0) {
      // Hand the frames still queued for this segment to its own lane and return: the next segment
      // starts capturing into a new ffmpeg (which initialises its encoder meanwhile) while this one
      // takes its last frames. Older lanes finish writing first, so at most one lane is behind.
      for (const e of drainingFfs) await e.written;
      doneLane = lane;
      curLane = makeLane();
      yuvRing = curLane.ring;
      written = doneLane.ring.waitIdle().then(endInput);
    } else {
      await lane.ring.waitIdle();
      endInput();
      written = Promise.resolve();
    }
    ff = null;
    ffExit = null;
    ffClosed = false;
    const st = addon.getStats(engineId);
    const entry = { segIndex, segEpoch: stampEpoch, proc, lane: doneLane, written, donePromise: null };
    entry.donePromise = written.then(() => (exitP ? exitP : { code: 0, sig: null, err: '' })).then((exited) => {
      const drainMs = performance.now() - t0;
      drainingFfs.delete(entry);
      checkBacklog();
      let avccSegment = null;
      let { code, err } = exited;
      if (proc && proc.__outChunks) {
        try {
          if (code === 0) avccSegment = parseFragmentedMp4(Buffer.concat(proc.__outChunks));
        } catch (e) {
          code = -1;
          err = (err || '') + '\n' + e.message;
        }
        proc.__outChunks = null;
      }
      if (onDrainDone) {
        onDrainDone({
          segIndex,
          segEpoch: stampEpoch,
          code,
          sig: exited.sig,
          err: String(err || '').slice(-2000),
          drainMs,
          rawH264: false,
          inMemoryAvcc: Boolean(avccSegment),
          avccSegment
        });
      }
      if (pendingFfmpegArgs && !ff && !fatalError && drainingFfs.size <= overlapLimit) {
        const args = pendingFfmpegArgs;
        const meta = pendingFfmpegMeta || { segIndex: currentSegIndex, segEpoch: activeFfEpoch };
        pendingFfmpegArgs = null;
        pendingFfmpegMeta = null;
        spawnFfmpeg(args, meta.segIndex, meta.segEpoch);
        yuvRing.pump();
      }
      return exited;
    });
    drainingFfs.add(entry);

    return {
      code: 0,
      signal: null,
      err: '',
      fatalError,
      frames: st.frames,
      subframes: st.subframes,
      paints: st.subframes,
      rejectedStale: st.rejectedStale,
      rewinds: st.rewinds,
      captureGaps: 0,
      markerDisagreements: st.markerDisagreements,
      syncsCreated: 0,
      syncsDeleted: 0,
      syncsLive: 0,
      accumMs: st.accumMs,
      readMs: st.readMs,
      reusedSubframes: st.reusedSubframes || 0,
      drainMs: performance.now() - t0,
      gpuRenderer: st.gpuRenderer || gpuRenderer,
      finalEpoch: st.finalEpoch,
      rawH264: false,
      still: stillState()
    };
  };

  const waitDrainIdle = async () => {
    while (drainingFfs.size > 0) await Promise.all([...drainingFfs].map((e) => e.donePromise));
    return true;
  };

  const abort = () => {
    cancelPoll();
    try { drainTexReleases(true); } catch {}
    while (heldTextureCallbacks.length > 0) {
      const fn = heldTextureCallbacks.shift();
      try { fn(); } catch {}
    }
    pendingFfmpegArgs = null;
    pendingFfmpegMeta = null;
    if (yuvRing) yuvRing.abort();
    if (curLane) curLane.resolveSpawned();
    while (backlogWaiters.length > 0) { const fn = backlogWaiters.shift(); try { fn(); } catch {} }
    if (ff && !ffClosed) { try { ff.kill(); } catch {} }
    for (const e of drainingFfs) {
      if (e.lane) e.lane.ring.abort();
      if (e.proc) { try { e.proc.kill(); } catch {} }
    }
  };

  const destroy = () => {
    abort();
    try { addon.destroy(engineId); } catch {}
  };

  const openNativeVideo = (p) => {
    if (!nvencActive || typeof addon.openNativeVideo !== 'function') return { ok: false, error: 'unavailable' };
    return addon.openNativeVideo(
      engineId, String(p.path || ''),
      Number(p.dstX) || 0, Number(p.dstY) || 0, Number(p.dstW) || 0, Number(p.dstH) || 0,
      Number(p.radius) || 0, String(p.fit || 'contain'),
      Number(p.alphaOverlay) || 0, Number(p.rate) || 1, Boolean(p.loop)
    );
  };
  const updateNativeVideoRect = (p) => {
    if (!nvencActive || typeof addon.updateNativeVideoRect !== 'function') return false;
    return addon.updateNativeVideoRect(
      engineId, Number(p.dstX) || 0, Number(p.dstY) || 0, Number(p.dstW) || 0, Number(p.dstH) || 0,
      Number(p.radius) || 0, String(p.fit || 'contain'), Number(p.alphaOverlay) || 0
    );
  };
  const closeNativeVideo = () => {
    if (typeof addon.closeNativeVideo === 'function') addon.closeNativeVideo(engineId);
  };

  const truncateSegment = (newFrames) => {
    const n = Number(newFrames) || 0;
    if (!nvencActive || typeof addon.truncateSegment !== 'function' || n <= 0) {
      return { ok: false, error: 'truncateSegment unavailable' };
    }
    const r = addon.truncateSegment(engineId, n);
    if (r && r.ok) totalFrames = Number(r.totalFrames) || n;
    return r || { ok: false, error: 'truncateSegment failed' };
  };

  const finishCoopChunk = () => {
    cancelPoll();
    drainTexReleases(true);
    while (heldTextureCallbacks.length > 0) {
      const fn = heldTextureCallbacks.shift();
      try { fn(); } catch {}
    }
    const fRes = addon.finishCoopChunk(engineId);
    releaseAllPaintTokens();
    const st = addon.getStats(engineId);
    return {
      ok: Boolean(fRes && fRes.ok),
      code: fRes && fRes.ok ? 0 : 1,
      err: fRes && fRes.error ? String(fRes.error) : '',
      error: fRes && fRes.error ? String(fRes.error) : '',
      fatalError,
      shmName: fRes && fRes.shmName ? String(fRes.shmName) : '',
      frames: st.frames,
      subframes: st.subframes,
      paints: st.subframes,
      rejectedStale: st.rejectedStale,
      rewinds: st.rewinds,
      markerDisagreements: st.markerDisagreements,
      accumMs: st.accumMs,
      readMs: st.readMs,
      finalEpoch: st.finalEpoch,
      gpuRenderer: st.gpuRenderer || gpuRenderer
    };
  };

  const openCoopInput = (shmName, expectedFrames) => {
    if (!nvencActive || typeof addon.openCoopInput !== 'function') {
      return { ok: false, error: 'openCoopInput unavailable' };
    }
    return addon.openCoopInput(engineId, String(shmName || ''), Number(expectedFrames) || 0);
  };

  const feedCoopAvailable = () => {
    if (!nvencActive || typeof addon.feedCoopAvailable !== 'function') {
      return { ok: false, error: 'feedCoopAvailable unavailable' };
    }
    return addon.feedCoopAvailable(engineId);
  };

  const closeCoopInput = () => {
    if (typeof addon.closeCoopInput === 'function') addon.closeCoopInput(engineId);
  };

  return {
    gpuRenderer,
    surfaceFrames: Boolean(initRes.surfaceFrames),
    nvencActive,
    directEncoder,
    nvofActive,
    flowSource,
    openNativeVideo,
    updateNativeVideoRect,
    closeNativeVideo,
    beginSegment,
    processPaint,
    repeatPaint,
    finishAsyncDrain,
    whenBacklogRoom,
    truncateSegment,
    finishCoopChunk,
    openCoopInput,
    feedCoopAvailable,
    closeCoopInput,
    waitDrainIdle,
    abort,
    destroy
  };
}

function releaseNativeShm(names) {
  const addon = tryLoadNativeAddon();
  if (addon && typeof addon.releaseShm === 'function') {
    try { addon.releaseShm(names); } catch {}
  }
}

module.exports = { createNativeAccumulator, tryLoadNativeAddon, releaseNativeShm };
