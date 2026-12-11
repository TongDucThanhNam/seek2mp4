import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DITHER_SEED,
  GPU_RASTER_ARGS,
  resolveElectronBinary,
  resolveFfmpeg,
  shutterTimes
} from './env.js';
import { runWorkerPool, type SegmentJob } from './pool.js';

export type EncoderChoice = 'auto' | 'nvenc' | 'x264';
export type ResolvedEncoder = 'nvenc' | 'x264';

export interface RenderOptions {
  entry: string;
  output: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  subframes?: number;
  shutter?: number;
  workers?: number;
  segmentSeconds?: number;
  encoder?: EncoderChoice;
  qp?: number;
  crf?: number;
  ffmpegPath?: string;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
}

export interface RenderResult {
  frames: number;
  wallMs: number;
  outputBytes: number;
  encoder: ResolvedEncoder;
  segments: number;
  workers: number;
}

function validateOptions(opts: RenderOptions): void {
  if (!opts.entry || typeof opts.entry !== 'string') {
    throw new Error('Missing required option: entry (file path or http(s) URL).');
  }
  if (!opts.output || typeof opts.output !== 'string') {
    throw new Error('Missing required option: output (path to output .mp4 file).');
  }
  if (!Number.isInteger(opts.width) || opts.width <= 0 || opts.width % 2 !== 0) {
    throw new Error(`Invalid width (${opts.width}): width must be a positive even integer for yuv420p.`);
  }
  if (!Number.isInteger(opts.height) || opts.height <= 0 || opts.height % 2 !== 0) {
    throw new Error(`Invalid height (${opts.height}): height must be a positive even integer for yuv420p.`);
  }
  if (typeof opts.fps !== 'number' || !Number.isFinite(opts.fps) || opts.fps <= 0) {
    throw new Error(`Invalid fps (${opts.fps}): fps must be a positive number.`);
  }
  if (typeof opts.duration !== 'number' || !Number.isFinite(opts.duration) || opts.duration <= 0) {
    throw new Error(`Invalid duration (${opts.duration}): duration must be a positive number of seconds.`);
  }
  const sub = opts.subframes ?? 1;
  if (!Number.isInteger(sub) || sub < 1 || sub > 16) {
    throw new Error(`Invalid subframes (${sub}): subframes must be an integer between 1 and 16.`);
  }
  const shutter = opts.shutter ?? 0.5;
  if (typeof shutter !== 'number' || !Number.isFinite(shutter) || shutter < 0 || shutter > 1) {
    throw new Error(`Invalid shutter (${shutter}): shutter must be a number between 0 and 1.`);
  }
  if (opts.workers !== undefined && (!Number.isInteger(opts.workers) || opts.workers < 1)) {
    throw new Error(`Invalid workers (${opts.workers}): workers must be a positive integer.`);
  }
  const segSec = opts.segmentSeconds ?? 2;
  if (typeof segSec !== 'number' || !Number.isFinite(segSec) || segSec <= 0) {
    throw new Error(`Invalid segmentSeconds (${segSec}): segmentSeconds must be a positive number.`);
  }
  const enc = opts.encoder ?? 'auto';
  if (enc !== 'auto' && enc !== 'nvenc' && enc !== 'x264') {
    throw new Error(`Invalid encoder (${enc}): must be "auto", "nvenc", or "x264".`);
  }
}

function resolveEntryUrl(entry: string): string {
  if (/^https?:\/\//i.test(entry) || /^file:\/\//i.test(entry)) {
    return entry;
  }
  const abs = path.resolve(entry);
  if (!fs.existsSync(abs)) {
    throw new Error(`Entry file not found: "${abs}".`);
  }
  return pathToFileURL(abs).href;
}

export function probeNvenc(ffmpegBin: string): boolean {
  try {
    execFileSync(
      ffmpegBin,
      [
        '-v', 'error',
        '-f', 'lavfi',
        // 256x256: h264_nvenc rejects frames below its minimum size, so a tiny probe reports a false negative.
        '-i', 'color=c=black:s=256x256:r=30:d=0.04',
        '-frames:v', '1',
        '-pix_fmt', 'yuv420p',
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',
        '-tune', 'hq',
        '-rc', 'constqp',
        '-qp', '14',
        '-spatial-aq', '1',
        '-aq-strength', '1',
        '-f', 'null',
        '-'
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    return true;
  } catch {
    return false;
  }
}

function buildFfmpegArgs(
  ffmpegBin: string,
  width: number,
  height: number,
  fps: number,
  encoder: ResolvedEncoder,
  qp: number,
  crf: number,
  outputPath: string
): string[] {
  const inputArgs = [
    ffmpegBin,
    '-v', 'error',
    '-y',
    '-f', 'rawvideo',
    '-pix_fmt', 'yuv420p',
    '-s:v', `${width}x${height}`,
    '-r', String(fps),
    '-color_range', 'tv',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-i', 'pipe:0'
  ];

  const codecArgs = encoder === 'nvenc'
    ? [
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',
        '-tune', 'hq',
        '-rc', 'constqp',
        '-qp', String(qp),
        '-spatial-aq', '1',
        '-aq-strength', '1'
      ]
    : [
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', String(crf),
        '-threads', '2'
      ];

  return [
    ...inputArgs,
    ...codecArgs,
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-color_range', 'tv',
    '-movflags', '+faststart',
    outputPath
  ];
}

function concatSegments(ffmpegBin: string, segmentPaths: string[], outputPath: string, tmpDir: string): void {
  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  if (segmentPaths.length === 1) {
    fs.copyFileSync(segmentPaths[0], outputPath);
    return;
  }
  const listPath = path.join(tmpDir, 'concat.txt');
  const lines = segmentPaths.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(listPath, lines.join('\n') + '\n', 'utf8');
  execFileSync(
    ffmpegBin,
    [
      '-v', 'error',
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listPath,
      '-c', 'copy',
      '-movflags', '+faststart',
      outputPath
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
  );
}

export async function render(options: RenderOptions): Promise<RenderResult> {
  const tStart = performance.now();
  validateOptions(options);

  const url = resolveEntryUrl(options.entry);
  const ffmpegBin = resolveFfmpeg(options.ffmpegPath);
  const electronBin = resolveElectronBinary();

  const subframes = options.subframes ?? 1;
  const shutter = options.shutter ?? 0.5;
  const segmentSeconds = options.segmentSeconds ?? 2;
  const qp = options.qp ?? 14;
  const crf = options.crf ?? 16;
  const defaultWorkers = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));
  const requestedWorkers = options.workers ?? defaultWorkers;

  let encoder: ResolvedEncoder;
  const encChoice = options.encoder ?? 'auto';
  if (encChoice === 'auto') {
    if (probeNvenc(ffmpegBin)) {
      encoder = 'nvenc';
    } else {
      process.stderr.write('seek2mp4: h264_nvenc unavailable, falling back to libx264.\n');
      encoder = 'x264';
    }
  } else {
    encoder = encChoice;
  }

  const totalFrames = Math.max(1, Math.round(options.duration * options.fps));
  const segFramesTarget = Math.max(1, Math.round(segmentSeconds * options.fps));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-'));
  try {
    const segments: SegmentJob[] = [];
    for (let startFrame = 0, segIdx = 0; startFrame < totalFrames; startFrame += segFramesTarget, segIdx++) {
      const frames = Math.min(segFramesTarget, totalFrames - startFrame);
      const fromT = startFrame / options.fps;
      const times: number[] = [];
      for (let f = 0; f < frames; f++) {
        times.push(...shutterTimes(options.duration, fromT, f, options.fps, subframes, shutter));
      }
      const segOut = path.join(tmpDir, `seg-${String(segIdx).padStart(4, '0')}.mp4`);
      segments.push({
        index: segIdx,
        startFrame,
        frames,
        times,
        outputPath: segOut,
        ffmpegArgs: buildFfmpegArgs(ffmpegBin, options.width, options.height, options.fps, encoder, qp, crf, segOut)
      });
    }

    const effectiveWorkers = Math.max(1, Math.min(requestedWorkers, segments.length));
    await runWorkerPool({
      electronBin,
      url,
      width: options.width,
      height: options.height,
      subframes,
      ditherSeed: DITHER_SEED,
      chromiumArgs: GPU_RASTER_ARGS,
      workers: effectiveWorkers,
      tmpDir,
      segments,
      onProgress: options.onProgress,
      signal: options.signal
    });

    const outPath = path.resolve(options.output);
    concatSegments(ffmpegBin, segments.map((s) => s.outputPath), outPath, tmpDir);

    const outputBytes = fs.statSync(outPath).size;
    return {
      frames: totalFrames,
      wallMs: Math.round(performance.now() - tStart),
      outputBytes,
      encoder,
      segments: segments.length,
      workers: effectiveWorkers
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export { DITHER_SEED, shutterTimes, resolveFfmpeg } from './env.js';
