// changed-rows.mjs <frames.yuv> <width> <height>: colour conversion with seek2mp4's own WASM kernel,
// the whole frame against only the row pairs that differ from the frame before. The output must be the
// same bytes. Get frames.yuv with SKIPENC_RAW (README.md). Linux: it writes the frames to /dev/shm.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const [file, w, h] = process.argv.slice(2);
const W = Number(w), H = Number(h), n = W * H, FRAMES = 24, STRIP = 64, row = W * 4, frameBytes = n * 4;
const bgra = `/dev/shm/skipenc-${process.pid}.bgra`;
execFileSync(process.env.REAL_FFMPEG || '/usr/bin/ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p',
  '-s', `${W}x${H}`, '-i', file, '-frames:v', String(FRAMES), '-pix_fmt', 'bgra', '-f', 'rawvideo', bgra]);
const fd = fs.openSync(bgra, 'r');
fs.unlinkSync(bgra);
const mod = new WebAssembly.Module(fs.readFileSync(new URL('../../../electron/cpu-pack.wasm', import.meta.url)));

function kernel() {
  const align = (v) => (v + 15) & ~15;
  const instance = (memory) => new WebAssembly.Instance(mod, { env: { memory } }).exports;
  const base = align(instance(new WebAssembly.Memory({ initial: 2 })).__heap_base.value);
  const dR = base, dG = align(dR + n), dB = align(dG + n), src = align(dB + n), out = align(src + row * STRIP);
  const memory = new WebAssembly.Memory({ initial: Math.ceil((out + n * 1.5) / 65536) + 1 });
  const dither = new Int8Array(memory.buffer, dR, src - dR);
  let s = 1;
  for (let i = 0; i < dither.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; dither[i] = (s >> 16) % 2; }
  const ex = instance(memory);
  return {
    u8: new Uint8Array(memory.buffer), src,
    strip: Buffer.from(memory.buffer, src, row * STRIP), out: Buffer.from(memory.buffer, out, n * 1.5),
    pack: (from, y0, y1) => ex.pack_bgra(out, src + from, dR, dG, dB, W, H, y0, y1),
  };
}

const whole = kernel(), changed = kernel(), before = Buffer.alloc(frameBytes);
let rows = 0;
const readStrip = (k, f, y, y1) => fs.readSync(fd, k.u8, k.src, (y1 - y) * row, f * frameBytes + y * row);
function packWhole(f) {
  for (let y = 0; y < H; y += STRIP) {
    const y1 = Math.min(H, y + STRIP);
    readStrip(whole, f, y, y1);
    whole.pack(0, y, y1);
  }
}
function packChanged(f) {
  for (let y = 0; y < H; y += STRIP) {
    const y1 = Math.min(H, y + STRIP);
    readStrip(changed, f, y, y1);
    const differs = (a, b) => f === 0 || changed.strip.compare(before, a * row, b * row, (a - y) * row, (b - y) * row) !== 0;
    if (!differs(y, y1)) continue;
    for (let a = y; a < y1; a += 2) {
      if (!differs(a, a + 2)) continue;
      let b = a + 2;
      while (b < y1 && differs(b, b + 2)) b += 2;
      changed.pack((a - y) * row, a, b);
      changed.strip.copy(before, a * row, (a - y) * row, (b - y) * row);
      rows += b - a;
      a = b - 2;
    }
  }
}

let same = true;
for (let f = 0; f < FRAMES; f++) { packWhole(f); packChanged(f); same &&= whole.out.equals(changed.out); }
const ms = new Map([[packWhole, []], [packChanged, []]]);
for (let r = 0; r < 7; r++) {
  for (const pack of r % 2 ? [packChanged, packWhole] : [packWhole, packChanged]) {
    pack(0);
    rows = 0;
    const t = performance.now();
    for (let f = 1; f < FRAMES; f++) pack(f);
    ms.get(pack).push((performance.now() - t) / (FRAMES - 1));
    if (pack === packChanged) ms.rows = rows;
  }
}
const median = (x) => x.sort((a, b) => a - b)[x.length >> 1].toFixed(2);
console.log(`whole frame ${median(ms.get(packWhole))} ms, changed rows only ${median(ms.get(packChanged))} ms per frame, `
  + `${((100 * ms.rows) / (FRAMES - 1) / H).toFixed(0)}% of the rows packed, same bytes: ${same}`);
