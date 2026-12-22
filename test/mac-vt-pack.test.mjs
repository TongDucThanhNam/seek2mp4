// Metal NV12 must match the WASM/JS BT.709 packer byte for byte. macOS only.
import { createRequire } from 'node:module';
import { test } from 'node:test';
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
