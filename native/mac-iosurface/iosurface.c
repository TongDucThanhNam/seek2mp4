// macOS GPU capture for the CPU pipeline: Electron's shared-texture offscreen paint hands the
// browser process an IOSurfaceRef (Metal-composited frame). Apple Silicon has unified memory, so
// the CPU reads that surface in place; this copies it, tightly packed, into a reused Buffer.
// Replaces Chromium's software compositor and Electron's two fresh 8 MB copies per frame.
// Build: node scripts/build-mac-iosurface.mjs
#include <node_api.h>
#include <IOSurface/IOSurface.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>

// copy(handle: Buffer holding an IOSurfaceRef, dst: Buffer, x, y, w, h) -> boolean
static napi_value Copy(napi_env env, napi_callback_info info) {
  size_t argc = 6;
  napi_value argv[6], out;
  void *h = NULL, *dst = NULL;
  size_t hl = 0, dl = 0;
  int32_t x = 0, y = 0, w = 0, ht = 0;
  bool ok = false;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc == 6
      && napi_get_buffer_info(env, argv[0], &h, &hl) == napi_ok
      && napi_get_buffer_info(env, argv[1], &dst, &dl) == napi_ok
      && napi_get_value_int32(env, argv[2], &x) == napi_ok && napi_get_value_int32(env, argv[3], &y) == napi_ok
      && napi_get_value_int32(env, argv[4], &w) == napi_ok && napi_get_value_int32(env, argv[5], &ht) == napi_ok
      && hl >= sizeof(IOSurfaceRef) && x >= 0 && y >= 0 && w > 0 && ht > 0 && dl >= (size_t)w * ht * 4) {
    IOSurfaceRef s;
    memcpy(&s, h, sizeof s);
    if (s && IOSurfaceGetBytesPerElement(s) == 4
        && (size_t)x + w <= IOSurfaceGetWidth(s) && (size_t)y + ht <= IOSurfaceGetHeight(s)
        && IOSurfaceLock(s, kIOSurfaceLockReadOnly, NULL) == kIOReturnSuccess) {
      const size_t stride = IOSurfaceGetBytesPerRow(s), row = (size_t)w * 4;
      const uint8_t *src = (const uint8_t *)IOSurfaceGetBaseAddress(s) + (size_t)y * stride + (size_t)x * 4;
      if (stride == row) memcpy(dst, src, row * ht);
      else for (int32_t r = 0; r < ht; r++) memcpy((uint8_t *)dst + r * row, src + r * stride, row);
      IOSurfaceUnlock(s, kIOSurfaceLockReadOnly, NULL);
      ok = true;
    }
  }
  napi_get_boolean(env, ok, &out);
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

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "pipe", NAPI_AUTO_LENGTH, Pipe, NULL, &fn);
  napi_set_named_property(env, exports, "pipe", fn);
  napi_create_function(env, "copy", NAPI_AUTO_LENGTH, Copy, NULL, &fn);
  napi_set_named_property(env, exports, "copy", fn);
  return exports;
}
