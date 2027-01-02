'use strict';

// Portable CPU "soft addon": the same API that native-acc.cjs drives on native/seek2mp4_gpu.node,
// implemented in JavaScript over Electron's software offscreen bitmaps (BGRA, W x (H + 1)).
//
//   paint bitmap ─► 8 px marker at y = H ─► stale / rewind / accept (same protocol as the D3D11
//   engine and electron/acc.html) ─► Uint16 RGB subframe sum ─► dithered BT.709 TV-range YUV420p
//   ─► native-acc.cjs YUV ring ─► ffmpeg stdin
//
// The colour pipeline follows electron/acc.html (WebGL2 fallback): integer subframe sums, rounding
// (sum + (sub >> 1)) / sub, a static {-1, 0, +1} PCG3D dither (seed 1701), BT.709 TV-range luma and
// 2x2 box-averaged chroma, in Q16 integer math. Output is identical across runs and worker counts;
// it can differ from the D3D11 path by 1 level where a float product lands on a rounding tie.

const MK = 8;
const MAX_PENDING_YUV = 10;
const STRIP_ROWS = 64; // even

// PCG3D hash (Jarzynski & Olano, JCGT 2020), 32-bit unsigned arithmetic, as in the shaders.
function pcg3d(x, y, z) {
  x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
  y = (Math.imul(y, 1664525) + 1013904223) >>> 0;
  z = (Math.imul(z, 1664525) + 1013904223) >>> 0;
  x = (x + Math.imul(y, z)) >>> 0;
  y = (y + Math.imul(z, x)) >>> 0;
  z = (z + Math.imul(x, y)) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  y = (y ^ (y >>> 16)) >>> 0;
  z = (z ^ (z >>> 16)) >>> 0;
  x = (x + Math.imul(y, z)) >>> 0;
  y = (y + Math.imul(z, x)) >>> 0;
  z = (z + Math.imul(x, y)) >>> 0;
  return [x, y, z];
}

// Per-pixel dither in {-1, 0, +1} for R, G, B, depending only on (x, y, seed): computed once.
function buildDitherTable(W, H, seed) {
  const t = new Int8Array(W * H * 3);
  const s = seed >>> 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = pcg3d(x, y, s);
      const o = (y * W + x) * 3;
      t[o] = (v[0] % 3) - 1;
      t[o + 1] = (v[1] % 3) - 1;
      t[o + 2] = (v[2] % 3) - 1;
    }
  }
  return t;
}

function decodeMarker(bmp, rowOff, stats) {
  const b0 = bmp[rowOff], g0 = bmp[rowOff + 1], r0 = bmp[rowOff + 2];
  for (let i = 1; i < MK; i++) {
    const o = rowOff + i * 4;
    if (bmp[o] !== b0 || bmp[o + 1] !== g0 || bmp[o + 2] !== r0) {
      stats.markerDisagreements++;
      return -1;
    }
  }
  return r0 | (g0 << 8) | (b0 << 16);
}

// BT.709 TV-range matrix in Q16 fixed point (rounded so grey keeps U = V = 128 exactly):
//   Y = 16 + 0.182586 R + 0.614231 G + 0.062007 B
//   U = 128 - 0.100644 R - 0.338572 G + 0.439216 B   (2x2 box average)
//   V = 128 + 0.439216 R - 0.398942 G - 0.040274 B
// Integer math keeps the hot loop free of float rounding calls (~23 ms -> a few ms per 1080x1920
// frame in V8) and is bit-exact on every machine, so output stays identical across worker counts.
const KYR = 11966, KYG = 40254, KYB = 4064;          // sum 56284 = 0.858824 * 65536
const KUR = -6596, KUG = -22189, KUB = 28785;        // sum 0
const KVR = 28784, KVG = -26145, KVB = -2639;        // sum 0
const Y_OFF = (16 << 16) + (1 << 15);
const C_OFF = (128 << 18) + (1 << 17);               // chroma sums 4 pixels: Q16 * 4 = Q18

/**
 * Packs one frame into planar YUV420p (Y, then U, then V) in `out`.
 * src: BGRA bitmap (sub === 1) or a Uint16 interleaved RGB sum (sub > 1, rounded through `div`).
 */
function packYuv420(out, W, H, dither, src, isSum, div) {
  if (isSum) packFromSum(out, W, H, dither, src, div);
  else packFromBgra(out, W, H, dither, src);
}

function packFromBgra(out, W, H, dt, src) {
  const halfW = W >> 1;
  const uBase = W * H;
  const vBase = uBase + halfW * (H >> 1);
  let ci = 0;
  for (let y = 0; y < H; y += 2) {
    const row0 = y * W, row1 = row0 + W;
    for (let x = 0; x < W; x += 2) {
      const p0 = row0 + x, p1 = p0 + 1, p2 = row1 + x, p3 = p2 + 1;
      let o = p0 << 2, d = p0 * 3;
      let r0 = src[o + 2] + dt[d], g0 = src[o + 1] + dt[d + 1], b0 = src[o] + dt[d + 2];
      o = p1 << 2; d = p1 * 3;
      let r1 = src[o + 2] + dt[d], g1 = src[o + 1] + dt[d + 1], b1 = src[o] + dt[d + 2];
      o = p2 << 2; d = p2 * 3;
      let r2 = src[o + 2] + dt[d], g2 = src[o + 1] + dt[d + 1], b2 = src[o] + dt[d + 2];
      o = p3 << 2; d = p3 * 3;
      let r3 = src[o + 2] + dt[d], g3 = src[o + 1] + dt[d + 1], b3 = src[o] + dt[d + 2];
      r0 = r0 < 0 ? 0 : (r0 > 255 ? 255 : r0); g0 = g0 < 0 ? 0 : (g0 > 255 ? 255 : g0); b0 = b0 < 0 ? 0 : (b0 > 255 ? 255 : b0);
      r1 = r1 < 0 ? 0 : (r1 > 255 ? 255 : r1); g1 = g1 < 0 ? 0 : (g1 > 255 ? 255 : g1); b1 = b1 < 0 ? 0 : (b1 > 255 ? 255 : b1);
      r2 = r2 < 0 ? 0 : (r2 > 255 ? 255 : r2); g2 = g2 < 0 ? 0 : (g2 > 255 ? 255 : g2); b2 = b2 < 0 ? 0 : (b2 > 255 ? 255 : b2);
      r3 = r3 < 0 ? 0 : (r3 > 255 ? 255 : r3); g3 = g3 < 0 ? 0 : (g3 > 255 ? 255 : g3); b3 = b3 < 0 ? 0 : (b3 > 255 ? 255 : b3);
      out[p0] = (KYR * r0 + KYG * g0 + KYB * b0 + Y_OFF) >> 16;
      out[p1] = (KYR * r1 + KYG * g1 + KYB * b1 + Y_OFF) >> 16;
      out[p2] = (KYR * r2 + KYG * g2 + KYB * b2 + Y_OFF) >> 16;
      out[p3] = (KYR * r3 + KYG * g3 + KYB * b3 + Y_OFF) >> 16;
      const R = r0 + r1 + r2 + r3, G = g0 + g1 + g2 + g3, B = b0 + b1 + b2 + b3;
      out[uBase + ci] = (KUR * R + KUG * G + KUB * B + C_OFF) >> 18;
      out[vBase + ci] = (KVR * R + KVG * G + KVB * B + C_OFF) >> 18;
      ci++;
    }
  }
}

function packFromSum(out, W, H, dt, src, div) {
  const halfW = W >> 1;
  const uBase = W * H;
  const vBase = uBase + halfW * (H >> 1);
  let ci = 0;
  for (let y = 0; y < H; y += 2) {
    const row0 = y * W, row1 = row0 + W;
    for (let x = 0; x < W; x += 2) {
      const p0 = row0 + x, p1 = p0 + 1, p2 = row1 + x, p3 = p2 + 1;
      let d = p0 * 3;
      let r0 = div[src[d]] + dt[d], g0 = div[src[d + 1]] + dt[d + 1], b0 = div[src[d + 2]] + dt[d + 2];
      d = p1 * 3;
      let r1 = div[src[d]] + dt[d], g1 = div[src[d + 1]] + dt[d + 1], b1 = div[src[d + 2]] + dt[d + 2];
      d = p2 * 3;
      let r2 = div[src[d]] + dt[d], g2 = div[src[d + 1]] + dt[d + 1], b2 = div[src[d + 2]] + dt[d + 2];
      d = p3 * 3;
      let r3 = div[src[d]] + dt[d], g3 = div[src[d + 1]] + dt[d + 1], b3 = div[src[d + 2]] + dt[d + 2];
      r0 = r0 < 0 ? 0 : (r0 > 255 ? 255 : r0); g0 = g0 < 0 ? 0 : (g0 > 255 ? 255 : g0); b0 = b0 < 0 ? 0 : (b0 > 255 ? 255 : b0);
      r1 = r1 < 0 ? 0 : (r1 > 255 ? 255 : r1); g1 = g1 < 0 ? 0 : (g1 > 255 ? 255 : g1); b1 = b1 < 0 ? 0 : (b1 > 255 ? 255 : b1);
      r2 = r2 < 0 ? 0 : (r2 > 255 ? 255 : r2); g2 = g2 < 0 ? 0 : (g2 > 255 ? 255 : g2); b2 = b2 < 0 ? 0 : (b2 > 255 ? 255 : b2);
      r3 = r3 < 0 ? 0 : (r3 > 255 ? 255 : r3); g3 = g3 < 0 ? 0 : (g3 > 255 ? 255 : g3); b3 = b3 < 0 ? 0 : (b3 > 255 ? 255 : b3);
      out[p0] = (KYR * r0 + KYG * g0 + KYB * b0 + Y_OFF) >> 16;
      out[p1] = (KYR * r1 + KYG * g1 + KYB * b1 + Y_OFF) >> 16;
      out[p2] = (KYR * r2 + KYG * g2 + KYB * b2 + Y_OFF) >> 16;
      out[p3] = (KYR * r3 + KYG * g3 + KYB * b3 + Y_OFF) >> 16;
      const R = r0 + r1 + r2 + r3, G = g0 + g1 + g2 + g3, B = b0 + b1 + b2 + b3;
      out[uBase + ci] = (KUR * R + KUG * G + KUB * B + C_OFF) >> 18;
      out[vBase + ci] = (KVR * R + KVG * G + KVB * B + C_OFF) >> 18;
      ci++;
    }
  }
}

function accumulate(sum, bmp, nPix, first) {
  if (first) {
    for (let i = 0, o = 0, d = 0; i < nPix; i++, o += 4, d += 3) {
      sum[d] = bmp[o + 2]; sum[d + 1] = bmp[o + 1]; sum[d + 2] = bmp[o];
    }
  } else {
    for (let i = 0, o = 0, d = 0; i < nPix; i++, o += 4, d += 3) {
      sum[d] += bmp[o + 2]; sum[d + 1] += bmp[o + 1]; sum[d + 2] += bmp[o];
    }
  }
}

const CPU_RENDERER_LABEL = 'CPU (Chromium software compositor, SwiftShader WebGL)';
const CPU_NVIDIA_WEBGL_LABEL = 'CPU (Chromium software compositor, NVIDIA WebGL)';
const CPU_MESA_WEBGL_LABEL = 'CPU (Chromium software compositor, Mesa WebGL)';
const CPU_METAL_WEBGL_LABEL = 'CPU (Chromium software compositor, Metal WebGL)';
const cpuWebglOnGpu = () => {
  const v = process.env.SEEK2MP4_CPU_WEBGL_ON_GPU;
  return v === '1' || v === 'nvidia' || v === 'mesa' || v === 'metal';
};
const cpuGpuWebglLabel = () => {
  const v = process.env.SEEK2MP4_CPU_WEBGL_ON_GPU;
  if (v === 'metal') return CPU_METAL_WEBGL_LABEL;
  if (v === 'mesa') return CPU_MESA_WEBGL_LABEL;
  return CPU_NVIDIA_WEBGL_LABEL;
};
const currentCpuRendererLabel = () => (cpuWebglOnGpu() ? cpuGpuWebglLabel() : CPU_RENDERER_LABEL);

// ---- Kernels --------------------------------------------------------------------------------------
// Both kernels expose: packBgra(bmp) -> YUV Buffer, accumulate(bmp, first), packSum() -> YUV Buffer.
// packShared(frame) and accumulateShared(frame, first) do the same for a frame in shared memory
// (shm-frames.cjs) and are done with it when they return.
// The returned Buffer is only valid until the next pack call (callers copy it out right away).

function createJsKernels(W, H, sub, ditherSeed) {
  const dither = buildDitherTable(W, H, ditherSeed);
  const div = new Uint8Array(255 * sub + 1);
  for (let v = 0; v < div.length; v++) div[v] = Math.floor((v + (sub >> 1)) / sub);
  const sum = sub > 1 ? new Uint16Array(W * H * 3) : null;
  const out = Buffer.allocUnsafe(W * H + 2 * (W >> 1) * (H >> 1));
  let loaded = null;
  const load = (frame) => {
    if (!loaded) loaded = Buffer.allocUnsafe(W * H * 4);
    frame.readInto(loaded, 0, loaded.length, 0);
    return loaded;
  };
  return {
    kind: 'js',
    lastOut: out,
    packShared: (frame) => { packFromBgra(out, W, H, dither, load(frame)); return out; },
    accumulateShared: (frame, first) => accumulate(sum, load(frame), W * H, first),
    packBgra: (bmp) => { packFromBgra(out, W, H, dither, bmp); return out; },
    accumulate: (bmp, first) => accumulate(sum, bmp, W * H, first),
    packSum: () => { packFromSum(out, W, H, dither, sum, div); return out; }
  };
}

let wasmModule;
function loadWasmModule() {
  if (wasmModule !== undefined) return wasmModule;
  wasmModule = null;
  if (process.env.SEEK2MP4_CPU_WASM === '0') return null;
  try {
    const bytes = require('node:fs').readFileSync(require('node:path').join(__dirname, 'cpu-pack.wasm'));
    wasmModule = new WebAssembly.Module(bytes);
  } catch {
    wasmModule = null;
  }
  return wasmModule;
}

// (v * mul) >> 18 === floor(v / sub) for every v the kernel can see; else the JS kernels are used.
function exactDivMul(sub) {
  const mul = Math.ceil((1 << 18) / sub);
  const vmax = 255 * sub + (sub >> 1);
  for (let v = 0; v <= vmax; v++) {
    if (Math.floor((v * mul) / (1 << 18)) !== Math.floor(v / sub)) return 0;
  }
  return mul;
}

function createWasmKernels(W, H, sub, ditherSeed, interleavedDither) {
  const mod = loadWasmModule();
  if (!mod) return null;
  const mul = sub > 1 ? exactDivMul(sub) : 1;
  if (!mul) return null;
  const n = W * H;
  const yuvBytes = n + 2 * (W >> 1) * (H >> 1);
  const align = (v) => (v + 15) & ~15;
  // Layout after the module's stack (__heap_base): dither R/G/B planes, bitmap, YUV out, sum planes.
  const probe = new WebAssembly.Memory({ initial: 2 });
  const inst0 = new WebAssembly.Instance(mod, { env: { memory: probe } });
  const heapBase = align(inst0.exports.__heap_base.value);
  const pDR = heapBase, pDG = align(pDR + n), pDB = align(pDG + n);
  const pSrc = align(pDB + n);
  const pOut = align(pSrc + W * (H + 1) * 4);
  const pSR = align(pOut + yuvBytes), pSG = align(pSR + 2 * n), pSB = align(pSG + 2 * n);
  const end = sub > 1 ? align(pSB + 2 * n) : pSR;
  const memory = new WebAssembly.Memory({ initial: Math.ceil(end / 65536) + 1 });
  const ex = new WebAssembly.Instance(mod, { env: { memory } }).exports;
  const u8 = new Uint8Array(memory.buffer);
  const dt = interleavedDither || buildDitherTable(W, H, ditherSeed);
  const dR = new Int8Array(memory.buffer, pDR, n), dG = new Int8Array(memory.buffer, pDG, n), dB = new Int8Array(memory.buffer, pDB, n);
  for (let i = 0, d = 0; i < n; i++, d += 3) { dR[i] = dt[d]; dG[i] = dt[d + 1]; dB[i] = dt[d + 2]; }
  const out = Buffer.from(memory.buffer, pOut, yuvBytes);
  const bmpBytes = W * H * 4;
  // A shared frame goes through a small strip that stays in the L2 cache, instead of being copied
  // to memory whole and read back: 3.5 -> 2.3 ms per packed 1080x1920 frame, 2.4 -> 1.6 ms per
  // accumulated subframe.
  const eachStrip = (frame, fn) => {
    for (let y = 0; y < H; y += STRIP_ROWS) {
      const y1 = Math.min(H, y + STRIP_ROWS);
      frame.readInto(u8, pSrc, (y1 - y) * W * 4, y * W * 4);
      fn(y, y1);
    }
  };
  const packStrip = (y, y1) => ex.pack_bgra(pOut, pSrc, pDR, pDG, pDB, W, H, y, y1);
  return {
    kind: 'wasm-simd',
    lastOut: out,
    // The planes themselves, for the NEON kernels of macOS GPU capture (mac-surface.cjs).
    ditherPlanes: { buf: Buffer.from(memory.buffer, pDR, pDB - pDR + n), stride: pDG - pDR },
    sumPlanes: sub > 1 ? { buf: Buffer.from(memory.buffer, pSR, pSB - pSR + 2 * n), stride: pSG - pSR } : null,
    packShared: (frame) => { eachStrip(frame, packStrip); return out; },
    accumulateShared: (frame, first) => eachStrip(frame, (y, y1) => {
      const o = y * W;
      ex.accumulate(pSR + 2 * o, pSG + 2 * o, pSB + 2 * o, pSrc, (y1 - y) * W, first ? 1 : 0);
    }),
    packBgra: (bmp) => {
      u8.set(bmp.subarray(0, bmpBytes), pSrc);
      packStrip(0, H);
      return out;
    },
    accumulate: (bmp, first) => {
      u8.set(bmp.subarray(0, bmpBytes), pSrc);
      ex.accumulate(pSR, pSG, pSB, pSrc, n, first ? 1 : 0);
    },
    packSum: () => {
      ex.pack_sum(pOut, pSR, pSG, pSB, pDR, pDG, pDB, sub >> 1, mul, W, H);
      return out;
    }
  };
}

// Runs both kernels on a small odd-width frame (SIMD body + scalar tail) and compares the bytes.
let wasmVerified;
function wasmMatchesReference() {
  if (wasmVerified !== undefined) return wasmVerified;
  wasmVerified = false;
  try {
    const W = 50, H = 6, sub = 3;
    const bmps = [0, 1, 2].map((k) => {
      const b = Buffer.alloc(W * (H + 1) * 4);
      for (let i = 0; i < b.length; i++) b[i] = (Math.imul(i + 977 * k, 2654435761) >>> 24) & 255;
      for (let i = 0; i < 64; i++) { b[i * 4] = 0; b[i * 4 + 1] = 255; b[i * 4 + 2] = k ? 255 : 0; }
      return b;
    });
    const js = createJsKernels(W, H, 1, 1701), wa = createWasmKernels(W, H, 1, 1701);
    if (!wa || !Buffer.from(wa.packBgra(bmps[0])).equals(Buffer.from(js.packBgra(bmps[0])))) return false;
    const js3 = createJsKernels(W, H, sub, 1701), wa3 = createWasmKernels(W, H, sub, 1701);
    if (!wa3) return false;
    bmps.forEach((b, k) => { js3.accumulate(b, k === 0); wa3.accumulate(b, k === 0); });
    wasmVerified = Buffer.from(wa3.packSum()).equals(Buffer.from(js3.packSum()));
  } catch {
    wasmVerified = false;
  }
  return wasmVerified;
}

// The colour of a fully transparent pixel is never seen, but VP9 stores one colour for 2x2 pixels, and
// editors that scale the video mix neighbours. Black there gives shapes a dark edge, so transparent
// pixels within BLEED of a shape take the colour of the nearest one in their row, else in their column.
const BLEED = 8;
function createColorBleed(W, H) {
  const dist = new Uint8Array(W * H);
  const kind = new Uint8Array(H); // per row: 0 all transparent, 1 mixed, 2 no transparent pixel
  return (out32, out) => {
    for (let y = 0; y < H; y++) {
      const o = y * W;
      let clear = 0;
      for (let i = o; i < o + W; i++) if (out[i * 4 + 3] === 0) clear++;
      kind[y] = clear === W ? 0 : clear === 0 ? 2 : 1;
      if (kind[y] === 2) continue;
      dist.fill(0, o, o + W);
      if (kind[y] === 0) continue;
      let d = BLEED + 1;
      let c = 0;
      for (let i = o; i < o + W; i++) {
        if (out[i * 4 + 3] !== 0) { d = 0; c = out32[i] & 0xffffff; }
        else if (++d <= BLEED) { out32[i] = c; dist[i] = d; }
      }
      d = BLEED + 1;
      for (let i = o + W - 1; i >= o; i--) {
        if (out[i * 4 + 3] !== 0) { d = 0; c = out32[i] & 0xffffff; }
        else if (++d <= BLEED && (dist[i] === 0 || d < dist[i])) { out32[i] = c; dist[i] = d; }
      }
    }
    // Columns: rows above and below a shape. A row's own colours win.
    const spread = (y, step) => {
      const o = y * W;
      for (let n = 1; n <= BLEED; n++) {
        const t = y + step * n;
        if (t < 0 || t >= H || kind[t] === 2) return;
        const to = t * W;
        let filled = false;
        for (let x = 0; x < W; x++) {
          if ((out[(o + x) * 4 + 3] !== 0 || (dist[o + x] > 0 && dist[o + x] <= BLEED))
            && out[(to + x) * 4 + 3] === 0 && (dist[to + x] === 0 || dist[to + x] > BLEED + n)) {
            out32[to + x] = out32[o + x] & 0xffffff;
            dist[to + x] = BLEED + n;
            filled = true;
          }
        }
        if (!filled) return;
      }
    };
    for (let y = 0; y < H; y++) {
      if (kind[y] === 0) continue;
      spread(y, 1);
      spread(y, -1);
    }
  };
}

function createAlphaKernels(W, H, sub) {
  const bleed = createColorBleed(W, H);
  const nPix = W * H;
  const frameBytes = nPix * 4;
  const div = new Uint8Array(255 * sub + 1);
  for (let v = 0; v < div.length; v++) div[v] = Math.floor((v + (sub >> 1)) / sub);
  const sum = sub > 1 ? new Uint16Array(frameBytes) : null;
  const out = Buffer.allocUnsafe(frameBytes);

  const out32 = new Uint32Array(out.buffer, out.byteOffset, nPix);

  const packBgra = (bmp) => {
    const aligned = (bmp.byteOffset & 3) === 0;
    const src32 = aligned ? new Uint32Array(bmp.buffer, bmp.byteOffset, nPix) : null;
    for (let i = 0, o = 0; i < nPix; i++, o += 4) {
      const a = bmp[o + 3];
      if (a === 0) {
        out32[i] = 0;
      } else if (a === 255) {
        if (src32) {
          out32[i] = src32[i];
        } else {
          out[o] = bmp[o]; out[o + 1] = bmp[o + 1]; out[o + 2] = bmp[o + 2]; out[o + 3] = 255;
        }
      } else {
        const half = a >> 1;
        const b = ((bmp[o] * 255 + half) / a) | 0;
        const g = ((bmp[o + 1] * 255 + half) / a) | 0;
        const r = ((bmp[o + 2] * 255 + half) / a) | 0;
        out[o] = b > 255 ? 255 : b;
        out[o + 1] = g > 255 ? 255 : g;
        out[o + 2] = r > 255 ? 255 : r;
        out[o + 3] = a;
      }
    }
    bleed(out32, out);
    return out;
  };

  const accumulateAlpha = (bmp, first) => {
    if (first) {
      for (let o = 0; o < frameBytes; o++) sum[o] = bmp[o];
    } else {
      for (let o = 0; o < frameBytes; o++) sum[o] += bmp[o];
    }
  };

  const packSum = () => {
    for (let o = 0; o < frameBytes; o += 4) {
      const sumA = sum[o + 3];
      const avgA = div[sumA];
      if (avgA === 0 || sumA === 0) {
        out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 0;
      } else if (avgA === 255) {
        out[o] = div[sum[o]];
        out[o + 1] = div[sum[o + 1]];
        out[o + 2] = div[sum[o + 2]];
        out[o + 3] = 255;
      } else {
        const halfA = sumA >> 1;
        const b = ((sum[o] * 255 + halfA) / sumA) | 0;
        const g = ((sum[o + 1] * 255 + halfA) / sumA) | 0;
        const r = ((sum[o + 2] * 255 + halfA) / sumA) | 0;
        out[o] = b > 255 ? 255 : b;
        out[o + 1] = g > 255 ? 255 : g;
        out[o + 2] = r > 255 ? 255 : r;
        out[o + 3] = avgA;
      }
    }
    bleed(out32, out);
    return out;
  };

  let loaded = null;
  const load = (frame) => {
    if (!loaded) loaded = Buffer.allocUnsafe(frameBytes);
    frame.readInto(loaded, 0, frameBytes, 0);
    return loaded;
  };

  return {
    kind: 'alpha-bgra',
    lastOut: out,
    packShared: (frame) => packBgra(load(frame)),
    accumulateShared: (frame, first) => accumulateAlpha(load(frame), first),
    packBgra,
    accumulate: accumulateAlpha,
    packSum
  };
}

function createKernels(W, H, sub, ditherSeed, transparent = false) {
  if (transparent) return createAlphaKernels(W, H, sub);
  if (wasmMatchesReference()) {
    const k = createWasmKernels(W, H, sub, ditherSeed);
    if (k) return k;
  }
  return createJsKernels(W, H, sub, ditherSeed);
}

// ---- Engine (the addon API that native-acc.cjs calls) --------------------------------------------

function createCpuAddon() {
  const engines = new Map();
  let nextId = 1;

  const init = (W, H, sub, ditherSeed, _wantDirectNvenc, _fps, _qp, atlasCols, atlasRows, nvof, _shutter, _preset, _wantMf, transparent) => {
    if ((atlasCols || 1) !== 1 || (atlasRows || 1) !== 1) {
      return { ok: false, error: '--atlas needs the Windows GPU backend' };
    }
    if (nvof) return { ok: false, error: '--nvof needs an NVIDIA GPU on the Windows backend' };
    if (W % 2 !== 0 || H % 2 !== 0) return { ok: false, error: 'width and height must be even' };
    const s = Math.max(1, sub | 0);
    const alpha = Boolean(transparent);
    const id = nextId++;
    const yuvBytes = alpha ? (W * H * 4) : (W * H + 2 * (W >> 1) * (H >> 1));
    const kernels = createKernels(W, H, s, ditherSeed >>> 0, alpha);
    engines.set(id, {
      W, H, sub: s, kernels, yuvBytes,
      yuvPool: [],
      pending: [],
      hasLastFrame: false,
      sawReuse: false,
      pinnedBmp: null,
      copyBmp: null,
      copyBmpValid: false,
      lastPacked: null,
      lastPackedValid: false,
      totalFrames: 0, framesEncoded: 0, nextExpected: 1, subInFrame: 0, accumMask: 0,
      epoch: 0, rewinds: 0, maxRewinds: 200,
      stats: { rejectedStale: 0, markerDisagreements: 0, accumMs: 0, readMs: 0, reusedSubframes: 0 }
    });
    return {
      ok: true, id, yuvBytes,
      gpuRenderer: currentCpuRendererLabel() + ' [' + kernels.kind + ']',
      surfaceFrames: Boolean(kernels.ditherPlanes),
      nvencActive: false, nvofActive: false
    };
  };

  // Frames wait here until native-acc.cjs moves them into its ffmpeg write ring (usually right after
  // the paint). sub === 1 queues the bitmap itself and packs it straight into the ring buffer; a
  // finished subframe sum is packed at once (the sum planes are reused) and queued as YUV.
  const queueYuv = (e, packed) => {
    const buf = e.yuvPool.pop() || Buffer.allocUnsafe(e.yuvBytes);
    packed.copy(buf, 0, 0, e.yuvBytes);
    e.pending.push({ yuv: buf, bmp: null });
  };

  const releaseBmp = (bmp) => {
    if (!bmp) return;
    bmp.__held = false;
    if (bmp.__pool && !bmp.__pool.includes(bmp)) bmp.__pool.push(bmp);
  };

  const beginSegment = (id, totalFrames, initialEpoch) => {
    const e = engines.get(id);
    if (!e) return { ok: false, error: 'unknown engine' };
    while (e.pending.length > 0) {
      const item = e.pending.shift();
      if (item.yuv) e.yuvPool.push(item.yuv);
      if (item.bmp) releaseBmp(item.bmp);
      if (item.surface) item.surface.settle = null;
    }
    releaseBmp(e.pinnedBmp);
    e.pinnedBmp = null;
    e.copyBmpValid = false;
    e.sawReuse = false;
    e.totalFrames = Number(totalFrames) || 0;
    e.maxRewinds = Math.max(200, e.totalFrames * 4);
    e.framesEncoded = 0;
    e.nextExpected = 1;
    e.subInFrame = 0;
    e.accumMask = 0;
    e.epoch = (Number(initialEpoch) || 0) & 0xf;
    e.rewinds = 0;
    e.hasLastFrame = false;
    e.lastPacked = null;
    e.lastPackedValid = false;
    e.stats.rejectedStale = 0;
    e.stats.markerDisagreements = 0;
    e.stats.accumMs = 0;
    e.stats.readMs = 0;
    e.stats.reusedSubframes = 0;
    return { ok: true };
  };

  const ok = (e, id, emitted) => ({
    status: 'ok', id, epoch: e.epoch, emitted,
    done: e.framesEncoded >= e.totalFrames, frames: e.framesEncoded,
    pendingYuv: e.pending.length, holdTex: false
  });

  // A packed shared frame waits in the kernel's output for a free ring buffer. Copies it aside before
  // the kernel is used again.
  const settlePacked = (e) => {
    const item = e.pending.length > 0 ? e.pending[e.pending.length - 1] : null;
    if (!item || !item.sharedOut || !item.packed) return;
    e.pending.pop();
    queueYuv(e, item.packed);
  };

  const packSurface = (e, frame, out) => {
    const t0 = performance.now();
    frame.settle = null;
    if (!frame.pack(out, e.kernels.ditherPlanes)) throw new Error('seek2mp4: could not read the IOSurface');
    e.stats.readMs += performance.now() - t0;
  };

  // Packs a surface frame that is still queued, before the surface goes back to Chromium.
  const settleSurface = (e, item) => {
    const buf = e.yuvPool.pop() || Buffer.allocUnsafe(e.yuvBytes);
    packSurface(e, item.surface, buf);
    item.surface = null;
    item.yuv = buf;
  };

  // bmp: BGRA Buffer of W x (H + 1) from NativeImage.toBitmap(), or a shared frame from
  // shm-frames.cjs ({ marker, readInto(dst, off, len, pos), onRead(result) }): onRead runs as soon as
  // the pixels have been read, so the page can start its next frame. Or a surface frame from
  // mac-surface.cjs, which its own kernels convert straight from the IOSurface.
  const processTexture = (id, bmp) => {
    const e = engines.get(id);
    if (!e) return { status: 'ignore' };
    if (e.framesEncoded >= e.totalFrames) return { status: 'ignore' };
    const { W, H, sub } = e;
    const surface = Boolean(bmp && bmp.surface);
    const shared = !surface && Boolean(bmp && bmp.marker);
    const marked = shared || surface;
    if (!bmp || (!marked && bmp.length < W * (H + 1) * 4)) {
      e.stats.rejectedStale++;
      return { status: 'stale' };
    }
    const raw = marked ? decodeMarker(bmp.marker, 0, e.stats) : decodeMarker(bmp, H * W * 4, e.stats);
    if (raw < 0) { e.stats.rejectedStale++; return { status: 'stale' }; }
    const ep = (raw >>> 20) & 0xf;
    const fid = raw & 0xfffff;
    if (fid === 0 || ep !== e.epoch || fid < e.nextExpected) {
      e.stats.rejectedStale++;
      return { status: 'stale' };
    }
    if (fid > e.nextExpected) {
      e.rewinds++;
      if (e.rewinds > e.maxRewinds) return { status: 'fatal', error: 'seek2mp4 rewind limit exceeded' };
      e.epoch = (e.epoch + 1) & 0xf;
      e.nextExpected = e.framesEncoded * sub + 1;
      e.subInFrame = 0;
      e.accumMask = 0;
      e.hasLastFrame = false;
      releaseBmp(e.pinnedBmp);
      e.pinnedBmp = null;
      e.copyBmpValid = false;
      e.lastPacked = null;
      e.lastPackedValid = false;
      return { status: 'rewind', rewindId: e.nextExpected, epoch: e.epoch };
    }
    if (e.pending.length >= MAX_PENDING_YUV) return { status: 'need_drain' };

    if (shared) settlePacked(e);
    e.hasLastFrame = true;
    e.lastPackedValid = false;
    e.surfaceLast = surface;
    const t0 = performance.now();
    if (surface && sub === 1) {
      const item = { yuv: null, bmp: null, surface: bmp };
      bmp.settle = () => settleSurface(e, item);
      e.pending.push(item);
      e.nextExpected++;
      e.framesEncoded++;
      return ok(e, fid, true);
    }
    if (sub === 1) {
      const packed = shared ? e.kernels.packShared(bmp) : null;
      if (shared) e.stats.readMs += performance.now() - t0;
      if (!shared) bmp.__held = true; // a pooled (macOS GPU capture) bitmap goes back after packBgra
      e.pending.push({ yuv: null, bmp: shared ? null : bmp, packed, sharedOut: shared });
      e.nextExpected++;
      e.framesEncoded++;
      const res = ok(e, fid, true);
      if (shared) bmp.onRead(res);
      return res;
    }
    releaseBmp(e.pinnedBmp);
    e.pinnedBmp = null;
    e.copyBmpValid = false;
    if (surface) {
      if (e.sawReuse) {
        if (!e.copyBmp) e.copyBmp = Buffer.allocUnsafe(W * H * 4);
        if (!bmp.copyInto(e.copyBmp)) return { status: 'fatal', error: 'seek2mp4: could not read the IOSurface' };
        e.copyBmpValid = true;
        e.kernels.accumulate(e.copyBmp, e.subInFrame === 0);
      } else if (!bmp.accumulate(e.kernels.sumPlanes, e.subInFrame === 0)) {
        return { status: 'fatal', error: 'seek2mp4: could not read the IOSurface' };
      }
    } else if (shared) {
      if (e.sawReuse) {
        const frameBytes = W * H * 4;
        if (!e.copyBmp) e.copyBmp = Buffer.allocUnsafe(frameBytes);
        bmp.readInto(e.copyBmp, 0, frameBytes, 0);
        e.copyBmpValid = true;
        e.kernels.accumulate(e.copyBmp, e.subInFrame === 0);
      } else {
        e.kernels.accumulateShared(bmp, e.subInFrame === 0);
      }
    } else if (bmp.__pool) {
      e.pinnedBmp = bmp;
      bmp.__held = true;
      e.kernels.accumulate(bmp, e.subInFrame === 0);
    } else if (e.sawReuse) {
      const frameBytes = W * H * 4;
      if (!e.copyBmp) e.copyBmp = Buffer.allocUnsafe(frameBytes);
      bmp.copy(e.copyBmp, 0, 0, frameBytes);
      e.copyBmpValid = true;
      e.kernels.accumulate(e.copyBmp, e.subInFrame === 0);
    } else {
      e.kernels.accumulate(bmp, e.subInFrame === 0);
    }
    e.accumMask |= (1 << e.subInFrame);
    e.subInFrame++;
    e.nextExpected++;
    e.stats.accumMs += performance.now() - t0;
    if (shared) {
      const last = e.subInFrame === sub;
      const frames = e.framesEncoded + (last ? 1 : 0);
      bmp.onRead({ ...ok(e, fid, last), frames, done: frames >= e.totalFrames });
    }
    let emitted = false;
    if (e.subInFrame === sub) {
      const want = sub >= 31 ? 0x7fffffff : ((1 << sub) - 1);
      if (e.accumMask !== want) return { status: 'fatal', error: 'subframe accumulation mask mismatch' };
      const t1 = performance.now();
      queueYuv(e, e.kernels.packSum());
      e.stats.readMs += performance.now() - t1;
      e.subInFrame = 0;
      e.accumMask = 0;
      e.framesEncoded++;
      emitted = true;
    }
    return ok(e, fid, emitted);
  };

  const repeatFrame = (id, fid, ep) => {
    const e = engines.get(id);
    if (!e) return { status: 'ignore' };
    if (e.framesEncoded >= e.totalFrames) return { status: 'ignore' };
    if (!e.hasLastFrame || (ep & 0xf) !== e.epoch || fid !== e.nextExpected) {
      return { status: 'need_paint' };
    }
    if (e.pending.length >= MAX_PENDING_YUV) return { status: 'need_drain' };

    const { sub } = e;
    if (sub === 1) {
      if (e.surfaceLast && !e.lastPackedValid) return { status: 'need_paint' };
      e.stats.reusedSubframes++;
      if (!e.lastPackedValid) {
        e.lastPacked = Buffer.allocUnsafe(e.yuvBytes);
        const tail = e.pending.length > 0 ? e.pending[e.pending.length - 1] : null;
        if (tail && tail.bmp) {
          const t0 = performance.now();
          e.kernels.packBgra(tail.bmp).copy(e.lastPacked, 0, 0, e.yuvBytes);
          e.stats.readMs += performance.now() - t0;
          releaseBmp(tail.bmp);
          tail.packed = e.lastPacked;
          tail.bmp = null;
          tail.sharedOut = false;
        } else {
          // Already packed into kernels.lastOut by packShared() or readYuvFrame().
          e.kernels.lastOut.copy(e.lastPacked, 0, 0, e.yuvBytes);
        }
        e.lastPackedValid = true;
      }
      e.pending.push({ yuv: null, bmp: null, packed: e.lastPacked, sharedOut: false });
      e.nextExpected++;
      e.framesEncoded++;
      return ok(e, fid, true);
    }
    const srcBmp = e.pinnedBmp || (e.copyBmpValid ? e.copyBmp : null);
    if (!srcBmp) {
      e.sawReuse = true;
      return { status: 'need_paint' };
    }
    e.stats.reusedSubframes++;
    const t0 = performance.now();
    e.kernels.accumulate(srcBmp, e.subInFrame === 0);
    e.accumMask |= (1 << e.subInFrame);
    e.subInFrame++;
    e.nextExpected++;
    e.stats.accumMs += performance.now() - t0;
    let emitted = false;
    if (e.subInFrame === sub) {
      const want = sub >= 31 ? 0x7fffffff : ((1 << sub) - 1);
      if (e.accumMask !== want) return { status: 'fatal', error: 'subframe accumulation mask mismatch' };
      const t1 = performance.now();
      queueYuv(e, e.kernels.packSum());
      e.stats.readMs += performance.now() - t1;
      e.subInFrame = 0;
      e.accumMask = 0;
      e.framesEncoded++;
      emitted = true;
    }
    return ok(e, fid, emitted);
  };

  const readYuvFrame = (id, buf) => {
    const e = engines.get(id);
    if (!e || e.pending.length === 0) return false;
    const item = e.pending.shift();
    if (item.packed) {
      item.packed.copy(buf, 0, 0, e.yuvBytes);
    } else if (item.surface) {
      packSurface(e, item.surface, buf);
    } else if (item.bmp) {
      const t0 = performance.now();
      e.kernels.packBgra(item.bmp).copy(buf, 0, 0, e.yuvBytes);
      e.stats.readMs += performance.now() - t0;
      releaseBmp(item.bmp);
    } else {
      item.yuv.copy(buf, 0, 0, e.yuvBytes);
      if (e.yuvPool.length < MAX_PENDING_YUV) e.yuvPool.push(item.yuv);
    }
    return true;
  };

  const getStats = (id) => {
    const e = engines.get(id);
    if (!e) return { frames: 0, subframes: 0, rejectedStale: 0, rewinds: 0, markerDisagreements: 0, accumMs: 0, readMs: 0, reusedSubframes: 0, finalEpoch: 0, pendingYuv: 0, gpuRenderer: CPU_RENDERER_LABEL };
    return {
      frames: e.framesEncoded,
      subframes: e.framesEncoded * e.sub,
      rejectedStale: e.stats.rejectedStale,
      rewinds: e.rewinds,
      markerDisagreements: e.stats.markerDisagreements,
      accumMs: e.stats.accumMs,
      readMs: e.stats.readMs,
      reusedSubframes: e.stats.reusedSubframes,
      finalEpoch: e.epoch,
      pendingYuv: e.pending.length,
      gpuRenderer: currentCpuRendererLabel() + ' [' + e.kernels.kind + ']'
    };
  };

  return {
    init,
    beginSegment,
    processTexture,
    repeatFrame,
    readYuvFrame,
    pollTexReleases: () => 0,
    getStats,
    destroy: (id) => {
      const e = engines.get(id);
      if (e) {
        while (e.pending.length > 0) {
          const item = e.pending.shift();
          if (item.bmp) releaseBmp(item.bmp);
          if (item.surface) item.surface.settle = null;
        }
        releaseBmp(e.pinnedBmp);
        e.pinnedBmp = null;
        engines.delete(id);
      }
    }
  };
}

module.exports = {
  createCpuAddon,
  createAlphaKernels,
  createJsKernels,
  createWasmKernels,
  wasmMatchesReference,
  packYuv420,
  buildDitherTable,
  pcg3d,
  CPU_RENDERER_LABEL
};
