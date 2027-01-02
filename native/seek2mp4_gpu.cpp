#define NOMINMAX
// Native Direct3D 11 + HLSL Compute + Direct NVENC (nvEncodeAPI64.dll) engine for seek2mp4.
// Supports multiple isolated Engine instances in one Electron process (sharing one ID3D11Device,
// one dedicated lightweight marker-readback device, and compiled HLSL compute shaders).
// Zero-copy path: Electron NT shared D3D11 texture -> HLSL Compute (PCG3D dither + BT.709 NV12)
// -> NVENC hardware H.264 directly in VRAM -> Annex-B .h264 segment file (zero PCIe YUV round-trip).
// Fallback path (x264 / non-NVIDIA / tiny dims): HLSL Compute YUV420p -> 6-slot async staging ring.

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d11_1.h>
#include <d3d11_4.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <string>
#include <vector>
#include <deque>
#include <memory>
#include <unordered_map>
#include <algorithm>
#include <thread>
#include <mutex>
#include <condition_variable>
#include <atomic>
#include <chrono>
#include <ctype.h>
#include <d3d10.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mferror.h>
#include <mftransform.h>
#include <codecapi.h>
#include <strmif.h>
#include <propvarutil.h>
#include <shlobj.h>
#include "nvenc_min.h"
#include "nvof_min.h"
#include "amf_min.h"
#ifdef USE_PRECOMPILED_DXBC
#include "shaders_dxbc.h"
#endif

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "mfplat.lib")
#pragma comment(lib, "mfreadwrite.lib")
#pragma comment(lib, "mfuuid.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "shell32.lib")
#ifndef USE_PRECOMPILED_DXBC
#pragma comment(lib, "d3dcompiler.lib")
#endif

typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef int napi_status;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
#define NAPI_AUTO_LENGTH ((size_t)-1)

typedef napi_status (*fn_napi_create_function)(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
typedef napi_status (*fn_napi_set_named_property)(napi_env, napi_value, const char*, napi_value);
typedef napi_status (*fn_napi_get_named_property)(napi_env, napi_value, const char*, napi_value*);
typedef napi_status (*fn_napi_get_cb_info)(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
typedef napi_status (*fn_napi_get_value_int32)(napi_env, napi_value, int32_t*);
typedef napi_status (*fn_napi_get_value_uint32)(napi_env, napi_value, uint32_t*);
typedef napi_status (*fn_napi_get_value_bool)(napi_env, napi_value, bool*);
typedef napi_status (*fn_napi_get_value_double)(napi_env, napi_value, double*);
typedef napi_status (*fn_napi_get_value_string_utf8)(napi_env, napi_value, char*, size_t, size_t*);
typedef napi_status (*fn_napi_create_array_with_length)(napi_env, size_t, napi_value*);
typedef napi_status (*fn_napi_get_array_length)(napi_env, napi_value, uint32_t*);
typedef napi_status (*fn_napi_get_element)(napi_env, napi_value, uint32_t, napi_value*);
typedef napi_status (*fn_napi_set_element)(napi_env, napi_value, uint32_t, napi_value);
typedef napi_status (*fn_napi_get_buffer_info)(napi_env, napi_value, void**, size_t*);
typedef napi_status (*fn_napi_create_buffer_copy)(napi_env, size_t, const void*, void**, napi_value*);
typedef napi_status (*fn_napi_create_int32)(napi_env, int32_t, napi_value*);
typedef napi_status (*fn_napi_create_double)(napi_env, double, napi_value*);
typedef napi_status (*fn_napi_get_boolean)(napi_env, bool, napi_value*);
typedef napi_status (*fn_napi_create_string_utf8)(napi_env, const char*, size_t, napi_value*);
typedef napi_status (*fn_napi_create_object)(napi_env, napi_value*);
typedef napi_status (*fn_napi_throw_error)(napi_env, const char*, const char*);
typedef struct napi_threadsafe_function__* napi_threadsafe_function;
typedef void (*napi_threadsafe_function_call_js)(napi_env env, napi_value js_callback, void* context, void* data);
typedef void (*napi_finalize)(napi_env env, void* finalize_data, void* finalize_hint);
typedef enum { napi_tsfn_nonblocking = 0, napi_tsfn_blocking = 1 } napi_threadsafe_function_call_mode;
typedef enum { napi_tsfn_release = 0, napi_tsfn_abort = 1 } napi_threadsafe_function_release_mode;
typedef napi_status (*fn_napi_create_uint32)(napi_env, uint32_t, napi_value*);
typedef napi_status (*fn_napi_get_undefined)(napi_env, napi_value*);
typedef napi_status (*fn_napi_call_function)(napi_env, napi_value, napi_value, size_t, const napi_value*, napi_value*);
typedef napi_status (*fn_napi_create_threadsafe_function)(napi_env, napi_value, napi_value, napi_value, size_t, size_t, void*, napi_finalize, void*, napi_threadsafe_function_call_js, napi_threadsafe_function*);
typedef napi_status (*fn_napi_call_threadsafe_function)(napi_threadsafe_function, void*, napi_threadsafe_function_call_mode);
typedef napi_status (*fn_napi_release_threadsafe_function)(napi_threadsafe_function, napi_threadsafe_function_release_mode);
typedef struct napi_deferred__* napi_deferred;
typedef struct napi_async_work__* napi_async_work;
typedef void (*napi_async_execute_callback)(napi_env env, void* data);
typedef void (*napi_async_complete_callback)(napi_env env, napi_status status, void* data);
typedef napi_status (*fn_napi_create_promise)(napi_env, napi_deferred*, napi_value*);
typedef napi_status (*fn_napi_resolve_deferred)(napi_env, napi_deferred, napi_value);
typedef napi_status (*fn_napi_reject_deferred)(napi_env, napi_deferred, napi_value);
typedef napi_status (*fn_napi_create_error)(napi_env, napi_value, napi_value, napi_value*);
typedef napi_status (*fn_napi_create_async_work)(napi_env, napi_value, napi_value, napi_async_execute_callback, napi_async_complete_callback, void*, napi_async_work*);
typedef napi_status (*fn_napi_delete_async_work)(napi_env, napi_async_work);
typedef napi_status (*fn_napi_queue_async_work)(napi_env, napi_async_work);

static fn_napi_create_function p_create_function;
static fn_napi_set_named_property p_set_named_property;
static fn_napi_get_named_property p_get_named_property;
static fn_napi_get_cb_info p_get_cb_info;
static fn_napi_get_value_int32 p_get_value_int32;
static fn_napi_get_value_uint32 p_get_value_uint32;
static fn_napi_get_value_bool p_get_value_bool;
static fn_napi_get_value_double p_get_value_double;
static fn_napi_get_value_string_utf8 p_get_value_string_utf8;
static fn_napi_create_array_with_length p_create_array_with_length;
static fn_napi_get_array_length p_get_array_length;
static fn_napi_get_element p_get_element;
static fn_napi_set_element p_set_element;
static fn_napi_get_buffer_info p_get_buffer_info;
static fn_napi_create_buffer_copy p_create_buffer_copy;
static fn_napi_create_int32 p_create_int32;
static fn_napi_create_double p_create_double;
static fn_napi_get_boolean p_get_boolean;
static fn_napi_create_string_utf8 p_create_string_utf8;
static fn_napi_create_object p_create_object;
static fn_napi_throw_error p_throw_error;
static fn_napi_create_uint32 p_create_uint32;
static fn_napi_get_undefined p_get_undefined;
static fn_napi_call_function p_call_function;
static fn_napi_create_threadsafe_function p_create_tsfn;
static fn_napi_call_threadsafe_function p_call_tsfn;
static fn_napi_release_threadsafe_function p_release_tsfn;
static fn_napi_create_promise p_create_promise;
static fn_napi_resolve_deferred p_resolve_deferred;
static fn_napi_reject_deferred p_reject_deferred;
static fn_napi_create_error p_create_error;
static fn_napi_create_async_work p_create_async_work;
static fn_napi_delete_async_work p_delete_async_work;
static fn_napi_queue_async_work p_queue_async_work;

static void set_thread_name(const wchar_t* name) {
  typedef HRESULT (WINAPI *PFN_SetThreadDescription)(HANDLE, PCWSTR);
  static PFN_SetThreadDescription fn = (PFN_SetThreadDescription)GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "SetThreadDescription");
  if (fn) fn(GetCurrentThread(), name);
}
static inline bool dev_hot_lock_enabled() {
  static int cached = -1;
  if (cached < 0) {
    char b[8] = {};
    DWORD n = GetEnvironmentVariableA("SEEK2MP4_DEV_LOCK", b, sizeof(b));
    cached = (n > 0 && b[0] == '1') ? 1 : 0;
  }
  return cached == 1;
}
static double now_ms() {
  static LARGE_INTEGER freq = {};
  if (freq.QuadPart == 0) QueryPerformanceFrequency(&freq);
  LARGE_INTEGER c;
  QueryPerformanceCounter(&c);
  return (double)c.QuadPart * 1000.0 / (double)freq.QuadPart;
}

static void set_prop_int(napi_env env, napi_value obj, const char* k, int32_t v) {
  napi_value nv; p_create_int32(env, v, &nv); p_set_named_property(env, obj, k, nv);
}
static void set_prop_double(napi_env env, napi_value obj, const char* k, double v) {
  napi_value nv; p_create_double(env, v, &nv); p_set_named_property(env, obj, k, nv);
}
static void set_prop_bool(napi_env env, napi_value obj, const char* k, bool v) {
  napi_value nv; p_get_boolean(env, v, &nv); p_set_named_property(env, obj, k, nv);
}
static void set_prop_str(napi_env env, napi_value obj, const char* k, const char* v) {
  napi_value nv; p_create_string_utf8(env, v, NAPI_AUTO_LENGTH, &nv); p_set_named_property(env, obj, k, nv);
}

static std::string get_utf8_arg(napi_env env, napi_value v) {
  size_t len = 0;
  if (p_get_value_string_utf8(env, v, nullptr, 0, &len) != 0 || len == 0) return "";
  std::string s(len, '\0');
  p_get_value_string_utf8(env, v, &s[0], len + 1, &len);
  s.resize(len);
  return s;
}

static FILE* fopen_utf8(const std::string& utf8Path, const wchar_t* mode) {
  if (utf8Path.empty()) return nullptr;
  int wlen = MultiByteToWideChar(CP_UTF8, 0, utf8Path.c_str(), -1, nullptr, 0);
  if (wlen <= 0) return nullptr;
  std::wstring wp(wlen, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, utf8Path.c_str(), -1, &wp[0], wlen);
  return _wfopen(wp.c_str(), mode);
}

static const char* kAccumCsHlsl = R"HLSL(
cbuffer Params : register(b0) { uint uW; uint uH; uint uFirst; uint uGrid; };
Texture2D<float4> srcTex : register(t0);
RWTexture2D<uint4> sumTex : register(u0);
// uGrid = columns | (cells << 8): an atlas texture holds `cells` subframes, each in a W x (H + 1)
// cell laid out row-major. 0 means one subframe at the origin. Integer sums do not depend on order.
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  if (dtid.x >= uW || dtid.y >= uH) return;
  uint cols = max(uGrid & 0xFFu, 1u);
  uint cells = max((uGrid >> 8) & 0xFFu, 1u);
  uint3 px = uint3(0u, 0u, 0u);
  for (uint k = 0u; k < cells; k++) {
    uint2 off = uint2((k % cols) * uW, (k / cols) * (uH + 1u));
    float3 rgb = srcTex.Load(int3(dtid.xy + off, 0)).rgb;
    px += uint3(floor(rgb * 255.0 + 0.5));
  }
  if (uFirst != 0u) sumTex[dtid.xy] = uint4(px, 0u);
  else sumTex[dtid.xy] = uint4(sumTex[dtid.xy].rgb + px, 0u);
}
)HLSL";

static const char* kPackYuvSumCsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uSub; uint uSeed; int uYuvBytes; int uTotalWords; int uPad0; int uPad1;
};
Texture2D<uint4> sumTex : register(t0);
RWByteAddressBuffer outBuf : register(u0);
uint3 pcg(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
float3 sampleRgb(int2 p) {
  int3 si = int3(sumTex.Load(int3(p, 0)).rgb);
  float3 q = float3((si + (uSub >> 1)) / uSub);
  float3 n = float3(pcg(uint3(uint2(p), uSeed)) % 3u) - 1.0;
  return clamp(q + n, 0.0, 255.0);
}
uint computeByte(int off) {
  if (off >= uYuvBytes) return 0u;
  int yBytes = uW * uH; int halfW = uW >> 1; int cBytes = halfW * (uH >> 1);
  if (off < yBytes) {
    int y = off / uW; int x = off - y * uW;
    float3 c = sampleRgb(int2(x, y));
    return (uint)clamp(floor(16.0 + (0.182586 * c.r + 0.614231 * c.g + 0.062007 * c.b) + 0.5), 16.0, 235.0);
  } else if (off < yBytes + cBytes) {
    int idx = off - yBytes; int ux = (idx % halfW) * 2; int uy = (idx / halfW) * 2;
    float3 c = 0.25 * (sampleRgb(int2(ux, uy)) + sampleRgb(int2(ux+1, uy)) + sampleRgb(int2(ux, uy+1)) + sampleRgb(int2(ux+1, uy+1)));
    return (uint)clamp(floor(128.0 + (-0.100644 * c.r - 0.338572 * c.g + 0.439216 * c.b) + 0.5), 16.0, 240.0);
  } else {
    int idx = off - yBytes - cBytes; int vx = (idx % halfW) * 2; int vy = (idx / halfW) * 2;
    float3 c = 0.25 * (sampleRgb(int2(vx, vy)) + sampleRgb(int2(vx+1, vy)) + sampleRgb(int2(vx, vy+1)) + sampleRgb(int2(vx+1, vy+1)));
    return (uint)clamp(floor(128.0 + (0.439216 * c.r - 0.398942 * c.g - 0.040274 * c.b) + 0.5), 16.0, 240.0);
  }
}
[numthreads(256, 1, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  int wordIdx = (int)dtid.x;
  if (wordIdx >= uTotalWords) return;
  int base = wordIdx * 4;
  outBuf.Store((uint)base, computeByte(base) | (computeByte(base+1) << 8) | (computeByte(base+2) << 16) | (computeByte(base+3) << 24));
}
)HLSL";

static const char* kPackYuvDirectCsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uSub; uint uSeed; int uYuvBytes; int uTotalWords; int uOffX; int uOffY;
};
Texture2D<float4> srcTex : register(t0);
RWByteAddressBuffer outBuf : register(u0);
uint3 pcg(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
float3 sampleRgb(int2 p) {
  float3 q = floor(srcTex.Load(int3(p + int2(uOffX, uOffY), 0)).rgb * 255.0 + 0.5);
  float3 n = float3(pcg(uint3(uint2(p), uSeed)) % 3u) - 1.0;
  return clamp(q + n, 0.0, 255.0);
}
uint computeByte(int off) {
  if (off >= uYuvBytes) return 0u;
  int yBytes = uW * uH; int halfW = uW >> 1; int cBytes = halfW * (uH >> 1);
  if (off < yBytes) {
    int y = off / uW; int x = off - y * uW;
    float3 c = sampleRgb(int2(x, y));
    return (uint)clamp(floor(16.0 + (0.182586 * c.r + 0.614231 * c.g + 0.062007 * c.b) + 0.5), 16.0, 235.0);
  } else if (off < yBytes + cBytes) {
    int idx = off - yBytes; int ux = (idx % halfW) * 2; int uy = (idx / halfW) * 2;
    float3 c = 0.25 * (sampleRgb(int2(ux, uy)) + sampleRgb(int2(ux+1, uy)) + sampleRgb(int2(ux, uy+1)) + sampleRgb(int2(ux+1, uy+1)));
    return (uint)clamp(floor(128.0 + (-0.100644 * c.r - 0.338572 * c.g + 0.439216 * c.b) + 0.5), 16.0, 240.0);
  } else {
    int idx = off - yBytes - cBytes; int vx = (idx % halfW) * 2; int vy = (idx / halfW) * 2;
    float3 c = 0.25 * (sampleRgb(int2(vx, vy)) + sampleRgb(int2(vx+1, vy)) + sampleRgb(int2(vx, vy+1)) + sampleRgb(int2(vx+1, vy+1)));
    return (uint)clamp(floor(128.0 + (0.439216 * c.r - 0.398942 * c.g - 0.040274 * c.b) + 0.5), 16.0, 240.0);
  }
}
[numthreads(256, 1, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  int wordIdx = (int)dtid.x;
  if (wordIdx >= uTotalWords) return;
  int base = wordIdx * 4;
  outBuf.Store((uint)base, computeByte(base) | (computeByte(base+1) << 8) | (computeByte(base+2) << 16) | (computeByte(base+3) << 24));
}
)HLSL";

// Still-frame check of the direct encoders: an order-independent 64-bit digest of one NV12 frame.
// Each thread hashes a 2x2 luma block, its chroma pair and its position; each group reduces in
// shared memory, then adds (low word) and xors (high word) into its slot's 8 bytes.
static const char* kStillDigestCsHlsl = R"HLSL(
cbuffer Params : register(b0) { uint uW; uint uH; uint uOff; uint uPad; };
Texture2D<float> yTex : register(t0);
Texture2D<float2> uvTex : register(t1);
RWByteAddressBuffer dig : register(u0);
groupshared uint gA[256];
groupshared uint gB[256];
uint pcgHash(uint v) {
  uint st = v * 747796405u + 2891336453u;
  uint w = ((st >> ((st >> 28u) + 4u)) ^ st) * 277803737u;
  return (w >> 22u) ^ w;
}
uint q8(float v) { return (uint)(v * 255.0f + 0.5f); }
[numthreads(16, 16, 1)]
void main(uint3 id : SV_DispatchThreadID, uint gi : SV_GroupIndex) {
  uint a = 0u;
  uint b = 0u;
  if (id.x < uW / 2u && id.y < uH / 2u) {
    int2 p = int2(id.xy) * 2;
    uint y = q8(yTex.Load(int3(p, 0))) | (q8(yTex.Load(int3(p + int2(1, 0), 0))) << 8)
           | (q8(yTex.Load(int3(p + int2(0, 1), 0))) << 16) | (q8(yTex.Load(int3(p + int2(1, 1), 0))) << 24);
    float2 c = uvTex.Load(int3(int2(id.xy), 0));
    uint h = pcgHash(y ^ pcgHash((q8(c.x) | (q8(c.y) << 8)) ^ pcgHash(id.x + id.y * 65536u)));
    a = h;
    b = pcgHash(h + 0x9e3779b9u);
  }
  gA[gi] = a;
  gB[gi] = b;
  GroupMemoryBarrierWithGroupSync();
  [unroll] for (uint s = 128u; s > 0u; s >>= 1u) {
    if (gi < s) { gA[gi] += gA[gi + s]; gB[gi] ^= gB[gi + s]; }
    GroupMemoryBarrierWithGroupSync();
  }
  if (gi == 0u) {
    uint o;
    dig.InterlockedAdd(uOff, gA[0], o);
    dig.InterlockedXor(uOff + 4u, gB[0], o);
  }
}
)HLSL";

static const char* kPackNv12DirectCsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uSub; uint uSeed; int uYuvBytes; int uTotalWords; int uOffX; int uOffY;
};
Texture2D<float4> srcTex : register(t0);
RWTexture2D<unorm float> outY : register(u0);
RWTexture2D<unorm float2> outUV : register(u1);
uint3 pcg(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
float3 sampleRgb(int2 p) {
  float3 q = floor(srcTex.Load(int3(p + int2(uOffX, uOffY), 0)).rgb * 255.0 + 0.5);
  float3 n = float3(pcg(uint3(uint2(p), uSeed)) % 3u) - 1.0;
  return clamp(q + n, 0.0, 255.0);
}
float rgbToY(float3 c) {
  return clamp(floor(16.0 + (0.182586 * c.r + 0.614231 * c.g + 0.062007 * c.b) + 0.5), 16.0, 235.0) / 255.0;
}
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  uint x2 = dtid.x * 2u, y2 = dtid.y * 2u;
  if (x2 >= (uint)uW || y2 >= (uint)uH) return;
  int2 p00 = int2(x2, y2);
  float3 c00 = sampleRgb(p00);
  float3 c10 = sampleRgb(p00 + int2(1, 0));
  float3 c01 = sampleRgb(p00 + int2(0, 1));
  float3 c11 = sampleRgb(p00 + int2(1, 1));
  outY[uint2(x2, y2)] = rgbToY(c00);
  outY[uint2(x2 + 1u, y2)] = rgbToY(c10);
  outY[uint2(x2, y2 + 1u)] = rgbToY(c01);
  outY[uint2(x2 + 1u, y2 + 1u)] = rgbToY(c11);
  float3 ca = 0.25 * (c00 + c10 + c01 + c11);
  float u = clamp(floor(128.0 + (-0.100644 * ca.r - 0.338572 * ca.g + 0.439216 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  float v = clamp(floor(128.0 + (0.439216 * ca.r - 0.398942 * ca.g - 0.040274 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  outUV[dtid.xy] = float2(u, v);
}
)HLSL";

static const char* kPackNv12SumCsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uSub; uint uSeed; int uYuvBytes; int uTotalWords; int uPad0; int uPad1;
};
Texture2D<uint4> sumTex : register(t0);
RWTexture2D<unorm float> outY : register(u0);
RWTexture2D<unorm float2> outUV : register(u1);
uint3 pcg(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
float3 sampleRgb(int2 p) {
  int3 si = int3(sumTex.Load(int3(p, 0)).rgb);
  float3 q = float3((si + (uSub >> 1)) / uSub);
  float3 n = float3(pcg(uint3(uint2(p), uSeed)) % 3u) - 1.0;
  return clamp(q + n, 0.0, 255.0);
}
float rgbToY(float3 c) {
  return clamp(floor(16.0 + (0.182586 * c.r + 0.614231 * c.g + 0.062007 * c.b) + 0.5), 16.0, 235.0) / 255.0;
}
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  uint x2 = dtid.x * 2u, y2 = dtid.y * 2u;
  if (x2 >= (uint)uW || y2 >= (uint)uH) return;
  int2 p00 = int2(x2, y2);
  float3 c00 = sampleRgb(p00);
  float3 c10 = sampleRgb(p00 + int2(1, 0));
  float3 c01 = sampleRgb(p00 + int2(0, 1));
  float3 c11 = sampleRgb(p00 + int2(1, 1));
  outY[uint2(x2, y2)] = rgbToY(c00);
  outY[uint2(x2 + 1u, y2)] = rgbToY(c10);
  outY[uint2(x2, y2 + 1u)] = rgbToY(c01);
  outY[uint2(x2 + 1u, y2 + 1u)] = rgbToY(c11);
  float3 ca = 0.25 * (c00 + c10 + c01 + c11);
  float u = clamp(floor(128.0 + (-0.100644 * ca.r - 0.338572 * ca.g + 0.439216 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  float v = clamp(floor(128.0 + (0.439216 * ca.r - 0.398942 * ca.g - 0.040274 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  outUV[dtid.xy] = float2(u, v);
}
)HLSL";
// Hardware NVOF Motion Blur Compute Shaders (4x4 flow grid -> clean -> separable max-dilate -> 16-tap gather blur + PCG3D dither + BT.709 NV12/YUV)
static const char* kNvofPrepFlowCsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uFlowW; int uFlowH; float uShutter; uint uSeed; int uYuvBytes; int uTotalWords;
};
Texture2D<float4> prevTex : register(t0);
Texture2D<float4> nextTex : register(t1);
Texture2D<int2> rawFlow : register(t2);
SamplerState linSamp : register(s0);
RWTexture2D<float2> cleanFlow : register(u0);
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  if ((int)dtid.x >= uFlowW || (int)dtid.y >= uFlowH) return;
  float2 v = float2(rawFlow.Load(int3(dtid.xy, 0))) * (1.0 / 32.0);
  float len2 = dot(v, v);
  if (len2 < 0.25) {
    cleanFlow[dtid.xy] = float2(0.0, 0.0);
    return;
  }
  if (len2 > 160.0 * 160.0) {
    v *= 160.0 / sqrt(len2);
  }
  int bx = (int)dtid.x * 4;
  int by = (int)dtid.y * 4;
  if (bx >= uW || by >= uH) {
    cleanFlow[dtid.xy] = float2(0.0, 0.0);
    return;
  }
  int bx1 = min(bx + 3, uW - 1);
  int by1 = min(by + 3, uH - 1);
  int2 pts[4] = { int2(bx, by), int2(bx1, by), int2(bx, by1), int2(bx1, by1) };
  float2 invTexSz = float2(1.0 / float(uFlowW * 4), 1.0 / float(uFlowH * 4));
  float2 maxPt = float2(float(uW - 1), float(uH - 1));
  float errStatic0 = 0.0;
  float errStatic1 = 0.0;
  float errWarp = 0.0;
  [unroll]
  for (int i = 0; i < 4; i++) {
    float3 c0 = prevTex.Load(int3(pts[i], 0)).rgb;
    float3 c1 = nextTex.Load(int3(pts[i], 0)).rgb;
    float2 pw = clamp(float2(pts[i]) + v, float2(0.0, 0.0), maxPt);
    float2 uvW = (pw + 0.5) * invTexSz;
    float3 pW = prevTex.SampleLevel(linSamp, uvW, 0.0).rgb;
    float3 nW = nextTex.SampleLevel(linSamp, uvW, 0.0).rgb;
    float3 ds0 = abs(c0 - c1);
    float3 ds1 = abs(pW - nW);
    float3 dw = abs(c0 - nW);
    errStatic0 += (ds0.r + ds0.g + ds0.b);
    errStatic1 += (ds1.r + ds1.g + ds1.b);
    errWarp += (dw.r + dw.g + dw.b);
  }
  errStatic0 *= (1.0 / 12.0);
  errStatic1 *= (1.0 / 12.0);
  errWarp *= (1.0 / 12.0);
  float motionEvidence = max(errStatic0, errStatic1);
  if (motionEvidence < 0.012 || (errWarp > 0.045 && errWarp > errStatic0 * 0.85 + 0.035)) {
    v = float2(0.0, 0.0);
  }
  cleanFlow[dtid.xy] = v;
}
)HLSL";

static const char* kNvofDilateHCsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uFlowW; int uFlowH; float uShutter; uint uSeed; int uYuvBytes; int uTotalWords;
};
Texture2D<float2> inFlow : register(t0);
RWTexture2D<float2> outFlow : register(u0);
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  if ((int)dtid.x >= uFlowW || (int)dtid.y >= uFlowH) return;
  float2 best = float2(0.0, 0.0);
  float bestLen2 = 0.0;
  int y = (int)dtid.y;
  int x0 = max(0, (int)dtid.x - 12);
  int x1 = min(uFlowW - 1, (int)dtid.x + 12);
  for (int x = x0; x <= x1; x++) {
    float2 v = inFlow.Load(int3(x, y, 0));
    float l2 = dot(v, v);
    if (l2 > bestLen2) { bestLen2 = l2; best = v; }
  }
  outFlow[dtid.xy] = best;
}
)HLSL";

static const char* kNvofDilateVCsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uFlowW; int uFlowH; float uShutter; uint uSeed; int uYuvBytes; int uTotalWords;
};
Texture2D<float2> inFlow : register(t0);
RWTexture2D<float2> outFlow : register(u0);
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  if ((int)dtid.x >= uFlowW || (int)dtid.y >= uFlowH) return;
  float2 best = float2(0.0, 0.0);
  float bestLen2 = 0.0;
  int x = (int)dtid.x;
  int y0 = max(0, (int)dtid.y - 12);
  int y1 = min(uFlowH - 1, (int)dtid.y + 12);
  for (int y = y0; y <= y1; y++) {
    float2 v = inFlow.Load(int3(x, y, 0));
    float l2 = dot(v, v);
    if (l2 > bestLen2) { bestLen2 = l2; best = v; }
  }
  outFlow[dtid.xy] = best;
}
)HLSL";

static const char* kNvofBlurNv12CsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uFlowW; int uFlowH; float uShutter; uint uSeed; int uYuvBytes; int uTotalWords;
};
Texture2D<float4> prevTex : register(t0);
Texture2D<float4> nextTex : register(t1);
Texture2D<float2> cleanFlow : register(t2);
Texture2D<float2> dilateFlow : register(t3);
SamplerState linSamp : register(s0);
RWTexture2D<unorm float> outY : register(u0);
RWTexture2D<unorm float2> outUV : register(u1);
uint3 pcg(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
float3 ditherAndQuant(float3 rgb, int2 p) {
  float3 q = floor(rgb * 255.0 + 0.5);
  float3 n = float3(pcg(uint3(uint2(p), uSeed)) % 3u) - 1.0;
  return clamp(q + n, 0.0, 255.0);
}
float rgbToY(float3 c) {
  return clamp(floor(16.0 + (0.182586 * c.r + 0.614231 * c.g + 0.062007 * c.b) + 0.5), 16.0, 235.0) / 255.0;
}
// One thread = one 2x2 pixel block, which always lies inside a single 4x4 flow cell. The block shares
// one local flow vector and one cleanFlow fetch per blur tap (4x fewer flow fetches), while prevTex is
// still sampled along each pixel's own trajectory so edges stay sharp. The tap count adapts to the
// actual blur length (4..16 taps) and runs as a [loop]. The per-tap lerp(bg, fg, w) is accumulated as
// float4(sum(w * fg), sum(w)) so the four background colours are not live inside the loop:
//   mean(lerp(bg, fg, w)) = bg * (1 - sum(w) / taps) + sum(w * fg) / taps.
// Static blocks take bgKeep = 1 / fgAcc = 0, which reproduces prevTex exactly.
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  uint x2 = dtid.x * 2u, y2 = dtid.y * 2u;
  if (x2 >= (uint)uW || y2 >= (uint)uH) return;
  int2 p00 = int2(x2, y2);
  int2 gp = int2(min(p00.x >> 2, uFlowW - 1), min(p00.y >> 2, uFlowH - 1));
  float2 vDom = dilateFlow.Load(int3(gp, 0));
  float domLen2 = dot(vDom, vDom);
  float4 f00 = float4(0.0, 0.0, 0.0, 0.0), f10 = f00, f01 = f00, f11 = f00;
  float invTaps = 0.0;
  bool bgNext = false;
  [branch]
  if (domLen2 >= 0.25 && uShutter > 0.0001) {
    float2 invTexSz = float2(1.0 / float(uFlowW * 4), 1.0 / float(uFlowH * 4));
    // Texel-centre UVs of the block's low (x2, y2) and high (x2+1, y2+1) pixel columns/rows, and the
    // valid UV range [0.5, size - 0.5] / texSize (clamping in UV space == clamping the pixel position).
    float4 uvBase = (float4(float2(p00), float2(p00) + 1.0) + 0.5) * invTexSz.xyxy;
    float4 uvLim = float4(0.5 * invTexSz, (float2(float(uW), float(uH)) - 0.5) * invTexSz);
    float2 vLoc = cleanFlow.SampleLevel(linSamp, 0.5 * (uvBase.xy + uvBase.zw), 0.0);
    float locLen2 = dot(vLoc, vLoc);
    bgNext = locLen2 > 0.25;
    float2 vUse = (bgNext && dot(vLoc, vDom) < 0.45 * domLen2) ? vLoc : vDom;
    float useLen2 = dot(vUse, vUse);
    int taps = clamp((int)ceil(sqrt(useLen2) * uShutter * 1.5), 4, 16);
    invTaps = 1.0 / float(taps);
    float2 stepUv = vUse * (uShutter * invTaps) * invTexSz;
    float wOff = 0.10 * useLen2;
    float wScale = 1.0 / max(0.20 * useLen2, 1e-4);
    [loop]
    for (int i = 0; i < taps; i++) {
      float4 uv = clamp(uvBase - (float(i) + 0.5) * stepUv.xyxy, uvLim.xyxy, uvLim.zwzw);
      float wFg = saturate((dot(cleanFlow.SampleLevel(linSamp, 0.5 * (uv.xy + uv.zw), 0.0), vUse) - wOff) * wScale);
      f00 += wFg * float4(prevTex.SampleLevel(linSamp, uv.xy, 0.0).rgb, 1.0);
      f10 += wFg * float4(prevTex.SampleLevel(linSamp, uv.zy, 0.0).rgb, 0.0);
      f01 += wFg * float4(prevTex.SampleLevel(linSamp, uv.xw, 0.0).rgb, 0.0);
      f11 += wFg * float4(prevTex.SampleLevel(linSamp, uv.zw, 0.0).rgb, 0.0);
    }
  }
  float3 c00, c10, c01, c11;
  [branch]
  if (bgNext) {
    c00 = nextTex.Load(int3(p00, 0)).rgb;
    c10 = nextTex.Load(int3(p00 + int2(1, 0), 0)).rgb;
    c01 = nextTex.Load(int3(p00 + int2(0, 1), 0)).rgb;
    c11 = nextTex.Load(int3(p00 + int2(1, 1), 0)).rgb;
  } else {
    c00 = prevTex.Load(int3(p00, 0)).rgb;
    c10 = prevTex.Load(int3(p00 + int2(1, 0), 0)).rgb;
    c01 = prevTex.Load(int3(p00 + int2(0, 1), 0)).rgb;
    c11 = prevTex.Load(int3(p00 + int2(1, 1), 0)).rgb;
  }
  float bgKeep = 1.0 - f00.w * invTaps;
  c00 = c00 * bgKeep + f00.rgb * invTaps;
  c10 = c10 * bgKeep + f10.rgb * invTaps;
  c01 = c01 * bgKeep + f01.rgb * invTaps;
  c11 = c11 * bgKeep + f11.rgb * invTaps;
  c00 = ditherAndQuant(c00, p00);
  c10 = ditherAndQuant(c10, p00 + int2(1, 0));
  c01 = ditherAndQuant(c01, p00 + int2(0, 1));
  c11 = ditherAndQuant(c11, p00 + int2(1, 1));
  outY[uint2(x2, y2)] = rgbToY(c00);
  outY[uint2(x2 + 1u, y2)] = rgbToY(c10);
  outY[uint2(x2, y2 + 1u)] = rgbToY(c01);
  outY[uint2(x2 + 1u, y2 + 1u)] = rgbToY(c11);
  float3 ca = 0.25 * (c00 + c10 + c01 + c11);
  float u = clamp(floor(128.0 + (-0.100644 * ca.r - 0.338572 * ca.g + 0.439216 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  float v = clamp(floor(128.0 + (0.439216 * ca.r - 0.398942 * ca.g - 0.040274 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  outUV[dtid.xy] = float2(u, v);
}
)HLSL";

static const char* kNvofBlurYuvCsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uFlowW; int uFlowH; float uShutter; uint uSeed; int uYuvBytes; int uTotalWords;
};
Texture2D<float4> prevTex : register(t0);
Texture2D<float4> nextTex : register(t1);
Texture2D<float2> cleanFlow : register(t2);
Texture2D<float2> dilateFlow : register(t3);
SamplerState linSamp : register(s0);
RWByteAddressBuffer outBuf : register(u0);
uint3 pcg(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
float3 sampleBlurredRgb(int2 p) {
  int2 gp = int2(min(p.x >> 2, uFlowW - 1), min(p.y >> 2, uFlowH - 1));
  float2 vDom = dilateFlow.Load(int3(gp, 0));
  float domLen2 = dot(vDom, vDom);
  float3 baseRgb = prevTex.Load(int3(p, 0)).rgb;
  float3 rgb;
  if (domLen2 < 0.25 || uShutter <= 0.0001) {
    rgb = baseRgb;
  } else {
    float2 invTexSz = float2(1.0 / float(uFlowW * 4), 1.0 / float(uFlowH * 4));
    float2 maxPt = float2(float(uW - 1), float(uH - 1));
    float2 vLoc = cleanFlow.SampleLevel(linSamp, (float2(p) + 0.5) * invTexSz, 0.0);
    float locLen2 = dot(vLoc, vLoc);
    float2 vUse = (locLen2 > 0.25 && dot(vLoc, vDom) < 0.45 * domLen2) ? vLoc : vDom;
    float useLen2 = dot(vUse, vUse);
    float3 nextRgb = nextTex.Load(int3(p, 0)).rgb;
    float3 bgRgb = (locLen2 > 0.25) ? nextRgb : baseRgb;
    float3 acc = float3(0.0, 0.0, 0.0);
    [unroll]
    for (int i = 0; i < 16; i++) {
      float dt = ((float(i) + 0.5) * (1.0 / 16.0)) * uShutter;
      float2 q0 = clamp(float2(p) - dt * vUse, float2(0.0, 0.0), maxPt);
      float2 vQ = cleanFlow.SampleLevel(linSamp, (q0 + 0.5) * invTexSz, 0.0);
      float wFg = saturate((dot(vQ, vUse) - 0.10 * useLen2) / max(0.20 * useLen2, 1e-4));
      float3 fgRgb = prevTex.SampleLevel(linSamp, (q0 + 0.5) * invTexSz, 0.0).rgb;
      acc += lerp(bgRgb, fgRgb, wFg);
    }
    rgb = acc * (1.0 / 16.0);
  }
  float3 q = floor(rgb * 255.0 + 0.5);
  float3 n = float3(pcg(uint3(uint2(p), uSeed)) % 3u) - 1.0;
  return clamp(q + n, 0.0, 255.0);
}
uint computeByte(int off) {
  if (off >= uYuvBytes) return 0u;
  int yBytes = uW * uH; int halfW = uW >> 1; int cBytes = halfW * (uH >> 1);
  if (off < yBytes) {
    int y = off / uW; int x = off - y * uW;
    float3 c = sampleBlurredRgb(int2(x, y));
    return (uint)clamp(floor(16.0 + (0.182586 * c.r + 0.614231 * c.g + 0.062007 * c.b) + 0.5), 16.0, 235.0);
  } else if (off < yBytes + cBytes) {
    int idx = off - yBytes; int ux = (idx % halfW) * 2; int uy = (idx / halfW) * 2;
    float3 c = 0.25 * (sampleBlurredRgb(int2(ux, uy)) + sampleBlurredRgb(int2(ux+1, uy)) + sampleBlurredRgb(int2(ux, uy+1)) + sampleBlurredRgb(int2(ux+1, uy+1)));
    return (uint)clamp(floor(128.0 + (-0.100644 * c.r - 0.338572 * c.g + 0.439216 * c.b) + 0.5), 16.0, 240.0);
  } else {
    int idx = off - yBytes - cBytes; int vx = (idx % halfW) * 2; int vy = (idx / halfW) * 2;
    float3 c = 0.25 * (sampleBlurredRgb(int2(vx, vy)) + sampleBlurredRgb(int2(vx+1, vy)) + sampleBlurredRgb(int2(vx, vy+1)) + sampleBlurredRgb(int2(vx+1, vy+1)));
    return (uint)clamp(floor(128.0 + (0.439216 * c.r - 0.398942 * c.g - 0.040274 * c.b) + 0.5), 16.0, 240.0);
  }
}
[numthreads(256, 1, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  int wordIdx = (int)dtid.x;
  if (wordIdx >= uTotalWords) return;
  int base = wordIdx * 4;
  outBuf.Store((uint)base, computeByte(base) | (computeByte(base+1) << 8) | (computeByte(base+2) << 16) | (computeByte(base+3) << 24));
}
)HLSL";

static const char* kCsFlowDownsampleHlsl = R"HLSL(
cbuffer CsFlowParams : register(b0) {
  int dstW; int dstH; int srcW; int srcH;
  int cw; int ch; int radius; int fullW;
  int fullH; int useBwd; int coordScale; int pad1;
};
Texture2D<float4> src : register(t0);
RWTexture2D<float4> dst : register(u0);
[numthreads(16, 16, 1)]
void main(uint3 id : SV_DispatchThreadID) {
  if ((int)id.x >= dstW || (int)id.y >= dstH) return;
  int2 s = int2(id.x * 2u, id.y * 2u);
  int2 lim = int2(srcW - 1, srcH - 1);
  float3 c = src.Load(int3(clamp(s, int2(0, 0), lim), 0)).rgb
           + src.Load(int3(clamp(s + int2(1, 0), int2(0, 0), lim), 0)).rgb
           + src.Load(int3(clamp(s + int2(0, 1), int2(0, 0), lim), 0)).rgb
           + src.Load(int3(clamp(s + int2(1, 1), int2(0, 0), lim), 0)).rgb;
  dst[id.xy] = float4(c * 0.25, 1.0);
}
)HLSL";

static const char* kCsFlowMatchCoarseHlsl = R"HLSL(
cbuffer CsFlowParams : register(b0) {
  int dstW; int dstH; int srcW; int srcH;
  int cw; int ch; int radius; int fullW;
  int fullH; int useBwd; int coordScale; int pad1;
};
Texture2D<float4> prevTex : register(t0);
Texture2D<float4> nextTex : register(t1);
RWTexture2D<float2> outFlow : register(u0);
float patchSad3(int2 p, int2 v, int2 lim) {
  float s = 0.0;
  [unroll]
  for (int dy = -1; dy <= 1; dy++) {
    [unroll]
    for (int dx = -1; dx <= 1; dx++) {
      int2 p0 = clamp(p + int2(dx, dy), int2(0, 0), lim);
      int2 p1 = clamp(p0 + v, int2(0, 0), lim);
      float3 d = abs(prevTex.Load(int3(p0, 0)).rgb - nextTex.Load(int3(p1, 0)).rgb);
      s += d.r + d.g + d.b;
    }
  }
  return s * (1.0 / 27.0);
}
[numthreads(16, 16, 1)]
void main(uint3 id : SV_DispatchThreadID) {
  if ((int)id.x >= dstW || (int)id.y >= dstH) return;
  int2 p = int2(id.xy);
  int2 lim = int2(srcW - 1, srcH - 1);
  float bestCost = patchSad3(p, int2(0, 0), lim);
  int2 bestV = int2(0, 0);
  int r = radius;
  for (int oy = -r; oy <= r; oy++) {
    for (int ox = -r; ox <= r; ox++) {
      if (ox == 0 && oy == 0) continue;
      int2 v = int2(ox, oy);
      float cost = patchSad3(p, v, lim) + 0.0005 * (float)(abs(ox) + abs(oy));
      if (cost < bestCost) { bestCost = cost; bestV = v; }
    }
  }
  outFlow[id.xy] = float2(bestV);
}
)HLSL";

static const char* kCsFlowMatchRefineHlsl = R"HLSL(
cbuffer CsFlowParams : register(b0) {
  int dstW; int dstH; int srcW; int srcH;
  int cw; int ch; int radius; int fullW;
  int fullH; int useBwd; int coordScale; int pad1;
};
Texture2D<float4> prevTex : register(t0);
Texture2D<float4> nextTex : register(t1);
Texture2D<float2> coarseFlow : register(t2);
RWTexture2D<float2> outFlow : register(u0);
float evalPatch(int2 p, int2 v, int2 lim) {
  float s = 0.0;
  if (coordScale >= 2) {
    [unroll]
    for (int dy = -1; dy <= 2; dy++) {
      [unroll]
      for (int dx = -1; dx <= 2; dx++) {
        int2 p0 = clamp(p + int2(dx, dy), int2(0, 0), lim);
        int2 p1 = clamp(p0 + v, int2(0, 0), lim);
        float3 d = abs(prevTex.Load(int3(p0, 0)).rgb - nextTex.Load(int3(p1, 0)).rgb);
        s += d.r + d.g + d.b;
      }
    }
    return s * (1.0 / 48.0);
  }
  [unroll]
  for (int dy = -1; dy <= 1; dy++) {
    [unroll]
    for (int dx = -1; dx <= 1; dx++) {
      int2 p0 = clamp(p + int2(dx, dy), int2(0, 0), lim);
      int2 p1 = clamp(p0 + v, int2(0, 0), lim);
      float3 d = abs(prevTex.Load(int3(p0, 0)).rgb - nextTex.Load(int3(p1, 0)).rgb);
      s += d.r + d.g + d.b;
    }
  }
  return s * (1.0 / 27.0);
}
[numthreads(16, 16, 1)]
void main(uint3 id : SV_DispatchThreadID) {
  if ((int)id.x >= dstW || (int)id.y >= dstH) return;
  int2 p = int2(id.xy) * coordScale;
  int2 lim = int2(srcW - 1, srcH - 1);
  int2 clim = int2(cw - 1, ch - 1);
  int2 cp = clamp(int2(((int)id.x * cw) / dstW, ((int)id.y * ch) / dstH), int2(0, 0), clim);
  int2 cands[6];
  cands[0] = int2(0, 0);
  cands[1] = int2(round(coarseFlow.Load(int3(cp, 0)) * 2.0));
  cands[2] = int2(round(coarseFlow.Load(int3(clamp(cp + int2(-1, 0), int2(0, 0), clim), 0)) * 2.0));
  cands[3] = int2(round(coarseFlow.Load(int3(clamp(cp + int2(1, 0), int2(0, 0), clim), 0)) * 2.0));
  cands[4] = int2(round(coarseFlow.Load(int3(clamp(cp + int2(0, -1), int2(0, 0), clim), 0)) * 2.0));
  cands[5] = int2(round(coarseFlow.Load(int3(clamp(cp + int2(0, 1), int2(0, 0), clim), 0)) * 2.0));
  int2 initV = int2(0, 0);
  float bestCost = evalPatch(p, initV, lim);
  [unroll]
  for (int i = 1; i < 6; i++) {
    int2 v = cands[i];
    if (v.x == 0 && v.y == 0) continue;
    float cost = evalPatch(p, v, lim) + 0.0005 * (float)(abs(v.x) + abs(v.y));
    if (cost < bestCost) { bestCost = cost; initV = v; }
  }
  int2 bestV = initV;
  int r = radius;
  for (int oy = -r; oy <= r; oy++) {
    for (int ox = -r; ox <= r; ox++) {
      if (ox == 0 && oy == 0) continue;
      int2 v = initV + int2(ox, oy);
      float cost = evalPatch(p, v, lim) + 0.0005 * (float)(abs(v.x) + abs(v.y));
      if (cost < bestCost) { bestCost = cost; bestV = v; }
    }
  }
  outFlow[id.xy] = float2(bestV);
}
)HLSL";

static const char* kCsFlowMedian3x3Hlsl = R"HLSL(
cbuffer CsFlowParams : register(b0) {
  int dstW; int dstH; int srcW; int srcH;
  int cw; int ch; int radius; int fullW;
  int fullH; int useBwd; int coordScale; int pad1;
};
Texture2D<float2> inFlow : register(t0);
RWTexture2D<float2> outFlow : register(u0);
float med9(float a[9]) {
  [unroll]
  for (int i = 1; i < 9; i++) {
    float k = a[i];
    int j = i - 1;
    while (j >= 0 && a[j] > k) {
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = k;
  }
  return a[4];
}
[numthreads(16, 16, 1)]
void main(uint3 id : SV_DispatchThreadID) {
  if ((int)id.x >= dstW || (int)id.y >= dstH) return;
  int2 lim = int2(dstW - 1, dstH - 1);
  float xs[9];
  float ys[9];
  int idx = 0;
  [unroll]
  for (int dy = -1; dy <= 1; dy++) {
    [unroll]
    for (int dx = -1; dx <= 1; dx++) {
      int2 p = clamp(int2(id.xy) + int2(dx, dy), int2(0, 0), lim);
      float2 v = inFlow.Load(int3(p, 0));
      xs[idx] = v.x;
      ys[idx] = v.y;
      idx++;
    }
  }
  outFlow[id.xy] = float2(med9(xs), med9(ys));
}
)HLSL";

static const char* kCsFlowFinalizeL0Hlsl = R"HLSL(
cbuffer CsFlowParams : register(b0) {
  int dstW; int dstH; int srcW; int srcH;
  int cw; int ch; int radius; int fullW;
  int fullH; int useBwd; int coordScale; int pad1;
};
Texture2D<float4> prevTex : register(t0);
Texture2D<float4> nextTex : register(t1);
Texture2D<float2> coarseFlow : register(t2);
Texture2D<float2> bwdFlowL2 : register(t3);
SamplerState linSamp : register(s0);
RWTexture2D<int2> outFlow : register(u0);
float sad4i(int2 base, int2 v, int2 lim) {
  float s = 0.0;
  [unroll]
  for (int dy = -2; dy <= 4; dy += 2) {
    [unroll]
    for (int dx = -2; dx <= 4; dx += 2) {
      int2 p0 = clamp(base + int2(dx, dy), int2(0, 0), lim);
      int2 p1 = clamp(p0 + v, int2(0, 0), lim);
      float3 d = abs(prevTex.Load(int3(p0, 0)).rgb - nextTex.Load(int3(p1, 0)).rgb);
      s += d.r + d.g + d.b;
    }
  }
  return s * (1.0 / 48.0);
}
float sad4Exact(int2 base, int2 lim) {
  float s = 0.0;
  [unroll]
  for (int dy = 0; dy < 4; dy++) {
    [unroll]
    for (int dx = 0; dx < 4; dx++) {
      int2 p0 = clamp(base + int2(dx, dy), int2(0, 0), lim);
      float3 d = abs(prevTex.Load(int3(p0, 0)).rgb - nextTex.Load(int3(p0, 0)).rgb);
      s += d.r + d.g + d.b;
    }
  }
  return s * (1.0 / 48.0);
}
float sad4f(int2 base, float2 v, float2 invSz, float2 maxPt) {
  float s = 0.0;
  [unroll]
  for (int dy = 0; dy < 4; dy++) {
    [unroll]
    for (int dx = 0; dx < 4; dx++) {
      int2 p0 = base + int2(dx, dy);
      float2 p1 = clamp(float2(p0) + v, float2(0.0, 0.0), maxPt);
      float3 c0 = prevTex.Load(int3(p0, 0)).rgb;
      float3 c1 = nextTex.SampleLevel(linSamp, (p1 + 0.5) * invSz, 0.0).rgb;
      float3 d = abs(c0 - c1);
      s += d.r + d.g + d.b;
    }
  }
  return s * (1.0 / 48.0);
}
[numthreads(16, 16, 1)]
void main(uint3 id : SV_DispatchThreadID) {
  if ((int)id.x >= dstW || (int)id.y >= dstH) return;
  int bx = (int)id.x * 4;
  int by = (int)id.y * 4;
  if (bx >= fullW || by >= fullH) {
    outFlow[id.xy] = int2(0, 0);
    return;
  }
  int2 lim = int2(fullW - 1, fullH - 1);
  int2 base = int2(bx, by);
  if (sad4Exact(base, lim) < 0.002) {
    outFlow[id.xy] = int2(0, 0);
    return;
  }
  float sad0 = sad4i(base, int2(0, 0), lim);
  if (sad0 < 0.002) {
    outFlow[id.xy] = int2(0, 0);
    return;
  }
  int2 clim = int2(cw - 1, ch - 1);
  int2 cp = clamp(int2(id.xy), int2(0, 0), clim);
  int2 cands[6];
  cands[0] = int2(0, 0);
  cands[1] = int2(round(coarseFlow.Load(int3(cp, 0)) * 2.0));
  cands[2] = int2(round(coarseFlow.Load(int3(clamp(cp + int2(-1, 0), int2(0, 0), clim), 0)) * 2.0));
  cands[3] = int2(round(coarseFlow.Load(int3(clamp(cp + int2(1, 0), int2(0, 0), clim), 0)) * 2.0));
  cands[4] = int2(round(coarseFlow.Load(int3(clamp(cp + int2(0, -1), int2(0, 0), clim), 0)) * 2.0));
  cands[5] = int2(round(coarseFlow.Load(int3(clamp(cp + int2(0, 1), int2(0, 0), clim), 0)) * 2.0));
  int2 initV = int2(0, 0);
  float bestCost = sad0;
  [unroll]
  for (int i = 1; i < 6; i++) {
    int2 v = cands[i];
    if (v.x == 0 && v.y == 0) continue;
    float cost = sad4i(base, v, lim) + 0.0002 * (float)(abs(v.x) + abs(v.y));
    if (cost < bestCost) { bestCost = cost; initV = v; }
  }
  int2 bestVi = initV;
  int r = radius;
  for (int oy = -r; oy <= r; oy++) {
    for (int ox = -r; ox <= r; ox++) {
      if (ox == 0 && oy == 0) continue;
      int2 v = initV + int2(ox, oy);
      float cost = sad4i(base, v, lim) + 0.0002 * (float)(abs(v.x) + abs(v.y));
      if (cost < bestCost) { bestCost = cost; bestVi = v; }
    }
  }
  float bestSad = sad4i(base, bestVi, lim);
  if ((bestVi.x == 0 && bestVi.y == 0) || bestSad >= sad0 * 0.78 - 0.005) {
    outFlow[id.xy] = int2(0, 0);
    return;
  }
  float2 invSz = float2(1.0 / float(srcW), 1.0 / float(srcH));
  float2 maxPt = float2(float(fullW - 1), float(fullH - 1));
  float2 bestV = float2(bestVi);
  float curSad = sad4f(base, bestV, invSz, maxPt);
  float2 offs[4] = { float2(-0.5, 0.0), float2(0.5, 0.0), float2(0.0, -0.5), float2(0.0, 0.5) };
  float2 candBest = bestV;
  [unroll]
  for (int k = 0; k < 4; k++) {
    float2 tv = bestV + offs[k];
    float ts = sad4f(base, tv, invSz, maxPt);
    if (ts < curSad) { curSad = ts; candBest = tv; }
  }
  bestV = candBest;
  [unroll]
  for (int k2 = 0; k2 < 4; k2++) {
    float2 tv = bestV + offs[k2] * 0.5;
    float ts = sad4f(base, tv, invSz, maxPt);
    if (ts < curSad) { curSad = ts; candBest = tv; }
  }
  bestV = candBest;
  float vLen = length(bestV);
  if (vLen > 160.0) { bestV *= 160.0 / vLen; vLen = 160.0; }
  if (useBwd != 0 && vLen >= 2.0) {
    float2 dstPt = clamp(float2(bx + 1.5, by + 1.5) + bestV, float2(0.0, 0.0), maxPt);
    float2 vBack = bwdFlowL2.SampleLevel(linSamp, (dstPt + 0.5) * invSz, 0.0) * 4.0;
    float fbErr = length(bestV + vBack);
    if (fbErr > max(3.5, 0.35 * vLen) && curSad > 0.015) {
      outFlow[id.xy] = int2(0, 0);
      return;
    }
    float2 coarseMed = coarseFlow.Load(int3(cp, 0)) * 2.0;
    if (length(bestV - coarseMed) > max(6.0, 0.5 * vLen) && curSad > 0.01) {
      outFlow[id.xy] = int2(0, 0);
      return;
    }
  }
  int2 q = int2(clamp(round(bestV * 32.0), float2(-32767.0, -32767.0), float2(32767.0, 32767.0)));
  outFlow[id.xy] = q;
}
)HLSL";
static const char* kCsFlowCutDetectHlsl = R"HLSL(
cbuffer CsFlowParams : register(b0) {
  int dstW; int dstH; int srcW; int srcH;
  int cw; int ch; int radius; int fullW;
  int fullH; int useBwd; int coordScale; int pad1;
};
Texture2D<float4> prevL3 : register(t0);
Texture2D<float4> nextL3 : register(t1);
Texture2D<float2> flowL3 : register(t2);
RWTexture2D<float> outCut : register(u0);
groupshared float gsStatic[256];
groupshared float gsWarp[256];
groupshared float gsBig[256];
groupshared float gsCnt[256];
[numthreads(256, 1, 1)]
void main(uint3 gtid : SV_GroupThreadID) {
  float sSum = 0.0, wSum = 0.0, bSum = 0.0, cSum = 0.0;
  int2 lim = int2(srcW - 1, srcH - 1);
  for (int idx = (int)gtid.x; idx < 576; idx += 256) {
    int gy = idx / 32;
    int gx = idx - gy * 32;
    int2 p = int2(((gx * 2 + 1) * srcW) / 64, ((gy * 2 + 1) * srcH) / 36);
    p = clamp(p, int2(0, 0), lim);
    int2 v = int2(round(flowL3.Load(int3(p, 0))));
    int2 pw = clamp(p + v, int2(0, 0), lim);
    float3 c0 = prevL3.Load(int3(p, 0)).rgb;
    float3 c1 = nextL3.Load(int3(p, 0)).rgb;
    float3 cw1 = nextL3.Load(int3(pw, 0)).rgb;
    float ds = (abs(c0.r - c1.r) + abs(c0.g - c1.g) + abs(c0.b - c1.b)) * (1.0 / 3.0);
    float dw = (abs(c0.r - cw1.r) + abs(c0.g - cw1.g) + abs(c0.b - cw1.b)) * (1.0 / 3.0);
    sSum += ds;
    wSum += dw;
    if (ds > 0.12) bSum += 1.0;
    cSum += 1.0;
  }
  gsStatic[gtid.x] = sSum;
  gsWarp[gtid.x] = wSum;
  gsBig[gtid.x] = bSum;
  gsCnt[gtid.x] = cSum;
  GroupMemoryBarrierWithGroupSync();
  for (uint s = 128u; s > 0u; s >>= 1u) {
    if (gtid.x < s) {
      gsStatic[gtid.x] += gsStatic[gtid.x + s];
      gsWarp[gtid.x] += gsWarp[gtid.x + s];
      gsBig[gtid.x] += gsBig[gtid.x + s];
      gsCnt[gtid.x] += gsCnt[gtid.x + s];
    }
    GroupMemoryBarrierWithGroupSync();
  }
  if (gtid.x == 0u) {
    float cnt = max(gsCnt[0], 1.0);
    float meanS = gsStatic[0] / cnt;
    float meanW = gsWarp[0] / cnt;
    float bigFrac = gsBig[0] / cnt;
    float warpRatio = meanW / max(meanS, 1e-4);
    // Suppress hard scene cuts where most of the frame jumps and coarse warping fails to align it.
    float cutBig = smoothstep(0.55, 0.80, bigFrac);
    float cutBad = smoothstep(0.30, 0.55, warpRatio);
    float cutScale = 1.0 - cutBig * cutBad;
    outCut[uint2(0, 0)] = cutScale;
  }
}
)HLSL";

static const char* kCsFlowPrepConfCsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uFlowW; int uFlowH; float uShutter; uint uSeed; int uYuvBytes; int uTotalWords;
};
Texture2D<float4> prevTex : register(t0);
Texture2D<float4> nextTex : register(t1);
Texture2D<int2> rawFlow : register(t2);
Texture2D<float2> bwdFlowL1 : register(t3);
Texture2D<float> cutTex : register(t4);
SamplerState linSamp : register(s0);
RWTexture2D<float2> cleanFlow : register(u0);
RWTexture2D<float> confTex : register(u1);
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  if ((int)dtid.x >= uFlowW || (int)dtid.y >= uFlowH) return;
  float cutScale = cutTex.Load(int3(0, 0, 0));
  if (cutScale < 0.01) {
    cleanFlow[dtid.xy] = float2(0.0, 0.0);
    confTex[dtid.xy] = 0.0;
    return;
  }
  float2 v = float2(rawFlow.Load(int3(dtid.xy, 0))) * (1.0 / 32.0);
  float vLen = length(v);
  if (vLen < 0.5) {
    cleanFlow[dtid.xy] = float2(0.0, 0.0);
    confTex[dtid.xy] = 0.0;
    return;
  }
  if (vLen > 160.0) {
    v *= 160.0 / vLen;
    vLen = 160.0;
  }
  int bx = (int)dtid.x * 4;
  int by = (int)dtid.y * 4;
  if (bx >= uW || by >= uH) {
    cleanFlow[dtid.xy] = float2(0.0, 0.0);
    confTex[dtid.xy] = 0.0;
    return;
  }
  float2 invTexSz = float2(1.0 / float(uFlowW * 4), 1.0 / float(uFlowH * 4));
  float2 maxPt = float2(float(uW - 1), float(uH - 1));
  // Evaluate 5 points (4 corners + center) across the 4x4 block for static vs warp error and local contrast.
  float errStatic0 = 0.0, errStatic1 = 0.0, errWarp = 0.0;
  float minP = 1e6, maxP = -1e6, minN = 1e6, maxN = -1e6;
  int2 sOffs[5] = { int2(0, 0), int2(3, 0), int2(0, 3), int2(3, 3), int2(2, 2) };
  [unroll]
  for (int si = 0; si < 5; si++) {
    int2 p0 = min(int2(bx, by) + sOffs[si], int2(uW - 1, uH - 1));
    float2 pw = clamp(float2(p0) + v, float2(0.0, 0.0), maxPt);
    float2 uvW = (pw + 0.5) * invTexSz;
    float3 c0 = prevTex.Load(int3(p0, 0)).rgb;
    float3 c1 = nextTex.Load(int3(p0, 0)).rgb;
    float3 pW = prevTex.SampleLevel(linSamp, uvW, 0.0).rgb;
    float3 nW = nextTex.SampleLevel(linSamp, uvW, 0.0).rgb;
    float lp = dot(c0, float3(0.299, 0.587, 0.114));
    float ln = dot(nW, float3(0.299, 0.587, 0.114));
    minP = min(minP, lp); maxP = max(maxP, lp);
    minN = min(minN, ln); maxN = max(maxN, ln);
    float3 ds0 = abs(c0 - c1);
    float3 ds1 = abs(pW - nW);
    float3 dw = abs(c0 - nW);
    errStatic0 += ds0.r + ds0.g + ds0.b;
    errStatic1 += ds1.r + ds1.g + ds1.b;
    errWarp += dw.r + dw.g + dw.b;
  }
  errStatic0 *= (1.0 / 15.0);
  errStatic1 *= (1.0 / 15.0);
  errWarp *= (1.0 / 15.0);
  float rangeMin = min(maxP - minP, maxN - minN);

  // 1. Static zero-motion smooth gate.
  float motionEv = max(errStatic0, errStatic1);
  float cStatic = smoothstep(0.008, 0.018, motionEv);

  // 2. Warp error confidence: compare against motionEv (not just origin) so moving edges stay sharp.
  float rel = errWarp / max(motionEv, 1e-4);
  float cRel = 1.0 - smoothstep(0.32, 0.62, rel);
  float cAbs = 1.0 - smoothstep(0.035, 0.095, errWarp);
  float cWarp = min(cRel, cAbs);

  // 3. Symmetric L0 forward-backward consistency using min error across 3x3 L0 neighborhood
  //    (bwdFlowL1 slot actually binds median-filtered L0 backward flow, scaled x2 to full-res px).
  float2 dstPt = clamp(float2(bx + 1.5, by + 1.5) + v, float2(0.0, 0.0), maxPt);
  uint bwdW, bwdH;
  bwdFlowL1.GetDimensions(bwdW, bwdH);
  int2 blim = int2((int)bwdW - 1, (int)bwdH - 1);
  int2 bCenter = clamp(int2(round((dstPt + 0.5) * invTexSz * float2((float)bwdW, (float)bwdH) - 0.5)), int2(0, 0), blim);
  float fbErr = 1e6;
  [unroll]
  for (int by0 = -1; by0 <= 1; by0++) {
    [unroll]
    for (int bx0 = -1; bx0 <= 1; bx0++) {
      int2 bp = clamp(bCenter + int2(bx0, by0), int2(0, 0), blim);
      float2 vb = bwdFlowL1.Load(int3(bp, 0)) * 2.0;
      fbErr = min(fbErr, length(v + vb));
    }
  }
  float cFb = 1.0 - smoothstep(max(1.5, 0.14 * vLen), max(3.5, 0.28 * vLen), fbErr);

  // 4. 3x3 moving-neighbor agreement confidence: ignore static background (0) neighbors so sharp
  //    moving edges keep full confidence while chaotic/conflicting blocks on fast zooms fade to 0.
  int2 flim = int2(uFlowW - 1, uFlowH - 1);
  float2 movSum = float2(0.0, 0.0);
  float movCnt = 0.0;
  float agree = 0.0;
  [unroll]
  for (int ny = -1; ny <= 1; ny++) {
    [unroll]
    for (int nx = -1; nx <= 1; nx++) {
      if (nx == 0 && ny == 0) continue;
      int2 np = clamp(int2(dtid.xy) + int2(nx, ny), int2(0, 0), flim);
      float2 nv = float2(rawFlow.Load(int3(np, 0))) * (1.0 / 32.0);
      float nl = length(nv);
      if (nl >= 0.5) {
        movSum += nv;
        movCnt += 1.0;
        float diff = length(nv - v);
        if (diff <= max(3.5, 0.32 * vLen) && dot(nv, v) > 0.5 * vLen * nl) {
          agree += 1.0;
        }
      }
    }
  }
  float2 movAvg = (movCnt > 0.5) ? (movSum / movCnt) : v;
  float nDev = length(v - movAvg);
  float cNeighDev = 1.0 - smoothstep(max(3.0, 0.28 * vLen), max(7.0, 0.65 * vLen), nDev);
  float cNeighCnt = smoothstep(0.0, 2.0, agree);
  float cNeigh = min(cNeighDev, cNeighCnt);

  // 5. Smooth sub-pixel onset (min avoids compounding five 0.85 terms into 0.44).
  float cMag = smoothstep(0.5, 1.0, vLen);
  float conf = min(cutScale, min(cStatic, min(cWarp, min(cFb, min(cNeigh, cMag)))));

  // Attenuate uncertain vectors smoothly and keep only supported vectors in cleanFlow so
  // max-dilate never smears bad blocks across +-48 px while edges transition smoothly.
  cleanFlow[dtid.xy] = (conf >= 0.30) ? v : float2(0.0, 0.0);
  confTex[dtid.xy] = conf;
}
)HLSL";

static const char* kCsFlowBlurNv12CsHlsl = R"HLSL(
cbuffer Params : register(b0) {
  int uW; int uH; int uFlowW; int uFlowH; float uShutter; uint uSeed; int uYuvBytes; int uTotalWords;
};
Texture2D<float4> prevTex : register(t0);
Texture2D<float4> nextTex : register(t1);
Texture2D<float2> cleanFlow : register(t2);
Texture2D<float2> dilateFlow : register(t3);
Texture2D<float> confTex : register(t4);
SamplerState linSamp : register(s0);
RWTexture2D<unorm float> outY : register(u0);
RWTexture2D<unorm float2> outUV : register(u1);
uint3 pcg(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
float3 ditherAndQuant(float3 rgb, int2 p) {
  float3 q = floor(rgb * 255.0 + 0.5);
  float3 n = float3(pcg(uint3(uint2(p), uSeed)) % 3u) - 1.0;
  return clamp(q + n, 0.0, 255.0);
}
float rgbToY(float3 c) {
  return clamp(floor(16.0 + (0.182586 * c.r + 0.614231 * c.g + 0.062007 * c.b) + 0.5), 16.0, 235.0) / 255.0;
}
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  uint x2 = dtid.x * 2u;
  uint y2 = dtid.y * 2u;
  if ((int)x2 >= uW || (int)y2 >= uH) return;
  int2 p00 = int2(x2, y2);
  int2 gp = int2(min((int)(x2 >> 2u), uFlowW - 1), min((int)(y2 >> 2u), uFlowH - 1));
  float2 vDom = dilateFlow.Load(int3(gp, 0));
  float domLen2 = dot(vDom, vDom);
  float4 f00 = 0.0, f10 = 0.0, f01 = 0.0, f11 = 0.0;
  float invTaps = 0.0;
  float cLoc = 0.0;
  float locActive = 0.0;
  [branch]
  if (domLen2 >= 0.25 && uShutter > 0.0001) {
    float2 invTexSz = float2(1.0 / float(uFlowW * 4), 1.0 / float(uFlowH * 4));
    float4 uvBase = (float4(float2(p00), float2(p00) + 1.0) + 0.5) * invTexSz.xyxy;
    float4 uvLim = float4(0.5 * invTexSz, (float2(float(uW), float(uH)) - 0.5) * invTexSz);
    float2 uvC = 0.5 * (uvBase.xy + uvBase.zw);
    float2 vLoc = cleanFlow.SampleLevel(linSamp, uvC, 0.0);
    cLoc = saturate(confTex.SampleLevel(linSamp, uvC, 0.0));
    float locLen2 = dot(vLoc, vLoc);
    locActive = smoothstep(0.25, 1.0, locLen2);
    float2 vUse = (locLen2 > 0.25 && dot(vLoc, vDom) < 0.45 * domLen2) ? vLoc : vDom;
    float useLen2 = dot(vUse, vUse);
    int taps = clamp((int)ceil(sqrt(useLen2) * uShutter * 1.5), 4, 16);
    invTaps = 1.0 / float(taps);
    float2 stepUv = vUse * (uShutter * invTaps) * invTexSz;
    float wOff = 0.10 * useLen2;
    float wScale = 1.0 / max(0.20 * useLen2, 1e-4);
    [loop]
    for (int i = 0; i < taps; i++) {
      float4 uv = clamp(uvBase - (float(i) + 0.5) * stepUv.xyxy, uvLim.xyxy, uvLim.zwzw);
      float2 uvM = 0.5 * (uv.xy + uv.zw);
      float cQ = smoothstep(0.15, 0.80, saturate(confTex.SampleLevel(linSamp, uvM, 0.0)));
      float wFg = cQ * saturate((dot(cleanFlow.SampleLevel(linSamp, uvM, 0.0), vUse) - wOff) * wScale);
      f00 += wFg * float4(prevTex.SampleLevel(linSamp, uv.xy, 0.0).rgb, 1.0);
      f10 += wFg * float4(prevTex.SampleLevel(linSamp, uv.zy, 0.0).rgb, 0.0);
      f01 += wFg * float4(prevTex.SampleLevel(linSamp, uv.xw, 0.0).rgb, 0.0);
      f11 += wFg * float4(prevTex.SampleLevel(linSamp, uv.zw, 0.0).rgb, 0.0);
    }
  }
  float3 pC00 = prevTex.Load(int3(p00, 0)).rgb;
  float3 pC10 = prevTex.Load(int3(p00 + int2(1, 0), 0)).rgb;
  float3 pC01 = prevTex.Load(int3(p00 + int2(0, 1), 0)).rgb;
  float3 pC11 = prevTex.Load(int3(p00 + int2(1, 1), 0)).rgb;
  float wNext = smoothstep(0.15, 0.80, saturate(cLoc * locActive));
  float3 c00 = pC00, c10 = pC10, c01 = pC01, c11 = pC11;
  [branch]
  if (wNext > 0.001) {
    c00 = lerp(pC00, nextTex.Load(int3(p00, 0)).rgb, wNext);
    c10 = lerp(pC10, nextTex.Load(int3(p00 + int2(1, 0), 0)).rgb, wNext);
    c01 = lerp(pC01, nextTex.Load(int3(p00 + int2(0, 1), 0)).rgb, wNext);
    c11 = lerp(pC11, nextTex.Load(int3(p00 + int2(1, 1), 0)).rgb, wNext);
  }
  float bgKeep = 1.0 - f00.w * invTaps;
  c00 = c00 * bgKeep + f00.rgb * invTaps;
  c10 = c10 * bgKeep + f10.rgb * invTaps;
  c01 = c01 * bgKeep + f01.rgb * invTaps;
  c11 = c11 * bgKeep + f11.rgb * invTaps;
  c00 = ditherAndQuant(c00, p00);
  c10 = ditherAndQuant(c10, p00 + int2(1, 0));
  c01 = ditherAndQuant(c01, p00 + int2(0, 1));
  c11 = ditherAndQuant(c11, p00 + int2(1, 1));
  outY[uint2(x2, y2)] = rgbToY(c00);
  outY[uint2(x2 + 1u, y2)] = rgbToY(c10);
  outY[uint2(x2, y2 + 1u)] = rgbToY(c01);
  outY[uint2(x2 + 1u, y2 + 1u)] = rgbToY(c11);
  float3 ca = 0.25 * (c00 + c10 + c01 + c11);
  float u = clamp(floor(128.0 + (-0.100644 * ca.r - 0.338572 * ca.g + 0.439216 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  float v = clamp(floor(128.0 + (0.439216 * ca.r - 0.398942 * ca.g - 0.040274 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  outUV[dtid.xy] = float2(u, v);
}
)HLSL";


static const int MK = 8;
static const int STAGING_SLOTS = 10;
static const int NVENC_RING = 10;
static const int TEX_QUERY_SLOTS = 32;

static const char* kCompositeVideoNv12CsHlsl = R"HLSL(
cbuffer VideoCompParams : register(b0) {
  int uW; int uH; int uVidW; int uVidH;
  float uDstX; float uDstY; float uDstW; float uDstH;
  float uSrcX; float uSrcY; float uSrcW; float uSrcH;
  float uRadius; uint uSeed; int uBt709; int uAlphaOverlay;
};
Texture2D<float4> domTex : register(t0);
Texture2D<unorm float> vidY : register(t1);
Texture2D<unorm float2> vidUV : register(t2);
SamplerState linSamp : register(s0);
RWTexture2D<unorm float> outY : register(u0);
RWTexture2D<unorm float2> outUV : register(u1);
uint3 pcg(uint3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
float roundedRectCov(float2 p) {
  float2 halfSz = float2(uDstW, uDstH) * 0.5;
  float2 center = float2(uDstX, uDstY) + halfSz;
  float r = min(uRadius, min(halfSz.x, halfSz.y));
  float2 q = abs(p - center) - (halfSz - r);
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  return saturate(0.5 - d);
}
float3 sampleVideoRgb(float2 p) {
  float2 rel = (p - float2(uDstX, uDstY)) / max(float2(uDstW, uDstH), float2(1.0, 1.0));
  float2 sp = float2(uSrcX, uSrcY) + rel * float2(uSrcW, uSrcH);
  float2 uv = clamp(sp, float2(0.5, 0.5), float2(float(uVidW) - 0.5, float(uVidH) - 0.5)) / float2(float(uVidW), float(uVidH));
  float y = (vidY.SampleLevel(linSamp, uv, 0.0) * 255.0 - 16.0) * (1.0 / 219.0);
  float2 cbcr = (vidUV.SampleLevel(linSamp, uv, 0.0) * 255.0 - 128.0) * (1.0 / 224.0);
  float3 rgb;
  if (uBt709 != 0) {
    rgb.r = y + 1.5748 * cbcr.y;
    rgb.g = y - 0.187324 * cbcr.x - 0.468124 * cbcr.y;
    rgb.b = y + 1.8556 * cbcr.x;
  } else {
    rgb.r = y + 1.402 * cbcr.y;
    rgb.g = y - 0.344136 * cbcr.x - 0.714136 * cbcr.y;
    rgb.b = y + 1.772 * cbcr.x;
  }
  return saturate(rgb);
}
float3 evalCompDither(int2 p) {
  float4 dom = domTex.Load(int3(p, 0));
  float cov = roundedRectCov(float2(p) + 0.5);
  float3 rgb = dom.rgb;
  if (cov > 0.0001) {
    float3 vr = sampleVideoRgb(float2(p) + 0.5);
    float3 mixed = (uAlphaOverlay != 0) ? saturate(dom.rgb + (1.0 - dom.a) * vr) : vr;
    rgb = (cov >= 0.9999) ? mixed : lerp(dom.rgb, mixed, cov);
  }
  float3 q = floor(rgb * 255.0 + 0.5);
  float3 n = float3(pcg(uint3(uint2(p), uSeed)) % 3u) - 1.0;
  return clamp(q + n, 0.0, 255.0);
}
float rgbToY(float3 c) {
  return clamp(floor(16.0 + (0.182586 * c.r + 0.614231 * c.g + 0.062007 * c.b) + 0.5), 16.0, 235.0) / 255.0;
}
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  uint x2 = dtid.x * 2u, y2 = dtid.y * 2u;
  if (x2 >= (uint)uW || y2 >= (uint)uH) return;
  int2 p00 = int2(x2, y2);
  float3 c00 = evalCompDither(p00);
  float3 c10 = evalCompDither(p00 + int2(1, 0));
  float3 c01 = evalCompDither(p00 + int2(0, 1));
  float3 c11 = evalCompDither(p00 + int2(1, 1));
  outY[uint2(x2, y2)] = rgbToY(c00);
  outY[uint2(x2 + 1u, y2)] = rgbToY(c10);
  outY[uint2(x2, y2 + 1u)] = rgbToY(c01);
  outY[uint2(x2 + 1u, y2 + 1u)] = rgbToY(c11);
  float3 ca = 0.25 * (c00 + c10 + c01 + c11);
  float u = clamp(floor(128.0 + (-0.100644 * ca.r - 0.338572 * ca.g + 0.439216 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  float v = clamp(floor(128.0 + (0.439216 * ca.r - 0.398942 * ca.g - 0.040274 * ca.b) + 0.5), 16.0, 240.0) / 255.0;
  outUV[dtid.xy] = float2(u, v);
}
)HLSL";

static const char* kCompositeVideoBgraCsHlsl = R"HLSL(
cbuffer VideoCompParams : register(b0) {
  int uW; int uH; int uVidW; int uVidH;
  float uDstX; float uDstY; float uDstW; float uDstH;
  float uSrcX; float uSrcY; float uSrcW; float uSrcH;
  float uRadius; uint uSeed; int uBt709; int uAlphaOverlay;
};
Texture2D<float4> domTex : register(t0);
Texture2D<unorm float> vidY : register(t1);
Texture2D<unorm float2> vidUV : register(t2);
SamplerState linSamp : register(s0);
RWTexture2D<unorm float4> outRgba : register(u0);
float roundedRectCov(float2 p) {
  float2 halfSz = float2(uDstW, uDstH) * 0.5;
  float2 center = float2(uDstX, uDstY) + halfSz;
  float r = min(uRadius, min(halfSz.x, halfSz.y));
  float2 q = abs(p - center) - (halfSz - r);
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  return saturate(0.5 - d);
}
float3 sampleVideoRgb(float2 p) {
  float2 rel = (p - float2(uDstX, uDstY)) / max(float2(uDstW, uDstH), float2(1.0, 1.0));
  float2 sp = float2(uSrcX, uSrcY) + rel * float2(uSrcW, uSrcH);
  float2 uv = clamp(sp, float2(0.5, 0.5), float2(float(uVidW) - 0.5, float(uVidH) - 0.5)) / float2(float(uVidW), float(uVidH));
  float y = (vidY.SampleLevel(linSamp, uv, 0.0) * 255.0 - 16.0) * (1.0 / 219.0);
  float2 cbcr = (vidUV.SampleLevel(linSamp, uv, 0.0) * 255.0 - 128.0) * (1.0 / 224.0);
  float3 rgb;
  if (uBt709 != 0) {
    rgb.r = y + 1.5748 * cbcr.y;
    rgb.g = y - 0.187324 * cbcr.x - 0.468124 * cbcr.y;
    rgb.b = y + 1.8556 * cbcr.x;
  } else {
    rgb.r = y + 1.402 * cbcr.y;
    rgb.g = y - 0.344136 * cbcr.x - 0.714136 * cbcr.y;
    rgb.b = y + 1.772 * cbcr.x;
  }
  return saturate(rgb);
}
[numthreads(16, 16, 1)]
void main(uint3 dtid : SV_DispatchThreadID) {
  if (dtid.x >= (uint)uW || dtid.y >= (uint)uH) return;
  int2 p = int2(dtid.xy);
  float4 dom = domTex.Load(int3(p, 0));
  float cov = roundedRectCov(float2(p) + 0.5);
  float3 rgb = dom.rgb;
  if (cov > 0.0001) {
    float3 vr = sampleVideoRgb(float2(p) + 0.5);
    float3 mixed = (uAlphaOverlay != 0) ? saturate(dom.rgb + (1.0 - dom.a) * vr) : vr;
    rgb = (cov >= 0.9999) ? mixed : lerp(dom.rgb, mixed, cov);
  }
  outRgba[dtid.xy] = float4(rgb, 1.0);
}
)HLSL";

struct VideoCompParams {
  int32_t W, H, vidW, vidH;
  float dstX, dstY, dstW, dstH;
  float srcX, srcY, srcW, srcH;
  float radius; uint32_t seed; int32_t bt709; int32_t alphaOverlay;
};

struct AccumParams { uint32_t W, H, first, pad; };
struct PackParams { int32_t W, H, sub; uint32_t seed; int32_t yuvBytes, totalWords, pad0, pad1; };
struct NvofParams { int32_t W, H, flowW, flowH; float shutter; uint32_t seed; int32_t yuvBytes, totalWords; };
struct CsFlowParams {
  int32_t dstW, dstH, srcW, srcH;
  int32_t cw, ch, radius, fullW;
  int32_t fullH, useBwd, coordScale, pad1;
};
enum FlowSource { FLOW_NONE = 0, FLOW_NVOF = 1, FLOW_COMPUTE = 2 };
struct NvTask { int kind; int slot; int frameIdx; double queuedAt; uint64_t fenceVal = 0; }; // 0=ENCODE, 1=EOS, 2=STOP
struct StagingSlot { ID3D11Buffer* buf = nullptr; ID3D11Query* query = nullptr; bool busy = false; double queuedAt = 0.0; };
struct PendingNvenc { int slot; NV_ENC_INPUT_PTR mapped; double queuedAt; };

#ifdef USE_PRECOMPILED_DXBC
static bool create_cs_dxbc(ID3D11Device* dev, const BYTE* dxbc, size_t len, ID3D11ComputeShader** outCs, std::string& errOut) {
  if (FAILED(dev->CreateComputeShader(dxbc, len, nullptr, outCs))) { errOut = "CreateComputeShader(DXBC) failed"; return false; }
  return true;
}
#else
static bool compile_cs(ID3D11Device* dev, const char* src, ID3D11ComputeShader** outCs, std::string& errOut) {
  ID3DBlob* blob = nullptr; ID3DBlob* err = nullptr;
  HRESULT hr = D3DCompile(src, strlen(src), nullptr, nullptr, nullptr, "main", "cs_5_0",
                          D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &blob, &err);
  if (FAILED(hr)) {
    errOut = err ? std::string((const char*)err->GetBufferPointer(), err->GetBufferSize()) : "D3DCompile failed";
    if (err) err->Release();
    return false;
  }
  if (err) err->Release();
  hr = dev->CreateComputeShader(blob->GetBufferPointer(), blob->GetBufferSize(), nullptr, outCs);
  blob->Release();
  if (FAILED(hr)) { errOut = "CreateComputeShader failed"; return false; }
  return true;
}
#endif

static GUID resolve_nvenc_preset(int presetMode) {
  char buf[32] = {};
  DWORD n = GetEnvironmentVariableA("SEEK2MP4_NVENC_PRESET", buf, sizeof(buf));
  if (n > 0) {
    if (_stricmp(buf, "p1") == 0) return NV_ENC_PRESET_P1_GUID;
    if (_stricmp(buf, "p2") == 0) return NV_ENC_PRESET_P2_GUID;
    if (_stricmp(buf, "p3") == 0) return NV_ENC_PRESET_P3_GUID;
    if (_stricmp(buf, "p4") == 0) return NV_ENC_PRESET_P4_GUID;
    if (_stricmp(buf, "p5") == 0) return NV_ENC_PRESET_P5_GUID;
    if (_stricmp(buf, "p6") == 0) return NV_ENC_PRESET_P6_GUID;
    if (_stricmp(buf, "p7") == 0) return NV_ENC_PRESET_P7_GUID;
  }
  if (presetMode == 1) return NV_ENC_PRESET_P1_GUID;
  if (presetMode == 2) return NV_ENC_PRESET_P6_GUID;
  // balanced: P2 (+ spatial AQ below). On RTX 3060 Laptop at QP 11, P4 took 1.5-1.8x longer than P2
  // for -0.03..-0.05 dB PSNR and only ~4% smaller files (docs/PERFORMANCE-RESEARCH.md, round 16).
  return NV_ENC_PRESET_P2_GUID;
}

static uint32_t resolve_nvenc_tuning() {
  char buf[32] = {};
  DWORD n = GetEnvironmentVariableA("SEEK2MP4_NVENC_TUNING", buf, sizeof(buf));
  if (n > 0) {
    if (_stricmp(buf, "ll") == 0 || _stricmp(buf, "low-latency") == 0) return NV_ENC_TUNING_INFO_LOW_LATENCY;
    if (_stricmp(buf, "ull") == 0 || _stricmp(buf, "ultra-low-latency") == 0) return NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
  }
  return NV_ENC_TUNING_INFO_HIGH_QUALITY;
}

// SEEK2MP4_NVOF_PERF (slow | medium | fast) always wins. Otherwise --preset fast (presetMode 1) uses the
// FAST OFA level (OFA ~69% vs ~93% busy, ~0.3 dB PSNR cost); balanced/quality keep MEDIUM.
static uint32_t resolve_nvof_perf(int presetMode) {
  char buf[32] = {};
  DWORD n = GetEnvironmentVariableA("SEEK2MP4_NVOF_PERF", buf, sizeof(buf));
  if (n > 0) {
    if (_stricmp(buf, "slow") == 0) return NV_OF_PERF_LEVEL_SLOW;
    if (_stricmp(buf, "medium") == 0) return NV_OF_PERF_LEVEL_MEDIUM;
    if (_stricmp(buf, "fast") == 0) return NV_OF_PERF_LEVEL_FAST;
  }
  if (presetMode == 1) return NV_OF_PERF_LEVEL_FAST;
  return NV_OF_PERF_LEVEL_MEDIUM;
}

static int detect_nvenc_engines_for_name(const char* rawName) {
  if (!rawName || !*rawName) return 0;
  std::string s;
  for (const char* p = rawName; *p; ++p) s.push_back((char)tolower((unsigned char)*p));
  if (s.find("nvidia") == std::string::npos && s.find("geforce") == std::string::npos &&
      s.find("quadro") == std::string::npos && s.find("tesla") == std::string::npos &&
      s.find("rtx") == std::string::npos) return 0;
  const bool isLaptop = (s.find("laptop") != std::string::npos || s.find("mobile") != std::string::npos || s.find("max-q") != std::string::npos);
  if (s.find("a100") != std::string::npos || s.find("h100") != std::string::npos ||
      s.find("h200") != std::string::npos || s.find("b100") != std::string::npos ||
      s.find("b200") != std::string::npos || s.find("gb200") != std::string::npos) return 0;
  if (s.find("rtx 5090") != std::string::npos) return isLaptop ? 2 : 3;
  if (s.find("rtx 5080") != std::string::npos) return 2;
  if (s.find("rtx 5070 ti") != std::string::npos) return isLaptop ? 1 : 2;
  if (s.find("rtx 5070") != std::string::npos || s.find("rtx 5060") != std::string::npos || s.find("rtx 5050") != std::string::npos) return 1;
  if (s.find("rtx pro 6000") != std::string::npos || s.find("rtx pro 5000") != std::string::npos) return 3;
  if (s.find("rtx pro 4500") != std::string::npos || s.find("rtx pro 4000") != std::string::npos) return 2;
  if (s.find("rtx pro 2000") != std::string::npos) return 1;
  if (s.find("rtx 6000 ada") != std::string::npos || s.find("rtx 5000 ada") != std::string::npos || s.find("l40") != std::string::npos) return 3;
  if (s.find("rtx 4090") != std::string::npos || s.find("rtx 4080") != std::string::npos || s.find("rtx 4070 ti") != std::string::npos) return 2;
  if (s.find("rtx 4500 ada") != std::string::npos || s.find("rtx 4000 ada") != std::string::npos ||
      s.find("rtx 3500 ada") != std::string::npos || s.find("nvidia l4") != std::string::npos || s.find("tesla l4") != std::string::npos) return 2;
  if (s.find("rtx 4070") != std::string::npos || s.find("rtx 4060") != std::string::npos ||
      s.find("rtx 4050") != std::string::npos || s.find("rtx 2000 ada") != std::string::npos) return 1;
  if (s.find("a16") != std::string::npos) return 2;
  return 1;
}

static int detect_physical_cpu_cores() {
  DWORD len = 0;
  GetLogicalProcessorInformationEx(RelationProcessorCore, nullptr, &len);
  if (len == 0) return 0;
  std::vector<uint8_t> buf(len);
  if (!GetLogicalProcessorInformationEx(RelationProcessorCore, (PSYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX)buf.data(), &len)) {
    return 0;
  }
  int cores = 0;
  DWORD off = 0;
  while (off < len) {
    auto* info = (PSYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX)(buf.data() + off);
    if (info->Size == 0) break;
    if (info->Relationship == RelationProcessorCore) cores++;
    off += info->Size;
  }
  return cores;
}

// ---------------------------------------------------------------------------------------------
// Media Foundation hardware H.264 encoder (Intel QuickSync and AMD AMF). The engine's
// NV12 ring goes to the encoder MFT as D3D11 surfaces, so frames never leave the GPU, like Direct
// NVENC. Measured on an Intel HD Graphics 630: 1080x1920 at ~171 fps, against 97-111 fps for
// ffmpeg h264_qsv fed from system memory; a flushed encoder whose media types are set again writes
// the same bytes as a new one (~1 ms instead of ~200 ms to create it).
static bool ensure_mf_started();

struct MfShared {
  std::mutex m;
  std::condition_variable cv;
  std::deque<MediaEventType> events;
  std::deque<NvTask> tasks;
  HRESULT err = S_OK;
  bool ended = false;
};

// Receives the asynchronous MFT's events (METransformNeedInput / HaveOutput / DrainComplete) and
// hands them to the engine's encoder thread. Holds MfShared by shared_ptr: MF may call it once more
// (MF_E_SHUTDOWN) after the engine released the transform.
struct MfEventCb : IMFAsyncCallback {
  LONG ref = 1;
  IMFMediaEventGenerator* gen = nullptr;
  std::shared_ptr<MfShared> sh;
  virtual ~MfEventCb() { if (gen) gen->Release(); }
  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IMFAsyncCallback)) { *ppv = static_cast<IMFAsyncCallback*>(this); AddRef(); return S_OK; }
    *ppv = nullptr; return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return (ULONG)InterlockedIncrement(&ref); }
  STDMETHODIMP_(ULONG) Release() override { LONG r = InterlockedDecrement(&ref); if (r == 0) delete this; return (ULONG)r; }
  STDMETHODIMP GetParameters(DWORD*, DWORD*) override { return E_NOTIMPL; }
  STDMETHODIMP Invoke(IMFAsyncResult* res) override {
    IMFMediaEvent* ev = nullptr;
    HRESULT hr = gen->EndGetEvent(res, &ev);
    MediaEventType t = MEUnknown; HRESULT st = S_OK;
    if (SUCCEEDED(hr) && ev) { ev->GetType(&t); ev->GetStatus(&st); }
    if (ev) ev->Release();
    {
      std::lock_guard<std::mutex> lk(sh->m);
      if (FAILED(hr)) { sh->ended = true; if (hr != MF_E_SHUTDOWN) sh->err = hr; }
      else { if (FAILED(st) && SUCCEEDED(sh->err)) sh->err = st; sh->events.push_back(t); }
    }
    sh->cv.notify_all();
    if (SUCCEEDED(hr) && FAILED(gen->BeginGetEvent(this, nullptr))) {
      { std::lock_guard<std::mutex> lk(sh->m); sh->ended = true; }
      sh->cv.notify_all();
    }
    return S_OK;
  }
};

static bool mf_vendor_has_encoder(UINT vendorId) {
  return vendorId == 0x8086 || vendorId == 0x1002 || vendorId == 0x1022;
}

// Whether this engine may encode through Media Foundation: Intel and AMD by default, never with
// SEEK2MP4_MF=0.
static bool mf_vendor_allowed(UINT vendorId) {
  char b[8] = {};
  DWORD n = GetEnvironmentVariableA("SEEK2MP4_MF", b, sizeof(b));
  if (n > 0 && b[0] == '0') return false;
  return vendorId == 0x8086 || vendorId == 0x1002 || vendorId == 0x1022;
}

static bool is_amd_vendor(UINT vendorId) {
  return vendorId == 0x1002 || vendorId == 0x1022;
}

static bool env_force_compute_flow() {
  char buf[32] = {};
  DWORD n = GetEnvironmentVariableA("SEEK2MP4_FLOW_SOURCE", buf, sizeof(buf));
  if (n == 0 || n >= sizeof(buf)) return false;
  std::string v(buf, n);
  for (auto& c : v) c = (char)tolower((unsigned char)c);
  return v == "compute" || v == "cs";
}

static FlowSource resolve_flow_source(UINT vendorId) {
  if (is_amd_vendor(vendorId)) return FLOW_COMPUTE;
  if (vendorId == 0x10de || vendorId == 0) {
    return env_force_compute_flow() ? FLOW_COMPUTE : FLOW_NVOF;
  }
  return FLOW_NONE;
}

// Whether this engine may encode directly through amfrt64.dll on AMD: on by default, off with
// SEEK2MP4_AMF=0 (falls back to Media Foundation) or SEEK2MP4_MF=0 (falls back to ffmpeg).
static bool amf_allowed() {
  char b[8] = {};
  DWORD n = GetEnvironmentVariableA("SEEK2MP4_MF", b, sizeof(b));
  if (n > 0 && b[0] == '0') return false;
  n = GetEnvironmentVariableA("SEEK2MP4_AMF", b, sizeof(b));
  if (n > 0 && b[0] == '0') return false;
  return true;
}

static bool dxgi_adapter_of(ID3D11Device* dev, LUID& luid, UINT& vendorId) {
  bool ok = false;
  IDXGIDevice* dxgiDev = nullptr;
  if (dev && SUCCEEDED(dev->QueryInterface(__uuidof(IDXGIDevice), (void**)&dxgiDev)) && dxgiDev) {
    IDXGIAdapter* adapter = nullptr;
    if (SUCCEEDED(dxgiDev->GetAdapter(&adapter)) && adapter) {
      DXGI_ADAPTER_DESC ad = {};
      if (SUCCEEDED(adapter->GetDesc(&ad))) { luid = ad.AdapterLuid; vendorId = ad.VendorId; ok = true; }
      adapter->Release();
    }
    dxgiDev->Release();
  }
  return ok;
}

typedef HRESULT (WINAPI *PFN_MFTEnum2)(GUID, UINT32, const MFT_REGISTER_TYPE_INFO*, const MFT_REGISTER_TYPE_INFO*,
                                       IMFAttributes*, IMFActivate***, UINT32*);

// Friendly name of the hardware NV12 -> H.264 encoder MFT of the adapter with this LUID ("" if none);
// *outAct (optional) receives its activation object. MFTEnum2 (Windows 10 1703+) is looked up at run
// time so the addon still loads where it is missing.
static std::string mf_find_h264_encoder(const LUID& luid, IMFActivate** outAct) {
  if (outAct) *outAct = nullptr;
  HRESULT hrCo = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  (void)hrCo;
  if (!ensure_mf_started()) return "";
  HMODULE mfplat = GetModuleHandleW(L"mfplat.dll");
  auto pEnum2 = mfplat ? (PFN_MFTEnum2)GetProcAddress(mfplat, "MFTEnum2") : nullptr;
  if (!pEnum2) return "";
  MFT_REGISTER_TYPE_INFO inT = { MFMediaType_Video, MFVideoFormat_NV12 };
  MFT_REGISTER_TYPE_INFO outT = { MFMediaType_Video, MFVideoFormat_H264 };
  IMFAttributes* ea = nullptr;
  if (FAILED(MFCreateAttributes(&ea, 1)) || !ea) return "";
  ea->SetBlob(MFT_ENUM_ADAPTER_LUID, (const UINT8*)&luid, sizeof(LUID));
  IMFActivate** acts = nullptr; UINT32 n = 0;
  HRESULT hr = pEnum2(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, &inT, &outT, ea, &acts, &n);
  ea->Release();
  std::string name;
  if (SUCCEEDED(hr) && acts && n > 0) {
    WCHAR* nm = nullptr; UINT32 len = 0;
    if (SUCCEEDED(acts[0]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &nm, &len)) && nm) {
      // ASCII only, like the DXGI renderer names ("Intel(R) HD Graphics 630"): consoles with an
      // OEM code page print the UTF-8 registered sign as junk.
      for (const WCHAR* c = nm; *c; c++) {
        if (*c == 0x00AE) name += "(R)";
        else if (*c == 0x2122) name += "(TM)";
        else if (*c >= 0x20 && *c < 0x7F) name += (char)*c;
      }
      CoTaskMemFree(nm);
    }
    if (name.empty()) name = "Hardware H.264 encoder MFT";
    if (outAct) { *outAct = acts[0]; acts[0]->AddRef(); }
  }
  if (acts) { for (UINT32 i = 0; i < n; i++) if (acts[i]) acts[i]->Release(); CoTaskMemFree(acts); }
  return name;
}

// Whether an Annex-B access unit holds a coded picture (NAL type 1 or 5), not only parameter sets.
static bool annexb_has_vcl(const uint8_t* p, size_t n) {
  for (size_t i = 0; i + 3 < n; i++) {
    if (p[i] == 0 && p[i + 1] == 0 && p[i + 2] == 1) {
      uint8_t t = p[i + 3] & 0x1Fu;
      if (t == 1 || t == 5) return true;
      i += 2;
    }
  }
  return false;
}

struct GpuInfoEntry { std::string name; int nvencEngines = 0; int vramMiB = 0; };
struct GpuCaps {
  std::string gpuRenderer;
  bool nvencAvailable = false;
  int nvencEngines = 0;
  std::string nvencEnginesSource = "none";
  int physicalGpus = 0;
  int vramMiB = 0;
  int physicalCores = 0;
  std::vector<GpuInfoEntry> gpus;
  bool nvofAvailable = false;
  std::string nvofApiVersion;
  bool computeFlowAvailable = false;
  std::string opticalFlowSource; // "nvof", "compute", or ""
  unsigned adapterVendorId = 0;
  std::string mfEncoder; // hardware H.264 encoder MFT of the render adapter (Intel/AMD), "" if none
  bool amfAvailable = false; // direct amfrt64.dll encoder available on an AMD render adapter
};

// The driver's DLLs live in System32. By name alone, Windows would go on to the current folder and PATH when
// one is missing (nvml.dll on a computer without NVIDIA), and run a DLL that a download left there.
static HMODULE load_system_dll(const wchar_t* name) {
  return LoadLibraryExW(name, nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
}

// Older non-DCH NVIDIA drivers placed nvml.dll under %ProgramFiles%\NVIDIA Corporation\NVSMI\.
// Never search the current folder or PATH: try System32 first, then that fixed Program Files path.
static HMODULE load_nvml_dll() {
  HMODULE h = load_system_dll(L"nvml.dll");
  if (h) return h;
  PWSTR pf = nullptr;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_ProgramFiles, 0, nullptr, &pf)) && pf) {
    std::wstring full = std::wstring(pf) + L"\\NVIDIA Corporation\\NVSMI\\nvml.dll";
    CoTaskMemFree(pf);
    h = LoadLibraryExW(full.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
  }
  return h;
}

struct SharedGpu {
  std::mutex initMtx; // Protects shared adapter info and lazy NVENC/NVOF DLL loading across threads
  bool ready = false;

  HMODULE nvDll = nullptr;
  bool nvApiLoaded = false;
  NV_ENCODE_API_FUNCTION_LIST nvFn = {};

  HMODULE nvofDll = nullptr;
  bool nvofChecked = false;
  bool nvofApiLoaded = false;
  bool nvofHwSupported = false;
  uint32_t nvofApiVersion = 0;
  NV_OF_D3D11_API_FUNCTION_LIST nvofFn = {};

  HMODULE amfDll = nullptr;
  bool amfChecked = false;
  amf::AMFFactory* amfFactory = nullptr;

  bool ensureAmfApi() {
    std::lock_guard<std::mutex> lk(initMtx);
    if (amfChecked) return amfFactory != nullptr;
    amfChecked = true;
    amfDll = load_system_dll(L"amfrt64.dll");
    if (!amfDll) return false;
    auto pInit = (AMFInit_Fn)GetProcAddress(amfDll, AMF_INIT_FUNCTION_NAME);
    if (!pInit) return false;
    amf::AMFFactory* fac = nullptr;
    amf::AMF_RESULT ar = pInit(AMF_MIN_INIT_VERSION, &fac);
    if (ar != amf::AMF_OK || !fac) ar = pInit(AMF_FULL_VERSION, &fac);
    if (ar != amf::AMF_OK || !fac) return false;
    amfFactory = fac;
    return true;
  }

  std::string gpuRenderer;
  std::string adapterName;
  int adapterVramMiB = 0;
  unsigned adapterVendorId = 0;
  LUID adapterLuid = {};
  bool hasAdapterLuid = false;
  std::mutex nvofMtx; // NVOF lifecycle (create/init/register/unregister/destroy) across engines
  // Core v4.2: nvOFExecute() runs WITHOUT the process-global nvofMtx (each engine owns its dev/ctx/nvOf;
  // callers still hold their per-engine devMtx). SEEK2MP4_NVOF_LOCK=1 restores the global lock for A/B.
  static bool nvofExecNeedsGlobalLock() {
    static const bool on = []() { char b[8] = {}; DWORD n = GetEnvironmentVariableA("SEEK2MP4_NVOF_LOCK", b, sizeof(b)); return n > 0 && b[0] == '1'; }();
    return on;
  }
  NV_OF_STATUS nvofExecute(NvOFHandle h, const NV_OF_EXECUTE_INPUT_PARAMS* in, NV_OF_EXECUTE_OUTPUT_PARAMS* out) {
    if (nvofExecNeedsGlobalLock()) { std::lock_guard<std::mutex> oflk(nvofMtx); return nvofFn.nvOFExecute(h, in, out); }
    return nvofFn.nvOFExecute(h, in, out);
  }

  bool ensureNvencApi() {
    std::lock_guard<std::mutex> lk(initMtx);
    if (nvApiLoaded) return true;
    nvDll = load_system_dll(L"nvEncodeAPI64.dll");
    if (!nvDll) return false;
    auto pCreate = (PFN_NvEncodeAPICreateInstance)GetProcAddress(nvDll, "NvEncodeAPICreateInstance");
    if (!pCreate) return false;
    memset(&nvFn, 0, sizeof(nvFn));
    nvFn.version = NVENCAPI_STRUCT_VERSION(2);
    if (pCreate(&nvFn) != NV_ENC_SUCCESS) return false;
    nvApiLoaded = true;
    return true;
  }

  bool ensureNvofApi(ID3D11Device* devForProbe = nullptr, ID3D11DeviceContext* ctxForProbe = nullptr) {
    std::lock_guard<std::mutex> lk(initMtx);
    if (nvofChecked) return nvofApiLoaded && nvofHwSupported;
    nvofChecked = true;
    nvofDll = load_system_dll(L"nvofapi64.dll");
    if (!nvofDll) return false;
    auto pMaxVer = (PFN_NvOFGetMaxSupportedApiVersion)GetProcAddress(nvofDll, "NvOFGetMaxSupportedApiVersion");
    auto pCreate = (PFN_NvOFAPICreateInstanceD3D11)GetProcAddress(nvofDll, "NvOFAPICreateInstanceD3D11");
    if (!pCreate) return false;
    uint32_t maxVer = NV_OF_API_VERSION_5_0;
    if (pMaxVer) { uint32_t mv = 0; if (pMaxVer(&mv) == NV_OF_SUCCESS && mv > 0) maxVer = mv; }
    const uint32_t candidates[] = { NV_OF_API_VERSION_5_0, NV_OF_API_VERSION_4_0, NV_OF_API_VERSION_3_0 };
    for (uint32_t ver : candidates) {
      if (ver > maxVer) continue;
      memset(&nvofFn, 0, sizeof(nvofFn));
      if (pCreate(ver, &nvofFn) == NV_OF_SUCCESS &&
          nvofFn.nvCreateOpticalFlowD3D11 && nvofFn.nvOFInit &&
          nvofFn.nvOFRegisterResourceD3D11 && nvofFn.nvOFUnregisterResourceD3D11 &&
          nvofFn.nvOFExecute && nvofFn.nvOFDestroy) {
        nvofApiLoaded = true; nvofApiVersion = ver; break;
      }
    }
    if (!nvofApiLoaded) return false;
    if (devForProbe && ctxForProbe) {
      std::lock_guard<std::mutex> oflk(nvofMtx);
      NvOFHandle probe = nullptr;
      if (nvofFn.nvCreateOpticalFlowD3D11(devForProbe, ctxForProbe, &probe) == NV_OF_SUCCESS && probe) {
        nvofFn.nvOFDestroy(probe);
        nvofHwSupported = true;
      }
    }
    return nvofApiLoaded && nvofHwSupported;
  }

  void populateAdapterInfoFromDevice(ID3D11Device* dev) {
    if (!dev) return;
    std::lock_guard<std::mutex> lk(initMtx);
    if (ready && !gpuRenderer.empty()) return;
    IDXGIDevice* dxgiDev = nullptr;
    if (SUCCEEDED(dev->QueryInterface(__uuidof(IDXGIDevice), (void**)&dxgiDev)) && dxgiDev) {
      IDXGIAdapter* adapter = nullptr;
      if (SUCCEEDED(dxgiDev->GetAdapter(&adapter)) && adapter) {
        DXGI_ADAPTER_DESC ad = {};
        if (SUCCEEDED(adapter->GetDesc(&ad))) {
          char nameBuf[256] = {};
          WideCharToMultiByte(CP_UTF8, 0, ad.Description, -1, nameBuf, sizeof(nameBuf), nullptr, nullptr);
          adapterName = nameBuf;
          adapterVramMiB = (int)(ad.DedicatedVideoMemory / (1024ULL * 1024ULL));
          gpuRenderer = std::string("D3D11 Native (") + nameBuf + ")";
          adapterVendorId = ad.VendorId;
          adapterLuid = ad.AdapterLuid;
          hasAdapterLuid = true;
        }
        adapter->Release();
      }
      dxgiDev->Release();
    }
    if (gpuRenderer.empty()) gpuRenderer = "D3D11 Native Hardware GPU";
    ready = true;
  }

  bool isNvidiaOrUnknownAdapter() {
    std::lock_guard<std::mutex> lk(initMtx);
    return adapterVendorId == 0 || adapterVendorId == 0x10de;
  }

  std::string getRendererName() {
    std::lock_guard<std::mutex> lk(initMtx);
    return gpuRenderer;
  }

  bool probeHardwareD3D11() {
    {
      std::lock_guard<std::mutex> lk(initMtx);
      if (ready) return true;
    }
    D3D_FEATURE_LEVEL flOut = D3D_FEATURE_LEVEL_11_0;
    D3D_FEATURE_LEVEL flReq[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    ID3D11Device* tmpDev = nullptr;
    ID3D11DeviceContext* tmpCtx = nullptr;
    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, flReq, 2,
                                   D3D11_SDK_VERSION, &tmpDev, &flOut, &tmpCtx);
    if (FAILED(hr) || !tmpDev) return false;
    populateAdapterInfoFromDevice(tmpDev);
    if (tmpCtx) tmpCtx->Release();
    tmpDev->Release();
    return true;
  }

  static std::string queryFastFingerprint() {
    std::vector<std::string> parts;
    IDXGIFactory1* fac = nullptr;
    if (SUCCEEDED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), (void**)&fac)) && fac) {
      std::vector<std::string> dxgiEntries;
      for (UINT idx = 0; ; idx++) {
        IDXGIAdapter1* ad = nullptr;
        if (fac->EnumAdapters1(idx, &ad) == DXGI_ERROR_NOT_FOUND || !ad) break;
        DXGI_ADAPTER_DESC1 desc = {};
        if (SUCCEEDED(ad->GetDesc1(&desc)) && !(desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) {
          char nameBuf[256] = {};
          WideCharToMultiByte(CP_UTF8, 0, desc.Description, -1, nameBuf, sizeof(nameBuf), nullptr, nullptr);
          char line[384] = {};
          snprintf(line, sizeof(line), "dxgi:%04x:%04x:%08x:%02x:%llu:%s",
                   (unsigned)desc.VendorId, (unsigned)desc.DeviceId, (unsigned)desc.SubSysId,
                   (unsigned)desc.Revision, (unsigned long long)(desc.DedicatedVideoMemory / (1024ULL * 1024ULL)),
                   nameBuf);
          dxgiEntries.push_back(line);
        }
        ad->Release();
      }
      fac->Release();
      std::sort(dxgiEntries.begin(), dxgiEntries.end());
      for (const auto& s : dxgiEntries) parts.push_back(s);
    }

    HKEY hClass = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE,
                      L"SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}",
                      0, KEY_READ, &hClass) == ERROR_SUCCESS && hClass) {
      std::vector<std::string> regEntries;
      wchar_t subName[128] = {};
      for (DWORD idx = 0; ; idx++) {
        DWORD subLen = 128;
        if (RegEnumKeyExW(hClass, idx, subName, &subLen, nullptr, nullptr, nullptr, nullptr) != ERROR_SUCCESS) break;
        HKEY hSub = nullptr;
        if (RegOpenKeyExW(hClass, subName, 0, KEY_READ, &hSub) != ERROR_SUCCESS || !hSub) continue;
        auto readStr = [&](const wchar_t* valName) -> std::string {
          wchar_t buf[256] = {};
          DWORD type = 0, cb = sizeof(buf);
          if (RegQueryValueExW(hSub, valName, nullptr, &type, (LPBYTE)buf, &cb) == ERROR_SUCCESS && type == REG_SZ) {
            char out[512] = {};
            WideCharToMultiByte(CP_UTF8, 0, buf, -1, out, sizeof(out), nullptr, nullptr);
            return out;
          }
          return "";
        };
        std::string devId = readStr(L"MatchingDeviceId");
        std::string drvVer = readStr(L"DriverVersion");
        std::string drvDesc = readStr(L"DriverDesc");
        RegCloseKey(hSub);
        if (!drvVer.empty() || !devId.empty()) {
          std::string lowId = devId;
          for (char& ch : lowId) ch = (char)tolower((unsigned char)ch);
          regEntries.push_back("reg:" + lowId + "|" + drvVer + "|" + drvDesc);
        }
      }
      RegCloseKey(hClass);
      std::sort(regEntries.begin(), regEntries.end());
      for (const auto& s : regEntries) parts.push_back(s);
    }

    wchar_t sysDir[MAX_PATH] = {};
    UINT sysLen = GetSystemDirectoryW(sysDir, MAX_PATH);
    if (sysLen > 0 && sysLen < MAX_PATH - 32) {
      const wchar_t* dlls[] = { L"nvEncodeAPI64.dll", L"nvofapi64.dll" };
      for (const wchar_t* dll : dlls) {
        std::wstring full = std::wstring(sysDir) + L"\\" + dll;
        WIN32_FILE_ATTRIBUTE_DATA fad = {};
        char dllUtf8[64] = {};
        WideCharToMultiByte(CP_UTF8, 0, dll, -1, dllUtf8, sizeof(dllUtf8), nullptr, nullptr);
        if (GetFileAttributesExW(full.c_str(), GetFileExInfoStandard, &fad)) {
          uint64_t sz = ((uint64_t)fad.nFileSizeHigh << 32) | (uint64_t)fad.nFileSizeLow;
          uint64_t mt = ((uint64_t)fad.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)fad.ftLastWriteTime.dwLowDateTime;
          char line[160] = {};
          snprintf(line, sizeof(line), "dll:%s:%llu:%llu", dllUtf8, (unsigned long long)sz, (unsigned long long)mt);
          parts.push_back(line);
        } else {
          parts.push_back(std::string("dll:") + dllUtf8 + ":missing");
        }
      }
    }

    std::string joined;
    for (size_t i = 0; i < parts.size(); i++) {
      if (i > 0) joined += "\n";
      joined += parts[i];
    }
    return joined;
  }

  GpuCaps queryCapabilities() {
    GpuCaps caps;
    D3D_FEATURE_LEVEL flOut = D3D_FEATURE_LEVEL_11_0;
    D3D_FEATURE_LEVEL flReq[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    ID3D11Device* tmpDev = nullptr;
    ID3D11DeviceContext* tmpCtx = nullptr;
    bool d3dOk = SUCCEEDED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, flReq, 2,
                                             D3D11_SDK_VERSION, &tmpDev, &flOut, &tmpCtx)) && tmpDev;
    if (d3dOk) populateAdapterInfoFromDevice(tmpDev);
    {
      std::lock_guard<std::mutex> lk(initMtx);
      caps.gpuRenderer = d3dOk ? gpuRenderer : "";
      caps.vramMiB = d3dOk ? adapterVramMiB : 0;
    }
    if (d3dOk) {
      LUID luid = {}; UINT vendor = 0;
      if (dxgi_adapter_of(tmpDev, luid, vendor)) {
        caps.adapterVendorId = vendor;
        UINT sup = 0;
        tmpDev->CheckFormatSupport(DXGI_FORMAT_NV12, &sup);
        if (mf_vendor_has_encoder(vendor) && (sup & D3D11_FORMAT_SUPPORT_TYPED_UNORDERED_ACCESS_VIEW))
          caps.mfEncoder = mf_find_h264_encoder(luid, nullptr);
        if (is_amd_vendor(vendor) && (sup & D3D11_FORMAT_SUPPORT_TYPED_UNORDERED_ACCESS_VIEW))
          caps.amfAvailable = ensureAmfApi();
      }
    }
    caps.physicalCores = detect_physical_cpu_cores();
    // ensureNvencApi() only verifies nvEncodeAPI64.dll loads; leftover driver files on an
    // AMD/Intel render adapter would otherwise report phantom NVENC support. Direct NVENC and
    // NVOF stay on the render adapter, so gate both on NVIDIA (unknown vendor 0 keeps old behaviour).
    const bool nvidiaAdapter = caps.adapterVendorId == 0 || caps.adapterVendorId == 0x10de;
    caps.nvencAvailable = d3dOk && nvidiaAdapter && ensureNvencApi();
    caps.nvofAvailable = (d3dOk && nvidiaAdapter) ? ensureNvofApi(tmpDev, tmpCtx) : false;
    caps.computeFlowAvailable = d3dOk && (is_amd_vendor(caps.adapterVendorId) || nvidiaAdapter);
    if (d3dOk && is_amd_vendor(caps.adapterVendorId)) {
      caps.opticalFlowSource = "compute";
    } else if (d3dOk && nvidiaAdapter) {
      if (env_force_compute_flow()) caps.opticalFlowSource = "compute";
      else if (caps.nvofAvailable) caps.opticalFlowSource = "nvof";
    }
    if (tmpCtx) tmpCtx->Release();
    if (tmpDev) tmpDev->Release();
    {
      std::lock_guard<std::mutex> lk(initMtx);
      if (nvofApiLoaded && nvofApiVersion > 0) {
        char vbuf[32] = {};
        snprintf(vbuf, sizeof(vbuf), "%u.%u", (nvofApiVersion >> 4) & 0xFu, nvofApiVersion & 0xFu);
        caps.nvofApiVersion = vbuf;
      }
    }
    HMODULE nvml = load_nvml_dll();
    if (nvml) {
      auto pInit = (PFN_nvmlInit_v2)GetProcAddress(nvml, "nvmlInit_v2");
      auto pShut = (PFN_nvmlShutdown)GetProcAddress(nvml, "nvmlShutdown");
      auto pCount = (PFN_nvmlDeviceGetCount_v2)GetProcAddress(nvml, "nvmlDeviceGetCount_v2");
      auto pHandle = (PFN_nvmlDeviceGetHandleByIndex_v2)GetProcAddress(nvml, "nvmlDeviceGetHandleByIndex_v2");
      auto pName = (PFN_nvmlDeviceGetName)GetProcAddress(nvml, "nvmlDeviceGetName");
      auto pMem = (PFN_nvmlDeviceGetMemoryInfo)GetProcAddress(nvml, "nvmlDeviceGetMemoryInfo");
      if (pInit && pShut && pCount && pHandle && pName && pInit() == 0) {
        unsigned int count = 0;
        if (pCount(&count) == 0 && count > 0) {
          caps.physicalGpus = (int)count;
          int totalEngines = 0;
          int maxVramMiB = 0;
          for (unsigned int i = 0; i < count; i++) {
            void* hDev = nullptr; char name[128] = {};
            if (pHandle(i, &hDev) == 0 && hDev && pName(hDev, name, sizeof(name)) == 0) {
              int eng = detect_nvenc_engines_for_name(name);
              int gpuVramMiB = 0;
              if (pMem) {
                nvmlMemory_t mem = {};
                if (pMem(hDev, &mem) == 0 && mem.total > 0) {
                  gpuVramMiB = (int)(mem.total / (1024ULL * 1024ULL));
                }
              }
              if (gpuVramMiB > maxVramMiB) maxVramMiB = gpuVramMiB;
              caps.gpus.push_back({ name, eng, gpuVramMiB });
              totalEngines += eng;
            }
          }
          if (maxVramMiB > 0) caps.vramMiB = maxVramMiB;
          caps.nvencEngines = totalEngines;
          caps.nvencEnginesSource = "nvml";
        }
        pShut();
      }
      FreeLibrary(nvml);
    }
    if (caps.physicalGpus == 0 && !adapterName.empty()) {
      int eng = detect_nvenc_engines_for_name(adapterName.c_str());
      if (eng > 0) {
        caps.physicalGpus = 1; caps.gpus.push_back({ adapterName, eng, adapterVramMiB });
        caps.nvencEngines = eng; caps.nvencEnginesSource = "dxgi";
      }
    }
    if (caps.nvencAvailable && caps.nvencEngines <= 0) {
      caps.nvencEngines = 1;
      if (caps.nvencEnginesSource == "none") caps.nvencEnginesSource = "dxgi";
    }
    char envBuf[32] = {};
    if (GetEnvironmentVariableA("SEEK2MP4_NVENC_ENGINES", envBuf, sizeof(envBuf)) > 0) {
      int v = atoi(envBuf);
      if (v >= 1 && v <= 16) { caps.nvencEngines = v; caps.nvencEnginesSource = "env"; }
    }
    return caps;
  }
};

static SharedGpu gGpu;
static std::mutex gShmMtx;
static std::unordered_map<std::string, HANDLE> gShmMap;

static std::wstring utf8_to_wide(const std::string& s) {
  if (s.empty()) return L"";
  int wlen = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, nullptr, 0);
  if (wlen <= 0) return L"";
  std::wstring ws(wlen, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, &ws[0], wlen);
  if (!ws.empty() && ws.back() == L'\0') ws.pop_back();
  return ws;
}

static bool resolve_async_gpu(bool nvofActive) {
  char buf[16] = {};
  DWORD n = GetEnvironmentVariableA("SEEK2MP4_ASYNC_GPU", buf, sizeof(buf));
  if (n > 0 && buf[0] == '0') return false;
  if (n > 0 && buf[0] == '1') return true;
  return nvofActive;
}

static bool write_all_win32(HANDLE h, const uint8_t* ptr, size_t len) {
  size_t off = 0;
  while (off < len) {
    DWORD chunk = (DWORD)std::min<size_t>(len - off, 16u * 1024u * 1024u);
    DWORD bw = 0;
    if (!WriteFile(h, ptr + off, chunk, &bw, nullptr) || bw == 0) return false;
    off += bw;
  }
  return true;
}

static int decode_marker_px(const uint8_t* px, bool isBgra, int& disagreements) {
  int rIdx = isBgra ? 2 : 0, gIdx = 1, bIdx = isBgra ? 0 : 2;
  uint8_t r = px[rIdx], g = px[gIdx], b = px[bIdx];
  for (int i = 1; i < MK; i++) {
    const uint8_t* p = px + i * 4;
    if (p[rIdx] != r || p[gIdx] != g || p[bIdx] != b) { disagreements++; return -1; }
  }
  return (int)((uint32_t)r | ((uint32_t)g << 8) | ((uint32_t)b << 16));
}

static void copy_atlas_markers(ID3D11DeviceContext* ctx, ID3D11Texture2D* stg, ID3D11Texture2D* tex,
                               int W, int H, int cols, int cells) {
  for (int k = 0; k < cells; k++) {
    UINT x = (UINT)((k % cols) * W), y = (UINT)((k / cols) * (H + 1) + H);
    D3D11_BOX box = { x, y, 0, x + (UINT)MK, y + 1, 1 };
    ctx->CopySubresourceRegion(stg, 0, 0, (UINT)k, 0, tex, 0, &box);
  }
}

static int decode_mapped_atlas_markers(const D3D11_MAPPED_SUBRESOURCE& mapped, int cells, bool isBgra, int& disagreements) {
  int raw = -1;
  for (int k = 0; k < cells; k++) {
    int v = decode_marker_px((const uint8_t*)mapped.pData + (size_t)k * mapped.RowPitch, isBgra, disagreements);
    if (v < 0) { raw = -1; break; }
    if (k > 0 && v != raw) { disagreements++; raw = -1; break; }
    raw = v;
  }
  return raw;
}

static int read_atlas_markers(ID3D11DeviceContext* ctx, ID3D11Texture2D* stg, ID3D11Texture2D* tex,
                              int W, int H, int cols, int cells, bool isBgra, int& disagreements) {
  copy_atlas_markers(ctx, stg, tex, W, H, cols, cells);
  D3D11_MAPPED_SUBRESOURCE mapped;
  if (FAILED(ctx->Map(stg, 0, D3D11_MAP_READ, 0, &mapped))) return -1;
  int raw = decode_mapped_atlas_markers(mapped, cells, isBgra, disagreements);
  ctx->Unmap(stg, 0);
  return raw;
}

struct PaintEvent {
  int kind = 0; // 0 = ok, 1 = stale, 2 = rewind, 3 = fatal, 4 = release-only
  uint32_t segGen = 0;
  uint32_t tokenId = 0;
  int id = 0; int epoch = 0;
  bool emitted = false; bool done = false;
  int frames = 0; int rewindId = 0;
  std::string error;
  std::vector<uint32_t> releasedTokens;
};

static void paint_tsfn_call_js(napi_env env, napi_value js_cb, void*, void* data) {
  PaintEvent* ev = (PaintEvent*)data;
  if (!ev) return;
  if (env && js_cb && p_call_function && p_get_undefined) {
    napi_value obj = nullptr; p_create_object(env, &obj);
    const char* st = ev->kind == 0 ? "ok" : (ev->kind == 1 ? "stale" : (ev->kind == 2 ? "rewind" : (ev->kind == 3 ? "fatal" : "release")));
    set_prop_str(env, obj, "status", st);
    set_prop_double(env, obj, "segGen", (double)ev->segGen);
    if (ev->tokenId) set_prop_double(env, obj, "tokenId", (double)ev->tokenId);
    if (ev->kind == 0) {
      set_prop_int(env, obj, "id", ev->id);
      set_prop_int(env, obj, "epoch", ev->epoch);
      set_prop_bool(env, obj, "emitted", ev->emitted);
      set_prop_bool(env, obj, "done", ev->done);
      set_prop_int(env, obj, "frames", ev->frames);
    } else if (ev->kind == 2) {
      set_prop_int(env, obj, "rewindId", ev->rewindId);
      set_prop_int(env, obj, "epoch", ev->epoch);
    } else if (ev->kind == 3) {
      set_prop_str(env, obj, "error", ev->error.c_str());
    }
    if (!ev->releasedTokens.empty() && p_create_array_with_length && p_set_element && p_create_uint32) {
      napi_value arr = nullptr;
      p_create_array_with_length(env, ev->releasedTokens.size(), &arr);
      for (size_t i = 0; i < ev->releasedTokens.size(); i++) {
        napi_value v = nullptr; p_create_uint32(env, ev->releasedTokens[i], &v);
        p_set_element(env, arr, (uint32_t)i, v);
      }
      p_set_named_property(env, obj, "releasedTokens", arr);
    }
    napi_value undef = nullptr; p_get_undefined(env, &undef);
    napi_value ret = nullptr;
    p_call_function(env, undef, js_cb, 1, &obj, &ret);
  }
  delete ev;
}

struct ChunkEvent {
  uint32_t segGen = 0;
  int segIndex = 0;
  int chunkIdx = 0;
  std::string shmName;
  double shmOffset = -1.0; // >= 0: slice of the single per-segment SHM (Core v4.2); < 0: legacy per-chunk SHM
  size_t mdatBytes = 0;
  std::vector<uint8_t> sps;
  std::vector<uint8_t> pps;
  std::vector<uint32_t> sampleSizes;
  std::vector<uint32_t> syncSamples;
};

static void chunk_tsfn_call_js(napi_env env, napi_value js_cb, void*, void* data) {
  ChunkEvent* ce = (ChunkEvent*)data;
  if (!ce) return;
  if (env && js_cb && p_call_function && p_get_undefined && p_create_buffer_copy) {
    napi_value obj = nullptr; p_create_object(env, &obj);
    set_prop_double(env, obj, "segGen", (double)ce->segGen);
    set_prop_int(env, obj, "segIndex", ce->segIndex);
    set_prop_int(env, obj, "chunkIdx", ce->chunkIdx);
    set_prop_str(env, obj, "shmName", ce->shmName.c_str());
    if (ce->shmOffset >= 0.0) set_prop_double(env, obj, "shmOffset", ce->shmOffset);
    set_prop_double(env, obj, "mdatBytes", (double)ce->mdatBytes);
    auto mkB = [&](const void* p, size_t n) {
      napi_value b = nullptr; uint8_t d = 0;
      p_create_buffer_copy(env, n, n > 0 ? p : &d, nullptr, &b);
      return b;
    };
    p_set_named_property(env, obj, "sps", mkB(ce->sps.data(), ce->sps.size()));
    p_set_named_property(env, obj, "pps", mkB(ce->pps.data(), ce->pps.size()));
    p_set_named_property(env, obj, "sampleSizes", mkB(ce->sampleSizes.data(), ce->sampleSizes.size() * sizeof(uint32_t)));
    p_set_named_property(env, obj, "syncSamples", mkB(ce->syncSamples.data(), ce->syncSamples.size() * sizeof(uint32_t)));
    napi_value undef = nullptr; p_get_undefined(env, &undef);
    napi_value ret = nullptr;
    p_call_function(env, undef, js_cb, 1, &obj, &ret);
  }
  delete ce;
}

static std::mutex gMfInitMtx;
static bool gMfStarted = false;
static bool ensure_mf_started() {
  std::lock_guard<std::mutex> lk(gMfInitMtx);
  if (gMfStarted) return true;
  HRESULT hrCo = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(hrCo) && hrCo != RPC_E_CHANGED_MODE) return false;
  if (FAILED(MFStartup(MF_VERSION))) return false;
  gMfStarted = true;
  return true;
}

struct GpuTask {
  int kind = 0;
  ID3D11Texture2D* srcTex = nullptr;
  bool isBgra = true;
  HANDLE dupHandle = nullptr;
  uint32_t tokenId = 0;
  uint32_t segGen = 0;
};

struct PendingTexQuery { int queryIdx = 0; uint64_t fenceVal = 0; uint32_t tokenId = 0; };
struct PendingMarker {
  ID3D11Texture2D* srcTex = nullptr;
  bool isBgra = true;
  uint32_t segGen = 0;
  uint32_t tokenId = 0;
  int ringSlot = 0;
  uint64_t fenceVal = 0;
};
static constexpr int MARKER_RING = 8;

static constexpr int MAX_GPU_QUEUE = 4;
static constexpr int NVENC_INFLIGHT_DEPTH = 4;
static constexpr size_t DIRECT_FLUSH_THRESHOLD = 512 * 1024;

struct Engine {
  int W = 0, H = 0, sub = 1, fps = 60, qp = 11, presetMode = 0;
  int cols = 1, rows = 1, cells = 1, steps = 1;

  // Per-Engine isolated D3D11 device + shaders (zero global mutex contention across multi-NVENC workers!)
  ID3D11Device* dev = nullptr;
  ID3D11Device1* dev1 = nullptr;
  ID3D11Device5* dev5 = nullptr;
  ID3D11DeviceContext* ctx = nullptr;
  ID3D11DeviceContext4* ctx4 = nullptr;
  std::mutex devMtx; // Protects only THIS engine's dev between gpuThread and nvThread

  // Zero-spin D3D11.4 event-backed GPU fences (replaces SwitchToThread spin-waits & serial Map stalls)
  ID3D11Fence* nvFence = nullptr;
  HANDLE nvFenceEvent = nullptr;
  uint64_t nvFenceVal = 0;
  ID3D11Fence* texFence = nullptr;
  HANDLE texFenceEvent = nullptr;
  uint64_t texFenceVal = 0;
  ID3D11Fence* mkFence = nullptr;
  HANDLE mkFenceEvent = nullptr;
  uint64_t mkFenceVal = 0;
  ID3D11Fence* ofFence = nullptr;
  HANDLE ofFenceEvent = nullptr;
  uint64_t ofFenceVal = 0;
  HANDLE gpuWakeEvent = nullptr;
  ID3D11Texture2D* mkRingStg[2][MARKER_RING] = {};
  ID3D11Texture2D* atlasRingStg[2][MARKER_RING] = {};
  std::deque<PendingMarker> pendingMarkers;
  int mkRingHead = 0;
  int nvofSyncMode = 0; // 0=gpu-only barrier (no Map), 1=none, 2=legacy Map
  int nvencSyncMode = 0; // 0=WDDM GPU-to-GPU Flush only, 1=nvFence, 2=legacy Query spin
  int nvofInSyncMode = 0; // 0=WDDM GPU-to-GPU Flush only, 1=ofFence wait

  ID3D11Device* mkDev = nullptr;
  ID3D11Device1* mkDev1 = nullptr;
  ID3D11DeviceContext* mkCtx = nullptr;
  ID3D11Texture2D* mkStgBgra = nullptr;
  ID3D11Texture2D* mkStgRgba = nullptr;
  ID3D11Texture2D* fallbackStgBgra = nullptr;
  ID3D11Texture2D* fallbackStgRgba = nullptr;

  ID3D11SamplerState* linSamp = nullptr;
  ID3D11ComputeShader* csAccum = nullptr;
  ID3D11ComputeShader* csPackYuvSum = nullptr;
  ID3D11ComputeShader* csPackYuvDirect = nullptr;
  ID3D11ComputeShader* csPackNv12Sum = nullptr;
  ID3D11ComputeShader* csPackNv12Direct = nullptr;
  ID3D11ComputeShader* csNvofPrepFlow = nullptr;
  ID3D11ComputeShader* csNvofDilateH = nullptr;
  ID3D11ComputeShader* csNvofDilateV = nullptr;
  ID3D11ComputeShader* csNvofBlurNv12 = nullptr;
  ID3D11ComputeShader* csNvofBlurYuv = nullptr;
  ID3D11ComputeShader* csFlowDownsample = nullptr;
  ID3D11ComputeShader* csFlowMatchCoarse = nullptr;
  ID3D11ComputeShader* csFlowMatchRefine = nullptr;
  ID3D11ComputeShader* csFlowMedian3x3 = nullptr;
  ID3D11ComputeShader* csFlowFinalizeL0 = nullptr;
  ID3D11ComputeShader* csFlowCutDetect = nullptr;
  ID3D11ComputeShader* csFlowPrepConf = nullptr;
  ID3D11ComputeShader* csFlowBlurNv12 = nullptr;
  ID3D11ComputeShader* csCompositeVideoNv12 = nullptr;
  ID3D11ComputeShader* csCompositeVideoBgra = nullptr;

  ID3D11Texture2D* atlasMkStg[2] = { nullptr, nullptr };
  ID3D11Texture2D* atlasFbStg[2] = { nullptr, nullptr };
  uint32_t ditherSeed = 1701;
  int yuvBytes = 0, yuvBufBytes = 0, totalWords = 0;

  ID3D11Buffer* cbAccum = nullptr;
  ID3D11Buffer* cbPack = nullptr;
  ID3D11Texture2D* sumTex = nullptr;
  ID3D11ShaderResourceView* sumSrv = nullptr;
  ID3D11UnorderedAccessView* sumUav = nullptr;

  ID3D11Buffer* yuvGpuBuf = nullptr;
  ID3D11UnorderedAccessView* yuvGpuUav = nullptr;
  StagingSlot staging[STAGING_SLOTS];
  std::deque<int> pendingStaging;

  // Dedicated per-Engine GPU processing thread (overlaps Chromium Paint || NVOF/Compute || NVENC || Disk)
  bool asyncGpu = false;
  std::thread gpuThread;
  bool gpuThreadStarted = false;
  std::mutex gpuMtx;
  std::condition_variable gpuCv;
  std::condition_variable gpuSlotCv;
  std::condition_variable gpuDoneCv;
  std::deque<GpuTask> gpuTasks;
  int gpuInFlight = 0;
  bool gpuDrained = false;
  std::atomic<bool> gpuFatal{ false };
  std::string gpuErr;
  std::atomic<int> readyTexReleases{ 0 };
  napi_threadsafe_function paintTsfn = nullptr;
  napi_threadsafe_function chunkTsfn = nullptr;
  std::atomic<uint32_t> segGen{ 0 };
  int nvChunkFrames = 0;
  int nvChunkSegIndex = 0;
  int nvChunkCounter = 0;
  size_t nvChunkShmStart = 0; // Core v4.2: start of the pending CMAF chunk inside the per-segment SHM
  std::vector<uint8_t> nvChunkBuf;
  std::vector<uint32_t> nvChunkSizes;
  std::vector<uint32_t> nvChunkSyncs;

  // Native D3D11 Hardware Video Decode (Media Foundation IMFDXGIDeviceManager -> NVDEC -> VRAM NV12)
  IMFDXGIDeviceManager* mfDxgiMgr = nullptr;
  UINT mfResetToken = 0;
  IMFSourceReader* mfReader = nullptr;
  ID3D11Texture2D* vidTex = nullptr;
  ID3D11ShaderResourceView* vidSrvY = nullptr;
  ID3D11ShaderResourceView* vidSrvUV = nullptr;
  ID3D11Texture2D* vidCompTex = nullptr;
  ID3D11ShaderResourceView* vidCompSrv = nullptr;
  ID3D11UnorderedAccessView* vidCompUav = nullptr;
  ID3D11Buffer* cbVideoComp = nullptr;
  bool vidActive = false;
  bool vidHardware = false;
  int vidW = 0, vidH = 0, vidBt709 = 1;
  float vidDstX = 0, vidDstY = 0, vidDstW = 0, vidDstH = 0;
  float vidSrcX = 0, vidSrcY = 0, vidSrcW = 0, vidSrcH = 0;
  float vidRadius = 0; int vidAlphaOverlay = 0;
  double vidRate = 1.0; bool vidLoop = false; double vidDuration = 0.0;
  int64_t vidCurPts = -1; int64_t vidNextPts = -1; int64_t vidPtsOrigin = 0;
  bool vidHasCur = false; bool vidHasNext = false; bool vidEof = false;
  IMFSample* vidNextSample = nullptr;
  std::vector<double> segTimes;

  // Per-Engine dedicated background NVENC thread
  bool nvencActive = false;
  void* nvEnc = nullptr;
  NV_ENC_CONFIG nvCfg = {};
  NV_ENC_INITIALIZE_PARAMS nvInit = {};
  ID3D11Texture2D* nvTex[NVENC_RING] = {};
  ID3D11UnorderedAccessView* nvUavY[NVENC_RING] = {};
  ID3D11UnorderedAccessView* nvUavUV[NVENC_RING] = {};
  NV_ENC_REGISTERED_PTR nvReg[NVENC_RING] = {};
  NV_ENC_OUTPUT_PTR nvBs[NVENC_RING] = {};
  ID3D11Query* nvReadyQuery[NVENC_RING] = {};
  // Still-frame check with a direct encoder (the frames never reach JavaScript): a digest of each
  // NV12 frame until one differs from the first. See stillDigestSlot / stillCollect.
  ID3D11ComputeShader* csStillDigest = nullptr;
  ID3D11Buffer* stillCb = nullptr;
  ID3D11Buffer* stillBuf = nullptr;
  ID3D11Buffer* stillZero = nullptr;
  ID3D11UnorderedAccessView* stillUav = nullptr;
  ID3D11Buffer* stillStg[NVENC_RING] = {};
  ID3D11ShaderResourceView* nvSrvY[NVENC_RING] = {};
  ID3D11ShaderResourceView* nvSrvUV[NVENC_RING] = {};
  bool stillPending[NVENC_RING] = {};
  int stillInit = 0; // 0 not tried, 1 ready, -1 unavailable
  bool stillVaries = false;
  uint32_t stillFrames = 0;
  uint64_t stillFirst = 0;
  std::thread nvThread;
  bool nvThreadStarted = false;
  std::mutex nvMtx;
  std::condition_variable nvCv;
  std::condition_variable nvFreeCv;
  std::deque<int> nvFreeSlots;
  std::deque<NvTask> nvTasks;
  bool nvEosDone = false;
  std::string nvThreadErr;
  int nvFrameIdx = 0;
  int nvSegCount = 0;
  // Which encoder drains the NV12 ring: 0 = Direct NVENC, 1 = Media Foundation hardware MFT, 2 = Direct AMF.
  int encBackend = 0;
  IMFActivate* mfAct = nullptr;
  IMFTransform* mfT = nullptr;
  ICodecAPI* mfApi = nullptr;
  IMFMediaEventGenerator* mfGen = nullptr;
  MfEventCb* mfCb = nullptr;
  std::shared_ptr<MfShared> mfSh;
  IMFDXGIDeviceManager* mfEncMgr = nullptr;
  UINT mfEncToken = 0;
  DWORD mfInId = 0, mfOutId = 0;
  bool mfStarted = false;      // START_OF_STREAM sent since activation
  ULONG_PTR mfMarkerSeq = 0;
  bool mfProvidesSamples = false;
  DWORD mfOutCb = 0;
  std::string mfEncoderName;
  UINT mfVendor = 0;             // DXGI vendor of the render adapter (0x1002/0x1022 = AMD)
  amf::AMFContext* amfCtx = nullptr;
  amf::AMFComponent* amfEnc = nullptr;
  amf::AMFSurface* amfSurf[NVENC_RING] = {};
  bool amfStarted = false;
  // SEEK2MP4_MF_TRACE=<file>: append "segment frame hash" of every NV12 frame given to the encoder
  // (diagnostics: tells capture differences from encoder differences).
  FILE* mfTraceFp = nullptr;
  ID3D11Texture2D* mfTraceStg = nullptr;
  int mfTraceSeg = -1;
  FILE* outFp = nullptr;
  std::vector<char> outFileBuf;
  // Output modes: 0 = legacy (.h264 if outFp else V8 Buffer), 1 = direct-file stream, 2 = direct-shm
  int nvOutMode = 0;
  bool nvInMemory = false;
  HANDLE directHandle = INVALID_HANDLE_VALUE;
  std::string directPathOpen;
  uint64_t directPos = 0;
  std::vector<uint8_t> nvDirectBuf;
  std::thread ioThread;
  bool ioThreadStarted = false;
  std::mutex ioMtx;
  std::condition_variable ioCv;
  std::condition_variable ioDoneCv;
  std::deque<std::vector<uint8_t>> ioQueue;
  std::vector<std::vector<uint8_t>> ioFreeSlabs;
  int ioPending = 0;
  bool ioStop = false;
  std::string ioErr;
  HANDLE shmHandle = nullptr;
  uint8_t* shmView = nullptr;
  size_t shmReserveBytes = 0;
  size_t shmCommittedBytes = 0;
  size_t shmWrittenBytes = 0;
  bool shmDirectActive = false;
  std::string nvShmName;
  std::vector<uint8_t> nvSps;
  std::vector<uint8_t> nvPps;
  std::vector<uint8_t> nvMemBuf;
  std::vector<uint32_t> nvSampleSizes;
  std::vector<uint32_t> nvSyncSamples;
  size_t nvBytesWritten = 0;
  double nvEncodeMs = 0.0;

  // Hardware NVOF state & resources (dynamic 4..16-slot frame ring for batched Temporal Atlas + zero-spin D3D11.4 fences)
  static constexpr int OF_FRAME_RING = 16;
  int ofFrameRingCount = 4;
  bool nvofActive = false;
  float shutter = 0.5f;
  int flowW = 0, flowH = 0;
  NvOFHandle nvOf = nullptr;
  ID3D11Texture2D* ofFrameTex[OF_FRAME_RING] = {};
  ID3D11ShaderResourceView* ofFrameSrv[OF_FRAME_RING] = {};
  ID3D11UnorderedAccessView* ofFrameUav[OF_FRAME_RING] = {}; // Core v4.2: direct <video> composite target (nullptr = fallback)
  NvOFGPUBufferHandle ofFrameBuf[OF_FRAME_RING] = {};
  ID3D11Query* ofSlotDoneQuery[OF_FRAME_RING] = {};
  uint64_t ofSlotFenceVal[OF_FRAME_RING] = {};
  bool ofSlotBusy[OF_FRAME_RING] = {};
  ID3D11Texture2D* ofFlowTex[2] = {};
  ID3D11ShaderResourceView* ofFlowSrv[2] = {};
  NvOFGPUBufferHandle ofFlowBuf[2] = {};
  ID3D11Texture2D* ofFlowSyncStg[2] = {};
  ID3D11Texture2D* ofCleanFlowTex = nullptr;
  ID3D11ShaderResourceView* ofCleanFlowSrv = nullptr;
  ID3D11UnorderedAccessView* ofCleanFlowUav = nullptr;
  ID3D11Texture2D* ofDilateTempTex = nullptr;
  ID3D11ShaderResourceView* ofDilateTempSrv = nullptr;
  ID3D11UnorderedAccessView* ofDilateTempUav = nullptr;
  ID3D11Texture2D* ofDilateFlowTex = nullptr;
  ID3D11ShaderResourceView* ofDilateFlowSrv = nullptr;
  ID3D11UnorderedAccessView* ofDilateFlowUav = nullptr;
  ID3D11Buffer* cbNvof = nullptr;
  ID3D11Query* ofDoneQuery = nullptr;
  bool ofDonePending = false;
  bool ofPendingFlow = false;
  int ofPendPrev = 0, ofPendCur = 0, ofPendFlowIdx = 0;
  bool nvofHasPrev = false;
  int nvofPrevSlot = 0;
  int nvofSegCount = 0;
  FlowSource flowSource = FLOW_NONE;
  int csPyrW[4] = {}, csPyrH[4] = {};
  int csPyrPrevIdx = 0;
  ID3D11Texture2D* csPyrTex[2][4] = {};
  ID3D11ShaderResourceView* csPyrSrv[2][4] = {};
  ID3D11UnorderedAccessView* csPyrUav[2][4] = {};
  ID3D11Texture2D* csFlowTex[12] = {};
  ID3D11ShaderResourceView* csFlowSrv[12] = {};
  ID3D11UnorderedAccessView* csFlowUav[12] = {};
  ID3D11Buffer* cbCsFlow = nullptr;
  ID3D11Texture2D* csFlowConfTex = nullptr;
  ID3D11ShaderResourceView* csFlowConfSrv = nullptr;
  ID3D11UnorderedAccessView* csFlowConfUav = nullptr;
  ID3D11Texture2D* csCutTex = nullptr;
  ID3D11ShaderResourceView* csCutSrv = nullptr;
  ID3D11UnorderedAccessView* csCutUav = nullptr;

  ID3D11Query* texQueries[TEX_QUERY_SLOTS] = {};
  int texQueryNext = 0;
  std::deque<PendingTexQuery> pendingTexQueries;

  // Cooperative multi-worker raw NV12 SHM handoff (outMode == 4 for helper; openCoopInput/feedCoopAvailable for owner)
  static constexpr size_t COOP_HDR_BYTES = 64;
  struct CoopShmHeader {
    volatile LONG framesReady;
    volatile LONG totalFrames;
    volatile LONG aborted;
    uint32_t width;
    uint32_t height;
    uint32_t frameBytes;
    uint32_t reserved[10];
  };
  bool coopHelperActive = false;
  std::string coopShmName;
  HANDLE coopShmHandle = nullptr;
  uint8_t* coopShmView = nullptr;
  size_t coopShmBytes = 0;
  int coopFrameIdx = 0;
  ID3D11Texture2D* coopReadStg = nullptr;
  ID3D11Texture2D* coopUploadStg = nullptr;
  HANDLE coopInShmHandle = nullptr;
  const uint8_t* coopInShmView = nullptr;
  size_t coopInShmBytes = 0;
  int coopInExpected = 0;
  int coopInFed = 0;

  std::atomic<int> totalFrames{ 0 };
  int framesEncoded = 0, framesAccepted = 0, nextExpected = 1;
  int subInFrame = 0, acceptedSubInFrame = 0, epoch = 0;
  bool acceptedNvofHasPrev = false;
  uint32_t accumMask = 0;
  int rejectedStale = 0, rewinds = 0, maxRewinds = 200, markerDisagreements = 0;
  double accumMs = 0.0, readMs = 0.0;

  void closeCoopHelper(bool markAborted) {
    if (coopShmView) {
      if (markAborted) {
        auto* hdr = reinterpret_cast<CoopShmHeader*>(coopShmView);
        InterlockedExchange(&hdr->aborted, 1);
      }
      UnmapViewOfFile(coopShmView);
      coopShmView = nullptr;
    }
    if (coopShmHandle) {
      CloseHandle(coopShmHandle);
      coopShmHandle = nullptr;
    }
    coopShmBytes = 0;
    coopHelperActive = false;
    coopFrameIdx = 0;
    coopShmName.clear();
  }

  void publishCoopHelperShm() {
    if (coopShmView) {
      UnmapViewOfFile(coopShmView);
      coopShmView = nullptr;
    }
    if (coopShmHandle && !coopShmName.empty()) {
      std::lock_guard<std::mutex> slk(gShmMtx);
      auto it = gShmMap.find(coopShmName);
      if (it != gShmMap.end()) { CloseHandle(it->second); it->second = coopShmHandle; }
      else gShmMap.emplace(coopShmName, coopShmHandle);
      coopShmHandle = nullptr;
    } else if (coopShmHandle) {
      CloseHandle(coopShmHandle);
      coopShmHandle = nullptr;
    }
    coopShmBytes = 0;
    coopHelperActive = false;
    coopFrameIdx = 0;
  }

  void closeCoopInput() {
    if (coopInShmView) { UnmapViewOfFile(coopInShmView); coopInShmView = nullptr; }
    if (coopInShmHandle) { CloseHandle(coopInShmHandle); coopInShmHandle = nullptr; }
    coopInShmBytes = 0;
    coopInExpected = 0;
    coopInFed = 0;
  }

  bool ensureCoopReadStg(std::string& errOut) {
    if (coopReadStg) return true;
    D3D11_TEXTURE2D_DESC td = {};
    td.Width = (UINT)W; td.Height = (UINT)H; td.MipLevels = 1; td.ArraySize = 1;
    td.Format = DXGI_FORMAT_NV12; td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_STAGING; td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (FAILED(dev->CreateTexture2D(&td, nullptr, &coopReadStg)) || !coopReadStg) {
      errOut = "CreateTexture2D failed for coopReadStg";
      return false;
    }
    return true;
  }

  bool ensureCoopUploadStg(std::string& errOut) {
    if (coopUploadStg) return true;
    D3D11_TEXTURE2D_DESC td = {};
    td.Width = (UINT)W; td.Height = (UINT)H; td.MipLevels = 1; td.ArraySize = 1;
    td.Format = DXGI_FORMAT_NV12; td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_STAGING; td.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    if (FAILED(dev->CreateTexture2D(&td, nullptr, &coopUploadStg)) || !coopUploadStg) {
      errOut = "CreateTexture2D failed for coopUploadStg";
      return false;
    }
    return true;
  }

  bool emitNv12ToCoopShm(int slot, std::string& errOut) {
    if (!coopHelperActive || !coopShmView || !coopReadStg) {
      errOut = "coop helper SHM not active";
      return false;
    }
    const size_t frameBytes = (size_t)W * (size_t)H * 3u / 2u;
    const size_t dstOff = COOP_HDR_BYTES + (size_t)coopFrameIdx * frameBytes;
    if (dstOff + frameBytes > coopShmBytes) {
      errOut = "coop helper SHM overflow";
      return false;
    }
    ctx->CopyResource(coopReadStg, nvTex[slot]);
    D3D11_MAPPED_SUBRESOURCE ms = {};
    HRESULT hr = ctx->Map(coopReadStg, 0, D3D11_MAP_READ, 0, &ms);
    if (FAILED(hr) || !ms.pData) {
      errOut = "Map failed for coopReadStg";
      return false;
    }
    const uint8_t* src = static_cast<const uint8_t*>(ms.pData);
    uint8_t* dstY = coopShmView + dstOff;
    uint8_t* dstUV = dstY + (size_t)W * (size_t)H;
    const size_t pitch = (size_t)ms.RowPitch;
    if (pitch == (size_t)W) {
      memcpy(dstY, src, frameBytes);
    } else {
      for (int y = 0; y < H; y++) memcpy(dstY + (size_t)y * (size_t)W, src + (size_t)y * pitch, (size_t)W);
      const uint8_t* srcUV = src + (size_t)H * pitch;
      const int uvH = H / 2;
      for (int y = 0; y < uvH; y++) memcpy(dstUV + (size_t)y * (size_t)W, srcUV + (size_t)y * pitch, (size_t)W);
    }
    ctx->Unmap(coopReadStg, 0);
    auto* hdr = reinterpret_cast<CoopShmHeader*>(coopShmView);
    std::atomic_thread_fence(std::memory_order_release);
    InterlockedExchange(&hdr->framesReady, ++coopFrameIdx);
    return true;
  }

  void closeOutFile() { if (outFp) { fclose(outFp); outFp = nullptr; } }
  void closeDirectFile() {
    if (directHandle != INVALID_HANDLE_VALUE) {
      CloseHandle(directHandle);
      directHandle = INVALID_HANDLE_VALUE;
    }
    directPathOpen.clear();
  }

  void ioWorkerLoop() {
    set_thread_name(L"seek2mp4-ioThread");
    while (true) {
      std::vector<uint8_t> slab;
      {
        std::unique_lock<std::mutex> lk(ioMtx);
        ioCv.wait(lk, [&]() { return !ioQueue.empty() || ioStop; });
        if (ioQueue.empty() && ioStop) break;
        slab = std::move(ioQueue.front());
        ioQueue.pop_front();
      }
      bool ok = true;
      if (!slab.empty()) {
        if (directHandle == INVALID_HANDLE_VALUE || !write_all_win32(directHandle, slab.data(), slab.size())) ok = false;
      }
      slab.clear();
      {
        std::lock_guard<std::mutex> lk(ioMtx);
        if (!ok && ioErr.empty()) ioErr = "Direct MP4 async WriteFile failed";
        if (ioFreeSlabs.size() < 4) ioFreeSlabs.push_back(std::move(slab));
        ioPending--;
      }
      ioDoneCv.notify_all();
    }
  }

  void startIoThread() {
    if (ioThreadStarted) return;
    { std::lock_guard<std::mutex> lk(ioMtx); ioStop = false; ioErr.clear(); ioPending = 0; }
    ioThread = std::thread(&Engine::ioWorkerLoop, this);
    ioThreadStarted = true;
  }

  bool drainIoThread(std::string& errOut) {
    if (!ioThreadStarted) return true;
    std::unique_lock<std::mutex> lk(ioMtx);
    ioDoneCv.wait(lk, [&]() { return ioPending == 0; });
    if (!ioErr.empty()) { errOut = ioErr; ioErr.clear(); return false; }
    return true;
  }

  void stopIoThread() {
    if (!ioThreadStarted) return;
    { std::lock_guard<std::mutex> lk(ioMtx); ioStop = true; }
    ioCv.notify_all();
    if (ioThread.joinable()) ioThread.join();
    ioThreadStarted = false;
    ioQueue.clear(); ioFreeSlabs.clear(); ioPending = 0; ioErr.clear();
  }

  bool enqueueDirectBufAsync() {
    if (nvDirectBuf.empty()) return true;
    if (directHandle == INVALID_HANDLE_VALUE) return false;
    directPos += (uint64_t)nvDirectBuf.size();
    if (!ioThreadStarted) startIoThread();
    std::vector<uint8_t> nextSlab;
    {
      std::unique_lock<std::mutex> lk(ioMtx);
      ioDoneCv.wait(lk, [&]() { return ioPending < 4; });
      if (!ioErr.empty()) return false;
      if (!ioFreeSlabs.empty()) { nextSlab = std::move(ioFreeSlabs.back()); ioFreeSlabs.pop_back(); }
      ioQueue.push_back(std::move(nvDirectBuf));
      ioPending++;
    }
    ioCv.notify_one();
    nvDirectBuf = std::move(nextSlab);
    if (nvDirectBuf.capacity() < DIRECT_FLUSH_THRESHOLD + 65536u) nvDirectBuf.reserve(DIRECT_FLUSH_THRESHOLD + 65536u);
    return true;
  }

  bool flushDirectBuf() {
    if (!enqueueDirectBufAsync()) return false;
    std::string ierr;
    return drainIoThread(ierr);
  }

  void abortSegmentShm() {
    if (shmView) { UnmapViewOfFile(shmView); shmView = nullptr; }
    if (shmHandle) { CloseHandle(shmHandle); shmHandle = nullptr; }
    shmReserveBytes = 0; shmCommittedBytes = 0; shmWrittenBytes = 0; shmDirectActive = false;
  }

  void openSegmentShm(const std::string& name, int frames) {
    abortSegmentShm();
    if (name.empty()) return;
    size_t est = std::max<size_t>(32ull * 1024ull * 1024ull, (size_t)std::max(1, frames) * 512ull * 1024ull);
    est = std::min<size_t>(est, 512ull * 1024ull * 1024ull);
    est = (est + (1024ull * 1024ull - 1ull)) & ~(1024ull * 1024ull - 1ull);
    std::wstring wName = utf8_to_wide(name);
    HANDLE h = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE | SEC_RESERVE,
                                  (DWORD)((uint64_t)est >> 32), (DWORD)((uint64_t)est & 0xFFFFFFFFull), wName.c_str());
    if (!h) return;
    void* view = MapViewOfFile(h, FILE_MAP_WRITE, 0, 0, est);
    if (!view) { CloseHandle(h); return; }
    const size_t initCommit = 1024ull * 1024ull;
    if (!VirtualAlloc(view, initCommit, MEM_COMMIT, PAGE_READWRITE)) {
      UnmapViewOfFile(view); CloseHandle(h); return;
    }
    shmHandle = h; shmView = (uint8_t*)view;
    shmReserveBytes = est; shmCommittedBytes = initCommit; shmWrittenBytes = 0; shmDirectActive = true;
  }

  // Hands the live segment SHM handle to gShmMap (kept alive until JS releaseShm) and stops direct writes.
  void publishSegmentShm() {
    if (shmView) { UnmapViewOfFile(shmView); shmView = nullptr; }
    HANDLE hMap = shmHandle; shmHandle = nullptr;
    shmReserveBytes = 0; shmCommittedBytes = 0; shmWrittenBytes = 0; shmDirectActive = false;
    if (!hMap) return;
    std::lock_guard<std::mutex> slk(gShmMtx);
    auto it = gShmMap.find(nvShmName);
    if (it != gShmMap.end()) { CloseHandle(it->second); it->second = hMap; }
    else gShmMap.emplace(nvShmName, hMap);
  }

  // Direct SHM write failed (reserve exhausted / commit failure): fall back to heap buffers.
  void fallbackFromDirectShm() {
    if (nvOutMode == 3) {
      // Earlier CMAF chunks were already announced as slices of this SHM -> keep it alive via gShmMap;
      // the still-pending chunk moves to nvChunkBuf and the rest of the segment uses per-chunk SHM.
      nvChunkBuf.assign(shmView + nvChunkShmStart, shmView + shmWrittenBytes);
      publishSegmentShm();
      return;
    }
    nvMemBuf.assign(shmView, shmView + shmWrittenBytes);
    abortSegmentShm();
  }

  bool writeDirectShmNal(uint32_t nlen, const uint8_t* payload) {
    size_t need = shmWrittenBytes + 4u + (size_t)nlen;
    if (need > shmReserveBytes) {
      fallbackFromDirectShm();
      return false;
    }
    if (need > shmCommittedBytes) {
      const size_t step = 1024ull * 1024ull;
      size_t target = (need + step - 1u) & ~(step - 1u);
      if (target > shmReserveBytes) target = shmReserveBytes;
      if (!VirtualAlloc(shmView + shmCommittedBytes, target - shmCommittedBytes, MEM_COMMIT, PAGE_READWRITE)) {
        fallbackFromDirectShm();
        return false;
      }
      shmCommittedBytes = target;
    }
    uint8_t* dst = shmView + shmWrittenBytes;
    dst[0] = (uint8_t)((nlen >> 24) & 0xFFu);
    dst[1] = (uint8_t)((nlen >> 16) & 0xFFu);
    dst[2] = (uint8_t)((nlen >> 8) & 0xFFu);
    dst[3] = (uint8_t)(nlen & 0xFFu);
    memcpy(dst + 4, payload, nlen);
    shmWrittenBytes = need;
    return true;
  }

  bool initEngineDevice(bool needMkDev, std::string& errOut, bool videoSupport = false) {
    D3D_FEATURE_LEVEL flOut = D3D_FEATURE_LEVEL_11_0;
    D3D_FEATURE_LEVEL flReq[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    // The Media Foundation encoder needs a device created for video (ID3D11VideoDevice).
    HRESULT hr = E_FAIL;
    if (videoSupport) {
      hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, flReq, 2,
                             D3D11_SDK_VERSION, &dev, &flOut, &ctx);
    }
    if (FAILED(hr) || !dev) {
      hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, flReq, 2,
                             D3D11_SDK_VERSION, &dev, &flOut, &ctx);
    }
    if (FAILED(hr) || !dev) { errOut = "Engine D3D11CreateDevice failed"; return false; }
    if (FAILED(dev->QueryInterface(__uuidof(ID3D11Device1), (void**)&dev1)) || !dev1) {
      errOut = "Engine ID3D11Device1 unavailable"; return false;
    }
    ID3D10Multithread* mt = nullptr;
    if (SUCCEEDED(dev->QueryInterface(__uuidof(ID3D10Multithread), (void**)&mt)) && mt) {
      mt->SetMultithreadProtected(TRUE); mt->Release();
    }
    if (SUCCEEDED(dev->QueryInterface(__uuidof(ID3D11Device5), (void**)&dev5)) && dev5 &&
        SUCCEEDED(ctx->QueryInterface(__uuidof(ID3D11DeviceContext4), (void**)&ctx4)) && ctx4) {
      if (SUCCEEDED(dev5->CreateFence(0, D3D11_FENCE_FLAG_NONE, __uuidof(ID3D11Fence), (void**)&nvFence)))
        nvFenceEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
      if (SUCCEEDED(dev5->CreateFence(0, D3D11_FENCE_FLAG_NONE, __uuidof(ID3D11Fence), (void**)&texFence)))
        texFenceEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
      if (SUCCEEDED(dev5->CreateFence(0, D3D11_FENCE_FLAG_NONE, __uuidof(ID3D11Fence), (void**)&mkFence)))
        mkFenceEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
      if (SUCCEEDED(dev5->CreateFence(0, D3D11_FENCE_FLAG_NONE, __uuidof(ID3D11Fence), (void**)&ofFence)))
        ofFenceEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    }
    gpuWakeEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    {
      char sEnv[8] = {};
      DWORD sN = GetEnvironmentVariableA("SEEK2MP4_NVOF_SYNC", sEnv, sizeof(sEnv));
      if (sN > 0 && sEnv[0] >= '0' && sEnv[0] <= '2') nvofSyncMode = sEnv[0] - '0';
      else nvofSyncMode = 0;
      DWORD eN = GetEnvironmentVariableA("SEEK2MP4_NVENC_SYNC", sEnv, sizeof(sEnv));
      if (eN > 0 && sEnv[0] >= '0' && sEnv[0] <= '2') nvencSyncMode = sEnv[0] - '0';
      else nvencSyncMode = 0;
      DWORD iN = GetEnvironmentVariableA("SEEK2MP4_NVOF_IN_SYNC", sEnv, sizeof(sEnv));
      if (iN > 0 && sEnv[0] >= '0' && sEnv[0] <= '1') nvofInSyncMode = sEnv[0] - '0';
      else nvofInSyncMode = 0;
    }

    IDXGIAdapter* adapter = nullptr;
    IDXGIDevice* dxgiDev = nullptr;
    if (SUCCEEDED(dev->QueryInterface(__uuidof(IDXGIDevice), (void**)&dxgiDev)) && dxgiDev) {
      dxgiDev->GetAdapter(&adapter);
      dxgiDev->Release();
    }
    if (adapter) {
      char mkEnv[8] = {};
      DWORD mkN = GetEnvironmentVariableA("SEEK2MP4_MKDEV", mkEnv, sizeof(mkEnv));
      bool createMk = needMkDev ? !(mkN > 0 && mkEnv[0] == '0') : (mkN > 0 && mkEnv[0] == '1');
      if (createMk) {
        if (SUCCEEDED(D3D11CreateDevice(adapter, D3D_DRIVER_TYPE_UNKNOWN, nullptr, 0, flReq, 2,
                                        D3D11_SDK_VERSION, &mkDev, &flOut, &mkCtx)) && mkDev) {
          if (FAILED(mkDev->QueryInterface(__uuidof(ID3D11Device1), (void**)&mkDev1))) {
            mkCtx->Release(); mkCtx = nullptr; mkDev->Release(); mkDev = nullptr;
          }
        }
      }
      adapter->Release();
    }

    auto makeMkStg = [](ID3D11Device* d, DXGI_FORMAT fmt) -> ID3D11Texture2D* {
      D3D11_TEXTURE2D_DESC td = {};
      td.Width = MK; td.Height = 1; td.MipLevels = 1; td.ArraySize = 1;
      td.Format = fmt; td.SampleDesc.Count = 1;
      td.Usage = D3D11_USAGE_STAGING; td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      ID3D11Texture2D* t = nullptr; d->CreateTexture2D(&td, nullptr, &t); return t;
    };
    fallbackStgBgra = makeMkStg(dev, DXGI_FORMAT_B8G8R8A8_UNORM);
    fallbackStgRgba = makeMkStg(dev, DXGI_FORMAT_R8G8B8A8_UNORM);
    for (int i = 0; i < MARKER_RING; i++) {
      mkRingStg[0][i] = makeMkStg(dev, DXGI_FORMAT_B8G8R8A8_UNORM);
      mkRingStg[1][i] = makeMkStg(dev, DXGI_FORMAT_R8G8B8A8_UNORM);
    }
    if (mkDev) {
      mkStgBgra = makeMkStg(mkDev, DXGI_FORMAT_B8G8R8A8_UNORM);
      mkStgRgba = makeMkStg(mkDev, DXGI_FORMAT_R8G8B8A8_UNORM);
    }

    D3D11_SAMPLER_DESC sd = {};
    sd.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
    sd.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP; sd.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP; sd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    sd.ComparisonFunc = D3D11_COMPARISON_NEVER; sd.MaxLOD = D3D11_FLOAT32_MAX;
    if (FAILED(dev->CreateSamplerState(&sd, &linSamp))) { errOut = "Engine CreateSamplerState failed"; return false; }

#ifdef USE_PRECOMPILED_DXBC
    if (!create_cs_dxbc(dev, kAccumCsDxbc, sizeof(kAccumCsDxbc), &csAccum, errOut) ||
        !create_cs_dxbc(dev, kPackYuvSumCsDxbc, sizeof(kPackYuvSumCsDxbc), &csPackYuvSum, errOut) ||
        !create_cs_dxbc(dev, kPackYuvDirectCsDxbc, sizeof(kPackYuvDirectCsDxbc), &csPackYuvDirect, errOut) ||
        !create_cs_dxbc(dev, kPackNv12SumCsDxbc, sizeof(kPackNv12SumCsDxbc), &csPackNv12Sum, errOut) ||
        !create_cs_dxbc(dev, kPackNv12DirectCsDxbc, sizeof(kPackNv12DirectCsDxbc), &csPackNv12Direct, errOut) ||
        !create_cs_dxbc(dev, kNvofPrepFlowCsDxbc, sizeof(kNvofPrepFlowCsDxbc), &csNvofPrepFlow, errOut) ||
        !create_cs_dxbc(dev, kNvofDilateHCsDxbc, sizeof(kNvofDilateHCsDxbc), &csNvofDilateH, errOut) ||
        !create_cs_dxbc(dev, kNvofDilateVCsDxbc, sizeof(kNvofDilateVCsDxbc), &csNvofDilateV, errOut) ||
        !create_cs_dxbc(dev, kNvofBlurNv12CsDxbc, sizeof(kNvofBlurNv12CsDxbc), &csNvofBlurNv12, errOut) ||
        !create_cs_dxbc(dev, kNvofBlurYuvCsDxbc, sizeof(kNvofBlurYuvCsDxbc), &csNvofBlurYuv, errOut) ||
        !create_cs_dxbc(dev, kCsFlowDownsampleDxbc, sizeof(kCsFlowDownsampleDxbc), &csFlowDownsample, errOut) ||
        !create_cs_dxbc(dev, kCsFlowMatchCoarseDxbc, sizeof(kCsFlowMatchCoarseDxbc), &csFlowMatchCoarse, errOut) ||
        !create_cs_dxbc(dev, kCsFlowMatchRefineDxbc, sizeof(kCsFlowMatchRefineDxbc), &csFlowMatchRefine, errOut) ||
        !create_cs_dxbc(dev, kCsFlowMedian3x3Dxbc, sizeof(kCsFlowMedian3x3Dxbc), &csFlowMedian3x3, errOut) ||
        !create_cs_dxbc(dev, kCsFlowFinalizeL0Dxbc, sizeof(kCsFlowFinalizeL0Dxbc), &csFlowFinalizeL0, errOut) ||
        !create_cs_dxbc(dev, kCsFlowCutDetectDxbc, sizeof(kCsFlowCutDetectDxbc), &csFlowCutDetect, errOut) ||
        !create_cs_dxbc(dev, kCsFlowPrepConfCsDxbc, sizeof(kCsFlowPrepConfCsDxbc), &csFlowPrepConf, errOut) ||
        !create_cs_dxbc(dev, kCsFlowBlurNv12CsDxbc, sizeof(kCsFlowBlurNv12CsDxbc), &csFlowBlurNv12, errOut) ||
        !create_cs_dxbc(dev, kCompositeVideoNv12CsDxbc, sizeof(kCompositeVideoNv12CsDxbc), &csCompositeVideoNv12, errOut) ||
        !create_cs_dxbc(dev, kCompositeVideoBgraCsDxbc, sizeof(kCompositeVideoBgraCsDxbc), &csCompositeVideoBgra, errOut) ||
        !create_cs_dxbc(dev, kStillDigestCsDxbc, sizeof(kStillDigestCsDxbc), &csStillDigest, errOut)) return false;
#else
    if (!compile_cs(dev, kAccumCsHlsl, &csAccum, errOut) ||
        !compile_cs(dev, kPackYuvSumCsHlsl, &csPackYuvSum, errOut) ||
        !compile_cs(dev, kPackYuvDirectCsHlsl, &csPackYuvDirect, errOut) ||
        !compile_cs(dev, kPackNv12SumCsHlsl, &csPackNv12Sum, errOut) ||
        !compile_cs(dev, kPackNv12DirectCsHlsl, &csPackNv12Direct, errOut) ||
        !compile_cs(dev, kNvofPrepFlowCsHlsl, &csNvofPrepFlow, errOut) ||
        !compile_cs(dev, kNvofDilateHCsHlsl, &csNvofDilateH, errOut) ||
        !compile_cs(dev, kNvofDilateVCsHlsl, &csNvofDilateV, errOut) ||
        !compile_cs(dev, kNvofBlurNv12CsHlsl, &csNvofBlurNv12, errOut) ||
        !compile_cs(dev, kNvofBlurYuvCsHlsl, &csNvofBlurYuv, errOut) ||
        !compile_cs(dev, kCsFlowDownsampleHlsl, &csFlowDownsample, errOut) ||
        !compile_cs(dev, kCsFlowMatchCoarseHlsl, &csFlowMatchCoarse, errOut) ||
        !compile_cs(dev, kCsFlowMatchRefineHlsl, &csFlowMatchRefine, errOut) ||
        !compile_cs(dev, kCsFlowMedian3x3Hlsl, &csFlowMedian3x3, errOut) ||
        !compile_cs(dev, kCsFlowFinalizeL0Hlsl, &csFlowFinalizeL0, errOut) ||
        !compile_cs(dev, kCsFlowCutDetectHlsl, &csFlowCutDetect, errOut) ||
        !compile_cs(dev, kCsFlowPrepConfCsHlsl, &csFlowPrepConf, errOut) ||
        !compile_cs(dev, kCsFlowBlurNv12CsHlsl, &csFlowBlurNv12, errOut) ||
        !compile_cs(dev, kCompositeVideoNv12CsHlsl, &csCompositeVideoNv12, errOut) ||
        !compile_cs(dev, kCompositeVideoBgraCsHlsl, &csCompositeVideoBgra, errOut) ||
        !compile_cs(dev, kStillDigestCsHlsl, &csStillDigest, errOut)) return false;
#endif
    return true;
  }

  void updateVideoCompCb() {
    if (!cbVideoComp || !ctx) return;
    D3D11_MAPPED_SUBRESOURCE m;
    if (SUCCEEDED(ctx->Map(cbVideoComp, 0, D3D11_MAP_WRITE_DISCARD, 0, &m))) {
      VideoCompParams vp = {
        W, H, vidW, vidH,
        vidDstX, vidDstY, vidDstW, vidDstH,
        vidSrcX, vidSrcY, vidSrcW, vidSrcH,
        vidRadius, ditherSeed, vidBt709, vidAlphaOverlay
      };
      memcpy(m.pData, &vp, sizeof(vp));
      ctx->Unmap(cbVideoComp, 0);
    }
  }

  void computeVideoFitRect(const std::string& fit, float dstX, float dstY, float dstW, float dstH, float radius, int alphaOverlay) {
    vidDstX = dstX; vidDstY = dstY; vidDstW = dstW; vidDstH = dstH; vidRadius = radius; vidAlphaOverlay = alphaOverlay;
    vidSrcX = 0.0f; vidSrcY = 0.0f; vidSrcW = (float)vidW; vidSrcH = (float)vidH;
    if (vidW <= 0 || vidH <= 0 || dstW <= 0.0f || dstH <= 0.0f) return;
    float srcAR = (float)vidW / (float)vidH;
    float dstAR = dstW / dstH;
    if (fit == "cover") {
      if (srcAR > dstAR) {
        float sw = (float)vidH * dstAR;
        vidSrcX = 0.5f * ((float)vidW - sw); vidSrcW = sw;
      } else {
        float sh = (float)vidW / dstAR;
        vidSrcY = 0.5f * ((float)vidH - sh); vidSrcH = sh;
      }
    } else if (fit == "contain" || fit == "scale-down") {
      if (srcAR > dstAR) {
        float dh = dstW / srcAR;
        vidDstY = dstY + 0.5f * (dstH - dh); vidDstH = dh;
      } else {
        float dw = dstH * srcAR;
        vidDstX = dstX + 0.5f * (dstW - dw); vidDstW = dw;
      }
    }
    updateVideoCompCb();
  }

  void closeNativeVideo() {
    auto rel = [](auto*& p) { if (p) { p->Release(); p = nullptr; } };
    rel(vidNextSample);
    rel(mfReader);
    rel(vidSrvUV); rel(vidSrvY); rel(vidTex);
    rel(vidCompUav); rel(vidCompSrv); rel(vidCompTex);
    rel(cbVideoComp);
    rel(mfDxgiMgr);
    vidActive = false; vidHardware = false; vidW = 0; vidH = 0;
    vidHasCur = false; vidHasNext = false; vidEof = false; vidCurPts = -1; vidNextPts = -1; vidPtsOrigin = 0;
  }

  bool uploadMfSampleToVidTex(IMFSample* sample) {
    if (!sample || !vidTex || !ctx) return false;
    IMFMediaBuffer* buf = nullptr;
    if (FAILED(sample->ConvertToContiguousBuffer(&buf)) || !buf) return false;
    IMFDXGIBuffer* dxgiBuf = nullptr;
    bool copied = false;
    if (SUCCEEDED(buf->QueryInterface(__uuidof(IMFDXGIBuffer), (void**)&dxgiBuf)) && dxgiBuf) {
      ID3D11Texture2D* decTex = nullptr;
      UINT subIdx = 0;
      if (SUCCEEDED(dxgiBuf->GetResource(__uuidof(ID3D11Texture2D), (void**)&decTex)) && decTex) {
        dxgiBuf->GetSubresourceIndex(&subIdx);
        // A clip can change its size on the way: never copy from outside either texture, and keep NV12 boxes even.
        D3D11_TEXTURE2D_DESC decDesc = {}, dstDesc = {};
        decTex->GetDesc(&decDesc);
        vidTex->GetDesc(&dstDesc);
        if (vidW > 0 && vidH > 0 && decDesc.Width > 0 && decDesc.Height > 0 && dstDesc.Width > 0 && dstDesc.Height > 0) {
          UINT bw = std::min({ (UINT)vidW, decDesc.Width, dstDesc.Width });
          UINT bh = std::min({ (UINT)vidH, decDesc.Height, dstDesc.Height });
          if (decDesc.Format == DXGI_FORMAT_NV12 || dstDesc.Format == DXGI_FORMAT_NV12) {
            bw &= ~1u;
            bh &= ~1u;
          }
          if (bw > 0 && bh > 0) {
            D3D11_BOX box = { 0, 0, 0, bw, bh, 1 };
            ctx->CopySubresourceRegion(vidTex, 0, 0, 0, 0, decTex, subIdx, &box);
            copied = true;
            vidHardware = true;
          }
        }
        decTex->Release();
      }
      dxgiBuf->Release();
    }
    buf->Release();
    return copied;
  }

  bool readNextMfSample(IMFSample** outSample, int64_t& outPts, bool& outEof) {
    *outSample = nullptr; outPts = -1; outEof = false;
    if (!mfReader) return false;
    while (true) {
      DWORD actualIdx = 0, flags = 0; LONGLONG ts = 0; IMFSample* samp = nullptr;
      HRESULT hr = mfReader->ReadSample((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &actualIdx, &flags, &ts, &samp);
      if (FAILED(hr)) { if (samp) samp->Release(); return false; }
      if (flags & MF_SOURCE_READERF_ENDOFSTREAM) { if (samp) samp->Release(); outEof = true; return true; }
      if ((flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED) && !samp) {
        continue;
      }
      if (!samp) continue;
      *outSample = samp; outPts = (int64_t)ts;
      return true;
    }
  }

  bool seekVideoTo(double timeSec) {
    if (!vidActive || !mfReader) return false;
    double mt = timeSec * vidRate;
    if (vidLoop && vidDuration > 0.0) { mt = fmod(mt, vidDuration); if (mt < 0.0) mt += vidDuration; }
    else { if (mt < 0.0) mt = 0.0; if (vidDuration > 0.0 && mt > vidDuration) mt = vidDuration; }
    const int64_t target = vidPtsOrigin + (int64_t)llround(mt * 10000000.0);
    const int64_t tol = 15000LL; // 1.5 ms tolerance matching WebCodecs driver
    if (vidHasCur && target >= vidCurPts - tol) {
      if (vidHasNext && target + tol < vidNextPts) return true;
      if (vidEof) return true;
    }
    const bool needSeek = !vidHasCur || (target < vidCurPts - tol) || (target > vidCurPts + 25000000LL);
    if (needSeek) {
      if (vidNextSample) { vidNextSample->Release(); vidNextSample = nullptr; }
      vidHasCur = false; vidHasNext = false; vidEof = false; vidCurPts = -1; vidNextPts = -1;
      PROPVARIANT pv; PropVariantInit(&pv); pv.vt = VT_I8; pv.hVal.QuadPart = target;
      HRESULT hr = mfReader->SetCurrentPosition(GUID_NULL, pv);
      PropVariantClear(&pv);
      if (FAILED(hr)) return false;
    }
    // Core v4.2: after a keyframe rewind MF decodes every intermediate GOP frame up to `target`, but only
    // the LAST sample with pts <= target + tol is ever composited -> defer the NV12 VRAM copy to that one.
    IMFSample* pendingUpload = nullptr;
    auto dropPending = [&]() { if (pendingUpload) { pendingUpload->Release(); pendingUpload = nullptr; } };
    auto commitPending = [&]() -> bool {
      if (!pendingUpload) return true;
      const bool ok = uploadMfSampleToVidTex(pendingUpload);
      dropPending();
      return ok;
    };
    while (true) {
      if (vidHasNext && vidNextSample) {
        if (vidNextPts <= target + tol || !vidHasCur) {
          dropPending();
          pendingUpload = vidNextSample; vidNextSample = nullptr; vidHasNext = false;
          vidCurPts = vidNextPts; vidHasCur = true;
          continue;
        }
        return commitPending();
      }
      if (vidEof) return commitPending() && vidHasCur;
      IMFSample* samp = nullptr; int64_t pts = -1; bool eof = false;
      if (!readNextMfSample(&samp, pts, eof)) { dropPending(); return false; }
      if (eof) { vidEof = true; return commitPending() && vidHasCur; }
      if (!vidHasCur || pts <= target + tol) {
        dropPending();
        pendingUpload = samp;
        vidCurPts = pts; vidHasCur = true;
      } else {
        vidNextSample = samp; vidNextPts = pts; vidHasNext = true;
        return commitPending();
      }
    }
  }

  bool openNativeVideo(const std::string& path, float dstX, float dstY, float dstW, float dstH, float radius,
                       const std::string& fit, int alphaOverlay, double rate, bool loop, std::string& errOut) {
    closeNativeVideo();
    if (!dev || !ctx || !ensure_mf_started()) { errOut = "Media Foundation unavailable"; return false; }
    if (FAILED(MFCreateDXGIDeviceManager(&mfResetToken, &mfDxgiMgr)) || !mfDxgiMgr ||
        FAILED(mfDxgiMgr->ResetDevice(dev, mfResetToken))) {
      errOut = "MFCreateDXGIDeviceManager failed"; closeNativeVideo(); return false;
    }
    IMFAttributes* attrs = nullptr;
    if (FAILED(MFCreateAttributes(&attrs, 4)) || !attrs) { errOut = "MFCreateAttributes failed"; closeNativeVideo(); return false; }
    attrs->SetUnknown(MF_SOURCE_READER_D3D_MANAGER, mfDxgiMgr);
    attrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
    attrs->SetUINT32(MF_SOURCE_READER_DISABLE_DXVA, FALSE);
    std::wstring wPath = utf8_to_wide(path);
    HRESULT hr = MFCreateSourceReaderFromURL(wPath.c_str(), attrs, &mfReader);
    attrs->Release();
    if (FAILED(hr) || !mfReader) { errOut = "MFCreateSourceReaderFromURL failed"; closeNativeVideo(); return false; }
    mfReader->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
    mfReader->SetStreamSelection((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, TRUE);
    IMFMediaType* outType = nullptr;
    if (FAILED(MFCreateMediaType(&outType)) || !outType) { errOut = "MFCreateMediaType failed"; closeNativeVideo(); return false; }
    outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    outType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    hr = mfReader->SetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, nullptr, outType);
    outType->Release();
    if (FAILED(hr)) { errOut = "MF NV12 output type failed"; closeNativeVideo(); return false; }
    IMFMediaType* curType = nullptr;
    if (FAILED(mfReader->GetCurrentMediaType((DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, &curType)) || !curType) {
      errOut = "MF GetCurrentMediaType failed"; closeNativeVideo(); return false;
    }
    UINT32 fw = 0, fh = 0;
    MFGetAttributeSize(curType, MF_MT_FRAME_SIZE, &fw, &fh);
    MFVideoArea ap = {}; UINT32 apSz = 0;
    if (SUCCEEDED(curType->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE, (UINT8*)&ap, sizeof(ap), &apSz)) && apSz == sizeof(ap) && ap.Area.cx > 0 && ap.Area.cy > 0) {
      fw = (UINT32)ap.Area.cx; fh = (UINT32)ap.Area.cy;
    }
    UINT32 yuvMat = 0;
    if (SUCCEEDED(curType->GetUINT32(MF_MT_YUV_MATRIX, &yuvMat))) {
      vidBt709 = (yuvMat == 2) ? 0 : 1;
    } else {
      vidBt709 = (fh >= 720) ? 1 : 0;
    }
    curType->Release();
    if (fw < 16 || fh < 16 || (fw & 1) || (fh & 1)) { errOut = "Unsupported video dims"; closeNativeVideo(); return false; }
    vidW = (int)fw; vidH = (int)fh;
    PROPVARIANT durPv; PropVariantInit(&durPv);
    if (SUCCEEDED(mfReader->GetPresentationAttribute((DWORD)MF_SOURCE_READER_MEDIASOURCE, MF_PD_DURATION, &durPv))) {
      if (durPv.vt == VT_UI8) vidDuration = (double)durPv.uhVal.QuadPart / 10000000.0;
      else if (durPv.vt == VT_I8) vidDuration = (double)durPv.hVal.QuadPart / 10000000.0;
    }
    PropVariantClear(&durPv);
    D3D11_TEXTURE2D_DESC td = {};
    td.Width = (UINT)vidW; td.Height = (UINT)vidH; td.MipLevels = 1; td.ArraySize = 1;
    td.Format = DXGI_FORMAT_NV12; td.SampleDesc.Count = 1; td.Usage = D3D11_USAGE_DEFAULT; td.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    if (FAILED(dev->CreateTexture2D(&td, nullptr, &vidTex))) { errOut = "vidTex create failed"; closeNativeVideo(); return false; }
    D3D11_SHADER_RESOURCE_VIEW_DESC sd = {}; sd.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D; sd.Texture2D.MipLevels = 1;
    sd.Format = DXGI_FORMAT_R8_UNORM;
    if (FAILED(dev->CreateShaderResourceView(vidTex, &sd, &vidSrvY))) { errOut = "vidSrvY failed"; closeNativeVideo(); return false; }
    sd.Format = DXGI_FORMAT_R8G8_UNORM;
    if (FAILED(dev->CreateShaderResourceView(vidTex, &sd, &vidSrvUV))) { errOut = "vidSrvUV failed"; closeNativeVideo(); return false; }
    D3D11_BUFFER_DESC cbd = {}; cbd.Usage = D3D11_USAGE_DYNAMIC; cbd.BindFlags = D3D11_BIND_CONSTANT_BUFFER; cbd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE; cbd.ByteWidth = sizeof(VideoCompParams);
    if (FAILED(dev->CreateBuffer(&cbd, nullptr, &cbVideoComp))) { errOut = "cbVideoComp failed"; closeNativeVideo(); return false; }
    const bool nvofDirectComp = nvofActive && cells == 1 && ofFrameUav[0] != nullptr;
    if ((nvofActive && !nvofDirectComp) || sub > 1) {
      D3D11_TEXTURE2D_DESC cd = {}; cd.Width = (UINT)W; cd.Height = (UINT)H; cd.MipLevels = 1; cd.ArraySize = 1;
      cd.Format = DXGI_FORMAT_B8G8R8A8_UNORM; cd.SampleDesc.Count = 1; cd.Usage = D3D11_USAGE_DEFAULT; cd.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS;
      if (FAILED(dev->CreateTexture2D(&cd, nullptr, &vidCompTex)) ||
          FAILED(dev->CreateShaderResourceView(vidCompTex, nullptr, &vidCompSrv)) ||
          FAILED(dev->CreateUnorderedAccessView(vidCompTex, nullptr, &vidCompUav))) {
        errOut = "vidCompTex failed"; closeNativeVideo(); return false;
      }
    }
    vidRate = (rate > 0.0) ? rate : 1.0; vidLoop = loop; vidActive = true;
    computeVideoFitRect(fit, dstX, dstY, dstW, dstH, radius, alphaOverlay);
    // Probe frame 0 to capture MP4 ctts/elst PTS origin and confirm hardware IMFDXGIBuffer VRAM decode!
    vidPtsOrigin = 0;
    {
      IMFSample* s0 = nullptr; int64_t p0 = 0; bool eof0 = false;
      if (!readNextMfSample(&s0, p0, eof0) || eof0 || !s0 || !uploadMfSampleToVidTex(s0) || !vidHardware) {
        if (s0) s0->Release();
        errOut = "MF decoder did not deliver hardware DXGI NV12 texture"; closeNativeVideo(); return false;
      }
      s0->Release();
      vidPtsOrigin = (p0 > 0 && p0 < 10000000LL) ? p0 : 0;
      vidCurPts = p0; vidHasCur = true; vidHasNext = false; vidEof = false;
    }
    if (false) {
      errOut = "MF decoder did not deliver hardware DXGI NV12 texture"; closeNativeVideo(); return false;
    }
    return true;
  }

  // Encoder output (NVENC and the Media Foundation encoder): announce the pending CMAF chunk.
  void flushCmafChunk() {
      if (nvOutMode != 3 || nvChunkSizes.empty() || !chunkTsfn || !p_call_tsfn) return;
      if (shmDirectActive) {
        // Core v4.2: NALs already live in the per-segment SHM -> announce the [start, written) slice only.
        ChunkEvent* ce = new ChunkEvent();
        ce->segGen = segGen.load(std::memory_order_acquire);
        ce->segIndex = nvChunkSegIndex;
        ce->chunkIdx = nvChunkCounter;
        ce->shmName = nvShmName;
        ce->shmOffset = (double)nvChunkShmStart;
        ce->mdatBytes = shmWrittenBytes - nvChunkShmStart;
        if (nvChunkCounter == 0) { ce->sps = nvSps; ce->pps = nvPps; }
        ce->sampleSizes = std::move(nvChunkSizes);
        ce->syncSamples = std::move(nvChunkSyncs);
        nvChunkSizes.clear(); nvChunkSyncs.clear();
        nvChunkShmStart = shmWrittenBytes;
        nvChunkCounter++;
        if (p_call_tsfn(chunkTsfn, ce, napi_tsfn_nonblocking) != 0) delete ce;
        return;
      }
      const size_t sz = nvChunkBuf.size();
      const uint64_t mapSz = sz > 0 ? (uint64_t)sz : 16ull;
      std::string cname = nvShmName + "-c" + std::to_string(nvChunkCounter);
      std::wstring wName = utf8_to_wide(cname);
      HANDLE hMap = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE,
                                       (DWORD)(mapSz >> 32), (DWORD)(mapSz & 0xFFFFFFFFull), wName.c_str());
      if (!hMap) {
        std::lock_guard<std::mutex> lk(nvMtx);
        if (nvThreadErr.empty()) nvThreadErr = "CMAF CreateFileMappingW failed";
        return;
      }
      if (sz > 0) {
        void* view = MapViewOfFile(hMap, FILE_MAP_WRITE, 0, 0, sz);
        if (!view) {
          CloseHandle(hMap);
          std::lock_guard<std::mutex> lk(nvMtx);
          if (nvThreadErr.empty()) nvThreadErr = "CMAF MapViewOfFile failed";
          return;
        }
        memcpy(view, nvChunkBuf.data(), sz);
        UnmapViewOfFile(view);
      }
      {
        std::lock_guard<std::mutex> slk(gShmMtx);
        auto it = gShmMap.find(cname);
        if (it != gShmMap.end()) { CloseHandle(it->second); it->second = hMap; }
        else gShmMap.emplace(cname, hMap);
      }
      ChunkEvent* ce = new ChunkEvent();
      ce->segGen = segGen.load(std::memory_order_acquire);
      ce->segIndex = nvChunkSegIndex;
      ce->chunkIdx = nvChunkCounter;
      ce->shmName = std::move(cname);
      ce->mdatBytes = sz;
      if (nvChunkCounter == 0) { ce->sps = nvSps; ce->pps = nvPps; }
      ce->sampleSizes = std::move(nvChunkSizes);
      ce->syncSamples = std::move(nvChunkSyncs);
      nvChunkSizes.clear(); nvChunkSyncs.clear(); nvChunkBuf.clear();
      nvChunkCounter++;
      if (p_call_tsfn(chunkTsfn, ce, napi_tsfn_nonblocking) != 0) delete ce;
  }

  // One encoded access unit (Annex-B) -> AVCC sample in the segment's output; returns its bytes.
  size_t appendAvcc(const uint8_t* ptr, size_t len) {
      // Core v4.2: CRT memchr (SSE2/AVX2) skips straight to candidate 0x00 bytes; same candidate set
      // [pos, len - 2) and same match rule as the former byte loop -> identical NAL split positions.
      auto findSC = [&](size_t pos, size_t& scLen) -> size_t {
        size_t i = pos;
        while (i + 2 < len) {
          const void* z = memchr(ptr + i, 0, len - 2 - i);
          if (!z) break;
          i = (size_t)((const uint8_t*)z - ptr);
          if (ptr[i + 1] == 0) {
            if (ptr[i + 2] == 1) { scLen = 3; return i; }
            if (i + 3 < len && ptr[i + 2] == 0 && ptr[i + 3] == 1) { scLen = 4; return i; }
          }
          i++;
        }
        scLen = 0;
        return len;
      };
      std::vector<uint8_t>& dstVec = (nvOutMode == 1) ? nvDirectBuf : ((nvOutMode == 3) ? nvChunkBuf : nvMemBuf);
      size_t sc = 0;
      size_t cur = findSC(0, sc);
      uint32_t sampleBytes = 0;
      bool isIdr = false;
      while (cur < len) {
        size_t nalStart = cur + sc;
        size_t nextSc = 0;
        size_t next = findSC(nalStart, nextSc);
        size_t nalEnd = next;
        if (nalEnd > nalStart) {
          uint8_t nt = ptr[nalStart] & 0x1Fu;
          size_t nlen = nalEnd - nalStart;
          if (nt == 7) {
            if (nvSps.empty()) nvSps.assign(ptr + nalStart, ptr + nalEnd);
          } else if (nt == 8) {
            if (nvPps.empty()) nvPps.assign(ptr + nalStart, ptr + nalEnd);
          } else if (nt == 9) {
            // Skip AUD in MP4 AVCC
          } else {
            if (nt == 5) isIdr = true;
            if ((nvOutMode == 2 || nvOutMode == 3) && shmDirectActive && writeDirectShmNal((uint32_t)nlen, ptr + nalStart)) {
              sampleBytes += (uint32_t)(4 + nlen);
            } else {
              size_t oldSz = dstVec.size();
              dstVec.resize(oldSz + 4 + nlen);
              uint8_t* dst = dstVec.data() + oldSz;
              dst[0] = (uint8_t)((nlen >> 24) & 0xFFu);
              dst[1] = (uint8_t)((nlen >> 16) & 0xFFu);
              dst[2] = (uint8_t)((nlen >> 8) & 0xFFu);
              dst[3] = (uint8_t)(nlen & 0xFFu);
              memcpy(dst + 4, ptr + nalStart, nlen);
              sampleBytes += (uint32_t)(4 + nlen);
            }
          }
        }
        cur = next;
        sc = nextSc;
      }
      if (sampleBytes > 0) {
        if (nvOutMode == 3) {
          nvChunkSizes.push_back(sampleBytes);
          if (isIdr) nvChunkSyncs.push_back((uint32_t)nvChunkSizes.size());
          if (nvChunkFrames > 0 && (int)nvChunkSizes.size() >= nvChunkFrames) flushCmafChunk();
        } else {
          nvSampleSizes.push_back(sampleBytes);
          if (isIdr) nvSyncSamples.push_back((uint32_t)nvSampleSizes.size());
        }
      }
      if (nvOutMode == 1 && nvDirectBuf.size() >= DIRECT_FLUSH_THRESHOLD) {
        if (!enqueueDirectBufAsync()) {
          std::lock_guard<std::mutex> lk(nvMtx);
          if (nvThreadErr.empty()) nvThreadErr = "Direct MP4 streaming WriteFile failed";
        }
      }
      return sampleBytes;
  }

  void nvWorkerLoop() {
    set_thread_name(L"seek2mp4-nvThread");
    std::deque<PendingNvenc> inFlight;
    auto drainFront = [&](bool writeOutput) {
      if (inFlight.empty()) return;
      PendingNvenc p = inFlight.front();
      inFlight.pop_front();
      NV_ENC_LOCK_BITSTREAM lb = {};
      lb.version = NVENCAPI_STRUCT_VERSION(1);
      lb.outputBitstream = nvBs[p.slot];
      NVENCSTATUS st = gGpu.nvFn.nvEncLockBitstream(nvEnc, &lb);
      size_t bytes = 0;
      if (st == NV_ENC_SUCCESS) {
        if (writeOutput && lb.bitstreamSizeInBytes > 0) {
          if (nvOutMode == 1 || nvOutMode == 2 || nvOutMode == 3 || nvInMemory) {
            bytes = appendAvcc((const uint8_t*)lb.bitstreamBufferPtr, lb.bitstreamSizeInBytes);
          } else if (outFp) {
            fwrite(lb.bitstreamBufferPtr, 1, lb.bitstreamSizeInBytes, outFp);
            bytes = lb.bitstreamSizeInBytes;
          }
        }
        gGpu.nvFn.nvEncUnlockBitstream(nvEnc, nvBs[p.slot]);
      } else {
        std::lock_guard<std::mutex> lk(nvMtx);
        if (nvThreadErr.empty()) nvThreadErr = "nvEncLockBitstream failed";
      }
      { std::unique_lock<std::mutex> dlk(devMtx, std::defer_lock); if (dev_hot_lock_enabled()) dlk.lock(); gGpu.nvFn.nvEncUnmapInputResource(nvEnc, p.mapped); }
      double dt = now_ms() - p.queuedAt;
      {
        std::lock_guard<std::mutex> lk(nvMtx);
        nvBytesWritten += bytes;
        nvEncodeMs += dt;
        readMs += dt;
        nvFreeSlots.push_back(p.slot);
      }
      nvFreeCv.notify_one();
    };

    while (true) {
      NvTask task = {};
      {
        std::unique_lock<std::mutex> lk(nvMtx);
        nvCv.wait(lk, [&]() { return !nvTasks.empty(); });
        task = nvTasks.front();
        nvTasks.pop_front();
      }
      if (task.kind == 2) {
        while (!inFlight.empty()) drainFront(false);
        break;
      }
      if (task.kind == 1 || task.kind == 3) {
        if (task.kind == 1 && nvEnc) {
          NV_ENC_PIC_PARAMS eos = {};
          eos.version = NVENCAPI_STRUCT_VERSION(4) | (1u << 31);
          eos.encodePicFlags = NV_ENC_PIC_FLAG_EOS;
          { std::lock_guard<std::mutex> dlk(devMtx); gGpu.nvFn.nvEncEncodePicture(nvEnc, &eos); }
        }
        while (!inFlight.empty()) drainFront(task.kind == 1);
        if (task.kind == 1 && nvOutMode == 3) flushCmafChunk();
        if (task.kind == 1 && nvOutMode == 1) {
          if (!flushDirectBuf()) {
            std::lock_guard<std::mutex> lk(nvMtx);
            if (nvThreadErr.empty()) nvThreadErr = "Direct MP4 final flush WriteFile failed";
          }
        }
        { std::lock_guard<std::mutex> lk(nvMtx); nvEosDone = true; }
        nvFreeCv.notify_all();
        continue;
      }
      bool hasErr = false;
      { std::lock_guard<std::mutex> lk(nvMtx); hasErr = !nvThreadErr.empty(); }
      if (hasErr || !nvEnc) {
        { std::lock_guard<std::mutex> lk(nvMtx); nvFreeSlots.push_back(task.slot); }
        nvFreeCv.notify_one();
        continue;
      }
      if (nvencSyncMode == 1 && nvFence && nvFenceEvent && task.fenceVal > 0) {
        if (nvFence->GetCompletedValue() < task.fenceVal) {
          nvFence->SetEventOnCompletion(task.fenceVal, nvFenceEvent);
          if (nvFence->GetCompletedValue() < task.fenceVal) {
            WaitForSingleObject(nvFenceEvent, 5000);
          }
        }
      } else if (nvencSyncMode == 2 && nvReadyQuery[task.slot]) {
        BOOL ready = FALSE;
        while (ctx->GetData(nvReadyQuery[task.slot], &ready, sizeof(ready), D3D11_ASYNC_GETDATA_DONOTFLUSH) == S_FALSE) {
          SwitchToThread();
        }
      }
      std::unique_lock<std::mutex> devLk(devMtx, std::defer_lock); if (dev_hot_lock_enabled()) devLk.lock();
      NV_ENC_MAP_INPUT_RESOURCE mr = {};
      mr.version = NVENCAPI_STRUCT_VERSION(4);
      mr.registeredResource = nvReg[task.slot];
      NVENCSTATUS st = gGpu.nvFn.nvEncMapInputResource(nvEnc, &mr);
      if (st != NV_ENC_SUCCESS) {
        if (devLk.owns_lock()) devLk.unlock();
        {
          std::lock_guard<std::mutex> lk(nvMtx);
          if (nvThreadErr.empty()) nvThreadErr = "nvEncMapInputResource failed";
          nvFreeSlots.push_back(task.slot);
        }
        nvFreeCv.notify_all();
        continue;
      }
      NV_ENC_PIC_PARAMS pp = {};
      pp.version = NVENCAPI_STRUCT_VERSION(4) | (1u << 31);
      pp.inputWidth = (uint32_t)W; pp.inputHeight = (uint32_t)H; pp.inputPitch = (uint32_t)W;
      pp.frameIdx = (uint32_t)task.frameIdx; pp.inputTimeStamp = (uint64_t)task.frameIdx; pp.inputDuration = 1;
      pp.inputBuffer = mr.mappedResource; pp.outputBitstream = nvBs[task.slot];
      pp.bufferFmt = NV_ENC_BUFFER_FORMAT_NV12; pp.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
      if (task.frameIdx == 0) pp.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
      st = gGpu.nvFn.nvEncEncodePicture(nvEnc, &pp);
      if (st != NV_ENC_SUCCESS && st != NV_ENC_ERR_NEED_MORE_INPUT) {
        gGpu.nvFn.nvEncUnmapInputResource(nvEnc, mr.mappedResource);
        if (devLk.owns_lock()) devLk.unlock();
        const char* msg = gGpu.nvFn.nvEncGetLastErrorString ? gGpu.nvFn.nvEncGetLastErrorString(nvEnc) : "";
        {
          std::lock_guard<std::mutex> lk(nvMtx);
          if (nvThreadErr.empty()) nvThreadErr = std::string("nvEncEncodePicture failed: ") + (msg ? msg : "");
          nvFreeSlots.push_back(task.slot);
        }
        nvFreeCv.notify_all();
        continue;
      }
      if (devLk.owns_lock()) devLk.unlock();
      inFlight.push_back({ task.slot, mr.mappedResource, task.queuedAt });
      if (inFlight.size() >= NVENC_INFLIGHT_DEPTH) drainFront(true);
    }
  }

  // ---- Media Foundation hardware encoder (encBackend 1) ----
  bool mfSetTypes() {
    IMFMediaType* ot = nullptr;
    if (FAILED(MFCreateMediaType(&ot)) || !ot) return false;
    ot->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    ot->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
    ot->SetUINT32(MF_MT_AVG_BITRATE, 20000000); // required by some encoders; rate control is constant QP
    MFSetAttributeSize(ot, MF_MT_FRAME_SIZE, (UINT32)W, (UINT32)H);
    MFSetAttributeRatio(ot, MF_MT_FRAME_RATE, (UINT32)std::max(1, fps), 1);
    MFSetAttributeRatio(ot, MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    ot->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    ot->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High);
    ot->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
    ot->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
    ot->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    ot->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
    HRESULT hr = mfT->SetOutputType(mfOutId, ot, 0);
    ot->Release();
    if (FAILED(hr)) return false;
    IMFMediaType* it = nullptr;
    for (DWORD i = 0; ; i++) {
      if (FAILED(mfT->GetInputAvailableType(mfInId, i, &it)) || !it) { it = nullptr; break; }
      GUID sub = {};
      it->GetGUID(MF_MT_SUBTYPE, &sub);
      if (sub == MFVideoFormat_NV12) break;
      it->Release(); it = nullptr;
    }
    if (!it) return false;
    MFSetAttributeSize(it, MF_MT_FRAME_SIZE, (UINT32)W, (UINT32)H);
    MFSetAttributeRatio(it, MF_MT_FRAME_RATE, (UINT32)std::max(1, fps), 1);
    MFSetAttributeRatio(it, MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    it->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    it->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
    it->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    it->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
    it->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
    hr = mfT->SetInputType(mfInId, it, 0);
    it->Release();
    return SUCCEEDED(hr);
  }

  bool mfIsAmd() const { return mfVendor == 0x1002 || mfVendor == 0x1022; }

  // Start of a segment (or an abort): drop everything and set the media types again. The encoder
  // then writes the same bytes as a newly created one, so a segment does not depend on which worker
  // encoded the segments before it (a forced keyframe alone differed by one byte).
  // The first segment only starts the stream: a flush right after a start raced with the requests
  // of that start, and the Intel encoder failed the input that answered a stale request with E_FAIL
  // (not MF_E_NOTACCEPTING). Later resets send a marker before the new start: every request that
  // comes before the marker belongs to the flushed stream. Returns 1 when a marker was sent.
  int mfResetStream() {
    if (!mfT || !mfSh) return -1;
    int marker = 0;
    if (mfStarted) {
      mfT->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
      mfT->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
      {
        std::lock_guard<std::mutex> lk(mfSh->m);
        mfSh->events.clear();
        if (!mfSh->ended) mfSh->err = S_OK;
      }
      // AMD's encoder accepts the marker but never answers it (RX 9060 XT: 2 s lost per reset).
      if (!mfIsAmd() && SUCCEEDED(mfT->ProcessMessage(MFT_MESSAGE_COMMAND_MARKER, (ULONG_PTR)++mfMarkerSeq))) marker = 1;
      if (!mfSetTypes()) return -1;
      if (FAILED(mfT->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0))) return -1;
    }
    if (FAILED(mfT->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0))) return -1;
    mfStarted = true;
    std::lock_guard<std::mutex> lk(mfSh->m);
    return mfSh->ended ? -1 : marker;
  }

  void destroyMf() {
    if (mfT) {
      mfT->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
      mfT->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
      IMFShutdown* sd = nullptr;
      if (SUCCEEDED(mfT->QueryInterface(__uuidof(IMFShutdown), (void**)&sd)) && sd) { sd->Shutdown(); sd->Release(); }
    }
    if (mfApi) { mfApi->Release(); mfApi = nullptr; }
    if (mfGen) { mfGen->Release(); mfGen = nullptr; }
    if (mfT) { mfT->Release(); mfT = nullptr; }
    if (mfCb) { mfCb->Release(); mfCb = nullptr; }
    if (mfAct) { mfAct->ShutdownObject(); mfAct->Release(); mfAct = nullptr; }
    if (mfEncMgr) { mfEncMgr->Release(); mfEncMgr = nullptr; }
    if (mfTraceStg) { mfTraceStg->Release(); mfTraceStg = nullptr; }
    if (mfTraceFp) { fclose(mfTraceFp); mfTraceFp = nullptr; }
    mfSh.reset();
    if (encBackend == 1) encBackend = 0;
  }

  bool initNv12Ring() {
    for (int i = 0; i < NVENC_RING; i++) {
      D3D11_TEXTURE2D_DESC td = {};
      td.Width = (UINT)W; td.Height = (UINT)H; td.MipLevels = 1; td.ArraySize = 1;
      td.Format = DXGI_FORMAT_NV12; td.SampleDesc.Count = 1; td.Usage = D3D11_USAGE_DEFAULT;
      td.BindFlags = D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE;
      D3D11_UNORDERED_ACCESS_VIEW_DESC ud = {};
      ud.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
      D3D11_QUERY_DESC nqd = {}; nqd.Query = D3D11_QUERY_EVENT;
      bool ok = SUCCEEDED(dev->CreateTexture2D(&td, nullptr, &nvTex[i]));
      ud.Format = DXGI_FORMAT_R8_UNORM;
      ok = ok && SUCCEEDED(dev->CreateUnorderedAccessView(nvTex[i], &ud, &nvUavY[i]));
      ud.Format = DXGI_FORMAT_R8G8_UNORM;
      ok = ok && SUCCEEDED(dev->CreateUnorderedAccessView(nvTex[i], &ud, &nvUavUV[i]));
      ok = ok && SUCCEEDED(dev->CreateQuery(&nqd, &nvReadyQuery[i]));
      if (!ok) {
        for (int j = 0; j <= i; j++) {
          if (nvUavY[j]) { nvUavY[j]->Release(); nvUavY[j] = nullptr; }
          if (nvUavUV[j]) { nvUavUV[j]->Release(); nvUavUV[j] = nullptr; }
          if (nvTex[j]) { nvTex[j]->Release(); nvTex[j] = nullptr; }
          if (nvReadyQuery[j]) { nvReadyQuery[j]->Release(); nvReadyQuery[j] = nullptr; }
        }
        return false;
      }
    }
    outFileBuf.resize(1024 * 1024);
    nvDirectBuf.reserve(1024 * 1024);
    nvFreeSlots.clear(); nvTasks.clear(); nvThreadErr.clear(); nvEosDone = false;
    for (int i = 0; i < NVENC_RING; i++) nvFreeSlots.push_back(i);
    {
      wchar_t tp[MAX_PATH] = {};
      DWORD tn = GetEnvironmentVariableW(L"SEEK2MP4_MF_TRACE", tp, MAX_PATH);
      if (tn > 0 && tn < MAX_PATH) mfTraceFp = _wfopen(tp, L"a");
    }
    return true;
  }

  void destroyAmf() {
    for (int i = 0; i < NVENC_RING; i++) {
      if (amfSurf[i]) { amfSurf[i]->Release(); amfSurf[i] = nullptr; }
    }
    if (amfEnc) { amfEnc->Terminate(); amfEnc->Release(); amfEnc = nullptr; }
    if (amfCtx) { amfCtx->Terminate(); amfCtx->Release(); amfCtx = nullptr; }
    amfStarted = false;
    if (mfTraceStg) { mfTraceStg->Release(); mfTraceStg = nullptr; }
    if (mfTraceFp) { fclose(mfTraceFp); mfTraceFp = nullptr; }
    if (encBackend == 2) encBackend = 0;
  }

  bool initAmfSession() {
    if (!dev) return false;
    UINT sup = 0;
    dev->CheckFormatSupport(DXGI_FORMAT_NV12, &sup);
    if ((sup & D3D11_FORMAT_SUPPORT_TYPED_UNORDERED_ACCESS_VIEW) == 0) return false;
    LUID luid = {}; UINT vendor = 0;
    if (!dxgi_adapter_of(dev, luid, vendor) || !is_amd_vendor(vendor)) return false;
    mfVendor = vendor;
    if (!initNv12Ring()) return false;
    // The encoder thread loads amfrt64.dll and initializes AMF before its first frame so startup
    // overlaps page load and the first frames.
    encBackend = 2;
    amfStarted = false;
    nvThread = std::thread(&Engine::amfWorkerLoop, this);
    nvThreadStarted = true;
    nvencActive = true; nvSegCount = 0;
    return true;
  }

  const char* amfActivate() {
    char tf[4] = {}; // SEEK2MP4_TEST_AMF_FAIL=1: tests of the fallback from Direct AMF
    if (GetEnvironmentVariableA("SEEK2MP4_TEST_AMF_FAIL", tf, sizeof(tf)) == 1 && tf[0] == '1') return "test";
    if (!gGpu.ensureAmfApi() || !gGpu.amfFactory) return "AMFInit";
    if (gGpu.amfFactory->CreateContext(&amfCtx) != amf::AMF_OK || !amfCtx) return "CreateContext";
    if (amfCtx->InitDX11(dev, amf::AMF_DX11_0) != amf::AMF_OK) return "InitDX11";
    if (gGpu.amfFactory->CreateComponent(amfCtx, AMFVideoEncoderVCE_AVC, &amfEnc) != amf::AMF_OK || !amfEnc) return "CreateComponent";
    auto setI = [&](const wchar_t* name, amf_int64 v) { return amfEnc->SetProperty(name, amf::amf_var_int64(v)) == amf::AMF_OK; };
    auto setB = [&](const wchar_t* name, bool v) { return amfEnc->SetProperty(name, amf::amf_var_bool(v)) == amf::AMF_OK; };
    const amf_int64 qPreset = presetMode == 1 ? AMF_VIDEO_ENCODER_QUALITY_PRESET_SPEED
                            : (presetMode == 2 ? AMF_VIDEO_ENCODER_QUALITY_PRESET_QUALITY : AMF_VIDEO_ENCODER_QUALITY_PRESET_BALANCED);
    setI(AMF_VIDEO_ENCODER_USAGE, AMF_VIDEO_ENCODER_USAGE_TRANSCODING);
    setI(AMF_VIDEO_ENCODER_QUALITY_PRESET, qPreset);
    setI(AMF_VIDEO_ENCODER_PROFILE, AMF_VIDEO_ENCODER_PROFILE_HIGH);
    if (amfEnc->SetProperty(AMF_VIDEO_ENCODER_FRAMESIZE, amf::amf_var_size(W, H)) != amf::AMF_OK) return "FrameSize";
    if (amfEnc->SetProperty(AMF_VIDEO_ENCODER_FRAMERATE, amf::amf_var_rate((amf_uint32)std::max(1, fps), 1)) != amf::AMF_OK) return "FrameRate";
    if (!setI(AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD, AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD_CONSTANT_QP) ||
        !setI(AMF_VIDEO_ENCODER_QP_I, qp) ||
        !setI(AMF_VIDEO_ENCODER_QP_P, qp) ||
        !setI(AMF_VIDEO_ENCODER_B_PIC_PATTERN, 0)) return "constant QP without B-frames";
    setI(AMF_VIDEO_ENCODER_IDR_PERIOD, 250);
    setI(AMF_VIDEO_ENCODER_CABAC_ENABLE, AMF_VIDEO_ENCODER_CABAC);
    // BT.709 limited range (16-235), matching Direct NVENC and the Media Foundation encoder.
    setI(AMF_VIDEO_ENCODER_INPUT_COLOR_PROFILE, AMF_VIDEO_CONVERTER_COLOR_PROFILE_709);
    setI(AMF_VIDEO_ENCODER_OUTPUT_COLOR_PROFILE, AMF_VIDEO_CONVERTER_COLOR_PROFILE_709);
    setI(AMF_VIDEO_ENCODER_INPUT_TRANSFER_CHARACTERISTIC, AMF_COLOR_TRANSFER_CHARACTERISTIC_BT709);
    setI(AMF_VIDEO_ENCODER_OUTPUT_TRANSFER_CHARACTERISTIC, AMF_COLOR_TRANSFER_CHARACTERISTIC_BT709);
    setI(AMF_VIDEO_ENCODER_INPUT_COLOR_PRIMARIES, AMF_COLOR_PRIMARIES_BT709);
    setI(AMF_VIDEO_ENCODER_OUTPUT_COLOR_PRIMARIES, AMF_COLOR_PRIMARIES_BT709);
    setI(AMF_VIDEO_ENCODER_INPUT_MATRIX_COEFF, AMF_COLOR_MATRIX_COEFF_BT_709);
    setI(AMF_VIDEO_ENCODER_OUTPUT_MATRIX_COEFF, AMF_COLOR_MATRIX_COEFF_BT_709);
    setB(AMF_VIDEO_ENCODER_INPUT_FULL_RANGE_COLOR, false);
    setB(AMF_VIDEO_ENCODER_OUTPUT_FULL_RANGE_COLOR, false);
    setI(AMF_VIDEO_ENCODER_QUERY_TIMEOUT, 50);
    if (amfEnc->Init(amf::AMF_SURFACE_NV12, W, H) != amf::AMF_OK) return "Init";
    for (int i = 0; i < NVENC_RING; i++) {
      if (amfCtx->CreateSurfaceFromDX11Native(nvTex[i], &amfSurf[i], nullptr) != amf::AMF_OK || !amfSurf[i]) {
        return "CreateSurfaceFromDX11Native";
      }
    }
    return nullptr;
  }

  void amfWorkerLoop() {
    set_thread_name(L"seek2mp4-amfThread");
    std::mutex qMtx;
    std::condition_variable qCv;
    std::atomic<bool> qStop{false};
    std::atomic<bool> qDraining{false};
    bool qEof = false;
    std::deque<NvTask> inFlight;
    std::atomic<bool> failed{false};
    const amf_pts dur = 10000000LL / std::max(1, fps);
    int dgInputs = 0;
    auto setErr = [&](const char* m) {
      { std::lock_guard<std::mutex> lk(nvMtx); if (nvThreadErr.empty()) nvThreadErr = m; }
      failed.store(true, std::memory_order_release);
      nvFreeCv.notify_all();
      qCv.notify_all();
    };
    auto setErrAmf = [&](const char* what, amf::AMF_RESULT r) {
      char m[192]; snprintf(m, sizeof(m), "Direct AMF encoder: %s failed (AMF_RESULT %d)", what, (int)r);
      setErr(m);
    };
    auto freeSlot = [&](int slot) {
      { std::lock_guard<std::mutex> lk(nvMtx); nvFreeSlots.push_back(slot); }
      nvFreeCv.notify_one();
    };
    auto releaseAllSlots = [&]() {
      std::deque<NvTask> tmp;
      { std::lock_guard<std::mutex> qlk(qMtx); tmp.swap(inFlight); }
      for (auto& t : tmp) freeSlot(t.slot);
    };
    auto segmentDone = [&](bool writeOutput) {
      if (writeOutput && !failed) {
        if (nvOutMode == 3) flushCmafChunk();
        if (nvOutMode == 1 && !flushDirectBuf()) setErr("Direct MP4 final flush WriteFile failed");
      }
      { std::lock_guard<std::mutex> lk(nvMtx); nvEosDone = true; }
      nvFreeCv.notify_all();
    };
    auto traceFrame = [&](const NvTask& t) {
      if (!mfTraceFp) return;
      if (!mfTraceStg) {
        D3D11_TEXTURE2D_DESC td = {};
        td.Width = (UINT)W; td.Height = (UINT)H; td.MipLevels = 1; td.ArraySize = 1;
        td.Format = DXGI_FORMAT_NV12; td.SampleDesc.Count = 1; td.Usage = D3D11_USAGE_STAGING; td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        if (FAILED(dev->CreateTexture2D(&td, nullptr, &mfTraceStg))) return;
      }
      ctx->CopyResource(mfTraceStg, nvTex[t.slot]);
      D3D11_MAPPED_SUBRESOURCE m = {};
      if (FAILED(ctx->Map(mfTraceStg, 0, D3D11_MAP_READ, 0, &m))) return;
      uint64_t h = 1469598103934665603ull;
      const uint8_t* base = (const uint8_t*)m.pData;
      for (int y = 0; y < H + H / 2; y++) {
        const uint8_t* row = base + (size_t)y * m.RowPitch;
        for (int x = 0; x < W; x++) { h ^= row[x]; h *= 1099511628211ull; }
      }
      ctx->Unmap(mfTraceStg, 0);
      fprintf(mfTraceFp, "%d %d %016llx\n", nvSegCount, t.frameIdx, (unsigned long long)h);
      fflush(mfTraceFp);
    };
    // Returns: 1 = got output, 0 = AMF_REPEAT, 2 = AMF_EOF, -1 = error.
    auto takeOutput = [&]() -> int {
      amf::AMFData* data = nullptr;
      amf::AMF_RESULT res = amfEnc->QueryOutput(&data);
      if (res == amf::AMF_EOF) return 2;
      if (res == amf::AMF_REPEAT) return 0;
      if (res != amf::AMF_OK || !data) { setErrAmf("QueryOutput", res); releaseAllSlots(); return -1; }
      size_t bytes = 0;
      bool picture = false;
      amf::AMFBuffer* buf = nullptr;
      if (data->QueryInterface(amf::AMFBuffer::IID(), (void**)&buf) == amf::AMF_OK && buf) {
        const uint8_t* ptr = (const uint8_t*)buf->GetNative();
        size_t n = buf->GetSize();
        if (n > 0 && ptr) {
          picture = annexb_has_vcl(ptr, n);
          if (nvOutMode == 1 || nvOutMode == 2 || nvOutMode == 3 || nvInMemory) bytes = appendAvcc(ptr, n);
          else if (outFp) { fwrite(ptr, 1, n, outFp); bytes = n; }
        }
        buf->Release();
      }
      data->Release();
      if (picture) {
        NvTask done = {};
        {
          std::lock_guard<std::mutex> qlk(qMtx);
          if (inFlight.empty()) { setErr("Direct AMF encoder returned more pictures than it was given"); return -1; }
          done = inFlight.front();
          inFlight.pop_front();
        }
        double dt = now_ms() - done.queuedAt;
        { std::lock_guard<std::mutex> lk(nvMtx); nvBytesWritten += bytes; if (dt > 0) { nvEncodeMs += dt; readMs += dt; } }
        freeSlot(done.slot);
      } else if (bytes > 0) {
        std::lock_guard<std::mutex> lk(nvMtx); nvBytesWritten += bytes;
      }
      return 1;
    };
    auto waitSlotReady = [&](const NvTask& t) {
      if (nvencSyncMode == 1 && nvFence && nvFenceEvent && t.fenceVal > 0) {
        if (nvFence->GetCompletedValue() < t.fenceVal) {
          nvFence->SetEventOnCompletion(t.fenceVal, nvFenceEvent);
          if (nvFence->GetCompletedValue() < t.fenceVal) WaitForSingleObject(nvFenceEvent, 5000);
        }
      } else if (nvencSyncMode == 2 && nvReadyQuery[t.slot]) {
        BOOL ready = FALSE;
        while (ctx->GetData(nvReadyQuery[t.slot], &ready, sizeof(ready), D3D11_ASYNC_GETDATA_DONOTFLUSH) == S_FALSE) SwitchToThread();
      }
    };
    std::string startErr;
    if (const char* step = amfActivate()) {
      char m[256];
      snprintf(m, sizeof(m), "Direct AMF encoder could not start: %s failed. Set SEEK2MP4_AMF=0 to use Media Foundation or SEEK2MP4_MF=0 to encode through ffmpeg.", step);
      startErr = m;
      setErr(m);
    }
    // Check whether QueryOutput blocks natively inside the driver (avoiding the 15.6 ms Windows timer tick).
    amf::AMFVariantStruct qtSup = {};
    bool haveQueryTimeout = amfEnc && amfEnc->GetProperty(AMF_VIDEO_ENCODER_CAP_QUERY_TIMEOUT_SUPPORT, &qtSup) == amf::AMF_OK
                            && qtSup.type == amf::AMF_VARIANT_BOOL && qtSup.boolValue;
    if (amfEnc && !haveQueryTimeout) amfEnc->SetProperty(AMF_VIDEO_ENCODER_QUERY_TIMEOUT, amf::amf_var_int64(0));

    // Dedicated output poller: QueryOutput(timeout=50ms) wakes immediately when VCN finishes a frame
    // without competing with SubmitInput or sleeping on Windows' 15.6 ms wait_for tick.
    std::thread outTh;
    auto startOutThread = [&]() {
      if (!amfEnc || outTh.joinable()) return;
      outTh = std::thread([&]() {
        set_thread_name(L"seek2mp4-amfOut");
        while (true) {
          {
            std::unique_lock<std::mutex> qlk(qMtx);
            qCv.wait(qlk, [&]() {
              return qStop.load(std::memory_order_acquire)
                  || (!failed.load(std::memory_order_acquire) && (!inFlight.empty() || (qDraining.load(std::memory_order_acquire) && !qEof)));
            });
            if (qStop.load(std::memory_order_acquire)) break;
          }
          int tr = takeOutput();
          if (tr == 2) {
            std::lock_guard<std::mutex> qlk(qMtx);
            qEof = true;
            qDraining.store(false, std::memory_order_release);
            qCv.notify_all();
          } else if (tr < 0) {
            std::lock_guard<std::mutex> qlk(qMtx);
            qDraining.store(false, std::memory_order_release);
            qCv.notify_all();
          } else if (tr == 0 && !haveQueryTimeout) {
            SwitchToThread();
          }
        }
      });
    };
    auto stopOutThread = [&]() {
      if (!outTh.joinable()) return;
      {
        std::lock_guard<std::mutex> qlk(qMtx);
        qStop.store(true, std::memory_order_release);
        qDraining.store(false, std::memory_order_release);
      }
      qCv.notify_all();
      outTh.join();
      qStop.store(false, std::memory_order_release);
      qEof = false;
    };
    if (amfEnc) startOutThread();
    while (true) {
      NvTask task = {};
      {
        std::unique_lock<std::mutex> lk(nvMtx);
        nvCv.wait(lk, [&]() { return !nvTasks.empty(); });
        task = nvTasks.front(); nvTasks.pop_front();
      }
      if (task.kind == 0) {
        if (failed.load(std::memory_order_acquire)) { if (!startErr.empty()) setErr(startErr.c_str()); freeSlot(task.slot); continue; }
        waitSlotReady(task);
        traceFrame(task);
        amf::AMFSurface* s = amfSurf[task.slot];
        s->SetPts((amf_pts)dgInputs * dur);
        s->SetDuration(dur);
        while (!failed.load(std::memory_order_acquire)) {
          amf::AMF_RESULT r = amfEnc->SubmitInput(s);
          if (r == amf::AMF_OK) {
            { std::lock_guard<std::mutex> qlk(qMtx); inFlight.push_back(task); }
            qCv.notify_all();
            dgInputs++;
            break;
          }
          if (r == amf::AMF_INPUT_FULL) { SwitchToThread(); continue; }
          setErrAmf("SubmitInput", r);
          freeSlot(task.slot);
          break;
        }
      } else if (task.kind == 1) {
        if (failed.load(std::memory_order_acquire)) { if (!startErr.empty()) setErr(startErr.c_str()); releaseAllSlots(); segmentDone(false); continue; }
        {
          std::lock_guard<std::mutex> qlk(qMtx);
          qEof = false;
          qDraining.store(true, std::memory_order_release);
        }
        qCv.notify_all();
        while (!failed.load(std::memory_order_acquire)) {
          amf::AMF_RESULT r = amfEnc->Drain();
          if (r == amf::AMF_OK || r == amf::AMF_EOF) break;
          if (r == amf::AMF_INPUT_FULL) { SwitchToThread(); continue; }
          setErrAmf("Drain", r);
          break;
        }
        {
          std::unique_lock<std::mutex> qlk(qMtx);
          qCv.wait(qlk, [&]() { return failed.load(std::memory_order_acquire) || qEof; });
        }
        bool hadLeftover = false;
        { std::lock_guard<std::mutex> qlk(qMtx); hadLeftover = !inFlight.empty(); }
        if (!failed.load(std::memory_order_acquire) && hadLeftover) {
          setErr("Direct AMF encoder returned fewer pictures than it was given");
        }
        if (failed.load(std::memory_order_acquire)) releaseAllSlots();
        segmentDone(!failed.load(std::memory_order_acquire));
      } else if (task.kind == 3) {
        const bool signal = task.frameIdx != 1;
        stopOutThread();
        releaseAllSlots();
        if (!amfEnc) { if (signal) segmentDone(false); continue; }
        failed.store(false, std::memory_order_release);
        dgInputs = 0;
        if (amfStarted) {
          amf::AMF_RESULT fr = amfEnc->Flush();
          if (fr != amf::AMF_OK) setErrAmf("Flush", fr);
        }
        amfStarted = true;
        if (!failed.load(std::memory_order_acquire)) startOutThread();
        if (signal) segmentDone(false);
      } else if (task.kind == 2) {
        stopOutThread();
        releaseAllSlots();
        break;
      }
    }
    stopOutThread();
  }

  bool initMfSession() {
    if (!dev) return false;
    UINT sup = 0;
    dev->CheckFormatSupport(DXGI_FORMAT_NV12, &sup);
    if ((sup & D3D11_FORMAT_SUPPORT_TYPED_UNORDERED_ACCESS_VIEW) == 0) return false;
    LUID luid = {}; UINT vendor = 0;
    if (!dxgi_adapter_of(dev, luid, vendor) || !mf_vendor_allowed(vendor)) return false;
    mfVendor = vendor;
    mfEncoderName = mf_find_h264_encoder(luid, &mfAct);
    if (!mfAct) return false;
    if (!initNv12Ring()) {
      destroyMf();
      return false;
    }
    mfSh = std::make_shared<MfShared>();
    // The encoder thread activates the MFT (mfActivate) before its first task: that takes ~210 ms
    // on an HD 630 and now overlaps the page load and the first frames.
    encBackend = 1;
    nvThread = std::thread(&Engine::mfWorkerLoop, this);
    nvThreadStarted = true;
    nvencActive = true; nvSegCount = 0;
    return true;
  }

  // Activates the MFT found by initMfSession and starts its stream. Runs on the encoder thread.
  // Returns the failed step, or nullptr. destroyMf (after the thread is joined) releases what was made.
  const char* mfActivate() {
    char tf[4] = {}; // SEEK2MP4_TEST_MF_FAIL=1: tests of the fallback to ffmpeg
    if (GetEnvironmentVariableA("SEEK2MP4_TEST_MF_FAIL", tf, sizeof(tf)) == 1 && tf[0] == '1') return "test";
    auto tryCoCreate = [&]() -> bool {
      CLSID clsid = {};
      if (FAILED(mfAct->GetGUID(MFT_TRANSFORM_CLSID_Attribute, &clsid))) return false;
      return SUCCEEDED(CoCreateInstance(clsid, nullptr, CLSCTX_INPROC_SERVER, __uuidof(IMFTransform), (void**)&mfT)) && mfT != nullptr;
    };
    // On AMD with two DXGI adapters sharing the same vendor/device (e.g. a virtual display driver),
    // ActivateObject can fail permanently with E_INVALIDARG (0x80070057) while CoCreateInstance works.
    // Keep Intel's order unchanged (ActivateObject first).
    bool activated = false;
    if (mfIsAmd()) {
      activated = tryCoCreate() || (SUCCEEDED(mfAct->ActivateObject(__uuidof(IMFTransform), (void**)&mfT)) && mfT != nullptr);
    } else {
      activated = (SUCCEEDED(mfAct->ActivateObject(__uuidof(IMFTransform), (void**)&mfT)) && mfT != nullptr) || tryCoCreate();
    }
    if (!activated || !mfT) return "ActivateObject";
    IMFAttributes* at = nullptr;
    if (FAILED(mfT->GetAttributes(&at)) || !at) return "GetAttributes";
    UINT32 isAsync = 0;
    at->GetUINT32(MF_TRANSFORM_ASYNC, &isAsync);
    if (isAsync) at->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);
    // Low latency makes AMD's encoder finish each frame before it takes the next: 188 instead of
    // 596 fps on an RX 9060 XT (round 64).
    if (!mfIsAmd()) at->SetUINT32(MF_LOW_LATENCY, TRUE);
    at->Release();
    if (!isAsync) return "asynchronous mode"; // hardware encoder MFTs are asynchronous; this thread is event-driven
    if (FAILED(MFCreateDXGIDeviceManager(&mfEncToken, &mfEncMgr)) || !mfEncMgr ||
        FAILED(mfEncMgr->ResetDevice(dev, mfEncToken))) return "DXGI device manager";
    if (FAILED(mfT->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, (ULONG_PTR)mfEncMgr))) return "SET_D3D_MANAGER";
    HRESULT hr = mfT->GetStreamIDs(1, &mfInId, 1, &mfOutId);
    if (hr == E_NOTIMPL) { mfInId = 0; mfOutId = 0; }
    else if (FAILED(hr)) return "GetStreamIDs";
    if (FAILED(mfT->QueryInterface(__uuidof(ICodecAPI), (void**)&mfApi)) || !mfApi) return "ICodecAPI";
    auto setVal = [&](const GUID& g, VARTYPE vt, ULONGLONG v) -> bool {
      VARIANT var; memset(&var, 0, sizeof(var)); var.vt = vt;
      if (vt == VT_UI4) var.ulVal = (ULONG)v;
      else if (vt == VT_UI8) var.ullVal = v;
      else var.boolVal = v ? VARIANT_TRUE : VARIANT_FALSE;
      return SUCCEEDED(mfApi->SetValue(&g, &var));
    };
    // Constant QP and no B-frames, as with Direct NVENC; an encoder that refuses them is not used.
    if (!setVal(CODECAPI_AVEncCommonRateControlMode, VT_UI4, eAVEncCommonRateControlMode_Quality) ||
        !setVal(CODECAPI_AVEncVideoEncodeQP, VT_UI8, (ULONGLONG)qp) ||
        !setVal(CODECAPI_AVEncMPVDefaultBPictureCount, VT_UI4, 0)) return "constant QP without B-frames";
    setVal(CODECAPI_AVEncMPVGOPSize, VT_UI4, 250);
    if (!mfIsAmd()) setVal(CODECAPI_AVLowLatencyMode, VT_BOOL, 1);
    // --preset fast | balanced | quality: Intel maps 0-33 / 34-66 / 67-100 to target usage 7 / 4 / 1.
    setVal(CODECAPI_AVEncCommonQualityVsSpeed, VT_UI4, presetMode == 1 ? 0 : (presetMode == 2 ? 100 : 50));
    setVal(CODECAPI_AVEncH264CABACEnable, VT_BOOL, 1);
    // Low-power encoding (Intel VDENC): the fixed-function encoder instead of motion search on the
    // EUs of the 3D engine, which Chromium composites on. HD 630, 1080x1920@60: renders 12-18% faster at
    // the same QP, about half the bytes, 0.15 dB lower PSNR. SEEK2MP4_MF_LOWPOWER=0 turns it off; an encoder
    // that rejects the media types with it is retried without.
    bool lowPower = false;
    {
      char lp[8] = {0};
      DWORD ln = GetEnvironmentVariableA("SEEK2MP4_MF_LOWPOWER", lp, sizeof(lp));
      bool off = ln > 0 && ln < sizeof(lp) && lp[0] == '0';
      if (!off && mfEncoderName.find("Intel") != std::string::npos &&
          mfApi->IsSupported(&CODECAPI_AVEncLowPowerEncoder) == S_OK)
        lowPower = setVal(CODECAPI_AVEncLowPowerEncoder, VT_UI4, 1);
    }
    if (!mfSetTypes()) {
      if (!lowPower) return "media types";
      setVal(CODECAPI_AVEncLowPowerEncoder, VT_UI4, 0);
      if (!mfSetTypes()) return "media types";
    }
    MFT_OUTPUT_STREAM_INFO osi = {};
    if (FAILED(mfT->GetOutputStreamInfo(mfOutId, &osi))) return "GetOutputStreamInfo";
    mfProvidesSamples = (osi.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
    mfOutCb = osi.cbSize;
    if (FAILED(mfT->QueryInterface(__uuidof(IMFMediaEventGenerator), (void**)&mfGen)) || !mfGen) return "IMFMediaEventGenerator";
    mfCb = new MfEventCb();
    mfCb->gen = mfGen; mfGen->AddRef();
    mfCb->sh = mfSh;
    // The stream starts at the first segment (mfResetStream).
    mfStarted = false;
    if (FAILED(mfT->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)) ||
        FAILED(mfGen->BeginGetEvent(mfCb, nullptr))) return "start of stream";

    return nullptr;
  }

  // Encoder thread for the Media Foundation MFT: takes the same tasks as nvWorkerLoop (0 encode slot,
  // 1 end of segment, 2 stop, 3 flush) plus the MFT's events, and writes through appendAvcc.
  void mfWorkerLoop() {
    set_thread_name(L"seek2mp4-mfThread");
    HRESULT hrCo = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    std::shared_ptr<MfShared> sh = mfSh;
    std::deque<NvTask> pending;  // frames waiting for METransformNeedInput
    std::deque<NvTask> inFlight; // frames given to the encoder, oldest first (no B-frames: output order)
    int credits = 0;
    int drainState = 0;          // 1 = end of segment asked, 2 = drain sent
    bool failed = false;
    bool awaitMarker = false;    // requests before the reset marker belong to the flushed stream
    int skippedReq = 0;          // requests skipped while waiting for the marker
    double markerSentAt = 0;
    const LONGLONG dur = 10000000LL / std::max(1, fps);
    // Diagnostics for a failed ProcessInput: inputs and NeedInput events since the last reset.
    int dgInputs = 0, dgNeed = 0, dgResets = 0;
    double dgResetAt = now_ms();
    auto setErr = [&](const char* m) {
      { std::lock_guard<std::mutex> lk(nvMtx); if (nvThreadErr.empty()) nvThreadErr = m; }
      failed = true;
      nvFreeCv.notify_all();
    };
    auto setErrHr = [&](const char* what, HRESULT hr) {
      char m[160]; snprintf(m, sizeof(m), "Media Foundation encoder (%s): %s failed (0x%08lx)", mfEncoderName.c_str(), what, (unsigned long)hr);
      setErr(m);
    };
    auto freeSlot = [&](int slot) {
      { std::lock_guard<std::mutex> lk(nvMtx); nvFreeSlots.push_back(slot); }
      nvFreeCv.notify_one();
    };
    auto releaseAllSlots = [&]() {
      for (auto& t : pending) freeSlot(t.slot);
      for (auto& t : inFlight) freeSlot(t.slot);
      pending.clear(); inFlight.clear();
    };
    auto segmentDone = [&](bool writeOutput) {
      if (writeOutput && !failed) {
        if (nvOutMode == 3) flushCmafChunk();
        if (nvOutMode == 1 && !flushDirectBuf()) setErr("Direct MP4 final flush WriteFile failed");
      }
      { std::lock_guard<std::mutex> lk(nvMtx); nvEosDone = true; }
      nvFreeCv.notify_all();
    };
    auto traceFrame = [&](const NvTask& t) {
      if (!mfTraceFp) return;
      if (!mfTraceStg) {
        D3D11_TEXTURE2D_DESC td = {};
        td.Width = (UINT)W; td.Height = (UINT)H; td.MipLevels = 1; td.ArraySize = 1;
        td.Format = DXGI_FORMAT_NV12; td.SampleDesc.Count = 1; td.Usage = D3D11_USAGE_STAGING; td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        if (FAILED(dev->CreateTexture2D(&td, nullptr, &mfTraceStg))) return;
      }
      ctx->CopyResource(mfTraceStg, nvTex[t.slot]);
      D3D11_MAPPED_SUBRESOURCE m = {};
      if (FAILED(ctx->Map(mfTraceStg, 0, D3D11_MAP_READ, 0, &m))) return;
      uint64_t h = 1469598103934665603ull;
      const uint8_t* base = (const uint8_t*)m.pData;
      for (int y = 0; y < H + H / 2; y++) {
        const uint8_t* row = base + (size_t)y * m.RowPitch;
        for (int x = 0; x < W; x++) { h ^= row[x]; h *= 1099511628211ull; }
      }
      ctx->Unmap(mfTraceStg, 0);
      fprintf(mfTraceFp, "%d %d %016llx\n", nvSegCount, t.frameIdx, (unsigned long long)h);
      fflush(mfTraceFp);
    };
    auto submitPending = [&]() {
      while (!failed && credits > 0 && !pending.empty()) {
        NvTask t = pending.front();
        if (nvencSyncMode == 1 && nvFence && nvFenceEvent && t.fenceVal > 0) {
          if (nvFence->GetCompletedValue() < t.fenceVal) {
            nvFence->SetEventOnCompletion(t.fenceVal, nvFenceEvent);
            if (nvFence->GetCompletedValue() < t.fenceVal) WaitForSingleObject(nvFenceEvent, 5000);
          }
        } else if (nvencSyncMode == 2 && nvReadyQuery[t.slot]) {
          BOOL ready = FALSE;
          while (ctx->GetData(nvReadyQuery[t.slot], &ready, sizeof(ready), D3D11_ASYNC_GETDATA_DONOTFLUSH) == S_FALSE) SwitchToThread();
        }
        traceFrame(t);
        IMFMediaBuffer* buf = nullptr;
        IMFSample* smp = nullptr;
        HRESULT hr = MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), nvTex[t.slot], 0, FALSE, &buf);
        if (SUCCEEDED(hr)) {
          IMF2DBuffer* b2 = nullptr; DWORD clen = 0;
          if (SUCCEEDED(buf->QueryInterface(__uuidof(IMF2DBuffer), (void**)&b2)) && b2) { b2->GetContiguousLength(&clen); b2->Release(); }
          buf->SetCurrentLength(clen);
          hr = MFCreateSample(&smp);
        }
        if (SUCCEEDED(hr)) hr = smp->AddBuffer(buf);
        if (SUCCEEDED(hr)) {
          smp->SetSampleTime((LONGLONG)t.frameIdx * dur);
          smp->SetSampleDuration(dur);
          hr = mfT->ProcessInput(mfInId, smp, 0);
        }
        if (smp) smp->Release();
        if (buf) buf->Release();
        // A stale request. Without a reset marker (AMD) only this one is known to be stale; with one, the
        // encoder is asked again from the next request, as measured on Intel (rounds 57 and 58).
        if (hr == MF_E_NOTACCEPTING) { credits = mfIsAmd() ? credits - 1 : 0; break; }
        if (FAILED(hr)) {
          char m[256];
          snprintf(m, sizeof(m), "Media Foundation encoder (%s): ProcessInput failed (0x%08lx) [frame %d, input %d and request %d since reset %d %.0f ms ago, credits %d, in flight %zu]",
                   mfEncoderName.c_str(), (unsigned long)hr, t.frameIdx, dgInputs, dgNeed, dgResets, now_ms() - dgResetAt, credits, inFlight.size());
          setErr(m); releaseAllSlots(); break;
        }
        dgInputs++;
        credits--;
        pending.pop_front();
        inFlight.push_back(t);
      }
      if (!failed && drainState == 1 && pending.empty()) {
        HRESULT hr = mfT->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, mfInId);
        if (SUCCEEDED(hr)) hr = mfT->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, mfInId);
        if (FAILED(hr)) { setErrHr("drain", hr); releaseAllSlots(); drainState = 0; segmentDone(false); }
        else drainState = 2;
      }
    };
    auto takeOutput = [&]() {
      MFT_OUTPUT_DATA_BUFFER odb = {};
      odb.dwStreamID = mfOutId;
      if (!mfProvidesSamples) {
        IMFMediaBuffer* mb = nullptr; IMFSample* own = nullptr;
        DWORD cap = std::max<DWORD>(mfOutCb, (DWORD)((size_t)W * (size_t)H * 3u / 2u + 65536u));
        if (FAILED(MFCreateMemoryBuffer(cap, &mb)) || !mb || FAILED(MFCreateSample(&own)) || !own) {
          if (mb) mb->Release();
          if (own) own->Release();
          setErr("Media Foundation encoder: output buffer allocation failed");
          return;
        }
        own->AddBuffer(mb); mb->Release();
        odb.pSample = own;
      }
      DWORD status = 0;
      HRESULT hr = mfT->ProcessOutput(0, 1, &odb, &status);
      if (odb.pEvents) { odb.pEvents->Release(); odb.pEvents = nullptr; }
      if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
        // First output of a stream: the encoder publishes its final output type (with SPS/PPS).
        IMFMediaType* nt = nullptr;
        if (SUCCEEDED(mfT->GetOutputAvailableType(mfOutId, 0, &nt)) && nt) { mfT->SetOutputType(mfOutId, nt, 0); nt->Release(); }
        if (odb.pSample) odb.pSample->Release();
        return;
      }
      if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) { if (odb.pSample) odb.pSample->Release(); return; }
      if (FAILED(hr)) { if (odb.pSample) odb.pSample->Release(); setErrHr("ProcessOutput", hr); releaseAllSlots(); return; }
      size_t bytes = 0;
      bool picture = false;
      IMFMediaBuffer* cb = nullptr;
      if (odb.pSample && SUCCEEDED(odb.pSample->ConvertToContiguousBuffer(&cb)) && cb) {
        BYTE* data = nullptr; DWORD n = 0;
        if (SUCCEEDED(cb->Lock(&data, nullptr, &n))) {
          if (n > 0) {
            picture = annexb_has_vcl(data, n);
            if (nvOutMode == 1 || nvOutMode == 2 || nvOutMode == 3 || nvInMemory) bytes = appendAvcc(data, n);
            else if (outFp) { fwrite(data, 1, n, outFp); bytes = n; }
          }
          cb->Unlock();
        }
        cb->Release();
      }
      if (odb.pSample) odb.pSample->Release();
      if (!picture) return; // parameter sets only: the input frame is still being encoded
      if (inFlight.empty()) { setErr("Media Foundation encoder returned more pictures than it was given"); return; }
      NvTask t = inFlight.front();
      inFlight.pop_front();
      double dt = now_ms() - t.queuedAt;
      {
        std::lock_guard<std::mutex> lk(nvMtx);
        nvBytesWritten += bytes;
        nvEncodeMs += dt;
        readMs += dt;
        nvFreeSlots.push_back(t.slot);
      }
      nvFreeCv.notify_one();
    };

    // A start error is reported again on every frame and segment end: beginSegment clears the
    // error of the previous segment.
    std::string startErr;
    if (const char* step = mfActivate()) {
      char m[256];
      snprintf(m, sizeof(m), "Media Foundation encoder (%s) could not start: %s failed. Set SEEK2MP4_MF=0 to encode through ffmpeg.", mfEncoderName.c_str(), step);
      startErr = m;
      setErr(m);
    }
    while (true) {
      NvTask task = {};
      bool haveTask = false, haveEv = false;
      MediaEventType ev = MEUnknown;
      HRESULT shErr = S_OK;
      {
        std::unique_lock<std::mutex> lk(sh->m);
        auto ready = [&]() { return !sh->tasks.empty() || !sh->events.empty() || (!failed && (FAILED(sh->err) || sh->ended)); };
        if (awaitMarker && !pending.empty()) {
          // An encoder that takes the marker but never answers it: after 2 s, count the requests that
          // were skipped, as before markers were used. AMD's encoder is one, so it gets no marker.
          double left = 2000.0 - (now_ms() - markerSentAt);
          if (left <= 0 || !sh->cv.wait_for(lk, std::chrono::milliseconds((long long)left), ready)) {
            awaitMarker = false;
            credits += skippedReq;
            skippedReq = 0;
            lk.unlock();
            submitPending();
            continue;
          }
        } else {
          sh->cv.wait(lk, ready);
        }
        if (!sh->events.empty()) { ev = sh->events.front(); sh->events.pop_front(); haveEv = true; }
        else if (!sh->tasks.empty()) { task = sh->tasks.front(); sh->tasks.pop_front(); haveTask = true; }
        shErr = sh->err;
      }
      if (!haveEv && !haveTask) {
        if (FAILED(shErr)) setErrHr("event", shErr);
        else setErr("Media Foundation encoder stopped sending events");
        releaseAllSlots();
        if (drainState) { drainState = 0; segmentDone(false); }
        continue;
      }
      if (haveEv) {
        if (failed) continue;
        if (ev == METransformMarker) { awaitMarker = false; skippedReq = 0; continue; }
        if (ev == METransformNeedInput) { if (awaitMarker) { skippedReq++; continue; } credits++; dgNeed++; submitPending(); }
        else if (ev == METransformHaveOutput) takeOutput();
        else if (ev == METransformDrainComplete) {
          if (drainState == 2) {
            if (!inFlight.empty()) { setErr("Media Foundation encoder returned fewer pictures than it was given"); releaseAllSlots(); }
            drainState = 0;
            segmentDone(true);
          }
        }
        continue;
      }
      if (task.kind == 0) {
        if (failed) { if (!startErr.empty()) setErr(startErr.c_str()); freeSlot(task.slot); continue; }
        pending.push_back(task);
        submitPending();
      } else if (task.kind == 1) {
        if (failed) { if (!startErr.empty()) setErr(startErr.c_str()); releaseAllSlots(); segmentDone(false); continue; }
        drainState = 1;
        submitPending();
      } else if (task.kind == 3) {
        // frameIdx 1: queued by beginSegment without waiting (the caller does not wait for nvEosDone).
        const bool signal = task.frameIdx != 1;
        releaseAllSlots();
        credits = 0; drainState = 0;
        if (!mfGen) { if (signal) segmentDone(false); continue; } // never started: keep the start error
        failed = false;
        dgInputs = 0; dgNeed = 0; dgResets++; dgResetAt = now_ms();
        int rs = mfResetStream();
        awaitMarker = rs == 1;
        skippedReq = 0;
        markerSentAt = now_ms();
        if (rs < 0) setErr("Media Foundation encoder reset failed");
        if (signal) segmentDone(false);
      } else if (task.kind == 2) {
        releaseAllSlots();
        break;
      }
    }
    if (SUCCEEDED(hrCo)) CoUninitialize();
  }

  int acquireNvencSlot(std::string& errOut) {
    std::unique_lock<std::mutex> lk(nvMtx);
    nvFreeCv.wait(lk, [&]() { return !nvFreeSlots.empty() || !nvThreadErr.empty(); });
    if (!nvThreadErr.empty()) { errOut = nvThreadErr; return -1; }
    int s = nvFreeSlots.front();
    nvFreeSlots.pop_front();
    return s;
  }

  uint64_t signalNvSlotReady(int slot) {
    if (nvencSyncMode == 0) {
      ctx->Flush();
      return 0;
    }
    if (nvencSyncMode == 1 && ctx4 && nvFence) {
      uint64_t fv = ++nvFenceVal;
      ctx4->Signal(nvFence, fv);
      ctx->Flush();
      return fv;
    }
    if (nvReadyQuery[slot]) ctx->End(nvReadyQuery[slot]);
    ctx->Flush();
    return 0;
  }

  void waitFenceZeroSpin(ID3D11Fence* f, HANDLE ev, uint64_t val) {
    if (!f || !ev || val == 0) return;
    if (f->GetCompletedValue() >= val) return;
    f->SetEventOnCompletion(val, ev);
    if (f->GetCompletedValue() < val) WaitForSingleObject(ev, 5000);
  }

  // Task for the encoder thread: NVENC's queue, or the Media Foundation thread's (which also waits for MFT events).
  void pushEncoderTask(const NvTask& t) {
    if (encBackend == 1 && mfSh) {
      { std::lock_guard<std::mutex> lk(mfSh->m); mfSh->tasks.push_back(t); }
      mfSh->cv.notify_all();
      return;
    }
    { std::lock_guard<std::mutex> lk(nvMtx); nvTasks.push_back(t); }
    nvCv.notify_one();
  }

  void releaseStillCheck() {
    auto r = [](auto*& p) { if (p) { p->Release(); p = nullptr; } };
    for (int i = 0; i < NVENC_RING; i++) { r(stillStg[i]); r(nvSrvY[i]); r(nvSrvUV[i]); stillPending[i] = false; }
    r(stillUav); r(stillBuf); r(stillZero); r(stillCb);
    stillInit = 0;
  }

  bool initStillCheck() {
    if (stillInit != 0) return stillInit > 0;
    stillInit = -1;
    if (!csStillDigest) return false;
    D3D11_BUFFER_DESC bd = {};
    bd.ByteWidth = 16; bd.Usage = D3D11_USAGE_DYNAMIC; bd.BindFlags = D3D11_BIND_CONSTANT_BUFFER; bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    if (FAILED(dev->CreateBuffer(&bd, nullptr, &stillCb))) return false;
    bd = {};
    bd.ByteWidth = 8 * NVENC_RING; bd.Usage = D3D11_USAGE_DEFAULT; bd.BindFlags = D3D11_BIND_UNORDERED_ACCESS;
    bd.MiscFlags = D3D11_RESOURCE_MISC_BUFFER_ALLOW_RAW_VIEWS;
    if (FAILED(dev->CreateBuffer(&bd, nullptr, &stillBuf))) return false;
    D3D11_UNORDERED_ACCESS_VIEW_DESC ud = {};
    ud.Format = DXGI_FORMAT_R32_TYPELESS; ud.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
    ud.Buffer.NumElements = 2 * NVENC_RING; ud.Buffer.Flags = D3D11_BUFFER_UAV_FLAG_RAW;
    if (FAILED(dev->CreateUnorderedAccessView(stillBuf, &ud, &stillUav))) return false;
    uint8_t zeros[8] = {};
    D3D11_SUBRESOURCE_DATA zd = { zeros, 0, 0 };
    bd = {}; bd.ByteWidth = 8; bd.Usage = D3D11_USAGE_DEFAULT; bd.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    if (FAILED(dev->CreateBuffer(&bd, &zd, &stillZero))) return false;
    for (int i = 0; i < NVENC_RING; i++) {
      if (!nvTex[i]) return false;
      bd = {}; bd.ByteWidth = 8; bd.Usage = D3D11_USAGE_STAGING; bd.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      if (FAILED(dev->CreateBuffer(&bd, nullptr, &stillStg[i]))) return false;
      D3D11_SHADER_RESOURCE_VIEW_DESC sd = {};
      sd.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D; sd.Texture2D.MipLevels = 1;
      sd.Format = DXGI_FORMAT_R8_UNORM;
      if (FAILED(dev->CreateShaderResourceView(nvTex[i], &sd, &nvSrvY[i]))) return false;
      sd.Format = DXGI_FORMAT_R8G8_UNORM;
      if (FAILED(dev->CreateShaderResourceView(nvTex[i], &sd, &nvSrvUV[i]))) return false;
    }
    stillInit = 1;
    return true;
  }

  void stillReadSlot(int slot) {
    if (!stillPending[slot]) return;
    stillPending[slot] = false;
    D3D11_MAPPED_SUBRESOURCE m = {};
    if (FAILED(ctx->Map(stillStg[slot], 0, D3D11_MAP_READ, 0, &m))) { stillVaries = true; return; } // unknown: never fail the render
    uint32_t w[2]; memcpy(w, m.pData, 8);
    ctx->Unmap(stillStg[slot], 0);
    uint64_t d = (uint64_t)w[0] | ((uint64_t)w[1] << 32);
    if (stillFrames == 0) stillFirst = d;
    else if (d != stillFirst) { stillVaries = true; return; }
    stillFrames++;
  }

  // Digest of the NV12 frame just written to `slot`, read back when the slot comes round again (or
  // at the end of the segment). Order does not matter: the check is "all frames are equal". Stops
  // once two frames differ, so an animated page pays for about one ring of digests per segment.
  void stillDigestSlot(int slot) {
    if (stillVaries || !initStillCheck()) return;
    stillReadSlot(slot);
    if (stillVaries) return;
    D3D11_MAPPED_SUBRESOURCE m;
    if (FAILED(ctx->Map(stillCb, 0, D3D11_MAP_WRITE_DISCARD, 0, &m))) { stillVaries = true; return; }
    uint32_t cb[4] = { (uint32_t)W, (uint32_t)H, (uint32_t)slot * 8u, 0u };
    memcpy(m.pData, cb, sizeof(cb));
    ctx->Unmap(stillCb, 0);
    D3D11_BOX zb = { 0, 0, 0, 8, 1, 1 };
    ctx->CopySubresourceRegion(stillBuf, 0, (UINT)slot * 8u, 0, 0, stillZero, 0, &zb);
    ID3D11ShaderResourceView* srvs[2] = { nvSrvY[slot], nvSrvUV[slot] };
    ID3D11ShaderResourceView* nullSrv2[2] = {};
    ID3D11UnorderedAccessView* nullUav = nullptr;
    ctx->CSSetShader(csStillDigest, nullptr, 0);
    ctx->CSSetConstantBuffers(0, 1, &stillCb);
    ctx->CSSetShaderResources(0, 2, srvs);
    ctx->CSSetUnorderedAccessViews(0, 1, &stillUav, nullptr);
    ctx->Dispatch((UINT)((W / 2 + 15) / 16), (UINT)((H / 2 + 15) / 16), 1);
    ctx->CSSetShaderResources(0, 2, nullSrv2);
    ctx->CSSetUnorderedAccessViews(0, 1, &nullUav, nullptr);
    D3D11_BOX sb = { (UINT)slot * 8u, 0, 0, (UINT)slot * 8u + 8u, 1, 1 };
    ctx->CopySubresourceRegion(stillStg[slot], 0, 0, 0, 0, stillBuf, 0, &sb);
    stillPending[slot] = true;
  }

  void stillCollect() {
    if (stillInit <= 0) return;
    for (int i = 0; i < NVENC_RING; i++) { if (stillVaries) stillPending[i] = false; else stillReadSlot(i); }
  }

  void stillReset() {
    for (int i = 0; i < NVENC_RING; i++) stillPending[i] = false;
    stillVaries = false; stillFrames = 0; stillFirst = 0;
  }

  void enqueueNvencSlot(int slot, int frameIdx, double tStart, uint64_t fenceVal = 0) {
    pushEncoderTask({ 0, slot, frameIdx, tStart, fenceVal });
  }

  bool flushNvencAsync(bool sendEos, std::string& errOut) {
    if (!nvThreadStarted) return true;
    { std::lock_guard<std::mutex> lk(nvMtx); nvEosDone = false; }
    pushEncoderTask({ sendEos ? 1 : 3, -1, 0, 0.0 });
    std::unique_lock<std::mutex> lk(nvMtx);
    nvFreeCv.wait(lk, [&]() { return nvEosDone; });
    if (!nvThreadErr.empty()) { errOut = nvThreadErr; return false; }
    return true;
  }

  void stopNvencThread() {
    if (!nvThreadStarted) return;
    pushEncoderTask({ 2, -1, 0, 0.0 });
    if (nvThread.joinable()) nvThread.join();
    nvThreadStarted = false;
    nvTasks.clear(); nvFreeSlots.clear(); nvThreadErr.clear(); nvEosDone = false;
  }

  void destroyNvenc() {
    stopNvencThread();
    stopIoThread();
    abortSegmentShm();
    closeOutFile();
    closeDirectFile();
    if (nvEnc) {
      for (int i = 0; i < NVENC_RING; i++) {
        if (nvReg[i]) { gGpu.nvFn.nvEncUnregisterResource(nvEnc, nvReg[i]); nvReg[i] = nullptr; }
        if (nvBs[i]) { gGpu.nvFn.nvEncDestroyBitstreamBuffer(nvEnc, nvBs[i]); nvBs[i] = nullptr; }
      }
      gGpu.nvFn.nvEncDestroyEncoder(nvEnc);
      nvEnc = nullptr;
    }
    destroyMf();
    destroyAmf();
    releaseStillCheck();
    for (int i = 0; i < NVENC_RING; i++) {
      if (nvUavY[i]) { nvUavY[i]->Release(); nvUavY[i] = nullptr; }
      if (nvUavUV[i]) { nvUavUV[i]->Release(); nvUavUV[i] = nullptr; }
      if (nvTex[i]) { nvTex[i]->Release(); nvTex[i] = nullptr; }
      if (nvReadyQuery[i]) { nvReadyQuery[i]->Release(); nvReadyQuery[i] = nullptr; }
    }
    nvencActive = false;
  }

  bool initNvencSession() {
    if (!gGpu.nvApiLoaded || !dev) return false;
    UINT sup = 0;
    dev->CheckFormatSupport(DXGI_FORMAT_NV12, &sup);
    if ((sup & D3D11_FORMAT_SUPPORT_TYPED_UNORDERED_ACCESS_VIEW) == 0) return false;
    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS openP = {};
    openP.version = NVENCAPI_STRUCT_VERSION(1);
    openP.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
    openP.device = dev;
    openP.apiVersion = NVENCAPI_VERSION;
    if (gGpu.nvFn.nvEncOpenEncodeSessionEx(&openP, &nvEnc) != NV_ENC_SUCCESS || !nvEnc) return false;

    GUID presetGuid = resolve_nvenc_preset(presetMode);
    uint32_t tuningInfo = resolve_nvenc_tuning();
    NV_ENC_PRESET_CONFIG pc = {};
    pc.version = NVENCAPI_STRUCT_VERSION(4) | (1u << 31);
    pc.presetCfg.version = NVENCAPI_STRUCT_VERSION(7) | (1u << 31);
    if (gGpu.nvFn.nvEncGetEncodePresetConfigEx(nvEnc, NV_ENC_CODEC_H264_GUID, presetGuid,
                                               tuningInfo, &pc) != NV_ENC_SUCCESS) {
      destroyNvenc(); return false;
    }
    nvCfg = pc.presetCfg;
    nvCfg.version = NVENCAPI_STRUCT_VERSION(7) | (1u << 31);
    nvCfg.profileGUID = NV_ENC_H264_PROFILE_HIGH_GUID;
    nvCfg.gopLength = 250; nvCfg.frameIntervalP = 1;
    nvCfg.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CONSTQP;
    nvCfg.rcParams.constQP = { (uint32_t)qp, (uint32_t)qp, (uint32_t)qp };
    nvCfg.rcParams.multiPass = 0; nvCfg.rcParams.lookaheadDepth = 0;
    nvCfg.rcParams.flags = (presetMode == 1) ? (1u << 12) : ((1u << 3) | (1u << 12));
    nvCfg.encodeCodecConfig.h264Config.idrPeriod = 250;
    nvCfg.encodeCodecConfig.h264Config.flags |= (1u << 12);
    auto& vui = nvCfg.encodeCodecConfig.h264Config.h264VUIParameters;
    vui.videoSignalTypePresentFlag = 1; vui.videoFormat = 5; vui.videoFullRangeFlag = 0;
    vui.colourDescriptionPresentFlag = 1; vui.colourPrimaries = 1; vui.transferCharacteristics = 1; vui.colourMatrix = 1;

    memset(&nvInit, 0, sizeof(nvInit));
    nvInit.version = NVENCAPI_STRUCT_VERSION(5) | (1u << 31);
    nvInit.encodeGUID = NV_ENC_CODEC_H264_GUID; nvInit.presetGUID = presetGuid;
    nvInit.encodeWidth = (uint32_t)W; nvInit.encodeHeight = (uint32_t)H;
    nvInit.darWidth = (uint32_t)W; nvInit.darHeight = (uint32_t)H;
    nvInit.frameRateNum = (uint32_t)std::max(1, fps); nvInit.frameRateDen = 1;
    nvInit.enableEncodeAsync = 0; nvInit.flags = 1; nvInit.tuningInfo = tuningInfo;
    nvInit.encodeConfig = &nvCfg;
    nvInit.maxEncodeWidth = (uint32_t)W; nvInit.maxEncodeHeight = (uint32_t)H;
    if (gGpu.nvFn.nvEncInitializeEncoder(nvEnc, &nvInit) != NV_ENC_SUCCESS) { destroyNvenc(); return false; }

    for (int i = 0; i < NVENC_RING; i++) {
      D3D11_TEXTURE2D_DESC td = {};
      td.Width = (UINT)W; td.Height = (UINT)H; td.MipLevels = 1; td.ArraySize = 1;
      td.Format = DXGI_FORMAT_NV12; td.SampleDesc.Count = 1; td.Usage = D3D11_USAGE_DEFAULT;
      td.BindFlags = D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE;
      if (FAILED(dev->CreateTexture2D(&td, nullptr, &nvTex[i]))) { destroyNvenc(); return false; }
      D3D11_UNORDERED_ACCESS_VIEW_DESC ud = {};
      ud.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
      ud.Format = DXGI_FORMAT_R8_UNORM;
      if (FAILED(dev->CreateUnorderedAccessView(nvTex[i], &ud, &nvUavY[i]))) { destroyNvenc(); return false; }
      ud.Format = DXGI_FORMAT_R8G8_UNORM;
      if (FAILED(dev->CreateUnorderedAccessView(nvTex[i], &ud, &nvUavUV[i]))) { destroyNvenc(); return false; }
      NV_ENC_REGISTER_RESOURCE rr = {};
      rr.version = NVENCAPI_STRUCT_VERSION(3); rr.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
      rr.width = (uint32_t)W; rr.height = (uint32_t)H;
      rr.resourceToRegister = nvTex[i]; rr.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
      if (gGpu.nvFn.nvEncRegisterResource(nvEnc, &rr) != NV_ENC_SUCCESS) { destroyNvenc(); return false; }
      nvReg[i] = rr.registeredResource;
      NV_ENC_CREATE_BITSTREAM_BUFFER cbbs = {}; cbbs.version = NVENCAPI_STRUCT_VERSION(1);
      if (gGpu.nvFn.nvEncCreateBitstreamBuffer(nvEnc, &cbbs) != NV_ENC_SUCCESS) { destroyNvenc(); return false; }
      nvBs[i] = cbbs.bitstreamBuffer;
      D3D11_QUERY_DESC nqd = {}; nqd.Query = D3D11_QUERY_EVENT;
      if (FAILED(dev->CreateQuery(&nqd, &nvReadyQuery[i]))) { destroyNvenc(); return false; }
    }
    outFileBuf.resize(1024 * 1024);
    nvDirectBuf.reserve(1024 * 1024);
    nvFreeSlots.clear(); nvTasks.clear(); nvThreadErr.clear(); nvEosDone = false;
    for (int i = 0; i < NVENC_RING; i++) nvFreeSlots.push_back(i);
    nvThread = std::thread(&Engine::nvWorkerLoop, this);
    nvThreadStarted = true;
    nvencActive = true; nvSegCount = 0;
    return true;
  }

  void drainPendingNvofSync() {
    if (ofPendingFlow && ctx && ofFlowSyncStg[ofPendFlowIdx] && ofFlowTex[ofPendFlowIdx]) {
      D3D11_BOX b1 = { (UINT)(flowW - 1), (UINT)(flowH - 1), 0, (UINT)flowW, (UINT)flowH, 1 };
      ctx->CopySubresourceRegion(ofFlowSyncStg[ofPendFlowIdx], 0, 0, 0, 0, ofFlowTex[ofPendFlowIdx], 0, &b1);
      D3D11_MAPPED_SUBRESOURCE sm;
      if (SUCCEEDED(ctx->Map(ofFlowSyncStg[ofPendFlowIdx], 0, D3D11_MAP_READ, 0, &sm))) ctx->Unmap(ofFlowSyncStg[ofPendFlowIdx], 0);
      ofPendingFlow = false;
    }
    if (ctx) {
      if (ctx4 && ofFence && ofFenceEvent) {
        uint64_t maxFv = 0;
        for (int i = 0; i < ofFrameRingCount; i++) {
          if (ofSlotBusy[i]) { if (ofSlotFenceVal[i] > maxFv) maxFv = ofSlotFenceVal[i]; ofSlotBusy[i] = false; ofSlotFenceVal[i] = 0; }
        }
        if (maxFv > 0) { ctx->Flush(); waitFenceZeroSpin(ofFence, ofFenceEvent, maxFv); }
      } else {
        for (int i = 0; i < ofFrameRingCount; i++) {
          if (ofSlotBusy[i] && ofSlotDoneQuery[i]) {
            BOOL done = FALSE; ctx->Flush();
            while (ctx->GetData(ofSlotDoneQuery[i], &done, sizeof(done), 0) == S_FALSE) SwitchToThread();
            ofSlotBusy[i] = false;
          }
        }
      }
    }
    if (ofDonePending && ofDoneQuery && ctx) {
      BOOL done = FALSE; ctx->Flush();
      while (ctx->GetData(ofDoneQuery, &done, sizeof(done), 0) == S_FALSE) SwitchToThread();
      ofDonePending = false;
    }
  }

  void destroyNvof() {
    auto rel = [](auto*& p) { if (p) { p->Release(); p = nullptr; } };
    drainPendingNvofSync();
    if (flowSource == FLOW_COMPUTE) {
      for (int i = 0; i < 2; i++) {
        if (ofFlowBuf[i]) { ((ID3D11UnorderedAccessView*)ofFlowBuf[i])->Release(); ofFlowBuf[i] = nullptr; }
      }
      for (int i = 0; i < OF_FRAME_RING; i++) ofFrameBuf[i] = nullptr;
    } else if (gGpu.nvofApiLoaded) {
      std::lock_guard<std::mutex> oflk(gGpu.nvofMtx);
      std::lock_guard<std::mutex> dlk(devMtx);
      for (int i = 0; i < OF_FRAME_RING; i++) {
        if (ofFrameBuf[i]) { gGpu.nvofFn.nvOFUnregisterResourceD3D11(ofFrameBuf[i]); ofFrameBuf[i] = nullptr; }
      }
      for (int i = 0; i < 2; i++) {
        if (ofFlowBuf[i]) { gGpu.nvofFn.nvOFUnregisterResourceD3D11(ofFlowBuf[i]); ofFlowBuf[i] = nullptr; }
      }
      if (nvOf) { gGpu.nvofFn.nvOFDestroy(nvOf); nvOf = nullptr; }
    }
    for (int i = 0; i < OF_FRAME_RING; i++) { rel(ofFrameUav[i]); rel(ofFrameSrv[i]); rel(ofFrameTex[i]); rel(ofSlotDoneQuery[i]); ofSlotBusy[i] = false; }
    for (int i = 0; i < 2; i++) { rel(ofFlowSrv[i]); rel(ofFlowTex[i]); rel(ofFlowSyncStg[i]); }
    rel(ofCleanFlowUav); rel(ofCleanFlowSrv); rel(ofCleanFlowTex);
    rel(ofDilateTempUav); rel(ofDilateTempSrv); rel(ofDilateTempTex);
    rel(ofDilateFlowUav); rel(ofDilateFlowSrv); rel(ofDilateFlowTex);
    for (int s = 0; s < 2; s++) {
      for (int l = 0; l < 4; l++) { rel(csPyrUav[s][l]); rel(csPyrSrv[s][l]); rel(csPyrTex[s][l]); }
    }
    for (int i = 0; i < 12; i++) { rel(csFlowUav[i]); rel(csFlowSrv[i]); rel(csFlowTex[i]); }
    rel(csFlowConfUav); rel(csFlowConfSrv); rel(csFlowConfTex);
    rel(csCutUav); rel(csCutSrv); rel(csCutTex);
    rel(cbCsFlow);
    rel(ofDoneQuery);
    ofDonePending = false; ofPendingFlow = false;
    rel(cbNvof);
    nvofActive = false; nvofHasPrev = false; nvofPrevSlot = 0; flowSource = FLOW_NONE; csPyrPrevIdx = 0;
  }

  void setCsFlowParams(const CsFlowParams& p) {
    D3D11_MAPPED_SUBRESOURCE m;
    if (SUCCEEDED(ctx->Map(cbCsFlow, 0, D3D11_MAP_WRITE_DISCARD, 0, &m))) {
      memcpy(m.pData, &p, sizeof(p));
      ctx->Unmap(cbCsFlow, 0);
    }
  }

  void buildCsFlowPyramid(int pyrIdx, ID3D11ShaderResourceView* fullSrv) {
    ID3D11ShaderResourceView* nullSrv = nullptr;
    ID3D11UnorderedAccessView* nullUav = nullptr;
    const int ofW = flowW * 4, ofH = flowH * 4;
    for (int l = 0; l < 4; l++) {
      int sw = (l == 0) ? ofW : csPyrW[l - 1];
      int sh = (l == 0) ? ofH : csPyrH[l - 1];
      int dw = csPyrW[l], dh = csPyrH[l];
      CsFlowParams cp = { dw, dh, sw, sh, 0, 0, 0, ofW, ofH, 0, 1, 0 };
      setCsFlowParams(cp);
      ID3D11ShaderResourceView* src = (l == 0) ? fullSrv : csPyrSrv[pyrIdx][l - 1];
      ctx->CSSetShader(csFlowDownsample, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbCsFlow);
      ctx->CSSetShaderResources(0, 1, &src);
      ctx->CSSetUnorderedAccessViews(0, 1, &csPyrUav[pyrIdx][l], nullptr);
      ctx->Dispatch((UINT)((dw + 15) / 16), (UINT)((dh + 15) / 16), 1);
      ctx->CSSetShaderResources(0, 1, &nullSrv);
      ctx->CSSetUnorderedAccessViews(0, 1, &nullUav, nullptr);
    }
  }

  bool dispatchComputeFlow(int prevSlot, int curSlot, int flowIdx, std::string& errOut) {
    (void)errOut;
    ID3D11ShaderResourceView* nullSrvs[4] = { nullptr, nullptr, nullptr, nullptr };
    ID3D11UnorderedAccessView* nullUav = nullptr;
    ID3D11SamplerState* nullSamp = nullptr;
    const int ofW = flowW * 4, ofH = flowH * 4;
    const int prevPyr = csPyrPrevIdx;
    const int curPyr = 1 - prevPyr;
    buildCsFlowPyramid(curPyr, ofFrameSrv[curSlot]);

    auto runCoarse = [&](int pIdx, int cIdx, int outIdx) {
      int dw = csPyrW[3], dh = csPyrH[3];
      CsFlowParams cp = { dw, dh, dw, dh, 0, 0, 8, ofW, ofH, 0, 1, 0 };
      setCsFlowParams(cp);
      ID3D11ShaderResourceView* srvs[2] = { csPyrSrv[pIdx][3], csPyrSrv[cIdx][3] };
      ctx->CSSetShader(csFlowMatchCoarse, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbCsFlow);
      ctx->CSSetShaderResources(0, 2, srvs);
      ctx->CSSetUnorderedAccessViews(0, 1, &csFlowUav[outIdx], nullptr);
      ctx->Dispatch((UINT)((dw + 15) / 16), (UINT)((dh + 15) / 16), 1);
      ctx->CSSetShaderResources(0, 2, nullSrvs);
      ctx->CSSetUnorderedAccessViews(0, 1, &nullUav, nullptr);
    };
    auto runRefine = [&](int pIdx, int cIdx, int lvl, int dw, int dh, int coarseIdx, int cw, int ch, int coordScale, int outIdx, int rad) {
      CsFlowParams cp = { dw, dh, csPyrW[lvl], csPyrH[lvl], cw, ch, rad, ofW, ofH, 0, coordScale, 0 };
      setCsFlowParams(cp);
      ID3D11ShaderResourceView* srvs[3] = { csPyrSrv[pIdx][lvl], csPyrSrv[cIdx][lvl], csFlowSrv[coarseIdx] };
      ctx->CSSetShader(csFlowMatchRefine, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbCsFlow);
      ctx->CSSetShaderResources(0, 3, srvs);
      ctx->CSSetUnorderedAccessViews(0, 1, &csFlowUav[outIdx], nullptr);
      ctx->Dispatch((UINT)((dw + 15) / 16), (UINT)((dh + 15) / 16), 1);
      ctx->CSSetShaderResources(0, 3, nullSrvs);
      ctx->CSSetUnorderedAccessViews(0, 1, &nullUav, nullptr);
    };
    auto runMedian = [&](int inIdx, int outIdx, int dw, int dh) {
      CsFlowParams cp = { dw, dh, dw, dh, 0, 0, 0, ofW, ofH, 0, 1, 0 };
      setCsFlowParams(cp);
      ctx->CSSetShader(csFlowMedian3x3, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbCsFlow);
      ctx->CSSetShaderResources(0, 1, &csFlowSrv[inIdx]);
      ctx->CSSetUnorderedAccessViews(0, 1, &csFlowUav[outIdx], nullptr);
      ctx->Dispatch((UINT)((dw + 15) / 16), (UINT)((dh + 15) / 16), 1);
      ctx->CSSetShaderResources(0, 1, nullSrvs);
      ctx->CSSetUnorderedAccessViews(0, 1, &nullUav, nullptr);
    };

    runCoarse(prevPyr, curPyr, 0);
    runRefine(prevPyr, curPyr, 2, csPyrW[2], csPyrH[2], 0, csPyrW[3], csPyrH[3], 1, 1, 2);
    runMedian(1, 4, csPyrW[2], csPyrH[2]);
    runRefine(prevPyr, curPyr, 1, csPyrW[1], csPyrH[1], 4, csPyrW[2], csPyrH[2], 1, 2, 2);
    runMedian(2, 5, csPyrW[1], csPyrH[1]);
    runRefine(prevPyr, curPyr, 0, flowW, flowH, 5, csPyrW[1], csPyrH[1], 2, 3, 2);
    runMedian(3, 6, flowW, flowH);

    runCoarse(curPyr, prevPyr, 7);
    runRefine(curPyr, prevPyr, 2, csPyrW[2], csPyrH[2], 7, csPyrW[3], csPyrH[3], 1, 8, 2);
    runRefine(curPyr, prevPyr, 1, csPyrW[1], csPyrH[1], 8, csPyrW[2], csPyrH[2], 1, 9, 2);
    runRefine(curPyr, prevPyr, 0, flowW, flowH, 9, csPyrW[1], csPyrH[1], 2, 10, 2);
    runMedian(10, 11, flowW, flowH);

    CsFlowParams fp = { flowW, flowH, ofW, ofH, flowW, flowH, 2, W, H, 1, 1, 0 };
    setCsFlowParams(fp);
    ID3D11ShaderResourceView* finSrvs[4] = { ofFrameSrv[prevSlot], ofFrameSrv[curSlot], csFlowSrv[6], csFlowSrv[9] };
    ID3D11UnorderedAccessView* finUav = (ID3D11UnorderedAccessView*)ofFlowBuf[flowIdx];
    ctx->CSSetShader(csFlowFinalizeL0, nullptr, 0);
    ctx->CSSetConstantBuffers(0, 1, &cbCsFlow);
    ctx->CSSetSamplers(0, 1, &linSamp);
    ctx->CSSetShaderResources(0, 4, finSrvs);
    ctx->CSSetUnorderedAccessViews(0, 1, &finUav, nullptr);
    ctx->Dispatch((UINT)((flowW + 15) / 16), (UINT)((flowH + 15) / 16), 1);
    ctx->CSSetShaderResources(0, 4, nullSrvs);
    ctx->CSSetUnorderedAccessViews(0, 1, &nullUav, nullptr);
    ctx->CSSetSamplers(0, 1, &nullSamp);

    {
      CsFlowParams cp = { 1, 1, csPyrW[3], csPyrH[3], csPyrW[3], csPyrH[3], 0, ofW, ofH, 0, 1, 0 };
      setCsFlowParams(cp);
      ID3D11ShaderResourceView* cutSrvs[3] = { csPyrSrv[prevPyr][3], csPyrSrv[curPyr][3], csFlowSrv[0] };
      ctx->CSSetShader(csFlowCutDetect, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbCsFlow);
      ctx->CSSetShaderResources(0, 3, cutSrvs);
      ctx->CSSetUnorderedAccessViews(0, 1, &csCutUav, nullptr);
      ctx->Dispatch(1, 1, 1);
      ctx->CSSetShaderResources(0, 3, nullSrvs);
      ctx->CSSetUnorderedAccessViews(0, 1, &nullUav, nullptr);
    }
    csPyrPrevIdx = curPyr;
    return true;
  }

  bool initNvof(std::string& errOut) {
    LUID initLuid = {}; UINT initVendor = 0;
    dxgi_adapter_of(dev, initLuid, initVendor);
    const FlowSource chosenFlow = resolve_flow_source(initVendor);
    if (chosenFlow == FLOW_NONE) {
      errOut = "Optical-flow motion blur is only supported on NVIDIA Turing+ (NVOF) and AMD GPUs (compute flow)";
      return false;
    }
    const bool useCompute = (chosenFlow == FLOW_COMPUTE);
    if (!useCompute) {
      if (!gGpu.ensureNvofApi(dev, ctx)) { errOut = "Hardware NVIDIA Optical Flow (nvofapi64.dll) is unavailable on this GPU"; return false; }
    }
    if (W < 32 || H < 32 || W > 8192 || H > 8192) { errOut = "NVOF requires dimensions between 32x32 and 8192x8192"; return false; }
    const int ofW = (std::max(W, 704) + 3) & ~3;
    const int ofH = (std::max(H, 240) + 3) & ~3;
    flowW = ofW / 4; flowH = ofH / 4;
    if (!useCompute) {
      NV_OF_STATUS cSt;
      { std::lock_guard<std::mutex> oflk(gGpu.nvofMtx); std::lock_guard<std::mutex> dlk(devMtx); cSt = gGpu.nvofFn.nvCreateOpticalFlowD3D11(dev, ctx, &nvOf); }
      if (cSt != NV_OF_SUCCESS || !nvOf) {
        errOut = "nvCreateOpticalFlowD3D11 failed"; destroyNvof(); return false;
      }
      NV_OF_INIT_PARAMS ip = {};
      ip.width = (uint32_t)ofW; ip.height = (uint32_t)ofH;
      ip.outGridSize = NV_OF_OUTPUT_VECTOR_GRID_SIZE_4; ip.mode = NV_OF_MODE_OPTICALFLOW;
      ip.perfLevel = resolve_nvof_perf(presetMode); ip.inputBufferFormat = NV_OF_BUFFER_FORMAT_ABGR8;
      NV_OF_STATUS st;
      { std::lock_guard<std::mutex> oflk(gGpu.nvofMtx); std::lock_guard<std::mutex> dlk(devMtx); st = gGpu.nvofFn.nvOFInit(nvOf, &ip); }
      if (st != NV_OF_SUCCESS) {
        char ebuf[256] = {}; uint32_t elen = sizeof(ebuf);
        if (gGpu.nvofFn.nvOFGetLastError) gGpu.nvofFn.nvOFGetLastError(nvOf, ebuf, &elen);
        errOut = std::string("nvOFInit failed: ") + (ebuf[0] ? ebuf : std::to_string(st));
        destroyNvof(); return false;
      }
    }
    D3D11_TEXTURE2D_DESC fd = {};
    fd.Width = (UINT)ofW; fd.Height = (UINT)ofH; fd.MipLevels = 1; fd.ArraySize = 1;
    fd.Format = DXGI_FORMAT_B8G8R8A8_UNORM; fd.SampleDesc.Count = 1;
    fd.Usage = D3D11_USAGE_DEFAULT; fd.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    std::vector<uint32_t> zeroBuf;
    D3D11_SUBRESOURCE_DATA initZero = {};
    const D3D11_SUBRESOURCE_DATA* pInitZero = nullptr;
    if (ofW > W || ofH > H) {
      zeroBuf.assign((size_t)ofW * (size_t)ofH, 0u);
      initZero.pSysMem = zeroBuf.data();
      initZero.SysMemPitch = (UINT)(ofW * 4);
      pInitZero = &initZero;
    }
    ofFrameRingCount = (cells > 1) ? std::min(OF_FRAME_RING, cells + 2) : 4;
    D3D11_QUERY_DESC ofqd = {}; ofqd.Query = D3D11_QUERY_EVENT;
    auto releaseFrameRing = [&]() {
      for (int i = 0; i < OF_FRAME_RING; i++) {
        if (!useCompute && ofFrameBuf[i]) { std::lock_guard<std::mutex> oflk(gGpu.nvofMtx); std::lock_guard<std::mutex> dlk(devMtx); gGpu.nvofFn.nvOFUnregisterResourceD3D11(ofFrameBuf[i]); ofFrameBuf[i] = nullptr; }
        if (ofFrameUav[i]) { ofFrameUav[i]->Release(); ofFrameUav[i] = nullptr; }
        if (ofFrameSrv[i]) { ofFrameSrv[i]->Release(); ofFrameSrv[i] = nullptr; }
        if (ofFrameTex[i]) { ofFrameTex[i]->Release(); ofFrameTex[i] = nullptr; }
      }
    };
    auto buildFrameRing = [&](bool withUav) -> bool {
      D3D11_TEXTURE2D_DESC d = fd;
      if (withUav) d.BindFlags |= D3D11_BIND_UNORDERED_ACCESS;
      for (int i = 0; i < ofFrameRingCount; i++) {
        if (FAILED(dev->CreateTexture2D(&d, pInitZero, &ofFrameTex[i])) ||
            FAILED(dev->CreateShaderResourceView(ofFrameTex[i], nullptr, &ofFrameSrv[i])) ||
            (withUav && FAILED(dev->CreateUnorderedAccessView(ofFrameTex[i], nullptr, &ofFrameUav[i]))) ||
            (!ofSlotDoneQuery[i] && FAILED(dev->CreateQuery(&ofqd, &ofSlotDoneQuery[i])))) {
          return false;
        }
        if (!useCompute) {
          std::lock_guard<std::mutex> oflk(gGpu.nvofMtx); std::lock_guard<std::mutex> dlk(devMtx);
          if (gGpu.nvofFn.nvOFRegisterResourceD3D11(nvOf, ofFrameTex[i], &ofFrameBuf[i]) != NV_OF_SUCCESS) return false;
        }
        ofSlotBusy[i] = false;
        ofSlotFenceVal[i] = 0;
      }
      return true;
    };
    bool wantUav = (cells == 1);
    if (wantUav) {
      char dcEnv[8] = {}; DWORD dcN = GetEnvironmentVariableA("SEEK2MP4_NVOF_DIRECT_COMP", dcEnv, sizeof(dcEnv));
      if (dcN > 0 && dcEnv[0] == '0') wantUav = false;
    }
    bool ringOk = buildFrameRing(wantUav);
    if (!ringOk && wantUav) { releaseFrameRing(); ringOk = buildFrameRing(false); }
    if (!ringOk) { errOut = "NVOF input texture registration failed"; destroyNvof(); return false; }
    D3D11_TEXTURE2D_DESC rfd = {};
    rfd.Width = (UINT)flowW; rfd.Height = (UINT)flowH; rfd.MipLevels = 1; rfd.ArraySize = 1;
    rfd.Format = DXGI_FORMAT_R16G16_SINT; rfd.SampleDesc.Count = 1;
    rfd.Usage = D3D11_USAGE_DEFAULT;
    rfd.BindFlags = useCompute
      ? (D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE)
      : (D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE);
    D3D11_TEXTURE2D_DESC sfd = {}; sfd.Width = 1; sfd.Height = 1; sfd.MipLevels = 1; sfd.ArraySize = 1; sfd.Format = DXGI_FORMAT_R16G16_SINT; sfd.SampleDesc.Count = 1; sfd.Usage = D3D11_USAGE_STAGING; sfd.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    for (int i = 0; i < 2; i++) {
      if (FAILED(dev->CreateTexture2D(&rfd, nullptr, &ofFlowTex[i])) ||
          FAILED(dev->CreateShaderResourceView(ofFlowTex[i], nullptr, &ofFlowSrv[i])) ||
          FAILED(dev->CreateTexture2D(&sfd, nullptr, &ofFlowSyncStg[i]))) {
        errOut = "NVOF flow buffer creation failed"; destroyNvof(); return false;
      }
      if (useCompute) {
        ID3D11UnorderedAccessView* uav = nullptr;
        if (FAILED(dev->CreateUnorderedAccessView(ofFlowTex[i], nullptr, &uav))) {
          errOut = "Compute flow UAV creation failed"; destroyNvof(); return false;
        }
        ofFlowBuf[i] = (NvOFGPUBufferHandle)uav;
      } else {
        std::lock_guard<std::mutex> oflk(gGpu.nvofMtx); std::lock_guard<std::mutex> dlk(devMtx);
        if (gGpu.nvofFn.nvOFRegisterResourceD3D11(nvOf, ofFlowTex[i], &ofFlowBuf[i]) != NV_OF_SUCCESS) {
          errOut = "NVOF flow buffer registration failed"; destroyNvof(); return false;
        }
      }
    }
    auto makeFlowBufSz = [&](int w, int h, DXGI_FORMAT fmt, ID3D11Texture2D** tex, ID3D11ShaderResourceView** srv, ID3D11UnorderedAccessView** uav) -> bool {
      D3D11_TEXTURE2D_DESC d = {};
      d.Width = (UINT)w; d.Height = (UINT)h; d.MipLevels = 1; d.ArraySize = 1;
      d.Format = fmt; d.SampleDesc.Count = 1;
      d.Usage = D3D11_USAGE_DEFAULT; d.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS;
      return SUCCEEDED(dev->CreateTexture2D(&d, nullptr, tex)) &&
             SUCCEEDED(dev->CreateShaderResourceView(*tex, nullptr, srv)) &&
             SUCCEEDED(dev->CreateUnorderedAccessView(*tex, nullptr, uav));
    };
    if (!makeFlowBufSz(flowW, flowH, DXGI_FORMAT_R16G16_FLOAT, &ofCleanFlowTex, &ofCleanFlowSrv, &ofCleanFlowUav) ||
        !makeFlowBufSz(flowW, flowH, DXGI_FORMAT_R16G16_FLOAT, &ofDilateTempTex, &ofDilateTempSrv, &ofDilateTempUav) ||
        !makeFlowBufSz(flowW, flowH, DXGI_FORMAT_R16G16_FLOAT, &ofDilateFlowTex, &ofDilateFlowSrv, &ofDilateFlowUav)) {
      errOut = "NVOF intermediate flow textures failed"; destroyNvof(); return false;
    }
    if (useCompute) {
      int lw = ofW, lh = ofH;
      for (int l = 0; l < 4; l++) {
        lw = std::max(1, (lw + 1) / 2);
        lh = std::max(1, (lh + 1) / 2);
        csPyrW[l] = lw; csPyrH[l] = lh;
        for (int s = 0; s < 2; s++) {
          if (!makeFlowBufSz(lw, lh, DXGI_FORMAT_R8G8B8A8_UNORM, &csPyrTex[s][l], &csPyrSrv[s][l], &csPyrUav[s][l])) {
            errOut = "Compute flow pyramid texture creation failed"; destroyNvof(); return false;
          }
        }
      }
      int fw[12] = { csPyrW[3], csPyrW[2], csPyrW[1], flowW, csPyrW[2], csPyrW[1], flowW, csPyrW[3], csPyrW[2], csPyrW[1], flowW, flowW };
      int fh[12] = { csPyrH[3], csPyrH[2], csPyrH[1], flowH, csPyrH[2], csPyrH[1], flowH, csPyrH[3], csPyrH[2], csPyrH[1], flowH, flowH };
      for (int i = 0; i < 12; i++) {
        if (!makeFlowBufSz(fw[i], fh[i], DXGI_FORMAT_R16G16_FLOAT, &csFlowTex[i], &csFlowSrv[i], &csFlowUav[i])) {
          errOut = "Compute flow intermediate grid creation failed"; destroyNvof(); return false;
        }
      }
      if (!makeFlowBufSz(flowW, flowH, DXGI_FORMAT_R16_FLOAT, &csFlowConfTex, &csFlowConfSrv, &csFlowConfUav) ||
          !makeFlowBufSz(1, 1, DXGI_FORMAT_R16_FLOAT, &csCutTex, &csCutSrv, &csCutUav)) {
        errOut = "Compute flow confidence texture creation failed"; destroyNvof(); return false;
      }
      D3D11_BUFFER_DESC fcd = {};
      fcd.Usage = D3D11_USAGE_DYNAMIC; fcd.BindFlags = D3D11_BIND_CONSTANT_BUFFER; fcd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
      fcd.ByteWidth = sizeof(CsFlowParams);
      if (FAILED(dev->CreateBuffer(&fcd, nullptr, &cbCsFlow))) { errOut = "cbCsFlow failed"; destroyNvof(); return false; }
    }
    D3D11_BUFFER_DESC cbd = {};
    cbd.Usage = D3D11_USAGE_DYNAMIC; cbd.BindFlags = D3D11_BIND_CONSTANT_BUFFER; cbd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    cbd.ByteWidth = sizeof(NvofParams);
    if (FAILED(dev->CreateBuffer(&cbd, nullptr, &cbNvof))) { errOut = "cbNvof failed"; destroyNvof(); return false; }
    D3D11_MAPPED_SUBRESOURCE mapped;
    if (SUCCEEDED(ctx->Map(cbNvof, 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
      NvofParams np = { W, H, flowW, flowH, shutter, ditherSeed, yuvBytes, totalWords };
      memcpy(mapped.pData, &np, sizeof(np));
      ctx->Unmap(cbNvof, 0);
    }
    if (FAILED(dev->CreateQuery(&ofqd, &ofDoneQuery))) { errOut = "ofDoneQuery failed"; destroyNvof(); return false; }
    flowSource = chosenFlow;
    ofDonePending = false; ofPendingFlow = false;
    nvofActive = true; nvofHasPrev = false; nvofPrevSlot = 0; csPyrPrevIdx = 0;
    return true;
  }

  void pollTexQueriesInternal(bool blocking, std::vector<uint32_t>* outReleasedTokens = nullptr) {
    int relCnt = 0;
    while (!pendingTexQueries.empty()) {
      PendingTexQuery pq = pendingTexQueries.front();
      BOOL signaled = FALSE;
      HRESULT hr = ctx->GetData(texQueries[pq.queryIdx], &signaled, sizeof(signaled), D3D11_ASYNC_GETDATA_DONOTFLUSH);
      if (hr == S_OK && signaled) {
        pendingTexQueries.pop_front(); relCnt++;
        if (outReleasedTokens && pq.tokenId) outReleasedTokens->push_back(pq.tokenId);
      } else if (blocking) {
        ctx->Flush();
        if (ctx4 && texFence && texFenceEvent) {
          uint64_t fv = ++texFenceVal;
          ctx4->Signal(texFence, fv);
          ctx->Flush();
          waitFenceZeroSpin(texFence, texFenceEvent, fv);
          while (!pendingTexQueries.empty()) {
            PendingTexQuery p2 = pendingTexQueries.front();
            pendingTexQueries.pop_front(); relCnt++;
            if (outReleasedTokens && p2.tokenId) outReleasedTokens->push_back(p2.tokenId);
          }
          break;
        }
        while (true) {
          hr = ctx->GetData(texQueries[pq.queryIdx], &signaled, sizeof(signaled), 0);
          if (hr != S_FALSE) break;
          SwitchToThread();
        }
        pendingTexQueries.pop_front(); relCnt++;
        if (outReleasedTokens && pq.tokenId) outReleasedTokens->push_back(pq.tokenId);
      } else break;
    }
    if (relCnt > 0 && !outReleasedTokens) readyTexReleases.fetch_add(relCnt, std::memory_order_release);
  }

  bool dispatchNvofComputeBlur(int prevSlot, int curSlot, int flowIdx, std::string& errOut) {
    ID3D11ShaderResourceView* nullSrvs[4] = { nullptr, nullptr, nullptr, nullptr };
    ID3D11UnorderedAccessView* nullUav2[2] = { nullptr, nullptr };
    ID3D11SamplerState* nullSamp = nullptr;
    const UINT fgx = (UINT)((flowW + 15) / 16), fgy = (UINT)((flowH + 15) / 16);
    double tOf = now_ms();
    if (flowSource == FLOW_COMPUTE) {
      ID3D11ShaderResourceView* prepSrvs[5] = { ofFrameSrv[prevSlot], ofFrameSrv[curSlot], ofFlowSrv[flowIdx], csFlowSrv[11], csCutSrv };
      ID3D11UnorderedAccessView* prepUavs[2] = { ofCleanFlowUav, csFlowConfUav };
      ctx->CSSetShader(csFlowPrepConf, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbNvof);
      ctx->CSSetSamplers(0, 1, &linSamp);
      ctx->CSSetShaderResources(0, 5, prepSrvs);
      ctx->CSSetUnorderedAccessViews(0, 2, prepUavs, nullptr);
      ctx->Dispatch(fgx, fgy, 1);
      ID3D11ShaderResourceView* null5[5] = {};
      ctx->CSSetShaderResources(0, 5, null5);
      ctx->CSSetUnorderedAccessViews(0, 2, nullUav2, nullptr);
    } else {
      ID3D11ShaderResourceView* prepSrvs[3] = { ofFrameSrv[prevSlot], ofFrameSrv[curSlot], ofFlowSrv[flowIdx] };
      ctx->CSSetShader(csNvofPrepFlow, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbNvof);
      ctx->CSSetSamplers(0, 1, &linSamp);
      ctx->CSSetShaderResources(0, 3, prepSrvs);
      ctx->CSSetUnorderedAccessViews(0, 1, &ofCleanFlowUav, nullptr);
      ctx->Dispatch(fgx, fgy, 1);
      ctx->CSSetShaderResources(0, 3, nullSrvs);
      ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
    }

    ctx->CSSetShader(csNvofDilateH, nullptr, 0);
    ctx->CSSetConstantBuffers(0, 1, &cbNvof);
    ctx->CSSetShaderResources(0, 1, &ofCleanFlowSrv);
    ctx->CSSetUnorderedAccessViews(0, 1, &ofDilateTempUav, nullptr);
    ctx->Dispatch(fgx, fgy, 1);
    ctx->CSSetShaderResources(0, 1, nullSrvs);
    ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);

    ctx->CSSetShader(csNvofDilateV, nullptr, 0);
    ctx->CSSetConstantBuffers(0, 1, &cbNvof);
    ctx->CSSetShaderResources(0, 1, &ofDilateTempSrv);
    ctx->CSSetUnorderedAccessViews(0, 1, &ofDilateFlowUav, nullptr);
    ctx->Dispatch(fgx, fgy, 1);
    ctx->CSSetShaderResources(0, 1, nullSrvs);
    ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
    accumMs += now_ms() - tOf;

    int nvSlot = acquireNvencSlot(errOut);
    if (nvSlot < 0) return false;
    double tPack = now_ms();
    ID3D11UnorderedAccessView* uavs[2] = { nvUavY[nvSlot], nvUavUV[nvSlot] };
    if (flowSource == FLOW_COMPUTE) {
      ID3D11ShaderResourceView* blurSrvs[5] = { ofFrameSrv[prevSlot], ofFrameSrv[curSlot], ofCleanFlowSrv, ofDilateFlowSrv, csFlowConfSrv };
      ctx->CSSetShader(csFlowBlurNv12, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbNvof);
      ctx->CSSetSamplers(0, 1, &linSamp);
      ctx->CSSetShaderResources(0, 5, blurSrvs);
    } else {
      ID3D11ShaderResourceView* blurSrvs[4] = { ofFrameSrv[prevSlot], ofFrameSrv[curSlot], ofCleanFlowSrv, ofDilateFlowSrv };
      ctx->CSSetShader(csNvofBlurNv12, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbNvof);
      ctx->CSSetSamplers(0, 1, &linSamp);
      ctx->CSSetShaderResources(0, 4, blurSrvs);
    }
    ctx->CSSetUnorderedAccessViews(0, 2, uavs, nullptr);
    ctx->Dispatch((UINT)((W / 2 + 15) / 16), (UINT)((H / 2 + 15) / 16), 1);
    ID3D11ShaderResourceView* nullBlur5[5] = {};
    ctx->CSSetShaderResources(0, flowSource == FLOW_COMPUTE ? 5 : 4, nullBlur5);
    ctx->CSSetUnorderedAccessViews(0, 2, nullUav2, nullptr);
    ctx->CSSetSamplers(0, 1, &nullSamp);
    if (nvofInSyncMode == 1 && ctx4 && ofFence) {
      ofSlotFenceVal[prevSlot] = ++ofFenceVal;
      ctx4->Signal(ofFence, ofSlotFenceVal[prevSlot]);
    } else {
      ofSlotFenceVal[prevSlot] = 0;
      ctx->End(ofSlotDoneQuery[prevSlot]);
    }
    ofSlotBusy[prevSlot] = true;
    stillDigestSlot(nvSlot);
    uint64_t nvFv = signalNvSlotReady(nvSlot);
    enqueueNvencSlot(nvSlot, nvFrameIdx++, tPack, nvFv);
    framesEncoded++;
    return true;
  }

  bool kickNvofExecute(int prevSlot, int curSlot, int flowIdx, std::string& errOut) {
    if (flowSource == FLOW_COMPUTE) return dispatchComputeFlow(prevSlot, curSlot, flowIdx, errOut);
    NV_OF_EXECUTE_INPUT_PARAMS exIn = {};
    exIn.inputFrame = ofFrameBuf[prevSlot]; exIn.referenceFrame = ofFrameBuf[curSlot];
    exIn.disableTemporalHints = 1;
    NV_OF_EXECUTE_OUTPUT_PARAMS exOut = {};
    exOut.outputBuffer = ofFlowBuf[flowIdx];
    NV_OF_STATUS ofSt;
    { std::unique_lock<std::mutex> dlk(devMtx, std::defer_lock); if (dev_hot_lock_enabled()) dlk.lock(); ofSt = gGpu.nvofExecute(nvOf, &exIn, &exOut); }
    if (ofSt != NV_OF_SUCCESS) {
      char ebuf[256] = {}; uint32_t elen = sizeof(ebuf);
      if (gGpu.nvofFn.nvOFGetLastError) gGpu.nvofFn.nvOFGetLastError(nvOf, ebuf, &elen);
      errOut = "nvOFExecute failed (status=" + std::to_string(ofSt) + (ebuf[0] ? std::string(": ") + ebuf : "") + ")";
      return false;
    }
    return true;
  }

  void syncNvofFlowOutput(int flowIdx) {
    if (flowSource == FLOW_COMPUTE) return;
    if (nvofSyncMode == 1) return;
    D3D11_BOX b1 = { (UINT)(flowW - 1), (UINT)(flowH - 1), 0, (UINT)flowW, (UINT)flowH, 1 };
    ctx->CopySubresourceRegion(ofFlowSyncStg[flowIdx], 0, 0, 0, 0, ofFlowTex[flowIdx], 0, &b1);
    if (nvofSyncMode == 2) {
      D3D11_MAPPED_SUBRESOURCE sm;
      if (SUCCEEDED(ctx->Map(ofFlowSyncStg[flowIdx], 0, D3D11_MAP_READ, 0, &sm))) ctx->Unmap(ofFlowSyncStg[flowIdx], 0);
    }
  }

  bool processNvencTextureOnDevice(ID3D11Texture2D* srcTex, bool isBgra, std::string& errOut, uint32_t tokenId = 0, int paintIdx = -1) {
    ID3D11ShaderResourceView* nullSrvs[4] = { nullptr, nullptr, nullptr, nullptr };
    ID3D11UnorderedAccessView* nullUav2[2] = { nullptr, nullptr };
    ID3D11SamplerState* nullSamp = nullptr;
    const bool useVidComp = vidActive && cells == 1 && vidSrvY && vidSrvUV && paintIdx >= 0 && paintIdx < (int)segTimes.size();
    if (useVidComp) {
      if (!seekVideoTo(segTimes[paintIdx])) { errOut = "Native D3D11 NVDEC seekVideoTo failed"; return false; }
    }
    auto recordTexQuery = [&]() {
      int tq = texQueryNext;
      texQueryNext = (texQueryNext + 1) % TEX_QUERY_SLOTS;
      ctx->End(texQueries[tq]);
      pendingTexQueries.push_back({ tq, 0, tokenId });
    };

    if (nvofActive) {
      if (!isBgra) { errOut = "NVOF requires BGRA8 shared texture"; return false; }
      ID3D11Texture2D* ofSrcTex = srcTex;
      auto compositeVideoInto = [&](ID3D11UnorderedAccessView* outUav) -> bool {
        ID3D11ShaderResourceView* domSrv = nullptr;
        D3D11_SHADER_RESOURCE_VIEW_DESC dsd = {}; dsd.Format = DXGI_FORMAT_B8G8R8A8_UNORM; dsd.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D; dsd.Texture2D.MipLevels = 1;
        if (FAILED(dev->CreateShaderResourceView(srcTex, &dsd, &domSrv)) || !domSrv) return false;
        ID3D11ShaderResourceView* srvs[3] = { domSrv, vidSrvY, vidSrvUV };
        ctx->CSSetShader(csCompositeVideoBgra, nullptr, 0);
        ctx->CSSetConstantBuffers(0, 1, &cbVideoComp);
        ctx->CSSetSamplers(0, 1, &linSamp);
        ctx->CSSetShaderResources(0, 3, srvs);
        ctx->CSSetUnorderedAccessViews(0, 1, &outUav, nullptr);
        ctx->Dispatch((UINT)((W + 15) / 16), (UINT)((H + 15) / 16), 1);
        ctx->CSSetShaderResources(0, 3, nullSrvs);
        ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
        ctx->CSSetSamplers(0, 1, &nullSamp);
        domSrv->Release();
        return true;
      };
      // Core v4.2: single-cell <video> + NVOF composites DOM + NVDEC straight into the NVOF ring slot (see initNvof).
      const bool directVidComp = useVidComp && cells == 1 && csCompositeVideoBgra && ofFrameUav[0] != nullptr;
      if (useVidComp && !directVidComp && vidCompTex && vidCompUav && csCompositeVideoBgra) {
        if (compositeVideoInto(vidCompUav)) ofSrcTex = vidCompTex;
      }
      const int maxNeed = (nvofHasPrev ? 0 : 1) + std::max(0, totalFrames - framesEncoded);
      const int kCount = std::min(cells, maxNeed);
      int cellSlots[OF_FRAME_RING];
      int simPrev = nvofPrevSlot;
      bool simHasPrev = nvofHasPrev;
      uint64_t waitBusyFv = 0;
      for (int k = 0; k < kCount; k++) {
        int s = simHasPrev ? ((simPrev + 1) % ofFrameRingCount) : 0;
        cellSlots[k] = s;
        if (ofSlotBusy[s]) {
          if (ofSlotFenceVal[s] > 0 && ctx4 && ofFence && ofFenceEvent) {
            if (ofSlotFenceVal[s] > waitBusyFv) waitBusyFv = ofSlotFenceVal[s];
            ofSlotBusy[s] = false; ofSlotFenceVal[s] = 0;
          } else if (ofSlotDoneQuery[s]) {
            BOOL done = FALSE;
            if (ctx->GetData(ofSlotDoneQuery[s], &done, sizeof(done), D3D11_ASYNC_GETDATA_DONOTFLUSH) == S_FALSE) {
              ctx->Flush();
              while (ctx->GetData(ofSlotDoneQuery[s], &done, sizeof(done), 0) == S_FALSE) SwitchToThread();
            }
            ofSlotBusy[s] = false;
          }
        }
        simHasPrev = true;
        simPrev = s;
      }
      if (waitBusyFv > 0) { ctx->Flush(); waitFenceZeroSpin(ofFence, ofFenceEvent, waitBusyFv); }
      for (int k = 0; k < kCount; k++) {
        if (k == 0 && directVidComp && ofFrameUav[cellSlots[0]] && compositeVideoInto(ofFrameUav[cellSlots[0]])) continue;
        UINT ox = (UINT)((k % cols) * W), oy = (UINT)((k / cols) * (H + 1));
        D3D11_BOX copyBox = { ox, oy, 0, ox + (UINT)W, oy + (UINT)H, 1 };
        ctx->CopySubresourceRegion(ofFrameTex[cellSlots[k]], 0, 0, 0, 0, ofSrcTex, 0, &copyBox);
      }
      // Round 18 (A4): record srcTex completion query before the existing copy/sync Flush so no second Flush is needed.
      recordTexQuery();
      if (kCount > 0) {
        if (nvofInSyncMode == 0) {
          ctx->Flush();
        } else if (ctx4 && ofFence && ofFenceEvent) {
          uint64_t copyFv = ++ofFenceVal;
          ctx4->Signal(ofFence, copyFv);
          ctx->Flush();
          waitFenceZeroSpin(ofFence, ofFenceEvent, copyFv);
        } else {
          ctx->End(ofDoneQuery); ctx->Flush();
          BOOL done = FALSE; while (ctx->GetData(ofDoneQuery, &done, sizeof(done), 0) == S_FALSE) SwitchToThread();
        }
      } else {
        ctx->Flush();
      }
      for (int k = 0; k < kCount && framesEncoded < totalFrames; k++) {
        int curSlot = cellSlots[k];
        if (!nvofHasPrev) {
          if (flowSource == FLOW_COMPUTE) {
            csPyrPrevIdx = 0;
            buildCsFlowPyramid(0, ofFrameSrv[curSlot]);
          }
          nvofHasPrev = true; nvofPrevSlot = curSlot; ofPendingFlow = false;
          continue;
        }
        int prevSlot = nvofPrevSlot;
        if (!kickNvofExecute(prevSlot, curSlot, 0, errOut)) return false;
        syncNvofFlowOutput(0);
        if (!dispatchNvofComputeBlur(prevSlot, curSlot, 0, errOut)) return false;
        nvofPrevSlot = curSlot;
      }
      return true;
    }

    ID3D11ShaderResourceView* srcSrv = nullptr;
    D3D11_SHADER_RESOURCE_VIEW_DESC srvd = {};
    srvd.Format = isBgra ? DXGI_FORMAT_B8G8R8A8_UNORM : DXGI_FORMAT_R8G8B8A8_UNORM;
    srvd.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D; srvd.Texture2D.MipLevels = 1;
    if (FAILED(dev->CreateShaderResourceView(srcTex, &srvd, &srcSrv))) {
      errOut = "CreateShaderResourceView failed"; return false;
    }

    if (sub == 1) {
      const int emitCnt = std::min(cells, totalFrames - framesEncoded);
      for (int k = 0; k < emitCnt; k++) {
        if (cells > 1) {
          D3D11_MAPPED_SUBRESOURCE pm;
          if (SUCCEEDED(ctx->Map(cbPack, 0, D3D11_MAP_WRITE_DISCARD, 0, &pm))) {
            PackParams pp = { W, H, sub, ditherSeed, yuvBytes, totalWords, (k % cols) * W, (k / cols) * (H + 1) };
            memcpy(pm.pData, &pp, sizeof(pp));
            ctx->Unmap(cbPack, 0);
          }
        }
        int slot = coopHelperActive ? 0 : acquireNvencSlot(errOut);
        if (slot < 0) { srcSrv->Release(); return false; }
        double t0 = now_ms();
        ID3D11UnorderedAccessView* uavs[2] = { nvUavY[slot], nvUavUV[slot] };
        if (useVidComp && csCompositeVideoNv12) {
          ID3D11ShaderResourceView* srvs[3] = { srcSrv, vidSrvY, vidSrvUV };
          ctx->CSSetShader(csCompositeVideoNv12, nullptr, 0);
          ctx->CSSetConstantBuffers(0, 1, &cbVideoComp);
          ctx->CSSetSamplers(0, 1, &linSamp);
          ctx->CSSetShaderResources(0, 3, srvs);
          ctx->CSSetUnorderedAccessViews(0, 2, uavs, nullptr);
          ctx->Dispatch((UINT)((W / 2 + 15) / 16), (UINT)((H / 2 + 15) / 16), 1);
          ctx->CSSetShaderResources(0, 3, nullSrvs);
          ctx->CSSetUnorderedAccessViews(0, 2, nullUav2, nullptr);
          ctx->CSSetSamplers(0, 1, &nullSamp);
        } else {
          ctx->CSSetShader(csPackNv12Direct, nullptr, 0);
          ctx->CSSetConstantBuffers(0, 1, &cbPack);
          ctx->CSSetShaderResources(0, 1, &srcSrv);
          ctx->CSSetUnorderedAccessViews(0, 2, uavs, nullptr);
          ctx->Dispatch((UINT)((W / 2 + 15) / 16), (UINT)((H / 2 + 15) / 16), 1);
          ctx->CSSetShaderResources(0, 1, nullSrvs);
          ctx->CSSetUnorderedAccessViews(0, 2, nullUav2, nullptr);
        }
        // Round 18 (A4): record srcTex completion query before the final signalNvSlotReady() Flush.
        if (k == emitCnt - 1) recordTexQuery();
        if (coopHelperActive) {
          if (!emitNv12ToCoopShm(slot, errOut)) { srcSrv->Release(); return false; }
        } else {
          stillDigestSlot(slot);
          uint64_t nvFv = signalNvSlotReady(slot);
          enqueueNvencSlot(slot, nvFrameIdx++, t0, nvFv);
        }
        framesEncoded++;
      }
      if (emitCnt == 0) { recordTexQuery(); ctx->Flush(); }
      srcSrv->Release();
      return true;
    }

    double tAcc = now_ms();
    D3D11_MAPPED_SUBRESOURCE mapped;
    if (SUCCEEDED(ctx->Map(cbAccum, 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
      uint32_t first = (subInFrame == 0) ? 1u : 0u;
      uint32_t grid = (cells > 1) ? ((uint32_t)cols | ((uint32_t)cells << 8)) : 0u;
      AccumParams ap = { (uint32_t)W, (uint32_t)H, first, grid };
      memcpy(mapped.pData, &ap, sizeof(ap));
      ctx->Unmap(cbAccum, 0);
    }
    accumMask |= (1u << subInFrame);
    ID3D11ShaderResourceView* accSrv = srcSrv;
    if (useVidComp && vidCompUav && vidCompSrv && csCompositeVideoBgra) {
      ID3D11ShaderResourceView* srvs[3] = { srcSrv, vidSrvY, vidSrvUV };
      ctx->CSSetShader(csCompositeVideoBgra, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbVideoComp);
      ctx->CSSetSamplers(0, 1, &linSamp);
      ctx->CSSetShaderResources(0, 3, srvs);
      ctx->CSSetUnorderedAccessViews(0, 1, &vidCompUav, nullptr);
      ctx->Dispatch((UINT)((W + 15) / 16), (UINT)((H + 15) / 16), 1);
      ctx->CSSetShaderResources(0, 3, nullSrvs);
      ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
      ctx->CSSetSamplers(0, 1, &nullSamp);
      accSrv = vidCompSrv;
    }
    ctx->CSSetShader(csAccum, nullptr, 0);
    ctx->CSSetConstantBuffers(0, 1, &cbAccum);
    ctx->CSSetShaderResources(0, 1, &accSrv);
    ctx->CSSetUnorderedAccessViews(0, 1, &sumUav, nullptr);
    ctx->Dispatch((UINT)((W + 15) / 16), (UINT)((H + 15) / 16), 1);
    ctx->CSSetShaderResources(0, 1, nullSrvs);
    ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
    recordTexQuery();
    subInFrame++;
    accumMs += now_ms() - tAcc;

    if (subInFrame == steps) {
      uint32_t want = (steps == 32) ? 0xffffffffu : ((1u << steps) - 1u);
      if (accumMask != want) { srcSrv->Release(); errOut = "subframe accumulation mask mismatch"; return false; }
      int nvSlot = coopHelperActive ? 0 : acquireNvencSlot(errOut);
      if (nvSlot < 0) { srcSrv->Release(); return false; }
      double tPack = now_ms();
      ID3D11UnorderedAccessView* uavs[2] = { nvUavY[nvSlot], nvUavUV[nvSlot] };
      ctx->CSSetShader(csPackNv12Sum, nullptr, 0);
      ctx->CSSetConstantBuffers(0, 1, &cbPack);
      ctx->CSSetShaderResources(0, 1, &sumSrv);
      ctx->CSSetUnorderedAccessViews(0, 2, uavs, nullptr);
      ctx->Dispatch((UINT)((W / 2 + 15) / 16), (UINT)((H / 2 + 15) / 16), 1);
      ctx->CSSetShaderResources(0, 1, nullSrvs);
      ctx->CSSetUnorderedAccessViews(0, 2, nullUav2, nullptr);
      if (coopHelperActive) {
        if (!emitNv12ToCoopShm(nvSlot, errOut)) { srcSrv->Release(); return false; }
      } else {
        stillDigestSlot(nvSlot);
        uint64_t nvFv = signalNvSlotReady(nvSlot);
        enqueueNvencSlot(nvSlot, nvFrameIdx++, tPack, nvFv);
      }
      subInFrame = 0; accumMask = 0; framesEncoded++;
    } else {
      ctx->Flush();
    }
    srcSrv->Release();
    return true;
  }

  void emitPaintEvent(PaintEvent* ev) {
    if (!ev) return;
    if (paintTsfn && p_call_tsfn) {
      if (p_call_tsfn(paintTsfn, ev, napi_tsfn_nonblocking) != 0) delete ev;
    } else {
      delete ev;
    }
  }

  void discardPendingMarkers() {
    while (!pendingMarkers.empty()) {
      PendingMarker pm = pendingMarkers.front();
      pendingMarkers.pop_front();
      if (pm.srcTex) pm.srcTex->Release();
      PaintEvent* ev = new PaintEvent();
      ev->kind = 1; ev->segGen = pm.segGen; ev->tokenId = pm.tokenId;
      emitPaintEvent(ev);
    }
  }

  void handleValidatedPaint(ID3D11Texture2D* srcTex, bool isBgra, uint32_t taskSegGen, uint32_t tokenId, int raw) {
    if (taskSegGen != segGen.load(std::memory_order_acquire) || gpuFatal.load(std::memory_order_acquire) || framesEncoded >= totalFrames) {
      srcTex->Release();
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = taskSegGen; ev->tokenId = tokenId;
      emitPaintEvent(ev);
      return;
    }
    if (raw < 0) {
      srcTex->Release(); rejectedStale++;
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = taskSegGen; ev->tokenId = tokenId;
      emitPaintEvent(ev);
      return;
    }
    int ep = (raw >> 20) & 0xf, id = raw & 0xfffff;
    if (id == 0 || ep != epoch || id < nextExpected) {
      srcTex->Release(); rejectedStale++;
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = taskSegGen; ev->tokenId = tokenId;
      emitPaintEvent(ev);
      return;
    }
    if (id > nextExpected) {
      srcTex->Release();
      discardPendingMarkers();
      drainPendingNvofSync();
      rewinds++;
      if (rewinds > maxRewinds) {
        { std::lock_guard<std::mutex> lk(gpuMtx); if (gpuErr.empty()) gpuErr = "seek2mp4 rewind limit exceeded"; }
        gpuFatal.store(true, std::memory_order_release);
        PaintEvent* ev = new PaintEvent(); ev->kind = 3; ev->segGen = taskSegGen; ev->tokenId = tokenId; ev->error = "seek2mp4 rewind limit exceeded";
        emitPaintEvent(ev);
        return;
      }
      epoch = (epoch + 1) & 0xf;
      if (!(sub == 1 && cells > 1)) {
        nextExpected = framesEncoded * steps + 1;
        subInFrame = 0; acceptedSubInFrame = 0; accumMask = 0;
        nvofHasPrev = false; acceptedNvofHasPrev = false; nvofPrevSlot = 0; ofPendingFlow = false;
        framesAccepted = framesEncoded;
      }
      PaintEvent* ev = new PaintEvent(); ev->kind = 2; ev->segGen = taskSegGen; ev->tokenId = tokenId; ev->rewindId = nextExpected; ev->epoch = epoch;
      emitPaintEvent(ev);
      return;
    }
    int nextAcc = framesAccepted;
    bool willEmit = false;
    if (nvofActive) {
      int avail = cells;
      if (!acceptedNvofHasPrev) { acceptedNvofHasPrev = true; avail = std::max(0, cells - 1); }
      int em = std::min(avail, totalFrames - nextAcc);
      nextAcc += em; willEmit = em > 0;
    } else if (sub == 1) {
      int em = std::min(cells, totalFrames - nextAcc);
      nextAcc += em; willEmit = em > 0;
    } else {
      acceptedSubInFrame++;
      if (acceptedSubInFrame == steps) { acceptedSubInFrame = 0; nextAcc++; willEmit = true; }
    }
    framesAccepted = nextAcc;
    nextExpected++;
    const bool isDone = (framesAccepted >= totalFrames);
    if (!isDone) {
      PaintEvent* early = new PaintEvent();
      early->kind = 0; early->segGen = taskSegGen; early->id = id; early->epoch = epoch;
      early->emitted = willEmit; early->done = false; early->frames = framesAccepted;
      pollTexQueriesInternal(false, &early->releasedTokens);
      emitPaintEvent(early);
    }

    std::string err;
    bool ok = processNvencTextureOnDevice(srcTex, isBgra, err, tokenId, id - 1);
    srcTex->Release();
    if (!ok) {
      discardPendingMarkers();
      { std::lock_guard<std::mutex> lk(gpuMtx); if (gpuErr.empty()) gpuErr = err; }
      gpuFatal.store(true, std::memory_order_release);
      PaintEvent* fev = new PaintEvent(); fev->kind = 3; fev->segGen = taskSegGen; fev->tokenId = tokenId; fev->error = err;
      emitPaintEvent(fev);
      return;
    }
    if (isDone) {
      discardPendingMarkers();
      PaintEvent* ev = new PaintEvent();
      ev->kind = 0; ev->segGen = taskSegGen; ev->id = id; ev->epoch = epoch;
      ev->emitted = willEmit; ev->done = true; ev->frames = framesEncoded;
      pollTexQueriesInternal(false, &ev->releasedTokens);
      emitPaintEvent(ev);
    }
  }

  bool submitPendingMarker(const GpuTask& task) {
    auto closeDup = [&](HANDLE h) { if (h) CloseHandle(h); };
    if (task.segGen != segGen.load(std::memory_order_acquire) || gpuFatal.load(std::memory_order_acquire) || framesEncoded >= totalFrames) {
      closeDup(task.dupHandle);
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = task.segGen; ev->tokenId = task.tokenId;
      emitPaintEvent(ev);
      return false;
    }
    ID3D11Texture2D* srcTex = nullptr;
    HRESULT hr = dev1->OpenSharedResource1(task.dupHandle, __uuidof(ID3D11Texture2D), (void**)&srcTex);
    if (FAILED(hr) || !srcTex) hr = dev->OpenSharedResource(task.dupHandle, __uuidof(ID3D11Texture2D), (void**)&srcTex);
    closeDup(task.dupHandle);
    if (FAILED(hr) || !srcTex) {
      rejectedStale++;
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = task.segGen; ev->tokenId = task.tokenId;
      emitPaintEvent(ev);
      return false;
    }
    const bool atlas = cells > 1;
    const int texW = W * cols, texH = (H + 1) * rows;
    D3D11_TEXTURE2D_DESC desc; srcTex->GetDesc(&desc);
    if ((int)desc.Width != texW || (int)desc.Height != texH) {
      srcTex->Release(); rejectedStale++;
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = task.segGen; ev->tokenId = task.tokenId;
      emitPaintEvent(ev);
      return false;
    }
    const bool isBgra = (desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM || desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB);
    const int slot = mkRingHead & (MARKER_RING - 1);
    mkRingHead++;
    ID3D11Texture2D* stg = atlas ? atlasRingStg[isBgra ? 0 : 1][slot] : mkRingStg[isBgra ? 0 : 1][slot];
    if (!stg) {
      srcTex->Release(); rejectedStale++;
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = task.segGen; ev->tokenId = task.tokenId;
      emitPaintEvent(ev);
      return false;
    }
    if (atlas) {
      copy_atlas_markers(ctx, stg, srcTex, W, H, cols, cells);
    } else {
      D3D11_BOX box = { 0, (UINT)H, 0, (UINT)MK, (UINT)(H + 1), 1 };
      ctx->CopySubresourceRegion(stg, 0, 0, 0, 0, srcTex, 0, &box);
    }
    uint64_t fv = ++mkFenceVal;
    ctx4->Signal(mkFence, fv);
    pendingMarkers.push_back({ srcTex, isBgra, task.segGen, task.tokenId, slot, fv });
    return true;
  }

  void resolvePendingMarkerFront() {
    if (pendingMarkers.empty()) return;
    PendingMarker pm = pendingMarkers.front();
    pendingMarkers.pop_front();
    if (pm.segGen != segGen.load(std::memory_order_acquire) || gpuFatal.load(std::memory_order_acquire) || framesEncoded >= totalFrames) {
      pm.srcTex->Release();
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = pm.segGen; ev->tokenId = pm.tokenId;
      emitPaintEvent(ev);
      return;
    }
    const bool atlas = cells > 1;
    ID3D11Texture2D* stg = atlas ? atlasRingStg[pm.isBgra ? 0 : 1][pm.ringSlot] : mkRingStg[pm.isBgra ? 0 : 1][pm.ringSlot];
    int raw = -1;
    D3D11_MAPPED_SUBRESOURCE mapped;
    if (stg && SUCCEEDED(ctx->Map(stg, 0, D3D11_MAP_READ, 0, &mapped))) {
      raw = atlas ? decode_mapped_atlas_markers(mapped, cells, pm.isBgra, markerDisagreements)
                  : decode_marker_px((const uint8_t*)mapped.pData, pm.isBgra, markerDisagreements);
      ctx->Unmap(stg, 0);
    }
    handleValidatedPaint(pm.srcTex, pm.isBgra, pm.segGen, pm.tokenId, raw);
  }

  void processAsyncPaintTaskSyncFallback(const GpuTask& task) {
    auto closeDup = [&](HANDLE h) { if (h) CloseHandle(h); };
    if (task.segGen != segGen.load(std::memory_order_acquire) || gpuFatal.load(std::memory_order_acquire) || framesEncoded >= totalFrames) {
      closeDup(task.dupHandle);
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = task.segGen; ev->tokenId = task.tokenId;
      emitPaintEvent(ev);
      return;
    }
    const bool atlas = cells > 1;
    const int texW = W * cols, texH = (H + 1) * rows;
    int raw = -1;
    bool isBgra = true;
    bool mkReadOk = false;
    if (mkDev1 && mkCtx && mkStgBgra && mkStgRgba && (!atlas || (atlasMkStg[0] && atlasMkStg[1]))) {
      ID3D11Texture2D* mkTex = nullptr;
      if (SUCCEEDED(mkDev1->OpenSharedResource1(task.dupHandle, __uuidof(ID3D11Texture2D), (void**)&mkTex)) && mkTex) {
        D3D11_TEXTURE2D_DESC mdesc; mkTex->GetDesc(&mdesc);
        if ((int)mdesc.Width != texW || (int)mdesc.Height != texH) {
          mkTex->Release(); closeDup(task.dupHandle); rejectedStale++;
          PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = task.segGen; ev->tokenId = task.tokenId;
          emitPaintEvent(ev);
          return;
        }
        isBgra = (mdesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM || mdesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB);
        if (atlas) {
          raw = read_atlas_markers(mkCtx, atlasMkStg[isBgra ? 0 : 1], mkTex, W, H, cols, cells, isBgra, markerDisagreements);
        } else {
          ID3D11Texture2D* stg = isBgra ? mkStgBgra : mkStgRgba;
          D3D11_BOX box = { 0, (UINT)H, 0, (UINT)MK, (UINT)(H + 1), 1 };
          mkCtx->CopySubresourceRegion(stg, 0, 0, 0, 0, mkTex, 0, &box);
          D3D11_MAPPED_SUBRESOURCE mapped;
          if (SUCCEEDED(mkCtx->Map(stg, 0, D3D11_MAP_READ, 0, &mapped))) {
            raw = decode_marker_px((const uint8_t*)mapped.pData, isBgra, markerDisagreements);
            mkCtx->Unmap(stg, 0);
          }
        }
        mkTex->Release();
        mkReadOk = true;
      }
    }
    ID3D11Texture2D* srcTex = nullptr;
    HRESULT hr = dev1->OpenSharedResource1(task.dupHandle, __uuidof(ID3D11Texture2D), (void**)&srcTex);
    if (FAILED(hr) || !srcTex) hr = dev->OpenSharedResource(task.dupHandle, __uuidof(ID3D11Texture2D), (void**)&srcTex);
    closeDup(task.dupHandle);
    if (FAILED(hr) || !srcTex) {
      rejectedStale++;
      PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = task.segGen; ev->tokenId = task.tokenId;
      emitPaintEvent(ev);
      return;
    }
    if (!mkReadOk) {
      D3D11_TEXTURE2D_DESC desc; srcTex->GetDesc(&desc);
      if ((int)desc.Width != texW || (int)desc.Height != texH) {
        srcTex->Release(); rejectedStale++;
        PaintEvent* ev = new PaintEvent(); ev->kind = 1; ev->segGen = task.segGen; ev->tokenId = task.tokenId;
        emitPaintEvent(ev);
        return;
      }
      isBgra = (desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM || desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB);
      if (atlas) {
        ID3D11Texture2D* stg = atlasFbStg[isBgra ? 0 : 1];
        if (stg) raw = read_atlas_markers(ctx, stg, srcTex, W, H, cols, cells, isBgra, markerDisagreements);
      } else {
        ID3D11Texture2D* stg = isBgra ? fallbackStgBgra : fallbackStgRgba;
        D3D11_BOX box = { 0, (UINT)H, 0, (UINT)MK, (UINT)(H + 1), 1 };
        ctx->CopySubresourceRegion(stg, 0, 0, 0, 0, srcTex, 0, &box);
        D3D11_MAPPED_SUBRESOURCE mapped;
        if (SUCCEEDED(ctx->Map(stg, 0, D3D11_MAP_READ, 0, &mapped))) {
          raw = decode_marker_px((const uint8_t*)mapped.pData, isBgra, markerDisagreements);
          ctx->Unmap(stg, 0);
        }
      }
    }
    handleValidatedPaint(srcTex, isBgra, task.segGen, task.tokenId, raw);
  }

  void gpuWorkerLoop() {
    set_thread_name(L"seek2mp4-gpuThread");
    char pmEnv[8] = {};
    DWORD pmN = GetEnvironmentVariableA("SEEK2MP4_PIPELINED_MARKERS", pmEnv, sizeof(pmEnv));
    const bool forcePipelined = (pmN > 0 && pmEnv[0] == '1');
    const bool canPipelineMarkers = forcePipelined && (ctx4 && mkFence && mkFenceEvent && gpuWakeEvent);
    while (true) {
      if (canPipelineMarkers) {
        bool wantBatch = true;
        if (wantBatch) {
          int submitted = 0;
          while (pendingMarkers.size() < (size_t)MARKER_RING) {
            GpuTask pt = {};
            bool gotPaint = false;
            {
              std::lock_guard<std::mutex> lk(gpuMtx);
              if (!gpuTasks.empty() && gpuTasks.front().kind == 3) {
                pt = gpuTasks.front();
                gpuTasks.pop_front();
                gotPaint = true;
              }
            }
            if (!gotPaint) break;
            if (submitPendingMarker(pt)) submitted++;
          }
          if (submitted > 0) ctx->Flush();

          if (!pendingMarkers.empty()) {
            uint64_t doneVal = mkFence->GetCompletedValue();
            while (!pendingMarkers.empty() && doneVal >= pendingMarkers.front().fenceVal) {
              resolvePendingMarkerFront();
              if (!pendingMarkers.empty()) doneVal = mkFence->GetCompletedValue();
            }
          }
        }
      }

      GpuTask task = {};
      bool hasTask = false;
      {
        std::unique_lock<std::mutex> lk(gpuMtx);
        if (!gpuTasks.empty()) {
          if (canPipelineMarkers && !pendingMarkers.empty() && gpuTasks.front().kind == 3) {
            lk.unlock();
            waitFenceZeroSpin(mkFence, mkFenceEvent, pendingMarkers.front().fenceVal);
            resolvePendingMarkerFront();
            continue;
          }
          task = gpuTasks.front();
          gpuTasks.pop_front();
          hasTask = true;
        } else if (canPipelineMarkers) {
          ResetEvent(gpuWakeEvent);
        } else {
          if (!pendingTexQueries.empty()) {
            gpuCv.wait_for(lk, std::chrono::microseconds(500), [&]() { return !gpuTasks.empty(); });
          } else {
            gpuCv.wait(lk, [&]() { return !gpuTasks.empty(); });
          }
          if (!gpuTasks.empty()) {
            task = gpuTasks.front();
            gpuTasks.pop_front();
            hasTask = true;
          }
        }
      }

      if (!hasTask) {
        if (paintTsfn && !pendingTexQueries.empty()) {
          std::vector<uint32_t> rel;
          pollTexQueriesInternal(false, &rel);
          if (!rel.empty()) {
            PaintEvent* ev = new PaintEvent(); ev->kind = 4; ev->segGen = segGen.load(std::memory_order_acquire); ev->releasedTokens = std::move(rel);
            emitPaintEvent(ev);
          }
        } else if (!paintTsfn) {
          pollTexQueriesInternal(false);
        }
        if (canPipelineMarkers) {
          if (!pendingMarkers.empty()) {
            uint64_t fv = pendingMarkers.front().fenceVal;
            if (mkFence->GetCompletedValue() < fv) {
              mkFence->SetEventOnCompletion(fv, mkFenceEvent);
              if (mkFence->GetCompletedValue() < fv) {
                HANDLE hs[2] = { gpuWakeEvent, mkFenceEvent };
                WaitForMultipleObjects(2, hs, FALSE, 50);
              }
            }
          } else if (!pendingTexQueries.empty()) {
            WaitForSingleObject(gpuWakeEvent, 1);
          } else {
            WaitForSingleObject(gpuWakeEvent, 100);
          }
        }
        continue;
      }

      if (task.kind == 2) {
        discardPendingMarkers();
        pollTexQueriesInternal(true);
        break;
      }
      if (task.kind == 1) {
        while (!pendingMarkers.empty()) {
          if (pendingMarkers.front().segGen != segGen.load(std::memory_order_acquire) || gpuFatal.load(std::memory_order_acquire) || framesEncoded >= totalFrames) {
            discardPendingMarkers();
            break;
          }
          waitFenceZeroSpin(mkFence, mkFenceEvent, pendingMarkers.front().fenceVal);
          resolvePendingMarkerFront();
        }
        if (paintTsfn) {
          std::vector<uint32_t> rel;
          pollTexQueriesInternal(true, &rel);
          if (!rel.empty()) {
            PaintEvent* ev = new PaintEvent(); ev->kind = 4; ev->segGen = segGen.load(std::memory_order_acquire); ev->releasedTokens = std::move(rel);
            emitPaintEvent(ev);
          }
        } else {
          pollTexQueriesInternal(true);
        }
        { std::lock_guard<std::mutex> lk(gpuMtx); gpuDrained = true; }
        gpuDoneCv.notify_all();
        continue;
      }
      if (task.kind == 3) {
        processAsyncPaintTaskSyncFallback(task);
        continue;
      }
      if (!gpuFatal.load(std::memory_order_acquire) && task.srcTex) {
        std::string err;
        if (!processNvencTextureOnDevice(task.srcTex, task.isBgra, err)) {
          { std::lock_guard<std::mutex> lk(gpuMtx); if (gpuErr.empty()) gpuErr = err; }
          gpuFatal.store(true, std::memory_order_release);
        }
      }
      if (task.srcTex) task.srcTex->Release();
      pollTexQueriesInternal(false);
      { std::lock_guard<std::mutex> lk(gpuMtx); gpuInFlight--; }
      gpuSlotCv.notify_one();
    }
  }

  void startGpuThread() {
    if (gpuThreadStarted) return;
    gpuFatal.store(false, std::memory_order_release);
    gpuErr.clear(); gpuInFlight = 0; gpuDrained = false;
    readyTexReleases.store(0, std::memory_order_release);
    gpuThread = std::thread(&Engine::gpuWorkerLoop, this);
    gpuThreadStarted = true;
  }

  void drainGpuThread() {
    if (!gpuThreadStarted) return;
    {
      std::lock_guard<std::mutex> lk(gpuMtx);
      gpuDrained = false;
      gpuTasks.push_back({ 1, nullptr, true, nullptr, 0, 0 });
      if (gpuWakeEvent) SetEvent(gpuWakeEvent);
    }
    gpuCv.notify_one();
    std::unique_lock<std::mutex> lk(gpuMtx);
    gpuDoneCv.wait(lk, [&]() { return gpuDrained; });
  }

  void stopGpuThread() {
    if (!gpuThreadStarted) return;
    {
      std::lock_guard<std::mutex> lk(gpuMtx);
      gpuTasks.push_back({ 2, nullptr, true, nullptr, 0, 0 });
      if (gpuWakeEvent) SetEvent(gpuWakeEvent);
    }
    gpuCv.notify_one();
    if (gpuThread.joinable()) gpuThread.join();
    gpuThreadStarted = false;
    for (auto& t : gpuTasks) {
      if (t.srcTex) t.srcTex->Release();
      if (t.dupHandle) CloseHandle(t.dupHandle);
    }
    gpuTasks.clear(); gpuInFlight = 0;
  }

  void releaseAll() {
    stopGpuThread();
    if (paintTsfn && p_release_tsfn) { p_release_tsfn(paintTsfn, napi_tsfn_abort); paintTsfn = nullptr; }
    if (chunkTsfn && p_release_tsfn) { p_release_tsfn(chunkTsfn, napi_tsfn_abort); chunkTsfn = nullptr; }
    closeNativeVideo();
    destroyNvenc();
    destroyNvof();
    auto rel = [](auto*& p) { if (p) { p->Release(); p = nullptr; } };
    for (int i = 0; i < STAGING_SLOTS; i++) { rel(staging[i].buf); rel(staging[i].query); staging[i].busy = false; }
    for (int i = 0; i < TEX_QUERY_SLOTS; i++) rel(texQueries[i]);
    pendingStaging.clear(); pendingTexQueries.clear();
    closeCoopHelper(true);
    closeCoopInput();
    rel(coopReadStg); rel(coopUploadStg);
    rel(yuvGpuUav); rel(yuvGpuBuf); rel(sumUav); rel(sumSrv); rel(sumTex); rel(cbPack); rel(cbAccum);
    for (int i = 0; i < 2; i++) {
      rel(atlasMkStg[i]); rel(atlasFbStg[i]);
      for (int j = 0; j < MARKER_RING; j++) { rel(mkRingStg[i][j]); rel(atlasRingStg[i][j]); }
    }
    auto closeEv = [](HANDLE& h) { if (h) { CloseHandle(h); h = nullptr; } };
    closeEv(nvFenceEvent); closeEv(texFenceEvent); closeEv(mkFenceEvent); closeEv(ofFenceEvent); closeEv(gpuWakeEvent);
    rel(nvFence); rel(texFence); rel(mkFence); rel(ofFence);
    rel(csAccum); rel(csPackYuvSum); rel(csPackYuvDirect); rel(csPackNv12Sum); rel(csPackNv12Direct);
    rel(csNvofPrepFlow); rel(csNvofDilateH); rel(csNvofDilateV); rel(csNvofBlurNv12); rel(csNvofBlurYuv);
    rel(csFlowDownsample); rel(csFlowMatchCoarse); rel(csFlowMatchRefine); rel(csFlowMedian3x3); rel(csFlowFinalizeL0); rel(csFlowCutDetect); rel(csFlowPrepConf); rel(csFlowBlurNv12);
    rel(csCompositeVideoNv12); rel(csCompositeVideoBgra); rel(csStillDigest);
    rel(linSamp);
    rel(mkStgBgra); rel(mkStgRgba); rel(fallbackStgBgra); rel(fallbackStgRgba);
    rel(mkCtx); rel(mkDev1); rel(mkDev);
    rel(ctx4); rel(ctx); rel(dev5); rel(dev1); rel(dev);
  }
  ~Engine() { releaseAll(); }
};

static std::unordered_map<int, std::unique_ptr<Engine>> gEngines;
static int gNextEngineId = 1;

static Engine* find_engine(napi_env env, napi_value arg) {
  int32_t id = 0;
  if (p_get_value_int32(env, arg, &id) != 0) return nullptr;
  auto it = gEngines.find(id);
  return it == gEngines.end() ? nullptr : it->second.get();
}

static int acquire_staging_slot(Engine* e) {
  for (int i = 0; i < STAGING_SLOTS; i++) if (!e->staging[i].busy) return i;
  return -1;
}

static int count_free_staging_slots(Engine* e) {
  int freeCnt = 0;
  for (int i = 0; i < STAGING_SLOTS; i++) if (!e->staging[i].busy) freeCnt++;
  return freeCnt;
}

static std::string format_renderer_label(const Engine* e) {
  std::string label = gGpu.getRendererName();
  if (e && e->nvofActive) label += (e->flowSource == FLOW_COMPUTE ? " + Compute Flow" : " + NVOF");
  if (e && e->nvencActive) {
    if (e->encBackend == 2) label += " + Direct AMF";
    else if (e->encBackend == 1) label += " + Media Foundation " + e->mfEncoderName;
    else label += " + Direct NVENC";
  }
  return label;
}

static napi_value js_hasNativeNvenc(napi_env env, napi_callback_info) {
  bool ok = gGpu.probeHardwareD3D11() && gGpu.isNvidiaOrUnknownAdapter() && gGpu.ensureNvencApi();
  napi_value out; p_get_boolean(env, ok, &out); return out;
}

static napi_value js_getGpuFingerprint(napi_env env, napi_callback_info) {
  std::string fp = SharedGpu::queryFastFingerprint();
  napi_value out = nullptr;
  p_create_string_utf8(env, fp.c_str(), fp.size(), &out);
  return out;
}

static napi_value js_getGpuCapabilities(napi_env env, napi_callback_info) {
  GpuCaps caps = gGpu.queryCapabilities();
  napi_value out; p_create_object(env, &out);
  set_prop_str(env, out, "gpuRenderer", caps.gpuRenderer.c_str());
  set_prop_bool(env, out, "nvencAvailable", caps.nvencAvailable);
  set_prop_int(env, out, "nvencEngines", caps.nvencEngines);
  set_prop_str(env, out, "nvencEnginesSource", caps.nvencEnginesSource.c_str());
  set_prop_int(env, out, "physicalGpus", caps.physicalGpus);
  set_prop_int(env, out, "vramMiB", caps.vramMiB);
  set_prop_int(env, out, "physicalCores", caps.physicalCores);
  set_prop_bool(env, out, "nvofAvailable", caps.nvofAvailable);
  set_prop_str(env, out, "nvofApiVersion", caps.nvofApiVersion.c_str());
  set_prop_bool(env, out, "computeFlowAvailable", caps.computeFlowAvailable);
  set_prop_str(env, out, "opticalFlowSource", caps.opticalFlowSource.c_str());
  set_prop_int(env, out, "adapterVendorId", (int)caps.adapterVendorId);
  set_prop_str(env, out, "mfEncoder", caps.mfEncoder.c_str());
  set_prop_bool(env, out, "amfAvailable", caps.amfAvailable);
  napi_value arr = nullptr;
  p_create_array_with_length(env, caps.gpus.size(), &arr);
  for (size_t i = 0; i < caps.gpus.size(); i++) {
    napi_value item = nullptr; p_create_object(env, &item);
    set_prop_str(env, item, "name", caps.gpus[i].name.c_str());
    set_prop_int(env, item, "nvencEngines", caps.gpus[i].nvencEngines);
    set_prop_int(env, item, "vramMiB", caps.gpus[i].vramMiB);
    p_set_element(env, arr, (uint32_t)i, item);
  }
  p_set_named_property(env, out, "gpus", arr);
  return out;
}

struct EngineInitParams {
  int32_t W = 0, H = 0, sub = 1, fps = 60, qp = 11, cols = 1, rows = 1, blurMode = 0, presetMode = 0;
  int32_t mfMode = 0; // 1 = encode through the Media Foundation hardware encoder (Intel/AMD)
  uint32_t seed = 1701;
  bool wantNvenc = false;
  double shutterD = 0.5;
};

static bool parse_init_params(napi_env env, napi_callback_info info, EngineInitParams& p, std::string& errOut) {
  size_t argc = 13; napi_value args[13];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) { errOut = "init requires (W, H, sub, ditherSeed, ...)"; return false; }
  p_get_value_int32(env, args[0], &p.W);
  p_get_value_int32(env, args[1], &p.H);
  p_get_value_int32(env, args[2], &p.sub);
  p_get_value_uint32(env, args[3], &p.seed);
  if (argc >= 5) p_get_value_bool(env, args[4], &p.wantNvenc);
  if (argc >= 6) p_get_value_int32(env, args[5], &p.fps);
  if (argc >= 7) p_get_value_int32(env, args[6], &p.qp);
  if (argc >= 8) p_get_value_int32(env, args[7], &p.cols);
  if (argc >= 9) p_get_value_int32(env, args[8], &p.rows);
  if (argc >= 10) p_get_value_int32(env, args[9], &p.blurMode);
  if (argc >= 11 && p_get_value_double) p_get_value_double(env, args[10], &p.shutterD);
  if (argc >= 12) p_get_value_int32(env, args[11], &p.presetMode);
  if (argc >= 13) p_get_value_int32(env, args[12], &p.mfMode);
  if (p.cols < 1) p.cols = 1;
  if (p.rows < 1) p.rows = 1;
  int32_t cells = p.cols * p.rows;
  if (p.W <= 0 || p.H <= 0 || (p.W & 1) || (p.H & 1)) { errOut = "Invalid even dimensions"; return false; }
  if (cells > 1 && p.blurMode == 0 && p.sub > 1 && (p.sub % cells) != 0) {
    errOut = "Invalid atlas grid"; return false;
  }
  return true;
}

static bool init_engine_core(const EngineInitParams& p, std::unique_ptr<Engine>& outEngine, bool& outWantAsyncGpu, std::string& errOut) {
  int32_t cells = p.cols * p.rows;
  auto e = std::make_unique<Engine>();
  e->W = p.W; e->H = p.H; e->sub = (p.blurMode == 1) ? 1 : std::max(1, p.sub);
  e->ditherSeed = p.seed;
  e->fps = std::max(1, p.fps); e->qp = std::max(0, std::min(51, p.qp));
  e->presetMode = std::max(0, std::min(2, p.presetMode));
  e->cols = p.cols; e->rows = p.rows; e->cells = cells;
  e->steps = (p.blurMode == 1 || e->sub == 1) ? 1 : (e->sub / cells);
  e->shutter = (float)std::max(0.0, std::min(1.0, p.shutterD));
  e->yuvBytes = p.W * p.H * 3 / 2;
  e->yuvBufBytes = (e->yuvBytes + 3) & ~3;
  e->totalWords = e->yuvBufBytes / 4;

  const bool wantMf = !p.wantNvenc && p.mfMode == 1;
  const bool wantAsyncGpu = (p.wantNvenc || wantMf) && resolve_async_gpu(p.blurMode == 1);
  outWantAsyncGpu = wantAsyncGpu;
  if (!e->initEngineDevice(wantAsyncGpu, errOut, wantMf)) return false;
  gGpu.populateAdapterInfoFromDevice(e->dev);

  D3D11_BUFFER_DESC cbd = {};
  cbd.Usage = D3D11_USAGE_DYNAMIC; cbd.BindFlags = D3D11_BIND_CONSTANT_BUFFER; cbd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
  cbd.ByteWidth = sizeof(AccumParams);
  if (FAILED(e->dev->CreateBuffer(&cbd, nullptr, &e->cbAccum))) { errOut = "cbAccum failed"; return false; }
  cbd.ByteWidth = sizeof(PackParams);
  if (FAILED(e->dev->CreateBuffer(&cbd, nullptr, &e->cbPack))) { errOut = "cbPack failed"; return false; }

  D3D11_MAPPED_SUBRESOURCE mapped;
  if (SUCCEEDED(e->ctx->Map(e->cbPack, 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
    PackParams pp = { e->W, e->H, e->sub, e->ditherSeed, e->yuvBytes, e->totalWords, 0, 0 };
    memcpy(mapped.pData, &pp, sizeof(pp));
    e->ctx->Unmap(e->cbPack, 0);
  }

  if (p.blurMode == 1) {
    std::string ofErr;
    if (!e->initNvof(ofErr)) { errOut = ofErr; return false; }
  }

  if (e->sub > 1 && !e->nvofActive) {
    D3D11_TEXTURE2D_DESC sd = {};
    sd.Width = (UINT)p.W; sd.Height = (UINT)p.H; sd.MipLevels = 1; sd.ArraySize = 1;
    sd.Format = DXGI_FORMAT_R16G16B16A16_UINT; sd.SampleDesc.Count = 1;
    sd.Usage = D3D11_USAGE_DEFAULT; sd.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS;
    if (FAILED(e->dev->CreateTexture2D(&sd, nullptr, &e->sumTex)) ||
        FAILED(e->dev->CreateShaderResourceView(e->sumTex, nullptr, &e->sumSrv)) ||
        FAILED(e->dev->CreateUnorderedAccessView(e->sumTex, nullptr, &e->sumUav))) {
      errOut = "sumTex creation failed"; return false;
    }
  }

  if (p.wantNvenc && gGpu.ensureNvencApi() && p.W >= 145 && p.H >= 49) {
    e->initNvencSession();
  }
  if (wantMf && !e->nvencActive && p.W >= 64 && p.H >= 64) {
    LUID initLuid = {}; UINT initVendor = 0;
    const bool haveAdapter = dxgi_adapter_of(e->dev, initLuid, initVendor);
    if (haveAdapter && is_amd_vendor(initVendor) && amf_allowed()) {
      if (!e->initAmfSession()) {
        errOut = "Direct AMF encoder could not start: init failed. Set SEEK2MP4_AMF=0 to use Media Foundation or SEEK2MP4_MF=0 to encode through ffmpeg.";
        return false;
      }
    } else {
      e->initMfSession();
    }
  }

  if (!e->nvencActive) {
    D3D11_BUFFER_DESC ybd = {};
    ybd.ByteWidth = (UINT)e->yuvBufBytes; ybd.Usage = D3D11_USAGE_DEFAULT;
    ybd.BindFlags = D3D11_BIND_UNORDERED_ACCESS; ybd.MiscFlags = D3D11_RESOURCE_MISC_BUFFER_ALLOW_RAW_VIEWS;
    if (FAILED(e->dev->CreateBuffer(&ybd, nullptr, &e->yuvGpuBuf))) { errOut = "yuvGpuBuf failed"; return false; }
    D3D11_UNORDERED_ACCESS_VIEW_DESC uavd = {};
    uavd.Format = DXGI_FORMAT_R32_TYPELESS; uavd.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
    uavd.Buffer.NumElements = (UINT)e->totalWords; uavd.Buffer.Flags = D3D11_BUFFER_UAV_FLAG_RAW;
    if (FAILED(e->dev->CreateUnorderedAccessView(e->yuvGpuBuf, &uavd, &e->yuvGpuUav))) { errOut = "yuvGpuUav failed"; return false; }
    D3D11_BUFFER_DESC stgd = {};
    stgd.ByteWidth = (UINT)e->yuvBufBytes; stgd.Usage = D3D11_USAGE_STAGING; stgd.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    D3D11_QUERY_DESC qd = {}; qd.Query = D3D11_QUERY_EVENT;
    for (int i = 0; i < STAGING_SLOTS; i++) {
      if (FAILED(e->dev->CreateBuffer(&stgd, nullptr, &e->staging[i].buf)) ||
          FAILED(e->dev->CreateQuery(&qd, &e->staging[i].query))) { errOut = "staging ring failed"; return false; }
    }
  }

  D3D11_QUERY_DESC tqd = {}; tqd.Query = D3D11_QUERY_EVENT;
  for (int i = 0; i < TEX_QUERY_SLOTS; i++) {
    if (FAILED(e->dev->CreateQuery(&tqd, &e->texQueries[i]))) { errOut = "texQuery failed"; return false; }
  }

  if (cells > 1) {
    auto makeAtlasStg = [&](ID3D11Device* d, DXGI_FORMAT fmt) -> ID3D11Texture2D* {
      D3D11_TEXTURE2D_DESC td = {};
      td.Width = (UINT)MK; td.Height = (UINT)cells; td.MipLevels = 1; td.ArraySize = 1;
      td.Format = fmt; td.SampleDesc.Count = 1;
      td.Usage = D3D11_USAGE_STAGING; td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      ID3D11Texture2D* t = nullptr; d->CreateTexture2D(&td, nullptr, &t); return t;
    };
    e->atlasFbStg[0] = makeAtlasStg(e->dev, DXGI_FORMAT_B8G8R8A8_UNORM);
    e->atlasFbStg[1] = makeAtlasStg(e->dev, DXGI_FORMAT_R8G8B8A8_UNORM);
    for (int i = 0; i < MARKER_RING; i++) {
      e->atlasRingStg[0][i] = makeAtlasStg(e->dev, DXGI_FORMAT_B8G8R8A8_UNORM);
      e->atlasRingStg[1][i] = makeAtlasStg(e->dev, DXGI_FORMAT_R8G8B8A8_UNORM);
    }
    if (e->mkDev) {
      e->atlasMkStg[0] = makeAtlasStg(e->mkDev, DXGI_FORMAT_B8G8R8A8_UNORM);
      e->atlasMkStg[1] = makeAtlasStg(e->mkDev, DXGI_FORMAT_R8G8B8A8_UNORM);
    }
  }

  outEngine = std::move(e);
  return true;
}

static napi_value register_engine_js(napi_env env, std::unique_ptr<Engine> e, bool wantAsyncGpu) {
  if (e->nvencActive && wantAsyncGpu && ((e->ctx4 && e->mkFence && e->mkFenceEvent && e->gpuWakeEvent) || (e->mkDev1 && e->mkCtx && e->mkStgBgra && e->mkStgRgba))) {
    e->asyncGpu = true;
    e->startGpuThread();
  }
  int id = gNextEngineId++;
  int yBytes = e->yuvBytes;
  bool nvActive = e->nvencActive;
  bool ofActive = e->nvofActive;
  std::string flowSrcOut = ofActive ? (e->flowSource == FLOW_COMPUTE ? "compute" : "nvof") : "";
  int encBackendOut = e->encBackend;
  std::string encNameOut = e->encBackend == 2 ? std::string("AMF")
                         : e->encBackend == 1 ? e->mfEncoderName
                         : (nvActive ? std::string("NVENC") : std::string());
  std::string label = format_renderer_label(e.get());
  gEngines[id] = std::move(e);
  napi_value out; p_create_object(env, &out);
  set_prop_bool(env, out, "ok", true); set_prop_int(env, out, "id", id);
  set_prop_str(env, out, "gpuRenderer", label.c_str()); set_prop_int(env, out, "yuvBytes", yBytes);
  set_prop_bool(env, out, "nvencActive", nvActive); set_prop_bool(env, out, "nvofActive", ofActive);
  set_prop_str(env, out, "flowSource", flowSrcOut.c_str());
  set_prop_str(env, out, "directEncoder", nvActive ? (encBackendOut == 2 ? "amf" : (encBackendOut == 1 ? "mf" : "nvenc")) : "");
  set_prop_str(env, out, "encoderName", encNameOut.c_str());
  return out;
}

static napi_value js_init(napi_env env, napi_callback_info info) {
  EngineInitParams p;
  std::string err;
  if (!parse_init_params(env, info, p, err)) { p_throw_error(env, nullptr, err.c_str()); return nullptr; }
  std::unique_ptr<Engine> e;
  bool wantAsyncGpu = false;
  if (!init_engine_core(p, e, wantAsyncGpu, err)) { p_throw_error(env, nullptr, err.c_str()); return nullptr; }
  return register_engine_js(env, std::move(e), wantAsyncGpu);
}

struct AsyncInitJob {
  EngineInitParams params;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
  std::unique_ptr<Engine> engine;
  bool wantAsyncGpu = false;
  bool ok = false;
  std::string err;
};

static void async_init_execute(napi_env, void* data) {
  auto* job = static_cast<AsyncInitJob*>(data);
  job->ok = init_engine_core(job->params, job->engine, job->wantAsyncGpu, job->err);
}

static void async_init_complete(napi_env env, napi_status status, void* data) {
  std::unique_ptr<AsyncInitJob> job(static_cast<AsyncInitJob*>(data));
  if (job->work && p_delete_async_work) p_delete_async_work(env, job->work);
  if (status != 0 || !job->ok || !job->engine) {
    const std::string msg = !job->err.empty() ? job->err : "async init failed";
    napi_value msgVal = nullptr, errVal = nullptr;
    p_create_string_utf8(env, msg.c_str(), msg.size(), &msgVal);
    p_create_error(env, nullptr, msgVal, &errVal);
    p_reject_deferred(env, job->deferred, errVal);
    return;
  }
  napi_value out = register_engine_js(env, std::move(job->engine), job->wantAsyncGpu);
  p_resolve_deferred(env, job->deferred, out);
}

static napi_value js_initAsync(napi_env env, napi_callback_info info) {
  if (!p_create_promise || !p_resolve_deferred || !p_reject_deferred || !p_create_error ||
      !p_create_async_work || !p_delete_async_work || !p_queue_async_work) {
    p_throw_error(env, nullptr, "N-API async work unavailable");
    return nullptr;
  }
  EngineInitParams p;
  std::string err;
  if (!parse_init_params(env, info, p, err)) { p_throw_error(env, nullptr, err.c_str()); return nullptr; }

  auto* job = new AsyncInitJob();
  job->params = p;
  napi_value promise = nullptr;
  if (p_create_promise(env, &job->deferred, &promise) != 0) {
    delete job;
    p_throw_error(env, nullptr, "napi_create_promise failed");
    return nullptr;
  }
  napi_value resourceName = nullptr;
  p_create_string_utf8(env, "seek2mp4_gpu_init", NAPI_AUTO_LENGTH, &resourceName);
  if (p_create_async_work(env, nullptr, resourceName, async_init_execute, async_init_complete, job, &job->work) != 0 ||
      p_queue_async_work(env, job->work) != 0) {
    if (job->work) p_delete_async_work(env, job->work);
    delete job;
    p_throw_error(env, nullptr, "napi_queue_async_work failed");
    return nullptr;
  }
  return promise;
}

static napi_value js_beginSegment(napi_env env, napi_callback_info info) {
  size_t argc = 9; napi_value args[9];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_create_object(env, &out);
  Engine* e = argc >= 3 ? find_engine(env, args[0]) : nullptr;
  if (!e) { set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "invalid engine id"); return out; }

  int32_t frames = 0, initEpoch = 0, outMode = 0;
  p_get_value_int32(env, args[1], &frames);
  p_get_value_int32(env, args[2], &initEpoch);
  std::string h264Path = argc >= 4 ? get_utf8_arg(env, args[3]) : "";
  if (argc >= 5) p_get_value_int32(env, args[4], &outMode);
  std::string directTarget = argc >= 6 ? get_utf8_arg(env, args[5]) : "";
  double directOffsetD = -1.0;
  if (argc >= 7) p_get_value_double(env, args[6], &directOffsetD);
  int32_t chunkFrames = 0, segIndexArg = 0;
  if (argc >= 8) p_get_value_int32(env, args[7], &chunkFrames);
  if (argc >= 9) p_get_value_int32(env, args[8], &segIndexArg);

  e->segGen.fetch_add(1, std::memory_order_acq_rel);
  if (e->gpuThreadStarted) e->drainGpuThread();
  e->gpuFatal.store(false, std::memory_order_release);
  e->gpuErr.clear();
  e->readyTexReleases.store(0, std::memory_order_release);

  e->pendingTexQueries.clear(); e->texQueryNext = 0;
  e->pendingStaging.clear();
  for (int i = 0; i < STAGING_SLOTS; i++) e->staging[i].busy = false;
  e->totalFrames = frames; e->maxRewinds = std::max(200, frames * 4);
  e->framesEncoded = 0; e->framesAccepted = 0; e->nextExpected = 1;
  e->subInFrame = 0; e->acceptedSubInFrame = 0; e->epoch = initEpoch & 0xf;
  e->accumMask = 0; e->rejectedStale = 0; e->rewinds = 0; e->markerDisagreements = 0;
  e->accumMs = 0.0; e->readMs = 0.0; e->nvEncodeMs = 0.0;
  e->nvBytesWritten = 0; e->nvFrameIdx = 0;
  e->nvofHasPrev = false; e->acceptedNvofHasPrev = false; e->nvofPrevSlot = 0;

  if (e->nvofActive) {
    e->drainPendingNvofSync();
    e->nvofSegCount++;
  }

  if (e->nvencActive) {
    e->closeCoopHelper(true);
    e->closeCoopInput();
    if (outMode == 4) {
      if (directTarget.empty() || frames <= 0) {
        set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "coop helper mode missing shmName or frames"); return out;
      }
      std::string stgErr;
      if (!e->ensureCoopReadStg(stgErr)) {
        set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", stgErr.c_str()); return out;
      }
      const size_t frameBytes = (size_t)e->W * (size_t)e->H * 3u / 2u;
      const size_t totalBytes = Engine::COOP_HDR_BYTES + (size_t)frames * frameBytes;
      std::wstring wName = utf8_to_wide(directTarget);
      HANDLE hMap = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE,
                                       (DWORD)((uint64_t)totalBytes >> 32), (DWORD)((uint64_t)totalBytes & 0xFFFFFFFFull), wName.c_str());
      if (!hMap) {
        set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "CreateFileMappingW failed for coop helper SHM"); return out;
      }
      uint8_t* view = static_cast<uint8_t*>(MapViewOfFile(hMap, FILE_MAP_WRITE, 0, 0, totalBytes));
      if (!view) {
        CloseHandle(hMap);
        set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "MapViewOfFile failed for coop helper SHM"); return out;
      }
      memset(view, 0, Engine::COOP_HDR_BYTES);
      auto* hdr = reinterpret_cast<Engine::CoopShmHeader*>(view);
      hdr->framesReady = 0;
      hdr->totalFrames = frames;
      hdr->aborted = 0;
      hdr->width = (uint32_t)e->W;
      hdr->height = (uint32_t)e->H;
      hdr->frameBytes = (uint32_t)frameBytes;
      e->coopShmHandle = hMap;
      e->coopShmView = view;
      e->coopShmBytes = totalBytes;
      e->coopShmName = directTarget;
      e->coopFrameIdx = 0;
      e->coopHelperActive = true;
      e->nvOutMode = 4;
      set_prop_bool(env, out, "ok", true); set_prop_bool(env, out, "nvencActive", e->nvencActive); set_prop_bool(env, out, "nvofActive", e->nvofActive);
      return out;
    }
    std::string drainErr;
    // Media Foundation: the previous segment was drained by finishNvencSegment, so the reset only has to
    // run before this segment's frames, which the encoder thread's FIFO guarantees. Not waiting for it lets
    // the first segment's MFT activation (~190 ms on an HD 630) overlap the warm-up and first frames. It is
    // queued after the error is cleared so a failed reset still fails this segment's frames.
    const bool queueMfReset = (e->encBackend == 1 || e->encBackend == 2) && e->nvThreadStarted;
    if (!queueMfReset) e->flushNvencAsync(false, drainErr);
    { std::lock_guard<std::mutex> lk(e->nvMtx); e->nvThreadErr.clear(); e->nvBytesWritten = 0; e->nvEncodeMs = 0.0; e->readMs = 0.0; }
    if (queueMfReset) e->pushEncoderTask({ 3, -1, 1, 0.0 });
    e->closeOutFile();
    if (outMode != 1) e->closeDirectFile();
    if (e->nvSegCount > 0 && e->encBackend == 0) {
      NV_ENC_RECONFIGURE_PARAMS rcp = {};
      rcp.version = NVENCAPI_STRUCT_VERSION(1) | (1u << 31);
      rcp.reInitEncodeParams = e->nvInit; rcp.resetEncoder = 1; rcp.forceIDR = 1;
      NVENCSTATUS rSt;
      { std::lock_guard<std::mutex> dlk(e->devMtx); rSt = gGpu.nvFn.nvEncReconfigureEncoder(e->nvEnc, &rcp); }
      if (rSt != NV_ENC_SUCCESS) {
        e->destroyNvenc();
        if (!e->initNvencSession()) {
          set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "NVENC session reset failed"); return out;
        }
      }
    }
    e->nvSps.clear(); e->nvPps.clear();
    e->nvMemBuf.clear(); e->nvDirectBuf.clear();
    e->nvSampleSizes.clear(); e->nvSyncSamples.clear();
    e->nvSampleSizes.reserve((size_t)std::max(1, frames));
    e->nvSyncSamples.reserve(8);
    e->nvOutMode = outMode;
    e->nvShmName.clear();

    if (outMode == 1) {
      e->nvInMemory = false;
      if (directTarget.empty()) {
        set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "direct-file mode missing target path"); return out;
      }
      if (e->directHandle == INVALID_HANDLE_VALUE || e->directPathOpen != directTarget) {
        e->closeDirectFile();
        std::wstring wp = utf8_to_wide(directTarget);
        e->directHandle = CreateFileW(wp.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                      nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
        if (e->directHandle == INVALID_HANDLE_VALUE) {
          set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "failed to open direct streaming MP4 output"); return out;
        }
        e->directPathOpen = directTarget;
        int64_t seekOff = directOffsetD >= 0.0 ? (int64_t)directOffsetD : 0;
        LARGE_INTEGER li; li.QuadPart = seekOff;
        if (!SetFilePointerEx(e->directHandle, li, nullptr, FILE_BEGIN)) {
          e->closeDirectFile();
          set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "SetFilePointerEx failed on direct streaming MP4"); return out;
        }
        e->directPos = (uint64_t)seekOff;
      } else if (directOffsetD >= 0.0 && (uint64_t)directOffsetD != e->directPos) {
        LARGE_INTEGER li; li.QuadPart = (int64_t)directOffsetD;
        if (!SetFilePointerEx(e->directHandle, li, nullptr, FILE_BEGIN)) {
          e->closeDirectFile();
          set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "SetFilePointerEx seek failed"); return out;
        }
        e->directPos = (uint64_t)directOffsetD;
      }
    } else if (outMode == 2) {
      e->nvInMemory = false;
      e->nvShmName = directTarget;
      e->openSegmentShm(directTarget, frames);
      if (!e->shmDirectActive) e->nvMemBuf.reserve((size_t)std::max(1, frames) * 8192u);
    } else if (outMode == 3) {
      e->nvInMemory = false;
      e->nvShmName = directTarget;
      e->nvChunkFrames = std::max(1, (int)chunkFrames);
      e->nvChunkSegIndex = (int)segIndexArg;
      e->nvChunkCounter = 0;
      e->nvChunkBuf.clear(); e->nvChunkSizes.clear(); e->nvChunkSyncs.clear();
      e->nvChunkShmStart = 0;
      // Core v4.2: one SEC_RESERVE SHM per segment; chunks are announced as (offset, bytes) slices instead of
      // one CreateFileMappingW + memcpy per chunk. SEEK2MP4_CMAF_SEGMENT_SHM=0 restores per-chunk SHM.
      char csEnv[8] = {}; DWORD csN = GetEnvironmentVariableA("SEEK2MP4_CMAF_SEGMENT_SHM", csEnv, sizeof(csEnv));
      if (!(csN > 0 && csEnv[0] == '0')) e->openSegmentShm(directTarget, frames);
      else e->abortSegmentShm();
      if (!e->shmDirectActive) e->nvChunkBuf.reserve((size_t)e->nvChunkFrames * 32768u);
    } else if (h264Path.empty()) {
      e->nvInMemory = true;
      e->nvMemBuf.reserve((size_t)std::max(1, frames) * 8192u);
    } else {
      e->nvInMemory = false;
      e->outFp = fopen_utf8(h264Path, L"wb");
      if (!e->outFp) { set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "failed to open segment .h264 output file"); return out; }
      if (!e->outFileBuf.empty()) setvbuf(e->outFp, e->outFileBuf.data(), _IOFBF, e->outFileBuf.size());
    }
    e->nvSegCount++;
    e->stillReset();
  }
  set_prop_bool(env, out, "ok", true); set_prop_bool(env, out, "nvencActive", e->nvencActive); set_prop_bool(env, out, "nvofActive", e->nvofActive);
  return out;
}

static napi_value js_processTexture(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value res; p_create_object(env, &res);
  Engine* e = argc >= 2 ? find_engine(env, args[0]) : nullptr;
  if (!e) { set_prop_str(env, res, "status", "ignore"); return res; }
  if (e->gpuFatal.load(std::memory_order_acquire)) {
    std::string err;
    { std::lock_guard<std::mutex> lk(e->gpuMtx); err = e->gpuErr; }
    set_prop_str(env, res, "status", "fatal"); set_prop_str(env, res, "error", err.c_str()); return res;
  }
  const int curFrames = e->asyncGpu ? e->framesAccepted : e->framesEncoded;
  if (curFrames >= e->totalFrames) { set_prop_str(env, res, "status", "ignore"); return res; }

  void* hData = nullptr; size_t hLen = 0;
  if (p_get_buffer_info(env, args[1], &hData, &hLen) != 0 || hLen < sizeof(HANDLE)) {
    set_prop_str(env, res, "status", "fatal"); set_prop_str(env, res, "error", "invalid ntHandle buffer"); return res;
  }
  HANDLE ntHandle = *(HANDLE*)hData;

  const bool atlas = e->cells > 1;
  const int texW = e->W * e->cols, texH = (e->H + 1) * e->rows;
  int raw = -1; bool isBgra = true; ID3D11Texture2D* srcTex = nullptr;
  if (e->mkDev1 && e->mkCtx && e->mkStgBgra && e->mkStgRgba && (!atlas || (e->atlasMkStg[0] && e->atlasMkStg[1]))) {
    ID3D11Texture2D* mkTex = nullptr;
    if (SUCCEEDED(e->mkDev1->OpenSharedResource1(ntHandle, __uuidof(ID3D11Texture2D), (void**)&mkTex)) && mkTex) {
      D3D11_TEXTURE2D_DESC desc; mkTex->GetDesc(&desc);
      if ((int)desc.Width != texW || (int)desc.Height != texH) { mkTex->Release(); e->rejectedStale++; set_prop_str(env, res, "status", "stale"); return res; }
      isBgra = (desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM || desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB);
      if (atlas) {
        raw = read_atlas_markers(e->mkCtx, e->atlasMkStg[isBgra ? 0 : 1], mkTex, e->W, e->H, e->cols, e->cells, isBgra, e->markerDisagreements);
      } else {
        ID3D11Texture2D* stg = isBgra ? e->mkStgBgra : e->mkStgRgba;
        D3D11_BOX box = { 0, (UINT)e->H, 0, (UINT)MK, (UINT)(e->H + 1), 1 };
        e->mkCtx->CopySubresourceRegion(stg, 0, 0, 0, 0, mkTex, 0, &box);
        D3D11_MAPPED_SUBRESOURCE mapped;
        if (SUCCEEDED(e->mkCtx->Map(stg, 0, D3D11_MAP_READ, 0, &mapped))) {
          raw = decode_marker_px((const uint8_t*)mapped.pData, isBgra, e->markerDisagreements);
          e->mkCtx->Unmap(stg, 0);
        }
      }
      mkTex->Release();
    }
  }
  if (raw < 0 && !e->asyncGpu) {
    HRESULT hr = e->dev1->OpenSharedResource1(ntHandle, __uuidof(ID3D11Texture2D), (void**)&srcTex);
    if (FAILED(hr) || !srcTex) hr = e->dev->OpenSharedResource(ntHandle, __uuidof(ID3D11Texture2D), (void**)&srcTex);
    if (FAILED(hr) || !srcTex) { e->rejectedStale++; set_prop_str(env, res, "status", "stale"); return res; }
    D3D11_TEXTURE2D_DESC desc; srcTex->GetDesc(&desc);
    if ((int)desc.Width != texW || (int)desc.Height != texH) { srcTex->Release(); e->rejectedStale++; set_prop_str(env, res, "status", "stale"); return res; }
    isBgra = (desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM || desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB);
    if (atlas) {
      ID3D11Texture2D* stg = e->atlasFbStg[isBgra ? 0 : 1];
      if (stg) raw = read_atlas_markers(e->ctx, stg, srcTex, e->W, e->H, e->cols, e->cells, isBgra, e->markerDisagreements);
    } else {
      ID3D11Texture2D* stg = isBgra ? e->fallbackStgBgra : e->fallbackStgRgba;
      D3D11_BOX box = { 0, (UINT)e->H, 0, (UINT)MK, (UINT)(e->H + 1), 1 };
      e->ctx->CopySubresourceRegion(stg, 0, 0, 0, 0, srcTex, 0, &box);
      D3D11_MAPPED_SUBRESOURCE mapped;
      if (SUCCEEDED(e->ctx->Map(stg, 0, D3D11_MAP_READ, 0, &mapped))) {
        raw = decode_marker_px((const uint8_t*)mapped.pData, isBgra, e->markerDisagreements);
        e->ctx->Unmap(stg, 0);
      }
    }
  }

  if (raw < 0) { if (srcTex) srcTex->Release(); e->rejectedStale++; set_prop_str(env, res, "status", "stale"); return res; }
  int ep = (raw >> 20) & 0xf, id = raw & 0xfffff;
  if (id == 0 || ep != e->epoch || id < e->nextExpected) {
    if (srcTex) srcTex->Release(); e->rejectedStale++; set_prop_str(env, res, "status", "stale"); return res;
  }
  if (id > e->nextExpected) {
    if (srcTex) srcTex->Release();
    if (e->asyncGpu) e->drainGpuThread();
    e->rewinds++;
    if (e->rewinds > e->maxRewinds) { set_prop_str(env, res, "status", "fatal"); set_prop_str(env, res, "error", "seek2mp4 rewind limit exceeded"); return res; }
    e->epoch = (e->epoch + 1) & 0xf;
    if (e->sub == 1 && e->cells > 1) {
      // Temporal Frame Atlas: paint nextExpected was never applied; preserve prev state.
    } else {
      e->nextExpected = e->framesEncoded * e->steps + 1;
      e->subInFrame = 0; e->acceptedSubInFrame = 0; e->accumMask = 0;
      e->nvofHasPrev = false; e->acceptedNvofHasPrev = false; e->nvofPrevSlot = 0;
      e->framesAccepted = e->framesEncoded;
    }
    e->drainPendingNvofSync();
    set_prop_str(env, res, "status", "rewind"); set_prop_int(env, res, "rewindId", e->nextExpected); set_prop_int(env, res, "epoch", e->epoch); return res;
  }

  if (!srcTex) {
    HRESULT hr = e->dev1->OpenSharedResource1(ntHandle, __uuidof(ID3D11Texture2D), (void**)&srcTex);
    if (FAILED(hr) || !srcTex) hr = e->dev->OpenSharedResource(ntHandle, __uuidof(ID3D11Texture2D), (void**)&srcTex);
    if (FAILED(hr) || !srcTex) { e->rejectedStale++; set_prop_str(env, res, "status", "stale"); return res; }
  }

  if (e->asyncGpu) {
    {
      std::unique_lock<std::mutex> lk(e->gpuMtx);
      e->gpuSlotCv.wait(lk, [&]() { return e->gpuInFlight < MAX_GPU_QUEUE || e->gpuFatal.load(std::memory_order_acquire); });
      if (e->gpuFatal.load(std::memory_order_acquire)) {
        std::string err = e->gpuErr;
        lk.unlock();
        srcTex->Release();
        set_prop_str(env, res, "status", "fatal"); set_prop_str(env, res, "error", err.c_str()); return res;
      }
      e->gpuTasks.push_back({ 0, srcTex, isBgra, nullptr, 0, 0 });
      e->gpuInFlight++;
      if (e->gpuWakeEvent) SetEvent(e->gpuWakeEvent);
    }
    e->gpuCv.notify_one();

    bool emittedFrame = false;
    if (e->nvofActive) {
      int avail = e->cells;
      if (!e->acceptedNvofHasPrev) { e->acceptedNvofHasPrev = true; avail = std::max(0, e->cells - 1); }
      int emit = std::min(avail, e->totalFrames - e->framesAccepted);
      e->framesAccepted += emit;
      emittedFrame = emit > 0;
    } else if (e->sub == 1) {
      int emit = std::min(e->cells, e->totalFrames - e->framesAccepted);
      e->framesAccepted += emit;
      emittedFrame = emit > 0;
    } else {
      e->acceptedSubInFrame++;
      if (e->acceptedSubInFrame == e->steps) {
        e->acceptedSubInFrame = 0;
        e->framesAccepted++;
        emittedFrame = true;
      }
    }
    e->nextExpected++;
    set_prop_str(env, res, "status", "ok"); set_prop_int(env, res, "id", id);
    set_prop_int(env, res, "epoch", e->epoch); set_prop_bool(env, res, "emitted", emittedFrame);
    set_prop_bool(env, res, "done", e->framesAccepted >= e->totalFrames);
    set_prop_int(env, res, "frames", e->framesAccepted);
    set_prop_int(env, res, "pendingYuv", 0); set_prop_bool(env, res, "holdTex", true);
    return res;
  }

  if (e->nvencActive) {
    int before = e->framesEncoded;
    std::string err;
    bool ok = e->processNvencTextureOnDevice(srcTex, isBgra, err, 0, id - 1);
    srcTex->Release();
    if (!ok) { set_prop_str(env, res, "status", "fatal"); set_prop_str(env, res, "error", err.c_str()); return res; }
    e->nextExpected++;
    set_prop_str(env, res, "status", "ok"); set_prop_int(env, res, "id", id);
    set_prop_int(env, res, "epoch", e->epoch); set_prop_bool(env, res, "emitted", e->framesEncoded > before);
    set_prop_bool(env, res, "done", e->framesEncoded >= e->totalFrames);
    set_prop_int(env, res, "frames", e->framesEncoded);
    set_prop_int(env, res, "pendingYuv", 0); set_prop_bool(env, res, "holdTex", true);
    return res;
  }

  bool emittedFrame = false;
  ID3D11ShaderResourceView* nullSrvs[4] = { nullptr, nullptr, nullptr, nullptr };
  ID3D11UnorderedAccessView* nullUav2[2] = { nullptr, nullptr };
  ID3D11SamplerState* nullSamp = nullptr;
  auto recordTexQuery = [&]() {
    int tq = e->texQueryNext;
    e->texQueryNext = (e->texQueryNext + 1) % TEX_QUERY_SLOTS;
    e->ctx->End(e->texQueries[tq]);
    e->pendingTexQueries.push_back({ tq, 0 });
  };

  if (e->nvofActive) {
    if (!isBgra) { srcTex->Release(); set_prop_str(env, res, "status", "fatal"); set_prop_str(env, res, "error", "NVOF requires BGRA8 shared texture"); return res; }
    const int needEmit = std::min(e->cells - (e->nvofHasPrev ? 0 : 1), e->totalFrames - e->framesEncoded);
    if (needEmit > 0 && count_free_staging_slots(e) < needEmit) { srcTex->Release(); set_prop_str(env, res, "status", "need_drain"); return res; }
    const UINT fgx = (UINT)((e->flowW + 15) / 16), fgy = (UINT)((e->flowH + 15) / 16);
    for (int k = 0; k < e->cells && e->framesEncoded < e->totalFrames; k++) {
      UINT ox = (UINT)((k % e->cols) * e->W), oy = (UINT)((k / e->cols) * (e->H + 1));
      D3D11_BOX copyBox = { ox, oy, 0, ox + (UINT)e->W, oy + (UINT)e->H, 1 };
      if (!e->nvofHasPrev) {
        e->ctx->CopySubresourceRegion(e->ofFrameTex[0], 0, 0, 0, 0, srcTex, 0, &copyBox);
        if (e->flowSource == FLOW_COMPUTE) {
          e->csPyrPrevIdx = 0;
          e->buildCsFlowPyramid(0, e->ofFrameSrv[0]);
        } else {
          e->ctx->End(e->ofDoneQuery); e->ctx->Flush();
          { BOOL done = FALSE; while (e->ctx->GetData(e->ofDoneQuery, &done, sizeof(done), 0) == S_FALSE) SwitchToThread(); }
        }
        e->nvofHasPrev = true; e->nvofPrevSlot = 0; continue;
      }
      if (e->ofDonePending && e->ofDoneQuery) {
        BOOL done = FALSE; e->ctx->Flush(); while (e->ctx->GetData(e->ofDoneQuery, &done, sizeof(done), 0) == S_FALSE) SwitchToThread();
        e->ofDonePending = false;
      }
      int prevSlot = e->nvofPrevSlot; int curSlot = 1 - prevSlot;
      double tOf = now_ms();
      e->ctx->CopySubresourceRegion(e->ofFrameTex[curSlot], 0, 0, 0, 0, srcTex, 0, &copyBox);
      if (e->flowSource != FLOW_COMPUTE) {
        e->ctx->End(e->ofDoneQuery); e->ctx->Flush();
        { BOOL done = FALSE; while (e->ctx->GetData(e->ofDoneQuery, &done, sizeof(done), 0) == S_FALSE) SwitchToThread(); }
      }
      std::string flowErr;
      if (!e->kickNvofExecute(prevSlot, curSlot, 0, flowErr)) {
        srcTex->Release(); set_prop_str(env, res, "status", "fatal"); set_prop_str(env, res, "error", flowErr.c_str()); return res;
      }
      e->syncNvofFlowOutput(0);
      ID3D11ShaderResourceView* prepSrvs[3] = { e->ofFrameSrv[prevSlot], e->ofFrameSrv[curSlot], e->ofFlowSrv[0] };
      e->ctx->CSSetShader(e->csNvofPrepFlow, nullptr, 0); e->ctx->CSSetConstantBuffers(0, 1, &e->cbNvof); e->ctx->CSSetSamplers(0, 1, &e->linSamp);
      e->ctx->CSSetShaderResources(0, 3, prepSrvs); e->ctx->CSSetUnorderedAccessViews(0, 1, &e->ofCleanFlowUav, nullptr); e->ctx->Dispatch(fgx, fgy, 1);
      e->ctx->CSSetShaderResources(0, 3, nullSrvs); e->ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
      e->ctx->CSSetShader(e->csNvofDilateH, nullptr, 0); e->ctx->CSSetConstantBuffers(0, 1, &e->cbNvof);
      e->ctx->CSSetShaderResources(0, 1, &e->ofCleanFlowSrv); e->ctx->CSSetUnorderedAccessViews(0, 1, &e->ofDilateTempUav, nullptr); e->ctx->Dispatch(fgx, fgy, 1);
      e->ctx->CSSetShaderResources(0, 1, nullSrvs); e->ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
      e->ctx->CSSetShader(e->csNvofDilateV, nullptr, 0); e->ctx->CSSetConstantBuffers(0, 1, &e->cbNvof);
      e->ctx->CSSetShaderResources(0, 1, &e->ofDilateTempSrv); e->ctx->CSSetUnorderedAccessViews(0, 1, &e->ofDilateFlowUav, nullptr); e->ctx->Dispatch(fgx, fgy, 1);
      e->ctx->CSSetShaderResources(0, 1, nullSrvs); e->ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
      e->accumMs += now_ms() - tOf;
      ID3D11ShaderResourceView* blurSrvs[4] = { e->ofFrameSrv[prevSlot], e->ofFrameSrv[curSlot], e->ofCleanFlowSrv, e->ofDilateFlowSrv };
      int slotIdx = acquire_staging_slot(e); double tPack = now_ms();
      e->ctx->CSSetShader(e->csNvofBlurYuv, nullptr, 0); e->ctx->CSSetConstantBuffers(0, 1, &e->cbNvof); e->ctx->CSSetSamplers(0, 1, &e->linSamp);
      e->ctx->CSSetShaderResources(0, 4, blurSrvs); e->ctx->CSSetUnorderedAccessViews(0, 1, &e->yuvGpuUav, nullptr);
      e->ctx->Dispatch((UINT)((e->totalWords + 255) / 256), 1, 1);
      e->ctx->CSSetShaderResources(0, 4, nullSrvs); e->ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr); e->ctx->CSSetSamplers(0, 1, &nullSamp);
      e->ctx->End(e->ofDoneQuery); e->ofDonePending = true;
      e->ctx->CopyResource(e->staging[slotIdx].buf, e->yuvGpuBuf); e->ctx->End(e->staging[slotIdx].query); e->ctx->Flush();
      e->staging[slotIdx].busy = true; e->staging[slotIdx].queuedAt = tPack; e->pendingStaging.push_back(slotIdx);
      e->nvofPrevSlot = curSlot; e->framesEncoded++; emittedFrame = true;
    }
    recordTexQuery(); e->ctx->Flush(); srcTex->Release(); e->nextExpected++;
    set_prop_str(env, res, "status", "ok"); set_prop_int(env, res, "id", id); set_prop_int(env, res, "epoch", e->epoch);
    set_prop_bool(env, res, "emitted", emittedFrame); set_prop_bool(env, res, "done", e->framesEncoded >= e->totalFrames);
    set_prop_int(env, res, "frames", e->framesEncoded); set_prop_int(env, res, "pendingYuv", (int)e->pendingStaging.size()); set_prop_bool(env, res, "holdTex", true);
    return res;
  }

  ID3D11ShaderResourceView* srcSrv = nullptr;
  D3D11_SHADER_RESOURCE_VIEW_DESC srvd = {};
  srvd.Format = isBgra ? DXGI_FORMAT_B8G8R8A8_UNORM : DXGI_FORMAT_R8G8B8A8_UNORM;
  srvd.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D; srvd.Texture2D.MipLevels = 1;
  if (FAILED(e->dev->CreateShaderResourceView(srcTex, &srvd, &srcSrv))) { srcTex->Release(); set_prop_str(env, res, "status", "fatal"); set_prop_str(env, res, "error", "CreateShaderResourceView failed"); return res; }

  if (e->sub == 1) {
    const int emitCnt = std::min(e->cells, e->totalFrames - e->framesEncoded);
    if (count_free_staging_slots(e) < emitCnt) { srcSrv->Release(); srcTex->Release(); set_prop_str(env, res, "status", "need_drain"); return res; }
    for (int k = 0; k < emitCnt; k++) {
      if (e->cells > 1) {
        D3D11_MAPPED_SUBRESOURCE pm;
        if (SUCCEEDED(e->ctx->Map(e->cbPack, 0, D3D11_MAP_WRITE_DISCARD, 0, &pm))) {
          PackParams pp = { e->W, e->H, e->sub, e->ditherSeed, e->yuvBytes, e->totalWords, (k % e->cols) * e->W, (k / e->cols) * (e->H + 1) };
          memcpy(pm.pData, &pp, sizeof(pp)); e->ctx->Unmap(e->cbPack, 0);
        }
      }
      int slotIdx = acquire_staging_slot(e); double t0 = now_ms();
      e->ctx->CSSetShader(e->csPackYuvDirect, nullptr, 0); e->ctx->CSSetConstantBuffers(0, 1, &e->cbPack);
      e->ctx->CSSetShaderResources(0, 1, &srcSrv); e->ctx->CSSetUnorderedAccessViews(0, 1, &e->yuvGpuUav, nullptr);
      e->ctx->Dispatch((UINT)((e->totalWords + 255) / 256), 1, 1);
      e->ctx->CSSetShaderResources(0, 1, nullSrvs); e->ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
      e->ctx->CopyResource(e->staging[slotIdx].buf, e->yuvGpuBuf); e->ctx->End(e->staging[slotIdx].query); e->ctx->Flush();
      e->staging[slotIdx].busy = true; e->staging[slotIdx].queuedAt = t0; e->pendingStaging.push_back(slotIdx);
      e->framesEncoded++; emittedFrame = true;
    }
    recordTexQuery(); e->ctx->Flush(); e->nextExpected++;
  } else {
    int slotIdx = -1;
    if (e->subInFrame == e->steps - 1) {
      slotIdx = acquire_staging_slot(e);
      if (slotIdx < 0) { srcSrv->Release(); srcTex->Release(); set_prop_str(env, res, "status", "need_drain"); return res; }
    }
    double tAcc = now_ms();
    D3D11_MAPPED_SUBRESOURCE mapped;
    if (SUCCEEDED(e->ctx->Map(e->cbAccum, 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
      uint32_t first = (e->subInFrame == 0) ? 1u : 0u;
      uint32_t grid = (e->cells > 1) ? ((uint32_t)e->cols | ((uint32_t)e->cells << 8)) : 0u;
      AccumParams ap = { (uint32_t)e->W, (uint32_t)e->H, first, grid };
      memcpy(mapped.pData, &ap, sizeof(ap)); e->ctx->Unmap(e->cbAccum, 0);
    }
    e->accumMask |= (1u << e->subInFrame);
    e->ctx->CSSetShader(e->csAccum, nullptr, 0); e->ctx->CSSetConstantBuffers(0, 1, &e->cbAccum);
    e->ctx->CSSetShaderResources(0, 1, &srcSrv); e->ctx->CSSetUnorderedAccessViews(0, 1, &e->sumUav, nullptr);
    e->ctx->Dispatch((UINT)((e->W + 15) / 16), (UINT)((e->H + 15) / 16), 1);
    e->ctx->CSSetShaderResources(0, 1, nullSrvs); e->ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
    recordTexQuery(); e->subInFrame++; e->nextExpected++; e->accumMs += now_ms() - tAcc;
    if (e->subInFrame == e->steps) {
      uint32_t want = (e->steps == 32) ? 0xffffffffu : ((1u << e->steps) - 1u);
      if (e->accumMask != want) { srcSrv->Release(); srcTex->Release(); set_prop_str(env, res, "status", "fatal"); set_prop_str(env, res, "error", "subframe accumulation mask mismatch"); return res; }
      double tPack = now_ms();
      e->ctx->CSSetShader(e->csPackYuvSum, nullptr, 0); e->ctx->CSSetConstantBuffers(0, 1, &e->cbPack);
      e->ctx->CSSetShaderResources(0, 1, &e->sumSrv); e->ctx->CSSetUnorderedAccessViews(0, 1, &e->yuvGpuUav, nullptr);
      e->ctx->Dispatch((UINT)((e->totalWords + 255) / 256), 1, 1);
      e->ctx->CSSetShaderResources(0, 1, nullSrvs); e->ctx->CSSetUnorderedAccessViews(0, 1, nullUav2, nullptr);
      e->ctx->CopyResource(e->staging[slotIdx].buf, e->yuvGpuBuf); e->ctx->End(e->staging[slotIdx].query); e->ctx->Flush();
      e->staging[slotIdx].busy = true; e->staging[slotIdx].queuedAt = tPack; e->pendingStaging.push_back(slotIdx);
      e->subInFrame = 0; e->accumMask = 0; e->framesEncoded++; emittedFrame = true;
    } else {
      e->ctx->Flush();
    }
  }

  srcSrv->Release(); srcTex->Release();
  set_prop_str(env, res, "status", "ok"); set_prop_int(env, res, "id", id); set_prop_int(env, res, "epoch", e->epoch);
  set_prop_bool(env, res, "emitted", emittedFrame); set_prop_bool(env, res, "done", e->framesEncoded >= e->totalFrames);
  set_prop_int(env, res, "frames", e->framesEncoded); set_prop_int(env, res, "pendingYuv", (int)e->pendingStaging.size()); set_prop_bool(env, res, "holdTex", true);
  return res;
}

static napi_value js_finishNvencSegment(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_create_object(env, &out);
  Engine* e = argc >= 1 ? find_engine(env, args[0]) : nullptr;
  if (!e || !e->nvencActive) { set_prop_bool(env, out, "ok", false); return out; }
  bool closeDirect = true;
  if (argc >= 2) p_get_value_bool(env, args[1], &closeDirect);

  double t0 = now_ms();
  if (e->gpuThreadStarted) e->drainGpuThread();
  if (e->gpuFatal.load(std::memory_order_acquire)) {
    std::string gErr; { std::lock_guard<std::mutex> lk(e->gpuMtx); gErr = e->gpuErr; }
    e->abortSegmentShm();
    if (closeDirect) e->closeDirectFile();
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", gErr.c_str()); return out;
  }

  std::string err;
  bool ok = e->flushNvencAsync(true, err);
  e->closeOutFile();
  // Still-frame check: frames, and the digest they share (-1 when they differ or it is unknown).
  e->stillCollect();
  set_prop_int(env, out, "stillFrames", (int32_t)e->stillFrames);
  set_prop_double(env, out, "stillDigest", (e->stillInit > 0 && !e->stillVaries)
    ? (double)(uint32_t)e->stillFirst + (double)((e->stillFirst >> 32) & 0x1FFFFFu) * 4294967296.0 : -1.0);
  uint64_t endOffset = e->directPos;
  if (closeDirect) e->closeDirectFile();
  size_t bytes = 0;
  { std::lock_guard<std::mutex> lk(e->nvMtx); bytes = e->nvBytesWritten; }

  auto mkBuf = [&](const void* data, size_t n) -> napi_value {
    napi_value b = nullptr; uint8_t dummy = 0;
    p_create_buffer_copy(env, n, n > 0 ? data : &dummy, nullptr, &b);
    return b;
  };

  if (ok && e->nvOutMode == 3 && !e->nvShmName.empty() && e->shmDirectActive && e->shmHandle) {
    // Core v4.2: keep the single segment SHM alive until the host emitter has read its last chunk slice.
    e->publishSegmentShm();
  } else if (ok && e->nvOutMode == 2 && !e->nvShmName.empty()) {
    if (e->shmDirectActive && e->shmHandle) {
      e->publishSegmentShm();
    } else {
      e->abortSegmentShm();
      const size_t sz = e->nvMemBuf.size();
      const uint64_t mapSz = sz > 0 ? (uint64_t)sz : 16ull;
      std::wstring wName = utf8_to_wide(e->nvShmName);
      HANDLE hMap = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE,
                                       (DWORD)(mapSz >> 32), (DWORD)(mapSz & 0xFFFFFFFFull), wName.c_str());
      if (!hMap) {
        ok = false; err = "CreateFileMappingW failed for shared memory segment";
      } else {
        if (sz > 0) {
          void* view = MapViewOfFile(hMap, FILE_MAP_WRITE, 0, 0, sz);
          if (!view) {
            CloseHandle(hMap); ok = false; err = "MapViewOfFile failed for shared memory segment";
          } else {
            memcpy(view, e->nvMemBuf.data(), sz);
            UnmapViewOfFile(view);
          }
        }
        if (ok) {
          std::lock_guard<std::mutex> slk(gShmMtx);
          auto it = gShmMap.find(e->nvShmName);
          if (it != gShmMap.end()) { CloseHandle(it->second); it->second = hMap; }
          else gShmMap.emplace(e->nvShmName, hMap);
        }
      }
      e->nvMemBuf.clear(); e->nvMemBuf.shrink_to_fit();
    }
  } else {
    e->abortSegmentShm();
  }

  set_prop_bool(env, out, "ok", ok);
  if (!ok) set_prop_str(env, out, "error", err.c_str());
  set_prop_double(env, out, "bytes", (double)bytes);
  set_prop_double(env, out, "flushMs", now_ms() - t0);
  set_prop_int(env, out, "outMode", e->nvOutMode);
  set_prop_bool(env, out, "inMemory", e->nvInMemory);
  if (ok && e->nvOutMode == 3) {
    set_prop_int(env, out, "chunkCount", e->nvChunkCounter);
    set_prop_double(env, out, "mdatBytes", (double)bytes);
  }
  if (ok && (e->nvOutMode == 1 || e->nvOutMode == 2 || e->nvInMemory) && p_create_buffer_copy) {
    p_set_named_property(env, out, "sps", mkBuf(e->nvSps.data(), e->nvSps.size()));
    p_set_named_property(env, out, "pps", mkBuf(e->nvPps.data(), e->nvPps.size()));
    p_set_named_property(env, out, "sampleSizes", mkBuf(e->nvSampleSizes.data(), e->nvSampleSizes.size() * sizeof(uint32_t)));
    p_set_named_property(env, out, "syncSamples", mkBuf(e->nvSyncSamples.data(), e->nvSyncSamples.size() * sizeof(uint32_t)));
    if (e->nvOutMode == 1) {
      set_prop_double(env, out, "directEndOffset", (double)endOffset);
      set_prop_double(env, out, "mdatBytes", (double)bytes);
    } else if (e->nvOutMode == 2) {
      set_prop_str(env, out, "shmName", e->nvShmName.c_str());
      set_prop_double(env, out, "mdatBytes", (double)bytes);
    } else {
      p_set_named_property(env, out, "mdat", mkBuf(e->nvMemBuf.data(), e->nvMemBuf.size()));
      e->nvMemBuf.clear(); e->nvMemBuf.shrink_to_fit();
    }
    e->nvSampleSizes.clear(); e->nvSyncSamples.clear();
  }
  return out;
}

static napi_value js_truncateSegment(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_create_object(env, &out);
  Engine* e = argc >= 2 ? find_engine(env, args[0]) : nullptr;
  int32_t newFrames = 0;
  if (!e || p_get_value_int32(env, args[1], &newFrames) != 0 || newFrames <= 0) {
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "invalid truncateSegment args"); return out;
  }
  int curTotal = e->totalFrames.load(std::memory_order_acquire);
  if (newFrames < curTotal) {
    e->totalFrames.store(newFrames, std::memory_order_release);
    if (e->coopHelperActive && e->coopShmView) {
      auto* hdr = reinterpret_cast<Engine::CoopShmHeader*>(e->coopShmView);
      InterlockedExchange(&hdr->totalFrames, newFrames);
    }
  }
  set_prop_bool(env, out, "ok", true);
  set_prop_int(env, out, "totalFrames", e->totalFrames.load(std::memory_order_acquire));
  return out;
}

static napi_value js_finishCoopChunk(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_create_object(env, &out);
  Engine* e = argc >= 1 ? find_engine(env, args[0]) : nullptr;
  if (!e || !e->coopHelperActive) {
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "coop helper not active"); return out;
  }
  if (e->gpuThreadStarted) e->drainGpuThread();
  if (e->gpuFatal.load(std::memory_order_acquire)) {
    std::string gErr; { std::lock_guard<std::mutex> lk(e->gpuMtx); gErr = e->gpuErr; }
    e->closeCoopHelper(true);
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", gErr.c_str()); return out;
  }
  std::string name = e->coopShmName;
  int frames = e->framesEncoded;
  e->publishCoopHelperShm();
  set_prop_bool(env, out, "ok", true);
  set_prop_int(env, out, "frames", frames);
  set_prop_str(env, out, "shmName", name.c_str());
  return out;
}

static napi_value js_openCoopInput(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value args[3];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_create_object(env, &out);
  Engine* e = argc >= 3 ? find_engine(env, args[0]) : nullptr;
  std::string shmName = argc >= 2 ? get_utf8_arg(env, args[1]) : "";
  int32_t expectedFrames = 0;
  if (!e || !e->nvencActive || shmName.empty() || p_get_value_int32(env, args[2], &expectedFrames) != 0 || expectedFrames <= 0) {
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "invalid openCoopInput args"); return out;
  }
  if (e->gpuThreadStarted) e->drainGpuThread();
  if (e->gpuFatal.load(std::memory_order_acquire)) {
    std::string gErr; { std::lock_guard<std::mutex> lk(e->gpuMtx); gErr = e->gpuErr; }
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", gErr.c_str()); return out;
  }
  e->closeCoopInput();
  std::string stgErr;
  if (!e->ensureCoopUploadStg(stgErr)) {
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", stgErr.c_str()); return out;
  }
  const size_t frameBytes = (size_t)e->W * (size_t)e->H * 3u / 2u;
  const size_t totalBytes = Engine::COOP_HDR_BYTES + (size_t)expectedFrames * frameBytes;
  std::wstring wName = utf8_to_wide(shmName);
  HANDLE hMap = OpenFileMappingW(FILE_MAP_READ, FALSE, wName.c_str());
  if (!hMap) {
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "OpenFileMappingW failed for coop input SHM"); return out;
  }
  const uint8_t* view = static_cast<const uint8_t*>(MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, totalBytes));
  if (!view) {
    CloseHandle(hMap);
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "MapViewOfFile failed for coop input SHM"); return out;
  }
  e->coopInShmHandle = hMap;
  e->coopInShmView = view;
  e->coopInShmBytes = totalBytes;
  e->coopInExpected = expectedFrames;
  e->coopInFed = 0;
  set_prop_bool(env, out, "ok", true);
  return out;
}

static napi_value js_feedCoopAvailable(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_create_object(env, &out);
  Engine* e = argc >= 1 ? find_engine(env, args[0]) : nullptr;
  if (!e || !e->nvencActive || !e->coopInShmView || !e->coopUploadStg) {
    set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "coop input not open"); return out;
  }
  const auto* hdr = reinterpret_cast<const Engine::CoopShmHeader*>(e->coopInShmView);
  const LONG aborted = *(const volatile LONG*)&hdr->aborted;
  const LONG ready = *(const volatile LONG*)&hdr->framesReady;
  std::atomic_thread_fence(std::memory_order_acquire);
  if (aborted) {
    set_prop_bool(env, out, "ok", false); set_prop_bool(env, out, "aborted", true); set_prop_str(env, out, "error", "coop helper aborted"); return out;
  }
  const size_t frameBytes = (size_t)e->W * (size_t)e->H * 3u / 2u;
  const int uvH = e->H / 2;
  std::string errOut;
  while (e->coopInFed < e->coopInExpected && e->coopInFed < (int)ready) {
    int slot = e->acquireNvencSlot(errOut);
    if (slot < 0) {
      set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", errOut.c_str()); return out;
    }
    double t0 = now_ms();
    D3D11_MAPPED_SUBRESOURCE ms = {};
    HRESULT hr = e->ctx->Map(e->coopUploadStg, 0, D3D11_MAP_WRITE, 0, &ms);
    if (FAILED(hr) || !ms.pData) {
      { std::lock_guard<std::mutex> lk(e->nvMtx); e->nvFreeSlots.push_back(slot); }
      e->nvFreeCv.notify_all();
      set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "Map failed for coopUploadStg"); return out;
    }
    const uint8_t* srcY = e->coopInShmView + Engine::COOP_HDR_BYTES + (size_t)e->coopInFed * frameBytes;
    const uint8_t* srcUV = srcY + (size_t)e->W * (size_t)e->H;
    uint8_t* dst = static_cast<uint8_t*>(ms.pData);
    const size_t pitch = (size_t)ms.RowPitch;
    if (pitch == (size_t)e->W) {
      memcpy(dst, srcY, frameBytes);
    } else {
      for (int y = 0; y < e->H; y++) memcpy(dst + (size_t)y * pitch, srcY + (size_t)y * (size_t)e->W, (size_t)e->W);
      uint8_t* dstUV = dst + (size_t)e->H * pitch;
      for (int y = 0; y < uvH; y++) memcpy(dstUV + (size_t)y * pitch, srcUV + (size_t)y * (size_t)e->W, (size_t)e->W);
    }
    e->ctx->Unmap(e->coopUploadStg, 0);
    e->ctx->CopyResource(e->nvTex[slot], e->coopUploadStg);
    uint64_t nvFv = e->signalNvSlotReady(slot);
    e->enqueueNvencSlot(slot, e->nvFrameIdx++, t0, nvFv);
    e->framesEncoded++;
    e->framesAccepted++;
    e->coopInFed++;
  }
  set_prop_bool(env, out, "ok", true);
  set_prop_int(env, out, "fed", e->coopInFed);
  set_prop_bool(env, out, "done", e->coopInFed >= e->coopInExpected);
  return out;
}

static napi_value js_closeCoopInput(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Engine* e = argc >= 1 ? find_engine(env, args[0]) : nullptr;
  if (e) e->closeCoopInput();
  napi_value undef; p_get_undefined(env, &undef); return undef;
}

static napi_value js_readYuvFrame(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value args[3];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value falseVal; p_get_boolean(env, false, &falseVal);
  Engine* e = argc >= 2 ? find_engine(env, args[0]) : nullptr;
  if (!e || e->pendingStaging.empty()) return falseVal;
  void* dstPtr = nullptr; size_t dstLen = 0;
  if (p_get_buffer_info(env, args[1], &dstPtr, &dstLen) != 0 || (int)dstLen < e->yuvBytes) {
    p_throw_error(env, nullptr, "target buffer too small for YUV frame"); return nullptr;
  }
  bool blocking = false;
  if (argc >= 3) p_get_value_bool(env, args[2], &blocking);
  int slotIdx = e->pendingStaging.front();
  StagingSlot& slot = e->staging[slotIdx];
  BOOL signaled = FALSE;
  HRESULT hr = e->ctx->GetData(slot.query, &signaled, sizeof(signaled), D3D11_ASYNC_GETDATA_DONOTFLUSH);
  if (hr != S_OK || !signaled) { if (!blocking) return falseVal; e->ctx->Flush(); }
  D3D11_MAPPED_SUBRESOURCE mapped;
  hr = e->ctx->Map(slot.buf, 0, D3D11_MAP_READ, 0, &mapped);
  if (FAILED(hr)) { p_throw_error(env, nullptr, "D3D11 Map(staging) failed"); return nullptr; }
  memcpy(dstPtr, mapped.pData, (size_t)e->yuvBytes);
  e->ctx->Unmap(slot.buf, 0);
  e->readMs += now_ms() - slot.queuedAt;
  slot.busy = false;
  e->pendingStaging.pop_front();
  napi_value trueVal; p_get_boolean(env, true, &trueVal); return trueVal;
}

static napi_value js_pollTexReleases(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Engine* e = argc >= 1 ? find_engine(env, args[0]) : nullptr;
  if (!e) { napi_value z; p_create_int32(env, 0, &z); return z; }
  bool blocking = false;
  if (argc >= 2) p_get_value_bool(env, args[1], &blocking);
  if (e->gpuThreadStarted) {
    if (blocking) e->drainGpuThread();
    int released = e->readyTexReleases.exchange(0, std::memory_order_acq_rel);
    napi_value out; p_create_int32(env, released, &out); return out;
  }
  e->pollTexQueriesInternal(blocking);
  int released = e->readyTexReleases.exchange(0, std::memory_order_acq_rel);
  napi_value out; p_create_int32(env, released, &out); return out;
}

static napi_value js_getStats(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Engine* e = argc >= 1 ? find_engine(env, args[0]) : nullptr;
  napi_value out; p_create_object(env, &out);
  if (!e) return out;
  if (e->asyncGpu) e->drainGpuThread();
  double readMsVal = 0.0;
  { std::lock_guard<std::mutex> lk(e->nvMtx); readMsVal = e->readMs; }
  set_prop_int(env, out, "frames", e->framesEncoded);
  set_prop_int(env, out, "subframes", e->framesEncoded * e->sub);
  set_prop_int(env, out, "rejectedStale", e->rejectedStale);
  set_prop_int(env, out, "rewinds", e->rewinds);
  set_prop_int(env, out, "markerDisagreements", e->markerDisagreements);
  set_prop_double(env, out, "accumMs", e->accumMs);
  set_prop_double(env, out, "readMs", readMsVal);
  set_prop_int(env, out, "finalEpoch", e->epoch);
  set_prop_int(env, out, "pendingYuv", (int)e->pendingStaging.size());
  set_prop_bool(env, out, "nvencActive", e->nvencActive);
  set_prop_bool(env, out, "nvofActive", e->nvofActive);
  set_prop_str(env, out, "gpuRenderer", format_renderer_label(e).c_str());
  return out;
}

static napi_value js_destroy(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  int32_t id = 0;
  if (argc >= 1 && p_get_value_int32(env, args[0], &id) == 0) gEngines.erase(id);
  napi_value ok; p_get_boolean(env, true, &ok); return ok;
}

static napi_value js_releaseShm(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  uint32_t len = 0;
  if (argc == 0 || !p_get_array_length || p_get_array_length(env, args[0], &len) != 0) {
    std::lock_guard<std::mutex> slk(gShmMtx);
    for (auto& kv : gShmMap) CloseHandle(kv.second);
    gShmMap.clear();
  } else {
    std::lock_guard<std::mutex> slk(gShmMtx);
    for (uint32_t i = 0; i < len; i++) {
      napi_value item = nullptr;
      if (p_get_element(env, args[0], i, &item) == 0) {
        std::string name = get_utf8_arg(env, item);
        auto it = gShmMap.find(name);
        if (it != gShmMap.end()) { CloseHandle(it->second); gShmMap.erase(it); }
      }
    }
  }
  napi_value ok; p_get_boolean(env, true, &ok); return ok;
}

static napi_value js_appendShmToFile(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value args[3];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3 || !p_get_array_length || !p_get_element || !p_get_named_property) {
    p_throw_error(env, nullptr, "appendShmToFile requires (filePath, offset, entries)"); return nullptr;
  }
  std::string dstPath = get_utf8_arg(env, args[0]);
  double offD = 0.0; p_get_value_double(env, args[1], &offD);
  uint32_t count = 0;
  if (p_get_array_length(env, args[2], &count) != 0) { p_throw_error(env, nullptr, "entries must be an array"); return nullptr; }

  std::wstring wp = utf8_to_wide(dstPath);
  HANDLE hFile = CreateFileW(wp.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                             nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
  if (hFile == INVALID_HANDLE_VALUE) { p_throw_error(env, nullptr, "appendShmToFile: CreateFileW failed"); return nullptr; }
  LARGE_INTEGER li; li.QuadPart = (int64_t)offD;
  if (!SetFilePointerEx(hFile, li, nullptr, FILE_BEGIN)) { CloseHandle(hFile); p_throw_error(env, nullptr, "appendShmToFile: seek failed"); return nullptr; }

  uint64_t totalWritten = 0;
  for (uint32_t i = 0; i < count; i++) {
    napi_value entry = nullptr, vName = nullptr, vBytes = nullptr;
    if (p_get_element(env, args[2], i, &entry) != 0) { CloseHandle(hFile); p_throw_error(env, nullptr, "invalid entry"); return nullptr; }
    p_get_named_property(env, entry, "name", &vName);
    p_get_named_property(env, entry, "bytes", &vBytes);
    std::string shmName = get_utf8_arg(env, vName);
    double bytesD = 0.0; p_get_value_double(env, vBytes, &bytesD);
    size_t sz = (size_t)std::max(0.0, bytesD);
    if (sz == 0) continue;
    std::wstring wShm = utf8_to_wide(shmName);
    HANDLE hMap = OpenFileMappingW(FILE_MAP_READ, FALSE, wShm.c_str());
    if (!hMap) { CloseHandle(hFile); p_throw_error(env, nullptr, ("OpenFileMappingW failed: " + shmName).c_str()); return nullptr; }
    const uint8_t* view = (const uint8_t*)MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, sz);
    if (!view) { CloseHandle(hMap); CloseHandle(hFile); p_throw_error(env, nullptr, "MapViewOfFile failed"); return nullptr; }
    bool ok = write_all_win32(hFile, view, sz);
    UnmapViewOfFile(view);
    CloseHandle(hMap);
    if (!ok) { CloseHandle(hFile); p_throw_error(env, nullptr, "appendShmToFile: WriteFile failed"); return nullptr; }
    totalWritten += (uint64_t)sz;
  }
  CloseHandle(hFile);
  napi_value out; p_create_double(env, (double)totalWritten, &out); return out;
}

static napi_value js_appendFilesToFile(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value args[3];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3 || !p_get_array_length || !p_get_element) {
    p_throw_error(env, nullptr, "appendFilesToFile requires (dstPath, offset, srcPaths)"); return nullptr;
  }
  std::string dstPath = get_utf8_arg(env, args[0]);
  double offD = 0.0; p_get_value_double(env, args[1], &offD);
  uint32_t count = 0;
  if (p_get_array_length(env, args[2], &count) != 0) { p_throw_error(env, nullptr, "srcPaths must be an array"); return nullptr; }

  std::wstring wp = utf8_to_wide(dstPath);
  HANDLE hDst = CreateFileW(wp.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                            nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
  if (hDst == INVALID_HANDLE_VALUE) { p_throw_error(env, nullptr, "appendFilesToFile: open dst failed"); return nullptr; }
  LARGE_INTEGER li; li.QuadPart = (int64_t)offD;
  if (!SetFilePointerEx(hDst, li, nullptr, FILE_BEGIN)) { CloseHandle(hDst); p_throw_error(env, nullptr, "appendFilesToFile: seek failed"); return nullptr; }

  std::vector<uint8_t> buf(4u * 1024u * 1024u);
  uint64_t totalWritten = 0;
  for (uint32_t i = 0; i < count; i++) {
    napi_value item = nullptr;
    p_get_element(env, args[2], i, &item);
    std::wstring sp = utf8_to_wide(get_utf8_arg(env, item));
    HANDLE hSrc = CreateFileW(sp.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (hSrc == INVALID_HANDLE_VALUE) { CloseHandle(hDst); p_throw_error(env, nullptr, "appendFilesToFile: open src failed"); return nullptr; }
    while (true) {
      DWORD br = 0;
      if (!ReadFile(hSrc, buf.data(), (DWORD)buf.size(), &br, nullptr)) { CloseHandle(hSrc); CloseHandle(hDst); p_throw_error(env, nullptr, "appendFilesToFile: ReadFile failed"); return nullptr; }
      if (br == 0) break;
      if (!write_all_win32(hDst, buf.data(), br)) { CloseHandle(hSrc); CloseHandle(hDst); p_throw_error(env, nullptr, "appendFilesToFile: WriteFile failed"); return nullptr; }
      totalWritten += (uint64_t)br;
    }
    CloseHandle(hSrc);
  }
  CloseHandle(hDst);
  napi_value out; p_create_double(env, (double)totalWritten, &out); return out;
}

// Round 18 (A3): cache open SHM mapping + full read-only view per segment to avoid repeated OpenFileMappingW/MapViewOfFile.
struct ShmReadCacheEntry {
  HANDLE hMap = nullptr;
  const uint8_t* view = nullptr;
  size_t size = 0;
};
static std::mutex g_shmReadMtx;
static std::unordered_map<std::string, ShmReadCacheEntry> g_shmReadCache;

static napi_value js_closeShmReader(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc >= 1) {
    std::string shmName = get_utf8_arg(env, args[0]);
    std::lock_guard<std::mutex> lk(g_shmReadMtx);
    auto it = g_shmReadCache.find(shmName);
    if (it != g_shmReadCache.end()) {
      if (it->second.view) UnmapViewOfFile(it->second.view);
      if (it->second.hMap) CloseHandle(it->second.hMap);
      g_shmReadCache.erase(it);
    }
  }
  napi_value undef = nullptr;
  if (p_get_undefined) p_get_undefined(env, &undef);
  return undef;
}

// readShmBuffer(shmName, bytes, offset = 0, keepOpen = false): copies [offset, offset + bytes) out of a named SHM.
static napi_value js_readShmBuffer(napi_env env, napi_callback_info info) {
  size_t argc = 4; napi_value args[4];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2 || !p_create_buffer_copy) { p_throw_error(env, nullptr, "readShmBuffer requires (shmName, bytes[, offset[, keepOpen]])"); return nullptr; }
  std::string shmName = get_utf8_arg(env, args[0]);
  double bytesD = 0.0; p_get_value_double(env, args[1], &bytesD);
  double offD = 0.0;
  if (argc >= 3 && p_get_value_double(env, args[2], &offD) != 0) offD = 0.0; // undefined / non-number -> 0
  bool keepOpen = false;
  if (argc >= 4 && p_get_value_bool) p_get_value_bool(env, args[3], &keepOpen);
  size_t sz = (size_t)std::max(0.0, bytesD);
  const uint64_t off = (uint64_t)std::max(0.0, offD);
  napi_value buf = nullptr; uint8_t dummy = 0;
  if (sz == 0) { p_create_buffer_copy(env, 0, &dummy, nullptr, &buf); return buf; }
  if (keepOpen) {
    std::lock_guard<std::mutex> lk(g_shmReadMtx);
    auto it = g_shmReadCache.find(shmName);
    if (it == g_shmReadCache.end()) {
      std::wstring wShm = utf8_to_wide(shmName);
      HANDLE hMap = OpenFileMappingW(FILE_MAP_READ, FALSE, wShm.c_str());
      if (!hMap) { p_throw_error(env, nullptr, ("readShmBuffer: OpenFileMappingW failed: " + shmName).c_str()); return nullptr; }
      const uint8_t* view = (const uint8_t*)MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, 0);
      if (!view) { CloseHandle(hMap); p_throw_error(env, nullptr, "readShmBuffer: MapViewOfFile failed"); return nullptr; }
      MEMORY_BASIC_INFORMATION mbi = {};
      size_t regionSize = VirtualQuery(view, &mbi, sizeof(mbi)) ? mbi.RegionSize : 0;
      it = g_shmReadCache.emplace(shmName, ShmReadCacheEntry{ hMap, view, regionSize }).first;
    }
    if (it->second.view && off + sz <= it->second.size) {
      p_create_buffer_copy(env, sz, it->second.view + off, nullptr, &buf);
      return buf;
    }
  }
  static const uint64_t gran = []() { SYSTEM_INFO si; GetSystemInfo(&si); return (uint64_t)(si.dwAllocationGranularity ? si.dwAllocationGranularity : 65536u); }();
  const uint64_t base = off - (off % gran);
  const size_t delta = (size_t)(off - base);
  std::wstring wShm = utf8_to_wide(shmName);
  HANDLE hMap = OpenFileMappingW(FILE_MAP_READ, FALSE, wShm.c_str());
  if (!hMap) { p_throw_error(env, nullptr, ("readShmBuffer: OpenFileMappingW failed: " + shmName).c_str()); return nullptr; }
  const uint8_t* view = (const uint8_t*)MapViewOfFile(hMap, FILE_MAP_READ, (DWORD)(base >> 32), (DWORD)(base & 0xFFFFFFFFull), delta + sz);
  if (!view) { CloseHandle(hMap); p_throw_error(env, nullptr, "readShmBuffer: MapViewOfFile failed"); return nullptr; }
  p_create_buffer_copy(env, sz, view + delta, nullptr, &buf);
  UnmapViewOfFile(view);
  CloseHandle(hMap);
  return buf;
}

static napi_value js_setPaintCallback(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_get_boolean(env, false, &out);
  Engine* e = argc >= 2 ? find_engine(env, args[0]) : nullptr;
  if (!e || !e->nvencActive || !p_create_tsfn || !p_call_tsfn || !p_release_tsfn || !p_call_function || !p_get_undefined) return out;
  if (e->gpuThreadStarted) e->drainGpuThread();
  if (e->paintTsfn) { p_release_tsfn(e->paintTsfn, napi_tsfn_abort); e->paintTsfn = nullptr; }
  napi_value resName = nullptr; p_create_string_utf8(env, "seek2mp4-paint", NAPI_AUTO_LENGTH, &resName);
  if (p_create_tsfn(env, args[1], nullptr, resName, 0, 1, nullptr, nullptr, nullptr, paint_tsfn_call_js, &e->paintTsfn) != 0) {
    e->paintTsfn = nullptr; return out;
  }
  if (!e->gpuThreadStarted) e->startGpuThread();
  p_get_boolean(env, true, &out);
  return out;
}

static napi_value js_submitTextureAsync(napi_env env, napi_callback_info info) {
  size_t argc = 3; napi_value args[3];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_get_boolean(env, false, &out);
  Engine* e = argc >= 3 ? find_engine(env, args[0]) : nullptr;
  if (!e || !e->paintTsfn || !e->gpuThreadStarted) return out;
  void* hData = nullptr; size_t hLen = 0;
  if (p_get_buffer_info(env, args[1], &hData, &hLen) != 0 || hLen < sizeof(HANDLE)) return out;
  uint32_t tokenId = 0; p_get_value_uint32(env, args[2], &tokenId);
  HANDLE rawHandle = *(HANDLE*)hData;
  HANDLE dupHandle = nullptr;
  if (!DuplicateHandle(GetCurrentProcess(), rawHandle, GetCurrentProcess(), &dupHandle, 0, FALSE, DUPLICATE_SAME_ACCESS) || !dupHandle) return out;
  uint32_t gen = e->segGen.load(std::memory_order_acquire);
  {
    std::lock_guard<std::mutex> lk(e->gpuMtx);
    e->gpuTasks.push_back({ 3, nullptr, true, dupHandle, tokenId, gen });
    if (e->gpuWakeEvent) SetEvent(e->gpuWakeEvent);
  }
  e->gpuCv.notify_one();
  p_get_boolean(env, true, &out);
  return out;
}

static napi_value js_setChunkCallback(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_get_boolean(env, false, &out);
  Engine* e = argc >= 2 ? find_engine(env, args[0]) : nullptr;
  if (!e || !e->nvencActive || !p_create_tsfn || !p_call_tsfn || !p_release_tsfn) return out;
  if (e->chunkTsfn) { p_release_tsfn(e->chunkTsfn, napi_tsfn_abort); e->chunkTsfn = nullptr; }
  napi_value resName = nullptr; p_create_string_utf8(env, "seek2mp4-chunk", NAPI_AUTO_LENGTH, &resName);
  if (p_create_tsfn(env, args[1], nullptr, resName, 0, 1, nullptr, nullptr, nullptr, chunk_tsfn_call_js, &e->chunkTsfn) != 0) {
    e->chunkTsfn = nullptr; return out;
  }
  p_get_boolean(env, true, &out);
  return out;
}

static napi_value js_openNativeVideo(napi_env env, napi_callback_info info) {
  size_t argc = 11; napi_value args[11];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_create_object(env, &out);
  Engine* e = argc >= 11 ? find_engine(env, args[0]) : nullptr;
  if (!e || !e->nvencActive) { set_prop_bool(env, out, "ok", false); set_prop_str(env, out, "error", "engine unavailable"); return out; }
  if (e->gpuThreadStarted) e->drainGpuThread();
  std::string path = get_utf8_arg(env, args[1]);
  double dstX = 0, dstY = 0, dstW = 0, dstH = 0, rad = 0, rate = 1.0;
  int32_t alphaOverlay = 0; bool loop = false;
  p_get_value_double(env, args[2], &dstX); p_get_value_double(env, args[3], &dstY);
  p_get_value_double(env, args[4], &dstW); p_get_value_double(env, args[5], &dstH);
  p_get_value_double(env, args[6], &rad);
  std::string fit = get_utf8_arg(env, args[7]);
  p_get_value_int32(env, args[8], &alphaOverlay);
  p_get_value_double(env, args[9], &rate);
  p_get_value_bool(env, args[10], &loop);
  std::string err;
  bool ok = e->openNativeVideo(path, (float)dstX, (float)dstY, (float)dstW, (float)dstH, (float)rad, fit, alphaOverlay, rate, loop, err);
  set_prop_bool(env, out, "ok", ok);
  if (!ok) { set_prop_str(env, out, "error", err.c_str()); return out; }
  set_prop_int(env, out, "width", e->vidW); set_prop_int(env, out, "height", e->vidH);
  set_prop_double(env, out, "duration", e->vidDuration);
  set_prop_bool(env, out, "hardware", e->vidHardware); set_prop_bool(env, out, "bt709", e->vidBt709 != 0);
  return out;
}

static napi_value js_updateNativeVideoRect(napi_env env, napi_callback_info info) {
  size_t argc = 8; napi_value args[8];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_get_boolean(env, false, &out);
  Engine* e = argc >= 8 ? find_engine(env, args[0]) : nullptr;
  if (!e || !e->vidActive) return out;
  if (e->gpuThreadStarted) e->drainGpuThread();
  double dstX = 0, dstY = 0, dstW = 0, dstH = 0, rad = 0; int32_t alphaOverlay = 0;
  p_get_value_double(env, args[1], &dstX); p_get_value_double(env, args[2], &dstY);
  p_get_value_double(env, args[3], &dstW); p_get_value_double(env, args[4], &dstH);
  p_get_value_double(env, args[5], &rad);
  std::string fit = get_utf8_arg(env, args[6]);
  p_get_value_int32(env, args[7], &alphaOverlay);
  e->computeVideoFitRect(fit, (float)dstX, (float)dstY, (float)dstW, (float)dstH, (float)rad, alphaOverlay);
  p_get_boolean(env, true, &out);
  return out;
}

static napi_value js_closeNativeVideo(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value args[1];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Engine* e = argc >= 1 ? find_engine(env, args[0]) : nullptr;
  if (e) { if (e->gpuThreadStarted) e->drainGpuThread(); e->closeNativeVideo(); }
  napi_value out; p_get_boolean(env, true, &out); return out;
}

static napi_value js_setSegmentTimes(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2];
  p_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_value out; p_get_boolean(env, false, &out);
  Engine* e = argc >= 2 ? find_engine(env, args[0]) : nullptr;
  if (!e) return out;
  uint32_t len = 0; p_get_array_length(env, args[1], &len);
  e->segTimes.resize(len);
  for (uint32_t i = 0; i < len; i++) {
    napi_value el = nullptr; double v = 0.0;
    p_get_element(env, args[1], i, &el);
    p_get_value_double(env, el, &v);
    e->segTimes[i] = v;
  }
  p_get_boolean(env, true, &out);
  return out;
}

static void export_fn(napi_env env, napi_value exports, const char* name, napi_callback cb) {
  napi_value fn; p_create_function(env, name, NAPI_AUTO_LENGTH, cb, nullptr, &fn);
  p_set_named_property(env, exports, name, fn);
}

extern "C" __declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  HMODULE host = GetModuleHandleW(nullptr);
  p_create_function = (fn_napi_create_function)GetProcAddress(host, "napi_create_function");
  p_set_named_property = (fn_napi_set_named_property)GetProcAddress(host, "napi_set_named_property");
  p_get_named_property = (fn_napi_get_named_property)GetProcAddress(host, "napi_get_named_property");
  p_get_cb_info = (fn_napi_get_cb_info)GetProcAddress(host, "napi_get_cb_info");
  p_get_value_int32 = (fn_napi_get_value_int32)GetProcAddress(host, "napi_get_value_int32");
  p_get_value_uint32 = (fn_napi_get_value_uint32)GetProcAddress(host, "napi_get_value_uint32");
  p_get_value_bool = (fn_napi_get_value_bool)GetProcAddress(host, "napi_get_value_bool");
  p_get_value_double = (fn_napi_get_value_double)GetProcAddress(host, "napi_get_value_double");
  p_get_value_string_utf8 = (fn_napi_get_value_string_utf8)GetProcAddress(host, "napi_get_value_string_utf8");
  p_create_array_with_length = (fn_napi_create_array_with_length)GetProcAddress(host, "napi_create_array_with_length");
  p_get_array_length = (fn_napi_get_array_length)GetProcAddress(host, "napi_get_array_length");
  p_get_element = (fn_napi_get_element)GetProcAddress(host, "napi_get_element");
  p_set_element = (fn_napi_set_element)GetProcAddress(host, "napi_set_element");
  p_get_buffer_info = (fn_napi_get_buffer_info)GetProcAddress(host, "napi_get_buffer_info");
  p_create_buffer_copy = (fn_napi_create_buffer_copy)GetProcAddress(host, "napi_create_buffer_copy");
  p_create_int32 = (fn_napi_create_int32)GetProcAddress(host, "napi_create_int32");
  p_create_double = (fn_napi_create_double)GetProcAddress(host, "napi_create_double");
  p_get_boolean = (fn_napi_get_boolean)GetProcAddress(host, "napi_get_boolean");
  p_create_string_utf8 = (fn_napi_create_string_utf8)GetProcAddress(host, "napi_create_string_utf8");
  p_create_object = (fn_napi_create_object)GetProcAddress(host, "napi_create_object");
  p_throw_error = (fn_napi_throw_error)GetProcAddress(host, "napi_throw_error");
  p_create_uint32 = (fn_napi_create_uint32)GetProcAddress(host, "napi_create_uint32");
  p_get_undefined = (fn_napi_get_undefined)GetProcAddress(host, "napi_get_undefined");
  p_call_function = (fn_napi_call_function)GetProcAddress(host, "napi_call_function");
  p_create_tsfn = (fn_napi_create_threadsafe_function)GetProcAddress(host, "napi_create_threadsafe_function");
  p_call_tsfn = (fn_napi_call_threadsafe_function)GetProcAddress(host, "napi_call_threadsafe_function");
  p_release_tsfn = (fn_napi_release_threadsafe_function)GetProcAddress(host, "napi_release_threadsafe_function");
  p_create_promise = (fn_napi_create_promise)GetProcAddress(host, "napi_create_promise");
  p_resolve_deferred = (fn_napi_resolve_deferred)GetProcAddress(host, "napi_resolve_deferred");
  p_reject_deferred = (fn_napi_reject_deferred)GetProcAddress(host, "napi_reject_deferred");
  p_create_error = (fn_napi_create_error)GetProcAddress(host, "napi_create_error");
  p_create_async_work = (fn_napi_create_async_work)GetProcAddress(host, "napi_create_async_work");
  p_delete_async_work = (fn_napi_delete_async_work)GetProcAddress(host, "napi_delete_async_work");
  p_queue_async_work = (fn_napi_queue_async_work)GetProcAddress(host, "napi_queue_async_work");

  export_fn(env, exports, "hasNativeNvenc", js_hasNativeNvenc);
  export_fn(env, exports, "getGpuCapabilities", js_getGpuCapabilities);
  export_fn(env, exports, "getGpuFingerprint", js_getGpuFingerprint);
  export_fn(env, exports, "init", js_init);
  export_fn(env, exports, "initAsync", js_initAsync);
  export_fn(env, exports, "beginSegment", js_beginSegment);
  export_fn(env, exports, "processTexture", js_processTexture);
  export_fn(env, exports, "finishNvencSegment", js_finishNvencSegment);
  export_fn(env, exports, "readYuvFrame", js_readYuvFrame);
  export_fn(env, exports, "pollTexReleases", js_pollTexReleases);
  export_fn(env, exports, "getStats", js_getStats);
  export_fn(env, exports, "destroy", js_destroy);
  export_fn(env, exports, "releaseShm", js_releaseShm);
  export_fn(env, exports, "appendShmToFile", js_appendShmToFile);
  export_fn(env, exports, "appendFilesToFile", js_appendFilesToFile);
  export_fn(env, exports, "readShmBuffer", js_readShmBuffer);
  export_fn(env, exports, "closeShmReader", js_closeShmReader);
  export_fn(env, exports, "setPaintCallback", js_setPaintCallback);
  export_fn(env, exports, "submitTextureAsync", js_submitTextureAsync);
  export_fn(env, exports, "setChunkCallback", js_setChunkCallback);
  export_fn(env, exports, "openNativeVideo", js_openNativeVideo);
  export_fn(env, exports, "updateNativeVideoRect", js_updateNativeVideoRect);
  export_fn(env, exports, "closeNativeVideo", js_closeNativeVideo);
  export_fn(env, exports, "setSegmentTimes", js_setSegmentTimes);
  export_fn(env, exports, "truncateSegment", js_truncateSegment);
  export_fn(env, exports, "finishCoopChunk", js_finishCoopChunk);
  export_fn(env, exports, "openCoopInput", js_openCoopInput);
  export_fn(env, exports, "feedCoopAvailable", js_feedCoopAvailable);
  export_fn(env, exports, "closeCoopInput", js_closeCoopInput);
  return exports;
}

