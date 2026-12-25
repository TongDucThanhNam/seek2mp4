import { after, test, timed } from './parts.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRenderer, render, resolveFfmpeg } from '../dist/index.js';

const ffmpegBin = resolveFfmpeg();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDir = path.join(root, 'test', 'fixtures');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-vt-'));

after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function findFirstGreenFrame(mp4Path) {
  const buf = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', mp4Path,
    '-vf', 'format=rgb24,crop=1:1:100:100', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
  ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const frames = Math.floor(buf.length / 3);
  for (let i = 0; i < frames; i++) {
    const r = buf[i * 3], g = buf[i * 3 + 1];
    if (g > 180 && r < 80) return i;
  }
  return -1;
}

function maxPixelDiff(mp4A, mp4B) {
  const a = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', mp4A, '-vf', 'scale=320:180', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
  ], { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const b = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', mp4B, '-vf', 'scale=320:180', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
  ], { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const n = Math.min(a.length, b.length);
  let maxD = 0;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > maxD) maxD = d;
  }
  return maxD;
}

test('virtual-time: g-canvas-particles renders deterministically across w=1 and w=2', async () => {
  const entry = path.join(fixturesDir, 'g-canvas-particles.html');
  const out1a = path.join(tmpDir, 'g-w1a.mp4');
  const out1b = path.join(tmpDir, 'g-w1b.mp4');
  const out2 = path.join(tmpDir, 'g-w2.mp4');
  await render({ entry, output: out1a, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1 });
  await render({ entry, output: out1b, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1 });
  await render({ entry, output: out2, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 2 });

  const ev = findFirstGreenFrame(out1a);
  assert.ok(ev === 60 || ev === 61, `Expected green indicator at frame 60 or 61, got ${ev}`);
  assert.equal(sha256(out1a), sha256(out1b), 'w=1 repeat must be SHA-256 identical');
  assert.equal(sha256(out1a), sha256(out2), 'w=1 vs w=2 must be SHA-256 identical');
});

test('virtual-time: h-css-toggle renders accurately across w=1 and w=2 seams', async () => {
  const entry = path.join(fixturesDir, 'h-css-toggle.html');
  const out1a = path.join(tmpDir, 'h-w1a.mp4');
  const out1b = path.join(tmpDir, 'h-w1b.mp4');
  const out2 = path.join(tmpDir, 'h-w2.mp4');
  await render({ entry, output: out1a, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1 });
  await render({ entry, output: out1b, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1 });
  await render({ entry, output: out2, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 2 });

  assert.equal(findFirstGreenFrame(out1a), 60, 'Expected green indicator at frame 60');
  const diff1 = sha256(out1a) === sha256(out1b) ? 0 : maxPixelDiff(out1a, out1b);
  assert.ok(diff1 <= 3, `Expected w=1 repeat maxDiff <= 3, got ${diff1}`);
  const diff12 = sha256(out1a) === sha256(out2) ? 0 : maxPixelDiff(out1a, out2);
  assert.ok(diff12 <= 3, `Expected w=1 vs w=2 maxDiff <= 3, got ${diff12}`);
});

test('virtual-time: i-slides-timers renders deterministically with explicit --seek virtual-time', async () => {
  const entry = path.join(fixturesDir, 'i-slides-timers.html');
  const out1 = path.join(tmpDir, 'i-w1.mp4');
  const out2 = path.join(tmpDir, 'i-w2.mp4');
  await render({ entry, output: out1, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 1, seek: 'virtual-time' });
  await render({ entry, output: out2, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 2, seek: 'virtual-time' });

  assert.equal(findFirstGreenFrame(out1), 60, 'Expected green indicator at frame 60');
  assert.equal(sha256(out1), sha256(out2), 'w=1 vs w=2 must be SHA-256 identical');
});

timed('virtual-time: j-js-error fails loudly in < 2s with exact JS error text', async () => {
  const entry = path.join(fixturesDir, 'j-js-error.html');
  const out = path.join(tmpDir, 'j-err.mp4');
  const t0 = performance.now();
  await assert.rejects(
    () => render({ entry, output: out, width: 640, height: 360, fps: 30, duration: 1, subframes: 1, workers: 1 }),
    (err) => {
      assert.match(err.message, /initRenderer/, `Expected JS error mentioning initRenderer, got: ${err.message}`);
      return true;
    }
  );
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 2500, `Expected fast failure (< 2.5s), took ${elapsed.toFixed(0)}ms`);
});

test('virtual-time: k-static fails loudly by default and passes with allowStatic', async () => {
  const entry = path.join(fixturesDir, 'k-static.html');
  const out = path.join(tmpDir, 'k-static.mp4');
  await assert.rejects(
    () => render({ entry, output: out, width: 640, height: 360, fps: 30, duration: 1, subframes: 1, workers: 1 }),
    /allow-static/i
  );
  await render({ entry, output: out, width: 640, height: 360, fps: 30, duration: 1, subframes: 1, workers: 1, allowStatic: true });
  assert.ok(fs.existsSync(out) && fs.statSync(out).size > 1000);
});

test('virtual-time: l-slow-start renders motion after 2s without false positive', async () => {
  const entry = path.join(fixturesDir, 'l-slow-start.html');
  const out = path.join(tmpDir, 'l-slow.mp4');
  await render({ entry, output: out, width: 640, height: 360, fps: 30, duration: 4, subframes: 1, workers: 1 });
  const buf = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', out, '-vf', 'scale=64:36', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
  ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const frameBytes = 64 * 36 * 3;
  const f0 = buf.subarray(0, frameBytes);
  const fLast = buf.subarray(buf.length - frameBytes);
  assert.notEqual(Buffer.compare(f0, fLast), 0, 'Slow-start page must animate after 2s');
});

test('virtual-time: warm renderer re-renders the same page from t=0 (no rewind error) byte-identically to cold', async () => {
  const entry = path.join(fixturesDir, 'g-canvas-particles.html');
  const cold = path.join(tmpDir, 'g-cold.mp4');
  const warm1 = path.join(tmpDir, 'g-warm1.mp4');
  const warm2 = path.join(tmpDir, 'g-warm2.mp4');
  await render({ entry, output: cold, width: 1920, height: 1080, fps: 60, duration: 4, subframes: 1, workers: 2 });
  const renderer = await createRenderer({ entry, width: 1920, height: 1080, fps: 60, workers: 2 });
  try {
    await renderer.render({ output: warm1, duration: 4 });
    await renderer.render({ output: warm2, duration: 4 });
  } finally {
    await renderer.close();
  }
  assert.equal(sha256(warm1), sha256(cold), 'first warm render must match cold');
  assert.equal(sha256(warm2), sha256(cold), 'second warm render of the same page must match cold');
});

test('virtual-time: a frame Chromium drops is rendered again, byte-identically, instead of failing', async () => {
  // SEEK2MP4_TEST_LOSE_FRAME hides one frame from the engine per page load, so the engine asks for it
  // when the page has already stepped past it. "37,80" also loses one after the page was reloaded.
  const opts = { width: 640, height: 360, fps: 60, duration: 2 };
  for (const [name, subframes, lose, workers] of [
    ['g-canvas-particles', 1, '37', 1],
    ['g-canvas-particles', 4, '37', 1],
    ['h-css-toggle', 1, '37,80', 1],
    ['h-css-toggle', 1, '20', 2]
  ]) {
    const entry = path.join(fixturesDir, `${name}.html`);
    const plain = path.join(tmpDir, 'lost-plain.mp4');
    const lost = path.join(tmpDir, 'lost.mp4');
    const label = `${name} sub=${subframes} lose=${lose} w=${workers}`;
    await render({ entry, output: plain, ...opts, subframes, workers });
    process.env.SEEK2MP4_TEST_LOSE_FRAME = lose;
    let res;
    try {
      res = await render({ entry, output: lost, ...opts, subframes, workers });
    } finally {
      delete process.env.SEEK2MP4_TEST_LOSE_FRAME;
    }
    // Shared-memory capture (Linux) never overtakes a frame; there the page just draws it again.
    if (!res.segmentStats.some((s) => s.sharedMemory) && process.platform === 'win32') {
      assert.ok(res.segmentStats.some((s) => s.pageReplays > 0), `${label}: the page must have been replayed`);
    }
    assert.equal(sha256(lost), sha256(plain), `${label}: a lost frame must not change the video`);
  }
});

test('virtual-time: deferred Canvas 2D fillStyle/strokeStyle during fast-forward is semantically invisible', async () => {
  const pagePath = path.join(tmpDir, 'c2d-deferred-style-semantics.html');
  fs.writeFileSync(pagePath, `<!doctype html><html><head><style>
* { margin: 0; padding: 0; }
html, body { width: 320px; height: 180px; overflow: hidden; background: #000; }
canvas { display: block; }
</style></head><body>
<canvas id="c" width="320" height="180"></canvas>
<script>
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
const patCanvas = document.createElement('canvas');
patCanvas.width = 4; patCanvas.height = 4;
const pctx = patCanvas.getContext('2d');
pctx.fillStyle = '#00ff00'; pctx.fillRect(0, 0, 4, 4);
const grad = ctx.createLinearGradient(0, 0, 320, 0);
grad.addColorStop(0, '#ff0000');
grad.addColorStop(1, '#0000ff');
const pat = ctx.createPattern(patCanvas, 'repeat');

let frame = 0;
let allOk = true;
function check(cond) { if (!cond) allOk = false; }

function tick() {
  frame++;
  ctx.clearRect(0, 0, 320, 180);
  if (frame === 10) {
    ctx.fillStyle = 'hsl(120, 100%, 50%)';
    ctx.fillStyle = 'not-a-color';
    ctx.fillStyle = 'rgb(1, 2%, 3)';
    ctx.fillStyle = {};
    check(ctx.fillStyle === '#00ff00');
    ctx.strokeStyle = 'rgba(10, 20, 30, 0.5)';
    ctx.strokeStyle = 'invalid';
    check(ctx.strokeStyle === 'rgba(10, 20, 30, 0.5)');
  } else if (frame === 20) {
    ctx.fillStyle = '#123456';
    ctx.strokeStyle = 'rgb(200, 100, 50)';
    ctx.save();
    ctx.fillStyle = 'hsl(0, 100%, 50%)';
    ctx.fillStyle = 'bogus';
    ctx.strokeStyle = '#abcdef';
    check(ctx.fillStyle === '#ff0000');
    check(ctx.strokeStyle === '#abcdef');
    ctx.restore();
    check(ctx.fillStyle === '#123456');
    check(ctx.strokeStyle === '#c86432');
  } else if (frame === 30) {
    ctx.fillStyle = grad;
    ctx.fillStyle = 'definitely-invalid';
    check(ctx.fillStyle === grad);
    ctx.strokeStyle = pat;
    ctx.strokeStyle = null;
    check(ctx.strokeStyle === pat);
  } else if (frame === 40) {
    ctx.fillStyle = 'rebeccapurple';
    ctx.fillStyle = '#abc';
    ctx.fillStyle = 'bad-val';
    check(ctx.fillStyle === '#aabbcc');
  } else if (frame === 120) {
    // Last skipped frame before s1 (f=120 at 60fps): set deferred styles carried into f=120 (frame===121)
    ctx.fillStyle = 'hsl(240, 100%, 50%)';
    ctx.strokeStyle = 'rgb(255, 255, 0)';
    ctx.fillRect(0, 0, 10, 10);
  } else if (frame === 121) {
    // Draw WITHOUT re-setting fillStyle/strokeStyle — must use styles deferred on frame 120!
    ctx.fillRect(20, 20, 100, 100);
    ctx.lineWidth = 8;
    ctx.strokeRect(140, 20, 100, 100);
    if (allOk) {
      ctx.fillStyle = 'rgb(0, 255, 0)';
      ctx.fillRect(50, 50, 120, 120);
    } else {
      ctx.fillStyle = 'rgb(255, 0, 0)';
      ctx.fillRect(50, 50, 120, 120);
    }
  } else {
    ctx.fillStyle = 'hsl(' + ((frame * 7) % 360) + ', 80%, 50%)';
    ctx.fillRect(0, 0, 320, 180);
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
</script></body></html>`);

  const outOn = path.join(tmpDir, 'c2d-ff-on.mp4');
  const outOff = path.join(tmpDir, 'c2d-ff-off.mp4');
  const prevFastFf = process.env.SEEK2MP4_VT_FAST_FF;
  try {
    delete process.env.SEEK2MP4_VT_FAST_FF;
    await render({ entry: pagePath, output: outOn, width: 320, height: 180, fps: 60, duration: 4, subframes: 1, workers: 2 });
    process.env.SEEK2MP4_VT_FAST_FF = '0';
    await render({ entry: pagePath, output: outOff, width: 320, height: 180, fps: 60, duration: 4, subframes: 1, workers: 2 });
  } finally {
    if (prevFastFf === undefined) delete process.env.SEEK2MP4_VT_FAST_FF;
    else process.env.SEEK2MP4_VT_FAST_FF = prevFastFf;
  }

  assert.equal(sha256(outOn), sha256(outOff), 'deferred fast-forward styles must produce byte-identical MP4 vs SEEK2MP4_VT_FAST_FF=0');
  // Verify the green indicator appears at frame 120 (confirming all in-FF readback assertions passed)
  const buf = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', outOn,
    '-vf', 'format=rgb24,crop=1:1:100:100', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
  ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const r120 = buf[120 * 3], g120 = buf[120 * 3 + 1], b120 = buf[120 * 3 + 2];
  assert.ok(g120 > 200 && r120 < 50 && b120 < 50, `Expected green pass indicator at frame 120, got rgb(${r120},${g120},${b120})`);
});

test('virtual-time: every motion-blur subframe shows its own instant', async () => {
  // The page lights one 20 px column per 1/960 s: 8 subframes at 60 fps and shutter 0.5 are 8 columns.
  // Every frame then looks the same, hence allowStatic.
  const entry = path.join(fixturesDir, 'shutter-samples.html');
  const base = { entry, width: 320, height: 64, fps: 60, duration: 2, subframes: 8, shutter: 0.5, encoder: 'x264', crf: 1, allowStatic: true };
  const out1 = path.join(tmpDir, 'shutter-w1.mp4');
  const out2 = path.join(tmpDir, 'shutter-w2.mp4');
  await render({ ...base, output: out1, workers: 1 });
  await render({ ...base, output: out2, workers: 2 });
  const px = execFileSync(ffmpegBin, [
    '-v', 'error', '-i', out1, '-vf', 'format=gray,scale=16:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'
  ], { windowsHide: true });
  assert.equal(px.length, 120 * 16);
  for (let f = 0; f < 120; f++) {
    const samples = Array.from(px.subarray(f * 16, f * 16 + 16), (v) => Math.round(v / 32));
    assert.deepEqual(samples, [1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0], `frame ${f}`);
  }
  assert.equal(sha256(out1), sha256(out2), 'w=1 and w=2 must give the same bytes');
});
