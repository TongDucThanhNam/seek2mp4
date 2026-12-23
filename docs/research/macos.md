# macOS: đọc file này trước

[← Mục lục](../PERFORMANCE-RESEARCH.md) · Biên bản đo: [r62](rounds/r62.md), [r63](rounds/r63.md) · Cách dùng: [cpu-backend.md](../cpu-backend.md#macos-on-apple-silicon-gpu-capture)

**Tóm tắt (23/12/2026).** Mac chưa tới giới hạn phần cứng như đường NVIDIA trên Windows. Frame vẫn đi về CPU để đổi màu và nén bằng x264; đường ở hẳn trong GPU (`--encoder vt`) đã có nhưng là tuỳ chọn và gần như chưa được đo. Hầu hết số ở đây lấy từ **máy ảo**, nên việc giá trị nhất là chạy một lệnh trên Mac thật:

```sh
npm ci && node dist/cli.js setup
node bench/mac-probe.mjs     # khoảng 6 phút trên máy ảo 6 nhân; in ra bảng Markdown để dán vào một vòng mới
```

Cắm điện, đóng app khác. Cần ffmpeg và clang của Xcode. Script tự build hai addon nếu thiếu và chỉ render trang trong repo.

## Một frame đi qua đâu

Frame 1080x1920, đường mặc định khi có `electron/mac-iosurface.node`. Thời gian là đo riêng từng bước trên máy ảo M6 (r63).

| # | Bước | Ở đâu | Dữ liệu | Chép bằng CPU | Thời gian |
| --- | --- | --- | --- | --- | ---: |
| 1 | `window.seek(t)`, layout, raster, ghép lớp | Chromium, Metal | IOSurface BGRA, 8,3 MB | không | xem r63 |
| 2 | Sự kiện `paint` mang IOSurface sang tiến trình chính | Electron | chỉ handle | không | chưa tách riêng |
| 3 | IOSurface → Buffer dùng lại | `native/mac-iosurface/iosurface.c` | BGRA, 8,3 MB | lần 1 | 0,08 ms |
| 4 | Buffer → bộ nhớ WASM | `electron/cpu-acc.cjs` | BGRA, 8,3 MB | lần 2 | 0,08 ms |
| 5 | Đổi màu BT.709 + dither (blur: cộng subframe trước) | WASM SIMD | YUV 4:2:0, 3,1 MB | tính toán | 0,83 ms |
| 6 | WASM → hàng đợi ghi | `electron/cpu-acc.cjs` | YUV, 3,1 MB | lần 3 | 0,03 ms |
| 7 | Ghi vào pipe, ffmpeg đọc ra | `electron/native-acc.cjs` | YUV, 3,1 MB | lần 4 và 5 | chưa tách riêng |
| 8 | libx264 `superfast`, 3 luồng mỗi segment | ffmpeg | H.264, ~4 KB | tính toán | ~5 ms CPU |
| 9 | Ghi file segment, ffmpeg ghép lại | `src/index.ts` | MP4 | đọc và ghi lại | ~60 ms mỗi video |

Ba đường, đặt cạnh nhau:

| | Đổi màu | Nén | Pixel về CPU |
| --- | --- | --- | --- |
| Windows, NVIDIA | shader D3D11 | NVENC | 8 pixel marker |
| Mac, `--encoder vt` | shader Metal ra NV12 (`native/mac-vt/engine.mm`) | VideoToolbox, tự ghi MP4 | 8 pixel marker |
| Mac, mặc định | WASM trên CPU | x264 trên CPU | cả frame |
| Mac, bản npm (không có addon) | WASM trên CPU | x264 trên CPU | cả frame, và Chromium cũng ghép lớp bằng CPU |

## Vì sao chưa tới giới hạn phần cứng

1. **Bản npm không kèm addon nào**, nên người dùng bình thường vẫn ở dòng cuối bảng trên. Có addon thì nhanh hơn 1,4–1,9× trên M4 thật ([bảng](../cpu-backend.md#macos-on-apple-silicon-gpu-capture)).
2. **Số worker tự động quá cao**, ít nhất là trên máy ảo: tự động ra 5, trong khi 1–2 nhanh hơn ở cả bốn trang đã đo, có trang 2,2×. Công thức (số luồng − 1) được chỉnh cho lúc Chromium vẽ bằng CPU.
3. **x264 tranh nhân CPU với Chromium.** Thay x264 bằng một chỗ đọc rồi bỏ: 2,71 → 1,84 s (`dom-motion` 12 s, 2 worker). Vậy trên máy ảo này, encoder nhanh vô hạn cũng chỉ cho thêm **1,47×**.
4. **Sau đó là Chromium và Electron:** capture không nén đạt 514 fps. Bản thân các lần chép ở bước 3, 4, 6 cộng lại ~0,2 ms, gỡ hết cũng gần như không đổi gì.
5. **Chưa ai chỉnh `--encoder vt` trên Mac thật.** Số duy nhất là một comment ở PR #5 (M4 Max): blur 8 nhanh hơn x264 (2,65 so với 3,34 s), không blur lại chậm hơn (2,35 so với 2,02 s). Chưa rõ vì sao.

## API của Apple còn dùng được

Phiên bản lấy từ header của SDK trong Xcode 27.2. Chưa cái nào được thử trong seek2mp4, trừ khi ghi khác.

| API | Từ macOS | Để làm gì | Cẩn thận |
| --- | --- | --- | --- |
| `VTCompressionSession` với IOSurface/NV12 | 10.8 | **Đang dùng** ở `--encoder vt` | `Quality` chỉ là thang 0–1. Byte MP4 khác nhau giữa các lần chạy, nên `auto` không chọn |
| `PrioritizeEncodingSpeedOverQuality` | 11.0 | Header ghi rõ encoder phần cứng H.264 mặc định ưu tiên **chất lượng**; `engine.mm` chưa đặt khoá này | Có thể giảm chất lượng: đo PSNR và dung lượng, maintainer quyết. Thử nhanh bằng `-prio_speed 1` của ffmpeg; `mac-probe` đo sẵn |
| `RecommendedParallelizationLimit` | 14.0 | Hỏi encoder nên mở mấy phiên song song, thay cho đoán số worker | Encoder phần mềm trên máy ảo không trả lời (-12900) |
| `MoreFramesBeforeStart`, `MoreFramesAfterEnd`, `SourceFrameCount` | 10.8 | Báo cho encoder biết đây là một đoạn của clip dài; Apple yêu cầu khi nén song song | Chỉ đáng thử khi mối nối segment có vấn đề |
| `MaxAllowedFrameQP`, `MinAllowedFrameQP` | 12.0, 13.0 | Chặn QP, gần với QP cố định của NVENC | Chưa biết có làm byte lặp lại không |
| `VTMotionBlurConfiguration`, `VTOpticalFlowConfiguration` | 15.4 | Blur từ ít frame thật hơn, giống `--nvof` trên NVIDIA | Hình gần đúng. Kiểm `isSupported` trên máy đó |
| `VTMotionEstimationSession` | 26.0 | Vector chuyển động để tự viết blur | Như trên |
| Metal đổi màu nhưng vẫn nén x264 | có sẵn | Shader NV12 đã khớp từng byte với bản CPU | Lợi tối đa ~0,9 trong ~13 ms CPU mỗi frame: không đáng làm riêng |

## Đọc kết quả `mac-probe` thế nào

| Thấy | Thì |
| --- | --- |
| Ít worker nhanh hơn "automatic workers" cả trên Mac thật | Đổi công thức worker cho macOS (`src/index.ts`, nhánh `backend === 'cpu'`) |
| Chỉ máy ảo mới vậy | Chỉ giảm khi `kern.hv_vmm_present` là 1 |
| VideoToolbox một phiên nhanh hơn x264 nhiều, nhưng render `vt` thì không | Nút thắt nằm ngoài encoder: nhìn số worker, rồi lần chờ Metal và đọc marker (bên dưới) |
| `prio_speed 1` nhanh hơn, PSNR và dung lượng gần như cũ | Đặt khoá đó trong `engine.mm`, có biến môi trường để tắt |
| 2 hoặc 4 phiên cộng lại nhanh hơn 1 phiên | Máy có nhiều media engine: số worker của `vt` nên theo đó |
| "Same bytes: no" ở `vt` | Đã biết. Ở x264 trên `motion-dom`, `effects` cũng đã biết ([determinism](../pages.md#determinism)). Trang `dom-motion` với x264 mà "no" là lỗi thật |

## Nghi phạm chưa ai đo, xếp theo thứ tự nên thử

1. **Đọc 8 pixel marker trong `vt`** (`readMarker`): `IOSurfaceLock` chỉ đọc có thể phải chờ GPU vẽ xong. Trên Windows, đúng thao tác này từng tốn 713 µs mỗi paint ([r09](rounds/r09.md)). Bấm giờ riêng lời gọi đó.
2. **Chờ Metal xong mới đưa cho VideoToolbox** (`waitUntilCompleted` trong `Pump`). Thử `addCompletedHandler`, hoặc nhiều frame trên GPU hơn.
3. **Thời gian mở phiên VideoToolbox** ở mỗi worker, so với clip ngắn.
4. **~2,7 ms CPU mỗi frame trong tiến trình chính của Electron** không thuộc các bước chép và đổi màu ở trên (r63). Tách bằng Instruments hoặc `sample`.

## Bẫy khi đo

- **Máy ảo có thể mất encoder phần cứng giữa chừng.** Cùng một máy: mới khởi động thì `--encoder vt` chạy được, vài chục phút sau `VTCompressionSessionCreate` chờ 30 s rồi trả -12903. Khi đó mọi thứ hỏi VideoToolbox đều chậm theo bội số của 15 s. `mac-probe` in dòng "Hardware H.264 encoder" để biết.
- **Electron có thể kẹt lúc thoát trên máy ảo ở trạng thái đó**, làm trượt hai test `pool.close()` và `non-blocking CLI exit`. `main` cũng vậy; khởi động lại máy là hết.
- **Mất context WebGL** từng cho hình sai mà không báo lỗi; giờ render dừng với thông báo rõ. Thấy hash lệch thì so từng frame trước khi nghi encoder.
- `--stats` vẫn ghi "software compositor" khi đang capture bằng Metal. Đừng dùng dòng đó để biết đường nào đang chạy.
- GPU ảo không cho đọc mức bận, nên "trang nặng nghẽn ở GPU" trên máy ảo là suy luận.
