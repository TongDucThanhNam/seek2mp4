// macOS GPU capture pipeline: worker count, ffmpeg overlap and NEON conversion straight from the IOSurface.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from './parts.mjs';
import { computeDefaultWorkers, macWorkerSizing, render } from '../dist/index.js';
import { assertSamePicture } from './same-picture.mjs';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createCpuAddon, createWasmKernels } = require('../electron/cpu-acc.cjs');
const { createNativeAccumulator } = require('../electron/native-acc.cjs');
const { surfaceFramesSupported, createSurfaceFrame } = require('../electron/mac-surface.cjs');
const darwin = process.platform === 'darwin';

function withEnv(vars, fn) {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const set = (o) => { for (const [k, v] of Object.entries(o)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  set(vars);
  return Promise.resolve().then(fn).finally(() => set(prev));
}

function bitmap(W, H, id, seed = id) {
  const b = Buffer.alloc(W * (H + 1) * 4);
  for (let i = 0; i < W * H * 4; i++) b[i] = (Math.imul(i + 7919 * seed, 2654435761) >>> 24) & 255;
  for (let i = 0; i < Math.min(32, W); i++) { b[i * 4] = 0; b[i * 4 + 1] = 255; b[i * 4 + 2] = i & 1 ? 255 : 0; }
  for (let x = 0; x < 8; x++) {
    const o = (H * W + x) * 4;
    b[o + 2] = id & 255; b[o + 1] = (id >> 8) & 255; b[o] = (id >> 16) & 255; b[o + 3] = 255;
  }
  return b;
}

describe('macOS GPU capture defaults', () => {
  it('starts one worker per three cores with libx264', () => {
    const base = { nvencEngines: 0, encoder: 'x264', backend: 'cpu', macGpu: true };
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 6, subframes: 1 }), 2);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 6, subframes: 8 }), 2);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 8, subframes: 1 }), 3);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 2, subframes: 1 }), 1);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 32, subframes: 1 }), 8);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 12, subframes: 1, segments: 2 }), 2);
    assert.equal(computeDefaultWorkers({ ...base, encoder: 'vt', logicalCores: 6, subframes: 1 }), 6);
    assert.equal(computeDefaultWorkers({ ...base, macGpu: false, logicalCores: 6, subframes: 1 }), 5);
    assert.equal(macWorkerSizing('cpu', { SEEK2MP4_MAC_WORKERS: '0' }, 'darwin'), false);
    assert.equal(macWorkerSizing('cpu', { SEEK2MP4_MAC_GPU: '0' }, 'darwin'), false);
    assert.equal(macWorkerSizing('cpu', {}, 'linux'), false);
    assert.equal(macWorkerSizing('gpu', {}, 'darwin'), false);
  });

  it('starts the next libx264 segment while the previous one finishes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-overlap-'));
    const gate = path.join(dir, 'go');
    // A stand-in for ffmpeg that exits only once the gate file exists.
    const ffmpegArgs = [process.execPath, '-e',
      `process.stdin.resume(); const t = setInterval(() => { if (require('fs').existsSync(${JSON.stringify(gate)})) clearInterval(t); }, 10);`, 'libx264'];
    const overlaps = async (macGpu, env = {}) => withEnv({ SEEK2MP4_FF_OVERLAP: undefined, ...env }, async () => {
      fs.rmSync(gate, { force: true });
      const spawned = [];
      const acc = await createNativeAccumulator({
        addonOverride: createCpuAddon(), W: 16, H: 4, sub: 1, ditherSeed: 1701, encoder: 'x264', fps: 30, qp: 14, macGpu,
        onFfmpegSpawn: (info) => spawned.push(info.segIndex)
      });
      try {
        assert.equal(acc.beginSegment({ segIndex: 0, segEpoch: 1, frames: 1, ffmpegArgs, initialEpoch: 0 }).ok, true);
        assert.equal(acc.processPaint(bitmap(16, 4, 1), () => {}).status, 'ok');
        await acc.finishAsyncDrain(0, 1);
        assert.equal(acc.beginSegment({ segIndex: 1, segEpoch: 2, frames: 1, ffmpegArgs, initialEpoch: 0 }).ok, true);
        const early = spawned.includes(1);
        fs.writeFileSync(gate, '');
        assert.equal(acc.processPaint(bitmap(16, 4, 1), () => {}).status, 'ok');
        await acc.finishAsyncDrain(1, 2);
        await acc.waitDrainIdle();
        assert.deepEqual(spawned, [0, 1]);
        return early;
      } finally {
        acc.destroy();
      }
    });
    try {
      assert.equal(await overlaps(true), true);
      assert.equal(await overlaps(false), false);
      assert.equal(await overlaps(true, { SEEK2MP4_FF_OVERLAP: '0' }), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to the copy with an older addon or SEEK2MP4_MAC_NATIVE=0', () => {
    const native = { copy() {}, pack() {}, accumulate() {} };
    assert.equal(surfaceFramesSupported(native, {}), true);
    assert.equal(surfaceFramesSupported(native, { SEEK2MP4_MAC_NATIVE: '0' }), false);
    assert.equal(surfaceFramesSupported({ copy() {}, pipe() {} }, {}), false);
    assert.equal(surfaceFramesSupported(null, {}), false);
    const addon = createCpuAddon();
    assert.equal(addon.init(16, 4, 1, 1701, false, 30, 14, 1, 1, 0, 0.5, 0, 0, 0).surfaceFrames, true);
    assert.equal(addon.init(16, 4, 1, 1701, false, 30, 14, 1, 1, 0, 0.5, 0, 0, 1).surfaceFrames, false);
  });
});

describe('macOS IOSurface conversion', { skip: darwin ? false : 'macOS only' }, () => {
  let native;
  let testAddonDir = null;
  const loadProd = () => {
    const file = path.join(root, 'electron/mac-iosurface.node');
    if (!fs.existsSync(file)) execFileSync(process.execPath, [path.join(root, 'scripts/build-mac-iosurface.mjs')], { stdio: 'inherit' });
    return require(file);
  };
  const load = () => {
    if (native) return native;
    loadProd();
    testAddonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-iosurface-test-'));
    const testFile = path.join(testAddonDir, 'mac-iosurface-test.node');
    execFileSync(process.execPath, [path.join(root, 'scripts/build-mac-iosurface.mjs'), '--testing', '--out', testFile], { stdio: 'inherit' });
    native = require(testFile);
    process.once('exit', () => { try { fs.rmSync(testAddonDir, { recursive: true, force: true }); } catch {} });
    return native;
  };

  // A surface with a border around the frame, so that offsets and row stride are exercised.
  const surfaceOf = (bmp, W, H, ox = 3, oy = 2) => {
    const SW = W + ox + 5, SH = H + 1 + oy + 1;
    const big = Buffer.alloc(SW * SH * 4, 0x55);
    for (let y = 0; y <= H; y++) bmp.copy(big, ((y + oy) * SW + ox) * 4, y * W * 4, (y + 1) * W * 4);
    const handle = load().makeTestSurface(big, SW, SH);
    assert.ok(handle);
    return { handle, ox, oy };
  };

  it('does not export test surface helpers in the production addon and rejects bogus handles in test builds', () => {
    const prod = loadProd();
    assert.equal(prod.makeTestSurface, undefined, 'production addon omits makeTestSurface');
    assert.equal(prod.freeTestSurface, undefined, 'production addon omits freeTestSurface');
    const n = load();
    assert.equal(n.freeTestSurface(Buffer.alloc(8, 0x41)), false, 'rejects arbitrary pointer buffer');
  });

  it('keeps at most 12 surfaces mapped and lets them go', () => {
    const n = load();
    n.release();
    const bmp = bitmap(16, 4, 1);
    const handles = Array.from({ length: 20 }, () => n.makeTestSurface(bmp, 16, 5));
    const out = Buffer.alloc(bmp.length);
    for (const h of handles) assert.equal(n.copy(h, out, 0, 0, 16, 5), true);
    assert.ok(out.equals(bmp));
    assert.equal(n.release(), 12);
    assert.equal(n.release(), 0);
    for (const h of handles) n.freeTestSurface(h);
  });

  it('gives the same bytes as the WASM kernels', (t) => {
    const n = load();
    if (!surfaceFramesSupported(n, {})) { t.skip('no NEON kernels on this CPU'); return; }
    for (const [W, H] of [[50, 6], [64, 8], [18, 2], [270, 48]]) {
      for (const sub of [1, 3]) {
        const a = createCpuAddon(), b = createCpuAddon();
        const ia = a.init(W, H, sub, 1701, false, 30, 14, 1, 1, 0);
        const ib = b.init(W, H, sub, 1701, false, 30, 14, 1, 1, 0);
        a.beginSegment(ia.id, 3, 0);
        b.beginSegment(ib.id, 3, 0);
        for (let id = 1; id <= 3 * sub; id++) {
          const bmp = bitmap(W, H, id);
          const { handle, ox, oy } = surfaceOf(bmp, W, H);
          const frame = createSurfaceFrame(n, handle, ox, oy, W, H);
          assert.deepEqual(b.processTexture(ib.id, frame), a.processTexture(ia.id, bmp));
          // Every other frame is packed before the surface is released, as a queued frame would be.
          if (id % 2 === 0 && frame.settle) frame.settle();
          const fa = Buffer.alloc(ia.yuvBytes), fb = Buffer.alloc(ib.yuvBytes);
          const got = a.readYuvFrame(ia.id, fa);
          assert.equal(b.readYuvFrame(ib.id, fb), got);
          assert.ok(!frame.settle);
          n.freeTestSurface(handle);
          if (got) assert.ok(fa.equals(fb), `${W}x${H} sub=${sub} frame ${id}`);
        }
        a.destroy(ia.id);
        b.destroy(ib.id);
      }
    }
    n.release();
  });

  it('rejects buffers that are too small', (t) => {
    const n = load();
    if (!surfaceFramesSupported(n, {})) { t.skip('no NEON kernels on this CPU'); return; }
    const W = 32, H = 8, k = createWasmKernels(W, H, 2, 1701);
    const handle = n.makeTestSurface(bitmap(W, H, 1), W, H + 1);
    const out = Buffer.alloc(W * H * 3 / 2);
    assert.equal(n.pack(handle, out, k.ditherPlanes.buf, 0, 0, W, H, k.ditherPlanes.stride), true);
    assert.equal(n.pack(handle, out.subarray(1), k.ditherPlanes.buf, 0, 0, W, H, k.ditherPlanes.stride), false);
    assert.equal(n.pack(handle, out, k.ditherPlanes.buf.subarray(1), 0, 0, W, H, k.ditherPlanes.stride), false);
    assert.equal(n.pack(handle, out, k.ditherPlanes.buf, 0, 2, W, H, k.ditherPlanes.stride), false);
    assert.equal(n.accumulate(handle, k.sumPlanes.buf, 1, 0, 0, W, H, k.sumPlanes.stride), true);
    assert.equal(n.accumulate(handle, k.sumPlanes.buf.subarray(2), 1, 0, 0, W, H, k.sumPlanes.stride), false);
    n.release();
    n.freeTestSurface(handle);
  });

  it('renders the same video with the new pipeline and with every part turned off', async (t) => {
    load();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-mac-pipeline-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const subframes of [1, 2]) {
      const job = { entry: path.join(root, 'examples/dom-motion.html'), width: 270, height: 480, fps: 30, duration: 2, segmentSeconds: 0.5, encoder: 'x264', subframes };
      const on = path.join(dir, `on-${subframes}.mp4`), off = path.join(dir, `off-${subframes}.mp4`);
      const rOn = await render({ ...job, output: on, workers: 1 });
      await withEnv({ SEEK2MP4_MAC_NATIVE: '0', SEEK2MP4_FF_OVERLAP: '0' }, () => render({ ...job, output: off, workers: 2 }));
      assert.equal(rOn.muxer, 'direct-stream');
      assertSamePicture(on, off, `subframes=${subframes}`);
    }
  });
});
