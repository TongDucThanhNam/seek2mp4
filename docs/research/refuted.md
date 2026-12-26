# 5. Các giả thuyết đã bị bác bỏ

[← Mục lục](../PERFORMANCE-RESEARCH.md)

Đọc bảng này trước khi đề xuất tối ưu mới, để không đo lại những thứ đã đo.

## Chờ, khoá, nhịp paint

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| ~5 ms/subframe là giới hạn cứng của Chromium | Chạy tự do đạt 2,75 ms; sửa pipeline nhanh hơn 2–3× | [r01](rounds/r01.md) |
| Seek sớm hơn thì Chromium sẽ gộp frame | Chỉ đúng khi seek 2 lần trong cùng BeginMainFrame; 1 seek/rAF cho 0 rewind | [r01](rounds/r01.md) |
| `HeadlessExperimental.beginFrame` dùng được qua CDP | Electron 45 báo `'HeadlessExperimental.enable' wasn't found` | [r09](rounds/r09.md) |
| Paint rate nên là `fps × 1,2` (72 Hz) | 120 Hz đã chậm 5,9×; seek2mp4 paint 300–700 lần/s | [r13](rounds/r13.md) |
| Còn 129 ms tranh chấp khoá chưa giải thích | Nhầm tổng cộng dồn với trung vị; sau v4.3 `calls=0` | [r14](rounds/r14.md) |
| `maxInFlight`, `paintRate`, hay `compositorSyncArgs` (`--run-all-compositor-stages-before-draw`, `--disable-partial-raster`, `--disable-new-content-rendering-timeout`) đang bóp cổ trang nặng | Thả toàn bộ cổng seek2mp4 + chạy rAF tự do cho 0,0% trên `motion-dom` (`47,70` vs `47,72 ms/f`), −8,9% trên `particles`, −12,3% trên `effects`; nút thắt là raster trong `CrGpuMain` | [r27](rounds/r27.md) |
| Hạ `paintRate = 240 Hz` cho toàn bộ trang `getContext('2d')` có chi phí không đáng kể | Gây trần nhịp `4,17 ms/frame` làm chậm nặng trang canvas nhẹ (A/B/B/A ấm `w=4`: `g-canvas-particles` **+14,04%**, `examples/canvas.html` **+24,42%**); chỉ nên cổng theo tín hiệu `canvas-to-canvas` (`drawImage`/`createPattern`) | [r34](rounds/r34.md) |
| Hạ `paintRate` xuống `360 Hz` hoặc `240 Hz` ở `w=2` cho trang WebGL VT | `360 Hz` giúp `e-pixi` (−8,4%) nhưng làm chậm `c-threejs` (**+12,9%**) và `g-canvas-particles` (**+22,4%**); `240 Hz` làm chậm cả ba (+20% đến +73%) | [r37](rounds/r37.md) |

## Copy, cấp phát, hệ điều hành

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| Cho Viz xuất NV12 sẽ nhanh hơn | NV12 4,06–4,19 ms/paint so với BGRA 2,41 ms | [r09](rounds/r09.md) |
| V8 GC gây pause 10–30 ms | `--trace-gc`: 3 scavenge, tổng 1,51 ms, 0 mark-compact | [r09](rounds/r09.md) |
| GPU bị throttle nhiệt/điện | 0% throttle, 59°C, 86,7/130 W | [r10](rounds/r10.md) |
| DPC/ISR gây spike | `% DPC` 0,6–2,5%, không có bão | [r10](rounds/r10.md) |
| Ghim luồng vào một nhân sẽ nhanh hơn | Ghim core 0 tệ hơn; 5600H chỉ 1 CCX | [r10](rounds/r10.md) |
| `nvThread` (AVCC + SHM) đốt 0,5 nhân | 27 µs/frame, 1,6% một nhân | [r13](rounds/r13.md) |
| Có copy hoặc cấp phát texture ẩn | 1 copy cần thiết/đường, 0 `CreateTexture2D` khi render | [r13](rounds/r13.md) |
| NVDEC decode 8× khi `sub=8` | 1,00×/frame | [r13](rounds/r13.md) |
| Đọc lại audio mỗi render chỉ tốn ~3,5 ms | A/B đầu-cuối: ~90 ms mỗi render ấm | [r18](rounds/r18.md) |
| Ghim CPU affinity cho từng worker sẽ giảm phạt đa worker (`w=4`) trên cảnh hạt | Kiểm soát 6 điều kiện (Q3): unpinned `68,94 ms/f` vs ghim 4 nhân vật lý `68,78 ms/f` (−0,2%, vô nghĩa); ghim 1 luồng logic tệ hơn **+13,1%** (`77,79 ms/f`); 85,6% phạt là sụt xung turbo đa nhân CPU | [r29](rounds/r29.md) |

## NVENC, OFA, shader, xung nhịp GPU

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| Driver giới hạn số session NVENC | Mở 10 session đồng thời: 10/10 OK | [r09](rounds/r09.md) |
| Shader chậm hơn lý thuyết 55× | Các shader chính bị giới hạn bởi băng thông khi chạy (77–96%), không phải tính toán | [r10](rounds/r10.md) |
| Cần LDS cho dilate | Dilate chỉ 57 µs | [r10](rounds/r10.md) |
| NVENC bị đói 15% | Trần cũ sai hệ quy chiếu; thêm worker không đổi wall | [r14](rounds/r14.md) |
| `ll`/`ull` tuning nhanh hơn `hq` | `hq` 683/709/1.456 ms, `ll` 688/708/1.461, `ull` 691/738/1.476 | [r14](rounds/r14.md) |
| Trần NVENC là hằng số của phần cứng; QP chỉ ảnh hưởng chất lượng và dung lượng | Ở QP 11 NVENC (99% bận) tốn 1,165 ms/frame so với 1,452 ms ở QP 14 | [r15](rounds/r15.md) |
| QP thấp hơn (nhiều bit hơn) thì NVENC chậm hơn | QP 1–12 đều nhanh hơn QP 14 | [r15](rounds/r15.md) |
| Preset NVENC chậm hơn (P4) cho chất lượng tốt hơn đáng kể ở QP cố định | P4 chậm 1,8× so với P1, PSNR chỉ +0,04 dB, file nhỏ hơn 6,5% | [r16](rounds/r16.md) |
| `--nvof` balanced bị OFA chặn | Ở QP 11 + P4: ENC 100%, OFA 79%. Chỉ sau khi đổi sang P2 mới bị OFA chặn (89%) | [r16](rounds/r16.md) |
| Còn nút NVENC tầng sâu chưa vặn (mvPrecision, CAVLC, 8×8, số tham chiếu, GOP, slice) | Tất cả trong nhiễu; nhiều slice chậm hơn | [r17](rounds/r17.md) |
| Warm renderer luôn nhanh như benchmark | Chỉ đúng khi render liền nhau; nghỉ > ~1,5 s thì phạt 190–330 ms do GPU hạ xung | [r17](rounds/r17.md) |
| Kích tải GPU ngắn lúc bắt đầu render kéo GPU ra khỏi P8 sớm | Copy D3D11 25 ms: −14 / −20 / +23 ms (ngưỡng −100 ms); xung video vẫn leo chậm | [r18](rounds/r18.md) |

## Chromium vẽ trang nặng

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| Canvas2D trong OSR bị software raster | `getGPUFeatureStatus()`: `2d_canvas: enabled`, ANGLE D3D11 | [r09](rounds/r09.md) |
| `--num-raster-threads` giúp tăng tốc trang DOM nặng ở `w >= 4` | Với OOP-Raster GPU, raster chạy trên luồng `CrGpuMain` chứ không phải CPU raster pool; quét 2..8 luồng ở w=4 chỉ −1,2% đến −1,8% (nhiễu) | [r25](rounds/r25.md), [r27](rounds/r27.md) |
| WDDM GPU time-slicing hoặc Copy engine nghẽn trên `motion-dom` / `particles` | Performance Counters WDDM cho thấy 3D engine chỉ bận 9–30% (`0,09–0,30×` wall), Copy engine 0%; tài nguyên bão hoà là 6 nhân CPU (90–99%) | [r27](rounds/r27.md) |
| Marker `#__mk` hoặc `--disable-partial-raster` gây invalidation toàn trang khiến 177 layer bị raster lại | Cô lập `noop_seek` cho `1,0 RT/f` (`#__mk` tự raster 1 tile 8×1, <0,05 ms/f) và `0` layer trang nào bị chạm; bỏ `--disable-partial-raster` giữ nguyên `172,7` và `15,8 RT/f`. Toàn bộ re-raster do heuristic raster-scale/subpixel của Chromium | [r28](rounds/r28.md) |
| `--enable-zero-copy` hoặc `--gpu-rasterization-msaa-sample-count=0` tăng tốc raster trên `motion-dom` / `effects` | Đo 4 s w=1 (Q4): `zero-copy` −0,1% (`motion-dom`) / −0,6% (`effects`), `msaa=0` +0,7% / −1,3% — hoàn toàn trong nhiễu | [r29](rounds/r29.md) |
| `--enable-features=RawDraw` giảm flush/raster trên DOM/CSS nặng | Đóng băng ở subframe 1 trên cả `motion-dom` và `effects` trong Electron OSR | [r29](rounds/r29.md) |
| Tắt GPU raster (`--disable-gpu-rasterization --num-raster-threads=6`) nhanh hơn trên trang nặng ở `w >= 4` | Ngay ở w=1 đã +0,5% trên `motion-dom` và **+38,9% chậm hơn** trên `effects`; trên đa worker tranh 6 nhân CPU với `CrRendererMain`/NVENC còn nặng hơn | [r29](rounds/r29.md) |
| Chia không gian (spatial split) vượt được giới hạn `CrGpuMain` trên trang nặng | Chậm hơn **+11,8% đến +90,1%** so với chia thời gian trên cả 3 trang nặng (`canvas-reel`, `motion-dom`, `effects`) và gây vỡ đường nối blur/bloom | [r32](rounds/r32.md) |
| `EnableDrDc` trên Chromium 156 tách luồng GPU trên Windows D3D11 | Bật được `drdc: enabled_on` nhưng crash GPU process (`0x80000003`) trên cả Ganesh và Graphite | [r32](rounds/r32.md) |

## Worker, segment, lập lịch

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| Lưới IDR cố định mịn (`1,0 s` / `0,5 s`) giải quyết straggler trong ngân sách dung lượng `<= +1,5%` | `1,0 s` chỉ giảm `canvas-reel` −5,9% mà phình 12/14 trang tới **+84,12%** (`i-slides-timers`); `0,5 s` phình 14/14 trang tới **+254,58%** (`canvas-reel` +2,25%) | [r33](rounds/r33.md) |
| Chia video VT 6 s thành 4 segment đều (`1,5 s`) tận dụng worker thứ 4 sẽ nhanh hơn 3 segment ở `w=4` | Chậm hơn trên cả 3 trang mục tiêu (`c-threejs` **+4,0%**, `e-pixi` **+5,7%**, `g-canvas-particles` **+4,6%**) do tranh chấp GPU/CPU 4 worker + 270 frame FF ở `s3`, đồng thời làm phình dung lượng DOM (`a-gsap` **+6,69%**, `b-react-framer` **+16,89%**, `i-slides-timers` **+31,91%**) | [r37](rounds/r37.md) |
| Bật cướp việc hợp tác (`outMode=4` CPU SHM) cho segment VT ngắn 200–350 ms | Làm chậm nặng `a-gsap` (**+19,8%**, `530→635 ms`), `i-slides-timers` (**+19,3%**, `534→637 ms`), `e-pixi` (`947→1.058 ms`), `c-threejs` (`815→823 ms`) vì reset/warmup helper + PCIe readback/upload tốn ~100–130 ms | [r37](rounds/r37.md) |
| Chia segment VT dồn đầu `(a)` (`[156,114,90]` ở 6 s, `[150..86]` ở 15 s, `[160..92]` ở 30 s) cải thiện tốc độ đa worker trên nền Bước 1 | Ở `6 s w=2` không đạt `>= 5%` (`c-threejs` −2,9%, `e-pixi` −4,9%); ở `6 s w=4` làm `e-pixi` chậm **+5,4%**; ở `30 s w=4` làm `c-threejs` chậm **+4,7%** và `e-pixi` chậm **+19,0%** (`3.285→3.909 ms`) do tổng tiền tố FF đợt 1 tăng +27% | [r37](rounds/r37.md) |
| Dùng shared-host `w=2` mặc định cho mọi clip ngắn 5–8 s | Nhanh hơn ~100 ms trên trang AI/nhẹ nhưng làm trang DOM nặng (`motion-dom` 6 s) chậm thêm **~250 ms** do tranh chấp luồng `CrGpuMain` dùng chung; giữ multi-process mặc định | [r38](rounds/r38.md) |

## Trang không có window.seek

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| CDP `Emulation.setVirtualTimePolicy` đủ để lái rAF/CSS/OSR trong Electron 45 | Đẩy được `performance.now`/`setTimeout` nhưng `rafCount=0`, CSS `animTime=0`, OSR `paintCount=0`; `HeadlessExperimental.beginFrame` không tồn tại | [r26](rounds/r26.md) |
| Kiểm tra đóng băng 3 mốc (`0 / 0,5 / 1,5 s`) làm cổng chặn cứng | Dương tính giả trên trang khởi động chậm (`l-slow-start`, bắt đầu lúc 2 s) và làm bẩn trạng thái trang | [r26](rounds/r26.md) |
| Bỏ qua `gl.uniform*` / `gl.bufferSubData` trong fast-forward WebGL cắt phần lớn chi phí FF của Three.js/PixiJS | Không an toàn (phá cache uniform của Three.js và cập nhật từng phần buffer của PixiJS) mà trần tối đa chỉ đạt **−17,1 ms** (`c-threejs`: `73,2→56,1 ms`) và **−18,1 ms** (`e-pixi`: `60,3→42,2 ms`) vì JS cảnh và biên dịch shader chiếm phần lớn | [r37](rounds/r37.md) |

## Khởi động, tải trang

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| Dùng `proc.kill('SIGKILL')` để cắt nhanh thời gian tắt Electron sau khi ghi xong MP4 | Chậm hơn **+349 ms** so với gửi `shutdown` sạch: `SIGKILL` chỉ giết tiến trình Browser và bỏ rơi pipe tiến trình con GPU/Renderer cho tới khi hết hạn `taskkill` 400 ms | [r38](rounds/r38.md) |
| Bật `NODE_COMPILE_CACHE` giảm đáng kể thời gian khởi động lạnh CLI/worker | Biên lợi nhỏ trong nhiễu: `--version` `72,5 → 70,4 ms` (−2,1 ms), `a-gsap 6 s` `1.986 → 1.974 ms` (−12 ms, −0,6%) vì `dist/*.js` chỉ ~160 KB (~15 ms parse) | [r38](rounds/r38.md) |
| Dùng trực tiếp `userDataDir` bền vững thay vì junction vào tập cache | Chỉ tiết kiệm ~20 ms (`1.983 → 1.963 ms`, −1,0%) nhưng đánh mất cách ly profile sạch (cookies/`localStorage`/service workers tồn dư giữa các lần render) | [r38](rounds/r38.md) |
| Rò rỉ cache-set (`set-0..set-15`) hoặc chuyển khoá vòng 38 gây nhảy +5,7 s hai đỉnh trên `effects` | 10/10 lượt mặc định đều dùng `set-0`; tràn sang `set-1` lạnh khi chạy 0 ms nối đuôi chỉ tốn `+100 ms`, và cache GPU/shader rỗng hoàn toàn chỉ tốn `+400 ms` (`2.540` vs `2.140 ms`), không liên quan tới bước nhảy `+5.700 ms` | [r39](rounds/r39.md) |
| Dò virtual-time / `window.ready`, giải mã blob URL hoặc khởi tạo NVENC gây nhảy +5,7 s trên `effects` | `--seek custom` vẫn hai đỉnh `3.026–8.822 ms`; giải mã blob URL tốn `26–54 ms` và khởi tạo NVENC tốn `288–298 ms` đều như nhau ở cả hai nhánh; 100% thời gian thừa nằm trong `toBlob()` bị đói idle-task | [r39](rounds/r39.md) |
| Gỡ cờ `--run-all-compositor-stages-before-draw` để sửa đói idle ở mức nền (đã đo, **không ship**) | Đo được `effects` 3 s `2.112 ms`, 15 s `4.583 ms`, 5/5 trang tất định `EXACT`, nhưng chỉ nhanh hơn phương án `toBlob` fast-path + bơm idle 20 Hz vài chục ms trong khi mang rủi ro thiếu tile / không tất định đa worker dưới tải nặng | [r39](rounds/r39.md) |

## Byte lặp lại

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| Bỏ reset compositor ở segment đầu là an toàn vì trang vừa tải sạch | `dom-motion NVOF warm run 2` lệch hash với cold w=1 | [r18](rounds/r18.md) |
| Tách commit Blink/Viz = 1 (chờ `wc.on('paint')`) khỏi pipeline D3D11/NVENC = 3 giúp `motion-dom`/`effects` `w1==w1` `EXACT` với chi phí `< 5%` | Vẫn **DIFF** trên cả 4 tổ hợp `motion-dom`/`effects` (`ct=false/true`) và chậm `motion-dom` **+8,0%**, `canvas-reel` **+22,1%** ở `w=4` | [r33](rounds/r33.md) |
| Các cờ Skia/Chromium (`msaa=0/4`, `--disable-canvas-aa`, `--skia-font-cache-limit-mb=0`, `--skia-resource-cache-limit-mb=0`, `--disable-skia-runtime-opts`, tắt `CanvasOopRasterization`/`UseDMSAAForTiles`/`Canvas2dDeferredFlush`, `--use-angle=gl`) hoặc reload/mở `BrowserWindow` mới loại bỏ được lệch GPU Canvas 2D | Tất cả vẫn giữ nguyên `33 px` lệch SDFT (ANGLE GL: `30 px`) và `2–3/10` lệch `f=362` vì `GrAtlasManager` tồn tại trong GPU `SharedContextState` | [r34](rounds/r34.md) |
| Hạ cấp 1 frame rồi promote lại (`repromote`) trên `--composite-transforms` giữ được độ nét chữ như hạ cấp vĩnh viễn | Làm `edge1-scale-text` tụt **`59,62 → 50,37 dB` (−9,25 dB)** và min **`44,02 → 38,21 dB` (−5,81 dB)**; chậm hơn phương án lọc nội dung mượt trên `motion-dom` (`3.037` vs `2.901 ms`) | [r36](rounds/r36.md) |
| Đồng bộ rẻ trên `useSharedTexture: true` (WebGL/2D `1×1` readback, `wc.capturePage(1×1)` trước/sau frame, trì hoãn `tex.release()`, D3D11 `Flush + EventQuery`, `IDXGIKeyedMutex`) tái tạo được tính tất định của `offscreen: true` | Tất cả vẫn lệch `2/6`–`3/8` trên `m_s2_chart_noop`/`effects`; `capturePage(1×1)` mỗi frame tốn **+24–28%**; shared NT texture của Chromium (`MiscFlags=0x0802`) **không có `IDXGIKeyedMutex`** (`E_NOINTERFACE`) | [r36](rounds/r36.md) |
| Byte lệch hiếm trên CI Linux do capture của Chromium (tile raster lại) | Frame YUV đưa vào ffmpeg giống hệt (0/120 khác) ở cả hai lần lệch bắt được; lệch nằm trong libx264 | [r59](rounds/r59.md) |
| `weightp=0` làm frame thread của x264 tất định | Vẫn lệch 0,1–0,6%; chỉ `sync-lookahead=0` (hoặc slice, hoặc 1 luồng) bỏ được | [r59](rounds/r59.md) |
| `-threads 1` là cách rẻ nhất để x264 tất định | Chậm hơn 25–30% khi x264 là nút thắt (render GPU `--encoder x264`) | [r59](rounds/r59.md) |

## Intel iGPU

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| Trên Intel HD 630, phần cứng/preset QuickSync là trần | Encode riêng từ file 97–111 fps (`veryfast` 96–97 fps), cả ống chỉ ~63 fps | [r56](rounds/r56.md) |
| Cờ khởi tạo QSV bớt được ~375 ms mỗi process ffmpeg | `async_depth 1`, `hwupload` dxva2/d3d11va, `low_power=1`: không nhanh hơn, lỗi hoặc treo | [r56](rounds/r56.md) |
| Ranh giới segment trên đường ffmpeg tốn vì chờ process cũ thoát | Spawn ffmpeg mới sớm chỉ được 12,40 / 12,31 so với 13,32 / 12,46 s; chỗ tốn là capture chờ backlog của ffmpeg cũ (730–850 ms) | [r56](rounds/r56.md) |
| Nhiều lệnh ghi pipe cùng lúc giúp ffmpeg không phải chờ event loop | 1 và 4 lệnh: 12,36 / 12,29 so với 12,27 / 12,42 s | [r56](rounds/r56.md) |
| 2 worker tận dụng CPU còn trống trên máy 2 nhân (i3-7100T) | 13,99 so với 12,64 s, CPU 95% | [r56](rounds/r56.md) |
| Đọc về NV12 để bỏ swscale trong ffmpeg đáng làm | swscale ~1 ms CPU/frame trên ~51 ms của cả ống: tối đa ~2% | [r56](rounds/r56.md) |
| Sau Direct QuickSync, capture (CPU) là nút thắt trên Intel | Engine 3D 80–90%: motion search của encoder chạy trên EU; low-power (VDENC) nhanh hơn 12–18% | [r58](rounds/r58.md) |
| Kích hoạt MFT trước khi tạo device D3D11 bỏ được ~300 ms khởi động | `ActivateObject` vẫn ~300 ms khi chạy song song, gắn D3D manager vẫn chờ device; 2 s −1,4%, 6 s 0% | [r58](rounds/r58.md) |
| Đợt kernel trên HD 630 do driver đồ hoạ | Luồng nóng là `ExpWorkerThread → MiRebuildLargePages` của ntoskrnl, do demand-zero fault của Chromium | [r58](rounds/r58.md) |
| Low-power làm hash thay đổi | Trace NV12 trước encoder khác 1–3 frame ở cả hai chế độ | [r58](rounds/r58.md) |

## CPU: Linux, macOS, Colab

| Giả thuyết | Bằng chứng bác bỏ | Vòng |
| --- | --- | --- |
| Cắt frame thành dải nhỏ hơn ngưỡng 1 MB của allocator để tránh page fault (backend CPU) | `crop()` cũng copy: 4,0–4,8 ms so với 3,2 ms khi lấy nguyên frame | [r50](rounds/r50.md) |
| Tinh chỉnh glibc malloc (`MALLOC_MMAP_THRESHOLD_` = 16 MB) giảm fault | Không đổi: Chromium/Electron cấp phát qua PartitionAlloc, không qua glibc | [r50](rounds/r50.md) |
| Chỉ lấy vùng dirty của Chromium | `toBitmap()` vẫn copy cả frame; dirty rect chiếm 74% số hàng (`dom-motion`), 66% (`motion-reel`), 100% (canvas); tiết kiệm tối đa 0,7 ms | [r50](rounds/r50.md) |
| `getBitmap()` không copy | Cũng copy như `toBitmap()` | [r50](rounds/r50.md) |
| Kernel pack YUV bị giới hạn bởi băng thông bộ nhớ (thu nhỏ bảng dither) | Bảng dither aliased không nhanh hơn (2,63 so với 2,27 ms); kernel bị giới hạn bởi tính toán, không phải bộ nhớ | [r50](rounds/r50.md) |
| Tắt lookahead/mbtree của x264 để nhanh hơn | Tổng thể tệ hơn | [r50](rounds/r50.md) |
| Bật Transparent Huge Pages trên Colab | `/sys` mount read-only trong runtime Colab | [r51](rounds/r51.md) |
| Tunable malloc của glibc làm ffmpeg/x264 bớt fault | Không đổi CPU-giây hay wall | [r51](rounds/r51.md) |
| `hwupload_cuda` trước `h264_nvenc` nhanh hơn | Chậm hơn đưa frame thẳng vào `h264_nvenc` | [r51](rounds/r51.md) |
| x264 1 luồng nhanh hơn trên máy 1 nhân vật lý | Giảm CPU-giây của ffmpeg nhưng wall không đổi trong A/B sạch | [r51](rounds/r51.md) |
| Trên Colab T4, 2 worker (mặc định khi có NVENC) chậm hơn 1 worker | Một lần đo 14,6 so với 16,2 s; A/B xen kẽ 4 lần: 14,95 so với 15,25 s, nhiễu ±10% | [r52](rounds/r52.md) |
| ffmpeg tốn thêm overhead ẩn trong lúc render | Encode riêng đúng frame nguồn tốn 20,5 ms/frame, bằng trong lúc render (19,9 ms) | [r52](rounds/r52.md) |
| CRC32 kiểm frame tĩnh (0.2.1) làm chậm | 0,25 ms/frame, và chỉ chạy cho 2 frame đầu mỗi segment có chuyển động | [r52](rounds/r52.md) |
| Tách lớp grain thành layer riêng (`will-change`) sẽ rẻ hơn | Chậm hơn 18%: blend multiply chuyển sang Viz phần mềm | [r52](rounds/r52.md) |
| Frame WebGL trống trong chế độ GL đầy đủ là do `paintRate` / `preserveDrawingBuffer` / số frame in-flight | Vẫn còn ở paintRate 360/240/120, với `preserveDrawingBuffer`, và với `MAX_IN_FLIGHT=1` (còn 1–2 frame) | [r51](rounds/r51.md) |
| Có GPU NVIDIA thì compositor GPU luôn có lợi | Nhanh hơn nhưng mất tất định; compositor phần mềm + WebGL GPU chậm hơn SwiftShader ở trang không WebGL | [r51](rounds/r51.md) |
| Không vá Electron thì không bỏ được hai bản copy frame trên backend CPU (kết luận của vòng 50 và 52) | Vùng nhớ viz vẽ vào đã map sẵn trong tiến trình chính; đọc thẳng từ đó, output trùng từng byte | [r61](rounds/r61.md) |
| `superfast` của x264 luôn kém `veryfast` về dung lượng | Đúng với mặc định (to gấp 4–6 lần), vì nó tắt mbtree và lookahead. Bật lại: CPU −13 đến −40%, dung lượng −28 đến +7%, PSNR lệch tối đa 0,29 dB | [r61](rounds/r61.md) |
| Đọc đúng màu marker là đủ biết frame đã vẽ xong | Giữa frame, ô marker hiện màu nền trang; nền `#111827` giải ra một mã frame hợp lệ. Phải kèm mã đảo bit và chỉ nhận đúng frame đang chờ | [r61](rounds/r61.md) |
| Chỉ cần trang không nộp frame mới là vùng nhớ đứng yên | CSS animation ngoài `seek` và GIF vẫn vẽ lại, làm lọt lớp nền ra output | [r61](rounds/r61.md) |
| `--disable-threaded-compositing` chặn được GIF tự chạy | OSR không vẽ frame nào | [r61](rounds/r61.md) |
| Cho trang chạy lockstep (đọc xong N mới tính N+1) là đủ | Reel canvas chậm đi: 7,71 s so với 6,53 s của `paint`. Phải tính N+1 trong lúc chờ đọc N: 6,21 s | [r61](rounds/r61.md) |
| Giảm nhịp paint (360, 240, 180 Hz) hoặc thêm worker trên trang nhẹ giúp backend CPU | Nhịp paint: không đổi ngoài nhiễu. Quá 3 worker trên 4 vCPU: chậm ~15% | [r61](rounds/r61.md) |
| Các lần chép frame qua CPU là thứ làm Mac chậm | Ba lần chép trong tiến trình chính cộng lại ~0,2 ms/frame, đổi màu ~0,8 ms; x264 ~5 ms | [r63](rounds/r63.md) |
| Chỉ cần encoder phần cứng là Mac nhanh lên nhiều lần | Bỏ hẳn việc nén chỉ nhanh hơn 1,37–1,47× trên máy ảo M6; sau đó nghẽn ở Chromium và Electron. Mac thật chưa đo | [r63](rounds/r63.md) |
| Thêm frame trong ống (6), nhịp paint 1440 Hz, hoặc hàng đợi YUV 192 MB giúp Mac nhanh hơn | Chậm hơn ~6%; không đổi ngoài nhiễu; chậm hơn 2–6% dù hết khựng ở frame 20 | [r63](rounds/r63.md) |
| Chạy WebGL qua Mesa thì trang nào cũng lợi | Trang không WebGL chậm đi 1,8–2,0×, byte y hệt (`dom-motion` 2 s: 2,81 so với 5,09 s) | [r69](rounds/r69.md) |
| Sau `stopPainting()`, Electron không gửi `paint` nữa | Đúng với SwiftShader, sai với `--use-angle=gl-egl`: `paint` nhận frame trước, đường shared memory chờ đủ 3 s | [r69](rounds/r69.md) |
| Thay Chromium bằng Servo thì backend CPU nhanh hơn hẳn | 1,1–1,3× ở trang nhẹ, chậm 1,7× ở `motion-dom`, và sai hình ở `mask-image`, `background-clip: text` | [r70](rounds/r70.md) |
| Encoder chỉ mã hoá khối đổi là lợi không mất gì | CPU encode giảm tới 12× ở trang đổi 1% khối, nhưng file ×2,5 ở `dom-motion`, ×4,1 ở `motion-dom`, và `motion-dom` không nhanh hơn | [r71](rounds/r71.md) |
| Sau khi bỏ x264, chỉ đổi màu vùng đổi sẽ nhanh thêm nhiều | 1,1 ms/frame ở GSAP, 0,6 ms ở `dom-motion`, và chậm đi 0,5–0,7 ms khi mọi hàng đều đổi | [r71](rounds/r71.md) |
| Engine viết từ đầu nhanh hơn Chromium hẳn, vì gọn | Blood Browser và Obscura nhanh hơn 1,2–1,3× ở GSAP, chậm hơn 2,4–5,6× ở `motion-dom`. Engine vẽ 0 ms cũng chỉ được 2,3× trên GSAP | [r72](rounds/r72.md) |
