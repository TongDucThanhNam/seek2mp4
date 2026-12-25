// Unit tests for the portable CPU backend: backend selection, launch switches, worker and segment
// defaults, and the YUV kernels (WASM SIMD must match the JS reference byte for byte).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from './parts.mjs';
import { assertSamePicture } from './same-picture.mjs';
import { buildFfmpegArgs, computeDefaultWorkers, cpuCanonicalSegmentSeconds, createRenderer, render, resolveEncoderChoice, resolveFfmpeg, resolveOutputFormat, shouldStreamFfmpegSegments } from '../dist/index.js';
import { createSegmentWriter } from '../dist/stream-mux.js';
import { CPU_BACKEND_ARGS, electronLaunchArgs, electronSpawnEnv, findLinuxGpuWebgl, findLlvmpipeWebgl, findMesaWebgl, findVaapiDevice, resolveBackend } from '../dist/env.js';

const require = createRequire(import.meta.url);
const cpuAcc = require('../electron/cpu-acc.cjs');
const { findSharedRegions, isFrameMarker, shmCaptureSupported } = require('../electron/shm-frames.cjs');
const { parseFragmentedMp4 } = require('../electron/frag-mp4.cjs');
const { isAnimatedImage, hasAnimatedDataUrl } = require('../electron/animated-image.cjs');

describe('resolveBackend', () => {
  it('uses the GPU backend on Windows and the CPU backend everywhere else', () => {
    assert.equal(resolveBackend({}, 'win32'), 'gpu');
    assert.equal(resolveBackend({}, 'linux'), 'cpu');
    assert.equal(resolveBackend({}, 'darwin'), 'cpu');
  });

  it('honours SEEK2MP4_BACKEND=cpu on Windows, and the older webgl/native values keep the GPU backend', () => {
    assert.equal(resolveBackend({ SEEK2MP4_BACKEND: 'cpu' }, 'win32'), 'cpu');
    assert.equal(resolveBackend({ SEEK2MP4_BACKEND: ' CPU ' }, 'win32'), 'cpu');
    assert.equal(resolveBackend({ SEEK2MP4_BACKEND: 'webgl' }, 'win32'), 'gpu');
    assert.equal(resolveBackend({ SEEK2MP4_BACKEND: 'native' }, 'win32'), 'gpu');
    assert.equal(resolveBackend({ SEEK2MP4_BACKEND: 'native' }, 'linux'), 'cpu');
  });
});

describe('electronLaunchArgs', () => {
  it('runs headless and unsandboxed only for the CPU backend on Linux', () => {
    assert.deepEqual(electronLaunchArgs('cpu', 'linux'), ['--no-sandbox', '--ozone-platform=headless']);
    assert.deepEqual(electronLaunchArgs('cpu', 'darwin'), []);
    assert.deepEqual(electronLaunchArgs('cpu', 'win32'), []);
    assert.deepEqual(electronLaunchArgs('gpu', 'win32'), []);
  });

  it('CPU Chromium switches keep WebGL alive through SwiftShader', () => {
    assert.ok(CPU_BACKEND_ARGS.includes('--use-angle=swiftshader-webgl'));
    assert.ok(CPU_BACKEND_ARGS.includes('--force-color-profile=srgb'));
    assert.ok(!CPU_BACKEND_ARGS.includes('--use-angle=d3d11'));
  });
});

describe('CPU backend defaults', () => {
  const base = { nvencEngines: 0, encoder: 'x264', backend: 'cpu' };

  it('leaves a core for x264 at subframes=1 and uses every core with motion blur', () => {
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 4, subframes: 1 }), 3);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 4, subframes: 8 }), 4);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 2, subframes: 1 }), 1);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 1, subframes: 1 }), 1);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 64, subframes: 1 }), 8);
    assert.equal(computeDefaultWorkers({ ...base, logicalCores: 8, subframes: 1, segments: 2 }), 2);
  });

  it('uses every core when a hardware encoder (ffmpeg h264_nvenc, e.g. on Colab) takes x264 off the CPU', () => {
    assert.equal(computeDefaultWorkers({ ...base, encoder: 'nvenc', nvencEngines: 1, logicalCores: 2, subframes: 1 }), 2);
    assert.equal(computeDefaultWorkers({ ...base, encoder: 'nvenc', nvencEngines: 1, logicalCores: 4, subframes: 1 }), 4);
    assert.equal(computeDefaultWorkers({ ...base, encoder: 'x264', logicalCores: 2, subframes: 1 }), 1);
  });

  it('segment length depends only on duration and subframes, never on the worker count', () => {
    assert.equal(cpuCanonicalSegmentSeconds(6, 1), 1);
    assert.equal(cpuCanonicalSegmentSeconds(60, 1), 2);
    assert.equal(cpuCanonicalSegmentSeconds(1, 1), 1); // sub=1 frames are cheap: no segment under 1 s
    assert.equal(cpuCanonicalSegmentSeconds(2, 8), 0.25);
    assert.equal(cpuCanonicalSegmentSeconds(6, 8), 0.5);
    assert.equal(cpuCanonicalSegmentSeconds(1, 2), 0.5);
    // Reported on 0.2.0: 2 s at 30 fps gave 8 segments with --subframes 4 and 24 s gave 12.
    assert.equal(cpuCanonicalSegmentSeconds(2, 4), 0.25);
    assert.equal(cpuCanonicalSegmentSeconds(2, 1), 1);
    assert.equal(cpuCanonicalSegmentSeconds(15, 1), 1.25); // 12 pieces, so a heavy middle is shared between workers
    assert.equal(cpuCanonicalSegmentSeconds(24, 1), 2);
    assert.equal(cpuCanonicalSegmentSeconds(9, 1), 1);
    assert.equal(cpuCanonicalSegmentSeconds(18, 1), 1.5);
  });
});

describe('CPU YUV kernels', () => {
  const W = 34, H = 6;
  const yuvBytes = W * H + 2 * (W >> 1) * (H >> 1);
  const solid = (r, g, b) => {
    const bmp = Buffer.alloc(W * (H + 1) * 4);
    for (let i = 0; i < W * H; i++) { bmp[i * 4] = b; bmp[i * 4 + 1] = g; bmp[i * 4 + 2] = r; bmp[i * 4 + 3] = 255; }
    return bmp;
  };
  const planes = (yuv) => ({
    y: yuv.subarray(0, W * H),
    u: yuv.subarray(W * H, W * H + (W >> 1) * (H >> 1)),
    v: yuv.subarray(W * H + (W >> 1) * (H >> 1), yuvBytes)
  });
  // Dither moves each channel by at most 1 code value before the matrix, so allow +-1.
  const near = (arr, want) => arr.every((v) => Math.abs(v - want) <= 1);

  for (const [name, rgb, yuv] of [
    ['black', [0, 0, 0], [16, 128, 128]],
    ['white', [255, 255, 255], [235, 128, 128]],
    ['grey', [128, 128, 128], [126, 128, 128]],
    ['red', [255, 0, 0], [63, 102, 240]]
  ]) {
    it(`maps ${name} to BT.709 TV-range YUV`, () => {
      const k = cpuAcc.createJsKernels(W, H, 1, 1701);
      const p = planes(k.packBgra(solid(...rgb)));
      assert.ok(near(p.y, yuv[0]), `Y ${[...new Set(p.y)]}`);
      assert.ok(near(p.u, yuv[1]), `U ${[...new Set(p.u)]}`);
      assert.ok(near(p.v, yuv[2]), `V ${[...new Set(p.v)]}`);
    });
  }

  it('averaging N identical subframes gives the same bytes as one frame', () => {
    const bmp = solid(200, 30, 90);
    const one = Buffer.from(cpuAcc.createJsKernels(W, H, 1, 1701).packBgra(bmp));
    const k = cpuAcc.createJsKernels(W, H, 5, 1701);
    for (let i = 0; i < 5; i++) k.accumulate(bmp, i === 0);
    assert.ok(Buffer.from(k.packSum()).equals(one));
  });

  it('WASM SIMD kernels match the JS reference byte for byte (when the module loads)', (t) => {
    const W2 = 66, H2 = 10; // odd number of 16-pixel blocks: exercises the scalar tail too
    const rnd = (seed) => {
      const b = Buffer.alloc(W2 * (H2 + 1) * 4);
      for (let i = 0; i < b.length; i++) b[i] = (Math.imul(i + 7919 * seed, 2654435761) >>> 24) & 255;
      return b;
    };
    const wa1 = cpuAcc.createWasmKernels(W2, H2, 1, 1701);
    if (!wa1) { t.skip('electron/cpu-pack.wasm not built or SEEK2MP4_CPU_WASM=0'); return; }
    assert.ok(cpuAcc.wasmMatchesReference());
    const js1 = cpuAcc.createJsKernels(W2, H2, 1, 1701);
    for (let s = 0; s < 3; s++) {
      assert.ok(Buffer.from(wa1.packBgra(rnd(s))).equals(Buffer.from(js1.packBgra(rnd(s)))), `pack_bgra seed ${s}`);
    }
    for (const sub of [2, 3, 4, 8, 16, 32]) {
      const js = cpuAcc.createJsKernels(W2, H2, sub, 99);
      const wa = cpuAcc.createWasmKernels(W2, H2, sub, 99);
      assert.ok(wa, `wasm kernels for sub=${sub}`);
      for (let i = 0; i < sub; i++) { js.accumulate(rnd(i), i === 0); wa.accumulate(rnd(i), i === 0); }
      assert.ok(Buffer.from(wa.packSum()).equals(Buffer.from(js.packSum())), `pack_sum sub=${sub}`);
    }
  });
});

describe('setup on bare Linux images', async () => {
  const { electronLibraryFix } = await import('../dist/setup.js');
  it('suggests the apt packages when Electron is missing a shared library', () => {
    const fix = electronLibraryFix('electron: error while loading shared libraries: libnss3.so: cannot open shared object file', 'linux');
    assert.ok(fix);
    assert.match(fix.command, /apt-get install -y .*libnss3/);
    assert.match(fix.scope, /libnss3\.so is missing/);
    assert.equal(electronLibraryFix('some other crash', 'linux'), null);
    assert.equal(electronLibraryFix('error while loading shared libraries: x.so: nope', 'win32'), null);
  });
});

describe('encoder probe cache', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { encoderProbeKey, packageVersion, readCachedEncoderProbe } = await import('../dist/setup.js');
  const { resolveFfmpeg } = await import('../dist/index.js');

  it('reuses setup probes only for the same ffmpeg binary and driver', (t) => {
    let bin;
    try { bin = resolveFfmpeg(); } catch { t.skip('ffmpeg not installed'); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-probe-'));
    const statePath = path.join(dir, 'state.json');
    const prev = { state: process.env.SEEK2MP4_SETUP_STATE, off: process.env.SEEK2MP4_ENCODER_PROBE_CACHE };
    const write = (key) => fs.writeFileSync(statePath, JSON.stringify({
      v: 1, packageVersion: packageVersion(), encoderProbe: { key, nvenc: true, qsv: false, amf: true }
    }));
    try {
      process.env.SEEK2MP4_SETUP_STATE = statePath;
      delete process.env.SEEK2MP4_ENCODER_PROBE_CACHE;
      write(encoderProbeKey(bin));
      assert.deepEqual(readCachedEncoderProbe(bin), { nvenc: true, qsv: false, amf: true });
      write(encoderProbeKey(bin).replace(/"nvidiactl=\d"|"[^"]*"\]$/, '"other-driver"]'));
      assert.equal(readCachedEncoderProbe(bin), null, 'a different driver must re-probe');
      write(encoderProbeKey(bin));
      process.env.SEEK2MP4_ENCODER_PROBE_CACHE = '0';
      assert.equal(readCachedEncoderProbe(bin), null, 'SEEK2MP4_ENCODER_PROBE_CACHE=0 must re-probe');
    } finally {
      if (prev.state === undefined) delete process.env.SEEK2MP4_SETUP_STATE; else process.env.SEEK2MP4_SETUP_STATE = prev.state;
      if (prev.off === undefined) delete process.env.SEEK2MP4_ENCODER_PROBE_CACHE; else process.env.SEEK2MP4_ENCODER_PROBE_CACHE = prev.off;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CPU backend: NVIDIA WebGL on Linux', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pageUsesWebgl, chromiumArgsFor } = await import('../dist/index.js');
  const { findNvidiaWebgl, CPU_BACKEND_ARGS } = await import('../dist/env.js');

  it('finds WebGL in the page, its scripts and their imports, and nowhere else', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-webgl-'));
    try {
      const w = (f, t) => fs.writeFileSync(path.join(dir, f), t);
      w('dom.html', '<div id=a></div><script>window.seek=(t)=>{a.style.left=t+"px"}</script>');
      w('inline.html', '<canvas id=c></canvas><script>c.getContext("webgl2")</script>');
      w('src.html', '<script src="./vendor/app.js"></script>');
      fs.mkdirSync(path.join(dir, 'vendor'));
      w('vendor/app.js', 'import { go } from "./lib.js"; go();');
      w('vendor/lib.js', 'export const go = () => new THREE.WebGLRenderer();');
      w('remote.html', '<script src="https://cdn.example.com/three.js"></script>');
      assert.equal(pageUsesWebgl(path.join(dir, 'dom.html')), false);
      assert.equal(pageUsesWebgl(path.join(dir, 'inline.html')), true);
      assert.equal(pageUsesWebgl(path.join(dir, 'src.html')), true, 'followed <script src> and an import');
      assert.equal(pageUsesWebgl(path.join(dir, 'remote.html')), true, 'the URL itself names three.js');
      assert.equal(pageUsesWebgl('https://example.com/page.html'), false);
      assert.equal(pageUsesWebgl(path.join(dir, 'missing.html')), false);
      assert.equal(pageUsesWebgl(undefined), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is off without Linux, without an NVIDIA device, or when turned off', () => {
    assert.equal(findNvidiaWebgl({}, 'win32'), null);
    assert.equal(findNvidiaWebgl({}, 'darwin'), null);
    assert.equal(findNvidiaWebgl({ SEEK2MP4_CPU_WEBGL: 'swiftshader' }, 'linux'), null);
    if (!fs.existsSync('/dev/nvidiactl')) {
      assert.equal(findNvidiaWebgl({}, 'linux'), null);
      assert.deepEqual(chromiumArgsFor({ entry: 'x.html' }, 'cpu', 'linux'), CPU_BACKEND_ARGS);
    }
  });
});

describe('seek2mp4 bench', () => {
  it('runs the worker count a render of the same clip would (it used the GPU formula on the CPU backend)', { skip: resolveBackend() !== 'cpu' ? 'CPU backend only' : false }, () => {
    const page = path.resolve('examples', 'dom-motion.html');
    const clip = ['--width', '160', '--height', '90', '--fps', '10', '--duration', '6'];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-benchw-'));
    try {
      const r = spawnSync(process.execPath, [path.resolve('dist', 'cli.js'), 'render', page, '-o', path.join(dir, 'r.mp4'), ...clip],
        { encoding: 'utf8', timeout: 180000, windowsHide: true });
      assert.equal(r.status, 0, r.stderr);
      const b = spawnSync(process.execPath, [path.resolve('scripts', 'bench.mjs'), '--entry', page, ...clip],
        { encoding: 'utf8', timeout: 180000, windowsHide: true });
      assert.equal(b.status, 0, b.stderr);
      const renderWorkers = Number(/(\d+) workers?, /.exec(r.stdout)?.[1]);
      const benchWorkers = Number(/^Result: .*?(\d+) workers/m.exec(b.stdout)?.[1]);
      assert.ok(renderWorkers > 0, r.stdout);
      assert.equal(benchWorkers, renderWorkers, `bench ${benchWorkers} vs render ${renderWorkers} workers\n${b.stdout}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('shared-memory capture', () => {
  it('is on for Linux x64 only, and SEEK2MP4_SHM_CAPTURE=0 turns it off', () => {
    assert.equal(shmCaptureSupported({}, 'linux', 'x64'), true);
    assert.equal(shmCaptureSupported({ SEEK2MP4_SHM_CAPTURE: '0' }, 'linux', 'x64'), false);
    assert.equal(shmCaptureSupported({}, 'linux', 'arm64'), false); // no store-order guarantee
    assert.equal(shmCaptureSupported({}, 'darwin', 'arm64'), false);
    assert.equal(shmCaptureSupported({}, 'win32', 'x64'), false);
  });

  it('finds writable shared mappings of exactly the frame size, rounded up to a page', () => {
    const bytes = 1080 * 1921 * 4; // 8,298,720 bytes -> 2,027 pages (0x7eb000)
    const line = (start, size, perms, off, inode) =>
      `${start.toString(16)}-${(start + size).toString(16)} ${perms} ${off} 00:01 ${inode}   /memfd:shared-memory-region (deleted)`;
    const maps = [
      '00400000-00452000 r-xp 00000000 08:02 173521      /usr/bin/node',
      line(0x7f0000000000, 0x7eb000, 'rw-s', '00000000', 11),
      line(0x7f1000000000, 0x7eb000, 'r--s', '00000000', 12), // read-only
      line(0x7f2000000000, 0x7ec000, 'rw-s', '00000000', 13), // one page too large
      line(0x7f3000000000, 0x7eb000, 'rw-s', '00001000', 14), // part of a larger file
      line(0x7f4000000000, 0x7eb000, 'rw-p', '00000000', 15), // private
      ''
    ].join('\n');
    assert.deepEqual(findSharedRegions(maps, bytes), [{ addr: 0x7f0000000000, inode: '11' }]);
  });

  it('tells animated images from static ones by their first bytes', () => {
    const chunk = (type, len = 0) => Buffer.concat([Buffer.from([0, 0, len >> 8, len & 255]), Buffer.from(type), Buffer.alloc(len + 4)]);
    const png = (...chunks) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', 13), ...chunks]);
    const webp = (kind, flags) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP' + kind + '\x0a\0\0\0', 'latin1'), Buffer.from([flags]), Buffer.alloc(9)]);
    const avif = (brands) => Buffer.concat([Buffer.from([0, 0, 0, 8 + brands.length]), Buffer.from('ftyp' + brands)]);
    const animated = {
      gif: Buffer.from('GIF89a'), apng: png(chunk('iCCP', 700), chunk('acTL', 8), chunk('IDAT')), webp: webp('VP8X', 2), avif: avif('avis\0\0\0\0avifavis')
    };
    const still = {
      png: png(chunk('iCCP', 700), chunk('IDAT'), chunk('acTL', 8)), webp: webp('VP8 ', 2), 'webp with alpha': webp('VP8X', 0x10),
      avif: avif('avif\0\0\0\0mif1miaf'), jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), svg: Buffer.from('<svg xmlns='), empty: Buffer.alloc(0), 'cut png': png().subarray(0, 20)
    };
    for (const [name, b] of Object.entries(animated)) assert.equal(isAnimatedImage(b), true, name);
    for (const [name, b] of Object.entries(still)) assert.equal(isAnimatedImage(b), false, name);
    const css = (b) => `.a { background: url("data:image/x-y;charset=utf-8;base64,${b.toString('base64')}") }`;
    assert.equal(hasAnimatedDataUrl(css(still.png) + css(animated.apng)), true);
    assert.equal(hasAnimatedDataUrl(css(still.png) + css(still.webp)), false);
    assert.equal(hasAnimatedDataUrl('GIF89a url(data:image/svg+xml,<svg>)'), false);
  });

  it('takes a marker row only for the awaited frame, never for page pixels', () => {
    const row = (...cells) => {
      const b = Buffer.alloc(24 * 4, 255);
      cells.forEach((rgb, c) => { for (let i = 0; i < 8; i++) b.writeUInt32LE((0xff000000 | rgb) >>> 0, (c * 8 + i) * 4); });
      return b;
    };
    // Frame 5 of epoch 1: raw 0x100005, the low byte is red, so the pixel is rgb(5, 0, 16).
    const id = 0x050010, inverse = 0xfaffef;
    assert.equal(isFrameMarker(row(id, 0, inverse), 5, 1), true);
    assert.equal(isFrameMarker(row(id, 0, inverse), 6, 1), false);
    assert.equal(isFrameMarker(row(id, 0, inverse), 5, 2), false);
    // Read halfway through a frame, the marker's pixels show the page background. #111827 decodes to
    // frame 464913 of epoch 2, and was once taken for a frame from the future: "cannot rewind".
    assert.equal(isFrameMarker(row(0x111827, 0x111827, 0x111827), 464913, 2), false);
    assert.equal(isFrameMarker(row(id, id, id), 5, 1), false);
    const half = row(id, 0, inverse);
    half.writeUInt32LE(0xff111827, 23 * 4);
    assert.equal(isFrameMarker(half, 5, 1), false);
  });

  const W3 = 66, H3 = 150; // taller than two 64-row strips, with a partial last strip
  const frameBytes = W3 * (H3 + 1) * 4;
  const picture = (seed, id = 1) => {
    const b = Buffer.alloc(frameBytes);
    for (let i = 0; i < b.length; i++) b[i] = (Math.imul(i + 7919 * seed, 2654435761) >>> 24) & 255;
    // 8 marker pixels, BGRA, frame id with its low byte in red
    for (let i = 0; i < 8; i++) b.set([id >>> 16, (id >>> 8) & 255, id & 255, 255], W3 * H3 * 4 + i * 4);
    return b;
  };
  const sharedFrame = (bmp, onRead = () => {}) => ({
    marker: bmp.subarray(W3 * H3 * 4, W3 * H3 * 4 + 32),
    readInto: (dst, off, len, pos) => dst.set(bmp.subarray(pos, pos + len), off),
    onRead
  });

  for (const [name, create] of [['JS', cpuAcc.createJsKernels], ['WASM', cpuAcc.createWasmKernels]]) {
    it(`${name} kernels give the same bytes from strips of a shared frame as from a whole bitmap`, (t) => {
      const whole = create(W3, H3, 1, 7), strips = create(W3, H3, 1, 7);
      if (!whole) { t.skip('electron/cpu-pack.wasm not built or SEEK2MP4_CPU_WASM=0'); return; }
      const want = Buffer.from(whole.packBgra(picture(3)));
      assert.ok(want.equals(Buffer.from(strips.packShared(sharedFrame(picture(3))))), 'pack');
      const a = create(W3, H3, 4, 7), b = create(W3, H3, 4, 7);
      for (let i = 0; i < 4; i++) { a.accumulate(picture(i), i === 0); b.accumulateShared(sharedFrame(picture(i)), i === 0); }
      assert.ok(Buffer.from(a.packSum()).equals(Buffer.from(b.packSum())), 'accumulate');
    });
  }

  it('frames that wait for a free ffmpeg buffer keep their own pixels', () => {
    for (const sub of [1, 2]) {
      const run = (wrap) => {
        const addon = cpuAcc.createCpuAddon();
        const made = addon.init(W3, H3, sub, 7);
        assert.ok(made.ok, JSON.stringify(made));
        addon.beginSegment(made.id, 3, 0);
        const acks = [];
        for (let i = 0; i < 3 * sub; i++) {
          const res = addon.processTexture(made.id, wrap(picture(i, i + 1), (r) => acks.push([r.id, r.done])));
          assert.equal(res.status, 'ok');
        }
        const out = [];
        for (let i = 0; i < 3; i++) {
          const buf = Buffer.alloc(made.yuvBytes);
          assert.ok(addon.readYuvFrame(made.id, buf));
          out.push(buf);
        }
        return { out: Buffer.concat(out), acks };
      };
      const plain = run((bmp) => bmp);
      const shared = run(sharedFrame);
      assert.ok(shared.out.equals(plain.out), `sub=${sub}`);
      // Every subframe is acked once, in order, and only the last one says the segment is done.
      assert.deepEqual(shared.acks, Array.from({ length: 3 * sub }, (_, i) => [i + 1, i === 3 * sub - 1]));
    }
  });
});

describe('single-write MP4 output (ffmpeg segments through memory)', () => {
  const FFMPEG = process.env.SEEK2MP4_FFMPEG || 'ffmpeg';
  const W = 128, H = 96, FPS = 30;
  const run = (args, input) => {
    const r = spawnSync(FFMPEG, ['-v', 'error', ...args], { input, maxBuffer: 1 << 28 });
    assert.equal(r.status, 0, String(r.stderr));
    assert.equal(String(r.stderr), '');
    return r.stdout;
  };
  const decoded = (file) => run(['-i', file, '-map', '0:v', '-f', 'framemd5', '-']).toString().split('\n')
    .filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').pop().trim());
  const withDir = (fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-stream-mux-'));
    try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  // Two segments of a moving picture, encoded with the arguments a render uses.
  const encode = (frames, seed) => {
    const yuv = run(['-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=${FPS},hue=h=${seed * 90}`, '-frames:v', String(frames), '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-']);
    const args = buildFfmpegArgs(FFMPEG, W, H, FPS, 'x264', 14, 16, 'pipe:1', 'balanced', 'cpu');
    return run(args.slice(1), yuv);
  };
  const toSegment = (mp4) => {
    const p = parseFragmentedMp4(mp4);
    const list = (b) => Array.from({ length: b.length / 4 }, (_, i) => b.readUInt32LE(i * 4));
    return { ...p, sampleSizes: list(p.sampleSizes), syncSamples: list(p.syncSamples), displayOrder: list(p.displayOrder) };
  };
  const writerFor = (dir, name, extra = {}) => createSegmentWriter({
    outputPath: path.join(dir, name), width: W, height: H, fps: FPS, segmentFrames: [20, 15], reorders: true,
    maxWaitingBytes: 1 << 20, spillDir: dir, ...extra
  });

  it('is on for Linux only, off with SEEK2MP4_MUX=ffmpeg and for segments too long for one buffer', () => {
    assert.equal(shouldStreamFfmpegSegments(2, 3840, 2160, 60, {}, 'linux'), true);
    assert.equal(shouldStreamFfmpegSegments(2, 3840, 2160, 60, { SEEK2MP4_MUX: 'ffmpeg' }, 'linux'), false);
    assert.equal(shouldStreamFfmpegSegments(60, 3840, 2160, 60, {}, 'linux'), false);
    assert.equal(shouldStreamFfmpegSegments(2, 1920, 1080, 60, {}, 'darwin'), false);
    assert.equal(shouldStreamFfmpegSegments(2, 1920, 1080, 60, {}, 'win32'), false);
  });

  it('keeps every frame, its order and its time, whichever segment finishes first', () => withDir((dir) => {
    const raw = [encode(20, 0), encode(15, 1)];
    const segs = raw.map(toSegment);
    assert.ok(segs.some((s) => s.displayOrder.some((d, i) => d !== i)), 'the encoder must reorder frames, or this proves nothing');
    const want = raw.flatMap((mp4, i) => { const f = path.join(dir, `s${i}.mp4`); fs.writeFileSync(f, mp4); return decoded(f); });

    const inOrder = writerFor(dir, 'a.mp4');
    segs.forEach((s, i) => inOrder.push(i, s));
    const res = inOrder.finish();
    const a = fs.readFileSync(path.join(dir, 'a.mp4'));
    assert.equal(a.length, res.outputBytes);
    assert.ok(a.indexOf('moov') < a.indexOf('mdat'), 'faststart');
    assert.deepEqual(decoded(path.join(dir, 'a.mp4')), want);
    // Frames are shown at 0, 1, 2, ... without a gap at the segment boundary.
    const times = run(['-i', path.join(dir, 'a.mp4'), '-map', '0:v', '-f', 'framemd5', '-']).toString().split('\n')
      .filter((l) => l && !l.startsWith('#')).map((l) => Number(l.split(',')[2]));
    assert.deepEqual(times, Array.from({ length: 35 }, (_, i) => i));

    for (const [name, extra] of [['memory.mp4', {}], ['spill.mp4', { maxWaitingBytes: 0 }]]) {
      const reversed = writerFor(dir, name, extra);
      reversed.push(1, segs[1]);
      assert.equal(fs.existsSync(path.join(dir, 'segment-1.avcc')), name === 'spill.mp4');
      reversed.push(0, segs[0]);
      reversed.finish();
      assert.ok(fs.readFileSync(path.join(dir, name)).equals(a), name);
      assert.equal(fs.existsSync(path.join(dir, 'segment-1.avcc')), false);
    }
  }));

  it('refuses lost frames and missing segments, and leaves files alone until it has something to write', () => withDir((dir) => {
    const seg = toSegment(encode(15, 0));
    const out = path.join(dir, 'x.mp4');
    fs.writeFileSync(out, 'old');
    const w = writerFor(dir, 'x.mp4');
    assert.throws(() => w.push(0, seg), /returned 15 frames, expected 20/);
    w.push(1, seg);
    assert.throws(() => w.finish(), /Missing encoded segment 0/);
    w.abort();
    assert.equal(fs.readFileSync(out, 'utf8'), 'old');
    const w2 = writerFor(dir, 'x.mp4', { segmentFrames: [15, 15] });
    w2.push(0, seg);
    w2.abort();
    assert.equal(fs.readFileSync(out, 'utf8'), 'old', 'a render that fails after its first segment keeps the previous file');
    assert.deepEqual(fs.readdirSync(dir), ['x.mp4'], 'and leaves no unfinished file behind');
    fs.unlinkSync(out);
    const w3 = writerFor(dir, 'x.mp4', { segmentFrames: [15, 15] });
    w3.push(0, seg);
    w3.abort();
    assert.deepEqual(fs.readdirSync(dir), [], 'an unfinished file must not look like a video');
    assert.throws(() => parseFragmentedMp4(encode(15, 0).subarray(0, 3000)), /encoder output/);
  }));

  it('replaces an existing file only when the render finishes, through a symbolic link too', { skip: process.platform === 'win32' ? 'symbolic links need extra rights on Windows' : false }, () => withDir((dir) => {
    const segs = [toSegment(encode(20, 0)), toSegment(encode(15, 1))];
    const real = path.join(dir, 'real.mp4');
    const link = path.join(dir, 'link.mp4');
    fs.writeFileSync(real, 'old');
    fs.chmodSync(real, 0o640);
    fs.symlinkSync('real.mp4', link);
    const w = writerFor(dir, 'link.mp4');
    w.push(0, segs[0]);
    assert.equal(fs.readFileSync(real, 'utf8'), 'old', 'the previous file stays readable while rendering');
    w.push(1, segs[1]);
    const res = w.finish();
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link is kept');
    assert.equal(fs.statSync(real).size, res.outputBytes);
    assert.equal(fs.statSync(real).mode & 0o777, 0o640, 'the previous file mode is kept');
    assert.deepEqual(decoded(link).length, 35);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['link.mp4', 'real.mp4']);
  }));

  it('renders the same picture and sound as SEEK2MP4_MUX=ffmpeg, without segment files', { skip: process.platform !== 'linux' ? 'Linux only' : false }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-stream-mux-'));
    const prev = process.env.SEEK2MP4_MUX;
    try {
      const entry = path.join(dir, 'page.html');
      fs.writeFileSync(entry, `<body style="margin:0;background:#123"><div id="a" style="position:absolute;width:60px;height:60px;background:#fc0"></div>
        <script>window.seek = (t) => { a.style.transform = 'translate(' + t * 90 + 'px,' + t * 40 + 'px) rotate(' + t * 200 + 'deg)'; };</script>`);
      const audio = path.join(import.meta.dirname, '../examples/motion-reel/soundtrack.m4a');
      const job = { entry, width: 320, height: 240, fps: FPS, duration: 2, segmentSeconds: 0.5, encoder: 'x264', audio };
      const out = (name) => path.join(dir, name);
      delete process.env.SEEK2MP4_MUX;
      const direct = await render({ ...job, output: out('w1.mp4'), workers: 1 });
      await render({ ...job, output: out('w3.mp4'), workers: 3 });
      process.env.SEEK2MP4_MUX = 'ffmpeg';
      const joined = await render({ ...job, output: out('ff.mp4'), workers: 3 });
      assert.equal(direct.muxer, 'direct-stream');
      assert.equal(joined.muxer, 'ffmpeg');
      assertSamePicture(out('w1.mp4'), out('w3.mp4'), 'the picture must not depend on the worker count');
      assert.deepEqual(decoded(out('w1.mp4')), decoded(out('ff.mp4')));
      const sound = (f) => run(['-i', f, '-map', '0:a', '-f', 'md5', '-']).toString();
      assert.equal(sound(out('w1.mp4')), sound(out('ff.mp4')));
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_MUX; else process.env.SEEK2MP4_MUX = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('electronSpawnEnv (ELECTRON_RUN_AS_NODE cleanup)', () => {
  it('strips ELECTRON_RUN_AS_NODE regardless of casing while keeping other env vars', () => {
    const out = electronSpawnEnv(
      { SEEK2MP4_CFG: '/tmp/cfg.json' },
      { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1', HOME: '/home/u' }
    );
    assert.equal(out.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(out.electron_run_as_node, undefined);
    assert.equal(out.PATH, '/usr/bin');
    assert.equal(out.HOME, '/home/u');
    assert.equal(out.SEEK2MP4_CFG, '/tmp/cfg.json');
  });
});

describe('VA-API, Mesa WebGL, and alpha encoder selection', () => {
  it('keeps vaapi opt-in under auto and validates explicit choice', () => {
    const baseProbes = {
      hasNativeNvenc: () => false,
      probeNvenc: () => false,
      probeQsv: () => false,
      probeAmf: () => false
    };
    assert.equal(resolveEncoderChoice('auto', { ...baseProbes, probeVaapi: () => true }).encoder, 'x264');
    assert.equal(resolveEncoderChoice('vaapi', { ...baseProbes, probeVaapi: () => true }).encoder, 'vaapi');
    assert.throws(() => resolveEncoderChoice('vaapi', { ...baseProbes, probeVaapi: () => false }), /h264_vaapi/);
  });

  it('builds ffmpeg args for vaapi, prores, prores-vt, and vp9', () => {
    const va = buildFfmpegArgs('ffmpeg', 1920, 1080, 60, 'vaapi', 14, 16, 'out.mp4', 'balanced', 'cpu', '/dev/dri/renderD128');
    assert.ok(va.includes('-vaapi_device') && va.includes('/dev/dri/renderD128'));
    assert.ok(va.includes('format=nv12,hwupload'));
    assert.ok(va.includes('h264_vaapi'));
    assert.equal(va.lastIndexOf('-pix_fmt'), va.indexOf('-pix_fmt'));
    const vaPipe = buildFfmpegArgs('ffmpeg', 1920, 1080, 60, 'vaapi', 14, 16, 'pipe:1', 'balanced', 'cpu', '/dev/dri/renderD128');
    assert.ok(vaPipe.includes('h264_vaapi') && vaPipe.includes('+frag_keyframe+empty_moov+default_base_moof'));

    const pr = buildFfmpegArgs('ffmpeg', 1080, 1920, 60, 'prores', 14, 16, 'out.mov', 'balanced', 'cpu');
    assert.ok(pr.includes('bgra') && pr.includes('prores_ks') && pr.includes('yuva444p10le') && pr.includes('apl0'));

    const prVt = buildFfmpegArgs('ffmpeg', 1080, 1920, 60, 'prores-vt', 14, 16, 'out.mov', 'balanced', 'cpu');
    assert.ok(prVt.includes('prores_videotoolbox') && prVt.includes('4') && prVt.includes('ayuv64le'));

    const vp9 = buildFfmpegArgs('ffmpeg', 1080, 1920, 60, 'vp9', 14, 16, 'out.webm', 'balanced', 'cpu');
    assert.ok(vp9.includes('libvpx-vp9') && vp9.includes('yuva420p') && vp9.includes('-auto-alt-ref'));
    assert.ok(!vp9.includes('+faststart'));
  });

  it('infers mov/webm formats for transparent output and rejects incompatible containers', () => {
    assert.equal(resolveOutputFormat('title.mov', undefined, true), 'mov');
    assert.equal(resolveOutputFormat('title.webm', undefined, true), 'webm');
    assert.equal(resolveOutputFormat('title.out', 'webm', true), 'webm');
    assert.equal(resolveOutputFormat('title.out', 'mov', true), 'mov');
    assert.throws(() => resolveOutputFormat('title.mp4', undefined, true), /\.mp4/);
    assert.throws(() => resolveOutputFormat('title.mp4', 'webm', true), /\.mp4/);
    assert.throws(() => resolveOutputFormat('title.mov', 'webm', true), /does not match/);
    assert.throws(() => resolveOutputFormat('title.mov', 'fmp4', true), /fmp4/);
    assert.equal(resolveOutputFormat('title.webm', undefined, false), 'mp4', 'an opaque .webm name keeps working as before');
    assert.throws(() => resolveOutputFormat('title.mov', 'bogus', true), /Invalid format/);
  });

  it('gates VA-API device and Mesa WebGL detection cleanly by platform and env overrides', () => {
    assert.equal(findVaapiDevice({}, 'win32'), null);
    assert.equal(findVaapiDevice({}, 'darwin'), null);
    assert.equal(findMesaWebgl({}, 'win32'), null);
    assert.equal(findMesaWebgl({}, 'darwin'), null);
    assert.equal(findMesaWebgl({ SEEK2MP4_CPU_WEBGL: 'swiftshader' }, 'linux'), null);
    assert.equal(findMesaWebgl({ SEEK2MP4_CPU_WEBGL: 'nvidia' }, 'linux'), null);
    assert.equal(findLinuxGpuWebgl({ SEEK2MP4_CPU_WEBGL: 'swiftshader' }, 'linux'), null);
    assert.notEqual(findLinuxGpuWebgl({}, 'linux')?.vendor, 'mesa', 'Mesa only on request');
  });

  // Not on Windows: LD_LIBRARY_PATH is a list with colons, and C:\ has one.
  it('SEEK2MP4_CPU_WEBGL=llvmpipe uses Mesa on the CPU without a render node, and only when asked', { skip: process.platform === 'win32' && 'Linux paths' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-llvmpipe-'));
    try {
      fs.writeFileSync(path.join(dir, 'libEGL_mesa.so.0'), '');
      const env = { SEEK2MP4_CPU_WEBGL: 'llvmpipe', LD_LIBRARY_PATH: dir };
      assert.equal(findLlvmpipeWebgl(env, 'win32'), null);
      assert.equal(findLlvmpipeWebgl(env, 'darwin'), null);
      for (const mode of [undefined, 'swiftshader', 'nvidia', 'mesa', 'gpu']) {
        assert.equal(findLlvmpipeWebgl({ ...env, SEEK2MP4_CPU_WEBGL: mode }, 'linux'), null, String(mode));
        assert.notEqual(findLinuxGpuWebgl({ ...env, SEEK2MP4_CPU_WEBGL: mode }, 'linux')?.vendor, 'llvmpipe', String(mode));
      }
      const plan = findLinuxGpuWebgl({ ...env, SEEK2MP4_VAAPI_DEVICE: '/nonexistent' }, 'linux');
      assert.equal(plan?.vendor, 'llvmpipe', 'no render node is needed');
      assert.equal(plan.libDir, dir);
      assert.equal(plan.env.LIBGL_ALWAYS_SOFTWARE, '1', 'never the GPU, so the bytes do not depend on it');
      assert.equal(plan.env.GALLIUM_DRIVER, 'llvmpipe');
      assert.equal(plan.env.SEEK2MP4_CPU_WEBGL_VENDOR, 'llvmpipe');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('llvmpipe leaves local pages without WebGL on SwiftShader, which draws them about 2x faster', { skip: process.platform !== 'linux' && 'Linux only' }, async () => {
    const { chromiumArgsFor } = await import('../dist/index.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-llvmpipe-'));
    const prev = { mode: process.env.SEEK2MP4_CPU_WEBGL, ld: process.env.LD_LIBRARY_PATH };
    try {
      fs.writeFileSync(path.join(dir, 'libEGL_mesa.so.0'), '');
      fs.writeFileSync(path.join(dir, 'gl.html'), '<canvas id=c></canvas><script>c.getContext("webgl")</script>');
      fs.writeFileSync(path.join(dir, 'dom.html'), '<div>hi</div>');
      process.env.SEEK2MP4_CPU_WEBGL = 'llvmpipe';
      process.env.LD_LIBRARY_PATH = dir;
      const angle = (entry) => chromiumArgsFor({ entry }, 'cpu', 'linux').find((a) => a.startsWith('--use-angle='));
      assert.equal(angle(path.join(dir, 'gl.html')), '--use-angle=gl-egl');
      assert.equal(angle(path.join(dir, 'dom.html')), '--use-angle=swiftshader-webgl');
      assert.equal(angle('https://example.com/a.html'), '--use-angle=gl-egl', 'a URL cannot be looked into');
      assert.equal(angle(undefined), '--use-angle=gl-egl', 'nor can a warm renderer without an entry');
    } finally {
      for (const [k, v] of [['SEEK2MP4_CPU_WEBGL', prev.mode], ['LD_LIBRARY_PATH', prev.ld]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Alpha BGRA kernels and hold-frame reuse', () => {
  it('unpremultiplies BGRA pixels and averages alpha subframes without dark fringing', () => {
    const W = 4, H = 2;
    const bmp = Buffer.alloc(W * H * 4);
    // px 0: transparent; px 1: 50% premul red; px 2: 50% premul white; px 3: opaque color
    bmp.set([0, 0, 0, 0], 0);
    bmp.set([0, 0, 128, 128], 4);
    bmp.set([128, 128, 128, 128], 8);
    bmp.set([200, 150, 100, 255], 12);

    const k1 = cpuAcc.createAlphaKernels(W, H, 1);
    const out1 = k1.packBgra(bmp);
    assert.deepEqual([...out1.subarray(0, 4)], [0, 0, 255, 0], 'transparent, in the colour of its neighbour');
    assert.deepEqual([...out1.subarray(4, 8)], [0, 0, 255, 128]);
    assert.deepEqual([...out1.subarray(8, 12)], [255, 255, 255, 128]);
    assert.deepEqual([...out1.subarray(12, 16)], [200, 150, 100, 255]);

    // 1 subframe opaque white + 3 subframes transparent => straight white at ~25% alpha (A=64)
    const white = Buffer.alloc(W * H * 4);
    white.set([255, 255, 255, 255], 0);
    const empty = Buffer.alloc(W * H * 4);
    const k4 = cpuAcc.createAlphaKernels(W, H, 4);
    k4.accumulate(white, true);
    k4.accumulate(empty, false);
    k4.accumulate(empty, false);
    k4.accumulate(empty, false);
    const out4 = k4.packSum();
    assert.deepEqual([...out4.subarray(0, 4)], [255, 255, 255, 64]);
  });

  it('gives transparent pixels near a shape its colour (VP9 mixes 2x2 pixels), and only those', () => {
    const W = 40, H = 40;
    const bmp = Buffer.alloc(W * H * 4);
    for (let y = 18; y < 22; y++) for (let x = 18; x < 22; x++) bmp.set([0, 0, 255, 255], (y * W + x) * 4);
    const out = cpuAcc.createAlphaKernels(W, H, 1).packBgra(bmp);
    const at = (x, y) => [...out.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)];
    for (const [x, y] of [[17, 20], [10, 20], [22, 20], [29, 20], [20, 17], [20, 10], [20, 29], [12, 12]]) assert.deepEqual(at(x, y), [0, 0, 255, 0], `${x},${y}`);
    for (const [x, y] of [[9, 20], [30, 20], [20, 9], [20, 30]]) assert.deepEqual(at(x, y), [0, 0, 0, 0], `${x},${y}`);
  });

  it('repeatFrame in cpu-acc reuses exact packed bytes, keeps queued holds immutable, and returns need_paint when unprimed', () => {
    const addon = cpuAcc.createCpuAddon();
    const W = 16, H = 4;
    const init = addon.init(W, H, 1, 1701, false, 30, 14, 1, 1, 0, 0.5, 0, 0, 1);
    assert.equal(init.ok, true);
    addon.beginSegment(init.id, 4, 0);

    // No prior frame yet => must fall back to painting
    assert.equal(addon.repeatFrame(init.id, 1, 0).status, 'need_paint');

    const makeBmp = (r, id) => {
      const bmp = Buffer.alloc(W * (H + 1) * 4);
      for (let i = 0; i < W * H; i++) { bmp[i * 4] = 80; bmp[i * 4 + 1] = 160; bmp[i * 4 + 2] = r; bmp[i * 4 + 3] = 255; }
      for (let x = 0; x < 8; x++) {
        const o = (H * W + x) * 4;
        bmp[o] = 0; bmp[o + 1] = 0; bmp[o + 2] = id; bmp[o + 3] = 255;
      }
      return bmp;
    };
    assert.equal(addon.processTexture(init.id, makeBmp(70, 1)).status, 'ok');
    assert.equal(addon.repeatFrame(init.id, 2, 0).status, 'ok');
    assert.equal(addon.processTexture(init.id, makeBmp(210, 3)).status, 'ok');
    assert.equal(addon.repeatFrame(init.id, 4, 0).status, 'ok');

    const frames = [0, 1, 2, 3].map(() => Buffer.alloc(init.yuvBytes));
    for (const f of frames) assert.equal(addon.readYuvFrame(init.id, f), true);
    assert.deepEqual(frames.map((f) => f[2]), [70, 70, 210, 210]);
    assert.ok(frames[0].equals(frames[1]));
    assert.ok(frames[2].equals(frames[3]));
    assert.equal(addon.getStats(init.id).reusedSubframes, 2);
    addon.destroy(init.id);
  });

  it('repeatFrame keeps macOS pooled bitmaps safe and releases them cleanly across sub=1 and sub>1', () => {
    const W = 16, H = 4;
    const fillBmp = (buf, r, id) => {
      for (let i = 0; i < W * H; i++) { buf[i * 4] = 40; buf[i * 4 + 1] = 120; buf[i * 4 + 2] = r; buf[i * 4 + 3] = 255; }
      for (let x = 0; x < 8; x++) {
        const o = (H * W + x) * 4;
        buf[o] = 0; buf[o + 1] = 0; buf[o + 2] = id; buf[o + 3] = 255;
      }
    };

    // sub=1: repeatFrame before drain promotes tail.bmp into lastPacked and returns pooled bmp immediately.
    {
      const addon = cpuAcc.createCpuAddon();
      const init = addon.init(W, H, 1, 1701, false, 30, 14, 1, 1, 0, 0.5, 0, 0, 1);
      addon.beginSegment(init.id, 3, 0);
      const pool = [];
      const bmp = Buffer.alloc(W * (H + 1) * 4);
      bmp.__pool = pool;
      fillBmp(bmp, 90, 1);
      assert.equal(addon.processTexture(init.id, bmp).status, 'ok');
      assert.equal(bmp.__held, true);
      assert.equal(addon.repeatFrame(init.id, 2, 0).status, 'ok');
      assert.equal(bmp.__held, false);
      assert.equal(pool.length, 1);
      // Overwriting the returned pooled buffer must not affect queued or future reused frames.
      bmp.fill(250);
      assert.equal(addon.repeatFrame(init.id, 3, 0).status, 'ok');
      const out = [0, 1, 2].map(() => Buffer.alloc(init.yuvBytes));
      for (const f of out) assert.equal(addon.readYuvFrame(init.id, f), true);
      assert.deepEqual(out.map((f) => f[2]), [90, 90, 90]);
      assert.ok(out[0].equals(out[1]) && out[1].equals(out[2]));
      addon.destroy(init.id);
    }

    // sub=2 with pooled bitmap (macOS GPU capture): stays pinned until replaced or segment ends.
    {
      const addon = cpuAcc.createCpuAddon();
      const init = addon.init(W, H, 2, 1701, false, 30, 14, 1, 1, 0, 0.5, 0, 0, 1);
      addon.beginSegment(init.id, 2, 0);
      const pool = [];
      const bmp = Buffer.alloc(W * (H + 1) * 4);
      bmp.__pool = pool;
      fillBmp(bmp, 90, 1);
      assert.equal(addon.processTexture(init.id, bmp).status, 'ok');
      assert.equal(bmp.__held, true);
      assert.equal(pool.length, 0);
      for (let k = 2; k <= 4; k++) assert.equal(addon.repeatFrame(init.id, k, 0).status, 'ok');
      const f0 = Buffer.alloc(init.yuvBytes);
      const f1 = Buffer.alloc(init.yuvBytes);
      assert.equal(addon.readYuvFrame(init.id, f0), true);
      assert.equal(addon.readYuvFrame(init.id, f1), true);
      assert.equal(f0[2], 90);
      assert.ok(f0.equals(f1));
      addon.destroy(init.id);
      assert.equal(bmp.__held, false);
      assert.equal(pool.length, 1);
    }

    // sub=2 with unpooled buffer: first repeat requests need_paint to arm copyBmp, then overwrites cannot corrupt it.
    {
      const addon = cpuAcc.createCpuAddon();
      const init = addon.init(W, H, 2, 1701, false, 30, 14, 1, 1, 0, 0.5, 0, 0, 1);
      addon.beginSegment(init.id, 2, 0);
      const buf = Buffer.alloc(W * (H + 1) * 4);
      fillBmp(buf, 90, 1);
      assert.equal(addon.processTexture(init.id, buf).status, 'ok');
      buf.fill(250);
      assert.equal(addon.repeatFrame(init.id, 2, 0).status, 'need_paint');
      fillBmp(buf, 90, 2);
      assert.equal(addon.processTexture(init.id, buf).status, 'ok');
      buf.fill(250);
      assert.equal(addon.repeatFrame(init.id, 3, 0).status, 'ok');
      assert.equal(addon.repeatFrame(init.id, 4, 0).status, 'ok');
      const f0 = Buffer.alloc(init.yuvBytes);
      const f1 = Buffer.alloc(init.yuvBytes);
      assert.equal(addon.readYuvFrame(init.id, f0), true);
      assert.equal(addon.readYuvFrame(init.id, f1), true);
      assert.equal(f0[2], 90);
      assert.ok(f0.equals(f1));
      addon.destroy(init.id);
    }
  });
});

describe('End-to-end alpha video, hold-frame reuse, and ELECTRON_RUN_AS_NODE', () => {
  it('renders transparent ProRes 4444 MOV and WebM alpha with accurate straight alpha', async (t) => {
    let ff;
    try { ff = resolveFfmpeg(); } catch { t.skip('ffmpeg not installed'); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-alpha-e2e-'));
    try {
      const html = path.join(dir, 'overlay.html');
      fs.writeFileSync(html, `<!doctype html><html><body style="margin:0;background:transparent">
<div style="position:fixed;left:40px;top:30px;width:60px;height:60px;background:rgba(255,0,0,0.5)"></div>
<div id="m" style="position:fixed;left:0;top:100px;width:30px;height:20px;background:#fff"></div>
<script>window.seek=(t)=>{document.getElementById("m").style.transform="translateX("+(t*120)+"px)";};window.ready=Promise.resolve();</script>
</body></html>`);

      const movOut = path.join(dir, 'overlay.mov');
      const movRes = await render({ entry: html, output: movOut, transparent: true, width: 160, height: 120, fps: 15, duration: 2, workers: 2 });
      assert.equal(movRes.frames, 30);
      assert.ok(movRes.encoder === 'prores' || movRes.encoder === 'prores-vt');
      const movRaw = execFileSync(ff, ['-v', 'error', '-i', movOut, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1']);
      const pxAt = (buf, x, y) => { const o = (y * 160 + x) * 4; return [buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]; };
      assert.equal(pxAt(movRaw, 10, 10)[3], 0, 'background must be fully transparent');
      const redMov = pxAt(movRaw, 70, 60);
      assert.ok(redMov[0] >= 245 && redMov[1] <= 5 && redMov[2] <= 5 && Math.abs(redMov[3] - 128) <= 4, `unexpected ProRes semi-red: ${redMov}`);

      const webmOut = path.join(dir, 'overlay.out');
      const webmRes = await render({ entry: html, output: webmOut, format: 'webm', transparent: true, width: 160, height: 120, fps: 15, duration: 2, workers: 2, segmentSeconds: 1 });
      assert.equal(webmRes.encoder, 'vp9');
      assert.equal(webmRes.segments, 2);
      const webmRaw = execFileSync(ff, ['-v', 'error', '-c:v', 'libvpx-vp9', '-i', webmOut, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1']);
      assert.equal(pxAt(webmRaw, 10, 10)[3], 0, 'WebM background must be fully transparent');
      const redWebm = pxAt(webmRaw, 70, 60);
      assert.ok(redWebm[0] >= 240 && redWebm[1] <= 8 && redWebm[2] <= 8 && Math.abs(redWebm[3] - 128) <= 6, `unexpected WebM semi-red: ${redWebm}`);
      const ffprobeBin = path.join(path.dirname(ff), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
      if (fs.existsSync(ffprobeBin)) {
        const probeJson = JSON.parse(execFileSync(ffprobeBin, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream_tags=alpha_mode,ALPHA_MODE', '-of', 'json', webmOut], { encoding: 'utf8' }));
        const tags = probeJson.streams?.[0]?.tags || {};
        assert.equal(tags.alpha_mode ?? tags.ALPHA_MODE, '1', 'multi-segment WebM must keep Matroska alpha_mode=1');
      }

      const elemHtml = path.join(dir, 'elem.html');
      fs.writeFileSync(elemHtml, `<!doctype html><html><body style="margin:0;background:#fff">
<div id="noise" style="position:fixed;inset:0;background:#0f0"></div>
<div id="card" style="width:160px;height:120px;background:transparent">
  <div style="margin:30px 40px;width:60px;height:60px;background:rgba(255,0,0,0.5)"></div>
</div>
<script>window.seek=()=>{};window.ready=Promise.resolve();</script>
</body></html>`);
      const elemOut = path.join(dir, 'elem.mov');
      await render({ entry: elemHtml, output: elemOut, element: '#card', transparent: true, width: 160, height: 120, fps: 10, duration: 0.3, workers: 1 });
      const elemRaw = execFileSync(ff, ['-v', 'error', '-i', elemOut, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1']);
      assert.equal(pxAt(elemRaw, 5, 5)[3], 0, '--transparent --element must keep background transparent');
      const elemRed = pxAt(elemRaw, 70, 60);
      assert.ok(elemRed[0] >= 245 && Math.abs(elemRed[3] - 128) <= 4, `unexpected --element semi-red: ${elemRed}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves straight alpha when a warm transparent renderer switches URLs', async (t) => {
    let ff;
    try { ff = resolveFfmpeg(); } catch { t.skip('ffmpeg not installed'); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-warm-alpha-'));
    let renderer = null;
    try {
      const p1 = path.join(dir, 'p1.html');
      const p2 = path.join(dir, 'p2.html');
      fs.writeFileSync(p1, '<!doctype html><html><body style="margin:0;background:transparent"><script>window.seek=()=>false;</script></body></html>');
      fs.writeFileSync(p2, `<!doctype html><html><body style="margin:0;background:transparent">
<div id="b" style="position:fixed;left:40px;top:30px;width:80px;height:60px;background:rgba(68,242,174,0.85)"></div>
<script>
let last = null;
window.seek = (t) => {
  const f = Math.round(t * 20);
  const op = f < 5 ? f / 5 : 1;
  if (last === op) return false;
  last = op;
  document.getElementById("b").style.opacity = op;
};
</script></body></html>`);
      renderer = await createRenderer({ entry: p1, transparent: true, holdFrames: true, width: 160, height: 120, fps: 20, workers: 2 });
      await renderer.render({ entry: p1, output: path.join(dir, 'o1.mov'), duration: 0.5 });
      const o2 = path.join(dir, 'o2.mov');
      await renderer.render({ entry: p2, output: o2, duration: 2 });
      const raw = execFileSync(ff, ['-v', 'error', '-i', o2, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });
      const fsz = 160 * 120 * 4;
      const px = (fi, x, y) => { const o = fi * fsz + (y * 160 + x) * 4; return [raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]; };
      for (const [fi, wantA] of [[0, 0], [2, 87], [5, 217], [20, 217], [30, 217]]) {
        assert.equal(px(fi, 5, 5)[3], 0, `frame ${fi} corner must stay transparent`);
        const mid = px(fi, 80, 60);
        assert.ok(Math.abs(mid[3] - wantA) <= 5, `frame ${fi} alpha ${mid[3]} expected ~${wantA}`);
      }
    } finally {
      if (renderer) await renderer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses static hold frames when window.seek returns false and matches full-repaint bytes', { skip: resolveBackend() !== 'cpu' ? 'CPU backend only' : false }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-hold-e2e-'));
    try {
      const make = (name, allowFalse, isAsync) => {
        const p = path.join(dir, name);
        fs.writeFileSync(p, `<!doctype html><html><body style="margin:0;background:#111">
<div id="b" style="position:fixed;left:20px;top:20px;width:40px;height:40px;background:#4af"></div>
<script>
let last = "";
window.seek = ${isAsync ? 'async ' : ''}(t) => {
  const x = t < 0.3 ? Math.round(t * 200) : (t > 1.7 ? Math.round((2 - t) * 200) : 60);
  const key = String(x);
  if (${allowFalse} && key === last) return false;
  last = key;
  document.getElementById("b").style.transform = "translateX(" + x + "px)";
};
window.ready = Promise.resolve();
</script></body></html>`);
        return p;
      };
      const common = { width: 160, height: 90, fps: 20, duration: 2, encoder: 'x264', workers: 2, holdFrames: true };
      const fullOut = path.join(dir, 'full.mp4');
      const holdOut = path.join(dir, 'hold.mp4');
      const asyncHoldOut = path.join(dir, 'async-hold.mp4');
      await render({ ...common, entry: make('full.html', false, false), output: fullOut });
      const holdRes = await render({ ...common, entry: make('hold.html', true, false), output: holdOut });
      const asyncRes = await render({ ...common, entry: make('async.html', true, true), output: asyncHoldOut });

      // Without the option the return value means nothing: this page returns false by accident.
      const accident = path.join(dir, 'accident.html');
      fs.writeFileSync(accident, '<!doctype html><body style="margin:0;background:#000"><div id="b" style="width:160px;height:90px;background:#f00" hidden></div><script>window.seek = (t) => (document.getElementById("b").hidden = t < 0.35);</script>');
      const accidentOut = path.join(dir, 'accident.mp4');
      const accidentRes = await render({ ...common, holdFrames: undefined, duration: 0.8, workers: 1, entry: accident, output: accidentOut });
      assert.equal(accidentRes.segmentStats.reduce((s, st) => s + (st.reusedFrames || 0), 0), 0);
      const shown = execFileSync(resolveFfmpeg(), ['-v', 'error', '-i', accidentOut, '-vf', 'format=rgb24,crop=1:1:80:45', '-f', 'rawvideo', 'pipe:1']);
      assert.deepEqual(Array.from({ length: 16 }, (_, i) => shown[i * 3] > 200), Array.from({ length: 16 }, (_, i) => i >= 7), 'the box appears at 0.35 s and stays');

      const reusedSync = holdRes.segmentStats.reduce((s, st) => s + (st.reusedFrames || 0), 0);
      const reusedAsync = asyncRes.segmentStats.reduce((s, st) => s + (st.reusedFrames || 0), 0);
      assert.ok(reusedSync >= 20, `expected >= 20 reused frames, got ${reusedSync}`);
      assert.ok(reusedAsync >= 20, `expected >= 20 async reused frames, got ${reusedAsync}`);
      assertSamePicture(fullOut, holdOut, 'sync hold-frame output must show the same picture');
      assertSamePicture(fullOut, asyncHoldOut, 'async hold-frame output must show the same picture');

      const blurFullOut = path.join(dir, 'blur-full.mp4');
      const blurHoldOut = path.join(dir, 'blur-hold.mp4');
      await render({ ...common, duration: 1, subframes: 4, entry: path.join(dir, 'full.html'), output: blurFullOut });
      const blurHoldRes = await render({ ...common, duration: 1, subframes: 4, entry: path.join(dir, 'hold.html'), output: blurHoldOut });
      const reusedBlur = blurHoldRes.segmentStats.reduce((s, st) => s + (st.reusedFrames || 0), 0);
      assert.ok(reusedBlur >= 10, `expected >= 10 reused frames with subframes=4, got ${reusedBlur}`);
      assertSamePicture(blurFullOut, blurHoldOut, 'subframe-blur hold-frame output must show the same picture');
      // Shared-memory capture (Linux x64) reads frames while the page waits. A repeated frame is never
      // drawn: waiting for it stops the page for 3 s and turns shared memory off.
      const shared = (r) => r.segmentStats.map((st) => st.sharedMemory);
      const blurFullRes = await render({ ...common, duration: 1, subframes: 4, entry: path.join(dir, 'full.html'), output: blurFullOut });
      assert.deepEqual(shared(blurHoldRes), shared(blurFullRes), 'hold frames must not turn shared memory off');
      const prevInFlight = process.env.SEEK2MP4_MAX_IN_FLIGHT;
      process.env.SEEK2MP4_MAX_IN_FLIGHT = '1';
      try {
        const one = path.join(dir, 'one-in-flight.mp4');
        const oneRes = await render({ ...common, entry: path.join(dir, 'hold.html'), output: one });
        assertSamePicture(fullOut, one, 'one frame in flight');
        assert.deepEqual(shared(oneRes), shared(holdRes));
      } finally {
        if (prevInFlight === undefined) delete process.env.SEEK2MP4_MAX_IN_FLIGHT; else process.env.SEEK2MP4_MAX_IN_FLIGHT = prevInFlight;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves the previous file alone when the final ffmpeg step fails', async (t) => {
    let ff;
    try { ff = resolveFfmpeg(); } catch { t.skip('ffmpeg not installed'); return; }
    if (process.platform === 'win32') { t.skip('needs a shell script as ffmpeg'); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-keep-'));
    try {
      const wrap = path.join(dir, 'ffmpeg');
      // Starts the last step for real, so that it opens the output, and then fails.
      fs.writeFileSync(wrap, `#!/bin/sh\ncase "$*" in *concat*) for a; do out="$a"; done; echo broken > "$out"; exit 1 ;; *) exec "${ff}" "$@" ;; esac\n`, { mode: 0o755 });
      const html = path.join(dir, 'p.html');
      fs.writeFileSync(html, '<!doctype html><body style="background:transparent"><div id="b" style="width:40px;height:40px;background:#f00"></div><script>window.seek=(t)=>{document.getElementById("b").style.marginLeft=t*50+"px"};</script>');
      const output = path.join(dir, 'keep.mov');
      fs.writeFileSync(output, 'the earlier video');
      await assert.rejects(render({ entry: html, output, transparent: true, ffmpegPath: wrap, width: 160, height: 90, fps: 10, duration: 1, workers: 1, segmentSeconds: 0.5 }));
      assert.equal(fs.readFileSync(output, 'utf8'), 'the earlier video');
      assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.part')), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('launches Electron cleanly even when ELECTRON_RUN_AS_NODE=1 is set in the environment', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-runasnode-'));
    try {
      const html = path.join(dir, 'p.html');
      fs.writeFileSync(html, '<!doctype html><html><body style="margin:0;background:#222"><script>window.seek=(t)=>{document.body.style.background="rgb("+Math.round(t*200)+",40,40)"};</script></body></html>');
      const out = path.join(dir, 'out.mp4');
      const r = spawnSync(
        process.execPath,
        [path.resolve('dist', 'cli.js'), 'render', html, '-o', out, '--width', '160', '--height', '90', '--fps', '10', '--duration', '0.5', '--workers', '1'],
        { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SEEK2MP4_SKIP_SETUP_CHECK: '1' }, timeout: 60000 }
      );
      assert.equal(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(out) && fs.statSync(out).size > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('concatRawH264ToMp4 muxes to extensionless output and handles ffmpeg/read errors cleanly', async () => {
    const { concatRawH264ToMp4 } = await import('../dist/index.js');
    const ffmpeg = resolveFfmpeg();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-h264-concat-'));
    const uncaught = [];
    const unhandled = [];
    const onUncaught = (err) => uncaught.push(err);
    const onUnhandled = (err) => unhandled.push(err);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    try {
      const seg1 = path.join(dir, 'seg1.h264');
      const seg2 = path.join(dir, 'seg2.h264');
      for (const seg of [seg1, seg2]) {
        const r = spawnSync(ffmpeg, [
          '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=0.5',
          '-c:v', 'libx264', '-bf', '0', '-f', 'h264', seg
        ], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
      }

      // 1. Extensionless output gets -f mp4 and right frame count (5 + 5 = 10)
      const outNoExt = path.join(dir, 'result');
      await concatRawH264ToMp4(ffmpeg, [seg1, seg2], outNoExt, 10);
      const frames = (file) => spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 26 }).stdout.length / (160 * 90);
      assert.equal(frames(outNoExt), 10);
      const oneSeg = path.join(dir, 'one');
      await concatRawH264ToMp4(ffmpeg, [seg1], oneSeg, 10);
      assert.equal(frames(oneSeg), 5);

      // 2. Output in non-existent folder with multi-MB segments: rejects with ffmpeg message, no EPIPE/unhandled
      const bigSeg = path.join(dir, 'big.h264');
      const rBig = spawnSync(ffmpeg, [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=2',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-bf', '0', '-f', 'h264', bigSeg
      ], { encoding: 'utf8' });
      assert.equal(rBig.status, 0, rBig.stderr);
      assert.ok(fs.statSync(bigSeg).size > 2 ** 21);
      const badOut = path.join(dir, 'missing-dir', 'out.mp4');
      await assert.rejects(
        () => concatRawH264ToMp4(ffmpeg, [bigSeg, bigSeg], badOut, 30),
        (err) => err instanceof Error && /ffmpeg h264 mux exited with code/.test(err.message)
      );

      // 3. Missing segment file rejects with ENOENT
      await assert.rejects(
        () => concatRawH264ToMp4(ffmpeg, [seg1, path.join(dir, 'does-not-exist.h264')], path.join(dir, 'out2.mp4'), 10),
        (err) => err instanceof Error && err.code === 'ENOENT'
      );

      // 4. The pipe breaks, ffmpeg finishes the file and reports success: a cut-off video is an error, with and without
      // audio, after the first segment and 1 MB before the end (less than a socket buffer, about 200 KB, can go unnoticed; skipped where there is no sh).
      if (process.platform !== 'win32') {
        const { size } = fs.statSync(bigSeg);
        const cutter = (bytes) => {
          const file = path.join(dir, `cut-${bytes}.sh`);
          fs.writeFileSync(file, `#!/bin/sh\nhead -c ${bytes} | "${ffmpeg}" "$@"\n`, { mode: 0o755 });
          return file;
        };
        const audio = path.join(dir, 'a.m4a');
        assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=duration=4', '-c:a', 'aac', audio]).status, 0);
        for (const track of [[], [audio, 4]]) {
          for (const bytes of [size, 2 * size - 1_000_000]) {
            await assert.rejects(() => concatRawH264ToMp4(cutter(bytes), [bigSeg, bigSeg], path.join(dir, 'cut.mp4'), 30, ...track));
          }
          await concatRawH264ToMp4(ffmpeg, [bigSeg, bigSeg], path.join(dir, 'whole.mp4'), 30, ...track);
        }
      }

      assert.deepEqual(uncaught, []);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
