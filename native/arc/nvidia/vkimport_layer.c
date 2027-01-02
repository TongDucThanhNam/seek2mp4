#define VK_NO_PROTOTYPES
#include <vulkan/vulkan.h>
#include <vulkan/vk_layer.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MAX_SLOTS 64
#define MAX_STACK_NODES 16

typedef struct {
    void *key;
    PFN_vkGetInstanceProcAddr next_gipa;
    PFN_vkDestroyInstance next_destroy;
} InstanceSlot;

typedef struct {
    void *key;
    PFN_vkGetDeviceProcAddr next_gdpa;
    PFN_vkDestroyDevice next_destroy;
    PFN_vkAllocateMemory next_alloc;
    PFN_vkCreateShaderModule next_shader;
    atomic_uint_fast64_t removals;
} DeviceSlot;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static InstanceSlot g_instances[MAX_SLOTS];
static DeviceSlot g_devices[MAX_SLOTS];
static atomic_bool g_logged_first = false;

static void log_line(const char *msg, uint64_t count) {
    const char *path = getenv("SEEK2MP4_VKLAYER_LOG");
    if (!path || !path[0]) return;
    FILE *f = fopen(path, "a");
    if (!f) return;
    fprintf(f, "[pid=%ld] %s count=%llu\n", (long)getpid(), msg, (unsigned long long)count);
    fclose(f);
}

static InstanceSlot *find_instance(void *key) {
    for (int i = 0; i < MAX_SLOTS; ++i)
        if (g_instances[i].key == key) return &g_instances[i];
    return NULL;
}

static DeviceSlot *find_device(void *key) {
    for (int i = 0; i < MAX_SLOTS; ++i)
        if (g_devices[i].key == key) return &g_devices[i];
    return NULL;
}

static void *find_link_info(const void *pNext, VkStructureType stype) {
    for (const VkBaseInStructure *c = pNext; c; c = c->pNext) {
        if (c->sType == stype && ((const VkLayerInstanceCreateInfo *)c)->function == VK_LAYER_LINK_INFO)
            return (void *)c;
    }
    return NULL;
}

static VKAPI_ATTR VkResult VKAPI_CALL vkimport_CreateInstance(
    const VkInstanceCreateInfo *pCreateInfo, const VkAllocationCallbacks *pAllocator, VkInstance *pInstance) {
    VkLayerInstanceCreateInfo *link = find_link_info(pCreateInfo->pNext, VK_STRUCTURE_TYPE_LOADER_INSTANCE_CREATE_INFO);
    if (!link || !link->u.pLayerInfo) return VK_ERROR_INITIALIZATION_FAILED;
    PFN_vkGetInstanceProcAddr next_gipa = link->u.pLayerInfo->pfnNextGetInstanceProcAddr;
    link->u.pLayerInfo = link->u.pLayerInfo->pNext;

    PFN_vkCreateInstance next_create = (PFN_vkCreateInstance)next_gipa(VK_NULL_HANDLE, "vkCreateInstance");
    if (!next_create) return VK_ERROR_INITIALIZATION_FAILED;
    VkResult res = next_create(pCreateInfo, pAllocator, pInstance);
    if (res != VK_SUCCESS) return res;

    pthread_mutex_lock(&g_lock);
    InstanceSlot *slot = find_instance(NULL);
    if (slot) {
        slot->key = *(void **)*pInstance;
        slot->next_gipa = next_gipa;
        slot->next_destroy = (PFN_vkDestroyInstance)next_gipa(*pInstance, "vkDestroyInstance");
    }
    pthread_mutex_unlock(&g_lock);
    return slot ? VK_SUCCESS : VK_ERROR_OUT_OF_HOST_MEMORY;
}

static VKAPI_ATTR void VKAPI_CALL vkimport_DestroyInstance(
    VkInstance instance, const VkAllocationCallbacks *pAllocator) {
    if (!instance) return;
    pthread_mutex_lock(&g_lock);
    InstanceSlot *slot = find_instance(*(void **)instance);
    PFN_vkDestroyInstance next_destroy = slot ? slot->next_destroy : NULL;
    if (slot) memset(slot, 0, sizeof(*slot));
    pthread_mutex_unlock(&g_lock);
    if (next_destroy) next_destroy(instance, pAllocator);
}

static VKAPI_ATTR VkResult VKAPI_CALL vkimport_CreateDevice(
    VkPhysicalDevice physicalDevice, const VkDeviceCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkDevice *pDevice) {
    VkLayerDeviceCreateInfo *link = find_link_info(pCreateInfo->pNext, VK_STRUCTURE_TYPE_LOADER_DEVICE_CREATE_INFO);
    if (!link || !link->u.pLayerInfo) return VK_ERROR_INITIALIZATION_FAILED;
    PFN_vkGetInstanceProcAddr next_gipa = link->u.pLayerInfo->pfnNextGetInstanceProcAddr;
    PFN_vkGetDeviceProcAddr next_gdpa = link->u.pLayerInfo->pfnNextGetDeviceProcAddr;
    link->u.pLayerInfo = link->u.pLayerInfo->pNext;

    PFN_vkCreateDevice next_create = (PFN_vkCreateDevice)next_gipa(VK_NULL_HANDLE, "vkCreateDevice");
    if (!next_create) return VK_ERROR_INITIALIZATION_FAILED;
    VkResult res = next_create(physicalDevice, pCreateInfo, pAllocator, pDevice);
    if (res != VK_SUCCESS) return res;

    pthread_mutex_lock(&g_lock);
    DeviceSlot *slot = find_device(NULL);
    if (slot) {
        slot->key = *(void **)*pDevice;
        slot->next_gdpa = next_gdpa;
        slot->next_destroy = (PFN_vkDestroyDevice)next_gdpa(*pDevice, "vkDestroyDevice");
        slot->next_alloc = (PFN_vkAllocateMemory)next_gdpa(*pDevice, "vkAllocateMemory");
        slot->next_shader = (PFN_vkCreateShaderModule)next_gdpa(*pDevice, "vkCreateShaderModule");
        atomic_init(&slot->removals, 0);
    }
    pthread_mutex_unlock(&g_lock);
    return slot ? VK_SUCCESS : VK_ERROR_OUT_OF_HOST_MEMORY;
}

static VKAPI_ATTR void VKAPI_CALL vkimport_DestroyDevice(
    VkDevice device, const VkAllocationCallbacks *pAllocator) {
    if (!device) return;
    pthread_mutex_lock(&g_lock);
    DeviceSlot *slot = find_device(*(void **)device);
    PFN_vkDestroyDevice next_destroy = slot ? slot->next_destroy : NULL;
    uint64_t count = slot ? atomic_load(&slot->removals) : 0;
    if (slot) memset(slot, 0, sizeof(*slot));
    pthread_mutex_unlock(&g_lock);
    log_line("vkDestroyDevice", count);
    if (next_destroy) next_destroy(device, pAllocator);
}

typedef union {
    VkBaseOutStructure base;
    VkMemoryDedicatedAllocateInfo dedicated;
    VkImportMemoryFdInfoKHR import_fd;
    VkMemoryAllocateFlagsInfo flags;
    VkMemoryPriorityAllocateInfoEXT priority;
    VkMemoryOpaqueCaptureAddressAllocateInfo opaque;
} StackNode;

static bool copy_known_node(StackNode *dst, const VkBaseInStructure *src) {
    switch (src->sType) {
    case VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO: memcpy(&dst->dedicated, src, sizeof(dst->dedicated)); return true;
    case VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR: memcpy(&dst->import_fd, src, sizeof(dst->import_fd)); return true;
    case VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_FLAGS_INFO: memcpy(&dst->flags, src, sizeof(dst->flags)); return true;
    case VK_STRUCTURE_TYPE_MEMORY_PRIORITY_ALLOCATE_INFO_EXT: memcpy(&dst->priority, src, sizeof(dst->priority)); return true;
    case VK_STRUCTURE_TYPE_MEMORY_OPAQUE_CAPTURE_ADDRESS_ALLOCATE_INFO: memcpy(&dst->opaque, src, sizeof(dst->opaque)); return true;
    default: return false;
    }
}

static VKAPI_ATTR VkResult VKAPI_CALL vkimport_AllocateMemory(
    VkDevice device, const VkMemoryAllocateInfo *pAllocateInfo,
    const VkAllocationCallbacks *pAllocator, VkDeviceMemory *pMemory) {
    pthread_mutex_lock(&g_lock);
    DeviceSlot *slot = find_device(*(void **)device);
    PFN_vkAllocateMemory next_alloc = slot ? slot->next_alloc : NULL;
    pthread_mutex_unlock(&g_lock);
    if (!next_alloc) return VK_ERROR_INITIALIZATION_FAILED;

    bool has_dmabuf_import = false;
    const VkBaseInStructure *export_node = NULL;
    for (const VkBaseInStructure *n = pAllocateInfo->pNext; n; n = n->pNext) {
        if (n->sType == VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR) {
            const VkImportMemoryFdInfoKHR *imp = (const VkImportMemoryFdInfoKHR *)n;
            if (imp->handleType == VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT && imp->fd >= 0)
                has_dmabuf_import = true;
        } else if (n->sType == VK_STRUCTURE_TYPE_EXPORT_MEMORY_ALLOCATE_INFO && !export_node) {
            export_node = n;
        }
    }
    if (!has_dmabuf_import || !export_node)
        return next_alloc(device, pAllocateInfo, pAllocator, pMemory);

    // Copy prefix nodes onto the stack so we never mutate the caller's const chain.
    StackNode nodes[MAX_STACK_NODES];
    int count = 0;
    for (const VkBaseInStructure *n = pAllocateInfo->pNext; n != export_node; n = n->pNext) {
        if (count >= MAX_STACK_NODES || !copy_known_node(&nodes[count], n))
            return next_alloc(device, pAllocateInfo, pAllocator, pMemory);
        if (count > 0) nodes[count - 1].base.pNext = &nodes[count].base;
        count++;
    }
    VkMemoryAllocateInfo alloc_copy = *pAllocateInfo;
    if (count > 0) {
        nodes[count - 1].base.pNext = (VkBaseOutStructure *)export_node->pNext;
        alloc_copy.pNext = &nodes[0];
    } else {
        alloc_copy.pNext = export_node->pNext;
    }
    uint64_t total = atomic_fetch_add(&slot->removals, 1) + 1;
    if (!atomic_exchange(&g_logged_first, true)) log_line("first_export_removed", total);
    return next_alloc(device, &alloc_copy, pAllocator, pMemory);
}

// Float arithmetic whose result the driver may fuse or reorder (SPIR-V opcode numbers).
static bool is_float_arithmetic(uint32_t op) {
    return op == 127 || op == 129 || op == 131 || op == 133 || op == 136 || op == 140 || op == 141 || (op >= 142 && op <= 148);
}

// Decorates every float operation with NoContraction, as `precise` does in GLSL. Without it the driver computes the same
// value differently in two places of a shader, and noise built on fract(x * big) tears into blocks.
static uint32_t *without_contraction(const uint32_t *code, size_t words, size_t *out_words) {
    if (words < 5 || code[0] != 0x07230203u) return NULL;
    size_t insert = 0, count = 0, bound = code[3];
    if (bound > words * 4) return NULL;
    bool *done = calloc(bound, 1); // decorated by the page's own "precise"
    if (!done) return NULL;
    for (size_t i = 5; i < words;) {
        uint32_t len = code[i] >> 16, op = code[i] & 0xffffu;
        if (len == 0 || i + len > words) { free(done); return NULL; }
        if (op == 71 && len == 3 && code[i + 2] == 42u && code[i + 1] < bound) done[code[i + 1]] = true;
        // Annotations (71-75, 332, 5632, 5633) come right before types and constants (19-52) and global variables (59).
        if (!insert && ((op >= 71 && op <= 75) || op == 332 || op == 5632 || op == 5633 || (op >= 19 && op <= 52) || op == 59)) insert = i;
        if (is_float_arithmetic(op) && len >= 3 && code[i + 2] < bound && !done[code[i + 2]]) count++;
        i += len;
    }
    uint32_t *out = insert && count ? malloc((words + count * 3) * sizeof(*out)) : NULL;
    if (!out) { free(done); return NULL; }
    memcpy(out, code, insert * sizeof(*out));
    size_t w = insert;
    for (size_t i = insert; i < words; i += code[i] >> 16) {
        if (!is_float_arithmetic(code[i] & 0xffffu) || (code[i] >> 16) < 3 || code[i + 2] >= bound || done[code[i + 2]]) continue;
        out[w++] = (3u << 16) | 71u; // OpDecorate <result> NoContraction
        out[w++] = code[i + 2];
        out[w++] = 42u;
    }
    memcpy(out + w, code + insert, (words - insert) * sizeof(*out));
    *out_words = w + words - insert;
    free(done);
    return out;
}

static VKAPI_ATTR VkResult VKAPI_CALL vkimport_CreateShaderModule(
    VkDevice device, const VkShaderModuleCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkShaderModule *pShaderModule) {
    pthread_mutex_lock(&g_lock);
    DeviceSlot *slot = find_device(*(void **)device);
    PFN_vkCreateShaderModule next_shader = slot ? slot->next_shader : NULL;
    pthread_mutex_unlock(&g_lock);
    if (!next_shader) return VK_ERROR_INITIALIZATION_FAILED;
    VkShaderModuleCreateInfo info = *pCreateInfo;
    size_t words = 0;
    uint32_t *code = without_contraction(pCreateInfo->pCode, pCreateInfo->codeSize / 4, &words);
    if (code) {
        info.pCode = code;
        info.codeSize = words * 4;
    }
    VkResult res = next_shader(device, &info, pAllocator, pShaderModule);
    free(code);
    return res;
}

static VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vkimport_GetDeviceProcAddr(VkDevice device, const char *pName) {
    if (strcmp(pName, "vkGetDeviceProcAddr") == 0) return (PFN_vkVoidFunction)vkimport_GetDeviceProcAddr;
    if (strcmp(pName, "vkDestroyDevice") == 0) return (PFN_vkVoidFunction)vkimport_DestroyDevice;
    if (strcmp(pName, "vkAllocateMemory") == 0) return (PFN_vkVoidFunction)vkimport_AllocateMemory;
    if (strcmp(pName, "vkCreateShaderModule") == 0) return (PFN_vkVoidFunction)vkimport_CreateShaderModule;
    pthread_mutex_lock(&g_lock);
    DeviceSlot *slot = device ? find_device(*(void **)device) : NULL;
    PFN_vkGetDeviceProcAddr next_gdpa = slot ? slot->next_gdpa : NULL;
    pthread_mutex_unlock(&g_lock);
    return next_gdpa ? next_gdpa(device, pName) : NULL;
}

static VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vkimport_GetInstanceProcAddr(VkInstance instance, const char *pName) {
    if (strcmp(pName, "vkGetInstanceProcAddr") == 0) return (PFN_vkVoidFunction)vkimport_GetInstanceProcAddr;
    if (strcmp(pName, "vkCreateInstance") == 0) return (PFN_vkVoidFunction)vkimport_CreateInstance;
    if (strcmp(pName, "vkDestroyInstance") == 0) return (PFN_vkVoidFunction)vkimport_DestroyInstance;
    if (strcmp(pName, "vkCreateDevice") == 0) return (PFN_vkVoidFunction)vkimport_CreateDevice;
    if (strcmp(pName, "vkGetDeviceProcAddr") == 0) return (PFN_vkVoidFunction)vkimport_GetDeviceProcAddr;
    if (strcmp(pName, "vkDestroyDevice") == 0) return (PFN_vkVoidFunction)vkimport_DestroyDevice;
    if (strcmp(pName, "vkAllocateMemory") == 0) return (PFN_vkVoidFunction)vkimport_AllocateMemory;
    if (strcmp(pName, "vkCreateShaderModule") == 0) return (PFN_vkVoidFunction)vkimport_CreateShaderModule;
    pthread_mutex_lock(&g_lock);
    InstanceSlot *slot = instance ? find_instance(*(void **)instance) : NULL;
    PFN_vkGetInstanceProcAddr next_gipa = slot ? slot->next_gipa : NULL;
    pthread_mutex_unlock(&g_lock);
    return next_gipa ? next_gipa(instance, pName) : NULL;
}

__attribute__((visibility("default")))
VKAPI_ATTR VkResult VKAPI_CALL vkNegotiateLoaderLayerInterfaceVersion(VkNegotiateLayerInterface *pVersionStruct) {
    if (!pVersionStruct || pVersionStruct->sType != LAYER_NEGOTIATE_INTERFACE_STRUCT)
        return VK_ERROR_INITIALIZATION_FAILED;
    if (pVersionStruct->loaderLayerInterfaceVersion > 2) pVersionStruct->loaderLayerInterfaceVersion = 2;
    pVersionStruct->pfnGetInstanceProcAddr = vkimport_GetInstanceProcAddr;
    pVersionStruct->pfnGetDeviceProcAddr = vkimport_GetDeviceProcAddr;
    pVersionStruct->pfnGetPhysicalDeviceProcAddr = NULL;
    return VK_SUCCESS;
}
