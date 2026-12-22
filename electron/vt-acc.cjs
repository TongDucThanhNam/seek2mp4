'use strict';

// macOS --encoder vt: the addon API that native-acc.cjs drives on native/seek2mp4_gpu.node, over
// electron/mac-vt.node.
//
//   IOSurface (Chromium on Metal) -> 8 px marker at y = H -> stale / rewind / accept (the protocol of
//   the D3D11 engine and cpu-acc.cjs) -> Metal: subframe sum, dither, BT.709 NV12 in a VideoToolbox
//   buffer -> VideoToolbox -> H.264 samples written straight into the MP4 or a spill file
//
// Pixels never enter JavaScript and no ffmpeg runs. A paint is { ioSurface, x, y, width, height }; its
// texture is held until pollTexReleases reports that Metal has read it.

const RENDERER_LABEL = 'Apple GPU (Metal compositing, VideoToolbox H.264)';

function createVtAddon(native = require('./mac-vt.node')) {
  const engines = new Map();

  const init = (W, H, sub, ditherSeed, _wantDirectNvenc, fps, qp, atlasCols, atlasRows, nvof) => {
    if ((atlasCols || 1) !== 1 || (atlasRows || 1) !== 1) return { ok: false, error: '--atlas needs the Windows GPU backend' };
    if (nvof) return { ok: false, error: '--nvof needs an NVIDIA GPU on the Windows backend' };
    const s = Math.max(1, sub | 0);
    const r = native.createEngine(W, H, s, ditherSeed >>> 0, fps, qp);
    if (!r.ok) return r;
    engines.set(r.id, {
      W, H, sub: s,
      totalFrames: 0, framesEncoded: 0, nextExpected: 1, subInFrame: 0,
      epoch: 0, rewinds: 0, maxRewinds: 200,
      stats: { rejectedStale: 0, markerDisagreements: 0, accumMs: 0 }
    });
    return { ok: true, id: r.id, yuvBytes: 0, gpuRenderer: RENDERER_LABEL, nvencActive: true, directEncoder: 'vt', nvofActive: false };
  };

  const beginSegment = (id, totalFrames, initialEpoch, _rawH264Path, outMode, directTarget, directOffset) => {
    const e = engines.get(id);
    if (!e) return { ok: false, error: 'unknown engine' };
    if (outMode !== 1 || !directTarget) return { ok: false, error: '--encoder vt only writes direct MP4 files (outMode 1, got ' + outMode + ')' };
    e.totalFrames = Number(totalFrames) || 0;
    e.maxRewinds = Math.max(200, e.totalFrames * 4);
    e.framesEncoded = 0;
    e.nextExpected = 1;
    e.subInFrame = 0;
    e.epoch = (Number(initialEpoch) || 0) & 0xf;
    e.rewinds = 0;
    e.stats = { rejectedStale: 0, markerDisagreements: 0, accumMs: 0 };
    return native.beginSegment(id, e.totalFrames, directTarget, directOffset);
  };

  const processTexture = (id, paint) => {
    const e = engines.get(id);
    if (!e || e.framesEncoded >= e.totalFrames) return { status: 'ignore' };
    const { W, H, sub } = e;
    const raw = paint.width >= W && paint.height >= H + 1 ? native.readMarker(paint.ioSurface, paint.x, paint.y + H) : -2;
    if (raw === -1) e.stats.markerDisagreements++;
    const ep = (raw >>> 20) & 0xf;
    const fid = raw & 0xfffff;
    if (raw < 0 || fid === 0 || ep !== e.epoch || fid < e.nextExpected) {
      e.stats.rejectedStale++;
      return { status: 'stale' };
    }
    if (fid > e.nextExpected) {
      e.rewinds++;
      if (e.rewinds > e.maxRewinds) return { status: 'fatal', error: 'seek2mp4 rewind limit exceeded' };
      e.epoch = (e.epoch + 1) & 0xf;
      e.nextExpected = e.framesEncoded * sub + 1;
      e.subInFrame = 0;
      return { status: 'rewind', rewindId: e.nextExpected, epoch: e.epoch };
    }
    const t0 = performance.now();
    const r = native.submitPaint(id, paint.ioSurface, paint.x, paint.y, e.subInFrame);
    e.stats.accumMs += performance.now() - t0;
    // Metal may already be reading the surface when a later step fails, so the texture stays held.
    if (!r.ok) return { status: 'fatal', error: 'seek2mp4 VideoToolbox: ' + r.error, holdTex: true };
    e.nextExpected++;
    e.subInFrame = (e.subInFrame + 1) % sub;
    const emitted = e.subInFrame === 0;
    if (emitted) e.framesEncoded++;
    return {
      status: 'ok', id: fid, epoch: e.epoch, emitted,
      done: e.framesEncoded >= e.totalFrames, frames: e.framesEncoded,
      pendingYuv: 0, holdTex: true
    };
  };

  const getStats = (id) => {
    const e = engines.get(id);
    const s = e ? e.stats : { rejectedStale: 0, markerDisagreements: 0, accumMs: 0 };
    return {
      frames: e ? e.framesEncoded : 0,
      subframes: e ? e.framesEncoded * e.sub : 0,
      rejectedStale: s.rejectedStale,
      rewinds: e ? e.rewinds : 0,
      markerDisagreements: s.markerDisagreements,
      accumMs: s.accumMs,
      readMs: 0,
      finalEpoch: e ? e.epoch : 0,
      pendingYuv: 0,
      gpuRenderer: RENDERER_LABEL
    };
  };

  return {
    label: 'VideoToolbox',
    init,
    beginSegment,
    processTexture,
    pollTexReleases: (id, wait) => native.pollReleases(id, Boolean(wait)),
    finishNvencSegment: (id, closeDirect) => {
      const r = native.finishSegment(id, closeDirect);
      return r.ok ? r : { ...r, error: 'seek2mp4 VideoToolbox: ' + r.error };
    },
    getStats,
    destroy: (id) => { if (engines.delete(id)) native.destroyEngine(id); }
  };
}

module.exports = { createVtAddon };
