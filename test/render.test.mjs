import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { probeNvenc, render, resolveFfmpeg } from '../dist/index.js';

const W = 540;
const H = 960;
const FPS = 30;

let tmpDir;
let ffmpegBin;
let indexHtml;
let asyncHtml;
let motionHtml;
let noSeekHtml;

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function probeVideoStream(filePath) {
  const res = spawnSync(ffmpegBin, ['-i', filePath], { encoding: 'utf8', windowsHide: true });
  const stderr = res.stderr || '';
  const streamLine = stderr.split(/\r?\n/).find((l) => /Stream #\d+:\d+.*Video:/i.test(l)) || '';
  return { streamLine, stderr };
}

function decodeRgbFrames(filePath, width, height) {
  const buf = execFileSync(
    ffmpegBin,
    ['-v', 'error', '-i', filePath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
    { maxBuffer: 256 * 1024 * 1024, windowsHide: true }
  );
  const frameSize = width * height * 3;
  assert.equal(buf.length % frameSize, 0, 'decoded byte length must be an exact multiple of frame size');
  return { buf, count: buf.length / frameSize, frameSize };
}

function sampleCenterRgb(buf, frameIdx, width, height) {
  const frameSize = width * height * 3;
  const cx = width >> 1;
  const cy = height >> 1;
  const off = frameIdx * frameSize + (cy * width + cx) * 3;
  return [buf[off], buf[off + 1], buf[off + 2]];
}

before(() => {
  ffmpegBin = resolveFfmpeg();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-test-'));

  // Encodes frame index i = Math.round(t * 30) into full-frame RGB:
  // R = (i * 3) % 240 + 8, G = ((i * 7) % 240) + 8, B = 240 - ((i * 2) % 220)
  indexHtml = path.join(tmpDir, 'index-color.html');
  fs.writeFileSync(indexHtml, `<!doctype html>
<html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;}</style></head>
<body id="b"><script>
  window.seek = (t) => {
    const i = Math.round(t * ${FPS});
    const r = ((i * 3) % 240) + 8;
    const g = ((i * 7) % 240) + 8;
    const b = 240 - ((i * 2) % 220);
    document.body.style.background = 'rgb(' + r + ',' + g + ',' + b + ')';
  };
</script></body></html>`);

  // Async seek resolving after a short timer.
  asyncHtml = path.join(tmpDir, 'async-color.html');
  fs.writeFileSync(asyncHtml, `<!doctype html>
<html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;}</style></head>
<body id="b"><script>
  window.seek = (t) => new Promise((resolve) => {
    setTimeout(() => {
      const i = Math.round(t * ${FPS});
      const r = ((i * 3) % 240) + 8;
      const g = ((i * 7) % 240) + 8;
      const b = 240 - ((i * 2) % 220);
      document.body.style.background = 'rgb(' + r + ',' + g + ',' + b + ')';
      resolve();
    }, 3);
  });
</script></body></html>`);

  // High-contrast white vertical bar moving rapidly across a black background.
  motionHtml = path.join(tmpDir, 'motion.html');
  fs.writeFileSync(motionHtml, `<!doctype html>
<html><head><style>
  html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000;}
  #bar{position:absolute;top:0;width:60px;height:100%;background:#fff;}
</style></head>
<body><div id="bar"></div><script>
  const bar = document.getElementById('bar');
  window.seek = (t) => {
    const x = Math.round((t / 2) * (${W} - 60));
    bar.style.left = x + 'px';
  };
</script></body></html>`);

  noSeekHtml = path.join(tmpDir, 'no-seek.html');
  fs.writeFileSync(noSeekHtml, '<!doctype html><html><body>no seek here</body></html>');
});

after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe('seek2mp4 render integration', () => {
  it('renders frame-accurately with h264, yuv420p, bt709, tv', async () => {
    const out = path.join(tmpDir, 'frame-acc.mp4');
    const res = await render({
      entry: indexHtml,
      output: out,
      width: W,
      height: H,
      fps: FPS,
      duration: 2,
      subframes: 1,
      workers: 1
    });
    assert.equal(res.frames, 60);
    assert.ok(res.outputBytes > 0);

    const { streamLine } = probeVideoStream(out);
    assert.match(streamLine, /h264/i, `expected h264 in: ${streamLine}`);
    assert.match(streamLine, /yuv420p/i, `expected yuv420p in: ${streamLine}`);
    assert.match(streamLine, /tv/i, `expected tv range in: ${streamLine}`);
    assert.match(streamLine, /bt709/i, `expected bt709 in: ${streamLine}`);

    const decoded = decodeRgbFrames(out, W, H);
    assert.equal(decoded.count, 60);
    for (let i = 0; i < 60; i++) {
      const [r, g, b] = sampleCenterRgb(decoded.buf, i, W, H);
      const er = ((i * 3) % 240) + 8;
      const eg = ((i * 7) % 240) + 8;
      const eb = 240 - ((i * 2) % 220);
      assert.ok(Math.abs(r - er) <= 4, `frame ${i} R=${r} expected ${er}`);
      assert.ok(Math.abs(g - eg) <= 4, `frame ${i} G=${g} expected ${eg}`);
      assert.ok(Math.abs(b - eb) <= 4, `frame ${i} B=${b} expected ${eb}`);
    }
  });

  it('selects h264_nvenc under encoder "auto" when ffmpeg can open it, and renders frame-accurately', async (t) => {
    const listed = spawnSync(ffmpegBin, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true });
    if (!/h264_nvenc/.test(listed.stdout || '')) {
      t.skip('this ffmpeg build has no h264_nvenc encoder');
      return;
    }
    const direct = spawnSync(ffmpegBin, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
      '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'
    ], { encoding: 'utf8', windowsHide: true });
    if (direct.status !== 0 || (direct.stderr || '').trim() !== '') {
      t.skip('h264_nvenc is listed but cannot open a session on this machine');
      return;
    }
    // The encoder works here, so the probe must say so and "auto" must not fall back silently.
    assert.equal(probeNvenc(ffmpegBin), true, 'probeNvenc must detect a working h264_nvenc');

    const out = path.join(tmpDir, 'nvenc-auto.mp4');
    const res = await render({ entry: indexHtml, output: out, width: W, height: H, fps: FPS, duration: 2, subframes: 1, workers: 2 });
    assert.equal(res.encoder, 'nvenc');
    assert.equal(res.frames, 60);
    const decoded = decodeRgbFrames(out, W, H);
    assert.equal(decoded.count, 60);
    for (let i = 0; i < 60; i++) {
      const [r, g, b] = sampleCenterRgb(decoded.buf, i, W, H);
      const er = ((i * 3) % 240) + 8;
      const eg = ((i * 7) % 240) + 8;
      const eb = 240 - ((i * 2) % 220);
      assert.ok(
        Math.abs(r - er) <= 4 && Math.abs(g - eg) <= 4 && Math.abs(b - eb) <= 4,
        `frame ${i} got ${r},${g},${b} expected ${er},${eg},${eb}`
      );
    }
  });

  it('produces byte-identical MP4 across runs and worker counts (auto + x264)', async () => {
    const outAuto1a = path.join(tmpDir, 'det-auto-w1a.mp4');
    const outAuto1b = path.join(tmpDir, 'det-auto-w1b.mp4');
    const outAuto2 = path.join(tmpDir, 'det-auto-w2.mp4');

    const base = { entry: motionHtml, width: W, height: H, fps: FPS, duration: 3, subframes: 1, segmentSeconds: 1.5 };
    await render({ ...base, output: outAuto1a, workers: 1 });
    await render({ ...base, output: outAuto1b, workers: 1 });
    await render({ ...base, output: outAuto2, workers: 2 });

    const h1a = sha256File(outAuto1a);
    const h1b = sha256File(outAuto1b);
    const h2 = sha256File(outAuto2);
    assert.equal(h1a, h1b, 'same config twice must produce identical SHA-256');
    assert.equal(h1a, h2, 'workers=1 vs workers=2 must produce identical SHA-256');

    const outX1 = path.join(tmpDir, 'det-x264-w1.mp4');
    const outX2 = path.join(tmpDir, 'det-x264-w2.mp4');
    const r1 = await render({ ...base, output: outX1, encoder: 'x264', workers: 1 });
    const r2 = await render({ ...base, output: outX2, encoder: 'x264', workers: 2 });
    assert.equal(r1.encoder, 'x264');
    assert.equal(r1.frames, 90);
    assert.equal(r2.frames, 90);
    assert.equal(sha256File(outX1), sha256File(outX2), 'x264 workers=1 vs workers=2 must produce identical SHA-256');
    assert.equal(decodeRgbFrames(outX1, W, H).count, 90);
  });

  it('produces intermediate motion-blur pixels with subframes=8 vs subframes=1', async () => {
    const out1 = path.join(tmpDir, 'blur-sub1.mp4');
    const out8 = path.join(tmpDir, 'blur-sub8.mp4');
    await render({ entry: motionHtml, output: out1, width: W, height: H, fps: FPS, duration: 2, subframes: 1, shutter: 0.9, workers: 1 });
    await render({ entry: motionHtml, output: out8, width: W, height: H, fps: FPS, duration: 2, subframes: 8, shutter: 0.9, workers: 1 });

    const d1 = decodeRgbFrames(out1, W, H);
    const d8 = decodeRgbFrames(out8, W, H);
    const countMid = (decoded) => {
      const f = 30; // middle frame
      const rowOff = f * decoded.frameSize + (H >> 1) * W * 3;
      let mid = 0;
      for (let x = 0; x < W; x++) {
        const v = decoded.buf[rowOff + x * 3];
        if (v > 30 && v < 225) mid++;
      }
      return mid;
    };
    const mid1 = countMid(d1);
    const mid8 = countMid(d8);
    assert.ok(mid8 > mid1 + 4, `expected subframes=8 to produce more intermediate pixels than subframes=1 (mid8=${mid8}, mid1=${mid1})`);
  });

  it('supports async window.seek(t) returning a Promise', async () => {
    const out = path.join(tmpDir, 'async-seek.mp4');
    const res = await render({
      entry: asyncHtml,
      output: out,
      width: W,
      height: H,
      fps: FPS,
      duration: 2,
      subframes: 1,
      workers: 1
    });
    assert.equal(res.frames, 60);
    const decoded = decodeRgbFrames(out, W, H);
    assert.equal(decoded.count, 60);
    for (let i = 0; i < 60; i++) {
      const [r, g, b] = sampleCenterRgb(decoded.buf, i, W, H);
      const er = ((i * 3) % 240) + 8;
      const eg = ((i * 7) % 240) + 8;
      const eb = 240 - ((i * 2) % 220);
      assert.ok(Math.abs(r - er) <= 4, `async frame ${i} R=${r} expected ${er}`);
      assert.ok(Math.abs(g - eg) <= 4, `async frame ${i} G=${g} expected ${eg}`);
      assert.ok(Math.abs(b - eb) <= 4, `async frame ${i} B=${b} expected ${eb}`);
    }
  });

  it('rejects invalid inputs and missing window.seek with clear messages', async () => {
    await assert.rejects(
      () => render({ entry: indexHtml, output: path.join(tmpDir, 'bad-w.mp4'), width: 541, height: H, fps: FPS, duration: 1 }),
      /even integer/i
    );
    await assert.rejects(
      () => render({ entry: indexHtml, output: path.join(tmpDir, 'bad-ff.mp4'), width: W, height: H, fps: FPS, duration: 1, ffmpegPath: path.join(tmpDir, 'nonexistent-ffmpeg.exe') }),
      /ffmpeg binary not found/i
    );
    await assert.rejects(
      () => render({ entry: noSeekHtml, output: path.join(tmpDir, 'no-seek.mp4'), width: W, height: H, fps: FPS, duration: 1, workers: 1 }),
      /window\.seek/i
    );
  });
});
