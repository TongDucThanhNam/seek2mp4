# 6. Các thay đổi không làm nhanh hơn

[← Mục lục](../PERFORMANCE-RESEARCH.md)

Những thay đổi này vẫn giữ lại vì code sạch hơn hoặc có lợi trên phần cứng khác. Lý do chúng không nhanh hơn là một phần của bản đồ bottleneck.

| Thay đổi | Đo | Vì sao không nhanh hơn | Giữ? |
| --- | --- | --- | --- |
| `seekVideoTo()` chỉ upload frame cuối | seg 4: 413 → 410 ms | Keyframe trước 8,0 s của `reel.mp4` ở 7,95 s, chỉ bỏ ~3 frame. Kể cả 120 frame thì copy trong VRAM chỉ ~1 ms; thời gian nằm ở **decode**, không phải copy | Giữ |
| Bỏ `gGpu.nvofMtx` khỏi `nvOFExecute` | Chênh 5–10 ms (nhiễu) | GPU chỉ có 1 OFA, nên các worker vẫn phải xếp hàng ở phần cứng | Giữ (`SEEK2MP4_NVOF_LOCK=1` để bật lại) |
| Composite thẳng vào `ofFrameTex` (bỏ copy 8,3 MB) | Không đổi | Copy trong VRAM rất rẻ so với nút thắt NVENC/OFA | Giữ (`SEEK2MP4_NVOF_DIRECT_COMP=0` để tắt) |
| `findSC()` dùng `memchr` | Không đổi | Không nằm trên đường găng | Giữ |
| 1 SHM cho cả segment ở live fMP4 | mux 49 → 38 ms | ~32 ms còn lại do 113 lần `readShmBuffer` copy, chủ yếu tốn vì page fault | Giữ |
| `--segment-seconds auto` khi không NVOF | 1,48 → 1,47 s | NVENC đã 98–99% | Giữ (tuỳ chọn) |
| `SEEK2MP4_MKDEV=1` (device riêng đọc marker) | `--nvof` chậm thêm 13%, sau đó +27–95 ms | Mở NT handle 2 lần; chờ Chromium raster vẫn còn | Opt-in |
| `--enable-features=SkiaGraphite` | 2,32 vs 1,52 s | Chậm hơn ANGLE D3D11 **trên trang nhẹ**. Đo lại trên canvas nặng (vòng 22): nhanh hơn 2,5× | Opt-in `--graphite` (vòng 22) |
| Cờ zero-copy + tắt vsync | 15,52 s | Chậm thảm | Không dùng |
| `ID3D11Fence::Signal` cho từng subframe | `accumMs` 5 → 108 ms | ~112 µs kernel escape mỗi lần | Chỉ dùng ở điểm drain |
| Hai `ofFlowTex` chạy song song | Chậm hơn | WDDM nghẽn giữa OFA và compute/NVENC | Bỏ |
| Atlas cho trang có `<video>` hoặc DOM/CSS nặng | Chậm hơn (+112% `effects`, +176% `motion-dom`, vòng 24) | Mỗi iframe nhân bản decoder video hoặc tăng diện tích raster OOP-Raster | Chỉ dùng cho trang rất nhẹ / `subframes` cao |
| `--num-raster-threads=2..8` (vòng 25) | `motion-dom` w=4 −1,2% đến −1,8% (trong nhiễu) | Với OOP-Raster (`--enable-gpu-rasterization`), raster chạy trên `CrGpuMain`, không bị CPU raster worker pool chặn | Không bật mặc định |
| `DEFAULT_MAX_IN_FLIGHT=6` cho `sub=1` (vòng 24) | `motion-dom` w=4 chậm +10,1% (16,40 vs 14,90 s) | Tăng áp lực hàng đợi raster/compositor trên trang DOM nặng | Giữ `DEFAULT_MAX_IN_FLIGHT = 3` |
| `--skia-graphite-dawn-backend=d3d12` / `vulkan` (vòng 25) | `d3d12` lỗi OSR trên `canvas-reel`; `vulkan` chậm ngang Ganesh và PSNR min 6,99 dB | Shared texture OSR / backend Dawn chưa ổn định ngoài D3D11 | Giữ mặc định `GraphiteDawnD3D11` |
| `--segment-seconds 7.5` để chia đều reel | 1.493 vs 1.455 ms | Seek vào giữa GOP phải decode bỏ cả đoạn | Không dùng |
| `--segment-seconds auto` chia đều theo frame (vòng 18) | `reel` 1.343 → 1.375 ms; `dom` 3 s 237 → 218 ms | Trang có video: điểm cắt giữa GOP; trang DOM: nhanh hơn | Giữ (tuỳ chọn) |
| Bỏ `Flush()` thứ hai mỗi frame (vòng 18) | Wall trong nhiễu | `gpuThread` không nằm trên đường găng ở w=2 trên 5600H; chỉ tiết kiệm 60–85 ms CPU driver | Giữ |
| Progress IPC chỉ khi có `onProgress` (vòng 18) | `dom` 24 s −14 ms (nhiễu) | Agy đo −37 ms; kiểm lại không tái tạo rõ | Giữ (tiết kiệm CPU) |
