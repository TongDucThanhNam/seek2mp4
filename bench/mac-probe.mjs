#!/usr/bin/env node
// Measures one Mac, layer by layer, and prints a Markdown report to paste into docs/research/.
//
//   node bench/mac-probe.mjs              about 6 minutes on a 6-core VM, longer with a hardware encoder
//   node bench/mac-probe.mjs --quick      one round instead of three (a smoke test, not evidence)
//   node bench/mac-probe.mjs --only steps,encoders,render
//
// Needs a finished `npm ci` and `node dist/cli.js setup`, ffmpeg, and Xcode's clang (it builds the two
// macOS addons when they are missing). Renders only pages of this repository. Plug the Mac in and
// close other apps first: the report lists the load it saw. Read docs/research/macos.md for what the
// numbers decide.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') {
  console.error('mac-probe measures macOS only.');
  process.exit(2);
}
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const quick = argv.includes('--quick');
const only = argv.includes('--only') ? String(argv[argv.indexOf('--only') + 1]).split(',') : ['steps', 'encoders', 'render'];
const ROUNDS = quick ? 1 : 3;
const W = 1080, H = 1920, FRAMES = 360;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-mac-probe-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(130));

const sh = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8' }); return (r.stdout || '').trim(); };
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const row = (...c) => console.log('| ' + c.join(' | ') + ' |');
const head = (...c) => { row(...c); row(...c.map(() => '---')); };
const cli = path.join(root, 'dist/cli.js');

let built = false;
for (const name of ['mac-iosurface', 'mac-vt']) {
  if (!fs.existsSync(path.join(root, 'electron', name + '.node'))) {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'build-' + name + '.mjs')], { stdio: 'inherit' });
    built = true;
  }
}
// setup records which capture path and encoders work, so it has to see the new addons.
if (built) execFileSync(process.execPath, [cli, 'setup'], { stdio: ['ignore', 2, 2] });
const vt = require('../electron/mac-vt.node');
const surface = require('../electron/mac-iosurface.node');

// Without a hardware encoder (a virtual machine) VideoToolbox can block for 30 s before it answers.
const vtStart = performance.now();
const hw = vt.probeHardware(W, H);
const vtProbeS = (performance.now() - vtStart) / 1000;

const vm = sh('sysctl', ['-n', 'kern.hv_vmm_present']) === '1';
console.log(`# Mac probe, ${new Date().toISOString().slice(0, 10)}\n`);
head('Machine', '');
row('Model', `${sh('sysctl', ['-n', 'hw.model'])}, ${sh('sysctl', ['-n', 'machdep.cpu.brand_string'])}${vm ? ' (**virtual machine**)' : ''}`);
row('CPU cores', `${sh('sysctl', ['-n', 'hw.perflevel0.physicalcpu'])} performance + ${sh('sysctl', ['-n', 'hw.perflevel1.physicalcpu']) || 0} efficiency`);
row('Memory', `${Math.round(os.totalmem() / 2 ** 30)} GB`);
row('macOS / Node.js / ffmpeg', `${sh('sw_vers', ['-productVersion'])} / ${process.versions.node} / ${sh('ffmpeg', ['-version']).split(' ')[2]}`);
row('Commit', sh('git', ['-C', root, 'log', '-1', '--format=%h']) || 'not recorded');
row('Power', sh('pmset', ['-g', 'batt']).split('\n')[0].replace(/^Now drawing from /, '') || 'not recorded');
row('Load average before', os.loadavg().map((v) => v.toFixed(1)).join(' '));
row('Hardware H.264 encoder', `${hw.ok ? 'yes' : `no (OSStatus ${hw.status})`}, answered in ${vtProbeS.toFixed(2)} s`);
console.log();

// ---- 1. Each step of a frame alone ----------------------------------------------------------------
if (only.includes('steps')) {
  const { createWasmKernels } = require('../electron/cpu-acc.cjs');
  const bgra = Buffer.alloc(W * (H + 1) * 4);
  for (let i = 0; i < bgra.length; i++) bgra[i] = (i * 7 + (i >> 12)) & 255;
  const surf = vt.makeTestSurface(bgra, W, H + 1);
  const bmp = Buffer.allocUnsafeSlow(W * (H + 1) * 4);
  const k = createWasmKernels(W, H, 1, 1), k8 = createWasmKernels(W, H, 8, 1);
  const wasmIn = new Uint8Array(new WebAssembly.Memory({ initial: Math.ceil(bmp.length / 65536) }).buffer);
  const yuv = Buffer.allocUnsafeSlow(W * H * 3 / 2);
  const time = (fn, n = quick ? 60 : 200) => {
    for (let i = 0; i < 10; i++) fn();
    const t = [];
    for (let i = 0; i < n; i++) { const s = performance.now(); fn(); t.push(performance.now() - s); }
    return median(t).toFixed(3);
  };
  const copyIn = time(() => wasmIn.set(bmp.subarray(0, W * H * 4)));
  console.log(`## Steps alone, one ${W}x${H} frame\n`);
  head('Step', 'Bytes', 'Median ms');
  row('IOSurface to Buffer (memcpy)', bmp.length, time(() => surface.copy(surf, bmp, 0, 0, W, H + 1)));
  row('Buffer into WASM memory', W * H * 4, copyIn);
  row('BGRA to YUV in WASM, copy above included', W * H * 4, time(() => k.packBgra(bmp)));
  row('Add one blur subframe in WASM, copy above included', W * H * 4, time(() => k8.accumulate(bmp, false)));
  row('YUV out of WASM', yuv.length, time(() => k.lastOut.copy(yuv)));
  if (typeof surface.pack === 'function') {
    row('IOSurface to YUV with NEON, no copy', W * H * 4, time(() => surface.pack(surf, yuv, k.ditherPlanes.buf, 0, 0, W, H, k.ditherPlanes.stride)));
    row('Add one blur subframe from the IOSurface with NEON', W * H * 4, time(() => surface.accumulate(surf, k8.sumPlanes.buf, 0, 0, 0, W, H, k8.sumPlanes.stride)));
  }
  row('BGRA to NV12 in Metal, wait and test readback included', W * H * 4, time(() => vt.packNv12(surf, W, H, 1)));
  console.log();
}

const render = (page, extra, out) => new Promise((resolve) => {
  const started = performance.now();
  const p = spawn(process.execPath, [cli, 'render', path.join(root, page), '-o', out, '--fps', '60', ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  p.stdout.on('data', (d) => { text += d; });
  p.stderr.on('data', (d) => { text += d; });
  const timer = setTimeout(() => p.kill('SIGKILL'), 90000);
  p.on('exit', (code) => {
    clearTimeout(timer);
    const reported = /in ([0-9.]+)s\)/.exec(text);
    const ok = code === 0 && reported;
    resolve({
      ok, error: ok ? '' : (text.trim().split('\n').pop() || `exit ${code}`).slice(0, 160),
      s: ok ? Number(reported[1]) : NaN, wall: (performance.now() - started) / 1000,
      sha: ok ? createHash('sha256').update(fs.readFileSync(out)).digest('hex').slice(0, 12) : ''
    });
  });
});

// ---- 2. Encoders alone, fed from a file -----------------------------------------------------------
if (only.includes('encoders')) {
  const clip = path.join(tmp, 'clip.mp4'), raw = path.join(tmp, 'raw.yuv');
  const r = await render('examples/dom-motion.html', ['--width', String(W), '--height', String(H), '--duration', String(FRAMES / 60)], clip);
  if (!r.ok) throw new Error('the source clip did not render: ' + r.error);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', clip, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', raw]);
  const input = ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s:v', `${W}x${H}`, '-r', '60', '-i', raw];
  const x264 = ['-c:v', 'libx264', '-preset', 'superfast', '-crf', '16', '-x264-params', 'sync-lookahead=0:mbtree=1:rc-lookahead=10'];
  const vtArgs = ['-c:v', 'h264_videotoolbox', '-allow_sw', '0', '-q:v', '72', '-bf', '0', '-profile:v', 'high'];
  const cases = [
    ['read the frames only', ['-c:v', 'rawvideo', '-f', 'null'], 1],
    ['x264 as the default path runs it, 1 process of 3 threads', [...x264, '-threads', '3'], 1],
    ['x264, 1 process, all cores', x264, 1]
  ];
  if (hw.ok) {
    for (const n of [1, 2, 4]) for (const speed of ['0', '1']) {
      cases.push([`VideoToolbox, ${n} session${n > 1 ? 's' : ''}, prio_speed ${speed}`, [...vtArgs, '-prio_speed', speed], n]);
    }
  }
  const encode = (args, out) => new Promise((resolve) => {
    const p = spawn('ffmpeg', [...input, ...args, ...(args.includes('null') ? ['-'] : [out])], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => resolve(code === 0 ? '' : err.trim().split('\n').pop() || `exit ${code}`));
  });
  const got = cases.map(() => []);
  const errors = cases.map(() => '');
  for (let i = 0; i < ROUNDS; i++) {
    for (const [c, [, args, n]] of cases.entries()) {
      const s = performance.now();
      const res = await Promise.all(Array.from({ length: n }, (_, j) => encode(args, path.join(tmp, `e${c}-${j}.mp4`))));
      errors[c] ||= res.find(Boolean) || '';
      got[c].push(FRAMES * n / ((performance.now() - s) / 1000));
    }
  }
  console.log(`## Encoders alone, ${FRAMES} frames of dom-motion at ${W}x${H}\n`);
  head('Encoder', 'fps, all sessions together (median)', 'Rounds', 'MB', 'PSNR to the source, dB');
  for (const [c, [name, args]] of cases.entries()) {
    if (errors[c]) { row(name, 'failed: ' + errors[c].slice(0, 120), '', '', ''); continue; }
    let size = '', psnr = '';
    if (!args.includes('null')) {
      const f = path.join(tmp, `e${c}-0.mp4`);
      size = (fs.statSync(f).size / 1e6).toFixed(2);
      const p = spawnSync('ffmpeg', ['-v', 'info', '-i', f, ...input.slice(3), '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' });
      psnr = /average:([0-9.inf]+)/.exec(p.stderr)?.[1] || 'not measured';
    }
    row(name, Math.round(median(got[c])), got[c].map(Math.round).join(', '), size, psnr);
  }
  console.log('\nThe source is itself an encoded clip, so compare PSNR between rows only.\n');
}

// ---- 3. Whole renders, interleaved ----------------------------------------------------------------
if (only.includes('render')) {
  const portrait = ['--width', '1080', '--height', '1920'], landscape = ['--width', '1920', '--height', '1080'];
  const pages = [
    ['dom-motion 6 s', 'examples/dom-motion.html', [...portrait, '--duration', '6']],
    ['dom-motion 2 s, blur 8', 'examples/dom-motion.html', [...portrait, '--duration', '2', '--subframes', '8']],
    ['motion-dom 4 s', 'bench/pages/motion-dom.html', [...landscape, '--duration', '4']],
    ['effects 3 s', 'bench/pages/effects.html', [...landscape, '--duration', '3']]
  ];
  const workers = ['auto', '1', '2', '3', '4'];
  const encoders = hw.ok ? ['x264', 'vt'] : ['x264'];
  console.log(`## Whole renders, seconds including start-up (median of ${ROUNDS}, interleaved)\n`);
  head('Clip', 'Encoder', ...workers.map((w) => (w === 'auto' ? 'automatic workers' : w + ' worker' + (w > 1 ? 's' : ''))), 'Same bytes');
  for (const [name, page, size] of pages) {
    const res = new Map();
    for (let i = 0; i < ROUNDS; i++) {
      for (const e of encoders) for (const w of workers) {
        const r = await render(page, [...size, ...(e === 'vt' ? ['--encoder', 'vt'] : []), ...(w === 'auto' ? [] : ['--workers', w])], path.join(tmp, 'r.mp4'));
        const key = e + w;
        res.set(key, [...(res.get(key) || []), r]);
      }
    }
    for (const e of encoders) {
      const all = workers.flatMap((w) => res.get(e + w));
      const cell = (w) => {
        const rs = res.get(e + w), bad = rs.find((r) => !r.ok);
        return bad ? 'failed: ' + bad.error : median(rs.map((r) => r.s)).toFixed(2);
      };
      row(name, e, ...workers.map(cell), new Set(all.map((r) => r.sha)).size === 1 ? 'yes' : 'no');
    }
  }
  console.log();
}
console.log(`Load average after: ${os.loadavg().map((v) => v.toFixed(1)).join(' ')}. GPU busy %, thermals: not recorded.`);
