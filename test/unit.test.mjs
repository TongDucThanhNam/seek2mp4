import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from './parts.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireCacheSet, cacheRootProblem, linkProfileCaches, resolveCacheRoot } from '../dist/cache.js';
import { annexBToAvccSegment, applyEntryQuery, buildFfmpegArgs, chromiumArgsFor, buildFmp4InitSegment, buildFmp4MediaSegment, computeAutoSegmentFrames, computeDefaultWorkers, computeMaxWorkers, computeFaststartReserve, computePoolTelemetry, extractMp4AudioTrack, formatPoolTelemetryLines, getGpuCapabilities, getGpuFingerprint, invalidateGpuCapsCache, nativeMfEncoder, patchFaststartHeader, render, resolveAudioTrackForEntry, resolveEncoderChoice, resolveSegmentSeconds, writeFaststartMp4 } from '../dist/index.js';
import { electronRuntimeStatus, gpuCapsInElectron, probeGpuCaps, resolveElectronBinary } from '../dist/env.js';
import { checkSetup, packageVersion, readValidatedSetupGpuCaps } from '../dist/setup.js';
import { filesThatMatter } from '../scripts/ci-macos-passed.mjs';
import { createSharedSchedule, decideAdaptiveWorkerAction, orderPendingSegments, pickVtSegmentIndex, planCoopStealBatch, planVtSlotAssignments, selectCoopStealTarget, shouldUseSharedHost } from '../dist/pool.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { createRunAheadController, MAX_IN_FLIGHT_CAP } = require(path.join(root, 'electron', 'preload.cjs'));
const { parseTransformMaxScale, createCompositeTransformPromoter } = require(path.join(root, 'electron', 'composite-transforms.cjs'));
const { install: installVirtualTime } = require(path.join(root, 'electron', 'virtual-time.cjs'));
const { parseMp4VideoTrack } = require(path.join(root, 'electron', 'media-seek.cjs'));
const { chooseAtlasGrid, chooseTemporalAtlasGrid, ATLAS_MAX_DIM, ATLAS_MAX_PIXELS } = require(path.join(root, 'electron', 'atlas-grid.cjs'));
const { resolvePaintRate, collectChromiumSwitches, DEFAULT_PAINT_RATE, ADAPTIVE_ATLAS_PAINT_RATE, CANVAS_TO_CANVAS_PAINT_RATE, WEBGL_MULTI_WORKER_PAINT_RATE } = require(path.join(root, 'electron', 'paint-rate.cjs'));
const { SDFT_DEVICE_FONT_PX_THRESHOLD, parseFontSizePx, getMatrixMaxScale, computeDeviceFontPx, isSdftDeviceFont } = require(path.join(root, 'electron', 'sdft-gate.cjs'));

function loadYuvBufferRing() {
  const html = fs.readFileSync(path.join(root, 'electron', 'acc.html'), 'utf8');
  const start = html.indexOf('// BEGIN YUV_BUFFER_RING');
  const end = html.indexOf('// END YUV_BUFFER_RING');
  assert.ok(start !== -1 && end > start, 'YUV_BUFFER_RING markers must exist in acc.html');
  const src = html.slice(start, end);
  return new Function(`${src}; return createYuvBufferRing;`)();
}

function loadDecodeMarker() {
  const html = fs.readFileSync(path.join(root, 'electron', 'acc.html'), 'utf8');
  const m = /const decodeMarker = \(px\) => \{[\s\S]*?\n\};/.exec(html);
  assert.ok(m, 'decodeMarker must exist in acc.html');
  return new Function(`const MK = 8; let markerDisagreements = 0; ${m[0]}; return { decodeMarker, getDisagreements: () => markerDisagreements };`)();
}

describe('run-ahead controller', () => {
  it('enforces maxInFlight cap and early unblock rules', () => {
    const ctrl = createRunAheadController({ maxInFlight: 99, initialEpoch: 3 });
    assert.equal(ctrl.effectiveInFlight(), MAX_IN_FLIGHT_CAP);
    assert.equal(ctrl.epoch, 3);

    const c2 = createRunAheadController({ maxInFlight: 2, initialEpoch: 0 });
    assert.equal(c2.canPump({ busy: false, canPaint: true }), true);
    assert.equal(c2.canEarlyUnblock({ isBarrier: false }), true);
    assert.equal(c2.canEarlyUnblock({ isBarrier: true }), false);

    c2.onSent({ id: 1, frame: 0, k: 0 }, true);
    assert.equal(c2.awaitingPaint, true);
    assert.equal(c2.canPump({ busy: false, canPaint: true }), false);

    assert.equal(c2.onCaptured({ id: 1, epoch: 1 }), false); // wrong epoch
    assert.equal(c2.onCaptured({ id: 1, epoch: 0 }), true);
    assert.equal(c2.awaitingPaint, false);
    assert.equal(c2.canPump({ busy: false, canPaint: true }), true);

    c2.onSent({ id: 2, frame: 0, k: 1 }, true);
    assert.equal(c2.inFlight.length, 2);
    assert.throws(() => c2.onSent({ id: 3, frame: 0, k: 2 }, true), /overflow/i);

    const ack1 = c2.onAck({ id: 1, epoch: 0 });
    assert.equal(ack1.accepted, true);
    assert.equal(ack1.empty, false);
    const ack2 = c2.onAck({ id: 2, epoch: 0 });
    assert.equal(ack2.accepted, true);
    assert.equal(ack2.empty, true);
  });

  it('drops to lockstep on repeated same-frame rewinds and recovers on progress', () => {
    const ctrl = createRunAheadController({ maxInFlight: 2, initialEpoch: 0 });
    ctrl.onSent({ id: 1, frame: 0, k: 0 }, true);
    const rw1 = ctrl.onRewind({ rewindId: 1, epoch: 1 }, 8);
    assert.equal(rw1.epoch, 1);
    assert.equal(rw1.sameFrameRewinds, 1);
    assert.equal(rw1.effectiveInFlight, 2);
    assert.equal(ctrl.canEarlyUnblock(), false);

    const rw2 = ctrl.onRewind({ rewindId: 1, epoch: 2 }, 8);
    assert.equal(rw2.sameFrameRewinds, 2);
    assert.equal(rw2.effectiveInFlight, 1);
    assert.equal(ctrl.inFlight.length, 0);

    ctrl.onSent({ id: 2, frame: 0, k: 1 }, true);
    ctrl.onAck({ id: 2, epoch: 2 });
    assert.equal(ctrl.sameFrameRewinds, 0);
    assert.equal(ctrl.effectiveInFlight(), 2);
  });

  it('pipelines one commit per rAF up to effectiveInFlight and backs off adaptively on rewinds', () => {
    const ctrl = createRunAheadController({ maxInFlight: 5, initialEpoch: 0 });
    assert.equal(ctrl.effectiveInFlight(), 5);
    assert.equal(ctrl.canPipelineRaf(), true);

    ctrl.onSent({ id: 1, frame: 0, k: 0 }, true);
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: false }), false);
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: true }), true);
    for (let id = 2; id <= 5; id++) ctrl.onSent({ id, frame: 0, k: id - 1 }, true);
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: true }), false);

    ctrl.onRewind({ rewindId: 1, epoch: 1 }, 8);
    assert.equal(ctrl.canPipelineRaf(), false);
    assert.equal(ctrl.effectiveInFlight(), 5);
    ctrl.onSent({ id: 1, frame: 0, k: 0 }, true);
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: true }), false);

    ctrl.onAck({ id: 1, epoch: 1 });
    ctrl.onAck({ id: 2, epoch: 1 });
    assert.equal(ctrl.canPipelineRaf(), true);
    ctrl.onRewind({ rewindId: 9, epoch: 2 }, 8);
    assert.equal(ctrl.effectiveInFlight(), 4);

    for (let r = 3; r <= 6; r++) ctrl.onRewind({ rewindId: r * 8 + 1, epoch: r }, 8);
    assert.equal(ctrl.effectiveInFlight(), 1);
    assert.equal(ctrl.canPipelineRaf(), false);

    for (let i = 0; i < 64; i++) ctrl.onAck({ id: 50 + i, epoch: 6 });
    assert.equal(ctrl.effectiveInFlight(), 2);
    assert.equal(ctrl.canPipelineRaf(), true);
  });
});

describe('YUV buffer ring', () => {
  it('handles backpressure drain and abort cleanly', async () => {
    const createYuvBufferRing = loadYuvBufferRing();
    const written = [];
    let allowImmediate = false;
    const stream = new EventEmitter();
    stream.writable = true;
    stream.write = (buf, cb) => {
      written.push(buf[0]);
      setImmediate(cb);
      return allowImmediate;
    };

    const ring = createYuvBufferRing({
      frameBytes: 16,
      poolSize: 2,
      getStream: () => stream,
      isDeferred: () => false,
      isClosed: () => false,
      hasPendingGpu: () => false
    });

    const b1 = ring.borrow(); b1[0] = 11;
    const b2 = ring.borrow(); b2[0] = 22;
    ring.enqueue(b1, 1);
    ring.enqueue(b2, 1);
    assert.equal(ring.stats().writePaused, true);
    assert.equal(written.length, 1);

    allowImmediate = true;
    stream.emit('drain');
    await ring.waitIdle();
    assert.deepEqual(written, [11, 22]);
    assert.equal(ring.stats().writePaused, false);

    // Abort clears queued items and resolves waitIdle.
    allowImmediate = false;
    const b3 = ring.borrow(); b3[0] = 33;
    const b4 = ring.borrow(); b4[0] = 44;
    let doneCalled = false;
    ring.enqueue(b3, 1);
    ring.enqueue(b4, 1, () => { doneCalled = true; });
    ring.abort();
    await ring.waitIdle();
    assert.equal(doneCalled, true);
    assert.equal(ring.stats().queueLength, 0);
  });
});

describe('8-px marker consensus', () => {
  it('decodes exact 8-pixel consensus and rejects any single-pixel disagreement', () => {
    const { decodeMarker, getDisagreements } = loadDecodeMarker();
    const mk = new Uint8Array(8 * 4);
    const raw = (0x5 << 20) | 12345;
    const r = raw & 255;
    const g = (raw >> 8) & 255;
    const b = (raw >> 16) & 255;
    for (let i = 0; i < 8; i++) {
      mk[i * 4] = r;
      mk[i * 4 + 1] = g;
      mk[i * 4 + 2] = b;
      mk[i * 4 + 3] = 255;
    }
    assert.equal(decodeMarker(mk), raw);
    assert.equal(getDisagreements(), 0);

    mk[5 * 4 + 1] = (g + 1) & 255;
    assert.equal(decodeMarker(mk), -1);
    assert.equal(getDisagreements(), 1);
  });
});

describe('media-seek MP4 demuxer', () => {
  it('parses ISO-BMFF video track metadata, avcC codec string, and sample timing tables', () => {
    const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; };
    const box = (type, ...parts) => {
      const body = Buffer.concat(parts);
      return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'ascii'), body]);
    };
    const avcC = box('avcC', Buffer.from([1, 0x64, 0x00, 0x28, 0xff]));
    const avc1Body = Buffer.alloc(78);
    avc1Body.writeUInt16BE(1280, 24);
    avc1Body.writeUInt16BE(720, 26);
    const avc1 = box('avc1', avc1Body, avcC);
    const stsd = box('stsd', u32(0), u32(1), avc1);
    const stts = box('stts', u32(0), u32(1), u32(3), u32(1000));
    const ctts = box('ctts', u32(0), u32(3), u32(1), u32(1000), u32(1), u32(0), u32(1), u32(2000));
    const stsc = box('stsc', u32(0), u32(1), u32(1), u32(3), u32(1));
    const stsz = box('stsz', u32(0), u32(0), u32(3), u32(100), u32(50), u32(75));
    const stco = box('stco', u32(0), u32(1), u32(500));
    const stss = box('stss', u32(0), u32(1), u32(1));
    const stbl = box('stbl', stsd, stts, ctts, stsc, stsz, stco, stss);
    const minf = box('minf', stbl);
    const mdhd = box('mdhd', Buffer.alloc(12), u32(30000), u32(3000), Buffer.alloc(4));
    const hdlr = box('hdlr', Buffer.alloc(8), Buffer.from('vide', 'ascii'), Buffer.alloc(12));
    const mdia = box('mdia', mdhd, hdlr, minf);
    const trak = box('trak', mdia);
    const moov = box('moov', trak);

    const track = parseMp4VideoTrack(moov);
    assert.ok(track);
    assert.equal(track.codec, 'avc1.640028');
    assert.equal(track.codedWidth, 1280);
    assert.equal(track.codedHeight, 720);
    assert.equal(track.samples.length, 3);
    assert.deepEqual(track.keyframeIndices, [0]);
    assert.equal(track.samples[0].offset, 500);
    assert.equal(track.samples[1].offset, 600);
    assert.equal(track.samples[2].offset, 650);
    assert.equal(track.samples[0].isKey, true);
    assert.equal(track.samples[1].isKey, false);
    assert.equal(track.samples[0].ptsUs, 0);
    assert.equal(track.samples[1].ptsUs, 0);
    assert.equal(track.samples[2].ptsUs, 100000);
  });
});

describe('chromiumArgsFor', () => {
  it('adds Skia Graphite only when graphite is set', () => {
    assert.ok(!chromiumArgsFor({}, 'gpu').includes('--enable-skia-graphite'));
    assert.ok(!chromiumArgsFor({ graphite: false }, 'gpu').includes('--enable-skia-graphite'));
    const g = chromiumArgsFor({ graphite: true }, 'gpu');
    assert.ok(g.includes('--enable-skia-graphite'));
    assert.ok(g.includes('--enable-gpu-rasterization'));
  });

  it('turns GPU rasterization off on Intel GPUs unless SEEK2MP4_GPU_RASTER says otherwise', () => {
    const prev = process.env.SEEK2MP4_GPU_RASTER;
    delete process.env.SEEK2MP4_GPU_RASTER;
    try {
      const intel = chromiumArgsFor({}, 'gpu', 'win32', 'Intel(R) HD Graphics 630');
      assert.ok(intel.includes('--disable-gpu-rasterization'));
      assert.ok(!intel.includes('--enable-gpu-rasterization'));
      const nv = chromiumArgsFor({}, 'gpu', 'win32', 'NVIDIA GeForce RTX 3060 Laptop GPU');
      assert.ok(nv.includes('--enable-gpu-rasterization'));
      assert.ok(!nv.includes('--disable-gpu-rasterization'));
      assert.ok(chromiumArgsFor({ graphite: true }, 'gpu', 'win32', 'Intel(R) UHD Graphics').includes('--enable-gpu-rasterization'));
      process.env.SEEK2MP4_GPU_RASTER = '1';
      assert.ok(chromiumArgsFor({}, 'gpu', 'win32', 'Intel(R) HD Graphics 630').includes('--enable-gpu-rasterization'));
      process.env.SEEK2MP4_GPU_RASTER = '0';
      assert.ok(chromiumArgsFor({}, 'gpu', 'win32', 'NVIDIA GeForce RTX 5060').includes('--disable-gpu-rasterization'));
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_GPU_RASTER; else process.env.SEEK2MP4_GPU_RASTER = prev;
    }
  });

  it('uses software compositing with SwiftShader WebGL on the CPU backend', () => {
    const c = chromiumArgsFor({ graphite: true }, 'cpu', 'linux');
    assert.ok(c.includes('--use-angle=swiftshader-webgl'));
    assert.ok(c.includes('--enable-unsafe-swiftshader'));
    assert.ok(!c.includes('--enable-skia-graphite'));
    assert.ok(!c.includes('--enable-gpu-rasterization'));
  });

  it('composites on Metal for GPU capture on macOS; SEEK2MP4_MAC_GPU=0 keeps software compositing', () => {
    const withEnv = (k, v, fn) => {
      const prev = process.env[k];
      process.env[k] = v;
      try { return fn(); } finally { if (prev === undefined) delete process.env[k]; else process.env[k] = prev; }
    };
    const soft = withEnv('SEEK2MP4_MAC_GPU', '0', () => chromiumArgsFor({}, 'cpu', 'darwin'));
    assert.ok(soft.includes('--use-angle=metal'));
    assert.ok(soft.includes('--disable-gpu-compositing'));
    assert.ok(!soft.includes('--use-angle=swiftshader-webgl'));
    // GPU capture needs electron/mac-iosurface.node, which is not in the repository: it is built from
    // native/mac-iosurface/iosurface.c (scripts/build-mac-iosurface.mjs). Without it, macOS keeps
    // software compositing, so the worker never loads the addon.
    const gpu = chromiumArgsFor({}, 'cpu', 'darwin');
    assert.ok(gpu.includes('--use-angle=metal'));
    if (fs.existsSync(path.join(root, 'electron', 'mac-iosurface.node'))) {
      assert.ok(gpu.includes('--enable-gpu-rasterization'), 'the worker keys macOS GPU capture on this switch');
      assert.ok(!gpu.includes('--disable-gpu-compositing'));
    } else {
      assert.deepEqual(gpu, soft, 'without the addon macOS keeps software compositing');
      assert.ok(!gpu.includes('--enable-gpu-rasterization'), 'or the worker would try to load the missing addon');
    }
    assert.ok(withEnv('SEEK2MP4_CPU_WEBGL', 'swiftshader', () => chromiumArgsFor({}, 'cpu', 'darwin')).includes('--use-angle=swiftshader-webgl'));
  });
});

describe('shouldUseSharedHost', () => {
  it('uses multi-process by default for workerCount >= 2 regardless of subframes', () => {
    assert.equal(shouldUseSharedHost({ workerCount: 2, subframes: 1, hasNativeAddon: true }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 4, subframes: 2, hasNativeAddon: true }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 2, subframes: 3, hasNativeAddon: true }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 4, subframes: 8, hasNativeAddon: true }), false);
  });

  it('respects SEEK2MP4_MULTI_PROCESS=1 and =0 overrides', () => {
    assert.equal(
      shouldUseSharedHost({ workerCount: 2, subframes: 1, hasNativeAddon: true, multiProcessEnv: '1' }),
      false
    );
    assert.equal(
      shouldUseSharedHost({ workerCount: 2, subframes: 1, hasNativeAddon: true, multiProcessEnv: '0' }),
      true
    );
    assert.equal(
      shouldUseSharedHost({ workerCount: 4, subframes: 8, hasNativeAddon: true, multiProcessEnv: '0' }),
      true
    );
  });

  it('requires workerCount > 1, native addon, and non-webgl backend', () => {
    assert.equal(shouldUseSharedHost({ workerCount: 1, subframes: 1, hasNativeAddon: true }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 1, subframes: 1, hasNativeAddon: true, multiProcessEnv: '0' }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 2, subframes: 1, hasNativeAddon: false, multiProcessEnv: '0' }), false);
    assert.equal(shouldUseSharedHost({ workerCount: 2, subframes: 1, hasNativeAddon: true, backend: 'webgl', multiProcessEnv: '0' }), false);
  });
});

describe('chooseAtlasGrid', () => {
  it('packs up to 8 subframes per paint in the layout with the shortest longest side', () => {
    assert.deepEqual(chooseAtlasGrid(1080, 1920, 8), { cols: 4, rows: 2, cells: 8, steps: 1 });
    assert.deepEqual(chooseAtlasGrid(1920, 1080, 8), { cols: 2, rows: 4, cells: 8, steps: 1 });
    assert.deepEqual(chooseAtlasGrid(1080, 1920, 16), { cols: 4, rows: 2, cells: 8, steps: 2 });
    assert.deepEqual(chooseAtlasGrid(1080, 1920, 6), { cols: 3, rows: 2, cells: 6, steps: 1 });
    assert.deepEqual(chooseAtlasGrid(1920, 1080, 7), { cols: 1, rows: 7, cells: 7, steps: 1 });
  });

  it('uses fewer cells for large frames or a lower cap, and none when no grid fits', () => {
    assert.deepEqual(chooseAtlasGrid(3840, 2160, 8), { cols: 1, rows: 2, cells: 2, steps: 4 });
    assert.deepEqual(chooseAtlasGrid(1080, 1920, 8, 4), { cols: 2, rows: 2, cells: 4, steps: 2 });
    assert.equal(chooseAtlasGrid(1080, 1920, 1), null);
    assert.equal(chooseAtlasGrid(4000, 4000, 5), null);
    for (const [W, H, sub] of [[1080, 1920, 8], [1920, 1080, 16], [3840, 2160, 8], [540, 960, 12]]) {
      const g = chooseAtlasGrid(W, H, sub);
      assert.equal(g.cols * g.rows, g.cells);
      assert.equal(g.cells * g.steps, sub);
      assert.ok(g.cols * W <= ATLAS_MAX_DIM && g.rows * (H + 1) <= ATLAS_MAX_DIM);
      assert.ok(g.cells * W * (H + 1) <= ATLAS_MAX_PIXELS);
    }
  });
});

describe('persistent Chromium cache sets', () => {
  const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-cache-test-'));

  it('resolves the cache root from SEEK2MP4_CACHE_DIR or LOCALAPPDATA, and can be disabled', () => {
    assert.equal(resolveCacheRoot({ LOCALAPPDATA: 'C:\\L' }), path.join('C:\\L', 'seek2mp4', 'chromium-cache'));
    assert.equal(resolveCacheRoot({ SEEK2MP4_CACHE_DIR: 'some/dir' }), path.resolve('some/dir'));
    for (const v of ['off', 'OFF', '0', 'none', 'false', 'no']) {
      assert.equal(resolveCacheRoot({ SEEK2MP4_CACHE_DIR: v }), null, v);
    }
  });

  it('gives each concurrent lease its own set and reuses released sets', () => {
    const root = tmpRoot();
    try {
      const a = acquireCacheSet(root);
      const b = acquireCacheSet(root);
      assert.equal(path.basename(a.dir), 'set-0');
      assert.equal(path.basename(b.dir), 'set-1');
      a.release();
      a.release();
      const c = acquireCacheSet(root);
      assert.equal(path.basename(c.dir), 'set-0');
      b.release();
      c.release();
      assert.deepEqual(fs.readdirSync(root).filter((n) => n.endsWith('.lock')), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('judges POSIX cache root ownership and mode safely', () => {
    assert.equal(cacheRootProblem(0o700, 1000, 1000), null, 'own private dir');
    assert.equal(cacheRootProblem(0o755, 1000, 1000), null, 'own dir');
    assert.equal(cacheRootProblem(0o775, 1000, 1000), null, 'group-writable dir (umask 002)');
    assert.equal(cacheRootProblem(0o755, 0, 1000), null, 'root-owned dir');
    assert.equal(cacheRootProblem(0o1777, 0, 1000), null, 'root-owned sticky world-writable dir');
    assert.equal(cacheRootProblem(0o1777, 1000, 1000), null, 'own sticky world-writable dir');
    assert.match(cacheRootProblem(0o755, 1001, 1000), /1001/, 'other user rejected');
    assert.match(cacheRootProblem(0o777, 1000, 1000), /sticky/, 'world-writable without sticky rejected');
    assert.match(cacheRootProblem(0o777, 0, 1000), /sticky/, 'root-owned world-writable without sticky rejected');
  });

  it('keeps chosen root permissions, tightens default root and set-N to 0700, follows symlinked root, and skips symlinked set-N on POSIX', { skip: process.platform === 'win32' }, () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-cache-perm-'));
    try {
      const chosen = path.join(base, 'chosen');
      fs.mkdirSync(chosen, { mode: 0o755 });
      fs.chmodSync(chosen, 0o755);
      const chosenLease = acquireCacheSet(chosen);
      assert.ok(chosenLease);
      assert.equal(path.basename(chosenLease.dir), 'set-0');
      assert.equal(fs.statSync(chosen).mode & 0o777, 0o755, 'chosen root keeps 0755');
      assert.equal(fs.statSync(chosenLease.dir).mode & 0o777, 0o700, 'set-0 is tightened to 0700');
      chosenLease.release();

      const def = path.join(base, 'default');
      fs.mkdirSync(def, { mode: 0o755 });
      fs.chmodSync(def, 0o755);
      const defLease = acquireCacheSet(def, { isDefault: true });
      assert.ok(defLease);
      assert.equal(fs.statSync(def).mode & 0o777, 0o700, 'default root becomes 0700');
      defLease.release();

      const target = path.join(base, 'target');
      fs.mkdirSync(target, { mode: 0o755 });
      fs.chmodSync(target, 0o755);
      const sym = path.join(base, 'symlink-root');
      fs.symlinkSync(target, sym);
      const symLease = acquireCacheSet(sym);
      assert.ok(symLease, 'symlinked root works');
      assert.equal(fs.statSync(target).mode & 0o777, 0o755, 'symlink target keeps its mode');
      assert.equal(fs.statSync(symLease.dir).mode & 0o777, 0o700, 'set-0 under symlinked root is 0700');
      symLease.release();

      const setTarget = path.join(base, 'set-target');
      fs.mkdirSync(setTarget, { mode: 0o755 });
      fs.chmodSync(setTarget, 0o755);
      const skipRoot = path.join(base, 'skip-set');
      fs.mkdirSync(skipRoot, { mode: 0o755 });
      fs.symlinkSync(setTarget, path.join(skipRoot, 'set-0'));
      const skipLease = acquireCacheSet(skipRoot);
      assert.ok(skipLease);
      assert.equal(path.basename(skipLease.dir), 'set-1', 'symlinked set-0 is skipped');
      assert.equal(fs.statSync(setTarget).mode & 0o777, 0o755, 'symlinked set-0 target untouched');
      assert.equal(fs.statSync(skipLease.dir).mode & 0o777, 0o700, 'set-1 is 0700');
      skipLease.release();

      const bad = path.join(base, 'world-writable');
      fs.mkdirSync(bad, { mode: 0o777 });
      fs.chmodSync(bad, 0o777);
      const warns = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk) => { warns.push(String(chunk)); return true; };
      try {
        assert.equal(acquireCacheSet(bad), null, 'world-writable root without sticky is refused');
        assert.equal(acquireCacheSet(bad), null);
      } finally {
        process.stderr.write = origWrite;
      }
      assert.equal(warns.length, 1, 'warns once per refused root');
      assert.ok(warns[0].includes(bad) && warns[0].includes('sticky') && warns[0].includes('SEEK2MP4_CACHE_DIR'));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('reclaims locks left by dead processes, by this process or old empty ones, but not live ones', () => {
    const root = tmpRoot();
    try {
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      fs.writeFileSync(path.join(root, 'set-0.lock'), `${dead}:old`);
      fs.writeFileSync(path.join(root, 'set-1.lock'), `${process.pid}:crashed`);
      fs.writeFileSync(path.join(root, 'set-2.lock'), `${process.ppid}:live`);
      fs.writeFileSync(path.join(root, 'set-3.lock'), '');  // Its creator is still writing it.
      fs.writeFileSync(path.join(root, 'set-4.lock'), '');
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(root, 'set-4.lock'), old, old);
      const a = acquireCacheSet(root);
      const b = acquireCacheSet(root);
      const c = acquireCacheSet(root);
      assert.deepEqual([a, b, c].map((l) => path.basename(l.dir)), ['set-0', 'set-1', 'set-4']);
      assert.equal(fs.readFileSync(path.join(root, 'set-2.lock'), 'utf8'), `${process.ppid}:live`);
      assert.equal(fs.readFileSync(path.join(root, 'set-3.lock'), 'utf8'), '');
      assert.equal(fs.existsSync(path.join(root, 'reclaim.lock')), false);
      // A lease never deletes a lock it no longer owns.
      fs.writeFileSync(path.join(root, 'set-0.lock'), 'someone-else');
      a.release();
      assert.equal(fs.readFileSync(path.join(root, 'set-0.lock'), 'utf8'), 'someone-else');
      b.release();
      c.release();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('links profile cache folders so deleting the profile keeps the cache', () => {
    const root = tmpRoot();
    try {
      const setDir = path.join(root, 'set-0');
      const profile = path.join(root, 'profile');
      fs.mkdirSync(profile);
      assert.equal(linkProfileCaches(profile, setDir, [3, 5]), true);
      fs.writeFileSync(path.join(profile, 'GrShaderCache', 'a.bin'), 'x');
      fs.writeFileSync(path.join(profile, 'Partitions', 'seek2mp4-slot-5', 'Cache', 'b.bin'), 'y');
      fs.rmSync(profile, { recursive: true, force: true });
      assert.equal(fs.readFileSync(path.join(setDir, 'GrShaderCache', 'a.bin'), 'utf8'), 'x');
      assert.equal(fs.readFileSync(path.join(setDir, 'part-1', 'Cache', 'b.bin'), 'utf8'), 'y');
      assert.ok(fs.existsSync(path.join(setDir, 'part-0', 'Code Cache')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('GPU capabilities, NVOF validation, and multi-NVENC override', () => {
  it('reports GPU capabilities and honors SEEK2MP4_NVENC_ENGINES override', () => {
    const prev = process.env.SEEK2MP4_NVENC_ENGINES;
    try {
      delete process.env.SEEK2MP4_NVENC_ENGINES;
      const caps = getGpuCapabilities();
      assert.equal(typeof caps.gpuRenderer, 'string');
      assert.equal(typeof caps.nvencAvailable, 'boolean');
      assert.equal(typeof caps.nvencEngines, 'number');
      assert.equal(typeof caps.nvofAvailable, 'boolean');
      assert.ok(Array.isArray(caps.gpus));

      process.env.SEEK2MP4_NVENC_ENGINES = '3';
      const overridden = getGpuCapabilities();
      assert.equal(overridden.nvencEngines, 3);
      assert.equal(overridden.nvencEnginesSource, 'env');
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_NVENC_ENGINES;
      else process.env.SEEK2MP4_NVENC_ENGINES = prev;
    }
  });

  it('rejects invalid blurMode and preset combinations early', async () => {
    const base = { entry: 'page.html', output: 'out.mp4', width: 640, height: 480, fps: 30, duration: 1 };
    await assert.rejects(() => render({ ...base, blurMode: 'bogus' }), /Invalid blurMode/);
    await assert.rejects(() => render({ ...base, blurMode: 'optical-flow', subframes: 8 }), /Cannot combine blurMode "optical-flow"/);
    await assert.rejects(() => render({ ...base, preset: 'bogus' }), /Invalid preset/);
  });
});

describe('chooseTemporalAtlasGrid and native faststart MP4 muxer', () => {
  it('chooses optimal temporal atlas grids for subframes=1 and --nvof', () => {
    assert.deepEqual(chooseTemporalAtlasGrid(1080, 1920), { cols: 4, rows: 2, cells: 8, steps: 1, temporal: true });
    assert.deepEqual(chooseTemporalAtlasGrid(1920, 1080), { cols: 2, rows: 4, cells: 8, steps: 1, temporal: true });
    assert.deepEqual(chooseTemporalAtlasGrid(3840, 2160), { cols: 1, rows: 2, cells: 2, steps: 1, temporal: true });
    assert.deepEqual(chooseTemporalAtlasGrid(1080, 1920, 4), { cols: 2, rows: 2, cells: 4, steps: 1, temporal: true });
  });

  it('writes a valid +faststart ISO-BMFF MP4 parseable by parseMp4VideoTrack', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-mux-unit-'));
    try {
      const sps = Buffer.from([0x67, 0x64, 0x00, 0x2a, 0xac, 0xd9]);
      const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
      const idr = Buffer.from([0x65, 0x88, 0x84, 0x00, 0x11, 0x22]);
      const pfr = Buffer.from([0x41, 0x9a, 0x22, 0x00, 0x33]);
      const sc = Buffer.from([0, 0, 0, 1]);
      const annexB = Buffer.concat([sc, sps, sc, pps, sc, idr, sc, pfr]);
      const seg = annexBToAvccSegment(annexB);
      assert.deepEqual(seg.sps, sps);
      assert.deepEqual(seg.pps, pps);
      assert.equal(seg.sampleSizes.length, 2);
      assert.deepEqual(seg.syncSamples, [1]);

      const outPath = path.join(dir, 'unit.mp4');
      const bytes = writeFaststartMp4({ width: 1920, height: 1080, fps: 60, segments: [seg, seg], outputPath: outPath });
      const mp4 = fs.readFileSync(outPath);
      assert.equal(mp4.length, bytes);
      // Verify top-level box order is ftyp -> moov -> mdat (+faststart)
      const boxes = [];
      let off = 0;
      while (off + 8 <= mp4.length) {
        const sz = mp4.readUInt32BE(off);
        boxes.push(mp4.subarray(off + 4, off + 8).toString('ascii'));
        off += sz;
      }
      assert.deepEqual(boxes, ['ftyp', 'moov', 'mdat']);
      const parsed = parseMp4VideoTrack(mp4);
      assert.equal(parsed.codedWidth, 1920);
      assert.equal(parsed.codedHeight, 1080);
      assert.equal(parsed.samples.length, 4);
      assert.equal(parsed.samples[0].isKey, true);
      assert.equal(parsed.samples[1].isKey, false);
      assert.equal(parsed.samples[2].isKey, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('patches pre-reserved +faststart header and builds valid fMP4 init + media fragments', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-direct-unit-'));
    try {
      const sps = Buffer.from([0x67, 0x64, 0x00, 0x2a, 0xac, 0xd9]);
      const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
      const idr = Buffer.from([0x65, 0x88, 0x84, 0x00, 0x11, 0x22]);
      const pfr = Buffer.from([0x41, 0x9a, 0x22, 0x00, 0x33]);
      const sc = Buffer.from([0, 0, 0, 1]);
      const seg = annexBToAvccSegment(Buffer.concat([sc, sps, sc, pps, sc, idr, sc, pfr]));

      // 1. Pre-reserved +faststart patch
      const reserve = computeFaststartReserve({ totalFrames: 4, segmentCount: 2 });
      assert.equal(reserve % 4096, 0);
      const outPath = path.join(dir, 'patched.mp4');
      const payload = Buffer.concat([Buffer.alloc(reserve), seg.mdat, seg.mdat]);
      fs.writeFileSync(outPath, payload);
      const meta = { sps: seg.sps, pps: seg.pps, sampleSizes: seg.sampleSizes, syncSamples: seg.syncSamples, mdatBytes: seg.mdat.length };
      const patched = patchFaststartHeader({ outputPath: outPath, reserveBytes: reserve, width: 1920, height: 1080, fps: 60, segments: [meta, meta] });
      const mp4 = fs.readFileSync(outPath);
      assert.equal(mp4.length, patched.totalBytes);
      const boxes = [];
      for (let o = 0; o + 8 <= mp4.length;) {
        let sz = mp4.readUInt32BE(o);
        const t = mp4.subarray(o + 4, o + 8).toString('ascii');
        if (sz === 1) sz = Number(mp4.readBigUInt64BE(o + 8));
        boxes.push(t); o += sz;
      }
      assert.deepEqual(boxes, ['ftyp', 'moov', 'free', 'mdat']);
      const parsed = parseMp4VideoTrack(mp4);
      assert.equal(parsed.samples.length, 4);
      assert.equal(parsed.samples[0].isKey, true);
      assert.equal(parsed.samples[2].isKey, true);

      // 2. Fragmented MP4 (fMP4) init + media fragments
      const initBuf = buildFmp4InitSegment({ width: 1920, height: 1080, fps: 60, sps: seg.sps, pps: seg.pps });
      const frag1 = buildFmp4MediaSegment({ sequenceNumber: 1, baseMediaDecodeTime: 0n, sampleDelta: 1000, mdat: seg.mdat, sampleSizes: seg.sampleSizes, syncSamples: seg.syncSamples });
      const frag2 = buildFmp4MediaSegment({ sequenceNumber: 2, baseMediaDecodeTime: 2000n, sampleDelta: 1000, mdat: seg.mdat, sampleSizes: seg.sampleSizes, syncSamples: seg.syncSamples });
      const fmp4 = Buffer.concat([initBuf, frag1, frag2]);
      const fboxes = [];
      for (let o = 0; o + 8 <= fmp4.length;) {
        const sz = fmp4.readUInt32BE(o);
        fboxes.push(fmp4.subarray(o + 4, o + 8).toString('ascii'));
        o += sz;
      }
      assert.deepEqual(fboxes, ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveSegmentSeconds', () => {
  it('keeps the 2 s default and explicit values unchanged', () => {
    assert.equal(resolveSegmentSeconds(undefined, 15, 2), 2);
    assert.equal(resolveSegmentSeconds(3, 8, 2), 3);
    assert.equal(resolveSegmentSeconds(0.5, 8, 4), 0.5);
  });
  it('splits frames evenly across workers for "auto" MP4 renders', () => {
    for (const [duration, workers] of [[15, 2], [8, 2], [2, 4], [15, 4], [3, 2], [1, 8], [6, 6]]) {
      const sec = resolveSegmentSeconds('auto', duration, workers);
      assert.equal(sec, duration / workers);
    }
    assert.deepEqual(computeAutoSegmentFrames(180, 2), [90, 90]);
    assert.deepEqual(computeAutoSegmentFrames(900, 2), [450, 450]);
    assert.deepEqual(computeAutoSegmentFrames(100, 3), [34, 33, 33]);
    assert.deepEqual(computeAutoSegmentFrames(101, 3), [34, 34, 33]);
    assert.deepEqual(computeAutoSegmentFrames(1, 4), [1]);
    for (const [total, w] of [[360, 2], [600, 2], [600, 4], [179, 5], [7, 3]]) {
      const counts = computeAutoSegmentFrames(total, w);
      assert.equal(counts.reduce((a, b) => a + b, 0), total);
      assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
    }
  });
  it('keeps 2 s segments for "auto" live streams and rejects invalid values', () => {
    assert.equal(resolveSegmentSeconds('auto', 15, 2, true), 2);
    assert.throws(() => resolveSegmentSeconds(0, 1, 1), /segmentSeconds/);
    assert.throws(() => resolveSegmentSeconds(-1, 1, 1), /segmentSeconds/);
    assert.throws(() => resolveSegmentSeconds(Number.NaN, 1, 1), /segmentSeconds/);
    assert.throws(() => resolveSegmentSeconds('fast', 1, 1), /segmentSeconds/);
  });
});

describe('Multi-vendor encoder resolution & FFmpeg args (NVENC / QSV / AMF / x264)', () => {
  it('follows auto priority chain nvenc -> qsv -> amf -> x264 without redundant probes', () => {
    let calls = [];
    const r1 = resolveEncoderChoice('auto', {
      hasNativeNvenc: () => { calls.push('nativeNvenc'); return true; },
      probeNvenc: () => { calls.push('nvenc'); return false; },
      probeQsv: () => { calls.push('qsv'); return false; },
      probeAmf: () => { calls.push('amf'); return false; }
    });
    assert.equal(r1.encoder, 'nvenc');
    assert.deepEqual(calls, ['nativeNvenc']);

    calls = [];
    const r2 = resolveEncoderChoice('auto', {
      hasNativeNvenc: () => { calls.push('nativeNvenc'); return false; },
      probeNvenc: () => { calls.push('nvenc'); return false; },
      probeQsv: () => { calls.push('qsv'); return true; },
      probeAmf: () => { calls.push('amf'); return true; }
    });
    assert.equal(r2.encoder, 'qsv');
    assert.match(r2.fallbackNote || '', /QuickSync|h264_qsv/i);
    assert.deepEqual(calls, ['nativeNvenc', 'nvenc', 'qsv']);

    calls = [];
    const r3 = resolveEncoderChoice('auto', {
      hasNativeNvenc: () => { calls.push('nativeNvenc'); return false; },
      probeNvenc: () => { calls.push('nvenc'); return false; },
      probeQsv: () => { calls.push('qsv'); return false; },
      probeAmf: () => { calls.push('amf'); return true; }
    });
    assert.equal(r3.encoder, 'amf');
    assert.match(r3.fallbackNote || '', /AMF|h264_amf/i);
    assert.deepEqual(calls, ['nativeNvenc', 'nvenc', 'qsv', 'amf']);

    calls = [];
    const r4 = resolveEncoderChoice('auto', {
      hasNativeNvenc: () => { calls.push('nativeNvenc'); return false; },
      probeNvenc: () => { calls.push('nvenc'); return false; },
      probeQsv: () => { calls.push('qsv'); return false; },
      probeAmf: () => { calls.push('amf'); return false; }
    });
    assert.equal(r4.encoder, 'x264');
    assert.match(r4.fallbackNote || '', /libx264/);

    calls = [];
    const rX = resolveEncoderChoice('x264', {
      hasNativeNvenc: () => { calls.push('nativeNvenc'); return true; },
      probeNvenc: () => { calls.push('nvenc'); return true; },
      probeQsv: () => { calls.push('qsv'); return true; },
      probeAmf: () => { calls.push('amf'); return true; }
    });
    assert.equal(rX.encoder, 'x264');
    assert.deepEqual(calls, []);
  });

  it('VideoToolbox is opt-in: auto never picks it, --encoder vt needs a working probe', () => {
    const none = { hasNativeNvenc: () => false, probeNvenc: () => false, probeQsv: () => false, probeAmf: () => false };
    assert.equal(resolveEncoderChoice('auto', { ...none, probeVt: () => true }).encoder, 'x264');
    assert.equal(resolveEncoderChoice('vt', { ...none, probeVt: () => true }).encoder, 'vt');
    assert.throws(() => resolveEncoderChoice('vt', { ...none, probeVt: () => false }), /h264_videotoolbox/);
    assert.throws(() => resolveEncoderChoice('vt', none), /h264_videotoolbox/);
    const a = buildFfmpegArgs('ffmpeg', 1080, 1920, 60, 'vt', 14, 16, 'out.mp4');
    assert.equal(a[a.indexOf('-c:v') + 1], 'h264_videotoolbox');
    assert.equal(a[a.indexOf('-allow_sw') + 1], '0');
    assert.equal(a[a.indexOf('-q:v') + 1], '72');
    assert.equal(a[a.indexOf('-bf') + 1], '0');
  });

  it('validates explicit qsv / amf choices cleanly', () => {
    const okQsv = resolveEncoderChoice('qsv', {
      hasNativeNvenc: () => false, probeNvenc: () => false, probeQsv: () => true, probeAmf: () => false
    });
    assert.equal(okQsv.encoder, 'qsv');
    assert.throws(() => resolveEncoderChoice('qsv', {
      hasNativeNvenc: () => false, probeNvenc: () => false, probeQsv: () => false, probeAmf: () => false
    }), /h264_qsv/i);

    const okAmf = resolveEncoderChoice('amf', {
      hasNativeNvenc: () => false, probeNvenc: () => false, probeQsv: () => false, probeAmf: () => true
    });
    assert.equal(okAmf.encoder, 'amf');
    assert.throws(() => resolveEncoderChoice('amf', {
      hasNativeNvenc: () => false, probeNvenc: () => false, probeQsv: () => false, probeAmf: () => false
    }), /h264_amf/i);

    let probeAmfCalled = false;
    const autoDirectAmf = resolveEncoderChoice('auto', {
      hasNativeNvenc: () => false, nativeMf: () => 'amf',
      probeNvenc: () => false, probeQsv: () => false,
      probeAmf: () => { probeAmfCalled = true; return true; }
    });
    assert.equal(autoDirectAmf.encoder, 'amf');
    assert.equal(probeAmfCalled, false);

    if (process.platform === 'win32') {
      const prevMf = process.env.SEEK2MP4_MF;
      const prevBackend = process.env.SEEK2MP4_BACKEND;
      const amdCaps = {
        gpuRenderer: 'D3D11 Native (AMD Radeon RX 9060 XT)',
        nvencAvailable: false, nvencEngines: 0, nvencEnginesSource: 'none',
        physicalGpus: 0, vramMiB: 16191, physicalCores: 10, gpus: [],
        nvofAvailable: false, nvofApiVersion: '',
        adapterVendorId: 0x1002, mfEncoder: 'AMDh264Encoder'
      };
      try {
        delete process.env.SEEK2MP4_MF;
        delete process.env.SEEK2MP4_BACKEND;
        assert.equal(nativeMfEncoder(amdCaps), 'amf');
        assert.equal(nativeMfEncoder({ ...amdCaps, adapterVendorId: 0x1022 }), 'amf');
        process.env.SEEK2MP4_MF = '0';
        assert.equal(nativeMfEncoder(amdCaps), null);
      } finally {
        if (prevMf === undefined) delete process.env.SEEK2MP4_MF; else process.env.SEEK2MP4_MF = prevMf;
        if (prevBackend === undefined) delete process.env.SEEK2MP4_BACKEND; else process.env.SEEK2MP4_BACKEND = prevBackend;
      }
    }
  });

  it('builds correct FFmpeg BT.709 args for nvenc, qsv, amf, and x264 across presets', () => {
    const qsvFast = buildFfmpegArgs('ffmpeg', 1920, 1080, 60, 'qsv', 16, 18, 'out.mp4', 'fast');
    assert.ok(qsvFast.includes('h264_qsv'));
    assert.equal(qsvFast[qsvFast.indexOf('-preset') + 1], 'veryfast');
    assert.equal(qsvFast[qsvFast.indexOf('-global_quality') + 1], '16');
    assert.equal(qsvFast[qsvFast.indexOf('-look_ahead') + 1], '0');
    assert.equal(qsvFast[qsvFast.indexOf('-bf') + 1], '0');
    assert.equal(qsvFast[qsvFast.lastIndexOf('-pix_fmt') + 1], 'nv12');
    assert.equal(qsvFast[qsvFast.lastIndexOf('-color_primaries') + 1], 'bt709');

    const amfQual = buildFfmpegArgs('ffmpeg', 1920, 1080, 60, 'amf', 15, 18, 'out.mp4', 'quality');
    assert.ok(amfQual.includes('h264_amf'));
    assert.equal(amfQual[amfQual.indexOf('-quality') + 1], 'quality');
    assert.equal(amfQual[amfQual.indexOf('-rc') + 1], 'cqp');
    assert.equal(amfQual[amfQual.indexOf('-qp_i') + 1], '15');
    assert.equal(amfQual[amfQual.indexOf('-qp_p') + 1], '15');
    assert.equal(amfQual[amfQual.indexOf('-bf') + 1], '0');
    assert.equal(amfQual[amfQual.lastIndexOf('-pix_fmt') + 1], 'yuv420p');

    const nvFast = buildFfmpegArgs('ffmpeg', 1280, 720, 30, 'nvenc', 14, 16, 'out.mp4', 'fast');
    assert.equal(nvFast[nvFast.indexOf('-preset') + 1], 'p1');
    const nvQual = buildFfmpegArgs('ffmpeg', 1280, 720, 30, 'nvenc', 14, 16, 'out.mp4', 'quality');
    assert.equal(nvQual[nvQual.indexOf('-preset') + 1], 'p6');

    // libx264 with its lookahead thread gave different bytes for the same frames now and then under
    // CPU load; the lookahead has to run inside the encoding threads on every preset.
    // On the CPU backend 'superfast' without mbtree and lookahead writes files 4-6x larger, so both
    // must be switched back on.
    const x264 = (preset, backend) => {
      const x = buildFfmpegArgs('ffmpeg', 1080, 1920, 60, 'x264', 14, 16, 'out.mp4', preset, backend);
      assert.equal(x[x.indexOf('-threads') + 1], '3', `${preset} ${backend}`);
      return [x[x.indexOf('-preset') + 1], x[x.indexOf('-x264-params') + 1]];
    };
    for (const [p, name] of [['fast', 'superfast'], ['balanced', 'veryfast'], ['quality', 'medium']]) {
      assert.deepEqual(x264(p, 'gpu'), [name, 'sync-lookahead=0']);
    }
    assert.deepEqual(x264('balanced', 'cpu'), ['superfast', 'sync-lookahead=0:mbtree=1:rc-lookahead=10']);
    assert.deepEqual(x264('fast', 'cpu'), ['superfast', 'sync-lookahead=0:mbtree=1:rc-lookahead=10:subme=0']);
    assert.deepEqual(x264('quality', 'cpu'), ['medium', 'sync-lookahead=0']);
  });

  it('the CPU backend never hands encoding to the native engine, even with NVENC or QuickSync present', async () => {
    // Windows + NVIDIA + SEEK2MP4_BACKEND=cpu used to pick Direct NVENC, so no worker wrote seg-0000.mp4.
    const { hasDirectEncoder } = await import('../dist/index.js');
    const caps = { gpuRenderer: 'x', nvencAvailable: true, nvencEngines: 1, nvencEnginesSource: 'nvml', physicalGpus: 1, vramMiB: 8192,
      physicalCores: 8, gpus: [], nvofAvailable: true, nvofApiVersion: '5.0', adapterVendorId: 0x8086, mfEncoder: 'Intel(R) Quick Sync Video H.264 Encoder MFT' };
    const prev = process.env.SEEK2MP4_BACKEND;
    process.env.SEEK2MP4_BACKEND = 'cpu';
    try {
      assert.equal(hasDirectEncoder('nvenc', caps), false);
      assert.equal(hasDirectEncoder('qsv', caps), false);
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_BACKEND; else process.env.SEEK2MP4_BACKEND = prev;
    }
  });

  it('never trusts Direct NVENC on a non-NVIDIA render adapter even when nvencAvailable is true', async () => {
    // Leftover nvEncodeAPI64.dll on an AMD/Intel system makes the native DLL probe report nvencAvailable: true.
    const { hasDirectEncoder } = await import('../dist/index.js');
    const base = { gpuRenderer: 'x', nvencAvailable: true, nvencEngines: 1, nvencEnginesSource: 'dxgi', physicalGpus: 0, vramMiB: 8192,
      physicalCores: 8, gpus: [], nvofAvailable: false, nvofApiVersion: '', adapterVendorId: 0, mfEncoder: '' };
    const prevBackend = process.env.SEEK2MP4_BACKEND;
    const prevNvenc = process.env.SEEK2MP4_NVENC;
    process.env.SEEK2MP4_BACKEND = 'gpu';
    delete process.env.SEEK2MP4_NVENC;
    try {
      assert.equal(hasDirectEncoder('nvenc', { ...base, adapterVendorId: 0x1002 }), false);
      assert.equal(hasDirectEncoder('nvenc', { ...base, adapterVendorId: 0x1022 }), false);
      assert.equal(hasDirectEncoder('nvenc', { ...base, adapterVendorId: 0x8086 }), false);
      if (process.platform === 'win32') {
        assert.equal(hasDirectEncoder('nvenc', { ...base, adapterVendorId: 0x10de }), true);
        assert.equal(hasDirectEncoder('nvenc', { ...base, adapterVendorId: 0 }), true);
      }
    } finally {
      if (prevBackend === undefined) delete process.env.SEEK2MP4_BACKEND; else process.env.SEEK2MP4_BACKEND = prevBackend;
      if (prevNvenc === undefined) delete process.env.SEEK2MP4_NVENC; else process.env.SEEK2MP4_NVENC = prevNvenc;
    }
  });
});

describe('GPU probe on machines with two GPUs (issue #4)', () => {
  // Windows gives every .exe its own default adapter. On a laptop with "High performance" set for
  // seek2mp4's electron.exe only, node.exe still gets the Intel GPU while the engine runs on NVIDIA.
  const intel = 'dxgi:8086:a7a8:00000000:04:128:Intel(R) UHD Graphics';
  const nvidia = 'dxgi:10de:2d18:00000000:a1:8151:NVIDIA GeForce RTX 5050 Laptop GPU';
  const rest = 'reg:pci\\ven_10de&dev_2d18|32.0.16.2124|NVIDIA GeForce RTX 5050 Laptop GPU\ndll:nvEncodeAPI64.dll:1:1';
  const probe = (fingerprint, electronCaps) => {
    const asked = [];
    const caps = probeGpuCaps(
      fingerprint,
      () => { asked.push('node'); return { adapterVendorId: 0x8086 }; },
      () => { asked.push('electron'); return electronCaps; }
    );
    return { vendor: caps.adapterVendorId, asked };
  };

  it('asks the executable that renders, not this process', () => {
    assert.deepEqual(probe([nvidia, intel, rest].join('\n'), { adapterVendorId: 0x10de }), { vendor: 0x10de, asked: ['electron'] });
  });

  it('starts no extra process with one GPU, or when the GPUs are unknown', () => {
    assert.deepEqual(probe([intel, rest].join('\n'), { adapterVendorId: 0x10de }), { vendor: 0x8086, asked: ['node'] });
    assert.deepEqual(probe('', { adapterVendorId: 0x10de }), { vendor: 0x8086, asked: ['node'] });
  });

  it('falls back to this process when Electron cannot answer', () => {
    assert.deepEqual(probe([nvidia, intel].join('\n'), null), { vendor: 0x8086, asked: ['electron', 'node'] });
  });

  it('getGpuCapabilities() plans for the GPU Electron gets', { skip: process.platform === 'win32' && 'a script cannot stand in for electron.exe' }, () => {
    // Two stand-ins that disagree, as in the issue: the addon in this Node.js says Intel with QuickSync,
    // the "Electron" executable says NVIDIA with NVENC.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-two-gpus-'));
    try {
      const pathTxt = path.join(path.dirname(require.resolve('electron/package.json')), 'path.txt');
      const electron = path.join(tmp, fs.existsSync(pathTxt) ? fs.readFileSync(pathTxt, 'utf8') : 'electron');
      fs.mkdirSync(path.dirname(electron), { recursive: true });
      fs.writeFileSync(electron, `#!/bin/sh\necho '__SEEK2MP4_EVENT__ {"adapterVendorId":${0x10de},"nvencAvailable":true,"nvencEngines":1}'\n`, { mode: 0o755 });
      const script = path.join(tmp, 'plan.mjs');
      fs.writeFileSync(script, `
        import Module, { createRequire } from 'node:module';
        const addonFile = ${JSON.stringify(path.join(root, 'native', 'seek2mp4_gpu.node'))};
        // The addon is not committed and is not built on Linux or macOS: resolve its path anyway, so the stand-in below is used.
        const resolve = Module._resolveFilename;
        Module._resolveFilename = function (request, ...rest) { return request === addonFile ? addonFile : resolve.call(this, request, ...rest); };
        createRequire(import.meta.url).cache[addonFile] = { loaded: true, exports: {
          getGpuFingerprint: () => ${JSON.stringify([nvidia, intel, rest].join('\n'))},
          getGpuCapabilities: () => ({ adapterVendorId: 0x8086, nvencAvailable: false, mfEncoder: 'Intel(R) Quick Sync Video H.264 Encoder MFT' })
        } };
        const { getGpuCapabilities } = await import(${JSON.stringify(pathToFileURL(path.join(root, 'dist', 'index.js')).href)});
        const { adapterVendorId, nvencAvailable, mfEncoder } = getGpuCapabilities({ live: true });
        console.log(JSON.stringify({ adapterVendorId, nvencAvailable, mfEncoder }));`);
      const out = execFileSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, ELECTRON_OVERRIDE_DIST_PATH: tmp } });
      assert.deepEqual(JSON.parse(out), { adapterVendorId: 0x10de, nvencAvailable: true, mfEncoder: '' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs the addon inside the Electron binary itself', { skip: electronRuntimeStatus().installed ? false : 'Electron runtime not downloaded' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-gpu-caps-'));
    const prev = process.env.NODE_OPTIONS;
    try {
      const addon = path.join(tmp, 'addon.cjs');
      fs.writeFileSync(addon, 'exports.getGpuCapabilities = () => ({ exe: process.execPath, electron: process.versions.electron, type: process.type ?? null });');
      // What a debugger terminal leaves behind: the helper must not load it.
      process.env.NODE_OPTIONS = `--require ${JSON.stringify(path.join(tmp, 'missing.cjs').replace(/\\/g, '/'))}`;
      const caps = gpuCapsInElectron(addon);
      assert.ok(caps, 'the probe must answer');
      assert.equal(fs.realpathSync(caps.exe), fs.realpathSync(resolveElectronBinary()));
      assert.ok(caps.electron, 'inside Electron');
      assert.equal(caps.type, null, 'plain Node.js, no Chromium');
      fs.writeFileSync(addon, 'throw new Error("cannot load");');
      assert.equal(gpuCapsInElectron(addon), null);
    } finally {
      if (prev === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prev;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Native zero-FFmpeg MP4 audio extraction & pass-through muxing', () => {
  it('extracts and trims AAC audio directly from test/fixtures/reel.mp4 without FFmpeg', () => {
    const reelMp4 = path.join(root, 'test', 'fixtures', 'reel.mp4');
    const track = extractMp4AudioTrack(reelMp4, 4);
    assert.ok(track, 'must extract audio track from reel.mp4');
    assert.equal(track.codec, 'mp4a');
    assert.equal(track.sampleRate, 48000);
    assert.equal(track.channels, 2);
    assert.equal(track.primingDelay, 1024);
    assert.ok(track.sampleSizes.length >= 188 && track.sampleSizes.length <= 190, `expected ~189 AAC frames for 4 s, got ${track.sampleSizes.length}`);
    assert.ok(track.mdat.length > 50000);

    // Auto-discovery from HTML entry
    const autoTrack = resolveAudioTrackForEntry('auto', path.join(root, 'examples', 'motion-reel', 'index.html'), 4);
    assert.ok(autoTrack);
    assert.equal(autoTrack.mdat.equals(track.mdat), true, 'auto-discovered audio bytes must match direct extraction');

    // Graceful null for pages without local audio/video
    const noneFound = resolveAudioTrackForEntry('auto', path.join(root, 'examples', 'dom-motion.html'), 2);
    assert.equal(noneFound, null);
    assert.equal(resolveAudioTrackForEntry('none', path.join(root, 'examples', 'motion-reel', 'index.html'), 4), null);
    assert.throws(() => resolveAudioTrackForEntry(path.join(root, 'examples', 'does-not-exist.mp4'), path.join(root, 'examples', 'dom-motion.html'), 2), /Audio file not found/);
  });

  it('writes +faststart MP4 with both vide and soun tracks via writeFaststartMp4()', () => {
    const reelMp4 = path.join(root, 'test', 'fixtures', 'reel.mp4');
    const audioTrack = extractMp4AudioTrack(reelMp4, 1);
    assert.ok(audioTrack);
    const sps = Buffer.from([0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9, 0x40, 0x50]);
    const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
    const fakeFrame = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x04]), Buffer.from([0x65, 0x88, 0x84, 0x21])]);
    const seg = { sps, pps, mdat: fakeFrame, sampleSizes: [fakeFrame.length], syncSamples: [1] };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-unit-aud-'));
    try {
      const outPath = path.join(dir, 'with-audio.mp4');
      const written = writeFaststartMp4({ width: 320, height: 180, fps: 30, segments: [seg], outputPath: outPath, audioTrack });
      const buf = fs.readFileSync(outPath);
      assert.equal(buf.length, written);
      const topBoxes = [];
      for (let o = 0; o + 8 <= buf.length;) {
        const sz = buf.readUInt32BE(o);
        topBoxes.push(buf.subarray(o + 4, o + 8).toString('ascii'));
        o += sz;
      }
      assert.deepEqual(topBoxes, ['ftyp', 'moov', 'mdat']);
      assert.ok(buf.includes(Buffer.from('vide', 'ascii')));
      assert.ok(buf.includes(Buffer.from('soun', 'ascii')));
      assert.ok(buf.includes(Buffer.from('mp4a', 'ascii')));
      assert.ok(buf.includes(Buffer.from('elst', 'ascii')));
      // Reserve size grows cleanly when audio is present
      const rNo = computeFaststartReserve({ totalFrames: 240, segmentCount: 2 });
      const rYes = computeFaststartReserve({ totalFrames: 240, segmentCount: 2, audioSamples: audioTrack.sampleSizes.length, audioStsdBytes: audioTrack.stsdBox.length });
      assert.ok(rYes >= rNo && rYes % 4096 === 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('render preflight (setup state)', () => {
  const cli = path.join(root, 'dist', 'cli.js');
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const electronVersion = JSON.parse(fs.readFileSync(require.resolve('electron/package.json'), 'utf8')).version;
  const run = (statePath) => spawnSync(process.execPath, [
    cli, 'render', path.join(root, 'examples', 'dom-motion.html'), '-o', path.join(os.tmpdir(), 'seek2mp4-preflight-never.mp4'),
    '--width', '64', '--height', '64', '--fps', '30', '--duration', '1', '--daemon'
  ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, SEEK2MP4_SETUP_STATE: statePath, SEEK2MP4_SKIP_SETUP_CHECK: '' } });

  it('refuses to render with exit code 3 when setup has not run', () => {
    const r = run(path.join(os.tmpdir(), `seek2mp4-no-state-${process.pid}.json`));
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /Error \[SETUP_REQUIRED\]: seek2mp4 has not been set up/);
  });

  it('refuses to render when seek2mp4 or Electron changed since setup', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-state-'));
    try {
      const statePath = path.join(dir, 'state.json');
      const base = { v: 1, packageVersion: pkgVersion, electronVersion, gpuRenderer: '', nvidiaGpus: [], nvenc: false, nvof: false, ffmpeg: null, checkedAt: '' };
      fs.writeFileSync(statePath, JSON.stringify({ ...base, packageVersion: '0.0.0-old' }));
      let r = run(statePath);
      assert.equal(r.status, 3, r.stderr);
      assert.match(r.stderr, /seek2mp4 was updated since the last setup/);
      fs.writeFileSync(statePath, JSON.stringify({ ...base, electronVersion: '1.0.0' }));
      r = run(statePath);
      assert.equal(r.status, 3, r.stderr);
      assert.match(r.stderr, /Electron runtime (changed|is missing)/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createSharedSchedule (shared dynamic queue)', () => {
  const mkSegs = (n) => Array.from({ length: n }, (_, i) => ({ index: i, frames: 120, times: [], ffmpegArgs: [] }));

  it('orders segments ascending and gives all segments to direct-file head when workers === 1', () => {
    const segs = [mkSegs(4)[2], mkSegs(4)[0], mkSegs(4)[3], mkSegs(4)[1]];
    const sched = createSharedSchedule(segs, 1, true);
    assert.deepEqual(sched.pendingQueue.map((s) => s.index), [0, 1, 2, 3]);
    assert.deepEqual([...sched.headSegSet], [0, 1, 2, 3]);
    assert.equal(sched.headFirstSegIndex, 0);
    assert.equal(sched.headLastSegIndex, 3);
  });

  it('only assigns segment 0 to direct-file head when workers > 1 so segment 1+ never stall behind worker 0', () => {
    const sched = createSharedSchedule(mkSegs(8), 4, true);
    assert.deepEqual(sched.pendingQueue.map((s) => s.index), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual([...sched.headSegSet], [0]);
    assert.equal(sched.headFirstSegIndex, 0);
    assert.equal(sched.headLastSegIndex, 0);
  });

  it('leaves headSegSet empty when not in direct-file mode', () => {
    const sched = createSharedSchedule(mkSegs(4), 4, false);
    assert.equal(sched.headSegSet.size, 0);
    assert.equal(sched.headFirstSegIndex, -1);
    assert.equal(sched.headLastSegIndex, -1);
  });
});

describe('composite-transforms promoter', () => {
  it('parseTransformMaxScale computes scale accurately across transform functions', () => {
    assert.equal(parseTransformMaxScale('none'), 1);
    assert.equal(parseTransformMaxScale('translate3d(12.5px, 4.2px, 0) rotate(15deg)'), 1);
    assert.equal(parseTransformMaxScale('translate3d(0,0,0) scale(1.5)'), 1.5);
    assert.equal(parseTransformMaxScale('scale(0.5, 2.5)'), 2.5);
    assert.equal(parseTransformMaxScale('scaleX(-2.2)'), 2.2);
    assert.equal(parseTransformMaxScale('scale3d(1.1, 2.3, 1)'), 2.3);
    assert.equal(parseTransformMaxScale('scale(1.5) scale(1.5)'), 2.25);
    assert.ok(Math.abs(parseTransformMaxScale('matrix(1.5, 1.5, -1.5, 1.5, 10, 20)') - Math.hypot(1.5, 1.5)) < 1e-9);
    assert.ok(Math.abs(parseTransformMaxScale('matrix3d(2.5,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1)') - 2.5) < 1e-9);
  });

  it('promotes eligible elements and enforces scale, perspective, marker, and pixel-budget guards', () => {
    const mkEl = (id, tf, w, h, extra = {}) => ({
      nodeType: 1,
      id,
      tagName: extra.tagName || 'DIV',
      offsetWidth: w,
      offsetHeight: h,
      parentElement: extra.parent || null,
      style: { transform: tf, willChange: extra.willChange || '', transformStyle: extra.transformStyle || '' },
      _cs: { transformStyle: extra.transformStyle || 'flat', perspective: extra.perspective || 'none' }
    });
    const body = mkEl('', 'translate3d(1px,0,0)', 1920, 1080, { tagName: 'BODY' });
    const html = mkEl('', 'translate3d(1px,0,0)', 1920, 1080, { tagName: 'HTML' });
    const mk = mkEl('__mk', 'translate3d(1px,0,0)', 8, 1);
    const authorWc = mkEl('a', 'translate3d(1px,0,0)', 100, 100, { willChange: 'opacity' });
    const bigScale = mkEl('s', 'translate3d(1px,0,0) scale(2.5)', 100, 100);
    const persp = mkEl('p', 'perspective(800px) rotateY(20deg)', 100, 100);
    const p3dParent = mkEl('pp', '', 200, 200, { transformStyle: 'preserve-3d' });
    const p3dChild = mkEl('pc', 'translate3d(10px,0,0)', 100, 100, { parent: p3dParent });
    const huge = mkEl('h', 'translate3d(1px,0,0)', 4000, 3000);
    const hidden = mkEl('hid', 'translate3d(1px,0,0)', 0, 0);
    const ok1 = mkEl('ok1', 'translate3d(5px,10px,0) scale(1.2)', 200, 200);
    const ok2 = mkEl('ok2', 'translate3d(5px,10px,0)', 200, 200);
    const ok3 = mkEl('ok3', 'translate3d(5px,10px,0)', 200, 200);

    const all = [body, html, mk, authorWc, bigScale, persp, p3dChild, huge, hidden, ok1, ok2, ok3];
    const fakeWin = {
      document: { documentElement: html, body, querySelectorAll: () => all },
      getComputedStyle: (el) => el._cs || { transformStyle: 'flat', perspective: 'none' }
    };
    const promoter = createCompositeTransformPromoter(fakeWin, {
      maxScale: 2.0,
      maxSinglePixels: 1_000_000,
      maxTotalPixels: 90_000 // fits two 200x200 (40k each = 80k), not three (120k)
    });
    promoter.flush();

    assert.equal(body.style.willChange, '');
    assert.equal(html.style.willChange, '');
    assert.equal(mk.style.willChange, '');
    assert.equal(authorWc.style.willChange, 'opacity');
    assert.equal(bigScale.style.willChange, '');
    assert.equal(persp.style.willChange, '');
    assert.equal(p3dChild.style.willChange, '');
    assert.equal(huge.style.willChange, '');
    assert.equal(hidden.style.willChange, '');
    assert.equal(ok1.style.willChange, 'transform');
    assert.equal(ok2.style.willChange, 'transform');
    assert.equal(ok3.style.willChange, '', 'total pixel budget must cap additional promotions');
    assert.deepEqual(promoter.getStats(), { promotedCount: 2, promotedPixels: 80_000 });

    // When ok1 later scales above 2.0x, it is demoted and its pixel budget is reclaimed.
    ok1.style.transform = 'translate3d(5px,10px,0) scale(2.4)';
    promoter.inspectElement(ok1);
    assert.equal(ok1.style.willChange, '');
    assert.deepEqual(promoter.getStats(), { promotedCount: 1, promotedPixels: 40_000 });

    // Hidden element becomes visible later and now gets promoted within reclaimed budget.
    hidden.offsetWidth = 100;
    hidden.offsetHeight = 100;
    promoter.inspectElement(hidden);
    assert.equal(hidden.style.willChange, 'transform');
    assert.deepEqual(promoter.getStats(), { promotedCount: 2, promotedPixels: 50_000 });
  });

  it('guards ancestor perspective, 3D rotateY, low initial scale, and relative scale-up ratio', () => {
    const mkEl = (id, tf, w, h, extra = {}) => ({
      nodeType: 1,
      id,
      tagName: extra.tagName || 'DIV',
      offsetWidth: w,
      offsetHeight: h,
      parentElement: extra.parent || null,
      style: { transform: tf, willChange: extra.willChange || '', transformStyle: extra.transformStyle || '' },
      _cs: { transformStyle: extra.transformStyle || 'flat', perspective: extra.perspective || 'none' }
    });
    const html = mkEl('', '', 1920, 1080, { tagName: 'HTML' });
    const body = mkEl('', '', 1920, 1080, { tagName: 'BODY' });
    const perspParent = mkEl('pp', '', 400, 300, { perspective: '800px' });
    const childUnderPersp = mkEl('cp', 'translate3d(10px,0,0)', 200, 200, { parent: perspParent });
    const rotY = mkEl('ry', 'rotateY(30deg)', 200, 200);
    const smallStart = mkEl('sm', 'scale(0.2)', 200, 100);
    const overMax = mkEl('om', 'scale(1.3)', 200, 100);
    const zoomUp = mkEl('zu', 'scale(0.6)', 200, 100);

    const all = [childUnderPersp, rotY, smallStart, overMax, zoomUp];
    const fakeWin = {
      document: { documentElement: html, body, querySelectorAll: () => all },
      getComputedStyle: (el) => el._cs || { transformStyle: 'flat', perspective: 'none' }
    };
    const promoter = createCompositeTransformPromoter(fakeWin);
    promoter.flush();

    assert.equal(childUnderPersp.style.willChange, '', 'child of perspective ancestor must be skipped');
    assert.equal(rotY.style.willChange, '', 'rotateY element must be skipped');
    assert.equal(smallStart.style.willChange, '', 'scale < 0.5 must not lock low-res raster');
    assert.equal(overMax.style.willChange, '', 'scale > 1.25 must be skipped');
    assert.equal(zoomUp.style.willChange, 'transform', 'scale 0.6 is eligible');

    // Zooming >1.25x above promoted scale (0.6 -> 0.8 = 1.33x) must demote to stay sharp.
    zoomUp.style.transform = 'scale(0.8)';
    promoter.inspectElement(zoomUp);
    assert.equal(zoomUp.style.willChange, '');

    // Once smallStart reaches normal scale (1.0), it can be promoted (was not permanently skipped).
    smallStart.style.transform = 'scale(1.0)';
    promoter.inspectElement(smallStart);
    assert.equal(smallStart.style.willChange, 'transform');
  });

  it('keeps promotion across maxScaleRatio for smooth-only painted elements and demotes text, borders, media, pseudo-boxes, and opt-out', () => {
    const mkEl = (id, tf, cs = {}, extra = {}) => ({
      nodeType: 1,
      id,
      tagName: extra.tagName || 'DIV',
      offsetWidth: 160,
      offsetHeight: 160,
      childElementCount: extra.childElementCount ?? 0,
      textContent: extra.textContent ?? '',
      parentElement: null,
      style: { transform: tf, willChange: '', transformStyle: '' },
      _cs: {
        transformStyle: 'flat',
        perspective: 'none',
        borderTopStyle: 'none', borderTopWidth: '0px',
        borderRightStyle: 'none', borderRightWidth: '0px',
        borderBottomStyle: 'none', borderBottomWidth: '0px',
        borderLeftStyle: 'none', borderLeftWidth: '0px',
        outlineStyle: 'none', outlineWidth: '0px',
        borderImageSource: 'none',
        backgroundImage: 'none',
        boxShadow: 'none',
        filter: 'none',
        ...cs
      },
      _pseudo: extra.pseudo || {}
    });
    const html = mkEl('', '', {}, { tagName: 'HTML' });
    const body = mkEl('', '', {}, { tagName: 'BODY' });

    const smoothOrb = mkEl('orb', 'scale(0.6)', {
      backgroundImage: 'radial-gradient(circle at 35% 35%, #38bdf855, transparent)',
      boxShadow: '0 0 80px rgba(56,189,248,0.28)'
    });
    const smoothBlur = mkEl('blur', 'scale(0.6)', { filter: 'blur(18px)' });
    const withText = mkEl('txt', 'scale(0.6)', { backgroundImage: 'linear-gradient(#fff, #000)' }, { textContent: 'Hello' });
    const withChild = mkEl('ch', 'scale(0.6)', { boxShadow: '0 0 20px #000' }, { childElementCount: 1 });
    const withBorder = mkEl('bd', 'scale(0.6)', {
      backgroundImage: 'linear-gradient(#fff, #000)',
      borderTopStyle: 'solid',
      borderTopWidth: '2px'
    });
    const withUrlBg = mkEl('url', 'scale(0.6)', { backgroundImage: 'url(photo.png), linear-gradient(#000, #fff)' });
    const imgTag = mkEl('img', 'scale(0.6)', { boxShadow: '0 0 20px #000' }, { tagName: 'IMG' });
    const withPseudo = mkEl('ps', 'scale(0.6)', { boxShadow: '0 0 20px #000' }, { pseudo: { '::before': { content: '""' } } });
    const plainSolid = mkEl('flat', 'scale(0.6)', {});

    const all = [smoothOrb, smoothBlur, withText, withChild, withBorder, withUrlBg, imgTag, withPseudo, plainSolid];
    const fakeWin = {
      document: { documentElement: html, body, querySelectorAll: () => all },
      getComputedStyle: (el, pseudo) => {
        if (pseudo) return (el._pseudo && el._pseudo[pseudo]) || { content: 'none' };
        return el._cs;
      }
    };

    const promoter = createCompositeTransformPromoter(fakeWin);
    promoter.flush();
    for (const el of all) assert.equal(el.style.willChange, 'transform', `${el.id} must promote at 0.6x`);

    // Zoom 0.6 -> 1.1 (1.83x > 1.25 maxScaleRatio, still <= 1.25 maxScale)
    for (const el of all) {
      el.style.transform = 'scale(1.1)';
      promoter.inspectElement(el);
    }
    assert.equal(smoothOrb.style.willChange, 'transform', 'smooth radial-gradient+shadow orb must stay promoted');
    assert.equal(smoothBlur.style.willChange, 'transform', 'smooth blur element must stay promoted');
    assert.equal(withText.style.willChange, '', 'element with text must demote');
    assert.equal(withChild.style.willChange, '', 'element with children must demote');
    assert.equal(withBorder.style.willChange, '', 'element with visible border must demote');
    assert.equal(withUrlBg.style.willChange, '', 'element with url() background must demote');
    assert.equal(imgTag.style.willChange, '', 'IMG element must demote');
    assert.equal(withPseudo.style.willChange, '', 'element with ::before pseudo-box must demote');
    assert.equal(plainSolid.style.willChange, '', 'plain solid element without gradient/shadow/blur must demote');

    // Above absolute maxScale (1.25), even smooth elements must still demote.
    smoothOrb.style.transform = 'scale(1.3)';
    promoter.inspectElement(smoothOrb);
    assert.equal(smoothOrb.style.willChange, '', 'smooth element above maxScale 1.25 must still demote');

    // Opt-out via smoothScaleRatio: false (and SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0) restores demotion on smooth orbs.
    const smoothOptOut = mkEl('orb2', 'scale(0.6)', {
      backgroundImage: 'radial-gradient(circle, #38bdf8, transparent)',
      boxShadow: '0 0 40px #38bdf8'
    });
    const fakeWin2 = {
      document: { documentElement: html, body, querySelectorAll: () => [smoothOptOut] },
      getComputedStyle: (el, pseudo) => (pseudo ? { content: 'none' } : el._cs)
    };
    const prevEnv = process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE;
    process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE = '0';
    try {
      const pOptOut = createCompositeTransformPromoter(fakeWin2);
      pOptOut.flush();
      assert.equal(smoothOptOut.style.willChange, 'transform');
      smoothOptOut.style.transform = 'scale(1.1)';
      pOptOut.inspectElement(smoothOptOut);
      assert.equal(smoothOptOut.style.willChange, '', 'SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0 must demote smooth orbs');
    } finally {
      if (prevEnv === undefined) delete process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE;
      else process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE = prevEnv;
    }
  });
});

describe('virtual-time sync fast path', () => {
  it('returns synchronously for consecutive rAF frames and falls back to async for due timers, MessageChannel, and fast-forward', async () => {
    const fakeWin = {
      Date,
      Math: { random: Math.random },
      addEventListener() {},
      performance: { now: () => 0 },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      requestAnimationFrame: (cb) => setTimeout(() => cb(0), 16),
      cancelAnimationFrame: clearTimeout,
      MessageChannel: class FakeMC {
        constructor() {
          this.port1 = { onmessage: null, postMessage() {} };
          this.port2 = { postMessage: () => setImmediate(() => { if (this.port1.onmessage) this.port1.onmessage(); }) };
        }
      },
      document: { documentElement: { offsetHeight: 0 }, getAnimations: () => [] }
    };
    const vt = installVirtualTime(fakeWin);
    const rafTimes = [];
    const onRaf = (ts) => {
      rafTimes.push(ts);
      fakeWin.requestAnimationFrame(onRaf);
    };
    fakeWin.requestAnimationFrame(onRaf);

    // Frame 0 and Frame 1 with no timers/MessageChannel must return synchronously (undefined, not Promise).
    const r0 = vt.seekTo(0, 60, 1);
    assert.equal(r0, undefined);
    const r1 = vt.seekTo(1 / 60, 60, 1);
    assert.equal(r1, undefined);
    assert.equal(vt.seekTo(1 / 60, 60, 1), undefined, 'same-frame seek is sync no-op');
    assert.equal(rafTimes.length, 2);
    assert.ok(Math.abs(rafTimes[1] - 1000 / 60) < 1e-6);

    // Schedule a timer due at frame 3 (50 ms): frame 2 is still sync, frame 3 must go async and fire the timer.
    let timerFiredAt = -1;
    fakeWin.setTimeout(() => { timerFiredAt = fakeWin.performance.now(); }, 33);
    const r2 = vt.seekTo(2 / 60, 60, 1);
    assert.equal(r2, undefined, 'frame 2 before timer due stays synchronous');
    assert.equal(timerFiredAt, -1);

    const r3 = vt.seekTo(3 / 60, 60, 1);
    assert.ok(r3 && typeof r3.then === 'function', 'frame 3 with due timer must use async path');
    await r3;
    assert.ok(timerFiredAt >= 49 && timerFiredAt <= 50.1, `expected timer to fire at ~49.67ms, got ${timerFiredAt}`);

    // Fast-forward (skipping frames) uses async path.
    const rFf = vt.seekTo(6 / 60, 60, 1);
    assert.ok(rFf && typeof rFf.then === 'function');
    await rFf;
    assert.equal(vt.getMetrics().lastSteppedFrame, 6);

    // Rewind rejects loudly.
    await assert.rejects(() => vt.seekTo(2 / 60, 60, 1), /cannot rewind/i);

    // Once MessageChannel is used, consecutive seeks use async path.
    new fakeWin.MessageChannel();
    const rMc = vt.seekTo(7 / 60, 60, 1);
    assert.ok(rMc && typeof rMc.then === 'function');
    await rMc;
    assert.equal(vt.getMetrics().lastSteppedFrame, 7);
  });
});

describe('computeDefaultWorkers hardware-aware formula', () => {
  it('matches locked laptop tuple (6C/12T, 6GB, 1 NVENC -> 4) and mocked hardware tuples', () => {
    assert.equal(computeDefaultWorkers({ physicalCores: 6, logicalCores: 12, vramMiB: 6144, nvencEngines: 1, encoder: 'nvenc' }), 4);
    assert.equal(computeDefaultWorkers({ physicalCores: 16, logicalCores: 32, vramMiB: 24576, nvencEngines: 2, encoder: 'nvenc' }), 8);
    assert.equal(computeDefaultWorkers({ physicalCores: 4, logicalCores: 8, vramMiB: 4096, nvencEngines: 1, encoder: 'nvenc' }), 3);
    assert.equal(computeDefaultWorkers({ physicalCores: 8, logicalCores: 16, vramMiB: 8192, nvencEngines: 1, encoder: 'nvenc' }), 4);
    assert.equal(computeDefaultWorkers({ physicalCores: 8, logicalCores: 16, vramMiB: 8192, nvencEngines: 2, encoder: 'nvenc' }), 7);
    assert.equal(computeDefaultWorkers({ physicalCores: 12, logicalCores: 24, vramMiB: 4096, nvencEngines: 1, encoder: 'nvenc' }), 3);
    assert.equal(computeDefaultWorkers({ physicalCores: 2, logicalCores: 4, vramMiB: 2048, nvencEngines: 1, encoder: 'nvenc' }), 1);
    assert.equal(computeDefaultWorkers({ physicalCores: 6, logicalCores: 12, vramMiB: 6144, nvencEngines: 1, encoder: 'nvenc', segments: 2 }), 2);
    // Fallback when physicalCores/vramMiB queries are unavailable
    assert.equal(computeDefaultWorkers({ physicalCores: 0, logicalCores: 12, vramMiB: 0, nvencEngines: 1, encoder: 'nvenc' }), 4);
    assert.equal(computeDefaultWorkers({ physicalCores: 0, logicalCores: 16, vramMiB: 0, nvencEngines: 3, encoder: 'nvenc' }), 6);
  });

  it('getGpuCapabilities exposes physicalCores and vramMiB numbers', () => {
    const caps = getGpuCapabilities();
    assert.equal(typeof caps.physicalCores, 'number');
    assert.equal(typeof caps.vramMiB, 'number');
    assert.ok(caps.physicalCores >= 0);
    assert.ok(caps.vramMiB >= 0);
  });
});

describe('pool telemetry and --stats formatting', () => {
  it('computes pool idle ratios, worker Gantt, percentiles, and formats the 4 summary blocks', () => {
    const segStats = [
      {
        segIndex: 0, worker: 0, frames: 3, subframes: 3, rewinds: 0, captureGaps: 0, staleCaptures: 0,
        markerDisagreements: 0, runMs: 1000, seekAvgMs: 1, accumMs: 5, readMs: 5, overheadMs: 10, drainMs: 20, totalMs: 1030,
        startMs: 0, captureEndMs: 1000, endMs: 1020, idleBeforeMs: 0,
        frameMs: [100, 10, 12], gpuRenderer: 'TestGPU'
      },
      {
        segIndex: 1, worker: 1, frames: 3, subframes: 3, rewinds: 0, captureGaps: 0, staleCaptures: 0,
        markerDisagreements: 0, runMs: 500, seekAvgMs: 1, accumMs: 5, readMs: 5, overheadMs: 10, drainMs: 20, totalMs: 530,
        startMs: 0, captureEndMs: 500, endMs: 520, idleBeforeMs: 0,
        frameMs: [80, 15, 20], gpuRenderer: 'TestGPU'
      },
      {
        segIndex: 2, worker: 1, frames: 2, subframes: 2, rewinds: 0, captureGaps: 0, staleCaptures: 0,
        markerDisagreements: 0, runMs: 400, seekAvgMs: 1, accumMs: 5, readMs: 5, overheadMs: 10, drainMs: 20, totalMs: 430,
        startMs: 800, captureEndMs: 1200, endMs: 1220, idleBeforeMs: 300,
        frameMs: [150, 25], gpuRenderer: 'TestGPU'
      }
    ];
    const stats = computePoolTelemetry(segStats, 2);
    assert.equal(stats.frameCount, 8);
    assert.equal(stats.idleWhileUnstartedMs, 300); // w1 idle [500..800] while s2 hadn't started yet
    assert.equal(stats.tailIdleMs, 200); // w0 idle [1000..1200] at tail
    assert.equal(stats.frameMaxMs, 150);
    assert.equal(stats.firstAfterIdleCount, 1);
    assert.equal(stats.firstAfterIdleP50Ms, 150);
    assert.equal(stats.slowestFrames[0].globalFrame, 6);
    assert.equal(stats.slowestFrames[0].segIndex, 2);
    assert.equal(stats.slowestFrames[0].localFrame, 0);
    assert.equal(stats.slowestFrames[0].worker, 1);

    const lines = formatPoolTelemetryLines(1250, stats);
    assert.ok(lines[0].startsWith('Pool: wall=1.25s | idle(unstarted)=0.30s'));
    assert.ok(lines.some((l) => l.includes('w0: s0[0.00-1.00s]')));
    assert.ok(lines.some((l) => l.includes('w1: s1[0.00-0.50s] s2[0.80-1.20s]')));
    assert.ok(lines.some((l) => l.startsWith('Frames (n=8): p50=')));
    assert.ok(lines.some((l) => l.startsWith('Slowest 5: f6(s2:0,w1)=150ms')));
  });
});

describe('resolvePaintRate (WebGL-gated multi-worker rule)', () => {
  it('drops to 360 Hz only when webglUsed && activeWorkers >= 3 && subframes === 1 && !atlas', () => {
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 3, subframes: 1, atlas: false }), WEBGL_MULTI_WORKER_PAINT_RATE);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 1, atlas: false }), 360);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 8, subframes: 1, atlas: false }), 360);

    // Below 3 active workers stays at 720 Hz
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 1, subframes: 1, atlas: false }), DEFAULT_PAINT_RATE);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 2, subframes: 1, atlas: false }), DEFAULT_PAINT_RATE);

    // Non-WebGL pages stay at 720 Hz at all worker counts
    assert.equal(resolvePaintRate({ webglUsed: false, activeWorkers: 1, subframes: 1, atlas: false }), DEFAULT_PAINT_RATE);
    assert.equal(resolvePaintRate({ webglUsed: false, activeWorkers: 4, subframes: 1, atlas: false }), DEFAULT_PAINT_RATE);

    // subframes > 1 stays at 720 Hz even with WebGL + >=3 workers
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 2, atlas: false }), DEFAULT_PAINT_RATE);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 8, atlas: false }), DEFAULT_PAINT_RATE);

    // Atlas mode stays at 480 Hz regardless of WebGL / activeWorkers
    assert.equal(resolvePaintRate({ webglUsed: false, activeWorkers: 4, subframes: 1, atlas: true }), ADAPTIVE_ATLAS_PAINT_RATE);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 1, atlas: true }), ADAPTIVE_ATLAS_PAINT_RATE);
  });

  it('honors SEEK2MP4_PAINT_RATE override and ignores invalid values', () => {
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 1, atlas: false, envPaintRate: '720' }), 720);
    assert.equal(resolvePaintRate({ webglUsed: false, activeWorkers: 1, subframes: 1, atlas: true, envPaintRate: '500' }), 500);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 1, atlas: false, envPaintRate: '' }), 360);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 1, atlas: false, envPaintRate: '0' }), 360);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 1, atlas: false, envPaintRate: '1921' }), 360);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 1, atlas: false, envPaintRate: '360.5' }), 360);
    assert.equal(resolvePaintRate({ webglUsed: true, activeWorkers: 4, subframes: 1, atlas: false, envPaintRate: 'abc' }), 360);
  });

  it('enforces full precedence: env > atlas 480 > canvas-to-canvas 240 > WebGL multi-worker 360 > 720', () => {
    // Canvas-to-canvas drops to 240 Hz at all worker counts when subframes === 1 and !atlas
    assert.equal(resolvePaintRate({ canvasToCanvas: true, activeWorkers: 1, subframes: 1, atlas: false }), CANVAS_TO_CANVAS_PAINT_RATE);
    assert.equal(resolvePaintRate({ canvasToCanvas: true, activeWorkers: 4, subframes: 1, atlas: false }), 240);
    // Both WebGL multi-worker and canvas-to-canvas -> lower-risk 240 Hz
    assert.equal(resolvePaintRate({ webglUsed: true, canvasToCanvas: true, activeWorkers: 4, subframes: 1, atlas: false }), 240);
    // Single-canvas pages without canvas-to-canvas stay at 720 Hz
    assert.equal(resolvePaintRate({ canvasToCanvas: false, webglUsed: false, activeWorkers: 4, subframes: 1, atlas: false }), DEFAULT_PAINT_RATE);
    // subframes > 1 stays at 720 Hz even with canvas-to-canvas
    assert.equal(resolvePaintRate({ canvasToCanvas: true, activeWorkers: 4, subframes: 4, atlas: false }), DEFAULT_PAINT_RATE);
    // Atlas 480 beats canvas-to-canvas 240
    assert.equal(resolvePaintRate({ canvasToCanvas: true, webglUsed: true, activeWorkers: 4, subframes: 1, atlas: true }), ADAPTIVE_ATLAS_PAINT_RATE);
    // Env override beats everything
    assert.equal(resolvePaintRate({ canvasToCanvas: true, webglUsed: true, activeWorkers: 4, subframes: 1, atlas: true, envPaintRate: '600' }), 600);
  });
});

describe('collectChromiumSwitches (feature switch merging)', () => {
  it('merges --disable-features across existing switches and multiple args without clobbering', () => {
    const sws = collectChromiumSwitches(
      [
        '--use-angle=d3d11',
        '--disable-features=StatefulMemoryPressure',
        '--disable-features=FooFeature,StatefulMemoryPressure,BarFeature',
        '--enable-gpu'
      ],
      { 'disable-features': 'PreExisting,FooFeature' }
    );
    const disable = sws.filter((s) => s.name === 'disable-features');
    assert.equal(disable.length, 1);
    assert.equal(disable[0].value, 'PreExisting,FooFeature,StatefulMemoryPressure,BarFeature');
    assert.ok(sws.some((s) => s.name === 'use-angle' && s.value === 'd3d11'));
    assert.ok(sws.some((s) => s.name === 'enable-gpu' && s.value === undefined));
  });

  it('includes --disable-features=StatefulMemoryPressure in chromiumArgsFor()', () => {
    assert.ok(chromiumArgsFor({}).includes('--disable-features=StatefulMemoryPressure'));
  });
});

describe('sdft-gate (Canvas 2D SDFT device font size detection)', () => {
  const id = { a: 1, b: 0, c: 0, d: 1 };

  it('parses px, pt, em, rem, physical units, keywords, line-height and style prefixes', () => {
    assert.equal(parseFontSizePx('160px Arial'), 160);
    assert.equal(parseFontSizePx('900 300px Arial'), 300);
    assert.equal(parseFontSizePx('italic small-caps bold 120px/240px "My 300px Font", sans-serif'), 120);
    assert.equal(parseFontSizePx('oblique 14deg 700 120pt serif'), 160);
    assert.ok(Math.abs(parseFontSizePx('130pt serif') - (130 * 96 / 72)) < 1e-9);
    assert.equal(parseFontSizePx('10em sans-serif'), 160);
    assert.equal(parseFontSizePx('10.5rem sans-serif'), 168);
    assert.equal(parseFontSizePx('bold 125% 24px Arial'), 24);
    assert.equal(parseFontSizePx('2in Arial'), 192);
    assert.equal(parseFontSizePx('11pc Arial'), 176);
    assert.ok(Math.abs(parseFontSizePx('5cm Arial') - (5 * 96 / 2.54)) < 1e-9);
    assert.ok(Math.abs(parseFontSizePx('50mm Arial') - (50 * 96 / 25.4)) < 1e-9);
    assert.equal(parseFontSizePx('xxx-large Arial'), 48);
  });

  it('returns null (unsure -> conservative SDFT) for unparseable or viewport/calc/var sizes', () => {
    assert.equal(parseFontSizePx(''), null);
    assert.equal(parseFontSizePx(null), null);
    assert.equal(parseFontSizePx('Arial'), null);
    assert.equal(parseFontSizePx('calc(100px + 100px) Arial'), null);
    assert.equal(parseFontSizePx('var(--fs) Arial'), null);
    assert.equal(parseFontSizePx('200% Arial'), null);
    assert.equal(parseFontSizePx('15vw Arial'), null);
    assert.equal(parseFontSizePx('larger Arial'), null);
    assert.equal(isSdftDeviceFont('calc(50px + 50px) Arial', id), true);
    assert.equal(isSdftDeviceFont('100px Arial', null), true);
  });

  it('accounts for transform scale (scale, rotate+scale, shear) against the 160 px threshold', () => {
    assert.equal(SDFT_DEVICE_FONT_PX_THRESHOLD, 160);
    assert.equal(isSdftDeviceFont('160px Arial', id), false);
    assert.equal(isSdftDeviceFont('160.5px Arial', id), true);
    assert.equal(isSdftDeviceFont('100px Arial', { a: 1.5, b: 0, c: 0, d: 1.5 }), false);
    assert.equal(isSdftDeviceFont('100px Arial', { a: 2, b: 0, c: 0, d: 1 }), true);
    // 45 deg rotation combined with scale(2, 1): largest singular value is 2
    const r = Math.SQRT1_2;
    const rotScale = { a: 2 * r, b: 2 * r, c: -r, d: r };
    assert.ok(Math.abs(getMatrixMaxScale(rotScale) - 2) < 1e-9);
    assert.equal(isSdftDeviceFont('81px Arial', rotScale), true);
    assert.equal(isSdftDeviceFont('80px Arial', rotScale), false);
    // Shear matrix [[1, 1], [0, 1]]: largest singular value is golden ratio ~1.618
    const shearScale = getMatrixMaxScale({ a: 1, b: 0, c: 1, d: 1 });
    assert.ok(Math.abs(shearScale - ((1 + Math.sqrt(5)) / 2)) < 1e-9);
    assert.ok(computeDeviceFontPx('100px Arial', { a: 1, b: 0, c: 1, d: 1 }) > 161);
    assert.equal(isSdftDeviceFont('100px Arial', { a: 1, b: 0, c: 1, d: 1 }), true);
  });
});

describe('selectCoopStealTarget (cooperative straggler scheduling)', () => {
  it('picks the splittable candidate with largest estimated remaining capture time and splits at midpoint', () => {
    const plan = selectCoopStealTarget([
      { segIndex: 2, chunkId: 0, workerId: 1, startFrame: 0, endFrame: 120, doneFrames: 90, elapsedMs: 900, splittable: true },
      { segIndex: 3, chunkId: 0, workerId: 3, startFrame: 0, endFrame: 120, doneFrames: 40, elapsedMs: 1600, recentMsPerFrame: 80, splittable: true },
      { segIndex: 4, chunkId: 0, workerId: 0, startFrame: 0, endFrame: 120, doneFrames: 20, elapsedMs: 600, recentMsPerFrame: 30, splittable: true }
    ]);
    assert.ok(plan);
    assert.equal(plan.segIndex, 3);
    assert.equal(plan.chunkId, 0);
    assert.equal(plan.victimWorkerId, 3);
    assert.equal(plan.targetEndFrame, 80); // 40 + ceil(80/2)
    assert.equal(plan.helperFrames, 40);
    assert.equal(plan.estRemainingMs, 6400);
  });

  it('skips fast, unsplittable, or nearly-done chunks below frame/time thresholds', () => {
    // Fast segment (2ms/f, 80 frames left = 160ms < 800ms) -> null
    assert.equal(selectCoopStealTarget([
      { segIndex: 0, chunkId: 0, workerId: 0, startFrame: 0, endFrame: 120, doneFrames: 40, elapsedMs: 80, recentMsPerFrame: 2, splittable: true }
    ]), null);
    // Moderate uniform tail (15ms/f, 40 frames left = 600ms < 800ms) -> null (avoids saturating uniform heavy pages)
    assert.equal(selectCoopStealTarget([
      { segIndex: 5, chunkId: 0, workerId: 1, startFrame: 0, endFrame: 120, doneFrames: 100, elapsedMs: 1500, recentMsPerFrame: 15, splittable: true }
    ]), null);
    // Too few remaining frames (7 < 8) even if slow -> null
    assert.equal(selectCoopStealTarget([
      { segIndex: 3, chunkId: 0, workerId: 3, startFrame: 0, endFrame: 120, doneFrames: 113, elapsedMs: 5000, recentMsPerFrame: 150, splittable: true }
    ]), null);
    // Unsplittable (already truncating / locked / done) -> null
    assert.equal(selectCoopStealTarget([
      { segIndex: 3, chunkId: 0, workerId: 3, startFrame: 0, endFrame: 120, doneFrames: 40, elapsedMs: 3200, recentMsPerFrame: 80, splittable: false }
    ]), null);
    // Not enough evidence yet (doneFrames < 4 and elapsedMs < minRemainingMs) -> null
    assert.equal(selectCoopStealTarget([
      { segIndex: 3, chunkId: 0, workerId: 3, startFrame: 0, endFrame: 120, doneFrames: 2, elapsedMs: 120, splittable: true }
    ]), null);
  });

  it('supports splitting already-stolen sub-chunks with non-zero startFrame and breaks ties deterministically', () => {
    const plan = selectCoopStealTarget([
      { segIndex: 4, chunkId: 2, workerId: 2, startFrame: 60, endFrame: 120, doneFrames: 10, elapsedMs: 1000, recentMsPerFrame: 100, splittable: true },
      { segIndex: 3, chunkId: 4, workerId: 1, startFrame: 80, endFrame: 120, doneFrames: 10, elapsedMs: 1000, recentMsPerFrame: 100, splittable: true },
      { segIndex: 3, chunkId: 2, workerId: 3, startFrame: 60, endFrame: 120, doneFrames: 10, elapsedMs: 1000, recentMsPerFrame: 100, splittable: true }
    ]);
    assert.ok(plan);
    // s3:c2 and s4:c2 tie at 5000ms -> smallest segIndex (3), then smallest chunkId (2)
    assert.equal(plan.segIndex, 3);
    assert.equal(plan.chunkId, 2);
    assert.equal(plan.targetEndFrame, 95); // 60 + 10 + ceil(50/2)
    assert.equal(plan.helperFrames, 25);
  });
});

describe('computeMaxWorkers & decideAdaptiveWorkerAction (D2 adaptive workers)', () => {
  it('caps hardware upper limits for 4, 10, and 20 core machines and AMD at 6', () => {
    assert.equal(computeMaxWorkers({ physicalCores: 4, logicalCores: 8, vramMiB: 4096, nvencEngines: 1, encoder: 'nvenc', adapterVendorId: 0x10de }), 3);
    assert.equal(computeMaxWorkers({ physicalCores: 10, logicalCores: 20, vramMiB: 16384, encoder: 'amf', adapterVendorId: 0x1002 }), 6);
    assert.equal(computeMaxWorkers({ physicalCores: 20, logicalCores: 40, vramMiB: 24576, encoder: 'amf', adapterVendorId: 0x1002 }), 6);
    assert.equal(computeMaxWorkers({ physicalCores: 20, logicalCores: 40, vramMiB: 24576, nvencEngines: 2, encoder: 'nvenc', adapterVendorId: 0x10de }), 8);
    assert.equal(computeMaxWorkers({ physicalCores: 10, logicalCores: 20, vramMiB: 16384, encoder: 'amf', adapterVendorId: 0x1002, durationSec: 2 }), 1);
    assert.equal(computeMaxWorkers({ physicalCores: 10, logicalCores: 20, vramMiB: 16384, encoder: 'amf', adapterVendorId: 0x1002, durationSec: 6 }), 2);
  });

  it('splits a slow segment across all idle workers proportionally via planCoopStealBatch', () => {
    const batch = planCoopStealBatch([
      { segIndex: 3, chunkId: 0, workerId: 3, startFrame: 0, endFrame: 120, doneFrames: 20, elapsedMs: 400, recentMsPerFrame: 20, splittable: true },
      { segIndex: 4, chunkId: 0, workerId: 2, startFrame: 0, endFrame: 120, doneFrames: 60, elapsedMs: 600, recentMsPerFrame: 10, splittable: true }
    ], 4);
    assert.equal(batch.length, 2);
    const s3 = batch.find((p) => p.segIndex === 3);
    const s4 = batch.find((p) => p.segIndex === 4);
    assert.ok(s3 && s4);
    assert.equal(s3.helperCount, 3);
    assert.equal(s3.targetEndFrame, 20 + Math.ceil(100 / 4));
    assert.equal(s4.helperCount, 1);
    assert.equal(s4.targetEndFrame, 60 + Math.ceil(60 / 2));

    const one = planCoopStealBatch([
      { segIndex: 3, chunkId: 0, workerId: 0, startFrame: 0, endFrame: 120, doneFrames: 20, elapsedMs: 400, recentMsPerFrame: 20, splittable: true }
    ], 4);
    assert.equal(one.length, 1);
    assert.equal(one[0].helperCount, 4);
    assert.equal(one[0].targetEndFrame, 40);
    assert.equal(one[0].helperFrames, 80);
  });

  it('decides scale-up using critical path on canvas-reel, effects, dom-motion, and short-clip traces', () => {
    const satOpening = decideAdaptiveWorkerAction({
      activeWorkers: 4, maxWorkers: 6, totalFrames: 900, doneFrames: 180, elapsedMs: 500,
      framesPerMs: 0.68, startupCostMs: 550, hasUnstartedWork: true, encoderSaturated: true,
      isShortClip: false, isVirtualTime: false, hasPendingVtContig: true, cooldownActive: false,
      chunkRemMs: [400, 400, 1800, 1800], splittableRemMs: [1800, 1800], unstartedSegMs: [400, 400, 400, 400, 400]
    });
    assert.equal(satOpening.add, false);
    assert.equal(satOpening.stopScaling, false);

    const crHeavy = decideAdaptiveWorkerAction({
      activeWorkers: 4, maxWorkers: 6, totalFrames: 900, doneFrames: 320, elapsedMs: 950,
      framesPerMs: 0.25, startupCostMs: 550, hasUnstartedWork: true, encoderSaturated: false,
      isShortClip: false, isVirtualTime: false, hasPendingVtContig: true, cooldownActive: false,
      chunkRemMs: [80, 120, 1850, 1800], splittableRemMs: [1850, 1800], unstartedSegMs: [400, 400, 400]
    });
    assert.equal(crHeavy.add, true);
    assert.equal(crHeavy.stopScaling, false);

    const crWarmTail = decideAdaptiveWorkerAction({
      activeWorkers: 4, maxWorkers: 6, totalFrames: 900, doneFrames: 680, elapsedMs: 1400,
      framesPerMs: 0.15, startupCostMs: 0, hasUnstartedWork: true, encoderSaturated: false,
      isShortClip: false, isVirtualTime: false, hasPendingVtContig: true, cooldownActive: false,
      chunkRemMs: [1700, 1650], splittableRemMs: [1700, 1650], unstartedSegMs: []
    });
    assert.equal(crWarmTail.add, true);
    assert.equal(crWarmTail.stopScaling, false);

    const dmEnd = decideAdaptiveWorkerAction({
      activeWorkers: 4, maxWorkers: 6, totalFrames: 360, doneFrames: 260, elapsedMs: 600,
      framesPerMs: 0.45, startupCostMs: 550, hasUnstartedWork: true, encoderSaturated: false,
      isShortClip: false, isVirtualTime: false, hasPendingVtContig: true, cooldownActive: false,
      chunkRemMs: [300, 300, 300, 300], splittableRemMs: [300, 300, 300, 300], unstartedSegMs: []
    });
    assert.equal(dmEnd.add, false);
    assert.equal(dmEnd.stopScaling, true);

    const fxSmall = decideAdaptiveWorkerAction({
      activeWorkers: 4, maxWorkers: 6, totalFrames: 900, doneFrames: 120, elapsedMs: 550,
      framesPerMs: 0.30, startupCostMs: 550, hasUnstartedWork: true, encoderSaturated: false,
      isShortClip: false, isVirtualTime: false, hasPendingVtContig: true, cooldownActive: false,
      chunkRemMs: [400, 400, 400, 400], splittableRemMs: [400, 400, 400, 400], unstartedSegMs: [400, 400, 400, 400]
    });
    assert.equal(fxSmall.add, false);
    assert.equal(fxSmall.stopScaling, false);

    const shortRes = decideAdaptiveWorkerAction({
      activeWorkers: 4, maxWorkers: 6, totalFrames: 360, doneFrames: 200, elapsedMs: 900,
      framesPerMs: 0.22, startupCostMs: 550, hasUnstartedWork: true, encoderSaturated: false,
      isShortClip: true, isVirtualTime: false, hasPendingVtContig: true, cooldownActive: false
    });
    assert.equal(shortRes.add, false);
    assert.equal(shortRes.stopScaling, true);
  });
});

describe('orderPendingSegments (round 37 VT schedule order)', () => {
  const segs = [0, 1, 2].map((index) => ({
    index,
    startFrame: index * 120,
    frames: 120,
    times: [],
    outputPath: `seg-${index}.mp4`,
    ffmpegArgs: []
  }));

  it('dispatches longest-FF segments first on single-wave non-streaming VT jobs', () => {
    assert.deepEqual(
      orderPendingSegments(segs, 4, { vtSchedEnabled: true, isVirtualTime: true, isStreaming: false }).map((s) => s.index),
      [2, 1, 0]
    );
    assert.deepEqual(
      orderPendingSegments(segs, 3, { vtSchedEnabled: true, isVirtualTime: true, isStreaming: false }).map((s) => s.index),
      [2, 1, 0]
    );
  });

  it('keeps strict ascending order on multi-wave VT, non-VT, streaming, or SEEK2MP4_VT_SCHED=0', () => {
    assert.deepEqual(
      orderPendingSegments(segs, 2, { vtSchedEnabled: true, isVirtualTime: true, isStreaming: false }).map((s) => s.index),
      [0, 1, 2]
    );
    assert.deepEqual(
      orderPendingSegments(segs, 4, { vtSchedEnabled: true, isVirtualTime: false, isStreaming: false }).map((s) => s.index),
      [0, 1, 2]
    );
    assert.deepEqual(
      orderPendingSegments(segs, 4, { vtSchedEnabled: true, isVirtualTime: true, isStreaming: true }).map((s) => s.index),
      [0, 1, 2]
    );
    assert.deepEqual(
      orderPendingSegments(segs, 4, { vtSchedEnabled: false, isVirtualTime: true, isStreaming: false }).map((s) => s.index),
      [0, 1, 2]
    );
  });
});

describe('pickVtSegmentIndex (round 46 contiguous VT blocks)', () => {
  const none = new Set();
  it('fresh workers split the timeline into contiguous blocks', () => {
    // 10 segments, 4 workers arriving one by one.
    const pending = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    const take = (minIndex, cont, inProgress) => {
      const idx = pickVtSegmentIndex(pending, { continuation: cont, minIndex, inProgress });
      pending.splice(pending.indexOf(idx), 1);
      return idx;
    };
    assert.equal(take(-Infinity, null, none), 0);
    assert.equal(take(-Infinity, null, new Set([0])), 5);
    assert.equal(take(-Infinity, null, new Set([0, 5])), 3);
    assert.equal(take(-Infinity, null, new Set([0, 3, 5])), 8);
  });
  it('a worker that finished segment k continues with k+1 (zero fast-forward)', () => {
    assert.equal(pickVtSegmentIndex([1, 2, 6, 7], { continuation: 1, minIndex: 1, inProgress: new Set([5]) }), 1);
  });
  it('when the continuation is taken, splits the largest reachable run', () => {
    // Worker finished segment 4; 5 is being rendered by another worker who will continue into 6..9.
    assert.equal(pickVtSegmentIndex([6, 7, 8, 9], { continuation: null, minIndex: 5, inProgress: new Set([5]) }), 8);
  });
  it('takes a run start when nobody is about to continue into it', () => {
    assert.equal(pickVtSegmentIndex([2, 3, 9], { continuation: null, minIndex: -Infinity, inProgress: new Set([9 - 1]) }), 2);
  });
  it('returns undefined when every pending segment is behind the worker (pool reloads it)', () => {
    assert.equal(pickVtSegmentIndex([1, 2], { continuation: null, minIndex: Infinity, inProgress: none }), undefined);
  });
});

describe('planVtSlotAssignments (round 37 warm VT continuation)', () => {
  const segs3 = [
    { index: 0, startStep: 0 },
    { index: 1, startStep: 120 },
    { index: 2, startStep: 240 }
  ];

  it('continues k -> k+1 at w=4 with 3 segments so all 3 start with 0 FF and only 1 slot reloads', () => {
    const plan = planVtSlotAssignments([
      { id: 0, samePage: true, isVt: true, vtLastFrame: 359, vtStepFps: 60 },
      { id: 1, samePage: true, isVt: true, vtLastFrame: 239, vtStepFps: 60 },
      { id: 2, samePage: true, isVt: true, vtLastFrame: 119, vtStepFps: 60 },
      { id: 3, samePage: true, isVt: true, vtLastFrame: -1, vtStepFps: 0 }
    ], segs3, 60);
    assert.equal(plan.assignedSegBySlot.get(1), 2);
    assert.equal(plan.assignedSegBySlot.get(2), 1);
    assert.deepEqual([...plan.reloadSlotIds], [0]);
    assert.deepEqual(plan.unassignedSegIndices, [0]);
  });

  it('continues s2 at w=2 with 3 segments while 1 slot reloads for s0 -> s1 (0 FF total)', () => {
    const plan = planVtSlotAssignments([
      { id: 0, samePage: true, isVt: true, vtLastFrame: 359, vtStepFps: 60 },
      { id: 1, samePage: true, isVt: true, vtLastFrame: 239, vtStepFps: 60 }
    ], segs3, 60);
    assert.equal(plan.assignedSegBySlot.get(1), 2);
    assert.deepEqual([...plan.reloadSlotIds], [0]);
    assert.deepEqual(plan.unassignedSegIndices, [0, 1]);
  });

  it('preserves multi-wave balance on w=4 with 6 segments (maxPerWorker=2)', () => {
    const segs6 = [0, 1, 2, 3, 4, 5].map((index) => ({ index, startStep: index * 120 }));
    const plan = planVtSlotAssignments([
      { id: 0, samePage: true, isVt: true, vtLastFrame: 239, vtStepFps: 60 },
      { id: 1, samePage: true, isVt: true, vtLastFrame: 359, vtStepFps: 60 },
      { id: 2, samePage: true, isVt: true, vtLastFrame: 479, vtStepFps: 60 },
      { id: 3, samePage: true, isVt: true, vtLastFrame: 599, vtStepFps: 60 }
    ], segs6, 60);
    // w3->s5, w2->s4, w0->s2 (then continues seamlessly into s3), w1 reloads for s0->s1: <=2 segs/worker, 0 FF total
    assert.equal(plan.assignedSegBySlot.get(3), 5);
    assert.equal(plan.assignedSegBySlot.get(2), 4);
    assert.equal(plan.assignedSegBySlot.get(0), 2);
    assert.equal(plan.assignedSegBySlot.has(1), false);
    assert.deepEqual([...plan.reloadSlotIds], [1]);
    assert.deepEqual(plan.unassignedSegIndices, [0, 1, 3]);

    // When w0 is already past s2 (e.g. at 719), both w0 and w1 reload so s0..s3 stay balanced across 2 fresh workers
    const plan2 = planVtSlotAssignments([
      { id: 0, samePage: true, isVt: true, vtLastFrame: 719, vtStepFps: 60 },
      { id: 1, samePage: true, isVt: true, vtLastFrame: 359, vtStepFps: 60 },
      { id: 2, samePage: true, isVt: true, vtLastFrame: 479, vtStepFps: 60 },
      { id: 3, samePage: true, isVt: true, vtLastFrame: 599, vtStepFps: 60 }
    ], segs6, 60);
    assert.equal(plan2.assignedSegBySlot.get(3), 5);
    assert.equal(plan2.assignedSegBySlot.get(2), 4);
    assert.equal(plan2.assignedSegBySlot.has(1), false);
    assert.deepEqual([...plan2.reloadSlotIds].sort(), [0, 1]);
    assert.deepEqual(plan2.unassignedSegIndices, [0, 1, 2, 3]);
  });

  it('reloads stepped slots when stepFps changes', () => {
    const plan = planVtSlotAssignments([
      { id: 0, samePage: true, isVt: true, vtLastFrame: 119, vtStepFps: 60 },
      { id: 1, samePage: true, isVt: true, vtLastFrame: -1, vtStepFps: 0 }
    ], segs3, 120);
    assert.equal(plan.assignedSegBySlot.size, 0);
    assert.deepEqual([...plan.reloadSlotIds], [0]);
  });
});

describe('createRunAheadController lockstepFirstFrame (round 37 VT startup safety)', () => {
  it('holds effectiveInFlight=1 until frame 1 is acked, then opens to full maxInFlight', () => {
    const ctrl = createRunAheadController({ maxInFlight: 3, initialEpoch: 0, lockstepFirstFrame: true });
    assert.equal(ctrl.effectiveInFlight(), 1);
    assert.equal(ctrl.canPipelineRaf(), false);
    ctrl.onSent({ id: 1, idx: 0 });
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: true }), false);
    const ack1 = ctrl.onAck({ id: 1, epoch: 0 });
    assert.equal(ack1.accepted, true);
    assert.equal(ctrl.effectiveInFlight(), 3);
    assert.equal(ctrl.canPipelineRaf(), true);
    assert.equal(ctrl.canPump({ busy: false, canPaint: true, inRaf: true }), true);
  });
});

describe('round 38: duration worker cap and GPU capabilities setup cache', () => {
  it('caps one-shot default workers by clip duration (<=4s: 1, <=8s: 2, >8s: hw default) and honors opt-out', () => {
    const prevCap = process.env.SEEK2MP4_DURATION_WORKER_CAP;
    const prevNv = process.env.SEEK2MP4_NVENC_ENGINES;
    delete process.env.SEEK2MP4_DURATION_WORKER_CAP;
    delete process.env.SEEK2MP4_NVENC_ENGINES;
    try {
      const base6c = { physicalCores: 6, logicalCores: 12, vramMiB: 6144, nvencEngines: 1, encoder: 'nvenc' };
      const base16c = { physicalCores: 16, logicalCores: 32, vramMiB: 24576, nvencEngines: 2, encoder: 'nvenc' };

      // Without durationSec (createRenderer / daemon): full hardware default
      assert.equal(computeDefaultWorkers(base6c), 4);
      assert.equal(computeDefaultWorkers(base16c), 8);

      // One-shot short-clip caps
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 3 }), 1);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 4 }), 1);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 4.1 }), 2);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 6 }), 2);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 8 }), 2);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 8.1 }), 4);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 15 }), 4);
      assert.equal(computeDefaultWorkers({ ...base16c, durationSec: 3 }), 1);
      assert.equal(computeDefaultWorkers({ ...base16c, durationSec: 6 }), 2);
      assert.equal(computeDefaultWorkers({ ...base16c, durationSec: 15 }), 8);

      // The cap counts capture work, frames x subframes: a 6 s clip with --subframes 8 is 48 s of captures and keeps
      // the hardware default (RTX 5060, 0.2.2: 2 workers took 3.04 s where 0.1.1's 3 took 2.25 s). Optical flow
      // takes one capture per frame, and resolveRuntimeConfig passes it as subframes 1.
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 6, subframes: 8 }), 4);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 6, subframes: 8, segments: 3 }), 3);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 2, subframes: 8 }), 4);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 3, subframes: 2 }), 2);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 2, subframes: 2 }), 1);
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 6, subframes: 1 }), 2);

      // Env opt-out restores full hardware default for short clips
      process.env.SEEK2MP4_DURATION_WORKER_CAP = '0';
      assert.equal(computeDefaultWorkers({ ...base6c, durationSec: 3 }), 4);
      assert.equal(computeDefaultWorkers({ ...base16c, durationSec: 6 }), 8);
      delete process.env.SEEK2MP4_DURATION_WORKER_CAP;

      // Explicit SEEK2MP4_NVENC_ENGINES override is not silently reduced by short-clip cap
      process.env.SEEK2MP4_NVENC_ENGINES = '3';
      assert.equal(computeDefaultWorkers({ ...base6c, nvencEngines: 3, durationSec: 3 }), 5);
    } finally {
      if (prevCap === undefined) delete process.env.SEEK2MP4_DURATION_WORKER_CAP;
      else process.env.SEEK2MP4_DURATION_WORKER_CAP = prevCap;
      if (prevNv === undefined) delete process.env.SEEK2MP4_NVENC_ENGINES;
      else process.env.SEEK2MP4_NVENC_ENGINES = prevNv;
    }
  });

  it('reuses cached gpuCaps when setup state matches version/Electron/driver key, and falls back on mismatch or opt-out', () => {
    const rt = electronRuntimeStatus();
    const fp = getGpuFingerprint({ fresh: true });
    if (!rt.installed || !fp) return;

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-caps-cache-'));
    const statePath = path.join(tmp, 'setup-state.json');
    const prevState = process.env.SEEK2MP4_SETUP_STATE;
    const prevCache = process.env.SEEK2MP4_GPU_CAPS_CACHE;
    const prevSkip = process.env.SEEK2MP4_SKIP_SETUP_CHECK;
    const prevNv = process.env.SEEK2MP4_NVENC_ENGINES;
    delete process.env.SEEK2MP4_GPU_CAPS_CACHE;
    delete process.env.SEEK2MP4_SKIP_SETUP_CHECK;
    delete process.env.SEEK2MP4_NVENC_ENGINES;
    process.env.SEEK2MP4_SETUP_STATE = statePath;

    try {
      const liveCaps = getGpuCapabilities({ live: true });
      const realGpuNames = liveCaps.gpus.map((g) => g.name).filter(Boolean);
      const sentinelCaps = {
        ...liveCaps,
        vramMiB: 12345,
        physicalCores: 9,
        gpus: liveCaps.gpus.map((g) => ({ ...g }))
      };
      const baseState = {
        v: 1,
        packageVersion: packageVersion(),
        electronVersion: rt.version,
        gpuRenderer: 'ANGLE (test)',
        nvidiaGpus: realGpuNames,
        nvenc: liveCaps.nvencAvailable,
        nvof: liveCaps.nvofAvailable,
        ffmpeg: null,
        checkedAt: new Date().toISOString(),
        gpuKey: fp,
        gpuCaps: sentinelCaps
      };

      // 1. Matching key -> cache hit in readValidatedSetupGpuCaps, getGpuCapabilities, and checkSetup
      fs.writeFileSync(statePath, JSON.stringify(baseState));
      invalidateGpuCapsCache();
      const validated = readValidatedSetupGpuCaps();
      assert.ok(validated, 'matching setup state should return cached gpuCaps');
      assert.equal(validated.vramMiB, 12345);
      const fromGet = getGpuCapabilities();
      assert.equal(fromGet.vramMiB, 12345);
      assert.equal(fromGet.physicalCores, 9);
      assert.doesNotThrow(() => checkSetup());

      // 2. Driver / GPU key change -> cache miss, falls back to live probe
      fs.writeFileSync(statePath, JSON.stringify({ ...baseState, gpuKey: fp + '\ndrv-updated' }));
      invalidateGpuCapsCache();
      assert.equal(readValidatedSetupGpuCaps(), null);
      const fromLive = getGpuCapabilities();
      assert.equal(fromLive.vramMiB, liveCaps.vramMiB);
      assert.notEqual(fromLive.vramMiB, 12345);

      // 3. Memoization: second live-backed call is instant and honors SEEK2MP4_NVENC_ENGINES dynamically
      const t0 = performance.now();
      const memoized = getGpuCapabilities();
      assert.ok(performance.now() - t0 < 25, 'memoized getGpuCapabilities should avoid re-probing native DLLs');
      assert.equal(memoized.vramMiB, liveCaps.vramMiB);
      process.env.SEEK2MP4_NVENC_ENGINES = '4';
      assert.equal(getGpuCapabilities().nvencEngines, 4);
      delete process.env.SEEK2MP4_NVENC_ENGINES;
      assert.equal(getGpuCapabilities().nvencEngines, liveCaps.nvencEngines);

      // 4. SEEK2MP4_GPU_CAPS_CACHE=0 opt-out ignores setup cache
      fs.writeFileSync(statePath, JSON.stringify(baseState));
      invalidateGpuCapsCache();
      process.env.SEEK2MP4_GPU_CAPS_CACHE = '0';
      assert.equal(readValidatedSetupGpuCaps(), null);
      assert.equal(getGpuCapabilities().vramMiB, liveCaps.vramMiB);
    } finally {
      invalidateGpuCapsCache();
      if (prevState === undefined) delete process.env.SEEK2MP4_SETUP_STATE;
      else process.env.SEEK2MP4_SETUP_STATE = prevState;
      if (prevCache === undefined) delete process.env.SEEK2MP4_GPU_CAPS_CACHE;
      else process.env.SEEK2MP4_GPU_CAPS_CACHE = prevCache;
      if (prevSkip === undefined) delete process.env.SEEK2MP4_SKIP_SETUP_CHECK;
      else process.env.SEEK2MP4_SKIP_SETUP_CHECK = prevSkip;
      if (prevNv === undefined) delete process.env.SEEK2MP4_NVENC_ENGINES;
      else process.env.SEEK2MP4_NVENC_ENGINES = prevNv;
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  });

  it('installIdleFastPath handles toBlob fast path, delegation, edge cases, idle pump refcounting, and env opt-outs', async () => {
    const { installIdleFastPath } = require('../electron/idle-fast-path.cjs');
    const { IDLE_PUMP_PAINT_RATE } = require('../electron/paint-rate.cjs');
    assert.equal(IDLE_PUMP_PAINT_RATE, 20);

    function createMockWindow({ allowPump = true, dataUrlImpl, nativeToBlobImpl, securityError = false } = {}) {
      const ipcCalls = [];
      let rafSeq = 1;
      const pendingRafs = new Map();
      let ricSeq = 1;
      const pendingRics = new Map();

      class MockBlob {
        constructor(parts, opts = {}) {
          this.parts = parts;
          this.type = opts.type || '';
          this.size = parts.reduce((n, p) => n + p.byteLength, 0);
        }
      }

      class MockC2D {
        constructor(canvas, attrs = {}) {
          this.canvas = canvas;
          this._attrs = { alpha: attrs.alpha !== false, willReadFrequently: Boolean(attrs.willReadFrequently), colorSpace: attrs.colorSpace || 'srgb' };
        }
        getContextAttributes() { return this._attrs; }
        getImageData() {
          if (securityError) {
            const e = new Error('Tainted'); e.name = 'SecurityError'; throw e;
          }
          return { width: this.canvas.width, height: this.canvas.height, data: new Uint8ClampedArray(this.canvas.width * this.canvas.height * 4) };
        }
        putImageData() {}
      }

      class MockHTMLCanvas {
        constructor(w = 16, h = 16) {
          this.width = w;
          this.height = h;
          this.ownerDocument = { createElement: () => new MockHTMLCanvas(0, 0) };
          this._ctx = null;
        }
        getContext(type, attrs) {
          if (type === '2d') {
            if (!this._ctx) this._ctx = new MockC2D(this, attrs);
            return this._ctx;
          }
          if (type === 'webgl2') return { kind: 'webgl2' };
          return null;
        }
        transferControlToOffscreen() { return new MockOffscreenCanvas(this.width, this.height); }
        toDataURL(type = 'image/png', quality) {
          if (securityError) {
            const e = new Error('Tainted toDataURL'); e.name = 'SecurityError'; throw e;
          }
          if (dataUrlImpl) return dataUrlImpl(this, type, quality);
          const payload = Buffer.from(`mock:${type}:${quality === undefined ? 'def' : quality}`).toString('base64');
          return `data:${type};base64,${payload}`;
        }
        toBlob(cb, type, quality) {
          if (!(this instanceof MockHTMLCanvas)) throw new TypeError('Illegal invocation');
          if (typeof cb !== 'function') throw new TypeError('parameter 1 is not of type Function');
          if (securityError) {
            const e = new Error('Failed to execute toBlob: Tainted'); e.name = 'SecurityError'; throw e;
          }
          if (nativeToBlobImpl) return nativeToBlobImpl(this, cb, type, quality);
          if (this.width === 0 || this.height === 0) {
            setTimeout(() => cb(null), 0);
            return;
          }
          setTimeout(() => cb(new MockBlob([Buffer.from(`native:${type || 'image/png'}`)], { type: type || 'image/png' })), 0);
        }
      }

      class MockOffscreenCanvas {
        constructor(w = 16, h = 16) { this.width = w; this.height = h; }
        convertToBlob(opts) {
          return new Promise((resolve) => {
            setTimeout(() => resolve(new MockBlob([Buffer.from('offscreen')], { type: (opts && opts.type) || 'image/png' })), 5);
          });
        }
      }

      const win = {
        Blob: MockBlob,
        HTMLCanvasElement: MockHTMLCanvas,
        OffscreenCanvas: MockOffscreenCanvas,
        CanvasRenderingContext2D: MockC2D,
        document: { createElement: () => new MockHTMLCanvas(0, 0) },
        setTimeout,
        requestAnimationFrame: (fn) => { const id = rafSeq++; pendingRafs.set(id, fn); return id; },
        cancelAnimationFrame: (id) => { pendingRafs.delete(id); },
        requestIdleCallback: (cb) => {
          if (typeof cb !== 'function') throw new TypeError('cb must be function');
          const id = ricSeq++;
          pendingRics.set(id, cb);
          return id;
        },
        cancelIdleCallback: (id) => { pendingRics.delete(id); }
      };

      const ipcRenderer = {
        sendSync: (ch) => { ipcCalls.push(['sync', ch]); return allowPump; },
        send: (ch) => { ipcCalls.push(['async', ch]); }
      };

      return { win, ipcRenderer, ipcCalls, pendingRafs, pendingRics };
    }

    // 1. Default fast path: PNG/JPEG/WebP async delivery after microtasks, 0 IPC on fast path
    {
      const m = createMockWindow();
      const handle = installIdleFastPath(m.win, { ipcRenderer: m.ipcRenderer, toBlobFast: true, idlePump: true });
      const c = new m.win.HTMLCanvasElement(32, 32);
      c.getContext('2d');
      const order = [];
      const blob = await new Promise((resolve) => {
        c.toBlob((b) => { order.push('cb'); resolve(b); }, 'IMAGE/JPEG', 0.5);
        order.push('sync');
        queueMicrotask(() => order.push('micro'));
      });
      assert.deepEqual(order, ['sync', 'micro', 'cb'], 'toBlob callback must run asynchronously after microtasks');
      assert.equal(blob.type, 'image/jpeg');
      assert.equal(Buffer.from(blob.parts[0]).toString(), 'mock:image/jpeg:0.5');
      assert.equal(m.ipcCalls.length, 0, 'fast-path toBlob must not trigger idle-pump IPC');
      assert.equal(handle.getStats().fastToBlobCount, 1);

      // 0x0 canvas delegates directly without idle pump IPC
      const z = new m.win.HTMLCanvasElement(0, 0);
      const zBlob = await new Promise((r) => z.toBlob(r, 'image/png'));
      assert.equal(zBlob, null);
      assert.equal(m.ipcCalls.length, 0, '0x0 canvas must not trigger idle-pump IPC');

      // Invalid receiver & callback throw synchronously like native
      assert.throws(() => m.win.HTMLCanvasElement.prototype.toBlob.call({}, () => {}), TypeError);
      assert.throws(() => c.toBlob(null), TypeError);
      assert.equal(m.ipcCalls.length, 0);

      // Unknown type, { alpha: false } PNG, WebGL, and transferControlToOffscreen delegate with idle pump
      const unknownBlob = await new Promise((r) => c.toBlob(r, 'image/gif'));
      assert.ok(Buffer.from(unknownBlob.parts[0]).toString().startsWith('native:'));
      const af = new m.win.HTMLCanvasElement(16, 16);
      af.getContext('2d', { alpha: false });
      const afPng = await new Promise((r) => af.toBlob(r, 'image/png'));
      assert.ok(Buffer.from(afPng.parts[0]).toString().startsWith('native:'));
      const afJpg = await new Promise((r) => af.toBlob(r, 'image/jpeg', 0.8));
      assert.equal(Buffer.from(afJpg.parts[0]).toString(), 'mock:image/jpeg:0.8');
      const glc = new m.win.HTMLCanvasElement(16, 16);
      glc.getContext('webgl2');
      const glBlob = await new Promise((r) => glc.toBlob(r, 'image/png'));
      assert.ok(Buffer.from(glBlob.parts[0]).toString().startsWith('native:'));
      const tc = new m.win.HTMLCanvasElement(16, 16);
      tc.transferControlToOffscreen();
      const tcBlob = await new Promise((r) => tc.toBlob(r, 'image/png'));
      assert.ok(Buffer.from(tcBlob.parts[0]).toString().startsWith('native:'));
      assert.equal(handle.getStats().delegatedToBlobCount, 4);
      assert.equal(handle.getStats().pendingIdle, 0);
    }

    // 2. Tainted canvas throws native SecurityError synchronously with 0 IPC
    {
      const m = createMockWindow({ securityError: true });
      installIdleFastPath(m.win, { ipcRenderer: m.ipcRenderer, toBlobFast: true, idlePump: true });
      const c = new m.win.HTMLCanvasElement(16, 16);
      c.getContext('2d');
      assert.throws(() => c.toBlob(() => {}), (err) => err && err.name === 'SecurityError' && /toBlob/.test(err.message));
      assert.equal(m.ipcCalls.length, 0, 'tainted canvas must not trigger idle-pump IPC');
    }

    // 3. Idle pump refcounting across requestIdleCallback, cancelIdleCallback, convertToBlob, and stopPump
    {
      const m = createMockWindow();
      const handle = installIdleFastPath(m.win, { ipcRenderer: m.ipcRenderer, toBlobFast: true, idlePump: true });
      const id1 = m.win.requestIdleCallback(() => {});
      const id2 = m.win.requestIdleCallback(() => {});
      const off = new m.win.OffscreenCanvas(16, 16);
      const p = off.convertToBlob({ type: 'image/png' });
      assert.deepEqual(m.ipcCalls, [['sync', 'seek2mp4-idle-pump-start']], 'concurrent idle work sends start once');
      assert.equal(m.pendingRafs.size, 1, 'native rAF pump started while idle work pending');
      m.win.cancelIdleCallback(id1);
      assert.equal(handle.getStats().pendingIdle, 2);
      // Fire id2
      m.pendingRics.get(id2)({ timeRemaining: () => 45, didTimeout: false });
      assert.equal(handle.getStats().pendingIdle, 1);
      await p;
      assert.equal(handle.getStats().pendingIdle, 0);
      assert.deepEqual(m.ipcCalls, [['sync', 'seek2mp4-idle-pump-start'], ['async', 'seek2mp4-idle-pump-stop']]);
      assert.equal(m.pendingRafs.size, 0, 'native rAF pump stopped when pendingIdle reaches 0');

      // stopPump prevents any restart during capture
      handle.stopPump();
      const id3 = m.win.requestIdleCallback(() => {});
      assert.equal(m.ipcCalls.length, 2, 'idle pump must not restart after stopPump()');
      m.win.cancelIdleCallback(id3);
    }

    // 4. Opt-out flags: toBlobFast=false delegates to native + idle pump; idlePump=false skips IPC; all false = untouched
    {
      const m1 = createMockWindow();
      const origToBlob = m1.win.HTMLCanvasElement.prototype.toBlob;
      const origRic = m1.win.requestIdleCallback;
      installIdleFastPath(m1.win, { ipcRenderer: m1.ipcRenderer, toBlobFast: false, idlePump: false, ricCapture: false });
      assert.equal(m1.win.HTMLCanvasElement.prototype.toBlob, origToBlob);
      assert.equal(m1.win.requestIdleCallback, origRic);

      const m2 = createMockWindow();
      const h2 = installIdleFastPath(m2.win, { ipcRenderer: m2.ipcRenderer, toBlobFast: false, idlePump: true, ricCapture: false });
      const c2 = new m2.win.HTMLCanvasElement(16, 16);
      const b2 = await new Promise((r) => c2.toBlob(r, 'image/png'));
      assert.ok(Buffer.from(b2.parts[0]).toString().startsWith('native:'));
      assert.equal(h2.getStats().fastToBlobCount, 0);
      assert.equal(h2.getStats().delegatedToBlobCount, 1);
      assert.deepEqual(m2.ipcCalls, [['sync', 'seek2mp4-idle-pump-start'], ['async', 'seek2mp4-idle-pump-stop']]);
    }

    // 5. Capture-mode requestIdleCallback delivers deterministic macrotask & respects cancelIdleCallback + ricCapture=false
    {
      const m = createMockWindow();
      const h = installIdleFastPath(m.win, { ipcRenderer: m.ipcRenderer, toBlobFast: false, idlePump: true, ricCapture: true });
      h.stopPump();
      let fired = null;
      let cancelledFired = false;
      const id1 = m.win.requestIdleCallback((dl) => {
        fired = { didTimeout: dl.didTimeout, rem: dl.timeRemaining() };
      });
      const id2 = m.win.requestIdleCallback(() => { cancelledFired = true; });
      m.win.cancelIdleCallback(id2);
      assert.ok(id1 > 0 && id2 > 0);
      assert.equal(m.pendingRics.size, 0, 'capture rIC must not delegate to native origRIC');
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(fired, { didTimeout: false, rem: 16 });
      assert.equal(cancelledFired, false);
      assert.equal(h.getStats().captureRicCount, 2);

      // ricCapture=false keeps native delegation after stopPump
      const mOff = createMockWindow();
      const hOff = installIdleFastPath(mOff.win, { ipcRenderer: mOff.ipcRenderer, toBlobFast: false, idlePump: true, ricCapture: false });
      hOff.stopPump();
      const id3 = mOff.win.requestIdleCallback(() => {});
      assert.equal(mOff.pendingRics.has(id3), true, 'ricCapture=false must delegate to native origRIC');
      mOff.win.cancelIdleCallback(id3);
    }
  });
});

describe('virtual-time round 41: ScrollTimeline skip, SMIL sync, observer tracking', () => {
  it('skips non-document.timeline animations, syncs outer+nested SMIL SVG roots, and counts IO/RO', async () => {
    const docTimeline = {};
    const scrollTimeline = {};
    const docAnim = { timeline: docTimeline, playState: 'running', playbackRate: 2, currentTime: 0, pause() { this.playState = 'paused'; } };
    const scrollAnim = {
      timeline: scrollTimeline,
      playState: 'running',
      playbackRate: 1,
      pausedCalled: false,
      pause() { this.pausedCalled = true; this.playState = 'paused'; },
      set currentTime(_) { throw new TypeError('ScrollTimeline expects CSSNumericValue'); }
    };
    const outerSvg = { ownerSVGElement: null, paused: false, time: -1, pauseAnimations() { this.paused = true; }, animationsPaused() { return this.paused; }, setCurrentTime(t) { this.time = t; } };
    const innerSvg = { ownerSVGElement: outerSvg, paused: false, time: -1, pauseAnimations() { this.paused = true; }, animationsPaused() { return this.paused; }, setCurrentTime(t) { this.time = t; } };
    const smilEl = { ownerSVGElement: innerSvg };

    class FakeIO { constructor(cb) { this.cb = cb; } }
    class FakeRO { constructor(cb) { this.cb = cb; } }

    const fakeWin = {
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      setTimeout: (fn) => { return 1; },
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      performance: { now: () => 0 },
      Date,
      Math,
      MessageChannel: class FakeMC { constructor() { this.port1 = { onmessage: null }; this.port2 = { postMessage: () => { setTimeout(() => { if (this.port1.onmessage) this.port1.onmessage(); }, 0); } }; } },
      Document: { prototype: {} },
      Element: { prototype: {} },
      Animation: { prototype: {} },
      IntersectionObserver: FakeIO,
      ResizeObserver: FakeRO,
      addEventListener: () => {},
      removeEventListener: () => {},
      document: {
        timeline: docTimeline,
        documentElement: { offsetHeight: 0 },
        getAnimations: () => [docAnim, scrollAnim],
        getElementsByTagNameNS: (_ns, tag) => (tag === 'animate' ? [smilEl] : [])
      }
    };

    const vt = installVirtualTime(fakeWin);
    const io = new fakeWin.IntersectionObserver(() => {});
    const ro = new fakeWin.ResizeObserver(() => {});
    assert.ok(io instanceof FakeIO);
    assert.ok(ro instanceof FakeRO);
    assert.equal(vt.getMetrics().intersectionObserverCalls, 1);
    assert.equal(vt.getMetrics().resizeObserverCalls, 1);

    // Step frame 0 and frame 30 (0.5 s at 60 fps)
    await vt.seekTo(0, 60, 1);
    await vt.seekTo(0.5, 60, 1);
    assert.equal(scrollAnim.pausedCalled, false, 'ScrollTimeline animation must not be paused');
    assert.equal(docAnim.playState, 'paused');
    assert.equal(docAnim.currentTime, 1000, 'playbackRate=2 at 0.5s must be 1000ms');
    assert.equal(outerSvg.paused, true);
    assert.equal(innerSvg.paused, true);
    assert.ok(Math.abs(outerSvg.time - 0.5) < 1e-6);
    assert.ok(Math.abs(innerSvg.time - 0.5) < 1e-6);

    vt.disarm();
    assert.equal(fakeWin.IntersectionObserver, FakeIO);
    assert.equal(fakeWin.ResizeObserver, FakeRO);
  });
});

describe('video source redirect (round 42)', () => {
  const { installVideoSourceRedirect, isVideoSourceRedirectEnabled, getWindowState } = require('../electron/video-source-redirect.cjs');

  it('redirects Canvas2D, OffscreenCanvas2D, WebGL1/2, WebGPU, and createImageBitmap with clone/close lifetime', async () => {
    class FakeVideo { constructor() { this.nodeType = 1; this.tagName = 'VIDEO'; this._src = ''; } }
    class FakeC2D {}
    class FakeOffC2D {}
    class FakeGL1 {}
    class FakeGL2 {}
    class FakeGPUQueue {}
    class FakeGPUDevice {}
    class FakeDoc {}
    class FakeMedia {}

    const calls = [];
    FakeC2D.prototype.drawImage = function (...a) { calls.push(['c2d.drawImage', a[0], a.length]); return 'ok-draw'; };
    FakeC2D.prototype.createPattern = function (src, rep) { calls.push(['c2d.createPattern', src, rep]); return 'ok-pat'; };
    FakeOffC2D.prototype.drawImage = function (...a) { calls.push(['off.drawImage', a[0]]); };
    FakeOffC2D.prototype.createPattern = function (src, rep) { calls.push(['off.createPattern', src, rep]); };
    FakeGL1.prototype.texImage2D = function (...a) { calls.push(['gl1.texImage2D', a[a.length - 1], a.length]); };
    FakeGL1.prototype.texSubImage2D = function (...a) { calls.push(['gl1.texSubImage2D', a[a.length - 1], a.length]); };
    FakeGL2.prototype.texImage2D = function (...a) { calls.push(['gl2.texImage2D', a[a.length - 1], a.length]); };
    FakeGL2.prototype.texSubImage2D = function (...a) { calls.push(['gl2.texSubImage2D', a[a.length - 1], a.length]); };
    FakeGL2.prototype.texImage3D = function (...a) { calls.push(['gl2.texImage3D', a[a.length - 1], a.length]); };
    FakeGL2.prototype.texSubImage3D = function (...a) { calls.push(['gl2.texSubImage3D', a[a.length - 1], a.length]); };
    FakeGPUQueue.prototype.copyExternalImageToTexture = function (src, dst, sz) { calls.push(['gpu.copy', src.source, dst, sz]); };
    FakeGPUDevice.prototype.importExternalTexture = function (desc) { calls.push(['gpu.import', desc.source]); return 'ext-tex'; };
    FakeDoc.prototype.createElement = function (tag) { return tag.toLowerCase() === 'video' ? new FakeVideo() : { tagName: tag.toUpperCase() }; };
    FakeDoc.prototype.createElementNS = function (_ns, tag) { return tag.toLowerCase() === 'video' ? new FakeVideo() : { tagName: tag.toUpperCase() }; };
    FakeMedia.prototype.play = function () { return Promise.resolve(); };
    FakeMedia.prototype.load = function () {};
    Object.defineProperty(FakeMedia.prototype, 'src', {
      configurable: true,
      get() { return this._src; },
      set(v) { this._src = v; }
    });
    Object.setPrototypeOf(FakeVideo.prototype, FakeMedia.prototype);

    let failNextBitmap = false;
    const fakeWin = {
      HTMLVideoElement: FakeVideo,
      HTMLMediaElement: FakeMedia,
      Document: FakeDoc,
      CanvasRenderingContext2D: FakeC2D,
      OffscreenCanvasRenderingContext2D: FakeOffC2D,
      WebGLRenderingContext: FakeGL1,
      WebGL2RenderingContext: FakeGL2,
      GPUQueue: FakeGPUQueue,
      GPUDevice: FakeGPUDevice,
      document: Object.assign(new FakeDoc(), { querySelector: () => null }),
      createImageBitmap: (src) => {
        calls.push(['cib', src]);
        if (failNextBitmap) return Promise.reject(new Error('boom'));
        return Promise.resolve({ bmpFrom: src });
      }
    };

    const st = installVideoSourceRedirect(fakeWin);
    assert.ok(st);
    assert.equal(getWindowState(fakeWin), st);
    assert.equal(st.managedCount, 0);

    // Track JS-created video without attaching to DOM
    const v1 = fakeWin.document.createElement('video');
    const div = fakeWin.document.createElement('div');
    assert.ok(div);
    v1.src = 'file:///clip.mp4';
    assert.equal(st.getTrackedVideos().length, 1);
    assert.equal(st.getTrackedVideos()[0], v1);

    let clonesClosed = 0;
    const makeFrame = (id) => ({
      id,
      codedWidth: 640,
      closed: false,
      clone() {
        const c = { id: `${id}-clone`, codedWidth: 640, closed: false, close() { this.closed = true; clonesClosed++; } };
        return c;
      },
      close() { this.closed = true; }
    });

    let activeFrame = makeFrame('f1');
    st.registerVideoSource(v1, () => activeFrame);
    assert.equal(st.managedCount, 1);

    // Canvas 2D + OffscreenCanvas 2D
    const c2d = new FakeC2D();
    const off = new FakeOffC2D();
    assert.equal(c2d.drawImage(v1, 0, 0, 640, 360), 'ok-draw');
    assert.equal(c2d.createPattern(v1, 'no-repeat'), 'ok-pat');
    off.drawImage(v1, 0, 0);
    off.createPattern(v1, 'repeat');

    // WebGL 1 & 2 overloads
    const gl1 = new FakeGL1();
    const gl2 = new FakeGL2();
    gl1.texImage2D(1, 0, 2, 3, 4, v1);
    gl1.texSubImage2D(1, 0, 0, 0, 3, 4, v1);
    gl2.texImage2D(1, 0, 2, 640, 360, 0, 3, 4, v1);
    gl2.texSubImage2D(1, 0, 0, 0, 640, 360, 3, 4, v1);
    gl2.texImage3D(1, 0, 2, 640, 360, 1, 0, 3, 4, v1);
    gl2.texSubImage3D(1, 0, 0, 0, 0, 640, 360, 1, 3, 4, v1);

    // WebGPU
    const q = new FakeGPUQueue();
    const d = new FakeGPUDevice();
    const srcDesc = { source: v1, flipY: true };
    q.copyExternalImageToTexture(srcDesc, { texture: 't' }, [640, 360]);
    assert.equal(srcDesc.source, v1, 'must not mutate caller descriptor');
    assert.equal(d.importExternalTexture({ source: v1 }), 'ext-tex');

    // createImageBitmap resolve + reject both close cloned VideoFrame
    const bmp = await fakeWin.createImageBitmap(v1);
    assert.equal(bmp.bmpFrom.id, 'f1-clone');
    assert.equal(clonesClosed, 1);
    assert.equal(activeFrame.closed, false);

    failNextBitmap = true;
    await assert.rejects(() => fakeWin.createImageBitmap(v1), /boom/);
    assert.equal(clonesClosed, 2);

    // Verify all calls received activeFrame (or its clone for cib)
    assert.equal(calls.find((c) => c[0] === 'c2d.drawImage')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'c2d.createPattern')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'off.drawImage')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'off.createPattern')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'gl1.texImage2D')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'gl1.texSubImage2D')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'gl2.texImage2D')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'gl2.texSubImage2D')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'gl2.texImage3D')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'gl2.texSubImage3D')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'gpu.copy')[1], activeFrame);
    assert.equal(calls.find((c) => c[0] === 'gpu.import')[1], activeFrame);

    // Closed VideoFrame falls back to original source; unregister resets managedCount
    activeFrame = { codedWidth: 0 };
    c2d.drawImage(v1, 0, 0);
    assert.equal(calls[calls.length - 1][1], v1);
    st.unregisterVideoSource(v1);
    assert.equal(st.managedCount, 0);
  });

  it('tells when a <video> gets another file, and remembers where the page sent it', () => {
    class FakeMedia { load() {} }
    for (const name of ['src', 'currentTime']) {
      Object.defineProperty(FakeMedia.prototype, name, { configurable: true, get() { return this[`_${name}`]; }, set(v) { this[`_${name}`] = v; } });
    }
    class FakeVideo extends FakeMedia { constructor() { super(); this.nodeType = 1; this.tagName = 'VIDEO'; } }
    const st = installVideoSourceRedirect({ HTMLVideoElement: FakeVideo, HTMLMediaElement: FakeMedia, document: {} });
    const told = [];
    st.onSourceChange = (v) => told.push(v.src);
    const v = new FakeVideo();
    v.src = 'a.mp4';
    v.currentTime = 2;
    assert.equal(v.currentTime, 2);
    assert.equal(st.askedTimes.get(v), 2);
    v.src = 'b.mp4';
    assert.deepEqual(told, ['a.mp4', 'b.mp4'], 'told after the change');
    assert.equal(st.askedTimes.has(v), false, 'a time in the file before says nothing about this one');
    const audio = new FakeMedia();
    audio.currentTime = 3;
    assert.equal(st.askedTimes.has(audio), false);
  });

  it('respects SEEK2MP4_VIDEO_SOURCE_REDIRECT=0 opt-out without patching prototypes', () => {
    const prev = process.env.SEEK2MP4_VIDEO_SOURCE_REDIRECT;
    try {
      process.env.SEEK2MP4_VIDEO_SOURCE_REDIRECT = '0';
      assert.equal(isVideoSourceRedirectEnabled(), false);
      const origDraw = () => {};
      const fakeWin = { CanvasRenderingContext2D: { prototype: { drawImage: origDraw } } };
      assert.equal(installVideoSourceRedirect(fakeWin), null);
      assert.equal(fakeWin.CanvasRenderingContext2D.prototype.drawImage, origDraw);
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_VIDEO_SOURCE_REDIRECT;
      else process.env.SEEK2MP4_VIDEO_SOURCE_REDIRECT = prev;
    }
  });
});

describe('round 44: net-idle, awaitReady clock pin, virtual <audio>, AudioContext metrics, and audio transcode/warnings', () => {
  function makeMockVtWindow() {
    const listeners = new Map();
    const dispatched = [];
    class FakeEvent { constructor(type) { this.type = type; } }
    class FakeMediaElement {
      constructor(tag) {
        this.tagName = tag;
        this._ct = 0;
        this._paused = true;
        this._ended = false;
        this._rate = 1;
        this._dur = 2.0;
        this.loop = false;
      }
      play() { this._paused = false; return Promise.resolve(); }
      pause() { this._paused = true; }
      load() {}
      get currentTime() { return this._ct; }
      set currentTime(v) { this._ct = v; }
      get paused() { return this._paused; }
      get ended() { return this._ended; }
      get duration() { return this._dur; }
      get playbackRate() { return this._rate; }
      set playbackRate(v) { this._rate = v; }
      dispatchEvent(ev) { dispatched.push([this.tagName, ev.type]); return true; }
    }
    class FakeAudioElement extends FakeMediaElement { constructor() { super('AUDIO'); } }
    class FakeBaseAudioContext {
      constructor() { this._ct = 42.5; }
      get currentTime() { return this._ct; }
      createAnalyser() { return {}; }
    }
    class FakeAudioContext extends FakeBaseAudioContext {}
    class FakeOfflineAudioContext extends FakeBaseAudioContext {}
    class FakeXHR {
      constructor() { this._ls = {}; this.readyState = 0; }
      open() {}
      send() { this._sent = true; }
      addEventListener(k, fn) { (this._ls[k] || (this._ls[k] = [])).push(fn); }
      getResponseHeader() { return 'application/json'; }
      _finish() { for (const fn of (this._ls.loadend || [])) fn(); }
    }
    const rafNativeCalls = [];
    const win = {
      requestAnimationFrame: (cb) => { rafNativeCalls.push(cb); return rafNativeCalls.length; },
      cancelAnimationFrame: () => {},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      MessageChannel: class { constructor() { this.port1 = { onmessage: null }; this.port2 = { postMessage: () => setImmediate(() => this.port1.onmessage && this.port1.onmessage()) }; } },
      performance: { now: () => performance.now() },
      Date,
      Math: Object.create(Math),
      Document: { prototype: {} },
      document: { documentElement: { offsetHeight: 0 }, getAnimations: () => [], querySelectorAll: () => [] },
      Element: { prototype: { animate: () => ({ playState: 'running', pause() {}, finish() {}, currentTime: 0, timeline: null }) } },
      Event: FakeEvent,
      HTMLMediaElement: FakeMediaElement,
      HTMLAudioElement: FakeAudioElement,
      BaseAudioContext: FakeBaseAudioContext,
      AudioContext: FakeAudioContext,
      OfflineAudioContext: FakeOfflineAudioContext,
      XMLHttpRequest: FakeXHR,
      fetch: () => Promise.resolve({ headers: { get: () => 'application/json' } }),
      addEventListener: (k, fn) => listeners.set(k, fn),
      removeEventListener: (k) => listeners.delete(k)
    };
    return { win, rafNativeCalls, dispatched, FakeAudioElement, FakeAudioContext, FakeOfflineAudioContext, FakeXHR };
  }

  it('awaitNetIdle returns immediately when 0 requests, waits for in-flight fetch/XHR, ignores SSE, and honors SEEK2MP4_NET_IDLE=0', async () => {
    const m = makeMockVtWindow();
    let resolveFetch;
    m.win.fetch = () => new Promise((r) => { resolveFetch = r; });
    const vt = installVirtualTime(m.win);

    // 0 initial requests -> 0 ms immediate return
    const r0 = await vt.awaitNetIdle({ quietMs: 40, capMs: 500 });
    assert.equal(r0.requests, 0);
    assert.equal(r0.waitedMs, 0);

    // Start a fetch + XHR -> awaitNetIdle waits until both settle + quiet window
    const pFetch = m.win.fetch('/api/data');
    const xhr = new m.win.XMLHttpRequest();
    xhr.open('GET', '/api/xhr', true);
    xhr.send();

    let settled = false;
    const waitP = vt.awaitNetIdle({ quietMs: 30, capMs: 1000 }).then((r) => { settled = true; return r; });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(settled, false, 'must still be waiting while fetch and XHR are in-flight');
    resolveFetch({ headers: { get: () => 'application/json' } });
    await pFetch;
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(settled, false, 'must still wait for XHR');
    xhr._finish();
    const r1 = await waitP;
    assert.equal(r1.timedOut, false);
    assert.equal(r1.requests, 2);

    // Opt-out SEEK2MP4_NET_IDLE=0
    const prev = process.env.SEEK2MP4_NET_IDLE;
    try {
      process.env.SEEK2MP4_NET_IDLE = '0';
      const m2 = makeMockVtWindow();
      m2.win.fetch = () => new Promise(() => {});
      const vt2 = installVirtualTime(m2.win);
      m2.win.fetch('/hang');
      const rOff = await vt2.awaitNetIdle({ quietMs: 50, capMs: 500 });
      assert.equal(rOff.requests, 0);
      assert.equal(rOff.waitedMs, 0);
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_NET_IDLE;
      else process.env.SEEK2MP4_NET_IDLE = prev;
    }
  });

  it('awaitReady pins performance.now/Date at 0 without flushing rAF to native, and enforces timeoutMs', async () => {
    const m = makeMockVtWindow();
    const vt = installVirtualTime(m.win);
    let rafTicks = 0;
    m.win.requestAnimationFrame(() => { rafTicks++; });
    let nowDuringReady = -1;
    const readyP = new Promise((r) => m.win.setTimeout(() => {
      nowDuringReady = m.win.performance.now();
      r();
    }, 30));
    await vt.awaitReady(readyP, 1000);
    assert.equal(nowDuringReady, 0, 'performance.now() must stay pinned at 0 during awaitReady');
    assert.equal(m.rafNativeCalls.length, 0, 'rafQueue must NOT flush to native rAF during awaitReady');
    assert.equal(rafTicks, 0);

    // Timeout enforcement
    await assert.rejects(() => vt.awaitReady(new Promise(() => {}), 50), /window\.ready timed out after 50 ms/);
  });

  it('virtualizes HTMLAudioElement & AudioContext.currentTime (not OfflineAudioContext), tracks metrics, and honors SEEK2MP4_VIRTUAL_AUDIO=0', async () => {
    const m = makeMockVtWindow();
    const vt = installVirtualTime(m.win);
    const aud = new m.FakeAudioElement();
    assert.equal(aud.paused, true);
    assert.equal(aud.currentTime, 0);
    await aud.play();
    assert.equal(aud.paused, false);

    const ac = new m.win.AudioContext();
    ac.createAnalyser();
    const oac = new m.win.OfflineAudioContext();
    assert.equal(ac.currentTime, 0);
    assert.equal(oac.currentTime, 42.5, 'OfflineAudioContext.currentTime must remain native');

    await vt.seekTo(1.0, 60, 1);
    assert.ok(Math.abs(aud.currentTime - 1.0) < 1e-3);
    assert.ok(Math.abs(ac.currentTime - 1.0) < 1e-3);
    assert.ok(m.dispatched.some((d) => d[0] === 'AUDIO' && d[1] === 'timeupdate'));

    aud.pause();
    assert.equal(aud.paused, true);
    await vt.seekTo(1.5, 60, 1);
    assert.ok(Math.abs(aud.currentTime - 1.0) < 1e-3, 'paused audio must not advance');

    await aud.play();
    await vt.seekTo(2.6, 60, 1);
    assert.equal(aud.ended, true);
    assert.equal(aud.currentTime, 2.0);
    assert.ok(m.dispatched.some((d) => d[0] === 'AUDIO' && d[1] === 'ended'));

    const met = vt.getMetrics();
    assert.equal(met.audioContextCalls, 1);
    assert.equal(met.analyserNodeCalls, 1);

    // Opt-out SEEK2MP4_VIRTUAL_AUDIO=0
    const prev = process.env.SEEK2MP4_VIRTUAL_AUDIO;
    try {
      process.env.SEEK2MP4_VIRTUAL_AUDIO = '0';
      const m2 = makeMockVtWindow();
      installVirtualTime(m2.win);
      const ac2 = new m2.win.AudioContext();
      assert.equal(ac2.currentTime, 42.5, 'SEEK2MP4_VIRTUAL_AUDIO=0 must leave AudioContext.currentTime native');
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_VIRTUAL_AUDIO;
      else process.env.SEEK2MP4_VIRTUAL_AUDIO = prev;
    }
  });

  it('resolveAudioTrackForEntry transcodes .mp3/.wav/.ogg via ffmpeg, errors clearly without ffmpeg, and warns on --audio auto unsupported/JS audio', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-r44-aud-'));
    try {
      const wav = path.join(dir, 'tone.wav');
      const mp3 = path.join(dir, 'tone.mp3');
      const ogg = path.join(dir, 'tone.ogg');
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', wav], { windowsHide: true });
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', wav, '-c:a', 'libmp3lame', mp3], { windowsHide: true });
      // Homebrew's ffmpeg has no libvorbis; ffmpeg's own Vorbis encoder (stereo only, experimental) makes the same kind of file.
      try {
        execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', wav, '-c:a', 'libvorbis', ogg], { windowsHide: true, stdio: 'pipe' });
      } catch {
        execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', wav, '-ac', '2', '-c:a', 'vorbis', '-strict', '-2', ogg], { windowsHide: true });
      }

      for (const f of [mp3, wav, ogg]) {
        const track = resolveAudioTrackForEntry(f, f, 1);
        assert.ok(track && track.codec === 'mp4a' && track.sampleSizes.length > 0, `expected AAC track for ${path.basename(f)}`);
      }

      // Without ffmpeg -> clear error
      assert.throws(
        () => resolveAudioTrackForEntry(mp3, mp3, 1, undefined, { ffmpegPath: path.join(dir, 'missing-ffmpeg.exe') }),
        /ffmpeg was not found/i
      );

      // --audio auto on Howler-only HTML -> warns instead of silently returning null
      const howlHtml = path.join(dir, 'howl.html');
      fs.writeFileSync(howlHtml, '<!doctype html><html><body><script>new Howl({ src: ["tone.mp3"] });</script></body></html>');
      const warns = [];
      const resHowl = resolveAudioTrackForEntry('auto', howlHtml, 1, undefined, { warnings: warns });
      assert.equal(resHowl, null);
      assert.ok(warns.some((w) => /Howler|JavaScript/i.test(w)), `expected Howler warning, got: ${JSON.stringify(warns)}`);

      // --audio auto on <audio src="tone.mp3"> without ffmpeg -> warns instead of silently returning null
      const mp3Html = path.join(dir, 'mp3.html');
      fs.writeFileSync(mp3Html, '<!doctype html><html><body><audio src="tone.mp3"></audio></body></html>');
      const warns2 = [];
      const resMp3NoFf = resolveAudioTrackForEntry('auto', mp3Html, 1, undefined, { ffmpegPath: path.join(dir, 'missing-ffmpeg.exe'), warnings: warns2 });
      assert.equal(resMp3NoFf, null);
      assert.ok(warns2.some((w) => /tone\.mp3/.test(w) && /ffmpeg/i.test(w)), `expected mp3 ffmpeg warning, got: ${JSON.stringify(warns2)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stillVirtualTimeError (a virtual-time render whose frames are all one image fails)', async () => {
  const { stillVirtualTimeError } = await import('../dist/pool.js');
  const seg = (crc, frames = 30, seekDriver = 'virtual-time') => ({ still: { frames, crc }, seekDriver });

  it('fails when every frame of every segment has the same CRC', () => {
    const err = stillVirtualTimeError([seg(7), seg(7)], 'auto');
    assert.ok(err);
    assert.equal(err.code, 'STATIC_OUTPUT');
    assert.match(err.message, /all 60 frames are identical/);
    assert.match(err.message, /--allow-static/);
    assert.match(err.message, /window\.seek\(t\)/);
  });
  it('passes when any segment changes, or two still segments differ', () => {
    assert.equal(stillVirtualTimeError([seg(7), seg(null)], 'auto'), null);
    assert.equal(stillVirtualTimeError([seg(7), seg(8)], 'auto'), null);
  });
  it('--allow-static accepts a still output', () => {
    assert.equal(stillVirtualTimeError([seg(7), seg(7)], 'auto:{"allowStatic":true}'), null);
  });
  it('judges only virtual time, and skips unknown (direct NVENC) or missing segments', () => {
    assert.equal(stillVirtualTimeError([seg(7, 30, 'window.seek'), seg(7, 30, 'window.seek')], 'auto'), null);
    assert.equal(stillVirtualTimeError([seg(7), { still: null, seekDriver: 'virtual-time' }], 'auto'), null);
    assert.equal(stillVirtualTimeError([seg(7), undefined], 'auto'), null);
  });
  it('a one-frame render is not judged', () => {
    assert.equal(stillVirtualTimeError([seg(7, 1)], 'auto'), null);
  });
});

describe('applyEntryQuery (--query)', () => {
  it('adds the query to a file URL, accepts a leading "?" and replaces keys already in the URL', () => {
    assert.equal(applyEntryQuery('file:///tmp/a.html', 'render=1'), 'file:///tmp/a.html?render=1');
    assert.equal(applyEntryQuery('file:///tmp/a.html', '?render=1&t=0'), 'file:///tmp/a.html?render=1&t=0');
    assert.equal(applyEntryQuery('http://127.0.0.1:8080/p?render=0&x=1', 'render=1'), 'http://127.0.0.1:8080/p?render=1&x=1');
    assert.equal(applyEntryQuery('http://127.0.0.1:8080/p#h', 'a=b c'), 'http://127.0.0.1:8080/p?a=b+c#h');
  });
  it('leaves the URL alone without a query', () => {
    assert.equal(applyEntryQuery('file:///tmp/a%20b.html', undefined), 'file:///tmp/a%20b.html');
    assert.equal(applyEntryQuery('file:///tmp/a%20b.html', ''), 'file:///tmp/a%20b.html');
  });
});

describe('seek2mp4 skill', () => {
  const cliJs = path.resolve('dist', 'cli.js');
  const skillMd = fs.readFileSync(path.resolve('skills', 'seek2mp4', 'SKILL.md'), 'utf8');
  const run = (args, cwd, env = {}) => spawnSync(process.execPath, [cliJs, 'skill', ...args],
    { cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000 });
  const listAll = (dir) => (fs.readdirSync(dir, { recursive: true })).sort();

  it('prints SKILL.md to stdout and writes nothing, not even into the working folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-skill-'));
    try {
      const home = path.join(dir, 'home');
      fs.mkdirSync(home);
      const r = run([], dir, { HOME: home, USERPROFILE: home });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, skillMd);
      assert.deepEqual(listAll(dir), ['home'], 'skill without --install must not write files');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--install lists the files before copying them; no lock file, no npx, nothing in the working folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-skill-'));
    try {
      const home = path.join(dir, 'home');
      const cwd = path.join(dir, 'repo');
      fs.mkdirSync(home);
      fs.mkdirSync(cwd);
      const r = run(['--install'], cwd, { HOME: home, USERPROFILE: home });
      assert.equal(r.status, 0, r.stderr);
      const dest = path.join(home, '.claude', 'skills', 'seek2mp4', 'SKILL.md');
      assert.ok(r.stdout.indexOf(`create  ${dest}`) >= 0 && r.stdout.indexOf(`create  ${dest}`) < r.stdout.indexOf('Done.'), r.stdout);
      assert.doesNotMatch(r.stdout + r.stderr, /npx|skills add/);
      assert.equal(fs.readFileSync(dest, 'utf8'), skillMd);
      assert.deepEqual(listAll(cwd), [], 'the working folder must stay untouched');
      assert.deepEqual(listAll(home).filter((f) => /lock/i.test(f)), []);

      const custom = path.join(dir, 'proj', '.claude', 'skills');
      const r2 = run(['--install', '--dir', custom], cwd);
      assert.equal(r2.status, 0, r2.stderr);
      assert.equal(fs.readFileSync(path.join(custom, 'seek2mp4', 'SKILL.md'), 'utf8'), skillMd);
      const r3 = run(['--install', '--dir', custom], cwd);
      assert.match(r3.stdout, /replace /);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects the old skills CLI options instead of passing them to npx', () => {
    const r = run(['-a', 'claude-code', '-y'], os.tmpdir());
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /unknown skill option "-a"/);
    const r2 = run(['--dir', 'x'], os.tmpdir());
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /--dir only goes with --install/);
  });
});

describe('page-prep: which controls count as a play button', () => {
  const { isPlayLabel } = createRequire(import.meta.url)('../electron/page-prep.cjs');
  it('accepts a play glyph or a bare "play" word, in English or Vietnamese', () => {
    for (const label of ['▶ Phát', '▶', '► Play', '⏵', 'Play', 'play video', 'Start', 'Bắt đầu', '  ▶  Play  ']) {
      assert.equal(isPlayLabel(label), true, label);
    }
  });
  it('rejects pause, replay, record, export and anything else', () => {
    for (const label of ['⏸ Tạm dừng', 'Play/Pause', '↺ Xem lại', 'Replay', '▶ Phát lại', '⏺ Xuất video (.webm)',
      '▶ Export', '🔊 Âm thanh: Bật', '1. Giới thiệu', 'Play the full documentary about the history of film', '']) {
      assert.equal(isPlayLabel(label), false, label);
    }
  });
});

describe('scripts/test.mjs and test/parts.mjs', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const namesRun = (shard, timing) => {
    const env = { ...process.env, SEEK2MP4_TEST_SHARD: shard, SEEK2MP4_TEST_TIMING: timing };
    delete env.NODE_TEST_CONTEXT; // this file runs under node --test itself
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path.join(root, 'test', 'fixtures', 'parts-of-the-suite.mjs')], { encoding: 'utf8', env, windowsHide: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return [...r.stdout.matchAll(/^\s*ok \d+ - (.*?)( # SKIP.*)?$/gm)].map((m) => m[1]).filter((n) => /\d$|skipped here|at the top/.test(n));
  };

  it('runs every test in exactly one part, and the timed ones apart from the others', () => {
    const plain = ['in a group 1', 'in a group 2', 'in a group 3', 'in a group 4', 'in a group 5', 'skipped here', 'at the top'];
    const timed = ['timed 1', 'timed 2', 'timed 3'];
    assert.deepEqual(namesRun('', '').sort(), [...plain, ...timed].sort(), 'a file run by hand runs everything');
    for (const [timing, all] of [['skip', plain], ['only', timed]]) {
      const parts = ['1/3', '2/3', '3/3'].map((shard) => namesRun(shard, timing));
      assert.deepEqual(parts.flat().sort(), [...all].sort(), `timing=${timing}`);
      assert.ok(parts.every((names) => names.length > 0), 'each part has some');
    }
  });

  it('every test file chooses its tests through parts.mjs', () => {
    // A file that imports node:test would run whole in every part, and its slow tests beside the timed ones.
    for (const f of fs.readdirSync(path.join(root, 'test')).filter((n) => n.endsWith('.test.mjs'))) {
      assert.doesNotMatch(fs.readFileSync(path.join(root, 'test', f), 'utf8'), /^import .* from 'node:test'/m, f);
    }
  });
});

describe('scripts/ci-macos-passed.mjs', () => {
  const file = (filename, patch, more = {}) => ({ filename, patch, ...more });
  const bump = '@@ -1,6 +1,6 @@\n {\n-  "version": "0.2.9",\n+  "version": "0.2.10",\n   "type": "module",';

  it('lets a release commit pass without a Mac', () => {
    assert.deepEqual(filesThatMatter([
      file('package.json', bump), file('package-lock.json', `${bump}\n-      "version": "0.2.9",\n+      "version": "0.2.10",`),
      file('CHANGELOG.md', '+x'), file('docs/pages.md', '+x'), file('.github/workflows/release.yml', '+x')
    ]), []);
  });

  it('asks for the tests after any other change, and when in doubt', () => {
    const changes = [
      file('electron/worker.cjs', '+x'), file('test/unit.test.mjs', '+x'), file('examples/README.md', '+x'),
      file('package.json', '-    "electron": "45.0.0"\n+    "electron": "45.8.2"'),
      file('package-lock.json', `${bump}\n-      "version": "45.0.0",\n+      "version": "45.8.2",\n-      "version": "1.0.0",\n+      "version": "1.0.1",`),
      file('package.json'), // no patch: GitHub leaves out large ones
      file('docs/moved.cjs', '', { previous_filename: 'electron/moved.cjs' })
    ];
    for (const f of changes) assert.deepEqual(filesThatMatter([f]), [f.filename]);
  });
});

describe('local files for page code (electron/local-files.cjs)', () => {
  const { readableLocalPath } = createRequire(import.meta.url)('../electron/local-files.cjs');
  const page = (href) => ({ location: new URL(href), top: null, document: { baseURI: href } });
  const local = page(pathToFileURL(path.join(os.tmpdir(), 'index.html')).href);
  const inside = pathToFileURL(path.join(os.tmpdir(), 'clip.mp4')).href;
  it('reads through Node only for a local page, as Chromium would', () => {
    assert.equal(readableLocalPath(local, inside), path.join(os.tmpdir(), 'clip.mp4'));
    assert.equal(readableLocalPath(page('https://example.com/'), inside), null);
    assert.equal(readableLocalPath({ document: { baseURI: 'https://example.com/' } }, inside), null);
  });
  it('never opens a network share', () => {
    assert.equal(readableLocalPath(local, 'file://example.com/share/a.mp4'), null);
    assert.equal(readableLocalPath(local, 'file:////example.com/share/a.mp4'), null);
  });
  it('treats a local frame inside a page from elsewhere as not local', () => {
    const frame = { location: new URL(inside), document: { baseURI: inside }, get top() { return { location: { get protocol() { throw new Error('cross-origin'); } } }; } };
    assert.equal(readableLocalPath(frame, inside), null);
  });
});
describe('files a local page may read (electron/page-files.cjs)', () => {
  const { inProject, mayRead, pageFiles, projectOf, shown } = createRequire(import.meta.url)('../electron/page-files.cjs');
  const url = (file) => pathToFileURL(file).href;
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's2m-pagefiles-')));
  const put = (rel, text = 'x') => { const f = path.join(t, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
  put('proj/package.json', '{}');
  const entry = put('proj/pages/index.html');
  const asset = put('proj/assets/a.png');
  const secret = put('secret.txt');
  let link = path.join(t, 'proj', 'pages', 'link.txt');
  try {
    fs.symlinkSync(secret, link);
  } catch (err) {
    if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
    // Non-admin Windows disallows file symlinks; test directory junction traversal instead.
    const linkDir = path.join(t, 'proj', 'pages', 'linkdir');
    fs.symlinkSync(path.dirname(secret), linkDir, 'junction');
    link = path.join(linkDir, path.basename(secret));
  }
  const strict = (file) => pageFiles(url(file), { strict: true });

  it('reads any local file by default, as 0.2.12 did, and never a network share', () => {
    const open = pageFiles(url(entry));
    assert.equal(mayRead(open, secret), true);
    assert.equal(inProject(open, secret), false, 'but it is not a file of the project, which the render reports');
    assert.equal(mayRead(open, '\\\\host\\share\\a.mp4'), false);
    assert.equal(pageFiles('https://example.com/'), null, 'Chromium gives a page from the web no file');
  });
  it('with strict reads the files of its project, up to package.json, and none outside, not through a link either', () => {
    assert.equal(mayRead(strict(entry), asset), true);
    assert.equal(mayRead(strict(entry), secret), false);
    assert.equal(mayRead(strict(entry), link), false);
    assert.equal(mayRead(strict(put('loose/index.html')), secret), false, 'a folder without package.json is its own project');
  });
  it('takes the root of a workspace for a package in it: pnpm, npm workspaces, git', () => {
    put('pn/pnpm-workspace.yaml', '');
    put('pn/packages/app/package.json', '{}');
    assert.equal(projectOf(put('pn/packages/app/index.html')).dir, path.join(t, 'pn'));
    put('nw/package.json', '{"workspaces":["packages/*"]}');
    put('nw/packages/app/package.json', '{}');
    assert.equal(projectOf(put('nw/packages/app/src/index.html')).dir, path.join(t, 'nw'));
    fs.mkdirSync(path.join(t, 'gr', '.git'), { recursive: true });
    assert.equal(projectOf(put('gr/site/shared-less/index.html')).dir, path.join(t, 'gr'));
  });
  it('gets the folders named in SEEK2MP4_PAGE_FILES, with strict only', () => {
    const before = process.env.SEEK2MP4_PAGE_FILES;
    process.env.SEEK2MP4_PAGE_FILES = t;
    try {
      assert.equal(mayRead(strict(entry), secret), true);
      assert.equal(inProject(pageFiles(url(entry)), secret), false);
    } finally {
      if (before === undefined) delete process.env.SEEK2MP4_PAGE_FILES; else process.env.SEEK2MP4_PAGE_FILES = before;
    }
  });
  it('never makes the home folder a project: a page kept there gets only the files beside it that are not hidden', () => {
    const home = fs.realpathSync(os.homedir());
    const policy = pageFiles(url(path.join(home, 'clip.html')), { strict: true });
    assert.equal(mayRead(policy, path.join(home, 'notes.txt')), true);
    assert.equal(mayRead(policy, path.join(home, '.netrc')), false);
    assert.equal(mayRead(policy, path.join(home, '.ssh', 'id_ed25519')), false);
    assert.equal(mayRead(policy, path.join(home, 'Documents', 'a.pdf')), false);
  });
  it('shows a path in a warning without control characters', () => {
    assert.equal(shown('/tmp/a\u001b[31m\nb\u202e'), '/tmp/a?[31m?b?');
  });
  it('never makes the temp folder itself a project: a page kept right in it gets only the files beside it', () => {
    const tmp = fs.realpathSync(os.tmpdir());
    const policy = pageFiles(url(path.join(tmp, 'clip.html')), { strict: true });
    assert.equal(mayRead(policy, path.join(tmp, 'beside.txt')), true);
    assert.equal(mayRead(policy, path.join(t, 'secret.txt')), false);
  });
  it('on Windows keeps a mapped drive letter when native realpath returns a UNC path', { skip: process.platform !== 'win32' }, () => {
    const script = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const os = require('node:os');
      const path = require('node:path');
      const { pathToFileURL } = require('node:url');
      const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's2m-mapdrv-')));
      const proj = path.join(t, 'proj');
      fs.mkdirSync(proj);
      const entry = path.join(proj, 'index.html');
      const asset = path.join(proj, 'a.png');
      const outside = path.join(t, 'outside.txt');
      const shareLink = path.join(proj, 'share-link');
      fs.writeFileSync(path.join(proj, 'package.json'), '{}');
      fs.writeFileSync(entry, '');
      fs.writeFileSync(asset, '');
      fs.writeFileSync(outside, '');
      const origNative = fs.realpathSync.native;
      const origLstat = fs.lstatSync;
      const origReadlink = fs.readlinkSync;
      const isUnder = (p, base) => p.toLowerCase() === base.toLowerCase() || p.toLowerCase().startsWith((base + path.sep).toLowerCase());
      fs.realpathSync.native = (p) => {
        const r = origNative(p);
        return isUnder(r, t) ? '\\\\\\\\server\\\\share' + r.slice(t.length) : r;
      };
      fs.lstatSync = (p, opts) => {
        if (path.resolve(String(p)).toLowerCase() === shareLink.toLowerCase()) {
          return { isSymbolicLink: () => true, isDirectory: () => true };
        }
        return origLstat(p, opts);
      };
      fs.readlinkSync = (p, opts) => {
        if (path.resolve(String(p)).toLowerCase() === shareLink.toLowerCase()) return '\\\\\\\\server\\\\share\\\\other';
        return origReadlink(p, opts);
      };
      try {
        const pf = require(process.argv[1]);
        const policy = pf.pageFiles(pathToFileURL(entry).href, { strict: true });
        assert.equal(pf.mayRead(policy, asset), true, 'asset on mapped drive is readable');
        assert.equal(pf.mayRead(policy, outside), false, 'file outside project on mapped drive is refused');
        assert.equal(pf.mayRead(policy, path.join(proj, 'missing.png')), true, 'non-existent file inside project is readable');
        assert.equal(pf.mayRead(policy, path.join(t, 'missing-outside.txt')), false, 'non-existent file outside project is refused');
        assert.equal(pf.mayRead(policy, shareLink), false, 'link to a share is refused');
        assert.equal(pf.mayRead(policy, path.join(shareLink, 'missing.txt')), false, 'non-existent file behind link to a share is refused');
      } finally {
        fs.rmSync(t, { recursive: true, force: true });
      }
    `;
    const run = spawnSync(process.execPath, ['-e', script, path.join(root, 'electron', 'page-files.cjs')], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr || run.stdout);
  });
  // Kept last: a strict page makes the rules of this process stricter for requests that name no page.
  it('refuses a network share and a file: URL it cannot check, with strict or without, and holds a probed page to its project', () => {
    const { webContentsMayRead, filePathOf, setProbePageFiles, forgetPageFiles, isNetworkFile, linksToNetwork } = createRequire(import.meta.url)('../electron/page-files.cjs');
    const share = filePathOf('file://nas/share/a.mp4');
    const odd = filePathOf('file:///tmp/a%2Fb.txt');
    setProbePageFiles(9001, url(entry), false);
    setProbePageFiles(9002, url(entry), true);
    try {
      for (const id of [9001, 9002]) {
        assert.equal(webContentsMayRead(id, share, 'load'), false, `a network share (${id})`);
        assert.equal(webContentsMayRead(id, odd, 'read'), false, `an encoded slash (${id})`);
        for (const p of ['\\\\nas\\share\\a.mp4', '//nas/share/a.mp4', '\\\\?\\UNC\\nas\\share\\a.mp4', '\\\\.\\UNC\\nas\\a.mp4']) {
          assert.equal(isNetworkFile(p), true, p);
          assert.equal(webContentsMayRead(id, p, 'read'), false, p);
        }
      }
      assert.equal(webContentsMayRead(9001, secret, 'read'), true, 'without strict a local file outside the project still loads, as in 0.2.12');
      assert.equal(webContentsMayRead(9002, secret, 'read'), false, 'a probed page is held to its project too');
      assert.equal(webContentsMayRead(9002, asset, 'read'), true);
      assert.equal(linksToNetwork(secret, 'linux'), false, 'only Windows follows a link to a share by itself');
      // Fail-closed: while a strict page (9002) is active alongside a non-strict page (9001),
      // an untracked/worker request (id undefined) must NOT read files outside the strict project.
      assert.equal(webContentsMayRead(undefined, secret, 'read'), false, 'mixed strict + non-strict fails closed for untracked requests');
      assert.equal(webContentsMayRead(undefined, asset, 'read'), true, 'untracked request still reads strict project asset');
      // Symlinked/junctioned parent for a non-existent leaf must still resolve outside the project.
      assert.equal(mayRead(strict(entry), path.join(path.dirname(link), 'does-not-exist.txt')), process.platform === 'win32' && path.basename(path.dirname(link)) === 'linkdir' ? false : true);
      // Valid files whose names start with ".." inside the project must NOT be rejected by inside().
      const dotdot = put('proj/..cache/item.txt', 'ok');
      assert.equal(mayRead(strict(entry), dotdot), true, 'file inside ..cache inside project is allowed');
      // Narrowed OWN: electron/ is allowed, package.json at repo root is NOT allowed for an outside strict project.
      assert.equal(mayRead(strict(entry), path.resolve(root, 'package.json')), false, 'package.json outside electron/ is not implicitly readable');
      assert.equal(mayRead(strict(entry), path.resolve(root, 'electron', 'atlas.html')), true, 'electron/ helper stays readable');
      // Windows case-insensitive policy.files matching.
      if (process.platform === 'win32') {
        const extraPol = pageFiles(url(entry), { strict: true, files: [secret.toUpperCase()] });
        assert.equal(mayRead(extraPol, secret.toLowerCase()), true, 'case-insensitive file allowlist on Windows');
      }
    } finally {
      forgetPageFiles(9001);
      forgetPageFiles(9002);
    }
    assert.equal(webContentsMayRead(-1, secret, 'read', true), false, 'after a strict page, a request of no known page is refused');
  });
});


