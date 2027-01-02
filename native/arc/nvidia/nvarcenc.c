#define _GNU_SOURCE
#define VK_NO_PROTOTYPES
#include <vulkan/vulkan.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <time.h>
#include <unistd.h>

#include "dynlink_cuda.h"
#include "nvEncodeAPI.h"
// Not in the dynlink header.
#define CUDA_ERROR_NOT_FOUND 500
#define CUDA_EXTERNAL_MEMORY_DEDICATED 0x1
#include "proto.h"
#include "rgb2nv12.spv.h"

#define SLOTS 4
#define CACHE_MAX 32
#define ALIGN256(x) (((x) + 255u) & ~255u)

static int W, H, FPS, QP;
static const char *NODE;
static uint32_t nin, npk, pitch, useq;
static int force_idr, proven;
static double t_vpp, t_enc, t_fence;
static const char *arc_log;

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static void reply(uint32_t type, uint32_t a, uint32_t b, const char *msg) {
  struct rep r = {0};
  r.type = type; r.a = a; r.b = b;
  r.t_vpp = t_vpp; r.t_enc = t_enc;
  if (msg) snprintf(r.msg, sizeof r.msg, "%s", msg);
  while (send(3, &r, sizeof r, MSG_NOSIGNAL) < 0 && errno == EINTR) {}
}

static void die(const char *fmt, ...) {
  char m[256];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(m, sizeof m, fmt, ap);
  va_end(ap);
  fprintf(stderr, "nvarcenc: %s\n", m);
  if (arc_log) {
    FILE *x = fopen(arc_log, "a");
    if (x) { fprintf(x, "pid %d ERROR %s\n", getpid(), m); fclose(x); }
  }
  reply(R_ERROR, 0, 0, m);
  exit(1);
}

#define VKCK(x) do { VkResult r_ = (x); if (r_ != VK_SUCCESS) die("%s = %d", #x, (int)r_); } while (0)
#define CUCK(x) do { CUresult r_ = (x); if (r_ != CUDA_SUCCESS) die("%s = %d", #x, (int)r_); } while (0)
#define NVCK(x) do { NVENCSTATUS r_ = (x); if (r_ != NV_ENC_SUCCESS) die("%s = %d", #x, (int)r_); } while (0)

static char *fmt_str(char *p, const char *s) { while (*s) *p++ = *s++; return p; }
static char *fmt_int(char *p, int v) {
  char tmp[16]; int n = 0;
  unsigned u = (v < 0) ? (unsigned)(-(v + 1)) + 1u : (unsigned)v;
  if (v < 0) *p++ = '-';
  do { tmp[n++] = (char)('0' + (u % 10u)); u /= 10u; } while (u);
  while (n--) *p++ = tmp[n];
  return p;
}

static void onsig(int g) {
  struct rep r = {.type = R_ERROR};
  *fmt_int(fmt_str(r.msg, "signal "), g) = 0;
  send(3, &r, sizeof r, MSG_NOSIGNAL);
  if (arc_log) {
    char line[96];
    char *q = fmt_str(fmt_int(fmt_str(fmt_int(fmt_str(line, "pid "), getpid()), " CRASH signal "), g), "\n");
    int lfd = open(arc_log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    if (lfd >= 0) { ssize_t wr = write(lfd, line, (size_t)(q - line)); (void)wr; close(lfd); }
  }
  _exit(1);
}

// ---- Output sink ----
static int sink_fd = -1, sink_owned = 0;

static void sink_open(const char *path) {
  if (strncmp(path, "fd:", 3) == 0) {
    char *end = NULL;
    long fd = strtol(path + 3, &end, 10);
    if (!path[3] || *end || fd < 0) die("invalid fd sink: %s", path);
    sink_fd = (int)fd; sink_owned = 0;
  } else {
    sink_fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (sink_fd < 0) die("open output %s: %s", path, strerror(errno));
    sink_owned = 1;
  }
}

static void sink_write(const void *ptr, size_t len) {
  const uint8_t *p = ptr;
  while (len > 0) {
    ssize_t n = write(sink_fd, p, len);
    if (n < 0) { if (errno == EINTR) continue; die("write output: %s", strerror(errno)); }
    p += n; len -= (size_t)n;
  }
}

static void sink_close(void) {
  if (sink_fd >= 0 && sink_owned && close(sink_fd) < 0) die("close output: %s", strerror(errno));
  sink_fd = -1; sink_owned = 0;
}

// ---- Dynamic Vulkan, CUDA, NVENC ----
#define VK_FUNCS(X) \
  X(vkCreateInstance) X(vkEnumeratePhysicalDevices) X(vkGetPhysicalDeviceProperties2) \
  X(vkGetPhysicalDeviceMemoryProperties) X(vkCreateDevice) X(vkGetDeviceQueue) \
  X(vkCreateCommandPool) X(vkAllocateCommandBuffers) X(vkResetCommandBuffer) \
  X(vkBeginCommandBuffer) X(vkEndCommandBuffer) X(vkCmdPipelineBarrier) \
  X(vkCmdBindPipeline) X(vkCmdBindDescriptorSets) X(vkCmdPushConstants) X(vkCmdDispatch) \
  X(vkQueueSubmit) X(vkQueueWaitIdle) X(vkCreateFence) X(vkWaitForFences) X(vkResetFences) \
  X(vkCreateImage) X(vkDestroyImage) X(vkGetImageMemoryRequirements) \
  X(vkAllocateMemory) X(vkFreeMemory) X(vkBindImageMemory) \
  X(vkCreateImageView) X(vkDestroyImageView) X(vkCreateSampler) \
  X(vkCreateBuffer) X(vkGetBufferMemoryRequirements) X(vkBindBufferMemory) \
  X(vkCreateShaderModule) X(vkDestroyShaderModule) \
  X(vkCreateDescriptorSetLayout) X(vkCreatePipelineLayout) X(vkCreateComputePipelines) \
  X(vkCreateDescriptorPool) X(vkAllocateDescriptorSets) X(vkUpdateDescriptorSets) \
  X(vkGetMemoryFdKHR) X(vkGetMemoryFdPropertiesKHR)

#define DECL_VK(n) static PFN_##n n;
VK_FUNCS(DECL_VK)

static tcuInit *p_cuInit;
static tcuDeviceGetByPCIBusId *p_cuDeviceGetByPCIBusId;
static tcuDeviceGetUuid *p_cuDeviceGetUuid;
static tcuDeviceGetUuid_v2 *p_cuDeviceGetUuid_v2;
static tcuCtxCreate_v2 *p_cuCtxCreate;
static tcuCtxPushCurrent_v2 *p_cuCtxPushCurrent;
static tcuCtxPopCurrent_v2 *p_cuCtxPopCurrent;
static tcuImportExternalMemory *p_cuImportExternalMemory;
static tcuExternalMemoryGetMappedBuffer *p_cuExternalMemoryGetMappedBuffer;

static VkInstance vk_inst;
static VkPhysicalDevice vk_phys;
static VkDevice vk_dev;
static VkQueue vk_queue;
static VkCommandPool vk_cpool;
static VkCommandBuffer vk_cb;
static VkFence vk_fence;
static VkSampler vk_sampler;
static VkDescriptorSetLayout vk_dsl;
static VkPipelineLayout vk_pl;
static VkPipeline vk_pipe;
static VkDescriptorPool vk_dp;

static CUcontext cu_ctx;
static NV_ENCODE_API_FUNCTION_LIST nvenc;
static void *nv_enc_sess;

typedef struct {
  VkBuffer buf;
  VkDeviceMemory mem;
  CUexternalMemory ext_mem;
  CUdeviceptr dev_ptr;
  NV_ENC_REGISTERED_PTR reg_ptr;
  NV_ENC_INPUT_PTR mapped_ptr;
  NV_ENC_OUTPUT_PTR bs_buf;
  VkDescriptorSet dset[CACHE_MAX];
} Slot;

static Slot slots[SLOTS];

typedef struct {
  int used;
  ino_t ino;
  uint64_t modifier;
  uint32_t stride, offset;
  int fd;
  uint32_t seq;
  VkImage img;
  VkDeviceMemory mem;
  VkImageView view;
} CacheEntry;

static CacheEntry cache[CACHE_MAX];

static void *must_sym(void *lib, const char *name) {
  void *p = dlsym(lib, name);
  if (!p) die("dlsym %s: %s", name, dlerror());
  return p;
}

static uint32_t find_mem_type(uint32_t bits, VkMemoryPropertyFlags props) {
  VkPhysicalDeviceMemoryProperties mp;
  vkGetPhysicalDeviceMemoryProperties(vk_phys, &mp);
  for (uint32_t i = 0; i < mp.memoryTypeCount; i++) {
    if ((bits & (1u << i)) && (mp.memoryTypes[i].propertyFlags & props) == props) return i;
  }
  die("no matching vulkan memory type");
  return 0;
}

static void init_vulkan(uint8_t out_uuid[16], char out_pci[32], int *has_pci) {
  void *lib = dlopen("libvulkan.so.1", RTLD_NOW | RTLD_LOCAL);
  if (!lib) die("dlopen libvulkan.so.1: %s", dlerror());
  PFN_vkGetInstanceProcAddr gi = (PFN_vkGetInstanceProcAddr)must_sym(lib, "vkGetInstanceProcAddr");
  vkCreateInstance = (PFN_vkCreateInstance)gi(VK_NULL_HANDLE, "vkCreateInstance");
  if (!vkCreateInstance) die("vkGetInstanceProcAddr(vkCreateInstance) failed");

  VkApplicationInfo ai = {VK_STRUCTURE_TYPE_APPLICATION_INFO, .apiVersion = VK_API_VERSION_1_1};
  VkInstanceCreateInfo ii = {VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, .pApplicationInfo = &ai};
  VKCK(vkCreateInstance(&ii, NULL, &vk_inst));

#define LOAD_VK(n) n = (PFN_##n)gi(vk_inst, #n); if (!n) die("missing vk symbol %s", #n);
  VK_FUNCS(LOAD_VK)

  struct stat st;
  if (stat(NODE, &st) < 0) die("stat %s: %s", NODE, strerror(errno));
  int want_maj = (int)major(st.st_rdev), want_min = (int)minor(st.st_rdev);

  uint32_t n = 16;
  VkPhysicalDevice pds[16];
  VKCK(vkEnumeratePhysicalDevices(vk_inst, &n, pds));
  for (uint32_t i = 0; i < n; i++) {
    VkPhysicalDeviceDrmPropertiesEXT drm = {VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRM_PROPERTIES_EXT};
    VkPhysicalDevicePCIBusInfoPropertiesEXT pci = {VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PCI_BUS_INFO_PROPERTIES_EXT, .pNext = &drm};
    VkPhysicalDeviceIDProperties idp = {VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ID_PROPERTIES, .pNext = &pci};
    VkPhysicalDeviceProperties2 p2 = {VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2, .pNext = &idp};
    vkGetPhysicalDeviceProperties2(pds[i], &p2);
    if (drm.hasRender && drm.renderMajor == want_maj && drm.renderMinor == want_min) {
      vk_phys = pds[i];
      memcpy(out_uuid, idp.deviceUUID, 16);
      snprintf(out_pci, 32, "%04x:%02x:%02x.%x", pci.pciDomain, pci.pciBus, pci.pciDevice, pci.pciFunction);
      *has_pci = 1;
      break;
    }
  }
  if (!vk_phys) die("no vulkan device matching %s (%d:%d)", NODE, want_maj, want_min);

  float prio = 1.0f;
  VkDeviceQueueCreateInfo qi = {VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueCount = 1, .pQueuePriorities = &prio};
  const char *exts[] = {
    "VK_KHR_external_memory_fd",
    "VK_EXT_external_memory_dma_buf",
    "VK_EXT_image_drm_format_modifier",
    "VK_EXT_queue_family_foreign",
  };
  VkDeviceCreateInfo di = {
    VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
    .queueCreateInfoCount = 1, .pQueueCreateInfos = &qi,
    .enabledExtensionCount = 4, .ppEnabledExtensionNames = exts,
  };
  VKCK(vkCreateDevice(vk_phys, &di, NULL, &vk_dev));
  vkGetDeviceQueue(vk_dev, 0, 0, &vk_queue);

  VkCommandPoolCreateInfo cpi = {VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT};
  VKCK(vkCreateCommandPool(vk_dev, &cpi, NULL, &vk_cpool));
  VkCommandBufferAllocateInfo cai = {VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = vk_cpool, .commandBufferCount = 1};
  VKCK(vkAllocateCommandBuffers(vk_dev, &cai, &vk_cb));
  VkFenceCreateInfo fi = {VK_STRUCTURE_TYPE_FENCE_CREATE_INFO};
  VKCK(vkCreateFence(vk_dev, &fi, NULL, &vk_fence));

  VkSamplerCreateInfo sci = {VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO, .magFilter = VK_FILTER_NEAREST, .minFilter = VK_FILTER_NEAREST,
                             .addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE, .addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE};
  VKCK(vkCreateSampler(vk_dev, &sci, NULL, &vk_sampler));

  VkDescriptorSetLayoutBinding b[2] = {
    {.binding = 0, .descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, .descriptorCount = 1, .stageFlags = VK_SHADER_STAGE_COMPUTE_BIT},
    {.binding = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .descriptorCount = 1, .stageFlags = VK_SHADER_STAGE_COMPUTE_BIT},
  };
  VkDescriptorSetLayoutCreateInfo dsli = {VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 2, .pBindings = b};
  VKCK(vkCreateDescriptorSetLayout(vk_dev, &dsli, NULL, &vk_dsl));

  VkPushConstantRange pcr = {VK_SHADER_STAGE_COMPUTE_BIT, 0, 16};
  VkPipelineLayoutCreateInfo pli = {VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &vk_dsl,
                                    .pushConstantRangeCount = 1, .pPushConstantRanges = &pcr};
  VKCK(vkCreatePipelineLayout(vk_dev, &pli, NULL, &vk_pl));

  VkShaderModuleCreateInfo smi = {VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(rgb2nv12_spv), .pCode = rgb2nv12_spv};
  VkShaderModule sm;
  VKCK(vkCreateShaderModule(vk_dev, &smi, NULL, &sm));
  VkComputePipelineCreateInfo cpci = {
    VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
    .stage = {VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT, .module = sm, .pName = "main"},
    .layout = vk_pl,
  };
  VKCK(vkCreateComputePipelines(vk_dev, VK_NULL_HANDLE, 1, &cpci, NULL, &vk_pipe));
  vkDestroyShaderModule(vk_dev, sm, NULL);

  VkDescriptorPoolSize dps[2] = {
    {VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, SLOTS * CACHE_MAX},
    {VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, SLOTS * CACHE_MAX},
  };
  VkDescriptorPoolCreateInfo dpi = {VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = SLOTS * CACHE_MAX, .poolSizeCount = 2, .pPoolSizes = dps};
  VKCK(vkCreateDescriptorPool(vk_dev, &dpi, NULL, &vk_dp));
}

static void init_cuda(const uint8_t uuid[16], const char *pci, int has_pci) {
  void *lib = dlopen("libcuda.so.1", RTLD_NOW | RTLD_LOCAL);
  if (!lib) die("dlopen libcuda.so.1: %s", dlerror());
  p_cuInit = (tcuInit *)must_sym(lib, "cuInit");
  p_cuDeviceGetByPCIBusId = (tcuDeviceGetByPCIBusId *)must_sym(lib, "cuDeviceGetByPCIBusId");
  p_cuDeviceGetUuid = (tcuDeviceGetUuid *)dlsym(lib, "cuDeviceGetUuid");
  p_cuDeviceGetUuid_v2 = (tcuDeviceGetUuid_v2 *)dlsym(lib, "cuDeviceGetUuid_v2");
  p_cuCtxCreate = (tcuCtxCreate_v2 *)must_sym(lib, "cuCtxCreate_v2");
  p_cuCtxPushCurrent = (tcuCtxPushCurrent_v2 *)must_sym(lib, "cuCtxPushCurrent_v2");
  p_cuCtxPopCurrent = (tcuCtxPopCurrent_v2 *)must_sym(lib, "cuCtxPopCurrent_v2");
  p_cuImportExternalMemory = (tcuImportExternalMemory *)must_sym(lib, "cuImportExternalMemory");
  p_cuExternalMemoryGetMappedBuffer = (tcuExternalMemoryGetMappedBuffer *)must_sym(lib, "cuExternalMemoryGetMappedBuffer");

  CUCK(p_cuInit(0));
  CUdevice dev = -1;
  if (has_pci && p_cuDeviceGetByPCIBusId(&dev, pci) == CUDA_SUCCESS) {
    // matched by PCI bus id
  } else {
    for (int i = 0; i < 16; i++) {
      CUuuid cu_id;
      CUresult r = p_cuDeviceGetUuid_v2 ? p_cuDeviceGetUuid_v2(&cu_id, i) : (p_cuDeviceGetUuid ? p_cuDeviceGetUuid(&cu_id, i) : CUDA_ERROR_NOT_FOUND);
      if (r != CUDA_SUCCESS) break;
      if (memcmp(cu_id.bytes, uuid, 16) == 0) { dev = i; break; }
    }
  }
  if (dev < 0) die("no CUDA device matching Vulkan device");
  CUCK(p_cuCtxCreate(&cu_ctx, 0, dev));
}

static void init_nvenc(void) {
  void *lib = dlopen("libnvidia-encode.so.1", RTLD_NOW | RTLD_LOCAL);
  if (!lib) die("dlopen libnvidia-encode.so.1: %s", dlerror());

  typedef NVENCSTATUS (NVENCAPI *PFN_MaxVer)(uint32_t *);
  typedef NVENCSTATUS (NVENCAPI *PFN_CreateInst)(NV_ENCODE_API_FUNCTION_LIST *);
  PFN_MaxVer pMaxVer = (PFN_MaxVer)must_sym(lib, "NvEncodeAPIGetMaxSupportedVersion");
  PFN_CreateInst pCreate = (PFN_CreateInst)must_sym(lib, "NvEncodeAPICreateInstance");

  uint32_t max_ver = 0;
  NVCK(pMaxVer(&max_ver));
  uint32_t hdr_ver = ((uint32_t)NVENCAPI_MAJOR_VERSION << 4) | (uint32_t)NVENCAPI_MINOR_VERSION;
  if (max_ver < hdr_ver) {
    die("NVENC driver version %u.%u is older than header %u.%u",
        max_ver >> 4, max_ver & 0xf, NVENCAPI_MAJOR_VERSION, NVENCAPI_MINOR_VERSION);
  }

  nvenc.version = NV_ENCODE_API_FUNCTION_LIST_VER;
  NVCK(pCreate(&nvenc));

  NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS sp = {
    .version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER,
    .deviceType = NV_ENC_DEVICE_TYPE_CUDA,
    .device = cu_ctx,
    .apiVersion = NVENCAPI_VERSION,
  };
  NVCK(nvenc.nvEncOpenEncodeSessionEx(&sp, &nv_enc_sess));

  NV_ENC_PRESET_CONFIG pcfg = {.version = NV_ENC_PRESET_CONFIG_VER, .presetCfg = {.version = NV_ENC_CONFIG_VER}};
  NVCK(nvenc.nvEncGetEncodePresetConfigEx(nv_enc_sess, NV_ENC_CODEC_H264_GUID, NV_ENC_PRESET_P3_GUID,
                                          NV_ENC_TUNING_INFO_HIGH_QUALITY, &pcfg));

  NV_ENC_CONFIG cfg = pcfg.presetCfg;
  cfg.version = NV_ENC_CONFIG_VER;
  cfg.profileGUID = NV_ENC_H264_PROFILE_HIGH_GUID;
  cfg.gopLength = (uint32_t)(2 * FPS);
  cfg.frameIntervalP = 1;
  cfg.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CONSTQP;
  cfg.rcParams.constQP.qpIntra = (uint32_t)QP;
  cfg.rcParams.constQP.qpInterP = (uint32_t)QP;
  cfg.rcParams.constQP.qpInterB = (uint32_t)QP;
  cfg.rcParams.enableAQ = 0;
  cfg.rcParams.enableLookahead = 0;

  NV_ENC_CONFIG_H264 *h264 = &cfg.encodeCodecConfig.h264Config;
  h264->idrPeriod = (uint32_t)(2 * FPS);
  h264->chromaFormatIDC = 1;
  h264->repeatSPSPPS = 1;
  h264->outputAUD = 0;
  h264->h264VUIParameters.videoSignalTypePresentFlag = 1;
  h264->h264VUIParameters.videoFullRangeFlag = 0;
  h264->h264VUIParameters.colourDescriptionPresentFlag = 1;
  h264->h264VUIParameters.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
  h264->h264VUIParameters.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
  h264->h264VUIParameters.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
  h264->h264VUIParameters.bitstreamRestrictionFlag = 1;

  NV_ENC_INITIALIZE_PARAMS ip = {
    .version = NV_ENC_INITIALIZE_PARAMS_VER,
    .encodeGUID = NV_ENC_CODEC_H264_GUID,
    .presetGUID = NV_ENC_PRESET_P3_GUID,
    .encodeWidth = (uint32_t)W,
    .encodeHeight = (uint32_t)H,
    .darWidth = (uint32_t)W,
    .darHeight = (uint32_t)H,
    .frameRateNum = (uint32_t)FPS,
    .frameRateDen = 1,
    .enablePTD = 1,
    .encodeConfig = &cfg,
    .tuningInfo = NV_ENC_TUNING_INFO_HIGH_QUALITY,
  };
  NVCK(nvenc.nvEncInitializeEncoder(nv_enc_sess, &ip));
}

static void init_slots(void) {
  pitch = ALIGN256((uint32_t)W);
  VkDeviceSize buf_sz = (VkDeviceSize)pitch * (VkDeviceSize)(H + H / 2);

  for (int i = 0; i < SLOTS; i++) {
    VkExternalMemoryBufferCreateInfo emb = {VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_BUFFER_CREATE_INFO, .handleTypes = VK_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD_BIT};
    VkBufferCreateInfo bci = {VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .pNext = &emb, .size = buf_sz, .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT};
    VKCK(vkCreateBuffer(vk_dev, &bci, NULL, &slots[i].buf));

    VkMemoryRequirements mr;
    vkGetBufferMemoryRequirements(vk_dev, slots[i].buf, &mr);

    VkMemoryDedicatedAllocateInfo dai = {VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO, .buffer = slots[i].buf};
    VkExportMemoryAllocateInfo emai = {VK_STRUCTURE_TYPE_EXPORT_MEMORY_ALLOCATE_INFO, .pNext = &dai, .handleTypes = VK_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD_BIT};
    VkMemoryAllocateInfo mai = {VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .pNext = &emai, .allocationSize = mr.size,
                                .memoryTypeIndex = find_mem_type(mr.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT)};
    VKCK(vkAllocateMemory(vk_dev, &mai, NULL, &slots[i].mem));
    VKCK(vkBindBufferMemory(vk_dev, slots[i].buf, slots[i].mem, 0));

    int fd = -1;
    VkMemoryGetFdInfoKHR gfi = {VK_STRUCTURE_TYPE_MEMORY_GET_FD_INFO_KHR, .memory = slots[i].mem, .handleType = VK_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD_BIT};
    VKCK(vkGetMemoryFdKHR(vk_dev, &gfi, &fd));

    CUDA_EXTERNAL_MEMORY_HANDLE_DESC hd = {
      .type = CU_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD,
      .handle.fd = fd,
      .size = mr.size,
      .flags = CUDA_EXTERNAL_MEMORY_DEDICATED,
    };
    CUCK(p_cuImportExternalMemory(&slots[i].ext_mem, &hd));
    CUDA_EXTERNAL_MEMORY_BUFFER_DESC bd = {.offset = 0, .size = buf_sz};
    CUCK(p_cuExternalMemoryGetMappedBuffer(&slots[i].dev_ptr, slots[i].ext_mem, &bd));

    NV_ENC_REGISTER_RESOURCE rr = {
      .version = NV_ENC_REGISTER_RESOURCE_VER,
      .resourceType = NV_ENC_INPUT_RESOURCE_TYPE_CUDADEVICEPTR,
      .width = (uint32_t)W,
      .height = (uint32_t)H,
      .pitch = pitch,
      .resourceToRegister = (void *)(uintptr_t)slots[i].dev_ptr,
      .bufferFormat = NV_ENC_BUFFER_FORMAT_NV12,
    };
    NVCK(nvenc.nvEncRegisterResource(nv_enc_sess, &rr));
    slots[i].reg_ptr = rr.registeredResource;

    NV_ENC_CREATE_BITSTREAM_BUFFER cb = {.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER};
    NVCK(nvenc.nvEncCreateBitstreamBuffer(nv_enc_sess, &cb));
    slots[i].bs_buf = cb.bitstreamBuffer;

    VkDescriptorSetLayout layouts[CACHE_MAX];
    for (int j = 0; j < CACHE_MAX; j++) layouts[j] = vk_dsl;
    VkDescriptorSetAllocateInfo dsai = {VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = vk_dp,
                                        .descriptorSetCount = CACHE_MAX, .pSetLayouts = layouts};
    VKCK(vkAllocateDescriptorSets(vk_dev, &dsai, slots[i].dset));
  }
}

static int get_cached_image(int fd, const struct msg *m, uint64_t obj_size) {
  struct stat st;
  if (fstat(fd, &st) < 0) die("fstat dma-buf: %s", strerror(errno));
  for (int i = 0; i < CACHE_MAX; i++) {
    if (cache[i].used && cache[i].ino == st.st_ino && cache[i].modifier == m->modifier &&
        cache[i].stride == m->stride && cache[i].offset == m->offset) {
      cache[i].seq = ++useq;
      return i;
    }
  }
  int idx = -1;
  for (int i = 0; i < CACHE_MAX; i++) if (!cache[i].used) { idx = i; break; }
  if (idx < 0) {
    idx = 0;
    for (int i = 1; i < CACHE_MAX; i++) if (cache[i].seq < cache[idx].seq) idx = i;
    VKCK(vkQueueWaitIdle(vk_queue));
    vkDestroyImageView(vk_dev, cache[idx].view, NULL);
    vkDestroyImage(vk_dev, cache[idx].img, NULL);
    vkFreeMemory(vk_dev, cache[idx].mem, NULL);
    close(cache[idx].fd);
    cache[idx].used = 0;
  }

  // keep_fd pins the inode for the cache key; vk_fd belongs to Vulkan once the import worked.
  int keep_fd = fcntl(fd, F_DUPFD_CLOEXEC, 0), vk_fd = fcntl(fd, F_DUPFD_CLOEXEC, 0);
  if (keep_fd < 0 || vk_fd < 0) die("fcntl F_DUPFD_CLOEXEC: %s", strerror(errno));

  VkSubresourceLayout sl = {.offset = m->offset, .rowPitch = m->stride};
  VkImageDrmFormatModifierExplicitCreateInfoEXT me = {
    VK_STRUCTURE_TYPE_IMAGE_DRM_FORMAT_MODIFIER_EXPLICIT_CREATE_INFO_EXT,
    .drmFormatModifier = m->modifier, .drmFormatModifierPlaneCount = 1, .pPlaneLayouts = &sl,
  };
  VkExternalMemoryImageCreateInfo xe = {
    VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_IMAGE_CREATE_INFO, .pNext = &me,
    .handleTypes = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
  };
  VkImageCreateInfo im = {
    VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .pNext = &xe,
    .imageType = VK_IMAGE_TYPE_2D, .format = VK_FORMAT_B8G8R8A8_UNORM,
    .extent = {(uint32_t)W, (uint32_t)(H + 1), 1}, .mipLevels = 1, .arrayLayers = 1, .samples = 1,
    .tiling = VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT,
    .usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_STORAGE_BIT,
  };
  VkImage img;
  VKCK(vkCreateImage(vk_dev, &im, NULL, &img));

  VkMemoryFdPropertiesKHR fp = {VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR};
  VKCK(vkGetMemoryFdPropertiesKHR(vk_dev, VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT, keep_fd, &fp));
  VkMemoryRequirements mr;
  vkGetImageMemoryRequirements(vk_dev, img, &mr);
  uint32_t bits = mr.memoryTypeBits & fp.memoryTypeBits;

  VkMemoryDedicatedAllocateInfo de = {VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO, .image = img};
  VkImportMemoryFdInfoKHR ifd = {
    VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR, .pNext = &de,
    .handleType = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT, .fd = vk_fd,
  };
  VkMemoryAllocateInfo ia = {
    VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .pNext = &ifd,
    .allocationSize = obj_size, .memoryTypeIndex = bits ? (uint32_t)__builtin_ctz(bits) : 0,
  };
  VkDeviceMemory mem;
  VKCK(vkAllocateMemory(vk_dev, &ia, NULL, &mem));
  VKCK(vkBindImageMemory(vk_dev, img, mem, 0));

  VkImageViewCreateInfo ivci = {
    VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO, .image = img, .viewType = VK_IMAGE_VIEW_TYPE_2D,
    .format = VK_FORMAT_B8G8R8A8_UNORM, .subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1},
  };
  VkImageView view;
  VKCK(vkCreateImageView(vk_dev, &ivci, NULL, &view));

  cache[idx] = (CacheEntry){
    .used = 1, .ino = st.st_ino, .modifier = m->modifier,
    .stride = m->stride, .offset = m->offset, .fd = keep_fd,
    .seq = ++useq, .img = img, .mem = mem, .view = view,
  };
  for (int s = 0; s < SLOTS; s++) {
    VkDescriptorImageInfo dii = {.sampler = vk_sampler, .imageView = view, .imageLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL};
    VkDescriptorBufferInfo dbi = {.buffer = slots[s].buf, .offset = 0, .range = VK_WHOLE_SIZE};
    VkWriteDescriptorSet w[2] = {
      {VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = slots[s].dset[idx], .dstBinding = 0, .descriptorCount = 1,
       .descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, .pImageInfo = &dii},
      {VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = slots[s].dset[idx], .dstBinding = 1, .descriptorCount = 1,
       .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &dbi},
    };
    vkUpdateDescriptorSets(vk_dev, 2, w, 0, NULL);
  }
  return idx;
}

static void collect_frame(uint32_t idx) {
  Slot *s = &slots[idx % SLOTS];
  NV_ENC_LOCK_BITSTREAM lb = {.version = NV_ENC_LOCK_BITSTREAM_VER, .outputBitstream = s->bs_buf};
  NVCK(nvenc.nvEncLockBitstream(nv_enc_sess, &lb));
  sink_write(lb.bitstreamBufferPtr, lb.bitstreamSizeInBytes);
  NVCK(nvenc.nvEncUnlockBitstream(nv_enc_sess, s->bs_buf));
  NVCK(nvenc.nvEncUnmapInputResource(nv_enc_sess, s->mapped_ptr));
  s->mapped_ptr = NULL;
  npk++;
}

static void handle_frame(const struct msg *m, int fd) {
  double t0 = now_ms();
  struct pollfd pf = {fd, POLLIN, 0};
  int pr = 0;
  for (;;) {
    int rem = 2000 - (int)(now_ms() - t0);
    if (rem <= 0) { pr = 0; break; }
    pr = poll(&pf, 1, rem);
    if (pr >= 0 || errno != EINTR) break;
  }
  if (pr <= 0 || !(pf.revents & POLLIN)) die("dma-buf fence timeout");
  double t = now_ms();
  t_fence += t - t0;
  t0 = t;

  off_t real = lseek(fd, 0, SEEK_END);
  uint64_t obj_size = (real > 0) ? (uint64_t)real : m->size;
  if ((uint64_t)m->offset + (uint64_t)m->stride * (uint64_t)(H + 1) > obj_size) die("dma-buf frame out of bounds");

  int cidx = get_cached_image(fd, m, obj_size);
  uint32_t idx = nin++;
  Slot *s = &slots[idx % SLOTS];

  VKCK(vkResetCommandBuffer(vk_cb, 0));
  VkCommandBufferBeginInfo cbi = {VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT};
  VKCK(vkBeginCommandBuffer(vk_cb, &cbi));

  VkImageMemoryBarrier b_acq = {
    VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
    .srcAccessMask = 0, .dstAccessMask = VK_ACCESS_SHADER_READ_BIT,
    .oldLayout = VK_IMAGE_LAYOUT_GENERAL, .newLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
    .srcQueueFamilyIndex = VK_QUEUE_FAMILY_FOREIGN_EXT, .dstQueueFamilyIndex = 0,
    .image = cache[cidx].img, .subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1},
  };
  vkCmdPipelineBarrier(vk_cb, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, 0, 0, NULL, 0, NULL, 1, &b_acq);

  vkCmdBindPipeline(vk_cb, VK_PIPELINE_BIND_POINT_COMPUTE, vk_pipe);
  vkCmdBindDescriptorSets(vk_cb, VK_PIPELINE_BIND_POINT_COMPUTE, vk_pl, 0, 1, &s->dset[cidx], 0, NULL);
  uint32_t pc[4] = {(uint32_t)W, (uint32_t)H, pitch, pitch * (uint32_t)H};
  vkCmdPushConstants(vk_cb, vk_pl, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof(pc), pc);
  vkCmdDispatch(vk_cb, ((uint32_t)W + 31u) / 32u, ((uint32_t)H + 15u) / 16u, 1);

  VkImageMemoryBarrier b_rel = {
    VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
    .srcAccessMask = VK_ACCESS_SHADER_READ_BIT, .dstAccessMask = 0,
    .oldLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL, .newLayout = VK_IMAGE_LAYOUT_GENERAL,
    .srcQueueFamilyIndex = 0, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_FOREIGN_EXT,
    .image = cache[cidx].img, .subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1},
  };
  vkCmdPipelineBarrier(vk_cb, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT, 0, 0, NULL, 0, NULL, 1, &b_rel);
  VKCK(vkEndCommandBuffer(vk_cb));

  VkSubmitInfo su = {VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &vk_cb};
  VKCK(vkQueueSubmit(vk_queue, 1, &su, vk_fence));
  VKCK(vkWaitForFences(vk_dev, 1, &vk_fence, VK_TRUE, UINT64_MAX));
  VKCK(vkResetFences(vk_dev, 1, &vk_fence));
  close(fd);

  double t1 = now_ms();
  t_vpp += t1 - t0;
  if (proven) reply(R_RELEASED, 1, 0, NULL);

  NV_ENC_MAP_INPUT_RESOURCE mir = {.version = NV_ENC_MAP_INPUT_RESOURCE_VER, .registeredResource = s->reg_ptr};
  NVCK(nvenc.nvEncMapInputResource(nv_enc_sess, &mir));
  s->mapped_ptr = mir.mappedResource;

  NV_ENC_PIC_PARAMS pp = {
    .version = NV_ENC_PIC_PARAMS_VER,
    .inputWidth = (uint32_t)W, .inputHeight = (uint32_t)H, .inputPitch = pitch,
    .encodePicFlags = force_idr ? (NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS) : 0,
    .frameIdx = idx,
    .inputBuffer = s->mapped_ptr,
    .outputBitstream = s->bs_buf,
    .bufferFmt = NV_ENC_BUFFER_FORMAT_NV12,
    .pictureStruct = NV_ENC_PIC_STRUCT_FRAME,
  };
  force_idr = 0;
  NVCK(nvenc.nvEncEncodePicture(nv_enc_sess, &pp));

  if (!proven) {
    collect_frame(npk);
    proven = 1;
    reply(R_RELEASED, 1, 0, NULL);
  } else if (nin - npk >= SLOTS) {
    collect_frame(npk);
  }
  t_enc += now_ms() - t1;
}

int main(int c, char **v) {
  if (c < 7) return 2;
  W = atoi(v[1]); H = atoi(v[2]); FPS = atoi(v[3]); QP = atoi(v[4]);
  if (W < 16 || H < 16 || (W | H) & 1 || FPS < 1 || QP < 0 || QP > 51) die("bad size, fps or qp");
  NODE = v[6];

  arc_log = getenv("SEEK2MP4_ARC_HELPER_LOG");
  struct timeval tv = {10, 0};
  setsockopt(3, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
  signal(SIGPIPE, SIG_IGN);
  signal(SIGSEGV, onsig);
  signal(SIGABRT, onsig);
  signal(SIGBUS, onsig);

  uint8_t uuid[16]; char pci[32]; int has_pci = 0;
  init_vulkan(uuid, pci, &has_pci);
  init_cuda(uuid, pci, has_pci);
  init_nvenc();
  init_slots();
  reply(R_READY, 0, 0, NULL);

  for (;;) {
    struct msg m;
    char cb[CMSG_SPACE(sizeof(int))];
    struct iovec io = {&m, sizeof m};
    struct msghdr h = {.msg_iov = &io, .msg_iovlen = 1, .msg_control = cb, .msg_controllen = sizeof cb};
    ssize_t n = recvmsg(3, &h, MSG_CMSG_CLOEXEC);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    int fd = -1;
    for (struct cmsghdr *q = CMSG_FIRSTHDR(&h); q; q = CMSG_NXTHDR(&h, q)) {
      if (q->cmsg_type == SCM_RIGHTS) memcpy(&fd, CMSG_DATA(q), sizeof fd);
    }
    if (m.type == M_BEGIN) {
      while (npk < nin) collect_frame(npk);
      sink_close();
      sink_open(m.path);
      nin = npk = 0;
      t_vpp = t_enc = t_fence = 0;
      force_idr = 1;
    } else if (m.type == M_FRAME) {
      handle_frame(&m, fd);
    } else if (m.type == M_FINISH) {
      double t = now_ms();
      while (npk < nin) collect_frame(npk);
      sink_close();
      t_enc += now_ms() - t;
      if (arc_log) {
        FILE *x = fopen(arc_log, "a");
        if (x) {
          double d = nin ? (double)nin : 1.0;
          fprintf(x, "pid %d frames %u fence %.1f vpp %.1f enc %.1f ms/frame\n",
                  getpid(), nin, t_fence / d, t_vpp / d, t_enc / d);
          fclose(x);
        }
      }
      reply(R_FINISHED, nin, npk, NULL);
    }
  }
  return 0;
}
