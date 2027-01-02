# 7. Ranh giới hiện tại

[← Mục lục](../PERFORMANCE-RESEARCH.md) · Mốc tốc độ và cách tối ưu cho từng máy: [machines.md](machines.md).

## 7.1. Silicon (RTX 3060 Laptop: 1 NVENC, 1 OFA)

| Workload | Khối bị chặn | Mức đạt | Muốn nhanh hơn |
| --- | --- | --- | --- |
| `motion-reel` cũ (chỉ phát video, vòng 23: đây là trần chuyển mã, không phải HTML) | NVENC | 100% trần D3D11 ở QP 14 (670–677 / 669–674 fps active); QP 11: ~668 fps wall | GPU nhiều NVENC (và nhiều NVDEC) |
| `dom-motion` không blur | NVENC | 94,4% ở QP 14 (705 / 746 fps); QP 11: 858 fps | GPU nhiều NVENC |
| `dom-motion --nvof`, preset `fast` | NVENC (OFA 67–74%) | 90–91% (676–685 / 749 fps) | 2 NVENC + 1 OFA chỉ tới ~950–1.000 fps rồi chạm OFA |
| `dom-motion --nvof`, preset `balanced` (P2) | OFA (89%) | 547 fps | Tính flow trên ảnh nửa độ phân giải (probe: sức chứa OFA ×2,8), hoặc preset `fast` |
| `dom-motion --nvof`, preset `fast` | Chưa khối nào bão hoà (ENC 82–86%, OFA 69–73%, SM 82–90%) | ~710 fps | SM đang gần trần |
| `dom-motion` `sub=8` thật + atlas | Chromium GPU raster | ~2.526 subframe/s | Giảm số subframe (NVOF) |

## 7.2. Phần mềm (Electron/Chromium OSR)

- `ExternalBeginFrameSource` ở 720 Hz đốt ~30% một nhân trên `VizCompositorThread` (gần như toàn kernel time) và gây jitter 0–1,39 ms trên các workload `sub=8` không atlas. Không ảnh hưởng wall time của workload bị NVENC chặn.
- `Map()` đọc marker trên shared texture mất 375–636 µs vì phải chờ Chromium raster xong. Ở workload nhiều worker, thời gian này được che bởi worker khác; ở `sub=8` 1 worker thì nằm thẳng trên đường găng.
- Khởi động lạnh 0,7–1,1 s (Electron + D3D11). Đã có cách tránh: `createRenderer()` / `--daemon`.

## 7.3. CPU (v4.3)

| Workload | Browser | GPU process | Renderer |
| --- | ---: | ---: | ---: |
| `dom8 --nvof w=2` | 159% (trước v4.3: 227%) | 130% | 85% |
| `reel15 w=2` | 130% | 97% | 71% |
| `dom2 sub=8 w=1` | 79% | 117% | 61% |

## 7.4. Windows + Intel iGPU (i3-7100T, HD Graphics 630; vòng 56–58)

| Workload | Khối bị chặn | Mức đạt | Muốn nhanh hơn |
| --- | --- | --- | --- |
| `dom-motion` 12 s 1080x1920, Direct QuickSync low-power, 1 worker | CPU 2 nhân (77% của 4 luồng: GPU process 81%, renderer 80%, process chính 63%, kernel 48% một luồng); 3D 59%, VDENC 56% | ~112 fps (6,4 s); vòng 57: ~90 fps; qua ffmpeg: 63 fps | CPU nhiều nhân hơn (kiểm tra 2 worker trên CPU 4 nhân trở lên); bớt page fault của Chromium |
| Canvas reel 15 s 1080p (`bench`) | CPU: GPU process của Chromium ~95% một luồng, kernel (`MiRebuildLargePages`) ~95% một luồng do ~33.000 demand-zero fault/s của canvas 2D tăng tốc; 3D 42–50% | 34 fps (26,5 s) | Vá Chromium (canvas 2D dùng lại bộ nhớ); không điều khiển được từ seek2mp4 |

## 7.5. Linux chỉ có CPU (4 vCPU Xeon 2,3 GHz, không GPU; vòng 61)

Không khối nào chờ khối nào: cả CPU bận 88–93% suốt lượt chạy, tính cả khởi động. Vì vậy câu hỏi không phải "khối nào chặn" mà là "CPU tiêu vào đâu" (ms CPU mỗi frame output):

| Workload | Tốc độ | x264 | Trang tự vẽ | Compositor Chromium | Tiến trình chính Electron | Muốn nhanh hơn |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `dom-motion` 12 s, không blur | 104 fps | **14,9** (42%) | 4,0 | 5,7 | 8,5 | Encode rẻ hơn (`--preset fast`), encoder phần cứng, thêm nhân |
| `dom-motion`, blur 8 | 24 fps | 19,1 | 25,2 | 44,5 | **52,8** (35%) | Giảm số subframe, thêm nhân |
| Reel canvas 15 s | 46 fps | 23,2 | **31,7** (43%) | 5,2 | 10,0 | Trang vẽ nhẹ hơn, thêm nhân |

Trong code của dự án chỉ còn khoảng 2–3% gỡ được (`memcpy` qua addon native, xem mục 8). "Hết mức" ở đây là với cấu hình này: đổi preset x264 ở vòng 61 vẫn lấy được 13–40% CPU của khâu encode trong khi máy đã bận ~90% từ trước.

## 7.6. macOS trên máy ảo Apple M6 (6 nhân; vòng 63)

| Workload | Khối bị chặn | Mức đạt | Muốn nhanh hơn |
| --- | --- | --- | --- |
| `dom-motion` 12 s, 2 worker, x264 | CPU: x264 và Chromium tranh nhân | 317 fps: 42% trần x264 (746), 62% trần capture không nén (514) | Encoder phần cứng: tối đa 1,47× ở máy này |
| `motion-dom`, `effects` | Nửa Chromium; nghi GPU ảo, không đọc được mức bận | 1 worker nhanh nhất | Đo trên Mac thật |

Sau [r68](rounds/r68.md), trên máy ảo Apple M5 Pro (6 nhân): `dom-motion` 6 s ấm đạt 396 fps, 68% trần x264 dùng mọi nhân (585 fps). `motion-dom` và `effects` vẫn nhanh nhất với 1 worker.

Đây là máy ảo: không dùng làm trần của Mac thật. Xem [macos.md](macos.md).

## 7.7. Windows + AMD GPU (i5-14400F 10c/16t, Radeon RX 9060 XT 16 GB; vòng 64)

| Workload | Khối bị chặn | Mức đạt | Muốn nhanh hơn |
| --- | --- | --- | --- |
| `dom-motion` 12 s / 15 s (1080p60), Direct AMF | VCN 5.0 Video Codec Engine (96,6%: 95,1% seek2mp4 + 1,5% tải nền `nvhost.exe`); 3D 19%, Copy 17%, CPU 27% | 748–760 fps ấm (12,5–12,7× realtime; vượt trần 638 fps của `ffmpeg h264_amf` vì bỏ copy PCIe) | Gần chạm trần vật lý VCN 5.0 (~775–790 fps); render lạnh còn ~70–115 ms `mfActivate()` |
| `webgl` 15 s, `motion-dom` 15 s, `effects` 15 s (ấm, 4 worker) | `webgl`: VCN; `motion-dom` / `effects`: Chromium raster | 1,25 s (719 fps) / 1,58 s (569 fps) / 1,63 s (551 fps) | Thêm worker cho `motion-dom` / `effects` hoặc giảm tải raster |
| Canvas reel 15 s (`bench`), Direct AMF + `coopSteal` | Chromium Skia CPU path raster trên `s3`–`s4` (khung hạt 150–327 ms); CPU 51% → 18,5% ở đuôi | w=4: 3,48 s ấm (best 3,37 s), 4,22 s lạnh; w=6 ấm: **2,65 s** (340 fps); w=8 ấm: **2,58 s** (350 fps) | Nâng trần 4 worker cho warm renderer / clip dài trên máy nhiều nhân; tối ưu trang canvas |
| `dom-motion` 6 s `--subframes 8` (3 worker) | Capture/composite Chromium (~1.933 subframe/s ở 3 worker) | 1,87 s lạnh (14,4× Playwright), 1,49 s ấm | Motion blur 1 khung kiểu optical flow (đã thử compute flow ở [vòng 66](rounds/r66.md)–[67](rounds/r67.md), hình không đạt) |

## 1.2. Giới hạn theo workload trên RTX 3060 Laptop (vòng 14–16)

> **Phạm vi (vòng 23):** các giới hạn dưới đây là giới hạn của **ống dẫn** (texture → shader → NVENC → MP4), đo trên trang mà Chromium gần như không phải vẽ: `motion-reel` cũ chỉ phát `reel.mp4`, `dom-motion` vẽ ~1,35 ms/frame. Chúng **không** phải trần của việc render HTML thật. Trên trang nặng, nửa Chromium (JS, style/layout, raster) mới là nút thắt, và nửa đó mới bắt đầu được đo từ vòng 21.

- **Trần NVENC phụ thuộc QP** (vòng 15): ở QP ≤ 12, mỗi frame NVENC tốn ít thời gian hơn hẳn so với QP 13–14. Các con số "% trần" dưới đây và ở vòng 14 đều đo ở QP 14.
- `motion-reel` không blur: **NVENC 100%** trần (ở QP 14). Với QP 11 mặc định nhanh thêm 8,6%.
- `dom-motion` không blur: **94,4%** trần NVENC ở QP 14; với QP 11 đạt 858 fps (+24,6%). Thêm worker không đổi wall time.
- `dom-motion --nvof --preset fast`: **90–91%** trần NVENC, OFA 67–74% (ở QP 14). Với QP 11 nhanh thêm 9,5%; chưa đo lại OFA% ở QP 11.
- `dom-motion --nvof` preset `balanced`: sau vòng 16 (P2) **OFA 89%** là nút thắt. Trước đó, ở QP 11 + P4, khối chặn thật là NVENC (ENC 100%, OFA 79%).
- `dom-motion --nvof` preset `fast`: ENC 78–86%, OFA 66–73%, SM 76–90%. Không khối nào bão hoà hẳn; SM (shader blur + Chromium raster) đang tiến gần trần.
- Phần mềm còn lại: `VizCompositorThread` của Chromium đốt ~30% một nhân cho nhịp BeginFrame rỗng. Muốn bỏ phải vá Electron/Chromium.
