// Unit tests for the portable CPU backend: backend selection, launch switches, worker and segment
// defaults, and the YUV kernels (WASM SIMD must match the JS reference byte for byte).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computeDefaultWorkers, cpuCanonicalSegmentSeconds } from '../dist/index.js';
import { CPU_BACKEND_ARGS, electronLaunchArgs, resolveBackend } from '../dist/env.js';

const require = createRequire(import.meta.url);
const cpuAcc = require('../electron/cpu-acc.cjs');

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
    // Reported on 0.2.0: 2 s at 30 fps gave 8 segments with --subframes 4, 22 s gave 11 and 24 s gave 12.
    assert.equal(cpuCanonicalSegmentSeconds(2, 4), 0.25);
    assert.equal(cpuCanonicalSegmentSeconds(2, 1), 1);
    assert.equal(cpuCanonicalSegmentSeconds(22, 1), 2);
    assert.equal(cpuCanonicalSegmentSeconds(24, 1), 2);
    assert.equal(cpuCanonicalSegmentSeconds(9, 1), 1.5);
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
