# Nhật ký nghiên cứu hiệu năng seek2mp4: từ baseline tới Core v4.3

Tài liệu này ghi lại toàn bộ quá trình tối ưu hiệu năng của seek2mp4 trong đợt 14–15/12/2026, từ bản `63e0d51` tới `3342e55`, cộng thêm [vòng 15](#vòng-15--trần-nvenc-phụ-thuộc-qp-qp-mặc-định-14--11) (QP mặc định) [vòng 16](#vòng-16--preset-mặc-định-balanced-p4--p2) (preset mặc định) [vòng 17](#vòng-17--tầng-sâu-nút-nvenc-và-dvfs-của-gpu) (tầng sâu: nút NVENC, DVFS) và [vòng 18](#vòng-18--ba-câu-hỏi-gốc-áp-cho-toàn-bộ-engine) (ba câu hỏi gốc áp cho toàn bộ engine) làm ngay sau khi viết tài liệu. Mục tiêu chính không phải là liệt kê kết quả, mà là giữ lại **cách tìm ra bottleneck**: giả thuyết nào đến từ đâu, đo bằng gì, số đo trông thế nào, kết luận ra sao, cái gì đã sửa và cái gì hoá ra là sai. Ai phát triển tiếp có thể dùng lại đúng quy trình này thay vì đoán lại từ đầu.

Cách làm việc trong đợt này là một vòng lặp giữa người và agent: người dùng đưa trực giác ("chưa phải đáy", "core chưa direct", "dữ liệu còn bị chuyển qua lại"), agent biến trực giác đó thành giả thuyết đo được, dựng công cụ đo, rồi sửa. Gần như mọi bước nhảy lớn đều bắt đầu từ một lần người dùng không chịu tin kết luận "đã chạm trần".

> Mọi số liệu đo trên **RTX 3060 Laptop 6 GB** (1 NVENC, 1 NVDEC, 1 OFA, GDDR6 336 GB/s, driver 610.74), **Ryzen 5 5600H** (6 nhân/12 luồng, 1 CCX), Windows 11, Electron 45.0.0. Một số lượt đo chạy khi GPU đang bị app khác dùng; những chỗ đó có ghi chú. Khi so trước/sau, hai bản luôn được chạy nối tiếp nhau trên cùng máy.

---

## Mục lục

1. [Tóm tắt kết quả](#1-tóm-tắt-kết-quả)
2. [Quy trình tìm bottleneck](#2-quy-trình-tìm-bottleneck) (phần quan trọng nhất)
3. [Bộ công cụ đo](#3-bộ-công-cụ-đo)
4. [Nhật ký từng vòng](#4-nhật-ký-từng-vòng)
5. [Các giả thuyết đã bị bác bỏ](#5-các-giả-thuyết-đã-bị-bác-bỏ)
6. [Các thay đổi không làm nhanh hơn](#6-các-thay-đổi-không-làm-nhanh-hơn)
7. [Ranh giới hiện tại](#7-ranh-giới-hiện-tại)
8. [Việc còn bỏ ngỏ](#8-việc-còn-bỏ-ngỏ)
9. [Checklist khi phát triển tiếp](#9-checklist-khi-phát-triển-tiếp)
10. [Phụ lục](#10-phụ-lục)

---

## 1. Tóm tắt kết quả

### 1.1. Trước và sau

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
| `dom-motion` 6 s, **RTX 5060, cả hai bên đều lạnh, cùng QP 14** ([bảng đầy đủ](benchmarks.md#compared-with-playwright-screenshots--ffmpeg)) | Playwright ×6 JPEG: 4,50 s · PNG: 13,75 s · JPEG + `tmix` 8: 27,56 s | **1,07 s** không blur · **2,25 s** `sub=8` · **1,18 s** `--nvof` | Nhanh hơn 4,2× / 12,9× / 12,2× (23× với `--nvof`). Đây là con số công bằng nên trích dẫn |
| Live fMP4, `motion-reel` 15 s | không có | 1,49 s, **TTFB 68 ms** | `--stream --chunk-frames 8` |

¹ Đo lúc máy đang có app khác chiếm ~2,3 GB VRAM. Khi máy rảnh hơn, cùng workload đầu đợt mất 7,4–8,1 s wall.

### 1.2. Giới hạn hiện tại (chi tiết ở [mục 7](#7-ranh-giới-hiện-tại))

> **Phạm vi (vòng 23):** các giới hạn dưới đây là giới hạn của **ống dẫn** (texture → shader → NVENC → MP4), đo trên trang mà Chromium gần như không phải vẽ: `motion-reel` cũ chỉ phát `reel.mp4`, `dom-motion` vẽ ~1,35 ms/frame. Chúng **không** phải trần của việc render HTML thật. Trên trang nặng, nửa Chromium (JS, style/layout, raster) mới là nút thắt, và nửa đó mới bắt đầu được đo từ vòng 21.

- **Trần NVENC phụ thuộc QP** (vòng 15): ở QP ≤ 12, mỗi frame NVENC tốn ít thời gian hơn hẳn so với QP 13–14. Các con số "% trần" dưới đây và ở vòng 14 đều đo ở QP 14.
- `motion-reel` không blur: **NVENC 100%** trần (ở QP 14). Với QP 11 mặc định nhanh thêm 8,6%.
- `dom-motion` không blur: **94,4%** trần NVENC ở QP 14; với QP 11 đạt 858 fps (+24,6%). Thêm worker không đổi wall time.
- `dom-motion --nvof --preset fast`: **90–91%** trần NVENC, OFA 67–74% (ở QP 14). Với QP 11 nhanh thêm 9,5%; chưa đo lại OFA% ở QP 11.
- `dom-motion --nvof` preset `balanced`: sau vòng 16 (P2) **OFA 89%** là nút thắt. Trước đó, ở QP 11 + P4, khối chặn thật là NVENC (ENC 100%, OFA 79%).
- `dom-motion --nvof` preset `fast`: ENC 78–86%, OFA 66–73%, SM 76–90%. Không khối nào bão hoà hẳn; SM (shader blur + Chromium raster) đang tiến gần trần.
- Phần mềm còn lại: `VizCompositorThread` của Chromium đốt ~30% một nhân cho nhịp BeginFrame rỗng. Muốn bỏ phải vá Electron/Chromium.

### 1.3. Các commit

| Commit | Tên | Nội dung chính |
| --- | --- | --- |
| `a39fc17` | (gộp vòng 1–4) | Pipeline rAF, WebCodecs `<video>`, adapter, native D3D11 + Direct NVENC, NVOF, multi-NVENC, atlas |
| `1b06540` | Direct HTML→MP4 | Muxer MP4 native, warm renderer, temporal atlas, preset NVENC |
| `73f10e1` | TRUE Direct (Core v2) | Ghi thẳng ra file, SHM, fMP4 stream, device riêng mỗi engine, `gpuThread` |
| `f89326f` | Core v3 | Bỏ IPC thừa, paint không chặn main thread, SHM ghi trực tiếp, CMAF, daemon, NVDEC native |
| `d122901` | Core v4 | Đồng bộ GPU-GPU không chờ CPU, paint rate thích ứng, test determinism CI |
| `536a663` | Core v4.1 | NVOF `fast` cho `--preset fast`, shader blur 517 → 105 µs, `--segment-seconds auto` |
| `40b862f` | Core v4.2 | Dọn copy/khoá/syscall thừa (gần như không nhanh hơn, xem [mục 6](#6-các-thay-đổi-không-làm-nhanh-hơn)) |
| `bd20270` | | Sửa lệch hash cold/warm, audio không cần FFmpeg, QSV/AMF |
| `3342e55` | Core v4.3 | rAF theo nhu cầu, paint 720 Hz, bỏ `devMtx` trên đường nóng, đặt tên thread |
| `fc7cbb8` | docs | Tài liệu này |
| `a81fd1d` | QP mặc định 11 | Vòng 15: QP mặc định của NVENC 14 → 11 |
| (sau `a81fd1d`) | Balanced = P2 | Vòng 16: preset `balanced` dùng NVENC P2 + AQ thay cho P4 + AQ |

---

## 2. Quy trình tìm bottleneck

Đây là phần khó nhất và dễ mất nhất. Mọi bước nhảy trong đợt này đều đi qua cùng một vòng lặp.

### 2.1. Vòng lặp

```
 ┌─► 1. Nghi ngờ kết luận hiện tại ("đã chạm trần" thường là sai)
 │   2. Biến nghi ngờ thành giả thuyết cụ thể, mỗi cái kèm:
 │        - đo bằng gì
 │        - nếu đúng thì số sẽ trông thế nào
 │   3. Đo trước, sửa sau. Dựng công cụ đo nếu chưa có.
 │   4. Phân loại từng giả thuyết: bác bỏ / đã ổn / mỏ vàng thật
 │   5. Sửa mỏ vàng, có biến môi trường để bật lại đường cũ (A/B)
 │   6. Kiểm chứng: SHA-256 trùng từng bit (w=1 với w=N, cold với warm),
 │      npm test, PSNR nếu là thuật toán xấp xỉ
 │   7. Đo lại bằng chính công cụ đã phát hiện ra vấn đề
 │   8. Phản biện kết luận mới: chuỗi bằng chứng còn lỗ nào?
 └───────────────────────────────────────────────────────────┘
```

Bước 8 quan trọng ngang bước 3. Ở vòng cuối, việc phản biện câu "đã đo đủ từ silicon tới Blink" tìm ra 4 chỗ sai trong báo cáo trước (xem [vòng 14](#vòng-14--khép-kín-chuỗi-bằng-chứng)).

### 2.2. Mười ba mẫu suy luận đã tìm ra bottleneck

Mỗi mẫu dưới đây đã thực sự tìm ra ít nhất một bottleneck trong đợt này.

| # | Mẫu | Câu hỏi | Ví dụ trong đợt |
| --- | --- | --- | --- |
| 1 | **Thu nhỏ bài toán** | Giảm khối lượng việc 500 lần mà thời gian không đổi? Vậy đó là độ trễ đồng bộ, không phải thông lượng. | Trang 64×64 vẫn mất 5,39 ms/subframe, y như 1080×1920. Vậy 5–6 ms không phải raster mà là vòng chờ giữa các process. |
| 2 | **Chạy tự do để tìm trần** | Bỏ hết cơ chế chờ thì thành phần này chạy nhanh tới đâu? Khoảng chênh với thực tế là phần do mình điều phối. | 1 cửa sổ chạy rAF tự do đạt 2,75 ms/subframe, trong khi vòng capture mất 6,5 ms. Khoảng chênh đó là do vòng stop-and-wait. |
| 3 | **Đo trần silicon riêng** | Từng khối phần cứng một mình chạy được bao nhiêu? | NVENC trong VRAM: 373 fps (P4) / 499 fps (P1) ở vòng 3. Đo lại kỹ hơn ở vòng 14: 669–674 fps (D3D11), 746–749 fps (CUDA). |
| 4 | **Chèn trễ để xem ai trên đường găng** | Cố ý thêm X ms vào một luồng, tổng thời gian có tăng không? | Thêm 0,3 ms vào main thread thì mỗi paint chậm thêm 0,16 ms ⇒ main thread quyết định ~½ tốc độ. Ở chế độ atlas thêm 1 ms không chậm đi ⇒ GPU mới là nút thắt. |
| 5 | **Thêm worker xem có phẳng không** | Tăng nguồn cấp mà wall time không đổi ⇒ bên tiêu thụ đã bão hoà, không phải thiếu đầu vào. | `dom24` w=2/3/4: 2043/2044/2044 ms ⇒ NVENC bão hoà, không có "15% bị đói". |
| 6 | **Đếm sự kiện so với số cần thiết** | Cần 960 paint mà Chromium chạy bao nhiêu `BeginMainFrame`? | 1.400 BMF cho 960 paint; atlas NVOF cần ~30 nhưng chạy 300. Có 1.800–4.320 IPC không ai đọc. |
| 7 | **Đi theo một byte** | Từ lúc ra khỏi NVENC tới khi nằm trong file, byte đó bị copy mấy lần, qua mấy process? | 5 lần copy + TCP loopback + giữ toàn bộ video trong RAM ⇒ Core v2. |
| 8 | **Đi theo một frame qua các luồng** | Ở đâu CPU đứng chờ GPU? | `Map()` đọc 8 pixel marker, spin `GetData`, `Map(1×1)` chờ OFA ⇒ Core v3/v4. |
| 9 | **Gán CPU tới từng luồng rồi tới từng DLL** | "Browser 227% CPU" gồm những gì? | Driver NVIDIA `nvwgf2umx.dll` 35–59%, `msmpeg2vdec.dll` 16,5%, JS/IPC chỉ 17–21%. |
| 10 | **Đo trong điều kiện production** | Micro-benchmark có cùng điều kiện với đường chạy thật không? | `Map()` trên texture nội bộ ở P0: 22 µs. Trên shared texture thật của Chromium: **375–636 µs**. |
| 11 | **Cùng hệ quy chiếu khi so trần** | Trần đo bằng công cụ nào, nội dung nào? | "Chỉ đạt 85% trần" là sai vì trần lấy từ ffmpeg raw NV12. Đo đúng đường D3D11 thì đạt 100%. Nội dung có blur còn encode nhanh hơn nội dung sắc nét 29%. |
| 12 | **Quét tham số thay vì đoán** | Giá trị tối ưu là bao nhiêu? | Đề xuất paint rate 72 Hz sẽ làm chậm 5,9×. Quét thực tế thì 720 Hz nhanh hơn 960 Hz 8,6% vì nhịp 960 Hz bị phách với thời gian paint 1,35 ms. |
| 13 | **Hỏi "trần này đo ở cấu hình nào?" rồi quét chính cấu hình đó** | Khối đang chặn có tham số nào chưa ai quét, kể cả những tham số tưởng chỉ ảnh hưởng chất lượng? | Mọi trần NVENC đều đo ở QP 14. Quét QP 1–26 thì thấy QP 11 nhanh hơn 24,6% trên `dom-motion` (vòng 15). |

### 2.3. Thang các tầng đo

Trực giác "vẫn còn gì đó" của người dùng thường có nghĩa là đang có một tầng chưa đo. Đợt này đi lần lượt từ trên xuống:

| Tầng | Công cụ đã dùng | Trạng thái |
| --- | --- | --- |
| Application (wall time từng chặng) | Mốc thời gian gắn tạm, `--stats` | Đã đo |
| Engine (worker, pool, SHM, mux) | Counter trong native, log segment | Đã đo |
| Chromium compositor / IPC | Perfetto trace, `app.getGPUFeatureStatus()`, CDP | Đã đo |
| D3D11 driver call | Micro-benchmark C++ (`cl /O2`), timer quanh từng lệnh | Đã đo |
| Shader | `D3D11_QUERY_TIMESTAMP`, `fxc /O3 /Fc` | Đã đo |
| Xung nhịp / nhiệt / điện | `nvidia-smi --query-gpu ... -l` | Đã đo (0% throttle) |
| DPC/ISR, HAGS | Counter PDH của kernel, registry `HwSchMode` | Đã đo |
| Silicon NVENC/OFA/NVDEC | `nvidia-smi dmon` (cột `enc`, `dec`, `ofa`), benchmark NVENC/OFA thuần | Đã đo |
| Luồng / DLL | `GetThreadTimes`, `NtQueryInformationThread` (địa chỉ bắt đầu → DLL), `GetThreadDescription` | Đã đo |
| WDDM kernel driver, firmware NVIDIA | — | Không đo được (độc quyền) |

Máy không có Nsight Systems/Compute, `xperf`, GPUView. Tầng shader được thay bằng GPU timestamp và đọc DXBC; tầng DPC thay bằng counter PDH. Nếu có Nsight thì đó là bước tiếp theo để xác nhận các kết luận ở tầng shader và OFA.

### 2.4. Quy tắc rút ra

1. **"Đã chạm trần" phải đi kèm con số trần và cách đo trần.** Câu "Chromium giới hạn ~5 ms/subframe" ở đầu đợt sai, và sai nhiều lần sau đó.
2. **Busy % không phải là thông lượng.** `ENC 99%` chỉ có nghĩa là engine đang bận; phải so fps thực tế với trần đo cùng đường đi.
3. **Micro-benchmark phải tái tạo đúng điều kiện production** (texture chia sẻ giữa process, mức xung GPU P0 hay P8, có Chromium đang raster hay không).
4. **`nvidia-smi utilization.memory = 100%` là % thời gian bộ điều khiển bộ nhớ có giao dịch, không phải % băng thông.** "96,4% GDDR6" chỉ đúng trong 35 µs shader chạy; cả frame chỉ dùng 6–12% băng thông đỉnh.
5. **Tổng cộng dồn khác trung vị.** `devMtx` chờ 172,7 ms là tổng của 2 engine × 3 lần chạy, nên mức giảm trung vị 43 ms là khớp, không có "129 ms bị mất".
6. **Một tối ưu không làm nhanh hơn vẫn là thông tin có giá trị**: nó chứng minh phần đó không nằm trên đường găng (xem v4.2).
7. **Mọi thay đổi phải có SHA-256 trùng từng bit** giữa số worker khác nhau và giữa cold/warm. Không có điều này thì không biết tối ưu có làm sai output không.
8. **Một trần chỉ đúng cho đúng cấu hình đã đo nó.** Trần NVENC "746 fps" là trần ở QP 14; ở QP 11 engine đạt 858 fps. Khi khối X bị chặn, hãy liệt kê mọi tham số của X và quét từng cái.
9. **Kiểm tra GPU sạch trước khi đo** (`nvidia-smi pmon -c 1`). Đã có lượt đo bị UnrealEditor (20% SM) hoặc Firefox (44% DEC) làm sai số.
10. **Đề xuất từ bên ngoài (kể cả từ một AI khác) phải đo trước khi làm.** Đề xuất 72 Hz và "LDS dilate" đều sẽ gây hại hoặc vô ích nếu làm luôn.
11. **Giao cho agent câu hỏi gốc, không giao giả thuyết hẹp.** Ở vòng 18, sáu giả thuyết cụ thể do orchestrator tự nghĩ bị người dùng gạt đi; ba câu hỏi gốc ("dữ liệu có bị copy qua lại không, có gì giữ CPU/GPU không, có gì thừa không") áp cho mọi tầng tìm ra 12 mục, trong đó có những chỗ không giả thuyết nào chạm tới (đọc lại audio, `Flush()` kép, progress IPC).
12. **Micro-benchmark riêng lẻ có thể đánh giá thấp chi phí thật.** `extractMp4AudioTrack` đo riêng chỉ 3,5 ms, nhưng A/B trên render thật cho thấy nó tốn ~90 ms mỗi lần render ấm. Luôn kiểm bằng A/B đầu-cuối trước khi xếp hạng.
13. **Kiểm chất lượng so với nguồn, ở độ phân giải đầy đủ.** SHA-256 chỉ chứng minh output không đổi, không chứng minh output đúng; so khớp thu nhỏ không thấy lỗi dưới pixel. Lỗi lệch nửa pixel của video native (vòng 19) tồn tại qua mọi vòng tối ưu vì mọi phép kiểm đều so engine với chính nó. Khi PSNR thấp, nhìn ảnh hiệu trước khi đoán nguyên nhân: lỗi chỉ ở cạnh ngang là dịch hình, không phải sai số giải mã.
14. **Benchmark phải bắt cả hai nửa của frame làm việc.** Một frame đi qua nửa Chromium (JS, style/layout, raster) rồi nửa ống dẫn (texture → NVENC → MP4). Hai trang benchmark của vòng 0–20 gần như không bắt Chromium vẽ, nên mọi kết luận "hết mức" chỉ là trần của ống dẫn, và các giả thuyết về nửa Chromium bị bác bỏ trên trang nhẹ (Graphite, chung tiến trình) đều lật ngược khi đo trên canvas thật. Trước khi nói "hết mức", hỏi: trang benchmark có giống trang người ta thật sự render không? Một trang chỉ phát MP4 không phải trang HTML.


### 2.5. Bộ câu hỏi hai bước và các phép đo bổ sung (từ vòng 27)

Ba câu hỏi gốc của người dùng ("có dữ liệu nào bị copy rồi chuyển đi chỗ khác không?", "có cái gì giữ CPU/GPU không?", "có cái gì thừa không?") tìm ra phần lớn mỏ vàng. Nhưng cả ba đều giả định phần việc chính đã chạy ổn, chỉ cần dọn rác. Từ vòng 27, mỗi vòng khám phá đi theo hai bước:

**Bước 1: khoanh đúng đoạn đang kéo dài thời gian.**

1. **Đường găng và trần phần cứng:** khâu nào quyết định thời gian mỗi frame, và ở khâu đó phần cứng chạm trần gì (một nhân CPU, ALU/shader, băng thông hay độ trễ bộ nhớ, khối cố định như NVENC/OFA)? Phép thử rẻ: đổi độ phân giải (nửa và gấp đôi). Nếu thời gian tỉ lệ theo pixel thì bị chặn bởi pixel; nếu đứng yên thì bị chặn bởi số lệnh vẽ.
2. **Frame tệ nhất:** so phân bố thời gian từng frame (P50, P95, max), không chỉ trung vị wall time. So một frame chậm nhất với một frame P50 trong trace.

**Bước 2: áp các câu hỏi lên đúng đoạn đó.** Gồm ba câu gốc, cộng thêm:

3. **Bộ nhớ và cache:** dữ liệu chỉ đọc một lần nhưng CPU/GPU có phải nhảy cóc để lấy không (trượt cache, chia sẻ L3, SMT)? Đo IPC và tỉ lệ trượt cache bằng bộ đếm phần cứng.
4. **Chi phí điều phối:** có đang băm việc thành quá nhiều đơn vị (draw call, `flush`, đổi state, cấp phát mỗi frame) không? Đếm số sự kiện mỗi frame.
5. **Khuếch đại công việc:** một thay đổi nhỏ có kéo theo công việc tỉ lệ với cả trang không? Đo tỉ số giữa việc thật sự làm và việc tối thiểu cần làm (diện tích raster / diện tích thật sự đổi; số frame encode / số frame thật sự khác). Tỉ số lớn hơn 2–3× là báo động. Vòng 27: 177/177 lớp bị raster lại, diện tích bằng 5,8 lần màn hình.
6. **Chính xác thừa:** có đang trả giá cho độ chính xác mà output không phân biệt được không? Mọi thay đổi loại này đổi pixel, nên chỉ làm tuỳ chọn cho tới khi người dùng xem ảnh và quyết (vòng 28: `--composite-transforms`).

**Bốn lỗ hổng của quy trình cũ (nhìn lại 27 vòng):**

| Lỗ hổng | Hệ quả | Sửa bằng |
| --- | --- | --- |
| Nén cả lượt chạy thành một con số wall time | DVFS lọt tới vòng 17b, cảnh hạt chiếm 78% lọt tới vòng 21, 3 worker ngồi chơi 7 s lọt tới vòng 27 | Gantt từng worker kèm tỉ lệ ngồi chơi của pool, phân bố thời gian từng frame |
| Quét từng tham số một | Bỏ sót tương tác giữa các tham số | Thí nghiệm đa nhân tố nhỏ (2³) trên các biến tương tác mạnh |
| Tưởng máy không có công cụ đo hệ điều hành | Vòng 14 và 25 không biết luồng ngủ vì gì | `C:\Windows\System32\wpr.exe` có sẵn: ghi ETW context switch để biết luồng đang chạy, chờ tới lượt hay bị chặn, và ai đánh thức nó. Trích ra text bằng script để agent đọc |
| Chỉ đo phần mềm đang làm gì, không đo tối thiểu phải làm bao nhiêu | Raster thừa 5,8 lần lọt tới vòng 27 | Tỉ số khuếch đại công việc ở câu 5 |

**Mô hình hoá đường cong số worker:** khớp Universal Scalability Law X(N) = γN / (1 + α(N−1) + βN(N−1)) để tách "xếp hàng một tài nguyên" (α) khỏi "các worker giẫm chân nhau" (β: L3, SMT, VRAM). Ngưỡng phụ thuộc phần cứng (số worker, ngân sách VRAM) phải neo theo thông số truy vấn lúc chạy, không theo con số chỉnh khít cho một máy.

**Rủi ro khi đo sâu hơn:** trace ETW, Nsight hay uProf nặng hàng trăm MB và có thể cộng thêm 5–15% overhead, làm đường găng dịch sang chỗ khác. Lượt lấy wall time sạch luôn tách riêng khỏi lượt gắn profiler. Không bắt mọi vòng phải dùng hết các phương pháp này; chỉ dùng phương pháp trả lời được đúng câu hỏi đang mở.

---

## 3. Bộ công cụ đo

Code đo luôn là code tạm: thêm vào, đo, rồi gỡ ra và đối chiếu hash file native với bản sao lưu. Riêng các test determinism thì được giữ lại trong `test/render.test.mjs`.

### 3.1. Đo wall time từng chặng

- **Cách làm:** gắn mốc thời gian tạm ở từng chặng (khởi động Electron, tạo cửa sổ/tải trang/khởi tạo GPU, warm-up, vòng render, xả NVENC, chuyển segment, mux, chờ Electron thoát). Chạy 3 lần, lấy trung vị.
- **Tìm ra:** vòng render chiếm ~63%, khởi tạo ~21%, mỗi khoản khác dưới 5%. Phần cố định ngoài vòng render là 0,64–1,15 s (29–55% tổng). Từ đó có warm renderer và daemon.
- Hiện tại một phần có sẵn qua `--stats` (overhead, run ms, mux ms theo segment).

### 3.2. Probe thu nhỏ bài toán và probe chạy tự do

- **Thu nhỏ:** trang trống đổi màu nền ở 64×64 so với 1080×1920.
- **Chạy tự do:** gọi `window.seek` trong mỗi `requestAnimationFrame` mà không chờ `captured`, đo subframe/s.
- **Tìm ra:** bottleneck đầu tiên (stop-and-wait) và chứng minh 1 cửa sổ Chromium tự nó đạt 350–360 subframe/s.

### 3.3. Đo trần silicon riêng từng khối

| Khối | Cách đo | Kết quả chính |
| --- | --- | --- |
| NVENC thuần, VRAM | Gọi thẳng `nvEncodeAPI64.dll` (`NV_ENC_DEVICE_TYPE_DIRECTX`), 0 Chromium, 0 FFmpeg, NV12 1080×1920, QP 14 | P1 HQ 873,5 fps · P4 HQ 419,3 fps · P6 HQ 250,6 fps (khung tĩnh lặp lại, nên lạc quan) |
| NVENC với nội dung thật | `ffmpeg` raw NV12 → `h264_nvenc` QP 14, 1.200 frame | P1: sắc nét 599 fps · blur 8 subframe 664 fps · blur NVOF 775 fps · motion-reel 712 fps |
| NVENC đúng đường production | `benchNvencD3D11()` gọi đúng `Engine::initNvencSession()`; đối chứng `ffmpeg -hwaccel cuda -hwaccel_output_format cuda` trên frame liên tục | reel 661–674 fps (EOS/reconfigure giữa segment: 0% phạt) · dom 746–749 fps |
| OFA thuần | `nvOFExecute` riêng, 0 Chromium, 0 shader blur | slow 212 fps · medium 478 fps · fast 713 fps |
| Shader | `D3D11_QUERY_TIMESTAMP`, 200 vòng, 1080×1920 | Xem [vòng 10](#vòng-10--đo-tầng-silicon) |

**Bài học:** mỗi cách đo cho một trần khác nhau. Luôn ghi rõ trần nào, đo bằng gì, nội dung gì.

### 3.4. `nvidia-smi`

```powershell
# Mức dùng từng khối (sm, mem, enc, dec, ofa), PCIe, xung, điện
nvidia-smi dmon -s pucvmet
# Xung / nhiệt / điện / lý do throttle, mỗi 1 s (hoặc -lms 50)
nvidia-smi --query-gpu=clocks.sm,clocks.mem,clocks.video,temperature.gpu,power.draw,power.limit,clocks_throttle_reasons.active --format=csv -l 1
# Kiểm tra GPU có sạch không trước khi đo
nvidia-smi pmon -c 1
```

- Driver 610.74 có cột `ofa`, `pviol`, `tviol`, `rxpci`, `txpci` trong `dmon`.
- `dmon` lấy mẫu mỗi 1 s nên chỉ có 4–6 mẫu cho một lượt chạy ngắn. Dùng `-lms 50`/`100` với `--query-gpu` khi cần mịn hơn.

### 3.5. CPU theo process, theo luồng, theo DLL

1. **Theo loại process:** `psutil` trên cây process con của `bench.mjs` (lọc bỏ app ngoài), chia ra `browser`/`main`, `gpu-process`, `renderer`.
2. **Theo luồng (user/kernel):** Win32 `GetThreadTimes`. Đặt tên luồng native bằng `SetThreadDescription` (`seek2mp4-gpuThread`, `seek2mp4-nvThread`, `seek2mp4-ioThread`, có từ v4.3) để đọc được bằng `GetThreadDescription`.
3. **Theo DLL:** `NtQueryInformationThread(ThreadQuerySetWin32StartAddress)` rồi ánh xạ địa chỉ bắt đầu sang module.

Ba bước này đã giải thích được 99,4% CPU của browser process, điều mà nhìn tổng % không làm được.

### 3.6. Perfetto trace của Chromium

- Thu trace từ cửa sổ OSR (`--trace-startup=<file> --trace-startup-duration=<s>`), đọc protobuf.
- Các chỉ số đã dùng:
  - `PipelineReporter`: thời gian từng chặng của một frame (BeginMainFrame → Commit, raster, activate → submit, Viz draw).
  - Số lượng `cc::Scheduler::SendDidNotProduceFrame`, `LayerTreeHostImpl::DidNotProduceFrame`, `BeginMainFrame`, so với số paint thật.
- **Tìm ra:** bão BeginFrame rỗng (1.628 `DidNotProduceFrame` / 100 paint) ⇒ v4 và v4.3.

Công việc thật của Chromium mỗi frame 1080×1920 (100 frame): BeginMainFrame→Commit 1,19 ms, raster 0,33 ms, activate→submit 0,30 ms, Viz draw 1,31 ms; tổng trung bình 3,13 ms (p50 2,35 ms).

### 3.7. Micro-benchmark D3D11 bằng C++

- Chương trình C++ riêng biên dịch bằng `cl /O2`, lặp 300–1.000 lần từng thao tác trong `native/seek2mp4_gpu.cpp`, đo avg/p50/p90/p99.
- **Lưu ý quan trọng:** benchmark độc lập chỉ đo texture nội bộ. Để đo đúng production phải gắn timer **bên trong** `seek2mp4_gpu.cpp`, trên shared texture thật từ Chromium (xem [vòng 14](#vòng-14--khép-kín-chuỗi-bằng-chứng)).

### 3.8. Shader: GPU timestamp và DXBC

```powershell
fxc /T cs_5_0 /E main /O3 /Fc out.asm shader.hlsl   # đọc dcl_temps, số lệnh, số sample/ld
```

- Thời gian GPU đo bằng `D3D11_QUERY_TIMESTAMP` + `TIMESTAMP_DISJOINT`, 200 vòng, rồi quy ra băng thông hiệu dụng để biết shader bị giới hạn bởi bộ nhớ hay tính toán.

### 3.9. Counter instrument trong native

Đặt counter tạm trong `seek2mp4_gpu.cpp` để trả lời câu hỏi có/không:

| Counter | Trả lời |
| --- | --- |
| Số `CopySubresourceRegion` mỗi paint | Có copy ẩn không |
| Số `CreateTexture2D` khi đang render | Có cấp phát động không |
| Thời gian chờ `devMtx`, số lần spin `ofSlotDoneQuery` | Có tranh chấp khoá không |
| `mfRead`, `vidUpload` | NVDEC decode 1× hay 8× khi `sub=8` |
| Số lần `nvOFInit` mỗi engine | Session NVOF có được giữ lại giữa segment không |
| `nvWorkerLoop`: `activeMs`, `activeFps`, `emptyStarveMs`, `partialWaitMs`, `eosMs`, `reconfMs` | NVENC có bị đói đầu vào không |

(`nvEncGetEncodeStats(NV_ENC_STAT_INPUT_QUEUE_SIZE)` không tồn tại trong NVENC SDK, nên phải instrument `nvWorkerLoop` như trên.)

### 3.10. Kiểm tra đúng/sai của output

- **SHA-256 file output:** `w=1` với `w=N`, cold với warm run 1..3, đường mới với đường cũ (qua biến môi trường).
- **Khớp từng frame với video gốc:** so luma vùng `<video>` của cả 900 frame với `reel.mp4` (MAD trung bình/tối đa). Phát hiện đường WebCodecs cũ lệch 24/900 frame; NVDEC native lệch 0/900.
- **PSNR:** `ffmpeg -lavfi psnr` khi dùng thuật toán xấp xỉ (NVOF, atlas, NVDEC native so với WebCodecs).
- **PSNR so với nguồn ở độ phân giải đầy đủ:** `ffmpeg -i out.mp4 -i reel.mp4 -lavfi "[0:v][1:v]psnr=shortest=1" -f null -`. Đường đúng đạt ~50 dB ở QP 11; thấp hơn ~46 dB là có lỗi. Lọt lỗi lệch nửa pixel cho tới vòng 19 vì chỉ so ở 160x90.
- **Kiểm tra bằng mắt:** trích PNG ở vài mốc thời gian, xem timecode, font, viền, màu.
- **Cố tình làm hỏng code để chắc test bắt được lỗi** (đã làm với test seek giữa GOP).

### 3.11. Các phép đo khác đã dùng

- `--trace-gc` của V8: kiểm tra GC pause (kết quả: 1,51 ms tổng, không đáng kể).
- Probe CDP qua `webContents.debugger`: kiểm tra `HeadlessExperimental.beginFrame` có dùng được không (không).
- `app.getGPUFeatureStatus()`: kiểm tra Canvas2D có được tăng tốc phần cứng không (có).
- Mở đồng thời 3/5/8/10 session `h264_nvenc`: kiểm tra giới hạn session của driver (không giới hạn).
- Counter PDH `% DPC Time`, `DPCs Queued/sec`, `% Interrupt Time`; registry `HwSchMode` (HAGS).
- Ghim luồng bằng `SetThreadAffinityMask` để thử ảnh hưởng của vị trí nhân.

---

## 4. Nhật ký từng vòng

Mỗi vòng ghi theo khung: **khởi nguồn → đo → phát hiện → sửa → kết quả**.

### Vòng 0 — Baseline và kết luận sai đầu tiên

- **Đo (trước đợt này):** 1 worker, 1080×1920, 960 subframe, ~8 ms/subframe. Chromium tạo frame 6,5–6,8 ms (trung vị 5,2, p90 11–14), gửi texture sang accumulator 0,7 ms, báo lại trang + `window.seek` 0,4 ms.
- **Kết luận lúc đó:** code mình chỉ chiếm 14%, phần còn lại là "giới hạn của Chromium", và không thể seek chồng các subframe vì Chromium sẽ gộp/bỏ frame. Tối ưu được tối đa 10–25%.
- **Thực tế:** kết luận này sai. Vòng 1 nhanh hơn 2–3×.

### Vòng 1 — Pipeline stop-and-wait

- **Khởi nguồn:** yêu cầu "fix this bottleneck" dù báo cáo nói không fix được.
- **Đo:** probe thu nhỏ (64×64 vẫn 5,39 ms/subframe, kể cả `paintRate=5000` vẫn 5,08 ms) và probe chạy tự do (2,75 ms/subframe). Micro-profiler trong `preload.cjs`, `worker.cjs`, `acc.html`.
- **Phát hiện 3 nút thắt chồng lên nhau** (sửa riêng từng cái chỉ được ~10%, đó là lý do kết luận cũ sai):
  1. `awaitingPaint` trong `preload.cjs` cấm `window.seek(i+1)` cho tới khi cả vòng Blink → GPU → Viz → paint → gửi texture → IPC `captured` quay về. Ống của Chromium bị xả về 0 sau mỗi subframe. "Seek sớm thì Chromium gộp frame" chỉ đúng khi seek 2 lần **trong cùng một** BeginMainFrame. Gọi đúng 1 lần mỗi `requestAnimationFrame` thì mỗi seek rơi vào một BeginMainFrame riêng.
  2. `maxInFlight = 2` quá nông: 232/960 subframe (24%) bị chặn vì hết slot. `acc.html` poll fence bằng `window.setTimeout(…, 4)`, bị Chromium kẹp tối thiểu 4 ms với timer lồng nhau.
  3. `wc.on('paint')` chờ `await sendSharedTexture` (~0,5–0,7 ms) rồi mới báo `captured`; khởi động `acc` và `src` tuần tự (~250–350 ms).
- **Sửa:** pipeline 1 seek mỗi rAF (`canPipelineRaf`), `maxInFlight` mặc định 5 (tối đa 8) với AIMD backoff khi có rewind, `node:timers` thay `window.setTimeout`, chuỗi gửi texture FIFO không chặn, khởi động song song. Thêm `SEEK2MP4_CHROMIUM_ARGS`.
- **Kết quả** (SHA-256 trùng 100%, 0 rewind):

| Workload | Trước | Sau | Nhanh hơn |
| --- | ---: | ---: | ---: |
| `dom-motion` 2 s, 1 worker | 12,08 s | 4,44 s | 2,72× wall / 3,14× capture |
| `canvas` 2 s, 1 worker | 8,73 s | 4,28 s | 2,04× |
| `dom-motion` 6 s, 3 worker | 15,76 s | 8,05 s | 1,96× |
| `dom-motion` 8 s, 8 worker | 23,30 s | 13,67 s | 1,70× |

- Với cờ Chromium bất ổn (`--enable-zero-copy --disable-gpu-vsync --disable-frame-rate-limit`), trước AIMD thì sập với `rewind limit exceeded (481)`, sau AIMD chỉ 17 rewind và ra đúng hash.

### Vòng 2 — Trang `<video>` và cái giá O(GOP²) của seek

- **Khởi nguồn:** người dùng muốn benchmark bằng file thật (trang có `<video>` + timeline DOM + Google Fonts, sau thành `examples/motion-reel`). Trang này không có `window.seek`.
- **Đo:** seek kiểu thường (`v.currentTime = f/60` + chờ `seeked`) trên `reel.mp4` (1080p60, GOP ~126 frame): 49 ms/frame ở frame 0–29, tăng dần tới 160 ms/frame ở frame 90–119, trung bình **100,21 ms/frame**. Mỗi lần gán `currentTime`, Chromium giải mã lại từ keyframe ⇒ O(GOP²).
- **Sửa:** `electron/media-seek.cjs` gồm demuxer MP4 tự viết + WebCodecs `VideoDecoder` giải mã tuần tự O(N) bằng phần cứng, vẽ lên canvas phủ đúng vị trí `<video>`. Thêm adapter `--seek auto|custom|media|remotion|hyperframes`.
- **Kết quả:** seek còn 0,67–1,7 ms/frame (~100× nhanh hơn ở khâu seek). `motion-reel` 15 s: 9,24 s (w=2). `motion-reel` thành benchmark mặc định (`npm run bench`).

### Vòng 3 — Bỏ WebGL2/IPC/PCIe/FFmpeg: native D3D11 + Direct NVENC

- **Khởi nguồn:** "tối ưu phần cứng nhất có thể → x10".
- **Đo:** probe trần capture thô của `motion-reel`; trần NVENC thuần trong VRAM (373 fps P4, 499 fps P1).
- **Phát hiện:** mỗi frame đi đường vòng: GPU → `readPixels` 3,1 MB về RAM → pipe → FFmpeg → upload lại lên GPU; mỗi segment spawn một FFmpeg (~500 ms).
- **Sửa** (vào `a39fc17`):
  - Native addon `seek2mp4_gpu.node`: mở thẳng NT shared handle của Chromium bằng `OpenSharedResource1`, cộng subframe + dither + đổi màu bằng HLSL compute, ghi thẳng NV12 trong VRAM, gọi thẳng `nvEncodeAPI64.dll`. Giữa segment chỉ `nvEncReconfigureEncoder` (~4,5 ms).
  - Biên dịch sẵn shader sang DXBC lúc build: khởi tạo lạnh 813 → 360–430 ms.
  - Nhiều cửa sổ trong 1 process Electron, chia segment liên tiếp cho từng worker + work-stealing: overhead seek `<video>` mỗi segment 150–344 → 11–20 ms.
- **Kết quả `motion-reel` 15 s:** WebGL2 9,90 s → D3D11 + FFmpeg 8,52 s → **Direct NVENC 3,88 s** (P4, w=2) / 3,62 s (P1). Vòng render đạt 87–100% trần NVENC lúc đó.

### Vòng 4 — Dòng thời gian từng chặng và giả thuyết "x100"

- **Khởi nguồn:** "project chưa perfect đâu", yêu cầu breakdown + giả thuyết x100, kể cả giả thuyết "mơ mộng".
- **Đo (bảng của người dùng, trung vị 3 lần, 5 workload):** vòng render ~63%, mở trang + khởi tạo GPU ~21%, mỗi khoản khác < 5%. Trong vòng render:
  - `motion-reel`: NVENC bận 100%, main thread chờ NVENC 0,92 ms/frame.
  - `sub=8` 1 worker: giới hạn ở main thread Electron; đọc marker 0,41–1,76 ms/paint; GPU chỉ bận 34%. (Đây là phép chèn trễ ở [mẫu 4](#22-mười-ba-mẫu-suy-luận-đã-tìm-ra-bottleneck).)
  - Atlas / nhiều worker: GPU bận 64–93%.
- **Phân tích:** 10 giả thuyết x100 (daemon, muxer tự viết, NVDEC trực tiếp, atlas, replay display list, NVOF blur, ghép bitstream, P-skip frame trùng, renderer riêng, phân tán nhiều máy). Kết luận: với kiến trúc "Chromium raster từng subframe + 1 NVENC" thì không còn x2–x10; muốn nhảy phải **làm ít việc đi**.
- **Sửa** (người dùng chọn, vào `a39fc17`):
  - `--nvof` / `--blur-mode optical-flow`: chỉ render 1 frame/frame, dùng khối OFA tạo vector chuyển động rồi blur bằng shader. Mặc định `NV_OF_PERF_LEVEL_MEDIUM`, tắt temporal hints để giữ determinism.
  - Tự đếm nhân NVENC (NVML + bảng SKU, ghi đè bằng `SEEK2MP4_NVENC_ENGINES`), mỗi engine một `nvThread`, tự tăng số worker. **Đính chính:** RTX 5060 chỉ có 1 NVENC; 2 NVENC từ 4070 Ti/4080/4090/5070 Ti/5080; 3 NVENC ở 5090 desktop.
- **Kết quả:** `motion-reel` có blur 9,12 s (`sub=8`) → 3,67 s (`--nvof`). `dom-motion` 8 s có blur 4,42 s → 1,99 s.

### Vòng 5 — Bỏ trung gian bề mặt: muxer, warm renderer, temporal atlas

- **Khởi nguồn:** triết lý của người dùng: 1 máy NVIDIA, đi thẳng HTML → MP4, ít trung gian nhất. Người dùng nhấn mạnh việc giảm ghi ổ cứng.
- **Phát hiện:** sau Direct NVENC vẫn ghi 45 MB `.h264` tạm, spawn FFmpeg đọc lại, ghi `.mp4`, rồi `+faststart` chép lại lần nữa (~136–181 MB ghi SSD, 80–200 ms). Khởi động/thoát chiếm tới 62% wall ở clip ngắn.
- **Sửa** (`1b06540`): muxer MP4 tự viết (Annex-B → AVCC, `ftyp → moov → mdat`, ghi 1 lần); `createRenderer()` giữ Electron + D3D11 + NVENC/NVOF sống giữa các job; temporal atlas gom 4–8 frame đầu ra vào 1 paint; `--preset fast|balanced|quality`.
- **Kết quả:** mux 201 → 26–28 ms, ghi SSD giảm 3–4× (còn đúng 1× kích thước file), không cần FFmpeg cho đường NVENC. Warm `motion-reel` 1,80–1,96 s; warm `dom-motion` 8 s `sub=1 --atlas --preset fast` 0,76 s (632 fps).
- **Thử và bỏ:** `SEEK2MP4_MKDEV=1` (đọc marker trên device riêng) làm `--nvof` chậm thêm 13%, nên để opt-in.

### Vòng 6 — "Core bên dưới chưa direct": đi theo từng byte

- **Khởi nguồn:** "nhìn bề mặt thì ít trung gian, nhưng core bên dưới chưa direct, ví dụ stream thì lấy dữ liệu gửi thẳng lên luồng".
- **Đo:** đọc mã lõi và vẽ đường đi thật của dữ liệu qua 4 process ([mẫu 7](#22-mười-ba-mẫu-suy-luận-đã-tìm-ra-bottleneck)).
- **Phát hiện:**
  - Sau NVENC: copy vào `nvMemBuf` → đợi hết segment → `napi_create_buffer_copy` sang V8 → TCP loopback mới mỗi segment → `Buffer.concat` ở Node → đợi **hết video** mới ghi file. Tức 4–5 lần copy và giữ toàn bộ video trong RAM.
  - 3 lần CPU đứng chờ GPU mỗi frame ở `--nvof` (`Map` marker, spin `GetData`, `Map(1×1)` chờ OFA).
  - Mutex toàn cục `gGpu.nvDevMtx` cho mọi NVENC, hàng đợi NVENC chỉ sâu 2.
- **Sửa** (`73f10e1`): worker 0 ghi thẳng AVCC vào `output.mp4` từ C++ (vùng header `+faststart` đặt trước); worker sau ghi vào Named Shared Memory rồi nối vào cuối; `renderStream()`/`-o -` phát fMP4; mỗi engine một `ID3D11Device` riêng; hàng đợi NVENC 2 → 4; `gpuThread` riêng. Sửa luôn lỗi race NVOF có từ trước (bind flags sai đặc tả, trước đó lỗi 0/4 lần ở độ phân giải nhỏ).
- **Kết quả:** mux 201 ms (FFmpeg) → **2 ms** (w=1) / 12–19 ms (w=2); 0 byte video qua TCP/V8. Warm `motion-reel` `--nvof` 2,40 → 2,13 s.

### Vòng 7 — Soi từng dòng trên đường nóng

- **Khởi nguồn:** "trực giác của tao vẫn còn gì đó".
- **Phát hiện 8 chỗ, mỗi chỗ có số dòng code:**
  1. 1.800–4.320 IPC Mojo mỗi lần render mà không ai đọc (`seek2mp4-painted-req`, gói `copied` gửi ngay trước `ack`).
  2. Main thread Electron vẫn gọi `OpenSharedResource1` + `Map(marker)` đồng bộ; ở `--nvof` còn mở handle 2 lần.
  3. SHM thực ra vẫn copy 3–4 lần (`nvMemBuf` → `memcpy` vào SHM → copy sang V8 → `Buffer.concat`).
  4. `media-seek.cjs` gọi `getBoundingClientRect()` + `getComputedStyle()` mỗi frame (ép layout), `clearRect` 8,3 MB vô ích.
  5. NVOF: huỷ và tạo lại session mỗi segment (27–39 ms/segment, ~7% wall); 3 lần CPU chờ GPU mỗi frame.
  6. NVENC chạy chế độ đồng bộ, submit + lock + AVCC + ghi đĩa chung 1 luồng.
  7. TTFB live stream ~507 ms vì fragment bằng cả segment 2 s.
  8. Lãng phí ở biên segment: `display:none` + 2 rAF, `app.getAppMetrics()` mỗi segment, warm-up tuần tự, chia tải theo số segment chứ không theo số frame.
- **Sửa** (`f89326f`, 4 gói):
  - A: bỏ IPC thừa, bỏ `Buffer.concat`, cache layout trong `media-seek.cjs`, bỏ `getAppMetrics`.
  - B: paint không chạm D3D11 trên main thread (chỉ `DuplicateHandle` rồi đẩy sang `gpuThread`, `OpenSharedResource1` đúng 1 lần, ack sớm); `nvThread` ghi thẳng vào trang SHM; `nvIoThread` ghi đĩa; giữ session NVOF giữa segment (27–39 → 6–9 ms/segment); flow trung gian `R16G16_FLOAT`.
  - C: CMAF chunk mỗi 15 frame (TTFB 507 → 65–86 ms); daemon CLI tự thoát khi rảnh.
  - D: giải mã `<video>` bằng Media Foundation/NVDEC ngay trong addon, ghép DOM + video bằng một compute shader; bỏ WebCodecs, Canvas2D và vòng đổi màu NV12 → BGRA → NV12. PSNR so với WebCodecs 51,76 dB; seek trung bình 0,66 → 0,20 ms.
- **Kết quả:** warm `motion-reel` **1,48 s (605–609 fps)**; CLI `--daemon` 1,46 s; `dom-motion` 8 s `--nvof --atlas` 0,98 s.

### Vòng 8 — So với Playwright

- Đo Playwright trên cùng máy (cho dùng `h264_nvenc -qp 14` để công bằng) và tách thời gian bên trong:
  - `page.screenshot()` chiếm 66–93% (GPU → CPU, nén PNG/JPEG, qua CDP): 204 ms/frame (PNG), 39,5 ms/frame (JPEG).
  - `window.seek` + chờ 2 rAF: 10–25 ms/frame.
- seek2mp4 không có bước nào trong số này: texture ở yên trong VRAM, marker đồng bộ, mux 1–2 ms. Bảng kết quả ở [mục 1.1](#11-trước-và-sau).

### Vòng 9 — Khoảng trống đo lường (12 giả thuyết)

- **Khởi nguồn:** người dùng đưa danh sách 12 điểm chưa được đo tách bạch, kết luận: "đang đứng trước một measurement gap, không phải một danh sách tối ưu chưa đủ dài".
- **Đo:** `nvidia-smi` 50 ms, `psutil` theo loại process, probe CDP, thử `sharedTexturePixelFormat: 'nv12'`, micro-benchmark D3D11, Perfetto 7,4 MB, `--trace-gc`, khớp 900 frame với video gốc.
- **Bác bỏ hoặc đã ổn:** Canvas2D bị software raster (không); `HeadlessExperimental.beginFrame` qua CDP (không có trong Electron 45); xuất NV12 từ Viz (chậm hơn BGRA 70%); giới hạn session NVENC (không có); V8 GC (1,51 ms tổng). Lệch frame `<video>` có thật ở đường WebCodecs (24/900) nhưng NVDEC native đã sửa (0/900).
- **Mỏ vàng thật:**
  1. `Map()` đọc 8 pixel marker: **713 µs/paint**, gấp 16 lần một compute shader cả frame (44 µs). Ở `sub=8` 1 worker chiếm ~49% thời gian render.
  2. 5 vòng spin `GetData + SwitchToThread()` + spin của driver trong `Map`: main đốt 80–210% CPU, giành CPU của Chromium. Ở `w=8`, SM rơi 72 → 53%, ENC rơi 98,7 → 46,6%.
  3. `setFrameRate(960)`: **1.628 `DidNotProduceFrame` cho 100 paint thật**, `gpu-process` 99,8% CPU.
  4. Thiếu test determinism cho NVOF warm và độ khớp từng frame video.
- **Sửa** (`d122901`): đồng bộ NVENC/NVOF bằng `Flush()` GPU-GPU thay vì CPU chờ; bỏ `Map` trong `syncNvofFlowOutput`; ring NVOF 4–16 slot, gom copy các ô atlas thành 1 batch; `ID3D11Fence` chỉ ở điểm drain; paint rate 480 Hz cho atlas/nhiều slot; daemon rảnh hạ về 30 fps sau 2 s; thêm 2 test CI.
- **Kết quả:** `dom-motion` 8 s `--nvof --atlas` w=1 +41%, `--nvof` w=2 +48,6%; CPU main −28–46%, `gpu-process` −24%. SHA-256 trùng file golden.
- **Bẫy gặp khi làm:**
  - `ID3D11DeviceContext4::Signal()` tốn ~112 µs/lần (kernel escape). Dùng cho từng subframe làm `accumMs` 5 → 108 ms. `Flush()` nhanh hơn cả Fence lẫn Query.
  - Hạ `setFrameRate(1)` sau 25 ms rảnh khiến BeginImplFrame kế tiếp hẹn sau 1 s (`seg0 overhead = 966 ms`). Sửa: chờ 2 s và hạ về 30 fps.
  - `--enable-features=SkiaGraphite` chậm hơn (2,32 vs 1,52 s); bộ cờ zero-copy/vsync chậm thảm (15,52 s).

### Vòng 10 — Đo tầng silicon

- **Khởi nguồn:** người dùng vẽ thang tầng ([mục 2.3](#23-thang-các-tầng-đo)) và chỉ ra 5 tầng còn đo được; quan trọng nhất là throttle nhiệt có thể làm sai mọi số.
- **Kết quả đo:**
  - **Xung/nhiệt/điện** (58 s, 9 workload): 0% throttle, tối đa 59°C, 86,7 W / giới hạn 130 W. Ở `w=8` xung SM ghim 2.002 MHz mà SM% vẫn tụt ⇒ chậm ở `w=8` không phải do nhiệt.
  - **DPC/ISR:** `% DPC` 0,6–2,5%, không có bão DPC. HAGS bật. Ghim luồng vào core 0 **tệ hơn** không ghim (core 0 gánh DPC; 5600H chỉ 1 CCX nên không lợi L3).
  - **NVENC:** xem [3.3](#33-đo-trần-silicon-riêng-từng-khối). Nội dung có blur encode nhanh hơn sắc nét tới 29%.
  - **OFA** (lần đầu đọc được counter `ofa`): ở `medium`, OFA 93% mới là nút thắt, không phải shader hay NVENC. `fast` cho 660 fps có blur, ENC 99%, PSNR so với `medium` 51,5 dB.
  - **Shader:**

| Shader | temps | Lệnh | Sample/ld | GPU time | Băng thông hiệu dụng |
| --- | ---: | ---: | ---: | ---: | ---: |
| `kPackNv12DirectCsHlsl` | 7 | 133 | 4 | 35,2 µs | 323,8 GB/s (96,4% đỉnh) |
| `kAccumCsHlsl` | 5 | 33 | 2 | 97,3 µs | 426 GB/s (có L2 hit) |
| `kPackNv12SumCsHlsl` | 8 | 153 | 4 | 69,5 µs | 283,6 GB/s |
| `kCompositeVideoNv12CsHlsl` | 13 | 301 | 12 | 56,0 µs | 258,7 GB/s |
| `kNvofDilateH + V` | 4 | 25+25 | 1+1 | 57,2 µs | 36 GB/s (không cần LDS) |
| **`kNvofBlurNv12CsHlsl`** | **20** | **957** | **145** | **517,5 µs** | 69,6 GB/s |

  Trạng thái đổi state D3D11 ≈ 0 µs. Chỉ có shader blur NVOF là đáng tối ưu.
- **Sửa** (`536a663`, prompt do agent viết, worker khác thực hiện):
  - `--preset fast` dùng `NV_OF_PERF_LEVEL_FAST` (vẫn ghi đè được bằng `SEEK2MP4_NVOF_PERF`).
  - Shader blur: một vector flow chung cho khối 2×2, số tap thích ứng theo độ dài blur, cộng dồn `float4(Σw·fg, Σw)` thay `lerp` từng tap. temps 20 → 14, lệnh 957 → 239, **517 → 104–108 µs**. PSNR so với `sub=8` 47,06 dB (shader cũ 47,08 dB).
  - `--segment-seconds auto`: mỗi worker một segment.
- **Kết quả:** `dom-motion` 8 s `--nvof` 0,87 → **0,72 s (667 fps)**; `motion-reel` `--nvof` 1,82 → 1,56 s (1,49 s với `auto`). `auto` không có tác dụng khi không NVOF vì NVENC đã 98–99%.

### Vòng 11 — Dữ liệu còn bị chuyển qua lại không? (Core v4.2)

- **Khởi nguồn:** nghi dữ liệu còn trung chuyển thừa, hoặc có nhân xử lý bị giữ.
- **Đo:** đọc mã thuần tuý, không chạy benchmark (để không tranh GPU với worker đang chạy vòng 10).
- **Phát hiện 6 chỗ:** `seekVideoTo()` copy NV12 cho mọi frame bị bỏ qua khi tua; `gGpu.nvofMtx` toàn cục quanh `nvOFExecute`; copy thừa 8,3 MB `vidCompTex → ofFrameTex` ở `<video> + --nvof`; `findSC()` quét Annex-B từng byte; live fMP4 tạo/huỷ SHM 340 lần; worker đuôi đi qua SHM.
- **Sửa** (`40b862f`): cả 5 mục, có biến môi trường để bật lại đường cũ.
- **Kết quả: gần như không nhanh hơn gì** (chỉ mux live 49 → 38 ms). Xem [mục 6](#6-các-thay-đổi-không-làm-nhanh-hơn) để biết vì sao. Đây là bằng chứng rằng phần mềm đã mỏng tới sàn ở các đường này.

### Vòng 12 — Lệch hash cold/warm, audio, encoder khác hãng (`bd20270`)

- **Phát hiện khi làm v4.2:** cùng warm renderer, `renderStream()` lần 1 và lần 2 cho hash khác nhau.
- **Nguyên nhân:** `resetCompositorForNextSegment()` chỉ chạy từ segment thứ 2 và chạy **trước** `window.seek(t0)`. Chromium dựng lại layer khi phần tử vẫn giữ transform cũ, gây lệch subpixel (thanh progress `scaleX` của `motion-reel`; `.card` đổi từ transform 2D sang 3D ở `dom-motion`).
- **Sửa:** mọi segment, kể cả segment đầu, đều seek trước rồi mới reset compositor. Cold w=1 = cold w=2 = warm 1..3, cả với stream. Thêm test hồi quy.
- **Cùng commit:** `--audio auto|<file>` ghép AAC từ MP4 nguồn mà không cần FFmpeg (mux thêm ~0–1 ms); `--encoder qsv|amf` qua FFmpeg (chưa benchmark vì máy không có Intel iGPU / AMD).

### Vòng 13 — Lãng phí ở tầng điều phối (Core v4.3)

- **Khởi nguồn:** người dùng chỉ ra bộ đo silicon đo từng lệnh, không đo tổng theo luồng/theo copy. Đưa 5 nghi vấn và 8 phép đo.
- **Kết quả 8 phép đo:**

| # | Đo | Kết quả | Kết luận |
| --- | --- | --- | --- |
| 1, 6 | CPU từng luồng (user/kernel) | AVCC + SHM chỉ 27 µs/frame (1,6% một nhân) | Giả thuyết "nvThread đốt 0,5 nhân" **sai** |
| 2 | `BeginMainFrame` / `DidNotProduceFrame` | `sub=8`: 1.400 BMF cho 960 paint; atlas NVOF: 300 BMF cho ~30 paint/slot | **Lãng phí thật:** `preload.cjs` gọi rAF vô điều kiện |
| 3 | `CopySubresourceRegion`/paint | Đúng 1 copy cần thiết mỗi đường | Đã tối ưu |
| 4 | `CreateTexture2D` khi render | 0 | Đã tối ưu |
| 5 | Chờ `devMtx` | Không NVOF: ~0; NVOF atlas w=2: 172,7 ms | **Lãng phí thật:** OFA và NVENC khoá nối tiếp |
| 7 | Số lần NVDEC decode ở `sub=8` | 1,00×/frame | Đã tối ưu |
| 8 | `nvOFInit` mỗi segment | 1 lần/engine | Đã tối ưu |

- **Quét paint rate** thay vì nhận đề xuất 72 Hz (đề xuất đó sẽ chậm 5,9×, vì seek2mp4 paint 300–700 lần/giây chứ không phải 60):

| `setFrameRate` | `dom2 sub=8 w=1` | `dom8 --nvof w=2` | `reel 6s w=2` | `dom8 --nvof --atlas w=2` |
| ---: | ---: | ---: | ---: | ---: |
| 120 Hz | 8.044 ms | 2.104 ms | 2.265 ms | 801 ms |
| 240 Hz | 4.030 ms | 1.066 ms | 1.289 ms | 772 ms |
| 480 Hz | 2.021 ms | 727 ms | 961 ms | **748 ms** |
| **720 Hz** | **1.366 ms** | 716 ms | ~915 ms | — |
| 960 Hz | 1.500–1.540 ms | 713 ms | 903 ms | 757 ms |

  Một paint 1080p mất ~1,35 ms. Ở 960 Hz (chu kỳ 1,04 ms) paint hay trượt sang nhịp thứ hai; ở 720 Hz (1,39 ms) khớp từng nhịp.
- **Sửa** (`3342e55`): rAF chỉ đăng ký khi còn slot (watchdog chuyển sang `setInterval` 250 ms); 720 Hz cho non-atlas, 480 Hz cho atlas; bỏ `devMtx` trên `nvOFExecute` và `nvEncMap/Encode/Unmap` (dựa vào `SetMultithreadProtected(TRUE)`, bật lại bằng `SEEK2MP4_DEV_LOCK=1`); đặt tên luồng.
- **Kết quả:** BMF 1.400 → 960 (đúng 1,00×), atlas NVOF 300 → 29; `dom2 sub=8` −8,6% wall, −22% CPU; `dom8 --nvof --atlas` trung vị 819 → 776 ms và hết spike.

### Vòng 14 — Khép kín chuỗi bằng chứng

- **Khởi nguồn:** người dùng phản biện câu "đã đo đủ từ silicon tới Blink" bằng 10 điểm.
- **Kết quả:**

| # | Điểm phản biện | Đo được | Trạng thái |
| --- | --- | --- | --- |
| 1 | `ENC 99%` mà chỉ đạt 85% trần ⇒ 15% bị đói? | Trần cũ sai hệ quy chiếu. So với trần đúng đường: reel 100%, dom 94,4%, dom NVOF 90–91%. w=2/3/4 phẳng. | Đóng, đính chính trần cũ |
| 2 | 61–188% CPU browser chưa biết là gì | 99,4% đã gán tới luồng/DLL: `nvwgf2umx.dll` 35–59%, `msmpeg2vdec.dll` 16,5%, `CrBrowserMain` 17–21,5% | Đóng |
| 3 | "96,4% GDDR6" chỉ là trong 1 shader | Đúng. Cả frame chỉ dùng 6–12% băng thông | Đính chính |
| 4 | `devMtx` 172,7 ms mà chỉ giảm 43 ms | 172,7 ms là tổng 2 engine × 3 lần chạy; sau v4.3 `calls=0` | Đóng |
| 5 | Map 22 µs là texture nội bộ | Đúng. Shared texture thật của Chromium ở P0: **375–636 µs p50**, kể cả trên device riêng, vì phải chờ Chromium raster xong | Đính chính |
| 6 | Trần 774,6 fps đo bằng FFmpeg raw | Đo lại đúng đường D3D11: đăng ký D3D11 + EOS/reconfigure tốn 0% | Đóng |
| 7 | BMF 1,00× chưa đo lại sau 720 Hz | Vẫn 1,00× ở w=1/2/4 | Đóng |
| 8 | `w=8` chậm do đâu chưa đo trực tiếp | reel w=8 tách process (1.941 ms) ≈ chung process (1.973 ms) ⇒ không phải GPU process mà là 8 session đè lên 1 NVENC + 1 NVDEC. `sub=8 w=4`: tách process 1.275 ms vs chung 2.045 ms ⇒ lý do `sub≥3` phải tách process | Đóng |
| 9 | BeginImplFrame rỗng là giới hạn phần mềm | Đúng. `VizCompositorThread` đốt ~30% một nhân, 96–100% kernel time | Đính chính, đã lượng hoá |
| 10 | "Bước tiếp = nhiều NVENC" sai cho NVOF | Đúng. NVOF `fast` trên GPU 2 NVENC/1 OFA chỉ tới ~950–1.000 fps; NVOF `medium` bị OFA chặn, nhiều NVENC không giúp | Đính chính |

- **Phần chênh còn lại của `motion-reel`** (1.455 ms wall so với 1.335 ms trần): ~60 ms lệch tải giữa 2 worker (480 vs 420 frame), ~30 ms warm-up, ~30 ms đóng gói `moov`. Thử chia đều bằng `--segment-seconds 7.5` thì **chậm hơn** (1.493 ms) vì keyframe gần nhất ở 7,95 s nên phải giải mã bỏ cả GOP trước đó.
- `SEEK2MP4_NVENC_TUNING=ll`/`ull` không nhanh hơn `hq`.

### Vòng 15 — Trần NVENC phụ thuộc QP (QP mặc định 14 → 11)

- **Khởi nguồn:** sau khi tài liệu ghi "đã hết mức", người dùng hỏi còn mỏ vàng không. Claude nhìn vào cấu hình của khối đang chặn: cả `motion-reel` lẫn `dom-motion` đều bị NVENC chặn, và NVENC chạy `constqp` 14 cố định. **Mọi trần NVENC trong vòng 10 và 14 đều đo ở QP 14**, chưa ai quét QP. Thêm một dấu hiệu: output `motion-reel` 24,8 Mbps, gấp đôi video nguồn (11,6 Mbps).
- **Đo:** `.tmp/gold/qp-sweep.mjs` tạo warm renderer, chỉ đổi `qp`, chạy 3–5 lần lấy trung vị, có lượt đảo thứ tự QP để loại ảnh hưởng nhiệt/xung. Thêm `nvidia-smi dmon` và PSNR so với bản QP thấp nhất.
- **Lần đo đầu bị nhiễu?** Lần quét đầu không đơn điệu (QP 8 nhanh hơn QP 14), nên chạy lại 5 lần với thứ tự đảo. Kết quả lặp lại trong khoảng ±10 ms, tức là hiệu ứng thật chứ không phải nhiễu.
- **Đối chứng thất bại:** thử mã hoá lại bằng `ffmpeg -hwaccel cuda ... h264_nvenc` để kiểm tra ngoài engine. Không dùng được: riêng bước giải mã NVDEC đã chỉ ~744 fps nên ffmpeg bị chặn ở bước giải mã. Kết luận chỉ dựa trên engine thật + `nvidia-smi`.
- **Kết quả `motion-reel` 15 s** (`--preset fast`, w=2, `--segment-seconds auto`, ms trung vị):

```
QP:   8    10   11   12   13   14   15   16   17   18   19   20   21   22   23   24   26
ms: 1376 1350 1344 1384 1420 1460 1458 1359 1415 1440 1424 1419 1418 1290 1290 1299 1369
```

- **Kết quả `dom-motion` 24 s** (1.440 frame, `sub=1`, `--preset fast`, w=2):

```
QP:  1    4    6    8    9    10   11   12  | 13   | 14   16   18   22   24
ms: 1761 1722 1701 1715 1693 1696 1686 1691 | 1783 | 2087 2167 2273 2114 2098
```

- **Phát hiện:**
  - Tốc độ NVENC **không tỉ lệ với lượng bit** (QP 8 nhiều bit hơn mà vẫn nhanh hơn QP 14) mà có dạng răng cưa, với một vách giữa QP 12 và 14. QP 14 mặc định nằm đúng chỗ chậm.
  - `nvidia-smi dmon`: NVENC bận **99% ở cả QP 11 lẫn QP 14**, nhưng mỗi frame tốn 1,165 ms (QP 11) so với 1,452 ms (QP 14). Không có gì trong pipeline rẻ đi khi QP thấp hơn, nên đây là hành vi bên trong NVENC (nhiều khả năng do bộ quyết định chế độ mã hoá).
  - Chất lượng: QP 11 có PSNR **cao hơn** QP 14 (`dom` 52,36 so với 52,06 dB; `reel` 52,09 so với 51,49 dB, so với bản QP 1/QP 8).
- **Sửa:** QP mặc định của NVENC 14 → 11 (`src/qp.ts`, `DEFAULT_NVENC_QP`). QSV/AMF giữ 14 vì chưa đo vách QP trên các encoder đó. Sửa luôn khoá cache của daemon (trước đây `qp ?? 14`, sẽ làm request `--qp 14` tường minh dùng nhầm renderer QP 11) và fallback `Number(qp) || 14` (từng biến `--qp 0` thành 14).
- **Kết quả (warm, QP 14 → QP 11):**

| Workload | QP 14 | QP 11 | Nhanh hơn | File |
| --- | ---: | ---: | ---: | ---: |
| `dom-motion` 24 s không blur | 2.091 ms (689 fps) | **1.678 ms (858 fps)** | **+24,6%** | 4,29 → 6,47 MB (+51%) |
| `dom-motion` 24 s `--nvof` fast | 2.094 ms | **1.913 ms** | **+9,5%** | 8,14 → 10,96 MB (+35%) |
| `motion-reel` 15 s | 1.458–1.461 ms | **1.344–1.350 ms** | **+8,6%** | 46,4 → 58,8 MB (+27%) |
| `dom-motion` 24 s `--nvof` balanced | 3.042 ms | 3.048 ms | 0% (OFA chặn, đúng như vòng 14 dự đoán) | +32% |

- Render mặc định sau khi sửa trùng từng byte với `--qp 11`.
- **Đã kiểm trên GPU thứ hai (RTX 5060 desktop, NVENC Blackwell, driver 617.42):** vách vẫn nằm ở QP 14. `dom-motion` 24 s `--preset fast` (median 3 lần): QP 8 = 1,46 s, **QP 11 = 1,42 s**, QP 12 = 1,47 s, QP 13 = 1,48 s, **QP 14 = 1,67 s (+18%)**, QP 18 = 1,94 s, QP 22 = 1,81 s. QP 11 là điểm nhanh nhất trên cả hai đời NVENC.

### Vòng 16 — Preset mặc định `balanced`: P4 → P2

- **Khởi nguồn:** tiếp tục mẫu 13 ("trần đo ở cấu hình nào?"). Liệt kê các tham số của NVENC thì thấy preset mặc định là `balanced` = **NVENC P4 + spatial AQ + OFA medium**, trong khi mọi con số đẹp từ vòng 5 tới vòng 15 đều đo bằng `--preset fast` (P1). Chưa ai đo xem người dùng chạy mặc định trả giá bao nhiêu và đổi lại được gì.
- **Đo:** `qp-sweep.mjs` với `preset` và `SEEK2MP4_NVENC_PRESET=p1..p4` để tách mức P khỏi AQ. QP 11, `dom-motion` 24 s, w=2, 3 lần lấy trung vị; PSNR so với bản QP 1 (P1).

| Cấu hình | ms | File | PSNR |
| --- | ---: | ---: | ---: |
| P1 (`fast`) | **1.678** | 6,47 MB | 52,36 |
| P2 | 1.728 | 6,30 MB | 52,37 |
| P3 | 2.395 | 6,10 MB | 52,39 |
| P4 | 3.013 | 6,05 MB | 52,40 |
| P1 + AQ | 1.785 | 7,43 MB | 52,60 |
| P2 + AQ | 1.762 | 7,24 MB | 52,61 |
| **P4 + AQ (`balanced` cũ)** | **3.064** | 6,96 MB | 52,66 |

- **Phát hiện:**
  - Chi phí nằm ở **mức P**: P1 → P4 tốn gấp 1,8 lần thời gian, chỉ đổi được file nhỏ hơn 6,5% và PSNR +0,04 dB. Ở QP cố định, preset chủ yếu đổi hiệu quả nén chứ hầu như không đổi chất lượng.
  - **AQ rẻ** (~6% thời gian) và tăng PSNR +0,25 dB, nên giữ AQ cho `balanced`.
  - `motion-reel` cho cùng xu hướng: P4 + AQ 2.130 ms, P2 + AQ 1.406 ms, file +3,6%, PSNR 52,27 → 52,24 dB.
- **Đính chính vòng 14:** `--nvof` balanced được ghi là "OFA-bound 93%" (đo ở QP 14). Đo lại ở QP 11 với `nvidia-smi dmon`: **ENC 100%, OFA 79%**, tức khối chặn thật là NVENC P4. Sau khi đổi sang P2: 3.037 → 2.632 ms (+15%), lúc này **OFA 89%** mới đúng là khối chặn.
- **Probe OFA nửa độ phân giải** (cho bước tiếp theo): render `--nvof` balanced ở 540×960 (OFA chạy trên 704×960 sau khi pad). OFA chỉ bận ~40% dù đạt 669 fps, tức sức chứa OFA tăng ~2,8 lần so với 1080×1920 (79% ở 474 fps). Nếu tính flow trên ảnh thu nhỏ một nửa rồi nhân đôi vector, `--nvof` balanced có thể hết bị OFA chặn. Chưa làm vì cần thêm pass downscale và kiểm chứng PSNR so với `sub=8`.
- **`--nvof` fast ở QP 11:** w=2/3/4 cho 2.029/1.979/2.042 ms (lệch ±7% giữa các lần). ENC 82–86%, OFA 69–73%, SM 82–90%. Không có khối đơn lẻ nào để gỡ; SM đang tiến gần trần.
- **Quan sát phụ:** với `--segment-seconds auto`, output w=3/w=4 khác byte so với w=2. Đã kiểm tra: 720/1.440 frame khác nhau, đúng bằng các segment bắt đầu ở vị trí mới, PSNR giữa hai bản 58–62 dB. Tức chỉ khác vị trí keyframe/mức encode, không khác nội dung blur. Đã ghi chú vào JSDoc của `SegmentSecondsOption`.
- **Sửa:** `resolve_nvenc_preset()` trả P2 cho `balanced` (vẫn giữ AQ); đường FFmpeg `h264_nvenc` cũng `-preset p2`. `fast` (P1) và `quality` (P6 + AQ) giữ nguyên.
- **Kết quả, đường mặc định không dùng biến môi trường (warm, QP 11, 5 lần):**

| Workload | `balanced` cũ (P4 + AQ) | `balanced` mới (P2 + AQ) | Nhanh hơn | File | PSNR |
| --- | ---: | ---: | ---: | ---: | ---: |
| `dom-motion` 24 s | 3.064 ms | **1.806 ms** | **1,70×** | +4% | −0,05 dB |
| `motion-reel` 15 s | 2.130 ms | **1.370 ms** | **1,55×** | +3,6% | −0,03 dB |
| `dom-motion` 24 s `--nvof` | 3.037 ms | **2.632 ms** | 1,15× | +3% | — |

- **Đã kiểm trên RTX 5060 desktop (Blackwell):** `motion-reel` 15 s `--warm 3`, P4 = 1,57 s, P2 mặc định = 1,06 s, tức **1,48×**. Vậy P2 đúng trên cả Ampere lẫn Blackwell.

### Vòng 17 — Tầng sâu: nút NVENC và DVFS của GPU

- **Khởi nguồn:** "tìm bottleneck ở tầng sâu". Sau vòng 15–16, mọi workload chính đều bị NVENC chặn ở 99%. Câu hỏi: bên trong NVENC, 1,165 ms/frame đi vào đâu, và có gì nằm dưới cả tầng D3D11 không?

#### 17a. Các nút NVENC mà engine chưa từng đặt (kết quả âm tính)

- **Đo:** code đo tạm trong `initNvencSession()` ghi ra cấu hình driver chọn theo preset, và cho ghi đè từng trường bằng biến môi trường `SEEK2MP4_X_*` (đã gỡ sau khi đo). Driver chọn cho `fast`: `mvPrecision` = 1/4 pixel, CABAC, 1 slice, `adaptiveTransformMode` tự động, số frame tham chiếu tự động, deblocking bật.
- **Kết quả** (`dom-motion` 24 s, `fast`, QP 11, 3 lần; baseline trôi 1.722 → 1.726 → 1.794 ms trong cùng phiên):

| Nút | ms | File | Kết luận |
| --- | ---: | ---: | --- |
| baseline | 1.722–1.794 | 6,47 MB | |
| Vector nguyên pixel / nửa pixel | 1.695 / 1.713 | 6,78 / 6,70 MB | trong nhiễu |
| CAVLC thay CABAC | 1.705 | 7,60 MB | trong nhiễu, file to hơn |
| Tắt / bật biến đổi 8×8 | 1.712 / 1.733 | 6,46 / 6,47 MB | trong nhiễu |
| 1 frame tham chiếu | 1.738 | 7,58 MB | trong nhiễu |
| GOP 60 / 1.000 | 1.766 / 1.741 | 7,52 / 6,47 MB | trong nhiễu |
| 2 / 4 / 8 slice | 1.790 / 1.802 / 1.825 | 6,55–6,74 MB | **chậm hơn** 4–6% |

- **Kết luận:** chi phí NVENC mỗi frame không nằm ở ước lượng chuyển động, mã hoá entropy, biến đổi hay số tham chiếu. Ngoài QP (vòng 15) và mức P (vòng 16), tầng cấu hình NVENC đã hết nút để vặn.
- **Bẫy khi đo:** ffmpeg đọc stdin nên "ăn" mất các dòng cấu hình của vòng lặp shell; luôn dùng `ffmpeg -nostdin` trong script.

#### 17b. GPU hạ xung khi nghỉ (DVFS): phạt 190–330 ms mỗi lần render sau khoảng nghỉ

- **Manh mối:** trong mọi bộ đo warm, luôn có một lần chậm hơn ~100–120 ms. In thứ tự thật thì đó là lần đầu tiên, và segment 0 của lần đó có overhead 45 ms (sau ~7 ms).
- **Giả thuyết:** driver hạ GPU xuống P-state thấp khi nghỉ, và phải mất thời gian leo lại P0.
- **Đo 1:** cùng một warm renderer, render 4 s (240 frame) liền nhau rồi nghỉ 8 s, ghi xung bằng `nvidia-smi --query-gpu=timestamp,pstate,clocks.sm,clocks.video -lms 50`. Liền nhau: 353–371 ms. Sau 8 s nghỉ: **553–619 ms** (+55–70%). Log xung: GPU ở **P8** (SM 210 MHz, video 555 MHz) và giữ nguyên P8 khoảng **400–500 ms đầu** của lần render rồi mới lên P0. NVENC chạy theo xung video.
- **Đo 2 (ngưỡng):**

| Nghỉ trước khi render | Render 4 s |
| --- | ---: |
| 0 / 250 / 500 / 1.000 ms | 296–348 ms |
| 2.000 ms | 490 ms |
| 3.000 ms | 503 ms |
| 5.000 ms | 647 ms |

- **Ý nghĩa:** chỉ cần nghỉ quá ~1,5 s là lần render sau chịu phạt 190–330 ms. Đây đúng là cách dùng phổ biến của daemon/API (mỗi request cách nhau vài giây trở lên). Với clip 15 s (~1,35 s) phạt khoảng 15–25%; với clip ngắn có thể gần gấp đôi. Mọi benchmark warm trước đây chạy liền nhau nên không thấy.
- **Lưu ý đo lường:** `nvidia-smi` chỉ cập nhật giá trị khoảng mỗi 0,5 s dù hỏi mỗi 50 ms, nên thời điểm lên P0 chỉ chính xác tới ~0,5 s.
- **Chưa sửa.** Mọi cách sửa đều đổi lấy điện năng hoặc thay đổi cài đặt hệ thống, xem [mục 8](#8-việc-còn-bỏ-ngỏ).

### Vòng 18 — Ba câu hỏi gốc áp cho toàn bộ engine

- **Khởi nguồn:** người dùng chê các vòng 15–17 là "vặn tham số" (đánh đổi chất lượng hoặc dung lượng), không phải gỡ lãng phí. Orchestrator giao agy một brief có sáu giả thuyết hẹp; người dùng gạt đi và yêu cầu dùng đúng ba câu hỏi gốc: **dữ liệu có bị copy vào chỗ này rồi đưa ra chỗ khác không? Có gì đang giữ CPU, giữ GPU không? Có gì thừa không?**
- **Cách làm (discovery, agy):** đi theo một frame từ `window.seek(t)` tới byte cuối trong file, cho cả `<video>`, DOM và `--nvof`, cộng các đường ngoài frame (khởi động, chuyển segment, daemon, audio, mux). Bộ đếm `QueryPerformanceCounter` gắn tạm vào native trong một git worktree riêng; A/B xen kẽ, đối chiếu SHA-256.
- **Kiểm kê (12 mục):**

| Câu hỏi | Mục | Chi phí đo | Kết luận |
| --- | --- | ---: | --- |
| Copy | fMP4 ra file: `Buffer.concat` ghép lại 59 MB `mdat` | 14,2 ms (`reel` 15 s) | Lãng phí, đã gỡ |
| Copy | fMP4: `readShmBuffer` mở/map/đóng cùng một SHM 113 lần | ~20 ms | Lãng phí, đã gỡ (giữ view theo segment) |
| Copy | Đọc lại audio từ file nguồn mỗi lần render ấm | ~90 ms (A/B đầu-cuối) | Lãng phí, đã gỡ (cache) |
| Copy | `appendShmToFile` chỉ chạy sau khi mọi worker xong | 2–14 ms | Lãng phí nhỏ, bỏ qua (phức tạp so với lợi ích) |
| Copy | NVDEC `decTex → vidTex` 3,1 MB/frame | 19–79 µs/frame | Không trên đường găng |
| Giữ | GPU hạ xung P8 sau > 1,5 s nghỉ | +204–486 ms | Thật; thử kích tải thất bại (xem dưới) |
| Giữ | Segment 2 s mặc định tạo đuôi lẻ, một worker chạy một mình | 25–101 ms | Sửa `auto` (tuỳ chọn) |
| Giữ | `Map()` đọc marker chờ Chromium raster | 31% wall ở `sub=8 w=1` | Giới hạn OSR, đã biết |
| Thừa | Progress JSON qua stdout mỗi frame kể cả khi không ai nghe | trong nhiễu khi kiểm lại (agy đo −37 ms) | Đã gỡ (chỉ gửi khi có `onProgress`, gộp 50 ms) |
| Thừa | `ctx->Flush()` lần 2 mỗi frame | 40–105 µs CPU/frame | Đã gỡ (chỉ tiết kiệm CPU driver) |
| Thừa | Reset compositor + warm-up 2 lần ở segment đầu | −54 ms lạnh | **Không gỡ được:** lệch hash cold/warm ở NVOF |
| Thừa | `CreateShaderResourceView` mỗi paint, `nvEncReconfigureEncoder` mỗi segment | 12–15 µs; 0,3 ms/seg | Đã ổn |

- **Sửa (execution, agy; orchestrator kiểm lại):** A2 progress IPC, A3 fMP4 copy + SHM view, A4 bỏ `Flush()` kép, A5 cache audio theo `(path, mtime, size, duration)` trong `createRenderer()`, B1 `--segment-seconds auto` chia đều theo frame (lệch ≤ 1 frame). A1 (bỏ reset ở segment đầu) bị hoàn nguyên vì test `dom-motion NVOF warm run 2 must match cold w=1` lệch hash: khối reset đó (commit `bd20270`) đúng là cần cho tính xác định.
- **Kiểm lại của orchestrator** (warm `createRenderer()`, `fast`, w=2, 3 tiến trình × 3 lần, xen kẽ HEAD `2d0b8c2` với bản mới, trung vị):

| Workload | Trước | Sau | Δ | Hash |
| --- | ---: | ---: | ---: | --- |
| `motion-reel` 15 s `--audio` | 1.472 ms | **1.362 ms** | **−110 ms (−7,5%)** | trùng |
| `motion-reel` 15 s không audio | 1.381 ms | 1.367 ms | −14 ms | trùng |
| `motion-reel` 15 s `--format fmp4` | 1.433 ms | **1.402 ms** | **−31 ms (−2,2%)** | trùng |
| `dom-motion` 24 s | 1.725 ms | 1.711 ms | −14 ms (nhiễu) | trùng |
| `dom-motion` 3 s `auto` | 237 ms | **218 ms** | **−19 ms (−8%)** | đổi (chủ ý) |
| `motion-reel` 15 s `auto` | 1.343 ms | 1.375 ms | **+32 ms (+2,4%)** | đổi (chủ ý) |

- **Phát hiện khi kiểm lại:**
  - Con số −110 ms của agy là thật, nhưng không đến từ chỗ agy nghĩ. So với bản không audio, bản cũ tốn thêm ~90 ms mỗi lần render ấm chỉ để đọc lại audio, trong khi micro-benchmark riêng lẻ báo 3,5 ms ([quy tắc 12](#24-quy-tắc-rút-ra)).
  - `auto` chia đều **chậm hơn trên `motion-reel`**: điểm cắt 7,5 s rơi sau keyframe 7,17 s nên worker 2 phải decode bỏ ~0,33 s video; điểm cắt cũ 8 s nằm ngay sau keyframe 7,95 s. Đây chính là dòng "`--segment-seconds 7.5`" trong [mục 6](#6-các-thay-đổi-không-làm-nhanh-hơn). Với trang không có video, chia đều nhanh hơn 8%. `auto` là tuỳ chọn nên vẫn giữ; bước tiếp là cắt theo keyframe ([mục 8](#8-việc-còn-bỏ-ngỏ)).
- **Thí nghiệm kích tải GPU (B2, thất bại):** một đợt copy D3D11 25 ms lúc bắt đầu `render()`, sau 5 s nghỉ: `dom` 3 s −14 ms, `reel` 3 s −20 ms, `reel` 10 s +23 ms (ngưỡng giữ lại là −100 ms). Log xung cho thấy xung video vẫn leo chậm dù SM đã lên. Đã gỡ toàn bộ code thí nghiệm.
- **Commit:** vòng 18 (xem `git log`).

### Vòng 19 — Video native lệch nửa pixel: lỗi chất lượng, không phải hiệu năng

- **Bối cảnh:** chuẩn bị so `motion-reel` với Playwright, tao đo PSNR của cả hai output **so với video nguồn `reel.mp4`**, việc chưa vòng nào làm ở độ phân giải đầy đủ.
- **Thấy gì:** đường mặc định (NVDEC native) chỉ đạt **40,7 dB**; WebCodecs 51,3 dB; x264 50,1 dB; Playwright ~46 dB. Đổi `--qp 1` hay `--preset fast` vẫn 40,7 dB, nên không phải encoder. ffmpeg giải mã `reel.mp4` bằng d3d11va/dxva2 trùng từng bit với giải mã phần mềm, nên không phải NVDEC.
- **Giả thuyết sai đầu tiên:** "Media Foundation tích luỹ sai số qua các frame tham chiếu" (PSNR tụt dần sau mỗi keyframe, video có B-frame). Nghe hợp lý nhưng chưa đo.
- **Đo thật:** ảnh hiệu (output − nguồn) khuếch đại cho thấy lỗi **chỉ nằm trên cạnh nằm ngang**, kể cả chữ đứng yên. Đó là dấu hiệu của dịch hình theo chiều dọc, không phải drift. Probe với trang `height:1080px` cố định: 51,3 dB, trang `height:100%`: 40,4 dB.
- **Nguyên nhân:** cửa sổ offscreen cao `H+1` (hàng marker). Driver video native đo khung `<video>` lúc trang còn cao 1081 px, trước khi worker ép `html{height:H}`, và không bao giờ đo lại (nó không đăng ký `__seek2mp4SyncNativeVideoRect`). `object-fit: contain` trên khung 1081 px làm hình dịch nửa pixel.
- **Sửa:** driver native đăng ký `syncRect` giống driver WebCodecs. 15 s `motion-reel`: native 49,66 dB, WebCodecs 49,67 dB. Thời gian không đổi.
- **Vì sao test cũ không bắt được:** test khớp frame so luma ở 160x90. Thu nhỏ 12 lần thì lệch nửa pixel biến mất. Test giờ thêm PSNR đầy đủ ≥ 46 dB so với `reel.mp4`; đã kiểm hai chiều (gỡ bản sửa: 39–40 dB fail; có bản sửa: 50,5 dB pass). Một lỗi nhỏ trong chính phép đo: ffmpeg `psnr` mặc định so cả frame lặp cuối của input dài hơn (10 dB), cần `shortest=1`.
- **Trang `motion-reel` mới** (chỉ còn video full khung) cho `<video>` lấp `<html>` bằng `position:absolute; inset:0` thay vì theo viewport, nên đúng kích thước kể cả với bản seek2mp4 chưa sửa.
- **Commit:** `1d61816` (sửa, 0.1.2), `d2122be` (trang), `f97d39b` (test).

---

### Vòng 20 — `motion-reel` hoá ra là trang video: benchmark mặc định đo sai thứ

- **Phát hiện:** từ commit đầu, `examples/motion-reel/index.html` chỉ là trang phát `reel.mp4`. Mọi chuyển động của reel được một canvas renderer vẽ sẵn ở nơi khác rồi nén vào mp4. Vì vậy mọi số `motion-reel` từ vòng 1 tới vòng 19 đo **đường video** (giải mã NVDEC → ghép → NVENC), không đo Chromium vẽ HTML. Các số đó vẫn đúng cho trang có `<video>`; phần render HTML đã được đo riêng bằng `dom-motion`.
- **Sửa (0.1.4):** `motion-reel/index.html` giờ là chính canvas renderer gốc (canvas 2D, font nhúng, 9.000 hạt, mesh 320 mặt), bỏ thanh player và gắn `window.seek(t)` vẽ đúng một thời điểm. Trang video cũ thành `motion-reel/video.html` (`seek2mp4 bench --video`).
- **Số đầu tiên** (RTX 3060 Laptop, ấm): reel canvas 9,7 s cho 15 s (93 fps), so với 1,65 s của trang video. `seek` chỉ mất ~0,6 ms, sau đó mỗi worker chờ Chromium raster ~38 ms/frame; 4 worker không nhanh hơn 2. `--nvof` gần như không tốn thêm, `--subframes 8` mất 44 s.
- **Ý nghĩa:** với trang canvas nặng, nút thắt là **phía Chromium** (GPU process raster canvas 2D), không còn là NVENC. Đây là mặt trận tối ưu tiếp theo, và chưa vòng nào đo nó.
- **Bài học:** biết benchmark mặc định thật sự đo cái gì trước khi tối ưu theo nó (quy tắc 13 nói về chất lượng; đây là cùng gốc rễ: phải nhìn vào nội dung thật của workload).

### Vòng 21 — Gỡ nút thắt shared-host (`CrGpuMain`) trên trang canvas nặng

- **Phát hiện:** "~38 ms/frame mỗi worker" ở `w=2/4` mặc định trên `motion-reel` canvas là tổng hợp của hai nguyên nhân:
  1. **Shared-host GPU serialization (`src/pool.ts`):** với `subframes < 3`, `shouldUseSharedHost()` gom mọi worker vào **1 tiến trình Electron dùng chung 1 luồng `CrGpuMain`**. Khi 1 worker vẽ cảnh S5 (9.000 hạt, `t=7,0–9,2 s`), `CrGpuMain` bị khóa ~45 ms/frame, làm mọi worker đang vẽ cảnh nhẹ (~2,5 ms/frame) bị treo theo lên ~38–57 ms/frame.
  2. **Skia Ganesh CPU-side stroking ở cảnh S5:** chỉ 132/900 frame chiếm ~78% thời gian `w=1`; riêng `pctx.stroke(paths[0..15])` tốn ~45,4 ms/frame trong `StartDrawToSwapStart`.
- **Ma trận đo SH (`SEEK2MP4_MULTI_PROCESS=0`) vs MP (`=1`), trung vị 3 (RTX 3060 Laptop):**

| Workload | Cold SH | Cold MP | Cold Δ | Warm SH | Warm MP | Warm Δ | RAM SH→MP | VRAM SH→MP |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| Canvas reel (`w=2`) | 10,23 s | 7,12 s | −3.110 ms (−30,4%) | 10,08 s | 6,10 s | **−39,5%** | 1.035→1.365 MB | 2.834→3.124 MB |
| Canvas reel (`w=4`) | 10,28 s | 6,94 s | −3.340 ms (−32,5%) | 9,85 s | 5,70 s | **−42,1%** | 1.394→2.440 MB | 3.247→4.115 MB |
| Video (`w=2`) | 2,88 s | 3,02 s | +140 ms (+4,9%) | 1,63 s | 1,63 s | **0,0%** | — | — |
| `dom-motion` 24 s (`w=2`) | 2,99 s | 2,79 s | −200 ms (−6,7%) | 1,75 s | 1,75 s | **0,0%** | — | — |
| `dom-motion` 24 s NVOF (`w=2`) | 3,87 s | 3,80 s | −70 ms (−1,8%) | 2,70 s | 2,71 s | **+0,4%** | — | — |
| Canvas reel NVOF (`w=2`) | 10,29 s | 7,03 s | −3.260 ms (−31,7%) | 9,35 s | 5,67 s | **−39,4%** | — | — |

- **Quyết định (A):** đổi `shouldUseSharedHost()` sang **multi-process mặc định cho `workerCount >= 2`** (chỉ bật shared-host khi `SEEK2MP4_MULTI_PROCESS=0`). Đạt ngưỡng ≥ 30% nhanh hơn trên canvas reel (−39,5% đến −42,1% warm), trong khi video và `dom-motion` giữ 0,0–0,4% warm và ≤ 140 ms cold.
- **Thử nghiệm `maxInFlight` cho `subframes === 1` (B):** trên `canvas_w2` MP warm (trung vị 3): `mif=3` = 5,67 s, `mif=4` = 5,48 s (−3,4%), `mif=5` = 5,50 s (−3,0%), `mif=6` = 5,52 s (−2,6%). Không mức nào đạt ngưỡng ≥ 5% nên giữ `DEFAULT_MAX_IN_FLIGHT = 3`.
- **Đã bác bỏ trên trang canvas:** cờ `compositorSyncArgs` (11,85 vs 11,80 s), `paintRate` 240/720/1200 Hz (7,88/8,04/8,26 s), readback ẩn (0 readback), `drawImage` hậu kỳ (`scr`/`chR,G,B`/`vig` chỉ 0–2,7 ms/frame GPU-GPU blit).
- **Kiểm lại của orchestrator:** `bench --warm 3` 9,68 → **5,70 s** (−41%); trang video lạnh SH/MP xen kẽ 2,75/2,86 và 2,74/2,81 s (+70–110 ms), ấm không đổi; `npm test` 64/64.
- **Phát hiện phụ: canvas GPU không tất định theo lịch sử.** Trên reel canvas 4 s 1080p (w=2):
  - shared-host: 3 lần chạy giống hệt nhau ra **3 hash khác nhau** (các worker xen nhau trên cùng GPU process);
  - multi-process: chạy lại thì trùng hash, nhưng **w=1 ≠ w=2** (và w=1 ≠ w=4 với segment 1 s);
  - khác biệt rất nhỏ: bắt đầu ở frame 132 (chữ "CLAUDE" 300 px xoay và bị clip), 5–15 pixel, lệch tối đa 2–3 mức xám, rồi lan theo P-frame tới hết GOP;
  - `--disable-accelerated-2d-canvas` (canvas trên CPU): **w=1 = w=2**, nên nguồn gốc là bộ đệm path/glyph của Skia Ganesh trên GPU (kết quả phụ thuộc thứ đã vẽ trước trong cùng GPU process);
  - thử xả bộ đệm bằng CDP `Memory.simulatePressureNotification` (critical) ở đầu mỗi segment: vẫn w=1 ≠ w=2, nên đã gỡ.
  - Test tất định hiện có chỉ phủ 2 s đầu (cảnh S1), nên không bắt được. Mặc định mới (multi-process) tốt hơn cũ: ít nhất lặp lại được giữa các lần chạy. Chưa có cách sửa; ghi vào giới hạn ở `docs/pages.md`.
- **Skia Graphite (C, chỉ thu bằng chứng, không bật):** nhanh hơn nhiều (w=2 ấm 2,22 s), nhưng **không tất định** (w=1, w=2 lạnh, w=2 ấm ra 3 hash khác nhau) và có **lỗi vẽ thật**: ở cảnh hạt (frame 459–464, PSNR 13,2 dB so với Ganesh) xuất hiện các đường chéo dài lạc giữa xoáy, như thể `Path2D` nối nhầm các subpath. Ảnh: `.tmp/agy-r21/graphite/`. Không bật mặc định; vòng 22 đưa nó thành option bật tay.

### Vòng 22 — Skia Graphite thành option `--graphite`

- **Trực giác của user:** lỗi vẽ của Graphite nằm lẫn trong 9.000 nét của cảnh hạt nên xem bình thường không nhận ra; vậy nên dùng được, chỉ là không làm mặc định.
- **Đo chi phí từng đoạn 2 s của reel canvas (w=1, Ganesh):** 2,3 / 2,5 / 3,0 / **31,6** / **37,9** / 5,9 / 3,5 / 2,9 ms/frame. Hai đoạn chứa cảnh hạt chiếm 79%; 6 đoạn còn lại cộng lại ~2,2 s (~300 fps/worker, chưa chạm trần NVENC). Với w=4, hai worker gần như ngồi không (bận 0,9 s và 1,5 s), nên không còn chỗ nào khác đáng tối ưu trên trang này: chỉ có cách vẽ cảnh hạt nhanh hơn.
- **Đo `--graphite` (ấm, w=2, RTX 3060 Laptop):**

| Workload | Ganesh | Graphite |
| --- | ---: | ---: |
| Reel canvas 15 s | 5,59 s | **2,19 s (2,55×)** |
| Trang video 15 s | 1,63 s | 1,62 s |
| `dom-motion` 24 s | 1,75 s | 1,71 s |
| `dom-motion --nvof` | 2,66 s | 2,69 s |

- **Hình và tính tất định:**
  - Trang video: trùng byte với Ganesh.
  - `dom-motion` 4 s: w=1 = w=2 = chạy lại (vẫn tất định), cách Ganesh 60,7 dB.
  - Reel canvas: theo từng cảnh, Graphite cách Ganesh ≥ 41,8 dB ở mọi cảnh trừ cảnh hạt (frame tệ nhất ngoài cảnh hạt, f401, so cạnh nhau: chỉ khác khử răng cưa mép nét). Cảnh hạt: 22,8 dB trung bình, 13,2 dB tệ nhất (đường chéo lạc).
  - Reel canvas chạy lại / đổi số worker: hash khác nhau, nhưng frame lệch tệ nhất vẫn 47 dB.
- **Quyết định:** thêm `graphite` / `--graphite` (API, CLI, renderer ấm, daemon, `bench`), mặc định tắt. Ghi rõ cái giá trong `docs/options.md` và skill để agent giải thích cho user trước khi bật.

### Vòng 23 — Rà soát: kết luận nào chỉ đúng cho trang nhẹ

- **Khởi nguồn:** người dùng nhận ra `motion-reel` (benchmark mặc định từ vòng 2) chỉ là trang phát `reel.mp4`, và hỏi: flow có phải đo lại không, và có phải còn nhiều mỏ vàng?
- **Cách làm:** đọc lại từng vòng, xếp mỗi kết luận theo trang đã dùng để đo nó. Một frame đi qua **nửa Chromium** (chạy `seek(t)`, style/layout, raster ra texture) rồi **nửa ống dẫn** (texture → shader → NVENC → MP4). Cả hai trang benchmark của vòng 0–20 gần như không bắt Chromium vẽ: `motion-reel` cũ thì video do native ghép, `dom-motion` vẽ ~1,35 ms/frame.

| Nhóm | Vòng | Còn đúng không |
| --- | --- | --- |
| Ống dẫn: native D3D11, Direct NVENC, muxer ghi thẳng, bỏ copy/IPC, QP 11, P2, DVFS | 3, 5, 6, 7, 9, 10, 13, 15–18 | Đúng cho mọi trang (phần lớn đã kiểm trên `dom-motion`) |
| Đường `<video>`: WebCodecs, NVDEC native, lệch nửa pixel | 2, 7D, 19 | Đúng, nhưng chỉ có lợi cho trang có chèn video |
| "Hết mức", "NVENC 100% trần", "không còn x2–x10" | 4, 14, mục 1.2, 7.1 | **Sai phạm vi:** trần của chuyển mã video hoặc của trang vẽ rất nhẹ |
| Giả thuyết về nửa Chromium bị bác bỏ trên trang nhẹ | 9, 13, 14 | **Phải đo lại.** Đã lật 2: Graphite (vòng 9: "chậm hơn" → vòng 22: nhanh hơn 2,5× trên canvas), chung tiến trình (vòng 14: "không phải GPU process" → vòng 21: tách tiến trình nhanh hơn 41%) |

- **Còn phải đo lại trên trang nặng:** paint rate 720/480 Hz và `maxInFlight` (chỉnh cho paint ~1,35 ms), atlas, cờ raster của Chromium, số luồng raster, warm-up/reset mỗi segment.
- **Chưa từng đo:** trang nhiều chữ, SVG, CSS `filter`/`backdrop-filter`/`box-shadow`, ảnh lớn, WebGL, project Remotion/HyperFrames nặng.
- **Bài học:** quy tắc 14 ở [mục 2.4](#24-quy-tắc-rút-ra).

### Vòng 24 — Đo 5 trang thật (DOM/SVG, CSS effects, WebGL, Canvas, mốc nhẹ) & đo lại kết luận cũ

- **Khởi nguồn:** thực thi danh sách "còn phải đo lại trên trang nặng" của vòng 23 trên bộ 5 trang 1920×1080 @ 60 fps, 15 s (900 frame), warm trung vị 3 lần (`RTX 3060 Laptop`, `Ryzen 5600H`, commit `5c9b24f`): `motion-dom` (748 node DOM/SVG), `effects` (ảnh 1080p + blur/backdrop/mask/blend), `webgl` (WebGL2 FBM + 6.400 tam giác), `canvas-reel` (`examples/motion-reel`), `dom-motion`.
- **Phát hiện chính:**
  - **Nửa chặn:** `motion-dom` (29,16 / 22,33 / 15,57 s ở w=1/2/4) và `effects` (13,63 / 8,57 / 5,23 s) bị chặn bởi `CrGpuMain` OOP-Raster (và 29 RenderPass của Viz trên `effects`); `webgl` (2,16 / 1,68 / 1,64 s) và `dom-motion` (1,47 / 1,12 / 1,08 s) bị chặn bởi NVENC; `CopyOutput` OSR chỉ tốn 0,16–0,19 ms/frame (~1–2% trên trang nặng).
  - **Graphite:** nhanh hơn 2,7–2,8× trên `canvas-reel` (nhưng vẫn lỗi vẽ hạt S5, min 13,2 dB tại f460) và nhanh hơn 9–21% trên `effects`, nhưng **chậm hơn 8–16%** trên `motion-dom` (33,96 / 24,09 / 17,07 s).
  - **Tất định:** `dom-motion` và `webgl` trùng byte 100% giữa mọi số worker; `motion-dom` (min 50,95 dB), `effects` (min 50,83 dB) và `canvas-reel` (min 53,55 dB) lệch ~1 mức xám ở mép khử răng cưa (không nhìn thấy bằng mắt).
  - **Đo lại tham số cũ:** multi-process mặc định `w>=2` được xác nhận cực mạnh (`shared_host` chậm +63% trên `effects`, +110% trên `motion-dom`); `SEEK2MP4_PAINT_RATE=720` và `DEFAULT_MAX_IN_FLIGHT=3` giữ nguyên (`mif=6` chậm +10,1% trên `motion-dom` w=4); `--atlas` **chậm thảm +112% đến +176%** trên `effects`/`motion-dom` (chỉ dùng cho trang rất nhẹ); `segmentSeconds=2` giữ nguyên; bỏ reset/warmup làm `motion-dom` w=4 chậm +9,5%.

### Vòng 25 — Quét `--num-raster-threads`, đo bão hoà GPU/CPU cảnh hạt, Graphite D3D12/Vulkan, và trần số worker

- **Quét `--num-raster-threads` (default / 2 / 4 / 6 / 8 × w=1/2/4 trên cả 5 trang):** kết quả phẳng trong nhiễu trên mọi trang (`motion-dom` w=4: default 14,35 s → rt=4 14,18 s (−1,2%), rt=6 14,10 s (−1,8%); `effects` w=4: 5,00 → 4,89 s (−2,3%); `canvas-reel`, `dom-motion`, `webgl` phẳng ±1–2%; `dom-motion` và `webgl` trùng SHA-256 100%). Không đạt ngưỡng >5% nên **không bật mặc định** (với OOP-Raster, raster chạy trên `CrGpuMain` thay vì CPU raster worker pool).
- **Cảnh hạt `canvas-reel` (6–10 s) bão hoà gì?**
  - Đo `nvidia-smi` + CPU %: `canvas-reel` w=1/2/4 tốn 10,25 / 5,93 / 5,58 s với GPU util chỉ **20,9 / 21,8 / 22,3%**, công suất 24,9 / 30,3 / 36,4 W, **0% throttle nhiệt/điện** (chỉ `0x1 GpuIdle`), CPU tổng 30,7 / 44,5 / 50,9%.
  - Trace CDP `disabled-by-default-skia.gpu` (20 frame tại `t=7,0 s`): **`skgpu::ganesh::Device::drawPath` → `SurfaceDrawContext::internalDrawPath` chiếm 975,3 ms / 1.042,2 ms (93,6% thời gian luồng GPU!)**, trong khi `GrDrawingManager::flush` chỉ 37,3 ms (3,6%).
  - **Kết luận:** GPU 3D và CPU tổng đều không bão hoà; `canvas-reel` chững ở w=2 → w=4 do **lệch tải segment (straggler)**: cảnh hạt 6–10 s nằm gọn trong 2 segment (`seg 3, 4` ở `segmentSeconds=2`), mỗi segment bị nghẽn đơn luồng `CrGpuMain::internalDrawPath`, nên worker 3–4 ngồi chờ.
- **Graphite D3D12 & Vulkan:** cờ `--skia-graphite-backend=dawn-d3d12` không tồn tại trong Electron 45 (Chromium 156); cờ thật là `--skia-graphite-dawn-backend=d3d12|d3d11|vulkan` (xác nhận qua `app.getGPUInfo('complete')` trả `GraphiteDawnD3D12` / `GraphiteDawnVulkan`). Kết quả: `d3d12` lỗi trên `canvas-reel` (`Cannot read properties of undefined (reading '0')`) và ngang Ganesh trên `motion-dom`; `vulkan` chậm ngang Ganesh trên `canvas-reel` (10,29 s w=1, 6,02 s w=2) và lỗi hình nặng (PSNR avg 30,03 dB, min 6,99 dB tại f299). **Giữ nguyên `--graphite` mặc định (`GraphiteDawnD3D11`).**
- **Quét số worker w=4 / 6 / 8:** `motion-dom` tiếp tục tăng tốc mạnh từ w=4 (**13,93 s**) lên w=6 (**8,72 s, −37,4%**, khớp 6 nhân vật lý Ryzen 5600H) rồi chậm lại ở w=8 (10,03 s); `effects` đạt đỉnh ở w=4 (4,85 vs 5,41 / 4,99 s); `canvas-reel` (5,58 / 5,38 / 5,65 s) và `dom-motion` (1,70 / 1,71 / 1,72 s) phẳng. Giữ mặc định số worker hiện tại; đề xuất người dùng dùng `--workers <số nhân vật lý>` cho trang DOM/SVG nặng.
- **Orchestrator kiểm lại (Claude):**
  - Con số `--num-raster-threads=4` −12,3% của vòng 24 **không tái lập** khi quét kỹ ở vòng 25 (−1,2%). Lý do khả dĩ: vòng 24 so một lần đo `base` lệch nhiễu. Bài học: mỏ vàng >10% từ một cặp A/B đơn lẻ phải quét lại trước khi ship (quy tắc 4 áp dụng cả cho kết quả tốt).
  - `motion-dom` w=4 vs w=6 đo xen kẽ 2 lượt × `--warm 3`: 14,06 / 14,24 s vs **8,86 / 8,93 s (−37%)**, khớp số của agy.
  - Kết luận "cảnh hạt chững do lệch tải segment" mâu thuẫn với vòng 21 (cắt segment 0,5 s để 4 worker cùng ăn cảnh hạt chỉ nhanh ~13%). GPU util 21% và CPU tổng ≤ 51% cho thấy không bão hoà tổng, nhưng mỗi tiến trình bị chặn ở một luồng `CrGpuMain` (`internalDrawPath`, 93,6%). Câu hỏi còn mở: vì sao 4 luồng `CrGpuMain` song song không cho 4× — nghi SMT/xung nhân khi 8 luồng nặng chạy trên 6 nhân, chưa đo.

### Vòng 26 — Ảo hoá thời gian (Virtual Time) cho trang AI không có `window.seek()`

- **Khám phá & xác minh CDP `Emulation.setVirtualTimePolicy`:** thử trực tiếp trên Electron 45 OSR (`offscreen: { useSharedTexture: true }`, `webContents.debugger.attach('1.3')`). Đặt `policy: 'pause'` rồi `advance` (budget 500 ms + 600 ms) có đẩy `performance.now()` và kích hoạt `setTimeout`, **nhưng `rafCount = 0`, CSS `@keyframes` đứng yên (`animTime = 0`), và OSR `paintCount = 0`**; gọi `HeadlessExperimental.beginFrame` báo `wasn't found`. Do đó bắt buộc phải dùng JS preload shim (`electron/virtual-time.cjs`) chạy trước mọi script trang (vì GSAP 3.15.1 bắt `Date.now` và Anime.js 5.0.1 bắt `performance.now` ngay lúc import).
- **Bác bỏ 3-probe frozen gate:** kiểm tra trang khởi động chậm (`l-slow-start.html`, bắt đầu chuyển động sau `setTimeout(..., 2000)`) cho 3 hash giống hệt nhau ở `t = 0 / 0,5 / 1,5 s` (dương tính giả) và làm bẩn trạng thái trang (phải reload). Thay bằng thất bại rõ ràng ngay lúc nhận diện khi không có tín hiệu (`raf=0, timers=0, waapi=0, videos=0`), kèm lỗi JS bắt từ dòng 1 (`j-js-error` thoát trong ~0,7 s với nguyên văn lỗi) và tuỳ chọn `--allow-static`.
- **Kiến trúc `electron/virtual-time.cjs` + các lỗi tinh vi đã sửa:**
  - Mọi vòng lặp nội bộ trong `preload.cjs` và 3 lệnh `requestAnimationFrame` reset segment trong `worker.cjs` phải dùng hàm native đã lưu trước khi patch (nếu không segment reset treo 30 s).
  - Các trang dùng `window.ready` chờ `setTimeout` (`readySeekHtml`, `jitterHtml`) từng bị treo vô hạn vì timer bị kẹt trong hàng đợi ảo trước khi chọn driver: thêm `awaitReady()` xả timer/rAF sang native tạm thời trong lúc chờ `window.ready` chưa xong, và `disarm()` xả toàn bộ timer/rAF tồn + khôi phục nguyên bản prototype `CanvasRenderingContext2D` / `WebGL*` / `Element.prototype.animate` để trang `window.seek` không chịu bất kỳ chi phí bọc hàm JS nào.
  - **Khử đường nối CSS toggle (`h-css-toggle`):** ở bản thử nghiệm, `resetCompositorForNextSegment` đặt `body.style.display = 'none'` khiến Blink huỷ và tạo lại `CSSAnimation` mới ở đầu mỗi segment (mất mốc `birthTime`, gây lệch đường nối 53,2 dB / 15–20 px ở f120/f240). Thêm `beginCompositorReset()` / `endCompositorReset()` lưu và khôi phục `birthTime` theo `(target, animationName)` cùng cờ `--disable-threaded-animation` đã đưa `h-css-toggle` về **trùng SHA-256 100%** giữa w=1 lặp lại và w=1 vs w=2 (đồng thời chữa luôn lỗi lệch không tất định ở `m-pure-waapi` w=1 vốn gặp trên `8ebbd08`).
- **Tập trang AI corpus (`bench/ai-pages/`, 1920×1080 @ 60 fps, 6 s, `subframes=1`):** 9/9 trang `a–i` đạt PASS, sự kiện `1000 ms` khớp frame 60 (61 ở `c-threejs`/`g-canvas-particles` do cộng dồn float `60 × 1/60 < 1,0`). 7/9 trùng SHA-256 100% giữa w=1 và w=2 (`a-gsap`, `b-react-framer`, `c-threejs`, `f-anime`, `g-canvas-particles`, `h-css-toggle`, `i-slides-timers`); `d-lottie` đạt 76,6 dB (trùng SHA-256 100% khi tắt GPU OOP-Raster `--disable-gpu-rasterization`); `e-pixi` đạt 89,2 dB. Thời gian cold w=1 ≈ 2,40–2,65 s, w=2 ≈ 2,15–2,43 s.
- **Chi phí fast-forward tại `t0 = 8 s` (480 frame bỏ qua, 1080p60) với no-op draw guard BẬT vs TẮT:**
  - `g-canvas-particles` (145.262 lệnh Canvas2D): **69,9 ms** vs 99,3 ms (~8,7 ms/giây video).
  - `c-threejs` (49.164 lệnh WebGL): **103,5 ms** vs 110,3 ms (~12,9 ms/giây video).
  - `e-pixi` (960 lệnh WebGL): **109,4 ms** vs 97,3 ms (~13,7 ms/giây video).
- **Kiểm tra không thoái lui so với `8ebbd08`:**
  - **SHA-256:** trùng 100% trên `examples/dom-motion.html` (default, w=1, w=2), `examples/motion-reel/index.html` 4 s (w=1, w=2), `bench/pages/webgl.html` (w=1, w=2), `test/fixtures/video.html` (w=1, w=2), và `test/fixtures/m-pure-waapi.html` (w=2; w=1 nay trùng w=2 nhờ `--disable-threaded-animation`, khắc phục lệch mỗi lần chạy trên `8ebbd08`).
  - **Tốc độ ấm (`--warm 3 --workers 2`, đo xen kẽ 2 lượt):** `dom-motion` 1,10 / 1,11 s vs `8ebbd08` 1,10 / 1,11 s (0,0%); `canvas-reel` 5,93 / 6,02 s vs `8ebbd08` 5,99 / 5,99 s (−0,25%, trong nhiễu).

### Vòng 27 — Điều tra sâu nút thắt đa worker và raster thừa trên trang nặng (`37aa422`)

- **Phương pháp:** đo bão hoà tài nguyên (CPU từng tiến trình, GPU SM/3D/Copy/NVENC/VRAM qua `nvidia-smi` + Performance Counters), CDP trace `cc` + `disabled-by-default-cc.debug`, và cô lập từng cổng chặn của seek2mp4 trên 4 trang nặng (`motion-dom`, `effects`, `canvas-reel`, `particles-only`).
- **Tìm ra hai "mỏ vàng" thực sự:**
  1. **Nghẽn bộ lập lịch `protectHead` (`src/pool.ts:440`) + chia hàng đợi liền kề (`buildContiguousQueues`):** ở chế độ `direct-file`, `if (protectHead && j === 0) continue` cấm worker khác lấy segment của worker 0. Trên `motion-dom` w=4, hai segment nặng nhất (`s0`, `s1`) bị nhốt chung ở `workerQueues[0]` khiến w=1..3 ngồi rỗi ~7 s trong khi w=0 chạy nối tiếp `s0 → s1`. Đó mới là lý do chính khiến w=4 → w=6 từng nhảy vọt −34% ở vòng 25 (chứ không phải phần cứng). Thử bỏ `protectHead` + hàng đợi chung ở bản nháp giảm `motion-dom` w=4 từ `14,36–16,38 s → 9,92–10,58 s` (−30% đến −35%).
  2. **Chromium raster lại thừa 100% layer mỗi frame khi JS sửa `style.transform` không có `will-change: transform`:** trên `motion-dom`, **177/177 layer (176–194 tile/frame)** — gồm `bgGrid` (`L187`, 15 tile/frame), 40 `.chip`, 18 `.orb` (`box-shadow: 0 0 80px`), 12 `.hero-word` — bị raster lại mỗi frame; trên `effects`, **10/11 layer (16–18 tile/frame)** gồm 3 ảnh Ken Burns 2160×1320 và 6 `.floating-badge` cũng bị raster lại mỗi frame. Nguyên nhân: thiếu `will-change: transform` khiến `PictureLayerImpl::ShouldAdjustRasterScale` huỷ tiling cũ mỗi lần đổi scale `0,003` hoặc dịch chuyển lẻ dưới 1 px.
- **Tài nguyên bão hoà thực sự:**
  - `motion-dom`: bão hoà **6 nhân CPU (90–99% CPU)** ở w=4 (`CrGpuMain` 1,18 nhân/worker); GPU 3D chỉ bận 9–30%, Copy 0%.
  - `effects`: chạm **3 trần cùng lúc** ở w=4–6: CPU (86%), GPU SM/Power (71–78%, 63–69 W), và VRAM ở w=6 (5,06 GiB / 6 GiB).
  - `canvas-reel`: cảnh hạt (77% thời gian) nằm gọn trong `s3–s4` (`segmentSeconds=2`) nên w=4 không chia nhỏ thêm được; nếu cắt `segS=0,5` + hàng đợi chung thì giảm 5,58–5,70 s → 3,98–4,29 s (−28%); bản thân `particles-only` scale **2,93×** ở w=4 (`26,50 → 9,05 s`) và bị giới hạn bởi `CrGpuMain::internalDrawPath` của Skia Ganesh.
- **Loại trừ các cổng phía seek2mp4:** bỏ `compositorSyncArgs`, tăng `paintRate`/`maxInFlight`, hay chạy rAF tự do đều cho 0,0% trên `motion-dom` (`47,70` vs `47,72 ms/f`).

### Vòng 28 — Gỡ nghẽn lập lịch (mặc định) và tuỳ chọn `--composite-transforms`

- **Phần A — Hàng đợi FIFO dùng chung (`src/pool.ts:createSharedSchedule`):** thay `buildContiguousQueues` + `protectHead` bằng một hàng đợi dùng chung sắp theo `seg.index` tăng dần. Không worker nào bị rỗi khi còn segment chưa chạy; mỗi worker luôn nhận chỉ số segment tăng nghiêm ngặt (0 rewind virtual-time). Ở chế độ `direct-file`: với `w=1`, worker 0 vẫn ghi thẳng toàn bộ `0..N-1` ra file đầu ra (0 copy SHM); với `w > 1`, worker nào nhận `seg 0` ghi thẳng `seg 0` tại `reserveBytes` (`closeDirect = true`), còn `seg 1..N-1` đi qua SHM/spill bình thường và ghép ở `finalizeDirectMp4()`.
  - **Đo xen kẽ A/B/A/B (`37aa422` vs mới, `--warm 3` × 2 lượt = 6 lần ấm mỗi phía, `segmentSeconds=2` mặc định):**
    - `motion-dom` w=4: **14,67 s → 10,33 s (−29,6%)** (khi máy nguội: **8,78 s**); w=6: **9,86 s → 9,10 s (−7,7%)**.
    - `effects` w=4 (đo nguội xen kẽ A/B/A/B riêng): **4,35 s → 4,39 s (+1,0%, nhiễu)**; w=6: **5,12 s → 5,16 s (+0,7%)**.
    - `canvas-reel` w=4: **5,17 s → 5,13 s (−0,7%)**; w=6: **5,02 s → 5,11 s (+1,9%)**.
    - Trang nhẹ không chậm thêm: `dom-motion` w=2 **1,10 → 1,11 s (+0,2%)**, w=4 **1,07 → 1,07 s (+0,3%)**; `webgl` w=2 **1,60 → 1,65 s (+2,7%)**, w=4 **1,61 → 1,62 s (+0,4%)**.
  - **SHA-256 trùng 100% với `37aa422` (12/12 cấu hình):** `dom-motion` (mặc định, w=1, w=2, w=4), `webgl` (w=1, w=4), `motion-reel` 4 s (w=1, w=2), `test/fixtures/video.html` (w=1, w=2), `a-gsap` (w=1, w=2).
- **Phần B1 — Điều tra bỏ raster thừa không đổi pixel (lossless):**
  - Thử `noop_seek` (vô hiệu `window.seek` sau frame đầu): số `RasterTask/frame` rơi từ **172,7 → 1,0** (`motion-dom`) và **15,8 → 1,0** (`effects`). 1 tile duy nhất đó là `#__mk` (`<0,05 ms/f`); gắn `will-change: transform` cho `#__mk` đưa về `0,0 RT/f` (`3,87 → 3,83 ms/f`). Bỏ `--disable-partial-raster` không giảm bất kỳ `RasterTask` nào (`172,7 → 172,7`, `15,8 → 15,8`).
  - **Kết luận có bằng chứng (`cc.debug`):** `L186` (nền root) thực tế chỉ raster 1 lần lúc tạo segment (4 tile tổng), không raster lặp; toàn bộ 176 layer trên `motion-dom` (`L187` `bgGrid` đổi bounds `2040×1200 → 2041×1201`, `L188` `.orb` tạo tiling mới theo scale `0,875 → 0,878 → 0,882`, `.chip`) và 10 layer trên `effects` bị raster lại hoàn toàn do heuristic của Chromium, **không có cách lossless nào loại bỏ mà giữ nguyên pixel**. Không sửa `#__mk` hay cờ sync để giữ nguyên tuyệt đối SHA-256 mặc định.
- **Phần B2 — Tuỳ chọn `--composite-transforms` / `compositeTransforms: true` (mặc định TẮT):**
  - Cài đặt trong `electron/composite-transforms.cjs` (chỉ `require()` khi bật, 0 chi phí khi tắt): theo dõi inline `style.transform !== 'none'` qua `MutationObserver` + `flush()` đồng bộ ngay sau `window.seek()` (cả trong `warmupAt` và `resetCompositorForNextSegment` để giữ trùng byte giữa w=1 và w=2 trên `dom-motion`). Bảo vệ biên: bỏ qua `#__mk`/`#__mk2`/root/SVG con/author `will-change`, bỏ qua hoặc hạ cấp khi `scale > 2,0×` (`parseTransformMaxScale`), bỏ qua `perspective`/`preserve-3d`, giới hạn diện tích layer (8,5 Mpx/layer, 32 Mpx tổng/worker, tối đa 512 layer).
  - **Tốc độ xen kẽ A/B/A/B (`--warm 3` × 2 lượt) và VRAM đỉnh (`nvidia-smi`):**
    - `motion-dom` w=4: **8,78 s → 2,71 s (−69,2%, 3,24×)**, VRAM đỉnh **3.623 → 2.720 MiB (−903 MiB)**; w=6: **8,01 s → 2,44 s (−69,5%, 3,28×)**, VRAM **4.589 → 3.478 MiB (−1.111 MiB)**.
    - `effects` w=4: **4,34 s → 3,14 s (−27,7%)**, VRAM **3.454 → 2.897 MiB (−557 MiB)**; w=6: **4,78 s → 3,40 s (−28,9%)**, VRAM **4.705 → 4.069 MiB (−636 MiB)**. (VRAM giảm mạnh vì Chromium không còn giữ đồng thời 2 bộ GPU tiling + scratch blur target cho mỗi layer đổi scale.)
    - `canvas-reel` w=4/w=6 (+1,5%/+1,4%), `dom-motion` w=2/w=4 (+0,1%/+0,8%), `webgl` w=2/w=4 (−0,5%/+0,3%): đi ngang.
  - **Đánh đổi chất lượng (RGB24 PSNR so với mặc định, 1080p60, ảnh crop 1:1 tại `.tmp/r28/quality/`):** `motion-dom` avg **36,43 dB** / min **31,14 dB** (`f162`); `effects` avg **35,35 dB** / min **31,03 dB** (`f398`); `dom-motion` avg **45,48 dB** / min **42,60 dB** (`f213`); `a-gsap` avg **61,78 dB** / min **58,68 dB** (`f238`); `b-react-framer` **∞ dB** (360/360 frame trùng byte). Chênh lệch đến từ nội suy bilinear trên GPU từ tile đã cache so với raster bám lưới subpixel từng frame.

### Vòng 29 — Khảo sát chiều sâu (phân phối từng frame, xung turbo CPU 86%, USL `w=1..8`, khuếch đại công việc, và thí nghiệm 2³)

Khảo sát chỉ đọc trên `f7c60b2` (1080p60 ấm, `segmentSeconds=2`, lưu vết tại `.tmp/r29/`):

- **Phân phối từng frame (Q1):** `motion-dom` (p50=23,8 / p99=121,9 / max=251,2 ms) và `effects` (p50=19,0 / p99=41,9 / max=202,2 ms) có top-5 frame chậm nhất rơi vào **đầu segment (`s*:0`)** do raster đồng thời cây active+pending và khởi tạo target lần đầu. `canvas-reel` có p50=4,4 ms nhưng p99=179,6 / max=362,2 ms (**83× p50**) tập trung ở cảnh hạt 6–10 s (`s3`/`s4`). Toàn bộ 9 trang AI virtual-time bị sàn **~3,25 ms/frame** ở w=1 (~290 fps) vì `vt.seekTo` luôn trả về `Promise` → `preload.cjs` bỏ 1 nhịp rAF → **2,0 `BeginMainFrame`/frame** (58 BMF / 30 frame).
- **Phân tách +27,0% chậm đi khi `w=1 → w=4` trên `particles-only` (Q3 + Q6):**
  - `A (w=1 không ghim)`: `54,28 ms/f` | `F (w=1 + 3 luồng đốt ALU thanh ghi thuần trên Core 1–3, 0 đụng L3/DRAM/GPU)`: **`66,84 ms/f (+23,1%)`** | `C (w=4 ghim 4 nhân vật lý riêng, 2 SMT/worker)`: `68,78 ms/f (+26,7%)` | `B (w=4 mặc định không ghim)`: `68,94 ms/f (+27,0%)` | `D (w=4 ghim 1 luồng logic/worker)`: `77,79 ms/f (+43,3%)` | `E (w=4 ép chung SMT trên 2 nhân vật lý)`: **`101,09 ms/f (+86,2%)`**.
  - **Kết luận:** **85,6% (+12,56 / +14,66 ms/f)** phần chậm đi là do **sụt xung turbo đa nhân CPU** (`F − A`); L3/DRAM + chia sẻ GPU chỉ chiếm **13,2%** (`C − F`); bộ lập lịch Windows 11 đặt đúng nhân vật lý (**0,2% ≈ 0%** giữa `B` và `C`), trong khi ép SMT chung nhân phạt **+47,0%** và ghim 1 luồng logic phạt **+13,1%**. Ngoài ra `CrGpuMain` dành **98,7–99,1% thời gian trên CPU** (`internalDrawPath` off-CPU = **0,0%**), loại trừ giả thuyết khoá/ready-wait.
- **Định luật mở rộng USL (`w = 1, 2, 3, 4, 5, 6, 8`, Q7, đo sạch không poll `nvidia-smi`):**

  | Trang | `X_wall` w=1 / 2 / 3 / 4 / 5 / 6 / 8 (fps) | USL `X_wall` (`N_opt`, `R²`) | USL `X_steady` (`N_opt`, `R²`) | VRAM đỉnh w=1 / 4 / 6 / 8 (MiB) |
  | --- | --- | --- | --- | --- |
  | `motion-dom` | 31,7 / 52,9 / 68,3 / 79,7 / **89,1** / 78,3 / 72,6 | `N_opt=5,1` (`R²=0,969`) | `N_opt=9,9` (`R²=0,991`) | 1.991 / 3.948 / 4.831 / **5.732** |
  | `effects` | 44,4 / 58,7 / 64,2 / **130,5** / 119,4 / 65,8 / 62,9 | `N_opt=4,2` | `N_opt=4,9` (`R²=0,959`) | 1.852 / 3.771 / 4.878 / **5.200** |
  | `canvas-reel` | 85,6 / 147,8 / 157,7 / **160,4** / 158,1 / 135,0 / 128,4 | `N_opt=3,5` (`R²=0,956`) | `N_opt=6,3` (`R²=0,968`) | 2.074 / 4.129 / 4.474 / **4.998** |
  | `webgl` | 439,9 / **508,8** / 488,6 / 484,4 / 433,3 / 404,1 / 397,0 | `N_opt=2,3` (`R²=0,895`) | `N_opt=4,3` (`R²=0,791`) | 1.655 / 2.710 / 3.453 / 3.916 |
  | `particles-only` | 17,7 / 31,5 / 38,1 / 52,9 / 52,2 / 51,5 / **74,3** | `N_opt=∞` (`R²=0,930`) | `N_opt=11,3` (`R²=0,997`) | 1.492 / 2.704 / 3.157 / 3.975 |

  Mỗi worker nặng ngốn ~500–750 MiB VRAM; từ `w=6..8` trên GPU 6 GB, VRAM chạm 4,8–5,7 GiB (93%) và thông lượng quay đầu giảm.
- **Tỉ lệ khuếch đại công việc (Q8, từ giải mã RGB24 + `LayerTreeHostImpl:snapshot`):**
  - Raster amp (`raster Mpx / changed Mpx`): `a-gsap` **107,0×**, `motion-dom` **72,6×** (9,32 vs 0,13 Mpx/f), `effects` **50,3×**, `i-slides-timers` **37,9×**, `d-lottie` **30,5×**, `dom-motion` **24,3×**, `canvas-reel` **5,5×**, `webgl` **4,7×**.
  - Encode amp (`encoded / distinct >3 RGB`): **`i-slides-timers` = 13,85×** (360 frame cho 26 frame khác nhau; `8,0×` ở mức diff `>0`), `h-css-toggle` = `1,09×`, các trang khác `1,00×`.
- **Thí nghiệm giai thừa 2³ đối xứng `A B C D D C B A` (`W={2,4} × M={1,4} × P={120,720}`, Q9):** phát hiện tương tác dương **`W × P`** nhất quán trên cả 3 trang nặng: `effects` **+16,4% (`t=2,81`)**, `canvas-reel` **+17,6%**, `motion-dom` **+8,8%**. Ở `W=2`, `720 Hz` nhanh hơn `120 Hz` −13%..−17%; nhưng ở `W=4`, `720 Hz` **chậm hơn +14% trên `effects` và +25% trên `canvas-reel`** do bão `DidNotProduceFrame` (556 nhịp / 12 frame). `maxInFlight` (`M`) và mọi tương tác chứa `M` đều không đáng kể (`|hiệu ứng| <= 2,4%`).
- **Kiểm chứng telemetry Q5 trên `8ebbd08`:** 4 dòng Gantt + `idleWhileUnstarted` + `tailIdle` + P50/P95/P99/max lập tức bắt được stall `protectHead` trên `8ebbd08` (`idleWhileUnstarted=3,26 s`, `tailIdle=15,53 s` → trên HEAD về `0,00 s` / `0,96 s`) và điểm nóng hạt `s3`/`s4` trên `canvas-reel`.

### Vòng 30 — Đưa các thắng lợi vòng 29 lên mặc định: đường đồng bộ Virtual Time, `--composite-transforms` mặc định BẬT, `--stats` Gantt/P99 và `defaultWorkers` theo phần cứng

- **A — Đường đồng bộ cho Virtual Time (`electron/virtual-time.cjs`):** đổi `seekTo` thành hàm thường trả về `undefined` đồng bộ khi `targetFrame === lastSteppedFrame + 1 && !messageChannelUsed && !hasDueTimer(targetMs)` (dùng đúng trường `item.due`; nếu callback rAF vừa mở `MessageChannel` trong frame đó thì chuyển mượt sang async; giữ nguyên đường async cho timer đến hạn, fast-forward và video driver). Giảm từ 2,0 → 1,0 BMF/frame trên trang AI.
  - **Đo xen kẽ A/B/B/A (`f7c60b2` vs mới, 6 s 1080p60 ấm, GPU 0% rỗi, 4 lượt/phía):**
    - `w=1`: `h-css-toggle` **1.215 → 618 ms (−49,1%, 1,97×)**, `f-anime` **1.216 → 624 ms (−48,7%, 1,95×)**, `i-slides-timers` **1.224 → 656 ms (−46,4%, 1,87×)**, `d-lottie` **1.209 → 664 ms (−45,1%, 1,82×)**, `a-gsap` **1.209 → 686 ms (−43,2%, 1,76×)**, `c-threejs` **1.230 → 854 ms (−30,5%, 1,44×)**, `g-canvas-particles` **1.115 → 780 ms (−30,0%, 1,43×)**, `e-pixi` **1.244 → 909 ms (−26,9%, 1,37×)**, `b-react-framer` **1.248 → 1.260 ms (+1,0%)** (dùng `MessageChannel`).
    - `w=4` mặc định (NVENC bão hoà): 8/9 trang AI đi ngang hoặc nhanh hơn nhẹ (−5,3% đến +2,6%); riêng `e-pixi` (3 context PixiJS WebGL cùng bắn 2× nhanh hơn ở 720 Hz) chậm hơn ở w=4 (`608–663 → 766–940 ms`) — liên quan tương tác `W×P` của Q9 (sẽ xử lý ở vòng tiếp theo với adaptive `paintRate`).
  - **Trùng byte với HEAD khi tắt compositing (`--no-composite-transforms`):** 100% SHA-256 trùng trên toàn bộ cấu hình r28 (`dom-motion` w=1/2/4, `webgl` w=1/4, `motion-reel` 4 s w=1/2, `video.html` w=1/2, `a-gsap` w=1/2) và 7/9 trang AI (`b`, `c`, `f`, `g`, `h`, `i` đều EXACT; `d-lottie` và `e-pixi` vốn có 1-LSB Skia/WebGL ở >70–101 dB). Bộ kiểm tra `scripts/ai-corpus.mjs` đạt **9/9 PASS**.
- **B — Bật mặc định `--composite-transforms` + mở rộng bảo vệ chất lượng biên (`electron/composite-transforms.cjs`, `src/index.ts`, `src/cli.ts`, `src/daemon.ts`, `scripts/bench.mjs`):**
  - Kiểm định 4 trang biên mới phát hiện 2 ca mờ chữ với ngưỡng cũ `maxScale=2.0`: (1) chữ phóng `scale(0.2 → 4)` bị cache ở scale thấp rồi kéo giãn mờ tại `f100` (`43,22 dB`, min `35,08 dB`), và (2) thẻ 3D `rotateY` có `perspective: 800px` đặt ở thẻ cha chưa bị lọc (`45,63 dB`, min `41,38 dB`).
  - **Sửa bảo vệ:** siết `DEFAULT_MAX_SCALE` `2.0 → 1.25`, thêm `DEFAULT_MIN_SCALE = 0.5` (không khoá raster độ phân giải thấp khi đang thu nhỏ), thêm `DEFAULT_MAX_SCALE_RATIO = 1.25` (tự hạ cấp nếu phóng >1,25× so với scale lúc promote), và kiểm tra `perspective` trên ancestor + `rotateX`/`rotateY`/`rotate3d`. Sau sửa: `edge1-scale-text` tăng `43,22 → 59,62 dB` (min `44,02 dB`, chữ sắc nét 1:1 & 4×), `edge2-3d-rotateY` đạt **`inf dB` (EXACT)**, `edge3-300-moving-text` `50,15 dB` (EXACT w1=w4), `edge4-filter-blur-parent` `56,30 dB` (EXACT w1=w4).
  - **Đo xen kẽ A/B/B/A mặc định w=4 (15 s 1080p60 ấm, GPU 0–5% rỗi):** `motion-dom` **9.844 → 3.450 ms (−65,0%, 2,85×)**, `effects` **5.378 → 3.615 ms (−32,8%, 1,49×)**, `canvas-reel` **5.417 → 5.397 ms (−0,4%)**, `dom-motion` **1.076 → 1.081 ms (+0,5%)**, `webgl` **1.625 → 1.625 ms (0,0%)**. Thêm cờ `--no-composite-transforms` / `compositeTransforms: false`.
- **C — Telemetry `--stats` (`src/stats.ts`, `src/pool.ts`, `electron/worker.cjs`, `src/cli.ts`):** ghi `startMs`/`captureEndMs`/`endMs`/`idleBeforeMs` theo đồng hồ điều phối và `frameMs[]` nội bộ trong `worker.cjs` (0 IPC phụ mỗi frame, gửi 1 lần trong `seg-done`, chi phí đo được <0,1%). In thêm 4 khối Q5 sau bảng segment (`Pool:` idle ratios, Gantt từng worker, `Frames` p50/p95/p99/max + `segStart p50` + `firstAfterIdle`, `Slowest 5`).
- **D — `defaultWorkers` theo phần cứng (`native/seek2mp4_gpu.cpp`, `src/index.ts:computeDefaultWorkers`):** đọc `physicalCores` qua `GetLogicalProcessorInformationEx(RelationProcessorCore)` và `vramMiB` qua NVML `nvmlDeviceGetMemoryInfo` / DXGI `DedicatedVideoMemory` trong addon native (<1 ms). Công thức: `min(physicalCores - 1, floor((vramMiB * 0.8 - 1024) / 700), max(4, nvencEngines * 4))`, chặn dưới `max(2, nvencEngines)` khi phần cứng cho phép và `<= segments` (trên máy chuẩn 6C/6 GB/1 NVENC cho kết quả đúng `4`; 16C/24 GB/2 NVENC → `8`; 4C/4 GB/1 NVENC → `3`).
- **Kiểm lại của orchestrator sau vòng 30:**
  - **Lỗi có sẵn từ vòng 26, không phải do vòng 30:** renderer ấm (`createRenderer`, daemon, `bench --warm`) render lại **cùng một trang** thời gian ảo thì báo `Virtual-time mode cannot rewind from step 359 to 240`. HEAD `f7c60b2` cũng bị. Nguyên nhân: pool bỏ hẳn lệnh `navigate` khi URL và seek mode không đổi, nên worker không bao giờ kiểm `needVtReload`. Sửa: pool luôn gửi `navigate`; worker chỉ tải lại trang khi thời gian ảo đã bước (trang thường bỏ qua). Thêm test: cold, warm 1 và warm 2 của `g-canvas-particles` trùng SHA-256. Hệ quả cho bảng `w=4` ở trên: các lượt ấm thứ 2 trở đi của trang thời gian ảo trước đây không chạy được, nên chỉ đo được nhờ mỗi lượt dùng pool mới.
  - **`e-pixi` ở `w=4` chậm là do chính đường đồng bộ, không phải do W×P chung chung.** A/B xen kẽ bằng `SEEK2MP4_VT_SYNC=0|1` (env mới, chỉ để thoát hiểm), `bench --warm`, 4 worker, GPU rảnh: `e-pixi` đồng bộ 0,70–0,78 s, bất đồng bộ 0,54–0,64 s (**+20% khi đồng bộ**). Các trang khác đi ngang hoặc nhanh hơn: `a-gsap` 0,47 = 0,47; `d-lottie` 0,47 = 0,47; `c-threejs` 0,58–0,61 so với 0,61–0,65; `g-canvas-particles` 0,51 so với 0,53. Giữ đường đồng bộ làm mặc định (ở `w=1` nhanh gần 2×). Còn mở cho vòng 31: vì sao bớt một BeginMainFrame lại làm PixiJS chậm khi 4 worker cùng chạy.

### Vòng 31 — Khảo sát 4 ứng viên trên HEAD `6fe7a00` & khoá `paintRate=360 Hz` theo cổng WebGL khi `activeWorkers >= 3`

- **Khảo sát 4 ứng viên trên HEAD `6fe7a00` (1080p60, `sub=1`, `balanced`, `--composite-transforms` BẬT, `SEEK2MP4_VT_SYNC=1`, GPU rỗi 0–9%):**
  1. **Ứng viên 1 — Bỏ qua frame trùng/tĩnh (XÁC NHẬN chỉ làm tuỳ chọn VFR, KHÔNG làm mặc định):** 12/14 trang thật (5/5 bench, 7/9 AI) có **0,0%** frame trùng khớp; chỉ `i-slides-timers` (315/360 = **87,5%**) và `h-css-toggle` (29/360 = **8,1%**) có trùng lặp (`k-static` = 98,3%). NVENC tốn cùng ~1,14 ms/frame cho frame tĩnh như frame động, nên ở `w=4` bỏ NVENC giúp `i-slides-timers` giảm ước tính **−41% (`balanced`, ~466 → ~275 ms) / −82% (`quality`)** nhưng ở `w=1` giảm ~0 ms (bị chặn bởi OSR capture). Bơm P-skip CFR vào H.264 bị chặn bởi cấu hình NVENC `poc_type=2` + `max_num_ref_frames=3` (đổi cấu hình sẽ làm lệch byte HEAD); mẫu thử MP4 `stts` VFR giữ nguyên SHA-256 giải mã CFR (`PSNR = inf`) nhưng đổi `nb_frames=45`, `avg_frame_rate=7,5 fps`, nên không đưa vào đường mặc định.
  2. **Ứng viên 2 — `e-pixi` chậm +20–25% ở `w=4` khi `SEEK2MP4_VT_SYNC=1` (XÁC NHẬN — đưa lên mặc định không mất mát):** Tái hiện A/B/B/A ấm (`w=4` / 3 segment): `VT_SYNC=0` `614 ms [601..622]` so với `VT_SYNC=1` `768 ms [735..798]` (+25,1%, `p95` nhảy `9,36 → 17,95 ms`). Trace CDP + `GetThreadTimes` cho thấy ở `w>=3`, Viz+GPU+OSR trả `DrawingBuffer` SharedImage `1920×1080` trong ~2,5–3,5 ms; `VT_SYNC=1` + `720 Hz` (chu kỳ 1,39 ms) nộp frame nhanh hơn chu kỳ trả buffer nên cạn hàng đợi tái sử dụng, ép `CrGpuMain` cấp phát mới `SharedImageStub::OnCreateSharedImage` **17 → 41 lần/worker** (`49,7 → 138,1 ms`, +88,4 ms/worker), `OnDestroySharedImage` `14 → 37`, `VerifyFlush` `1 → 24`, `DidNotProduceFrame` `669 → 796`, tổng CPU Electron tăng +31,2% (`CrGpuMain` +60%). Giảm riêng `paintRate` về **360 Hz** khôi phục `OnCreateSharedImage` về **18**, giảm nửa `DidNotProduceFrame` (`796 → 379`), cắt `e-pixi` w=4 **−23,4%** (`874 → 670 ms`), `c-threejs` w=4 **−6,2%** (`703 → 659 ms`), `webgl` w=4 **−0,7%** (`1.614 → 1.603 ms`) trong khảo sát ban đầu, đồng thời giữ nguyên 100% thắng lợi `w=1`/`w=2`.
  3. **Ứng viên 3 — Điều chỉnh `paintRate` toàn cục theo `W × P` (BÁC BỎ trên HEAD `6fe7a00`):** Khi `--composite-transforms` đã BẬT mặc định, hình phạt `w=4` ở vòng 29 co xuống còn −2,1% (`canvas-reel`) / −2,6% (`effects`), trong khi hạ `paintRate` ở `w=4` **làm chậm `motion-dom` +10,3% (`480 Hz`: `3.408 → 3.760 ms`) tới +18,4% (`360 Hz`: `4.036 ms`)**. Không hạ `paintRate` toàn cục; chỉ phạm vi hẹp theo quy tắc WebGL của ứng viên 2.
  4. **Ứng viên 4 — Chi phí đầu segment trên `motion-dom` / `effects` (BÁC BỎ ở đường mặc định không mất mát):** `src/cache.ts` đã giảm biên dịch shader lạnh (`225 → 35` tác vụ ANGLE). Phần `ovh` lạnh (~380 ms) + `f0` (~240 ms) còn lại là khởi tạo Skia pipeline lần đầu + OOP-Raster 191 tile không thể triệt tiêu (bỏ reset đầu tiên bảo toàn nguyên tổng: `382+250=632 ms` so với `25+621=646 ms`, wall +0,2%). `f0` ấm (61–118 ms) gồm 93% OOP-Raster cảnh mới hiện ra (`scene1/2/3`); bỏ `display:none` tiết kiệm 0 ms trên `motion-dom` ấm và làm lệch pixel `effects` (`39,2–44,8 dB`).
- **Triển khai quy tắc cổng WebGL (`electron/paint-rate.cjs`, `electron/preload.cjs`, `electron/worker.cjs`, `src/pool.ts`):**
  - `preload.cjs` theo dõi `getContext('webgl' | 'webgl2' | 'experimental-webgl')` trên `HTMLCanvasElement` và `OffscreenCanvas` (không đổi giá trị trả về hay timing, bắt cả khởi tạo bất đồng bộ như PixiJS `app.init()`), báo `seek2mp4-webgl-used` 1 lần về worker.
  - `pool.ts` gửi `activeWorkers = min(workers, segments)` trong mỗi lệnh `segment`.
  - `resolvePaintRate()` hạ `paintRate` xuống **360 Hz** chỉ khi `webglUsed && activeWorkers >= 3 && subframes === 1 && !atlas` và `SEEK2MP4_PAINT_RATE` không được đặt (mặc định giữ 720 Hz / atlas 480 Hz; `SEEK2MP4_PAINT_RATE` vẫn ghi đè mọi quy tắc). Worker đặt lại cờ và về mức mặc định ngay khi điều hướng sang trang khác hoặc reload trang.
- **Số liệu kiểm chứng sau triển khai (`6fe7a00` vs mới, GPU rỗi 0–2%):**
  - **Đo xen kẽ A/B/B/A ấm (`createRenderer`, pool mới mỗi nhánh, 1 warmup + 3 lượt đo × 2 nhánh = 6 lượt/phía):**
    - `e-pixi` `w=4` (6 s, 3 segment): **757 ms `[725..796]` → 620 ms `[611..641]` (−18,1%)**, hai khoảng không chồng lấp.
    - `e-pixi` `w=1` (6 s): **685 ms `[664..727]` → 683 ms `[663..719]` (−0,3%)**; `e-pixi` `w=2` (6 s): **702 ms `[677..746]` → 703 ms `[654..728]` (+0,1%)** — giữ nguyên 100% đường 720 Hz.
    - `c-threejs` `w=4` (6 s): **617 ms `[601..635]` → 627 ms `[584..644]` (+1,6%, trong nhiễu)**.
    - `webgl` `w=4` (15 s): **1.611 ms `[1.606..1.627]` → 1.606 ms `[1.596..1.620]` (−0,3%)**.
    - Trang không WebGL ở `w=4`: `motion-dom` (15 s) **3.052 ms `[2.981..3.120]` → 3.090 ms `[2.996..3.146]` (+1,2%)**; `a-gsap` (6 s) **472 ms `[468..475]` → 473 ms `[468..477]` (+0,2%)** — không đổi trong nhiễu.
  - **Trùng byte & hồi quy:** SHA-256 **EXACT** so với HEAD `6fe7a00` trên `webgl` w=1 & w=4, `e-pixi` w=4 (HEAD-vs-HEAD tự biến thiên ở `101,57 dB`, min `83,33 dB`), `c-threejs` w=4, `a-gsap` w=4, `dom-motion` w=4 (`motion-dom` w=4 tự biến thiên OOP-Raster ngay giữa các lượt lặp HEAD: HEAD-vs-HEAD `56,28 dB`, HEAD-vs-mới `56,96 dB`). Render ấm lặp 2 lần cùng trang WebGL trong 1 `createRenderer` (`webgl` w=4 và `c-threejs` w=4) đều **EXACT** với bản lạnh; chuyển trang `c-threejs → a-gsap` ở w=4 **EXACT** với bản lạnh `a-gsap`. Bộ kiểm tra: **85/85 PASS** (`unit` + `virtual-time` + `render`), `scripts/ai-corpus.mjs` **9/9 PASS**.
- **Kiểm lại của orchestrator sau vòng 31: `motion-dom` không tất định, kể cả 1 worker và tắt composite-transforms.** Hai lần render liên tiếp `--workers 1 --no-composite-transforms` ra hai hash khác nhau, frame lệch đầu tiên là frame 9; 864/900 frame khác nhau ở mức rất nhỏ (PSNR trung bình 55,9 dB, thấp nhất 51,0 dB; mắt không thấy). Đây là cùng gốc với giới hạn canvas GPU của vòng 21 (bộ đệm path/glyph của Skia Ganesh phụ thuộc lịch sử vẽ), nay thấy cả trên trang DOM/SVG nặng. Các vòng trước không bắt được vì danh sách so SHA không có `motion-dom`. Không sửa trong vòng này; là ứng viên cho một vòng riêng về tính tất định.

### Vòng 32 — Khảo sát chiều sâu (Phần A: tách nút thắt `CrGpuMain` & Gantt đuôi; Phần B: cơ chế không tất định trên DOM/CSS & Canvas 2D)

- **Phần A — Phân loại nút thắt toàn bộ 14 trang trên HEAD `f54d4a1` (`w=4` mặc định, `--composite-transforms` BẬT, GPU rỗi 0–3%):**
  - Chỉ **3 trang nặng (`canvas-reel`, `motion-dom`, `effects`)** bị chặn ở `CrGpuMain` (83,5–91,0% on-CPU đơn luồng): `canvas-reel` 5.728 ms (6,36 ms/f, **39,0% tail idle** ở `s3`/`s4` cảnh hạt: `SurfaceDrawContext::internalDrawPath` chiếm 92,1% `CrGpuMain`), `motion-dom` 3.472 ms (3,86 ms/f, **15,5% tail idle** do Scene 2), `effects` 3.384 ms (3,76 ms/f, đồng đều, `CrGpuMain` 91,0% + `VizComp` 57,1% + GPU SM 73,6%).
  - `dom-motion` (1.077 ms) và 6/9 trang AI (`i-slides` 467, `a-gsap` 477, `f-anime` 478, `h-css` 478, `d-lottie` 480, `b-react` 495 ms) đã chạm **trần NVENC** (~1,20–1,38 ms/f); `webgl` (1.607 ms) chạm trần NVENC (`99,9%`) + GPU SM (`82,4%`); `c-threejs` (635 ms), `e-pixi` (710 ms), `g-canvas-particles` (550 ms) bị chặn bởi NVENC + đuôi fast-forward Virtual Time 74–108 ms ở `s2`.
  - **Các hướng bị bác bỏ ở Phần A:**
    - **Chia không gian (spatial split):** chậm hơn **+11,8% đến +90,1%** so với chia thời gian trên cả 3 trang nặng (và vỡ đường nối blur/bloom).
    - **Công tắc Chromium 156 đẩy việc khỏi `CrGpuMain`:** `EnableDrDc` crash GPU (`0x80000003`), `RawDraw` treo OSR, `--disable-gpu-rasterization` chậm `motion-dom` +59,1% / `effects` +110,2%, `--disable-accelerated-2d-canvas` chậm `canvas-reel` +141,4%, `--graphite` giảm `canvas-reel` −53,7% nhưng lệch 26,4 dB (đã là tuỳ chọn) và làm chậm `effects` +9,8%.
    - **Tăng `defaultWorkers` lên `w=5`:** giảm `motion-dom` −13,4% nhưng chậm `effects` +2,3% (+12,9% ở `w=6`) và phẳng trên `canvas-reel` (−0,8%).
  - **Phát hiện lớn nhất từ trace/Gantt:** cướp việc giữa segment trên `canvas-reel` cắt wall time **5.518 → 4.118 ms (−25,4%)** ở `w=4`, nhưng bản nháp cắt IDR theo thời điểm cướp làm output phụ thuộc timing nên bị từ chối ở đường mặc định.
- **Phần B — Phân tách hai cơ chế không tất định độc lập:**
  1. **DOM/CSS composited layers (`motion-dom`, `effects`):** do thúc đẩy `cc::PictureLayerImpl` (`translate3d(..., 0)` / `will-change: transform` / `filter`+`mix-blend-mode`) tương tác với: (a) pipelining **`maxInFlight > 1`** (gây lệch `w1==w1` kể cả khi CPU raster đơn luồng; đặt `SEEK2MP4_MAX_IN_FLIGHT=1` giúp `motion-dom` 15 s `w1==w1` & `w4==w4` (`noct`) và `effects` `w1==w1` đạt **100% SHA-256 `EXACT`**, đổi lại **+19,4% đến +52,5%** wall time), và (b) trễ tỷ lệ raster `PictureLayerImpl::RecalculateRasterScales()` giữa các segment (gây lệch `w1!=w4` trên `scale()` động ngay cả khi `cpu-rast + mif=1`; thay `translate3d(x,y,0)` → `translate(x,y)` làm cả 900 frame `motion-dom` **100% `EXACT`** cho `w1==w1`, `w4==w4` và `w1==w4` ngay ở `mif=3` + GPU raster).
  2. **Lịch sử bộ đệm GPU Canvas 2D (`canvas-reel`):** đã **100% lặp lại** (`w1==w1` và `w4==w4` đều `EXACT` `6839957d2bafdb1b`); chỉ lệch `w1!=w4` (từ `f132`, `s1:12`, 5 px, `maxAbsDiff=2`, 61,43 dB) do trạng thái Skia GaneshGL giữa các segment; `--disable-accelerated-2d-canvas` khử về `w1==w4` `EXACT` nhưng tốn **+141,4%** wall time.

### Vòng 33 — Cướp việc hợp tác trong cùng GOP 2 s (`motion-dom` −5–6%; tắt trên trang canvas 2D để giữ trùng byte)

- **Đánh giá các phương án giữ tính tất định + ngân sách dung lượng `<= +1,5%`:**
  - **D1 — Lưới IDR cố định mịn hơn (`segmentSeconds = 1,0 s` và `0,5 s`, đo cả 14 trang) — BÁC BỎ:**
    - `1,0 s`: `canvas-reel` chỉ giảm −5,9% (`5.082 → 4.784 ms`), trong khi dung lượng vượt `+1,5%` trên **12/14 trang** (`motion-dom` +2,69%, `effects` +2,18%, `dom-motion` +11,55%, `a-gsap` +23,36%, `b-react-framer` +51,36%, `i-slides-timers` **+84,12%**) và làm chậm `motion-dom` +3,6% / `effects` +4,7% / `e-pixi` +5,9%.
    - `0,5 s`: `canvas-reel` đạt `4.071 ms` (−19,9%), nhưng dung lượng vượt `+1,5%` trên **14/14 trang** (`canvas-reel` +2,25%, `motion-dom` +9,07%, `dom-motion` +36,18%, `a-gsap` +70,61%, `b-react-framer` +154,92%, `i-slides-timers` **+254,58%**) và chậm `motion-dom` +7,8% / `effects` +11,9%. Giữ nguyên lưới mặc định **2 s**.
  - **D2 — Tách theo chi phí tất định (thêm IDR ở segment nặng qua gợi ý/probe trước) — BÁC BỎ:** trang tuỳ ý không khai báo hint; probe JS trước khi render thêm độ trễ, không chạy được trên trang Virtual Time, không đo được chi phí raster DOM/CSS (`motion-dom` Scene 2), và vẫn chèn thêm IDR làm phình file + đổi byte so với HEAD.
  - **Khảo sát thêm Đề xuất 2 Phần B (tách commit Blink/Viz = 1 khỏi pipeline D3D11/NVENC = 3, chờ `wc.on('paint')` trước `window.seek` kế tiếp) — BÁC BỎ (chỉ báo cáo, không đưa vào mã sản phẩm):**
    - `w1==w1` vẫn **DIFF** trên cả 4 tổ hợp (`motion-dom` và `effects`, cả `ct=false` lẫn `ct=true`).
    - Chi phí wall time ở `w=4`: `motion-dom` **+8,0%** (`3.014 → 3.256 ms`), `canvas-reel` **+22,1%** (`4.502 → 5.498 ms`), `effects` +0,4% (`3.298 → 3.310 ms`) — vượt xa ngưỡng `< 5%`.
  - **D3 — Render hợp tác vào cùng một GOP 2 s (CHỌN & TRIỂN KHAI):**
    - Kiểm chứng pixel không mất mát (`x264 --crf 0`, so MD5 từng frame 0..899 giữa `w=1 seg=2` và `w=4 seg=0,5`): `dom-motion` **0/900** frame lệch, `webgl` **0/900** frame lệch, và trên `canvas-reel` hai segment straggler `s3` (`f360..479`) và `s4` (`f480..599`) có **0/120** và **0/120** frame lệch dù nhảy giữa segment trên 4 worker (chỉ `s1, s2, s5, s6, s7` — đều đã xong trước khi hàng đợi rỗng — có lệch lịch sử Skia).
    - **Cơ chế (`native/seek2mp4_gpu.cpp`, `electron/native-acc.cjs`, `electron/preload.cjs`, `electron/worker.cjs`, `src/pool.ts`):**
      - Giữ nguyên **100% ranh giới segment 2 s và cấu trúc GOP/IDR** của HEAD (không thêm bất kỳ IDR nào, không đổi muxer hay đường direct-file).
      - Chỉ kích hoạt khi `pendingQueue` đã rỗng (`activeWorkers >= 2`, NVENC trực tiếp, `blurMode=subframe`, `!atlas`, và không phải trang `virtual-time`; thoát bằng `SEEK2MP4_COOP_STEAL=0`).
      - **Thăm dò theo nhu cầu (`coop-probe`) không tốn IPC đường nóng:** bỏ hẳn việc bật `progress` IPC liên tục (vốn làm chậm `webgl` +2,1% và `dom-motion` +3,0%); chỉ khi có worker rỗi và một chunk khác đã chạy `>= 400 ms`, pool gửi 1 lệnh `coop-probe` nhẹ đọc trực tiếp `segDoneFrames` + trung bình 4 frame gần nhất trong `segFrameMs` (không gọi `executeJavaScript`, không độ trễ). Ngưỡng `selectCoopStealTarget`: `minRemainingFrames=8`, `minHelperFrames=4`, `minRemainingMs=800 ms`, `minHelperMs=350 ms`, `inFlightMargin=3` — tránh hoàn toàn việc cướp nhầm trên trang đồng đều đã bão hoà (`effects`, trước đó +3,1% ở ngưỡng 400 ms) hay trang nhanh (`dom-motion`, `webgl`).
      - Bắt tay cắt đuôi không race: worker nạn nhân cắt `targetCount` trong `preload.cjs` và gọi đồng bộ `seek2mp4-truncate-apply` → `addon.truncateSegment` trước khi bơm frame tiếp theo; worker trợ giúp chạy `coop-chunk` (`outMode=4`), dùng đúng shader `csPackNv12Direct`/`csPackNv12Sum` xuất khung **NV12 thô giống từng bit** ra SHM liên tiến trình (0 VRAM thêm, giải phóng ngay khi chủ segment tiêu thụ xong); chủ segment đọc tuần tự từ SHM (`openCoopInput` có retry 2 ms tránh race khởi tạo + `feedCoopAvailable`) đẩy tiếp vào **cùng phiên NVENC đang mở** nên toàn bộ 120 frame vẫn là **một GOP H.264 duy nhất**.
- **Số liệu kiểm chứng sau triển khai (so trực tiếp với HEAD `f54d4a1` trong git worktree, GPU rỗi 11% -> 0% enc):**
  - **Đo xen kẽ A/B/B/A ấm (`createRenderer`, `w=4` mặc định, 1 warmup + 3 lượt đo × 2 nhánh = 6 lượt/phía):**
    - `canvas-reel` (15 s): **5.227 ms `[5.195..5.261]` → 4.220 ms `[4.179..4.306]` (−19,3%)**, hai khoảng tách biệt hoàn toàn.
    - `motion-dom` (15 s): **3.159 ms `[3.114..3.228]` → 2.995 ms `[2.868..3.146]` (−5,2%)**.
    - `effects` (15 s): **3.229 ms `[3.120..3.238]` → 3.204 ms `[3.143..3.226]` (−0,8%)**.
    - `dom-motion` (15 s): **1.079 ms `[1.074..1.088]` → 1.076 ms `[1.073..1.085]` (−0,3%)**.
    - `webgl` (15 s): **1.599 ms `[1.587..1.606]` → 1.617 ms `[1.606..1.625]` (+1,1%, nhiễu)**.
    - `a-gsap` (6 s): **476 ms `[470..483]` → 481 ms `[475..486]` (+1,1%, nhiễu)**; `e-pixi` (6 s): **649 ms `[616..683]` → 654 ms `[650..671]` (+0,8%, nhiễu)**.
  - **Ma trận tính tất định SHA-256 (mới vs HEAD `f54d4a1`):** **10/10 trang đạt `EXACT`** — `canvas-reel` `w4==w4` & vs HEAD (`6839957d2bafdb1b`), `dom-motion` `w1==w1`/`w1==w4`/vs HEAD (`0e5259a4f7bc1c26`), `webgl` `w1==w1`/`w1==w4`/vs HEAD (`79cbc091669347fd`), và cả 7 trang AI tất định (`a-gsap`, `b-react-framer`, `c-threejs`, `f-anime`, `g-canvas-particles`, `h-css-toggle`, `i-slides-timers`) đều `w1==w1`, `w1==w2` và `vs HEAD` `EXACT`.
  - **Dung lượng file (14/14 trang, mới vs HEAD `f54d4a1`, `w=4`):** chênh lệch tối đa **+0,036%** (`effects` nhiễu OOP-Raster), **0 B (+0,000%)** trên `webgl`, `dom-motion` và 8/9 trang AI, `canvas-reel` `116.358.961 B` (−0,017% so với một lượt HEAD; `0 B` khi cùng hash `6839957d2bafdb1b`) — thấp hơn 40× so với trần `+1,5%`.
  - **Kiểm tra tự động:** **89/89 PASS** (`unit` + `virtual-time` + `render`, gồm 3 unit test mới cho `selectCoopStealTarget` và 1 test tích hợp tất định straggler `w=2 == w=4 == repeat`), `scripts/ai-corpus.mjs` **9/9 PASS**, `npm pack --dry-run` sạch, 0 tiến trình `electron.exe` tồn dư.
- **Kiểm lại của orchestrator sau vòng 33: số −19,3% trên `canvas-reel` không giữ được tính tất định.** Render lạnh `canvas-reel` 4 lần với cướp việc bật: 3 lần ra `6839957d…`, 1 lần ra hash khác (118 frame lệch, frame 362–480, tức segment bị cướp, PSNR 81–90 dB). Tắt (`SEEK2MP4_COOP_STEAL=0`): 4/4 trùng `6839957d…`. Nguyên nhân là cơ chế 2 của vòng 32: canvas 2D vẽ bằng GPU lệch 1–2 LSB tuỳ lịch sử bộ đệm Skia của tiến trình, nên frame do tiến trình phụ vẽ không trùng byte với frame do chủ segment vẽ, và việc có cướp hay không phụ thuộc thời gian chạy. Người dùng chọn giữ tính tất định: preload phát hiện `getContext('2d')` (như cách phát hiện WebGL của vòng 31) và worker báo `coop-supported: false`, nên trang canvas 2D không bao giờ bị cướp việc. Sau sửa: `canvas-reel` 4/4 trùng `6839957d…` (không còn nhanh hơn), `motion-dom` vẫn nhanh hơn (A/B/B/A ấm: 2,90–3,01 s so với 3,11–3,21 s). Trang DOM tất định giữa các số worker thì cũng tất định khi bị cướp việc, vì frame không phụ thuộc tiến trình vẽ.

### Vòng 34 — Giải quyết tận gốc không tất định GPU Canvas 2D (`w=1 == w=2 == w=4` `EXACT`) & mở lại cướp việc hợp tác trên `canvas-reel` (−17,46%)

- **Cô lập hai cơ chế độc lập của Skia Ganesh trên Chromium 156 (Electron 45.0.0):**
  1. **Lệch liên-segment / liên-tiến-trình (`w=1 != w=4` trên `seg 1, 2, 5, 6, 7` của `canvas-reel`, bắt đầu tại `f132, f243, f658, f720, f840`):**
     - Cô lập tối thiểu 20 dòng (`fs_300_r.html`, hệ thống `Arial`, không clip, không canvas phụ) + ma trận primitive + Perfetto `disabled-by-default-skia.gpu`: `arc`, `stroke`, `Path2D`, `gradients`, `shadowBlur`, `filter`, `globalCompositeOperation`, và chữ `<= 162 px` đều **0 px lệch**; chữ `163..~470 px` (`fillText` và `strokeText`, kể cả không xoay ở toạ độ nguyên) lệch `1–76 px` (`maxAbs 1–3`); `>= 480 px` chuyển sang `PathSubRun` (`Device::drawPath`) lại **0 px lệch**.
     - Nguyên nhân: Skia Ganesh dùng **Signed Distance Field Text (`SDFT`)** qua `AtlasTextOp` + `GrDrawOpAtlas` (`GrAtlasManager` sống bền vững trong `SharedContextState` của tiến trình GPU, không mất khi reload hay mở `BrowserWindow` mới). Các glyph vẽ trước (kể cả chữ nhỏ HUD hay `measureO()`/`initParticles()` trong `window.READY`) làm dịch toạ độ `(u, v)` trong atlas A8 `2048×2048`, thay đổi làm tròn ULP float32 khi phóng đại SDF (`GrDistanceFieldA8TextGeoProc`) trên cả ANGLE D3D11 lẫn ANGLE GL.
     - Tại sao CDP `Memory.simulatePressureNotification('critical')` ở vòng 21 thất bại: Chromium 156 bật mặc định **`kStatefulMemoryPressure`** (`MemoryPressureListenerRegistry::SetMemoryPressureLevel`), nên các lệnh `'critical'` lặp lại (`CRITICAL → CRITICAL`) từ segment 1 trở đi bị bỏ qua trong im lặng; đồng thời gọi trước khi compositor xả xong bị đua với `resetCompositorForNextSegment` / `warmupAt`.
     - **Các cờ Chromium / cơ chế bị bác bỏ:** `--gpu-rasterization-msaa-sample-count=0/4`, `--disable-gpu-driver-bug-workarounds`, `--disable-canvas-aa`, `--disable-2d-canvas-clip-aa`, `--skia-font-cache-limit-mb=0`, `--skia-resource-cache-limit-mb=0`, `--disable-skia-runtime-opts`, `--disable-partial-raster`, `--disable-features=CanvasOopRasterization,UseDMSAAForTiles,Canvas2DHibernation,Canvas2DReclaimUnusedResources,Canvas2dDeferredFlush,DiscardMSAADepthStencilBuffers`, bỏ `--disable-lcd-text`, `--use-angle=gl`, `reload`, mở `BrowserWindow` mới, làm tràn atlas. Chỉ `--disable-accelerated-2d-canvas` khắc phục được nhưng chậm `+141,4%` (vòng 32).
  2. **Đua đường ống nội-segment (`f=362`, `seg 3 local=2`, 118 frame, PSNR `89,50 dB`):**
     - Phát hiện bất ngờ: lỗi `3/4` lạnh sau vòng 33 ở `f=362..480` **không phải do cướp việc**. Ngay trên HEAD `835ab1d` nguyên bản với `SEEK2MP4_COOP_STEAL=0` và `w=1` chỉ chạy `seg 3` (`mr_seg3_only.html`), `f=362` vẫn nhảy ngẫu nhiên `20–30%` giữa hai hash rời rạc (`6bdeb9e4` vs `a8586f97`, 2 macroblock cuối `twoBars` trên offscreen `scr` vẽ sang `out` bằng `drawImage`), và cũng không phải NVENC (`SEEK2MP4_NVENC_SYNC=1/2` và `ffmpeg` đều vẫn lệch `3–4/10`).
     - Quét `paintRate` trên `mr_seg3_only`: `720 Hz` lệch `3/10`, `480 Hz` lệch `4/20`, `360 Hz` lệch `1/20`, **`240 Hz` đạt `10/10` `EXACT`** (giữ nguyên `maxInFlight=3`, tránh gộp 2 frame offscreen `scr` vào cùng 1 flush làm tràn `GrAtlasPathRenderer` và tránh phạt `+10,65%` của `maxInFlight=2`).
- **Tái lập kế hoạch bằng tín hiệu tất định (Option A):**
  - Áp cứng `paintRate = 240 Hz` cho mọi trang `getContext('2d')` bị bác bỏ vì đánh vào trần nhịp `120 × 4,17 ms = 500 ms` trên trang canvas đơn nhẹ (A/B/B/A ấm `w=4`: `g-canvas-particles` `570 → 650 ms` **`+14,04%`**, `examples/canvas.html` `430 → 535 ms` **`+24,42%`**).
  - **Giải pháp triển khai mặc định (`src/env.ts`, `electron/sdft-gate.cjs`, `electron/paint-rate.cjs`, `electron/preload.cjs`, `electron/worker.cjs`, `src/pool.ts`):**
    1. Thêm `--disable-features=StatefulMemoryPressure` vào `GPU_RASTER_ARGS` và hợp nhất (không ghi đè) các cờ `--disable-features` / `--enable-features` hiện có qua `collectChromiumSwitches()`.
    2. **Hạ `paintRate = 240 Hz` chỉ khi phát hiện vẽ canvas-sang-canvas** (`drawImage` / `createPattern` với nguồn `HTMLCanvasElement` hoặc `OffscreenCanvas`, bỏ qua overlay nội bộ `data-seek2mp4-video-overlay`). Thứ tự ưu tiên `resolvePaintRate()`: `SEEK2MP4_PAINT_RATE` > `atlas 480` > `canvas-to-canvas 240` > `WebGL multi-worker 360` > `720` (đo thực tế trên `webgl` 15 s `w=4`: `240 Hz` = `1.619 ms` vs `360 Hz` = `1.641 ms`, cùng SHA-256 `79cbc091669347fd`, nên khi kết hợp cả WebGL và canvas-to-canvas thì `240 Hz` an toàn hơn và không chậm đi). Trang canvas đơn (`g-canvas-particles`, `examples/canvas.html`) giữ nguyên `720 Hz`. Nếu cờ mới kích giữa segment thì áp dụng từ segment kế tiếp.
    3. **Xả bộ nhớ GPU có điều kiện (`purgeGpuMemory`) theo cờ bẩn cấp tiến trình (`processGpuAtlasDirty`):** chỉ chạy trước `warmupAt(t0)` khi tiến trình đã vẽ chữ SDFT (`deviceFontPx > 160`, có nhân hệ số phóng của ma trận biến đổi `getMatrixMaxScale` trong `sdft-gate.cjs`, hoặc chữ nhỏ tiếp theo trên một trang đã dùng SDFT — giữ trạng thái bẩn qua reload/navigate vì `GrAtlasManager` sống ở tiến trình GPU). Rút gọn chuỗi xả xuống `1 nraf` (dùng `natives.raf` khi Virtual Time bật) + CDP `Memory.simulatePressureNotification({ level: 'critical' })` + `5 ms` + `1 nraf`. Trang không vẽ chữ `> 160 px` tốn `0 ms`.
    4. **Thay lệnh cấm cướp việc toàn trang Canvas 2D bằng cổng SDFT theo từng segment:** segment nào vẽ chữ `> 160 px` (hoặc không phân tích chắc cỡ chữ/biến đổi) bị đánh dấu `nonSplittable` (báo qua `coop-probe-ack` và kiểm đồng bộ lần hai trong `preload.cjs` trước khi nhận `truncate`), vẫn giữ loại trừ Virtual Time. Lưu ý cài hook `preload.cjs` **trước** `virtual-time.cjs` để `virtual-time.disable()` trên trang `window.seek` không khôi phục đè mất wrapper.
- **Số liệu kiểm chứng sau triển khai (so trực tiếp với HEAD `835ab1d` trong git worktree):**
  - **Đo xen kẽ A/B/B/A ấm (`createRenderer`, `w=4`, 1 warmup + 3 lượt đo × 2 nhánh = 6 lượt/phía, GPU rỗi 17%):**
    - `canvas-reel` (15 s): **5.230 ms `[5.199..5.316]` → 4.317 ms `[4.283..4.377]` (−17,46%)**, 6/6 trùng `w=1` (`31c9ad60ca3b5b17`).
    - `g-canvas-particles` (6 s): **525 ms `[509..548]` → 525 ms `[508..528]` (+0,00%)**, 6/6 `EXACT` == HEAD (`ff859ebba258cc03`).
    - `examples/canvas.html` (6 s): **432 ms `[427..438]` → 428 ms `[426..436]` (−0,93%)**, 6/6 `EXACT` (`0b1754efaebf48d2`).
    - `motion-dom` (15 s): **2.968 ms `[2.882..3.020]` → 2.937 ms `[2.913..3.069]` (−1,04%)**.
    - `effects` (15 s): **3.223 ms `[3.189..3.261]` → 3.232 ms `[3.204..3.245]` (+0,28%)**.
    - `dom-motion` (15 s): **1.078 ms `[1.077..1.096]` → 1.078 ms `[1.074..1.087]` (+0,00%)**, `EXACT` == HEAD.
    - `webgl` (15 s): **1.609 ms `[1.590..1.626]` → 1.608 ms `[1.593..1.618]` (−0,06%)**, `EXACT` == HEAD.
    - `a-gsap` (6 s): **480 ms `[476..484]` → 472 ms `[470..491]` (−1,67%)**, `EXACT` == HEAD.
  - **Ma trận tính tất định SHA-256 (GPU 7%):**
    - `canvas-reel` lạnh: **2/2 `w=1` + 8/8 `w=4`** cùng 1 hash **`31c9ad60ca3b5b17`** (trung vị lạnh `w=4`: `6.214 ms [6.032..6.444]`).
    - `mr_seg3_only`: **10/10 `EXACT`** (`6bdeb9e4cf8b82c3`).
    - `g-canvas-particles`: **`w=1 == w=2 == w=4 == HEAD`** (`ff859ebba258cc03`).
    - Trang đối kháng `.tmp/r34/adv-sdft-steal.html` (segment chậm có chữ `300 px` xoay mỗi frame): **`w=1 == w=4` ×3 `EXACT`** (`39f130d3dc6ec7c4`).
    - Trang không phải canvas vs HEAD `835ab1d` (`w=4`): `dom-motion`, `webgl`, `a-gsap`, `c-threejs`, `f-anime` đều **5/5 `EXACT`**.
  - **Dung lượng file vs HEAD (`w=4`):** `canvas-reel` `116.346.519 B` vs `116.358.961 B` (**−0,0107%**); `g-canvas-particles` `27.432.736 B` vs `27.432.736 B` (**+0,0000%**).
  - **Kiểm tra tự động:** **96/96 PASS** (`unit` + `virtual-time` + `render`, gồm unit test mới cho `resolvePaintRate`, `collectChromiumSwitches`, `sdft-gate` và test tích hợp 2 segment chữ `> 162 px` `w=1 == w=2` đã chứng minh FAIL trên HEAD `835ab1d`: `9d1730266f5b1ec2 != 8f2389787d639e71` và PASS trên bản mới), `scripts/ai-corpus.mjs` **9/9 PASS**, `npm pack --dry-run` sạch, 0 tiến trình `electron.exe` tồn dư.
- **Kiểm lại của orchestrator sau vòng 34:** `canvas-reel` lạnh, 1 worker một lần và 4 worker 5 lần liên tiếp: cả 6 file trùng `31c9ad60…`, tức lần đầu tiên reel canvas ra cùng byte bất kể số worker. Render lạnh 4 worker mất 5,99–6,15 s, so với 6,76–7,02 s trước vòng này. Bộ test pass 96/96, không còn Electron sót lại.

### Vòng 36 — Chính sách giữ tầng theo nội dung mượt trên `--composite-transforms` (`motion-dom` −9,2% đến −11,8%, giữ nguyên 100% độ nét chữ) & khảo sát đồng bộ/reset DOM nặng

- **Phần A — Chính sách tỷ lệ phóng `--composite-transforms` (`electron/composite-transforms.cjs`, `electron/worker.cjs`, `electron/preload.cjs`, `docs/options.md`):**
  - Vòng 35 phát hiện rào `maxScaleRatio = 1,25` (thêm từ vòng 30 để tránh mờ chữ trên `edge1-scale-text`) đang hạ cấp vĩnh viễn **12/18 thẻ `.orb`** (phóng dao động `scale(0,60..1,10)`, tỷ lệ `1,83×`) trên `motion-dom`, ép Chromium raster lại 12 lớp `box-shadow: 0 0 80px` mỗi frame và gây cơ chế 1a-i (`orbs_2` `w1 != w2`).
  - **So sánh trực tiếp 3 phương án (vs HEAD `4adc5c1`, bộ biên `.tmp/r30/edge/` + `orbs_2` + `motion-dom` 15 s ấm `w=4`):**
    1. **Phương án (a) — Miễn hạ cấp `maxScaleRatio` theo nội dung mượt (`smooth`, ĐƯỢC CHỌN):** chỉ kiểm tra lười (`isSmoothPaintedElement`, cache trên `rec.smooth`) khi `curScale > rec.scale * 1,25` (vẫn hạ cấp tuyệt đối nếu `curScale > 1,25` hoặc có 3D `perspective`/`rotateX/Y/3d`). Phần tử chỉ được coi là mượt khi thỏa **đồng thời**: không phải thẻ thay thế/vector (`IMG`/`SVG`/`CANVAS`/`VIDEO`/`PICTURE`/`IFRAME`/form), không có phần tử con, không có chữ (`textContent.trim() === ''`), không có pseudo-box `::before`/`::after`, không có viền/outline/`border-image`, không có `background-image: url(...)`, và có ít nhất một thuộc tính sơn mượt (`gradient(`, `box-shadow`, hoặc `filter: blur(`). Tắt bằng `SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0`.
       - `edge1..edge4`: **100% trùng byte với HEAD** (`edge1` `59,62 dB` / min `44,02 dB` tại `f21`; `edge2` `inf dB`; `edge3` `50,15 dB` / `47,32 dB`; `edge4` `57,32 dB` / `48,58 dB`).
       - `orbs_2` (4 s): **`w1 == w1 == w2` `EXACT` (`7af30811c45673a1`)** (trên HEAD bị lệch `a90ba0ff != e772ca6f`).
       - `motion-dom`: giữ nguyên **252/252** phần tử được promote (18/18 `.orb` thay vì 6/18); `w=1` HEAD vs NEW đạt **`53,78 dB`, min `50,60 dB`** (crop 4× chữ hero `f60`: `maxDiff=6`, orb xấu nhất `f599`: `maxDiff=11`, lưu tại `.tmp/r36/quality/`).
    2. **Phương án (b) — Hạ cấp 1 frame rồi promote lại (`repromote`):** **BỊ LOẠI** — làm `edge1-scale-text` tụt mạnh **`59,62 → 50,37 dB` (−9,25 dB)** và min **`44,02 → 38,21 dB` (−5,81 dB tại `f64`)** vì chữ vẫn bị phóng tới 1,25× giữa các bước re-promote; trên `motion-dom` cũng chậm hơn phương án (a) (`3.037 ms` vs `2.901 ms`).
    3. **Phương án (c) — Kết hợp (a)+(b) (`both`):** **BỊ LOẠI** — kế thừa đúng lỗi mờ chữ `50,37 / 38,21 dB` trên `edge1-scale-text` mà không promote thêm phần tử nào so với (a) trên `motion-dom` (cả hai đều `252/252`).
  - **Đo xen kẽ A/B/B/A ấm (`createRenderer`, `w=4`, 1080p60, 2 nhịp × (1 warmup + 3 đo) = 6 lượt/phía, so với worktree HEAD `4adc5c1`, `nvidia-smi` mỗi khối):**
    - `motion-dom` (15 s): khối 1 (GPU 5–9%, 46–53°C) **3.582 ms `[3.137..4.606]`** (nhánh A1 sạch `3.155 ms`) → **2.782 ms `[2.712..3.036]` (−22,33% tổng / −11,82% so với A1 sạch)**; đo lại riêng khối 2 (GPU 5–21%, 50–55°C) **3.198 ms `[3.165..3.607]` → 2.903 ms `[2.808..2.994]` (−9,22%, dải tách rời hoàn toàn)**.
    - `effects` (15 s, GPU 8–15%): **3.694 ms `[3.617..3.875]` → 3.535 ms `[3.481..3.696]` (−4,30%)**.
    - `dom-motion` (15 s, GPU 5–13%): **1.089 ms `[1.081..1.101]` → 1.083 ms `[1.080..1.094]` (−0,55%)**, `EXACT == HEAD` (`0e5259a4f7bc1c26`).
    - `webgl` (15 s, GPU 4–13%): **1.624 ms `[1.615..1.671]` → 1.615 ms `[1.603..1.657]` (−0,55%)**, `EXACT == HEAD` (`79cbc091669347fd`).
    - `canvas-reel` (15 s, GPU 6–13%): **4.733 ms `[4.603..4.997]` → 4.703 ms `[4.423..5.059]` (−0,63%)**, `EXACT == HEAD` (`31c9ad60ca3b5b17`).
    - `g-canvas-particles` (6 s, GPU 5–6%): **536 ms `[530..548]` → 535 ms `[528..560]` (−0,19%)**, `EXACT == HEAD` (`ff859ebba258cc03`).
    - `a-gsap` (6 s, GPU 4–6%): **482 ms `[475..484]` → 481 ms `[471..493]` (−0,21%)**, `EXACT == HEAD` (`967131ae556d1640`).
  - **Trùng byte & dung lượng vs HEAD (`w=4`):** 7/7 trang không chạm luật mới (`dom-motion`, `webgl`, `canvas-reel`, `g-canvas-particles`, `a-gsap`, `c-threejs`, `f-anime`) đều **`EXACT` (+0,0000%)**; `effects` **−0,0009%** (`56.154.833 → 56.154.314 B`); `motion-dom` **+0,0229%** (`72.456.481 → 72.473.066 B`, nằm rất sâu trong trần `+1,5%`).
- **Phần B — Thí nghiệm tính tất định DOM nặng (B1 đồng bộ `useSharedTexture` & B2 `resetCompositorForNextSegment` — KHÔNG đưa lên mặc định vì không đạt cổng `<= +5%`):**
  - **B1 (tái tạo tính tất định `offscreen: true` trên đường `useSharedTexture: true` bằng xả rẻ):** toàn bộ 7 cơ chế thử nghiệm trên `.tmp/r35/m_s2_chart_noop.html` và `bench/pages/effects.html` đều **THẤT BẠI**:
    - Đọc `1×1` phía trang WebGL `gl.readPixels` + `gl.finish()` (`2/6` trên `m_s2_chart_noop`) và Canvas 2D `getImageData(1×1)` (`2/6`): không chạm `GrDirectContext` của Viz.
    - `wc.capturePage({x:0,y:0,width:1,height:1})` một lần sau warmup (`2/6` trên `effects`), full-frame một lần sau warmup (`2/6`), trước mỗi frame (`2/6`, `+28%`), sau mỗi frame (`2/10`, `+24%` / `+7,4 ms/frame`): `capturePage` tạo yêu cầu `CopyOutput::RGBA` tách biệt *sau* khi `CopyOutput::RGBA_TEXTURE` đã chạy bất đồng bộ.
    - Trì hoãn `tex.release()` (`delayRel1`/`delayRel2`: `2/6`; giữ không thả gây cạn pool 8 texture của Electron tại `f=7`).
    - Phía D3D11 native (`.tmp/r36/probe_d3d11_sync.cpp`): kiểm tra `D3D11_TEXTURE2D_DESC` xác nhận shared texture của Chromium có `MiscFlags = 0x0802` (`SHARED | SHARED_NTHANDLE`, **không có `D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX`**; `QueryInterface(IDXGIKeyedMutex)` trả `E_NOINTERFACE` `0x80004002`). Chèn `ID3D11DeviceContext::Flush()` + `D3D11_QUERY_EVENT` trước và sau `CopyResource` (kể cả trên các frame warmup) vẫn ra `f0_uniq=2/8`, `all_uniq=3/8` trên `effects`.
    - Kết luận B1: không tồn tại lệnh đồng bộ rẻ phía consumer hay `capturePage(1×1)` tái tạo được `GrGpu::transferPixelsFrom` (`offscreen: true`, tốn `+18..145%`); giữ nguyên ranh giới Chromium 156 đã ghi nhận ở vòng 35.
  - **B2 (cơ chế 1c trong `resetCompositorForNextSegment`):** phát hiện chính `body.style.display='none' -> ''` (cũng như `html.style.display='none'`, `detachBody`, `stripStyleAndBody`) gây trôi lũy tiến `4/4` trên `o18_orbs18_base` (`[5e385156, 352a30e6, 041d455c, 6f51f941]`). Thay bằng CDP `Emulation.setPageScaleFactor(2 -> 1)` (`3–9 ms`) hoặc `setContentSize(W, H-1 -> H+1)` (`10–11 ms`) làm `o18_orbs18_base` đạt **`1/4` `EXACT`** (`[f8270183 ×4]`), `dom-motion` `1/4` `EXACT`, và ổn định lượt 1–3 trên `q1_md_wc` (`[265c8c0a, 30dff849 ×3]`), nhưng `effects` vẫn còn `3/4` do cơ chế 1a-ii chưa giải được trong ngưỡng `<= +5%`. Do không qua cổng B (`effects` + `motion-dom` lạnh `w1==w1` & `w4==w4` ở `<= +5%`), không đẩy thay đổi Phần B lên nhánh mặc định.
- **Kiểm tra tự động:** **98/98 PASS** (`unit` + `virtual-time` + `render`, gồm 2 test mới: unit test bảo vệ nội dung mượt + cờ thoát `SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0`, và test tích hợp 2 orb dao động `scale(0,6..1,1)` `w=1 == w=2` đã chứng minh FAIL trên HEAD `4adc5c1`: `a90ba0ff4f2f2c30 != e772ca6feb7c3191` và PASS trên bản mới), `scripts/ai-corpus.mjs` **9/9 PASS**, `npm pack --dry-run` sạch (46 file), 0 tiến trình `electron.exe` tồn dư.
- **Kiểm lại của orchestrator sau vòng 36:** A/B xen kẽ `bench --warm 2` trên `motion-dom` 15 s (2 khối A/B/B/A, GPU nền ~30% do trình duyệt): bật guard `2,89–3,09 s`, tắt (`SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0`) `3,31–3,62 s`, tức khoảng **−12%**, hai khoảng không chồng nhau. Đã xem ảnh phóng to 4× (chữ hero `f60`, thẻ `f599`): không phân biệt được bằng mắt. Bộ test pass 98/98, không còn Electron sót lại.

### Vòng 37 — Cắt đuôi fast-forward virtual-time trên trang AI đa worker (`c-threejs` −29,1%, `e-pixi` −23,2%, `g-canvas-particles` −14,5%, trùng byte 100% với HEAD)

- **Profile `CrRendererMain` trong fast-forward 240 frame (`.tmp/r37/profile-ff-out.txt`, `.tmp/r37/ff-parts-out.txt`):**
  - `g-canvas-particles` (41,2 ms ấm): `set fillStyle` chiếm **37,0 ms (71%)** do phân tích màu CSS cho `300 × 240 = 72.000` hạt; hoãn `fillStyle`/`strokeStyle` cắt xuống **11,5 ms (−72%)**, thêm bỏ qua lệnh dựng path (`beginPath`/`arc`/...) cắt xuống **4,9 ms (−88%)**.
  - `c-threejs` (73,2 ms ấm): JS cảnh Three.js (`renderBufferDirect`, `setProgram`, `multiplyMatrices`, `updateMatrixWorld`) chiếm đa số; kể cả thử nghiệm không an toàn bỏ qua toàn bộ `gl.uniform*` cũng chỉ chạm trần **56,1 ms (−17,1 ms)**.
  - `e-pixi` (60,3 ms ấm): biên dịch shader lần đầu (`getProgramParameter` **22,0 ms**) + `packAttributes` (**16,0 ms**) + `bufferSubData` (**12,5 ms**); kể cả bỏ qua không an toàn `bufferSubData` cũng chỉ chạm trần **42,2 ms (−18,1 ms)**.
  - `240 × offsetHeight` và `240 × document.getAnimations()` mỗi loại chỉ tốn **0,1 ms** (giữ nguyên để bảo toàn ngữ nghĩa).
- **Bước 1 — Các cơ chế đã đưa vào nhánh mặc định (trùng byte 100% với HEAD `a430f31`, giữ nguyên ranh giới GOP):**
  1. **Tăng tốc fast-forward & an toàn VT (`electron/virtual-time.cjs`, `electron/worker.cjs`, `electron/preload.cjs`, cờ thoát `SEEK2MP4_VT_FAST_FF=0`):**
     - Chạy bước đồng bộ `stepSingleFrameSync` trong vòng lặp `seekToAsync` khi `!messageChannelUsed && !hasDueTimer`.
     - Hoãn gán `CanvasRenderingContext2D.prototype.fillStyle`/`strokeStyle` trong fast-forward (chỉ nhận chuỗi màu chắc chắn hợp lệ `#hex`/`rgb`/`rgba`/`hsl`/`hsla` có cache tối đa 2048 mục, `CanvasGradient`, `CanvasPattern`; mọi giá trị không hợp lệ đều xả đệm và uỷ thác về Blink để giữ nguyên hành vi bỏ qua màu lỗi và chuẩn hoá getter; xả khi đọc getter, `save()`, vẽ thật, `markNoOpUnsafe()`, kết thúc FF hoặc `disarm()`; xoá khi `restore()`/`reset()`).
     - Bỏ qua các lệnh dựng path (`beginPath`, `arc`, `moveTo`, `lineTo`, ...) ở `f < targetFrame - 1` trên canvas đã xoá toàn khung, tự tắt khi gặp `clip`/`isPointInPath`/`isPointInStroke`.
     - Ghim `Animation.prototype.startTime` theo `virtualNow` trong chế độ VT: sửa lỗi ẩn trên `b-react-framer` khi worker rảnh chờ > 1 s làm Framer Motion unpause WAAPI theo `document.timeline.currentTime` thực và làm hộp spring nhảy tức thời tại `f=60`.
     - `lockstepFirstFrame` trên segment VT trong `createRunAheadController`: giữ `effectiveInFlight = 1` cho đến khi frame 1 (`id=1`) được ack rồi mới mở full `maxInFlight = 3`, chặn triệt để rewind khởi đoạn không thể khôi phục.
     - Gộp `window.ready` + `__seek2mp4InstallAdapter` + `document.fonts.ready` + `__mk`/`__mk2` + `__seek2mp4SyncNativeVideoRect` thành 1 lượt `executeJavaScript` song song `wc.insertCSS`, đổi polling cài adapter từ `50 ms` sang backoff `2, 4, 8, 16, 32, 50 ms`, và bỏ `cleanupAdapter` dư thừa khi reload trang VT.
  2. **Lập lịch nhận biết virtual-time (`src/pool.ts`, cờ thoát `SEEK2MP4_VT_SCHED=0`):**
     - `orderPendingSegments`: phát segment có `startFrame` lớn nhất trước (`[s2, s1, s0]`) trên tác vụ VT 1 đợt không streaming (`segments.length <= workerCount`), giữ thứ tự tăng dần trên mọi trường hợp khác.
     - `planVtSlotAssignments` + reload chọn lọc không chặn (`startSelectiveNavigate`): trên render ấm lặp lại cùng trang VT (kiểm tra `mtimeMs` với `file://` và khớp `stepFps`), nối tiếp trực tiếp worker vừa xong segment `k` (`vtLastFrame === seg.startStep - 1`) sang segment `k+1` với **0 ms reload và 0 frame fast-forward**, đồng thời giữ cân bằng đa đợt qua bất biến `unassignedEarlier <= otherSlots * ceil(N / W)`. Ở `w=4` (3 segment): cả 3 segment `s0/s1/s2` bắt đầu tại `t = 0 ms` (`ovh` giảm từ `100–126 ms` xuống `11–21 ms`), chỉ duy nhất worker thứ 4 đã ở cuối video reload ngầm để sẵn sàng cho lượt sau; ở `w=2` (3 segment): 1 worker nối tiếp `s2` tại `t = 0` (`0` FF), worker kia reload rồi chạy `s0 → s1` (`0` FF toàn bộ video). Đảm bảo `await pendingNavPromise` trước khi `runJob` kết thúc.
- **Đo xen kẽ A/B/B/A ấm (1 warmup + 3 đo × 2 = 6 lượt/phía, 1080p60, so với worktree HEAD `a430f31`, `nvidia-smi` mỗi khối <= 20%):**
  - **AI-VT `w=4` (mặc định, GPU 5%, `.tmp/r37/final-abba-clean.log` + kiểm lại sau bỏ `skipFirstVtReset` GPU 6% `.tmp/r37/final-p123-post-edit.log`):**
    - `c-threejs` (6 s): **698 → 495 ms (−29,08%)**; kiểm lại sau bản cuối: **730 → 525 ms (−28,08%)**, `ovh` `s0/s1/s2` = `14/19/15 ms`.
    - `e-pixi` (6 s): **825 → 634 ms (−23,15%)**; kiểm lại sau bản cuối: **804 → 755 ms (−6,09%)**, `ovh` `s0/s1/s2` = `24/16/16 ms`.
    - `g-canvas-particles` (6 s): **560 → 479 ms (−14,46%)**; kiểm lại sau bản cuối: **549 → 482 ms (−12,20%)**, `ovh` `s0/s1/s2` = `11/12/12 ms`.
    - `a-gsap` (6 s): **487 → 433 ms (−11,09%)**; kiểm lại sau bản cuối: **494 → 437 ms (−11,54%)**.
    - `f-anime` (6 s): **495 → 478 ms (−3,43%)**; `b-react-framer` (6 s): **532 → 446 ms (−16,17%)**; `i-slides-timers` (6 s): **472 → 429 ms (−9,11%)**.
  - **AI-VT `w=2` (GPU 16%, `.tmp/r37/final-abba-rest.log`):**
    - `c-threejs`: **666 → 623 ms (−6,46%)**; `e-pixi`: **791 → 755 ms (−4,55%)**; `g-canvas-particles`: **560 → 542 ms (−3,21%)**; `a-gsap`: **520 → 520 ms (0,00%)**; `f-anime`: **518 → 528 ms (+1,93%)**; `b-react-framer`: **852 → 852 ms (0,00%)**; `i-slides-timers`: **531 → 538 ms (+1,32%)**.
  - **Trang non-VT (`window.seek`, `.tmp/r37/final-abba-rest.log`):**
    - `w=4` (GPU 7%): `dom-motion` (10 s) **775 → 767 ms (−1,03%)**; `webgl` (10 s) **1.249 → 1.256 ms (+0,56%)**; `canvas-reel` (15 s) **4.657 → 4.433 ms (−4,81%)**; `motion-dom` (15 s) **2.775 → 2.779 ms (+0,14%)**.
    - `w=2` (GPU 5–6%): `dom-motion` **781 → 777 ms (−0,51%)**; `webgl` **1.148 → 1.139 ms (−0,78%)**; `canvas-reel` **5.918 → 5.962 ms (+0,74%)**; `motion-dom` (đo sạch GPU 5%) **3.985 → 4.008 ms (+0,58%)**.
- **Trùng byte & tính tất định (`.tmp/r37/final-det.log`):**
  - Lạnh `w1 == w2 == w4` (2 lượt/mức) & so với HEAD `a430f31`: **6/6 `EXACT`** trên cả 6 trang AI tất định (`a-gsap` `967131ae556d1640`, `b-react-framer` `cdcc2a0d36455bad`, `c-threejs` `e90ad7f54f965f84`, `f-anime` `07a6c11f07d03c63`, `g-canvas-particles` `ff859ebba258cc03`, `i-slides-timers` `782fe344426b9cf7`); `h-css-toggle` `EXACT` (`20158d1d718d076f`, `w1v2=inf dB`, `w1v4=inf dB`); `e-pixi` `w1v2=inf dB`, `w1v4=inf dB` (`101,57 dB` vs HEAD); `d-lottie` `72,19 dB` (dao động SVG sẵn có).
  - Ấm nối tiếp 4 lượt liên tiếp ở cả `w=4` và `w=2`: **100% `EXACT==HEAD`** trên cả 7 trang (`a-gsap`, `b-react-framer`, `c-threejs`, `f-anime`, `g-canvas-particles`, `h-css-toggle`, `i-slides-timers`).
  - Non-VT vs HEAD (`w=1` & `w=4`): `dom-motion` `7bac5c0275fd19d1` (`EXACT`), `webgl` `5b66be1dbdb1c6ec` (`EXACT`), `canvas-reel` `93e0eaf498ff5a82` (`EXACT`).
- **Bước 2 — Thử nghiệm chia segment dồn đầu `(a)` (BỊ LOẠI, không đưa vào code):**
  - Chứng minh vật lý trên HEAD `a430f31` (`w=1`, `.tmp/r37/psnr-proof.mjs`): chỉ dịch 1 frame GOP (`120` → `121`) ở NVENC mặc định `QP 11 P2` đã cho PSNR `55,23–56,97 dB` (trong khi `x264 --crf 0` lossless đạt `inf dB` trên `c-threejs`/`g-canvas-particles` và `110,26 dB` trên `e-pixi`).
  - Thử nghiệm chia dồn đầu `w_i = 0,75 + 0,55·(1 - i/(N-1))^1,5` (`[156,114,90]` ở 6 s, `[150..86]` ở 15 s, `[160..92]` ở 30 s, `.tmp/r37/bench-step2.log`) trên nền Bước 1:
    - `6 s w=2`: `c-threejs` **−2,9%** (không đạt `>= 5%`), `e-pixi` **−4,9%** (không đạt `>= 5%`), `g-canvas-particles` −6,6%.
    - `6 s w=4`: `e-pixi` chậm đi **+5,4%** (`727 → 766 ms`, vi phạm `<= +2%`).
    - `15 s`: đi ngang (`w=2`: −0,8% / +1,6% / −2,3%; `w=4`: 0,0% / 0,0% / −0,2%).
    - `30 s w=4`: `c-threejs` chậm đi **+4,7%** (`2.860 → 2.993 ms`), `e-pixi` chậm nặng **+19,0%** (`3.285 → 3.909 ms`) do tổng tiền tố fast-forward của đợt 1 tăng +27%.
  - Ngoài ra cũng bác bỏ: 4 segment đều `1,5 s` ở `w=4` (`c-threejs +4,0%`, `e-pixi +5,7%`, `g-canvas-particles +4,6%`, dung lượng DOM phình `a-gsap +6,69%`, `b-react-framer +16,89%`, `i-slides-timers +31,91%`), hạ `paintRate` ở `w=2`, cướp việc hợp tác VT (`outMode=4` chậm `a-gsap +19,8%`, `i-slides-timers +19,3%`), và bỏ qua `resetCompositorForNextSegment` trên `firstSegment` (gây flake rewind `step 140→138` trên `e-pixi` lạnh `w=4` trong khi chỉ tiết kiệm `0–3 ms` khi đã có nối tiếp ấm).
- **Kiểm lại của orchestrator sau vòng 37:** A/B xen kẽ `bench --warm 3`, 4 worker, 6 s (GPU nền ~34% do trình duyệt), bật so với tắt (`SEEK2MP4_VT_FAST_FF=0 SEEK2MP4_VT_SCHED=0`): `c-threejs` `0,54–0,63` so với `0,70–0,72 s`, `e-pixi` `0,60–0,68` so với `0,72–0,75 s`, `g-canvas-particles` `0,47–0,48` so với `0,58–0,60 s`. Bộ test pass 106/106, không còn Electron sót lại. Đã xác nhận pool cố định kích thước theo renderer và so URL đầy đủ, nên chế độ worker ấm chạy tiếp segment k+1 không bị dùng nhầm khi đổi kích thước hay query.

### Vòng 38 — Cắt chi phí khởi động/tắt cố định trên render CLI một lần (`dom-motion` 3 s `1.621 → 850 ms` −47,6%, `a-gsap` 3 s `1.619 → 863 ms` −46,7%, `motion-dom` 3 s −41,1%, trùng byte 100% với HEAD)

- **Phân rã chi phí lạnh trên HEAD (`31c4293`, RTX 3060 Laptop, `node dist/cli.js` 1080p60):**
  - Với clip AI 6 s lạnh (`1.950–2.127 ms`), chỉ **480–550 ms (23–26%)** là vẽ/mã hoá frame thật; **74–77%** (và **81–83%** ở clip 3 s) là chi phí cố định từ 5 nút thắt cụ thể:
    1. **Lỗi không huỷ `setTimeout(400)` trong `src/pool.ts` `close()`:** `Promise.race([allProcsClose, setTimeout(400)])` không gọi `clearTimeout` hay `.unref()`, giữ tiến trình Node sống thừa `+108–139 ms` sau khi `render()` xong.
    2. **Gọi lặp `getGpuCapabilities()` ở Node cha (`src/setup.ts` + `src/index.ts`):** `checkSetup()` + `resolveRuntimeConfig()` nạp `seek2mp4_gpu.node`, tạo `D3D11CreateDevice`, nạp `nvEncodeAPI64.dll` + `nvofapi64.dll` + `nvml.dll` tốn **~232 ms** mỗi lần chạy CLI.
    3. **Khởi tạo thừa tiến trình Electron ở clip ngắn (`src/index.ts`):** mỗi worker thêm tốn ~150–200 ms tuần tự hoá khoá driver NVIDIA D3D11/NVENC (`addon.init()` tăng `230 → 328 → 348 → 435 ms`).
    4. **Chờ tắt OS của Electron sau khi `out.mp4` đã ghi xong (`src/pool.ts` / `src/cli.ts`):** `finishShutdown()` chặn thêm **217–399 ms** dù `finalizeDirectMp4()` đã đóng file MP4 hoàn chỉnh.
    5. **`addon.init()` đồng bộ khoá main thread Electron khi `loadURL` (`electron/worker.cjs` + `native/seek2mp4_gpu.cpp`):** tạo tới 2 device D3D11 (`probeDev` dư + `e->dev`) và chặn IPC Browser trong `250–660 ms`, chỉ chồng lấp được `4–27 ms` với `loadURL`.
- **Các thay đổi đã đưa vào nhánh mặc định (trùng byte 100% với HEAD `31c4293` ở cùng số worker và `w1 == w2 == w4` trên toàn bộ trang tất định):**
  1. **Huỷ + `.unref()` bộ đếm 400 ms trong `pool.close()` (`src/pool.ts`).**
  2. **Lưu đệm `gpuCaps` kèm dấu vân tay phần cứng/driver (`gpuKey`) trong trạng thái `setup` (`src/setup.ts`, `src/index.ts`, `native/seek2mp4_gpu.cpp`, cờ thoát `SEEK2MP4_GPU_CAPS_CACHE=0`):**
     - `getGpuFingerprint()` đọc nhanh (~15 ms lạnh so với ~268 ms của `getGpuCapabilities()`, không tạo D3D11 device hay nạp NVENC/NVOF/NVML) gồm PCI device ID các adapter DXGI phần cứng đang hoạt động, `DriverVersion` + `MatchingDeviceId` trong Registry lớp hiển thị, và kích thước/mtime `nvEncodeAPI64.dll` + `nvofapi64.dll`.
     - `checkSetup()` và `resolveRuntimeConfig()` tái sử dụng `gpuCaps` đã lưu khi khớp phiên bản `seek2mp4`/Electron/`gpuKey`, ghi nhớ live probe trong tiến trình (vẫn áp dụng động `SEEK2MP4_NVENC_ENGINES`), và tự động rơi về live probe + thử lại 1 lần nếu worker báo `GPU_MISMATCH` (không làm lỗi render).
  3. **Giới hạn worker mặc định theo độ dài cho `render()` một lần khi bỏ qua `--workers` (`src/index.ts`, cờ thoát `SEEK2MP4_DURATION_WORKER_CAP=0`):**
     - `<= 4 s → 1`, `<= 8 s → 2`, `> 8 s → mặc định phần cứng`; không áp dụng cho `createRenderer()` / `--daemon` hay khi đặt `SEEK2MP4_NVENC_ENGINES`. Giữ nguyên `segmentSeconds = 2` nên bố cục segment và byte đầu ra không đổi.
  4. **Thoát CLI không chặn sau khi MP4 ghi và đóng xong (`src/cli.ts`, `src/index.ts`, `src/pool.ts`, `src/cache.ts`, `electron/worker.cjs`, `electron/detach-cleanup.cjs`, cờ thoát `SEEK2MP4_DETACH_EXIT=0`):**
     - Chuyển quyền sở hữu khoá cache-set sang PID của worker Electron (`transferToPid`), tăng `MAX_CACHE_SETS` lên 16.
     - Sau khi `finalizeDirectMp4()` / `muxOutput()` thành công, CLI gọi `detachShutdown(tmpDir)` gửi `{ type: 'shutdown', detachCleanup: true, tmpDir }` rồi unref toàn bộ socket/pipe/process và thoát ngay; mỗi worker khởi chạy tiến trình dọn dẹp tách rời nhỏ (`detach-cleanup.cjs` trên `node.exe`) chờ đúng PID Electron tắt hẳn để xoá `userDataDir`, `cfg-*.json`, `rmdirSync(tmpDir)` và nhả khoá cache-set. API lập trình (`render()`, `createRenderer()`, daemon) vẫn chờ tắt đầy đủ mặc định; mọi render lỗi đều dọn đồng bộ. Không dùng `SIGKILL`.
  5. **`addon.initAsync()` bằng `napi_create_async_work` & bỏ `probeDev` dư (`native/seek2mp4_gpu.cpp`, `electron/native-acc.cjs`, `electron/worker.cjs`, cờ thoát `SEEK2MP4_ASYNC_INIT=0`):**
     - Bỏ `probeDev`/`probeCtx` khỏi khởi tạo `Engine` (đọc thông tin adapter trực tiếp từ `e->dev` dưới `SharedGpu::initMtx`), chạy D3D11/HLSL/NVOF/NVENC init trên worker thread libuv để chồng lấp hoàn toàn với `loadURL`.
  6. **Khuyến nghị gọi binary đã cài thay vì `npx` (`docs/options.md`, `skills/seek2mp4/SKILL.md`, `README.md`, `docs/installation.md`):** `npx --no-install` tốn thêm **+524 đến +619 ms** (~0,6 s) trước khi `cli.js` bắt đầu chạy.
- **Đo lạnh xen kẽ A/B/B/A (5 lượt/phía, mẫu `ABBAABBAAB`, tiến trình mới mỗi lượt, 1080p60 mặc định) so với worktree tạm tại HEAD `31c4293`:**
  - Khối AI/nhẹ (`nvidia-smi` tải nền 3%):

| Trang | Độ dài | HEAD med [min..max] (w) | NEW med [min..max] (w) | Chênh ms | Chênh % | Hash |
| --- | ---: | --- | --- | ---: | ---: | --- |
| `a-gsap` | 3 s | 1.619 [1.610..1.675] (w2) | **863** [859..873] (w1) | −756 | **−46,7%** | `EXACT` (`e0b9dd93d905b7d3`) |
| `a-gsap` | 6 s | 1.943 [1.887..2.052] (w3) | **1.147** [1.114..1.162] (w2) | −796 | **−41,0%** | `EXACT` (`967131ae556d1640`) |
| `a-gsap` | 15 s | 2.818 [2.729..2.876] (w4) | **1.980** [1.962..2.022] (w4) | −838 | **−29,7%** | `EXACT` (`f47445a45699d395`) |
| `c-threejs` | 3 s | 1.754 [1.685..1.788] (w2) | **995** [899..1.067] (w1) | −759 | **−43,3%** | `EXACT` (`9396159b41108d71`) |
| `c-threejs` | 6 s | 2.188 [2.169..2.219] (w3) | **1.346** [1.277..1.373] (w2) | −842 | **−38,5%** | `EXACT` (`e90ad7f54f965f84`) |
| `c-threejs` | 15 s | 3.285 [3.223..3.389] (w4) | **2.462** [2.365..2.521] (w4) | −823 | **−25,1%** | `EXACT` (`a2364a94a5a5c3a8`) |
| `g-canvas-particles` | 3 s | 1.600 [1.575..1.680] (w2) | **872** [853..911] (w1) | −728 | **−45,5%** | `EXACT` (`a27010817a43c6e8`) |
| `g-canvas-particles` | 6 s | 2.054 [1.901..2.124] (w3) | **1.195** [1.138..1.232] (w2) | −859 | **−41,8%** | `EXACT` (`ff859ebba258cc03`) |
| `g-canvas-particles` | 15 s | 2.918 [2.837..3.015] (w4) | **2.175** [2.126..2.235] (w4) | −743 | **−25,5%** | `EXACT` (`b2c545b2798b41d8`) |
| `dom-motion` | 3 s | 1.621 [1.599..1.699] (w2) | **850** [820..878] (w1) | −771 | **−47,6%** | `EXACT` (`f95bd13abcd5b367`) |
| `dom-motion` | 6 s | 1.918 [1.904..1.944] (w3) | **1.147** [1.102..1.204] (w2) | −771 | **−40,2%** | `EXACT` (`7bac5c0275fd19d1`) |
| `dom-motion` | 15 s | 2.751 [2.681..2.784] (w4) | **2.019** [1.985..2.026] (w4) | −732 | **−26,6%** | `EXACT` (`0e5259a4f7bc1c26`) |

  - Khối trang nặng (`nvidia-smi` tải nền 16%): **9/9 ô đều nhanh hơn, không ô nào chậm > 2%**:
    - `canvas-reel`: 3 s `2.002 → 1.605 ms` (**−19,8%**, `EXACT`), 6 s `2.454 → 2.031 ms` (**−17,2%**, `EXACT`), 15 s `7.145 → 6.195 ms` (**−13,3%**, `EXACT`).
    - `motion-dom`: 3 s `2.594 → 1.527 ms` (**−41,1%**), 6 s `3.780 → 2.899 ms` (**−23,3%**), 15 s `5.608 → 4.225 ms` (**−24,7%**).
    - `effects`: 3 s `9.326 → 8.788 ms` (**−5,8%**), 6 s `10.059 → 9.546 ms` (**−5,1%**), 15 s `12.443 → 11.063 ms` (**−11,1%**).
  - Ấm (`bench --warm 3`, tải nền 0%): không đổi trong nhiễu (`dom-motion` `0,44` vs `0,44 s`, `canvas-reel` `4,29–4,32` vs `4,41–4,61 s`, `motion-dom` `2,53–2,70` vs `2,64 s`, `c-threejs` `0,48–0,49` vs `0,47–0,49 s`), đồng thời khởi động renderer ấm nhanh hơn 60–170 ms.
  - Khớp byte 100% với HEAD và `w1 == w2 == w4` trên đủ 10 trang tất định (`dom-motion`, `webgl`, `canvas-reel`, `a-gsap`, `b-react-framer`, `c-threejs`, `e-pixi`, `f-anime`, `g-canvas-particles`, `i-slides-timers`); `ai-corpus` đạt 9/9 PASS; 10 render CLI liên tiếp không trễ cho 0 va chạm khoá, 0 rò thư mục tạm, 0 tiến trình `electron.exe` sau 2 s.
- **Kiểm lại của orchestrator sau vòng 38:** CLI lạnh `a-gsap` 6 s 1080p60, xen kẽ A/B/B/A ×2 (GPU nền ~10%): mặc định `1129–1240 ms`, tắt cả 4 thay đổi (`SEEK2MP4_GPU_CAPS_CACHE=0 SEEK2MP4_DURATION_WORKER_CAP=0 SEEK2MP4_DETACH_EXIT=0 SEEK2MP4_ASYNC_INIT=0`) `1891–1946 ms`, tức khoảng **−40%**; cả 8 file cùng hash `967131ae…`. Chạy 10 render CLI liên tiếp không nghỉ: không lỗi, sau 2 s không còn Electron, số thư mục tạm không tăng. Bộ test pass 111/111. Skill được bổ sung: cài `seek2mp4` toàn cục là thay đổi máy, agent phải hỏi người dùng trước.

### Vòng 39 — Loại bỏ đói idle-task của `toBlob` / `convertToBlob` / `requestIdleCallback` (`effects` lạnh 15 s `11,09 → 4,61 s` −58,4%, 3 s `3,02–8,99 → 2,14 s`, hết hai đỉnh `max/min = 1,05–1,10`)

- **Chẩn đoán nguyên nhân gốc trên HEAD (`056a594`, RTX 3060 Laptop, `node dist/cli.js` 1080p60):**
  - Hai đỉnh thời gian lạnh trên `bench/pages/effects.html` (**3,0–3,2 s** so với **8,8–9,0 s** ở 3 s `w=1`, chênh đúng **+5,70 s ± 10 ms**; **5,31 s** so với **11,0–11,4 s** ở 15 s `w=4`) nằm **toàn bộ bên trong `HTMLCanvasElement.prototype.toBlob()`** (`bench/pages/effects.html:105`, gọi 2 lần trong `window.ready`), do sự kết hợp giữa cờ `--run-all-compositor-stages-before-draw` (`electron/worker.cjs:32`) và `wc.setFrameRate(720)` (`electron/paint-rate.cjs:8`).
  - **Cơ chế hẹn giờ của Blink `CanvasAsyncBlobCreator`:**
    1. Dưới `--run-all-compositor-stages-before-draw`, luồng chính Blink không bao giờ vào chu kỳ rảnh dài 50 ms sau lần vẽ `loadURL` đầu tiên (`requestIdleCallback` chỉ nhận `timeRemaining = 0,90–1,30 ms` sau tick commit, không bao giờ `50,00 ms`).
    2. `CanvasAsyncBlobCreator` mã hoá hàng PNG qua `PostIdleTask` với hai bộ hẹn giờ dự phòng cứng: **`kIdleTaskStartTimeoutDelayMs = 1.000 ms`** (bắn nếu chưa từng bắt đầu encode trong idle) và **`kIdleTaskCompleteTimeoutDelayMs = 6.700 ms`** (bắn nếu đã bắt đầu nhưng chưa chạy xong).
    3. Ở **720 Hz** (chu kỳ `1,389 ms`), `timeRemaining` sau commit rơi đúng ngưỡng cắt ~1 ms của Blink:
       - **Nhánh "nhanh" (~3,0 s):** 0 lần `rIC` kịp bắn trước `+1.000 ms` → `toBlob` rơi vào hạn bắt đầu **1.000 ms** (`toBlob1 = 1.061–1.080 ms`, vẫn lãng phí ~1 s vô ích).
       - **Nhánh chậm (~8,8–9,0 s):** 1 lát idle siêu ngắn `1,10–1,30 ms` kịp bắn ở `+377–387 ms` → `toBlob` chuyển sang `kIdleTaskStarted`, mất lối thoát 1.000 ms, rồi đói đến tận **6.700 ms** (`toBlob1 = 6.766–6.780 ms`, chênh đúng **+5.700 ms**). Ở 15 s `w=4`, chỉ cần 1 trong 4 worker dính nhánh chậm là cả job chạm ~11,1 s (7/8 lượt).
    4. Ở **60 / 120 / 240 Hz**, khoảng trống sau commit luôn `> 1 ms` nên 18/18 lượt đều mở `kIdleTaskStarted` rồi kẹt ở 6.700 ms.
  - Các trang nặng khác (`motion-dom`, `canvas-reel`, `webgl`, `c-threejs`, `e-pixi`) không gọi `toBlob()` nên không bị hai đỉnh, nhưng mọi trang người dùng gọi `toBlob`, `OffscreenCanvas.convertToBlob`, hoặc `requestIdleCallback` trong `window.ready` đều dính lỗi đói idle này.
- **Thay đổi đã đưa vào nhánh mặc định (Phương án 1 — `electron/idle-fast-path.cjs`, `electron/preload.cjs`, `electron/worker.cjs`, `electron/paint-rate.cjs`; giữ nguyên `--run-all-compositor-stages-before-draw`):**
  1. **Đường nhanh `HTMLCanvasElement.prototype.toBlob` (`toDataURL -> Blob`, cờ thoát `SEEK2MP4_TOBLOB_FAST=0`):**
     - Mã hoá trực tiếp các định dạng được hỗ trợ (`image/png`, `image/jpeg`, `image/webp`, không phân biệt hoa thường) qua `toDataURL` → `Buffer.from(..., 'base64')` → `Blob`, và giao callback bất đồng bộ theo thứ tự macrotask qua `MessageChannel` (chạy sau microtask, giữ nguyên ngữ nghĩa ném lỗi ra `window.onerror` thay vì `unhandledrejection`, hoạt động cả khi đang ghi hình).
     - **Đảm bảo trùng byte 100% với `toBlob` nguyên bản của Chromium** (đã kiểm chứng trên ma trận 312 tổ hợp PNG/JPEG/WebP × 18 mức `quality` trong Chromium thuần không cờ):
       - Với canvas 2D GPU `alpha: true` khi xuất PNG/WebP, bản sao tạm qua canvas phần mềm (`willReadFrequently: true`, giữ `colorSpace`) đảm bảo cách khử nhân trước alpha (`unpremultiply`) khớp từng byte với `CanvasAsyncBlobCreator` ngay cả trên pixel bán trong suốt.
       - Tự động uỷ quyền lại `origToBlob` (được bơm idle che phủ) cho mọi trường hợp không đảm bảo trùng byte hoặc hành vi đặc thù: kiểu MIME lạ/không hỗ trợ, canvas 2D `{ alpha: false }` xuất PNG (native ghi RGB `colorType 2`, `toDataURL` ghi RGBA `colorType 6`), canvas WebGL/khác, canvas đã gọi `transferControlToOffscreen()`, canvas rỗng `0×0` (`callback(null)`), và canvas bẩn (`SecurityError` đồng bộ không gửi IPC).
  2. **Bơm chu kỳ rảnh theo nhu cầu (`SEEK2MP4_IDLE_PUMP=0`, `IDLE_PUMP_PAINT_RATE = 20 Hz`):**
     - Lắp trước `virtual-time.cjs` để `virtual-time.disarm()` và `awaitReady()` vẫn đi qua lớp bọc mà không bị ghi đè.
     - Chỉ trong pha `prepareSourcePage` (`loadURL` + `window.ready`, **không bao giờ trong pha chụp segment**), khi `pendingIdle` chuyển `0 → 1` (`requestIdleCallback`, `OffscreenCanvas.convertToBlob`, hoặc `toBlob` uỷ quyền), preload gọi đồng bộ `ipcRenderer.sendSync('seek2mp4-idle-pump-start')` để hạ `wc.setFrameRate(min(20, curRate))` ngay trước khi Blink tạo `CanvasAsyncBlobCreator` (loại bỏ triệt để cuộc đua IPC bất đồng bộ ở `w=4`) và chạy vòng `origRAF` nhẹ cho đến khi `pendingIdle` về `0`.
     - **Khắc phục lỗi sót `f0` sau khi trả tốc độ `20 → 720 Hz` (phát hiện khi kiểm lại):** Khi hạ rồi trả ngay `wc.setFrameRate(20 → 720)` giữa `window.ready` và segment 0, `viz::FrameSinkVideoCapturerImpl` / `VideoCaptureOracle` của Chromium đôi lúc vẫn giữ cửa sổ tiết lưu 50 ms (`20 Hz`) sang đầu segment 0, làm rơi cả 3 frame đầu `f0..f2` (`inFlight = 3`) và buộc chờ refresh ~170 ms (10/30 lượt trên `idle-ready` khi `TOBLOB_FAST=0`) hoặc chờ watchdog 1.500 ms gọi `wc.invalidate()` kèm `rewinds = 1` (~3–5% lượt trên `idle-ready` mặc định, `2.341–2.438 ms`). Khắc phục tận gốc bằng cách giữ `20 Hz` một mạch tới cuối `prepareSourcePage` (không nhấp nhả `20→720→20→720` giữa các tác vụ idle kế tiếp), rồi chỉ khi trang thực sự có bật bơm idle mới phục hồi `720 Hz` và xả `VideoCaptureOracle` (`flushCaptureRateAfterIdlePump`: nhấp nháy pixel 1×1 ngoài màn hình `__mk2` theo `native rAF` đến khi thấy 2 sự kiện `paint` liên tiếp cách nhau `< 15 ms`, giới hạn 250 ms, thường xong trong ~5–40 ms).
     - Các trang không dùng 3 API trên trả đúng **0 IPC, 0 ms chi phí phụ** (không chạy xả oracle).
- **Kết quả đo kiểm (RTX 3060 Laptop, CLI tiến trình mới mỗi lượt, xen kẽ ABBA với worktree HEAD `056a594`):**

| Bài đo | HEAD `056a594` trung vị `[min..max]` (`max/min`) | Bản mới trung vị `[min..max]` (`max/min`) | Chênh lệch | Khớp / PSNR |
| --- | --- | --- | --- | --- |
| `effects` lạnh 3 s (n=8/bên, `w=1`) | `3.023 ms [2.974..8.988]` (`3,022×`, mean `4.479 ms`, 2/8 dính nhánh 8,9 s) | **`2.144 ms [2.085..2.197]`** (**`1,054×`**) | **−29,1%** vs nhánh nhanh / **−52,1%** vs mean / **−75,9%** vs nhánh chậm | PSNR `H0-H1 = 54,29 dB`, `H0-N0 = 54,29 dB`, `H1-N1 = inf` |
| `effects` lạnh 15 s (n=8/bên, `w=4`) | `11.092 ms [5.309..11.379]` (`2,143×`, 7/8 dính nhánh 11,1 s) | **`4.611 ms [4.374..4.796]`** (**`1,096×`**) | **−58,4%** | hết hoàn toàn hai đỉnh |
| `test/fixtures/idle-ready.html` (1280×720, 2 s, `toBlob`+`convertToBlob`+`rIC`) | kẹt > 60 s (`rIC` không timeout) | **`858 ms [831..902]`** (40 lượt `w=1`, `max/min = 1,085×`, **0/40 rewind**, **0/40 vượt nền `723 + 300 ms`**; `TOBLOB_FAST=0`: **`867 ms [840..923]`**, **0/40 rewind**) | giải phóng hoàn toàn | **`w1 == w2 == w4` `EXACT`** (`1ee09dc905229f0b`) |

  - **Độ khớp byte với HEAD (`w=1` và `w=4`):** **10/12 trang `EXACT`** trên cả `w=1` lẫn `w=4` (`dom-motion` `f95bd13abcd5b367`, `webgl` `2bcf958631ae358d`, `canvas-reel` `0ee4ab4293595095`, `a-gsap` `967131ae556d1640`, `b-react-framer` `cdcc2a0d36455bad`, `c-threejs` `e90ad7f54f965f84`, `f-anime` `07a6c11f07d03c63`, `g-canvas-particles` `ff859ebba258cc03`, `h-css-toggle` `20158d1d718d076f`, `i-slides-timers` `782fe344426b9cf7`), cộng thêm `d-lottie w=1` `EXACT` (`1b61abaf7f09fdfe`).
  - **Không thoái lui (> 2%) trên trang không dùng `toBlob` (xen kẽ ABBA với HEAD):**
    - Lạnh CLI: `dom-motion 3 s` `824 → 817 ms` (−0,85%), `c-threejs 6 s` `1.308 → 1.274 ms` (−2,60%), `a-gsap 6 s` `1.122 → 1.110 ms` (−1,07%), `canvas-reel 3 s` `1.660 → 1.601 ms` (−3,55%), `motion-dom 3 s` (n=10/bên) `1.628 → 1.530 ms` (−6,02%).
    - Ấm (`createRenderer`, ABBA 8 lượt/bên): `dom-motion 6 s w=4` `436 → 437 ms` (+0,23%), `c-threejs 6 s w=2` `581 → 561 ms` (−3,44%), `a-gsap 6 s w=2` `495 → 487 ms` (−1,62%), `canvas-reel 6 s w=4` `593 → 594 ms` (+0,17%), `motion-dom 6 s w=4` `1.217 → 1.195 ms` (−1,81%).
  - **Phương án đã đo nhưng không đưa vào sản xuất:** Gỡ cờ `--run-all-compositor-stages-before-draw` đạt `effects` 3 s `2.112 ms`, 15 s `4.583 ms` (5/5 trang tất định `EXACT` ở kiểm tra nhẹ), nhưng bị loại khỏi bản phát hành vì rủi ro thiếu tile/lệch đa worker dưới tải nặng khi thiếu ép đồng bộ các giai đoạn compositor.
  - **Kiểm tra tự động:** **114/114 PASS** (`unit` + `virtual-time` + `render`, gồm 3 test mới: unit test `installIdleFastPath`, ma trận trùng byte `toBlob` trên Chromium thuần và fixture tích hợp `test/fixtures/idle-ready.html` `w1 == w2 == w4` + cờ thoát `SEEK2MP4_TOBLOB_FAST=0` / `SEEK2MP4_IDLE_PUMP=0`), `setup` + `scripts/ai-corpus.mjs` **9/9 PASS**, `npm pack --dry-run` sạch (48 file, có `electron/idle-fast-path.cjs`), 0 tiến trình `electron.exe` tồn dư.
- **Kiểm lại của orchestrator sau vòng 39:** `effects` 3 s CLI lạnh xen kẽ: bật `2,17–2,23 s`, tắt (`SEEK2MP4_TOBLOB_FAST=0 SEEK2MP4_IDLE_PUMP=0`) `3,15–8,91 s`. Bản đầu của agy có test `idle-ready` hỏng chập chờn (1/4 lần chạy riêng, `2394 ms` so với nền `711 ms`); đã trả lại cho agy, nguyên nhân là `VideoCaptureOracle` còn giữ nhịp 20 Hz ngay sau khi trả về 720 Hz. Sau khi sửa: chạy riêng 6/6 pass, cả bộ 114/114, không còn Electron sót lại.

### Vòng 40 — Khảo sát diện rộng 36 mẫu trang HTML/CSS/Canvas/WebGPU/Video/SVG phát hiện 9 lỗi ẩn & nghẽn tiềm ẩn (`865472c`)

- **Mục tiêu & phương pháp:** Quét 31 trang chuẩn + 5 mẫu truy nguyên (`.tmp/r40/`, 1920×1080 @ 60 fps, 3 s = 180 frame, trung vị 3 lượt CLI lạnh ở `w=1` và `w=default`, đối chiếu pixel + ảnh chuẩn Electron 45 `capturePage` 39–50 dB) so với 2 đối chứng (`00-ctrl-seek` `1.037/1.033 ms`, `p50=1,4 ms`; `00-ctrl-vt` `1.034/1.034 ms`, `p50=1,6 ms`).
- **22 mẫu sạch ngay từ đầu (`EXACT`, `PASS`, ≤ +110 ms so với đối chứng):** `@font-face` cục bộ (`swap`/`block`), `document.fonts.load`, `fetch()` JSON `file://`, CSS `background-image` / SVG `<image>` / `data:` / `Blob` URL, `createImageBitmap` + `ImageDecoder`, `performance.now()` rAF, CSS `@property` conic-gradient, CSS `transition` ở VT, Canvas `ctx.filter` + `shadowBlur`, WebGL2, WebGPU (`+104 ms`), SVG filter, `backdrop-filter` + `mix-blend-mode`, CSS 3D `perspective`/`preserve-3d`, Lottie canvas.
- **9 lỗi / điểm nghẽn thật được xác nhận:**

| # | Mẫu / Nhóm lỗi | Hiện tượng trên HEAD `865472c` | Nguyên nhân gốc |
| --- | --- | --- | --- |
| 1 | `07-messagechannel-vt`, `08-microtask-interval-vt`, `22a-video-local`, `24-offscreen-worker-seek` | `frame_p50` tăng gấp đôi **`1,4 → 3,2–3,3 ms`** (`+302..333 ms` / 3 s) | `preload.cjs` đặt `queueMicrotask(() => sameRafMicrotask = false)` chỉ chịu đúng 1 bước microtask; `media-seek.cjs` bọc thừa `Promise.resolve(vtPromise).then(...)` |
| 2 | `22b-video-drawimage-vt` | `<video>` vẽ qua `ctx.drawImage(video)` / WebGL **đóng băng 100%** (`vidDiff = 0`) | Driver WebCodecs dừng `<video>` thật và vẽ sang overlay `<canvas>` riêng; `vt.seekTo` chạy trước `d.seekTo` *(để sang vòng kế tiếp)* |
| 3 | `06a-ric-in-seek`, `06b-converttoblob-in-seek` | `rIC` trong `window.seek` **treo > 22 s**; `convertToBlob` khựng **`+2.042..2.104 ms`** (`1.016 ms`/lần) | Bơm idle vòng 39 tắt sau `prepareSourcePage`; `OffscreenCanvas.convertToBlob` chưa có đường nhanh |
| 4 | `12-view-transitions` | **Crash nặng sau 7,75 s** (4 lần watchdog + rewind VT `64 → 62`) | `::view-transition-group(root)` che `#__mk` ở Top Layer cao hơn `z-index: 2147483647` |
| 5 | `11c-scroll-vt` | CSS Scroll-Driven Animation (`scroll()`/`view()`) **đóng băng** trong VT | `virtual-time.cjs` `syncWaapi` gọi `a.pause(); a.currentTime = number` lên cả `ScrollTimeline` |
| 6 | `14b-waapi-rate` | WAAPI thuần bỏ qua `playbackRate` (chạy 2× thành 1×) | `media-seek.cjs` gán thẳng `a.currentTime = ms` không tính `playbackRate`, `reverse()`, `startTime` |
| 7 | `15-svg-smil`, `15c-svg-smil-hybrid-vt` | SMIL độc lập **crash** (`no animation driver`); hybrid VT **đứng/trôi theo đồng hồ thật** | `document.getAnimations()` không chứa SMIL; chưa gọi `svg.pauseAnimations()` / `setCurrentTime(t)` |
| 8 | `03-img-lazy-decode` | `<img loading="lazy">` **mất frame pop-in f60** và **lệch đa worker** (min `22,0 dB`) | Ảnh ngoài màn hình chỉ bắt đầu tải bất đồng bộ khi trượt vào khung hình ở f60 |
| 9 | `10b-observers-transient-vt` | Callback `IntersectionObserver`/`ResizeObserver` thoáng qua bị rơi ở `w > 1` (`w1 != w2`) | Fast-forward JS không chạy vòng đời render của Blink |

### Vòng 41 — Sửa 7 nhóm lỗi/nghẽn ít rủi ro từ vòng 40 (`sameRafTurn`, `convertToBlob`/`rIC`, ảnh lazy, WAAPI rate, ScrollTimeline, View Transitions, SVG SMIL & cảnh báo IO/RO)

- **Thay đổi triển khai trên đường mặc định:**
  1. **`sameRafTurn` & rút ngắn bước async (`electron/preload.cjs`, `electron/media-seek.cjs`):** Thay cờ 1-microtask `sameRafMicrotask` bằng chốt cuối lượt rAF bằng `MessageChannel` gốc (gửi *trước* `window.seek` ngay khi đã thấy khung async, nên toàn bộ chuỗi microtask của cùng lượt rAF đều giữ `sameRafTurn = true`, còn macrotask thực sự mới bật `skipNextRaf`); bổ sung `postCommitPump` sau `BeginMainFrame` commit cho các seek macrotask trên DOM (tự tắt khi trang gọi `transferControlToOffscreen()` để tránh tranh chấp `SurfaceLayer` của Web Worker với Viz); bỏ bước bọc `Promise.resolve(vtPromise).then(...)` thừa trong `virtual-time+media`. Trang `window.seek` đồng bộ trả đúng **0 cấp phát `MessageChannel`, 0 `postMessage`**.
  2. **Đường nhanh `OffscreenCanvas.convertToBlob` & `requestIdleCallback` trong pha chụp (`electron/idle-fast-path.cjs`, `electron/worker.cjs`):** Mở rộng `SEEK2MP4_TOBLOB_FAST` sang `OffscreenCanvas.prototype.convertToBlob` theo đúng ma trận trùng byte 100% của vòng 39 (copy qua canvas 2D phần mềm `willReadFrequently: true`, giữ đúng mặc định `quality = 1.0` của `ImageEncodeOptions` cho JPEG/WebP, uỷ quyền nguyên bản các trường hợp chưa có context `InvalidStateError`, `0×0` `IndexSizeError`, `{ alpha: false }` PNG, WebGL, MIME lạ và `quality` ngoài `[0, 1]`). Trong pha chụp / pre-seek (`stopPump` ở cuối `prepareSourcePage` / trước `warmupAt` và tự dự phòng khi main process từ chối bơm idle), `requestIdleCallback` chạy qua macrotask tất định với `{ didTimeout: false, timeRemaining: () => 16 }` (cờ thoát `SEEK2MP4_RIC_CAPTURE=0`).
  3. **Tải sớm `<img loading="lazy">` trong `prepareSourcePage` (`electron/worker.cjs`, cờ thoát `SEEK2MP4_EAGER_IMAGES=0`):** Đổi `img.loading = 'eager'` và `await img.decode()` có giới hạn thời gian 5 s (dùng `natives.setTimeout` để hoạt động cả ở chế độ VT, ảnh lỗi 404 không treo render), chạy ở cả trang đơn lẫn atlas; chi phí ~0 ms khi trang không có ảnh lazy.
  4. **WAAPI `playbackRate` / `reverse()` / `startTime` & bỏ qua `ScrollTimeline`/`ViewTimeline` (`electron/media-seek.cjs`, `electron/virtual-time.cjs`):** Chỉ chốt các animation có `a.timeline === document.timeline` ở cả 2 driver (gồm cả `beginCompositorReset`/`endCompositorReset`); ghi nhận `startTime`, `currentTime`, `playbackRate`, `reverse()` và `updatePlaybackRate()` từ `virtual-time.cjs` sang `media-seek.cjs` để khớp đúng thời gian thực với tốc độ âm, đảo chiều và độ trễ.
  5. **Bảo vệ `#__mk` / `#__mk2` khỏi View Transitions (`electron/worker.cjs`, `electron/preload.cjs`, `electron/virtual-time.cjs`):** Gán `view-transition-name: __seek2mp4_mk/mk2 !important` + `animation: none !important` + `::view-transition-old { display: none !important }`; lọc mọi pseudo-animation chứa `__seek2mp4_mk` khỏi `Document.prototype.getAnimations()`; trong VT fast-forward chạy thẳng callback cập nhật DOM của `startViewTransition` và ở lượt chạy thường đợi `vt.ready` ở đầu frame kế tiếp để cố định pha 100% giữa các lần chạy và giữa `w=1` vs `w=2`.
  6. **Hỗ trợ SVG SMIL toàn diện (`electron/media-seek.cjs`, `electron/virtual-time.cjs`):** Dùng 5 `TagCollectionNS` sống (`animate`, `animateTransform`, `animateMotion`, `set`, `animateColor`) nên chi phí kiểm tra khi không có SMIL là O(1) (~10 ns), tự phát hiện SMIL thêm động và gom cả `<svg>` lồng nhau (vì Blink cấp `SMILTimeContainer` độc lập cho mỗi `<svg>` lồng nhau) để `pauseAnimations()` + `setCurrentTime(t)` ở cả driver độc lập (`smil` / `waapi+smil`) lẫn hybrid VT.
  7. **Cảnh báo một dòng cho `IntersectionObserver` / `ResizeObserver` đa worker (`electron/virtual-time.cjs`, `electron/preload.cjs`, `electron/worker.cjs`, `src/pool.ts`, `src/index.ts`, `src/cli.ts`):** Không thay đổi lập lịch; phát một dòng cảnh báo trên `stderr` và `--stats` khi trang VT tạo IO/RO với `workers > 1`.
- **Kết quả đo kiểm (RTX 3060 Laptop, CLI tiến trình mới, 1920×1080 @ 60 fps, 3 s):**

| Mẫu vòng 40 | HEAD `865472c` (`w1` / `p50`) | Vòng 41 (`w1` / `w2` / `p50`) | Trùng byte / Đúng pixel |
| --- | --- | --- | --- |
| `03-img-lazy-decode` | `1.042 ms` / mất f60 (`DIFF`, 22 dB) | **`1.054 / 1.106 ms`** (`1,4 ms`) | f60 `[167,84,247]` ĐÚNG, **`w1 == w2` `EXACT`** |
| `06a-ric-in-seek` | **TREO > 22 s** | **`1.023 / 1.047 ms`** (`1,4 ms`) | **`w1 == w2` `EXACT`** (`674b42201ed22e89`, 5/5 lượt) |
| `06b-converttoblob-in-seek` | `3.079 ms` (`+2.042 ms`) | **`1.052 / 1.159 ms`** (`1,4 ms`) | **−65,8%**, **`BYTE_EQ`** với HEAD (`717059754fef71c3`) |
| `07-messagechannel-vt` | `1.367 ms` (`3,3 ms`) | **`1.082 / 1.132 ms`** (`1,6 ms`) | **−20,8%**, **`BYTE_EQ`** với HEAD (`f148b61bb7ac6b13`) |
| `08-microtask-interval-vt` | `1.346 ms` (`3,3 ms`) | **`1.052 / 1.073 ms`** (`1,4 ms`) | **−21,8%**, **`BYTE_EQ`** với HEAD (`ea94890a3d2390a4`) |
| `11c-scroll-vt` | `1.050 ms` / **đóng băng** | **`1.043 / 1.084 ms`** (`1,5 ms`) | `x=[354,860,1367]` ĐÚNG, **`w1 == w2` `EXACT`** |
| `12-view-transitions` | **CRASH 7,75 s** | **`1.051 / 1.062 ms`** (`1,4 ms`) | Không crash, **`w1 == w2` `EXACT`** (`f82b24893d37662c`, 5/5 lượt) |
| `15-svg-smil` & `15c-hybrid` | **CRASH** / **đứng-trôi** | **`1.011–1.024 ms`** (`1,5 ms`) | `x=[354,860,1367]` ĐÚNG, **`w1 == w2` `EXACT`** |
| `22a-video-local` | `1.572 ms` (`3,3 ms`) | **`1.256–1.523 ms`** (`1,4 ms`) | **`BYTE_EQ`** với HEAD (`df3577770af2456e`) |
| `24-offscreen-worker-seek` | `1.351 ms` (`2,9 ms`) | **`1.309–1.347 ms`** (`2,9 ms`) | **`BYTE_EQ`** với HEAD (`dd4405fc2e26b315`, giữ `postCommitPump` tắt để tránh race Viz) |
| `b-react-framer` (6 s, `w=1`) | `1.987 ms` | **`1.479 ms`** (**−25,6%**) | **`BYTE_EQ`** với HEAD (`cdcc2a0d36455bad`, hưởng lợi trực tiếp từ `postCommitPump`) |

  - **Độ khớp byte toàn tập với HEAD `865472c`:** **25/25 trang đậu ở `.tmp/r40/pages` `BYTE_EQ` 100%**; trên tập benchmark + 9 trang AI (`w=1` và `w=4`), **21/24 cặp `BYTE_EQ` 100%** (`dom-motion`, `webgl`, `canvas-reel`, `a-gsap`, `b-react-framer`, `c-threejs`, `d-lottie w=1`, `f-anime`, `g-canvas-particles`, `h-css-toggle`, `i-slides-timers`), 3 cặp còn lại là sai số làm tròn GPU Skia/WebGL vốn có của HEAD (`d-lottie w=4` PSNR `72,14 dB`, `e-pixi w=1` `101,57 dB` và `w=4` `79,22 dB`).
  - **Không thoái lui (> 2%) xen kẽ lạnh & ấm (HEAD `865472c` vs Vòng 41):**
    - Lạnh CLI: `dom-motion 3 s w=1` (7× xen kẽ) `1.028 → 1.021 ms` (**−0,68%**), `c-threejs 6 s w=4` `1.570 → 1.561 ms` (**−0,57%**), `a-gsap 6 s w=4` `1.447 → 1.426 ms` (**−1,45%**), `canvas-reel 6 s w=2` `2.200 → 2.203 ms` (**+0,14%**), `motion-dom 6 s w=4` (7× xen kẽ) `3.052 → 3.107 ms` (**+1,80%**).
    - Ấm (`createRenderer`, 6× xen kẽ): `dom-motion` `280 → 283 ms` (**+1,07%**), `c-threejs` `476 → 479 ms` (**+0,63%**), `a-gsap` `428 → 426 ms` (**−0,47%**), `canvas-reel` `1.109 → 1.107 ms` (**−0,18%**), `motion-dom` `1.257 → 1.249 ms` (**−0,64%**).
  - **Kiểm tra tự động:** Thêm 9 fixture bền vững dưới `test/fixtures/r41-*.html` (+ `r41-lazy-tile.png`), xác minh **9/9 đều FAIL trên HEAD và PASS trên bản mới**; **124/124 PASS × 2 lần liên tiếp** (`168,9 s` và `174,6 s`, nền 114 + 10 test mới), `setup` + `scripts/ai-corpus.mjs` **9/9 PASS**, `npm pack --dry-run` sạch (48 file, 1,0 MB), 0 tiến trình `electron.exe` tồn dư.
- **Kiểm lại của orchestrator sau vòng 41:** CLI lạnh 1080p60 3 s, 1 và 2 worker: `12-view-transitions` 883/909 ms (trước: sập sau 7,75 s), `15-svg-smil` 822/911 ms (trước: sập), `07-messagechannel-vt` 906/957 ms, `06a-ric-in-seek` 869/934 ms (trước: treo > 22 s); cả 4 trang w1 == w2 trùng hash. Bộ test pass 124/124, không còn Electron sót lại.

### Vòng 42 — Chuyển hướng nguồn `<video>` sang `VideoFrame` WebCodecs cho Canvas 2D / WebGL / WebGPU & `createImageBitmap` (Đề xuất 2 vòng 40)

- **Nguyên nhân gốc đã sửa:** Driver WebCodecs (`electron/media-seek.cjs`) tạm dừng `<video>` thật và vẽ frame giải mã sang `<canvas>` phủ riêng; khi trang đọc pixel của `<video>` qua `ctx.drawImage`, `ctx.createPattern`, `createImageBitmap`, WebGL `texImage2D`/`texSubImage2D`/`texImage3D`/`texSubImage3D` hay WebGPU `copyExternalImageToTexture`/`importExternalTexture`, trình duyệt luôn nhận frame 0 bị đóng băng (hoặc văng `InvalidStateError` với `<video>` tách khỏi DOM). Ngoài ra, ở `virtual-time+media`, `vt.seekTo(t)` chạy *trước* `seekVideos(t)`, nên callback `rAF` đọc frame trễ 1 nhịp; và trang `window.seek(t)` chưa tự lái `<video>`.
- **Thay đổi triển khai trên đường mặc định (cờ thoát `SEEK2MP4_VIDEO_SOURCE_REDIRECT=0`):**
  1. **`electron/video-source-redirect.cjs` & `electron/preload.cjs`:** Cài trước `virtual-time.cjs` (để `vt.disarm()` khôi phục đúng về wrapper của ta trên trang `window.seek`, và fast-forward VT không bị `markNoOpUnsafe()` giả). Ánh xạ `WeakMap<HTMLVideoElement, () => VideoFrame>` với bộ đếm `managedCount` O(1) (tốn 0 frame gọi bổ sung trên đường nóng `drawImage`/`createPattern` khi `managedCount === 0` — gộp trực tiếp vào `watchCanvas2dProto`). Hỗ trợ Canvas 2D (`drawImage`, `createPattern`), `OffscreenCanvasRenderingContext2D`, `createImageBitmap` (shallow `vf.clone()` và đóng bản sao trong `.then`/`.catch`/`finally` để tránh rò rỉ hoặc đóng sớm khi bất đồng bộ), WebGL 1/2 (`texImage2D` 6/9 tham số, `texSubImage2D` 7/9 tham số, `texImage3D` 10 tham số, `texSubImage3D` 11 tham số), WebGPU (`copyExternalImageToTexture`, `importExternalTexture`). Theo dõi `<video>` tạo bằng JS chưa gắn vào DOM qua `createElement`/`createElementNS` (kiểm tra nhanh độ dài 5 ký tự) và `HTMLMediaElement.prototype.{play,load,src}` (bỏ qua `<video>` không có `src` như `canPlayType()` feature-detect).
  2. **`electron/media-seek.cjs` & `electron/virtual-time.cjs`:** Đảo thứ tự lái trong `virtual-time+media` thành **seek video trước, bước VT sau**; tự động lái `<video>` có `src` trên trang `window.seek` trước `origSeek(t)` (và hỗ trợ gán `video.currentTime = t` từ JS của trang phát `timeupdate`/`seeked` bất đồng bộ). Bỏ qua tạo/vẽ overlay `<canvas>` cho `<video>` `display:none` hoặc tách khỏi DOM; gán `videoWidth`/`videoHeight` từ `VideoFrame`/track và hỗ trợ `video.loop`; tự chuyển từ `native-d3d11-nvdec` sang `webcodecs` khi trang có `<canvas>` / context đồ hoạ hoặc gọi `createImageBitmap(video)` (giữ nguyên 100% `native-d3d11-nvdec` cho trang chỉ hiển thị `<video>` như `22a-video-local` và `test/fixtures/video.html`); dùng `ResizeObserver` gốc của `vt.natives` cho overlay để không phát cảnh báo `ResizeObserver` giả ở `workers > 1`.
- **Kết quả đo kiểm (RTX 3060 Laptop, so với HEAD `8fa0f07`):**
  - **Độ chính xác pixel vs frame chuẩn `ffmpeg` tại 3 mốc thời gian (`0,25 s`, `1,00 s`, `1,75 s`, 640×360, ngưỡng ≥ 40 dB) & `w1 == w2` (2 lượt/mẫu):**

| Trường hợp (fixture mới / r40) | HEAD `8fa0f07` (PSNR) | Vòng 42 (PSNR @ 3 mốc) | `w1 == w2` (2 lượt) |
| --- | --- | --- | --- |
| `2D drawImage` 30→30 fps (`r42-video-2d-drawimage.html`) | `6,47 / 5,53 / 7,13 dB` (đóng băng) | **`47,42 / 48,08 / 47,68 dB`** | **`EXACT`** (`69478a523845532e`) |
| `2D drawImage` 30→60 / 60→60 / 60→30 fps | — | **`47,48–48,08`** / **`46,79–48,09`** / **`46,92–48,09 dB`** | **`EXACT`** |
| `WebGL1 texImage2D` 60→60 fps (`r42-video-webgl-teximage.html`) | `6,19 / 6,19 / 6,19 dB` (đóng băng) | **`46,79 / 48,09 / 46,86 dB`** | **`EXACT`** (`8446edf13f8d88e8`) |
| `WebGL2 texImage2D` 30→60 / `WebGL1 texSubImage2D` 30→30 | — | **`47,48–48,08`** / **`47,42–48,08 dB`** | **`EXACT`** |
| `VT WebGL1 texImage2D` 60→60 fps (`?vt=1`) | `6,19 / 6,19 / 6,19 dB` | **`46,79 / 48,09 / 46,86 dB`** | **`EXACT`** |
| `VT 2D drawImage` 30→60 / 60→30 fps (`r42-video-vt.html`) | `8,29 / 4,49 / 6,49 dB` | **`47,48 / 48,08 / 47,93 dB`** / **`46,98–48,09 dB`** | **`EXACT`** (`17015e2effb67637`) |
| Ẩn + tạo JS tách DOM (2 video × 4 góc: `drawImage` + `createPattern` + `createImageBitmap`, `r42-video-hidden-js.html`) | Sập `InvalidStateError` (`createImageBitmap`) / `6,75–8,06 dB` (`createPattern`) | **`46,18–49,77 dB`** cả 4 góc | **`EXACT`** (`bfde8280924ee1ff`) |
| `<video>` hiển thị + `<canvas>` song song (`r42-video-visible-and-canvas.html`, trái vs phải) | `10,93 / 3,77 / 7,32 dB` | **`45,60 / 46,20 / 45,84 dB`** | **`EXACT`** (`9158fbb1dec8196e`) |
| WebGPU `copyExternalImageToTexture` 30→30 fps | — | **`47,42 / 46,96 / 47,79 dB`** | OK (`b574a26966863bbc`) |
| `22b-video-drawimage-vt` (1080p60 3 s, so với `22a` cùng vùng) | Đóng băng (`6,47 dB` ở `2,5 s`) | **`49,22 / 49,47 / 44,96 dB`** vs `22a` (`1.314 ms` w1, `1.495 ms` w2) | **`EXACT`** (`84db2193c046e7cb`; opt-out `=0` trùng byte HEAD `15d768673bd139e8`) |

  - **Quản lý vòng đời `VideoFrame` / bộ nhớ (render 30 s = 1.800 frame 1080p60 lặp liên tục, `drawImage` + `createImageBitmap`, kiểm chứng thêm 5×30 s = 9.000 frame):**
    - VRAM & GPU process phẳng tuyệt đối qua 3×30 s: `vramMiB` `1.102 → 1.102 → 1.102 MiB`; `gpuPriv` `393,4 → 382,0 → 381,8 MB`.
    - Renderer private memory theo răng cưa GC bình thường của V8/Oilpan (y hệt đường overlay WebCodecs sẵn có ở HEAD): 30 s `66,1 → 129,7 MB` (trên `webglOnly`: `66,5 → 126,6 → 112,2 MB` sau 60 s; trên `drawImageOnly` 150 s: đỉnh `287,4 MB` rồi Major GC thu hồi về **`134,1 MB`**; 0 rò rỉ `VideoFrame` / GPU surface).
  - **Độ khớp byte toàn tập với HEAD `8fa0f07`:** **25/25 trang đậu vòng 40 `BYTE_EQ` 100%** (gồm `22a-video-local` `df3577770af2456e`), `test/fixtures/video.html` `BYTE_EQ` (`16c54b500c42324d`); `dom-motion`, `webgl`, `canvas-reel` (`w=1,2`) và 9 trang AI (`w=1,4`): **23/24 cặp `BYTE_EQ` 100%** (gồm `e-pixi w=1` `c8cea687d6c6732a`), cặp duy nhất khác byte là `d-lottie w=4` (sai số GPU Skia Ganesh vốn có của HEAD ngay giữa 2 lượt HEAD, PSNR **`72,53 dB`** / min `64,83 dB`).
  - **Không thoái lui (> 2%) xen kẽ lạnh & ấm (HEAD `8fa0f07` vs Vòng 42, trung vị 5 lượt):**
    - Lạnh CLI: `dom-motion 3 s w=1` `1.031 → 1.037 ms` (**+0,58%**), `c-threejs 6 s w=4` `1.571 → 1.600 ms` (**+1,85%**), `a-gsap 6 s w=4` `1.414 → 1.413 ms` (**−0,07%**), `canvas-reel 6 s w=2` `2.226 → 2.187 ms` (**−1,75%**), `22a 3 s w=1` `1.275 → 1.286 ms` (**+0,86%**).
    - Ấm (`createRenderer`, 5 lượt xen kẽ): `dom-motion` `288 → 282 ms` (**−2,08%**), `c-threejs` `469 → 472 ms` (**+0,64%**), `a-gsap` `424 → 425 ms` (**+0,24%**), `canvas-reel` `1.113 → 1.100 ms` (**−1,17%**), `22a` `378 → 366 ms` (**−3,17%**).
  - **Kiểm tra tự động:** `npm run build` sạch; **130/130 PASS × 2 lần liên tiếp** (`184,2 s` và `186,6 s`, nền 124 + 6 test mới trong `unit.test.mjs` & `render.test.mjs`); `setup` + `scripts/ai-corpus.mjs` **9/9 PASS**; `npm pack --dry-run` sạch (49 file, 1,0 MB, đã gồm `electron/video-source-redirect.cjs`); 0 tiến trình `electron.exe` tồn dư.
- **Kiểm lại của orchestrator sau vòng 42:** `22b-video-drawimage-vt` 1080p60 3 s: 1 worker 1.285 ms, 2 worker 1.260 ms, cùng hash `84db2193…`; frame 2,5 s cho thấy video chạy đúng mốc (timecode 00:00:02:30) chứ không còn đứng ở frame 0. Bộ test pass 130/130, không còn Electron sót lại.

### Vòng 43 — Khảo sát diện rộng 24 mẫu trang CDN/AI thực tế phát hiện 7 nhóm lỗi (mạng, fast-forward VT, treo tải, audio & emoji) (`acc1164`)

- **Mục tiêu & phương pháp:** Quét 24 trang thực tế + ma trận mạng chậm/lỗi/treo (`.tmp/r43/`, 1920×1080 @ 60 fps, 5 s = 300 frame, `w=1` vs mặc định `w=2`, trung vị 3 lượt CLI lạnh trên RTX 3060 Laptop GPU; đối chứng `00-ctrl-seek` `1.042/1.002 ms`, `p50=1,5 ms`; `00-ctrl-vt` `1.042/1.023 ms`, `p50=1,4 ms`).
- **14 mẫu sạch ngay từ đầu (`w1 == w2` `EXACT`, `PASS`):** Tailwind Play CDN v3 & v4 (0 FOUC), Google Fonts (`<link>` + `@import`), Chart.js v4, D3 v7 (`d3-transition` + `d3-timer`), p5.js (`frameCount`/seeded `random`/`noise`), Matter.js (`Runner`), Typed.js + `setInterval`, Anime.js v4, GSAP ScrollTrigger (`p1-scrolltrigger`), CSS `animation-delay` âm & `steps()`, marquee `rAF`+`performance.now`, Font Awesome 6 (`fa-spin`), DOM emoji, ảnh remote `<img srcset>` (~50 dB sai số mipmap scale Skia).
- **Bảng tóm tắt 7 nhóm lỗi/nghẽn phát hiện trên HEAD `acc1164`:**

| # | Mẫu / Nhóm lỗi | `w=1 / w=2` (ms) | Hiện tượng trên HEAD `acc1164` | Nguyên nhân gốc |
| --- | --- | ---: | --- | --- |
| 1 | `16-threejs-gltf-remote`, `13-lottie-svg-remote`, `12-rive-wasm`, `/s-fetch-no-ready-1.5s` | `1.100/1.091`, `1.232/1.145` | `16` trắng 100% (`duckCov=[0,0,0]%`, `19,4 dB`); `13` frame 0 trắng (`f0Cov=0%`, `12,0 dB`); `s-fetch` mất tài nguyên cả 180 frame | `worker.cjs` không chờ `fetch`/`XHR`/WASM ban đầu; `awaitReady()` xả `rafQueue` ra đồng hồ thật |
| 2 | `09-motion-one` (`motion@11`) | `1.008 / 1.021` | `w1v2=DIFF(24,0/21,8 dB)`; thẻ lò xo `#c3` nhảy ngược về `x=0` ở `w=2` seg 1+ | `seekToAsync()` chạy `stepSingleFrameSync()` không xả microtask (`queueMicrotask`/WAAPI `.finished`) |
| 3 | `08-swiper` (Swiper 11 autoplay) | `1.061 / 1.049` | `w1` qua Slide 1→2→3, `w2` treo vĩnh viễn ở Slide 2 (`t2 PSNR=6,48 dB`) | Fast-forward VT không chạy `BeginMainFrame` nên Blink không phát `transitionend`/`animationend` |
| 4 | Ma trận mạng (`/f-script-hang`, `/f-img-hang`, `/f-script-404`, `/f-img-404`) | `> 9.270` / `839` | Treo vô hạn trên script/img kẹt; 404/500 thoát `0` không có cảnh báo | `wc.loadURL`, `window.ready`, `document.fonts.ready` chưa giới hạn timeout; chưa gắn `webRequest` |
| 5 | `21-emoji-text` (`21b-canvas-emoji-frac` vs `21c-int`) | **`8.773 / 5.936`** (`p50=33,6`) | `ctx.fillText(emoji)` toạ độ lẻ chậm **8,4×** (`32,8 ms` vs `1,5 ms` ở toạ độ nguyên) | Trượt bộ đệm glyph DirectWrite COLR theo subpixel trong Skia Ganesh |
| 6 | `14-audio-sync`, `--audio auto` / `.mp3` | `1.234 / 1.327` | `<audio>.currentTime` & `Howl.seek()` trôi theo đồng hồ thật (`ledA` tắt, `36,5 dB`); `--audio auto` bỏ qua im lặng `.mp3`/Howler | Chưa ảo hoá `<audio>` / `AudioContext.currentTime`; `resolveAudioTrackForEntry` chỉ đọc ISO-BMFF |
| 7 | `15-webaudio-analyser` | `1.051 / 1.055` | `AudioContext`/`AnalyserNode` chạy chậm ~5× theo đồng hồ âm thanh phần cứng (`23,3/17,2 dB`) | Web Audio DSP chạy trên đồng hồ phần cứng thực, chưa có cảnh báo trong chế độ VT |

### Vòng 44 — Sửa 5 đề xuất từ vòng 43 (chờ mạng ban đầu, sự kiện fast-forward VT, giới hạn timeout + cảnh báo 4xx, đồng hồ `<audio>` & chuyển mã FFmpeg, cảnh báo WebAudio)

- **Thay đổi triển khai trên đường mặc định:**
  1. **Chờ mạng ban đầu có giới hạn & khoá đồng hồ `awaitReady` (`electron/virtual-time.cjs`, `electron/worker.cjs`, cờ thoát `SEEK2MP4_NET_IDLE=0`):** Theo dõi `fetch()`, `Response.{arrayBuffer,json,text,blob,bytes}`, `XMLHttpRequest`, `WebAssembly.{instantiateStreaming,compileStreaming}` (cùng `createImageBitmap`/`decodeAudioData` phát sinh sau request mạng) trước `bootstrapDone`; bỏ qua `EventSource`/`WebSocket`/`text/event-stream`. Trước frame 0 chờ cửa sổ yên tĩnh `50 ms` (trần `5 s`, tốn **0 ms** nếu không có request ban đầu). Sửa `awaitReady()` chỉ xả timer/idle (`flushTimersAndIdleToNative`), giữ `performance.now`/`Date`/`DocumentTimeline` ghim ở `0` và `rafQueue` đóng băng (không rò rỉ nhịp rAF thật).
  2. **Đúng đắn fast-forward VT (`electron/virtual-time.cjs`):**
     - Theo dõi `Element.prototype.animate` (`waapiUsed`) và `queueMicrotask` (`queueMicrotaskUsed`): chỉ xả microtask giữa các frame bỏ qua khi trang dùng WAAPI/`queueMicrotask`, giữ nguyên đường đồng bộ nhanh trên trang không dùng; tự gọi `a.finish()` và nhường 1 macrotask ở đúng frame WAAPI thuần chạm `endTime` để phát `.finished`/`onfinish`.
     - Trong `trackAndPinAnim()`, khi fast-forward vượt qua ranh giới `CSSTransition`/`CSSAnimation`, tổng hợp `transitionrun`/`transitionstart`/`transitionend` và `animationstart`/`animationiteration`/`animationend` đúng mốc `virtualNow`, đồng thời triệt sự kiện gốc trễ của Blink (`onNativeCssEnd`) và chuẩn hoá `deferredNativeCssEnds` cho frame thường để loại trừ race 1-frame với `runAhead`.
  3. **Giới hạn tải & cảnh báo subresource (`electron/worker.cjs`, `src/pool.ts`, `src/index.ts`, `src/cli.ts`, `src/daemon.ts`):** Bổ sung `--load-timeout <ms>` / `loadTimeout` (mặc định `30000 ms`, `document.fonts.ready` giới hạn `min(10000, loadTimeout) ms`) bọc `wc.loadURL`, `window.ready`, và `document.fonts.ready` với thông báo lỗi rõ ràng; gắn `wc.session.webRequest.{onCompleted,onErrorOccurred}` trong pha `prepareSourcePage` để xuất cảnh báo HTTP `>= 400` / lỗi mạng ra `stderr`, `RenderResult.warnings`, và `--stats`.
  4. **Đồng hồ `<audio>` ảo & chuyển mã `--audio` (`electron/virtual-time.cjs`, `src/index.ts`, cờ thoát `SEEK2MP4_VIRTUAL_AUDIO=0`):** Ảo hoá `HTMLAudioElement` (`play`/`pause`/`load`/`currentTime`/`paused`/`ended`/`playbackRate`, phát `play`/`playing`/`pause`/`seeked`/`timeupdate`/`ended` đúng mốc VT) và `BaseAudioContext.prototype.currentTime` (trừ `OfflineAudioContext`) giúp cả `<audio>` lẫn Howler (HTML5 và WebAudio) khoá chặt theo VT. `resolveAudioTrackForEntry` tự động chuyển mã `.mp3`/`.wav`/`.ogg` sang AAC qua FFmpeg (`-aac_coder fast -b:a 160k`, tránh treo bộ mã hoá `twoloop` FFmpeg 9.1 trên mono im lặng) khi có FFmpeg và báo lỗi rõ nếu thiếu; `--audio auto` xuất cảnh báo khi gặp nguồn audio không hỗ trợ hoặc JS-only (Howler/`new Audio()`) thay vì âm thầm xuất video câm.
  5. **Cảnh báo `AudioContext`/`AnalyserNode` & tài liệu emoji (`electron/virtual-time.cjs`, `electron/preload.cjs`, `src/index.ts`, `docs/pages.md`, `docs/options.md`):** Đếm `AudioContext`/`webkitAudioContext`/`AnalyserNode`/`createAnalyser` trong chế độ VT và xuất cảnh báo qua `stderr`, `RenderResult.warnings`, `--stats`; ghi chú nguyên nhân & cách làm tròn `Math.round(x)` (nhanh 7,7×) cho emoji Canvas 2D trong `docs/pages.md` (không sửa toạ độ vẽ của trang).
- **Kết quả đo kiểm trên các trang lỗi vòng 43 (1920×1080 @ 60 fps, 5 s, đối chứng `00-ctrl-vt` `1.067 / 1.087 ms` `db5cae868fa3bdb3`):**

| Mẫu | Trước (HEAD `acc1164`) | Sau (Vòng 44, `w=1 / w=2`) | Khớp lặp / `w1 vs w2` |
| --- | --- | --- | --- |
| `08-swiper` | `w2` treo Slide 2 (`17,4/6,5 dB`) | **`1.076 / 1.101 ms`** (`+9/+14 ms` vs ctrl) | **`EXACT` / `EXACT`** (`00c772702f4f6431`) |
| `09-motion-one` | `#c3` nhảy về `x=0` (`24,0/21,8 dB`) | **`1.097 / 1.143 ms`** (`+30/+56 ms` vs ctrl) | `rep1=EXACT`, `#c3` `0 diffPx`; `w1v2=EXACT` (`d2c7c9d960396f46`, hoặc `72,4/64,0 dB` sai số tile Skia trên `c1/c2` khi `w0` nhận seg 2; `--no-composite-transforms` luôn `EXACT`) |
| `12-rive-wasm` | Rủi ro race tải lạnh `.riv`/WASM | **`1.334 / 1.330 ms`** (gồm chờ mạng/WASM) | **`EXACT` / `EXACT`** (`56671be0e60c07c5`) |
| `13-lottie-svg-remote` | `f0Cov=0%` trắng (`24,3/12,0 dB`) | **`1.344 / 1.355 ms`** (`f0Cov=33,62%`, gồm chờ JSON) | `rep1=EXACT`, `rep2=EXACT`, `w1v2=76,20/63,69 dB` (nhiễu 1-LSB SVG Skia tương tự `d-lottie`) |
| `16-threejs-gltf-remote` | Trắng 100% (`duckCov=[0,0,0]%`, `19,4 dB`) | **`1.135 / 1.203 ms`** (`duckCov=[5,79,4,41,5,80,4,92]%`) | **`EXACT` / `EXACT`** (`89921fd9e97559b5`) |
| `14-audio-sync` (`--audio auto`) | `ledA`/`ledH` tắt & trôi (`36,5 dB`) | **`1.421 / 1.485 ms`** (gồm tải Howler+decode; 3 LED đồng pha) | **`EXACT` / `EXACT`** (`a753ecd6bb76ca15`) |
| `15-webaudio-analyser` | 0 cảnh báo | **`1.095 / 1.168 ms`**, cảnh báo `AnalyserNode` ở `stderr` + `warnings` + `--stats` | Cảnh báo đúng yêu cầu |
| `/s-fetch-no-ready-1.5s` (cục bộ) | `840 ms`, mất tài nguyên 180 frame | **`2.010 / 2.006 ms`** (chờ 1,5 s fetch + 50 ms yên tĩnh) | **`EXACT` / `EXACT`** |

- **Độ khớp byte với HEAD `acc1164`:**
  - 14 trang sạch vòng 43: **13/13 trang tất định `BYTE_EQ` 100%** (trang thứ 14 `19-remote-images-srcset` đạt `54,45/53,01 dB`, khớp sai số mipmap scale Skia vốn có ở HEAD).
  - Tập vòng 40: **30/30 trang tất định `BYTE_EQ` 100%** (vượt mốc 25 trang đậu; trang duy nhất khác là `25-worker-vt` vốn không tất định ngay giữa 2 lượt HEAD).
  - Fixture video vòng 42 (`w=1` và `w=2`): **10/10 `BYTE_EQ` 100%**.
  - `dom-motion`, `webgl`, `canvas-reel` + 9 trang AI (`w=1` và `w=4`): **24/24 `BYTE_EQ` 100%**.
- **Không thoái lui (> 2%) xen kẽ lạnh & ấm (HEAD `acc1164` vs Vòng 44, trung vị 5 lượt 1080p60):**
  - Lạnh CLI: `dom-motion` 3 s `w=1` `895 → 882 ms` (**−1,45%**), `c-threejs` 6 s `w=4` `1.517 → 1.535 ms` (**+1,19%**), `a-gsap` 6 s `w=4` `1.344 → 1.359 ms` (**+1,12%**), `canvas-reel` 6 s `w=2` `2.168 → 2.172 ms` (**+0,18%**), `motion-dom` 6 s `w=4` `3.215 → 3.164 ms` (**−1,59%**).
  - Ấm (`createRenderer`, 1 warmup + 5 lượt xen kẽ): `dom-motion` `293 → 287 ms` (**−2,05%**), `c-threejs` `494 → 489 ms` (**−1,01%**), `a-gsap` `440 → 436 ms` (**−0,91%**), `canvas-reel` `1.119 → 1.111 ms` (**−0,71%**), `motion-dom` `1.476 → 1.464 ms` (**−0,81%**).
- **Kiểm tra tự động:** Thêm 4 fixture bền vững `test/fixtures/r44-*.html` + 9 test mới (không truy cập mạng ngoài, dùng HTTP cục bộ `127.0.0.1:0`), xác minh **9/9 FAIL trên HEAD `acc1164` và PASS trên bản mới**; `npm run build` sạch; **139/139 PASS × 2 lần liên tiếp** (`222,5 s` và `224,5 s`, nền 130 + 9 test mới); `setup` + `scripts/ai-corpus.mjs` **9/9 PASS**; `npm pack --dry-run` sạch (49 file, 1,0 MB); 0 tiến trình `electron.exe` tồn dư.
- **Kiểm lại của orchestrator sau vòng 44:** 1080p60 5 s, 1 và 2 worker: `08-swiper` 1.108/1.159 ms, `16-threejs-gltf-remote` 1.190/1.234 ms, `12-rive-wasm` 1.402/1.389 ms; cả 3 trang w1 == w2 trùng hash, đúng hash agy báo; frame 2,5 s của trang GLTF có con vịt (trước đây trống), Swiper ở 4,5 s đã sang slide 3. Bộ test lần 1: 138/139, hỏng `toBlob fast path matches native` do harness chạm giới hạn 45 s (Chromium gốc gọi `toBlob` trong cửa sổ ẩn bị đói idle, chậm khi máy bận; test có từ vòng 39, vòng 44 không đụng `idle-fast-path.cjs`); chạy riêng pass, lần 2 pass 139/139. Đã nâng giới hạn harness lên 100 s.

### Vòng 45 — Khảo sát 7 video hoàn chỉnh kiểu AI làm (promo, reel dọc, data story, explainer, title sequence, infographic dọc, brand showcase)

- Corpus `.tmp/r45/pages/`: 4 trang thời gian ảo (GSAP, anime.js, three.js + canvas grain, Chart.js), 3 trang `window.seek` (Canvas2D, Chart.js/D3, Google Fonts + ảnh JPEG lớn).
- **So với Playwright + ffmpeg (6 browser, cùng QP 11):** nhanh hơn 11–19× khi chạy lạnh, 26–37× khi chạy ấm (`02-social-reel` 60,7 s → 3,18 s lạnh / 1,62 s ấm).
- **Nút thắt lớn nhất trên trang thời gian ảo:** `planVtSlotAssignments` ghim 1 worker ấm vào segment cuối, xong thì worker đó ngồi chơi 69–92% thời gian; chia việc theo bước nhảy làm 4 worker tua nhanh chồng lên nhau (48 s fast-forward cho video 20 s).
- **Nút thắt thứ hai:** `CrGpuMain` bị flush liên tục trên trang SVG blur; `--graphite` nhanh hơn 12–23% trên SVG blur nhưng chậm 23,6% với `backdrop-filter`, nên không bật mặc định.
- **Kiểm lại của orchestrator:** đề xuất "giới hạn 2 worker khi chạy lạnh" không lặp lại được (w4 thắng trên 01, 02, `effects`, reel canvas, `motion-dom`; hoà 03/07; w2 chỉ thắng `dom-motion` ~10%), không đổi. Đề xuất tắt fast-forward đồng bộ cho trang GPU: sau khi sửa lịch ở vòng 46 thì `SEEK2MP4_VT_FAST_FF=0` không khác gì, bỏ. Ba tiến trình ffmpeg mồ côi agy thấy là từ thí nghiệm tay của nó; bản phát hành gọi ffmpeg bằng `execFileSync` có timeout 60 s.

### Vòng 46 — Lịch thời gian ảo theo khối liền nhau + chặn sự kiện CSS chạy giờ thật lúc tải (orchestrator tự làm)

Từ vòng này agy chỉ khảo sát; orchestrator tự sửa, tự test và tự kiểm.

- **Lịch theo khối (`pickVtSegmentIndex`, `src/pool.ts`):** worker ấm ưu tiên segment nối tiếp frame cuối nó vừa vẽ (không phải tua lại); nếu không có thì lấy giữa khối segment chưa làm lớn nhất mà nó còn với tới, hoặc đầu khối nếu segment ngay trước đang có worker khác làm. Worker hết việc nhưng vẫn còn segment ở phía trước frame nó đang đứng thì được nạp lại trang ngay giữa job thay vì ngồi chơi. Tắt bằng `SEEK2MP4_VT_CONTIG=0`.
  - A/B ấm 4 worker, 3 vòng xen kẽ, trung vị 9 lần: `01-saas-promo` 2,83 → 2,45 s (−13%), `05-title-sequence` 5,46 → 4,72 s (−13,5%), `04-tech-explainer` 1,74 → 1,68 s (−3,5%), `06-vertical-infographic` 2,78 → 2,90 s (+4%, trong nhiễu; Gantt còn 22% đuôi rảnh vì segment 2 s thô).
  - Trùng byte: GSAP, React + Framer Motion, anime.js, slide timer (12 s 720p30) giữa w1/w2/w4 mới và w4 cũ; 3 lần render ấm GSAP mới/cũ đều cùng hash.
- **Lỗi có sẵn tìm được khi chạy bộ test dưới tải:** test vòng 44 "Proposal 2b" hỏng 4/6 khi chạy song song. Trang tải chậm (máy bận) thì Blink chạy CSS animation theo giờ thật trong lúc tải, bắn `animationend` trước frame ảo đầu tiên (hộp tím ở frame 6 thay vì xám). Sửa: trước frame ảo đầu tiên, sự kiện CSS start/iteration/end bị bỏ nếu ở thời điểm ảo 0 nó chưa thể xảy ra (animation được ghim lại về 0 trước khi xét); Blink bắn lại đúng lúc thời gian ảo tới. Tắt bằng `SEEK2MP4_VT_PRELOAD_CSS_GUARD=0`. Fixture `r46-slow-load-css.html` (dừng main thread 800 ms trong `window.ready`) hỏng trên HEAD, pass với bản mới, w1 == w2.
- **Lọc cảnh báo giả:** `net::ERR_CACHE_MISS` (Google Fonts lạnh) không còn bị báo là lỗi mạng.
- **Kiểm byte HEAD vs mới:** 87/93 trang (r40, r43, 9 trang AI w1/w4, fixture r41–r44, `dom-motion`, reel canvas) trùng hash. 6 trang khác hash đều không tất định ngay trên HEAD (3 lần HEAD ra 2–3 hash): Lottie, PixiJS, Worker giờ thật, WebAudio analyser, ảnh remote — đã biết và đã có cảnh báo.

### Vòng 47 — Tua nhanh canvas: `clip()` theo phạm vi, `putImageData`, và sửa lỗi mất hình vẽ một lần (orchestrator tự làm, đề xuất 2a/2b vòng 45)

- **`clip()` không còn tắt no-op fast-forward cho cả trang:** trước đây gọi `clip()` một lần (Chart.js gọi ngay frame 0) là mọi canvas phải vẽ thật trong lúc tua. Giờ đếm độ sâu `save()` theo từng canvas (đặt lại khi `reset()` hoặc gán `width`/`height`); `clip()` nằm trong `save()` thì bị `restore()` huỷ nên an toàn, và được bỏ qua luôn khi đường path cấp cho nó đang bị bỏ qua. `clip()` ở độ sâu 0 vẫn tắt no-op như cũ. Tắt bằng `SEEK2MP4_FF_SCOPED_CLIP=0`.
- **`putImageData` được bỏ qua lúc tua** trên canvas bị xoá mỗi frame; `putImageData` phủ toàn canvas được tính là một lần xoá. Trang title sequence đẩy 2 MB grain mỗi frame tua. Tắt bằng `SEEK2MP4_FF_PUTIMAGE=0`.
- **Lỗi có sẵn tìm được khi viết test:** lúc tua, mọi lệnh vẽ 2D đều bị bỏ qua kể cả trên canvas chưa từng bị xoá. Canvas chỉ vẽ một lần ở frame đầu (nền tĩnh) hoặc vẽ tích luỹ thì mất hẳn ở mọi segment do worker thứ 2 trở đi render (trên 0.1.21: nền tím thành nền đen ở giây 2). Trước đây lỗi bị che một phần vì nhiều trang gọi `clip()` và tắt no-op. Sửa: chỉ bỏ qua lệnh vẽ trên canvas đã thấy bị xoá (`clearRect`, `fillRect` hoặc `putImageData` phủ toàn canvas). Tắt bằng `SEEK2MP4_FF_STRICT_2D=0`.
- **Đo lạnh 4 worker, 3 lần xen kẽ:** title sequence 6,42 → 5,36 s (−16%), infographic dọc (Chart.js) 3,92 → 3,63 s (−7%); canvas hạt, Chart.js r43, p5.js không đổi (±4%, trong nhiễu).
- **Kiểm byte (bản mới vs cờ cũ):** 86/95 trùng hash; 9 khác đều không tất định ngay ở cờ cũ (Lottie, PixiJS, Worker, WebAudio, ảnh remote, emoji lần chạy lạnh đầu, tech explainer SVG blur 63–78 dB giữa các lần). Fixture `r47-ff-clip-putimage.html` (clip trong save, putImageData toàn phần và cục bộ, clip sau khi reset width, save lồng nhau, canvas vẽ một lần): 1 worker == 3 worker == tắt hẳn no-op. Fixture `r47-static-first-frame.html` hỏng ở cờ cũ, pass ở bản mới.
- **Bỏ đề xuất 2c** (bỏ `offsetHeight` mỗi frame tua): sau vòng 46 không đo được khác biệt, mà rủi ro bỏ sót animation CSS bắt đầu giữa lúc tua.

### Vòng 48 — Chốt trạng thái `motion-reel` (reel canvas) trên 0.1.22

- **Hiện tại (RTX 3060 Laptop, 1080p60 15 s, lạnh):** w=2 8,31 s, **w=4 6,54 s**, w=6 6,71 s; 1 worker 14,4 s. `--stats` w=4: `s3` (6–8 s) 5,0 s và `s4` (8–10 s) 4,3 s chiếm gần hết, frame chậm nhất 385 ms (f521), trung vị 4,8 ms, đuôi pool rảnh 28,7%.
- **Segment nhỏ hơn không còn giúp:** 1 s → 7,08 s, 0,5 s → 6,44 s (file +2,3%); vẫn trùng byte giữa w1 và w4 ở mọi độ dài segment. Khi việc đã chia đều thì 4 tiến trình cùng tessellate path trên CPU 6 nhân bị sụt xung (vòng 29), nên không còn lệch tải để vắt.
- **Kết luận cho loại trang này:** mọi đòn bẩy giữ trùng byte ở tầng engine đã thử (raster threads, cờ MSAA/AA, segment, paint rate, cướp việc). Còn hai hướng: `--graphite` (≈2,2 s, không trùng byte, có thể vẽ sai path) hoặc **trang tự vẽ hạt bằng WebGL**. Thử ngay trên reel bằng đường WebGL có sẵn của nó (`window.LIVE = true`): 1 worker 14,4 → **7,41 s**, 4 worker 6,5 → 4,9–5,8 s, w1 == w4 == lần chạy lại (cùng hash), nhưng hình hạt khác bản 2D (PSNR trung bình 43,8 dB, thấp nhất 26 dB) vì là cách vẽ khác. Đã thêm hướng dẫn này vào `SKILL.md` và `docs/pages.md` để agent viết trang kiểu reel chọn WebGL cho trường hạt lớn. Không đổi trang ví dụ.
- **Đào sâu lần cuối (orchestrator tự đo, cùng ngày):**
  - **CPU bão hoà:** lúc render reel 4 worker, `% Processor Time` toàn máy 96–98% (12 luồng logic), xung CPU 111% base. Vì vậy chỉ còn cách giảm việc CPU.
  - **CPU-giây theo tiến trình (4 worker, lấy mẫu mỗi 150 ms):** tiến trình GPU 24,3 (59%), renderer 8,0 (19%), browser 8,4 (20%, gồm khởi tạo), node 2,1. Theo luồng: `CrGpuMain` 13,2 (Skia tessellate path), `CrRendererMain` 5,8 (JS hạt + ghi lệnh canvas), `VizCompositorThread` 1,8, `ThreadPoolForegroundWorker` (GPU) 2,2; phần của engine trong vòng lặp frame (`CrBrowserMain` 2,1, `seek2mp4-gpuThread` 0,7, `seek2mp4-nvThread` 0,4, IO 0,45) ≈ 9%, `libuv-worker` 1,6 là khởi tạo D3D11/NVENC lúc start (async init), không nằm trong vòng lặp.
  - **Dòng thời gian từng frame (1 worker):** cảnh hạt 7,0–8,95 s tốn 22–92 ms/frame (đỉnh 201 ms ở 8,65 s khi hạt morph thành cầu), phần còn lại ~4 ms/frame. Ở `s4` JS chiếm 11–13 ms/frame, phần còn lại là Skia.
  - **Đã thử, không ăn:** cờ V8 (`--max-semi-space-size=64`, `--always-sparkplug`, `--no-lazy-feedback-allocation`: 12,4–14,1 s, trong nhiễu, cùng hash); paint rate 120 Hz (6,57–6,82 s vs 6,94–6,97 s, trong nhiễu) và 60 Hz (7,7–10,8 s, chậm hơn, và 1/2 lần ra hash khác); quét chuỗi trong `electron.exe` tìm cờ đổi bộ vẽ path của Skia: chỉ có `--enable-skia-graphite`, `--skia-graphite-dawn-backend`, `--gpu-rasterization-msaa-sample-count`, `--disable-canvas-aa`… (đều đã thử ở vòng 25/34); không có cờ chọn path renderer Ganesh.
  - **Ấm (`bench --warm 3`):** 5,02 s (2,99× thời gian thật); worker bận nhất 4,94 s chính là worker ôm `s3`.
  - **Tính tất định:** 1/21 lần render mặc định ra hash khác (`67ac9efc` thay vì `31c9ad60`, ngay sau một lần `bench`), 20 lần sau đều trùng. Có thể là cuộc đua đường ống canvas-sang-canvas của vòng 34 (240 Hz làm hiếm đi chứ không hết). Ghi lại, chưa tái hiện được để sửa.
  - **Kết luận:** với `motion-reel` trên máy này, không còn đòn bẩy giữ trùng byte ở tầng engine: CPU đã bão hoà và ~80% CPU là việc của chính trang (Skia vẽ 9.000 nét + JS). Phần engine tự tốn ≈ 9%, cắt hết cũng chỉ được vài %. Hướng nhanh hơn là `--graphite` hoặc trang vẽ hạt bằng WebGL.

### Vòng 49 — Soi vào bên trong luồng GPU của Chromium bằng trace (motion-reel)

- **Câu hỏi của user:** áp đúng ba câu hỏi gốc ("có gì bị copy qua lại", "có gì giữ CPU/GPU", "có gì thừa") vào tầng sâu nhất. Các vòng trước chỉ đo được *CPU tổng* của `CrGpuMain`; vòng này đo *luồng đó làm gì*.
- **Công cụ mới (giữ lại trong repo):** `SEEK2MP4_TRACE_DIR=<dir>` ghi trace Chromium của mọi tiến trình một worker (browser, renderer, GPU) bằng `contentTracing` ra `trace-<pid>.pftrace`, pool chờ ghi xong mới tắt worker; `scripts/trace-top.py` đọc bằng Perfetto trace processor (`pip install perfetto` trong venv). Trace bật thì chậm hơn (~13 s → ~18 s với 1 worker) nhưng output vẫn trùng byte. Lưu ý: trace qua CDP (`Tracing.start` trên webContents) không có tiến trình GPU, nên phải dùng `contentTracing`.
- **Kết quả trên reel (1 worker, cả video):**
  - **Copy qua lại — tìm thấy, và đây là nút thắt chính:** 2.019 lần `internalDrawPath` có con `GrGpu::writePixels` tốn **6,85 s ≈ 51% thời gian `CrGpuMain`** (trung bình 3,4 ms/lần), dồn vào cảnh hạt. Đó là `SoftwarePathRenderer` của Skia Ganesh: 16 `Path2D` (mỗi cái ~560 nét đầu tròn trải khắp màn hình) quá lớn cho atlas path (≤ 256² px) và tessellation cần MSAA, nên Skia **tô mặt nạ A8 bằng CPU rồi upload lên GPU**. Mọi path khác (104.585 lần) tổng chỉ 0,54 s.
  - **Có cách bắt GPU vẽ path này không — không:** canvas 2D của Chromium 156 chạy không MSAA (không có workaround `msaa_is_slow`; Chromium tự chọn), ANGLE D3D11 không lộ `GL_EXT_multisampled_render_to_texture` kể cả khi bật `enableMultisampledRenderToTexture` / `allowMultisampledRenderToTextureEmulation`, `--disable-canvas-aa` không đổi gì (cùng hash, cùng thời gian), không có cờ nào chọn path renderer. Chỉ Graphite vẽ path này trên GPU (1 worker 13,3 → 6,1 s) nhưng đã bị loại ở vòng 22 vì vẽ sai cảnh hạt.
  - **Việc thừa — tìm thấy nhưng không ăn:** ô đánh dấu frame `#__mk` (8×1 px, đổi màu mỗi frame) nằm chung lớp với nền nên Chromium raster lại 1 tile mỗi frame (909 `RasterTask`, ~0,5 s việc compositor, `PendingTree:waiting` 761 ms). Cho nó lớp riêng (`will-change:transform`) thì cc vẽ bằng ô màu: `RasterTask` 909 → 0, việc tile 517 → 116 ms, `PendingTree:waiting` 761 → 433 ms, hash không đổi. Nhưng A/B xen kẽ 4 worker: reel 6,19 → 6,16 s, `dom-motion` 2,71 → 2,69 s, `canvas` 1,70 → 1,70 s — trong nhiễu vì việc này chạy trên luồng không nằm trên đường găng. **Không giữ** (đúng quy tắc: không nhanh hơn thì không đổi code).
  - **Giữ CPU/GPU:** không thấy chờ đáng kể trong vòng lặp frame (`WaitForGetOffset` chỉ 2 lần lúc khởi tạo; `GpuVSyncThread` "bận" 14,5 s là ngủ chờ vsync, CPU thật 0,39 s).
  - **Bản ghi canvas đi qua IPC:** renderer serialize (`RasterCHROMIUM` 0,27 s) + GPU deserialize (0,49 s) ≈ 6% — cái giá cố hữu của canvas OOP.
- **Tính tất định của reel khi máy chịu tải:** lệch 4/24 lần ở 4 worker trong lúc user dùng máy (trước đó 0/14 khi máy rảnh), mắt không thấy. Hai kiểu, đều là lỗi đã biết từ vòng 34 chứ không phải mới:
  1. frame 362–480 (`67ac9efc`, PSNR thấp nhất 47 dB): đua đường ống canvas-sang-canvas; 240 Hz làm hiếm đi chứ chưa hết.
  2. segment 12–14 s (`bd403fb3`, 53,5 dB): ngay frame đầu segment, mép trên số "900" cỡ 230 px lệch ≤ 4 mức xám (chữ SDFT).
  - Đã bác: thời gian chờ purge atlas 5 → 60 ms (vẫn 2/16); lịch chia segment (lần lệch có lịch giống hệt lần đúng); tải CPU giả 3 luồng (0/8). Chưa sửa: cần một vòng riêng.
- **Kết luận:** với Ganesh trên D3D11, khoảng một nửa việc của luồng GPU trên reel là Skia tô path bằng CPU, và engine không có công tắc nào đổi được mà vẫn giữ trùng byte. Trần này chỉ vượt được bằng Graphite (khi Chromium sửa lỗi vẽ) hoặc trang vẽ hạt bằng WebGL.

### Vòng 50 — Backend CPU cho Linux/macOS/Colab: đi theo từng byte trên đường không GPU (`8b27ba7`, `23fb6dd`)

- **Bối cảnh:** máy đo là VM Linux x86_64 4 nhân, không GPU, Ubuntu 24.04, ffmpeg 6.1 chỉ có libx264. Đường D3D11/NVENC không chạy được ở đây nên có thêm backend CPU, được chọn tự động khi không phải Windows hoặc khi đặt `SEEK2MP4_BACKEND=cpu`. Chromium chạy OSR phần mềm (`offscreen: true`, SwiftShader cho WebGL), ảnh lấy qua `paint` rồi `toBitmap()`. Phần cộng subframe và pack YUV viết bằng WASM SIMD (`electron/cpu-acc.cjs`, cùng interface với addon native), sau đó pipe sang ffmpeg. Chi tiết dành cho người dùng nằm ở [cpu-backend.md](cpu-backend.md).
- **Câu hỏi của user:** cùng ba câu hỏi gốc ("có byte nào bị chuyển qua nhiều nơi", "có gì bị kẹt", "có gì thừa"), nhưng áp cho đường CPU.
- **Cách đo:** dùng delta `/proc/stat` cho wall và user/sys. Không dùng `RUSAGE_CHILDREN` vì nó bỏ sót các tiến trình Electron (chúng bị kill chứ không được `wait`). Ngoài ra dùng micro-benchmark Electron riêng (`toBitmap`, `getBitmap`, `crop`) và đếm page fault mỗi lần gọi.
- **Máy bão hoà CPU:** lúc capture, 3,5/4 nhân bận (3 worker). Mỗi frame 1080×1921 BGRA tốn khoảng 48 ms CPU, trong đó sys chiếm 29%:

| Chặng | CPU/frame | Gỡ được không |
| --- | --- | --- |
| x264 `veryfast` | ~14 ms | Chỉ khi đánh đổi: `superfast` còn 10,4 ms nhưng file to gấp 2,9 (1.183 KB so với 407 KB); `medium` tốn 34 ms |
| Electron copy hai lần vào buffer 8 MB mới (backing store OSR, rồi `toBitmap`) | ~9–10 ms, phần lớn là page fault (~2.026 fault mỗi copy) | Không, nếu không vá Electron (xem việc bỏ ngỏ) |
| Compositor và raster phần mềm của Chromium | ~10 ms | Không |
| `u8.set` vào WASM (0,78 ms) và `pack_bgra` (2,3–2,7 ms) | ~3,5 ms | Đã bị giới hạn bởi tính toán; viết lại tiết kiệm dưới 1 ms |
| Pipe sang ffmpeg, GC V8 (~54 lần Mark-Compact mỗi 300 `toBitmap`) | ~1,5 ms | Không đáng |

- **Đường đi của byte:** viz shared memory → (copy 1) `backing_` của Electron → (copy 2) Buffer của `toBitmap` → (copy 3) bộ nhớ WASM → pack YUV → ring → pipe. Copy 1 và 2 cấp phát mới mỗi frame. Buffer 8 MB vượt ngưỡng direct-map của PartitionAlloc, nên mỗi lần cấp phát đều `mprotect` commit lại và kernel phải zero-fill từng trang khi chạm lần đầu. Đó là nguồn của phần sys time.
- **Đã sửa (`23fb6dd`):** mỗi lần `render` từng chạy lại probe nvenc/qsv/amf (spawn ffmpeg) dù `setup` đã probe rồi. Giờ `setup` lưu kết quả, với khoá gồm đường dẫn, kích thước và mtime của ffmpeg, cộng driver: fingerprint GPU trên Windows, `/dev/nvidiactl` trên Linux. Đặt `SEEK2MP4_ENCODER_PROBE_CACHE=0` để tắt. Kết quả: 4,93 → 4,85 s, md5 không đổi.
- **Đã sửa (vòng này):** số worker mặc định của backend CPU luôn chừa một nhân cho x264, kể cả khi encoder là phần cứng qua ffmpeg (`h264_nvenc` trên Colab GPU, QSV, AMF). Mô phỏng trên 2 nhân (`taskset -c 0,1`, dùng ffmpeg giả encode ở 64×112 để encoder gần như miễn phí, clip 6 s 1080×1920@60):

| Cấu hình | Wall |
| --- | --- |
| x264, w=1 | 9,20 / 9,74 s |
| encoder gần miễn phí, w=1 (công thức cũ) | 7,80 / 8,16 s |
| encoder gần miễn phí, w=2 (công thức mới) | 5,66 / 6,50 s |

Giờ chỉ chừa nhân khi `encoder === 'x264'` và không blur. Trên VM 4 nhân với encoder mô phỏng: 4 worker, 3,86 s. Với x264 vẫn là 3 worker, 4,91 s, không đổi.

- **Tuỳ chọn ngoài code:** đặt Transparent Huge Pages `always` làm số fault giảm một nửa (1.013 mỗi lần gọi), sys 5,07 → 3,9 s, render nhanh hơn ~5%, output không đổi. Đây là cấu hình cho cả máy nên chỉ ghi vào docs, tool không tự bật.
- **Benchmark cuối** (VM 4 nhân, `dom-motion`, mỗi cấu hình trung bình 3 lần, so với Playwright 6 trình duyệt cùng libx264): 6 s 7,61 → 4,85 s (1,57×); 12 s 14,08 → 8,67 s (1,62×); 2 s `sub=8` 17,00 → 7,23 s (2,35×); 2 nhân 12,81 → 8,48 s (1,5×).
- **Một lần chẩn đoán sai đáng nhớ:** có lúc Electron treo mà không chạy JS, trông như lỗi watchdog hoặc tiến trình mồ côi. Thực ra nguyên nhân là lệnh `sed` theo số dòng khi instrument đã nhân đôi dòng `wc.on('paint'` trong `worker.cjs` và gây lỗi cú pháp. Bản sửa deadline 5 s đã bị bỏ vì lỗi đó không có thật. Từ đó instrument chỉ làm bằng thay chuỗi duy nhất, hoặc bằng code được gate qua biến môi trường.
- **Kết luận:** trên máy CPU, engine đã gần chạm trần. Muốn nhanh thêm đáng kể chỉ còn hai cách. Một là bỏ hai copy trong Electron, việc này cần vá Electron (mục 8). Hai là đánh đổi chất lượng encode.

### Vòng 51 — Colab thật qua `colab ssh`: runtime CPU và T4, WebGL trên GPU NVIDIA (`f81ca90`)

- **Bối cảnh:** đo trên Colab thật (image `20261216`) bằng colab-cli 0.8.1, đăng nhập tài khoản tạm, chạy job nền qua `colab ssh` (`nohup setsid`) vì `colab exec` mất kết nối khi job dài. Hai runtime:
  - CPU: 2 vCPU = 1 nhân Xeon 2,2 GHz có HT (AVX2), 12,7 GB.
  - T4: 2 vCPU = 1 nhân Xeon 2,0 GHz có HT (AVX-512), Tesla T4, driver 580; `h264_nvenc` của ffmpeg chạy được vì `libnvidia-encode` nằm ở `/usr/lib64-nvidia`.
  - Cả hai có sẵn Node 22.23 và ffmpeg 6.1, nên dự đoán ở vòng 50 rằng "Node trên Colab quá cũ" là sai. `npx -y github:TongDucThanhNam/seek2mp4 setup` pass trong 30 s mà không cần `apt`.
- **Số đo chính** (1080×1920@60, mặc định, so với Playwright 4 trình duyệt + libx264 trên cùng runtime):

| Trang | Runtime CPU | T4 | Playwright |
| --- | --- | --- | --- |
| `dom-motion` 6 s | 24–31 s (TB 28,2) | 15–17 s | CPU 45–49 s (1,7×); T4 34–36 s (2,2×) |
| `dom-motion` 2 s `sub8` | 35–38 s | | CPU 100 s (2,7×) |
| `webgl.html` 4 s | | 18–19 s (SwiftShader: 298 s) | T4 269 s (14×) |
| three.js 4 s | | 18 s (SwiftShader: 63 s) | baseline lỗi: trang gán `seek` sau khi bundle tải |
| PixiJS 4 s | | 18 s (SwiftShader: 69 s) | |

- **Máy bão hoà với 1 worker** (96–98% bận). 2 worker hoặc đổi độ dài segment không nhanh hơn; nhiễu giữa các lần chạy khoảng ±15%, nên mọi A/B phải xen kẽ và lặp lại.
- **CPU mỗi frame, runtime CPU:** x264 ~50 ms, tiến trình browser Electron ~40 ms (một nửa là sys: page fault ~3 µs mỗi cái, ~4.480 fault/frame), GPU process ~15 ms. Trên T4, NVENC gỡ phần x264 nên clip 6 s từ ~28 s xuống ~16 s.
- **WebGL trên GPU NVIDIA (đã sửa, `f81ca90`):** Chromium trên Linux không tự dùng GPU NVIDIA trong container Colab vì glvnd chỉ đăng ký Mesa (`50_mesa.json`) và driver nằm ngoài đường dẫn thư viện. Cách làm: ANGLE `--use-angle=gl-egl`, thêm `/usr/lib64-nvidia` vào `LD_LIBRARY_PATH` của tiến trình Electron, và viết file vendor glvnd `10_nvidia.json` vào thư mục tạm rồi trỏ `__EGL_VENDOR_LIBRARY_FILENAMES` vào đó. Không sửa gì trên máy.
  - Ba chế độ đã đo:

| Chế độ | `dom` 2 s | `webgl` | Tất định |
| --- | --- | --- | --- |
| SwiftShader + compositor phần mềm (mặc định cũ) | 7,3 s | 298 s / 4 s | Có |
| GL đầy đủ (WebGL + compositor trên GPU) | 4,9 s | 9 s / 4 s | **Không**: ~4% frame mất canvas WebGL, md5 khác giữa các lần chạy, PSNR 20–28 dB ở frame hỏng |
| WebGL trên GPU + `--disable-gpu-compositing` (chọn) | chậm hơn SwiftShader (`dom` 6 s: 23–25 s so với 15 s) | 18 s / 4 s | Có: trùng byte giữa các lần chạy và số worker, 0 frame dưới 35 dB so với SwiftShader |

  - Chế độ được chọn chậm hơn ở trang không WebGL vì thêm một bản copy 8 MB mỗi frame từ GPU về bộ nhớ (fault ở browser tăng gấp đôi, GPU process thêm 1,6 triệu fault). Vì vậy nó chỉ bật khi `setup` đã kiểm chứng renderer phần cứng và trang (HTML hoặc script local nó tải) có dấu hiệu WebGL. Trang không WebGL giữ SwiftShader và cho ra đúng các byte cũ (`dom` md5 `5518e50c`, `canvas` `ca90eaab` trên T4).
- **Một thay đổi đã gỡ lại:** x264 1 luồng khi máy có ≤ 2 nhân vật lý. Lần đo xen kẽ đầu cho 25,7 s so với 30,8 s, nhưng A/B sạch trên cùng code bằng `SEEK2MP4_X264_THREADS` không cho khác biệt: con số đầu là nhiễu. Đã revert trước khi commit.
- **Kết luận:** trên Colab tốc độ do một nhân vật lý quyết định. T4 giúp ở hai chỗ: NVENC thay x264, và WebGL chạy trên GPU (3,5–16× so với SwiftShader). Capture vẫn bằng CPU vì đường zero-copy dựa trên D3D11.

### Vòng 52 — Đo theo tầng trên 0.2.1: VM Linux 4 nhân, Colab CPU, Colab T4

- **Câu hỏi:** đường Linux/CPU và Colab đã hết bottleneck chưa? Mỗi kết luận phải có số đo ở nhiều tầng, không chỉ wall-time.
- **Công cụ:** `tmon.py` lấy mẫu `/proc` 20 lần/giây cho cả cây tiến trình, cộng CPU theo loại tiến trình và theo tên thread. Kết quả được đối chiếu với delta `/proc/stat` của cả máy. Trên máy 2 vCPU, chính bộ đo tốn 20–38 ms/frame. Vì vậy trên Colab chỉ dùng tỉ lệ giữa các tiến trình, còn quyết định scaling dựa trên lần chạy không có monitor. Một lần đo `sysdelta.py` cho thấy không có tiến trình nào có sẵn trên máy tiêu CPU trong lúc render.
- **Các tầng trên VM 4 nhân** (`dom-motion` 6 s 1080×1920@60, mặc định 3 worker):
  - L1: máy bận 92%; trừ 0,6 s khởi động và mux thì gần kín 4 nhân.
  - L5: 1/2/3/4 worker cho 6,7/5,1/4,9/5,2 s, md5 giống nhau. Đây là giới hạn thông lượng: 52 ms CPU/frame × 360 / 4 nhân = 4,7 s.
  - L2: x264 19,9 ms; browser Electron 19,3 ms (56% sys, 4.619 fault/frame, là hai bản copy 8 MB); Viz 5,3 ms; renderer 4,3 ms. Không thread nào vượt 37% wall.
  - L4: encode riêng **đúng các frame nguồn** (chặn bằng `tee` trong wrapper `--ffmpeg`, output vẫn trùng md5) tốn 20,5 ms/frame, bằng con số trong lúc render. Đường ffmpeg không có overhead ẩn. Encode lại frame đã decode chỉ tốn 15 ms vì mất nhiễu dither: so sánh như vậy là sai.
  - CRC32 thêm ở 0.2.1: 0,25 ms cho 3,1 MB (12,6 GB/s trong Node của Electron), và chỉ chạy cho 2 frame đầu mỗi segment có chuyển động.
- **Dither:** cổng đo tạm `SEEK2MP4_DITHER=0` (không commit).
  - `dom-motion`: wall −12%, file 1,81 → 1,00 MB.
  - Film SVG thật: wall −7%, file −20%.
  - Gradient tối 1920 px: dải phẳng dài nhất 28 px khi có dither, **110 px** khi không, thấy rõ sọc. Đây là đánh đổi chất lượng, giữ mặc định.
- **Grain feTurbulence của trang** (`mix-blend-mode: multiply`, phủ toàn khung): bị raster lại mỗi frame, tốn 13,5 ms/frame (19% CPU). Bỏ grain thì wall 6,85 → 5,56 s. `will-change: transform` chậm hơn (8,07 s): blend chuyển sang Viz phần mềm, thêm 22 ms và 4.600 fault/frame. Đây là chi phí của trang, tool không xử lý chung được.
- **Colab** (image `20261217`):
  - Image mới thiếu thư viện GTK của Chromium. `setup` báo `libatk-1.0.so.0` thiếu kèm lệnh `apt-get` (khoảng 20 s, tên gói `t64`). Docs đã cập nhật.
  - CPU runtime (1 nhân EPYC có HT): bận 97%. 1 và 2 worker 14,97 và 14,75 s. x264 34,7 ms, browser 21 ms, Viz 8,5 ms, renderer 4,8 ms mỗi frame.
  - T4: browser 30 ms (copy), Viz 12 ms, ffmpeg `h264_nvenc` 12 ms (66% sys), renderer 6 ms. Khi NVENC đã gỡ x264, hai bản copy của Electron thành khâu lớn nhất (khoảng một nửa CPU của cây tiến trình). Vá Electron (mục 8) là đòn bẩy lớn nhất còn lại trên T4.
  - WebGL trên T4: browser 51 ms (8.913 fault/frame, thêm một copy đọc từ GPU về), Viz 46 ms.
- **Kết luận:** trên ba máy, tool không còn overhead gỡ được mà không đánh đổi. Phần còn lại là: x264 (preset), dither (banding), hai bản copy trong Electron (cần vá Electron), và chi phí do chính trang gây ra.

### Vòng 53 — `seek2mp4 bench` chuẩn trên Linux và Colab; bench chọn sai số worker

**Câu hỏi.** Tài liệu chưa có số `seek2mp4 bench` (reel canvas 15 s 1080p60) nào cho Linux/Colab, nên không so được máy CPU với máy Windows GPU bằng cùng một thước đo.

**Đo** (cold, mặc định, cài như user: `npm i github:...#11814c6` + `setup`):

| Máy | Workers | Encoder | Wall | Realtime |
| --- | --- | --- | --- | --- |
| VM 4 vCPU Xeon 2.3 GHz | 3 | libx264 | 21.9 s (20.9–22.9, 6 lần) | 0.68x |
| Colab CPU (1 nhân, 2 HT) | 1 | libx264 | 127 s (124–132, 3 lần) | 0.12x |
| Colab T4 (1 nhân, 2 HT) | 2 | h264_nvenc qua ffmpeg | 84 s (82.7–86.2, 3 lần) | 0.18x |

Reel là ca khó nhất cho CPU: `seek avg` (thời gian trang tự vẽ một frame, raster phần mềm) là 24 ms/frame trên VM và ~90 ms trên Colab, chưa tính copy và encode. T4 chỉ gỡ được x264 (127 → 84 s); vẽ trang và 2 bản copy vẫn ở trên 1 nhân CPU.

**Lỗi tìm ra: `scripts/bench.mjs` tự tính số worker bằng công thức GPU** (không truyền `backend`, `subframes`, và lấy encoder từ `caps.nvencAvailable`, vốn chỉ đúng với Direct NVENC trên Windows). Hậu quả: bench chạy ít worker hơn `render`: VM 2 thay vì 3, T4 1 thay vì 2. A/B xen kẽ trên VM: w=2 trung bình 23.0 s, w=3 trung bình 21.5 s (3/3 cặp w=3 nhanh hơn, ~6%). Trên T4: w=1 84.8 s (8 lần), w=2 84.2 s (3 lần), trong nhiễu.
Sửa: bench không tự tính nữa, để `render()`/`createRenderer()` chọn (chúng biết encoder thật sau khi probe ffmpeg); dòng `Result` in số worker đã dùng. Test mới trong `test/cpu-backend.test.mjs` so số worker của `bench` với `render` cùng clip: fail trên code cũ (2 vs 3), pass sau khi sửa.

**Baseline Playwright trên reel (VM):** `baseline-playwright.mjs` 1920x1080@60 15 s, libx264 QP 14: 6 browser 32.0/33.0/33.0 s (4 browser: 35.0 s) so với seek2mp4 21.9 s → 1.49x. Playwright tốn 55 ms seek + 88 ms screenshot mỗi frame. Chưa chạy baseline reel trên Colab.

**Phụ:** file NVENC lớn hơn nhiều ở QP 11 mặc định (118 MB so với 35 MB của x264 CRF 16 trên reel này).

### Vòng 54 — Bench RTX 5060 với 0.2.2; giới hạn worker cho clip ngắn không tính subframe

**Dữ liệu.** Người dùng đo lại toàn bộ trên RTX 5060 desktop (i5-12400F, driver 617.42) với bản npm 0.2.2: corpus 5 trang × w1/w2/w4 × Ganesh/Graphite, các chế độ của reel, QP, encoder, Playwright 1.66.1 (Chromium 161) cùng PSNR. Số đã đưa vào [benchmarks](benchmarks.md#current-numbers-rtx-5060-desktop).

**Lệch so với 0.1.1 trên cùng máy, cùng trang (`dom-motion` 6 s 1080x1920@60, QP 14, cold, thời gian renderer tự báo):**

| | 0.1.1 | 0.2.2 |
| --- | --- | --- |
| Không blur | 1,07 s | 0,87 s |
| `--nvof` | 1,18 s | 0,91 s |
| `--subframes 8` | 2,25 s | **3,04 s** (+35%) |

**Nguyên nhân** (từ log: `Rendered 360 frames (3 segments, 2 workers, ...)`): Vòng 38 thêm giới hạn worker cho render một lần (`<= 4 s → 1`, `<= 8 s → 2`) vì mỗi worker thêm tốn 150–200 ms khởi tạo D3D11/NVENC tuần tự. Vòng 38 chỉ A/B ở `sub=1`. Với `--subframes 8`, clip 6 s là 2.880 lần capture; giới hạn 2 worker (thay vì 3 như 0.1.1) làm chậm đi ≈ 3/2 lần phần capture, khớp với 2,25 → 3,04 s.

**Sửa (`src/index.ts`, `computeDefaultWorkers`):** giới hạn tính theo khối lượng capture, `duration × subframes` (`--nvof` đến đây với `subframes = 1`): clip 6 s `sub=8` = 48 s capture → giữ mặc định phần cứng. `sub=1` không đổi nên các số của Vòng 38 giữ nguyên. Segment vẫn 2 s. Test đơn vị mới fail trên code cũ (trả 2), pass sau khi sửa.

**Đo lại trên RTX 5060** (người dùng cài `main` ở `68ee119` từ GitHub, `dom-motion` 6 s 1080x1920@60 QP 14, 3 lần mỗi chế độ, thời gian renderer tự báo):

| Chế độ | Worker | 3 lần | Median | So với Playwright (JPEG 4,52 s, blur 27,77 s) |
| --- | --- | --- | --- | --- |
| Không blur | 2 | 0,90 / 0,90 / 0,88 s | 0,90 s | 5,0× |
| `--subframes 8` | **3** | 1,96 / 1,92 / 1,92 s | **1,92 s** | 14,5× (0.2.2: 9,1×; 0.1.1: 12,2×) |
| `--nvof` | 2 | 0,90 / 0,90 / 0,91 s | 0,90 s | 31× |

Không blur và `--nvof` cho cùng SHA-256 với 0.2.2. README, biểu đồ và video intro đổi sang 5× / 14,5× / 31×.

**Sửa lại một câu sai của chính vòng này:** bản đầu ghi "không đổi byte đầu ra" cho `--subframes 8`. Sai: trên đường GPU, `--subframes 8` chưa bao giờ lặp lại được byte trên trang này. Ba lần chạy 0.2.2 cùng cấu hình cho ba file khác nhau (2.616.737–2.619.588 byte); file của `main` (3 worker) so với một file 0.2.2 (2 worker): PSNR trung bình 56,85 dB, frame tệ nhất 46,14 dB. Không blur và `--nvof` thì lặp lại đúng byte. Phép tích lũy subframe trên GPU (`kAccumCsHlsl`) cộng số nguyên nên không phụ thuộc thứ tự; vậy khác biệt nằm ở chính các capture subframe. Hai giả thuyết, chưa kiểm chứng: (a) bộ nhớ đệm raster của Ganesh mang lịch sử từ segment trước của cùng worker, mà segment nào vào worker nào thì tùy thời điểm (3 segment, 2 worker; điểm yếu: không blur cũng 3 segment, 2 worker mà vẫn trùng byte); (b) thỉnh thoảng một subframe nhận nhầm một paint cũ. Phân biệt bằng: chạy `--subframes 8 --workers 1` nhiều lần (nếu trùng byte thì nghiêng về (a)), và PSNR theo từng frame giữa hai file khác nhau (khác biệt rải đều thì nghiêng về (a), dồn vào vài frame thì nghiêng về (b)). Cần máy Windows có GPU NVIDIA.

**Kết quả thí nghiệm đó (người dùng chạy trên RTX 5060, `68ee119`, 3 lần mỗi cấu hình):** 1 worker `befb0182cf30` ×3; 3 worker `befb0182cf30` ×3 (trùng 1 worker); 2 worker `8ec3731c6d51`, `90c6627e660a`, `8ec3731c6d51`. Hai file 2 worker chỉ khác ở frame 318–359 (42/360 frame; 59,37 dB trung bình, 48,71 dB tệ nhất); 2 worker so với 3 worker: frame 319–359 (56,85 / 46,14 dB). Cả (a) lẫn (b) đều sai: 1 worker vẽ cả 3 segment mà vẫn trùng 3 worker (không phải lịch sử), và sai khác dồn ở đuôi segment cuối chứ không rải rác (không phải paint cũ). Thủ phạm khớp nhất: **cooperative straggler rendering** (`selectCoopStealTarget`, `src/pool.ts`). Với 2 worker và 3 segment, worker xong trước sẽ lấy nửa số frame còn lại của segment cuối: `target = start + done + ceil((120 − done) / 2)`; `done = 36` cho 318, `done = 37` hoặc 38 cho 319, đúng hai điểm tách quan sát được, và điểm tách phụ thuộc thời gian nên đổi giữa các lần chạy. Chế độ này chỉ bật trên đường GPU với NVENC và blur subframe thật (`coopAllowed`), và chỉ khi frame đủ chậm (≥ 800 ms còn lại), nên không blur và `--nvof` không bị. Với 3 worker mỗi worker một segment, không có ai rảnh để giúp. Vì sao frame của helper khác frame của chính worker sở hữu segment thì chưa biết (helper reset compositor ở frame tách chứ không ở đầu segment). Chưa đo: `SEEK2MP4_COOP_STEAL=0` với 2 worker; `--stats` sẽ cho thấy segment cuối xuất hiện ở cả hai worker.

**Phát hiện khác từ bench, chưa hành động:**
- `canvas-reel` w6/w8 nhanh hơn w4 tự động (3,00 / 2,81 s so với 3,58 s); `dom-motion` 24 s `sub=8` tốt nhất ở w6 (4,88 s so với 5,17 s). Trần 4 worker mỗi NVENC engine đặt trên RTX 3060 Laptop; nâng trần cần đo trên nhiều máy.
- `--nvof` trên reel chậm hơn không blur (4,34 so với 3,58 s); `--subframes 8 --atlas` chậm hơn `--subframes 8` (28,72 so với 23,86 s).
- File QP 11 lớn hơn 0.1.0 khoảng 29% (14,7 so với 11,4 MiB) ở cùng phương pháp; chưa rõ vì sao.
- `canvas-reel` Ganesh giờ trùng byte giữa w1/w2/w4 (trên 3060 ở `5c9b24f` thì không).

### Vòng 55 — CPU backend: chữ canvas đổi weight của variable font theo frame phụ thuộc lịch sử worker

**Phát hiện khi render lại intro** (chỉ đổi số trong cảnh tốc độ): 4 worker và 1 worker cho hai hash khác nhau (`9be4…` và `dfe5…`), trong khi bản 42,5 s trước đó trùng byte. PSNR cả video 71,1 dB, frame tệ nhất 50,0 dB. Frame nguồn đầu tiên khác là 1599, đúng lúc chữ `MP4` bắt đầu đổi weight (900 → 140 → 900, `Math.round` nên là số nguyên); phần còn lại của segment khác do x264 lan sai khác qua các P-frame.

**Tái hiện nhỏ** (`seek(t + 26)`, 2 s, `--subframes 8`, 8 segment 0,25 s): `--workers 1` cho `57595…` 4/4 lần; `--workers 2` cho `0261…` hoặc `beaa…` tùy segment nào vào worker nào (`--stats`). Segment khác nhau từ chính frame đầu (I-frame) của nó, nên nguồn khác chứ không chỉ encode. `ctx.reset()` ở đầu mỗi lần vẽ không đổi gì (trang không rò state). Đặt weight cố định 900: 1 và 2 worker trùng byte. Trang tối giản chỉ đổi weight một chuỗi `MP4` (330 px, `expanded`, `--subframes 8`) thì **không** tái hiện được, và trong Chromium của Playwright, `getImageData` của chữ ở một weight không phụ thuộc lịch sử. Vậy cần thêm điều kiện chưa biết (nhiều weight khác nhau trong cùng frame, `measureText`, nhiều font khác cùng lúc). Nghi vấn đầu: bộ đệm font của Chromium (CanvasFontCache, FontCache, HarfBuzz/strike cache) bị đẩy ra theo LRU; chưa kiểm chứng.

**Đã làm:** ghi giới hạn vào [determinism](pages.md#determinism) và FAQ của README, bỏ câu "the same bytes with 1 or 4 workers" khỏi chú thích video intro. **Chưa sửa.**

### Vòng 56 — Windows + Intel iGPU (HD 630): ranh giới segment trên đường ffmpeg; chồng ffmpeg cho QuickSync (`dom-motion` 12 s −8,5%)

**Máy và cách đo.** i3-7100T (2 nhân / 4 luồng, 3,4 GHz cố định, không turbo), Intel HD Graphics 630, 12 GB RAM, Windows 11, ffmpeg 9.1 (gyan.dev), `main` ở `2a2aafc` (0.2.3 + docs). Điều khiển qua SSH; render chạy trong session 1 (desktop đang đăng nhập) bằng scheduled task, vì ở session 0 Chromium không thấy GPU. Bộ đếm `logman` (CPU theo process, GPU Engine theo pid/engine, Private Bytes) ghi song song, ánh xạ PID sang loại process Electron bằng dòng lệnh. Trang `dom-motion` 1080x1920@60, mặc định của máy này: `h264_qsv` (`-preset medium -global_quality 14 -look_ahead 0 -bf 0`), 1 worker, segment 2 s.

**Bước 1–3: nghi ngờ "QSV là trần" và đo trước khi sửa.**

| Đo | Kết quả |
| --- | --- |
| Máy rảnh | GPU ~0%, CPU 7%, tần số 100% |
| `dom-motion` 12 s mặc định (6 segment) | 12,63 / 13,11 s; mỗi segment: capture 1,06–1,16 s (~9 ms/frame), overhead 0,7–1,0 s, drain 1,0–1,4 s. CPU 76–82% của 4 luồng, GPU 3D 47–58%, ffmpeg 3D 10% + VideoDecode 5%. Không khối nào bão hoà |
| Cùng clip, segment 4 s / 12 s (1 segment) | 10,98 / 11,06 s và 10,22 / 10,36 s: **−19%** khi bỏ hết ranh giới, ~0,5 s mỗi ranh giới |
| Encode riêng từ file (360 frame, máy rảnh) | QSV medium 97–111 fps; đầu vào nv12 100–103 fps; `veryfast` 96–97 fps |
| Chi phí cố định mỗi process ffmpeg (1 / 30 / 120 frame) | QSV 380 / 563 / 1.090 ms → **~375 ms khởi tạo** + 6,0 ms/frame; x264 medium ~95 ms + 32,6 ms/frame; `ffmpeg -version` 40 ms |
| Điểm đo tạm trong `worker.cjs` | begin + reset + warm 20–40 ms; capture 1,08–1,17 s; `finishAsyncDrain` chờ ring rỗng **730–850 ms** mỗi segment |

Trong ống, ffmpeg chỉ ăn ~63 fps, trong khi encode riêng được ~100 fps. Capture (~110 fps) chạy trước nên backlog dồn lại; ở mỗi ranh giới, capture đứng chờ ffmpeg cũ ăn hết backlog, rồi ffmpeg mới mất ~375 ms khởi tạo trước khi nhận frame.

**Bước 4: phân loại giả thuyết.**

| Giả thuyết | Đo | Kết luận |
| --- | --- | --- |
| Phần cứng/preset QSV là trần | Encode riêng 97–111 fps, `veryfast` không nhanh hơn | Bác bỏ |
| Cờ khởi tạo QSV rút được ~375 ms | `async_depth 1` cùng init, chậm hơn mỗi frame; `hwupload` dxva2 340 ms; d3d11va lỗi `Could not create the texture (80070057)`; `low_power=1` treo | Bác bỏ: init là cố hữu |
| Chỉ cần spawn ffmpeg mới sớm (chờ process cũ thoát là chỗ tốn) | Spawn song song: 12,40 / 12,31 so với 13,32 / 12,46 s | Bác bỏ: chỗ chặn là capture chờ backlog của ffmpeg cũ |
| Nhiều lệnh ghi pipe cùng lúc (`SEEK2MP4_PIPE_INFLIGHT`, code tạm) | 1: 12,36 / 12,29 s; 4: 12,27 / 12,42 s | Bác bỏ, đã gỡ code |
| 2 worker dùng phần CPU còn trống | 13,99 s (CPU 95%) so với 12,64 s | Bác bỏ: máy 2 nhân đã gần bão hoà |
| Đọc về NV12 (bỏ swscale trong ffmpeg) | swscale yuv420p → nv12: 0,14–0,34 s user + 0,16 s kernel cho 360 frame, ~1 ms/frame trên ~51 ms CPU/frame của cả ống | Đã ổn: tối đa ~2%, không đáng build lại addon |
| **Capture chờ ffmpeg cũ ở mỗi ranh giới** | 730–850 ms mỗi segment; bỏ hết ranh giới nhanh 19% | **Mỏ vàng** |

**Bước 5: sửa (`electron/native-acc.cjs`, `electron/worker.cjs`).** Mỗi process ffmpeg có một "làn" ghi riêng (ring YUV chỉ ghi vào stdin của chính nó, dùng chung pool buffer). Hết segment, frame còn lại được giao cho làn cũ và hàm trả về ngay; segment sau spawn ffmpeg mới (khởi tạo trong lúc ffmpeg cũ ăn nốt backlog) và capture tiếp vào làn mới. `SEEK2MP4_FF_OVERLAP=<n>` là số ffmpeg cũ còn được chạy; mặc định 1 với `h264_qsv` và 0 với encoder khác, còn `h264_nvenc` luôn là 0 (driver NVIDIA consumer giới hạn số phiên NVENC). Khi chồng bật, backlog không còn bị ranh giới chặn: main lên ~830 MB trên clip 12 s. Vì vậy thêm trần `SEEK2MP4_YUV_BACKLOG_MB` (mặc định 256 MB, ~86 frame 1080x1920): vượt trần thì worker giữ ack của frame kế tiếp (`whenBacklogRoom`) cho tới khi ffmpeg lấy bớt. Trần chỉ bật khi chồng bật, nên đường x264, AMF, CPU backend và NVENC giữ nguyên hành vi cũ.

Lỗi gặp khi làm: bản đầu lấy `proc = ff` trước khi process của segment được spawn (spawn bị hoãn khi ffmpeg cũ chưa xong), nên process thật không được theo dõi và segment sau báo `invariant violation: attempted concurrent ffmpeg spawn (live=1, draining=0)` với `SEEK2MP4_FF_OVERLAP=0`. Sửa: gắn process vào làn lúc spawn, và chờ spawn (`lane.spawned`) trước khi đóng input. Làn chỉ chờ spawn khi segment có tham số ffmpeg, nên segment không có ffmpeg vẫn bỏ frame như trước, không treo.

**Bước 6: kiểm chứng.**

- **SHA-256**, `dom-motion` 6 s với `SEEK2MP4_CHROMIUM_ARGS=--disable-gpu-rasterization`: QSV `631B1DAEF79C` 8/8 lần (chồng / không chồng × 1 / 2 worker). x264 `F7B8804DB24B`: đường cũ 13/14 lần, chồng (`SEEK2MP4_FF_OVERLAP=1`) 18/20 lần.
- **Các lần lệch có sẵn từ trước, không do thay đổi này.** Lần lệch của đường cũ khác ở frame 146–239: từ giữa segment 1 tới keyframe kế tiếp. Một lần lệch khi chồng khác ở frame 0–119; I-frame 0 lệch 54,9 dB PSNR, ±1 mức xám rải khắp ảnh. Số frame và keyframe trùng nhau. Dither (`PackParams`) chỉ phụ thuộc `ditherSeed` cố định, không theo chỉ số frame, nên lệch nằm ở chính ảnh BGRA Chromium trả về: thỉnh thoảng một frame khác ±1, rồi x264 lan sai khác qua các P-frame tới hết GOP. Với GPU raster (mặc định) trên HD 630 thì hầu như lần nào cũng khác: 10 lần, 9 file khác nhau, ở cả hai đường. Có thể cùng gốc với các test so byte thỉnh thoảng fail trên CI; chưa kiểm chứng.
- **Bộ nhớ đỉnh** (tổng các process seek2mp4, `dom-motion` 12 s QSV): đường cũ 831 MB (main 473); chồng không trần 1.378 MB (main 828); chồng + trần 256 MB **772 MB** (main 387). x264 với chồng: 1.534–1.975 MB so với 1.155 MB, vì mỗi process x264 ~477 MB. Đây là lý do không bật mặc định cho x264.
- `npm test` trên RTX 3060 Laptop và trên máy Intel: xem cuối vòng.

**Bước 7: đo lại (A/B xen kẽ, 1 worker, QSV mặc định).**

| Clip | Đường cũ | Chồng ffmpeg | Đổi |
| --- | --- | --- | --- |
| `dom-motion` 12 s (6 segment), máy sạch | 12,38 / 12,43 s | 11,35 / 11,34 s | **−8,5%** |
| Cùng clip, lúc kernel bận (xem dưới) | 14,80 / 14,13 / 14,63 s | 13,77 / 13,44 / 13,13 s | −7% |
| `dom-motion` 6 s (3 segment) | 6,55 / 6,53 s | 5,92 / 5,96 s | −9% |
| `motion-reel` 15 s 1080p (8 segment) | 29,49 / 29,57 s | 28,37 / 28,58 s | −3,5% |
| `dom-motion` 2 s `--subframes 8` (1 segment) | 9,51 / 9,46 s | 9,38 / 9,48 s | 0 (không có ranh giới) |
| Fixture `r41-async-raf-turn` 2 s 640x360, segment 1 s (5 lần mỗi bên) | 1,70–1,71 s | 1,39–1,47 s | −16 đến −18% |

Dòng 6 s, reel và blur đo trước khi có trần backlog. Chồng 2 ffmpeg cũ (`SEEK2MP4_FF_OVERLAP=2`) không nhanh hơn 1 (11,27 / 11,76 s). x264 với chồng nhanh hơn (6 s: 16,5 → 13,8–15,2 s), nhưng tốn gấp đôi bộ nhớ ffmpeg và chưa A/B sạch nên để tuỳ chọn.

**Bước 8: phản biện kết luận mới.**

- Đây chưa phải trần của máy. Khi chồng bật, wall ≈ 720 frame / 63 fps, tức thông lượng của ffmpeg trong ống. CPU 80–82% của 4 luồng trên 2 nhân vật lý (hyper-threading) là gần bão hoà. Theo process (tính bằng % một luồng): gpu-process ~60, main ~48 (readback + ghi pipe), ffmpeg ~45, renderer ~40, kernel `System` ~18. Bước lớn tiếp theo là encode zero-copy trên GPU, bỏ readback, pipe và ffmpeg: ước ~110% một luồng trên ~324%.
- Chồng ffmpeg mới lấy lại được khoảng một nửa của mức −19% khi bỏ hẳn ranh giới. Phần còn lại là capture bị trần backlog chặn khi encoder chậm hơn. Trần 256 MB có thể đang tốn tốc độ: trước khi có trần, chồng cho −14% (10,87–10,92 so với 12,56–12,79 s), nhưng hai đợt đo khác nhau và A/B 256 / 4.096 MB bị nhiễu, nên chưa kết luận.
- **Kernel bận theo đợt.** Có những đợt process `System` ăn 50–117% một luồng suốt lúc render (bình thường 14–26%), và render chậm từ 20% tới 2–3 lần (một lần `dom-motion` 12 s mất 35,5 s). Đợt này bắt đầu cùng lúc render và hết khi máy rảnh. Chưa quy được về driver nào: thread của `System` cần SeDebugPrivilege (`Process.EnterDebugMode()`), địa chỉ bắt đầu thread trong bộ đếm `\Thread(*)` bị cắt còn 32 bit, và máy không có WPA/xperf. Một process PowerShell lạ trong session 0 (`-Command -`, ~53% một luồng) cũng làm nhiễu vài đợt đo; đã kill, vẫn chưa rõ ai chạy nó. Mọi so sánh trong vòng này đều là A/B xen kẽ trong cùng đợt.
- Mỗi frame capture chậm hơn một chút vì chạy cùng lúc với ffmpeg cũ đang kết thúc: trên fixture 640x360, frame p50 2,5–2,6 ms so với 2,3–2,5 ms (wall vẫn giảm 16–18%).
- Chỉ đo trên một máy 2 nhân với iGPU đời 2017. Trên CPU 4 nhân trở lên, phần chờ ranh giới có thể lộ rõ hơn (capture nhanh hơn) hoặc bị che (encoder nhanh hơn). AMF chưa đo.

**`npm test`.** RTX 3060 Laptop (đường NVENC; test x264 và CPU backend đi qua code làn mới với chồng tắt): 190 pass, 0 fail, 2 skip. Máy Intel: 174 pass, 2 fail, 16 skip.
- `virtual-time: warm renderer re-renders ... byte-identically` (`cannot rewind from step 88 to 86`): chạy lại 6/6 pass, 3 lần chồng và 3 lần không chồng. Test chập chờn, không do thay đổi này.
- `sameRafTurn ... frame p50 < 2,4 ms`: chồng ffmpeg làm p50 tăng ~0,2 ms (xem bước 8), nên test fail 3/3 khi chồng bật. Test đo thời gian phía trang, nên giờ nó tự đặt `SEEK2MP4_FF_OVERLAP=0`. Nhưng trên máy 2 nhân này, ngay cả hành vi 0.2.3 cũng sát ngưỡng (2,3–2,5 ms; ngưỡng được hiệu chỉnh trên NVENC: 1,5 ms khi đã sửa, 3,2 ms khi hồi quy), nên vẫn có thể fail ở đó: 2/3 lần sau khi đặt biến. Chưa đổi ngưỡng.

### Vòng 57 — Direct QuickSync: encode zero-copy qua Media Foundation trên Intel (`dom-motion` 6 s 8,23 → 4,08 s)

Máy như vòng 56 (i3-7100T, HD 630, driver 31.0.101.2135). Vòng 56 kết luận đường ffmpeg QSV đã gần trần CPU: readback, pipe và ffmpeg tốn ~110% một luồng trên ~324%. Vòng này bỏ cả ba.

**Thiết kế.** Encoder H.264 Media Foundation của driver Intel (`Intel(R) Quick Sync Video H.264 Encoder MFT`, async, nhận D3D11) đọc thẳng vòng texture NV12 mà Direct NVENC đã dùng (`nvTex[10]`) qua `MFCreateDXGISurfaceBuffer`, không copy. Luồng encoder chạy theo sự kiện (`METransformNeedInput` / `HaveOutput` / `DrainComplete`), xuất Annex-B vào cùng `appendAvcc`, nên MP4 trực tiếp, SHM, fMP4, CMAF và mux trong bộ nhớ dùng lại nguyên code của NVENC. QP cố định (`eAVEncCommonRateControlMode_Quality` + `CODECAPI_AVEncVideoEncodeQP`), không B-frame, GOP 250, low latency; `--preset` ánh xạ sang `AVEncCommonQualityVsSpeed` 0 / 50 / 100. Mỗi segment: FLUSH + END_STREAMING + đặt lại media type + BEGIN/START, để byte của segment không phụ thuộc worker nào encode segment trước (chỉ ép keyframe thì lệch 1 byte). Mặc định trên Intel; AMD (AMF qua MFT) chỉ khi `SEEK2MP4_MF=1` vì chưa đo; `SEEK2MP4_MF=0` quay về ffmpeg.

**Kết quả (1 worker, 1080x1920@60, wall gồm cả khởi động CLI).**

| Clip | ffmpeg QSV (0.2.3) | ffmpeg QSV (`SEEK2MP4_MF=0`, 0.2.5) | Direct QuickSync | Playwright x4 |
| --- | --- | --- | --- | --- |
| `dom-motion` 6 s | 8,23 s | 6,73 s | **4,08 s** (4,06–4,52; cùng byte 5/5) | 13,65 s |
| `dom-motion` 2 s `--subframes 8` | 12,89 s | | **8,43 s** | 35,55 s |
| `dom-motion` 12 s | | 12,88–13,15 s | **7,95–8,24 s** | |
| Canvas reel 15 s (`bench`) | 34,9 s | | **26,5 s** (cùng SHA 3/3) | |
| 4 s 720p: Lottie / slides / Three.js | | 2,03 / 1,96 / 2,72 s | 1,43–1,61 / 1,54–1,57 / 2,12–2,16 s | |

`--encoder x264` 6 s: 18,42 → 9,25 s nhờ đổi preset `medium` → `veryfast` trên đường GPU Windows (Playwright + libx264: 15,0 s). `--workers 2` chậm hơn 1 worker ở mọi chế độ (10,5–10,9 s so với 8,6–9,3 s trên 12 s). Preset `fast` ≈ mặc định, `quality` 9,8–10,2 s.

**Chất lượng và dung lượng.** PSNR so với bản lossless bị chặn trên ở ~52 dB vì encoder lossy không giữ được dither của shader. `dom-motion` 12 s: ffmpeg ICQ 14 → 14,8 MB, 50,58 dB, SSIM 0,99198; MF QP 14 → 20,5 MB, 50,90 dB, SSIM 0,99203. QP 12 / 16 / 18: 42,5 / 9,1 / 4,6 MB. QP không đổi tốc độ (bị capture chặn). Reel: 100,9 MB so với 37,0 MB (Direct NVENC: 118 MB). Giữ QP 14 cho khớp NVENC (ưu tiên tốc độ và chất lượng hơn dung lượng); ghi rõ `--qp 18` hoặc `SEEK2MP4_MF=0` trong tài liệu. ICQ qua MFT chưa thử.

**Lỗi tìm thấy khi kiểm chứng.**

1. **Khởi động encoder chậm render ngắn.** `ActivateObject` ~134 ms, D3D manager ~60 ms, media type ~14 ms nằm trên đường init (233–298 ms). Chuyển sang luồng encoder, chạy song song với tải trang: init engine còn ~27 ms (không MF: 25–62 ms). Lỗi kích hoạt vẫn báo rõ ở frame đầu (đã thử bằng hook tạm).
2. **`GPU_MISMATCH` làm khởi động pool hai lần.** Hậu tố renderer mới `+ Media Foundation …` không bị bỏ khi so với gpuCaps đã lưu, nên mỗi render khởi động lại pool (+0,4–0,6 s trên clip ngắn). Sửa `stripRendererFeatures`.
3. **`ProcessInput failed (0x80004005)` ngẫu nhiên.** Bộ test trên Intel fail 4 test với lỗi này; render riêng bằng CLI không tái hiện. Tái hiện bằng 2 vòng render liên tiếp trong cùng process chạy song song: 3/40. Log chẩn đoán (frame, số input / số yêu cầu từ lần reset, thời gian từ lần reset) cho thấy lần nào cũng là frame 1 của segment đầu, sau 1 input và 2 yêu cầu. Nguyên nhân: stream được START lúc kích hoạt rồi FLUSH + START lại ngay ở segment đầu; một `METransformNeedInput` của lần START trước tới sau khi đã xoá hàng sự kiện, nên luồng encoder gửi một frame mà MFT không chờ. Spec nói MFT phải trả `MF_E_NOTACCEPTING`; driver Intel trả `E_FAIL`. Sửa: chỉ START ở segment đầu (không START lúc kích hoạt); các lần reset sau gửi `MFT_MESSAGE_COMMAND_MARKER` trước khi START và bỏ mọi yêu cầu tới trước `METransformMarker` (sau 2 s không có marker thì đếm lại các yêu cầu đã bỏ, để không treo). Sau khi sửa: 0/60, cùng byte và cùng thời gian với trước.
4. **Mux qua ffmpeg mất thông tin màu.** MFT của Intel không ghi VUI màu vào SPS dù output type có `MF_MT_VIDEO_PRIMARIES` / `MF_MT_YUV_MATRIX`. Muxer trực tiếp ghi box `colr` nên không sao; với `SEEK2MP4_MUX=ffmpeg`, file có màu "unknown" và ffmpeg đổi sang RGB theo BT.601 (YUV giải mã trùng nhau, RGB lệch). Sửa: thêm `h264_metadata` (BT.709, limited range) khi mux H.264 của MF qua ffmpeg.

**Kiểm tra video đứng hình trên GPU.** `STATIC_OUTPUT` trước đây chỉ chạy trên đường ffmpeg (hash frame trước khi gửi cho ffmpeg), nên với Direct NVENC một trang player đứng hình ra video tĩnh với exit 0. Giờ một compute shader tính digest 64 bit không phụ thuộc thứ tự (tổng word thấp / xor word cao) của mỗi frame NV12 trong vòng texture; kết quả đọc về qua staging theo slot khi slot quay vòng (không chặn), và dừng ngay khi hai frame khác nhau, nên trang chuyển động chỉ tốn ~2 lần dispatch mỗi segment. `finishNvencSegment` trả `stillFrames` / `stillDigest`, pool gộp như đường ffmpeg. Chạy trên cả Direct NVENC (RTX 3060) và Direct QuickSync (HD 630): trang player đứng hình fail (1 worker; 3 worker 6 segment), `--allow-static` render được, trang đứng 1,5 s rồi mới chạy không bị báo nhầm.

**Lặp lại byte.** `dom-motion` 12 s: ffmpeg QSV 13/14 lần cùng file, Direct QuickSync 20/29. Bật `SEEK2MP4_MF_TRACE=<file>` (hash FNV của từng frame NV12 lúc đưa vào encoder) thì mỗi lần lệch chỉ có 1–2 frame NV12 khác (57–60 dB PSNR), tức lệch từ capture chứ không từ encoder; MF chạy nhanh hơn nên có thể làm lộ chỗ đua này hơn. Chưa tìm ra gốc; ghi vào giới hạn đã biết.

**`npm test`.** RTX 3060 Laptop: 190 pass, 1 fail (`0 electron.exe sau 2 s`: test đếm `electron.exe` toàn máy trong khi `virtual-time.test.mjs` chạy song song; chạy riêng pass). Máy Intel: 175 pass, 2 fail trước khi mở thêm test (so khớp HLSL/WebGL2 vì `SEEK2MP4_NVENC=ffmpeg` không tắt MF — test giờ đặt thêm `SEEK2MP4_MF=0`; `sameRafTurn` 2,4 ms đúng ngưỡng). 7 test trước chỉ chạy với Direct NVENC (mux trực tiếp, preset fast, fMP4 / `-o -`, CMAF, khớp frame reel, bỏ upload GOP, warm renderer) giờ chạy trên mọi encoder trực tiếp và pass trên Direct QuickSync.

### Vòng 58 — Intel sau Direct QuickSync: nút thắt chuyển sang engine 3D, encode low-power (VDENC) (`dom-motion` 6 s 4,08 → 3,49 s)

Máy như vòng 56–57 (i3-7100T 2C/4T, HD 630, driver 31.0.101.2135), `dom-motion` 1080x1920@60, 1 worker. Chạy lại quy trình §2 sau vòng 57, vì §7.4 vẫn ghi "capture là nút thắt" từ trước khi bỏ ffmpeg.

**Đo lại theo khối.** `dom-motion` 12 s, Direct QuickSync (vòng 57): engine 3D 80–90% (process chính ~45%: motion search của encoder trên EU + shader chuyển NV12; GPU process của Chromium ~35%), engine VideoDecode (VDBOX, nơi chạy phần cố định của encoder) ~33%, CPU 62–78%. Tức nút thắt đã chuyển từ CPU sang **engine 3D**: encoder của Intel ở chế độ thường làm motion estimation bằng shader trên chính engine mà Chromium dùng để composite.

**Ranh giới segment tốn ~10%.** Cùng clip, segment mặc định 2 s: 7,4–8,0 s; `--segment-seconds 12`: 6,58–6,7 s. Log thời gian theo segment (worker ghi tạm ra file): begin ~1 ms (segment đầu 160–195 ms vì chờ MFT kích hoạt), reset compositor ~4 ms, warm-up 30–40 ms, chạy ~1.000 ms / 120 frame, finish (drain encoder) ~55 ms; frame đầu mỗi segment 45–70 ms.

**Preset (1 segment 12 s).** fast 6,34 / 6,94 s (3D 82%), balanced 6,98 / 7,39 s (82–87%), quality 7,66 / 7,73 s (90%). Preset chỉ đổi lượng việc trên EU, đúng với giả thuyết 3D là nút thắt.

**Low-power (VDENC).** Gen9 có encoder cố định (VDENC) không dùng EU. Thử trước bằng `h264_qsv` độc lập trên 1.200 frame NV12 có sẵn: veryfast 4,7 s (3D 66%, VideoDecode 54%, 9,7 MB); `-low_power 1` veryfast 3,79 s (3D 26%, VideoDecode 100%, 11,2 MB). MFT của Intel nhận `CODECAPI_AVEncLowPowerEncoder` (`IsSupported` = S_OK, Set/Get khớp). A/B trong seek2mp4, cùng QP 14:

| `dom-motion` 1080x1920@60 | Thường | Low-power | Khác |
| --- | --- | --- | --- |
| 12 s, 1 segment | 7,02–7,15 s, 20,5 MB, 3D 82–87% | 5,81 s, 10,4 MB, 3D 68%, VideoDecode 71% | −17,7% |
| 6 s, segment mặc định, xen kẽ 3 lần | 4,10 / 4,48 / 4,47 s, 10,27 MB | 4,02 / 3,88 / 3,95 s, 5,27 MB | −12% |
| 12 s, segment mặc định, xen kẽ 3 lần | 7,88 / 7,74 / 7,60 s, 20,5 MB | 6,86 / 6,75 / 6,78 s, 10,5 MB | −12,4% |

Chất lượng, 4 s so với bản `libx264 --crf 0`, PSNR Y thường / low-power: fast 50,890 / 50,732 dB, balanced 50,893 / 50,740, quality 50,897 / 50,714; SSIM 0,99379 / 0,99359. Low-power mất ~0,15 dB nhưng chỉ tốn một nửa số byte (fast 6,99 → 3,63 MB). Mặc định bật trên MFT của Intel khi `IsSupported` trả S_OK; `SEEK2MP4_MF_LOWPOWER=0` tắt; nếu encoder từ chối media type khi bật thì đặt lại 0 và thử lại. Byte vẫn lặp lại giữa các lần (hash 6 s và 12 s trùng 3/3).

**Không chờ reset ở đầu segment.** `beginSegment` trước đây chờ luồng encoder reset xong (ở segment đầu là chờ cả MFT kích hoạt, 160–195 ms). Segment trước đã được drain trong `finishNvencSegment`, và FIFO của luồng encoder bảo đảm reset chạy trước frame đầu của segment mới, nên giờ chỉ xếp lệnh reset rồi đi tiếp; lỗi reset vẫn làm hỏng frame của segment đó vì được xếp sau khi xoá lỗi cũ. 6 lần xen kẽ mỗi bên: 2 s median 1,782 → 1,722 s (−3,4%), 6 s 3,725 → 3,625 s (−2,7%), cùng hash.

**Bác bỏ: kích hoạt MFT sớm hơn.** Mốc thời gian (ms từ lúc init engine): device D3D11 xong ~100, tìm encoder (MFTEnum2) ~75 ms, `ActivateObject` ~310 ms, gắn D3D manager ~120 ms, media type ~15 ms; MFT sẵn sàng ở ~625 ms trong khi `beginSegment` đến ở ~325 ms, nên ring 10 texture đầy và frame 11 chờ ~90 ms. Thử tìm và kích hoạt MFT trên một luồng riêng từ trước khi tạo device: `ActivateObject` vẫn tốn ~300 ms (chạy song song với tạo device chứ không biến mất), gắn D3D manager vẫn phải chờ device, MFT sẵn sàng ở ~600 ms. 6 lần xen kẽ: 2 s median 1,732 → 1,708 s (−1,4%), 6 s 3,536 → 3,537 s; không đáng một luồng và thêm đường dọn dẹp, đã gỡ.

**`--workers 2` vẫn chậm hơn.** 12 s: 1 worker 6,72–6,84 s, 2 worker 8,04–8,16 s (CPU 98%).

**GPU rasterization.** Bật lại (`SEEK2MP4_GPU_RASTER=1`) nhanh hơn ~7% (6,27–6,31 so với 6,7–6,8 s) nhưng gần như lần nào cũng ra byte khác trên HD 630 (vòng 56), nên vẫn tắt mặc định.

**Đợt kernel (`System`) đã có tên.** Theo luồng của process `System` (CPU từ `GetThreadTimes`, địa chỉ bắt đầu quy về driver): luồng nóng là `ExpWorkerThread` của ntoskrnl, không phải driver đồ hoạ. WPR sampled profile có stack, giải ký hiệu bằng PDB công khai của ntoskrnl: `ExpWorkerThread → MiRebuildLargePages → MiRebuildLargePage → MiFindContiguousPagesEx → MiTradePage → MiTrimSharedPage → MiTrimSection → MiViewMayContainPage`, ~5,9 s CPU trong một render ~8 s; các luồng của dxgmms2 thêm 2,0 s và 0,8 s. Tức trình quản lý bộ nhớ của Windows đang dựng lại large page (đổi chỗ trang để có vùng liên tục), nhiều khả năng do Chromium cấp phát / giải phóng vùng nhớ GPU lớn liên tục. Mức tải theo cấu hình (% một luồng): mặc định 44–55%, 540x960 15–16%, trang gần tĩnh (`tiny.html`) 18–20%, `SEEK2MP4_MF=0` 84–92%. Privileged time 26–39% tổng CPU, demand-zero fault 11–30k/s. seek2mp4 không điều khiển trực tiếp được; ghi vào §7.4.

**Không làm vì không có cách đo hoặc không có lợi:** ring lớn hơn cho MF (chỉ che ~90 ms một lần mỗi render); ICQ qua MFT (dung lượng, không phải tốc độ; low-power đã giảm một nửa).

**Nguồn của page fault.** Stack kernel trong process người dùng: `MiResolveDemandZeroFault → MiGetPageChain → MiGetLargePagesForChain → MiGetLargePage`, tức Windows 11 lấy trang cho demand-zero fault từ large page, rồi luồng `MiRebuildLargePages` phải dựng lại. Trace không có frame user mode, nên đo theo process. Canvas reel 15 s (bench): GPU process của Chromium 32.877 fault/s (~960 trang, ~3,9 MB mỗi frame), renderer 2.561, process chính của seek2mp4 1.531 (gần bằng tốc độ ghi MP4 vào SHM); `System` 95% một luồng, GPU process 97%, engine 3D chỉ 42%. A/B cờ Chromium trên reel 6 s (fault/s của GPU process, `System`): mặc định 31.838 / 69%; `SEEK2MP4_GPU_RASTER=1` 23.245 / 65% (5,39 so với 5,59 s); `--enable-zero-copy` 32.262 / 85%; `--disable-accelerated-2d-canvas` 3.034 nhưng renderer 84.922, wall 10,0 s. Fault đi theo canvas 2D tăng tốc của Chromium, không theo seek2mp4; không sửa được nếu không vá Chromium.

**Reel và low-power.** Reel 15 s: low-power 27,8 s / 106,0 MB, thường 29,3 s / 105,8 MB (cùng bật `SEEK2MP4_MF_TRACE`), tức chỉ −5% và không nhỏ hơn: reel bị CPU chặn (engine 3D 42–50%). Hash: cả hai chế độ đều ra file khác nhau giữa các lần (bench 0/3 trùng, trước đây 3/3); trace NV12 cho thấy 1–3 trên 900 frame khác nhau *trước* encoder, cùng vị trí ở cả hai chế độ (một lần low-power và một lần thường chỉ khác đúng 1 frame), nên là giới hạn capture của vòng 57, không do low-power.

**Kết quả cuối (CLI, gồm khởi động; 1 worker).**

| Clip | 0.2.3 | Vòng 57 | Vòng 58 | So với Playwright x4 |
| --- | --- | --- | --- | --- |
| `dom-motion` 6 s 1080x1920@60 | 8,23 s | 4,08 s | **3,49 s** (3,47–3,94; cùng byte 5/5) | 3,91x (13,65 s) |
| `dom-motion` 12 s | | 7,95–8,24 s | **6,38–6,90 s** (cùng byte 2/3) | |
| `dom-motion` 2 s `--subframes 8` | 12,89 s | 8,43 s | **7,95 s** (7,89–8,48) | 4,47x (35,55 s) |
| Canvas reel 15 s (`bench`, wall nội bộ) | 34,9 s | 26,5 s | **26,5 s** (26,2–26,6) | |
| 4 s 720p: Lottie / slides / Three.js | | 1,43–1,61 / 1,54–1,57 / 2,12–2,16 s | **1,34–1,35 / 1,26–1,27 / 1,86–2,12 s** | |

Profile cuối, `dom-motion` 12 s (6,64 s): engine 3D 59%, VideoDecode (VDENC) 56%, CPU 77% của 4 luồng (GPU process 81%, renderer 80%, process chính 63%, `System` 48% một luồng; parsecd của máy 10%). Không engine GPU nào đầy; CPU 2 nhân / 4 luồng gần trần (HT không cho thêm gấp đôi). `npm test`: RTX 3060 Laptop 191 pass, 0 fail; Intel 182 pass, 2 fail (hai test đo thời gian đã biết: `sameRafTurn` 2,49 ms, `j-js-error` 2,56 s).

### Vòng 59 — Byte khác nhau trên CI Linux: lookahead thread của libx264 (đúng 1 macroblock)

Test `compositeTransforms:false w=2 must match w=1 byte-for-byte on dom-motion` fail khoảng 1/10 lần chạy CI Linux. Hai lần fail ở hai ngày khác nhau ra **cùng một hash sai** (`dc2a211dea2a`, w=2) so với hash đúng `bb577f3b191e`.

**Tái hiện.** Lặp riêng cặp render w=1/w=2 (cả chuỗi render của test, có và không có cache Chromium) trên runner: 0/540 lệch. Lặp cả `node --test` trên 10 runner song song, mỗi runner 48 phút, và giữ file khi lệch (`DEBUG_OUT`): 1 lệch trên 138 lần chạy bộ test, cùng hash sai. Trên Windows (backend CPU, x264) 44/44 trùng, kể cả khi ghim 2 CPU.

**Lệch ở đâu.** Frame 49 (frame thứ 19 trên 30 của segment 1): 43 pixel, chênh tối đa 2 mức (PSNR 76,6 dB), gói trong đúng một macroblock 16×16 (x 304–319, y 64–79); frame 50–59 khác theo vì P-frame. Không phải frame cũ (PSNR so với frame 48/50 chỉ ~16 dB).

**Trước hay sau encoder.** Ghi mọi frame YUV đưa vào ffmpeg (biến môi trường tạm trong `native-acc.cjs`) và lặp render w=2 năm lần mỗi lần chạy bộ test: 2 lần lệch, cả hai **0/120 frame YUV khác**, mp4 vẫn là `dc2a…`. Tức capture đúng, lệch nằm ở ffmpeg/libx264. Đường pipe an toàn: buffer chỉ trả về pool sau callback của `write`.

**libx264 với cùng input.** Encode lại 30 frame YUV của segment 1 bằng đúng tham số (`veryfast`, CRF 16, `-threads 2`), ffmpeg 6.1.1 của Ubuntu, 4 vCPU, 6 tiến trình bận CPU chạy nền:

| Biến thể | Kết quả |
| --- | --- |
| Mặc định, từ file (800 lần) hoặc stream có nghỉ giữa các frame (2.000 lần, 1.200 lần khi máy bận) | cùng hash |
| Mặc định, stream liên tục, máy bận | `a38c…`, **0–0,5% ra `537d…`** tùy máy (29 lần trên 16.200) |
| `sync-lookahead=0` | **luôn `537d…`** (21.000/21.000) |
| `weightp=0` | `bfe1…`, đôi khi `b004…` |
| `weightp=0:sync-lookahead=0` | luôn `b004…` (12.000/12.000) |
| `-threads 1` | 1.200/1.200 cùng hash |
| `sliced-threads=1` | 3.000/3.000 cùng hash |
| `threads=3:sync-lookahead=0` | 9.000/9.000 cùng hash |

Lookahead thread của x264 quyết định loại frame và QP cho `rc-lookahead` frame cuối (10 với `veryfast`) tùy lúc nó thấy hết input; thỉnh thoảng nó ra đúng quyết định của chế độ lookahead đồng bộ. Khớp với chỗ lệch bắt đầu ở frame 19/30. Trên Windows (ffmpeg 9.1) không bắt được lần nào trong 144 lần, nhưng cùng cơ chế.

**Chọn cách sửa: tốc độ khi x264 là nút thắt.** Encode thuần, 2 encode cùng lúc (như 2 worker), trung vị:

| Máy | Clip | `-threads 2` (cũ) | `sync-lookahead=0` | `threads=3` + `sync-lookahead=0` | `sliced-threads` | `-threads 1` |
| --- | --- | --- | --- | --- | --- | --- |
| Runner 4 vCPU (3 máy) | 1080x1920, 120 frame | 1,07–1,22 s | +9–10% | +5–7% | +9–11% | |
| Runner 4 vCPU (3 máy) | 720p, 180 frame | 0,66–0,76 s | +8–12% | +5–8% | +10–11% | |
| i3-7100T | 1080x1920 | 1,79 s | +16% | +11% | +6% | |
| i3-7100T | 720p | 1,53 s | +8% | +5% | +6% | |
| RTX 3060 Laptop, render GPU `--encoder x264` (nhiễu) | 1080x1920 6 s | 4,61–4,65 s | 5,53 s | 4,79 s | 4,67–5,04 s | 6,03 s |

Render nguyên clip trên backend CPU (runner, 1080x1920@60 6 s, 4 lần xen kẽ): cả bốn biến thể trong ±1% (5,47–6,23 s), vì x264 không phải nút thắt ở đó. Slice tăng dung lượng ~1%; `threads=3` + `sync-lookahead=0` giữ nguyên dung lượng. Ship `-threads 3 -x264-params sync-lookahead=0` cho mọi preset; unit test giữ tham số này. Sau khi sửa: w=1/2/4 cùng byte trên Windows (backend CPU, x264).

### Vòng 60 — View Transitions lệch 1 frame khi máy bận (CI macOS, w=2)

**Triệu chứng.** Sau khi sửa x264 (vòng 59), CI macOS fail một lần ở test `View Transitions ... w1 == w2`. Lặp cả bộ test trên 3 runner macOS (M1 ảo, 3 vCPU) trong 55 phút: 5 lần fail trên 18 bộ test (test này lặp w=2 bốn lần mỗi bộ).

**Không phải x264.** Encode lại 60 frame YUV của fixture bằng ffmpeg 9.1 của Homebrew khi máy bận: tham số cũ 1.200/1.200 cùng hash, tham số mới 1.200/1.200 cùng hash. Khi test fail, chính **frame YUV đưa vào ffmpeg đã khác**: frame 31–59 của segment 0 (29/120), tức toàn bộ khoảng chuyển cảnh 0,5 s. Worker 1 của w=2 render đúng segment đó với cùng tham số như w=1, chỉ khác là máy bận hơn.

**Lệch đúng 1 frame.** Mép trái của thẻ ở hàng 190: w1 frame 31→36 = 40, 61, 104, 164, 227, 282; w2 frame 31→36 = 61, 104, 164, 227, 282, 326. Chuyển cảnh của w2 bắt đầu sớm hơn 1 frame.

**Cơ chế.** Trang gọi `startViewTransition` trong rAF của frame 30. Blink chụp trạng thái cũ, chạy callback rồi tạo các animation `::view-transition-*` ở một lần cập nhật rendering của chính nó, không gắn với bước frame của seek2mp4. `virtual-time.cjs` ghim mọi animation mới vào thời gian ảo lúc nó thấy animation lần đầu, và listener `animationstart` gọi `syncWaapi(virtualNow)`. Nếu yêu cầu frame 31 tới đúng lúc, bước 31 chờ `ready` rồi ghim animation vào t31 (frame 31 ở tiến độ 0, giống Chrome thật). Nếu yêu cầu tới trễ (máy bận), `animationstart` bắn giữa hai bước khi `virtualNow` vẫn là t30, và cả chuyển cảnh bị ghim sớm 1 frame.

**Tái hiện trên Windows (backend CPU và Direct NVENC).** Chỉ trì hoãn yêu cầu frame 31 thêm 300 ms: w1 và w2 đều ra `eef88f…` (thẻ ở x=61 tại frame 31) thay cho `bb11cb…` (x=40). Đúng mẫu của CI macOS.

**Sửa.** Khi không ở trong một bước frame, animation `::view-transition-*` mới được giữ ở tiến độ 0 (pause, `currentTime = 0`) và chưa nhận thời điểm bắt đầu; bước frame kế tiếp gán thời điểm của frame đó, như khi yêu cầu tới đúng lúc. Trì hoãn frame 31 thêm 0, 300 và 1.200 ms, w1 và w2: đều `bb11cb…`, trùng byte với output đúng lúc trước khi sửa. Direct NVENC: `b94d1a…` với 0 ms và 300 ms.

**Test.** `SEEK2MP4_TEST_SLOW_SEEK=<t>:<ms>` (chỉ dùng cho test, như `SEEK2MP4_TEST_KICK_COMPOSITOR`) trì hoãn yêu cầu của một frame. Test View Transitions render thêm một lần với frame 31 trễ 400 ms và so byte với lần không trễ: fail trước khi sửa, pass sau khi sửa, trên cả GPU lẫn backend CPU.

**Còn lại.** Bước frame chờ `ready` của chuyển cảnh tối đa 500 ms thời gian thật (tránh treo khi callback chờ timer ảo). Nếu Blink chụp snapshot lâu hơn thế, chuyển cảnh bắt đầu trễ 1 frame. Chưa gặp trên CI.

**Phát hiện phụ, chưa điều tra.** Trong vòng lặp đó, bộ test thứ 5 và 6 trên cả 3 runner chạy 16–17 phút thay vì khoảng 6 phút, và fail thêm ba test khác: `pool.close()` (Node còn sống 12 s sau `render()`), 10 lần render CLI liên tiếp (để lại 10 thư mục tạm) và thời gian `j-js-error`. Các bộ 1–4 không gặp. CI thường dùng một runner mới cho mỗi bộ test nên không gặp; chưa rõ máy ảo bị chậm lại hay có tiến trình bị bỏ lại giữa các bộ test.

### Vòng 62 — macOS trên máy ảo Apple Silicon: capture Metal, VideoToolbox, và lần chờ decode 15 s (`816dc71` … `af642fb`)

Vòng này đo trên một máy ảo, không phải máy Mac thật: Apple M5 Pro (Virtual), `VirtualMac2,1`, macOS 26.6.2 (25G83), 6 CPU, 10 GiB, `kern.hv_vmm_present=1`. `setup` ghi GPU Chromium là `ANGLE (Apple, ANGLE Metal Renderer: Apple Paravirtual device, Unspecified Version)`. Nhánh `cursor/mac-zerocopy-vt-7476`, PR #5. `main` lúc bắt đầu nhánh là `dea0432`. Số của vòng 61 trên `main` (backend CPU Linux) không đo lại ở đây.

Mục tiêu đặt ra: nhanh gấp 100 lần Playwright một trình duyệt, ảnh PNG. Trên máy này, `dom-motion` 6 s 1080×1920@60 mất **48,55 s** với Playwright 1 trình duyệt PNG, nên mốc đó là **≤ 0,49 s**. Bốn trình duyệt JPEG mất **6,84 s**. Ngày 22/12/2026, cùng máy, `auto` của nhánh này render clip đó trong **1,84 s** (2 worker, hash `e97031db379184c038bf706c6fd83ceb626394dab287d0548675b8ac7d0ffafd`). So với Playwright 1 trình duyệt PNG thì nhanh hơn khoảng 26 lần. Mốc 0,49 s chưa đạt.

#### Đường `auto` hiện tại vẫn chưa zero-copy

Trên macOS, Chromium composite bằng Metal và vẽ vào IOSurface. `electron/mac-iosurface.node` vẫn `memcpy` surface đó ra Buffer. Sau đó YUV chạy trên CPU, encode bằng libx264, mux bằng ffmpeg. `auto` không gọi VideoToolbox.

Micro-benchmark `memcpy` một frame BGRA 1080×1920 (8 294 400 byte, 200 lần): **0,132 ms/copy**, khoảng **62,90 GB/s**. Trong một lần đo pipeline, copy thứ nhất median **0,719 ms**, tổng khoảng **138 ms/render**; copy thứ hai **0,142 ms**; copy thứ ba **0,055 ms**. Copy không phải chỗ mất 15 s của trang có `<video>`.

`--stats` vẫn ghi `GPU: CPU (Chromium software compositor, SwiftShader WebGL)` cả khi capture Metal đang bật. Đo lại ngày 22/12/2026 trên `dom-motion` 1 s 540×960@30 vẫn ra đúng nhãn đó. Nhãn này không dùng để kết luận đường nào đang chạy. `electron/cpu-acc.cjs` gắn cứng `CPU_RENDERER_LABEL`.

#### VideoToolbox phần cứng: máy ảo này không có

`VTCompressionSessionCreate` với `RequireHardwareAcceleratedVideoEncoder` trả **OSStatus -12903**. `probeHardware` của addon cũng trả -12903 ở 360×640 và 540×960. `ffmpeg -c:v h264_videotoolbox -allow_sw 0` không tạo được session (`Cannot create compression session: -12903`). `--encoder vt` thoát lỗi, không ghi MP4. Đo lại ngày 22/12/2026: `Encoder "vt" (Apple VideoToolbox) is unavailable: VideoToolbox has no hardware H.264 encoder for 540x960 (OSStatus -12903).` Encoder phần mềm của Apple không được nhận là tăng tốc phần cứng.

Session tạo với hardware *enable* (không require) vẫn mở được. Một probe IOSurface 1080×1920 đo được **183,8 fps** cho 360 frame. Query phần cứng của session đó trả **-12900**. Con số 183,8 fps **không** được tính là encode phần cứng.

Metal NV12 khớp packer CPU: test trong repo khớp ở 64×48, kể cả trung bình subframe. Một lần đo riêng ở 1080×1920 và trung bình 8 subframe cũng **0 byte lệch**. Đó là kiểm tra packer, không phải kiểm tra bitstream VideoToolbox.

Một comment trên PR #5, tài khoản `viettranx`, báo `--encoder vt` chạy được trên máy thật Apple M4 Max, macOS 26.5.1, commit `035033e`. Máy ảo này không đo lại được comment đó. Lúc đo máy còn mở app khác, và comment ghi rõ chưa kiểm bộ test, `<video>`, WebGL, canvas nặng, clip dài, hay hash lặp lại. Số comment báo, median 3–4 lần, 6 s 1080×1920@60, worker mặc định:

| Trang | `main` x264 | PR #5 x264 | PR #5 `--encoder vt` |
| --- | ---: | ---: | ---: |
| `dom-motion` | 2,50 s | 2,02 s | 2,35 s |
| `dom-motion --subframes 8` | 6,19 s | 3,34 s | 2,65 s |
| `effects` | 5,97 s | 3,18 s | 3,15 s |

Giữ `--encoder vt` ở dạng opt-in. `auto` vẫn libx264 để output không đổi byte.

#### Lỗi frame đầu của `<video>` trên capture GPU

Với 2 worker, trang video GPU thỉnh thoảng ra hash `9d3c534ac33adc80` thay vì `8b4b6c1248aa7a8f40cc5ab97563e0009941f55d33346891062b2d7b2b3c4887`. Frame lỗi thiếu vùng video. Ở 60 fps, các lần chạy 2 worker còn mất video ở cặp frame đầu segment. `workers=1` ra hash đúng. Nguyên nhân: segment reset làm mất canvas overlay, lần seek sau bỏ vẽ vì timestamp video không đổi. `035033e` vẽ lại overlay mỗi lần capture. Sau sửa, các lần chạy lại đều `8b4b6c12…`. Thời gian lúc đó vẫn khoảng 15–18 s: sửa hash không sửa lần chờ decode.

#### Chỗ chậm lớn nhất trên máy ảo: chờ VideoToolbox khoảng 15 s

Trang video H.264 local, 540×960, 30 fps, 2 s, 2 worker, trước `af642fb`:

| Cách chạy | Thời gian | SHA-256 |
| --- | ---: | --- |
| Mặc định | 15,50 s và 17,84 s | `8b4b6c12…c4887` |
| `SEEK2MP4_CHROMIUM_ARGS=--disable-accelerated-video-decode` | 0,96 s | cùng hash |
| `SEEK2MP4_VIDEO_DECODER=software` | 15,47 s | cùng hash |
| `workers=1`, mặc định | 15,43 s | cùng hash |
| `dom-motion` 3 s, không có `<video>` | 0,83 s | `4b743029…` |

Trong lần 15,50 s, worker bận nhất chỉ chạy **0,19 s**. `<video>.loadedmetadata` lần đầu **15002 ms**, cửa sổ thứ hai **11 ms**. `VTDecompressionSessionCreate` với require hardware lần đầu **15039 ms**, status **-12906**; lần hai **0 ms**. `sample` cho thấy lần chờ nằm ở `VTParavirtualizationIsRunningInGuest` rồi `IOServiceOpen`. `app.getGPUFeatureStatus().video_decode` trên đường GPU raster vẫn báo `enabled`, nên không dùng được để phát hiện lỗi.

Daemon: lần render video đầu **17,90 s** wall, trong đó dòng render ghi 2,56 s; lần hai **0,14 s**, cùng hash. Lần chờ tính theo process Chromium, không theo từng segment.

#### Thử bật cờ decode cho mọi trang: HEVC hỏng

Giả thuyết ban đầu: Chromium đằng nào cũng decode phần mềm, nên bỏ lần chờ không đổi output. Đúng với H.264. Sai với HEVC.

Trang HEVC `hvc1` 640×360, cùng bố cục với trang H.264, mặc định: **32,99 s** và **33,05 s**, hash `2c293e589c376b80a80724746762b11db5573248a5bd2ec220e4c3913528d23b`. Cùng trang khi bật `--disable-accelerated-video-decode`: không ra MP4. Một lần báo không có frame trong 30 s, lần kia `window.seek` không resolve.

Đo lại ngày 22/12/2026 với clip HEVC mới, cùng bố cục trang, 540×960, 30 fps, 2 s, 2 worker:

| Cách chạy | Kết quả |
| --- | --- |
| HEVC mặc định | 60 frame, **32,90 s** |
| HEVC + `--disable-accelerated-video-decode` | không ra MP4, `segment reset stalled: the page produced no frame for 30 s` |
| `canPlayType` HEVC, không cờ | `probably` |
| `canPlayType` HEVC, có cờ | chuỗi rỗng |
| `canPlayType` H.264, có cờ | vẫn `probably` |
| `<video>` HEVC, có cờ | `DEMUXER_ERROR_NO_SUPPORTED_STREAMS` |
| `<video>` HEVC, không cờ | `loadeddata`, rộng 640 |

`canPlayType` đổi, nên trang chọn file theo codec có thể đổi output mà không báo lỗi. Vì thế không bật cờ cho mọi trang.

`af642fb` chỉ thêm cờ khi cả hai điều kiện đúng: `setup` đã lưu `macH264Decode.hardware=false` cho đúng build macOS, và trang chỉ phát file H.264 local. HEVC, nguồn remote, script tự chọn `src`, `canPlayType`, `--daemon` và `createRenderer()` giữ đường cũ. Cài đặt cũ phải chạy lại `setup`.

Đo lại sau `af642fb`, cùng máy, sau khi `setup` đã lưu kết quả:

| Trang | Thời gian | SHA-256 |
| --- | ---: | --- |
| Trang H.264 local cũ, 5 lần mặc định | 0,94–0,98 s | `8b4b6c12…c4887` |
| Cùng trang, xoá kết quả setup đã lưu | 17,84 s | cùng hash |
| Cùng trang, khôi phục kết quả | 0,96 s | cùng hash |
| Trang HEVC cũ | 30,68 s | `2c293e58…d23b` |
| HEVC rồi mới tới H.264 | 15,51 s | `8b4b6c12…c4887` |
| `canPlayType` chọn HEVC | 30,70 s | `2c293e58…d23b` |
| `dom-motion` 3 s 540×960@30, 2 worker | 0,81–0,84 s | `4b743029…46d5` |

#### Đã thử và không lấy

| Việc đã thử | Kết quả đo | Vì sao không lấy |
| --- | --- | --- |
| Đưa VideoToolbox vào `auto` | Máy ảo trả OSStatus -12903; output VT không trùng byte với libx264 | `auto` phải giữ hash |
| Nhận encoder phần mềm của Apple khi require hardware thất bại | Session mở được, query phần cứng -12900, 183,8 fps chưa chứng minh là phần cứng | Không phải tăng tốc phần cứng |
| `SEEK2MP4_VIDEO_DECODER=software` để tránh lần chờ | Vẫn 15,47 s, hash không đổi | Lần chờ nằm trước lúc chọn decoder |
| Luôn thêm `--disable-accelerated-video-decode` | Trang H.264 còn khoảng 1 s; trang HEVC không render được; `canPlayType` HEVC từ `probably` thành rỗng | Mất HEVC |
| `SEEK2MP4_MAC_GPU=0` trên `dom-motion` 3 s 540×960@30, 2 worker | 0,47 s, hash `2aa03794…b27b`, trong khi capture GPU là 0,84 s và hash `4b743029…46d5` | Nhanh hơn trên clip ngắn này, nhưng khác byte với đường mặc định |
| `--preset fast` trên cùng clip | 0,81 s so với 0,84 s; file 1244,2 KB so với 369,5 KB; hash `815afc68…0599` | Gần như không nhanh hơn, file lớn hơn, khác byte |
| Cộng blur bằng `half` thay cho Q16 | 4,42% và 6,05% pixel lệch | Đổi output |
| Bỏ chờ Metal xong trước khi encode | Trên encoder phần mềm của máy ảo, frame vẫn mới khi không chờ. Phép đo đó không chứng minh đường phần cứng | Giữ lần chờ |
| Coi `video_decode: enabled` là máy có decode phần cứng | Trang video vẫn chờ khoảng 15 s | Feature status không phát hiện được lỗi máy ảo |

Số worker mặc định chưa đổi. Một lượt đo 12 s 1080p60 trên máy này: `dom-motion` 2 worker **2,98–3,01 s**, 4 worker **3,52 s**; `motion-reel` 2 worker **5,20–5,27 s**, 4 worker **5,30–5,46 s**. Hash khớp trong từng trang. Một clip không đủ để đổi mặc định.

`main` trên máy này, trước capture Metal của nhánh, render `dom-motion` 6 s 1080×1920@60 trong **2,583–2,725 s**, hash prefix `861d6c7bb9cf`. Đó là đường composite phần mềm cũ, không phải số của `auto` hiện tại.

#### Còn chưa chứng minh

- Encode và decode VideoToolbox phần cứng trên máy Mac Apple Silicon thật. Máy ảo này không làm được việc đó.
- `auto` vẫn copy IOSurface, pack YUV trên CPU, encode libx264. Chưa zero-copy.
- Mốc 0,49 s cho `dom-motion` 6 s 1080×1920@60. Lần đo ngày 22/12/2026 là 1,84 s.
- Hash lặp lại của `--encoder vt` trên máy thật, với `<video>`, WebGL và clip dài. Comment trên PR #5 chưa kiểm các mục đó.
- `--daemon` và `createRenderer()` vẫn trả lần chờ khoảng 15 s ở render video đầu, vì một process Chromium có thể mở trang khác sau đó.
- `--stats` vẫn in nhãn compositor phần mềm khi capture Metal đang bật.

## 5. Các giả thuyết đã bị bác bỏ

Đọc bảng này trước khi đề xuất tối ưu mới, để không đo lại những thứ đã đo.

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| ~5 ms/subframe là giới hạn cứng của Chromium | Chạy tự do đạt 2,75 ms; sửa pipeline nhanh hơn 2–3× | 1 |
| Seek sớm hơn thì Chromium sẽ gộp frame | Chỉ đúng khi seek 2 lần trong cùng BeginMainFrame; 1 seek/rAF cho 0 rewind | 1 |
| Canvas2D trong OSR bị software raster | `getGPUFeatureStatus()`: `2d_canvas: enabled`, ANGLE D3D11 | 9 |
| `HeadlessExperimental.beginFrame` dùng được qua CDP | Electron 45 báo `'HeadlessExperimental.enable' wasn't found` | 9 |
| Cho Viz xuất NV12 sẽ nhanh hơn | NV12 4,06–4,19 ms/paint so với BGRA 2,41 ms | 9 |
| Driver giới hạn số session NVENC | Mở 10 session đồng thời: 10/10 OK | 9 |
| V8 GC gây pause 10–30 ms | `--trace-gc`: 3 scavenge, tổng 1,51 ms, 0 mark-compact | 9 |
| GPU bị throttle nhiệt/điện | 0% throttle, 59°C, 86,7/130 W | 10 |
| DPC/ISR gây spike | `% DPC` 0,6–2,5%, không có bão | 10 |
| Ghim luồng vào một nhân sẽ nhanh hơn | Ghim core 0 tệ hơn; 5600H chỉ 1 CCX | 10 |
| Shader chậm hơn lý thuyết 55× | Các shader chính bị giới hạn bởi băng thông khi chạy (77–96%), không phải tính toán | 10 |
| Cần LDS cho dilate | Dilate chỉ 57 µs | 10 |
| `nvThread` (AVCC + SHM) đốt 0,5 nhân | 27 µs/frame, 1,6% một nhân | 13 |
| Có copy hoặc cấp phát texture ẩn | 1 copy cần thiết/đường, 0 `CreateTexture2D` khi render | 13 |
| NVDEC decode 8× khi `sub=8` | 1,00×/frame | 13 |
| Paint rate nên là `fps × 1,2` (72 Hz) | 120 Hz đã chậm 5,9×; seek2mp4 paint 300–700 lần/s | 13 |
| NVENC bị đói 15% | Trần cũ sai hệ quy chiếu; thêm worker không đổi wall | 14 |
| Trần NVENC là hằng số của phần cứng; QP chỉ ảnh hưởng chất lượng và dung lượng | Ở QP 11 NVENC (99% bận) tốn 1,165 ms/frame so với 1,452 ms ở QP 14 | 15 |
| QP thấp hơn (nhiều bit hơn) thì NVENC chậm hơn | QP 1–12 đều nhanh hơn QP 14 | 15 |
| Preset NVENC chậm hơn (P4) cho chất lượng tốt hơn đáng kể ở QP cố định | P4 chậm 1,8× so với P1, PSNR chỉ +0,04 dB, file nhỏ hơn 6,5% | 16 |
| `--nvof` balanced bị OFA chặn | Ở QP 11 + P4: ENC 100%, OFA 79%. Chỉ sau khi đổi sang P2 mới bị OFA chặn (89%) | 16 |
| Còn nút NVENC tầng sâu chưa vặn (mvPrecision, CAVLC, 8×8, số tham chiếu, GOP, slice) | Tất cả trong nhiễu; nhiều slice chậm hơn | 17 |
| Kích tải GPU ngắn lúc bắt đầu render kéo GPU ra khỏi P8 sớm | Copy D3D11 25 ms: −14 / −20 / +23 ms (ngưỡng −100 ms); xung video vẫn leo chậm | 18 |
| Bỏ reset compositor ở segment đầu là an toàn vì trang vừa tải sạch | `dom-motion NVOF warm run 2` lệch hash với cold w=1 | 18 |
| Đọc lại audio mỗi render chỉ tốn ~3,5 ms | A/B đầu-cuối: ~90 ms mỗi render ấm | 18 |
| Warm renderer luôn nhanh như benchmark | Chỉ đúng khi render liền nhau; nghỉ > ~1,5 s thì phạt 190–330 ms do GPU hạ xung | 17 |
| Còn 129 ms tranh chấp khoá chưa giải thích | Nhầm tổng cộng dồn với trung vị; sau v4.3 `calls=0` | 14 |
| `ll`/`ull` tuning nhanh hơn `hq` | `hq` 683/709/1.456 ms, `ll` 688/708/1.461, `ull` 691/738/1.476 | 14 |
| CDP `Emulation.setVirtualTimePolicy` đủ để lái rAF/CSS/OSR trong Electron 45 | Đẩy được `performance.now`/`setTimeout` nhưng `rafCount=0`, CSS `animTime=0`, OSR `paintCount=0`; `HeadlessExperimental.beginFrame` không tồn tại | 26 |
| Kiểm tra đóng băng 3 mốc (`0 / 0,5 / 1,5 s`) làm cổng chặn cứng | Dương tính giả trên trang khởi động chậm (`l-slow-start`, bắt đầu lúc 2 s) và làm bẩn trạng thái trang | 26 |
| `maxInFlight`, `paintRate`, hay `compositorSyncArgs` (`--run-all-compositor-stages-before-draw`, `--disable-partial-raster`, `--disable-new-content-rendering-timeout`) đang bóp cổ trang nặng | Thả toàn bộ cổng seek2mp4 + chạy rAF tự do cho 0,0% trên `motion-dom` (`47,70` vs `47,72 ms/f`), −8,9% trên `particles`, −12,3% trên `effects`; nút thắt là raster trong `CrGpuMain` | 27 |
| `--num-raster-threads` giúp tăng tốc trang DOM nặng ở `w >= 4` | Với OOP-Raster GPU, raster chạy trên luồng `CrGpuMain` chứ không phải CPU raster pool; quét 2..8 luồng ở w=4 chỉ −1,2% đến −1,8% (nhiễu) | 25, 27 |
| WDDM GPU time-slicing hoặc Copy engine nghẽn trên `motion-dom` / `particles` | Performance Counters WDDM cho thấy 3D engine chỉ bận 9–30% (`0,09–0,30×` wall), Copy engine 0%; tài nguyên bão hoà là 6 nhân CPU (90–99%) | 27 |
| Marker `#__mk` hoặc `--disable-partial-raster` gây invalidation toàn trang khiến 177 layer bị raster lại | Cô lập `noop_seek` cho `1,0 RT/f` (`#__mk` tự raster 1 tile 8×1, <0,05 ms/f) và `0` layer trang nào bị chạm; bỏ `--disable-partial-raster` giữ nguyên `172,7` và `15,8 RT/f`. Toàn bộ re-raster do heuristic raster-scale/subpixel của Chromium | 28 |
| Ghim CPU affinity cho từng worker sẽ giảm phạt đa worker (`w=4`) trên cảnh hạt | Kiểm soát 6 điều kiện (Q3): unpinned `68,94 ms/f` vs ghim 4 nhân vật lý `68,78 ms/f` (−0,2%, vô nghĩa); ghim 1 luồng logic tệ hơn **+13,1%** (`77,79 ms/f`); 85,6% phạt là sụt xung turbo đa nhân CPU | 29 |
| `--enable-zero-copy` hoặc `--gpu-rasterization-msaa-sample-count=0` tăng tốc raster trên `motion-dom` / `effects` | Đo 4 s w=1 (Q4): `zero-copy` −0,1% (`motion-dom`) / −0,6% (`effects`), `msaa=0` +0,7% / −1,3% — hoàn toàn trong nhiễu | 29 |
| `--enable-features=RawDraw` giảm flush/raster trên DOM/CSS nặng | Đóng băng ở subframe 1 trên cả `motion-dom` và `effects` trong Electron OSR | 29 |
| Tắt GPU raster (`--disable-gpu-rasterization --num-raster-threads=6`) nhanh hơn trên trang nặng ở `w >= 4` | Ngay ở w=1 đã +0,5% trên `motion-dom` và **+38,9% chậm hơn** trên `effects`; trên đa worker tranh 6 nhân CPU với `CrRendererMain`/NVENC còn nặng hơn | 29 |
| Chia không gian (spatial split) vượt được giới hạn `CrGpuMain` trên trang nặng | Chậm hơn **+11,8% đến +90,1%** so với chia thời gian trên cả 3 trang nặng (`canvas-reel`, `motion-dom`, `effects`) và gây vỡ đường nối blur/bloom | 32 |
| `EnableDrDc` trên Chromium 156 tách luồng GPU trên Windows D3D11 | Bật được `drdc: enabled_on` nhưng crash GPU process (`0x80000003`) trên cả Ganesh và Graphite | 32 |
| Lưới IDR cố định mịn (`1,0 s` / `0,5 s`) giải quyết straggler trong ngân sách dung lượng `<= +1,5%` | `1,0 s` chỉ giảm `canvas-reel` −5,9% mà phình 12/14 trang tới **+84,12%** (`i-slides-timers`); `0,5 s` phình 14/14 trang tới **+254,58%** (`canvas-reel` +2,25%) | 33 |
| Tách commit Blink/Viz = 1 (chờ `wc.on('paint')`) khỏi pipeline D3D11/NVENC = 3 giúp `motion-dom`/`effects` `w1==w1` `EXACT` với chi phí `< 5%` | Vẫn **DIFF** trên cả 4 tổ hợp `motion-dom`/`effects` (`ct=false/true`) và chậm `motion-dom` **+8,0%**, `canvas-reel` **+22,1%** ở `w=4` | 33 |
| Các cờ Skia/Chromium (`msaa=0/4`, `--disable-canvas-aa`, `--skia-font-cache-limit-mb=0`, `--skia-resource-cache-limit-mb=0`, `--disable-skia-runtime-opts`, tắt `CanvasOopRasterization`/`UseDMSAAForTiles`/`Canvas2dDeferredFlush`, `--use-angle=gl`) hoặc reload/mở `BrowserWindow` mới loại bỏ được lệch GPU Canvas 2D | Tất cả vẫn giữ nguyên `33 px` lệch SDFT (ANGLE GL: `30 px`) và `2–3/10` lệch `f=362` vì `GrAtlasManager` tồn tại trong GPU `SharedContextState` | 34 |
| Hạ `paintRate = 240 Hz` cho toàn bộ trang `getContext('2d')` có chi phí không đáng kể | Gây trần nhịp `4,17 ms/frame` làm chậm nặng trang canvas nhẹ (A/B/B/A ấm `w=4`: `g-canvas-particles` **+14,04%**, `examples/canvas.html` **+24,42%**); chỉ nên cổng theo tín hiệu `canvas-to-canvas` (`drawImage`/`createPattern`) | 34 |
| Hạ cấp 1 frame rồi promote lại (`repromote`) trên `--composite-transforms` giữ được độ nét chữ như hạ cấp vĩnh viễn | Làm `edge1-scale-text` tụt **`59,62 → 50,37 dB` (−9,25 dB)** và min **`44,02 → 38,21 dB` (−5,81 dB)**; chậm hơn phương án lọc nội dung mượt trên `motion-dom` (`3.037` vs `2.901 ms`) | 36 |
| Đồng bộ rẻ trên `useSharedTexture: true` (WebGL/2D `1×1` readback, `wc.capturePage(1×1)` trước/sau frame, trì hoãn `tex.release()`, D3D11 `Flush + EventQuery`, `IDXGIKeyedMutex`) tái tạo được tính tất định của `offscreen: true` | Tất cả vẫn lệch `2/6`–`3/8` trên `m_s2_chart_noop`/`effects`; `capturePage(1×1)` mỗi frame tốn **+24–28%**; shared NT texture của Chromium (`MiscFlags=0x0802`) **không có `IDXGIKeyedMutex`** (`E_NOINTERFACE`) | 36 |
| Chia video VT 6 s thành 4 segment đều (`1,5 s`) tận dụng worker thứ 4 sẽ nhanh hơn 3 segment ở `w=4` | Chậm hơn trên cả 3 trang mục tiêu (`c-threejs` **+4,0%**, `e-pixi` **+5,7%**, `g-canvas-particles` **+4,6%**) do tranh chấp GPU/CPU 4 worker + 270 frame FF ở `s3`, đồng thời làm phình dung lượng DOM (`a-gsap` **+6,69%**, `b-react-framer` **+16,89%**, `i-slides-timers` **+31,91%**) | 37 |
| Hạ `paintRate` xuống `360 Hz` hoặc `240 Hz` ở `w=2` cho trang WebGL VT | `360 Hz` giúp `e-pixi` (−8,4%) nhưng làm chậm `c-threejs` (**+12,9%**) và `g-canvas-particles` (**+22,4%**); `240 Hz` làm chậm cả ba (+20% đến +73%) | 37 |
| Bật cướp việc hợp tác (`outMode=4` CPU SHM) cho segment VT ngắn 200–350 ms | Làm chậm nặng `a-gsap` (**+19,8%**, `530→635 ms`), `i-slides-timers` (**+19,3%**, `534→637 ms`), `e-pixi` (`947→1.058 ms`), `c-threejs` (`815→823 ms`) vì reset/warmup helper + PCIe readback/upload tốn ~100–130 ms | 37 |
| Bỏ qua `gl.uniform*` / `gl.bufferSubData` trong fast-forward WebGL cắt phần lớn chi phí FF của Three.js/PixiJS | Không an toàn (phá cache uniform của Three.js và cập nhật từng phần buffer của PixiJS) mà trần tối đa chỉ đạt **−17,1 ms** (`c-threejs`: `73,2→56,1 ms`) và **−18,1 ms** (`e-pixi`: `60,3→42,2 ms`) vì JS cảnh và biên dịch shader chiếm phần lớn | 37 |
| Chia segment VT dồn đầu `(a)` (`[156,114,90]` ở 6 s, `[150..86]` ở 15 s, `[160..92]` ở 30 s) cải thiện tốc độ đa worker trên nền Bước 1 | Ở `6 s w=2` không đạt `>= 5%` (`c-threejs` −2,9%, `e-pixi` −4,9%); ở `6 s w=4` làm `e-pixi` chậm **+5,4%**; ở `30 s w=4` làm `c-threejs` chậm **+4,7%** và `e-pixi` chậm **+19,0%** (`3.285→3.909 ms`) do tổng tiền tố FF đợt 1 tăng +27% | 37 |
| Dùng `proc.kill('SIGKILL')` để cắt nhanh thời gian tắt Electron sau khi ghi xong MP4 | Chậm hơn **+349 ms** so với gửi `shutdown` sạch: `SIGKILL` chỉ giết tiến trình Browser và bỏ rơi pipe tiến trình con GPU/Renderer cho tới khi hết hạn `taskkill` 400 ms | 38 |
| Dùng shared-host `w=2` mặc định cho mọi clip ngắn 5–8 s | Nhanh hơn ~100 ms trên trang AI/nhẹ nhưng làm trang DOM nặng (`motion-dom` 6 s) chậm thêm **~250 ms** do tranh chấp luồng `CrGpuMain` dùng chung; giữ multi-process mặc định | 38 |
| Bật `NODE_COMPILE_CACHE` giảm đáng kể thời gian khởi động lạnh CLI/worker | Biên lợi nhỏ trong nhiễu: `--version` `72,5 → 70,4 ms` (−2,1 ms), `a-gsap 6 s` `1.986 → 1.974 ms` (−12 ms, −0,6%) vì `dist/*.js` chỉ ~160 KB (~15 ms parse) | 38 |
| Dùng trực tiếp `userDataDir` bền vững thay vì junction vào tập cache | Chỉ tiết kiệm ~20 ms (`1.983 → 1.963 ms`, −1,0%) nhưng đánh mất cách ly profile sạch (cookies/`localStorage`/service workers tồn dư giữa các lần render) | 38 |
| Rò rỉ cache-set (`set-0..set-15`) hoặc chuyển khoá vòng 38 gây nhảy +5,7 s hai đỉnh trên `effects` | 10/10 lượt mặc định đều dùng `set-0`; tràn sang `set-1` lạnh khi chạy 0 ms nối đuôi chỉ tốn `+100 ms`, và cache GPU/shader rỗng hoàn toàn chỉ tốn `+400 ms` (`2.540` vs `2.140 ms`), không liên quan tới bước nhảy `+5.700 ms` | 39 |
| Dò virtual-time / `window.ready`, giải mã blob URL hoặc khởi tạo NVENC gây nhảy +5,7 s trên `effects` | `--seek custom` vẫn hai đỉnh `3.026–8.822 ms`; giải mã blob URL tốn `26–54 ms` và khởi tạo NVENC tốn `288–298 ms` đều như nhau ở cả hai nhánh; 100% thời gian thừa nằm trong `toBlob()` bị đói idle-task | 39 |
| Gỡ cờ `--run-all-compositor-stages-before-draw` để sửa đói idle ở mức nền (đã đo, **không ship**) | Đo được `effects` 3 s `2.112 ms`, 15 s `4.583 ms`, 5/5 trang tất định `EXACT`, nhưng chỉ nhanh hơn phương án `toBlob` fast-path + bơm idle 20 Hz vài chục ms trong khi mang rủi ro thiếu tile / không tất định đa worker dưới tải nặng | 39 |
| Cắt frame thành dải nhỏ hơn ngưỡng 1 MB của allocator để tránh page fault (backend CPU) | `crop()` cũng copy: 4,0–4,8 ms so với 3,2 ms khi lấy nguyên frame | 50 |
| Tinh chỉnh glibc malloc (`MALLOC_MMAP_THRESHOLD_` = 16 MB) giảm fault | Không đổi: Chromium/Electron cấp phát qua PartitionAlloc, không qua glibc | 50 |
| Chỉ lấy vùng dirty của Chromium | `toBitmap()` vẫn copy cả frame; dirty rect chiếm 74% số hàng (`dom-motion`), 66% (`motion-reel`), 100% (canvas); tiết kiệm tối đa 0,7 ms | 50 |
| `getBitmap()` không copy | Cũng copy như `toBitmap()` | 50 |
| Kernel pack YUV bị giới hạn bởi băng thông bộ nhớ (thu nhỏ bảng dither) | Bảng dither aliased không nhanh hơn (2,63 so với 2,27 ms); kernel bị giới hạn bởi tính toán, không phải bộ nhớ | 50 |
| Tắt lookahead/mbtree của x264 để nhanh hơn | Tổng thể tệ hơn | 50 |

---
| Bật Transparent Huge Pages trên Colab | `/sys` mount read-only trong runtime Colab | 51 |
| Tunable malloc của glibc làm ffmpeg/x264 bớt fault | Không đổi CPU-giây hay wall | 51 |
| `hwupload_cuda` trước `h264_nvenc` nhanh hơn | Chậm hơn đưa frame thẳng vào `h264_nvenc` | 51 |
| x264 1 luồng nhanh hơn trên máy 1 nhân vật lý | Giảm CPU-giây của ffmpeg nhưng wall không đổi trong A/B sạch | 51 |
| Trên Colab T4, 2 worker (mặc định khi có NVENC) chậm hơn 1 worker | Một lần đo 14,6 so với 16,2 s; A/B xen kẽ 4 lần: 14,95 so với 15,25 s, nhiễu ±10% | 52 |
| ffmpeg tốn thêm overhead ẩn trong lúc render | Encode riêng đúng frame nguồn tốn 20,5 ms/frame, bằng trong lúc render (19,9 ms) | 52 |
| CRC32 kiểm frame tĩnh (0.2.1) làm chậm | 0,25 ms/frame, và chỉ chạy cho 2 frame đầu mỗi segment có chuyển động | 52 |
| Tách lớp grain thành layer riêng (`will-change`) sẽ rẻ hơn | Chậm hơn 18%: blend multiply chuyển sang Viz phần mềm | 52 |
| Frame WebGL trống trong chế độ GL đầy đủ là do `paintRate` / `preserveDrawingBuffer` / số frame in-flight | Vẫn còn ở paintRate 360/240/120, với `preserveDrawingBuffer`, và với `MAX_IN_FLIGHT=1` (còn 1–2 frame) | 51 |
| Có GPU NVIDIA thì compositor GPU luôn có lợi | Nhanh hơn nhưng mất tất định; compositor phần mềm + WebGL GPU chậm hơn SwiftShader ở trang không WebGL | 51 |
| Trên Intel HD 630, phần cứng/preset QuickSync là trần | Encode riêng từ file 97–111 fps (`veryfast` 96–97 fps), cả ống chỉ ~63 fps | 56 |
| Cờ khởi tạo QSV bớt được ~375 ms mỗi process ffmpeg | `async_depth 1`, `hwupload` dxva2/d3d11va, `low_power=1`: không nhanh hơn, lỗi hoặc treo | 56 |
| Ranh giới segment trên đường ffmpeg tốn vì chờ process cũ thoát | Spawn ffmpeg mới sớm chỉ được 12,40 / 12,31 so với 13,32 / 12,46 s; chỗ tốn là capture chờ backlog của ffmpeg cũ (730–850 ms) | 56 |
| Nhiều lệnh ghi pipe cùng lúc giúp ffmpeg không phải chờ event loop | 1 và 4 lệnh: 12,36 / 12,29 so với 12,27 / 12,42 s | 56 |
| 2 worker tận dụng CPU còn trống trên máy 2 nhân (i3-7100T) | 13,99 so với 12,64 s, CPU 95% | 56 |
| Đọc về NV12 để bỏ swscale trong ffmpeg đáng làm | swscale ~1 ms CPU/frame trên ~51 ms của cả ống: tối đa ~2% | 56 |
| Sau Direct QuickSync, capture (CPU) là nút thắt trên Intel | Engine 3D 80–90%: motion search của encoder chạy trên EU; low-power (VDENC) nhanh hơn 12–18% | 58 |
| Kích hoạt MFT trước khi tạo device D3D11 bỏ được ~300 ms khởi động | `ActivateObject` vẫn ~300 ms khi chạy song song, gắn D3D manager vẫn chờ device; 2 s −1,4%, 6 s 0% | 58 |
| Đợt kernel trên HD 630 do driver đồ hoạ | Luồng nóng là `ExpWorkerThread → MiRebuildLargePages` của ntoskrnl, do demand-zero fault của Chromium | 58 |
| Low-power làm hash thay đổi | Trace NV12 trước encoder khác 1–3 frame ở cả hai chế độ | 58 |
| Byte lệch hiếm trên CI Linux do capture của Chromium (tile raster lại) | Frame YUV đưa vào ffmpeg giống hệt (0/120 khác) ở cả hai lần lệch bắt được; lệch nằm trong libx264 | 59 |
| `weightp=0` làm frame thread của x264 tất định | Vẫn lệch 0,1–0,6%; chỉ `sync-lookahead=0` (hoặc slice, hoặc 1 luồng) bỏ được | 59 |
| `-threads 1` là cách rẻ nhất để x264 tất định | Chậm hơn 25–30% khi x264 là nút thắt (render GPU `--encoder x264`) | 59 |

## 6. Các thay đổi không làm nhanh hơn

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
| Đưa VideoToolbox vào `auto` trên macOS (vòng 62) | Máy ảo trả OSStatus -12903; output VT không trùng byte với libx264 | `auto` phải giữ hash; máy này không có encoder phần cứng | `--encoder vt` chỉ opt-in |
| Nhận encoder phần mềm của Apple khi require hardware thất bại (vòng 62) | Session mở được, query phần cứng -12900, khoảng 184 fps chưa chứng minh là phần cứng | Không phải tăng tốc phần cứng | `--encoder vt` từ chối |
| `SEEK2MP4_VIDEO_DECODER=software` để tránh lần chờ decode máy ảo (vòng 62) | Vẫn 15,47 s, hash không đổi | Lần chờ nằm ở `VTIsHardwareDecodeSupported`, trước lúc chọn decoder | Không dùng |
| Luôn thêm `--disable-accelerated-video-decode` trên máy ảo macOS (vòng 62) | Trang H.264 còn khoảng 1 s; trang HEVC không render được; `canPlayType` HEVC từ `probably` thành rỗng; `<video>` HEVC báo `DEMUXER_ERROR_NO_SUPPORTED_STREAMS` | Chromium không có decoder HEVC phần mềm | Chỉ thêm cờ cho trang H.264 local khi setup đã lưu decode phần cứng thất bại |
| `SEEK2MP4_MAC_GPU=0` để render nhanh hơn (vòng 62) | `dom-motion` 3 s 540×960@30: 0,47 s so với 0,84 s, hash `2aa03794…` khác `4b743029…` | Đổi byte so với đường mặc định | Không dùng làm đường mặc định |
| `--preset fast` trên macOS cho clip ngắn (vòng 62) | 0,81 s so với 0,84 s; file 1244,2 KB so với 369,5 KB; hash đổi | Gần như không nhanh hơn | Không dùng để đổi output mặc định |
| Bỏ chờ Metal xong trước khi encode trên macOS (vòng 62) | Trên encoder phần mềm của máy ảo, frame vẫn mới khi không chờ | Phép đo đó không chứng minh đường VideoToolbox phần cứng | Giữ lần chờ |
| Cộng blur bằng `half` thay cho Q16 trên Metal (vòng 62) | 4,42–6,05% pixel lệch | Đổi output | Giữ Q16 |

---

## 7. Ranh giới hiện tại

### 7.1. Silicon (RTX 3060 Laptop: 1 NVENC, 1 OFA)

| Workload | Khối bị chặn | Mức đạt | Muốn nhanh hơn |
| --- | --- | --- | --- |
| `motion-reel` cũ (chỉ phát video, vòng 23: đây là trần chuyển mã, không phải HTML) | NVENC | 100% trần D3D11 ở QP 14 (670–677 / 669–674 fps active); QP 11: ~668 fps wall | GPU nhiều NVENC (và nhiều NVDEC) |
| `dom-motion` không blur | NVENC | 94,4% ở QP 14 (705 / 746 fps); QP 11: 858 fps | GPU nhiều NVENC |
| `dom-motion --nvof`, preset `fast` | NVENC (OFA 67–74%) | 90–91% (676–685 / 749 fps) | 2 NVENC + 1 OFA chỉ tới ~950–1.000 fps rồi chạm OFA |
| `dom-motion --nvof`, preset `balanced` (P2) | OFA (89%) | 547 fps | Tính flow trên ảnh nửa độ phân giải (probe: sức chứa OFA ×2,8), hoặc preset `fast` |
| `dom-motion --nvof`, preset `fast` | Chưa khối nào bão hoà (ENC 82–86%, OFA 69–73%, SM 82–90%) | ~710 fps | SM đang gần trần |
| `dom-motion` `sub=8` thật + atlas | Chromium GPU raster | ~2.526 subframe/s | Giảm số subframe (NVOF) |

### 7.2. Phần mềm (Electron/Chromium OSR)

- `ExternalBeginFrameSource` ở 720 Hz đốt ~30% một nhân trên `VizCompositorThread` (gần như toàn kernel time) và gây jitter 0–1,39 ms trên các workload `sub=8` không atlas. Không ảnh hưởng wall time của workload bị NVENC chặn.
- `Map()` đọc marker trên shared texture mất 375–636 µs vì phải chờ Chromium raster xong. Ở workload nhiều worker, thời gian này được che bởi worker khác; ở `sub=8` 1 worker thì nằm thẳng trên đường găng.
- Khởi động lạnh 0,7–1,1 s (Electron + D3D11). Đã có cách tránh: `createRenderer()` / `--daemon`.

### 7.3. CPU (v4.3)

| Workload | Browser | GPU process | Renderer |
| --- | ---: | ---: | ---: |
| `dom8 --nvof w=2` | 159% (trước v4.3: 227%) | 130% | 85% |
| `reel15 w=2` | 130% | 97% | 71% |
| `dom2 sub=8 w=1` | 79% | 117% | 61% |

### 7.4. Windows + Intel iGPU (i3-7100T, HD Graphics 630; vòng 56–58)

| Workload | Khối bị chặn | Mức đạt | Muốn nhanh hơn |
| --- | --- | --- | --- |
| `dom-motion` 12 s 1080x1920, Direct QuickSync low-power, 1 worker | CPU 2 nhân (77% của 4 luồng: GPU process 81%, renderer 80%, process chính 63%, kernel 48% một luồng); 3D 59%, VDENC 56% | ~112 fps (6,4 s); vòng 57: ~90 fps; qua ffmpeg: 63 fps | CPU nhiều nhân hơn (kiểm tra 2 worker trên CPU 4 nhân trở lên); bớt page fault của Chromium |
| Canvas reel 15 s 1080p (`bench`) | CPU: GPU process của Chromium ~95% một luồng, kernel (`MiRebuildLargePages`) ~95% một luồng do ~33.000 demand-zero fault/s của canvas 2D tăng tốc; 3D 42–50% | 34 fps (26,5 s) | Vá Chromium (canvas 2D dùng lại bộ nhớ); không điều khiển được từ seek2mp4 |

### 7.5. macOS trên máy ảo Apple M5 Pro (Virtual), vòng 62

| Workload | Khối đang thấy | Mức đạt | Muốn nhanh hơn |
| --- | --- | --- | --- |
| `dom-motion` 6 s 1080×1920@60, `auto`, 2 worker | Capture Metal, rồi copy IOSurface, YUV CPU, libx264 | 1,84 s. Playwright 1 trình duyệt PNG: 48,55 s | Bỏ copy; đo lại trên máy thật. Mốc 0,49 s chưa đạt |
| Trang H.264 local, sau `af642fb` | Decode phần mềm, không còn lần chờ 15 s | 0,94–0,98 s | Máy thật có decode phần cứng thì không cần cờ này |
| Trang HEVC, hoặc `--daemon` / `createRenderer()` với video | Lần chờ VideoToolbox khoảng 15 s mỗi process Chromium | HEVC khoảng 31–33 s | Chỉ máy thật mới bỏ được lần chờ mà vẫn giữ HEVC |
| `--encoder vt` | Không có encoder phần cứng | OSStatus -12903, không ghi MP4 | Máy Mac Apple Silicon thật |

---

## 8. Việc còn bỏ ngỏ

| Việc | Lý do | Lợi ích dự kiến |
| --- | --- | --- |
| Gỡ phạt DVFS sau khi nghỉ (vòng 17b) | Mỗi lần render sau > ~1,5 s nghỉ chậm thêm 204–486 ms | 15–25% với clip 15 s, gần 2× với clip ngắn. Kích tải ngắn bằng copy D3D11 đã thử và thất bại (vòng 18); còn lại: kích tải qua engine video (encode vài frame rỗng), giữ GPU ấm có timeout, profile driver |
| OFA trên ảnh nửa độ phân giải cho `--nvof` | `--nvof` balanced bị OFA chặn (89%); probe cho thấy sức chứa OFA ×2,8 ở 704×960 | `--nvof` balanced có thể nhanh thêm tới ~1,5×; cần kiểm PSNR so với `sub=8` |
| Quét vách QP trên NVENC Ada/Blackwell và trên QSV/AMF | QP 11 chỉ được chứng minh trên RTX 3060 Laptop | Có thể cần QP mặc định theo từng đời GPU |
| Đo lại OFA% và trần NVOF fast ở QP 11 | Sau vòng 15, NVOF fast có thể đã chuyển sang bị OFA chặn | Biết bước tiếp cho `--nvof` |
| H.265/HEVC output | File nhỏ hơn ở cùng chất lượng; cần muxer `hvcC` và đo tốc độ NVENC HEVC | Dung lượng |
| Vá Electron/Chromium để mở `SendExternalBeginFrame` / `beginFrame` đồng bộ cho OSR `useSharedTexture` | Bỏ được nhịp BeginFrame rỗng và marker hack | ~30% một nhân CPU; bỏ jitter ở `sub=8` |
| Benchmark trên GPU nhiều NVENC (4070 Ti/4080/4090/5070 Ti/5080/5090) | Engine đã tự chia tải nhiều NVENC nhưng chưa đo trên máy thật | Không blur: gần ×2–×3 |
| Benchmark AMF; QSV trên iGPU mới hơn | QSV mới đo trên HD 630 (vòng 56) | Biết chồng ffmpeg và trần backlog có hợp với máy khác không |
| Direct AMF (MFT của AMD) | Code đã có (`SEEK2MP4_MF=1`) nhưng chưa chạy trên GPU AMD nào (vòng 57) | Như Direct QuickSync: bỏ readback, pipe và ffmpeg |
| ICQ qua MFT của Intel | Low-power đã nhỏ hơn ICQ trên `dom-motion` (10,5 so với 14,8 MB) nhưng reel vẫn 101 so với 37 MB (vòng 58) | File nhỏ hơn trên trang nhiều chi tiết, cùng tốc độ |
| Page fault của Chromium kéo kernel (`MiRebuildLargePages`) trên Windows 11 | Vòng 58: kernel ăn 48% (DOM) tới ~95% (canvas reel) một luồng trên CPU 2 nhân; fault nằm trong GPU process của Chromium (canvas 2D tăng tốc, raster) | Tới ~20–25% CPU trên máy 2 nhân; cần vá Chromium hoặc tìm cờ làm canvas 2D dùng lại bộ nhớ |
| Giá của trần backlog 256 MB khi chồng ffmpeg | Không trần: −14%, có trần: −8,5%, nhưng ở hai đợt đo khác nhau; A/B 256 / 4.096 MB bị nhiễu (vòng 56) | Có thể thêm vài % trên QSV; đổi lại tốn bộ nhớ |
| Capture không lặp lại byte trên HD 630 | Software raster: 3/45 lần lệch ±1 mức xám từ một frame tới hết GOP; GPU raster: gần như lần nào cũng khác (vòng 56); Direct QuickSync: 20/29 lần cùng file, lệch 1–2 frame NV12 trước encoder (vòng 57) | Tất định; có thể cùng gốc với các test so byte thỉnh thoảng fail trên CI |
| Đọc SHM không copy (external Buffer trỏ vào view) | Vòng 18 đã bỏ việc mở/map lại SHM mỗi chunk; vẫn còn 1 copy mỗi chunk | Live mux còn ~20–30 ms; phải xử lý vòng đời SHM theo GC |
| Nối SHM cuốn chiếu cho worker đuôi | Video dài (phút–giờ) vượt 512 MB phải spill ra đĩa (ghi 2 lần) | Video dài |
| Chia segment theo vị trí keyframe của video nguồn | `auto` chia đều (vòng 18) làm `motion-reel` chậm 32 ms vì cắt giữa GOP; cần cắt gần điểm chia đều nhưng ngay sau keyframe | ~2–5% trên trang có video |
| Nsight Systems/Compute | Xác nhận tầng OFA/shader bằng công cụ chính hãng | Kiểm chứng |
| Mở rộng adapter sang build Remotion/Hyperframes thật | Mới có hook cơ bản | Tương thích |
| Vá Electron cho paint phần mềm không copy (backend CPU, vòng 50) | Electron copy mỗi frame hai lần vào buffer 8 MB mới (~4.400 fault/frame, ~9–10 ms trên ~48 ms CPU). Phương án A: dùng lại bitmap `backing_` (vài dòng). Phương án B: chế độ paint phần mềm cùng hợp đồng với `useSharedTexture` (Buffer view vào pool shared memory + `release()`, ~100–200 dòng). Chưa làm vì phải tự build, phân phối và rebase Electron; nên gửi PR upstream khi có người dùng render số lượng lớn trên CPU | ~20% CPU/frame; không blur từ 1,57× lên ~1,9–2× so với Playwright |
| Đo A100 và L4 trên Colab | Vòng 51 mới đo runtime CPU và T4; A100 không có NVENC | Xác nhận A100 encode bằng libx264 |
| Compositor GPU tất định trên Linux NVIDIA | Chế độ GL đầy đủ nhanh hơn (`dom` 2 s: 4,9 s so với 7,3 s) nhưng ~4% frame mất canvas WebGL (vòng 51); cần tìm chỗ đua giữa WebGL và compositor trong viz | Trang không WebGL trên T4 nhanh ~1,5× |
| Capture GPU trên Linux (dmabuf / shared texture + Vulkan/EGL) | Hiện Linux luôn capture bằng CPU kể cả khi có GPU NVIDIA | Mang đường zero-copy sang server Linux có GPU; cần kiểm tra Electron có hỗ trợ OSR shared texture trên Linux không |
| Đo `--encoder vt` trên máy Mac Apple Silicon thật, gồm hash lặp, `<video>`, WebGL và clip dài | Vòng 62 chỉ đo được máy ảo không có encoder phần cứng. Comment trên PR #5 đo một máy M4 Max ở `035033e`, chưa kiểm các mục đó | Biết VT có nên vào `auto` hay không. `auto` hiện giữ libx264 để output không đổi byte |
| Bỏ `memcpy` IOSurface trên đường `auto` của macOS | Vòng 62: copy rẻ hơn lần chờ decode, nhưng `auto` vẫn chưa zero-copy | Gần đường Windows hơn; phải giữ hash với packer CPU hiện tại |
| Sửa nhãn `--stats` trên capture Metal của macOS | Vòng 62: nhãn vẫn ghi compositor phần mềm và SwiftShader khi Metal đang chạy | Đọc `--stats` không còn kết luận sai đường capture |
| Bỏ lần chờ decode 15 s cho `--daemon` và `createRenderer()` | Một process Chromium có thể mở trang HEVC sau trang H.264, nên cờ decode không được bật sẵn | Render video đầu trên máy ảo macOS không còn mất khoảng 15 s |

Ngoài phạm vi "1 máy": phân tán segment qua nhiều GPU/máy (segment đã độc lập và cho kết quả trùng từng byte), replay display list trên GPU, ghép ở tầng bitstream.

---

## 9. Checklist khi phát triển tiếp

### 9.1. Trước khi tối ưu

1. Kiểm tra GPU sạch: `nvidia-smi pmon -c 1`. Cắm sạc.
   - Benchmark warm chạy liền nhau thì GPU luôn ở P0. Muốn đo trải nghiệm thật của daemon/API, phải có khoảng nghỉ > 2 s trước mỗi lần render (vòng 17b).
2. Đo baseline cùng phiên, cùng máy, chạy nối tiếp với bản sửa.
3. Ghi lại giả thuyết theo dạng: "nếu X đúng thì phép đo Y sẽ cho Z". Kiểm tra [mục 5](#5-các-giả-thuyết-đã-bị-bác-bỏ) xem đã bị bác bỏ chưa.
4. Xác định workload đang bị khối nào chặn (`nvidia-smi dmon`). Nếu NVENC/OFA đã ~100% thì tối ưu CPU/shader sẽ không đổi wall time.

### 9.2. Bộ benchmark chuẩn

```powershell
npm run build:native
npm run bench                                                    # motion-reel 15 s, mặc định
npm run bench -- --preset fast --warm 3 --segment-seconds auto  # motion-reel warm tốt nhất
npm run bench -- --entry examples/dom-motion.html --width 1080 --height 1920 --fps 60 --duration 2 --subframes 8 --workers 1 --warm 3
npm run bench -- --entry examples/dom-motion.html --width 1080 --height 1920 --fps 60 --duration 8 --nvof --preset fast --workers 2 --warm 3
npm run bench -- --entry examples/dom-motion.html --width 1080 --height 1920 --fps 60 --duration 8 --nvof --atlas --preset fast --workers 2 --warm 3
npm run bench -- --preset fast --stream --chunk-frames 8 --warm 2   # TTFB live fMP4
```

Mốc tham chiếu (warm, GPU sạch; reel và `--nvof` đo ở QP 14 trừ khi ghi khác): reel 15 s ≈ 1,46–1,49 s ở QP 14 / **1,34–1,35 s ở QP 11 mặc định** (`--preset fast --segment-seconds auto`); `dom-motion` 24 s không blur w=2 QP 11 ≈ 1,68 s; `dom-motion` 2 s `sub=8` w=1 ≈ 1,37–1,41 s; `dom-motion` 8 s `--nvof` w=2 ≈ 0,72 s; `--nvof --atlas` ≈ 0,78 s; TTFB live ≈ 68 ms.

### 9.3. Sau khi sửa

1. `npm test` phải pass hết (60 test ở `3342e55`). Các test giữ an toàn cho tối ưu:
   - byte-identical giữa số worker, giữa cold/warm, giữa stream/file;
   - NVOF warm reuse giữ hash qua nhiều lần chạy;
   - khớp từng frame `<video>` với `reel.mp4` qua ranh giới segment và khi seek giữa GOP;
   - PSNR của shader NVOF so với `sub=8` thật;
   - parity bit-for-bit giữa HLSL native và WebGL2 fallback, giữa muxer native và FFmpeg.
2. So SHA-256 output trước/sau. Nếu khác thì phải giải thích được (ví dụ thuật toán xấp xỉ) và có PSNR.
3. Đo lại bằng chính công cụ đã phát hiện vấn đề (ví dụ đếm lại BMF bằng Perfetto).
4. Gỡ code đo tạm, đối chiếu hash file native với bản sao lưu.
5. Cập nhật tài liệu này: thêm vòng mới, thêm giả thuyết bác bỏ vào [mục 5](#5-các-giả-thuyết-đã-bị-bác-bỏ).

---

## 10. Phụ lục

### 10.1. Biến môi trường để A/B

| Biến | Tác dụng |
| --- | --- |
| `SEEK2MP4_CHROMIUM_ARGS` | Thêm cờ Chromium (cách nhau bằng dấu cách) |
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
| `SEEK2MP4_FF_OVERLAP=<n>` | Số ffmpeg của segment trước còn được chạy khi segment mới bắt đầu (mặc định 1 với `h264_qsv`, 0 với encoder khác; `h264_nvenc` luôn 0) |
| `SEEK2MP4_YUV_BACKLOG_MB` | Trần bộ đệm frame đọc về đang chờ ffmpeg khi chồng ffmpeg bật (mặc định 256) |
| `SEEK2MP4_MF=0\|1` | `0`: tắt Direct QuickSync (encode qua ffmpeg); `1`: bật đường Media Foundation cho AMD (chưa đo) |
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

### 10.2. Đường đi của một frame hiện nay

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

### 10.3. Thuật ngữ

- **Subframe:** một lần render trong frame đầu ra, dùng để cộng lại thành motion blur (`--subframes 8`).
- **Marker:** 8 pixel ở hàng `y = H` mã hoá số thứ tự subframe, để xác nhận paint nhận được đúng là frame đã yêu cầu.
- **Rewind:** chụp lại khi marker không khớp.
- **Atlas:** vẽ nhiều subframe (hoặc nhiều frame liên tiếp, gọi là temporal atlas) vào lưới trong một lần paint.
- **Cold / warm:** chạy từ đầu (khởi động Electron) / dùng renderer đã khởi động sẵn (`createRenderer()`, `--daemon`).
- **BMF:** `BeginMainFrame` của Chromium. **DidNotProduceFrame:** nhịp BeginFrame không tạo ra frame nào.
- **OFA:** Optical Flow Accelerator, khối phần cứng tính vector chuyển động mà NVOF dùng.
- **Trần (ceiling):** thông lượng tối đa của một khối khi chạy một mình. Luôn ghi kèm cách đo.
