// The JavaScript side of --encoder vt, against a fake electron/mac-vt.node, so it runs on every platform.
// The Metal and VideoToolbox side is in mac-vt-pack.test.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from './parts.mjs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createVtAddon } = require('../electron/vt-acc.cjs');
const { createNativeAccumulator } = require('../electron/native-acc.cjs');

const W = 64, H = 48;
// A fake IOSurface is its marker value; the fake GPU finishes a paint only when it is asked to wait.
const paint = (id, epoch = 0, over = {}) => ({ ioSurface: (epoch << 20) | id, x: 0, y: 0, width: W, height: H + 1, ...over });

function fakeNative(over = {}) {
  const calls = [];
  let onGpu = 0, frames = 0;
  return {
    calls,
    createEngine: (...a) => { calls.push(['create', ...a]); return { ok: true, id: 1 }; },
    beginSegment: (...a) => { calls.push(['begin', ...a]); frames = 0; return { ok: true }; },
    readMarker: (surface, x, y) => { calls.push(['marker', x, y]); return surface; },
    submitPaint: (_id, _s, x, y, sub) => { calls.push(['submit', x, y, sub]); onGpu++; if (sub === 0) frames++; return { ok: true }; },
    pollReleases: (_id, wait) => { const n = wait ? onGpu : 0; onGpu -= n; return n; },
    finishSegment: (_id, close) => {
      calls.push(['finish', close]);
      const u32 = (v) => Buffer.from(Uint32Array.from(v).buffer);
      return {
        ok: true, outMode: 1, inMemory: false, stillFrames: 1, stillDigest: -1, sps: Buffer.from([0x67, 100, 0, 40]), pps: Buffer.from([0x68]),
        sampleSizes: u32(Array(frames).fill(10)), syncSamples: u32([1]), mdatBytes: frames * 10, directEndOffset: 500 + frames * 10
      };
    },
    destroyEngine: () => { calls.push(['destroy']); },
    ...over
  };
}

function startAddon(native, sub = 1, frames = 4) {
  const addon = createVtAddon(native);
  const init = addon.init(W, H, sub, 1701, false, 60, 14, 1, 1, 0);
  assert.equal(init.nvencActive, true);
  assert.equal(init.directEncoder, 'vt');
  assert.deepEqual(addon.beginSegment(init.id, frames, 0, '', 1, '/out.mp4', 500), { ok: true });
  return addon;
}

describe('vt-acc: marker protocol', () => {
  it('accepts frames in order, drops stale ones and rewinds on a gap', () => {
    const native = fakeNative();
    const addon = startAddon(native);
    assert.deepEqual(addon.processTexture(1, paint(1)), { status: 'ok', id: 1, epoch: 0, emitted: true, done: false, frames: 1, pendingYuv: 0, holdTex: true });
    assert.equal(addon.processTexture(1, paint(1)).status, 'stale');
    assert.equal(addon.processTexture(1, paint(2, 3)).status, 'stale'); // other epoch
    assert.equal(addon.processTexture(1, { ...paint(2), ioSurface: -1 }).status, 'stale'); // torn marker
    assert.equal(addon.processTexture(1, paint(2, 0, { height: H })).status, 'stale'); // no marker row
    assert.deepEqual(addon.processTexture(1, paint(3)), { status: 'rewind', rewindId: 2, epoch: 1 });
    for (const id of [2, 3, 4]) assert.equal(addon.processTexture(1, paint(id, 1)).done, id === 4);
    assert.equal(addon.processTexture(1, paint(5, 1)).status, 'ignore');
    const st = addon.getStats(1);
    assert.deepEqual([st.frames, st.subframes, st.rejectedStale, st.rewinds, st.markerDisagreements, st.finalEpoch], [4, 4, 4, 1, 1, 1]);
    assert.equal(native.calls.filter((c) => c[0] === 'submit').length, 4);
  });

  it('numbers subframes and restarts the frame after a rewind', () => {
    const native = fakeNative();
    const addon = startAddon(native, 3, 2);
    const submit = (id, epoch) => addon.processTexture(1, paint(id, epoch));
    assert.equal(submit(1, 0).emitted, false);
    assert.equal(submit(2, 0).emitted, false);
    assert.equal(submit(3, 0).emitted, true);
    assert.equal(submit(4, 0).emitted, false);
    assert.deepEqual(submit(6, 0), { status: 'rewind', rewindId: 4, epoch: 1 });
    for (const id of [4, 5, 6]) submit(id, 1);
    assert.deepEqual(native.calls.filter((c) => c[0] === 'submit').map((c) => c[3]), [0, 1, 2, 0, 0, 1, 2]);
    assert.equal(addon.getStats(1).subframes, 6);
  });

  it('reads the marker row below the visible rect and passes its origin on', () => {
    const native = fakeNative();
    startAddon(native).processTexture(1, paint(1, 0, { x: 2, y: 5 }));
    assert.deepEqual(native.calls.slice(-2), [['marker', 2, 5 + H], ['submit', 2, 5, 0]]);
  });

  it('only accepts direct files: there is no shared memory and no fMP4 on macOS', () => {
    const addon = createVtAddon(fakeNative());
    addon.init(W, H, 1, 1701, false, 60, 14, 1, 1, 0);
    for (const outMode of [0, 2, 3]) assert.equal(addon.beginSegment(1, 4, 0, '', outMode, 'x', -1).ok, false);
  });
});

describe('vt-acc through native-acc', () => {
  const open = (native, onDrainDone, onFatal = () => {}) => createNativeAccumulator({
    W, H, sub: 1, ditherSeed: 1701, encoder: 'vt', fps: 60, qp: 14, onDrainDone, onFatal, addonOverride: createVtAddon(native)
  });
  const segment = { segIndex: 0, segEpoch: 1, frames: 2, ffmpegArgs: ['no-such-ffmpeg'], initialEpoch: 0, outMode: 1, directTarget: '/out.mp4', directOffset: 500 };

  it('holds textures until Metal is done and returns a DirectSegmentRecord without ffmpeg', async () => {
    const drained = [];
    const native = fakeNative();
    const acc = await open(native, (d) => { drained.push(d); });
    assert.equal(acc.nvencActive, true);
    assert.equal(acc.beginSegment(segment).ok, true);
    const released = [];
    for (const id of [1, 2]) assert.equal(acc.processPaint(paint(id), () => released.push(id)).status, 'ok');
    assert.deepEqual(released, []);
    const fin = await acc.finishAsyncDrain(0, 1);
    assert.deepEqual(released, [1, 2]);
    assert.equal(fin.code, 0);
    assert.equal(fin.fatalError, null);
    assert.equal(fin.frames, 2);
    assert.deepEqual(drained[0].directMeta, {
      outMode: 1, spsBase64: Buffer.from([0x67, 100, 0, 40]).toString('base64'), ppsBase64: Buffer.from([0x68]).toString('base64'),
      sampleSizesBase64: Buffer.from(Uint32Array.of(10, 10).buffer).toString('base64'),
      syncSamplesBase64: Buffer.from(Uint32Array.of(1).buffer).toString('base64'), mdatBytes: 20, directEndOffset: 520
    });
    acc.destroy();
    assert.deepEqual(native.calls.at(-1), ['destroy']);
  });

  it('reports the OSStatus when the engine, a frame or the segment fails', async () => {
    const failed = { ok: false, error: 'failed (OSStatus -12903)' };
    await assert.rejects(open(fakeNative({ createEngine: () => failed })), /VideoToolbox: failed \(OSStatus -12903\)/);

    let fatal = '';
    const a = await open(fakeNative({ submitPaint: () => failed }), undefined, (e) => { fatal = e; });
    a.beginSegment(segment);
    a.processPaint(paint(1), () => {});
    assert.match(fatal, /OSStatus -12903/);
    a.destroy();

    const b = await open(fakeNative({ finishSegment: () => failed }));
    b.beginSegment(segment);
    const fin = await b.finishAsyncDrain(0, 1);
    assert.equal(fin.code, 1);
    assert.match(fin.fatalError, /OSStatus -12903/);
    b.destroy();
  });
});

describe('--encoder vt hot path, from the source', () => {
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');

  it('does not load the IOSurface copy or the CPU packer', () => {
    const worker = read('electron/worker.cjs');
    assert.match(worker, /const macSurface = macGpu && !macVt \? require\('\.\/mac-iosurface\.node'\) : null;/);
    assert.match(worker, /const gpuEngine = macVt \|\| arcCapture;/);
    assert.match(worker, /if \(cpuBackend && !gpuEngine\) \{\n\s+\/\/ Software OSR/);
    assert.equal(worker.match(/macSurface\.copy\(/g).length, 1);
    assert.match(worker, /addonOverride: arcCapture \? createArcAddon\(null, process\.env\.SEEK2MP4_ARC_NVIDIA === '1'\) : \(macVt \? createVtAddon\(\)/);
    const vtAcc = read('electron/vt-acc.cjs').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(vtAcc, /packBgra|readYuvFrame|child_process|spawn|cpu-acc|mac-iosurface/);
  });

  it('locks pixel memory only for the marker and in the test helpers', () => {
    const [production, helpers] = read('native/mac-vt/engine.mm').split('// ---- Test helpers');
    assert.ok(helpers);
    assert.doesNotMatch(production, /CVPixelBufferLockBaseAddress|CVPixelBufferGetBaseAddress|CVPixelBufferCreate\(|CVPixelBufferCreateWithIOSurface/);
    assert.equal(production.match(/IOSurfaceLock\(/g).length, 1);
    assert.match(production, /VTCompressionSessionGetPixelBufferPool/);
  });
});

describe('--encoder vt off macOS', { skip: process.platform === 'darwin' }, () => {
  it('is never a direct encoder and says why', async () => {
    const { hasDirectEncoder, nativeVtStatus } = await import('../dist/index.js');
    assert.equal(hasDirectEncoder('vt'), false);
    assert.match(nativeVtStatus().reason, /macOS/);
  });
});
