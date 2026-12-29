// NEON versions of pack_bgra and accumulate of native/cpu-pack/pack.c, for macOS GPU capture.
// They read a BGRA IOSurface with its own row stride and give the same bytes as the WASM kernels.
//   dither: three planes (R, G, B), W * H int8 each
//   sum:    three planes (R, G, B), W * H uint16 each
#include <arm_neon.h>
#include <stddef.h>
#include <stdint.h>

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

// clamp(v + d, 0, 255) for u8 v and d in {-1, 0, +1}.
static inline uint8x16_t dither_u8(uint8x16_t v, const int8_t *d) {
  const int8x16_t dv = vld1q_s8(d), zero = vdupq_n_s8(0);
  const uint8x16_t pos = vreinterpretq_u8_s8(vmaxq_s8(dv, zero));
  const uint8x16_t neg = vreinterpretq_u8_s8(vmaxq_s8(vnegq_s8(dv), zero));
  return vqsubq_u8(vqaddq_u8(v, pos), neg);
}

static inline uint16x8_t luma8(uint16x8_t r, uint16x8_t g, uint16x8_t b) {
  uint32x4_t lo = vdupq_n_u32(Y_OFF), hi = lo;
  lo = vmlal_n_u16(lo, vget_low_u16(r), KYR); hi = vmlal_high_n_u16(hi, r, KYR);
  lo = vmlal_n_u16(lo, vget_low_u16(g), KYG); hi = vmlal_high_n_u16(hi, g, KYG);
  lo = vmlal_n_u16(lo, vget_low_u16(b), KYB); hi = vmlal_high_n_u16(hi, b, KYB);
  return vcombine_u16(vshrn_n_u32(lo, 16), vshrn_n_u32(hi, 16));
}

static inline uint8x16_t luma16(uint8x16_t r, uint8x16_t g, uint8x16_t b) {
  const uint16x8_t lo = luma8(vmovl_u8(vget_low_u8(r)), vmovl_u8(vget_low_u8(g)), vmovl_u8(vget_low_u8(b)));
  const uint16x8_t hi = luma8(vmovl_high_u8(r), vmovl_high_u8(g), vmovl_high_u8(b));
  return vcombine_u8(vmovn_u16(lo), vmovn_u16(hi));
}

static inline uint8x8_t chroma8(int16x8_t R, int16x8_t G, int16x8_t B, int16_t kr, int16_t kg, int16_t kb) {
  int32x4_t lo = vdupq_n_s32(C_OFF), hi = lo;
  lo = vmlal_n_s16(lo, vget_low_s16(R), kr); hi = vmlal_high_n_s16(hi, R, kr);
  lo = vmlal_n_s16(lo, vget_low_s16(G), kg); hi = vmlal_high_n_s16(hi, G, kg);
  lo = vmlal_n_s16(lo, vget_low_s16(B), kb); hi = vmlal_high_n_s16(hi, B, kb);
  const int16x8_t c = vcombine_s16(vmovn_s32(vshrq_n_s32(lo, 18)), vmovn_s32(vshrq_n_s32(hi, 18)));
  return vmovn_u16(vreinterpretq_u16_s16(c));
}

static inline int16x8_t box4(uint8x16_t a, uint8x16_t b) {
  return vreinterpretq_s16_u16(vpadalq_u8(vpaddlq_u8(a), b));
}

// BGRA rows (stride bytes apart) -> W x H YUV420p.
static void neon_pack(uint8_t *restrict out, const uint8_t *restrict src, size_t stride,
                      const int8_t *restrict dR, const int8_t *restrict dG, const int8_t *restrict dB, int W, int H) {
  const int hw = W >> 1, W16 = W & ~15;
  uint8_t *U = out + (size_t)W * H, *V = U + (size_t)hw * (H >> 1);
  for (int y = 0; y < H; y += 2) {
    const size_t p0 = (size_t)y * W, p1 = p0 + W;
    const uint8_t *s0 = src + (size_t)y * stride, *s1 = s0 + stride;
    uint8_t *u = U + (size_t)(y >> 1) * hw, *v = V + (size_t)(y >> 1) * hw;
    int x = 0;
    for (; x < W16; x += 16) {
      const uint8x16x4_t a = vld4q_u8(s0 + x * 4), c = vld4q_u8(s1 + x * 4);
      const uint8x16_t r0 = dither_u8(a.val[2], dR + p0 + x), g0 = dither_u8(a.val[1], dG + p0 + x), b0 = dither_u8(a.val[0], dB + p0 + x);
      const uint8x16_t r1 = dither_u8(c.val[2], dR + p1 + x), g1 = dither_u8(c.val[1], dG + p1 + x), b1 = dither_u8(c.val[0], dB + p1 + x);
      vst1q_u8(out + p0 + x, luma16(r0, g0, b0));
      vst1q_u8(out + p1 + x, luma16(r1, g1, b1));
      const int16x8_t R = box4(r0, r1), G = box4(g0, g1), B = box4(b0, b1);
      vst1_u8(u + (x >> 1), chroma8(R, G, B, KUR, KUG, KUB));
      vst1_u8(v + (x >> 1), chroma8(R, G, B, KVR, KVG, KVB));
    }
    for (; x < W; x += 2) {
      int r[4], g[4], b[4];
      for (int k = 0; k < 4; k++) {
        const uint8_t *s = (k >> 1 ? s1 : s0) + (x + (k & 1)) * 4;
        const size_t q = (k >> 1 ? p1 : p0) + x + (k & 1);
        r[k] = clamp255(s[2] + dR[q]); g[k] = clamp255(s[1] + dG[q]); b[k] = clamp255(s[0] + dB[q]);
        ((k >> 1) ? out + p1 : out + p0)[x + (k & 1)] = (uint8_t)((KYR * r[k] + KYG * g[k] + KYB * b[k] + Y_OFF) >> 16);
      }
      const int R = r[0] + r[1] + r[2] + r[3], G = g[0] + g[1] + g[2] + g[3], B = b[0] + b[1] + b[2] + b[3];
      u[x >> 1] = (uint8_t)((KUR * R + KUG * G + KUB * B + C_OFF) >> 18);
      v[x >> 1] = (uint8_t)((KVR * R + KVG * G + KVB * B + C_OFF) >> 18);
    }
  }
}

static inline void add16(uint16_t *d, uint8x16_t v, int first) {
  uint16x8_t lo = vmovl_u8(vget_low_u8(v)), hi = vmovl_high_u8(v);
  if (!first) { lo = vaddq_u16(lo, vld1q_u16(d)); hi = vaddq_u16(hi, vld1q_u16(d + 8)); }
  vst1q_u16(d, lo); vst1q_u16(d + 8, hi);
}

// Planar uint16 sums (+)= BGRA rows.
static void neon_accumulate(uint16_t *restrict sR, uint16_t *restrict sG, uint16_t *restrict sB,
                            const uint8_t *restrict src, size_t stride, int W, int H, int first) {
  const int W16 = W & ~15;
  for (int y = 0; y < H; y++) {
    const uint8_t *s = src + (size_t)y * stride;
    const size_t p = (size_t)y * W;
    int x = 0;
    for (; x < W16; x += 16) {
      const uint8x16x4_t v = vld4q_u8(s + x * 4);
      add16(sB + p + x, v.val[0], first);
      add16(sG + p + x, v.val[1], first);
      add16(sR + p + x, v.val[2], first);
    }
    for (; x < W; x++) {
      const uint16_t r = s[x * 4 + 2], g = s[x * 4 + 1], b = s[x * 4];
      if (first) { sR[p + x] = r; sG[p + x] = g; sB[p + x] = b; }
      else { sR[p + x] += r; sG[p + x] += g; sB[p + x] += b; }
    }
  }
}
