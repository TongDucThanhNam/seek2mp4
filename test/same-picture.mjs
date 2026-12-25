// Two renders of the same page must show the same picture. The same bytes prove it at once and are
// the normal result, but they are not promised everywhere: an encoder may write the same frames in
// other bytes, and Chromium may draw an edge a shade lighter. So when the bytes differ, the frames
// decide. Their number, their times and the sound must be the same, and no frame may differ visibly:
//
// - MAX_BLOCK: the mean difference, in levels of 255, of the worst block of 16x16 pixels. It finds
//   small mistakes that hardly move the PSNR of a whole frame. Measured on an RTX 3060 Laptop at
//   320x180 and 1920x1080: harmless raster noise on heavy pages up to 4.3; a page drawn 0.25 px off
//   6.7-7.2; the text shift fixed in 0.2.10 14.8-18.6; 0.5 px off 41; one frame late over 170.
// - MIN_PSNR: the whole frame, for a small difference everywhere. The noise above reached 44.6 dB. (The
//   text shift had 44-45 dB at 1080p, so the PSNR alone cannot tell the two apart.)
// - A frame that looks more like its neighbour than like its twin shows the wrong instant, even when a
//   slow fade makes the difference small.
//
// SEEK2MP4_TEST_SAME_BYTES=1 asks for the same bytes everywhere. Use it when you work on capture,
// raster or an encoder: other bytes are often the first sign of a mistake.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveFfmpeg } from '../dist/index.js';

export const MAX_BLOCK = 6;
export const MIN_PSNR = 42;
const LATE_BLOCK = 2; // below this, a neighbour can be nearer by chance
const BLOCK = 16;
const BATCH_BYTES = 200e6;

function ffmpeg(args) {
  const r = spawnSync(resolveFfmpeg(), ['-hide_banner', '-v', 'error', ...args], { maxBuffer: 2 ** 30, windowsHide: true });
  if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

/** Every decoded frame of every stream: its stream, its time and a hash of its content. */
function decodedFrames(file) {
  return ffmpeg(['-i', file, '-map', '0', '-f', 'framemd5', '-']).toString().split(/\r?\n/).filter((l) => l && !l.startsWith('#')).map((l) => {
    const [stream, dts, pts, duration, , md5] = l.split(',').map((s) => s.trim());
    return { stream, when: `${dts}/${pts}/${duration}`, md5 };
  });
}

function size(file) {
  const r = spawnSync(resolveFfmpeg(), ['-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true });
  return (/Video:.*?\b(\d{2,5}x\d{2,5})\b/.exec(r.stderr) || [])[1];
}

/** { bytes, frames, differ: [index...], psnr, block, worst, wrongTime: [index...] }, or { reason } when they cannot match. */
export function comparePictures(a, b) {
  if (fs.readFileSync(a).equals(fs.readFileSync(b))) return { bytes: true, differ: [], psnr: Infinity, block: 0, wrongTime: [] };
  const [sizeA, sizeB] = [size(a), size(b)];
  if (sizeA !== sizeB) return { reason: `size ${sizeA} and ${sizeB}` };
  const [fa, fb] = [decodedFrames(a), decodedFrames(b)];
  if (fa.length !== fb.length) return { reason: `${fa.length} and ${fb.length} decoded frames and sound packets` };
  const late = fa.findIndex((f, i) => f.stream !== fb[i].stream || f.when !== fb[i].when);
  if (late >= 0) return { reason: `other times from decoded frame ${late} on: ${fa[late].when} and ${fb[late].when}` };
  if (fa.some((f, i) => f.stream !== '0' && f.md5 !== fb[i].md5)) return { reason: 'the sound differs' };
  const va = fa.filter((f) => f.stream === '0'), vb = fb.filter((f) => f.stream === '0');
  const differ = va.flatMap((f, i) => (f.md5 === vb[i].md5 ? [] : [i]));
  const result = { bytes: false, frames: va.length, differ, psnr: Infinity, block: 0, worst: -1, wrongTime: [] };
  if (!differ.length) return result;

  const [w, h] = sizeA.split('x').map(Number), bytes = w * h * 3;
  const perBatch = Math.max(1, Math.floor(BATCH_BYTES / bytes));
  for (let i = 0; i < differ.length;) {
    let end = i + 1;
    while (end < differ.length && end - i < perBatch && differ[end] === differ[end - 1] + 1) end++;
    // One frame more of a on each side, to compare with the neighbours.
    const firstA = Math.max(0, differ[i] - 1), lastA = Math.min(va.length - 1, differ[end - 1] + 1);
    const pixelsA = pixels(a, firstA, lastA), pixelsB = pixels(b, differ[i], differ[end - 1]);
    const frameOfA = (n) => pixelsA.subarray((n - firstA) * bytes, (n - firstA + 1) * bytes);
    for (let k = i; k < end; k++) {
      const n = differ[k], ours = pixelsB.subarray((k - i) * bytes, (k - i + 1) * bytes);
      const d = frameDifference(frameOfA(n), ours, w, h);
      if (d.block > result.block) result.worst = n;
      result.psnr = Math.min(result.psnr, d.psnr);
      result.block = Math.max(result.block, d.block);
      if (d.block >= LATE_BLOCK && [n - 1, n + 1].some((m) => m >= firstA && m <= lastA && frameDifference(frameOfA(m), ours, w, h).squares < d.squares / 2)) result.wrongTime.push(n);
    }
    i = end;
  }
  return result;
}

function pixels(file, first, last) {
  return ffmpeg(['-i', file, '-map', '0:v', '-vf', `select=between(n\\,${first}\\,${last})`, '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
}

/** Sum of squares and PSNR of the frame, and the mean difference (in levels of 255) of its worst block and colour. */
export function frameDifference(a, b, w, h) {
  const bw = Math.ceil(w / BLOCK), sums = new Float64Array(bw * Math.ceil(h / BLOCK) * 3);
  let squares = 0;
  for (let y = 0, o = 0; y < h; y++) {
    const row = Math.floor(y / BLOCK) * bw;
    for (let x = 0; x < w; x++) {
      const at = (row + Math.floor(x / BLOCK)) * 3;
      for (let c = 0; c < 3; c++, o++) {
        const d = Math.abs(a[o] - b[o]);
        if (d) { squares += d * d; sums[at + c] += d; }
      }
    }
  }
  let block = 0;
  for (const s of sums) if (s > block) block = s;
  return { squares, psnr: squares ? 10 * Math.log10(255 * 255 * w * h * 3 / squares) : Infinity, block: block / (BLOCK * BLOCK) };
}

const list = (frames) => `${frames.slice(0, 24).join(', ')}${frames.length > 24 ? ', ...' : ''}`;

/** Fails unless the two files show the same picture at the same times, with the same sound. */
export function assertSamePicture(a, b, message = 'the two videos must show the same picture', details = () => '') {
  const r = comparePictures(a, b);
  if (r.bytes) return r;
  const names = `${path.basename(a)} and ${path.basename(b)}`;
  const what = r.reason ? `${names}: ${r.reason}`
    : r.differ.length === 0 ? `${names}: other bytes, but every decoded frame is the same`
      : `${names}: ${r.differ.length} of ${r.frames} frames differ (${list(r.differ)}); worst frame ${r.worst}: block ${r.block.toFixed(1)} (limit ${MAX_BLOCK}), lowest PSNR ${r.psnr.toFixed(1)} dB (limit ${MIN_PSNR})`
        + (r.wrongTime.length ? `; frames that look like their neighbour: ${list(r.wrongTime)}` : '');
  const same = !r.reason && r.block <= MAX_BLOCK && r.psnr >= MIN_PSNR && r.wrongTime.length === 0;
  if (!same || process.env.SEEK2MP4_TEST_SAME_BYTES === '1') assert.fail([message, what, details()].filter(Boolean).join('\n'));
  // Never silent: many of these at once mean that something made renders less repeatable.
  console.log(process.env.GITHUB_ACTIONS ? `::notice title=Other bytes for the same picture::${what}` : `same picture, other bytes: ${what}`);
  return r;
}
