# Nghiên cứu hiệu năng seek2mp4: mục lục

Trang này trả lời hai câu: đã thử những gì, và kết quả ra sao. Cách đo, bảng số và bằng chứng nằm trong `research/` (khoảng 115k token), mở từng file khi cần.

- Tìm chủ đề của việc đang làm, đọc bảng và dòng **Đã bác bỏ**. Chừng đó thường đủ để không đo lại thứ đã đo.
- `r27` là vòng 27, nằm ở `research/rounds/r27.md`. Mở khi cần biết đo bằng gì, số cụ thể, hoặc vì sao bỏ. (Không có r35; r36 trích lại số của nó.)
- Sắp tối ưu cho một máy, cũ hay mới: đọc [machines.md](research/machines.md) (~2.5k) trước.
- Tìm theo từ: `git grep -il dvfs -- docs/research`.

✅ đã đưa vào · 🔧 sửa lỗi · 📏 chỉ đo · ⚙️ thành tuỳ chọn · ❌ không lợi · ⏳ chưa sửa · ⚠️ kết luận về sau hoá ra sai

**Hiện trạng (12/2026).** Mỗi frame đi qua hai nửa. Nửa ống dẫn (texture → encoder → MP4) đã sát trần NVENC trên trang nhẹ. Nửa Chromium (JS, layout, raster) là nút thắt trên trang nặng. Máy không có NVIDIA thì bị chặn bởi CPU. "Sát trần" chỉ đúng với máy và cài đặt đã đo: đã nhiều lần kết luận "hết mức" rồi vòng sau lại nhanh hơn (r00, r14, r50, r52).

r00–r49 đo trên RTX 3060 Laptop, r50–r53, r61 và r69–r72 trên Linux và Colab, r62 và r63 trên máy ảo macOS, r54 trên RTX 5060, r56–r58 trên Intel HD 630, r64–r67 trên AMD RX 9060 XT; r55, r59, r60 là lỗi lệch byte. Chỉ so số trong cùng một máy.

## Đã thử gì, theo chủ đề

### Copy và trung gian

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r03](research/rounds/r03.md) ✅ | Bỏ WebGL2, IPC, PCIe, FFmpeg: D3D11 native + Direct NVENC | reel video 15 s: 9,90 → 3,88 s | 0.4k |
| [r05](research/rounds/r05.md) ✅ | Bỏ file `.h264` tạm và bước mux bằng FFmpeg: muxer MP4 riêng, renderer ấm, temporal atlas | mux 201 → 26–28 ms, ghi SSD giảm 3–4 lần | 0.4k |
| [r06](research/rounds/r06.md) ✅ | Đi theo từng byte sau NVENC: ghi thẳng ra file, shared memory, `gpuThread` riêng | mux còn 2 ms (1 worker); reel video `--nvof` 2,40 → 2,13 s | 0.5k |
| [r07](research/rounds/r07.md) ✅ | Soi từng dòng đường nóng: IPC không ai đọc, session NVOF tạo lại, NVDEC native, CMAF | reel video 1,48 s; TTFB 507 → 65–86 ms | 0.7k |
| [r11](research/rounds/r11.md) ❌ | Gỡ 5 copy và khoá thừa còn lại (Core v4.2) | gần như 0: chúng không nằm trên đường găng | 0.3k |
| [r18](research/rounds/r18.md) ✅ | Ba câu hỏi gốc áp cho toàn engine: 12 mục | render ấm có audio −110 ms (−7,5%), fMP4 −31 ms | 1.6k |

- **Đã bác bỏ:** còn copy hay cấp phát texture ẩn, luồng NVENC đốt nửa nhân, NVDEC giải mã 8 lần (r13); cho Viz xuất NV12, V8 GC gây khựng (r09); throttle, DPC/ISR (r10); ghim nhân CPU (r10, r29); đọc lại audio chỉ tốn 3,5 ms (r18: thật ra ~90 ms). [Bằng chứng](research/refuted.md#copy-cấp-phát-hệ-điều-hành)
- **Còn mở:** đọc shared memory không copy khi live, nối cuốn chiếu cho video dài.
- **Xem thêm:** r50, r57, r61.

### Chờ, khoá, nhịp paint

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r01](research/rounds/r01.md) ✅ | Vòng chờ stop-and-wait: 1 seek mỗi rAF, nhiều frame trong ống | `dom-motion` 2 s blur 8: 12,08 → 4,44 s | 0.7k |
| [r09](research/rounds/r09.md) ✅ | 12 giả thuyết: CPU đứng chờ GPU, bão BeginFrame rỗng | `--nvof` w=2 nhanh hơn 48,6%, CPU luồng chính −28 đến −46% | 0.8k |
| [r13](research/rounds/r13.md) ✅ | rAF vô điều kiện, khoá `devMtx`, quét nhịp paint | 720 Hz: blur 8 −8,6% wall, −22% CPU | 0.9k |
| [r14](research/rounds/r14.md) 📏 | Phản biện 10 điểm câu "đã đo đủ" | trần cũ đo sai hệ quy chiếu; NVENC thật ra đã đạt 94–100% trần ở QP 14 | 0.9k |
| [r31](research/rounds/r31.md) ✅ | 4 ứng viên; 360 Hz khi có WebGL và ≥ 3 worker | `e-pixi` w=4 −18,1%; hạ nhịp cho mọi trang làm `motion-dom` chậm 10–18% | 2.4k |

- **Đã bác bỏ:** ~5 ms/subframe là trần của Chromium, seek sớm thì bị gộp frame (r01); `HeadlessExperimental.beginFrame` (r09, r26); nhịp 72 Hz (r13), hạ nhịp cho mọi trang (r31, r34), 240–360 Hz ở 2 worker (r37); cổng in-flight hay cờ compositor bóp trang nặng (r27). [Bằng chứng](research/refuted.md#chờ-khoá-nhịp-paint)
- **Còn mở:** mở `beginFrame` đồng bộ cho OSR (phải vá Electron, bớt ~30% một nhân).

### NVENC, OFA, shader, xung nhịp

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r04](research/rounds/r04.md) ✅ | Dòng thời gian từng chặng, rồi làm ít việc đi: `--nvof` vẽ 1 frame thay vì 8 | `dom-motion` 8 s có blur: 4,42 → 1,99 s | 0.6k |
| [r10](research/rounds/r10.md) ✅ | Tầng silicon: xung, DPC, NVENC, OFA, shader | 0% throttle; shader blur 517 → 105 µs; `--nvof` 0,87 → 0,72 s | 0.9k |
| [r15](research/rounds/r15.md) ✅ | Quét QP: trần NVENC phụ thuộc QP | QP 14 → 11: `dom-motion` 24 s nhanh hơn 24,6%, file +51% | 1.4k |
| [r16](research/rounds/r16.md) ✅ | Preset `balanced`: P4 → P2 | nhanh hơn 1,55–1,70×, PSNR −0,05 dB | 1.3k |
| [r17](research/rounds/r17.md) ⏳ | Các nút NVENC sâu; GPU hạ xung khi nghỉ | nút: trong nhiễu. Nghỉ quá ~1,5 s thì render sau chậm thêm 190–330 ms, chưa sửa | 1.2k |

- **Đã bác bỏ:** driver giới hạn số session (r09); shader bị chặn bởi tính toán, cần LDS cho dilate (r10); NVENC bị đói 15%, `ll`/`ull` nhanh hơn (r14); QP thấp thì chậm hơn (r15); P4 đẹp hơn đáng kể (r16); mvPrecision, CAVLC, 8×8, GOP, slice (r17); kích tải GPU ngắn để nó khỏi hạ xung (r18). [Bằng chứng](research/refuted.md#nvenc-ofa-shader-xung-nhịp-gpu)
- **Còn mở:** gỡ phạt hạ xung (15–25% với clip 15 s, gần 2× với clip ngắn); OFA ở nửa độ phân giải (`--nvof` tới ~1,5×); GPU nhiều NVENC; HEVC.

### Chromium vẽ trang nặng

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r20](research/rounds/r20.md) 📏 | Benchmark mặc định hoá ra chỉ phát lại một MP4 | thay bằng reel canvas thật: 9,7 s, nút thắt nằm ở Chromium | 0.5k |
| [r21](research/rounds/r21.md) ✅ | Các worker chung một GPU process nghẽn ở `CrGpuMain` | mỗi worker một process: reel canvas −39,5% (w=2), −42,1% (w=4) | 1.6k |
| [r22](research/rounds/r22.md) ⚙️ | Skia Graphite (`--graphite`) | reel canvas nhanh 2,55× nhưng vẽ sai cảnh hạt (thấp nhất 13,2 dB) và byte không lặp lại | 0.6k |
| [r23](research/rounds/r23.md) 📏 | Rà soát kết luận nào chỉ đúng cho trang nhẹ | "hết mức" chỉ là trần của ống dẫn; 2 giả thuyết đã bác bỏ bị lật lại | 0.6k |
| [r24](research/rounds/r24.md) 📏 | 5 trang thật | `motion-dom`, `effects` nghẽn raster; `webgl`, `dom-motion` nghẽn NVENC; atlas chậm thêm 112–176% trên trang nặng | 0.7k |
| [r25](research/rounds/r25.md) ❌ | `--num-raster-threads`, Graphite D3D12/Vulkan, 4–8 worker | trong nhiễu; D3D12 lỗi, Vulkan sai hình; mức −12,3% của r24 không lặp lại | 1.3k |
| [r27](research/rounds/r27.md) 📏 | Phạt khi nhiều worker, raster thừa | 3 worker ngồi chơi ~7 s; 177/177 layer bị raster lại mỗi frame. Sửa ở r28 | 0.9k |
| [r29](research/rounds/r29.md) 📏 | Phân phối từng frame, turbo, mô hình USL, thí nghiệm 2³ | 85,6% phạt nhiều worker là do CPU sụt turbo; virtual time có sàn 3,25 ms/frame. Sửa ở r30 | 2.0k |
| [r32](research/rounds/r32.md) 📏 | Phân loại nút thắt 14 trang; cơ chế lệch byte | chia không gian chậm hơn 12–90%, DrDc crash; tách được 2 cơ chế lệch byte | 1.4k |
| [r36](research/rounds/r36.md) ✅ | Giữ layer cho phần tử mượt (gradient, bóng, blur) khi phóng quá 1,25× | `motion-dom` −9 đến −12%; 7 cách đồng bộ rẻ không làm byte lặp lại | 3.1k |
| [r48](research/rounds/r48.md) ❌ | Vắt nốt reel canvas: segment, cờ V8, nhịp paint, cờ Skia | hết đòn bẩy giữ trùng byte, CPU 96–98%. Trang tự vẽ hạt bằng WebGL: 14,4 → 7,41 s (1 worker) | 1.3k |
| [r49](research/rounds/r49.md) 📏 | Trace bên trong luồng GPU của Chromium | 51% `CrGpuMain` là Skia tô path bằng CPU rồi upload; không cờ nào đổi được | 1.2k |

- **Đã bác bỏ:** canvas OSR vẽ bằng phần mềm (r09); `--num-raster-threads` (r25, r27); marker làm cả trang raster lại, nghẽn WDDM hoặc Copy engine (r27, r28); `--enable-zero-copy`, `msaa=0`, RawDraw, tắt GPU raster (r29); chia không gian, DrDc (r32). [Bằng chứng](research/refuted.md#chromium-vẽ-trang-nặng)
- **Xem thêm:** r28, r30, r33, r34, r58.

### Worker, segment, lập lịch

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r28](research/rounds/r28.md) ✅ | Hàng đợi chung cho mọi worker; `--composite-transforms` | `motion-dom` w=4 −29,6%; thêm composite: −69,2% (36 dB) | 1.8k |
| [r30](research/rounds/r30.md) ✅ | Virtual time đồng bộ, composite thành mặc định, số worker theo phần cứng, Gantt trong `--stats` | trang AI w=1 −27 đến −49%; `motion-dom` w=4 −65% | 2.2k |
| [r33](research/rounds/r33.md) ✅ | Cướp việc trong cùng GOP 2 s | `motion-dom` −5 đến −6%; IDR mịn hơn làm file phình tới +254% | 2.8k |
| [r46](research/rounds/r46.md) ✅ | Lịch virtual time theo khối liền nhau; chặn sự kiện CSS chạy giờ thật lúc tải | trang dài −13%, trang khác ±4% | 0.7k |
| [r54](research/rounds/r54.md) ✅ | RTX 5060: giới hạn worker cho clip ngắn quên tính subframe | blur 8: 3,04 → 1,92 s; cướp việc làm lệch byte ở 2 worker; 6–8 worker nhanh hơn trần 4 | 1.9k |

- **Đã bác bỏ:** segment 1 s hoặc 0,5 s cố định (r33); 4 segment 1,5 s, chia dồn đầu, cướp việc cho virtual time (r37); chung một GPU process cho clip ngắn (r38). [Bằng chứng](research/refuted.md#worker-segment-lập-lịch)
- **Còn mở:** nâng trần 4 worker mỗi NVENC (RTX 5060 nhanh nhất ở 8); cắt segment ngay sau keyframe của video nguồn (2–5%).
- **Xem thêm:** r21, r27, r29, r37, r38, r53, r56, r61.

### Trang không có `window.seek`

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r26](research/rounds/r26.md) ✅ | Đồng hồ ảo cho trang không có `window.seek` | 9/9 trang AI chạy được | 1.5k |
| [r37](research/rounds/r37.md) ✅ | Đuôi tua nhanh khi nhiều worker | w=4: `c-threejs` −29%, `e-pixi` −23%, `g-canvas-particles` −14% | 3.6k |
| [r40](research/rounds/r40.md) 📏 | 36 mẫu trang HTML/CSS/Canvas/WebGPU/SVG | 22 sạch, 9 lỗi. Sửa ở r41, r42 | 1.2k |
| [r41](research/rounds/r41.md) 🔧 | rAF bất đồng bộ, `requestIdleCallback`, ảnh lazy, WAAPI, ScrollTimeline, View Transitions, SMIL | hết crash và treo; `b-react-framer` w=1 −26% | 2.9k |
| [r43](research/rounds/r43.md) 📏 | 24 trang CDN/AI thật | 14 sạch, 7 nhóm lỗi. Sửa ở r44 | 1.2k |
| [r44](research/rounds/r44.md) 🔧 | Chờ mạng trước frame 0, sự kiện khi tua, `--load-timeout`, `<audio>` ảo | trang trắng hoặc treo giờ chạy đúng; WebAudio và emoji canvas chỉ cảnh báo | 2.9k |
| [r45](research/rounds/r45.md) 📏 | 7 video hoàn chỉnh kiểu AI làm | 11–19× (lạnh), 26–37× (ấm) so với Playwright; worker ấm ngồi chơi 69–92%. Sửa ở r46, r47 | 0.5k |
| [r47](research/rounds/r47.md) ✅ | Tua nhanh canvas: `clip()` theo phạm vi, `putImageData`; sửa mất hình chỉ vẽ một lần | title sequence −16%, infographic −7% | 0.7k |

- **Đã bác bỏ:** CDP `setVirtualTimePolicy`, cổng chặn đóng băng 3 mốc (r26); bỏ `gl.uniform*` và `bufferSubData` khi tua (r37). [Bằng chứng](research/refuted.md#trang-không-có-windowseek)
- **Còn mở:** HyperFrames xuất HDR, alpha và GIF.
- **Xem thêm:** r30, r46, r60.

### Khởi động, tải trang

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r38](research/rounds/r38.md) ✅ | Chi phí khởi động và tắt cố định của CLI chạy một lần | clip 3 s −41 đến −48%, 6 s −23 đến −41% | 3.4k |
| [r39](research/rounds/r39.md) ✅ | `toBlob`, `convertToBlob`, `requestIdleCallback` bị đói idle | `effects` 15 s lạnh: 11,09 → 4,61 s, hết hai đỉnh | 3.5k |

- **Đã bác bỏ:** `SIGKILL` để tắt nhanh (chậm hơn 349 ms), `NODE_COMPILE_CACHE`, `userDataDir` bền (r38); gỡ `--run-all-compositor-stages-before-draw` (r39, đo được lợi nhưng không ship). [Bằng chứng](research/refuted.md#khởi-động-tải-trang)
- **Xem thêm:** r05 (renderer ấm), r17 (GPU hạ xung), r57 (khởi động encoder Intel).

### Trang có `<video>`

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r02](research/rounds/r02.md) ✅ | Seek `<video>` tốn O(GOP²): demuxer riêng, giải mã tuần tự | 100 → 0,67–1,7 ms/frame | 0.3k |
| [r19](research/rounds/r19.md) 🔧 | Video native lệch nửa pixel | 40,7 → 49,7 dB so với nguồn | 0.7k |
| [r42](research/rounds/r42.md) 🔧 | `<video>` đọc qua `drawImage`, WebGL, WebGPU bị đứng hình | chuyển sang `VideoFrame`: 6 → 46–48 dB | 2.9k |

- **Xem thêm:** r07 (NVDEC native), r18.

### Byte lặp lại

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r12](research/rounds/r12.md) 🔧 | Hash lạnh khác ấm | seek trước rồi mới reset compositor | 0.3k |
| [r34](research/rounds/r34.md) ✅ | Canvas 2D trên GPU lệch byte (atlas chữ SDFT, canvas sang canvas) | reel canvas trùng byte ở mọi số worker; mở lại cướp việc: −17,5% | 3.1k |
| [r55](research/rounds/r55.md) ⏳ | Backend CPU: chữ variable font đổi weight lệch theo lịch sử worker | chưa sửa, đã ghi vào giới hạn | 0.5k |
| [r59](research/rounds/r59.md) 🔧 | CI Linux lệch đúng 1 macroblock: lookahead thread của libx264 | `sync-lookahead=0` + 3 luồng: trùng mọi lần | 1.4k |
| [r60](research/rounds/r60.md) 🔧 | View Transitions lệch 1 frame khi máy bận | giữ animation ở 0 tới bước frame kế tiếp | 1.0k |

- **Đã bác bỏ:** bỏ reset compositor ở segment đầu (r18); chỉ cho 1 frame chờ vẽ (r33); cờ Skia/Chromium (r34); đồng bộ rẻ trên shared texture, hạ cấp layer rồi nâng lại (r36); `weightp=0`, `-threads 1`, đổ lỗi cho capture (r59). [Bằng chứng](research/refuted.md#byte-lặp-lại)
- **Còn mở:** DOM/CSS nặng trên GPU (r32, r36); capture trên HD 630 (r56–r58); cướp việc ở blur 8 với 2 worker (r54); chữ variable font (r55).

### Intel iGPU và AMD GPU (Media Foundation)

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r56](research/rounds/r56.md) ✅ | Chồng ffmpeg ở ranh giới segment (QuickSync) | `dom-motion` 12 s −8,5% | 3.4k |
| [r57](research/rounds/r57.md) ✅ | Direct QuickSync, không copy, qua Media Foundation | `dom-motion` 6 s: 8,23 → 4,08 s | 2.2k |
| [r58](research/rounds/r58.md) ✅ | Nút thắt chuyển sang engine 3D: encode low-power (VDENC) | `dom-motion` 6 s: 4,08 → 3,49 s, file nhỏ một nửa | 2.9k |
| [r64](research/rounds/r64.md) ✅ | Media Foundation (`AMDh264Encoder`) trên RX 9060 XT: bỏ marker treo 2 s, tắt cờ low-latency nối tiếp hoá, mở `coopSteal` cho AMD MF (không Intel), bật mặc định (trần 775–790 fps là suy diễn) | `dom-motion` 6 s: 3,67 → 0,90 s lạnh (4,7× Playwright), 0,48 s ấm (748 fps, 96,6% VCN); `canvas-reel`: 6,16 → 4,22 s lạnh, 2,65 s ấm (w=6) | 3.3k |
| [r65](research/rounds/r65.md) ✅ | Direct AMF (`amfrt64.dll`) mặc định trên AMD + `QueryTimeout` poller + fallback AMF→MF→ffmpeg + `CoCreateInstance` sửa `0x80070057` + khảo sát D3D11 flow blur | `canvas-reel`: −237 ms lạnh (4,18 s) / −78 ms ấm (3,34 s) vs MF; pixel & byte khớp MF; 254/254 test AMD pass, 60/60 soak sạch; D3D11 flow blur 0,70 ms/khung (+1,91 dB vs sub1) | 3.8k |
| [r66](research/rounds/r66.md) ⚠️ | D3D11 compute-shader optical flow cho AMD (**đã bỏ ở r67 vì rách viền chữ**) + worker tự động (tuỳ chọn từ r67, trần 6) + cướp việc nhanh hơn + giải thích lệch byte `w=8` | `dom-motion` 6 s `--nvof`: **49,08 dB**, **0,99 s** lạnh / **0,52 s** ấm; ⚠️ r67: `canvas-reel` vỡ vòng ở f295–298 & rule worker chưa chạy trên `cr15` | 3.9k |
| [r67](research/rounds/r67.md) ⚠️ | Kiểm chứng stall (0/124 lượt), đường găng E2 + chia nhiều worker E3, compute flow E4 không đạt nên **bỏ `--nvof` trên AMD**, định vị E5 (`s3` f361/362 & `s7` f840+, **chưa rõ nguyên nhân**), sửa `close()` treo; tự thêm worker **mặc định tắt** vì `motion-dom` 15 s lạnh +5,6% | `cr60` **−18,3%** ấm (`6270→5125 ms`) / **−13,1%** lạnh; `cr15` ấm **−11,8%** (`3539→3122 ms`, `w=5`); blur `effects`/`motion-dom` **0/360** xấu (RTX), `dom-motion` 47,07–47,18 dB; `cold40` 0 lỗi | 4.6k |

- **Đã bác bỏ:** phần cứng QuickSync là trần, cờ khởi tạo QSV, nhiều lệnh ghi pipe, 2 worker trên 2 nhân, đọc về NV12 (r56); capture là nút thắt, kích hoạt encoder sớm, kernel bận do driver đồ hoạ (r58); `MF_LOW_LATENCY`/`AVLowLatencyMode` có lợi hoặc vô hại trên AMD, AMD có vách QP như NVENC, `h264_mf` chậm hơn `h264_amf` là do phần cứng MFT chứ không phải cờ low-latency (r64). [Bằng chứng](research/refuted.md#intel-igpu)
- **Còn mở:** page fault của canvas 2D trong Chromium trên Intel 2 nhân; ICQ cho Intel; iGPU Intel mới hơn; nâng trần 4 worker cho máy mạnh khi chạy ấm.

### CPU: Linux, macOS, Colab

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r50](research/rounds/r50.md) ✅ | Backend CPU cho Linux/macOS/Colab, đi theo từng byte | 1,57–2,35× so với Playwright. ⚠️ "Không gỡ được 2 bản copy của Electron" là sai, xem r61 | 1.6k |
| [r51](research/rounds/r51.md) ✅ | Colab thật (CPU và T4); WebGL trên GPU NVIDIA | `webgl` 4 s trên T4: 298 → 18 s; compositor GPU nhanh hơn nhưng mất ~4% frame canvas | 1.3k |
| [r52](research/rounds/r52.md) 📏 | Đo theo tầng: VM 4 nhân, Colab CPU, T4 | 52 ms CPU/frame: x264 20, Electron 19. ⚠️ "Hết overhead gỡ được" là sai, xem r61 | 1.1k |
| [r53](research/rounds/r53.md) 🔧 | `bench` chuẩn trên Linux và Colab; bench chọn sai số worker | reel 15 s: VM 21,9 s, Colab CPU 127 s, T4 84 s | 0.8k |
| [r61](research/rounds/r61.md) ✅ | Linux x64: đọc thẳng shared memory của Chromium; x264 và chia đoạn mới | `dom-motion` 6 s 5,19 → 3,72 s; blur 8 nhanh hơn 1,45×; sửa `showModal()` | 3.0k |
| [r62](research/rounds/r62.md) 📏 | macOS trên máy ảo Apple Silicon: capture Metal, `--encoder vt`, lần chờ decode 15 s | `dom-motion` 6 s 1,84 s (Playwright 1 trình duyệt PNG 48,55 s); `--encoder vt` không chạy được trên máy ảo (OSStatus -12903) | 1.0k |
| [r63](research/rounds/r63.md) 📏 | macOS theo từng tầng: chép, đổi màu, x264, capture không nén, số worker | chép ~0,2 ms/frame; bỏ hẳn việc nén chỉ nhanh hơn 1,47×; tự động 5 worker chậm hơn 2 worker 1,1–2,0× | 3.0k |
| [r69](research/rounds/r69.md) ✅ | WebGL không GPU: Mesa llvmpipe thay SwiftShader (tuỳ chọn); 3 s chờ một frame đã nhận khi WebGL chạy qua `gl-egl` | `webgl` 1 s 16,31 → 7,45 s, three.js 7,35 → 5,04 s; lệch SwiftShader ≥ 46 dB; đường NVIDIA chưa đo | 1.3k |
| [r70](research/rounds/r70.md) ❌ | Thay Chromium bằng Servo (Rust), vẽ bằng llvmpipe rồi `swgl` | `dom-motion` nhanh hơn 1,3×, `motion-dom` chậm hơn 1,7×; thiếu `mask-image` và chữ gradient. GPU chưa đo | 1.2k |
| [r71](research/rounds/r71.md) ❌ | Encoder H.264 tự viết, chỉ mã hoá khối đổi; đo phần thừa còn lại mà không đánh đổi | Trang đổi ~1% khối nhanh hơn 1,4–1,6×, nhưng file ×2,5–4 ở trang chuyển động nên không đưa vào. Không đánh đổi thì trên CPU còn tối đa ~8% | 1.6k |
| [r72](research/rounds/r72.md) ❌ | Engine viết từ đầu: Blood Browser, Obscura, jillclimb; trần khi engine vẽ mất 0 ms | Nhanh hơn 1,2–1,3× ở trang nhẹ, chậm 1,6–5,6× ở trang nặng (bản mới của Blood Browser: 3,7×), sai hình. Trần 2,3× trên GSAP và `dom-motion` | 1.3k |

- **Đã bác bỏ:** chỉnh malloc, chỉ lấy vùng dirty, `getBitmap()`, `crop()`, tắt lookahead của x264 (r50); huge page, `hwupload_cuda`, x264 1 luồng (r51); ffmpeg tốn ẩn, CRC32 làm chậm, tách layer grain (r52); phải vá Electron mới bỏ được 2 bản copy, chạy lockstep, đổi nhịp paint, quá 3 worker trên 4 vCPU (r61); WebGL trên Mesa cho mọi trang (r69); thay Chromium bằng Servo (r70), Blood Browser, Obscura trên CPU (r72); encoder tự viết, vì file to (r71); các lần chép làm Mac chậm, thêm frame trong ống, nới hàng đợi YUV trên Mac (r63). [Bằng chứng](research/refuted.md#cpu-linux-macos-colab)
- **Còn mở:** đo lại Colab sau r61, nhất là WebGL trên T4 sau bản sửa của r69; Servo trên GPU thật (r70); đổi màu chỉ hàng đổi, vá x264 bỏ phần cố định (r71); trang có GIF, `<video>`, iframe vẫn đi đường cũ (mất 1,2–1,4×); Linux Arm; đo Mac thật bằng `bench/mac-probe.mjs`, số worker trên Mac ([macos.md](research/macos.md)); `mmap` qua addon (2–3%); capture bằng GPU trên Linux.
- **Xem thêm:** r55, r59, r60.

### Mốc và so sánh

| Vòng | Đã thử | Kết quả | ~token |
| --- | --- | --- | --- |
| [r00](research/rounds/r00.md) ⚠️ | Baseline ~8 ms/subframe, kết luận "giới hạn của Chromium" | sai: r01 nhanh hơn 2–3× | 0.2k |
| [r08](research/rounds/r08.md) 📏 | So với Playwright | `page.screenshot()` chiếm 66–93% thời gian của Playwright | 0.2k |

## File chi tiết

| File | Mục cũ | Đọc khi | ~token |
| --- | --- | --- | --- |
| [machines.md](research/machines.md) | mới | Tối ưu cho một máy: mốc đã đo, các bước, mặc định nào chỉnh trên máy nào | 2.5k |
| [macos.md](research/macos.md) | mới | Làm gì trên Mac: đường đi của một frame, API của Apple, lệnh đo sẵn, nghi phạm chưa đo | 2.8k |
| [method.md](research/method.md) | 2 | Cần cách nghĩ: vòng lặp (2.1), 13 mẫu suy luận (2.2), các tầng đo (2.3), 14 quy tắc (2.4), câu hỏi hai bước (2.5) | 3.9k |
| [tools.md](research/tools.md) | 3 | Cần một phép đo: từng chặng, trần silicon, CPU theo luồng, Perfetto, D3D11, shader, PSNR | 2.9k |
| [refuted.md](research/refuted.md) | 5 | Sắp thử một ý tưởng: bằng chứng của từng giả thuyết đã bác bỏ, chia theo chủ đề | 8.0k |
| [no-gain.md](research/no-gain.md) | 6 | Sắp dọn code trên đường nóng: những thay đổi không nhanh hơn, và vì sao | 1.2k |
| [limits.md](research/limits.md) | 1.2, 7 | Cần biết khối nào chặn workload nào, theo máy | 2.2k |
| [open-work.md](research/open-work.md) | 8 | Tìm việc để làm: lý do và lợi ích dự kiến | 3.7k |
| [checklists.md](research/checklists.md) | 9.1–9.3 | Trước khi tối ưu, lệnh benchmark chuẩn, sau khi sửa | 0.9k |
| [capture-invariants.md](research/capture-invariants.md) | 9.4 | **Bắt buộc** trước khi sửa capture hoặc cờ Chromium: vỡ một điều là hình rách mà không báo lỗi | 0.3k |
| [reference.md](research/reference.md) | 10 | Tra biến môi trường để A/B, đường đi của một frame, thuật ngữ | 2.4k |
| [results.md](research/results.md) | 1.1, 1.3 | Trước và sau của đợt đầu, các commit | 2.1k |

## Thêm một vòng

1. Viết `research/rounds/rNN.md` với số kế tiếp (tới là r73; r68 đang nằm ở nhánh khác), theo khung: khởi nguồn → đo → phát hiện → sửa → kết quả. Ghi máy, trang, lệnh, commit, và phần chưa giải thích được.
2. Thêm **một dòng** vào bảng chủ đề ở trang này: đã thử gì, kết quả bằng số, giá token (số byte / 3).
3. Ý tưởng bị bác bỏ: thêm một hàng vào [refuted.md](research/refuted.md) và vài chữ vào dòng **Đã bác bỏ**.
4. Vòng mới lật kết luận cũ: ghi "Về sau" ở đầu file vòng cũ và ⚠️ ở dòng của nó.
5. Mốc hoặc nút thắt của một máy đổi: sửa [machines.md](research/machines.md) và [limits.md](research/limits.md).

Chi tiết không viết vào trang này. Nó được đọc nhiều nhất nên phải ngắn.
