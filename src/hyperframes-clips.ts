// Clips of a HyperFrames project that Chromium has no decoder for: ProRes from an editor or a camera,
// DNxHD, MPEG-2, an AVI. HyperFrames reads its clips with ffmpeg, so any of them works there. Each is
// converted once, before the page opens.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveBackend } from './env.js';

const MAX_MOOV_BYTES = 64 << 20;
const MATROSKA_HEAD_BYTES = 256 << 10;
const CONVERSIONS_AT_ONCE = 2;
const PLAYABLE = /^(?:avc[1-4]|vp0[89]|av01|V_VP[89]|V_AV1|V_MPEG4\/ISO\/AVC)$/;
const HEVC = /^(?:hvc1|hev1|dvh1|dvhe|V_MPEGH\/ISO\/HEVC)$/;

/** Payloads of the boxes of this type in bytes[from, to). */
function* boxes(bytes: Buffer, type: string, from = 0, to = bytes.length): Generator<[number, number]> {
  for (let at = from; at + 8 <= to;) {
    let size = bytes.readUInt32BE(at);
    let head = 8;
    if (size === 1 && at + 16 <= to) { size = Number(bytes.readBigUInt64BE(at + 8)); head = 16; }
    if (size === 0) size = to - at;
    if (size < head) return;
    if (bytes.toString('latin1', at + 4, at + 8) === type) yield [at + head, Math.min(to, at + size)];
    at += size;
  }
}

function readMoov(fd: number, length: number): Buffer | null {
  const head = Buffer.alloc(16);
  for (let at = 0; at + 8 <= length;) {
    fs.readSync(fd, head, 0, 16, at);
    let size = head.readUInt32BE(0);
    if (size === 1) size = Number(head.readBigUInt64BE(8));
    if (size === 0) size = length - at;
    if (size < 8) return null;
    if (head.toString('latin1', 4, 8) === 'moov') {
      if (size > MAX_MOOV_BYTES) return null;
      const moov = Buffer.alloc(size);
      return moov.subarray(0, fs.readSync(fd, moov, 0, size, at));
    }
    at += size;
  }
  return null;
}

/** The codec of the video track: an MP4 sample entry (avc1, apch) or a Matroska id (V_VP9). Null when unknown. */
export function clipCodec(file: string): string | null {
  const fd = fs.openSync(file, 'r');
  try {
    const length = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(length, 12));
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) {
      const start = Buffer.alloc(Math.min(length, MATROSKA_HEAD_BYTES));
      fs.readSync(fd, start, 0, start.length, 0);
      return /V_[A-Z0-9_/]+/.exec(start.toString('latin1'))?.[0] ?? null;
    }
    const moov = /^(?:ftyp|moov|mdat|wide|free|skip)$/.test(head.toString('latin1', 4, 8)) ? readMoov(fd, length) : null;
    if (!moov) return null;
    for (const top of boxes(moov, 'moov')) {
      for (const trak of boxes(moov, 'trak', ...top)) {
        for (const mdia of boxes(moov, 'mdia', ...trak)) {
          if (![...boxes(moov, 'hdlr', ...mdia)].some(([at]) => moov.toString('latin1', at + 8, at + 12) === 'vide')) continue;
          for (const minf of boxes(moov, 'minf', ...mdia)) {
            for (const stbl of boxes(moov, 'stbl', ...minf)) {
              for (const [at, end] of boxes(moov, 'stsd', ...stbl)) if (at + 16 <= end) return moov.toString('latin1', at + 12, at + 16);
            }
          }
        }
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** False also for a file that is not a video at all: the page reports that one. */
export function needsConversion(file: string): boolean {
  let codec: string | null;
  try { codec = clipCodec(file); } catch { return false; }
  if (codec === null) return /\.(?:avi|mpe?g|m2v|m2?ts|mts|wmv|asf|flv|mxf|3gp|dv|ogv)$/i.test(file);
  if (HEVC.test(codec)) return resolveBackend() !== 'gpu'; // Chromium has no decoder of its own, it uses the GPU's
  return !PLAYABLE.test(codec);
}

export interface Clip {
  file: string;
  /** Seconds from the start of the file that the film can show, or null: all of it. */
  until: number | null;
}

const attr = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3]).trim() : undefined;
};

/** Whether `file` is `folder` or inside it, symbolic links followed. False when either is missing. */
const pageFileRules = createRequire(import.meta.url)('../electron/page-files.cjs') as {
  pageFiles(entryUrl: string, opts: { strict: boolean }): unknown;
  inProject(policy: unknown, file: string): boolean;
  isNetworkFile(file: string): boolean;
};

/** Whether a path is, or leads through a link to, a network share, which seek2mp4 never opens (electron/page-files.cjs). */
export function isNetworkFile(file: string): boolean {
  return pageFileRules.isNetworkFile(file);
}

/** With --strict-files: whether a local file belongs to the project of the page at entryFile (electron/page-files.cjs). */
export function projectFileFilter(entryFile: string): (file: string) => boolean {
  const policy = pageFileRules.pageFiles(pathToFileURL(path.resolve(entryFile)).href, { strict: true });
  return (file) => policy !== null && pageFileRules.inProject(policy, file);
}

export function insideFolder(folder: string, file: string): boolean {
  try {
    const rel = path.relative(fs.realpathSync(folder), fs.realpathSync(file));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

/**
 * The local files that the <video> elements of one of the project's files name. served: the project
 * was read from a web server into `root`, so only files in `root` count, as a web page reaches no
 * other file on this computer.
 */
export function clipsIn(text: string, from: string, root: string, served = false): Clip[] {
  const clips: Clip[] = [];
  for (const [block] of text.matchAll(/<video\b(?:"[^"]*"|'[^']*'|[^"'>])*>(?:\s*<source\b(?:"[^"]*"|'[^']*'|[^"'>])*>)*/gi)) {
    const tag = /^<video\b(?:"[^"]*"|'[^']*'|[^"'>])*>/i.exec(block)![0];
    const offset = Number(attr(tag, 'data-media-start') ?? attr(tag, 'data-playback-start') ?? 0);
    const duration = Number(attr(tag, 'data-duration') ?? NaN);
    // A speed or a loop may need more of the file. One second more covers any rounding.
    const until = offset >= 0 && duration > 0 && attr(tag, 'data-playback-rate') === undefined && !/\sloop[\s=>/]/i.test(tag) ? offset + duration + 1 : null;
    for (const [part] of block.matchAll(/<(?:video|source)\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi)) {
      const src = attr(part, 'src')?.replace(/&amp;/gi, '&');
      if (!src || /^(?!file:)[a-z][a-z\d+.-]+:/i.test(src) || src.startsWith('//')) continue;
      const files: string[] = [];
      try {
        if (/^file:/i.test(src)) { if (!served) files.push(fileURLToPath(src.split(/[?#]/)[0])); }
        else {
          const clean = decodeURIComponent(src.split(/[?#]/)[0]);
          files.push(path.resolve(root, path.dirname(from), clean), path.resolve(root, clean));
        }
      } catch { continue; } // not an address
      for (const file of new Set(files)) if (!isNetworkFile(file) && fs.existsSync(file) && (!served || insideFolder(root, file))) clips.push({ file, until });
    }
  }
  return clips;
}

function run(bin: string, args: string[]): Promise<{ code: number | null; log: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, ['-nostdin', '-hide_banner', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    child.stderr.on('data', (d: Buffer) => { log = (log + d.toString()).slice(-20000); });
    child.on('error', (e) => resolve({ code: -1, log: e.message }));
    child.on('close', (code) => resolve({ code, log }));
  });
}

async function convert(ffmpeg: string, clip: Clip, out: string): Promise<string> {
  const about = (await run(ffmpeg, ['-i', clip.file])).log;
  const video = /Stream #.*Video: .*/.exec(about)?.[0] ?? '';
  // VP9 is the only one of Chromium's codecs that keeps transparency here.
  const alpha = /[ ,](?:yuva\w+|gbrap\w*|rgba\w*|bgra\w*|argb|abgr|ya8|ya16\w*|pal8)[(,]/.test(video);
  const file = `${out}.${alpha ? 'webm' : 'mp4'}`;
  const codec = alpha
    ? ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '6', '-b:v', '0', '-deadline', 'realtime', '-cpu-used', '6', '-row-mt', '1', '-auto-alt-ref', '0', '-g', '60']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10', '-pix_fmt', 'yuv420p', '-g', '60'];
  const { code, log } = await run(ffmpeg, [
    '-v', 'error', '-y', '-i', clip.file, ...(clip.until === null ? [] : ['-t', String(clip.until)]),
    '-map', '0:v:0', '-an', '-fps_mode', 'passthrough', ...codec, file
  ]);
  if (code !== 0) throw new Error(log.trim().split('\n').pop() || `ffmpeg ended with code ${code}`);
  return file;
}

/** Adds the converted copies to `media` (address the page asks for -> file). dir: where they go. */
export async function convertClips(clips: Clip[], media: Record<string, string>, dir: () => string, ffmpegPath: () => string, warnings: string[]): Promise<void> {
  const wanted = new Map<string, Clip>();
  const add = (address: string, clip: Clip): void => {
    const known = wanted.get(address);
    wanted.set(address, { file: clip.file, until: clip.until === null || known?.until === null ? null : Math.max(clip.until, known?.until ?? 0) });
  };
  for (const clip of clips) add(pathToFileURL(clip.file).href, clip);
  for (const [url, file] of Object.entries(media)) if (/\.(?!mp3|wav|m4a|aac|ogg|oga|opus|flac)\w+$/i.test(file)) add(url, { file, until: null });
  const queue = [...wanted].filter(([, clip]) => needsConversion(clip.file));
  if (queue.length === 0) return;
  let ffmpeg: string;
  try { ffmpeg = ffmpegPath(); } catch {
    warnings.push(`seek2mp4: warning — ${queue.map(([, c]) => path.basename(c.file)).join(', ')} must be converted before Chromium can play it, and ffmpeg was not found.`);
    return;
  }
  let n = 0;
  await Promise.all(Array.from({ length: CONVERSIONS_AT_ONCE }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [address, clip] = next;
      try {
        media[address] = await convert(ffmpeg, clip, path.join(dir(), `clip-${n++}`));
      } catch (e) {
        warnings.push(`seek2mp4: warning — ffmpeg could not convert ${path.basename(clip.file)} (${(e as Error).message}).`);
      }
    }
  }));
}
