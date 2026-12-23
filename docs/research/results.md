# 1. Trước và sau, các commit

[← Mục lục](../PERFORMANCE-RESEARCH.md)

## 1.1. Trước và sau

| Workload | Đầu đợt | Hiện tại (tốt nhất) | Ghi chú |
| --- | ---: | ---: | --- |
| `dom-motion` 2 s, 1080×1920@60, `sub=8`, 1 worker | 12,08 s wall (10,66 ms/subframe)¹ | **1,37–1,41 s** (warm, 720 Hz) | Cùng cấu hình, blur thật 8 subframe |
| Như trên, thêm `--atlas` | — | **0,58 s** (warm) | |
| `dom-motion` 8 s, `sub=8`, 4 worker | 16,59 s wall¹ | 2,51 s (warm) / **0,72 s** với `--nvof` | NVOF là blur xấp xỉ, PSNR 47 dB so với `sub=8` |
| `motion-reel` 15 s, 1920×1080@60, có `<video>` | không render được (trang không có `window.seek`); seek `<video>` thường ≈ 100 ms/frame ⇒ ~90 s | 1,455 s ở QP 14 · **1,344–1,350 s** ở QP 11 (~668 fps, warm, `--preset fast --segment-seconds auto`) | QP 11 là mặc định từ vòng 15 |
| `dom-motion` 24 s không blur (1.440 frame), 2 worker | — | 2,09 s ở QP 14 · **1,68 s** ở QP 11 (858 fps, warm) | Vòng 15, `--preset fast` |
| Như trên, **preset mặc định** `balanced` | — | 3,06 s (P4) · **1,81 s** (P2, 797 fps) | Vòng 16 |
| `motion-reel` 15 s, **preset mặc định** `balanced` | — | 2,13 s (P4) · **1,37 s** (P2) | Vòng 16 |
| `dom-motion` 6 s không blur (360 frame), **RTX 3060 Laptop** | Playwright 1 trình duyệt PNG: 79,18 s · 6 trình duyệt JPEG: 7,84 s | **0,54 s** (664 fps, warm) | Nhanh hơn 14,5–146,6×, nhưng so Playwright lạnh với seek2mp4 ấm |
| `dom-motion` 6 s có blur, **RTX 3060 Laptop** | Playwright 6 trình duyệt JPEG + `tmix`: 44,59 s (PSNR 30,9 dB) | **0,53 s** (`--nvof`, 679 fps, warm) | Cùng lưu ý: lạnh so với ấm |
| `dom-motion` 6 s, **RTX 5060, cả hai bên đều lạnh, cùng QP 14** ([bảng đầy đủ](../benchmarks.md#compared-with-playwright-screenshots--ffmpeg)) | Playwright ×6 JPEG: 4,50 s · PNG: 13,75 s · JPEG + `tmix` 8: 27,56 s | **1,07 s** không blur · **2,25 s** `sub=8` · **1,18 s** `--nvof` | Nhanh hơn 4,2× / 12,9× / 12,2× (23× với `--nvof`). Đây là con số công bằng nên trích dẫn |
| Live fMP4, `motion-reel` 15 s | không có | 1,49 s, **TTFB 68 ms** | `--stream --chunk-frames 8` |
| `dom-motion` 6 s không blur, **Linux 4 vCPU, không GPU**, cả hai bên đều lạnh | Playwright ×6 JPEG: 8,01 s · 0.2.9: 5,19 s | **3,72 s** (97 fps) | Vòng 61, nhanh hơn 2,15× / 1,40× |
| `dom-motion` 2 s `sub=8`, cùng máy Linux | Playwright ×6 JPEG: 17,38 s · 0.2.9: 7,36 s | **5,06 s** | Vòng 61, nhanh hơn 3,43× / 1,45× |
| `motion-reel` canvas 15 s, 1920×1080@60, cùng máy Linux | Playwright ×6 JPEG: 34,91 s · 0.2.9: 20,40 s | **19,43 s** | Vòng 61, nhanh hơn 1,80× / 1,05× |

¹ Đo lúc máy đang có app khác chiếm ~2,3 GB VRAM. Khi máy rảnh hơn, cùng workload đầu đợt mất 7,4–8,1 s wall.

## 1.3. Các commit

| Commit | Tên | Nội dung chính |
| --- | --- | --- |
| `a39fc17` | (gộp vòng 1–4) | Pipeline rAF, WebCodecs `<video>`, adapter, native D3D11 + Direct NVENC, NVOF, multi-NVENC, atlas |
| `1b06540` | Direct HTML→MP4 | Muxer MP4 native, warm renderer, temporal atlas, preset NVENC |
| `73f10e1` | TRUE Direct (Core v2) | Ghi thẳng ra file, SHM, fMP4 stream, device riêng mỗi engine, `gpuThread` |
| `f89326f` | Core v3 | Bỏ IPC thừa, paint không chặn main thread, SHM ghi trực tiếp, CMAF, daemon, NVDEC native |
| `d122901` | Core v4 | Đồng bộ GPU-GPU không chờ CPU, paint rate thích ứng, test determinism CI |
| `536a663` | Core v4.1 | NVOF `fast` cho `--preset fast`, shader blur 517 → 105 µs, `--segment-seconds auto` |
| `40b862f` | Core v4.2 | Dọn copy/khoá/syscall thừa (gần như không nhanh hơn, xem [mục 6](no-gain.md)) |
| `bd20270` | | Sửa lệch hash cold/warm, audio không cần FFmpeg, QSV/AMF |
| `3342e55` | Core v4.3 | rAF theo nhu cầu, paint 720 Hz, bỏ `devMtx` trên đường nóng, đặt tên thread |
| `fc7cbb8` | docs | Tài liệu này |
| `a81fd1d` | QP mặc định 11 | Vòng 15: QP mặc định của NVENC 14 → 11 |
| (sau `a81fd1d`) | Balanced = P2 | Vòng 16: preset `balanced` dùng NVENC P2 + AQ thay cho P4 + AQ |

## Bối cảnh của đợt đầu (vòng 0–18)

Tài liệu này ghi lại toàn bộ quá trình tối ưu hiệu năng của seek2mp4 trong đợt 14–15/12/2026, từ bản `63e0d51` tới `3342e55`, cộng thêm [vòng 15](rounds/r15.md) (QP mặc định) [vòng 16](rounds/r16.md) (preset mặc định) [vòng 17](rounds/r17.md) (tầng sâu: nút NVENC, DVFS) và [vòng 18](rounds/r18.md) (ba câu hỏi gốc áp cho toàn bộ engine) làm ngay sau khi viết tài liệu. Mục tiêu chính không phải là liệt kê kết quả, mà là giữ lại **cách tìm ra bottleneck**: giả thuyết nào đến từ đâu, đo bằng gì, số đo trông thế nào, kết luận ra sao, cái gì đã sửa và cái gì hoá ra là sai. Ai phát triển tiếp có thể dùng lại đúng quy trình này thay vì đoán lại từ đầu.

Cách làm việc trong đợt này là một vòng lặp giữa người và agent: người dùng đưa trực giác ("chưa phải đáy", "core chưa direct", "dữ liệu còn bị chuyển qua lại"), agent biến trực giác đó thành giả thuyết đo được, dựng công cụ đo, rồi sửa. Gần như mọi bước nhảy lớn đều bắt đầu từ một lần người dùng không chịu tin kết luận "đã chạm trần".

> Mọi số liệu đo trên **RTX 3060 Laptop 6 GB** (1 NVENC, 1 NVDEC, 1 OFA, GDDR6 336 GB/s, driver 610.74), **Ryzen 5 5600H** (6 nhân/12 luồng, 1 CCX), Windows 11, Electron 45.0.0. Một số lượt đo chạy khi GPU đang bị app khác dùng; những chỗ đó có ghi chú. Khi so trước/sau, hai bản luôn được chạy nối tiếp nhau trên cùng máy.
