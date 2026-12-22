// macOS zero-copy engine: Electron IOSurface -> Metal NV12 (same Q16 BT.709 packer as cpu-acc.cjs)
// -> VideoToolbox. Pixel bytes stay in IOSurface/CVPixelBuffer memory. The marker row is H+1 and is
// not encoded. Build: node scripts/build-mac-vt.mjs
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <CoreVideo/CoreVideo.h>
#import <VideoToolbox/VideoToolbox.h>
#import <IOSurface/IOSurface.h>
#include <node_api.h>
#include <string.h>
#include <stdint.h>

static const char *kShader = R"METAL(
#include <metal_stdlib>
using namespace metal;

constant int KYR = 11966, KYG = 40254, KYB = 4064;
constant int KUR = -6596, KUG = -22189, KUB = 28785;
constant int KVR = 28784, KVG = -26145, KVB = -2639;
constant int Y_OFF = (16 << 16) + (1 << 15);
constant int C_OFF = (128 << 18) + (1 << 17);

uint3 pcg3d(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}

int dither(uint x, uint y, uint seed, uint ch) {
  uint3 v = pcg3d(uint3(x, y, seed));
  uint c = ch == 0 ? v.x : (ch == 1 ? v.y : v.z);
  return int(c % 3u) - 1;
}

int clamp8(int v) { return v < 0 ? 0 : (v > 255 ? 255 : v); }

kernel void packNv12(texture2d<float, access::read> src [[texture(0)]],
                     texture2d<float, access::write> dstY [[texture(1)]],
                     texture2d<float, access::write> dstUV [[texture(2)]],
                     constant uint &seed [[buffer(0)]],
                     uint2 gid [[thread_position_in_grid]]) {
  uint W = dstY.get_width();
  uint H = dstY.get_height();
  uint x2 = gid.x * 2u, y2 = gid.y * 2u;
  if (x2 >= W || y2 >= H) return;
  int rgb[4][3];
  uint2 p[4] = { uint2(x2, y2), uint2(x2 + 1, y2), uint2(x2, y2 + 1), uint2(x2 + 1, y2 + 1) };
  for (int i = 0; i < 4; i++) {
    float4 c = src.read(p[i]);
    int r = clamp8(int(c.r * 255.0 + 0.5) + dither(p[i].x, p[i].y, seed, 0));
    int g = clamp8(int(c.g * 255.0 + 0.5) + dither(p[i].x, p[i].y, seed, 1));
    int b = clamp8(int(c.b * 255.0 + 0.5) + dither(p[i].x, p[i].y, seed, 2));
    rgb[i][0] = r; rgb[i][1] = g; rgb[i][2] = b;
    int Y = (KYR * r + KYG * g + KYB * b + Y_OFF) >> 16;
    dstY.write(float(Y) / 255.0, p[i]);
  }
  int R = rgb[0][0] + rgb[1][0] + rgb[2][0] + rgb[3][0];
  int G = rgb[0][1] + rgb[1][1] + rgb[2][1] + rgb[3][1];
  int B = rgb[0][2] + rgb[1][2] + rgb[2][2] + rgb[3][2];
  int U = (KUR * R + KUG * G + KUB * B + C_OFF) >> 18;
  int V = (KVR * R + KVG * G + KVB * B + C_OFF) >> 18;
  dstUV.write(float4(float(U) / 255.0, float(V) / 255.0, 0.0, 1.0), gid);
}
)METAL";

struct Engine {
  id<MTLDevice> device;
  id<MTLCommandQueue> queue;
  id<MTLComputePipelineState> pipe;
  CVMetalTextureCacheRef cache;
  int W, H;
  uint32_t seed;
};

static Engine *gEngine = nullptr;

static napi_value Fail(napi_env env, const char *msg) {
  napi_value s, err;
  napi_create_string_utf8(env, msg, NAPI_AUTO_LENGTH, &s);
  napi_create_error(env, nullptr, s, &err);
  napi_throw(env, err);
  return nullptr;
}

static IOSurfaceRef SurfaceFromArg(napi_env env, napi_value v) {
  void *h = nullptr; size_t n = 0;
  if (napi_get_buffer_info(env, v, &h, &n) != napi_ok || n < sizeof(IOSurfaceRef)) return nullptr;
  IOSurfaceRef s = nullptr;
  memcpy(&s, h, sizeof s);
  return s;
}

static bool EnsureEngine(int W, int H, uint32_t seed, char *err, size_t errn) {
  if (gEngine && gEngine->W == W && gEngine->H == H && gEngine->seed == seed && gEngine->pipe) return true;
  if (gEngine) {
    if (gEngine->cache) CFRelease(gEngine->cache);
    delete gEngine;
    gEngine = nullptr;
  }
  id<MTLDevice> device = MTLCreateSystemDefaultDevice();
  if (!device) { snprintf(err, errn, "no Metal device"); return false; }
  NSError *nserr = nil;
  id<MTLLibrary> lib = [device newLibraryWithSource:[NSString stringWithUTF8String:kShader] options:nil error:&nserr];
  if (!lib) { snprintf(err, errn, "Metal compile failed: %s", nserr.localizedDescription.UTF8String); return false; }
  id<MTLFunction> fn = [lib newFunctionWithName:@"packNv12"];
  id<MTLComputePipelineState> pipe = [device newComputePipelineStateWithFunction:fn error:&nserr];
  if (!pipe) { snprintf(err, errn, "Metal pipeline failed"); return false; }
  CVMetalTextureCacheRef cache = nullptr;
  if (CVMetalTextureCacheCreate(kCFAllocatorDefault, nullptr, device, nullptr, &cache) != kCVReturnSuccess) {
    snprintf(err, errn, "CVMetalTextureCacheCreate failed");
    return false;
  }
  gEngine = new Engine{device, [device newCommandQueue], pipe, cache, W, H, seed};
  return true;
}

static CVPixelBufferRef MakeNv12(int W, int H) {
  NSDictionary *attrs = @{
    (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
    (id)kCVPixelBufferMetalCompatibilityKey: @YES,
    (id)kCVPixelBufferWidthKey: @(W),
    (id)kCVPixelBufferHeightKey: @(H),
    (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
  };
  CVPixelBufferRef pb = nullptr;
  CVPixelBufferCreate(kCFAllocatorDefault, W, H, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, (__bridge CFDictionaryRef)attrs, &pb);
  return pb;
}

// packNv12(ioSurfaceHandle, width, height, seed) -> Buffer NV12 (Y then interleaved UV). Test readback only.
static napi_value PackNv12(napi_env env, napi_callback_info info) {
  size_t argc = 4; napi_value argv[4];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 4) return Fail(env, "packNv12(handle, width, height, seed)");
  IOSurfaceRef surface = SurfaceFromArg(env, argv[0]);
  int32_t W = 0, H = 0; uint32_t seed = 0;
  napi_get_value_int32(env, argv[1], &W);
  napi_get_value_int32(env, argv[2], &H);
  napi_get_value_uint32(env, argv[3], &seed);
  if (!surface || W < 2 || H < 2 || (W & 1) || (H & 1)) return Fail(env, "bad IOSurface or size");
  char err[256];
  if (!EnsureEngine(W, H, seed, err, sizeof err)) return Fail(env, err);

  MTLTextureDescriptor *srcDesc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                  width:IOSurfaceGetWidth(surface)
                                                                                 height:IOSurfaceGetHeight(surface)
                                                                              mipmapped:NO];
  srcDesc.usage = MTLTextureUsageShaderRead;
  srcDesc.storageMode = MTLStorageModeShared;
  id<MTLTexture> src = [gEngine->device newTextureWithDescriptor:srcDesc iosurface:surface plane:0];
  if (!src) return Fail(env, "Metal IOSurface texture failed");

  CVPixelBufferRef pb = MakeNv12(W, H);
  if (!pb) return Fail(env, "NV12 CVPixelBuffer failed");
  CVMetalTextureRef yRef = nullptr, uvRef = nullptr;
  CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, gEngine->cache, pb, nullptr, MTLPixelFormatR8Unorm, W, H, 0, &yRef);
  CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, gEngine->cache, pb, nullptr, MTLPixelFormatRG8Unorm, W / 2, H / 2, 1, &uvRef);
  id<MTLTexture> yTex = yRef ? CVMetalTextureGetTexture(yRef) : nil;
  id<MTLTexture> uvTex = uvRef ? CVMetalTextureGetTexture(uvRef) : nil;
  if (!yTex || !uvTex) {
    if (yRef) CFRelease(yRef); if (uvRef) CFRelease(uvRef); CVPixelBufferRelease(pb);
    return Fail(env, "NV12 Metal texture failed");
  }

  id<MTLCommandBuffer> cmd = [gEngine->queue commandBuffer];
  id<MTLComputeCommandEncoder> enc = [cmd computeCommandEncoder];
  [enc setComputePipelineState:gEngine->pipe];
  [enc setTexture:src atIndex:0];
  [enc setTexture:yTex atIndex:1];
  [enc setTexture:uvTex atIndex:2];
  [enc setBytes:&seed length:sizeof(seed) atIndex:0];
  MTLSize grid = MTLSizeMake((NSUInteger)(W / 2), (NSUInteger)(H / 2), 1);
  NSUInteger tw = gEngine->pipe.threadExecutionWidth;
  NSUInteger th = gEngine->pipe.maxTotalThreadsPerThreadgroup / tw;
  [enc dispatchThreads:grid threadsPerThreadgroup:MTLSizeMake(tw, th, 1)];
  [enc endEncoding];
  [cmd commit];
  [cmd waitUntilCompleted];

  size_t yBytes = (size_t)W * H;
  size_t uvBytes = (size_t)W * (H / 2);
  napi_value out;
  void *dst = nullptr;
  napi_create_buffer(env, yBytes + uvBytes, &dst, &out);
  CVPixelBufferLockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);
  const uint8_t *yp = (const uint8_t *)CVPixelBufferGetBaseAddressOfPlane(pb, 0);
  const uint8_t *uvp = (const uint8_t *)CVPixelBufferGetBaseAddressOfPlane(pb, 1);
  size_t ys = CVPixelBufferGetBytesPerRowOfPlane(pb, 0);
  size_t uvs = CVPixelBufferGetBytesPerRowOfPlane(pb, 1);
  for (int y = 0; y < H; y++) memcpy((uint8_t *)dst + (size_t)y * W, yp + (size_t)y * ys, (size_t)W);
  for (int y = 0; y < H / 2; y++) memcpy((uint8_t *)dst + yBytes + (size_t)y * W, uvp + (size_t)y * uvs, (size_t)W);
  CVPixelBufferUnlockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);

  CFRelease(yRef); CFRelease(uvRef); CVPixelBufferRelease(pb);
  return out;
}

// makeTestSurface(bgraBuffer, width, height) -> Buffer holding IOSurfaceRef. Test helper.
static napi_value MakeTestSurface(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  void *src = nullptr; size_t n = 0; int32_t W = 0, H = 0;
  napi_get_buffer_info(env, argv[0], &src, &n);
  napi_get_value_int32(env, argv[1], &W);
  napi_get_value_int32(env, argv[2], &H);
  if (!src || n < (size_t)W * H * 4) return Fail(env, "bgra buffer too small");
  NSDictionary *props = @{
    (id)kIOSurfaceWidth: @(W),
    (id)kIOSurfaceHeight: @(H),
    (id)kIOSurfaceBytesPerElement: @4,
    (id)kIOSurfacePixelFormat: @((unsigned)0x42475241)
  };
  IOSurfaceRef surface = IOSurfaceCreate((__bridge CFDictionaryRef)props);
  if (!surface) return Fail(env, "IOSurfaceCreate failed");
  IOSurfaceLock(surface, 0, nullptr);
  uint8_t *dst = (uint8_t *)IOSurfaceGetBaseAddress(surface);
  size_t stride = IOSurfaceGetBytesPerRow(surface);
  for (int y = 0; y < H; y++) memcpy(dst + (size_t)y * stride, (uint8_t *)src + (size_t)y * W * 4, (size_t)W * 4);
  IOSurfaceUnlock(surface, 0, nullptr);
  napi_value out; void *buf = nullptr;
  napi_create_buffer(env, sizeof(IOSurfaceRef), &buf, &out);
  memcpy(buf, &surface, sizeof surface);
  return out;
}

static napi_value ProbeHardware(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int32_t W = 1080, H = 1920;
  if (argc >= 2) { napi_get_value_int32(env, argv[0], &W); napi_get_value_int32(env, argv[1], &H); }
  VTCompressionSessionRef session = nullptr;
  NSDictionary *spec = @{ (id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES };
  OSStatus st = VTCompressionSessionCreate(kCFAllocatorDefault, W, H, kCMVideoCodecType_H264,
                                           (__bridge CFDictionaryRef)spec, nullptr, nullptr, nullptr, nullptr, &session);
  napi_value obj; napi_create_object(env, &obj);
  napi_value vst, vhw, vok;
  napi_create_int32(env, (int32_t)st, &vst);
  napi_set_named_property(env, obj, "status", vst);
  bool hw = false;
  if (st == noErr && session) {
    CFBooleanRef flag = nullptr;
    if (VTSessionCopyProperty(session, kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, kCFAllocatorDefault, &flag) == noErr && flag) {
      hw = CFBooleanGetValue(flag);
      CFRelease(flag);
    }
    VTCompressionSessionInvalidate(session);
    CFRelease(session);
  }
  napi_get_boolean(env, hw, &vhw);
  napi_get_boolean(env, st == noErr && hw, &vok);
  napi_set_named_property(env, obj, "hardware", vhw);
  napi_set_named_property(env, obj, "ok", vok);
  return obj;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "packNv12", NAPI_AUTO_LENGTH, PackNv12, nullptr, &fn);
  napi_set_named_property(env, exports, "packNv12", fn);
  napi_create_function(env, "makeTestSurface", NAPI_AUTO_LENGTH, MakeTestSurface, nullptr, &fn);
  napi_set_named_property(env, exports, "makeTestSurface", fn);
  napi_create_function(env, "probeHardware", NAPI_AUTO_LENGTH, ProbeHardware, nullptr, &fn);
  napi_set_named_property(env, exports, "probeHardware", fn);
  return exports;
}
