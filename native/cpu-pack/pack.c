// seek2mp4 CPU backend kernels, compiled to WebAssembly SIMD by scripts/build-cpu-wasm.mjs into
// electron/cpu-pack.wasm (committed, so installs need no toolchain).
//
// Output is bit-exact with the JavaScript reference in electron/cpu-acc.cjs (packFromBgra /
// packFromSum): Q16 BT.709 TV-range matrix, static {-1, 0, +1} dither, 2x2 box chroma, subframe
// rounding (sum + (sub >> 1)) / sub. Internal layouts differ from the reference to suit SIMD:
//   dither: three planes (R, G, B), W * H int8 each
//   sum:    three planes (R, G, B), W * H uint16 each
// Every function handles widths that are not a multiple of 16 with a scalar tail.
#include <stddef.h>
#include <stdint.h>
#include <wasm_simd128.h>

#define KYR 11966
#define KYG 40254
#define KYB 4064
#define KUR (-6596)
#define KUG (-22189)
#define KUB 28785
#define KVR 28784
#define KVG (-26145)
#define KVB (-2639)
#define Y_OFF ((16 << 16) + (1 << 15))
#define C_OFF ((128 << 18) + (1 << 17))

static inline int clamp255(int v) { return v < 0 ? 0 : (v > 255 ? 255 : v); }

// ---- SIMD helpers -------------------------------------------------------------------------------

// 16 BGRA pixels -> 16 lanes each of B, G, R (u8).
static inline void deinterleave_bgra16(const uint8_t *s, v128_t *b, v128_t *g, v128_t *r) {
  const v128_t v0 = wasm_v128_load(s), v1 = wasm_v128_load(s + 16);
  const v128_t v2 = wasm_v128_load(s + 32), v3 = wasm_v128_load(s + 48);
  const v128_t bg01 = wasm_i8x16_shuffle(v0, v1, 0, 4, 8, 12, 16, 20, 24, 28, 1, 5, 9, 13, 17, 21, 25, 29);
  const v128_t bg23 = wasm_i8x16_shuffle(v2, v3, 0, 4, 8, 12, 16, 20, 24, 28, 1, 5, 9, 13, 17, 21, 25, 29);
  const v128_t ra01 = wasm_i8x16_shuffle(v0, v1, 2, 6, 10, 14, 18, 22, 26, 30, 3, 7, 11, 15, 19, 23, 27, 31);
  const v128_t ra23 = wasm_i8x16_shuffle(v2, v3, 2, 6, 10, 14, 18, 22, 26, 30, 3, 7, 11, 15, 19, 23, 27, 31);
  *b = wasm_i8x16_shuffle(bg01, bg23, 0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23);
  *g = wasm_i8x16_shuffle(bg01, bg23, 8, 9, 10, 11, 12, 13, 14, 15, 24, 25, 26, 27, 28, 29, 30, 31);
  *r = wasm_i8x16_shuffle(ra01, ra23, 0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23);
}

// clamp(v + d, 0, 255) for u8 v and d in {-1, 0, +1}.
static inline v128_t dither_u8(v128_t v, const int8_t *d) {
  const v128_t dv = wasm_v128_load(d);
  const v128_t zero = wasm_i8x16_splat(0);
  const v128_t pos = wasm_i8x16_max(dv, zero);
  const v128_t neg = wasm_i8x16_max(wasm_i8x16_neg(dv), zero);
  return wasm_u8x16_sub_sat(wasm_u8x16_add_sat(v, pos), neg);
}

// k0 * lane(2i) + k1 * lane(2i + 1) as i32, for non-negative i16 lanes (one pmaddwd per 4 results).
static inline v128_t dot2(v128_t v, int k0, int k1) {
  return wasm_i32x4_dot_i16x8(v, wasm_i32x4_splat((int)(((uint32_t)k1 << 16) | ((uint32_t)k0 & 0xffffu))));
}

// Y of 4 pixels from interleaved (r, g) and (b, g) u16 pairs. KYG does not fit in an i16, so half of
// it goes into each product; 40254 is even, so the sum is exact.
static inline v128_t luma4(v128_t rg, v128_t bg) {
  const v128_t y = wasm_i32x4_add(dot2(rg, KYR, KYG / 2), dot2(bg, KYB, KYG / 2));
  return wasm_i32x4_shr(wasm_i32x4_add(y, wasm_i32x4_splat(Y_OFF)), 16);
}

static inline v128_t zip_lo8(v128_t a, v128_t b) {
  return wasm_i8x16_shuffle(a, b, 0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23);
}
static inline v128_t zip_hi8(v128_t a, v128_t b) {
  return wasm_i8x16_shuffle(a, b, 8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31);
}

// 16 u8 r, g, b -> 16 u8 luma.
static inline v128_t luma16(v128_t r, v128_t g, v128_t b) {
  const v128_t rgl = zip_lo8(r, g), rgh = zip_hi8(r, g), bgl = zip_lo8(b, g), bgh = zip_hi8(b, g);
  const v128_t y0 = luma4(wasm_u16x8_extend_low_u8x16(rgl), wasm_u16x8_extend_low_u8x16(bgl));
  const v128_t y1 = luma4(wasm_u16x8_extend_high_u8x16(rgl), wasm_u16x8_extend_high_u8x16(bgl));
  const v128_t y2 = luma4(wasm_u16x8_extend_low_u8x16(rgh), wasm_u16x8_extend_low_u8x16(bgh));
  const v128_t y3 = luma4(wasm_u16x8_extend_high_u8x16(rgh), wasm_u16x8_extend_high_u8x16(bgh));
  return wasm_u8x16_narrow_i16x8(wasm_i16x8_narrow_i32x4(y0, y1), wasm_i16x8_narrow_i32x4(y2, y3));
}

// 4 chroma samples from interleaved (R, G) and (B, 0) i16 pairs of 4-pixel sums (<= 1020).
static inline v128_t chroma4(v128_t RG, v128_t B0, int kr, int kg, int kb) {
  const v128_t c = wasm_i32x4_add(dot2(RG, kr, kg), dot2(B0, kb, 0));
  return wasm_i32x4_shr(wasm_i32x4_add(c, wasm_i32x4_splat(C_OFF)), 18);
}

// 16 pixels of two rows (u8 r, g, b) -> 8 U and 8 V, stored as 8 bytes each.
static inline void chroma16(v128_t r0, v128_t g0, v128_t b0, v128_t r1, v128_t g1, v128_t b1,
                            uint8_t *u, uint8_t *v) {
  const v128_t zero = wasm_i16x8_splat(0);
  const v128_t R = wasm_i16x8_add(wasm_u16x8_extadd_pairwise_u8x16(r0), wasm_u16x8_extadd_pairwise_u8x16(r1));
  const v128_t G = wasm_i16x8_add(wasm_u16x8_extadd_pairwise_u8x16(g0), wasm_u16x8_extadd_pairwise_u8x16(g1));
  const v128_t B = wasm_i16x8_add(wasm_u16x8_extadd_pairwise_u8x16(b0), wasm_u16x8_extadd_pairwise_u8x16(b1));
  const v128_t RGl = wasm_i16x8_shuffle(R, G, 0, 8, 1, 9, 2, 10, 3, 11), RGh = wasm_i16x8_shuffle(R, G, 4, 12, 5, 13, 6, 14, 7, 15);
  const v128_t Bl = wasm_i16x8_shuffle(B, zero, 0, 8, 1, 9, 2, 10, 3, 11), Bh = wasm_i16x8_shuffle(B, zero, 4, 12, 5, 13, 6, 14, 7, 15);
  const v128_t U = wasm_i16x8_narrow_i32x4(chroma4(RGl, Bl, KUR, KUG, KUB), chroma4(RGh, Bh, KUR, KUG, KUB));
  const v128_t V = wasm_i16x8_narrow_i32x4(chroma4(RGl, Bl, KVR, KVG, KVB), chroma4(RGh, Bh, KVR, KVG, KVB));
  wasm_v128_store64_lane(u, wasm_u8x16_narrow_i16x8(U, U), 0);
  wasm_v128_store64_lane(v, wasm_u8x16_narrow_i16x8(V, V), 0);
}

// (s + half) / sub for 8 u16 lanes as multiply-shift (exactness checked by the JS loader).
static inline v128_t div8(v128_t s, v128_t half, v128_t mul) {
  const v128_t t = wasm_i16x8_add(s, half);
  const v128_t lo = wasm_i32x4_shr(wasm_i32x4_mul(wasm_u32x4_extend_low_u16x8(t), mul), 18);
  const v128_t hi = wasm_i32x4_shr(wasm_i32x4_mul(wasm_u32x4_extend_high_u16x8(t), mul), 18);
  return wasm_i16x8_narrow_i32x4(lo, hi);
}

static inline v128_t sum_to_u8(const uint16_t *s, v128_t half, v128_t mul) {
  return wasm_u8x16_narrow_i16x8(div8(wasm_v128_load(s), half, mul), div8(wasm_v128_load(s + 8), half, mul));
}

// ---- scalar tail ----------------------------------------------------------------------------------

static inline void tail_block(uint8_t *yr0, uint8_t *yr1, uint8_t *u, uint8_t *v, const int r[4], const int g[4], const int b[4]) {
  yr0[0] = (uint8_t)((KYR * r[0] + KYG * g[0] + KYB * b[0] + Y_OFF) >> 16);
  yr0[1] = (uint8_t)((KYR * r[1] + KYG * g[1] + KYB * b[1] + Y_OFF) >> 16);
  yr1[0] = (uint8_t)((KYR * r[2] + KYG * g[2] + KYB * b[2] + Y_OFF) >> 16);
  yr1[1] = (uint8_t)((KYR * r[3] + KYG * g[3] + KYB * b[3] + Y_OFF) >> 16);
  const int R = r[0] + r[1] + r[2] + r[3], G = g[0] + g[1] + g[2] + g[3], B = b[0] + b[1] + b[2] + b[3];
  *u = (uint8_t)((KUR * R + KUG * G + KUB * B + C_OFF) >> 18);
  *v = (uint8_t)((KVR * R + KVG * G + KVB * B + C_OFF) >> 18);
}

// ---- exports ------------------------------------------------------------------------------------

// Rows y0..y1 (both even) of a BGRA bitmap (row stride W * 4) -> the same rows of the W x H YUV420p
// frame at out. src points at row y0, so a frame can be packed strip by strip from a small buffer.
__attribute__((export_name("pack_bgra")))
void pack_bgra(uint8_t *restrict out, const uint8_t *restrict src,
               const int8_t *restrict dR, const int8_t *restrict dG, const int8_t *restrict dB,
               int W, int H, int y0, int y1) {
  const int hw = W >> 1;
  uint8_t *U = out + (size_t)W * H, *V = U + (size_t)hw * (H >> 1);
  const int W16 = W & ~15;
  src -= (size_t)y0 * W * 4;
  for (int y = y0; y < y1; y += 2) {
    const size_t p0 = (size_t)y * W, p1 = p0 + W;
    uint8_t *u = U + (size_t)(y >> 1) * hw, *v = V + (size_t)(y >> 1) * hw;
    int x = 0;
    for (; x < W16; x += 16) {
      v128_t b0, g0, r0, b1, g1, r1;
      deinterleave_bgra16(src + (p0 + x) * 4, &b0, &g0, &r0);
      deinterleave_bgra16(src + (p1 + x) * 4, &b1, &g1, &r1);
      r0 = dither_u8(r0, dR + p0 + x); g0 = dither_u8(g0, dG + p0 + x); b0 = dither_u8(b0, dB + p0 + x);
      r1 = dither_u8(r1, dR + p1 + x); g1 = dither_u8(g1, dG + p1 + x); b1 = dither_u8(b1, dB + p1 + x);
      wasm_v128_store(out + p0 + x, luma16(r0, g0, b0));
      wasm_v128_store(out + p1 + x, luma16(r1, g1, b1));
      chroma16(r0, g0, b0, r1, g1, b1, u + (x >> 1), v + (x >> 1));
    }
    for (; x < W; x += 2) {
      int r[4], g[4], b[4];
      const size_t q[4] = { p0 + x, p0 + x + 1, p1 + x, p1 + x + 1 };
      for (int k = 0; k < 4; k++) {
        r[k] = clamp255(src[q[k] * 4 + 2] + dR[q[k]]);
        g[k] = clamp255(src[q[k] * 4 + 1] + dG[q[k]]);
        b[k] = clamp255(src[q[k] * 4] + dB[q[k]]);
      }
      tail_block(out + p0 + x, out + p1 + x, u + (x >> 1), v + (x >> 1), r, g, b);
    }
  }
}

// Planar uint16 subframe sums -> YUV420p. q = ((s + half) * mul) >> 18 == (s + half) / sub.
__attribute__((export_name("pack_sum")))
void pack_sum(uint8_t *restrict out, const uint16_t *restrict sR, const uint16_t *restrict sG,
              const uint16_t *restrict sB, const int8_t *restrict dR, const int8_t *restrict dG,
              const int8_t *restrict dB, int half, int mul, int W, int H) {
  const int hw = W >> 1;
  uint8_t *U = out + (size_t)W * H, *V = U + (size_t)hw * (H >> 1);
  const int W16 = W & ~15;
  const v128_t vhalf = wasm_i16x8_splat((int16_t)half), vmul = wasm_i32x4_splat(mul);
  for (int y = 0; y < H; y += 2) {
    const size_t p0 = (size_t)y * W, p1 = p0 + W;
    uint8_t *u = U + (size_t)(y >> 1) * hw, *v = V + (size_t)(y >> 1) * hw;
    int x = 0;
    for (; x < W16; x += 16) {
      v128_t r0 = dither_u8(sum_to_u8(sR + p0 + x, vhalf, vmul), dR + p0 + x);
      v128_t g0 = dither_u8(sum_to_u8(sG + p0 + x, vhalf, vmul), dG + p0 + x);
      v128_t b0 = dither_u8(sum_to_u8(sB + p0 + x, vhalf, vmul), dB + p0 + x);
      v128_t r1 = dither_u8(sum_to_u8(sR + p1 + x, vhalf, vmul), dR + p1 + x);
      v128_t g1 = dither_u8(sum_to_u8(sG + p1 + x, vhalf, vmul), dG + p1 + x);
      v128_t b1 = dither_u8(sum_to_u8(sB + p1 + x, vhalf, vmul), dB + p1 + x);
      wasm_v128_store(out + p0 + x, luma16(r0, g0, b0));
      wasm_v128_store(out + p1 + x, luma16(r1, g1, b1));
      chroma16(r0, g0, b0, r1, g1, b1, u + (x >> 1), v + (x >> 1));
    }
    for (; x < W; x += 2) {
      int r[4], g[4], b[4];
      const size_t q[4] = { p0 + x, p0 + x + 1, p1 + x, p1 + x + 1 };
      for (int k = 0; k < 4; k++) {
        r[k] = clamp255((int)(((uint32_t)(sR[q[k]] + half) * (uint32_t)mul) >> 18) + dR[q[k]]);
        g[k] = clamp255((int)(((uint32_t)(sG[q[k]] + half) * (uint32_t)mul) >> 18) + dG[q[k]]);
        b[k] = clamp255((int)(((uint32_t)(sB[q[k]] + half) * (uint32_t)mul) >> 18) + dB[q[k]]);
      }
      tail_block(out + p0 + x, out + p1 + x, u + (x >> 1), v + (x >> 1), r, g, b);
    }
  }
}

// Planar uint16 sums (+)= BGRA bitmap over W * H pixels.
__attribute__((export_name("accumulate")))
void accumulate(uint16_t *restrict sR, uint16_t *restrict sG, uint16_t *restrict sB,
                const uint8_t *restrict bmp, int n, int first) {
  const int n16 = n & ~15;
  int i = 0;
  for (; i < n16; i += 16) {
    v128_t b, g, r;
    deinterleave_bgra16(bmp + (size_t)i * 4, &b, &g, &r);
    v128_t rl = wasm_u16x8_extend_low_u8x16(r), rh = wasm_u16x8_extend_high_u8x16(r);
    v128_t gl = wasm_u16x8_extend_low_u8x16(g), gh = wasm_u16x8_extend_high_u8x16(g);
    v128_t bl = wasm_u16x8_extend_low_u8x16(b), bh = wasm_u16x8_extend_high_u8x16(b);
    if (!first) {
      rl = wasm_i16x8_add(rl, wasm_v128_load(sR + i)); rh = wasm_i16x8_add(rh, wasm_v128_load(sR + i + 8));
      gl = wasm_i16x8_add(gl, wasm_v128_load(sG + i)); gh = wasm_i16x8_add(gh, wasm_v128_load(sG + i + 8));
      bl = wasm_i16x8_add(bl, wasm_v128_load(sB + i)); bh = wasm_i16x8_add(bh, wasm_v128_load(sB + i + 8));
    }
    wasm_v128_store(sR + i, rl); wasm_v128_store(sR + i + 8, rh);
    wasm_v128_store(sG + i, gl); wasm_v128_store(sG + i + 8, gh);
    wasm_v128_store(sB + i, bl); wasm_v128_store(sB + i + 8, bh);
  }
  for (; i < n; i++) {
    const uint16_t r = bmp[(size_t)i * 4 + 2], g = bmp[(size_t)i * 4 + 1], b = bmp[(size_t)i * 4];
    if (first) { sR[i] = r; sG[i] = g; sB[i] = b; }
    else { sR[i] += r; sG[i] += g; sB[i] += b; }
  }
}
