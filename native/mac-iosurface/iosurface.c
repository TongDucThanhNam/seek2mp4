// macOS GPU capture for the CPU pipeline: Electron's shared-texture offscreen paint hands the
// browser process an IOSurfaceRef (Metal-composited frame). Apple Silicon has unified memory, so
// the CPU reads that surface in place. On arm64 pack() and accumulate() convert it straight from
// the surface; elsewhere copy() copies it, tightly packed, into a reused Buffer.
// Replaces Chromium's software compositor and Electron's two fresh 8 MB copies per frame.
// Build: node scripts/build-mac-iosurface.mjs
#include <node_api.h>
#include <CoreFoundation/CoreFoundation.h>
#include <IOSurface/IOSurface.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#if defined(__aarch64__)
#include "neon.h"
#endif

// Chromium reuses a handful of IOSurfaces, but each paint brings a new IOSurfaceRef, whose pages
// fault in again on every read (~510 faults per 1080x1920 frame). Keeping the refs of the most
// recent surfaces keeps their mappings: a copy went from ~0.9 to ~0.2 ms. A retained ref also keeps
// its IOSurfaceID from being reused. Bounded by count and by bytes.
#define KEEP_MAX 12
#define KEEP_BYTES ((size_t)256 << 20)
static pthread_mutex_t keptMtx = PTHREAD_MUTEX_INITIALIZER;
static IOSurfaceRef kept[KEEP_MAX];
static uint64_t keptAt[KEEP_MAX];
static int keptCount;
static size_t keptBytes;
static uint64_t keepTick;
static int keepOn = -1;

static void dropLocked(int i) {
  keptBytes -= IOSurfaceGetAllocSize(kept[i]);
  CFRelease(kept[i]);
  keptCount--;
  kept[i] = kept[keptCount];
  keptAt[i] = keptAt[keptCount];
}

static int oldestLocked(void) {
  int o = 0;
  for (int i = 1; i < keptCount; i++) if (keptAt[i] < keptAt[o]) o = i;
  return o;
}

// Retains the surface in the cache (when enabled) and returns a caller-owned retain
// that MUST be released with CFRelease() once the read finishes.
static IOSurfaceRef retainSurface(IOSurfaceRef s) {
  pthread_mutex_lock(&keptMtx);
  if (keepOn < 0) {
    const char *v = getenv("SEEK2MP4_MAC_NATIVE");
    keepOn = !(v && strcmp(v, "0") == 0);
  }
  IOSurfaceRef out = s;
  if (keepOn) {
    const IOSurfaceID id = IOSurfaceGetID(s);
    keepTick++;
    int found = -1;
    for (int i = 0; i < keptCount; i++) {
      if (IOSurfaceGetID(kept[i]) == id) { keptAt[i] = keepTick; out = kept[i]; found = i; break; }
    }
    if (found < 0) {
      const size_t bytes = IOSurfaceGetAllocSize(s);
      if (bytes <= KEEP_BYTES / 4) {
        while (keptCount > 0 && (keptCount == KEEP_MAX || keptBytes + bytes > KEEP_BYTES)) dropLocked(oldestLocked());
        CFRetain(s);
        kept[keptCount] = s;
        keptAt[keptCount++] = keepTick;
        keptBytes += bytes;
      }
    }
  }
  CFRetain(out);
  pthread_mutex_unlock(&keptMtx);
  return out;
}

static IOSurfaceRef acquireSurface(napi_env env, napi_value v) {
  void *h = NULL;
  size_t hl = 0;
  IOSurfaceRef s = NULL;
  if (napi_get_buffer_info(env, v, &h, &hl) != napi_ok || hl < sizeof s) return NULL;
  memcpy(&s, h, sizeof s);
  if (!s || IOSurfaceGetBytesPerElement(s) != 4) return NULL;
  return retainSurface(s);
}

static bool fits(IOSurfaceRef s, int32_t x, int32_t y, int32_t w, int32_t h) {
  return x >= 0 && y >= 0 && w > 0 && h > 0
    && (size_t)x + w <= IOSurfaceGetWidth(s) && (size_t)y + h <= IOSurfaceGetHeight(s);
}

static napi_value boolean(napi_env env, bool ok) {
  napi_value out;
  napi_get_boolean(env, ok, &out);
  return out;
}

// copy(handle: Buffer holding an IOSurfaceRef, dst: Buffer, x, y, w, h) -> boolean
static napi_value Copy(napi_env env, napi_callback_info info) {
  size_t argc = 6;
  napi_value argv[6];
  void *dst = NULL;
  size_t dl = 0;
  int32_t x = 0, y = 0, w = 0, ht = 0;
  bool ok = false;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc == 6
      && napi_get_buffer_info(env, argv[1], &dst, &dl) == napi_ok
      && napi_get_value_int32(env, argv[2], &x) == napi_ok && napi_get_value_int32(env, argv[3], &y) == napi_ok
      && napi_get_value_int32(env, argv[4], &w) == napi_ok && napi_get_value_int32(env, argv[5], &ht) == napi_ok
      && x >= 0 && y >= 0 && w > 0 && ht > 0 && dl >= (size_t)w * ht * 4) {
    IOSurfaceRef s = acquireSurface(env, argv[0]);
    if (s) {
      if (fits(s, x, y, w, ht) && IOSurfaceLock(s, kIOSurfaceLockReadOnly, NULL) == kIOReturnSuccess) {
        const size_t stride = IOSurfaceGetBytesPerRow(s), row = (size_t)w * 4;
        const uint8_t *src = (const uint8_t *)IOSurfaceGetBaseAddress(s) + (size_t)y * stride + (size_t)x * 4;
        if (stride == row) memcpy(dst, src, row * ht);
        else for (int32_t r = 0; r < ht; r++) memcpy((uint8_t *)dst + r * row, src + r * stride, row);
        IOSurfaceUnlock(s, kIOSurfaceLockReadOnly, NULL);
        ok = true;
      }
      CFRelease(s);
    }
  }
  return boolean(env, ok);
}

#if defined(__aarch64__)
// Reads the arguments of pack() and accumulate(): handle, buffer, then ints.
typedef struct { IOSurfaceRef s; uint8_t *buf; size_t len; int32_t n[6]; } Args;

static bool readArgs(napi_env env, napi_callback_info info, Args *a, size_t ints, napi_value *extra) {
  size_t argc = 3 + ints;
  napi_value argv[9];
  void *buf = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 3 + ints) return false;
  if (napi_get_buffer_info(env, argv[1], &buf, &a->len) != napi_ok) return false;
  a->buf = buf;
  for (size_t i = 0; i < ints; i++) if (napi_get_value_int32(env, argv[3 + i], &a->n[i]) != napi_ok) return false;
  *extra = argv[2];
  a->s = acquireSurface(env, argv[0]);
  if (!a->s) return false;
  if (!fits(a->s, a->n[0], a->n[1], a->n[2], a->n[3])) { CFRelease(a->s); a->s = NULL; return false; }
  return true;
}

// pack(handle, out: YUV420p Buffer, dither: Buffer of R, G, B int8 planes, x, y, w, h, planeStride) -> boolean
static napi_value Pack(napi_env env, napi_callback_info info) {
  Args a;
  napi_value dv;
  void *d = NULL;
  size_t dl = 0;
  if (!readArgs(env, info, &a, 5, &dv)) return boolean(env, false);
  bool ok = false;
  if (napi_get_buffer_info(env, dv, &d, &dl) == napi_ok) {
    const int32_t x = a.n[0], y = a.n[1], w = a.n[2], h = a.n[3], ps = a.n[4];
    const size_t N = (size_t)w * h;
    if (!((w | h) & 1) && ps >= 0 && (size_t)ps >= N && dl >= 2 * (size_t)ps + N && a.len >= N + N / 2
        && IOSurfaceLock(a.s, kIOSurfaceLockReadOnly, NULL) == kIOReturnSuccess) {
      const size_t stride = IOSurfaceGetBytesPerRow(a.s);
      const uint8_t *src = (const uint8_t *)IOSurfaceGetBaseAddress(a.s) + (size_t)y * stride + (size_t)x * 4;
      const int8_t *D = d;
      neon_pack(a.buf, src, stride, D, D + ps, D + 2 * (size_t)ps, w, h);
      IOSurfaceUnlock(a.s, kIOSurfaceLockReadOnly, NULL);
      ok = true;
    }
  }
  CFRelease(a.s);
  return boolean(env, ok);
}

// accumulate(handle, sums: Buffer of R, G, B uint16 planes, first, x, y, w, h, planeStride) -> boolean
static napi_value Accumulate(napi_env env, napi_callback_info info) {
  Args a;
  napi_value fv;
  int32_t first = 0;
  if (!readArgs(env, info, &a, 5, &fv)) return boolean(env, false);
  bool ok = false;
  if (napi_get_value_int32(env, fv, &first) == napi_ok) {
    const int32_t x = a.n[0], y = a.n[1], w = a.n[2], h = a.n[3], ps = a.n[4];
    const size_t P = (size_t)w * h * 2;
    if (ps >= 0 && (size_t)ps >= P && !(ps & 1) && !((uintptr_t)a.buf & 1) && a.len >= 2 * (size_t)ps + P
        && IOSurfaceLock(a.s, kIOSurfaceLockReadOnly, NULL) == kIOReturnSuccess) {
      const size_t stride = IOSurfaceGetBytesPerRow(a.s);
      const uint8_t *src = (const uint8_t *)IOSurfaceGetBaseAddress(a.s) + (size_t)y * stride + (size_t)x * 4;
      neon_accumulate((uint16_t *)a.buf, (uint16_t *)(a.buf + ps), (uint16_t *)(a.buf + 2 * (size_t)ps), src, stride, w, h, first);
      IOSurfaceUnlock(a.s, kIOSurfaceLockReadOnly, NULL);
      ok = true;
    }
  }
  CFRelease(a.s);
  return boolean(env, ok);
}
#endif

static int releaseAllKept(void) {
  pthread_mutex_lock(&keptMtx);
  const int n = keptCount;
  while (keptCount > 0) dropLocked(keptCount - 1);
  pthread_mutex_unlock(&keptMtx);
  return n;
}

// release() -> number of surfaces let go. Called when the worker's accumulator goes away.
static napi_value Release(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value out;
  napi_create_int32(env, releaseAllKept(), &out);
  return out;
}

// pipe() -> [readFd, writeFd], both close-on-exec, or null. For ffmpeg's stdin: see native-acc.cjs.
static napi_value Pipe(napi_env env, napi_callback_info info) {
  int fds[2];
  napi_value out, v;
  (void)info;
  if (pipe(fds) != 0) { napi_get_null(env, &out); return out; }
  fcntl(fds[0], F_SETFD, FD_CLOEXEC);
  fcntl(fds[1], F_SETFD, FD_CLOEXEC);
  napi_create_array_with_length(env, 2, &out);
  for (uint32_t i = 0; i < 2; i++) { napi_create_int32(env, fds[i], &v); napi_set_element(env, out, i, v); }
  return out;
}

// ---- Test helpers (compiled only with -DSEEK2MP4_TESTING, never in production addons) ---------------
#ifdef SEEK2MP4_TESTING
#define TEST_SURF_MAX 64
static IOSurfaceRef testOwned[TEST_SURF_MAX];
static int testOwnedCount;

static napi_value MakeTestSurface(napi_env env, napi_callback_info info) {
  size_t argc = 3, n = 0;
  napi_value argv[3], out;
  void *src = NULL;
  int32_t w = 0, h = 0;
  napi_get_null(env, &out);
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 3
      || napi_get_buffer_info(env, argv[0], &src, &n) != napi_ok
      || napi_get_value_int32(env, argv[1], &w) != napi_ok || napi_get_value_int32(env, argv[2], &h) != napi_ok
      || w <= 0 || h <= 0 || n < (size_t)w * h * 4) return out;
  pthread_mutex_lock(&keptMtx);
  const bool full = testOwnedCount >= TEST_SURF_MAX;
  pthread_mutex_unlock(&keptMtx);
  if (full) return out;
  const int32_t vals[4] = { w, h, 4, 0x42475241 };
  const void *keys[4] = { kIOSurfaceWidth, kIOSurfaceHeight, kIOSurfaceBytesPerElement, kIOSurfacePixelFormat };
  const void *nums[4];
  for (int i = 0; i < 4; i++) nums[i] = CFNumberCreate(NULL, kCFNumberSInt32Type, &vals[i]);
  CFDictionaryRef props = CFDictionaryCreate(NULL, keys, nums, 4, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  IOSurfaceRef s = IOSurfaceCreate(props);
  CFRelease(props);
  for (int i = 0; i < 4; i++) CFRelease(nums[i]);
  if (!s) return out;
  IOSurfaceLock(s, 0, NULL);
  uint8_t *dst = IOSurfaceGetBaseAddress(s);
  const size_t stride = IOSurfaceGetBytesPerRow(s), row = (size_t)w * 4;
  for (int32_t y = 0; y < h; y++) memcpy(dst + y * stride, (uint8_t *)src + y * row, row);
  IOSurfaceUnlock(s, 0, NULL);
  pthread_mutex_lock(&keptMtx);
  if (testOwnedCount < TEST_SURF_MAX) testOwned[testOwnedCount++] = s;
  else { CFRelease(s); s = NULL; }
  pthread_mutex_unlock(&keptMtx);
  if (!s) return out;
  napi_create_buffer_copy(env, sizeof s, &s, NULL, &out);
  return out;
}

static napi_value FreeTestSurface(napi_env env, napi_callback_info info) {
  size_t argc = 1, hl = 0;
  napi_value argv[1];
  void *h = NULL;
  IOSurfaceRef s = NULL;
  bool freed = false;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc == 1
      && napi_get_buffer_info(env, argv[0], &h, &hl) == napi_ok && hl >= sizeof s) {
    memcpy(&s, h, sizeof s);
    if (s) {
      pthread_mutex_lock(&keptMtx);
      for (int i = 0; i < testOwnedCount; i++) {
        if (testOwned[i] == s) {
          testOwned[i] = testOwned[--testOwnedCount];
          CFRelease(s);
          freed = true;
          break;
        }
      }
      pthread_mutex_unlock(&keptMtx);
    }
  }
  return boolean(env, freed);
}
#endif

static void cleanupOnExit(void *arg) {
  (void)arg;
  releaseAllKept();
#ifdef SEEK2MP4_TESTING
  pthread_mutex_lock(&keptMtx);
  while (testOwnedCount > 0) CFRelease(testOwned[--testOwnedCount]);
  pthread_mutex_unlock(&keptMtx);
#endif
}

NAPI_MODULE_INIT() {
  napi_add_env_cleanup_hook(env, cleanupOnExit, NULL);
  const struct { const char *name; napi_callback cb; } fns[] = {
    { "pipe", Pipe }, { "copy", Copy }, { "release", Release },
#if defined(__aarch64__)
    { "pack", Pack }, { "accumulate", Accumulate },
#endif
#ifdef SEEK2MP4_TESTING
    { "makeTestSurface", MakeTestSurface }, { "freeTestSurface", FreeTestSurface },
#endif
  };
  for (size_t i = 0; i < sizeof fns / sizeof fns[0]; i++) {
    napi_value fn;
    napi_create_function(env, fns[i].name, NAPI_AUTO_LENGTH, fns[i].cb, NULL, &fn);
    napi_set_named_property(env, exports, fns[i].name, fn);
  }
  return exports;
}
