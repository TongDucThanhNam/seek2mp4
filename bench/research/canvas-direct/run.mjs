#!/usr/bin/env node
// Renders a canvas-only page without Chromium's compositor. An experiment: see README.md.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  cpuBackendArgs, DITHER_SEED, electronLaunchArgs, electronSpawnEnv, ensureElectronRuntime, GPU_RASTER_ARGS, resolveBackend, resolveElectronBinary, resolveFfmpeg
} from '../../../dist/env.js';

const { values: o } = parseArgs({ options: {
  page: { type: 'string' }, width: { type: 'string', default: '1920' }, height: { type: 'string', default: '1080' },
  fps: { type: 'string', default: '60' }, duration: { type: 'string', default: '2' }, subframes: { type: 'string', default: '1' },
  sink: { type: 'string', default: 'x264' }, processes: { type: 'string', default: '1' }, segments: { type: 'string', default: '1' },
  hw: { type: 'string', default: 'prefer-software' }, qp: { type: 'string' }, bitrate: { type: 'string', default: '20000000' },
  output: { type: 'string', short: 'o' }
} });
if (!o.page || !['null', 'x264', 'webcodecs'].includes(o.sink)) {
  console.error('Usage: node run.mjs --page <html> [--sink x264|webcodecs|null] [--duration 2] [--subframes 1] [--processes 1] [--segments 1] [--hw prefer-hardware --qp 14] [-o out.mp4]');
  process.exit(1);
}
if (o.sink === 'webcodecs' && Number(o.subframes) > 1) throw new Error('--sink webcodecs has no motion blur');

await ensureElectronRuntime();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-direct-'));
const ffmpeg = o.sink === 'null' ? '' : resolveFfmpeg();
const backend = resolveBackend();
const cfg = {
  url: pathToFileURL(path.resolve(o.page)).href, W: Number(o.width), H: Number(o.height), fps: Number(o.fps), sub: Number(o.subframes),
  totalFrames: Math.round(Number(o.duration) * Number(o.fps)), segments: Number(o.segments), sink: o.sink, hw: o.hw,
  qp: o.qp === undefined ? undefined : Number(o.qp), bitrate: Number(o.bitrate), ditherSeed: DITHER_SEED, ffmpeg, out: path.join(dir, 'seg')
};
const flags = [...electronLaunchArgs(backend), ...(backend === 'cpu' ? cpuBackendArgs() : GPU_RASTER_ARGS)];
const main = path.join(path.dirname(fileURLToPath(import.meta.url)), 'main.cjs');

try {
  const t0 = performance.now();
  const codes = await Promise.all(Array.from({ length: Number(o.processes) }, (_, proc) => new Promise((resolve, reject) => {
    const env = electronSpawnEnv({ SEEK2MP4_CANVAS_DIRECT: JSON.stringify({ ...cfg, proc }) });
    spawn(resolveElectronBinary(), [...flags, main], { env, stdio: ['ignore', 'inherit', process.env.DEBUG ? 'inherit' : 'ignore'] })
      .on('error', reject).on('close', resolve);
  })));
  if (codes.some((c) => c !== 0)) throw new Error(`Electron exited with ${codes.join(', ')}`);
  const parts = fs.readdirSync(dir).filter((f) => /\.(mp4|h264)$/.test(f)).sort();
  if (o.output && parts.length) {
    let input;
    if (o.sink === 'webcodecs') { // Annex B streams, each starting with a keyframe: joined as they are
      const all = path.join(dir, 'all.h264');
      for (const f of parts) fs.appendFileSync(all, fs.readFileSync(path.join(dir, f)));
      input = ['-r', o.fps, '-f', 'h264', '-i', all];
    } else {
      fs.writeFileSync(path.join(dir, 'list.txt'), parts.map((f) => `file ${f}\n`).join(''));
      input = ['-f', 'concat', '-i', path.join(dir, 'list.txt')];
    }
    const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...input, '-c', 'copy', path.resolve(o.output)], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (r.status !== 0) throw new Error('ffmpeg could not join the segments');
  }
  const s = (performance.now() - t0) / 1000;
  console.log(`${o.sink}: ${cfg.totalFrames} frames in ${s.toFixed(2)} s, start-up included (${(cfg.totalFrames / s).toFixed(0)} fps)`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
