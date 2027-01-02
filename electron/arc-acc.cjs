'use strict';

// Linux zero-copy engine for Intel Arc (VAAPI) and NVIDIA (NVENC): the API native-acc.cjs drives, like the D3D11 engine.
//   Chromium (ANGLE Vulkan) paints into a dma-buf ─► marker row read with a tiny Vulkan copy ─► same stale /
//   rewind / accept protocol ─► fd passed to native/arc/arcenc or nvidia/nvarcenc ─► GPU import, RGB->NV12, hardware H.264.
const path = require('node:path');
const dir = path.resolve(__dirname, '..', 'native', 'arc');

const READY = 1, RELEASED = 2, FINISHED = 3, ERROR = 4;
const MAX_HELD = 6;
const LABEL = 'Arc zero-copy';
const tag = (msg) => `${LABEL}: ${msg}`;
const RELEASE_TIMEOUT_MS = 10000;
// Time left for the oldest frame the helper still holds (e.sent: when each held frame was sent).
const releaseWait = (e) => Math.max(1, Math.ceil(RELEASE_TIMEOUT_MS - (performance.now() - (e.sent[0] ?? performance.now()))));

// `nat`: tests pass a fake addon.
function createArcAddon(nat = null, nvidia = false) {
  const helper = nvidia ? 'nvarcenc' : 'arcenc';
  const helperPath = nvidia ? path.join(dir, 'nvidia', 'nvarcenc') : path.join(dir, 'arcenc');
  const engines = new Map();
  let nextId = 1;

  const fail = (e, msg) => {
    if (!e.error) e.error = msg;
    if (!e.dead) { e.dead = true; nat.stop(e.sock, e.pid, 1); }
    return { type: ERROR, msg: e.error };
  };

  const pump = (e, wantType, timeoutMs) => {
    if (e.error) return { type: ERROR, msg: e.error };
    for (;;) {
      const r = nat.recv(e.sock, wantType ? timeoutMs : 0);
      if (!r) {
        if (wantType) return fail(e, `${helper} timed out`);
        if (e.sent.length > 0 && performance.now() - e.sent[0] >= RELEASE_TIMEOUT_MS) return fail(e, `${helper} timed out`);
        return null;
      }
      if (r[0] === RELEASED) {
        e.released += r[1];
        e.held -= r[1];
        e.sent.splice(0, r[1]);
        if (wantType === RELEASED) return { type: RELEASED };
        continue;
      }
      if (r[0] === ERROR) return fail(e, r[5] || `${helper} failed`);
      if (r[0] === wantType) return { type: r[0], a: r[1], b: r[2], tVpp: r[3], tEnc: r[4] };
    }
  };

  // A send failed: the helper is gone, but its own error message is usually still queued.
  const sendFailed = (e, what, s) => {
    for (let r = nat.recv(e.sock, 0); r; r = nat.recv(e.sock, 0)) if (r[0] === ERROR) return fail(e, r[5] || `${helper} failed`).msg;
    return fail(e, `${helper} is gone (` + what + ' ' + s + ')').msg;
  };

  const init = (W, H, sub, _seed, _nv, fps, qp) => {
    if (sub !== 1) return { ok: false, error: 'the Arc zero-copy engine has no motion blur (--subframes 1 only)' };
    const node = process.env.SEEK2MP4_VAAPI_DEVICE || '/dev/dri/renderD128'; // render() sets it to findVaapiDevice()
    let sock, pid;
    try {
      nat ??= require(path.join(dir, 'dmabuf.node'));
      [sock, pid] = nat.start([helperPath, String(W), String(H), String(Math.round(fps)), String(qp), 'h264_vaapi', node]);
    } catch (err) { return { ok: false, error: String(err.message || err) }; }
    const e = { W, H, sock, pid, dead: false, held: 0, sent: [], released: 0, proven: false, error: null, totalFrames: 0, frames: 0, nextExpected: 1, epoch: 0, rewinds: 0, stale: 0, disagree: 0, markerMs: 0, encMs: 0 };
    const r = pump(e, READY, 15000);
    if (r.type !== READY) { fail(e, r.msg); return { ok: false, error: r.msg }; }
    const id = nextId++;
    engines.set(id, e);
    return {
      ok: true,
      id,
      yuvBytes: 0,
      gpuRenderer: nvidia ? 'Zero-copy (Chromium Vulkan -> dma-buf -> NVENC H.264)' : 'Zero-copy (Chromium Vulkan -> dma-buf -> VA-API H.264)',
      nvencActive: true,
      directEncoder: 'vaapi',
      nvofActive: false
    };
  };

  const beginSegment = (id, totalFrames, epoch, h264Path, _outMode, _directTarget, _directOffset, _chunkFrames, segIndex) => {
    const e = engines.get(id);
    if (!e) return { ok: false, error: 'unknown engine' };
    if (e.error) return { ok: false, error: e.error };
    if (!h264Path) return { ok: false, error: 'arc engine needs a raw h264 path' };
    if (Buffer.byteLength(h264Path) > 1023 || h264Path.includes('\0')) return { ok: false, error: 'segment path too long' };
    Object.assign(e, { totalFrames, frames: 0, nextExpected: 1, epoch: epoch & 0xf, rewinds: 0, stale: 0, disagree: 0, markerMs: 0, encMs: 0, stillHash: undefined, stillFrames: 0, stillBroken: false, stillNull: false });
    const s = nat.send(e.sock, 1, -1, Number(segIndex) || 0, 0, 0, '0', h264Path);
    if (s === 0) return { ok: true };
    return { ok: false, error: sendFailed(e, 'begin', s) };
  };

  const processTexture = (id, info) => {
    const e = engines.get(id);
    if (!e) return { status: 'ignore' };
    if (e.error) return { status: 'fatal', error: e.error };
    if (e.frames >= e.totalFrames) return { status: 'ignore' };
    const pix = info && info.handle && info.handle.nativePixmap;
    const p = pix && pix.planes && pix.planes[0];
    if (!p || info.codedSize.height < e.H + 1 || info.codedSize.width < e.W) return { status: 'fatal', error: 'unexpected dma-buf frame ' + JSON.stringify(info && info.codedSize) };
    if (info.pixelFormat !== 'bgra' || pix.planes.length !== 1) return { status: 'fatal', error: 'unexpected dma-buf format ' + info.pixelFormat + ' planes ' + pix.planes.length };
    if (p.stride % 4 !== 0 || p.stride < e.W * 4) return { status: 'fatal', error: 'unexpected dma-buf stride ' + p.stride + ' for width ' + e.W };
    if (String(pix.modifier) !== '0') return { status: 'fatal', error: 'dma-buf is not linear (modifier ' + pix.modifier + ')' };
    const t0 = performance.now();
    const wantHash = !e.stillBroken && !e.stillNull;
    const res = wantHash ? nat.marker(p.fd, p.offset + e.H * p.stride, p.size, p.stride, e.W, e.H) : nat.marker(p.fd, p.offset + e.H * p.stride, p.size);
    const raw = Array.isArray(res) ? res[0] : res;
    const hash = Array.isArray(res) ? res[1] : undefined;
    e.markerMs += performance.now() - t0;
    if (raw < -1) return { status: 'fatal', error: 'cannot read the marker row on the GPU (' + raw + ')' };
    if (raw < 0) { e.disagree++; e.stale++; return { status: 'stale' }; }
    const ep = (raw >>> 20) & 0xf, fid = raw & 0xfffff;
    if (fid === 0 || ep !== e.epoch || fid < e.nextExpected) { e.stale++; return { status: 'stale' }; }
    if (fid > e.nextExpected) {
      if (++e.rewinds > Math.max(200, e.totalFrames * 4)) return { status: 'fatal', error: 'rewind limit exceeded' };
      e.epoch = (e.epoch + 1) & 0xf;
      e.nextExpected = e.frames + 1;
      return { status: 'rewind', rewindId: e.nextExpected, epoch: e.epoch };
    }
    if (wantHash) {
      if (hash === null) { e.stillNull = true; }
      else if (e.stillHash === undefined) { e.stillHash = hash; e.stillFrames = 1; }
      else if (hash === e.stillHash) { e.stillFrames++; }
      else { e.stillBroken = true; }
    }
    const s = nat.send(e.sock, 2, p.fd, p.stride, p.offset, p.size, '0', '');
    if (s !== 0) return { status: 'fatal', error: 'arcenc failed: ' + sendFailed(e, 'frame', s) };
    e.sent.push(performance.now());
    e.held++;
    e.nextExpected++;
    e.frames++;
    // Wait for the very first frame, which arcenc releases once it is encoded: a driver that cannot import or encode
    // it then fails before any frame counts as rendered, and render() can still switch to the CPU backend.
    while (e.held > (e.proven ? MAX_HELD : 0)) { const r = pump(e, RELEASED, releaseWait(e)); if (r.type === ERROR) return { status: 'fatal', error: r.msg }; }
    e.proven = true;
    return { status: 'ok', id: fid, epoch: e.epoch, emitted: true, done: e.frames >= e.totalFrames, frames: e.frames, pendingYuv: 0, holdTex: true };
  };

  // How many of the oldest held textures the GPU has finished reading.
  const pollTexReleases = (id, blocking) => {
    const e = engines.get(id);
    if (!e) return 0;
    if (blocking) { while (e.held > 0) if (pump(e, RELEASED, releaseWait(e)).type === ERROR) break; } else pump(e, 0, 0);
    const n = e.released;
    e.released = 0;
    return n;
  };

  const finishNvencSegment = (id) => {
    const e = engines.get(id);
    if (!e) return { ok: false, error: 'unknown engine' };
    if (e.error) return { ok: false, error: e.error };
    const s = nat.send(e.sock, 3, -1, 0, 0, 0, '0', '');
    if (s !== 0) return { ok: false, error: sendFailed(e, 'finish', s) };
    const r = pump(e, FINISHED, 30000);
    if (r.type !== FINISHED) return { ok: false, error: r.msg };
    if (e.error) return { ok: false, error: e.error };
    e.encMs = r.tVpp + r.tEnc;
    if (r.a !== e.totalFrames || r.b !== e.totalFrames) return { ok: false, error: `${helper} wrote ${r.b} of ${e.totalFrames} frames` };
    const out = { ok: true, outMode: 0 };
    if (!e.stillNull && e.stillHash !== undefined) {
      out.stillFrames = e.stillFrames;
      out.stillDigest = e.stillBroken ? -1 : (parseInt(e.stillHash.slice(0, 8), 16) >>> 0);
    }
    return out;
  };

  const getStats = (id) => {
    const e = engines.get(id) || {};
    return { frames: e.frames || 0, subframes: e.frames || 0, rejectedStale: e.stale || 0, rewinds: e.rewinds || 0, markerDisagreements: e.disagree || 0, accumMs: e.encMs || 0, readMs: e.markerMs || 0, finalEpoch: e.epoch || 0, pendingYuv: 0 };
  };

  const lastError = (id) => { const e = engines.get(id); return e && e.error ? tag(e.error) : null; };
  const destroy = (id) => { const e = engines.get(id); if (e) { engines.delete(id); if (!e.dead) { e.dead = true; nat.stop(e.sock, e.pid); } } };
  // render() tells this path's own failures from page errors by the label (arcStartError in src/index.ts).
  const labelled = (fn) => (...args) => { const r = fn(...args); return r.error ? { ...r, error: tag(r.error) } : r; };
  return { label: LABEL, init, beginSegment: labelled(beginSegment), processTexture: labelled(processTexture), pollTexReleases, lastError, readYuvFrame: () => false, finishNvencSegment: labelled(finishNvencSegment), getStats, destroy };
}

module.exports = { createArcAddon };
