# Tối ưu cho một máy, cũ hay mới

[← Mục lục](../PERFORMANCE-RESEARCH.md) · Khối nào chặn từng workload: [limits.md](limits.md).

Máy nào cũng đã lộ ra một thứ mà các máy trước che mất (cột "Lộ ra" bên dưới). Vì vậy khi sang một máy khác, coi mọi mặc định là giả thuyết được chỉnh ở chỗ khác, và coi câu "chậm vì máy yếu" là điều phải chứng minh bằng số. Trên một i3 hai nhân đời 2017, ba vòng đo đưa `dom-motion` 6 s từ 8,23 xuống 3,49 s.

## Máy đã đo

Lạnh là một lần `seek2mp4 bench` tính cả khởi động; ấm là `--warm 3`. Reel là reel canvas 15 s 1080p60, `dom-motion` là clip 6 s 1080x1920@60 không blur. Chỉ so số trong cùng một máy.

| Máy | Đường chạy | Mốc | Bị chặn bởi | Lộ ra | Vòng |
| --- | --- | --- | --- | --- | --- |
| RTX 3060 Laptop, Ryzen 5 5600H (6 nhân) | Direct NVENC | reel ấm 4,3–5,0 s, lạnh 6,2–6,5 s; `motion-dom` 15 s ấm 2,5–2,8 s, lạnh 4,2 s; `effects` 15 s lạnh 4,6 s | trang nhẹ: NVENC; trang nặng: CPU và luồng `CrGpuMain` | nhiều worker làm CPU sụt turbo; nghỉ 1,5 s là GPU hạ xung | r00–r49 |
| RTX 5060, i5-12400F (6 nhân) | Direct NVENC | reel ấm 3,58 s, lạnh 4,70 s; `motion-dom` 15 s ấm 1,67 s; `dom-motion` lạnh 0,90 s | chưa phân tích | giới hạn worker quên tính subframe; trần 4 worker có vẻ thấp | [r54](rounds/r54.md) |
| i3-7100T (2 nhân, 4 luồng), Intel HD 630 | Direct QuickSync | reel lạnh 26,5 s; `dom-motion` lạnh 3,49 s | CPU 2 nhân | chờ ở ranh giới segment; encoder giành engine 3D với Chromium; kernel dựng lại large page | [r56](rounds/r56.md), [r57](rounds/r57.md), [r58](rounds/r58.md) |
| RX 9060 XT (16 GB), i5-14400F (10 nhân, 16 luồng) | Direct AMF (`amfrt64.dll`) | `dom-motion` 6 s: lạnh 0,97–0,99 s, ấm 0,56 s (`--subframes 8`: ~1,97 s lạnh); reel 15 s: lạnh 4,20–4,52 s (`f6`: 4,17 s), ấm 3,54 s (`f6`: 2,72 s); reel 60 s: lạnh 7,26 s (`f6`: 6,15 s), ấm 6,27 s (`f6`: 5,45 s); `effects` 15 s: lạnh 2,82 s, ấm 1,69 s; `motion-dom` 15 s: lạnh 2,54 s, ấm 1,61 s | trang nhẹ: VCN 5.0 (~740–760 fps); trang nặng: `S5`/`S6` trên `s3`–`s4` | `ActivateObject` `0x80070057`; render lạnh đôi khi lệch vài pixel, chưa rõ nguyên nhân; tự thêm worker là tuỳ chọn (reel 60 s: lạnh 6,31 s, ấm 5,13 s) | [r64](rounds/r64.md), [r65](rounds/r65.md), [r66](rounds/r66.md), [r67](rounds/r67.md) |
| Linux 4 vCPU Xeon 2,3 GHz, không GPU | CPU, shared memory | reel lạnh 19,4 s; `dom-motion` lạnh 3,72 s | cả CPU, bận 88–93% | hai bản copy 8 MB mỗi frame bên trong Electron | [r50](rounds/r50.md), [r52](rounds/r52.md), [r61](rounds/r61.md) |
| Colab CPU và T4 (1 nhân, 2 luồng) | CPU; T4 encode bằng `h264_nvenc` | reel lạnh 127 s và 84 s (bản 0.2.1, trước r61) | 1 nhân CPU | WebGL không tự chạy trên GPU NVIDIA: 298 → 18 s sau khi ép | [r51](rounds/r51.md), [r52](rounds/r52.md), [r53](rounds/r53.md) |
| macOS arm64 (máy ảo CI) | CPU, sự kiện `paint` | chưa đo tốc độ | chưa biết | View Transitions lệch 1 frame khi máy bận | [r60](rounds/r60.md) |
| Apple M5 Pro, **máy ảo** (6 nhân, 10 GB) | capture Metal, x264 | `dom-motion` lạnh 1,90 s, ấm 0,91 s | trang nhẹ: CPU, chủ yếu x264; trang nặng: nghi GPU ảo | IOSurface bị ánh xạ lại mỗi frame; ffmpeg chờ nhau ở ranh giới segment; quá nhiều worker | [r68](rounds/r68.md) |
| Apple M6, **máy ảo** (6 nhân) | capture Metal, x264 | `dom-motion` lạnh 3,19 s tự động, 1,79 s với 1 worker | trang nhẹ: CPU, x264 và Chromium tranh nhân; trang nặng: nghi GPU ảo | số worker tự động quá cao; máy ảo mất encoder phần cứng giữa chừng | [r63](rounds/r63.md), [macos.md](macos.md) |

Chưa đo lần nào: GPU có nhiều NVENC, iGPU Intel đời mới, Linux Arm, macOS trên máy thật, Colab sau r61. Xem [open-work.md](open-work.md).

Trước khi bắt đầu, xem PR và nhánh đang mở (`git branch -r`), vì có thể đã có người làm. Làm trên Mac thì đọc [macos.md](macos.md) trước: có sẵn một lệnh đo hết các bước dưới đây.

## Các bước

1. **Xem máy có gì.** `node dist/cli.js setup --json` cho biết đường capture, encoder và số NVENC. `render --stats` in GPU thật đang dùng, thời gian từng segment, Gantt từng worker và phần ngồi chơi.
2. **Đo mốc:** `npm run bench`, `npm run bench -- --warm 3`, rồi một trang nặng (`--page motion-dom --warm 3`). Máy có trong bảng mà chậm hơn mốc quá mức nhiễu thì tìm vì sao trước đã: tải nền, nguồn điện, GPU hạ xung, số worker, driver, hay code vừa chậm đi.
3. **Đo trần từng khối một mình** trên chính máy đó, cùng cài đặt với lúc render: encoder, CPU, engine 3D ([cách đo](tools.md#33-đo-trần-silicon-riêng-từng-khối)). Trần của máy khác không dùng được.
4. **So cả ống với trần thấp nhất.** Phần chênh là chỗ để tìm: chờ, copy, làm thừa.
5. **Thử lại các mặc định ở bảng dưới.** Mỗi lần một biến, xen kẽ A/B, từ 3 lượt.
6. **Sửa xong một nút thì quay lại bước 3**, vì nút thắt đã chuyển chỗ. Trên i3-7100T nó đi từ ranh giới ffmpeg ([r56](rounds/r56.md)) sang readback và pipe ([r57](rounds/r57.md)) rồi sang engine 3D ([r58](rounds/r58.md)).
7. **Ghi lại:** một dòng ở bảng trên, một mục ở [limits.md](limits.md), và một [vòng mới](../PERFORMANCE-RESEARCH.md#thêm-một-vòng).

Không có máy đó trong tay thì đưa cho người có máy đúng lệnh cần chạy và con số cần đọc, đừng suy từ máy khác.

## Mặc định nào chỉnh trên máy nào

| Mặc định | Giá trị | Chỉnh trên | Thử lại bằng | Đã thấy lệch |
| --- | --- | --- | --- | --- |
| QP của NVENC (QSV/AMF giữ 14) | 11 (NVENC), 14 (QSV/AMF) | RTX 3060 Laptop, đúng cả trên RTX 5060 ([r15](rounds/r15.md)); Intel HD 630 ([r57](rounds/r57.md)) và AMD RX 9060 XT ([r64](rounds/r64.md)) phẳng ở QP 8–22 | `--qp 8` … `--qp 22` | chưa |
| Preset NVENC | `balanced` = P2 + AQ | RTX 3060 Laptop ([r16](rounds/r16.md)) | `--preset fast`, `quality` | chưa |
| Số worker, đường GPU | nhân vật lý − 1, chặn bởi VRAM và 4 worker mỗi NVENC | RTX 3060 Laptop ([r29](rounds/r29.md), [r30](rounds/r30.md)) | `--workers` thấp và cao hơn mặc định | RTX 5060: reel 3,58 s (w=4) → 2,81 s (w=8) ([r54](rounds/r54.md)); RX 9060 XT: reel ấm 3,48 s (w=4) → 2,65 s (w=6) / 2,58 s (w=8) ([r64](rounds/r64.md)) |
| Số worker, backend CPU | số luồng − 1 khi encode bằng x264, tối đa 8 | 4 vCPU ([r50](rounds/r50.md), [r61](rounds/r61.md)) | `--workers` | T4: 1 và 2 worker như nhau ([r53](rounds/r53.md)). Máy ảo Mac: tự động 5, nhưng 1–2 nhanh hơn 1,1–2,2× ([r63](rounds/r63.md)); capture GPU trên Mac giờ dùng 1 worker mỗi 3 nhân ([r68](rounds/r68.md), tắt bằng `SEEK2MP4_MAC_WORKERS=0`) |
| Giới hạn worker cho clip ngắn | độ dài × subframe: ≤ 4 s → 1, ≤ 8 s → 2 | RTX 3060 Laptop ([r38](rounds/r38.md)) | `SEEK2MP4_DURATION_WORKER_CAP=0` | RTX 5060, blur 8: chậm 35%, đã sửa ([r54](rounds/r54.md)) |
| Nhịp paint | 720 Hz; atlas 480; WebGL từ 3 worker 360; canvas sang canvas 240 | RTX 3060 Laptop, nơi một paint tốn ~1,35 ms ([r13](rounds/r13.md), [r31](rounds/r31.md), [r34](rounds/r34.md)) | `SEEK2MP4_PAINT_RATE` | backend CPU: đổi nhịp không ăn thua ([r61](rounds/r61.md)) |
| Số frame trong ống | 3 | RTX 3060 Laptop ([r21](rounds/r21.md), [r24](rounds/r24.md)) | `SEEK2MP4_MAX_IN_FLIGHT` | máy ảo Mac: 3 cũng tốt nhất trong 1, 3, 6 ([r63](rounds/r63.md)) |
| Độ dài segment | GPU 2 s; CPU: 1/12 clip, tối đa 2 s | RTX 3060 Laptop ([r33](rounds/r33.md)), 4 vCPU ([r61](rounds/r61.md)) | `--segment-seconds` | HD 630: bỏ hết ranh giới nhanh hơn ~10% ([r58](rounds/r58.md)) |
| Cướp việc | khi việc còn lại từ 800 ms | RTX 3060 Laptop ([r33](rounds/r33.md), [r34](rounds/r34.md)) | `SEEK2MP4_COOP_STEAL=0` | RTX 5060, blur 8, 2 worker: lệch byte ([r54](rounds/r54.md)) |
| GPU raster của Chromium | bật, riêng Intel tắt | HD 630 ([r56](rounds/r56.md), [r58](rounds/r58.md)) | `SEEK2MP4_GPU_RASTER=0` hoặc `1` | iGPU đời mới chưa thử |
| Chồng ffmpeg, trần backlog | 1 process cũ với `h264_qsv` (256 MB) và với libx264 trên capture GPU của macOS (64 MB) | HD 630 ([r56](rounds/r56.md)), máy ảo Mac ([r68](rounds/r68.md)) | `SEEK2MP4_FF_OVERLAP`, `SEEK2MP4_YUV_BACKLOG_MB` | Linux chưa thử |
| x264 trên backend CPU | `superfast` + mbtree, lookahead 10, 3 luồng | 4 vCPU ([r59](rounds/r59.md), [r61](rounds/r61.md)) | `--preset fast`, `quality` | chưa thử máy khác |
