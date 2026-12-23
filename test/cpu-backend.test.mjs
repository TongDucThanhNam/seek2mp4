// Unit tests for the portable CPU backend: backend selection, launch switches, worker and segment
// defaults, and the YUV kernels (WASM SIMD must match the JS reference byte for byte).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildFfmpegArgs, computeDefaultWorkers, cpuCanonicalSegmentSeconds, render, shouldStreamFfmpegSegments } from '../dist/index.js';
import { createSegmentWriter } from '../dist/stream-mux.js';
import { CPU_BACKEND_ARGS, electronLaunchArgs, resolveBackend } from '../dist/env.js';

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
      v: 1, packageVersion: packageVersion(), encoderProbe: { key, nvenc: true, qsv: false, amf: true, vt: true }
    }));
    try {
      process.env.SEEK2MP4_SETUP_STATE = statePath;
      delete process.env.SEEK2MP4_ENCODER_PROBE_CACHE;
      write(encoderProbeKey(bin));
      assert.deepEqual(readCachedEncoderProbe(bin), { nvenc: true, qsv: false, amf: true, vt: true });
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
      assert.ok(fs.readFileSync(out('w1.mp4')).equals(fs.readFileSync(out('w3.mp4'))), 'bytes must not depend on the worker count');
      assert.deepEqual(decoded(out('w1.mp4')), decoded(out('ff.mp4')));
      const sound = (f) => run(['-i', f, '-map', '0:a', '-f', 'md5', '-']).toString();
      assert.equal(sound(out('w1.mp4')), sound(out('ff.mp4')));
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_MUX; else process.env.SEEK2MP4_MUX = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
