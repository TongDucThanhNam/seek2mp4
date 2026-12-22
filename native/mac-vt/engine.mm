// macOS zero-copy engine: Electron IOSurface -> Metal NV12 (same Q16 BT.709 packer as cpu-acc.cjs)
// -> VideoToolbox -> length-prefixed H.264 samples in a file. Pixel bytes stay in IOSurface /
// CVPixelBuffer memory: per frame the CPU reads the 8 marker pixels (readMarker) and nothing else.
// The marker row is H+1 and is not encoded. electron/vt-acc.cjs drives this addon.
// Build: node scripts/build-mac-vt.mjs
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <VideoToolbox/VideoToolbox.h>
#import <IOSurface/IOSurface.h>
#include <node_api.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <map>
#include <mutex>
#include <string>
#include <vector>

static const char *kShader = R"METAL(
#include <metal_stdlib>
using namespace metal;

constant int KYR = 11966, KYG = 40254, KYB = 4064;
constant int KUR = -6596, KUG = -22189, KUB = 28785;
constant int KVR = 28784, KVG = -26145, KVB = -2639;
constant int Y_OFF = (16 << 16) + (1 << 15);
constant int C_OFF = (128 << 18) + (1 << 17);

struct Params { uint seed, x, y, w, sub, first, digest; };

uint3 pcg3d(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}

// Dithers four RGB pixels (a 2x2 block) and writes 4 Y + 1 UV. The digest is an order-independent
// hash of the NV12 frame for the still-output check.
void packBlock(thread int3 *rgb, uint2 gid, constant Params &P,
               texture2d<float, access::write> dstY, texture2d<float, access::write> dstUV,
               device atomic_uint *digest) {
  int3 s = int3(0);
  uint ys = 0;
  for (uint i = 0; i < 4; i++) {
    uint2 p = gid * 2u + uint2(i & 1u, i >> 1u);
    int3 c = clamp(rgb[i] + int3(pcg3d(uint3(p, P.seed)) % 3u) - 1, int3(0), int3(255));
    s += c;
    int Y = (KYR * c.x + KYG * c.y + KYB * c.z + Y_OFF) >> 16;
    ys |= uint(Y) << (8u * i);
    dstY.write(float4(float(Y) / 255.0), p);
  }
  int U = (KUR * s.x + KUG * s.y + KUB * s.z + C_OFF) >> 18;
  int V = (KVR * s.x + KVG * s.y + KVB * s.z + C_OFF) >> 18;
  dstUV.write(float4(float(U) / 255.0, float(V) / 255.0, 0.0, 1.0), gid);
  if (P.digest != 0u) {
    uint3 h = pcg3d(uint3(ys, uint(U) | (uint(V) << 8u), gid.x | (gid.y << 16u)));
    atomic_fetch_add_explicit(&digest[0], h.x, memory_order_relaxed);
    atomic_fetch_add_explicit(&digest[1], h.y, memory_order_relaxed);
  }
}

kernel void packNv12(texture2d<float, access::read> src [[texture(0)]],
                     texture2d<float, access::write> dstY [[texture(1)]],
                     texture2d<float, access::write> dstUV [[texture(2)]],
                     constant Params &P [[buffer(0)]],
                     device atomic_uint *digest [[buffer(2)]],
                     uint2 gid [[thread_position_in_grid]]) {
  int3 rgb[4];
  for (uint i = 0; i < 4; i++) {
    uint2 p = gid * 2u + uint2(i & 1u, i >> 1u) + uint2(P.x, P.y);
    rgb[i] = int3(src.read(p).rgb * 255.0 + 0.5);
  }
  packBlock(rgb, gid, P, dstY, dstUV, digest);
}

// Motion blur: integer subframe sums, then (sum + sub / 2) / sub, as in cpu-acc.cjs.
kernel void accumulate(texture2d<float, access::read> src [[texture(0)]],
                       constant Params &P [[buffer(0)]],
                       device ushort4 *sum [[buffer(1)]],
                       uint2 gid [[thread_position_in_grid]]) {
  ushort4 v = ushort4(src.read(gid + uint2(P.x, P.y)) * 255.0 + 0.5);
  uint i = gid.y * P.w + gid.x;
  sum[i] = P.first != 0u ? v : ushort4(sum[i] + v);
}

kernel void packSumNv12(texture2d<float, access::write> dstY [[texture(1)]],
                        texture2d<float, access::write> dstUV [[texture(2)]],
                        constant Params &P [[buffer(0)]],
                        device const ushort4 *sum [[buffer(1)]],
                        device atomic_uint *digest [[buffer(2)]],
                        uint2 gid [[thread_position_in_grid]]) {
  int3 rgb[4];
  for (uint i = 0; i < 4; i++) {
    uint2 p = gid * 2u + uint2(i & 1u, i >> 1u);
    rgb[i] = int3((uint3(sum[p.y * P.w + p.x].xyz) + (P.sub >> 1u)) / P.sub);
  }
  packBlock(rgb, gid, P, dstY, dstUV, digest);
}
)METAL";

struct Params { uint32_t seed, x, y, w, sub, first, digest; };

struct Metal {
  id<MTLDevice> device;
  id<MTLCommandQueue> queue;
  id<MTLComputePipelineState> pack, accumulate, packSum;
  CVMetalTextureCacheRef cache;
};

static Metal *gMetal = nullptr;

static std::string Format(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static std::string Format(const char *fmt, ...) {
  char buf[512];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof buf, fmt, ap);
  va_end(ap);
  return buf;
}

static bool EnsureMetal(std::string &err) {
  if (gMetal) return true;
  Metal m = {};
  m.device = MTLCreateSystemDefaultDevice();
  if (!m.device) { err = "no Metal device"; return false; }
  NSError *nserr = nil;
  id<MTLLibrary> lib = [m.device newLibraryWithSource:[NSString stringWithUTF8String:kShader] options:nil error:&nserr];
  if (!lib) { err = Format("Metal compile failed: %s", nserr.localizedDescription.UTF8String); return false; }
  m.pack = [m.device newComputePipelineStateWithFunction:[lib newFunctionWithName:@"packNv12"] error:&nserr];
  m.accumulate = [m.device newComputePipelineStateWithFunction:[lib newFunctionWithName:@"accumulate"] error:&nserr];
  m.packSum = [m.device newComputePipelineStateWithFunction:[lib newFunctionWithName:@"packSumNv12"] error:&nserr];
  m.queue = [m.device newCommandQueue];
  if (!m.pack || !m.accumulate || !m.packSum || !m.queue) { err = "Metal pipeline failed"; return false; }
  CVReturn r = CVMetalTextureCacheCreate(kCFAllocatorDefault, nullptr, m.device, nullptr, &m.cache);
  if (r != kCVReturnSuccess) { err = Format("CVMetalTextureCacheCreate failed (CVReturn %d)", (int)r); return false; }
  gMetal = new Metal(m);
  return true;
}

static NSDictionary *Nv12Attributes(int W, int H) {
  return @{
    (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
    (id)kCVPixelBufferMetalCompatibilityKey: @YES,
    (id)kCVPixelBufferWidthKey: @(W),
    (id)kCVPixelBufferHeightKey: @(H),
    (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
  };
}

// One accepted paint on its way through the GPU. Everything here lives until the command buffer ends.
struct Job {
  id<MTLCommandBuffer> cmd;
  id<MTLBuffer> digest;               // two uint32, nil when the segment is known to move
  CVPixelBufferRef pb = nullptr;      // null: this paint only adds a subframe
  CVMetalTextureRef y = nullptr, uv = nullptr;
  int frame = 0;
};

static void FreeJob(Job &j) {
  if (j.y) CFRelease(j.y);
  if (j.uv) CFRelease(j.uv);
  if (j.pb) CVPixelBufferRelease(j.pb);
  j = Job();
}

static void Dispatch(id<MTLComputeCommandEncoder> enc, id<MTLComputePipelineState> pipe, int w, int h) {
  NSUInteger tw = pipe.threadExecutionWidth;
  NSUInteger th = pipe.maxTotalThreadsPerThreadgroup / tw;
  [enc setComputePipelineState:pipe];
  [enc dispatchThreads:MTLSizeMake((NSUInteger)w, (NSUInteger)h, 1) threadsPerThreadgroup:MTLSizeMake(tw, th, 1)];
}

// Encodes and commits one paint: IOSurface -> NV12 in j.pb, or IOSurface -> subframe sum (-> j.pb).
static bool CommitPaint(Job &j, IOSurfaceRef surface, const Params &p, int W, int H, id<MTLBuffer> sum, std::string &err) {
  if (IOSurfaceGetBytesPerElement(surface) != 4 || (size_t)p.x + W > IOSurfaceGetWidth(surface)
      || (size_t)p.y + H > IOSurfaceGetHeight(surface)) {
    err = "the captured IOSurface is not a BGRA frame of the page size";
    return false;
  }
  MTLTextureDescriptor *desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                              width:IOSurfaceGetWidth(surface)
                                                                             height:IOSurfaceGetHeight(surface)
                                                                          mipmapped:NO];
  desc.usage = MTLTextureUsageShaderRead;
  desc.storageMode = MTLStorageModeShared;
  id<MTLTexture> src = [gMetal->device newTextureWithDescriptor:desc iosurface:surface plane:0];
  if (!src) { err = "Metal IOSurface texture failed"; return false; }
  id<MTLTexture> yTex = nil, uvTex = nil;
  if (j.pb) {
    CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, gMetal->cache, j.pb, nullptr, MTLPixelFormatR8Unorm, W, H, 0, &j.y);
    CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, gMetal->cache, j.pb, nullptr, MTLPixelFormatRG8Unorm, W / 2, H / 2, 1, &j.uv);
    yTex = j.y ? CVMetalTextureGetTexture(j.y) : nil;
    uvTex = j.uv ? CVMetalTextureGetTexture(j.uv) : nil;
    const uint32_t zero[2] = {0, 0};
    j.digest = [gMetal->device newBufferWithBytes:zero length:sizeof zero options:MTLResourceStorageModeShared];
    if (!yTex || !uvTex || !j.digest) { err = "NV12 Metal texture failed"; return false; }
  }
  j.cmd = [gMetal->queue commandBuffer];
  id<MTLComputeCommandEncoder> enc = [j.cmd computeCommandEncoder];
  if (!enc) { err = "Metal command buffer failed"; return false; }
  [enc setBytes:&p length:sizeof p atIndex:0];
  [enc setTexture:src atIndex:0];
  if (sum) {
    [enc setBuffer:sum offset:0 atIndex:1];
    Dispatch(enc, gMetal->accumulate, W, H);
  }
  if (j.pb) {
    [enc setTexture:yTex atIndex:1];
    [enc setTexture:uvTex atIndex:2];
    [enc setBuffer:j.digest offset:0 atIndex:2];
    Dispatch(enc, sum ? gMetal->packSum : gMetal->pack, W / 2, H / 2);
  }
  [enc endEncoding];
  [j.cmd commit];
  return true;
}

// 53 bits, so the value survives a JavaScript number.
static uint64_t ReadDigest(const Job &j) {
  const uint32_t *d = (const uint32_t *)j.digest.contents;
  return (uint64_t)d[0] | ((uint64_t)(d[1] & 0x1FFFFFu) << 32);
}

// ---- Encoder --------------------------------------------------------------------------------------

static const size_t kMaxPacking = 3;    // paints on the GPU; Electron's texture pool holds 10
static const int kMaxEncoding = 12;     // frames inside VideoToolbox

struct Engine {
  int W = 0, H = 0, sub = 1, qp = 14;
  uint32_t seed = 0;
  double fps = 60;
  id<MTLBuffer> sum;                    // sub > 1: ushort4 per pixel, GPU only

  // Main thread only.
  std::deque<Job> jobs;                 // committed paints, oldest first
  int released = 0;                     // paints whose IOSurface Metal has finished with
  int submitted = 0;                    // frames of this segment given to Metal
  bool sessionUsed = false;
  VTCompressionSessionRef session = nullptr;
  int stillFrames = 0;
  uint64_t stillFirst = 0;
  bool stillVaries = false;

  // Shared with VideoToolbox's output thread.
  std::mutex mu;
  std::condition_variable cv;
  int encoding = 0;
  std::string err;
  std::vector<uint8_t> sps, pps, scratch;
  std::vector<uint32_t> sizes, sync;    // sync: 1-based sample numbers, as in stss
  uint64_t bytes = 0, pos = 0;
  int fd = -1;
  std::string path;
};

static std::map<int, Engine *> gEngines;
static int gNextEngine = 1;

static void SetError(Engine *e, const std::string &msg) {
  std::lock_guard<std::mutex> lk(e->mu);
  if (e->err.empty()) e->err = msg;
}

static std::string GetError(Engine *e) {
  std::lock_guard<std::mutex> lk(e->mu);
  return e->err;
}

static bool ReadParameterSet(CMFormatDescriptionRef fmt, size_t index, std::vector<uint8_t> &out, std::string &err) {
  const uint8_t *data = nullptr;
  size_t size = 0, count = 0;
  int prefix = 0;
  OSStatus st = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, index, &data, &size, &count, &prefix);
  if (st != noErr || !data) { err = Format("VideoToolbox gave no SPS/PPS (OSStatus %d)", (int)st); return false; }
  if (count != 2 || prefix != 4) { err = Format("unsupported H.264 layout: %zu parameter sets, %d-byte NAL lengths", count, prefix); return false; }
  out.assign(data, data + size);
  return true;
}

// e->mu is held. VideoToolbox already emits length-prefixed NALs, so a sample is written as it is.
static bool AppendSample(Engine *e, int frame, CMSampleBufferRef sample, std::string &err) {
  if ((size_t)frame != e->sizes.size()) { err = Format("VideoToolbox returned frame %d, expected %zu", frame, e->sizes.size()); return false; }
  bool sync = true;
  CFArrayRef att = CMSampleBufferGetSampleAttachmentsArray(sample, false);
  if (att && CFArrayGetCount(att) > 0) {
    const void *notSync = nullptr;
    if (CFDictionaryGetValueIfPresent((CFDictionaryRef)CFArrayGetValueAtIndex(att, 0), kCMSampleAttachmentKey_NotSync, &notSync)) {
      sync = !CFBooleanGetValue((CFBooleanRef)notSync);
    }
  }
  if (frame == 0) {
    if (!sync) { err = "the first frame of the segment is not an IDR frame"; return false; }
    CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sample);
    if (!ReadParameterSet(fmt, 0, e->sps, err) || !ReadParameterSet(fmt, 1, e->pps, err)) return false;
  }
  CMBlockBufferRef data = CMSampleBufferGetDataBuffer(sample);
  const size_t n = data ? CMBlockBufferGetDataLength(data) : 0;
  if (n == 0) { err = "VideoToolbox returned an empty frame"; return false; }
  e->scratch.resize(n);
  OSStatus st = CMBlockBufferCopyDataBytes(data, 0, n, e->scratch.data());
  if (st != noErr) { err = Format("CMBlockBufferCopyDataBytes failed (OSStatus %d)", (int)st); return false; }
  for (size_t off = 0; off < n;) {
    ssize_t w = pwrite(e->fd, e->scratch.data() + off, n - off, (off_t)(e->pos + off));
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) { err = Format("writing %s failed: %s", e->path.c_str(), strerror(errno)); return false; }
    off += (size_t)w;
  }
  e->pos += n;
  e->bytes += n;
  e->sizes.push_back((uint32_t)n);
  if (sync) e->sync.push_back((uint32_t)e->sizes.size());
  return true;
}

static void OnEncoded(void *refcon, void *frameRef, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
  Engine *e = (Engine *)refcon;
  std::lock_guard<std::mutex> lk(e->mu);
  e->encoding--;
  if (e->err.empty()) {
    std::string err;
    if (status != noErr) e->err = Format("VideoToolbox encode failed (OSStatus %d)", (int)status);
    else if (!sample || (flags & kVTEncodeInfo_FrameDropped)) e->err = "VideoToolbox dropped a frame";
    else if (!AppendSample(e, (int)(intptr_t)frameRef, sample, err)) e->err = err;
  }
  e->cv.notify_all();
}

// Hardware or an error: Apple's software encoder is never accepted.
static OSStatus CreateHardwareSession(int W, int H, NSDictionary *source, VTCompressionOutputCallback cb, void *refcon,
                                      VTCompressionSessionRef *out, bool *hardware) {
  *out = nullptr;
  *hardware = false;
  NSDictionary *spec = @{ (id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES };
  OSStatus st = VTCompressionSessionCreate(kCFAllocatorDefault, W, H, kCMVideoCodecType_H264, (__bridge CFDictionaryRef)spec,
                                           (__bridge CFDictionaryRef)source, nullptr, cb, refcon, out);
  if (st != noErr || !*out) return st;
  CFBooleanRef flag = nullptr;
  if (VTSessionCopyProperty(*out, kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, kCFAllocatorDefault, &flag) == noErr && flag) {
    *hardware = CFBooleanGetValue(flag);
    CFRelease(flag);
  }
  return st;
}

static void CloseSession(Engine *e) {
  if (!e->session) return;
  VTCompressionSessionCompleteFrames(e->session, kCMTimeInvalid);
  VTCompressionSessionInvalidate(e->session);
  CFRelease(e->session);
  e->session = nullptr;
}

// One session per segment, so a segment does not depend on what the same worker encoded before it.
static bool OpenSession(Engine *e, std::string &err) {
  bool hardware = false;
  OSStatus st = CreateHardwareSession(e->W, e->H, Nv12Attributes(e->W, e->H), OnEncoded, e, &e->session, &hardware);
  if (st != noErr || !e->session || !hardware) {
    CloseSession(e);
    err = Format("no hardware H.264 encoder for %dx%d (OSStatus %d)", e->W, e->H, (int)st);
    return false;
  }
  // VideoToolbox has no constant QP. 100 - 2 * qp is the quality scale --encoder vt has used with ffmpeg.
  const double quality = fmax(1, fmin(100, 100 - 2 * e->qp)) / 100;
  NSDictionary *props = @{
    (id)kVTCompressionPropertyKey_RealTime: @NO,
    (id)kVTCompressionPropertyKey_ProfileLevel: (id)kVTProfileLevel_H264_High_AutoLevel,
    (id)kVTCompressionPropertyKey_AllowFrameReordering: @NO,
    (id)kVTCompressionPropertyKey_ExpectedFrameRate: @(e->fps),
    (id)kVTCompressionPropertyKey_Quality: @(quality),
    (id)kVTCompressionPropertyKey_ColorPrimaries: (id)kCVImageBufferColorPrimaries_ITU_R_709_2,
    (id)kVTCompressionPropertyKey_TransferFunction: (id)kCVImageBufferTransferFunction_ITU_R_709_2,
    (id)kVTCompressionPropertyKey_YCbCrMatrix: (id)kCVImageBufferYCbCrMatrix_ITU_R_709_2
  };
  for (NSString *key in props) {
    st = VTSessionSetProperty(e->session, (__bridge CFStringRef)key, (__bridge CFTypeRef)props[key]);
    if (st != noErr) {
      CloseSession(e);
      err = Format("VideoToolbox rejected %s (OSStatus %d)", key.UTF8String, (int)st);
      return false;
    }
  }
  e->sessionUsed = false;
  return true;
}

static void EncodeFrame(Engine *e, const Job &j) {
  {
    std::unique_lock<std::mutex> lk(e->mu);
    if (!e->cv.wait_for(lk, std::chrono::seconds(20), [&] { return e->encoding < kMaxEncoding || !e->err.empty(); })) {
      e->err = "VideoToolbox returned no frame for 20 s";
    }
    if (!e->err.empty()) return;
    e->encoding++;
  }
  // Not under the lock: VideoToolbox may call OnEncoded before EncodeFrame returns.
  const int32_t scale = (int32_t)lround(e->fps * 1000);
  NSDictionary *first = @{ (id)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES };
  OSStatus st = VTCompressionSessionEncodeFrame(e->session, j.pb, CMTimeMake((int64_t)j.frame * 1000, scale), CMTimeMake(1000, scale),
                                                j.frame == 0 ? (__bridge CFDictionaryRef)first : nullptr, (void *)(intptr_t)j.frame, nullptr);
  if (st != noErr) {
    std::lock_guard<std::mutex> lk(e->mu);
    e->encoding--;
    if (e->err.empty()) e->err = Format("VTCompressionSessionEncodeFrame failed (OSStatus %d)", (int)st);
  }
}

// Hands finished NV12 frames to VideoToolbox in paint order. Waits while more than `keep` are on the GPU.
static void Pump(Engine *e, size_t keep) {
  while (!e->jobs.empty()) {
    Job &j = e->jobs.front();
    if (e->jobs.size() > keep) [j.cmd waitUntilCompleted];
    const MTLCommandBufferStatus status = j.cmd.status;
    if (status != MTLCommandBufferStatusCompleted && status != MTLCommandBufferStatusError) return;
    if (status == MTLCommandBufferStatusError) {
      SetError(e, Format("Metal NV12 pass failed: %s", j.cmd.error.localizedDescription.UTF8String));
    } else if (j.pb) {
      if (!e->stillVaries) {
        const uint64_t d = ReadDigest(j);
        if (e->stillFrames == 0) e->stillFirst = d;
        if (d == e->stillFirst) e->stillFrames++;
        else e->stillVaries = true;
      }
      EncodeFrame(e, j);
    }
    FreeJob(j);
    e->jobs.pop_front();
    e->released++;
  }
}

static void CloseFile(Engine *e) {
  if (e->fd >= 0 && close(e->fd) != 0) SetError(e, Format("closing %s failed: %s", e->path.c_str(), strerror(errno)));
  e->fd = -1;
  e->path.clear();
}

// Drops whatever an aborted segment left behind. The error keeps late frames out of the file.
static void DropSegment(Engine *e) {
  SetError(e, "segment dropped");
  for (Job &j : e->jobs) { [j.cmd waitUntilCompleted]; FreeJob(j); }
  e->jobs.clear();
  if (e->sessionUsed) CloseSession(e);
}

static bool BeginSegment(Engine *e, int frames, const std::string &path, double offset, std::string &err) {
  DropSegment(e);
  if (!e->session && !OpenSession(e, err)) return false;
  e->sessionUsed = true;
  // No callback can run from here on until the first EncodeFrame, so the shared state needs no lock.
  e->released = e->submitted = e->stillFrames = e->encoding = 0;
  e->stillVaries = false;
  e->err.clear();
  e->sps.clear(); e->pps.clear(); e->sizes.clear(); e->sync.clear();
  e->bytes = 0;
  if (e->fd < 0 || e->path != path) {
    CloseFile(e);
    if (offset < 0) { err = "the direct MP4 file is not open"; return false; }
    e->fd = open(path.c_str(), O_WRONLY | O_CREAT | O_CLOEXEC, 0644);
    if (e->fd < 0) { err = Format("cannot open %s: %s", path.c_str(), strerror(errno)); return false; }
    e->path = path;
  }
  if (offset >= 0) e->pos = (uint64_t)offset;
  OSStatus st = VTSessionSetProperty(e->session, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFTypeRef)@(frames));
  if (st == noErr) st = VTCompressionSessionPrepareToEncodeFrames(e->session);
  if (st != noErr) { err = Format("VideoToolbox session setup failed (OSStatus %d)", (int)st); return false; }
  return true;
}

static bool SubmitPaint(Engine *e, IOSurfaceRef surface, int x, int y, int subIndex, std::string &err) {
  Job j;
  if (subIndex == e->sub - 1) {
    CVPixelBufferPoolRef pool = e->session ? VTCompressionSessionGetPixelBufferPool(e->session) : nullptr;
    CVReturn r = pool ? CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &j.pb) : kCVReturnInvalidArgument;
    if (r != kCVReturnSuccess) { err = Format("no NV12 buffer from the VideoToolbox pool (CVReturn %d)", (int)r); return false; }
    // Tagged like the session, or VideoToolbox would convert the frame.
    CVBufferSetAttachment(j.pb, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(j.pb, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(j.pb, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  }
  const Params p = { e->seed, (uint32_t)x, (uint32_t)y, (uint32_t)e->W, (uint32_t)e->sub, subIndex == 0, !e->stillVaries };
  if (!CommitPaint(j, surface, p, e->W, e->H, e->sum, err)) { FreeJob(j); return false; }
  if (j.pb) j.frame = e->submitted++;
  e->jobs.push_back(j);
  Pump(e, kMaxPacking);
  err = GetError(e);
  return err.empty();
}

// ---- Node-API -------------------------------------------------------------------------------------

static napi_value Fail(napi_env env, const char *msg) {
  napi_throw_error(env, nullptr, msg);
  return nullptr;
}

static napi_value Int(napi_env env, int32_t v) { napi_value o; napi_create_int32(env, v, &o); return o; }
static napi_value Num(napi_env env, double v) { napi_value o; napi_create_double(env, v, &o); return o; }
static napi_value Bool(napi_env env, bool v) { napi_value o; napi_get_boolean(env, v, &o); return o; }
static napi_value Str(napi_env env, const std::string &s) { napi_value o; napi_create_string_utf8(env, s.c_str(), s.size(), &o); return o; }
static napi_value Buf(napi_env env, const void *data, size_t n) { napi_value o; napi_create_buffer_copy(env, n, n ? data : "", nullptr, &o); return o; }
static void Set(napi_env env, napi_value obj, const char *key, napi_value v) { napi_set_named_property(env, obj, key, v); }

static napi_value Result(napi_env env, const std::string &err) {
  napi_value o;
  napi_create_object(env, &o);
  Set(env, o, "ok", Bool(env, err.empty()));
  if (!err.empty()) Set(env, o, "error", Str(env, err));
  return o;
}

struct Args {
  napi_env env;
  size_t n = 10;
  napi_value v[10];
  Args(napi_env e, napi_callback_info info) : env(e) { napi_get_cb_info(e, info, &n, v, nullptr, nullptr); }
  double num(size_t i, double dflt = 0) const { double d = dflt; if (i < n) napi_get_value_double(env, v[i], &d); return d; }
  bool flag(size_t i) const { bool b = false; if (i < n) napi_get_value_bool(env, v[i], &b); return b; }
  std::string str(size_t i) const {
    size_t len = 0;
    if (i >= n || napi_get_value_string_utf8(env, v[i], nullptr, 0, &len) != napi_ok) return "";
    std::string s(len + 1, '\0');
    napi_get_value_string_utf8(env, v[i], &s[0], len + 1, &len);
    s.resize(len);
    return s;
  }
  Engine *engine() const { auto it = gEngines.find((int)num(0)); return it == gEngines.end() ? nullptr : it->second; }
};

static IOSurfaceRef SurfaceFromArg(napi_env env, napi_value v) {
  void *h = nullptr; size_t n = 0;
  if (napi_get_buffer_info(env, v, &h, &n) != napi_ok || n < sizeof(IOSurfaceRef)) return nullptr;
  IOSurfaceRef s = nullptr;
  memcpy(&s, h, sizeof s);
  return s;
}

// createEngine(width, height, subframes, seed, fps, qp) -> { ok, id } | { ok: false, error }
static napi_value CreateEngine(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Args a(env, info);
    Engine *e = new Engine();
    e->W = (int)a.num(0); e->H = (int)a.num(1); e->sub = (int)a.num(2, 1);
    e->seed = (uint32_t)a.num(3); e->fps = a.num(4, 60); e->qp = (int)a.num(5, 14);
    std::string err;
    if (e->W < 2 || e->H < 2 || (e->W & 1) || (e->H & 1) || e->sub < 1 || e->sub > 257 || !(e->fps > 0)) err = "bad frame size, subframes or fps";
    if (err.empty() && EnsureMetal(err) && e->sub > 1) {
      e->sum = [gMetal->device newBufferWithLength:(NSUInteger)e->W * e->H * 8 options:MTLResourceStorageModePrivate];
      if (!e->sum) err = "no GPU memory for the subframe sum";
    }
    if (err.empty()) OpenSession(e, err);
    napi_value out = Result(env, err);
    if (!err.empty()) { delete e; return out; }
    gEngines[gNextEngine] = e;
    Set(env, out, "id", Int(env, gNextEngine++));
    return out;
  }
}

// beginSegment(id, frames, path, offset) -> { ok, error? }. offset < 0 continues in the open file.
static napi_value JsBeginSegment(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Args a(env, info);
    Engine *e = a.engine();
    std::string err;
    if (!e) err = "unknown engine";
    else BeginSegment(e, (int)a.num(1), a.str(2), a.num(3, -1), err);
    return Result(env, err);
  }
}

// readMarker(ioSurface, x, y) -> 24-bit marker, -1 when the 8 pixels differ, -2 when unreadable.
// The lock also waits for Chromium's GPU work on the surface, so Metal then reads a finished frame.
static napi_value ReadMarker(napi_env env, napi_callback_info info) {
  Args a(env, info);
  IOSurfaceRef s = a.n > 0 ? SurfaceFromArg(env, a.v[0]) : nullptr;
  const int x = (int)a.num(1), y = (int)a.num(2);
  if (!s || x < 0 || y < 0 || IOSurfaceGetBytesPerElement(s) != 4 || (size_t)x + 8 > IOSurfaceGetWidth(s)
      || (size_t)y >= IOSurfaceGetHeight(s) || IOSurfaceLock(s, kIOSurfaceLockReadOnly, nullptr) != kIOReturnSuccess) return Int(env, -2);
  uint8_t px[32];
  memcpy(px, (const uint8_t *)IOSurfaceGetBaseAddress(s) + (size_t)y * IOSurfaceGetBytesPerRow(s) + (size_t)x * 4, sizeof px);
  IOSurfaceUnlock(s, kIOSurfaceLockReadOnly, nullptr);
  for (int i = 4; i < 32; i++) if ((i & 3) != 3 && px[i] != px[i & 3]) return Int(env, -1);
  return Int(env, px[2] | (px[1] << 8) | (px[0] << 16));
}

// submitPaint(id, ioSurface, x, y, subframeIndex) -> { ok, error? }. The caller keeps the IOSurface until
// pollReleases has counted this paint.
static napi_value JsSubmitPaint(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Args a(env, info);
    Engine *e = a.engine();
    IOSurfaceRef s = a.n > 1 ? SurfaceFromArg(env, a.v[1]) : nullptr;
    std::string err;
    if (!e || !s) err = "unknown engine or IOSurface";
    else SubmitPaint(e, s, (int)a.num(2), (int)a.num(3), (int)a.num(4), err);
    return Result(env, err);
  }
}

// pollReleases(id, wait) -> number of paints, oldest first, whose IOSurface can be released.
static napi_value PollReleases(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Args a(env, info);
    Engine *e = a.engine();
    if (!e) return Int(env, 0);
    Pump(e, a.flag(1) ? 0 : e->jobs.size());
    const int n = e->released;
    e->released = 0;
    return Int(env, n);
  }
}

// finishSegment(id, closeFile) -> the fields finishNvencSegment of seek2mp4_gpu.cpp returns for outMode 1.
static napi_value FinishSegment(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Args a(env, info);
    Engine *e = a.engine();
    if (!e) return Result(env, "unknown engine");
    Pump(e, 0);
    OSStatus st = e->session ? VTCompressionSessionCompleteFrames(e->session, kCMTimeInvalid) : kVTInvalidSessionErr;
    if (st != noErr) SetError(e, Format("VTCompressionSessionCompleteFrames failed (OSStatus %d)", (int)st));
    CloseSession(e);
    if (a.flag(1)) CloseFile(e);
    CVMetalTextureCacheFlush(gMetal->cache, 0);
    std::string err = GetError(e);
    if (err.empty() && (e->sizes.empty() || e->sizes.size() != (size_t)e->submitted)) {
      err = Format("VideoToolbox returned %zu of %d frames", e->sizes.size(), e->submitted);
    }
    napi_value out = Result(env, err);
    Set(env, out, "outMode", Int(env, 1));
    Set(env, out, "inMemory", Bool(env, false));
    Set(env, out, "bytes", Num(env, (double)e->bytes));
    Set(env, out, "stillFrames", Int(env, e->stillFrames));
    Set(env, out, "stillDigest", Num(env, e->stillFrames > 0 && !e->stillVaries ? (double)e->stillFirst : -1));
    if (!err.empty()) return out;
    Set(env, out, "sps", Buf(env, e->sps.data(), e->sps.size()));
    Set(env, out, "pps", Buf(env, e->pps.data(), e->pps.size()));
    Set(env, out, "sampleSizes", Buf(env, e->sizes.data(), e->sizes.size() * 4));
    Set(env, out, "syncSamples", Buf(env, e->sync.data(), e->sync.size() * 4));
    Set(env, out, "mdatBytes", Num(env, (double)e->bytes));
    Set(env, out, "directEndOffset", Num(env, (double)e->pos));
    return out;
  }
}

static napi_value DestroyEngine(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Args a(env, info);
    Engine *e = a.engine();
    if (e) {
      gEngines.erase((int)a.num(0));
      DropSegment(e);
      CloseSession(e);
      CloseFile(e);
      delete e;
    }
    return nullptr;
  }
}

// probeHardware(width, height) -> { status, hardware, ok }
static napi_value ProbeHardware(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Args a(env, info);
    VTCompressionSessionRef session = nullptr;
    bool hw = false;
    OSStatus st = CreateHardwareSession((int)a.num(0, 1080), (int)a.num(1, 1920), nil, nullptr, nullptr, &session, &hw);
    if (session) { VTCompressionSessionInvalidate(session); CFRelease(session); }
    napi_value obj;
    napi_create_object(env, &obj);
    Set(env, obj, "status", Int(env, (int32_t)st));
    Set(env, obj, "hardware", Bool(env, hw));
    Set(env, obj, "ok", Bool(env, st == noErr && hw));
    return obj;
  }
}

// ---- Test helpers: the only functions here that lock pixel memory -----------------------------------

// packNv12(ioSurface | [subframe ioSurfaces], width, height, seed, x = 0, y = 0) -> Buffer NV12 (Y, then
// interleaved UV) with a `digest` property. Runs the encoder's own Metal pass and reads the result back.
static napi_value PackNv12(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Args a(env, info);
    if (a.n < 4) return Fail(env, "packNv12(ioSurface | ioSurfaces, width, height, seed, x, y)");
    const int W = (int)a.num(1), H = (int)a.num(2);
    std::vector<IOSurfaceRef> surfaces;
    bool isArray = false;
    napi_is_array(env, a.v[0], &isArray);
    uint32_t count = 1;
    if (isArray) napi_get_array_length(env, a.v[0], &count);
    for (uint32_t i = 0; i < count; i++) {
      napi_value item = a.v[0];
      if (isArray) napi_get_element(env, a.v[0], i, &item);
      surfaces.push_back(SurfaceFromArg(env, item));
      if (!surfaces.back()) return Fail(env, "bad IOSurface");
    }
    if (count < 1 || W < 2 || H < 2 || (W & 1) || (H & 1)) return Fail(env, "bad size");
    std::string err;
    if (!EnsureMetal(err)) return Fail(env, err.c_str());
    id<MTLBuffer> sum = count > 1 ? [gMetal->device newBufferWithLength:(NSUInteger)W * H * 8 options:MTLResourceStorageModePrivate] : nil;
    Job j;
    for (uint32_t i = 0; i < count; i++) {
      if (i == count - 1) CVPixelBufferCreate(kCFAllocatorDefault, W, H, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, (__bridge CFDictionaryRef)Nv12Attributes(W, H), &j.pb);
      if (i == count - 1 && !j.pb) return Fail(env, "NV12 CVPixelBuffer failed");
      const Params p = { (uint32_t)a.num(3), (uint32_t)a.num(4), (uint32_t)a.num(5), (uint32_t)W, count, i == 0, 1 };
      if (!CommitPaint(j, surfaces[i], p, W, H, sum, err)) { FreeJob(j); return Fail(env, err.c_str()); }
      [j.cmd waitUntilCompleted];
    }
    const size_t yBytes = (size_t)W * H;
    napi_value out;
    void *dst = nullptr;
    napi_create_buffer(env, yBytes + yBytes / 2, &dst, &out);
    CVPixelBufferLockBaseAddress(j.pb, kCVPixelBufferLock_ReadOnly);
    for (int plane = 0; plane < 2; plane++) {
      const uint8_t *src = (const uint8_t *)CVPixelBufferGetBaseAddressOfPlane(j.pb, plane);
      const size_t stride = CVPixelBufferGetBytesPerRowOfPlane(j.pb, plane);
      uint8_t *to = (uint8_t *)dst + (plane ? yBytes : 0);
      for (int row = 0; row < (plane ? H / 2 : H); row++) memcpy(to + (size_t)row * W, src + (size_t)row * stride, (size_t)W);
    }
    CVPixelBufferUnlockBaseAddress(j.pb, kCVPixelBufferLock_ReadOnly);
    Set(env, out, "digest", Num(env, (double)ReadDigest(j)));
    FreeJob(j);
    return out;
  }
}

// makeTestSurface(bgraBuffer, width, height) -> Buffer holding IOSurfaceRef.
static napi_value MakeTestSurface(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Args a(env, info);
    void *src = nullptr; size_t n = 0;
    const int W = (int)a.num(1), H = (int)a.num(2);
    if (a.n > 0) napi_get_buffer_info(env, a.v[0], &src, &n);
    if (!src || W < 1 || H < 1 || n < (size_t)W * H * 4) return Fail(env, "bgra buffer too small");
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
    const size_t stride = IOSurfaceGetBytesPerRow(surface);
    for (int y = 0; y < H; y++) memcpy(dst + (size_t)y * stride, (uint8_t *)src + (size_t)y * W * 4, (size_t)W * 4);
    IOSurfaceUnlock(surface, 0, nullptr);
    return Buf(env, &surface, sizeof surface);
  }
}

NAPI_MODULE_INIT() {
  const struct { const char *name; napi_callback cb; } fns[] = {
    {"probeHardware", ProbeHardware},
    {"createEngine", CreateEngine},
    {"beginSegment", JsBeginSegment},
    {"readMarker", ReadMarker},
    {"submitPaint", JsSubmitPaint},
    {"pollReleases", PollReleases},
    {"finishSegment", FinishSegment},
    {"destroyEngine", DestroyEngine},
    {"packNv12", PackNv12},
    {"makeTestSurface", MakeTestSurface}
  };
  for (const auto &f : fns) {
    napi_value fn;
    napi_create_function(env, f.name, NAPI_AUTO_LENGTH, f.cb, nullptr, &fn);
    napi_set_named_property(env, exports, f.name, fn);
  }
  return exports;
}
