import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, describe, it, timed } from './parts.mjs';
import { assertSamePicture, comparePictures } from './same-picture.mjs';
import { chromiumArgsFor, createRenderer, getDaemonStatus, getGpuCapabilities, getGpuFingerprint, invalidateGpuCapsCache, nativeMfEncoder, probeNvenc, render, renderStream, renderViaDaemon, resolveFfmpeg, startDaemon, stopDaemon } from '../dist/index.js';
import { cpuBackendArgs, electronLaunchArgs, electronRuntimeStatus, electronSpawnEnv, resolveBackend, resolveElectronBinary } from '../dist/env.js';
import { runWorkerPool } from '../dist/pool.js';

// The portable CPU backend (non-Windows, or SEEK2MP4_BACKEND=cpu) has no D3D11 atlas, no native
// HLSL accumulator and no NVOF. Tests of those GPU-only paths skip there with this reason.
const cpuBackend = resolveBackend() === 'cpu';
const GPU_ONLY = 'needs the Windows Direct3D 11 GPU backend (running on the portable CPU backend)';

// Standalone Electron harnesses: on the CPU backend (no GPU) WebGL needs SwiftShader, and Linux needs
// the headless Ozone platform; the same switches seek2mp4's own workers get.
const harnessElectronArgs = () => (resolveBackend() === 'cpu' ? [...electronLaunchArgs('cpu'), ...cpuBackendArgs()] : []);
import { packageVersion } from '../dist/setup.js';

const { shmCaptureSupported } = createRequire(import.meta.url)('../electron/shm-frames.cjs');
// The encoder that writes the MP4 itself from VRAM on this machine, or null.
const directEncoderOf = (caps) => (caps.nvencAvailable ? 'nvenc' : nativeMfEncoder(caps));

const W = 540;
const H = 960;
const FPS = 30;

let tmpDir;
let ffmpegBin;
let indexHtml;
let asyncHtml;
let motionHtml;
let noSeekHtml;
let readySeekHtml;
let jitterHtml;
let videoPageHtml;
let remotionHtml;
let hyperframesHtml;
let remotionBundleHtml;
let hfCompositionHtml;

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// What each render's segments went through (stale paints, rewinds, compositor kicks), for a failed
// comparison: rare CI-only mismatches cannot be rerun with a debugger.
function segmentHistory(fileA, resA, fileB, resB) {
  const segs = (res) => (res?.segmentStats || []).slice().sort((x, y) => x.segIndex - y.segIndex)
    .map((st) => `s${st.segIndex}@w${st.worker} stale=${st.staleCaptures} rewinds=${st.rewinds} gaps=${st.captureGaps} kicks=${st.compositorKicks}`).join('; ');
  return `  ${path.basename(fileA)}: ${segs(resA)}\n  ${path.basename(fileB)}: ${segs(resB)}`;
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

// Frame-by-frame alignment of the fixture page's <video> vs the source reel.mp4 (160x90 gray crops):
// every output frame i must best-match source frame i (no duplicated / skipped / shifted video frames).
function assertReelVideoAlignment(outMp4, frames) {
  const reelSrcMp4 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'reel.mp4');
  const rw = 160, rh = 90, fsz = rw * rh;
  const decodeCrop = (file, cropVf) => execFileSync(ffmpegBin, [
    '-hide_banner', '-loglevel', 'error', '-i', file,
    '-vf', `${cropVf},scale=${rw}:${rh},format=gray`,
    '-frames:v', String(frames), '-f', 'rawvideo', 'pipe:1'
  ], { maxBuffer: 64 * 1024 * 1024 });

  // The page shows reel.mp4 full-frame at 1920x1080, so source and output share the same inner crop
  const innerCrop = 'crop=1868:1028:26:26';
  const srcBuf = decodeCrop(reelSrcMp4, innerCrop);
  const outBuf = decodeCrop(outMp4, innerCrop);
  assert.equal(srcBuf.length, frames * fsz);
  assert.equal(outBuf.length, frames * fsz);

  const frameMad = (a, ia, b, ib) => {
    let sum = 0;
    const oa = ia * fsz, ob = ib * fsz;
    for (let p = 0; p < fsz; p++) sum += Math.abs(a[oa + p] - b[ob + p]);
    return sum / fsz;
  };

  let totalMad = 0, maxMad = 0, realShifts = 0;
  for (let i = 0; i < frames; i++) {
    const exact = frameMad(outBuf, i, srcBuf, i);
    totalMad += exact;
    if (exact > maxMad) maxMad = exact;
    let best = exact, bestIdx = i;
    const lo = Math.max(0, i - 4), hi = Math.min(frames - 1, i + 4);
    for (let j = lo; j <= hi; j++) {
      if (j === i) continue;
      const m = frameMad(outBuf, i, srcBuf, j);
      if (m < best) { best = m; bestIdx = j; }
    }
    if (bestIdx !== i && (exact - best) > 1.5) realShifts++;
  }
  const avgMad = totalMad / frames;
  assert.equal(realShifts, 0, `expected 0 shifted/duplicated/skipped video frames across ${frames} frames, got ${realShifts}`);
  assert.ok(avgMad < 3.0, `expected avg video luma MAD < 3.0, got ${avgMad.toFixed(3)}`);
  assert.ok(maxMad < 5.0, `expected max video luma MAD < 5.0, got ${maxMad.toFixed(3)}`);

  // The 160x90 crops above cannot see sub-pixel geometry: a native video box one pixel too tall
  // (object-fit shifting the picture by half a pixel) passed them at 40 dB. Compare at full size.
  const psnrLog = spawnSync(ffmpegBin, [
    '-hide_banner', '-i', outMp4, '-i', reelSrcMp4, '-frames:v', String(frames),
    '-lavfi', '[0:v][1:v]psnr=shortest=1', '-f', 'null', '-'
  ], { encoding: 'utf8', windowsHide: true }).stderr;
  const psnrAvg = Number((/average:([\d.]+)/.exec(psnrLog) || [])[1]);
  assert.ok(psnrAvg >= 46, `expected full-resolution PSNR against reel.mp4 >= 46 dB, got ${psnrAvg}`);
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

  // Same motion as motion.html, but window.ready resolves after a random 0-1.5 s delay so that
  // workers finish loading, and connect back to the pool, in a random order.
  jitterHtml = path.join(tmpDir, 'motion-jitter.html');
  fs.writeFileSync(jitterHtml, fs.readFileSync(motionHtml, 'utf8').replace(
    '<script>',
    '<script>\n  window.ready = new Promise((r) => setTimeout(r, Math.random() * 1500));'
  ));

  noSeekHtml = path.join(tmpDir, 'no-seek.html');
  fs.writeFileSync(noSeekHtml, '<!doctype html><html><body>no seek here</body></html>');

  // Defines window.seek only after window.ready resolves, later than the 3 s post-load grace period.
  // Deterministic 2s 30fps test MP4 with red -> green color change at t = 1s for <video> auto-seek test.
  const clipMp4 = path.join(tmpDir, 'clip.mp4');
  execFileSync(
    ffmpegBin,
    [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0xe02020:s=256x256:r=30:d=1',
      '-f', 'lavfi', '-i', 'color=c=0x20d040:s=256x256:r=30:d=1',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-movflags', '+faststart',
      clipMp4
    ],
    { windowsHide: true }
  );

  // Page with NO window.seek: only a <video> + seeked listener + CSS @keyframes animation.
  videoPageHtml = path.join(tmpDir, 'video-page.html');
  fs.writeFileSync(videoPageHtml, `<!doctype html>
<html><head><style>
  html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#101018;}
  video{display:block;width:100%;height:50%;object-fit:fill;}
  #bar{position:absolute;left:0;bottom:0;height:20px;width:100%;background:#38bdf8;transform-origin:left;transform:scaleX(0);}
  #anim{position:absolute;left:0;top:55%;width:80px;height:80px;background:#f59e0b;animation:slide 2s linear forwards;}
  @keyframes slide{from{transform:translateX(0px)}to{transform:translateX(400px)}}
</style></head><body>
  <video id="v" src="clip.mp4" controls preload="metadata"></video>
  <div id="anim"></div>
  <div id="bar"></div>
  <script>
    const v = document.getElementById('v');
    const bar = document.getElementById('bar');
    v.addEventListener('seeked', () => { bar.style.transform = 'scaleX(' + Math.min(1, v.currentTime / 2) + ')'; });
  </script>
</body></html>`);

  // Remotion-style page exposing window.remotion_setFrame(frame).
  remotionHtml = path.join(tmpDir, 'remotion-page.html');
  fs.writeFileSync(remotionHtml, `<!doctype html>
<html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;}</style></head>
<body><script>
  window.remotion_setFrame = (frame) => {
    const r = ((frame * 3) % 240) + 8;
    const g = ((frame * 7) % 240) + 8;
    const b = 240 - ((frame * 2) % 220);
    document.body.style.background = 'rgb(' + r + ',' + g + ',' + b + ')';
  };
</script></body></html>`);

  // Hyperframes-style page exposing window.__hf.seek(t).
  hyperframesHtml = path.join(tmpDir, 'hyperframes-page.html');
  fs.writeFileSync(hyperframesHtml, `<!doctype html>
<html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;}</style></head>
<body><script>
  window.__hf = {
    seek: (t) => {
      const i = Math.round(t * ${FPS});
      const r = ((i * 3) % 240) + 8;
      const g = ((i * 7) % 240) + 8;
      const b = 240 - ((i * 2) % 220);
      document.body.style.background = 'rgb(' + r + ',' + g + ',' + b + ')';
    }
  };
</script></body></html>`);

  // A stand-in for a Remotion bundle (npx remotion bundle): the same index.html markers and window
  // protocol as Remotion 4 (bundle modes, compositions, calculateMetadata, delayRender via
  // remotion_renderReady, remotion_setFrame(frame, composition, attempt)). Like React in a real
  // bundle, it commits a frame a few ms after Remotion released it and reports that to the DevTools hook. Without the render globals it boots "Studio" (magenta) like a real bundle.
  remotionBundleHtml = path.join(tmpDir, 'remotion-bundle', 'index.html');
  fs.mkdirSync(path.dirname(remotionBundleHtml), { recursive: true });
  fs.writeFileSync(remotionBundleHtml, `<!doctype html>
<html><head><style>html,body{margin:0}</style></head><body>
<script>window.remotion_staticBase = '/public';</script>
<script>window.siteVersion = '12'; window.remotion_version = '4.0.0';</script>
<div id="video-container"></div>
<script>
(() => {
  const rendering = window.process && window.process.env && window.process.env.NODE_ENV === 'production'
    && window.remotion_puppeteerTimeout !== undefined;
  let handles = 0;
  const delayRender = () => { handles++; window.remotion_renderReady = false; return handles; };
  const continueRender = () => { if (--handles === 0) window.remotion_renderReady = true; };
  window.remotion_renderReady = true;
  const reactRoot = { pendingLanes: 0 };
  const commit = () => { reactRoot.pendingLanes = 0; window.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(1, reactRoot); };
  const comps = {
    Swatch: { width: ${W}, height: ${H}, fps: 30, durationInFrames: 30, defaultProps: { base: 0 } },
    Other: { width: 640, height: 360, fps: 30, durationInFrames: 30, defaultProps: {} }
  };
  const container = document.getElementById('video-container');
  let mode = { type: 'index' };
  let registered = false;
  if (!rendering) { container.style.cssText = 'position:absolute;inset:0;background:rgb(255,0,255)'; return; }
  window.remotion_setBundleMode = (m) => {
    mode = m;
    const h = delayRender();
    setTimeout(() => {
      if (m.type === 'evaluation') registered = true;
      if (m.type === 'composition') {
        const props = JSON.parse(m.serializedResolvedPropsWithSchema);
        const frames = {};
        container.style.cssText = 'position:absolute;inset:0;background:rgb(0,0,0)';
        const paint = (f) => {
          const i = f + props.base;
          container.style.background = 'rgb(' + (((i * 3) % 240) + 8) + ',' + (((i * 7) % 240) + 8) + ',' + (240 - ((i * 2) % 220)) + ')';
        };
        paint(0);
        commit();
        window.remotion_setFrame = (f, comp, attempt) => {
          if (comp !== m.compositionName || attempt !== 1) throw new Error('bad setFrame args');
          const id = delayRender();
          reactRoot.pendingLanes = 32;
          requestAnimationFrame(() => {
            continueRender(id);
            setTimeout(() => { paint(f); commit(); }, 4);
          });
        };
      }
      requestAnimationFrame(() => continueRender(h));
    }, 20);
  };
  window.remotion_getCompositionNames = () => {
    if (!registered) throw new Error('Unexpectedly did not have a CompositionManager');
    return Object.keys(comps);
  };
  window.remotion_calculateComposition = async (id) => {
    const c = comps[id];
    const inputProps = JSON.parse(window.remotion_inputProps || '{}');
    return { ...c, id, serializedResolvedPropsWithCustomSchema: JSON.stringify({ ...c.defaultProps, ...inputProps }) };
  };
})();
</script></body></html>`);

  // A HyperFrames composition as \`hyperframes init\` writes it: it registers a paused GSAP-style
  // timeline in window.__timelines without creating it (HyperFrames' runtime normally does), and
  // a .clip that is only visible from 0.5 s to 0.8 s.
  hfCompositionHtml = path.join(tmpDir, 'hf-composition.html');
  fs.writeFileSync(hfCompositionHtml, `<!doctype html>
<html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}
#bg{position:absolute;inset:0}#late{position:absolute;left:0;top:0;width:50%;height:50%;background:#fff}</style></head>
<body><div id="root" data-composition-id="main" data-start="0" data-duration="1">
<div id="bg"></div><div id="late" class="clip" data-start="0.5" data-duration="0.3"></div></div>
<script>
  const bg = document.getElementById('bg');
  const tl = { t: 0, pause() {}, totalTime(t) {
    const i = Math.round(t * ${FPS});
    bg.style.background = 'rgb(' + (((i * 3) % 240) + 8) + ',' + (((i * 7) % 240) + 8) + ',' + (240 - ((i * 2) % 220)) + ')';
  } };
  window.__timelines["main"] = tl;
</script></body></html>`);

  readySeekHtml = path.join(tmpDir, 'ready-seek.html');
  fs.writeFileSync(readySeekHtml, `<!doctype html>
<html><head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;}</style></head>
<body><script>
  window.ready = new Promise((resolve) => setTimeout(() => {
    window.seek = (t) => {
      const i = Math.round(t * ${FPS});
      document.body.style.background = 'rgb(' + (((i * 3) % 240) + 8) + ',' + (((i * 7) % 240) + 8) + ',' + (240 - ((i * 2) % 220)) + ')';
    };
    resolve();
  }, 3500));
</script></body></html>`);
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
    // The same bytes are what users normally get on a page like this one. Other bytes for the same
    // picture may happen once in a while, so this fails only when it happens three times in a row.
    const base = { entry: motionHtml, width: W, height: H, fps: FPS, duration: 3, subframes: 1, segmentSeconds: 1.5 };
    const expectSameBytes = async (name, runs) => {
      const all = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const files = [];
        for (const [i, opts] of runs.entries()) {
          files.push(path.join(tmpDir, `det-${name}-${attempt}-${i}.mp4`));
          const res = await render({ ...base, ...opts, output: files[i] });
          assert.equal(res.frames, 90);
          if (opts.encoder) assert.equal(res.encoder, opts.encoder);
        }
        const same = files.slice(1).map((f) => assertSamePicture(f, files[0], `${name}: ${JSON.stringify(runs)}`).bytes);
        if (same.every(Boolean)) return files;
        all.push(files.map(sha256File));
      }
      return assert.fail(`${name}: other bytes three times in a row for ${JSON.stringify(runs)}\n${JSON.stringify(all, null, 1)}`);
    };
    await expectSameBytes('auto', [{ workers: 1 }, { workers: 1 }, { workers: 2 }]);
    const [x264] = await expectSameBytes('x264', [{ encoder: 'x264', workers: 1 }, { encoder: 'x264', workers: 2 }]);
    assert.equal(decodeRgbFrames(x264, W, H).count, 90);
  });

  it('stays stable and deterministic with more workers than 2 and many short segments', async () => {
    // Regression: worker sockets used to bind to pool slots in connection order, so when workers
    // connected out of spawn order a shutdown reached the wrong process
    // ("Worker N exited unexpectedly with code 0"). jitterHtml shuffles the connection order.
    const base = { entry: jitterHtml, width: W, height: H, fps: FPS, duration: 3, subframes: 1, segmentSeconds: 0.25 };
    const ref = path.join(tmpDir, 'many-w1.mp4');
    await render({ ...base, output: ref, workers: 1 });
    for (let run = 0; run < 3; run++) {
      const out = path.join(tmpDir, `many-w6-${run}.mp4`);
      const res = await render({ ...base, output: out, workers: 6 });
      assert.equal(res.workers, 6);
      assert.equal(res.frames, 90);
      assert.equal(res.segmentStats.length, res.segments);
      assert.equal(res.segmentStats.reduce((n, s) => n + s.frames, 0), res.frames);
      assert.ok(res.segmentStats.every((s) => s.worker >= 0 && s.worker < 6 && s.runMs > 0));
      assert.match(res.gpuRenderer, /\S/);
      assertSamePicture(out, ref, `workers=6 run ${run} must match workers=1`);
    }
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

  it('atlas mode matches the normal render on flat content, for 1 and 2 workers (subframes=8)', { skip: cpuBackend && GPU_ONLY }, async () => {
    const outNormal = path.join(tmpDir, 'atlas-normal.mp4');
    const outAtlas1 = path.join(tmpDir, 'atlas-w1.mp4');
    const outAtlas2 = path.join(tmpDir, 'atlas-w2.mp4');
    const base = { entry: motionHtml, width: W, height: H, fps: FPS, duration: 2, subframes: 8, shutter: 0.9, segmentSeconds: 1 };
    await render({ ...base, output: outNormal, workers: 1 });
    const a1 = await render({ ...base, output: outAtlas1, workers: 1, atlas: true });
    const a2 = await render({ ...base, output: outAtlas2, workers: 2, atlas: true });
    assert.equal(a1.frames, 2 * FPS);
    assert.equal(a2.frames, 2 * FPS);
    // No gradients on this page, so where GPU raster tiles start does not change any pixel.
    assertSamePicture(outAtlas1, outNormal, 'atlas render must match the normal render on flat content');
    assertSamePicture(outAtlas2, outAtlas1, 'atlas render must not depend on the worker count');
  });

  it('rejects atlas mode for an http(s) entry', async () => {
    await assert.rejects(
      render({ entry: 'http://127.0.0.1:9/page.html', output: path.join(tmpDir, 'atlas-http.mp4'), width: W, height: H, fps: FPS, duration: 1, subframes: 8, atlas: true }),
      cpuBackend ? /local file entry|--atlas needs the Windows GPU backend/ : /local file entry/
    );
  });

  it('rejects --atlas and --nvof with a clear message on the portable CPU backend', { skip: !cpuBackend && 'only runs on the CPU backend' }, async () => {
    const base = { entry: motionHtml, width: W, height: H, fps: FPS, duration: 1 };
    await assert.rejects(render({ ...base, output: path.join(tmpDir, 'cpu-atlas.mp4'), subframes: 8, atlas: true }), /--atlas needs the Windows GPU backend/);
    await assert.rejects(render({ ...base, output: path.join(tmpDir, 'cpu-nvof.mp4'), blurMode: 'optical-flow' }), /optical-flow.*needs the Windows GPU backend/);
  });

  it('fails with a clear message when neither the engine nor ffmpeg encodes a segment (issue #4)', async () => {
    // The parent passes no ffmpeg command when it expects the engine to encode. If it was wrong about the
    // GPU, the worker dropped every frame, reported success, and render() ended in "ENOENT ... seg-0000.mp4".
    const dir = fs.mkdtempSync(path.join(tmpDir, 'no-encoder-'));
    await assert.rejects(runWorkerPool({
      electronBin: resolveElectronBinary(), url: pathToFileURL(indexHtml).href, width: W, height: H, fps: FPS, subframes: 1,
      encoder: 'x264', ditherSeed: 1, chromiumArgs: chromiumArgsFor({}), workers: 1, tmpDir: dir,
      segments: [{ index: 0, startFrame: 0, frames: 2, times: [0, 1 / FPS], outputPath: path.join(dir, 'seg-0000.mp4'), ffmpegArgs: [] }]
    }), /"x264" encoder did not start on ".+", and this render was started without ffmpeg/);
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
    const t0 = Date.now();
    await assert.rejects(
      () => render({ entry: noSeekHtml, output: path.join(tmpDir, 'no-seek.mp4'), width: W, height: H, fps: FPS, duration: 1, workers: 1 }),
      /window\.seek\(t\) is not defined/i
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 15000, `missing window.seek should fail fast, took ${elapsed} ms`);
  });

  it('waits for window.ready when window.seek is defined asynchronously', async () => {
    const out = path.join(tmpDir, 'ready-seek.mp4');
    const res = await render({ entry: readySeekHtml, output: out, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
    assert.equal(res.frames, 30);
    const decoded = decodeRgbFrames(out, W, H);
    assert.equal(decoded.count, 30);
    for (const i of [0, 29]) {
      const [r, g, b] = sampleCenterRgb(decoded.buf, i, W, H);
      assert.ok(Math.abs(r - (((i * 3) % 240) + 8)) <= 4, `ready frame ${i} R=${r}`);
      assert.ok(Math.abs(g - (((i * 7) % 240) + 8)) <= 4, `ready frame ${i} G=${g}`);
      assert.ok(Math.abs(b - (240 - ((i * 2) % 220))) <= 4, `ready frame ${i} B=${b}`);
    }
  });

  it('auto-renders HTML5 <video> + WAAPI pages without window.seek deterministically across workers', async () => {
    const out1 = path.join(tmpDir, 'video-w1.mp4');
    const out2 = path.join(tmpDir, 'video-w2.mp4');
    const base = { entry: videoPageHtml, width: W, height: H, fps: FPS, duration: 2, subframes: 1, segmentSeconds: 1 };
    const r1 = await render({ ...base, output: out1, workers: 1 });
    const r2 = await render({ ...base, output: out2, workers: 2 });
    assert.equal(r1.frames, 60);
    assert.equal(r2.frames, 60);
    assertSamePicture(out1, out2, '<video> page must show the same picture across workers=1 vs workers=2');

    const decoded = decodeRgbFrames(out1, W, H);
    // Sample top quarter (inside <video>): frame 5 should be red (~224,32,32), frame 45 should be green (~32,208,64).
    const sampleAt = (frameIdx, x, y) => {
      const off = frameIdx * decoded.frameSize + (y * W + x) * 3;
      return [decoded.buf[off], decoded.buf[off + 1], decoded.buf[off + 2]];
    };
    const [rEarly, gEarly] = sampleAt(5, W >> 1, H >> 2);
    const [rLate, gLate] = sampleAt(45, W >> 1, H >> 2);
    assert.ok(rEarly > 180 && gEarly < 80, `expected red video frame at f=5, got R=${rEarly} G=${gEarly}`);
    assert.ok(gLate > 160 && rLate < 80, `expected green video frame at f=45, got R=${rLate} G=${gLate}`);
  });

  // Until 0.2.10 every clip was drawn over the whole page, upright, where it was at the start.
  it('keeps a clip under what lies on it, and moves, turns and fades it with the page', async () => {
    const run = (...args) => execFileSync(ffmpegBin, ['-v', 'error', '-y', ...args], { windowsHide: true });
    run('-f', 'lavfi', '-i', 'color=red:s=160x90:r=30:d=1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', path.join(tmpDir, 'red.mp4'));
    // A 200x100 clip at 100,100 with a green tape at 130,120 (40x40), which is on none of its corners.
    const page = (css, script = '', attrs = '') => `<!doctype html><style>html,body{margin:0;height:100%;overflow:hidden;background:#000}
      .card{position:absolute;left:100px;top:100px;width:200px;height:100px}video{display:block;width:100%;height:100%;object-fit:fill}
      .tape{position:absolute;left:30px;top:20px;width:40px;height:40px;background:#0f0}${css}</style>
      <div class="card"><video src="red.mp4" muted ${attrs}></video><div class="tape"></div></div>${script}`;
    const seek = (code) => `<script>const v = document.querySelector('video'), card = document.querySelector('.card'); window.seek = (t) => { ${code} };</script>`;
    const RED = [255, 0, 0]; const GREEN = [0, 255, 0]; const BLACK = [0, 0, 0];
    const cases = [
      ['still', page(''), [[150, 140, GREEN], [250, 150, RED], [90, 150, BLACK]]],
      ['css', page('.card{animation:m 1s linear both}@keyframes m{to{left:300px}}'), [[250, 140, GREEN], [380, 150, RED], [150, 150, BLACK]]],
      ['raf', page('', '<script>requestAnimationFrame(function f(n) { document.querySelector(".card").style.left = `${100 + n / 5}px`; requestAnimationFrame(f); });</script>'), [[250, 140, GREEN], [380, 150, RED], [150, 150, BLACK]]],
      // A quarter turn about its middle (200,150): 100 wide, 200 high. Its tape goes to 190..230, 80..120.
      ['turned', page('', seek("card.style.transform = 'rotate(90deg)'")), [[210, 100, GREEN], [200, 230, RED], [120, 150, BLACK]]],
      ['faded', page('.half{opacity:.5}', seek("v.classList.toggle('half', t > 0.2)")), [[150, 140, GREEN], [250, 150, [128, 0, 0]]]],
      ['hidden', page('.gone{visibility:hidden}', seek("v.classList.toggle('gone', t > 0.2)")), [[150, 140, GREEN], [250, 150, BLACK]]],
      // The card has no position, so it would not cut off a positioned picture. Its corner is at 100,100.
      ['round', page('body{padding:100px}.card{overflow:hidden;border-radius:40px}.tape{display:none}').replaceAll(/position:absolute;left:\d+px;top:\d+px;/g, ''), [[104, 104, BLACK], [150, 150, RED]]],
      ['grid', page('.card{display:grid}.card>*{grid-area:1/1;min-height:0}.tape{position:static;margin:20px 0 0 30px}'), [[150, 140, GREEN], [250, 150, RED]]]
    ];
    for (const [name, html, points] of cases) {
      const entry = path.join(tmpDir, `over-${name}.html`);
      const out = path.join(tmpDir, `over-${name}.mp4`);
      fs.writeFileSync(entry, html);
      await render({ entry, output: out, width: W, height: H, fps: 30, duration: 0.8, workers: 1 });
      const { buf, frameSize } = decodeRgbFrames(out, W, H);
      for (const [x, y, want] of points) {
        const o = 15 * frameSize + (y * W + x) * 3; // at 0.5 s
        const got = [...buf.subarray(o, o + 3)];
        assert.ok(got.every((c, k) => Math.abs(c - want[k]) < 40), `${name}: ${got} at ${x},${y}, want ${want}`);
      }
    }
  });

  // Chromium waited for the first picture of a <video> that seek2mp4 had hidden by then. The first page,
  // which takes the poster of its clip away, stood still for 2 s in every worker until the window was
  // resized, and sometimes for good. The others show what a hidden <video> must not change.
  it('hides a clip it draws itself before Chromium waits for it, and the page does not notice', async () => {
    execFileSync(ffmpegBin, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=160x90:r=30:d=1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', path.join(tmpDir, 'plain.mp4')], { windowsHide: true });
    const page = (video, script) => `<!doctype html><style>html,body{margin:0;height:100%;background:#000}video{display:block;width:100%;height:100%;object-fit:fill}</style><video id="v" muted ${video}></video><script>${script}</script>`;
    const cases = {
      poster: page('src="plain.mp4" poster="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"',
        "v.addEventListener('loadedmetadata', () => v.removeAttribute('poster')); window.seek = (t) => { v.currentTime = t; };"),
      // While the page loads and in window.seek, as GSAP's autoAlpha does.
      reads: page('src="plain.mp4"', `const shown = () => getComputedStyle(v).visibility === 'visible' && getComputedStyle(v).getPropertyValue('visibility') === 'visible';
        const atLoad = shown(); window.seek = (t) => { v.style.opacity = atLoad && shown() ? 1 : 0; v.currentTime = t; };`),
      // Without a file: Chromium has to draw this one.
      stream: page('autoplay', `const c = document.createElement('canvas'); const x = c.getContext('2d'); const draw = () => { x.fillStyle = '#f00'; x.fillRect(0, 0, 300, 150); };
        draw(); v.srcObject = c.captureStream(); setInterval(draw, 16); window.seek = draw;`)
    };
    for (const [name, html] of Object.entries(cases)) {
      const entry = path.join(tmpDir, `hidden-${name}.html`);
      const out = path.join(tmpDir, `hidden-${name}.mp4`);
      fs.writeFileSync(entry, html);
      const { segmentStats } = await render({ entry, output: out, width: W, height: H, fps: 30, duration: 0.4, workers: 2, segmentSeconds: 0.2 });
      if (name === 'poster') assert.deepEqual(segmentStats.map((s) => s.compositorKicks), segmentStats.map(() => 0), 'no worker stood still');
      const { buf, frameSize, count } = decodeRgbFrames(out, W, H);
      assert.equal(count, 12);
      for (let i = 0; i < count; i++) {
        const o = i * frameSize + ((H >> 1) * W + (W >> 1)) * 3;
        const [r, g, b] = buf.subarray(o, o + 3);
        assert.ok(r > 200 && g < 60 && b < 60, `${name}, frame ${i}: ${[r, g, b]}, want red`);
      }
    }
  });

  // Four clips that turn from white to their own colour after 0.5 s; the page shows 0.2 s of each from there.
  it('shows the right piece of each clip when the page seeks its clips itself', async () => {
    const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];
    colors.forEach((c, k) => execFileSync(ffmpegBin, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=white:s=160x90:r=30:d=0.5', '-f', 'lavfi', '-i',
      `color=0x${c.map((x) => x.toString(16).padStart(2, '0')).join('')}:s=160x90:r=30:d=1`, '-filter_complex', '[0][1]concat,format=yuv420p', '-c:v', 'libx264', path.join(tmpDir, `cut${k}.mp4`)], { windowsHide: true }));
    const setup = {
      all: `const vs = [0, 1, 2, 3].map((k) => { const v = add(k); v.style.display = 'none'; return v; });
        const show = (k, s) => { vs.forEach((v, n) => { v.style.display = n === k ? 'block' : 'none'; }); vs[k].currentTime = s; };`, // waits for nothing
      made: `let v = null, now = -1; const show = async (k, s) => { if (k !== now) { if (v) v.remove(); v = add(now = k); await on(v, 'loadeddata'); } await go(v, s); };`,
      switched: `const v = add(0); let now = 0; const show = async (k, s) => { if (k !== now) { v.src = 'cut' + (now = k) + '.mp4'; await on(v, 'loadeddata'); } await go(v, s); };`
    };
    for (const [name, code] of Object.entries(setup)) {
      const entry = path.join(tmpDir, `cuts-${name}.html`);
      fs.writeFileSync(entry, `<!doctype html><style>html,body{margin:0;height:100%;overflow:hidden;background:#000}video{position:absolute;inset:0;width:100%;height:100%;object-fit:fill}</style><body><script>
        const on = (v, e) => new Promise((r) => v.addEventListener(e, r, { once: true }));
        const add = (k) => { const v = document.createElement('video'); v.muted = true; v.src = 'cut' + k + '.mp4'; document.body.append(v); return v; };
        const go = (v, s) => { const p = on(v, 'seeked'); v.currentTime = s; return p; };
        ${code}
        window.seek = (t) => { const k = Math.min(3, Math.floor(t * 5 + 1e-6)); return show(k, 0.51 + t - k / 5); };</script>`);
      const files = [];
      for (const workers of [1, 2]) {
        const out = path.join(tmpDir, `cuts-${name}-${workers}.mp4`);
        await render({ entry, output: out, width: W, height: H, fps: 30, duration: 0.8, workers, segmentSeconds: 0.4 });
        files.push(out);
        const { buf, frameSize, count } = decodeRgbFrames(out, W, H);
        assert.equal(count, 24);
        for (let i = 0; i < count; i++) {
          const o = i * frameSize + ((H >> 1) * W + (W >> 1)) * 3;
          const got = [...buf.subarray(o, o + 3)];
          const want = colors[Math.floor(i / 6)];
          assert.ok(got.every((c, k) => Math.abs(c - want[k]) < 40), `${name}, ${workers} worker(s), frame ${i}: ${got}, want ${want}`);
        }
      }
      assertSamePicture(files[0], files[1], `${name}: the same video with one worker and with two`);
    }
  });

  // The native NVDEC driver would draw the first one lying down and stop early in the second.
  it('turns a rotated clip and plays a fragmented one to its end', async () => {
    const run = (...args) => execFileSync(ffmpegBin, ['-v', 'error', '-y', ...args], { windowsHide: true });
    const clip = (name) => path.join(tmpDir, name);
    run('-f', 'lavfi', '-i', 'color=red:s=128x64:r=30:d=1', '-f', 'lavfi', '-i', 'color=blue:s=128x64:r=30:d=1', '-filter_complex', '[0][1]hstack,format=yuv420p', '-c:v', 'libx264', clip('flat.mp4'));
    run('-display_rotation', '-90', '-i', clip('flat.mp4'), '-c', 'copy', clip('rotated.mp4'));
    run('-f', 'lavfi', '-i', 'color=red:s=128x64:r=30:d=1', '-f', 'lavfi', '-i', 'color=blue:s=128x64:r=30:d=1', '-filter_complex', '[0][1]concat,format=yuv420p', '-c:v', 'libx264', '-bf', '0', '-g', '15', '-movflags', 'frag_keyframe+empty_moov', clip('fragments.mp4'));
    const isRed = ([r, g, b]) => r > 180 && g < 90 && b < 90;
    const isBlue = ([r, g, b]) => b > 180 && r < 90 && g < 90;
    for (const name of ['rotated', 'fragments']) {
      const entry = path.join(tmpDir, `${name}.html`);
      fs.writeFileSync(entry, `<!doctype html><style>html,body{margin:0;height:100%;overflow:hidden;background:#000}video{display:block;width:100%;height:100%;object-fit:fill}</style><video src="${name}.mp4" muted></video>`);
      const out = path.join(tmpDir, `${name}-out.mp4`);
      await render({ entry, output: out, width: W, height: H, fps: FPS, duration: name === 'rotated' ? 0.5 : 2, workers: 1 });
      const decoded = decodeRgbFrames(out, W, H);
      const at = (i, y) => { const o = i * decoded.frameSize + (y * W + (W >> 1)) * 3; return [...decoded.buf.subarray(o, o + 3)]; };
      if (name === 'rotated') assert.ok(isRed(at(10, H >> 2)) && isBlue(at(10, (H * 3) >> 2)), `rotated: ${at(10, H >> 2)} above ${at(10, (H * 3) >> 2)}`);
      else assert.ok(isRed(at(28, H >> 1)) && isBlue(at(31, H >> 1)) && isBlue(at(59, H >> 1)), `fragments: ${at(28, H >> 1)}, ${at(31, H >> 1)}, ${at(59, H >> 1)}`);
    }
  });

  // Two output frames per video frame: the first frames of each segment reuse the video frame the
  // segment warm-up already drew. macOS GPU capture dropped the <video> on those frames.
  it('keeps the <video> in the first frames of every segment when output fps is twice the clip fps', async () => {
    const out1 = path.join(tmpDir, 'video-60-w1.mp4');
    const out2 = path.join(tmpDir, 'video-60-w2.mp4');
    const base = { entry: videoPageHtml, width: W, height: H, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1 };
    await render({ ...base, output: out1, workers: 1 });
    await render({ ...base, output: out2, workers: 2 });
    for (const out of [out1, out2]) {
      const decoded = decodeRgbFrames(out, W, H);
      assert.equal(decoded.count, 120);
      for (const i of [0, 1, 2, 60, 61, 62]) {
        const off = i * decoded.frameSize + ((H >> 2) * W + (W >> 1)) * 3;
        const [r, g] = [decoded.buf[off], decoded.buf[off + 1]];
        const ok = i < 60 ? r > 180 && g < 80 : g > 160 && r < 80;
        assert.ok(ok, `${path.basename(out)} frame ${i}: expected ${i < 60 ? 'red' : 'green'} video, got R=${r} G=${g}`);
      }
    }
    assertSamePicture(out1, out2, '<video> page must show the same picture across workers=1 vs workers=2 at 60 fps');
  });

  it('auto-adapts Remotion (remotion_setFrame) and Hyperframes (__hf.seek) pages', async () => {
    const outRem = path.join(tmpDir, 'remotion.mp4');
    const outHf = path.join(tmpDir, 'hyperframes.mp4');
    await render({ entry: remotionHtml, output: outRem, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
    await render({ entry: hyperframesHtml, output: outHf, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
    assertSamePicture(outRem, outHf, 'Remotion and Hyperframes adapters must show the same picture for the same colours');
    const decoded = decodeRgbFrames(outRem, W, H);
    for (const i of [0, 15, 29]) {
      const [r, g, b] = sampleCenterRgb(decoded.buf, i, W, H);
      assert.ok(Math.abs(r - (((i * 3) % 240) + 8)) <= 4, `adapter frame ${i} R=${r}`);
      assert.ok(Math.abs(g - (((i * 7) % 240) + 8)) <= 4, `adapter frame ${i} G=${g}`);
      assert.ok(Math.abs(b - (240 - ((i * 2) % 220))) <= 4, `adapter frame ${i} B=${b}`);
    }
  });

  it('fails instead of writing blank canvases when Chromium loses a canvas context', async () => {
    const page = (name, script) => {
      const file = path.join(tmpDir, `context-${name}.html`);
      fs.writeFileSync(file, `<!doctype html><body style="margin:0;background:#000"><canvas id="g" width="100" height="100"></canvas><canvas id="c" width="100" height="100"></canvas><script>
        const g = document.getElementById('g'), c = document.getElementById('c'), gl = g.getContext('webgl'), c2d = c.getContext('2d');
        const spare = () => { const x = document.createElement('canvas').getContext('webgl'); x.clear(16384); return x; };
        const keep = [];
        const draw = (t) => { gl.clearColor(1, t % 1, 0, 1); gl.clear(16384); c2d.fillStyle = 'rgb(0,' + Math.round(t * 200) + ',255)'; c2d.fillRect(0, 0, 100, 100); };
        ${script}</script></body>`);
      return { entry: file, output: path.join(tmpDir, `context-${name}.mp4`), width: W, height: H, fps: FPS, duration: 0.5, workers: 1 };
    };
    const lost = (name, script) => page(name, `let done; window.seek = (t) => { if (t > 0.2 && !done) { done = true; ${script} } draw(t); };`);
    const cases = [
      [lost('webgl', "g.dispatchEvent(new Event('webglcontextlost'));"), /lost the WebGL context/],
      [lost('2d', "c.dispatchEvent(new Event('contextlost'));"), /lost the 2D context/],
      [lost('many', 'for (let i = 0; i < 17; i++) keep.push(spare());'), /more than 16 WebGL contexts/]
    ];
    for (const [options, message] of cases) {
      await assert.rejects(render(options), message);
      assert.ok(!fs.existsSync(options.output), 'no video is left behind');
    }
    // Not a loss: contexts the page releases itself, and 2D canvases too large for Chromium.
    const fine = page('fine', `for (const [w, h] of [[0, 0], [100000, 10], [70000, 70000], [16385, 16384]]) { const x = document.createElement('canvas'); x.width = w; x.height = h; const o = x.getContext('2d'); o.fillRect(0, 0, 5, 5); keep.push(o); }
      for (let i = 0; i < 3; i++) spare().getExtension('WEBGL_lose_context').loseContext(); window.seek = draw;`);
    assert.equal((await render(fine)).frames, 15);
  });

  it('encodes through ffmpeg when the driver\'s Media Foundation encoder cannot start', (t) => {
    if (nativeMfEncoder() === null) return t.skip('needs an AMD or Intel GPU');
    // In a process of its own: after a failed start, that process does not try the encoder again.
    const page = path.join(tmpDir, 'mf-fail.html');
    fs.writeFileSync(page, '<!doctype html><body style="margin:0;background:#123"><div id="b" style="width:40px;height:40px;background:#fa0"></div><script>window.seek=(t)=>{document.getElementById("b").style.transform="translateX("+t*50+"px)"};</script></body>');
    const script = `import { createRenderer, render } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
      const size = { width: ${W}, height: ${H}, fps: 30 }, job = (n) => ({ entry: ${JSON.stringify(page)}, output: ${JSON.stringify(tmpDir)} + '/mf-fail-' + n + '.mp4', duration: 1 });
      const out = [];
      if (process.argv[1] === 'warm') {
        const r = await createRenderer({ entry: job(0).entry, ...size, workers: 1 });
        for (const n of [1, 2]) out.push(await r.render(job(n)));
        await r.close();
      } else out.push(await render({ ...size, ...job(0), workers: 1 }));
      console.log(JSON.stringify(out.map((r) => [r.frames, r.muxer])));`;
    for (const mode of ['cold', 'warm']) {
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, mode], { encoding: 'utf8', env: { ...process.env, SEEK2MP4_AMF: '0', SEEK2MP4_TEST_MF_FAIL: '1' } });
      assert.equal(res.status, 0, res.stderr);
      const jobs = JSON.parse(res.stdout.trim().split('\n').pop());
      assert.deepEqual(jobs.map((j) => j[0]), mode === 'warm' ? [30, 30] : [30]);
      assert.equal(res.stderr.match(/could not start/g)?.length, 1, 'one warning, for the first failure');
    }
  });

  it('falls back Direct AMF -> Media Foundation -> ffmpeg when encoders cannot start', (t) => {
    if (nativeMfEncoder() !== 'amf') return t.skip('needs an AMD GPU');
    const page = path.join(tmpDir, 'amf-fail.html');
    fs.writeFileSync(page, '<!doctype html><body style="margin:0;background:#123"><div id="b" style="width:40px;height:40px;background:#fa0"></div><script>window.seek=(t)=>{document.getElementById("b").style.transform="translateX("+t*50+"px)"};</script></body>');
    const script = `import { createRenderer, render } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
      const size = { width: ${W}, height: ${H}, fps: 30 }, job = (n) => ({ entry: ${JSON.stringify(page)}, output: ${JSON.stringify(tmpDir)} + '/amf-fail-' + process.argv[2] + '-' + n + '.mp4', duration: 1 });
      const out = [];
      if (process.argv[1] === 'warm') {
        const r = await createRenderer({ entry: job(0).entry, ...size, workers: 1 });
        for (const n of [1, 2]) out.push(await r.render(job(n)));
        await r.close();
      } else out.push(await render({ ...size, ...job(0), workers: 1 }));
      console.log(JSON.stringify(out.map((r) => [r.frames, r.muxer, r.gpuRenderer])));`;
    for (const [label, extraEnv, expectedWarns] of [
      ['amf-only', { SEEK2MP4_TEST_AMF_FAIL: '1' }, 1],
      ['amf-and-mf', { SEEK2MP4_TEST_AMF_FAIL: '1', SEEK2MP4_TEST_MF_FAIL: '1' }, 2]
    ]) {
      for (const mode of ['cold', 'warm']) {
        const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, mode, label], {
          encoding: 'utf8',
          env: { ...process.env, ...extraEnv }
        });
        assert.equal(res.status, 0, `${label}/${mode}: ${res.stderr}`);
        const jobs = JSON.parse(res.stdout.trim().split('\n').pop());
        assert.deepEqual(jobs.map((j) => j[0]), mode === 'warm' ? [30, 30] : [30]);
        assert.equal(res.stderr.match(/could not start/g)?.length, expectedWarns, `${label}/${mode}: ${res.stderr}`);
      }
    }
  });

  it('renders the same video when Chromium\'s GPU process dies on the way, and fails after the third death', async () => {
    // SEEK2MP4_TEST_KILL_GPU kills the real GPU process. The green is drawn once, when the page
    // loads, so a page that went on without being loaded again would miss it.
    const draw = `const g = document.getElementById('g').getContext('webgl'), c = document.getElementById('c').getContext('2d');
      c.fillStyle = '#0f0'; c.fillRect(0, 0, 100, 100);
      const draw = (t) => { g.clearColor(1, t % 1, 0, 1); g.clear(16384); c.fillStyle = '#fff'; c.fillRect(0, 20, 100, 20); c.fillStyle = 'rgb(0,0,' + Math.round(t * 100) + ')'; c.fillRect(Math.round(t * 60) % 100, 20, 4, 20); };`;
    const page = (name, run) => {
      const file = path.join(tmpDir, `gpu-death-${name}.html`);
      fs.writeFileSync(file, `<!doctype html><body style="margin:0;background:#123"><canvas id="g" width="100" height="100"></canvas><canvas id="c" width="100" height="100"></canvas><script>${draw}${run}</script></body>`);
      return file;
    };
    const seek = page('seek', 'window.seek = draw;');
    const vt = page('vt', 'requestAnimationFrame(function f(t) { draw(t / 1000); requestAnimationFrame(f); });');
    const kill = async (at, options) => {
      process.env.SEEK2MP4_TEST_KILL_GPU = at;
      try { return await render(options); } finally { delete process.env.SEEK2MP4_TEST_KILL_GPU; }
    };
    const options = (entry, name, more) => ({ entry, output: path.join(tmpDir, `gpu-death-${name}.mp4`), width: W, height: H, fps: 30, duration: 2, segmentSeconds: 1, workers: 1, ...more });
    for (const [entry, at, more] of [
      [seek, '11', {}],
      [seek, '9,14', { subframes: 4 }],
      [seek, '30', {}], // the last frame of the first segment
      [vt, '11', {}]
    ]) {
      const label = `${path.basename(entry)} kill=${at}`;
      const plain = options(entry, 'plain', more), killed = options(entry, 'killed', more);
      await render(plain);
      const res = await kill(at, killed);
      assert.ok(res.segmentStats.some((s) => s.pageReplays > 0), `${label}: the page must have been loaded again`);
      assertSamePicture(killed.output, plain.output, `${label}: the video must not change`);
    }
    const often = options(seek, 'often', {});
    await assert.rejects(kill('5,10,15', often), /GPU process died 3 times/);
    assert.ok(!fs.existsSync(often.output), 'no video is left behind');
  });

  it('drives a Remotion bundle with the render protocol: composition choice, props, delayRender', async () => {
    // Two compositions and none chosen: a clear error instead of rendering the Studio UI.
    await assert.rejects(
      render({ entry: remotionBundleHtml, output: path.join(tmpDir, 'rb-none.mp4'), width: W, height: H, fps: 30, duration: 1, workers: 1 }),
      /2 compositions \(Swatch, Other\)\. Choose one with --composition/
    );
    await assert.rejects(
      render({ entry: remotionBundleHtml, output: path.join(tmpDir, 'rb-size.mp4'), width: W, height: H, fps: 30, duration: 1, workers: 1, remotion: { composition: 'Other' } }),
      /"Other" is 640x360; render it with --width 640 --height 360/
    );
    const out = path.join(tmpDir, 'rb.mp4');
    // 60 fps output of a 30 fps composition: output frame i shows composition frame floor(i / 2).
    const res = await render({
      entry: remotionBundleHtml, output: out, width: W, height: H, fps: 60, duration: 1, workers: 2, segmentSeconds: 0.5,
      remotion: { composition: 'Swatch', props: { base: 5 } }
    });
    assert.equal(res.frames, 60);
    const decoded = decodeRgbFrames(out, W, H);
    for (let i = 0; i < 60; i++) {
      const c = Math.floor(i / 2) + 5;
      const [r, g, b] = sampleCenterRgb(decoded.buf, i, W, H);
      assert.ok(Math.abs(r - (((c * 3) % 240) + 8)) <= 4 && Math.abs(g - (((c * 7) % 240) + 8)) <= 4
        && Math.abs(b - (240 - ((c * 2) % 220))) <= 4, `bundle frame ${i}: expected composition frame ${c - 5} (+5), got ${r},${g},${b}`);
    }
  });

  it('drives a HyperFrames composition without its runtime: __timelines and clip windows', async () => {
    const out = path.join(tmpDir, 'hf-comp.mp4');
    await render({ entry: hfCompositionHtml, output: out, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
    const decoded = decodeRgbFrames(out, W, H);
    const at = (i, x, y) => { const o = i * decoded.frameSize + (y * W + x) * 3; return [decoded.buf[o], decoded.buf[o + 1], decoded.buf[o + 2]]; };
    for (const i of [0, 10, 29]) {
      const [r, g, b] = at(i, (W * 3) >> 2, (H * 3) >> 2);
      assert.ok(Math.abs(r - (((i * 3) % 240) + 8)) <= 4 && Math.abs(g - (((i * 7) % 240) + 8)) <= 4
        && Math.abs(b - (240 - ((i * 2) % 220))) <= 4, `timeline frame ${i} got ${r},${g},${b}`);
    }
    // The clip covers 0.5-0.8 s: frames 15..23 at 30 fps.
    for (const [i, visible] of [[14, false], [15, true], [23, true], [24, false]]) {
      const [r, g, b] = at(i, W >> 3, H >> 3);
      assert.equal(r > 240 && g > 240 && b > 240, visible, `clip visibility at frame ${i}: ${r},${g},${b}`);
    }
  });

  it('renders the default motion-reel benchmark deterministically across worker counts', async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const reelEntry = path.join(repoRoot, 'examples', 'motion-reel', 'index.html');
    const out1 = path.join(tmpDir, 'reel-bench-w1.mp4');
    const out2 = path.join(tmpDir, 'reel-bench-w2.mp4');
    const base = { entry: reelEntry, width: 1280, height: 720, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1 };
    const r1 = await render({ ...base, output: out1, workers: 1 });
    const r2 = await render({ ...base, output: out2, workers: 2 });
    assert.equal(r1.frames, 120);
    assert.equal(r2.frames, 120);
    assert.equal(r1.segmentStats.reduce((n, s) => n + s.rewinds, 0), 0);
    assert.equal(r2.segmentStats.reduce((n, s) => n + s.rewinds, 0), 0);
    assertSamePicture(out1, out2, 'motion-reel benchmark must show the same picture across workers=1 vs workers=2');
  });

  it('native D3D11 HLSL compute matches WebGL2 fallback bit-for-bit (subframes=8)', { skip: cpuBackend && GPU_ONLY }, async () => {
    const outWebgl = path.join(tmpDir, 'parity-webgl.mp4');
    const outNativeYuv = path.join(tmpDir, 'parity-native-yuv.mp4');
    const outNativeNvenc = path.join(tmpDir, 'parity-native-nvenc.mp4');
    const prevBackend = process.env.SEEK2MP4_BACKEND;
    const prevNvenc = process.env.SEEK2MP4_NVENC;
    const prevMf = process.env.SEEK2MP4_MF;
    try {
      process.env.SEEK2MP4_BACKEND = 'webgl';
      delete process.env.SEEK2MP4_NVENC;
      const rWebgl = await render({ entry: indexHtml, output: outWebgl, width: W, height: H, fps: FPS, duration: 1, subframes: 8, workers: 1 });
      // Native capture, encoded through ffmpeg like the WebGL2 render: no Direct NVENC, no Direct QuickSync.
      process.env.SEEK2MP4_BACKEND = 'native';
      process.env.SEEK2MP4_NVENC = 'ffmpeg';
      process.env.SEEK2MP4_MF = '0';
      const rNativeYuv = await render({ entry: indexHtml, output: outNativeYuv, width: W, height: H, fps: FPS, duration: 1, subframes: 8, workers: 1 });
      delete process.env.SEEK2MP4_NVENC;
      if (prevMf === undefined) delete process.env.SEEK2MP4_MF; else process.env.SEEK2MP4_MF = prevMf;
      const rNativeNvenc = await render({ entry: indexHtml, output: outNativeNvenc, width: W, height: H, fps: FPS, duration: 1, subframes: 8, workers: 1 });
      assert.equal(rWebgl.frames, 30);
      assert.equal(rNativeYuv.frames, 30);
      assert.equal(rNativeNvenc.frames, 30);
      assertSamePicture(outNativeYuv, outWebgl, 'native D3D11 HLSL YUV420p must match WebGL2 fallback');
      assert.match(rNativeNvenc.gpuRenderer, /D3D11 Native/i);
      const decoded = decodeRgbFrames(outNativeNvenc, W, H);
      assert.equal(decoded.count, 30);
    } finally {
      if (prevBackend === undefined) delete process.env.SEEK2MP4_BACKEND; else process.env.SEEK2MP4_BACKEND = prevBackend;
      if (prevNvenc === undefined) delete process.env.SEEK2MP4_NVENC; else process.env.SEEK2MP4_NVENC = prevNvenc;
      if (prevMf === undefined) delete process.env.SEEK2MP4_MF; else process.env.SEEK2MP4_MF = prevMf;
    }
  });

  it('renders hardware NVOF optical-flow motion blur deterministically across worker counts', async (t) => {
    const caps = getGpuCapabilities();
    if (!caps.nvofAvailable) {
      t.skip('Hardware NVIDIA Optical Flow (nvofapi64.dll) unavailable on this machine');
      return;
    }
    const outCrisp = path.join(tmpDir, 'nvof-crisp.mp4');
    const out1 = path.join(tmpDir, 'nvof-w1.mp4');
    const out2 = path.join(tmpDir, 'nvof-w2.mp4');
    await render({ entry: motionHtml, output: outCrisp, width: W, height: H, fps: FPS, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    const base = { entry: motionHtml, width: W, height: H, fps: FPS, duration: 2, blurMode: 'optical-flow', shutter: 0.9, segmentSeconds: 1 };
    const r1 = await render({ ...base, output: out1, workers: 1 });
    const r2 = await render({ ...base, output: out2, workers: 2 });
    assert.equal(r1.frames, 60);
    assert.equal(r2.frames, 60);
    assert.equal(r1.blurMode, 'optical-flow');
    assert.match(r1.gpuRenderer, /NVOF/i);
    assertSamePicture(out1, out2, 'NVOF optical-flow output must show the same picture across workers=1 vs workers=2');

    const crisp = decodeRgbFrames(outCrisp, W, H);
    const blurred = decodeRgbFrames(out1, W, H);
    const countIntermediate = (dec) => {
      const f = 15;
      const y = H >> 1;
      let mid = 0;
      for (let x = 0; x < W; x++) {
        const off = f * dec.frameSize + (y * W + x) * 3;
        const r = dec.buf[off];
        if (r > 40 && r < 200) mid++;
      }
      return mid;
    };
    const crispMid = countIntermediate(crisp);
    const nvofMid = countIntermediate(blurred);
    assert.ok(nvofMid > crispMid + 3, `expected NVOF blur edge to have more intermediate pixels than crisp (crisp=${crispMid}, nvof=${nvofMid})`);
  });

  it('renders compute-shader optical-flow motion blur deterministically across worker counts', async (t) => {
    const caps = getGpuCapabilities({ live: true });
    if (!caps.computeFlowAvailable) {
      t.skip('D3D11 compute-shader optical flow unavailable on this machine');
      return;
    }
    const prev = process.env.SEEK2MP4_FLOW_SOURCE;
    process.env.SEEK2MP4_FLOW_SOURCE = 'compute';
    try {
      const outCrisp = path.join(tmpDir, 'csflow-crisp.mp4');
      const out1 = path.join(tmpDir, 'csflow-w1.mp4');
      const out2 = path.join(tmpDir, 'csflow-w2.mp4');
      await render({ entry: motionHtml, output: outCrisp, width: W, height: H, fps: FPS, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
      const base = { entry: motionHtml, width: W, height: H, fps: FPS, duration: 2, blurMode: 'optical-flow', shutter: 0.9, segmentSeconds: 1 };
      const r1 = await render({ ...base, output: out1, workers: 1 });
      const r2 = await render({ ...base, output: out2, workers: 2 });
      assert.equal(r1.frames, 60);
      assert.equal(r2.frames, 60);
      assert.equal(r1.blurMode, 'optical-flow');
      assert.match(r1.gpuRenderer, /Compute Flow/i);
      assertSamePicture(out1, out2, 'Compute-flow output must show the same picture across workers=1 vs workers=2');
      const crisp = decodeRgbFrames(outCrisp, W, H);
      const blurred = decodeRgbFrames(out1, W, H);
      const countIntermediate = (dec) => {
        const f = 15;
        const y = H >> 1;
        let mid = 0;
        for (let x = 0; x < W; x++) {
          const off = f * dec.frameSize + (y * W + x) * 3;
          const r = dec.buf[off];
          if (r > 40 && r < 200) mid++;
        }
        return mid;
      };
      const crispMid = countIntermediate(crisp);
      const csMid = countIntermediate(blurred);
      assert.ok(csMid > crispMid + 3, `expected compute-flow blur edge to have more intermediate pixels than crisp (crisp=${crispMid}, cs=${csMid})`);
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_FLOW_SOURCE;
      else process.env.SEEK2MP4_FLOW_SOURCE = prev;
    }
  });

  it('auto-scales default workers to utilize all detected NVENC engines (SEEK2MP4_NVENC_ENGINES=3)', async (t) => {
    if (!probeNvenc(ffmpegBin)) {
      t.skip('h264_nvenc not available on this machine');
      return;
    }
    const prev = process.env.SEEK2MP4_NVENC_ENGINES;
    const out1 = path.join(tmpDir, 'nvenc3-w1.mp4');
    const outAuto = path.join(tmpDir, 'nvenc3-auto.mp4');
    try {
      const r1 = await render({ entry: indexHtml, output: out1, width: W, height: H, fps: FPS, duration: 3, subframes: 1, segmentSeconds: 1, workers: 1, encoder: 'nvenc' });
      process.env.SEEK2MP4_NVENC_ENGINES = '3';
      const rAuto = await render({ entry: indexHtml, output: outAuto, width: W, height: H, fps: FPS, duration: 3, subframes: 1, segmentSeconds: 1, encoder: 'nvenc' });
      assert.equal(rAuto.nvencEngines, 3);
      assert.equal(rAuto.workers, 3);
      assert.equal(rAuto.frames, r1.frames);
      assertSamePicture(outAuto, out1, 'auto multi-NVENC render must show the same picture to workers=1');
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_NVENC_ENGINES;
      else process.env.SEEK2MP4_NVENC_ENGINES = prev;
    }
  });

  it('muxes Direct NVENC output natively (+faststart, zero-ffmpeg) with bit-for-bit decoded parity vs ffmpeg', async (t) => {
    const enc = directEncoderOf(getGpuCapabilities());
    if (!enc) {
      t.skip('No direct encoder (Direct NVENC or Direct QuickSync) on this machine');
      return;
    }
    const outNative = path.join(tmpDir, 'mux-native.mp4');
    const outFfmpeg = path.join(tmpDir, 'mux-ffmpeg.mp4');
    const prevMux = process.env.SEEK2MP4_MUX;
    try {
      delete process.env.SEEK2MP4_MUX;
      const outDirectW1 = path.join(tmpDir, 'mux-direct-w1.mp4');
      const rNatW1 = await render({ entry: indexHtml, output: outDirectW1, width: W, height: H, fps: FPS, duration: 2, segmentSeconds: 1, workers: 1, encoder: enc });
      const rNat = await render({ entry: indexHtml, output: outNative, width: W, height: H, fps: FPS, duration: 2, segmentSeconds: 1, workers: 2, encoder: enc });
      assert.equal(rNatW1.muxer, 'direct-stream');
      assert.equal(rNat.muxer, 'direct-stream');
      assert.equal(rNat.frames, 60);
      assertSamePicture(outDirectW1, outNative, 'direct-stream must show the same picture across workers=1 vs 2');
      // Top-level boxes must have moov before mdat (+faststart)
      const buf = fs.readFileSync(outNative);
      const boxes = [];
      for (let off = 0; off + 8 <= buf.length;) {
        let sz = buf.readUInt32BE(off);
        const type = buf.subarray(off + 4, off + 8).toString('ascii');
        if (sz === 1) sz = Number(buf.readBigUInt64BE(off + 8));
        boxes.push(type);
        off += sz;
      }
      assert.equal(boxes[0], 'ftyp');
      assert.equal(boxes[1], 'moov');
      assert.equal(boxes[boxes.length - 1], 'mdat');

      process.env.SEEK2MP4_MUX = 'ffmpeg';
      const rFf = await render({ entry: indexHtml, output: outFfmpeg, width: W, height: H, fps: FPS, duration: 2, segmentSeconds: 1, workers: 2, encoder: enc });
      assert.equal(rFf.muxer, 'ffmpeg');

      const dNat = decodeRgbFrames(outNative, W, H);
      const dFf = decodeRgbFrames(outFfmpeg, W, H);
      assert.equal(dNat.count, 60);
      assert.ok(dNat.buf.equals(dFf.buf), 'native-mp4 decoded pixels must match ffmpeg mux bit-for-bit');
    } finally {
      if (prevMux === undefined) delete process.env.SEEK2MP4_MUX;
      else process.env.SEEK2MP4_MUX = prevMux;
    }
  });

  it('keeps workers warm across multiple createRenderer() jobs (same + navigated URL) with byte-identical output', async () => {
    const outCold1 = path.join(tmpDir, 'warm-cold1.mp4');
    const outCold2 = path.join(tmpDir, 'warm-cold2.mp4');
    const outWarm1 = path.join(tmpDir, 'warm-run1.mp4');
    const outWarm2 = path.join(tmpDir, 'warm-run2.mp4');
    const outWarmNav = path.join(tmpDir, 'warm-nav.mp4');

    const rCold1 = await render({ entry: indexHtml, output: outCold1, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
    await render({ entry: motionHtml, output: outCold2, width: W, height: H, fps: FPS, duration: 1, workers: 1 });

    const renderer = await createRenderer({ entry: indexHtml, width: W, height: H, fps: FPS, workers: 1 });
    try {
      const r1 = await renderer.render({ output: outWarm1, duration: 1 });
      const r2 = await renderer.render({ output: outWarm2, duration: 1 });
      const rNav = await renderer.render({ entry: motionHtml, output: outWarmNav, duration: 1 });
      assert.equal(r1.frames, rCold1.frames);
      assert.equal(r2.frames, rCold1.frames);
      assert.equal(rNav.frames, 30);
      assertSamePicture(outWarm1, outCold1, 'warm run 1 must match cold render');
      assertSamePicture(outWarm2, outCold1, 'warm run 2 must match cold render');
      assertSamePicture(outWarmNav, outCold2, 'navigated warm job must match cold render');
    } finally {
      await renderer.close();
    }
  });

  it('supports Temporal Frame Atlas (--atlas with subframes=1 and --nvof) deterministically across workers', { skip: cpuBackend && GPU_ONLY }, async (t) => {
    const outSub1W1 = path.join(tmpDir, 'tatlas-sub1-w1.mp4');
    const outSub1W2 = path.join(tmpDir, 'tatlas-sub1-w2.mp4');
    const base1 = { entry: indexHtml, width: W, height: H, fps: FPS, duration: 2, subframes: 1, atlas: true, segmentSeconds: 1 };
    const r1 = await render({ ...base1, output: outSub1W1, workers: 1 });
    const r2 = await render({ ...base1, output: outSub1W2, workers: 2 });
    assert.equal(r1.frames, 60);
    assert.equal(r2.frames, 60);
    assertSamePicture(outSub1W1, outSub1W2, 'Temporal Frame Atlas sub=1 must show the same picture across workers=1 vs 2');

    const caps = getGpuCapabilities();
    if (!caps.nvofAvailable) return;
    const outOf1 = path.join(tmpDir, 'tatlas-nvof-w1.mp4');
    const outOf2 = path.join(tmpDir, 'tatlas-nvof-w2.mp4');
    const baseOf = { entry: motionHtml, width: W, height: H, fps: FPS, duration: 2, blurMode: 'optical-flow', shutter: 0.9, atlas: true, segmentSeconds: 1 };
    const ro1 = await render({ ...baseOf, output: outOf1, workers: 1 });
    const ro2 = await render({ ...baseOf, output: outOf2, workers: 2 });
    assert.equal(ro1.frames, 60);
    assert.equal(ro2.frames, 60);
    assertSamePicture(outOf1, outOf2, 'Temporal Frame Atlas --nvof must show the same picture across workers=1 vs 2');
  });

  it('renders deterministically with NVENC preset "fast"', async (t) => {
    const enc = directEncoderOf(getGpuCapabilities());
    if (!enc) {
      t.skip('No direct encoder (Direct NVENC or Direct QuickSync) on this machine');
      return;
    }
    const out1 = path.join(tmpDir, 'preset-fast-w1.mp4');
    const out2 = path.join(tmpDir, 'preset-fast-w2.mp4');
    const base = { entry: indexHtml, width: W, height: H, fps: FPS, duration: 2, segmentSeconds: 1, encoder: enc, preset: 'fast' };
    const r1 = await render({ ...base, output: out1, workers: 1 });
    const r2 = await render({ ...base, output: out2, workers: 2 });
    assert.equal(r1.frames, 60);
    assertSamePicture(out1, out2, 'preset=fast must show the same picture across workers=1 vs 2');
  });

  it('streams live Fragmented MP4 via renderStream(), warm renderer.renderStream(), and CLI -o - with bit-for-bit decoded parity', async (t) => {
    const enc = directEncoderOf(getGpuCapabilities());
    if (!enc) {
      t.skip('No direct encoder (Direct NVENC or Direct QuickSync) on this machine');
      return;
    }
    const outClassic = path.join(tmpDir, 'stream-classic.mp4');
    const outFmp4 = path.join(tmpDir, 'stream-live.fmp4');
    const outWarmFmp4 = path.join(tmpDir, 'stream-warm.fmp4');
    const outStdoutFmp4 = path.join(tmpDir, 'stream-stdout.fmp4');

    await render({ entry: indexHtml, output: outClassic, width: W, height: H, fps: FPS, duration: 2, segmentSeconds: 1, workers: 2, encoder: enc });

    // 1. Cold renderStream()
    const chunks = [];
    const { stream, done } = renderStream({ entry: indexHtml, width: W, height: H, fps: FPS, duration: 2, segmentSeconds: 1, workers: 2, encoder: enc });
    stream.on('data', (c) => chunks.push(c));
    const endP = new Promise((res, rej) => { stream.once('end', res); stream.once('error', rej); });
    const [sRes] = await Promise.all([done, endP]);
    assert.equal(sRes.muxer, 'fmp4-stream');
    assert.equal(sRes.frames, 60);
    assert.ok(chunks.length >= 3, `expected init + >=2 media fragments, got ${chunks.length}`);
    const fmp4Buf = Buffer.concat(chunks);
    fs.writeFileSync(outFmp4, fmp4Buf);

    // Verify ISO-BMFF fMP4 box sequence: ftyp -> moov -> moof -> mdat -> moof -> mdat
    const fboxes = [];
    for (let o = 0; o + 8 <= fmp4Buf.length;) {
      let sz = fmp4Buf.readUInt32BE(o);
      const ty = fmp4Buf.subarray(o + 4, o + 8).toString('ascii');
      if (sz === 1) sz = Number(fmp4Buf.readBigUInt64BE(o + 8));
      fboxes.push(ty); o += sz;
    }
    // Default CMAF chunkFrames=15 splits 2x30-frame segments into 4 moof+mdat live fragments!
    assert.deepEqual(fboxes, ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat', 'moof', 'mdat', 'moof', 'mdat']);

    // 2. Warm renderer.renderStream() must match cold renderStream() byte-for-byte
    const renderer = await createRenderer({ entry: indexHtml, width: W, height: H, fps: FPS, workers: 2, encoder: enc });
    try {
      const wChunks = [];
      const ws = renderer.renderStream({ duration: 2, segmentSeconds: 1 });
      ws.stream.on('data', (c) => wChunks.push(c));
      const wEnd = new Promise((res, rej) => { ws.stream.once('end', res); ws.stream.once('error', rej); });
      const [wRes] = await Promise.all([ws.done, wEnd]);
      assert.equal(wRes.muxer, 'fmp4-stream');
      fs.writeFileSync(outWarmFmp4, Buffer.concat(wChunks));
      assertSamePicture(outWarmFmp4, outFmp4, 'warm renderer.renderStream() must match cold renderStream()');
    } finally {
      await renderer.close();
    }

    // 3. Bit-for-bit decoded pixel parity vs classic direct-stream MP4
    const dClassic = decodeRgbFrames(outClassic, W, H);
    const dFmp4 = decodeRgbFrames(outFmp4, W, H);
    assert.equal(dFmp4.count, 60);
    assert.ok(dClassic.buf.equals(dFmp4.buf), 'fMP4 decoded pixels must match classic MP4 bit-for-bit');

    // 4. CLI -o - live stdout streaming
    const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
    const stdoutBuf = execFileSync(process.execPath, [
      cliPath, 'render', indexHtml, '-o', '-',
      '--width', String(W), '--height', String(H), '--fps', String(FPS), '--duration', '2', '--segment-seconds', '1', '--workers', '2'
    ], { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, SEEK2MP4_SKIP_SETUP_CHECK: '1' } });
    fs.writeFileSync(outStdoutFmp4, stdoutBuf);
    assertSamePicture(outStdoutFmp4, outFmp4, 'CLI -o - stdout fMP4 must match renderStream()');
  });

  it('streams CMAF chunks as offset slices of one per-segment SHM (chunkFrames 8 and 15) byte-identically, releasing every segment SHM after done', async (t) => {
    const enc = directEncoderOf(getGpuCapabilities());
    if (!enc) {
      t.skip('No direct encoder (Direct NVENC or Direct QuickSync) on this machine');
      return;
    }
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const reelHtml = path.join(repoRoot, 'test', 'fixtures', 'video.html');
    const RW = 960, RH = 540;
    // ~15-25 KB per 540p frame -> 8-frame chunks land at SHM offsets well past 64 KB and not granularity-aligned,
    // exercising readShmBuffer(name, bytes, offset) view alignment to dwAllocationGranularity.
    const base = { entry: reelHtml, width: RW, height: RH, fps: 60, duration: 2, segmentSeconds: 1, workers: 2, encoder: enc, preset: 'fast' };
    const outClassic = path.join(tmpDir, 'cmaf-slice-classic.mp4');
    await render({ ...base, output: outClassic });
    const dClassic = decodeRgbFrames(outClassic, RW, RH);
    assert.equal(dClassic.count, 120);

    const collect = async (opts) => {
      const parts = [];
      const { stream, done } = renderStream({ ...base, ...opts });
      stream.on('data', (c) => parts.push(c));
      const endP = new Promise((res, rej) => { stream.once('end', res); stream.once('error', rej); });
      const [res] = await Promise.all([done, endP]);
      assert.equal(res.muxer, 'fmp4-stream');
      return Buffer.concat(parts);
    };
    const mdatSizes = (buf) => {
      const out = [];
      for (let o = 0; o + 8 <= buf.length;) {
        let sz = buf.readUInt32BE(o);
        const ty = buf.subarray(o + 4, o + 8).toString('ascii');
        if (sz === 1) sz = Number(buf.readBigUInt64BE(o + 8));
        if (ty === 'mdat') out.push(sz - 8);
        o += sz;
      }
      return out;
    };

    let slice8 = null;
    for (const cf of [8, 15]) {
      const buf = await collect({ chunkFrames: cf });
      const perSeg = Math.ceil(60 / cf);
      const mdats = mdatSizes(buf);
      assert.equal(mdats.length, 2 * perSeg, `chunkFrames=${cf}: expected ${2 * perSeg} media fragments`);
      // Offset of the last chunk inside segment 0's SHM must be past the first 64 KB allocation granule and unaligned.
      const lastOff = mdats.slice(0, perSeg - 1).reduce((a, b) => a + b, 0);
      assert.ok(lastOff > 65536 && lastOff % 65536 !== 0, `chunkFrames=${cf}: last chunk SHM offset ${lastOff} must be > 64 KB and unaligned`);
      const f = path.join(tmpDir, `cmaf-slice-cf${cf}.fmp4`);
      fs.writeFileSync(f, buf);
      const d = decodeRgbFrames(f, RW, RH);
      assert.equal(d.count, 120);
      assert.ok(d.buf.equals(dClassic.buf), `chunkFrames=${cf}: fMP4 decoded pixels must match classic MP4 bit-for-bit`);
      if (cf === 8) slice8 = buf;
    }

    // Legacy one-SHM-per-chunk path (SEEK2MP4_CMAF_SEGMENT_SHM=0, inherited by freshly spawned workers) must be byte-identical.
    process.env.SEEK2MP4_CMAF_SEGMENT_SHM = '0';
    let legacy8;
    try { legacy8 = await collect({ chunkFrames: 8 }); } finally { delete process.env.SEEK2MP4_CMAF_SEGMENT_SHM; }
    assert.ok(legacy8.equals(slice8), 'segment-SHM slices must produce the same fMP4 bytes as per-chunk SHM');

    // Warm renderer: the per-segment SHM must exist while streaming (proves the slice path is live) and be released after done.
    const addon = createRequire(import.meta.url)(path.join(repoRoot, 'native', 'seek2mp4_gpu.node'));
    const shmExists = (name) => { try { addon.readShmBuffer(name, 1); return true; } catch { return false; } };
    const renderer = await createRenderer({ entry: reelHtml, width: RW, height: RH, fps: 60, workers: 2, encoder: enc, preset: 'fast' });
    const origRandomBytes = crypto.randomBytes;
    const tag = Buffer.alloc(6, 0x5a);
    const prefix = `Local\\seek2mp4-shm-${process.pid}-${tag.toString('hex')}`;
    try {
      // Pin the 6-byte jobTag so the SHM names (Local\seek2mp4-shm-<pid>-<jobTag>-s<seg>) are predictable.
      crypto.randomBytes = function (n, ...rest) { return n === 6 && rest.length === 0 ? Buffer.from(tag) : origRandomBytes.call(this, n, ...rest); };
      let liveSeen = false;
      const wParts = [];
      const ws = renderer.renderStream({ duration: 2, segmentSeconds: 1, chunkFrames: 8 });
      ws.stream.on('data', (c) => { if (!liveSeen) liveSeen = shmExists(`${prefix}-s0`) || shmExists(`${prefix}-s1`); wParts.push(c); });
      const wEnd = new Promise((res, rej) => { ws.stream.once('end', res); ws.stream.once('error', rej); });
      await Promise.all([ws.done, wEnd]);
      crypto.randomBytes = origRandomBytes;
      assert.ok(liveSeen, 'per-segment SHM must be live (named <prefix>-s<seg>) while its chunks stream');
      assert.ok(Buffer.concat(wParts).equals(slice8), 'warm renderStream() must match cold renderStream() byte-for-byte');
      let leaked = [`${prefix}-s0`, `${prefix}-s1`];
      for (let i = 0; i < 60 && leaked.length > 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        leaked = leaked.filter(shmExists);
      }
      assert.deepEqual(leaked, [], 'segment SHM handles must be released after done');
    } finally {
      crypto.randomBytes = origRandomBytes;
      await renderer.close();
    }
  });
  it('renders via the auto-idle persistent CLI daemon with byte-identical output vs cold render', async () => {
    const prevDaemonFile = process.env.SEEK2MP4_DAEMON_FILE;
    process.env.SEEK2MP4_DAEMON_FILE = path.join(tmpDir, 'test-daemon.json');
    const outCold = path.join(tmpDir, 'daemon-cold.mp4');
    const outD1 = path.join(tmpDir, 'daemon-1.mp4');
    const outD2 = path.join(tmpDir, 'daemon-2.mp4');
    try {
      const rCold = await render({ entry: indexHtml, output: outCold, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
      const st0 = await startDaemon({ idleTimeoutMs: 60000 });
      assert.equal(st0.running, true);
      const r1 = await renderViaDaemon({ entry: indexHtml, output: outD1, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
      const r2 = await renderViaDaemon({ entry: indexHtml, output: outD2, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
      const st1 = await getDaemonStatus();
      assert.equal(st1.running, true);
      assert.ok((st1.jobsServed ?? 0) >= 2, `expected daemon jobsServed >= 2, got ${st1.jobsServed}`);
      assert.equal(r1.frames, rCold.frames);
      assert.equal(r2.frames, rCold.frames);
      assertSamePicture(outD1, outCold, 'daemon job 1 must match cold render');
      assertSamePicture(outD2, outCold, 'daemon job 2 must match cold render');
    } finally {
      await stopDaemon().catch(() => {});
      if (prevDaemonFile === undefined) delete process.env.SEEK2MP4_DAEMON_FILE;
      else process.env.SEEK2MP4_DAEMON_FILE = prevDaemonFile;
    }
  });

  it('keeps Hardware NVOF warm session reuse byte-identical across runs and worker counts (both atlas and non-atlas)', async (t) => {
    const caps = getGpuCapabilities();
    if (!caps.nvencAvailable || !caps.nvofAvailable) {
      t.skip('Direct NVENC or Hardware NVOF unavailable on this machine');
      return;
    }
    // Canvas2D fast-moving scene (exercises real optical flow vectors without CSS fractional subpixel text-layer caching)
    const nvofHtml = path.join(tmpDir, 'nvof-motion.html');
    fs.writeFileSync(nvofHtml, `<!doctype html><html><body style="margin:0;overflow:hidden;background:#0d1117">
<canvas id="c" width="720" height="480"></canvas>
<script>
const c = document.getElementById('c'), ctx = c.getContext('2d');
window.seek = (t) => {
  ctx.fillStyle = '#0d1117'; ctx.fillRect(0, 0, 720, 480);
  const x = 360 + Math.sin(t * 3.1) * 220, y = 240 + Math.cos(t * 4.2) * 120;
  ctx.fillStyle = '#38bdf8'; ctx.beginPath(); ctx.arc(x, y, 56, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#f97316'; ctx.fillRect((t * 240) % 620, 60, 96, 96);
};
window.seek(0);
</script></body></html>`);
    const nw = 720, nh = 480, nfps = 30;

    // 1. Temporal Frame Atlas + NVOF: cold w=1 vs warm w=2 run 1/2/3
    const coldAtlas = path.join(tmpDir, 'nvof-warm-atlas-w1.mp4');
    const warmAtlas1 = path.join(tmpDir, 'nvof-warm-atlas-r1.mp4');
    const warmAtlas2 = path.join(tmpDir, 'nvof-warm-atlas-r2.mp4');
    const warmAtlas3 = path.join(tmpDir, 'nvof-warm-atlas-r3.mp4');
    await render({ entry: nvofHtml, output: coldAtlas, width: nw, height: nh, fps: nfps, duration: 2, segmentSeconds: 1, workers: 1, blurMode: 'optical-flow', atlas: true, encoder: 'nvenc', preset: 'fast' });
    const rAtlas = await createRenderer({ entry: nvofHtml, width: nw, height: nh, fps: nfps, workers: 2, blurMode: 'optical-flow', atlas: true, encoder: 'nvenc', preset: 'fast' });
    try {
      await rAtlas.render({ output: warmAtlas1, duration: 2, segmentSeconds: 1 });
      await rAtlas.render({ output: warmAtlas2, duration: 2, segmentSeconds: 1 });
      await rAtlas.render({ output: warmAtlas3, duration: 2, segmentSeconds: 1 });
    } finally {
      await rAtlas.close();
    }
    assertSamePicture(warmAtlas1, coldAtlas, 'NVOF atlas warm run 1 (w=2) must match cold w=1');
    assertSamePicture(warmAtlas2, coldAtlas, 'NVOF atlas warm run 2 (reused session) must match cold w=1');
    assertSamePicture(warmAtlas3, coldAtlas, 'NVOF atlas warm run 3 (reused session) must match cold w=1');

    // 2. Non-atlas NVOF: cold w=1 vs warm w=2 run 1/2/3
    const coldNa = path.join(tmpDir, 'nvof-warm-na-w1.mp4');
    const warmNa1 = path.join(tmpDir, 'nvof-warm-na-r1.mp4');
    const warmNa2 = path.join(tmpDir, 'nvof-warm-na-r2.mp4');
    const warmNa3 = path.join(tmpDir, 'nvof-warm-na-r3.mp4');
    await render({ entry: nvofHtml, output: coldNa, width: nw, height: nh, fps: nfps, duration: 2, segmentSeconds: 1, workers: 1, blurMode: 'optical-flow', atlas: false, encoder: 'nvenc', preset: 'fast' });
    const rNa = await createRenderer({ entry: nvofHtml, width: nw, height: nh, fps: nfps, workers: 2, blurMode: 'optical-flow', atlas: false, encoder: 'nvenc', preset: 'fast' });
    try {
      await rNa.render({ output: warmNa1, duration: 2, segmentSeconds: 1 });
      await rNa.render({ output: warmNa2, duration: 2, segmentSeconds: 1 });
      await rNa.render({ output: warmNa3, duration: 2, segmentSeconds: 1 });
    } finally {
      await rNa.close();
    }
    assertSamePicture(warmNa1, coldNa, 'NVOF non-atlas warm run 1 (w=2) must match cold w=1');
    assertSamePicture(warmNa2, coldNa, 'NVOF non-atlas warm run 2 (reused session) must match cold w=1');
    assertSamePicture(warmNa3, coldNa, 'NVOF non-atlas warm run 3 (reused session) must match cold w=1');
  });

  it('preserves exact frame-by-frame video alignment with zero duplicate/skip frames on motion-reel across segment boundaries', async (t) => {
    const enc = directEncoderOf(getGpuCapabilities());
    if (!enc) {
      t.skip('No direct encoder (Direct NVENC or Direct QuickSync) on this machine');
      return;
    }
    const reelHtml = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'video.html');
    const outMp4 = path.join(tmpDir, 'reel-frame-accuracy.mp4');

    // Render 4 s @ 60 fps = 240 frames across 2 segments on 2 workers (crosses segment boundary at frame 120)
    const res = await render({
      entry: reelHtml, output: outMp4,
      width: 1920, height: 1080, fps: 60, duration: 4, segmentSeconds: 2,
      workers: 2, encoder: enc, preset: 'fast'
    });
    assert.equal(res.frames, 240);
    assertReelVideoAlignment(outMp4, 240);
  });

  it('skips NV12 uploads of keyframe-rewind GOP frames yet stays frame-accurate and byte-identical when segments start mid-GOP', async (t) => {
    const enc = directEncoderOf(getGpuCapabilities());
    if (!enc) {
      t.skip('No direct encoder (Direct NVENC or Direct QuickSync) on this machine');
      return;
    }
    const reelHtml = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'video.html');
    // reel.mp4 keyframes: 0, 2.1, 3.0, 3.5, 4.0, 4.95 s. With 1.5 s segments on 3 workers, segment 1 starts cold at
    // 1.5 s (rewinds to the 0 s IDR -> 89 decoded-but-never-composited frames) and segment 3 at 4.5 s rewinds to the
    // 4.0 s IDR when picked up by the segment-0 worker; workers=1 walks the video continuously with no rewind.
    const base = {
      entry: reelHtml, width: 1920, height: 1080, fps: 60, duration: 6, segmentSeconds: 1.5,
      encoder: enc, preset: 'fast'
    };
    const out1 = path.join(tmpDir, 'reel-midgop-w1.mp4');
    const out3 = path.join(tmpDir, 'reel-midgop-w3.mp4');
    const r1 = await render({ ...base, output: out1, workers: 1 });
    const r3 = await render({ ...base, output: out3, workers: 3 });
    assert.equal(r1.frames, 360);
    assert.equal(r3.frames, 360);
    assert.equal(r3.segments, 4);
    assertSamePicture(out1, out3, 'mid-GOP segment starts (workers=3) must show the same picture to a continuous workers=1 render');
    assertReelVideoAlignment(out3, 360);
  });

  it('maps preset "fast" to NV_OF_PERF_LEVEL_FAST deterministically while SEEK2MP4_NVOF_PERF still overrides it', async (t) => {
    const caps = getGpuCapabilities();
    if (!caps.nvencAvailable || !caps.nvofAvailable) {
      t.skip('Direct NVENC or Hardware NVOF unavailable on this machine');
      return;
    }
    const html = path.join(tmpDir, 'nvof-perf-motion.html');
    fs.writeFileSync(html, `<!doctype html><html><body style="margin:0;overflow:hidden;background:#0d1117">
<canvas id="c" width="720" height="480"></canvas>
<script>
const c = document.getElementById('c'), ctx = c.getContext('2d');
window.seek = (t) => {
  ctx.fillStyle = '#0d1117'; ctx.fillRect(0, 0, 720, 480);
  const x = 360 + Math.sin(t * 3.1) * 220, y = 240 + Math.cos(t * 4.2) * 120;
  ctx.fillStyle = '#38bdf8'; ctx.beginPath(); ctx.arc(x, y, 56, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#f97316'; ctx.fillRect((t * 240) % 620, 60, 96, 96);
  ctx.fillStyle = '#a3e635'; ctx.font = 'bold 48px sans-serif'; ctx.fillText('seek2mp4', 40 + (t * 160) % 400, 400);
};
window.seek(0);
</script></body></html>`);
    const base = { entry: html, width: 720, height: 480, fps: 30, duration: 2, segmentSeconds: 1, blurMode: 'optical-flow', encoder: 'nvenc', preset: 'fast' };
    const prevPerf = process.env.SEEK2MP4_NVOF_PERF;
    const out = (name) => path.join(tmpDir, `nvof-perf-${name}.mp4`);
    try {
      delete process.env.SEEK2MP4_NVOF_PERF;
      await render({ ...base, output: out('default-w1'), workers: 1 });
      await render({ ...base, output: out('default-w2'), workers: 2 });
      process.env.SEEK2MP4_NVOF_PERF = 'fast';
      await render({ ...base, output: out('envfast-w2'), workers: 2 });
      process.env.SEEK2MP4_NVOF_PERF = 'medium';
      await render({ ...base, output: out('envmedium-w1'), workers: 1 });
      await render({ ...base, output: out('envmedium-w2'), workers: 2 });
    } finally {
      if (prevPerf === undefined) delete process.env.SEEK2MP4_NVOF_PERF; else process.env.SEEK2MP4_NVOF_PERF = prevPerf;
    }
    const hDefault = sha256File(out('default-w1'));
    assertSamePicture(out('default-w2'), out('default-w1'), 'preset fast NVOF: workers=1 and workers=2 must show the same picture');
    // The levels differ too little for a comparison of pictures to tell which one was used.
    assert.equal(sha256File(out('envfast-w2')), hDefault, 'preset fast without SEEK2MP4_NVOF_PERF must select NV_OF_PERF_LEVEL_FAST (identical to SEEK2MP4_NVOF_PERF=fast)');
    const hMedium = sha256File(out('envmedium-w1'));
    assertSamePicture(out('envmedium-w2'), out('envmedium-w1'), 'SEEK2MP4_NVOF_PERF=medium: workers=1 and workers=2 must show the same picture');
    assert.notEqual(hMedium, hDefault, 'SEEK2MP4_NVOF_PERF=medium must override the preset fast default (different OFA flow field)');
  });

  it('keeps the optimized NVOF blur shader within PSNR budget of real 8-subframe motion blur on dom-motion', async (t) => {
    const caps = getGpuCapabilities();
    if (!caps.nvencAvailable || !caps.nvofAvailable) {
      t.skip('Direct NVENC or Hardware NVOF unavailable on this machine');
      return;
    }
    const domMotion = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'dom-motion.html');
    const base = { entry: domMotion, width: 1080, height: 1920, fps: 60, duration: 2, workers: 2, encoder: 'nvenc', preset: 'fast' };
    const outNvof = path.join(tmpDir, 'psnr-nvof.mp4');
    const outSub8 = path.join(tmpDir, 'psnr-sub8.mp4');
    await render({ ...base, output: outNvof, blurMode: 'optical-flow' });
    await render({ ...base, output: outSub8, subframes: 8 });
    const statsFile = path.join(tmpDir, 'psnr-stats.log');
    // Run from tmpDir with a relative stats path: the psnr filter option parser treats ':' and '\\' specially.
    const res = spawnSync(ffmpegBin, ['-hide_banner', '-nostats', '-i', outNvof, '-i', outSub8, '-lavfi', 'psnr=stats_file=psnr-stats.log', '-f', 'null', '-'],
      { cwd: tmpDir, encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 0, `ffmpeg psnr failed: ${res.stderr}`);
    const avgMatch = /PSNR .*average:([0-9.]+|inf)/.exec(res.stderr || '');
    assert.ok(avgMatch, `could not parse PSNR from ffmpeg output: ${res.stderr}`);
    const avg = avgMatch[1] === 'inf' ? Infinity : Number(avgMatch[1]);
    const perFrame = fs.readFileSync(statsFile, 'utf8').split(/\r?\n/).filter(Boolean)
      .map((l) => /psnr_avg:([0-9.]+|inf)/.exec(l)).filter(Boolean).map((m) => (m[1] === 'inf' ? Infinity : Number(m[1])));
    assert.equal(perFrame.length, 120);
    const min = Math.min(...perFrame);
    assert.ok(avg >= 45.0, `expected NVOF vs sub=8 average PSNR >= 45.0 dB, got ${avg.toFixed(2)} dB`);
    assert.ok(min >= 40.0, `expected NVOF vs sub=8 min frame PSNR >= 40.0 dB, got ${min.toFixed(2)} dB`);
  });

  it('supports segmentSeconds "auto" (one segment per worker) with deterministic output', async () => {
    const outAuto2 = path.join(tmpDir, 'segauto-w2.mp4');
    const outAuto2b = path.join(tmpDir, 'segauto-w2b.mp4');
    const outExplicit1 = path.join(tmpDir, 'segauto-explicit-w1.mp4');
    const base = { entry: motionHtml, width: W, height: H, fps: FPS, duration: 3 };
    const rA = await render({ ...base, output: outAuto2, workers: 2, segmentSeconds: 'auto' });
    const rB = await render({ ...base, output: outAuto2b, workers: 2, segmentSeconds: 'auto' });
    const rE = await render({ ...base, output: outExplicit1, workers: 1, segmentSeconds: 1.5 });
    assert.equal(rA.segments, 2, 'auto must give one segment per worker');
    assert.equal(rA.frames, 90);
    assert.equal(rE.segments, 2);
    assertSamePicture(outAuto2, outAuto2b, 'segmentSeconds auto must be deterministic across runs');
    assertSamePicture(outAuto2, outExplicit1, 'segmentSeconds auto (w=2 -> 1.5 s) must equal an explicit 1.5 s segment render');
    assert.match(probeVideoStream(outAuto2).streamLine, /h264/i);
    assert.equal(rB.segments, rA.segments);
  });

  it('keeps warm renderer and live stream outputs byte-identical across repeated runs (compositor reset symmetry)', async (t) => {
    const enc = directEncoderOf(getGpuCapabilities());
    if (!enc) {
      t.skip('No direct encoder (Direct NVENC or Direct QuickSync) on this machine');
      return;
    }
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const reelHtml = path.join(repoRoot, 'test', 'fixtures', 'video.html');
    const coldW1 = path.join(tmpDir, 'warmdet-reel-c1.mp4');
    const coldW2 = path.join(tmpDir, 'warmdet-reel-c2.mp4');
    const warm1 = path.join(tmpDir, 'warmdet-reel-w1.mp4');
    const warm2 = path.join(tmpDir, 'warmdet-reel-w2.mp4');
    const warm3 = path.join(tmpDir, 'warmdet-reel-w3.mp4');

    const baseReel = { entry: reelHtml, width: 1080, height: 1920, fps: 60, duration: 4, segmentSeconds: 2, encoder: enc, preset: 'fast' };
    await render({ ...baseReel, output: coldW1, workers: 1 });
    await render({ ...baseReel, output: coldW2, workers: 2 });
    assertSamePicture(coldW2, coldW1, 'motion-reel cold w=2 must match cold w=1');

    const r = await createRenderer({ entry: reelHtml, width: 1080, height: 1920, fps: 60, workers: 2, encoder: enc, preset: 'fast' });
    try {
      await r.render({ entry: reelHtml, duration: 4, segmentSeconds: 2, output: warm1 });
      await r.render({ entry: reelHtml, duration: 4, segmentSeconds: 2, output: warm2 });
      await r.render({ entry: reelHtml, duration: 4, segmentSeconds: 2, output: warm3 });
      assertSamePicture(warm1, coldW1, 'motion-reel warm run 1 must match cold render');
      assertSamePicture(warm2, coldW1, 'motion-reel warm run 2 must match cold render');
      assertSamePicture(warm3, coldW1, 'motion-reel warm run 3 must match cold render');

      const collectStream = async (name, handle) => {
        const chunks = [];
        for await (const c of handle.stream) chunks.push(Buffer.from(c));
        await handle.done;
        const file = path.join(tmpDir, name);
        fs.writeFileSync(file, Buffer.concat(chunks));
        return file;
      };
      const s1 = await collectStream('warmdet-s1.mp4', r.renderStream({ entry: reelHtml, duration: 4, segmentSeconds: 2, chunkFrames: 8 }));
      const s2 = await collectStream('warmdet-s2.mp4', r.renderStream({ entry: reelHtml, duration: 4, segmentSeconds: 2, chunkFrames: 8 }));
      const s3 = await collectStream('warmdet-s3.mp4', r.renderStream({ entry: reelHtml, duration: 4, segmentSeconds: 2, chunkFrames: 8 }));
      assertSamePicture(s2, s1, 'motion-reel warm stream run 2 must match run 1');
      assertSamePicture(s3, s1, 'motion-reel warm stream run 3 must match run 1');
    } finally {
      await r.close();
    }

    if (getGpuCapabilities().nvofAvailable) {
      const domHtml = path.join(repoRoot, 'examples', 'dom-motion.html');
      const dCold = path.join(tmpDir, 'warmdet-dom-c.mp4');
      const dW1 = path.join(tmpDir, 'warmdet-dom-w1.mp4');
      const dW2 = path.join(tmpDir, 'warmdet-dom-w2.mp4');
      await render({ entry: domHtml, output: dCold, width: 720, height: 480, fps: 60, duration: 2, segmentSeconds: 1, workers: 1, blurMode: 'optical-flow', encoder: enc, preset: 'fast' });
      const rd = await createRenderer({ entry: domHtml, width: 720, height: 480, fps: 60, workers: 2, blurMode: 'optical-flow', encoder: enc, preset: 'fast' });
      try {
        await rd.render({ entry: domHtml, duration: 2, segmentSeconds: 1, output: dW1 });
        await rd.render({ entry: domHtml, duration: 2, segmentSeconds: 1, output: dW2 });
      } finally {
        await rd.close();
      }
      assertSamePicture(dW1, dCold, 'dom-motion NVOF warm run 1 must match cold w=1');
      assertSamePicture(dW2, dCold, 'dom-motion NVOF warm run 2 must match cold w=1');
    }
  });

  it('muxes AAC audio natively without FFmpeg (--audio auto and explicit path) deterministically across workers', async (t) => {
    const caps = getGpuCapabilities();
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const reelHtml = path.join(repoRoot, 'test', 'fixtures', 'video.html');
    const reelMp4 = path.join(repoRoot, 'test', 'fixtures', 'reel.mp4');
    const domHtml = path.join(repoRoot, 'examples', 'dom-motion.html');
    const ffprobeBin = ffmpegBin.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    const hasFfprobe = fs.existsSync(ffprobeBin);

    const outW1 = path.join(tmpDir, 'audio-reel-w1.mp4');
    const outW2 = path.join(tmpDir, 'audio-reel-w2.mp4');
    const r1 = await render({
      entry: reelHtml, output: outW1, width: 720, height: 1280, fps: 60, duration: 4,
      segmentSeconds: 2, workers: 1, preset: 'fast', audio: 'auto'
    });
    const r2 = await render({
      entry: reelHtml, output: outW2, width: 720, height: 1280, fps: 60, duration: 4,
      segmentSeconds: 2, workers: 2, preset: 'fast', audio: 'auto'
    });
    assert.equal(r1.audio, true);
    assert.equal(r2.audio, true);
    assert.equal(r1.audioTrack?.codec, 'mp4a');
    assert.equal(r1.audioTrack?.sampleRate, 48000);
    assert.equal(r1.audioTrack?.channels, 2);
    if (caps.nvencAvailable) {
      assert.equal(r1.muxer, 'direct-stream', 'audio pass-through must stay on zero-FFmpeg direct-stream muxer');
      assert.equal(r2.muxer, 'direct-stream');
    }
    assertSamePicture(outW2, outW1, 'audio-muxed MP4 must show the same picture across workers=1 vs workers=2');

    // Decode full audio+video with ffmpeg -v error (must exit 0 with no errors)
    const dec = spawnSync(ffmpegBin, ['-v', 'error', '-i', outW2, '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
    assert.equal(dec.status, 0, `ffmpeg decode failed: ${dec.stderr}`);
    assert.equal((dec.stderr || '').trim(), '', `unexpected ffmpeg decode warnings: ${dec.stderr}`);

    if (hasFfprobe) {
      const pr = spawnSync(ffprobeBin, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', outW2], { encoding: 'utf8', windowsHide: true });
      assert.equal(pr.status, 0);
      const parsed = JSON.parse(pr.stdout);
      const vStream = parsed.streams.find((s) => s.codec_type === 'video');
      const aStream = parsed.streams.find((s) => s.codec_type === 'audio');
      assert.ok(vStream && vStream.codec_name === 'h264');
      assert.ok(aStream && aStream.codec_name === 'aac');
      assert.equal(Number(aStream.sample_rate), 48000);
      assert.equal(Number(aStream.channels), 2);
      assert.ok(Math.abs(Number(aStream.duration) - 4.0) < 0.05, `audio duration must match 4.0 s (got ${aStream.duration})`);
    }

    // audio: 'auto' on page with no <video>/<audio> gracefully emits video-only MP4
    const outNoAud = path.join(tmpDir, 'audio-dom-none.mp4');
    const rNo = await render({ entry: domHtml, output: outNoAud, width: W, height: H, fps: FPS, duration: 1, workers: 1, audio: 'auto' });
    assert.equal(rNo.audio, false);

    // Explicit audio path on dom-motion + x264 fallback with audio
    const outExplicit = path.join(tmpDir, 'audio-dom-explicit.mp4');
    const rExp = await render({ entry: domHtml, output: outExplicit, width: W, height: H, fps: FPS, duration: 2, workers: 1, encoder: 'x264', audio: reelMp4 });
    assert.equal(rExp.audio, true);
    const decExp = spawnSync(ffmpegBin, ['-v', 'error', '-i', outExplicit, '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
    assert.equal(decExp.status, 0, `x264+audio decode failed: ${decExp.stderr}`);
    if (hasFfprobe) {
      const pr = spawnSync(ffprobeBin, ['-v', 'error', '-show_streams', '-of', 'json', outExplicit], { encoding: 'utf8', windowsHide: true });
      const parsed = JSON.parse(pr.stdout);
      assert.ok(parsed.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));
    }

    // CLI --audio smoke check
    const outCli = path.join(tmpDir, 'audio-cli.mp4');
    const cli = spawnSync(process.execPath, [
      path.join(repoRoot, 'dist', 'cli.js'), 'render', reelHtml,
      '-o', outCli, '--width', '360', '--height', '640', '--fps', '30', '--duration', '2',
      '--workers', '1', '--preset', 'fast', '--audio'
    ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, SEEK2MP4_SKIP_SETUP_CHECK: '1' } });
    assert.equal(cli.status, 0, `CLI --audio failed: ${cli.stderr}`);
    assert.match(cli.stdout, /audio=mp4a/);
  });

  it('avoids idle worker stall on heavy early segments and stays byte-identical across w=1/2/4', async () => {
    const heavyHtml = path.join(tmpDir, 'heavy-early.html');
    // s0 (t in [0,0.5)) and s1 (t in [0.5,1.0)) each burn ~30ms/frame (~450ms/seg at 30fps);
    // s2..s7 (t >= 1.0) are fast. Under the old contiguous queue + protectHead, w0 serialized
    // s0 and s1 while w1..w3 sat idle. Under the shared queue, s0 and s1 run on different workers.
    fs.writeFileSync(heavyHtml, `<!doctype html><html><body style="margin:0;background:#111">
      <div id="box" style="position:absolute;left:0;top:40px;width:40px;height:40px;background:#38bdf8"></div>
      <script>
        const box = document.getElementById('box');
        window.seek = (t) => {
          if (t < 1.0) {
            const end = performance.now() + 30;
            while (performance.now() < end) {}
          }
          box.style.transform = 'translate3d(' + (t * 60).toFixed(2) + 'px, 0, 0)';
        };
      </script></body></html>`);

    const outHeavy = path.join(tmpDir, 'heavy-early-w4.mp4');
    const resHeavy = await render({
      entry: heavyHtml, output: outHeavy, width: 160, height: 120, fps: 30, duration: 4,
      segmentSeconds: 0.5, workers: 4, preset: 'fast'
    });
    assert.equal(resHeavy.segments, 8);
    const s0 = resHeavy.segmentStats.find((s) => s.segIndex === 0);
    const s1 = resHeavy.segmentStats.find((s) => s.segIndex === 1);
    assert.ok(s0 && s1, 'segments 0 and 1 must be present in stats');
    assert.notEqual(s0.worker, s1.worker, `heavy early segments s0 (w${s0.worker}) and s1 (w${s1.worker}) must run on different workers instead of serializing behind direct-file head`);
    const usedWorkers = new Set(resHeavy.segmentStats.map((s) => s.worker));
    assert.equal(usedWorkers.size, 4, `all 4 workers must participate (used: ${[...usedWorkers].join(',')})`);

    // Verify light page byte-identical output across w=1, w=2, w=4 (default compositeTransforms ON)
    // and verify compositeTransforms: false (--no-composite-transforms) reproduces the non-composited bytes.
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const domHtml = path.join(repoRoot, 'examples', 'dom-motion.html');
    const outW1 = path.join(tmpDir, 'sched-dom-w1.mp4');
    const outW2 = path.join(tmpDir, 'sched-dom-w2.mp4');
    const outW4 = path.join(tmpDir, 'sched-dom-w4.mp4');
    const outNoCt1 = path.join(tmpDir, 'sched-dom-noct-w1.mp4');
    const outNoCt2 = path.join(tmpDir, 'sched-dom-noct-w2.mp4');
    const resW1 = await render({ entry: domHtml, output: outW1, width: 320, height: 180, fps: 30, duration: 4, segmentSeconds: 1, workers: 1 });
    const resW2 = await render({ entry: domHtml, output: outW2, width: 320, height: 180, fps: 30, duration: 4, segmentSeconds: 1, workers: 2 });
    const resW4 = await render({ entry: domHtml, output: outW4, width: 320, height: 180, fps: 30, duration: 4, segmentSeconds: 1, workers: 4 });
    assertSamePicture(outW1, outW2, 'dom-motion w=2 must match w=1', () => segmentHistory(outW1, resW1, outW2, resW2));
    assertSamePicture(outW1, outW4, 'dom-motion w=4 must match w=1', () => segmentHistory(outW1, resW1, outW4, resW4));

    // Verify RenderResult poolStats + per-segment Gantt/frameMs telemetry shape
    assert.ok(resW4.poolStats, 'RenderResult must include poolStats');
    assert.equal(resW4.poolStats.frameCount, resW4.frames);
    assert.equal(resW4.poolStats.workerGantt.length, resW4.workers);
    assert.ok(resW4.poolStats.slowestFrames.length === 5);
    assert.ok(resW1.segmentStats.every((s) => s.frameMs.length === s.frames && s.captureEndMs >= s.startMs && s.endMs >= s.captureEndMs));

    const resNoCt1 = await render({ entry: domHtml, output: outNoCt1, width: 320, height: 180, fps: 30, duration: 4, segmentSeconds: 1, workers: 1, compositeTransforms: false });
    const resNoCt2 = await render({ entry: domHtml, output: outNoCt2, width: 320, height: 180, fps: 30, duration: 4, segmentSeconds: 1, workers: 2, compositeTransforms: false });
    assertSamePicture(outNoCt1, outNoCt2, 'compositeTransforms:false w=2 must match w=1 on dom-motion', () => segmentHistory(outNoCt1, resNoCt1, outNoCt2, resNoCt2));
    assert.notEqual(sha256File(outNoCt1), sha256File(outW1), 'default compositeTransforms:true must differ from compositeTransforms:false on animated DOM transforms');
  });

  it('a compositor kick at a segment reset leaves the output byte-identical even when the page sees the restored size late', async () => {
    // The kick (1 px resize, see electron/worker.cjs) restarts a page compositor that stopped
    // producing frames. dom-motion lays out from clientHeight inside window.seek(t), so a seek that
    // runs before the renderer has applied the restored size draws a different frame that still
    // carries a valid marker. SEEK2MP4_TEST_KICK_COMPOSITOR=late kicks at every reset and restores
    // the size 120 ms later without waiting; before the fix this gave different bytes on every run.
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const domHtml = path.join(repoRoot, 'examples', 'dom-motion.html');
    const opts = { entry: domHtml, width: 320, height: 180, fps: 30, duration: 4, segmentSeconds: 1, workers: 2, compositeTransforms: false };
    const outPlain = path.join(tmpDir, 'kick-plain.mp4');
    const outKicked = path.join(tmpDir, 'kick-late.mp4');
    const resPlain = await render({ ...opts, output: outPlain });
    process.env.SEEK2MP4_TEST_KICK_COMPOSITOR = 'late';
    let resKicked;
    try {
      resKicked = await render({ ...opts, output: outKicked });
    } finally {
      delete process.env.SEEK2MP4_TEST_KICK_COMPOSITOR;
    }
    assert.ok(resPlain.segmentStats.every((st) => st.compositorKicks === 0), 'a plain render must not kick');
    assert.ok(resKicked.segmentStats.every((st) => st.compositorKicks >= 1), 'the test hook must kick at every segment reset');
    assertSamePicture(outPlain, outKicked, 'a late compositor kick changed the output', () => segmentHistory(outPlain, resPlain, outKicked, resKicked));
  });

  it('goes on when Chromium stops giving frames again right after a compositor kick', async () => {
    // The page loses the frames of its first `lost` segment resets until the window changes size, as a
    // busy Chromium does. The reset after a kick was not watched: the render ended after 30 s.
    const film = async (lost) => {
      const html = path.join(tmpDir, `lost-frames-${lost}.html`);
      fs.writeFileSync(html, `<!doctype html><html><body style="margin:0;background:#000">
        <div id="b" style="position:absolute;top:20px;width:40px;height:40px;background:#0f0"></div><script>
        let stage = '', lose = false, left = ${lost};
        Object.defineProperty(window, '__seek2mp4ResetStage', { get: () => stage, set: (v) => { stage = v; lose = v === 'frames' && left-- > 0; } });
        const flaky = (raf) => (cb) => {
          if (!lose) return raf(cb);
          lose = false;
          const own = innerHeight;
          const back = () => { if (innerHeight !== own) { removeEventListener('resize', back); raf(cb); } };
          addEventListener('resize', back);
          return 0;
        };
        window.requestAnimationFrame = flaky(window.requestAnimationFrame.bind(window));
        if (window.__seek2mp4VT) window.__seek2mp4VT.natives.raf = flaky(window.__seek2mp4VT.natives.raf);
        window.seek = (t) => { document.getElementById('b').style.left = t * 100 + 'px'; };
        </script></body></html>`);
      const output = path.join(tmpDir, `lost-frames-${lost}.mp4`);
      const res = await render({ entry: html, output, width: 256, height: 144, fps: 30, duration: 1, segmentSeconds: 0.5, workers: 1 });
      return { output, kicks: res.segmentStats.reduce((n, st) => n + st.compositorKicks, 0) };
    };
    const [plain, lost] = [await film(0), await film(2)];
    assert.ok(lost.kicks >= 2, `both losses need a kick, got ${lost.kicks}`);
    assertSamePicture(lost.output, plain.output);
  });

  it('a worker that helps with a slow segment draws moving text exactly as the segment\'s own worker', async () => {
    // The card moves by fractions of a pixel, and Chromium keeps the offset its layer was first rastered with.
    const html = path.join(tmpDir, 'coop-subpixel.html');
    fs.writeFileSync(html, `<!doctype html><html><body style="margin:0;background:#0d1117;overflow:hidden">
<div id="c" style="position:absolute;left:40px;top:60px;font:800 48px sans-serif;color:#f0f6fc">seek2mp4</div>
<script>
const c = document.getElementById('c');
window.seek = (t) => {
  const end = performance.now() + (t >= 2 ? 25 : 1);
  while (performance.now() < end) {}
  c.style.transform = 'translate3d(0,' + (Math.sin(t * Math.PI * 2) * 18).toFixed(2) + 'px,0)';
};
</script></body></html>`);
    const film = async (name) => {
      const output = path.join(tmpDir, name);
      await render({ entry: html, output, width: 320, height: 180, fps: 30, duration: 4, segmentSeconds: 2, workers: 2 });
      return output;
    };
    const saved = process.env.SEEK2MP4_COOP_STEAL;
    let alone;
    try {
      process.env.SEEK2MP4_COOP_STEAL = '0';
      alone = await film('coop-subpixel-alone.mp4');
    } finally {
      if (saved === undefined) delete process.env.SEEK2MP4_COOP_STEAL; else process.env.SEEK2MP4_COOP_STEAL = saved;
    }
    assertSamePicture(await film('coop-subpixel-helped.mp4'), alone);
  });

  it('cooperative straggler rendering keeps byte-identical output across repeat runs and worker counts', async () => {
    const coopHtml = path.join(tmpDir, 'coop-straggler.html');
    fs.writeFileSync(coopHtml, `<!doctype html><html><body style="margin:0;background:#101820;overflow:hidden">
      <div id="box" style="position:absolute;left:20px;top:40px;width:80px;height:80px;background:#e05a2b;border-radius:12px"></div>
      <script>
        const box = document.getElementById('box');
        window.seek = (t) => {
          if (t >= 2.0 && t < 4.0) {
            const end = performance.now() + 22;
            while (performance.now() < end) {}
          }
          const x = Math.round(20 + t * 35);
          const y = Math.round(40 + Math.sin(t * 2) * 20);
          box.style.left = x + 'px';
          box.style.top = y + 'px';
        };
      </script></body></html>`);

    const common = { entry: coopHtml, width: 320, height: 180, fps: 30, duration: 6, segmentSeconds: 2, preset: 'fast' };
    const outW2 = path.join(tmpDir, 'coop-w2.mp4');
    const outW4a = path.join(tmpDir, 'coop-w4a.mp4');
    const outW4b = path.join(tmpDir, 'coop-w4b.mp4');
    const resW2 = await render({ ...common, output: outW2, workers: 2 });
    const resW4a = await render({ ...common, output: outW4a, workers: 4 });
    const resW4b = await render({ ...common, output: outW4b, workers: 4 });

    assert.equal(resW2.frames, 180);
    assert.equal(resW4a.frames, 180);
    assert.equal(resW4a.segments, 3);
    assertSamePicture(outW4a, outW4b, 'coop straggler: w=4 twice');
    assertSamePicture(outW4a, outW2, 'coop straggler: w=4 must match w=2');
  });

  it('GPU Canvas 2D SDFT text (> 162 px) across two segments is byte-identical between w=1 and w=2', async () => {
    const sdftHtml = path.join(tmpDir, 'canvas-sdft-2seg.html');
    fs.writeFileSync(sdftHtml, `<!doctype html><html><body style="margin:0;background:#101820;overflow:hidden">
      <canvas id="c" width="960" height="540"></canvas>
      <script>
        const c = document.getElementById('c').getContext('2d');
        const seg0Words = ['WXYZQ', 'MNVBP', 'JKHGT'];
        const seg1Words = ['CLAUDE', 'FRAME', 'SOLID'];
        window.seek = (t) => {
          const f = Math.round(t * 30);
          const words = t < 2 ? seg0Words : seg1Words;
          c.setTransform(1, 0, 0, 1, 0, 0);
          c.fillStyle = '#ff5a2c';
          c.fillRect(0, 0, 960, 540);
          c.save();
          c.translate(42.37 + (f % 11) * 0.29, 390.19);
          c.rotate(0.08 + (f % 15) * 0.006);
          c.font = '900 300px Arial';
          c.fillStyle = '#0e0e13';
          c.fillText(words[f % words.length], 0, 0);
          c.restore();
        };
      </script></body></html>`);

    const common = { entry: sdftHtml, width: 960, height: 540, fps: 30, duration: 4, segmentSeconds: 2, preset: 'fast' };
    const outW1 = path.join(tmpDir, 'canvas-sdft-w1.mp4');
    const outW2 = path.join(tmpDir, 'canvas-sdft-w2.mp4');
    const resW1 = await render({ ...common, output: outW1, workers: 1 });
    const resW2 = await render({ ...common, output: outW2, workers: 2 });

    assert.equal(resW1.frames, 120);
    assert.equal(resW2.frames, 120);
    assert.equal(resW1.segments, 2);
    assert.equal(resW2.segments, 2);
    assertSamePicture(outW1, outW2, 'Canvas 2D > 162 px SDFT text across segments: w=1 and w=2');
  });

  it('smooth-only scale-ratio guard keeps animated glow orbs promoted (w=1 == w=2 byte-identical) and honors SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0', async () => {
    const orbsHtml = path.join(tmpDir, 'smooth-orbs-scale.html');
    fs.writeFileSync(orbsHtml, `<!doctype html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0;padding:0}
      html,body{width:1920px;height:1080px;overflow:hidden;background:#0b1020}
      .orb{position:absolute;border-radius:50%;box-shadow:0 0 80px rgba(56,189,248,0.28)}
    </style></head><body><div id="wrap"></div><script>
      const pal=['#38bdf8','#818cf8'];
      const orbs=[];
      for(let i=0;i<2;i++){
        const d=document.createElement('div'); d.className='orb';
        const sz=60+(i*11)%160; d.style.width=sz+'px'; d.style.height=sz+'px';
        d.style.background='radial-gradient(circle at 35% 35%,'+pal[i]+'55,'+pal[i]+'08 70%,transparent)';
        wrap.appendChild(d);
        orbs.push({el:d, bx:(i*107)%1700, by:(i*193)%900, ph:i*0.7});
      }
      window.seek = (t) => {
        for (const o of orbs) {
          const x = (o.bx + Math.sin(t * 0.6 + o.ph) * 60).toFixed(1);
          const y = (o.by + Math.cos(t * 0.5 + o.ph) * 50).toFixed(1);
          const sc = (0.85 + 0.25 * Math.sin(t * 0.9 + o.ph)).toFixed(3);
          o.el.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) scale(' + sc + ')';
        }
      };
      window.seek(0);
    </script></body></html>`);

    const common = { entry: orbsHtml, width: 1920, height: 1080, fps: 60, duration: 4, segmentSeconds: 2, preset: 'fast' };
    const outW1 = path.join(tmpDir, 'smooth-orbs-w1.mp4');
    const outW2 = path.join(tmpDir, 'smooth-orbs-w2.mp4');
    const outOptOut = path.join(tmpDir, 'smooth-orbs-optout-w1.mp4');

    const prevEnv = process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE;
    delete process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE;
    try {
      await render({ ...common, output: outW1, workers: 1 });
      await render({ ...common, output: outW2, workers: 2 });
      assertSamePicture(outW1, outW2, 'smooth-only orbs scaling 0.6..1.1 must remain promoted and match w=1 == w=2');

      process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE = '0';
      await render({ ...common, output: outOptOut, workers: 1 });
      assert.notEqual(sha256File(outOptOut), sha256File(outW1), 'SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0 must restore legacy demotion path');
    } finally {
      if (prevEnv === undefined) delete process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE;
      else process.env.SEEK2MP4_COMPOSITE_SMOOTH_SCALE = prevEnv;
    }
  });

  timed('pool.close() clears and unrefs its 400 ms shutdown timer so Node exits immediately after render()', () => {
    const outPath = path.join(tmpDir, 'timer-cleared.mp4');
    const entryUrl = JSON.stringify(indexHtml);
    const outJson = JSON.stringify(outPath);
    const idxUrl = JSON.stringify('file:///' + path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js').replace(/\\/g, '/'));
    const code = `
      import { render } from ${idxUrl};
      await render({ entry: ${entryUrl}, output: ${outJson}, width: ${W}, height: ${H}, fps: ${FPS}, duration: 1, workers: 1 });
      process.stdout.write('DONE:' + Date.now() + '\\n');
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      timeout: 30000
    });
    const exitedAt = Date.now();
    assert.equal(r.status, 0, `child render failed: ${r.stderr}`);
    const m = /DONE:(\d+)/.exec(r.stdout || '');
    assert.ok(m, `missing DONE timestamp in stdout: ${r.stdout}`);
    const exitDelayMs = exitedAt - Number(m[1]);
    assert.ok(exitDelayMs < 250, `Node stayed alive ${exitDelayMs} ms after render() resolved (expected < 250 ms; un-cleared 400 ms timer?)`);
  });

  it('falls back to a live GPU probe when cached setup gpuCaps mismatches worker GPU', async (t) => {
    const rt = electronRuntimeStatus();
    const fp = getGpuFingerprint({ fresh: true });
    const liveCaps = getGpuCapabilities({ live: true });
    if (!rt.installed || !fp || !liveCaps.nvencAvailable) {
      t.skip('requires installed Electron runtime and native Direct NVENC');
      return;
    }
    const staleStatePath = path.join(tmpDir, 'stale-gpu-setup.json');
    const outPath = path.join(tmpDir, 'gpu-mismatch-fallback.mp4');
    const prevState = process.env.SEEK2MP4_SETUP_STATE;
    const prevCache = process.env.SEEK2MP4_GPU_CAPS_CACHE;
    delete process.env.SEEK2MP4_GPU_CAPS_CACHE;
    process.env.SEEK2MP4_SETUP_STATE = staleStatePath;
    try {
      fs.writeFileSync(staleStatePath, JSON.stringify({
        v: 1,
        packageVersion: packageVersion(),
        electronVersion: rt.version,
        gpuRenderer: 'ANGLE (Fake)',
        nvidiaGpus: liveCaps.gpus.map((g) => g.name).filter(Boolean),
        nvenc: true,
        nvof: liveCaps.nvofAvailable,
        ffmpeg: null,
        checkedAt: new Date().toISOString(),
        gpuKey: fp,
        gpuCaps: {
          ...liveCaps,
          gpuRenderer: 'D3D11 Native (Fake Stale GPU 9999)'
        }
      }));
      invalidateGpuCapsCache();
      // Confirm cache is active before render
      assert.equal(getGpuCapabilities().gpuRenderer, 'D3D11 Native (Fake Stale GPU 9999)');

      // Render must detect worker GPU_MISMATCH, fall back to live probe, and succeed
      const res = await render({ entry: indexHtml, output: outPath, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
      assert.equal(res.frames, FPS);
      assert.ok(fs.existsSync(outPath) && fs.statSync(outPath).size > 1000);
      assert.equal(getGpuCapabilities().gpuRenderer, liveCaps.gpuRenderer, 'fallback must refresh memoized caps via live probe');
    } finally {
      invalidateGpuCapsCache();
      if (prevState === undefined) delete process.env.SEEK2MP4_SETUP_STATE;
      else process.env.SEEK2MP4_SETUP_STATE = prevState;
      if (prevCache === undefined) delete process.env.SEEK2MP4_GPU_CAPS_CACHE;
      else process.env.SEEK2MP4_GPU_CAPS_CACHE = prevCache;
    }
  });

  // Looks at every process of the machine, so it runs alone.
  timed('non-blocking CLI exit handles 10 back-to-back renders cleanly with 0 leaks, 0 electron.exe after 2s, and cleans up on failure', async () => {
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const cliPath = path.join(rootDir, 'dist', 'cli.js');
    const cacheDir = path.join(tmpDir, 'back-to-back-cache');
    fs.mkdirSync(cacheDir, { recursive: true });

    const countSeek2mp4TmpDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('seek2mp4-')).length;
    const electronPids = () => {
      const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq electron.exe', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
      return [...(r.stdout || '').matchAll(/^electron\.exe\s+(\d+)/gim)].map((m) => m[1]);
    };

    // Wait briefly for any prior test's teardown before snapshotting baseline
    await new Promise((r) => setTimeout(r, 300));
    const dirsBefore = countSeek2mp4TmpDirs();
    // Other Electron apps may be open.
    const pidsBefore = new Set(electronPids());
    const countElectronProcs = () => electronPids().filter((pid) => !pidsBefore.has(pid)).length;
    const env = { ...process.env, SEEK2MP4_CACHE_DIR: cacheDir, SEEK2MP4_SKIP_SETUP_CHECK: '1' };

    // 10 back-to-back CLI renders with 0 ms delay
    const files = [];
    for (let i = 0; i < 10; i++) {
      const outPath = path.join(tmpDir, `b2b-${i}.mp4`);
      const r = spawnSync(process.execPath, [
        cliPath, 'render', indexHtml, '-o', outPath,
        '--width', String(W), '--height', String(H), '--fps', String(FPS), '--duration', '1'
      ], { env, encoding: 'utf8', timeout: 60000 });
      assert.equal(r.status, 0, `back-to-back render #${i} failed: ${r.stderr}\n${r.stdout}`);
      assert.ok(fs.existsSync(outPath) && fs.statSync(outPath).size > 1000);
      files.push(outPath);
    }
    for (const f of files.slice(1)) assertSamePicture(f, files[0], '10 back-to-back detached CLI renders');

    // Wait 2 s after last CLI returns: 0 electron.exe, 0 leaked temp dirs, 0 leftover cache locks
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(countElectronProcs(), 0, '0 electron.exe processes must remain 2 s after last CLI returns');
    const dirsAfter = countSeek2mp4TmpDirs();
    assert.ok(dirsAfter <= dirsBefore, `leaked temp dirs after 10 back-to-back CLI renders: before=${dirsBefore}, after=${dirsAfter}`);
    const remainingLocks = fs.readdirSync(cacheDir).filter((n) => n.endsWith('.lock'));
    assert.equal(remainingLocks.length, 0, `leaked cache lock files: ${remainingLocks.join(', ')}`);

    // Failed CLI render still cleans up synchronously
    const badFixture = path.join(rootDir, 'test', 'fixtures', 'j-js-error.html');
    const badOut = path.join(tmpDir, 'b2b-fail.mp4');
    const failRes = spawnSync(process.execPath, [
      cliPath, 'render', badFixture, '-o', badOut,
      '--width', String(W), '--height', String(H), '--fps', String(FPS), '--duration', '1'
    ], { env, encoding: 'utf8', timeout: 60000 });
    assert.notEqual(failRes.status, 0, 'failed fixture render must exit non-zero');
    assert.equal(countElectronProcs(), 0, 'failed CLI render must not leave electron.exe running');
    assert.ok(countSeek2mp4TmpDirs() <= dirsBefore, 'failed CLI render must not leak temp dirs');

    // Programmatic render() keeps awaiting full shutdown by default
    const apiOut = path.join(tmpDir, 'api-sync-shutdown.mp4');
    await render({ entry: indexHtml, output: apiOut, width: W, height: H, fps: FPS, duration: 1, workers: 1 });
    assert.equal(countElectronProcs(), 0, 'programmatic render() must await full Electron shutdown before resolving');
    assert.ok(countSeek2mp4TmpDirs() <= dirsBefore, 'programmatic render() must clean up temp dir before resolving');
  });

  it('toBlob fast path matches native Chromium toBlob byte-for-byte across types, qualities, and edge cases', () => {
    const req = createRequire(import.meta.url);
    const electronPath = String(req('electron'));
    assert.ok(electronPath && fs.existsSync(electronPath), 'Electron runtime must be installed');
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const idleModPath = path.join(rootDir, 'electron', 'idle-fast-path.cjs');
    const harnessPath = path.join(tmpDir, 'toblob-matrix-harness.cjs');
    const resultPath = path.join(tmpDir, 'toblob-matrix-result.json');
    fs.writeFileSync(harnessPath, `'use strict';
const fs = require('fs');
const http = require('http');
const { app, BrowserWindow } = require('electron');
const IDLE_MOD_PATH = ${JSON.stringify(idleModPath)};
const RESULT_PATH = ${JSON.stringify(resultPath)};
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

app.whenReady().then(async () => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(PNG_1X1);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  let exitCode = 0;
  try {
    const win = new BrowserWindow({
      show: false, width: 320, height: 240,
      webPreferences: { contextIsolation: false, nodeIntegration: true }
    });
    await win.loadURL('data:text/html,<!doctype html><html><body></body></html>');
    const result = await win.webContents.executeJavaScript(\`(async () => {
      const origToBlob = HTMLCanvasElement.prototype.toBlob;
      const { installIdleFastPath } = require(\${JSON.stringify(IDLE_MOD_PATH)});
      const handle = installIdleFastPath(window, { toBlobFast: true, idlePump: false });

      function callBlob(fn, canvas, args) {
        return new Promise((resolve) => {
          try {
            fn.call(canvas, async (b) => {
              if (!b) return resolve({ isNull: true });
              const ab = await b.arrayBuffer();
              resolve({ isNull: false, type: b.type, buf: Buffer.from(ab), isBlob: b instanceof window.Blob });
            }, ...args);
          } catch (e) {
            resolve({ threw: true, name: e.name, message: e.message });
          }
        });
      }

      const canvases = [];
      // 1. GPU 2D semi-transparent gradient + text
      {
        const c = document.createElement('canvas'); c.width = 128; c.height = 96;
        const ctx = c.getContext('2d');
        const g = ctx.createLinearGradient(0, 0, 128, 96);
        g.addColorStop(0, 'rgba(255, 20, 60, 1)');
        g.addColorStop(0.5, 'rgba(20, 200, 180, 0.37)');
        g.addColorStop(1, 'rgba(30, 40, 220, 0.85)');
        ctx.fillStyle = g; ctx.fillRect(6, 6, 116, 84);
        ctx.fillStyle = 'rgba(255,255,255,0.65)'; ctx.font = '20px sans-serif'; ctx.fillText('Test', 14, 52);
        canvases.push({ name: 'gpu_2d_semi', c });
      }
      // 2. GPU 2D opaque
      {
        const c = document.createElement('canvas'); c.width = 128; c.height = 96;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#1e3a8a'; ctx.fillRect(0, 0, 128, 96);
        ctx.fillStyle = '#f59e0b'; ctx.fillRect(20, 20, 60, 40);
        canvases.push({ name: 'gpu_2d_opaque', c });
      }
      // 3. SW 2D (willReadFrequently)
      {
        const c = document.createElement('canvas'); c.width = 96; c.height = 72;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = 'rgba(80, 220, 120, 0.43)'; ctx.fillRect(4, 4, 88, 64);
        canvases.push({ name: 'sw_2d_semi', c });
      }
      // 4. 2D alpha:false
      {
        const c = document.createElement('canvas'); c.width = 96; c.height = 72;
        const ctx = c.getContext('2d', { alpha: false });
        ctx.fillStyle = '#336699'; ctx.fillRect(0, 0, 96, 72);
        canvases.push({ name: '2d_alpha_false', c });
      }
      // 5. WebGL2
      {
        const c = document.createElement('canvas'); c.width = 64; c.height = 64;
        const gl = c.getContext('webgl2', { preserveDrawingBuffer: true });
        gl.clearColor(0.2, 0.6, 0.8, 0.5); gl.clear(gl.COLOR_BUFFER_BIT);
        canvases.push({ name: 'webgl2_semi', c });
      }

      const types = [undefined, 'image/png', 'IMAGE/PNG', 'image/jpeg', 'IMAGE/JPEG', 'image/webp', 'IMAGE/WEBP', 'image/gif', 'text/plain', '', null];
      const qualities = [undefined, 0, 0.5, 0.92, 1, -0.5, 1.5, NaN, '0.5', 'abc', null];
      const mismatches = [];
      let checked = 0;

      for (const item of canvases) {
        for (const t of types) {
          const qs = (t === 'image/png' || t === 'image/jpeg' || t === 'image/webp') ? qualities : [undefined, 0.5];
          for (const q of qs) {
            checked++;
            const args = q !== undefined ? [t, q] : (t === undefined ? [] : [t]);
            const fast = await callBlob(HTMLCanvasElement.prototype.toBlob, item.c, args);
            const nat = await callBlob(origToBlob, item.c, args);
            if (fast.threw !== nat.threw || fast.isNull !== nat.isNull || fast.type !== nat.type || !fast.isBlob || !fast.buf.equals(nat.buf)) {
              mismatches.push({ canvas: item.name, t: String(t), q: String(q), fastType: fast.type, natType: nat.type, fastLen: fast.buf && fast.buf.length, natLen: nat.buf && nat.buf.length });
            }
          }
        }
      }

      // Edge 1: 0x0, 0x10, 10x0 -> callback(null) asynchronously
      const zeroResults = [];
      for (const [w, h] of [[0, 0], [0, 10], [10, 0]]) {
        const zc = document.createElement('canvas'); zc.width = w; zc.height = h;
        const ord = [];
        const b = await new Promise((r) => {
          zc.toBlob((blob) => { ord.push('cb'); r(blob); }, 'image/png');
          ord.push('sync');
          queueMicrotask(() => ord.push('micro'));
        });
        zeroResults.push({ w, h, isNull: b === null, ord });
      }

      // Edge 2: Tainted canvas -> synchronous SecurityError matching native
      const img = new Image();
      img.src = 'http://127.0.0.1:\${port}/p.png';
      await new Promise((r, j) => { img.onload = r; img.onerror = j; });
      const tainted = document.createElement('canvas'); tainted.width = 4; tainted.height = 4;
      tainted.getContext('2d').drawImage(img, 0, 0);
      let fastTaint = null, natTaint = null;
      try { tainted.toBlob(() => {}, 'image/png'); } catch (e) { fastTaint = { name: e.name, isDom: e instanceof DOMException, msg: e.message }; }
      try { origToBlob.call(tainted, () => {}, 'image/png'); } catch (e) { natTaint = { name: e.name, isDom: e instanceof DOMException, msg: e.message }; }

      // Edge 3: transferControlToOffscreen (delegates to native toBlob)
      const tc = document.createElement('canvas'); tc.width = 16; tc.height = 16;
      const off = tc.transferControlToOffscreen();
      const octx = off.getContext('2d');
      octx.fillStyle = '#ff0000'; octx.fillRect(0, 0, 16, 16);
      const delBefore = handle.getStats().delegatedToBlobCount;
      const tcFast = await callBlob(HTMLCanvasElement.prototype.toBlob, tc, ['image/png']);
      const delAfter = handle.getStats().delegatedToBlobCount;
      const tcNat = await callBlob(origToBlob, tc, ['image/png']);
      const transferredOk = delAfter === delBefore + 1
        && !tcFast.threw && !tcNat.threw
        && tcFast.type === tcNat.type
        && tcFast.buf.length > 0 && tcNat.buf.length > 0;

      // Edge 4: Async callback ordering (never synchronous, after microtask)
      const oc = canvases[1].c;
      const order = [];
      await new Promise((resolve) => {
        oc.toBlob(() => { order.push('toBlob'); resolve(); }, 'image/png');
        order.push('after-call');
        queueMicrotask(() => order.push('microtask'));
      });

      // Edge 5: Callback that throws does not throw synchronously and dispatches window error event
      const errs = [];
      const onErr = (ev) => { ev.preventDefault(); errs.push({ type: 'error', msg: ev.message }); };
      const onRej = (ev) => { ev.preventDefault(); errs.push({ type: 'rejection', msg: String(ev.reason) }); };
      window.addEventListener('error', onErr);
      window.addEventListener('unhandledrejection', onRej);
      let syncThrew = false;
      try {
        oc.toBlob(() => { throw new Error('cb-boom'); }, 'image/png');
      } catch {
        syncThrew = true;
      }
      await new Promise((r) => setTimeout(r, 40));
      window.removeEventListener('error', onErr);
      window.removeEventListener('unhandledrejection', onRej);

      return {
        checked, mismatches,
        stats: handle.getStats(),
        zeroResults, fastTaint, natTaint,
        transferredEq: transferredOk,
        order, syncThrew, errs
      };
    })()\`);
    fs.writeFileSync(RESULT_PATH, JSON.stringify(result));
    win.destroy();
  } catch (err) {
    console.error(err);
    exitCode = 1;
  } finally {
    srv.close();
    app.exit(exitCode);
  }
});
`);
    // Takes about 1 s. On a busy machine Chromium can starve its own toBlob for a whole run (over 1 s per call,
    // 246 calls; the fast path stayed under 5 ms), so a run that hangs is started again. A mismatch still fails.
    let r;
    for (let i = 0; i < 3; i++) {
      r = spawnSync(electronPath, [...harnessElectronArgs(), harnessPath], { encoding: 'utf8', env: electronSpawnEnv(), timeout: 30000, windowsHide: true });
      if (r.error?.code !== 'ETIMEDOUT') break;
    }
    assert.equal(r.status, 0, `toBlob matrix harness failed: ${r.stderr}\n${r.stdout}`);
    const data = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    assert.ok(data.checked >= 200, `expected >= 200 checked combinations, got ${data.checked}`);
    assert.deepEqual(data.mismatches, [], `byte/type mismatches vs native toBlob: ${JSON.stringify(data.mismatches.slice(0, 5))}`);
    assert.ok(data.stats.fastToBlobCount > 100, 'fast path must actually handle supported 2D combinations');
    assert.ok(data.stats.delegatedToBlobCount > 10, 'unsupported / alpha:false PNG / WebGL / transferred must delegate');
    for (const z of data.zeroResults) {
      assert.equal(z.isNull, true, `${z.w}x${z.h} must deliver null`);
      assert.deepEqual(z.ord, ['sync', 'micro', 'cb'], `${z.w}x${z.h} must deliver asynchronously after microtask`);
    }
    assert.deepEqual(data.fastTaint, data.natTaint, 'tainted canvas must throw exact native SecurityError');
    assert.equal(data.fastTaint.name, 'SecurityError');
    assert.equal(data.fastTaint.isDom, true);
    assert.equal(data.transferredEq, true, 'transferControlToOffscreen canvas must match native toBlob');
    assert.deepEqual(data.order, ['after-call', 'microtask', 'toBlob'], 'toBlob callback must fire asynchronously after microtasks');
    assert.equal(data.syncThrew, false, 'throwing callback must not throw synchronously from toBlob');
    assert.equal(data.errs.length, 1);
    assert.equal(data.errs[0].type, 'error', 'throwing callback must surface as window error event, not unhandledrejection');
    assert.match(data.errs[0].msg, /cb-boom/);
  });

  timed('idle-ready fixture (toBlob + convertToBlob + requestIdleCallback in window.ready) is fast, byte-identical across w=1/2/4, and honors opt-outs', (t) => {
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const cliPath = path.join(rootDir, 'dist', 'cli.js');
    const idleFixture = path.join(rootDir, 'test', 'fixtures', 'idle-ready.html');
    const baseEnv = { ...process.env, SEEK2MP4_SKIP_SETUP_CHECK: '1' };

    const runOne = (entry, outName, extraArgs = [], envExtra = {}) => {
      const outPath = path.join(tmpDir, outName);
      const t0 = performance.now();
      const r = spawnSync(process.execPath, [
        cliPath, 'render', entry, '-o', outPath,
        '--width', '1280', '--height', '720', '--fps', '60', '--duration', '2',
        ...extraArgs
      ], { env: { ...baseEnv, ...envExtra }, encoding: 'utf8', timeout: 60000, windowsHide: true });
      const ms = performance.now() - t0;
      assert.equal(r.status, 0, `render failed (${outName}): ${r.stderr}\n${r.stdout}`);
      return { ms, outPath };
    };

    // Baseline simple page without idle work (same dims/duration/w=1)
    const plainHtml = path.join(tmpDir, 'plain-control.html');
    fs.writeFileSync(plainHtml, `<!doctype html><html><body style="margin:0;width:1280px;height:720px;background:#0f172a">
      <div id="b" style="position:absolute;left:0;top:200px;width:120px;height:120px;background:#38bdf8"></div>
      <script>const b=document.getElementById('b');window.seek=t=>{b.style.transform='translate3d('+Math.round(120+t*360)+'px,0,0)';};</script>
      </body></html>`);

    const plain = runOne(plainHtml, 'idle-plain-w1.mp4', ['--workers', '1']);
    const w1 = runOne(idleFixture, 'idle-ready-w1.mp4', ['--workers', '1']);
    const w2 = runOne(idleFixture, 'idle-ready-w2.mp4', ['--workers', '2']);
    const w4 = runOne(idleFixture, 'idle-ready-w4.mp4', ['--workers', '4']);
    const fastOff = runOne(idleFixture, 'idle-ready-fast0-w1.mp4', ['--workers', '1'], { SEEK2MP4_TOBLOB_FAST: '0' });

    assertSamePicture(w1.outPath, w2.outPath, 'idle-ready output must show the same picture w1 == w2');
    assertSamePicture(w1.outPath, w4.outPath, 'idle-ready output must show the same picture w1 == w4');
    assertSamePicture(w1.outPath, fastOff.outPath, 'SEEK2MP4_TOBLOB_FAST=0 must show the same picture');
    // Wall-clock margins. Without the idle pump this fixture waits out Blink's idle timeouts (1,000 / 6,700 ms) and
    // takes about 30 s more (31-32 s vs 1.3-1.4 s on a 4-vCPU Linux VM), so the margin only has to sit well below that.
    // GitHub's macOS runners are shared VMs, and while the other test files run beside this one a single 2 s render
    // there took 4.2-4.8 s where it takes about 2 s alone (measured on the runner: 1.9-3.0 s for every render here),
    // so macOS gets a wider margin: still 6x below the cost of a broken pump.
    const fastMargin = process.platform === 'darwin' ? 5000 : 1500;
    assert.ok(w1.ms - plain.ms < fastMargin, `idle-ready cold w=1 (${Math.round(w1.ms)} ms) exceeded baseline (${Math.round(plain.ms)} ms) by >= ${fastMargin} ms`);
    assert.ok(fastOff.ms - plain.ms < fastMargin, `idle-ready with SEEK2MP4_TOBLOB_FAST=0 (${Math.round(fastOff.ms)} ms) should still be fast via idle pump (baseline ${Math.round(plain.ms)} ms, margin ${fastMargin} ms)`);

    // Verify SEEK2MP4_IDLE_PUMP=0 opt-out: 1920x1080 OffscreenCanvas.convertToBlob cannot finish in
    // a 1 ms post-commit slice, so with IDLE_PUMP=0 it deterministically hits Blink's 1,000 ms or 6,700 ms timeout.
    const optOutHtml = path.join(tmpDir, 'idle-optout.html');
    fs.writeFileSync(optOutHtml, `<!doctype html><html><body style="margin:0;width:1280px;height:720px;background:#111">
      <div id="b" style="position:absolute;left:0;top:100px;width:80px;height:80px;background:#22c55e"></div>
      <script>
        const b = document.getElementById('b');
        window.seek = (t) => { b.style.transform = 'translate3d(' + Math.round(t * 200) + 'px,0,0)'; };
        window.ready = (async () => {
          const oc = new OffscreenCanvas(1920, 1080);
          const ctx = oc.getContext('2d');
          const g = ctx.createLinearGradient(0, 0, 1920, 1080);
          g.addColorStop(0, '#0f172a'); g.addColorStop(0.5, '#1d4ed8'); g.addColorStop(1, '#7c3aed');
          ctx.fillStyle = g; ctx.fillRect(0, 0, 1920, 1080);
          for (let i = 0; i < 120; i++) {
            ctx.fillStyle = 'hsla(' + ((i * 29) % 360) + ', 80%, 60%, 0.3)';
            ctx.fillRect((i * 73) % 1800, (i * 41) % 1000, 90, 60);
          }
          await oc.convertToBlob({ type: 'image/png' });
        })();
      </script></body></html>`);
    const pumpOn = runOne(optOutHtml, 'idle-optout-on.mp4', ['--workers', '1'], { SEEK2MP4_TOBLOB_FAST: '0', SEEK2MP4_IDLE_PUMP: '1' });
    const pumpOff = runOne(optOutHtml, 'idle-optout-off.mp4', ['--workers', '1'], { SEEK2MP4_TOBLOB_FAST: '0', SEEK2MP4_IDLE_PUMP: '0' });
    assertSamePicture(pumpOn.outPath, pumpOff.outPath, 'idle pump on vs off must show the same picture');
    // The stall is a Blink timer (>= 1,000 ms), but one render's run-to-run noise reaches 500 ms or more (on a macOS
    // runner: pump on 1.9-2.9 s, so pump off 3.36 s once sat only 658 ms above it). Noise only ever adds time, so
    // compare with the fastest of the four same-sized, same-length renders above rather than with one of them.
    // The base can be slow in all four too (752 ms on a macOS runner, 580 ms on a loaded laptop), so a miss is
    // measured again on both sides, and the fastest run of each side counts.
    let fastestBase = Math.min(plain.ms, w1.ms, fastOff.ms, pumpOn.ms);
    let fastestOff = pumpOff.ms;
    t.diagnostic(`ms: plain ${Math.round(plain.ms)}, w1 ${Math.round(w1.ms)}, fast0 ${Math.round(fastOff.ms)}, pump on ${Math.round(pumpOn.ms)}, pump off ${Math.round(pumpOff.ms)}`);
    for (let again = 0; again < 3 && fastestOff - fastestBase < 800; again++) {
      const on = runOne(optOutHtml, 'idle-optout-on.mp4', ['--workers', '1'], { SEEK2MP4_TOBLOB_FAST: '0', SEEK2MP4_IDLE_PUMP: '1' });
      const off = runOne(optOutHtml, 'idle-optout-off.mp4', ['--workers', '1'], { SEEK2MP4_TOBLOB_FAST: '0', SEEK2MP4_IDLE_PUMP: '0' });
      t.diagnostic(`again: pump on ${Math.round(on.ms)}, pump off ${Math.round(off.ms)}`);
      fastestBase = Math.min(fastestBase, on.ms);
      fastestOff = Math.min(fastestOff, off.ms);
    }
    assert.ok(fastestOff - fastestBase >= 800, `SEEK2MP4_IDLE_PUMP=0 (${Math.round(fastestOff)} ms) must show idle stall vs the fastest comparable render (${Math.round(fastestBase)} ms)`);
  });
});

describe('round 41 regression suite (sameRafTurn, convertToBlob/rIC, lazy img, WAAPI rate, ScrollTimeline, View Transitions, SMIL, VT observer warning)', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const fix = (name) => path.join(rootDir, 'test', 'fixtures', name);
  const probeRgbAtTime = (mp4, tSec, w, h, x, y) => {
    const buf = execFileSync(ffmpegBin, [
      '-v', 'error', '-ss', String(tSec), '-i', mp4,
      '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
    ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const o = (y * w + x) * 3;
    return [buf[o], buf[o + 1], buf[o + 2]];
  };
  const probeRgbAtFrame = (mp4, frameIdx, w, h, x, y) => {
    const buf = execFileSync(ffmpegBin, [
      '-v', 'error', '-i', mp4, '-vf', `select=eq(n\\,${frameIdx})`,
      '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
    ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const o = (y * w + x) * 3;
    return [buf[o], buf[o + 1], buf[o + 2]];
  };
  const findBoxLeftX = (mp4, tSec, w, y, pred) => {
    const buf = execFileSync(ffmpegBin, [
      '-v', 'error', '-ss', String(tSec), '-i', mp4,
      '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
    ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      if (pred(buf[o], buf[o + 1], buf[o + 2])) return x;
    }
    return -1;
  };

  timed('sameRafTurn keeps multi-microtask timer VT at ~1.5 ms frame p50 (not 3.2 ms)', async () => {
    const o1 = path.join(tmpDir, 'r41-raf-w1.mp4');
    const o2 = path.join(tmpDir, 'r41-raf-w2.mp4');
    // This measures page-side frame time. With QuickSync, the next segment's ffmpeg starts while the
    // previous one finishes (round 56); on a 2-core Intel machine that contention alone lifted the p50
    // to 2.55-2.64 ms. Keep one ffmpeg at a time so the bound still isolates the sameRafTurn fix.
    const prevOverlap = process.env.SEEK2MP4_FF_OVERLAP;
    process.env.SEEK2MP4_FF_OVERLAP = '0';
    let res1;
    try {
      res1 = await render({ entry: fix('r41-async-raf-turn.html'), output: o1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
      await render({ entry: fix('r41-async-raf-turn.html'), output: o2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    } finally {
      if (prevOverlap === undefined) delete process.env.SEEK2MP4_FF_OVERLAP; else process.env.SEEK2MP4_FF_OVERLAP = prevOverlap;
    }
    assertSamePicture(o1, o2, 'timer VT must show the same picture w1 == w2');
    // The 2.4 ms bound was calibrated on the Windows GPU backend (fixed 1.5 ms, regressed 3.2 ms).
    // The CPU backend composites in software: there a control page without the microtask chain
    // already takes 1.8-2.7 ms per frame, so an absolute bound cannot tell the regression apart.
    if (!cpuBackend) {
      assert.ok(res1.poolStats.frameP50Ms < 2.4, `expected frameP50Ms < 2.4 ms after sameRafTurn fix, got ${res1.poolStats.frameP50Ms} ms`);
    }
  });

  it('OffscreenCanvas.convertToBlob byte-parity matrix matches native Chromium across 2D GPU/SW/opaque/WebGL', () => {
    const require = createRequire(import.meta.url);
    const electronBin = require('electron');
    const idleModPath = path.join(rootDir, 'electron', 'idle-fast-path.cjs');
    const blankHtml = path.join(tmpDir, 'r41-ctb-blank.html');
    fs.writeFileSync(blankHtml, '<!doctype html><html><body></body></html>');
    const harnessPath = path.join(tmpDir, 'r41-ctb-matrix.cjs');
    const outJson = path.join(tmpDir, 'r41-ctb-matrix.json');
    fs.writeFileSync(harnessPath, `
      const fs = require('fs');
      const { pathToFileURL } = require('url');
      const { app, BrowserWindow } = require('electron');
      const BLANK_HTML = ${JSON.stringify(blankHtml)};
      const IDLE_MOD = ${JSON.stringify(idleModPath)};
      const OUT_JSON = ${JSON.stringify(outJson)};
      app.whenReady().then(async () => {
        let code = 0;
        const win = new BrowserWindow({ show: false, width: 320, height: 240, webPreferences: { offscreen: true, nodeIntegration: true, contextIsolation: false } });
        try {
          win.webContents.setFrameRate(20);
          await win.loadURL(pathToFileURL(BLANK_HTML).href);
          const rep = await win.webContents.executeJavaScript(\`(async () => {
            const { installIdleFastPath } = require(\${JSON.stringify(IDLE_MOD)});
            const draw = (ctx) => {
              ctx.clearRect(0, 0, 96, 64);
              ctx.fillStyle = 'rgba(255, 60, 120, 0.45)';
              ctx.fillRect(4, 4, 60, 40);
              ctx.fillStyle = 'rgba(10, 200, 255, 0.75)';
              ctx.beginPath(); ctx.arc(54, 34, 22, 0, Math.PI * 2); ctx.fill();
            };
            const bytes = async (b) => Array.from(new Uint8Array(await b.arrayBuffer()));
            const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
            const mk = () => {
              const gpu = new OffscreenCanvas(96, 64); draw(gpu.getContext('2d'));
              const sw = new OffscreenCanvas(96, 64); draw(sw.getContext('2d', { willReadFrequently: true }));
              const opq = new OffscreenCanvas(96, 64); draw(opq.getContext('2d', { alpha: false }));
              const glc = new OffscreenCanvas(32, 32); const gl = glc.getContext('webgl2');
              if (gl) { gl.clearColor(0.2, 0.5, 0.8, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
              return { gpu, sw, opq, glc };
            };
            const cases = [
              ['gpu', undefined, true],
              ['gpu', { type: 'image/png' }, true],
              ['gpu', { type: 'image/jpeg' }, true],
              ['gpu', { type: 'image/jpeg', quality: 0.72 }, true],
              ['gpu', { type: 'image/webp' }, true],
              ['gpu', { type: 'image/webp', quality: 0.65 }, true],
              ['sw', { type: 'image/png' }, true],
              ['opq', { type: 'image/png' }, false],
              ['opq', { type: 'image/jpeg', quality: 0.8 }, true],
              ['gpu', { type: 'image/bmp' }, false],
              ['glc', { type: 'image/png' }, false]
            ];
            const refs = [];
            {
              const cs = mk();
              for (const [k, opt] of cases) {
                const b = await (opt === undefined ? cs[k].convertToBlob() : cs[k].convertToBlob(opt));
                refs.push({ type: b.type, bytes: await bytes(b) });
              }
            }
            const inst = installIdleFastPath(window, { toBlobFast: true, idlePump: false, ricCapture: true });
            const cs = mk();
            const failures = [];
            for (let i = 0; i < cases.length; i++) {
              const [k, opt, expectFast] = cases[i];
              const bf = inst.getStats().fastConvertToBlobCount;
              const b = await (opt === undefined ? cs[k].convertToBlob() : cs[k].convertToBlob(opt));
              const usedFast = inst.getStats().fastConvertToBlobCount > bf;
              const got = await bytes(b);
              if (usedFast !== expectFast || b.type !== refs[i].type || !eq(got, refs[i].bytes)) {
                failures.push({ case: k + ':' + JSON.stringify(opt), expectFast, usedFast, typeMatch: b.type === refs[i].type, len: [refs[i].bytes.length, got.length] });
              }
            }
            let noCtxErr = null;
            try { await new OffscreenCanvas(32, 32).convertToBlob(); } catch (e) { noCtxErr = e.name; }
            return { failures, noCtxErr };
          })()\`);
          fs.writeFileSync(OUT_JSON, JSON.stringify(rep));
        } catch (err) {
          console.error(err);
          code = 1;
        } finally {
          win.destroy();
          app.exit(code);
        }
      });
    `);
    const r = spawnSync(electronBin, [...harnessElectronArgs(), harnessPath], { encoding: 'utf8', env: electronSpawnEnv(), timeout: 30000, windowsHide: true });
    assert.equal(r.status, 0, `convertToBlob matrix harness failed: ${r.stderr}`);
    const rep = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.deepEqual(rep.failures, [], `convertToBlob byte-parity failures: ${JSON.stringify(rep.failures)}`);
    assert.equal(rep.noCtxErr, 'InvalidStateError');
  });

  timed('requestIdleCallback and OffscreenCanvas.convertToBlob inside window.seek complete fast and deterministically', async () => {
    const o1 = path.join(tmpDir, 'r41-ric-w1.mp4');
    const o2 = path.join(tmpDir, 'r41-ric-w2.mp4');
    const t0 = performance.now();
    await render({ entry: fix('r41-ric-converttoblob.html'), output: o1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    const elapsed = performance.now() - t0;
    await render({ entry: fix('r41-ric-converttoblob.html'), output: o2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(o1, o2, 'rIC + convertToBlob in seek must show the same picture w1 == w2');
    assert.ok(elapsed < 4000, `expected < 4000 ms (no idle stall/hang), took ${Math.round(elapsed)} ms`);
    const redPx = probeRgbAtTime(o1, 0.25, 640, 360, 120, 180);
    const greenPx = probeRgbAtTime(o1, 0.75, 640, 360, 240, 180);
    assert.ok(redPx[0] > 180 && redPx[1] < 100, `expected red tile at 0.25s, got ${redPx}`);
    assert.ok(greenPx[1] > 160 && greenPx[0] < 100, `expected green tile at 0.75s, got ${greenPx}`);
  });

  it('eager-loads <img loading="lazy"> before capture (no missing pop-in frame, broken image does not hang)', async () => {
    const o1 = path.join(tmpDir, 'r41-lazy-w1.mp4');
    const o2 = path.join(tmpDir, 'r41-lazy-w2.mp4');
    await render({ entry: fix('r41-lazy-img.html'), output: o1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fix('r41-lazy-img.html'), output: o2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(o1, o2, 'lazy img render must show the same picture w1 == w2');
    // Frame 30 (t=0.5s) is the exact pop-in frame; purple tile (#a855f7) must already be decoded
    const px = probeRgbAtFrame(o1, 30, 640, 360, 320, 160);
    assert.ok(px[0] > 140 && px[1] < 120 && px[2] > 210, `expected decoded purple tile on pop-in frame 30, got rgb(${px.join(',')})`);
  });

  it('pure WAAPI respects playbackRate, reverse(), startTime, and delay accurately', async () => {
    const o1 = path.join(tmpDir, 'r41-waapi-w1.mp4');
    const o2 = path.join(tmpDir, 'r41-waapi-w2.mp4');
    await render({ entry: fix('r41-waapi-rate.html'), output: o1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fix('r41-waapi-rate.html'), output: o2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(o1, o2, 'WAAPI rate/reverse/startTime must show the same picture w1 == w2');
    // At t=1.0s:
    // fast (dur 4s, rate 2 -> ct=2s -> 50% -> x = 40 + 240 = 280)
    // rev (dur 2s, reverse -> ct=1s -> 50% -> x = 280; at t=0.25s -> ct=1.75s -> x = 40 + 420 = 460)
    // start (startTime=500ms, dur 1s -> at t=0.25s x=40; at t=1.0s ct=500ms -> x=280)
    // delay (delay=500ms, dur 2s, rate=2 -> at t=1.0s ct=2000ms, active=1500ms -> 75% -> x = 40 + 360 = 400)
    const fastX = findBoxLeftX(o1, 1.0, 640, 55, (r, g, b) => b > 180 && r < 100);
    const revX025 = findBoxLeftX(o1, 0.25, 640, 135, (r, g, b) => r > 180 && g < 100);
    const startX025 = findBoxLeftX(o1, 0.25, 640, 215, (r, g, b) => g > 160 && r < 100);
    const startX100 = findBoxLeftX(o1, 1.0, 640, 215, (r, g, b) => g > 160 && r < 100);
    const delayX100 = findBoxLeftX(o1, 1.0, 640, 295, (r, g, b) => r > 180 && g > 120 && b < 80);
    assert.ok(Math.abs(fastX - 280) <= 15, `playbackRate=2 box x expected ~280, got ${fastX}`);
    assert.ok(Math.abs(revX025 - 460) <= 15, `reverse() box x at 0.25s expected ~460, got ${revX025}`);
    assert.ok(Math.abs(startX025 - 40) <= 10, `startTime=500 box x at 0.25s expected ~40, got ${startX025}`);
    assert.ok(Math.abs(startX100 - 280) <= 15, `startTime=500 box x at 1.0s expected ~280, got ${startX100}`);
    assert.ok(Math.abs(delayX100 - 400) <= 15, `delay=500+rate=2 box x at 1.0s expected ~400, got ${delayX100}`);
  });

  it('CSS Scroll-Driven Animations (ScrollTimeline) animate smoothly in virtual-time mode', async () => {
    const o1 = path.join(tmpDir, 'r41-scroll-w1.mp4');
    const o2 = path.join(tmpDir, 'r41-scroll-w2.mp4');
    await render({ entry: fix('r41-scroll-vt.html'), output: o1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fix('r41-scroll-vt.html'), output: o2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(o1, o2, 'ScrollTimeline VT must show the same picture w1 == w2');
    const x05 = findBoxLeftX(o1, 0.5, 640, 180, (r, g, b) => b > 180 && g > 140);
    const x1 = findBoxLeftX(o1, 1.0, 640, 180, (r, g, b) => b > 180 && g > 140);
    const x2 = findBoxLeftX(o1, 1.8, 640, 180, (r, g, b) => b > 180 && g > 140);
    assert.ok(Math.abs(x05 - 155) <= 20, `ScrollTimeline bar x at 0.5s expected ~155, got ${x05}`);
    assert.ok(Math.abs(x1 - 270) <= 20, `ScrollTimeline bar x at 1.0s expected ~270, got ${x1}`);
    assert.ok(x2 > 420, `ScrollTimeline bar x at 1.8s expected > 420, got ${x2}`);
  });

  it('View Transitions render without crashing, stay deterministic w1 == w2, and hide #__mk from document.getAnimations()', async () => {
    const o1 = path.join(tmpDir, 'r41-vt-trans-w1.mp4');
    const o2 = path.join(tmpDir, 'r41-vt-trans-w2.mp4');
    await render({ entry: fix('r41-view-transitions.html'), output: o1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fix('r41-view-transitions.html'), output: o2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(o1, o2, 'View Transitions must show the same picture w1 == w2');
    // A late request for the frame after startViewTransition (a loaded machine: macOS CI, w=2)
    // let Blink start the ::view-transition-* animations between two frames, and they were pinned
    // to the previous frame's time: the whole transition ran one frame early.
    const o3 = path.join(tmpDir, 'r41-vt-trans-slow.mp4');
    process.env.SEEK2MP4_TEST_SLOW_SEEK = `${31 / 60}:400`;
    try {
      await render({ entry: fix('r41-view-transitions.html'), output: o3, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    } finally {
      delete process.env.SEEK2MP4_TEST_SLOW_SEEK;
    }
    assertSamePicture(o3, o1, 'View Transitions must not depend on how fast the next frame is requested');
    const cleanPx = probeRgbAtTime(o1, 1.5, 640, 360, 70, 50);
    const endCardPx = probeRgbAtTime(o1, 1.5, 640, 360, 520, 190);
    assert.ok(cleanPx[1] > 160 && cleanPx[0] < 100, `document.getAnimations() leaked internal #__mk pseudo: indicator rgb(${cleanPx.join(',')})`);
    assert.ok(endCardPx[1] > 160 && endCardPx[0] < 100, `moved card expected green at 1.5s, got rgb(${endCardPx.join(',')})`);
  });

  it('standalone SVG SMIL (outer + nested <svg>) and hybrid VT SMIL (incl. dynamic <svg>) render accurately and deterministically', async () => {
    const s1 = path.join(tmpDir, 'r41-smil-w1.mp4');
    const s2 = path.join(tmpDir, 'r41-smil-w2.mp4');
    await render({ entry: fix('r41-svg-smil.html'), output: s1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fix('r41-svg-smil.html'), output: s2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(s1, s2, 'standalone SMIL must show the same picture w1 == w2');
    const outerX = findBoxLeftX(s1, 1.0, 640, 100, (r, g, b) => b > 180 && g > 140);
    const innerX = findBoxLeftX(s1, 1.0, 640, 270, (r, g, b) => r > 190 && g > 80 && b < 80);
    // cx at t=1.0s is 320, r=35 -> left edge ~285
    assert.ok(Math.abs(outerX - 285) <= 15, `outer SMIL circle left x expected ~285, got ${outerX}`);
    assert.ok(Math.abs(innerX - 285) <= 15, `nested <svg> SMIL circle left x expected ~285, got ${innerX}`);

    const h1 = path.join(tmpDir, 'r41-smil-hyb-w1.mp4');
    const h2 = path.join(tmpDir, 'r41-smil-hyb-w2.mp4');
    await render({ entry: fix('r41-svg-smil-hybrid-vt.html'), output: h1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fix('r41-svg-smil-hybrid-vt.html'), output: h2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(h1, h2, 'hybrid VT SMIL must show the same picture w1 == w2');
    const hybStaticX = findBoxLeftX(h1, 1.0, 640, 80, (r, g, b) => b > 180 && g > 140);
    // Dynamic yellow circle inserted at t=0.5s with dur=1s -> at t=1.0s (elapsed 0.5s), cx=320, r=30 -> left ~290
    const hybDynX = findBoxLeftX(h1, 1.0, 640, 210, (r, g, b) => r > 180 && g > 160 && b < 100);
    assert.ok(Math.abs(hybStaticX - 285) <= 15, `hybrid static SMIL x expected ~285, got ${hybStaticX}`);
    assert.ok(Math.abs(hybDynX - 290) <= 20, `hybrid dynamically-added SMIL x expected ~290, got ${hybDynX}`);
  });

  it('emits a one-line warning in warnings/stderr/--stats when a VT page registers IO/RO with workers > 1', () => {
    const cli = path.join(rootDir, 'dist', 'cli.js');
    const o1 = path.join(tmpDir, 'r41-obs-w1.mp4');
    const o2 = path.join(tmpDir, 'r41-obs-w2.mp4');
    const run = (out, w) => spawnSync(process.execPath, [
      cli, 'render', fix('r41-vt-observers.html'), '-o', out,
      '--width', '640', '--height', '360', '--fps', '60', '--duration', '2', '--subframes', '1',
      '--segment-seconds', '1', '--workers', String(w), '--stats'
    ], { cwd: rootDir, encoding: 'utf8', timeout: 60000, env: { ...process.env, SEEK2MP4_SKIP_SETUP_CHECK: '1' } });
    const r1 = run(o1, 1);
    const r2 = run(o2, 2);
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r2.status, 0, r2.stderr);
    assert.doesNotMatch(r1.stderr, /IntersectionObserver|ResizeObserver/, 'workers=1 must not warn');
    assert.match(r2.stderr, /IntersectionObserver\/ResizeObserver.*workers=2/, 'workers=2 stderr must warn');
    assert.match(r2.stdout, /IntersectionObserver\/ResizeObserver.*workers=2/, 'workers=2 --stats must include warning');
  });
});

describe('round 42: <video> source redirect into Canvas 2D, WebGL, hidden/JS videos, and VT', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const fixUrl = (name, qs = '') => pathToFileURL(path.join(rootDir, 'test', 'fixtures', name)).href + qs;
  const clip30 = path.join(rootDir, 'test', 'fixtures', 'r42-clip-30fps.mp4');
  const clip60 = path.join(rootDir, 'test', 'fixtures', 'r42-clip-60fps.mp4');
  let tmpDir;
  let ffmpegBin;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-r42-'));
    ffmpegBin = resolveFfmpeg();
    if (!fs.existsSync(clip30)) {
      execFileSync(ffmpegBin, [
        '-y', '-v', 'error', '-f', 'lavfi',
        '-i', "color=c=#182030:s=640x360:r=30:d=2,geq=r='clip(40+200*sin(2*PI*(X/640+T/2)),0,255)':g='clip(40+200*sin(2*PI*(Y/360+T/1.5+0.33)),0,255)':b='clip(40+200*sin(2*PI*((X+Y)/1000-T/1.2+0.66)),0,255)'",
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '10', '-pix_fmt', 'yuv420p',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-g', '30', '-movflags', '+faststart', clip30
      ], { windowsHide: true });
    }
    if (!fs.existsSync(clip60)) {
      execFileSync(ffmpegBin, [
        '-y', '-v', 'error', '-f', 'lavfi',
        '-i', "color=c=#182030:s=640x360:r=60:d=2,geq=r='clip(40+200*cos(2*PI*(X/640-T/1.4)),0,255)':g='clip(40+200*sin(2*PI*(Y/360+T/1.1)),0,255)':b='clip(40+200*cos(2*PI*((X-Y)/640+T/1.7)),0,255)'",
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '10', '-pix_fmt', 'yuv420p',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-g', '60', '-movflags', '+faststart', clip60
      ], { windowsHide: true });
    }
  });

  after(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function extractFrameRgb(mp4Path, frameIdx, cropFilter = null) {
    const vf = cropFilter ? `select=eq(n\\,${frameIdx}),${cropFilter}` : `select=eq(n\\,${frameIdx})`;
    return execFileSync(ffmpegBin, [
      '-v', 'error', '-i', mp4Path,
      '-vf', vf, '-fps_mode', 'passthrough', '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
    ], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  }

  function computePsnr(a, b) {
    assert.equal(a.length, b.length, `buffer length mismatch: ${a.length} vs ${b.length}`);
    let mse = 0;
    for (let i = 0; i < a.length; i++) {
      const d = a[i] - b[i];
      mse += d * d;
    }
    mse /= a.length;
    return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
  }

  // Colour fidelity floor. Chromium's software YUV->RGB path (CPU backend: decoded VideoFrames are
  // converted on the CPU) reconstructs blue with a ~4.6% smaller Cb gain than BT.709 (measured on
  // in-gamut pixels: Y and V exact, U x0.954), costing 1-3 dB here. Frame alignment is still
  // checked: a one-frame shift on these clips scores 23-25 dB.
  const MIN_PSNR = cpuBackend ? 35 : 40;

  function assertMatchesRefAt3Times(outMp4, refMp4, srcFps, renFps, label) {
    for (const t of [0.25, 1.0, 1.75]) {
      const renIdx = Math.round(t * renFps);
      const actualT = renIdx / renFps;
      const srcIdx = Math.floor(actualT * srcFps + 1e-3);
      const got = extractFrameRgb(outMp4, renIdx);
      const ref = extractFrameRgb(refMp4, srcIdx);
      const p = computePsnr(got, ref);
      assert.ok(p >= MIN_PSNR, `${label} at t=${t}s (ren f=${renIdx}, src f=${srcIdx}): expected PSNR >= ${MIN_PSNR} dB, got ${p.toFixed(2)} dB`);
    }
  }

  it('redirects 2D ctx.drawImage(<video>) on window.seek across matching and mismatched FPS with w1 == w2 and opt-out', async () => {
    const o1 = path.join(tmpDir, 'r42-2d-30in30-w1.mp4');
    const o2 = path.join(tmpDir, 'r42-2d-30in30-w2.mp4');
    await render({ entry: fixUrl('r42-video-2d-drawimage.html', '?src=r42-clip-30fps.mp4'), output: o1, width: 640, height: 360, fps: 30, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fixUrl('r42-video-2d-drawimage.html', '?src=r42-clip-30fps.mp4'), output: o2, width: 640, height: 360, fps: 30, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(o1, o2, '2D drawImage must show the same picture w1 == w2');
    assertMatchesRefAt3Times(o1, clip30, 30, 30, '2D drawImage 30in30');

    // Mismatched FPS: 30 fps source rendered at 60 fps, and 60 fps source rendered at 30 fps
    const o30in60 = path.join(tmpDir, 'r42-2d-30in60.mp4');
    await render({ entry: fixUrl('r42-video-2d-drawimage.html', '?src=r42-clip-30fps.mp4'), output: o30in60, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertMatchesRefAt3Times(o30in60, clip30, 30, 60, '2D drawImage 30in60');

    const o60in30 = path.join(tmpDir, 'r42-2d-60in30.mp4');
    await render({ entry: fixUrl('r42-video-2d-drawimage.html', '?src=r42-clip-60fps.mp4'), output: o60in30, width: 640, height: 360, fps: 30, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertMatchesRefAt3Times(o60in30, clip60, 60, 30, '2D drawImage 60in30');

    // Opt-out SEEK2MP4_VIDEO_SOURCE_REDIRECT=0 disables video source redirection
    const oOff = path.join(tmpDir, 'r42-2d-optout.mp4');
    const prev = process.env.SEEK2MP4_VIDEO_SOURCE_REDIRECT;
    try {
      process.env.SEEK2MP4_VIDEO_SOURCE_REDIRECT = '0';
      await render({ entry: fixUrl('r42-video-2d-drawimage.html', '?src=r42-clip-30fps.mp4'), output: oOff, width: 640, height: 360, fps: 30, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_VIDEO_SOURCE_REDIRECT;
      else process.env.SEEK2MP4_VIDEO_SOURCE_REDIRECT = prev;
    }
    assert.notEqual(sha256File(oOff), sha256File(o1), 'SEEK2MP4_VIDEO_SOURCE_REDIRECT=0 must disable redirect');
  });

  it('redirects WebGL1/WebGL2 texImage2D and texSubImage2D(<video>) accurately with w1 == w2', async () => {
    const g1 = path.join(tmpDir, 'r42-gl1-w1.mp4');
    const g2 = path.join(tmpDir, 'r42-gl1-w2.mp4');
    await render({ entry: fixUrl('r42-video-webgl-teximage.html', '?src=r42-clip-60fps.mp4'), output: g1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fixUrl('r42-video-webgl-teximage.html', '?src=r42-clip-60fps.mp4'), output: g2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(g1, g2, 'WebGL1 texImage2D must show the same picture w1 == w2');
    assertMatchesRefAt3Times(g1, clip60, 60, 60, 'WebGL1 texImage2D 60in60');

    const gSub = path.join(tmpDir, 'r42-gl1-sub.mp4');
    await render({ entry: fixUrl('r42-video-webgl-teximage.html', '?src=r42-clip-30fps.mp4&mode=sub'), output: gSub, width: 640, height: 360, fps: 30, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertMatchesRefAt3Times(gSub, clip30, 30, 30, 'WebGL1 texSubImage2D 30in30');

    const g2Out = path.join(tmpDir, 'r42-gl2-30in60.mp4');
    await render({ entry: fixUrl('r42-video-webgl-teximage.html', '?src=r42-clip-30fps.mp4&gl=2'), output: g2Out, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertMatchesRefAt3Times(g2Out, clip30, 30, 60, 'WebGL2 texImage2D 30in60');
  });

  it('redirects hidden (display:none) and detached JS-created multiple <video> via drawImage, createPattern, and createImageBitmap', async () => {
    const m1 = path.join(tmpDir, 'r42-multi-w1.mp4');
    const m2 = path.join(tmpDir, 'r42-multi-w2.mp4');
    await render({ entry: fixUrl('r42-video-hidden-js.html'), output: m1, width: 640, height: 360, fps: 30, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fixUrl('r42-video-hidden-js.html'), output: m2, width: 640, height: 360, fps: 30, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(m1, m2, 'hidden + detached JS multi-video must show the same picture w1 == w2');

    for (const idx30 of [8, 30, 52]) {
      const ref30 = extractFrameRgb(clip30, idx30, 'crop=320:180:0:0');
      const ref60 = extractFrameRgb(clip60, idx30 * 2, 'crop=320:180:0:0');
      const qTL = extractFrameRgb(m1, idx30, 'crop=320:180:0:0');
      const qBL = extractFrameRgb(m1, idx30, 'crop=320:180:0:180');
      const qTR = extractFrameRgb(m1, idx30, 'crop=320:180:320:0');
      const qBR = extractFrameRgb(m1, idx30, 'crop=320:180:320:180');
      assert.ok(computePsnr(qTL, ref30) >= MIN_PSNR, `f=${idx30} drawImage(hidden) PSNR < ${MIN_PSNR} dB`);
      assert.ok(computePsnr(qBL, ref30) >= MIN_PSNR, `f=${idx30} createPattern(hidden) PSNR < ${MIN_PSNR} dB`);
      assert.ok(computePsnr(qTR, ref60) >= MIN_PSNR, `f=${idx30} drawImage(detached) PSNR < ${MIN_PSNR} dB`);
      assert.ok(computePsnr(qBR, ref60) >= MIN_PSNR, `f=${idx30} createImageBitmap(detached) PSNR < ${MIN_PSNR} dB`);
    }
  });

  it('seeks <video> before virtual-time step on VT 2D, VT WebGL, and visible-<video>+canvas pages with w1 == w2', async () => {
    const v1 = path.join(tmpDir, 'r42-vt-w1.mp4');
    const v2 = path.join(tmpDir, 'r42-vt-w2.mp4');
    await render({ entry: fixUrl('r42-video-vt.html', '?src=r42-clip-30fps.mp4'), output: v1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fixUrl('r42-video-vt.html', '?src=r42-clip-30fps.mp4'), output: v2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(v1, v2, 'VT drawImage must show the same picture w1 == w2');
    assertMatchesRefAt3Times(v1, clip30, 30, 60, 'VT 2D drawImage 30in60');
    // A frame Chromium drops makes the worker load the page, and its <video>, again.
    const vLost = path.join(tmpDir, 'r42-vt-lost.mp4');
    process.env.SEEK2MP4_TEST_LOSE_FRAME = '37';
    try {
      await render({ entry: fixUrl('r42-video-vt.html', '?src=r42-clip-30fps.mp4'), output: vLost, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    } finally {
      delete process.env.SEEK2MP4_TEST_LOSE_FRAME;
    }
    assertSamePicture(vLost, v1, 'a lost frame must not change a VT <video> page');

    const vg1 = path.join(tmpDir, 'r42-vt-gl-w1.mp4');
    const vg2 = path.join(tmpDir, 'r42-vt-gl-w2.mp4');
    await render({ entry: fixUrl('r42-video-webgl-teximage.html', '?src=r42-clip-60fps.mp4&vt=1'), output: vg1, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fixUrl('r42-video-webgl-teximage.html', '?src=r42-clip-60fps.mp4&vt=1'), output: vg2, width: 640, height: 360, fps: 60, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(vg1, vg2, 'VT WebGL texImage2D must show the same picture w1 == w2');
    assertMatchesRefAt3Times(vg1, clip60, 60, 60, 'VT WebGL texImage2D 60in60');

    // Visible <video> (left half) + 2D <canvas> drawImage(v) (right half) must show the same frame
    const vis1 = path.join(tmpDir, 'r42-vis-w1.mp4');
    const vis2 = path.join(tmpDir, 'r42-vis-w2.mp4');
    await render({ entry: fixUrl('r42-video-visible-and-canvas.html'), output: vis1, width: 640, height: 360, fps: 30, duration: 2, subframes: 1, segmentSeconds: 1, workers: 1 });
    await render({ entry: fixUrl('r42-video-visible-and-canvas.html'), output: vis2, width: 640, height: 360, fps: 30, duration: 2, subframes: 1, segmentSeconds: 1, workers: 2 });
    assertSamePicture(vis1, vis2, 'visible <video> + canvas must show the same picture w1 == w2');
    for (const idx of [8, 30, 52]) {
      const left = extractFrameRgb(vis1, idx, 'crop=320:360:0:0');
      const right = extractFrameRgb(vis1, idx, 'crop=320:360:320:0');
      const p = computePsnr(left, right);
      assert.ok(p >= 40, `visible video left vs canvas right at f=${idx}: expected PSNR >= 40 dB, got ${p.toFixed(2)} dB`);
    }
  });
});

describe('round 44 regression suite (net-idle, awaitReady pin, WAAPI/CSS FF events, load-timeout, 4xx warnings, virtual <audio>, AudioContext warning)', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const fix = (name) => path.join(rootDir, 'test', 'fixtures', name);
  const cliPath = path.join(rootDir, 'dist', 'cli.js');
  const probeRgbAtTime = (mp4, tSec, w, h, x, y) => {
    const buf = execFileSync(ffmpegBin, [
      '-v', 'error', '-ss', String(tSec), '-i', mp4,
      '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
    ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const o = (y * w + x) * 3;
    return [buf[o], buf[o + 1], buf[o + 2]];
  };
  const probeRgbAtFrame = (mp4, frameIdx, w, h, x, y) => {
    const buf = execFileSync(ffmpegBin, [
      '-v', 'error', '-i', mp4, '-vf', `select=eq(n\\,${frameIdx})`,
      '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
    ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const o = (y * w + x) * 3;
    return [buf[o], buf[o + 1], buf[o + 2]];
  };

  timed('Proposal 1: waits for initial fetch/XHR before frame 0 (w1 == w2, SEEK2MP4_NET_IDLE=0 opt-out) and pins VT rAF/clock during window.ready', async () => {
    const timers = [];
    const srv = http.createServer((req, res) => {
      if (req.url === '/slow-fetch') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html><body style="margin:0;width:640px;height:360px;background:#0f172a">
          <div id="box" style="position:absolute;left:20px;top:40px;width:140px;height:140px;background:#ef4444"></div>
          <script>
            let gotFetch = false, gotXhr = false;
            const paint = () => { if (gotFetch && gotXhr) document.getElementById('box').style.background = '#22c55e'; };
            fetch('/api/a').then(r => r.json()).then(() => { gotFetch = true; paint(); });
            const x = new XMLHttpRequest();
            x.open('GET', '/api/b', true);
            x.onload = () => { gotXhr = true; paint(); };
            x.send();
            let t0 = null;
            function tick(now) {
              if (t0 === null) t0 = now;
              document.getElementById('box').style.transform = 'translateX(' + Math.round(((now - t0) / 1000) * 160) + 'px)';
              requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
          </script></body></html>`);
      } else if (req.url === '/api/a' || req.url === '/api/b') {
        timers.push(setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }, 350));
      } else if (req.url === '/ready-pin') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html><body style="margin:0;width:640px;height:360px;background:#0f172a">
          <div id="ind" style="position:absolute;left:40px;top:40px;width:200px;height:200px;background:#ef4444"></div>
          <script>
            let ticks = 0;
            let firstNow = -1;
            function tick(now) {
              ticks++;
              if (firstNow < 0) firstNow = now;
              const ok = (ticks === 1 && firstNow === 0);
              if (ticks === 1) document.getElementById('ind').style.background = ok ? '#22c55e' : '#ef4444';
              requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
            window.ready = new Promise((r) => setTimeout(r, 350));
          </script></body></html>`);
      } else {
        res.writeHead(404); res.end('404');
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const f1 = path.join(tmpDir, 'r44-net-w1.mp4');
      const f2 = path.join(tmpDir, 'r44-net-w2.mp4');
      await render({ entry: `${base}/slow-fetch`, output: f1, width: 640, height: 360, fps: 30, duration: 2, segmentSeconds: 1, workers: 1 });
      await render({ entry: `${base}/slow-fetch`, output: f2, width: 640, height: 360, fps: 30, duration: 2, segmentSeconds: 1, workers: 2 });
      assertSamePicture(f1, f2, 'initial fetch/XHR page must show the same picture w1 == w2');
      const f0Rgb = probeRgbAtFrame(f1, 0, 640, 360, 80, 100);
      assert.ok(f0Rgb[1] > 170 && f0Rgb[0] < 80, `frame 0 must show green after fetch+XHR idle wait, got ${JSON.stringify(f0Rgb)}`);

      // Opt-out SEEK2MP4_NET_IDLE=0 skips waiting (frame 0 stays red)
      const fOff = path.join(tmpDir, 'r44-net-off.mp4');
      const rOff = await new Promise((resolve) => {
        const child = spawn(process.execPath, [
          cliPath, 'render', `${base}/slow-fetch`, '-o', fOff,
          '--width', '640', '--height', '360', '--fps', '30', '--duration', '1', '--workers', '1'
        ], { env: { ...process.env, SEEK2MP4_NET_IDLE: '0' } });
        let stdout = '', stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('exit', (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(rOff.status, 0, rOff.stderr);
      const offRgb = probeRgbAtFrame(fOff, 0, 640, 360, 80, 100);
      assert.ok(offRgb[0] > 180 && offRgb[1] < 100, `SEEK2MP4_NET_IDLE=0 should not wait for delayed fetch (expected red), got ${JSON.stringify(offRgb)}`);

      // window.ready must keep VT rAF frozen and clock pinned at 0.
      // The indicator page is still by design (its colour is set once, on the first tick),
      // so it opts in to a still video; allowStatic does not change which driver is picked.
      const pPin = path.join(tmpDir, 'r44-ready-pin.mp4');
      await render({ entry: `${base}/ready-pin`, output: pPin, width: 640, height: 360, fps: 30, duration: 1, workers: 1, allowStatic: true });
      const pinRgb = probeRgbAtFrame(pPin, 0, 640, 360, 120, 120);
      assert.ok(pinRgb[1] > 170 && pinRgb[0] < 80, `frame 0 must be green (ticks===1, firstNow===0 during window.ready), got ${JSON.stringify(pinRgb)}`);
    } finally {
      for (const t of timers) clearTimeout(t);
      srv.closeAllConnections();
      srv.close();
    }
  });

  it('Proposal 2a: WAAPI finish/onfinish and microtask-resolved rAF animations match w1 == w2 EXACT', async () => {
    const o1 = path.join(tmpDir, 'r44-waapi-w1.mp4');
    const o2 = path.join(tmpDir, 'r44-waapi-w2.mp4');
    await render({ entry: fix('r44-waapi-ff.html'), output: o1, width: 640, height: 360, fps: 60, duration: 2, segmentSeconds: 1, workers: 1 });
    await render({ entry: fix('r44-waapi-ff.html'), output: o2, width: 640, height: 360, fps: 60, duration: 2, segmentSeconds: 1, workers: 2 });
    assertSamePicture(o1, o2, 'WAAPI + microtask FF must show the same picture w1 == w2');
    const b1Rgb = probeRgbAtTime(o2, 1.5, 640, 360, 480, 100);
    const b2Rgb = probeRgbAtTime(o2, 1.5, 640, 360, 480, 260);
    assert.ok(b1Rgb[1] > 170 && b1Rgb[0] < 80, `WAAPI box #b1 must be green at x=420 on w=2, got ${JSON.stringify(b1Rgb)}`);
    assert.ok(b2Rgb[2] > 180 && b2Rgb[0] < 90, `microtask box #b2 must be blue at x=420 on w=2, got ${JSON.stringify(b2Rgb)}`);
  });

  it('Proposal 2b: CSS transitionend and animationiteration/animationend crossed during fast-forward match w1 == w2 EXACT', async () => {
    const o1 = path.join(tmpDir, 'r44-cssend-w1.mp4');
    const o2 = path.join(tmpDir, 'r44-cssend-w2.mp4');
    await render({ entry: fix('r44-css-transitionend-ff.html'), output: o1, width: 640, height: 360, fps: 60, duration: 2, segmentSeconds: 1, workers: 1 });
    await render({ entry: fix('r44-css-transitionend-ff.html'), output: o2, width: 640, height: 360, fps: 60, duration: 2, segmentSeconds: 1, workers: 2 });
    assertSamePicture(o1, o2, 'CSS transitionend/animationend FF must show the same picture w1 == w2');
    const slide3Rgb = probeRgbAtTime(o2, 1.7, 640, 360, 440, 100);
    const animEndRgb = probeRgbAtTime(o2, 1.7, 640, 360, 380, 260);
    assert.ok(slide3Rgb[0] > 180 && slide3Rgb[1] < 100, `slide 3 (#ef4444) must be reached at t=1.7s on w=2, got ${JSON.stringify(slide3Rgb)}`);
    assert.ok(animEndRgb[0] > 190 && animEndRgb[1] > 120 && animEndRgb[2] < 80, `animationend+iteration indicator (#f59e0b) must trigger on w=2, got ${JSON.stringify(animEndRgb)}`);
  });

  it('Proposal 3: --load-timeout bounds hung loadURL / window.ready / document.fonts.ready and warns on HTTP 4xx/5xx subresources', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/hang-script') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><html><head><script src="/never.js"></script></head><body></body></html>');
      } else if (req.url === '/never.js' || req.url === '/never.woff2') {
        // intentionally stall
      } else if (req.url === '/hang-ready') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><html><body><script>window.ready = new Promise(() => {}); window.seek = () => {};</script></body></html>');
      } else if (req.url === '/hang-font') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html><body><script>window.seek=()=>{}; window.addEventListener('load', () => { const ff = new FontFace('Stall', "url('/never.woff2')"); document.fonts.add(ff); ff.load().catch(() => {}); });</script></body></html>`);
      } else if (req.url === '/sub-404') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html><head><script src="/missing.js"></script></head><body style="margin:0;background:#111"><img src="/err500.png"><script>window.seek=()=>{};</script></body></html>`);
      } else if (req.url === '/missing.js') {
        res.writeHead(404); res.end('Not Found');
      } else if (req.url === '/err500.png') {
        res.writeHead(500); res.end('Server Error');
      } else {
        res.writeHead(404); res.end('404');
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      await assert.rejects(
        () => render({ entry: `${base}/hang-script`, output: path.join(tmpDir, 'r44-hang-s.mp4'), width: 320, height: 180, fps: 30, duration: 1, workers: 1, loadTimeout: 900 }),
        /Page load timed out after 900 ms/i
      );
      await assert.rejects(
        () => render({ entry: `${base}/hang-ready`, output: path.join(tmpDir, 'r44-hang-r.mp4'), width: 320, height: 180, fps: 30, duration: 1, workers: 1, loadTimeout: 800 }),
        /window\.ready timed out after 800 ms/i
      );
      await assert.rejects(
        () => render({ entry: `${base}/hang-font`, output: path.join(tmpDir, 'r44-hang-f.mp4'), width: 320, height: 180, fps: 30, duration: 1, workers: 1, loadTimeout: 800 }),
        /document\.fonts\.ready timed out after 800 ms/i
      );

      // Failed subresources surface in RenderResult.warnings, stderr, and --stats
      const out404 = path.join(tmpDir, 'r44-404.mp4');
      const r404 = await render({ entry: `${base}/sub-404`, output: out404, width: 320, height: 180, fps: 30, duration: 1, workers: 1 });
      assert.ok(Array.isArray(r404.warnings) && r404.warnings.some((w) => /missing\.js/.test(w) && /HTTP 404/.test(w)), `expected 404 warning, got ${JSON.stringify(r404.warnings)}`);
      assert.ok(r404.warnings.some((w) => /err500\.png/.test(w) && /HTTP 500/.test(w)), `expected 500 warning, got ${JSON.stringify(r404.warnings)}`);

      const cli404 = await new Promise((resolve) => {
        const child = spawn(process.execPath, [
          cliPath, 'render', `${base}/sub-404`, '-o', path.join(tmpDir, 'r44-404-cli.mp4'),
          '--width', '320', '--height', '180', '--fps', '30', '--duration', '1', '--workers', '1', '--stats'
        ]);
        let stdout = '', stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('exit', (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(cli404.status, 0, cli404.stderr);
      assert.match(cli404.stderr, /HTTP 404/);
      assert.match(cli404.stdout, /HTTP 404/);
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });

  it('Proposal 4 & 5: virtual <audio>/AudioContext syncs w1 == w2, transcodes .mp3/.wav via --audio, warns on --audio auto & AudioContext/AnalyserNode', async () => {
    // Virtual <audio> + AudioContext.currentTime sync w1 == w2
    const a1 = path.join(tmpDir, 'r44-vaud-w1.mp4');
    const a2 = path.join(tmpDir, 'r44-vaud-w2.mp4');
    const r1 = await render({ entry: fix('r44-virtual-audio.html'), output: a1, width: 640, height: 360, fps: 30, duration: 2, segmentSeconds: 1, workers: 1 });
    await render({ entry: fix('r44-virtual-audio.html'), output: a2, width: 640, height: 360, fps: 30, duration: 2, segmentSeconds: 1, workers: 2 });
    assertSamePicture(a1, a2, 'virtual <audio> + AudioContext.currentTime must show the same picture w1 == w2');
    assert.ok(r1.warnings && r1.warnings.some((w) => /AudioContext/i.test(w)), 'must warn on AudioContext in VT mode');
    const audLed = probeRgbAtTime(a2, 1.3, 640, 360, 160, 180);
    const tuLed = probeRgbAtTime(a2, 1.3, 640, 360, 340, 180);
    const acLed = probeRgbAtTime(a2, 1.3, 640, 360, 520, 180);
    assert.ok(audLed[1] > 170 && audLed[0] < 80, `virtual <audio> LED must be green at t=1.3s, got ${JSON.stringify(audLed)}`);
    assert.ok(tuLed[2] > 180 && tuLed[1] > 140, `timeupdate LED must be sky-blue at t=1.3s, got ${JSON.stringify(tuLed)}`);
    assert.ok(acLed[0] > 190 && acLed[1] > 120 && acLed[2] < 80, `AudioContext.currentTime LED must be amber at t=1.3s, got ${JSON.stringify(acLed)}`);

    // Opt-out SEEK2MP4_VIRTUAL_AUDIO=0 disables virtual <audio> advancement (LED stays slate).
    // With the clocks frozen nothing on the page changes, so the render opts in to a still video.
    const aOff = path.join(tmpDir, 'r44-vaud-off.mp4');
    const rVaOff = spawnSync(process.execPath, [
      cliPath, 'render', fix('r44-virtual-audio.html'), '-o', aOff,
      '--width', '640', '--height', '360', '--fps', '30', '--duration', '2', '--workers', '1', '--allow-static'
    ], { encoding: 'utf8', env: { ...process.env, SEEK2MP4_VIRTUAL_AUDIO: '0' }, timeout: 30000 });
    assert.equal(rVaOff.status, 0, rVaOff.stderr);
    const offLed = probeRgbAtTime(aOff, 1.3, 640, 360, 160, 180);
    assert.ok(offLed[1] < 100, `SEEK2MP4_VIRTUAL_AUDIO=0 should leave <audio> un-virtualized (slate), got ${JSON.stringify(offLed)}`);

    // Proposal 5: AnalyserNode warning in RenderResult.warnings, stderr, and --stats
    const outWa = path.join(tmpDir, 'r44-wa-warn.mp4');
    const rWa = await render({ entry: fix('r44-webaudio-warn.html'), output: outWa, width: 640, height: 360, fps: 30, duration: 1, workers: 1 });
    assert.ok(rWa.warnings && rWa.warnings.some((w) => /AnalyserNode/i.test(w)), `expected AnalyserNode warning, got ${JSON.stringify(rWa.warnings)}`);
    const cliWa = spawnSync(process.execPath, [
      cliPath, 'render', fix('r44-webaudio-warn.html'), '-o', path.join(tmpDir, 'r44-wa-warn-cli.mp4'),
      '--width', '640', '--height', '360', '--fps', '30', '--duration', '1', '--workers', '1', '--stats'
    ], { encoding: 'utf8', timeout: 30000 });
    assert.equal(cliWa.status, 0, cliWa.stderr);
    assert.match(cliWa.stderr, /AnalyserNode/);
    assert.match(cliWa.stdout, /AnalyserNode/);

    // Proposal 4 muxing: explicit --audio .mp3 transcodes to AAC; --audio auto on Howler-only warns
    const mp3Path = path.join(tmpDir, 'r44-tone.mp3');
    execFileSync(ffmpegBin, ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libmp3lame', mp3Path], { windowsHide: true });
    const outMp3 = path.join(tmpDir, 'r44-mux-mp3.mp4');
    const rMp3 = await render({ entry: indexHtml, output: outMp3, width: 320, height: 180, fps: 30, duration: 1, workers: 1, audio: mp3Path });
    assert.equal(rMp3.audio, true);
    assert.equal(rMp3.audioTrack?.codec, 'mp4a');
    const decMp3 = spawnSync(ffmpegBin, ['-v', 'error', '-i', outMp3, '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
    assert.equal(decMp3.status, 0, `transcoded MP3+MP4 decode failed: ${decMp3.stderr}`);
  });
});

describe('round 46 contiguous virtual-time scheduling', () => {
  it('a slow load does not let CSS animation events fire in real time before the first virtual frame', async () => {
    const os2 = await import('node:os');
    const { render: render2 } = await import('../dist/index.js');
    const { execFileSync: exec2 } = await import('node:child_process');
    const dir = fs.mkdtempSync(path.join(os2.tmpdir(), 'seek2mp4-r46s-'));
    const entry = path.resolve('test', 'fixtures', 'r46-slow-load-css.html');
    const ffmpegBin = resolveFfmpeg();
    const rgbAt = (f, t, x, y) => {
      const buf = exec2(ffmpegBin, ['-nostdin', '-v', 'error', '-ss', String(t), '-i', f, '-frames:v', '1', '-vf', `crop=4:4:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true });
      return [buf[0], buf[1], buf[2]];
    };
    try {
      const o1 = path.join(dir, 'w1.mp4');
      const o2 = path.join(dir, 'w2.mp4');
      await render2({ entry, output: o1, width: 640, height: 360, fps: 60, duration: 1, segmentSeconds: 0.5, workers: 1 });
      await render2({ entry, output: o2, width: 640, height: 360, fps: 60, duration: 1, segmentSeconds: 0.5, workers: 2 });
      assertSamePicture(o1, o2);
      const start = rgbAt(o1, 0.05, 60, 160);
      assert.ok(start[0] < 80 && start[2] < 120, `box must still be grey (#334155) at 0.05 s, got ${JSON.stringify(start)} (purple = animationend fired during load)`);
      const end = rgbAt(o1, 0.8, 350, 160);
      assert.ok(end[0] > 200 && end[1] > 120 && end[2] < 60, `box must be orange (#f59e0b) after the animation, got ${JSON.stringify(end)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warm multi-wave VT renders (tail-worker reload) stay byte-identical to a cold 1-worker render', async () => {
    const os2 = await import('node:os');
    const { render: render2, createRenderer: createRenderer2 } = await import('../dist/index.js');
    const dir = fs.mkdtempSync(path.join(os2.tmpdir(), 'seek2mp4-r46-'));
    const entry = path.resolve('bench', 'ai-pages', 'a-gsap.html');
    assert.ok(fs.existsSync(path.resolve('bench', 'ai-pages', 'vendor', 'node_modules', 'gsap', 'dist', 'gsap.min.js')),
      'bench/ai-pages/a-gsap.html needs its pinned libraries: run node bench/ai-pages/setup.mjs once');
    try {
      const ref = path.join(dir, 'ref.mp4');
      await render2({ entry, output: ref, width: 640, height: 360, fps: 30, duration: 6, segmentSeconds: 1, workers: 1 });
      const r = await createRenderer2({ entry, width: 640, height: 360, fps: 30, workers: 2 });
      try {
        for (let i = 0; i < 3; i++) {
          const o = path.join(dir, `warm${i}.mp4`);
          await r.render({ output: o, duration: 6, segmentSeconds: 1 });
          assertSamePicture(o, ref, `warm run ${i} differs from cold w=1`);
        }
      } finally {
        await r.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('round 47 fast-forward no-op: scoped clip, putImageData, never-cleared canvases', () => {
  const renderCli = async (entry, output, extra, env) => {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [path.resolve('dist', 'cli.js'), 'render', entry, '-o', output,
      '--width', '640', '--height', '360', '--fps', '30', '--duration', '3', '--segment-seconds', '0.5', ...extra],
      { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 180000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr || r.stdout);
  };

  it('clip inside save/restore, full and partial putImageData: 3 workers == no-op disabled', async () => {
    const os2 = await import('node:os');
    const dir = fs.mkdtempSync(path.join(os2.tmpdir(), 'seek2mp4-r47a-'));
    const entry = path.resolve('test', 'fixtures', 'r47-ff-clip-putimage.html');
    try {
      await renderCli(entry, path.join(dir, 'ref.mp4'), ['--workers', '3'], { SEEK2MP4_NOOP_FF: '0' });
      await renderCli(entry, path.join(dir, 'w3.mp4'), ['--workers', '3'], {});
      await renderCli(entry, path.join(dir, 'w1.mp4'), ['--workers', '1'], {});
      assertSamePicture(path.join(dir, 'w3.mp4'), path.join(dir, 'ref.mp4'));
      assertSamePicture(path.join(dir, 'w1.mp4'), path.join(dir, 'ref.mp4'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a canvas drawn only in the first animation frame stays visible in later segments', async () => {
    const os2 = await import('node:os');
    const { execFileSync: exec2 } = await import('node:child_process');
    const dir = fs.mkdtempSync(path.join(os2.tmpdir(), 'seek2mp4-r47b-'));
    const entry = path.resolve('test', 'fixtures', 'r47-static-first-frame.html');
    try {
      const out = path.join(dir, 'w3.mp4');
      await renderCli(entry, out, ['--workers', '3'], {});
      const buf = exec2(resolveFfmpeg(), ['-nostdin', '-v', 'error', '-ss', '2.0', '-i', out, '-frames:v', '1',
        '-vf', 'crop=4:4:150:110', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true });
      assert.ok(buf[0] > 150 && buf[2] > 200, `static purple background must survive at 2 s, got ${[buf[0], buf[1], buf[2]]}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('virtual time: a render whose frames never change fails instead of writing a still video', () => {
  const cli = (entry, output, extra = []) => spawnSync(process.execPath, [path.resolve('dist', 'cli.js'), 'render', entry, '-o', output,
    '--width', '640', '--height', '360', '--fps', '30', '--duration', '2', ...extra],
    { encoding: 'utf8', timeout: 180000, windowsHide: true });

  it('a paused "player" page (rAF loop that only moves time while playing) exits non-zero with a clear error and no output', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-still-'));
    try {
      const out = path.join(dir, 'still.mp4');
      // Default encoder: the still check runs on every path (hashed on the GPU with Direct NVENC and
      // Direct QuickSync, as ffmpeg receives the frames elsewhere).
      const r = cli(path.resolve('test', 'fixtures', 'fx-player-paused.html'), out);
      assert.notEqual(r.status, 0, `expected a failure, got exit ${r.status}: ${r.stdout}`);
      assert.match(r.stderr, /virtual time advanced but the page did not change: all 60 frames are identical/);
      assert.match(r.stderr, /--allow-static/);
      assert.equal(fs.existsSync(out), false, 'a failed render must not leave an output file');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--allow-static renders the same page', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-still-'));
    try {
      const out = path.join(dir, 'still.mp4');
      const r = cli(path.resolve('test', 'fixtures', 'fx-player-paused.html'), out, ['--allow-static']);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(decodeRgbFrames(out, 640, 360).count, 60);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a page that is still for 1.5 s and then moves is not a still video', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-still-'));
    try {
      const out = path.join(dir, 'late.mp4');
      const r = cli(path.resolve('test', 'fixtures', 'vt-late-start.html'), out);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(decodeRgbFrames(out, 640, 360).count, 60);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('window.__fx bridge: --seek auto renders a player page without an adapter', () => {
  const fxPage = path.resolve('test', 'fixtures', 'fx-bridge.html');
  const cliRun = (args) => spawnSync(process.execPath, [path.resolve('dist', 'cli.js'), 'render', ...args],
    { encoding: 'utf8', timeout: 180000, windowsHide: true });
  // Centre x of the green box on row 180 (box: 80 px wide, translateX(t / 2 s * 540 px)).
  const boxX = (buf, frameIdx) => {
    const W = 640;
    const row = frameIdx * W * 360 * 3 + 180 * W * 3;
    let sum = 0, n = 0;
    for (let x = 0; x < W; x++) {
      const o = row + x * 3;
      if (buf[o + 1] > 150 && buf[o] < 100 && buf[o + 2] < 140) { sum += x; n++; }
    }
    return n > 0 ? sum / n : -1;
  };
  const devbarRed = (buf) => { const o = (20 * 640 + 320) * 3; return buf[o] > 180 && buf[o + 1] < 110; };

  it('waits for __fx.ready, seeks through __fx.seek (t=0, middle and end differ) and is byte-identical w1 == w2', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-fx-'));
    try {
      const o1 = path.join(dir, 'w1.mp4');
      const o2 = path.join(dir, 'w2.mp4');
      // The same 1 s segments for both, so the comparison is across worker counts only. The default
      // segment length differs by backend (2 s on the Windows GPU path, 1 s on the CPU backend for this
      // clip), and segments that start at different frames give different encoder bytes (GOP).
      const base = { entry: fxPage, width: 640, height: 360, fps: 30, duration: 2, query: 'render=1', segmentSeconds: 1 };
      const r1 = await render({ ...base, output: o1, workers: 1 });
      await render({ ...base, output: o2, workers: 2 });
      assert.ok(r1.segmentStats.every((s) => s.seekDriver === 'fx-bridge'), `driver: ${JSON.stringify(r1.segmentStats.map((s) => s.seekDriver))}`);
      assertSamePicture(o1, o2, 'fx-bridge render must show the same picture w1 == w2');
      const { buf, count } = decodeRgbFrames(o1, 640, 360);
      assert.equal(count, 60);
      const xs = [0, 30, 59].map((f) => boxX(buf, f));
      const want = [40, 310, 40 + (59 / 30) * 270];
      for (let i = 0; i < 3; i++) assert.ok(Math.abs(xs[i] - want[i]) < 4, `box x at frames 0/30/59: got ${xs}, want ${want}`);
      assert.equal(devbarRed(buf), false, 'query render=1 must reach the page and hide its dev bar');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CLI: takes duration and fps from __fx when --duration/--fps are left out; --query works on a local file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-fx-'));
    try {
      const out = path.join(dir, 'cli.mp4');
      const r = cliRun([fxPage, '-o', out, '--width', '640', '--height', '360', '--query', 'render=1']);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /duration 2s, fps 30 from window\.__fx/);
      const { buf, count } = decodeRgbFrames(out, 640, 360);
      assert.equal(count, 60);
      assert.equal(devbarRed(buf), false, '--query render=1 must hide the dev bar');
      assert.ok(boxX(buf, 59) > boxX(buf, 0) + 400, 'the box must move across the clip');

      const outNoQuery = path.join(dir, 'noquery.mp4');
      const r2 = cliRun([fxPage, '-o', outNoQuery, '--width', '640', '--height', '360', '--fps', '30', '--duration', '1']);
      assert.equal(r2.status, 0, r2.stderr);
      assert.equal(devbarRed(decodeRgbFrames(outNoQuery, 640, 360).buf), true, 'without --query the dev bar shows');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CLI: a page without __fx still needs --duration, and an __fx that never becomes ready fails with a clear error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-fx-'));
    try {
      const r = cliRun([path.resolve('examples', 'dom-motion.html'), '-o', path.join(dir, 'a.mp4'), '--width', '640', '--height', '360', '--fps', '30']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /Missing --duration: the page has no window\.__fx bridge/);

      const stuck = path.join(dir, 'stuck.html');
      fs.writeFileSync(stuck, '<!doctype html><body><script>window.__fx = { bridge: 1, ready: false, duration: 2, fps: 30 };'
        + 'requestAnimationFrame(function t() { requestAnimationFrame(t); });</script></body>');
      const r2 = cliRun([stuck, '-o', path.join(dir, 'b.mp4'), '--width', '640', '--height', '360', '--fps', '30', '--duration', '1', '--load-timeout', '1500']);
      assert.notEqual(r2.status, 0);
      assert.match(r2.stderr, /window\.__fx\.ready did not become true within 1500 ms/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('player pages: --element renders one element, and --seek auto presses a lone play button', () => {
  const page = path.resolve('test', 'fixtures', 'canvas-player.html');
  const cliRun = (args) => spawnSync(process.execPath, [path.resolve('dist', 'cli.js'), 'render', ...args],
    { encoding: 'utf8', timeout: 180000, windowsHide: true });
  const base = (out, extra = []) => [page, '-o', out, '--fps', '30', '--duration', '2', '--element', '#stage', ...extra];
  // Left edge of the white box on row 90 of the 320x180 canvas (x = T / 2 s * 280).
  const boxLeft = (buf, frameIdx) => {
    const row = frameIdx * 320 * 180 * 3 + 90 * 320 * 3;
    for (let x = 0; x < 320; x++) if (buf[row + x * 3] > 200 && buf[row + x * 3 + 2] > 200) return x;
    return -1;
  };
  const greenPixels = (buf) => {
    let n = 0;
    for (let i = 0; i < buf.length; i += 3) if (buf[i + 1] > 200 && buf[i] < 100 && buf[i + 2] < 100) n++;
    return n;
  };

  it('takes the canvas size, clicks "▶ Play" at time 0, hides the page around it, and is byte-identical w1 == w2', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-player-'));
    try {
      const o1 = path.join(dir, 'w1.mp4');
      const o2 = path.join(dir, 'w2.mp4');
      // Same segment length on both sides (see the __fx test): only the worker count differs.
      const r1 = cliRun(base(o1, ['--workers', '1', '--segment-seconds', '1']));
      assert.equal(r1.status, 0, r1.stderr);
      assert.match(r1.stderr, /size 320x180 from <canvas> #stage/);
      assert.match(r1.stderr, /the page looks like a paused player: clicked "▶ Play" \(#play\) at time 0/);
      const r2 = cliRun(base(o2, ['--workers', '2', '--segment-seconds', '1']));
      assert.equal(r2.status, 0, r2.stderr);
      assertSamePicture(o1, o2, 'player render must show the same picture w1 == w2');
      const { buf, count } = decodeRgbFrames(o1, 320, 180);
      assert.equal(count, 60);
      // The page measures dt from its first tick after the click (dt = 0 there), so its clock runs one
      // frame behind the video's, as it does in a browser: frame n shows T = (n - 1) / 30.
      const xs = [0, 30, 59].map((f) => boxLeft(buf, f));
      const want = [0, Math.round((29 / 30) / 2 * 280), Math.round((58 / 30) / 2 * 280)];
      for (let i = 0; i < 3; i++) assert.ok(Math.abs(xs[i] - want[i]) <= 2, `box x at frames 0/30/59: got ${xs}, want ${want}`);
      assert.equal(greenPixels(buf), 0, 'the green title and controls around the canvas must be hidden');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--click #play gives the same video; --click none renders a still and fails', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-player-'));
    try {
      const auto = path.join(dir, 'auto.mp4');
      const explicit = path.join(dir, 'explicit.mp4');
      assert.equal(cliRun(base(auto)).status, 0);
      const r = cliRun(base(explicit, ['--click', '#play']));
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stderr, /looks like a paused player/);
      assertSamePicture(explicit, auto);

      const none = path.join(dir, 'none.mp4');
      // libx264: the still check does not run with Direct NVENC yet (see the virtual-time still test).
      const r2 = cliRun(base(none, ['--click', 'none', '--encoder', 'x264']));
      assert.notEqual(r2.status, 0);
      assert.match(r2.stderr, /did not change: all 60 frames are identical/);
      assert.equal(fs.existsSync(none), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('two play buttons: nothing is clicked (the render fails as a still); a missing --element fails with its selector', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-player-'));
    try {
      const r = cliRun(base(path.join(dir, 'two.mp4'), ['--query', 'two=1', '--encoder', 'x264']));
      assert.notEqual(r.status, 0);
      assert.doesNotMatch(r.stderr, /clicked/);
      assert.match(r.stderr, /did not change/);

      const r2 = cliRun([page, '-o', path.join(dir, 'x.mp4'), '--fps', '30', '--duration', '1', '--element', '#nope']);
      assert.notEqual(r2.status, 0);
      assert.match(r2.stderr, /--element "#nope" matched no element on the page/);

      const r3 = cliRun([page, '-o', path.join(dir, 'y.mp4'), '--width', '320', '--height', '180', '--fps', '30', '--duration', '1', '--click', '#nope']);
      assert.notEqual(r3.status, 0);
      assert.match(r3.stderr, /--click "#nope" matched no element on the page/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('without --element the whole page renders and the play click still applies', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-player-'));
    try {
      const out = path.join(dir, 'page.mp4');
      const r = cliRun([page, '-o', out, '--width', '640', '--height', '360', '--fps', '30', '--duration', '2']);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /clicked "▶ Play"/);
      const { buf } = decodeRgbFrames(out, 640, 360);
      assert.ok(greenPixels(buf) > 0, 'the page chrome stays when --element is not given');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('modal dialogs', () => {
  it('a page that opens a <dialog> with showModal() renders (its backdrop used to hide the frame marker and stall the render)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-dialog-'));
    try {
      const entry = path.join(dir, 'dialog.html');
      fs.writeFileSync(entry, `<!doctype html><style>body{margin:0;background:#fff}dialog{border:0;background:#f00;width:100px;height:100px}
        dialog::backdrop{background:rgba(0,0,0,.5)}</style><dialog></dialog><script>
        window.seek = (t) => { const d = document.querySelector('dialog'); if (t >= 0.5 && !d.open) d.showModal(); if (t >= 1 && d.open) d.close(); };
      </script>`);
      const files = [];
      for (const workers of [1, 2]) {
        const output = path.join(dir, `w${workers}.mp4`);
        await render({ entry, output, width: 320, height: 320, fps: 30, duration: 1.5, segmentSeconds: 0.5, workers, seekMode: 'custom' });
        files.push(output);
        const px = (sec, x, y) => [...execFileSync(ffmpegBin, ['-v', 'error', '-ss', String(sec), '-i', output, '-frames:v', '1',
          '-vf', `crop=2:2:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true }).subarray(0, 3)];
        const near = (got, want, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= 12), `${what}: ${got}`);
        near(px(0.2, 10, 10), [255, 255, 255], 'before the dialog');
        near(px(0.8, 10, 10), [128, 128, 128], 'backdrop over the page');
        near(px(0.8, 160, 160), [255, 0, 0], 'dialog');
        near(px(1.2, 10, 10), [255, 255, 255], 'after close()');
      }
      assertSamePicture(files[0], files[1], 'w=1 and w=2');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const mesaEgl = process.platform === 'linux' && cpuBackend
  && ['/usr/lib/x86_64-linux-gnu', '/usr/lib/aarch64-linux-gnu', '/usr/lib64'].some((d) => fs.existsSync(path.join(d, 'libEGL_mesa.so.0')));

describe('WebGL on Mesa llvmpipe (SEEK2MP4_CPU_WEBGL=llvmpipe)', { skip: !mesaEgl && 'needs the Linux CPU backend and libEGL_mesa.so.0' }, () => {
  it('repeats byte for byte, shows the same picture as SwiftShader, and never waits for a shared frame', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-llvmpipe-'));
    const prev = process.env.SEEK2MP4_CPU_WEBGL;
    try {
      const entry = path.join(dir, 'gl.html');
      fs.writeFileSync(entry, `<!doctype html><style>body{margin:0;background:#123}canvas{display:block}div{position:absolute;top:0;width:60px;height:60px;background:#fb3}</style>
        <canvas id="c" width="320" height="320"></canvas><div id="d"></div><script>
        const gl = c.getContext('webgl');
        const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
        const p = gl.createProgram();
        gl.attachShader(p, sh(gl.VERTEX_SHADER, 'attribute vec2 a; uniform float t; void main() { float s = sin(t), k = cos(t); gl_Position = vec4(mat2(k, s, -s, k) * a * 0.8, 0, 1); }'));
        gl.attachShader(p, sh(gl.FRAGMENT_SHADER, 'precision mediump float; uniform float t; void main() { gl_FragColor = vec4(gl_FragCoord.xy / 320.0, 0.5 + 0.5 * sin(t), 1); }'));
        gl.linkProgram(p); gl.useProgram(p);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 0, 1]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        window.seek = (t) => {
          gl.uniform1f(gl.getUniformLocation(p, 't'), t * 2); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLES, 0, 3);
          d.style.transform = 'translateX(' + t * 200 + 'px)';
        };
      </script>`);
      const run = async (name, mode, workers) => {
        process.env.SEEK2MP4_CPU_WEBGL = mode;
        const output = path.join(dir, name + '.mp4');
        const res = await render({ entry, output, width: 320, height: 320, fps: 30, duration: 1, segmentSeconds: 0.5, workers, crf: 4 });
        return { output, res, hash: sha256File(output) };
      };
      const one = await run('w1', 'llvmpipe', 1);
      const two = await run('w2', 'llvmpipe', 2);
      if (one.hash !== two.hash) assert.fail('w=1 and w=2 differ\n' + explainMismatch(one.output, one.res, two.output, two.res));
      assert.match(one.res.gpuRenderer, /Mesa llvmpipe/);
      assert.ok(one.res.segmentStats.every((s) => s.sharedMemory === false), 'this mode must use paint events');
      const slowest = Math.max(...one.res.segmentStats.flatMap((s) => s.frameMs ?? []));
      assert.ok(slowest < 2500, `a frame took ${slowest} ms: the 3 s wait for a shared frame is back`);

      const soft = await run('sw', 'swiftshader', 1);
      const cmp = spawnSync(ffmpegBin, ['-hide_banner', '-nostats', '-i', one.output, '-i', soft.output, '-lavfi', 'psnr', '-f', 'null', '-'],
        { windowsHide: true, encoding: 'utf8' });
      const worst = /min:(inf|[\d.]+)/.exec(cmp.stderr)?.[1];
      assert.ok(worst === 'inf' || Number(worst) >= 40, `the picture differs from SwiftShader: lowest frame ${worst} dB`);
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_CPU_WEBGL; else process.env.SEEK2MP4_CPU_WEBGL = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('shared-memory capture (Linux x64 CPU backend)', { skip: !(cpuBackend && shmCaptureSupported({})) && 'only on the Linux x64 CPU backend' }, () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-shm-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const run = async (name, entry, opts, shm = true) => {
    const output = path.join(dir, name + '.mp4');
    if (!shm) process.env.SEEK2MP4_SHM_CAPTURE = '0';
    try {
      const res = await render({ entry, output, width: 540, height: 960, fps: 30, segmentSeconds: 0.5, ...opts });
      return { output, res, hash: sha256File(output), used: res.segmentStats.map((s) => s.sharedMemory) };
    } finally {
      delete process.env.SEEK2MP4_SHM_CAPTURE;
    }
  };
  // Always the same bytes: a frame torn between two instants may differ by only a few levels, and
  // Chromium's software raster has no noise to excuse it.
  const same = (a, b, what) => {
    if (a.hash !== b.hash) assert.fail([what, JSON.stringify(comparePictures(a.output, b.output)), segmentHistory(a.output, a.res, b.output, b.res)].join('\n'));
  };

  it('is used for every segment and gives the same bytes as paint events, with and without motion blur', async () => {
    // The page works out frame N + 1 while frame N is still being read; an async seek changes the DOM
    // over several tasks meanwhile, and none of that may show up in frame N.
    const asyncSeek = path.join(dir, 'async.html');
    fs.writeFileSync(asyncSeek, `<!doctype html><style>body{margin:0;background:#123}div{position:absolute;width:90px;height:90px;background:#fb3}</style>
      <div id="a"></div><div id="b" style="top:300px"></div><script>
      window.seek = async (t) => {
        a.style.transform = 'translate(' + (t * 250).toFixed(2) + 'px,' + (t * 300).toFixed(2) + 'px)';
        await new Promise((r) => setTimeout(r, 3));
        b.style.transform = 'translate(' + (t * 250).toFixed(2) + 'px,0)';
        await fetch('data:,x');
        document.body.style.background = 'rgb(' + Math.round(t * 90) + ',40,60)';
      };
    </script>`);
    const pages = [
      ['dom', path.join(repoRoot, 'examples', 'dom-motion.html')],
      ['canvas', path.join(repoRoot, 'examples', 'canvas.html')],
      ['async', asyncSeek]
    ];
    for (const [name, entry] of pages) {
      for (const subframes of name === 'dom' ? [1, 4] : [2]) {
        const id = `${name}-${subframes}`;
        const paint = await run(id + '-paint', entry, { duration: 1.5, subframes, workers: 2 }, false);
        assert.ok(paint.used.every((u) => u === false), `${id}: SEEK2MP4_SHM_CAPTURE=0 must use paint events`);
        for (const workers of [1, 3]) {
          const shared = await run(`${id}-w${workers}`, entry, { duration: 1.5, subframes, workers });
          assert.ok(shared.used.every(Boolean), `${id} w=${workers}: expected shared memory for every segment, got ${shared.used}`);
          same(paint, shared, `${id} w=${workers}: shared-memory capture changed the output`);
        }
      }
    }
  });

  // Anything drawn above the frame marker could still be missing when the marker becomes visible, so
  // those pages must go back to paint events by themselves.
  const COVERS = {
    dialog: 'document.querySelector("dialog").showModal()',
    popover: 'document.querySelector("[popover]").showPopover()',
    'element after the marker': '{ const d = document.createElement("div"); d.className = "late"; document.documentElement.append(d); }',
    'view transition': 'document.startViewTransition(() => { document.body.style.background = "#246"; })'
  };
  for (const [name, code] of Object.entries(COVERS)) {
    it(`switches to paint events by itself when the page draws above the marker: ${name}`, async () => {
      const file = name.replace(/\W+/g, '-');
      const entry = path.join(dir, file + '.html');
      fs.writeFileSync(entry, `<!doctype html><style>
        body { margin: 0; background: #123 } #b { position: absolute; width: 90px; height: 90px; background: #fb3 }
        dialog, [popover] { width: 300px; height: 300px; background: #3bf; border: 0 }
        .late { position: fixed; inset: 200px 100px; background: #f36; z-index: 2147483647 }
        ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none !important }
      </style><div id="b"></div><dialog>modal</dialog><div popover="manual">popover</div><script>
        let covered = false;
        window.seek = (t) => {
          document.getElementById('b').style.transform = 'translate(' + (t * 200).toFixed(2) + 'px,' + (t * 300).toFixed(2) + 'px)';
          if (t >= 0.7 && !covered) { covered = true; ${code}; }
        };
      </script>`);
      const opts = { duration: 1.5, workers: 1, seekMode: 'custom' };
      const paint = await run(file + '-paint', entry, opts, false);
      const shared = await run(file + '-shm', entry, opts);
      assert.deepEqual(shared.used, [true, false, false], 'shared memory until the cover appears (0.7 s), paint events from then on');
      same(paint, shared, 'the switch to paint events changed the output');
    });
  }

  // Something the page's own frames do not drive keeps redrawing the whole picture: blue at the bottom,
  // almost opaque red above it. Read during such a redraw, a frame would show blue rows.
  const GIF = (() => {
    const frame = (lzw) => [0x21, 0xf9, 4, 0, 2, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, lzw, 1, 0];
    return Buffer.from([...Buffer.from('GIF89a'), 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255,
      0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0, ...frame(0x44), ...frame(0x4c), 0x3b]);
  })();
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const data = (type, buf) => `data:image/${type};base64,${buf.toString('base64')}`;
  const REDRAWS = {
    'CSS animation': [true, '<div class="over" style="inset:-50%;background:rgba(0,255,0,.004);animation:r 1s linear infinite"></div>'],
    'static images': [true, `<img class="over" src="one.png"><img class="over" src="${data('png', PNG)}">
      <img class="over" id="i"><script>fetch('${data('png', PNG)}').then((r) => r.blob()).then((b) => { i.src = URL.createObjectURL(b); })</script>`],
    'GIF file': [false, '<img class="over" src="two.gif">'],
    'GIF with another extension in CSS': [false, '<div class="over" style="background:url(two.png)"></div>'],
    'GIF data URL in a stylesheet': [false, `<style>#g { background: url(${data('gif', GIF)}) }</style><div class="over" id="g"></div>`],
    'GIF blob revoked on load': [false, `<img class="over" id="i"><script>i.onload = () => URL.revokeObjectURL(i.src);
      fetch('${data('gif', GIF)}').then((r) => r.blob()).then((b) => { i.src = URL.createObjectURL(b); })</script>`],
    iframe: [false, '<iframe class="over" srcdoc="x"></iframe>']
  };
  for (const [name, [shared, layer]] of Object.entries(REDRAWS)) {
    it(`never reads a half-drawn frame, and uses ${shared ? 'shared memory' : 'paint events'}: ${name}`, async () => {
      fs.writeFileSync(path.join(dir, 'one.png'), PNG);
      for (const f of ['two.gif', 'two.png']) fs.writeFileSync(path.join(dir, f), GIF);
      const file = 'redraw-' + name.replace(/\W+/g, '-');
      const entry = path.join(dir, file + '.html');
      fs.writeFileSync(entry, `<!doctype html><style>
        body { margin: 0; background: #00f; overflow: hidden } .c { position: fixed; inset: 0; will-change: transform; background: rgba(255,0,0,.996) }
        .over { position: fixed; inset: 0; width: 100%; height: 100%; border: 0; opacity: .004; will-change: transform } @keyframes r { to { transform: rotate(360deg) } }
      </style><div class="c"></div>${layer}<div class="c" style="background:rgba(255,0,0,.5)"></div>
      <script>window.seek = (t) => { document.body.dataset.t = t; }</script>`);
      const { output, used } = await run(file, entry, { width: 1080, height: 1920, fps: 60, duration: 1, workers: 2, seekMode: 'custom', allowStatic: true });
      assert.deepEqual(used, [shared, shared]);
      const u = execFileSync(ffmpegBin, ['-v', 'error', '-i', output, '-vf', 'extractplanes=u', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'],
        { maxBuffer: 1 << 28, windowsHide: true });
      assert.equal(u.length, 540 * 960 * 60);
      const blue = u.findIndex((v) => v > 140);
      assert.equal(blue, -1, `blue shows through in frame ${Math.floor(blue / (540 * 960))}`);
    });
  }

  it('switches to paint events without losing a frame when a GIF is added during the render', async () => {
    fs.writeFileSync(path.join(dir, 'late.gif'), GIF);
    const entry = path.join(dir, 'late-gif.html');
    fs.writeFileSync(entry, `<!doctype html><body><script>
      window.seek = (t) => {
        document.body.style.background = 'rgb(' + Math.round(t * 120) + ',40,60)';
        if (t >= 0.7 && !document.images.length) { const i = new Image(); i.src = 'late.gif'; i.style.opacity = 0; document.body.append(i); }
      };
    </script>`);
    const opts = { duration: 1.5, workers: 1, seekMode: 'custom' };
    const paint = await run('late-gif-paint', entry, opts, false);
    const shared = await run('late-gif', entry, opts);
    assert.deepEqual([shared.used[0], shared.used[2]], [true, false]);
    assert.equal(shared.res.segmentStats.reduce((n, s) => n + s.rewinds, 0), 0);
    same(paint, shared, 'the switch to paint events changed the output');
  });

  it('a warm renderer goes back to shared memory on the next page', async () => {
    const covered = path.join(dir, 'covered.html');
    fs.writeFileSync(covered, '<!doctype html><body><dialog>x</dialog><script>window.seek = (t) => { document.body.style.background = `rgb(${Math.round(t * 99)},0,0)`; const d = document.querySelector("dialog"); if (!d.open) d.showModal(); };</script>');
    const plain = path.join(repoRoot, 'examples', 'dom-motion.html');
    const base = { width: 540, height: 960, fps: 30, duration: 1, segmentSeconds: 0.5 };
    const renderer = await createRenderer({ ...base, entry: covered, workers: 1 });
    try {
      const first = await renderer.render({ ...base, entry: covered, output: path.join(dir, 'warm1.mp4') });
      const second = await renderer.render({ ...base, entry: plain, output: path.join(dir, 'warm2.mp4') });
      assert.deepEqual(first.segmentStats.map((s) => s.sharedMemory), [false, false]);
      assert.deepEqual(second.segmentStats.map((s) => s.sharedMemory), [true, true]);
    } finally {
      await renderer.close();
    }
  });
});

