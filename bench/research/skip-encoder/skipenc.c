// skipenc: research only, nothing in seek2mp4 uses it. See README.md and docs/research/rounds/r71.md.
// H.264 Constrained Baseline: one I frame, then P frames. A 16x16 block equal to the same block of
// the frame before costs one compare; the others get an integer motion search or intra 16x16.
// Fixed QP, CAVLC, no deblocking, one thread.
//
//   skipenc W H FPS QP < frames.yuv > out.h264     (yuv420p, even W and H; statistics on stderr)
#define _GNU_SOURCE
#include <fcntl.h>
#include <immintrin.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
typedef uint8_t u8;
typedef int16_t i16;
static int W, H, CW, CH, MW, MH, QP, QPC; // CW,CH: coded luma size
static u8 *in[3], *pin[3], *cur[3], *ref[3];
static int ST[3];
static u8 *nzY, *nzC[2];
static int nsY, nsC;
static i16 *mvx, *mvy, *pmx, *pmy;
static int8_t *rf;
static u8 *chg;
typedef struct {
  u8 *p, *s;
  uint64_t b;
  int n;
} BW;
static BW w;
static inline void put(uint32_t v, int n) {
  w.b = (w.b << n) | v;
  w.n += n;
  while (w.n >= 8) {
    w.n -= 8;
    *w.p++ = (u8)(w.b >> w.n);
  }
}
static inline void ue(uint32_t v) {
  v++;
  int l = 32 - __builtin_clz(v);
  if (l > 1) put(0, l - 1);
  put(v, l);
}
static inline void se(int v) { ue(v > 0 ? 2 * v - 1 : -2 * v); }
static inline int uel(uint32_t v) {
  v++;
  return 2 * (32 - __builtin_clz(v)) - 1;
}
static inline int sel(int v) { return uel(v > 0 ? 2 * v - 1 : -2 * v); }
static u8 *out;
static size_t outn;
static void nal_begin(void) {
  w.p = w.s;
  w.b = 0;
  w.n = 0;
}
static void nal_end(int hdr) {
  put(1, 1);
  if (w.n) put(0, 8 - w.n);
  size_t n = w.p - w.s;
  u8 *o = out + outn;
  *o++ = 0;
  *o++ = 0;
  *o++ = 0;
  *o++ = 1;
  *o++ = hdr;
  int z = 0;
  for (size_t i = 0; i < n; i++) {
    u8 c = w.s[i];
    if (z == 2 && c <= 3) {
      *o++ = 3;
      z = 0;
    }
    *o++ = c;
    z = c ? 0 : z + 1;
  }
  outn = o - out;
}
// --- CAVLC tables
static const u8 ctl[4][68] = {
    {1,  0,  0,  0,  6,  2,  0,  0,  8,  6,  3,  0,  9,  8,  7,  5,  10, 9,  8,  6,  11, 10, 9,
     7,  13, 11, 10, 8,  13, 13, 11, 9,  13, 13, 13, 10, 14, 14, 13, 11, 14, 14, 14, 13, 15, 15,
     14, 14, 15, 15, 15, 14, 16, 15, 15, 15, 16, 16, 16, 15, 16, 16, 16, 16, 16, 16, 16, 16},
    {2,  0,  0,  0,  6,  2,  0,  0,  6,  5,  3,  0,  7,  6,  6,  4,  8,  6,  6,  4,  8,  7,  7,
     5,  9,  8,  8,  6,  11, 9,  9,  6,  11, 11, 11, 7,  12, 11, 11, 9,  12, 12, 12, 11, 12, 12,
     12, 11, 13, 13, 13, 12, 13, 13, 13, 13, 13, 14, 13, 13, 14, 14, 14, 13, 14, 14, 14, 14},
    {4, 0, 0, 0, 6, 4, 0,  0, 6, 5, 4,  0,  6,  5,  5,  4,  7,  5,  5,  4,  7,  5, 5,
     4, 7, 6, 6, 4, 7, 6,  6, 4, 8, 7,  7,  5,  8,  8,  7,  6,  9,  8,  8,  7,  9, 9,
     8, 8, 9, 9, 9, 8, 10, 9, 9, 9, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10}};
static const u8 ctb[4][68] = {{1, 0,  0,  0,  5,  1,  0,  0, 7, 4,  1,  0,  7,  6,  5,  3,  7, 6,  5,  3,  7,  6,  5,
                               4, 15, 6,  5,  4,  11, 14, 5, 4, 8,  10, 13, 4,  15, 14, 9,  4, 11, 10, 13, 12, 15, 14,
                               9, 12, 11, 10, 13, 8,  15, 1, 9, 12, 11, 14, 13, 8,  7,  10, 9, 12, 4,  6,  5,  8},
                              {3, 0, 0,  0,  11, 2,  0,  0,  7, 7,  3,  0,  7, 10, 9,  5, 7,  6,  5,  4,  4,  6, 5,
                               6, 7, 6,  5,  8,  15, 6,  5,  4, 11, 14, 13, 4, 15, 10, 9, 4,  11, 14, 13, 12, 8, 10,
                               9, 8, 15, 14, 13, 12, 11, 10, 9, 12, 7,  11, 6, 8,  9,  8, 10, 1,  7,  6,  5,  4},
                              {15, 0,  0,  0,  15, 14, 0,  0,  11, 15, 13, 0,  8,  12, 14, 12, 15,
                               10, 11, 11, 11, 8,  9,  10, 9,  14, 13, 9,  8,  10, 9,  8,  15, 14,
                               13, 13, 11, 14, 10, 12, 15, 10, 13, 12, 11, 14, 9,  12, 8,  10, 13,
                               8,  13, 7,  9,  12, 9,  12, 11, 10, 5,  8,  7,  6,  1,  4,  3,  2}};
static const u8 cdl[20] = {2, 0, 0, 0, 6, 1, 0, 0, 6, 6, 3, 0, 6, 7, 7, 6, 6, 8, 8, 7},
                cdb[20] = {1, 0, 0, 0, 7, 1, 0, 0, 4, 6, 1, 0, 3, 3, 2, 5, 2, 3, 2, 0};
static const u8 tzl[15][16] = {{1, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 9},
                               {3, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 6, 6, 6, 6},
                               {4, 3, 3, 3, 4, 4, 3, 3, 4, 5, 5, 6, 5, 6},
                               {5, 3, 4, 4, 3, 3, 3, 4, 3, 4, 5, 5, 5},
                               {4, 4, 4, 3, 3, 3, 3, 3, 4, 5, 4, 5},
                               {6, 5, 3, 3, 3, 3, 3, 3, 4, 3, 6},
                               {6, 5, 3, 3, 3, 2, 3, 4, 3, 6},
                               {6, 4, 5, 3, 2, 2, 3, 3, 6},
                               {6, 6, 4, 2, 2, 3, 2, 5},
                               {5, 5, 3, 2, 2, 2, 4},
                               {4, 4, 3, 3, 1, 3},
                               {4, 4, 2, 1, 3},
                               {3, 3, 1, 2},
                               {2, 2, 1},
                               {1, 1}};
static const u8 tzb[15][16] = {{1, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 1},
                               {7, 6, 5, 4, 3, 5, 4, 3, 2, 3, 2, 3, 2, 1, 0},
                               {5, 7, 6, 5, 4, 3, 4, 3, 2, 3, 2, 1, 1, 0},
                               {3, 7, 5, 4, 6, 5, 4, 3, 3, 2, 2, 1, 0},
                               {5, 4, 3, 7, 6, 5, 4, 3, 2, 1, 1, 0},
                               {1, 1, 7, 6, 5, 4, 3, 2, 1, 1, 0},
                               {1, 1, 5, 4, 3, 3, 2, 1, 1, 0},
                               {1, 1, 1, 3, 3, 2, 2, 1, 0},
                               {1, 0, 1, 3, 2, 1, 1, 1},
                               {1, 0, 1, 3, 2, 1, 1},
                               {0, 1, 1, 2, 1, 3},
                               {0, 1, 1, 1, 1},
                               {0, 1, 1, 1},
                               {0, 1, 1},
                               {0, 1}};
static const u8 czl[3][4] = {{1, 2, 3, 3}, {1, 2, 2, 0}, {1, 1, 0, 0}},
                czb[3][4] = {{1, 1, 1, 0}, {1, 1, 0, 0}, {1, 0, 0, 0}};
static const u8 rl[7][15] = {{1, 1},
                             {1, 2, 2},
                             {2, 2, 2, 2},
                             {2, 2, 2, 3, 3},
                             {2, 2, 3, 3, 3, 3},
                             {2, 3, 3, 3, 3, 3, 3},
                             {3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 8, 9, 10, 11}},
                rb[7][15] = {{1, 0},
                             {1, 1, 0},
                             {3, 2, 1, 0},
                             {3, 2, 1, 1, 0},
                             {3, 2, 3, 2, 1, 0},
                             {3, 0, 1, 3, 2, 5, 4},
                             {7, 6, 5, 4, 3, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1}};
static const u8 zig[16] = {0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15};
static const u8 bx[16] = {0, 1, 0, 1, 2, 3, 2, 3, 0, 1, 0, 1, 2, 3, 2, 3},
                by[16] = {0, 0, 1, 1, 0, 0, 1, 1, 2, 2, 3, 3, 2, 2, 3, 3};
static const u8 cbpg[48] = {0, 2,  3,  7,  4,  8,  17, 13, 5,  18, 9,  14, 10, 15, 16, 11,
                            1, 32, 33, 36, 34, 37, 44, 40, 35, 45, 38, 41, 39, 42, 43, 19,
                            6, 24, 25, 20, 26, 21, 46, 28, 27, 47, 22, 29, 23, 30, 31, 12};
static int cavlc(const i16 *c, int n, int nC) {
  int lev[16], pos[16], t = 0;
  for (int i = n - 1; i >= 0; i--)
    if (c[i]) {
      lev[t] = c[i];
      pos[t++] = i;
    }
  int t1 = 0;
  while (t1 < t && t1 < 3 && (lev[t1] == 1 || lev[t1] == -1)) t1++;
  if (nC < 0)
    put(cdb[4 * t + t1], cdl[4 * t + t1]);
  else if (nC >= 8)
    put(t ? ((t - 1) << 2) | t1 : 3, 6);
  else {
    int k = nC < 2 ? 0 : nC < 4 ? 1 : 2;
    put(ctb[k][4 * t + t1], ctl[k][4 * t + t1]);
  }
  if (!t) return 0;
  for (int i = 0; i < t1; i++) put(lev[i] < 0, 1);
  int sl = t > 10 && t1 < 3;
  for (int i = t1; i < t; i++) {
    int a = abs(lev[i]), lc = lev[i] > 0 ? 2 * a - 2 : 2 * a - 1;
    if (i == t1 && t1 < 3) lc -= 2;
    if (!sl) {
      if (lc < 14)
        put(1, lc + 1);
      else if (lc < 30) {
        put(1, 15);
        put(lc - 14, 4);
      } else {
        put(1, 16);
        put(lc - 30 > 4095 ? 4095 : lc - 30, 12);
      }
    } else if (lc < (15 << sl)) {
      put(1, (lc >> sl) + 1);
      put(lc & ((1 << sl) - 1), sl);
    } else {
      int e = lc - (15 << sl);
      put(1, 16);
      put(e > 4095 ? 4095 : e, 12);
    }
    if (!sl) sl = 1;
    if (a > (3 << (sl - 1)) && sl < 6) sl++;
  }
  int z = pos[0] + 1 - t;
  if (t < n) {
    if (nC < 0)
      put(czb[t - 1][z], czl[t - 1][z]);
    else
      put(tzb[t - 1][z], tzl[t - 1][z]);
  }
  for (int i = 0; i < t - 1 && z > 0; i++) {
    int r = pos[i] - pos[i + 1] - 1, k = (z > 7 ? 7 : z) - 1;
    put(rb[k][r], rl[k][r]);
    z -= r;
  }
  return t;
}
// --- transform
static const int MFT[6][3] = {{13107, 5243, 8066}, {11916, 4660, 7490}, {10082, 4194, 6554},
                              {9362, 3647, 5825},  {8192, 3355, 5243},  {7282, 2893, 4559}},
                 VT[6][3] = {{10, 16, 13}, {11, 18, 14}, {13, 20, 16}, {14, 23, 18}, {16, 25, 20}, {18, 29, 23}};
static int MF[2][16], DQ[2][16], QB[2], DC0[2], MF0[2];
static void qinit(int k, int q) {
  QB[k] = 15 + q / 6;
  for (int i = 0; i < 16; i++) {
    int o = ((i >> 2) & 1) + (i & 1), c = o == 0 ? 0 : o == 2 ? 1 : 2;
    MF[k][i] = MFT[q % 6][c];
    DQ[k][i] = VT[q % 6][c] << (q / 6);
  }
  MF0[k] = MFT[q % 6][0];
  DC0[k] = 16 * VT[q % 6][0];
}
static inline void fdct(const u8 *s, int ss, const u8 *p, int ps, int *d) {
  int t[16];
  for (int y = 0; y < 4; y++) {
    int a = s[y * ss] - p[y * ps], b = s[y * ss + 1] - p[y * ps + 1], c = s[y * ss + 2] - p[y * ps + 2],
        e = s[y * ss + 3] - p[y * ps + 3];
    int s0 = a + e, s1 = b + c, d0 = a - e, d1 = b - c;
    t[y * 4] = s0 + s1;
    t[y * 4 + 1] = 2 * d0 + d1;
    t[y * 4 + 2] = s0 - s1;
    t[y * 4 + 3] = d0 - 2 * d1;
  }
  for (int x = 0; x < 4; x++) {
    int s0 = t[x] + t[12 + x], s1 = t[4 + x] + t[8 + x], d0 = t[x] - t[12 + x], d1 = t[4 + x] - t[8 + x];
    d[x] = s0 + s1;
    d[4 + x] = 2 * d0 + d1;
    d[8 + x] = s0 - s1;
    d[12 + x] = d0 - 2 * d1;
  }
}
static inline u8 cl(int v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
static inline void idct(u8 *d, int ds, const u8 *p, int ps, int *c) {
  int t[16];
  for (int y = 0; y < 4; y++) {
    int *q = c + 4 * y;
    int a = q[0] + q[2], b = q[0] - q[2], e = (q[1] >> 1) - q[3], f = q[1] + (q[3] >> 1);
    t[y * 4] = a + f;
    t[y * 4 + 1] = b + e;
    t[y * 4 + 2] = b - e;
    t[y * 4 + 3] = a - f;
  }
  for (int x = 0; x < 4; x++) {
    int a = t[x] + t[8 + x], b = t[x] - t[8 + x], e = (t[4 + x] >> 1) - t[12 + x], f = t[4 + x] + (t[12 + x] >> 1);
    d[x] = cl(p[x] + ((a + f + 32) >> 6));
    d[ds + x] = cl(p[ps + x] + ((b + e + 32) >> 6));
    d[2 * ds + x] = cl(p[2 * ps + x] + ((b - e + 32) >> 6));
    d[3 * ds + x] = cl(p[3 * ps + x] + ((a - f + 32) >> 6));
  }
}
static inline int quant(int *c, i16 *z, int k, int from, int f) {
  int nz = 0;
  for (int i = from; i < 16; i++) {
    int r = zig[i], v = c[r], a = (abs(v) * MF[k][r] + f) >> QB[k];
    int l = v < 0 ? -a : a;
    z[i - from] = l;
    c[r] = l * DQ[k][r];
    nz |= a;
  }
  return nz;
}
// --- prediction
static inline int sad16(const u8 *a, int as, const u8 *b, int bs) {
  __m128i s = _mm_setzero_si128();
  for (int y = 0; y < 16; y++)
    s = _mm_add_epi64(s, _mm_sad_epu8(_mm_loadu_si128((void *)(a + y * as)), _mm_loadu_si128((void *)(b + y * bs))));
  return _mm_cvtsi128_si32(s) + _mm_extract_epi16(s, 4);
}
static inline void cp(u8 *d, int ds, const u8 *s, int ss, int n, int h) {
  for (int y = 0; y < h; y++) memcpy(d + y * ds, s + y * ss, n);
}
static int med(int a, int b, int c) { return a > b ? (b > c ? b : a > c ? c : a) : (a > c ? a : b > c ? c : b); }
static void mvp(int mx, int my, int *px, int *py) {
  int i = my * MW + mx;
  int a = mx > 0, b = my > 0, c = b && mx < MW - 1, ci = i - MW + 1;
  if (!c && a && b) {
    c = 1;
    ci = i - MW - 1;
  }
  if (a && !b && !c) {
    *px = rf[i - 1] ? 0 : mvx[i - 1];
    *py = rf[i - 1] ? 0 : mvy[i - 1];
    return;
  }
  int A = a && !rf[i - 1], B = b && !rf[i - MW], C = c && !rf[ci];
  int ax = A ? mvx[i - 1] : 0, ay = A ? mvy[i - 1] : 0, Bx = B ? mvx[i - MW] : 0, By = B ? mvy[i - MW] : 0,
      cx = C ? mvx[ci] : 0, cy = C ? mvy[ci] : 0;
  if (A + B + C == 1) {
    *px = A ? ax : B ? Bx : cx;
    *py = A ? ay : B ? By : cy;
  } else {
    *px = med(ax, Bx, cx);
    *py = med(ay, By, cy);
  }
}
static inline int nc(u8 *p, int s, int x, int y) {
  int a = x > 0, b = y > 0, n = (a ? p[y * s + x - 1] : 0) + (b ? p[(y - 1) * s + x] : 0);
  return a && b ? (n + 1) >> 1 : n;
}
static int run;
static long nChg, nInter, nIntra, nSkipMv;
static void chroma_res(int mx, int my, u8 pr[2][64], int f, i16 cdc[2][4], i16 cac[2][4][15], int *cc) {
  int any = 0, ac = 0;
  for (int p = 0; p < 2; p++) {
    int c[4][16];
    u8 *s = in[1 + p] + my * 8 * ST[1] + mx * 8, *d = cur[1 + p] + my * 8 * ST[1] + mx * 8;
    for (int b = 0; b < 4; b++)
      fdct(s + (b >> 1) * 4 * ST[1] + (b & 1) * 4, ST[1], pr[p] + (b >> 1) * 32 + (b & 1) * 4, 8, c[b]);
    int a = c[0][0], b = c[1][0], e = c[2][0], g = c[3][0],
        h[4] = {a + b + e + g, a - b + e - g, a + b - e - g, a - b - e + g}, l[4];
    for (int i = 0; i < 4; i++) {
      int q = (abs(h[i]) * MF0[1] + 2 * f) >> (QB[1] + 1);
      l[i] = h[i] < 0 ? -q : q;
      cdc[p][i] = l[i];
      any |= q;
    }
    int r[4] = {l[0] + l[1] + l[2] + l[3], l[0] - l[1] + l[2] - l[3], l[0] + l[1] - l[2] - l[3],
                l[0] - l[1] - l[2] + l[3]};
    for (int i = 0; i < 4; i++) {
      int n = quant(c[i], cac[p][i], 1, 1, f);
      ac |= n;
      c[i][0] = ((r[i] * DC0[1]) << (QPC / 6)) >> 5;
      idct(d + (i >> 1) * 4 * ST[1] + (i & 1) * 4, ST[1], pr[p] + (i >> 1) * 32 + (i & 1) * 4, 8, c[i]);
    }
  }
  *cc = ac ? 2 : any ? 1 : 0;
}
static void chroma_bits(int mx, int my, i16 cdc[2][4], i16 cac[2][4][15], int cc) {
  if (cc)
    for (int p = 0; p < 2; p++) cavlc(cdc[p], 4, -1);
  if (cc == 2)
    for (int p = 0; p < 2; p++)
      for (int b = 0; b < 4; b++) {
        int x = mx * 2 + (b & 1), y = my * 2 + (b >> 1);
        nzC[p][y * nsC + x] = cavlc(cac[p][b], 15, nc(nzC[p], nsC, x, y));
      }
}
static void intra_pred_y(int mx, int my, int m, u8 *p) {
  u8 *d = cur[0] + my * 16 * ST[0] + mx * 16;
  int s = ST[0];
  if (m == 0)
    for (int y = 0; y < 16; y++) memcpy(p + 16 * y, d - s, 16);
  else if (m == 1)
    for (int y = 0; y < 16; y++) memset(p + 16 * y, d[y * s - 1], 16);
  else if (m == 2) {
    int t = 0, n = 0;
    if (my) {
      for (int i = 0; i < 16; i++) t += d[i - s];
      n++;
    }
    if (mx) {
      for (int i = 0; i < 16; i++) t += d[i * s - 1];
      n++;
    }
    memset(p, n == 2 ? (t + 16) >> 5 : n ? (t + 8) >> 4 : 128, 256);
  } else {
    int h = 0, v = 0;
    for (int i = 0; i < 8; i++) {
      h += (i + 1) * (d[8 + i - s] - d[6 - i - s]);
      v += (i + 1) * (d[(8 + i) * s - 1] - d[(6 - i) * s - 1]);
    }
    int b = (5 * h + 32) >> 6, c = (5 * v + 32) >> 6, a = 16 * (d[15 * s - 1] + d[15 - s]);
    for (int y = 0; y < 16; y++)
      for (int x = 0; x < 16; x++) p[16 * y + x] = cl((a + b * (x - 7) + c * (y - 7) + 16) >> 5);
  }
}
static int intra_pred_c(int mx, int my, u8 pr[2][64]) {
  int best = 1 << 30, bm = 0;
  u8 t[2][64];
  int f = 16;
  (void)f;
  for (int m = 0; m < 3; m++) {
    if ((m == 1 && !mx) || (m == 2 && !my)) continue;
    int sad = 0;
    for (int p = 0; p < 2; p++) {
      u8 *d = cur[1 + p] + my * 8 * ST[1] + mx * 8, *s = in[1 + p] + my * 8 * ST[1] + mx * 8;
      int S = ST[1];
      if (m == 2)
        for (int y = 0; y < 8; y++) memcpy(t[p] + 8 * y, d - S, 8);
      else if (m == 1)
        for (int y = 0; y < 8; y++) memset(t[p] + 8 * y, d[y * S - 1], 8);
      else
        for (int b = 0; b < 4; b++) {
          int X = (b & 1) * 4, Y = (b >> 1) * 4, T = 0, L = 0, v;
          if (my)
            for (int i = 0; i < 4; i++) T += d[X + i - S];
          if (mx)
            for (int i = 0; i < 4; i++) L += d[(Y + i) * S - 1];
          if (b == 0 || b == 3)
            v = mx && my ? (T + L + 4) >> 3 : mx ? (L + 2) >> 2 : my ? (T + 2) >> 2 : 128;
          else if (b == 1)
            v = my ? (T + 2) >> 2 : mx ? (L + 2) >> 2 : 128;
          else
            v = mx ? (L + 2) >> 2 : my ? (T + 2) >> 2 : 128;
          for (int y = 0; y < 4; y++) memset(t[p] + (Y + y) * 8 + X, v, 4);
        }
      for (int y = 0; y < 8; y++)
        sad += _mm_cvtsi128_si32(
            _mm_sad_epu8(_mm_loadl_epi64((void *)(s + y * S)), _mm_loadl_epi64((void *)(t[p] + 8 * y))));
    }
    if (sad < best) {
      best = sad;
      bm = m;
      memcpy(pr, t, 128);
    }
  }
  return bm;
}
static void enc_intra(int mx, int my, int P, int mode, u8 *pr) {
  int c[16][16], f = (1 << QB[0]) / 3, fc = (1 << QB[1]) / 3;
  u8 *s = in[0] + my * 16 * ST[0] + mx * 16, *d = cur[0] + my * 16 * ST[0] + mx * 16;
  i16 ac[16][15], dcz[16];
  int any = 0, dc[16], t[16];
  for (int b = 0; b < 16; b++) {
    int x = bx[b], y = by[b];
    fdct(s + y * 4 * ST[0] + x * 4, ST[0], pr + y * 64 + x * 4, 16, c[b]);
    dc[y * 4 + x] = c[b][0];
  }
#define HAD(a, o, st, sp)                                                                                              \
  for (int i = 0; i < 4; i++) {                                                                                        \
    int A = a[i * st], B = a[i * st + sp], C = a[i * st + 2 * sp], D = a[i * st + 3 * sp];                             \
    o[i * st] = A + B + C + D;                                                                                         \
    o[i * st + sp] = A + B - C - D;                                                                                    \
    o[i * st + 2 * sp] = A - B - C + D;                                                                                \
    o[i * st + 3 * sp] = A - B + C - D;                                                                                \
  }
  HAD(dc, t, 4, 1) HAD(t, dc, 1, 4) for (int i = 0; i < 16; i++) {
    int v = dc[i] >= 0 ? (dc[i] + 1) >> 1 : -((-dc[i] + 1) >> 1);
    int q = (abs(v) * MF0[0] + 2 * f) >> (QB[0] + 1);
    dc[i] = v < 0 ? -q : q;
  }
  for (int i = 0; i < 16; i++) dcz[i] = dc[zig[i]];
  HAD(dc, t, 4, 1)
  HAD(t, dc, 1, 4) for (int i = 0; i < 16; i++) dc[i] =
      QP >= 36 ? (dc[i] * DC0[0]) << (QP / 6 - 6) : (dc[i] * DC0[0] + (1 << (5 - QP / 6))) >> (6 - QP / 6);
  for (int b = 0; b < 16; b++) {
    any |= quant(c[b], ac[b], 0, 1, f);
    c[b][0] = dc[by[b] * 4 + bx[b]];
    idct(d + by[b] * 4 * ST[0] + bx[b] * 4, ST[0], pr + by[b] * 64 + bx[b] * 4, 16, c[b]);
  }
  u8 pc[2][64];
  int cm = intra_pred_c(mx, my, pc), cc;
  i16 cdc[2][4], cac[2][4][15];
  chroma_res(mx, my, pc, fc, cdc, cac, &cc);
  ue((P ? 5 : 0) + 1 + mode + 4 * cc + (any ? 12 : 0));
  ue(cm);
  se(0);
  cavlc(dcz, 16, nc(nzY, nsY, mx * 4, my * 4));
  if (any)
    for (int b = 0; b < 16; b++) {
      int x = mx * 4 + bx[b], y = my * 4 + by[b];
      nzY[y * nsY + x] = cavlc(ac[b], 15, nc(nzY, nsY, x, y));
    }
  chroma_bits(mx, my, cdc, cac, cc);
}
static int best_intra(int mx, int my, u8 *pr) {
  int best = 1 << 30, bm = 2;
  u8 t[256];
  u8 *s = in[0] + my * 16 * ST[0] + mx * 16;
  for (int m = 0; m < 4; m++) {
    if ((m == 0 && !my) || (m == 1 && !mx) || (m == 3 && !(mx && my))) continue;
    intra_pred_y(mx, my, m, t);
    int c = sad16(s, ST[0], t, 16);
    if (c < best) {
      best = c;
      bm = m;
      memcpy(pr, t, 256);
    }
  }
  pr[256] = bm;
  return best;
}
static int LAM;
static void enc_p(int mx, int my) {
  int i = my * MW + mx, px, py;
  mvp(mx, my, &px, &py);
  int sx = px, sy = py;
  if (!mx || !my || (!rf[i - 1] && !mvx[i - 1] && !mvy[i - 1]) || (!rf[i - MW] && !mvx[i - MW] && !mvy[i - MW]))
    sx = sy = 0;
  u8 *s = in[0] + my * 16 * ST[0] + mx * 16;
  if (!chg[i]) {
    rf[i] = 0;
    mvx[i] = mvy[i] = 0;
    pmx[i] = pmy[i] = 0;
    if (!sx && !sy) {
      run++;
      return;
    }
    ue(run);
    run = 0;
    ue(0);
    se(-px);
    se(-py);
    ue(0);
    nSkipMv++;
    return;
  }
  nChg++;
  int X0 = -mx * 16, X1 = CW - 16 - mx * 16, Y0 = -my * 16, Y1 = CH - 16 - my * 16, bX = 0, bY = 0;
  const u8 *r = ref[0] + my * 16 * ST[0] + mx * 16;
#define COST(x, y) (sad16(s, ST[0], r + (y) * ST[0] + (x), ST[0]) + LAM * (sel(4 * (x) - px) + sel(4 * (y) - py)))
  int bc = COST(0, 0);
#define TRY(x, y)                                                                                                      \
  do {                                                                                                                 \
    int _x = x, _y = y;                                                                                                \
    if (_x >= X0 && _x <= X1 && _y >= Y0 && _y <= Y1) {                                                                \
      int _c = COST(_x, _y);                                                                                           \
      if (_c < bc) {                                                                                                   \
        bc = _c;                                                                                                       \
        bX = _x;                                                                                                       \
        bY = _y;                                                                                                       \
      }                                                                                                                \
    }                                                                                                                  \
  } while (0)
  if (bc > 400) {
    TRY(px / 4, py / 4);
    if (mx) TRY(mvx[i - 1] / 4, mvy[i - 1] / 4);
    if (my) {
      TRY(mvx[i - MW] / 4, mvy[i - MW] / 4);
    }
    TRY(pmx[i] / 4, pmy[i] / 4);
    if (mx < MW - 1) TRY(pmx[i + 1] / 4, pmy[i + 1] / 4);
    if (my < MH - 1) TRY(pmx[i + MW] / 4, pmy[i + MW] / 4);
    if (bc > 1200)
      for (int st = 16; st > 1; st >>= 1) {
        int cx = bX, cy = bY;
        TRY(cx + st, cy);
        TRY(cx - st, cy);
        TRY(cx, cy + st);
        TRY(cx, cy - st);
      }
    for (int k = 0; k < 12; k++) {
      int cx = bX, cy = bY;
      TRY(cx + 1, cy);
      TRY(cx - 1, cy);
      TRY(cx, cy + 1);
      TRY(cx, cy - 1);
      if (cx == bX && cy == bY) break;
    }
  }
  u8 pi[257];
  if (bc > 900) {
    int ic = best_intra(mx, my, pi) + LAM * 12;
    if (ic < bc) {
      nIntra++;
      ue(run);
      run = 0;
      rf[i] = -1;
      mvx[i] = mvy[i] = 0;
      pmx[i] = pmy[i] = 0;
      enc_intra(mx, my, 1, pi[256], pi);
      return;
    }
  }
  nInter++;
  int vx = bX * 4, vy = bY * 4;
  rf[i] = 0;
  mvx[i] = pmx[i] = vx;
  mvy[i] = pmy[i] = vy;
  const u8 *pr = r + bY * ST[0] + bX;
  u8 *d = cur[0] + my * 16 * ST[0] + mx * 16;
  int f = (1 << QB[0]) / 6, fc = (1 << QB[1]) / 6, cbp = 0;
  i16 z[16][16];
  for (int b = 0; b < 16; b++) {
    int c[16];
    int o = by[b] * 4 * ST[0] + bx[b] * 4;
    fdct(s + o, ST[0], pr + o, ST[0], c);
    if (quant(c, z[b], 0, 0, f)) {
      cbp |= 1 << (b >> 2);
      idct(d + o, ST[0], pr + o, ST[0], c);
    } else
      cp(d + o, ST[0], pr + o, ST[0], 4, 4);
  }
  u8 pc[2][64];
  int fx = (vx & 7), fy = (vy & 7);
  for (int p = 0; p < 2; p++) {
    const u8 *q = ref[1 + p] + (my * 8 + (vy >> 3)) * ST[1] + mx * 8 + (vx >> 3);
    if (!fx && !fy)
      cp(pc[p], 8, q, ST[1], 8, 8);
    else
      for (int y = 0; y < 8; y++)
        for (int x = 0; x < 8; x++) {
          const u8 *e = q + y * ST[1] + x;
          int R = fx ? 1 : 0, D = fy ? ST[1] : 0;
          pc[p][y * 8 + x] =
              ((8 - fx) * (8 - fy) * e[0] + fx * (8 - fy) * e[R] + (8 - fx) * fy * e[D] + fx * fy * e[R + D] + 32) >> 6;
        }
  }
  i16 cdc[2][4], cac[2][4][15];
  int cc;
  chroma_res(mx, my, pc, fc, cdc, cac, &cc);
  cbp |= cc << 4;
  if (!cbp && vx == sx && vy == sy) {
    run++;
    return;
  }
  ue(run);
  run = 0;
  ue(0);
  se(vx - px);
  se(vy - py);
  ue(cbpg[cbp]);
  if (!cbp) return;
  se(0);
  for (int b = 0; b < 16; b++)
    if (cbp & (1 << (b >> 2))) {
      int x = mx * 4 + bx[b], y = my * 4 + by[b];
      nzY[y * nsY + x] = cavlc(z[b], 16, nc(nzY, nsY, x, y));
    }
  chroma_bits(mx, my, cdc, cac, cc);
}
static int rd(u8 *p, size_t n) {
  while (n) {
    ssize_t k = read(0, p, n);
    if (k <= 0) return 0;
    p += k;
    n -= k;
  }
  return 1;
}
static void wr(void) {
  u8 *p = out;
  while (outn) {
    ssize_t k = write(1, p, outn);
    if (k <= 0) exit(1);
    p += k;
    outn -= k;
  }
}
static double now() {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}
static double cpu() {
  struct timespec t;
  clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}
int main(int ac, char **av) {
  W = atoi(av[1]);
  H = atoi(av[2]);
  int fps = atoi(av[3]);
  QP = atoi(av[4]);
  CW = (W + 15) & ~15;
  CH = (H + 15) & ~15;
  MW = CW / 16;
  MH = CH / 16;
  static const u8 qc[52] = {0,  1,  2,  3,  4,  5,  6,  7,  8,  9,  10, 11, 12, 13, 14, 15, 16, 17,
                            18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 29, 30, 31, 32, 32, 33,
                            34, 34, 35, 35, 36, 36, 37, 37, 37, 38, 38, 38, 39, 39, 39, 39};
  QPC = qc[QP];
  qinit(0, QP);
  qinit(1, QPC);
  LAM = QP < 12 ? 1 : (int)(__builtin_exp2((QP - 12) / 6.0) + .5);
  fcntl(0, F_SETPIPE_SZ, 1 << 20);
  ST[0] = CW;
  ST[1] = ST[2] = CW / 2;
  for (int p = 0; p < 3; p++) {
    size_t n = (size_t)ST[p] * (p ? CH / 2 : CH) + 64;
    in[p] = aligned_alloc(64, (n + 63) & ~63);
    pin[p] = aligned_alloc(64, (n + 63) & ~63);
    cur[p] = calloc(1, n);
    ref[p] = calloc(1, n);
  }
  nsY = MW * 4;
  nsC = MW * 2;
  nzY = calloc(nsY, MH * 4);
  for (int p = 0; p < 2; p++) nzC[p] = calloc(nsC, MH * 2);
  int M = MW * MH;
  mvx = calloc(M, 2);
  mvy = calloc(M, 2);
  pmx = calloc(M, 2);
  pmy = calloc(M, 2);
  rf = calloc(M, 1);
  chg = calloc(M, 1);
  w.s = malloc(16 << 20);
  out = malloc(32 << 20);
  double tr = 0, tc = 0, te = 0, t0 = now();
  int n = 0;
  nal_begin();
  put(66, 8);
  put(0xC0, 8);
  put(42, 8);
  ue(0);
  ue(4);
  ue(2);
  ue(1);
  put(0, 1);
  ue(MW - 1);
  ue(MH - 1);
  put(1, 1);
  put(1, 1);
  put(CW != W || CH != H, 1);
  if (CW != W || CH != H) {
    ue(0);
    ue((CW - W) / 2);
    ue(0);
    ue((CH - H) / 2);
  }
  put(1, 1);
  put(0, 1);
  put(0, 1);
  put(1, 1);
  put(5, 3);
  put(0, 1);
  put(1, 1);
  put(1, 8);
  put(1, 8);
  put(1, 8);
  put(0, 1);
  put(1, 1);
  put(1, 32);
  put(fps * 2, 32);
  put(1, 1);
  put(0, 1);
  put(0, 1);
  put(0, 1);
  put(1, 1);
  put(1, 1);
  ue(0);
  ue(0);
  ue(11);
  ue(11);
  ue(0);
  ue(1);
  nal_end(0x67);
  nal_begin();
  ue(0);
  ue(0);
  put(0, 1);
  put(0, 1);
  ue(0);
  ue(0);
  ue(0);
  put(0, 1);
  put(0, 2);
  se(QP - 26);
  se(0);
  se(0);
  put(1, 1);
  put(0, 1);
  put(0, 1);
  nal_end(0x68);
  for (;; n++) {
    double a = now();
    int ok = 1;
    for (int p = 0; p < 3 && ok; p++) {
      int pw = p ? W / 2 : W, ph = p ? H / 2 : H;
      if (pw == ST[p])
        ok = rd(in[p], (size_t)pw * ph);
      else
        for (int y = 0; y < ph && ok; y++) {
          ok = rd(in[p] + y * ST[p], pw);
          memset(in[p] + y * ST[p] + pw, in[p][y * ST[p] + pw - 1], ST[p] - pw);
        }
      for (int y = ph; y < (p ? CH / 2 : CH) && ok; y++) memcpy(in[p] + y * ST[p], in[p] + (ph - 1) * ST[p], ST[p]);
    }
    if (!ok) break;
    double b = now();
    tr += b - a;
    memset(nzY, 0, (size_t)nsY * MH * 4);
    for (int p = 0; p < 2; p++) memset(nzC[p], 0, (size_t)nsC * MH * 2);
    int I = n == 0;
    if (!I)
      for (int my = 0; my < MH; my++)
        for (int mx = 0; mx < MW; mx++) {
          __m128i d = _mm_setzero_si128();
          u8 *s = in[0] + my * 16 * ST[0] + mx * 16, *q = pin[0] + my * 16 * ST[0] + mx * 16;
          for (int y = 0; y < 16; y++)
            d = _mm_or_si128(
                d, _mm_xor_si128(_mm_load_si128((void *)(s + y * ST[0])), _mm_load_si128((void *)(q + y * ST[0]))));
          for (int p = 1; p < 3; p++) {
            s = in[p] + my * 8 * ST[1] + mx * 8;
            q = pin[p] + my * 8 * ST[1] + mx * 8;
            for (int y = 0; y < 8; y++)
              d = _mm_or_si128(
                  d, _mm_xor_si128(_mm_loadl_epi64((void *)(s + y * ST[1])), _mm_loadl_epi64((void *)(q + y * ST[1]))));
          }
          chg[my * MW + mx] = !_mm_testz_si128(d, d);
        }
    else
      memset(chg, 1, M);
    double c = now();
    tc += c - b;
    nal_begin();
    ue(0);
    ue(I ? 7 : 5);
    ue(0);
    put(n & 255, 8);
    if (I)
      ue(0);
    else {
      put(0, 1);
      put(0, 1);
    }
    if (I)
      put(0, 2);
    else
      put(0, 1);
    se(0);
    ue(1);
    run = 0;
    for (int my = 0; my < MH; my++)
      for (int mx = 0; mx < MW; mx++) {
        if (I) {
          u8 pr[257];
          rf[my * MW + mx] = -1;
          best_intra(mx, my, pr);
          enc_intra(mx, my, 0, pr[256], pr);
        } else
          enc_p(mx, my);
      }
    if (!I && run) ue(run);
    nal_end(I ? 0x65 : 0x61);
    for (int my = 0; my < MH; my++)
      for (int mx = 0; mx < MW; mx++)
        if (chg[my * MW + mx]) {
          size_t o = (size_t)my * 16 * ST[0] + mx * 16;
          cp(ref[0] + o, ST[0], cur[0] + o, ST[0], 16, 16);
          for (int p = 1; p < 3; p++) {
            o = (size_t)my * 8 * ST[1] + mx * 8;
            cp(ref[p] + o, ST[1], cur[p] + o, ST[1], 8, 8);
          }
        }
    for (int p = 0; p < 3; p++) {
      u8 *t = in[p];
      in[p] = pin[p];
      pin[p] = t;
    }
    te += now() - c;
    wr();
  }
  double P = n > 1 ? n - 1 : 1;
  fprintf(stderr,
          "%d frames, wall %.0f ms, cpu %.2f ms/frame (read %.2f, compare %.2f, encode %.2f) | per P frame: changed "
          "%.0f, inter %.0f, intra %.0f of %d MB\n",
          n, now() - t0, cpu() / n, tr / n, tc / n, te / n, nChg / P, nInter / P, nIntra / P, M);
  return 0;
}
