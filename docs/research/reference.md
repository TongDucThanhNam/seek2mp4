# 10. Phụ lục

[← Mục lục](../PERFORMANCE-RESEARCH.md)

## 10.1. Biến môi trường để A/B

| Biến | Tác dụng |
| --- | --- |
| `SEEK2MP4_CHROMIUM_ARGS` | Thêm cờ Chromium (cách nhau bằng dấu cách) |
| `SEEK2MP4_SHM_CAPTURE=0` | Backend CPU trên Linux x64: lấy frame qua sự kiện `paint` thay vì đọc shared memory của Chromium (vòng 61) |
| `SEEK2MP4_HIDE_HALF_SEEKS=0` | Giữ marker của frame trước trong lúc `window.seek` bất đồng bộ chưa xong, như cách cũ: frame trước có thể bị chụp với nửa trạng thái của frame sau |
| `SEEK2MP4_PAINT_RATE` | Ghi đè paint rate OSR (mặc định 720 Hz non-atlas / 480 Hz atlas / 240 Hz khi canvas-to-canvas + `sub=1` / 360 Hz khi WebGL + `activeWorkers >= 3` + `sub=1`) |
| `SEEK2MP4_MAX_IN_FLIGHT` | Số subframe đang trong ống |
| `SEEK2MP4_BACKEND=webgl` | Ép dùng đường WebGL2 `acc.html` cũ |
| `SEEK2MP4_NVENC=ffmpeg` | D3D11 YUV420p → FFmpeg thay vì Direct NVENC |
| `SEEK2MP4_NVENC_PRESET=p1..p7` | Ghi đè preset NVENC |
| `SEEK2MP4_NVENC_TUNING=hq\|ll\|ull` | Tuning NVENC |
| `SEEK2MP4_NVENC_ENGINES=<n>` | Ghi đè số nhân NVENC phát hiện được |
| `SEEK2MP4_NVENC_SYNC=0\|1\|2` | Đồng bộ NVENC: `Flush` GPU-GPU (mặc định) / `ID3D11Fence` / Query cũ |
| `SEEK2MP4_NVOF_PERF=slow\|medium\|fast` | Mức OFA (mặc định theo preset) |
| `SEEK2MP4_NVOF_SYNC`, `SEEK2MP4_NVOF_IN_SYNC` | Cách đồng bộ đầu vào/đầu ra NVOF |
| `SEEK2MP4_NVOF_LOCK=1` | Bật lại khoá toàn cục quanh `nvOFExecute` |
| `SEEK2MP4_NVOF_DIRECT_COMP=0` | Tắt composite thẳng vào `ofFrameTex` |
| `SEEK2MP4_DEV_LOCK=1` | Bật lại `devMtx` trên đường nóng OFA/NVENC |
| `SEEK2MP4_MKDEV=1` | Đọc marker trên device D3D11 riêng |
| `SEEK2MP4_PIPELINED_MARKERS=1` | Ring marker 8 slot + fence |
| `SEEK2MP4_ASYNC_GPU=0\|1`, `SEEK2MP4_ASYNC_PAINT` | Bật/tắt `gpuThread` / paint bất đồng bộ |
| `SEEK2MP4_NATIVE_VIDEO=0\|1` | Giải mã `<video>` bằng NVDEC native hay WebCodecs |
| `SEEK2MP4_MUX=ffmpeg\|memory` | Ép đường mux cũ |
| `SEEK2MP4_FF_OVERLAP=<n>` | Số ffmpeg của segment trước còn được chạy khi segment mới bắt đầu (mặc định 1 với `h264_qsv` và với libx264 trên capture GPU của macOS, 0 với encoder khác; `h264_nvenc` luôn 0) |
| `SEEK2MP4_MAC_WORKERS=0` | Capture GPU của macOS: dùng công thức worker chung của backend CPU thay vì 1 worker mỗi 3 nhân |
| `SEEK2MP4_MAC_NATIVE=0` | Capture GPU của macOS: chép IOSurface ra Buffer rồi đổi màu bằng WASM, thay vì giữ ánh xạ surface và đổi màu tại chỗ bằng NEON |
| `SEEK2MP4_YUV_BACKLOG_MB` | Trần bộ đệm frame đọc về đang chờ ffmpeg khi chồng ffmpeg bật (mặc định 256) |
| `SEEK2MP4_AMF=0` | `0`: tắt Direct AMF (`amfrt64.dll`) trên AMD, quay về Media Foundation (`AMDh264Encoder`) |
| `SEEK2MP4_MF=0\|1` | `0`: tắt cả Direct AMF (`amfrt64.dll`) lẫn Media Foundation (Intel QuickSync / AMD `AMDh264Encoder`) để encode qua ffmpeg (mặc định bật) |
| `SEEK2MP4_MF_LOWPOWER=0` | Direct QuickSync: dùng encoder chính (motion search trên EU của engine 3D) thay cho low-power (VDENC, mặc định khi driver hỗ trợ) |
| `SEEK2MP4_MF_TRACE=<file>` | Ghi `segment frame hash` (FNV) của mọi frame NV12 đưa vào MFT, để tách lệch do capture với lệch do encoder |
| `SEEK2MP4_GPU_RASTER=0\|1` | Ép tắt / bật GPU rasterization của Chromium (mặc định tắt trên GPU Intel) |
| `SEEK2MP4_MUX_RAM_MB` | Ngưỡng RAM trước khi spill SHM ra đĩa (mặc định 512) |
| `SEEK2MP4_CMAF_SEGMENT_SHM` | 1 SHM cho cả segment ở live fMP4 |
| `SEEK2MP4_MULTI_PROCESS=0\|1` | Ép shared-host (`0`) hoặc multi-process (`1`); mặc định multi-process khi `workers >= 2` |
| `SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0` | Tắt miễn hạ cấp `maxScaleRatio` (`1,25×`) cho phần tử nội dung mượt trong `--composite-transforms` (quay lại hành vi hạ cấp như chữ/ảnh) |
| `SEEK2MP4_VT_FAST_FF=0` | Tắt bước đồng bộ fast-forward VT và hoãn `fillStyle`/`strokeStyle`/path Canvas 2D trong fast-forward (trùng byte) |
| `SEEK2MP4_VT_SCHED=0` | Tắt lập lịch nhận biết VT (nối tiếp worker ấm `k → k+1`, reload chọn lọc không chặn, và phát ngược `startFrame` cho tác vụ VT 1 đợt; trùng byte) |
| `SEEK2MP4_MEM_METRICS=1` | Bật lại `app.getAppMetrics()` mỗi segment |
| `SEEK2MP4_GPU_CAPS_CACHE=0` | Tắt tái sử dụng `gpuCaps` lưu trong trạng thái `setup` (ép đo trực tiếp D3D11/NVENC/NVML) |
| `SEEK2MP4_DURATION_WORKER_CAP=0` | Tắt giới hạn worker theo độ dài clip ngắn (`<= 4 s → 1`, `<= 8 s → 2`) trên `render()` một lần |
| `SEEK2MP4_DETACH_EXIT=0` | Bắt CLI một lần chờ Electron tắt hẳn ở mức OS trước khi thoát |
| `SEEK2MP4_ASYNC_INIT=0` | Chạy `addon.init()` đồng bộ trên main thread Electron thay vì `napi_create_async_work` |
| `SEEK2MP4_TOBLOB_FAST=0` | Tắt đường nhanh `HTMLCanvasElement.prototype.toBlob` và `OffscreenCanvas.prototype.convertToBlob` (`toDataURL → Blob`), uỷ quyền về Chromium nguyên bản (vẫn được bơm idle hỗ trợ lúc tải trang) |
| `SEEK2MP4_IDLE_PUMP=0` | Tắt bơm chu kỳ rảnh OSR 20 Hz theo nhu cầu trong lúc tải trang / `window.ready` cho `requestIdleCallback`, `OffscreenCanvas.convertToBlob` uỷ quyền và `toBlob` uỷ quyền |
| `SEEK2MP4_RIC_CAPTURE=0` | Tắt phân phát macrotask tất định cho `requestIdleCallback` trong lúc chụp / `window.seek(t)` (uỷ quyền thẳng về `requestIdleCallback` nguyên bản) |
| `SEEK2MP4_EAGER_IMAGES=0` | Tắt tự động chuyển `<img loading="lazy">` sang `loading="eager"` và chờ `img.decode()` (tối đa 5 s) trước khi chụp |
| `SEEK2MP4_VIDEO_SOURCE_REDIRECT=0` | Tắt chuyển hướng đọc pixel `<video>` sang `VideoFrame` WebCodecs cho Canvas 2D / WebGL / WebGPU / `createImageBitmap` |
| `SEEK2MP4_NET_IDLE=0` | Tắt chờ mạng ban đầu (`fetch`/`XHR`/`WebAssembly.instantiateStreaming`, cửa sổ yên tĩnh 50 ms, trần 5 s, 0 ms khi không có request) trước frame 0 |
| `SEEK2MP4_VIRTUAL_AUDIO=0` | Tắt đồng hồ `<audio>` ảo (`play`/`pause`/`currentTime`/`paused`/`ended`/`timeupdate`) và `AudioContext.currentTime` trong chế độ virtual-time |

## 10.2. Đường đi của một frame hiện nay

```
Renderer (Blink)    window.seek(t) trong rAF (chỉ khi còn slot) + marker ở hàng y = H
   │ Mojo
GPU process (Viz)   raster + composite → NT shared texture (BGRA)
   │ paint event
Electron main       DuplicateHandle → đẩy sang gpuThread  (không gọi D3D11 trên main thread)
   │
gpuThread           OpenSharedResource1 (1 lần) → đọc marker 8 px → ack sớm
                    → [NVDEC native + composite] → [OFA + blur] → pack NV12 trong VRAM
   │ Flush (đồng bộ GPU-GPU, CPU không chờ)
nvThread            nvEncEncodePicture → nvEncLockBitstream → Annex-B → AVCC
   │
ioThread / SHM      worker 0: WriteFile thẳng vào output.mp4
                    worker khác: ghi thẳng vào trang SHM → nối vào cuối file
                    live: chunk CMAF mỗi 8–15 frame → moof + mdat
   │
Node                vá header ftyp + moov (+faststart, + audio nếu có) vào đầu file
```

## 10.3. Thuật ngữ

- **Subframe:** một lần render trong frame đầu ra, dùng để cộng lại thành motion blur (`--subframes 8`).
- **Marker:** 8 pixel ở hàng `y = H` mã hoá số thứ tự subframe, để xác nhận paint nhận được đúng là frame đã yêu cầu.
- **Rewind:** chụp lại khi marker không khớp.
- **Atlas:** vẽ nhiều subframe (hoặc nhiều frame liên tiếp, gọi là temporal atlas) vào lưới trong một lần paint.
- **Cold / warm:** chạy từ đầu (khởi động Electron) / dùng renderer đã khởi động sẵn (`createRenderer()`, `--daemon`).
- **BMF:** `BeginMainFrame` của Chromium. **DidNotProduceFrame:** nhịp BeginFrame không tạo ra frame nào.
- **OFA:** Optical Flow Accelerator, khối phần cứng tính vector chuyển động mà NVOF dùng.
- **Trần (ceiling):** thông lượng tối đa của một khối khi chạy một mình. Luôn ghi kèm cách đo.
