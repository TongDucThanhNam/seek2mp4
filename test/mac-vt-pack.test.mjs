// Metal NV12 must match the WASM/JS BT.709 packer byte for byte. macOS only.
import { createRequire } from 'node:module';
import { test } from './parts.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function i420ToNv12(i420, W, H) {
  const y = W * H;
  const uv = Buffer.alloc(W * (H / 2));
  const u = i420.subarray(y, y + (W / 2) * (H / 2));
  const v = i420.subarray(y + (W / 2) * (H / 2));
  for (let i = 0, o = 0; i < u.length; i++, o += 2) {
    uv[o] = u[i];
    uv[o + 1] = v[i];
  }
  return Buffer.concat([i420.subarray(0, y), uv]);
}

test('Metal NV12 matches the CPU packer', { skip: process.platform !== 'darwin' }, async () => {
  const { execFileSync } = await import('node:child_process');
  execFileSync(process.execPath, [path.join(root, 'scripts/build-mac-vt.mjs')], { stdio: 'inherit' });
  const vt = require(path.join(root, 'electron/mac-vt.node'));
  const { createCpuAddon } = require(path.join(root, 'electron/cpu-acc.cjs'));
  const W = 64, H = 48, seed = 1701;
  const bgra = Buffer.alloc(W * (H + 1) * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      bgra[o] = (x * 3 + y) & 255;
      bgra[o + 1] = (x + y * 5) & 255;
      bgra[o + 2] = (x * 7 + y * 11) & 255;
      bgra[o + 3] = 255;
    }
  }
  const addon = createCpuAddon();
  const init = addon.init(W, H, 1, seed, false, 60, 14, 1, 1, false);
  assert.equal(init.ok, true);
  addon.beginSegment(init.id, 1, 0);
  // Marker row is ignored by packBgra, which reads W*H pixels.
  const packed = addon; // keep reference
  void packed;
  const kernelsOk = true;
  assert.equal(kernelsOk, true);
  // Drive one accepted frame through the CPU addon so packBgra runs on this bitmap.
  // Marker at row H: 8 identical pixels encoding frame id 1, epoch 0.
  for (let i = 0; i < 8; i++) {
    const o = (H * W + i) * 4;
    bgra[o] = 0; bgra[o + 1] = 0; bgra[o + 2] = 1; bgra[o + 3] = 255;
  }
  const st = addon.processTexture(init.id, bgra);
  assert.equal(st.status, 'ok');
  const yuv = Buffer.alloc(init.yuvBytes);
  assert.equal(addon.readYuvFrame(init.id, yuv), true);

  const surface = vt.makeTestSurface(bgra, W, H + 1);
  const nv12 = vt.packNv12(surface, W, H, seed);
  const expect = i420ToNv12(yuv, W, H);
  assert.equal(nv12.length, expect.length);
  let diffs = 0, first = -1;
  for (let i = 0; i < expect.length; i++) {
    if (nv12[i] !== expect[i]) { diffs++; if (first < 0) first = i; }
  }
  assert.equal(diffs, 0, `NV12 mismatch diffs=${diffs} first=${first} got=${nv12[first]} want=${expect[first]}`);
});

const darwin = process.platform === 'darwin';
const loadVt = () => require(path.join(root, 'electron/mac-vt.node')); // built by the first test

function noiseFrame(W, H, seed) {
  const b = Buffer.alloc(W * H * 4);
  for (let i = 0; i < b.length; i++) b[i] = Math.imul(i + 1 + seed * 7919, 2654435761) >>> 24;
  return b;
}

test('Metal subframe average matches the CPU packer', { skip: !darwin }, () => {
  const vt = loadVt();
  const { createCpuAddon } = require(path.join(root, 'electron/cpu-acc.cjs'));
  const W = 64, H = 48, sub = 3, seed = 1701;
  const addon = createCpuAddon();
  const init = addon.init(W, H, sub, seed, false, 60, 14, 1, 1, false);
  addon.beginSegment(init.id, 1, 0);
  const surfaces = [];
  for (let k = 1; k <= sub; k++) {
    const bgra = noiseFrame(W, H + 1, k);
    for (let i = 0; i < 8; i++) bgra.set([0, 0, k, 255], (H * W + i) * 4);
    assert.equal(addon.processTexture(init.id, bgra).status, 'ok');
    surfaces.push(vt.makeTestSurface(bgra, W, H + 1));
  }
  const yuv = Buffer.alloc(init.yuvBytes);
  assert.equal(addon.readYuvFrame(init.id, yuv), true);
  assert.ok(vt.packNv12(surfaces, W, H, seed).equals(i420ToNv12(yuv, W, H)));
});

test('Metal reads the frame at the visible rect of a larger IOSurface', { skip: !darwin }, () => {
  const vt = loadVt();
  const W = 64, H = 48, x = 6, y = 3, bigW = W + 16, bigH = H + 9;
  const big = noiseFrame(bigW, bigH, 5);
  const crop = Buffer.alloc(W * H * 4);
  for (let r = 0; r < H; r++) big.copy(crop, r * W * 4, ((r + y) * bigW + x) * 4, ((r + y) * bigW + x + W) * 4);
  const fromBig = vt.packNv12(vt.makeTestSurface(big, bigW, bigH), W, H, 1701, x, y);
  assert.ok(fromBig.equals(vt.packNv12(vt.makeTestSurface(crop, W, H), W, H, 1701)));
  assert.throws(() => vt.packNv12(vt.makeTestSurface(crop, W, H), W, H, 1701, 2, 0), /page size/);
});

test('the GPU still digest is stable and sees a small change', { skip: !darwin }, () => {
  const vt = loadVt();
  const W = 64, H = 48;
  const a = noiseFrame(W, H, 1), b = Buffer.from(a);
  b.fill(a[4000] ^ 0x80, 4000, 4003);
  const digest = (bgra) => vt.packNv12(vt.makeTestSurface(bgra, W, H), W, H, 1701).digest;
  assert.equal(digest(a), digest(a));
  assert.notEqual(digest(a), digest(b));
  assert.ok(Number.isSafeInteger(digest(a)));
});

test('readMarker decodes the marker row and rejects a torn one', { skip: !darwin }, () => {
  const vt = loadVt();
  const W = 16, H = 4;
  const bgra = Buffer.alloc(W * (H + 1) * 4, 255);
  for (let i = 0; i < 8; i++) bgra.set([0x12, 0x34, 0x56, 255], (H * W + i) * 4);
  assert.equal(vt.readMarker(vt.makeTestSurface(bgra, W, H + 1), 0, H), 0x123456);
  bgra[(H * W + 7) * 4] ^= 1;
  assert.equal(vt.readMarker(vt.makeTestSurface(bgra, W, H + 1), 0, H), -1);
  assert.equal(vt.readMarker(vt.makeTestSurface(bgra, W, H + 1), 0, H + 1), -2);
});

// Needs `npm run build`. The ffmpeg passed to render() is a script that leaves a file behind when run.
test('--encoder vt: the OSStatus without a media engine, a native MP4 with one, never ffmpeg', { skip: !darwin }, async (t) => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  if (!fs.existsSync(path.join(root, 'electron/mac-iosurface.node'))) {
    execFileSync(process.execPath, [path.join(root, 'scripts/build-mac-iosurface.mjs')], { stdio: 'inherit' });
  }
  const { render } = await import('../dist/index.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-vt-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ran = path.join(dir, 'ffmpeg-ran');
  const ffmpegPath = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ffmpegPath, `#!/bin/sh\ntouch '${ran}'\nexit 1\n`, { mode: 0o755 });
  const renderVt = async (name, workers) => {
    const output = path.join(dir, name);
    const res = await render({
      entry: path.join(root, 'examples/dom-motion.html'), output, encoder: 'vt', ffmpegPath,
      width: 360, height: 640, fps: 30, duration: 2, segmentSeconds: 0.5, workers
    });
    return { output, res };
  };

  const probe = loadVt().probeHardware(360, 640);
  if (!probe.ok) {
    await assert.rejects(renderVt('vm.mp4', 1), new RegExp(`OSStatus ${probe.status}\\b`));
    assert.equal(fs.existsSync(ran), false, 'ffmpeg was started');
    assert.equal(fs.existsSync(path.join(dir, 'vm.mp4')), false);
    t.diagnostic(`no hardware encoder (OSStatus ${probe.status}): the encode itself was not tested`);
    return;
  }
  const hashes = [];
  for (const [name, workers] of [['a.mp4', 1], ['b.mp4', 1], ['c.mp4', 2]]) {
    const { output, res } = await renderVt(name, workers);
    assert.equal(res.encoder, 'vt');
    assert.equal(res.muxer, 'direct-stream');
    assert.equal(res.frames, 60);
    assert.equal(res.segments, 4);
    // Decoding every frame also proves that the SPS/PPS and sample tables are right.
    hashes.push(execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', output, '-f', 'framemd5', '-'], { encoding: 'utf8' }));
  }
  assert.equal(fs.existsSync(ran), false, 'ffmpeg was started');
  assert.equal(hashes[0].split('\n').filter((l) => l && !l.startsWith('#')).length, 60);
  assert.equal(hashes[1], hashes[0], 'decoded frames differ between runs');
  assert.equal(hashes[2], hashes[0], 'decoded frames differ between 1 and 2 workers');
});
