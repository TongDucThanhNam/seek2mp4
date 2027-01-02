# macOS: đọc file này trước

[← Mục lục](../PERFORMANCE-RESEARCH.md) · Biên bản đo: [r62](rounds/r62.md), [r63](rounds/r63.md), [r68](rounds/r68.md) · Cách dùng: [cpu-backend.md](../cpu-backend.md#macos-on-apple-silicon-gpu-capture)

**Tóm tắt (29/12/2026).** Mac chưa tới giới hạn phần cứng như đường NVIDIA trên Windows. Frame vẫn đi về CPU để đổi màu và nén bằng x264; đường ở hẳn trong GPU (`--encoder vt`) đã có nhưng là tuỳ chọn và gần như chưa được đo. Hầu hết số ở đây lấy từ **máy ảo**, nên việc giá trị nhất là chạy một lệnh trên Mac thật:

```sh
npm ci && node dist/cli.js setup
node bench/mac-probe.mjs     # khoảng 6 phút trên máy ảo 6 nhân; in ra bảng Markdown để dán vào một vòng mới
```

Cắm điện, đóng app khác. Cần ffmpeg và clang của Xcode. Script tự build hai addon nếu thiếu và chỉ render trang trong repo.

## Một frame đi qua đâu

Frame 1080x1920, đường mặc định khi có `electron/mac-iosurface.node`. Thời gian là đo riêng từng bước trên máy ảo M5 Pro (r68).

| # | Bước | Ở đâu | Dữ liệu | Chép bằng CPU | Thời gian |
| --- | --- | --- | --- | --- | ---: |
| 1 | `window.seek(t)`, layout, raster, ghép lớp | Chromium, Metal | IOSurface BGRA, 8,3 MB | không | xem r63 |
| 2 | Sự kiện `paint` mang IOSurface sang tiến trình chính | Electron | chỉ handle | không | chưa tách riêng |
| 3 | Đọc 8 pixel marker từ IOSurface | `electron/mac-surface.cjs` | 32 byte | có | ~0,01 ms |
| 4 | Đổi màu BT.709 + dither thẳng từ IOSurface vào buffer của hàng đợi ghi (blur: cộng subframe bằng NEON, rồi WASM đổi màu) | `native/mac-iosurface/neon.h` | YUV 4:2:0, 3,1 MB | tính toán | 0,59 ms |
| 5 | Ghi vào pipe, ffmpeg đọc ra | `electron/native-acc.cjs` | YUV, 3,1 MB | lần 1 và 2 | chưa tách riêng |
| 6 | libx264 `superfast`, 3 luồng mỗi segment; segment kế tiếp chạy chồng lên | ffmpeg | H.264, ~4 KB | tính toán | ~8 ms CPU |
| 7 | Ghi MP4 một lần | `src/stream-mux.ts` | MP4 | không | ~2 ms mỗi video |

`SEEK2MP4_MAC_NATIVE=0` quay lại đường cũ: chép IOSurface ra Buffer, chép vào WASM, đổi màu, chép YUV ra. Đo riêng cả chuỗi đó mất 1,28 ms; lúc render thật mất ~2,5 ms, vì mỗi paint ánh xạ lại IOSurface.

Ba đường, đặt cạnh nhau:

| | Đổi màu | Nén | Pixel về CPU |
| --- | --- | --- | --- |
| Windows, NVIDIA | shader D3D11 | NVENC | 8 pixel marker |
| Mac, `--encoder vt` | shader Metal ra NV12 (`native/mac-vt/engine.mm`) | VideoToolbox, tự ghi MP4 | 8 pixel marker |
| Mac, mặc định | NEON trên CPU, đọc thẳng IOSurface | x264 trên CPU | cả frame |
| Mac, bản npm (không có addon) | WASM trên CPU | x264 trên CPU | cả frame, và Chromium cũng ghép lớp bằng CPU |

## Vì sao chưa tới giới hạn phần cứng

1. **Bản npm không kèm addon nào**, nên người dùng bình thường vẫn ở dòng cuối bảng trên. Có addon thì nhanh hơn 1,4–1,9× trên M4 thật ([bảng](../cpu-backend.md#macos-on-apple-silicon-gpu-capture)).
2. **Số worker mới chỉ chỉnh trên máy ảo 6 nhân.** Từ r68, capture GPU với libx264 dùng 1 worker mỗi 3 nhân (2 trên 6 nhân). Trang DOM và CSS nặng vẫn nhanh hơn với 1 worker: `motion-dom` 4 s 4,39 → 3,15 s.
3. **x264 tranh nhân CPU với Chromium.** Thay x264 bằng một chỗ đọc rồi bỏ: 2,71 → 1,84 s (`dom-motion` 12 s, 2 worker). Vậy trên máy ảo này, encoder nhanh vô hạn cũng chỉ cho thêm **1,47×**.
4. **Sau đó là Chromium và Electron:** trên máy ảo M5 Pro, capture không nén 12 s clip mất 2,13 s với 1 worker, so với 2,6 s khi có nén (r68).
5. **Chưa ai chỉnh `--encoder vt` trên Mac thật.** Số duy nhất là một comment ở PR #5 (M4 Max): blur 8 nhanh hơn x264 (2,65 so với 3,34 s), không blur lại chậm hơn (2,35 so với 2,02 s). Chưa rõ vì sao.

## API của Apple còn dùng được

Phiên bản lấy từ header của SDK trong Xcode 27.2. Chưa cái nào được thử trong seek2mp4, trừ khi ghi khác.

| API | Từ macOS | Để làm gì | Cẩn thận |
| --- | --- | --- | --- |
| `VTCompressionSession` với IOSurface/NV12 | 10.8 | **Đang dùng** ở `--encoder vt` | `Quality` chỉ là thang 0–1. Byte MP4 khác nhau giữa các lần chạy, nên `auto` không chọn |
| `PrioritizeEncodingSpeedOverQuality` | 11.0 | Header ghi rõ encoder phần cứng H.264 mặc định ưu tiên **chất lượng**; `engine.mm` chưa đặt khoá này | Có thể giảm chất lượng: đo PSNR và dung lượng, maintainer quyết. Thử nhanh bằng `-prio_speed 1` của ffmpeg; `mac-probe` đo sẵn. Trên máy ảo M5 Pro không nhanh hơn (r68) |
| `RecommendedParallelizationLimit` | 14.0 | Hỏi encoder nên mở mấy phiên song song, thay cho đoán số worker | Encoder phần mềm trên máy ảo không trả lời (-12900) |
| `MoreFramesBeforeStart`, `MoreFramesAfterEnd`, `SourceFrameCount` | 10.8 | Báo cho encoder biết đây là một đoạn của clip dài; Apple yêu cầu khi nén song song | Chỉ đáng thử khi mối nối segment có vấn đề |
| `MaxAllowedFrameQP`, `MinAllowedFrameQP` | 12.0, 13.0 | Chặn QP, gần với QP cố định của NVENC | Chưa biết có làm byte lặp lại không |
| `VTMotionBlurConfiguration`, `VTOpticalFlowConfiguration` | 15.4 | Blur từ ít frame thật hơn, giống `--nvof` trên NVIDIA | Hình gần đúng. Kiểm `isSupported` trên máy đó |
| `VTMotionEstimationSession` | 26.0 | Vector chuyển động để tự viết blur | Như trên |
| Metal đổi màu nhưng vẫn nén x264 | có sẵn | Shader NV12 đã khớp từng byte với bản CPU | NEON đã đổi màu trong 0,59 ms: không đáng làm riêng |

## Đọc kết quả `mac-probe` thế nào

| Thấy | Thì |
| --- | --- |
| Trên Mac thật, 3–4 worker nhanh hơn "automatic workers" | Nới công thức 1 worker mỗi 3 nhân (`computeDefaultWorkers` trong `src/index.ts`); `SEEK2MP4_MAC_WORKERS=0` cho số của công thức cũ |
| Trên Mac thật, 1 worker nhanh hơn cả ở trang nhẹ | Giảm công thức đó |
| VideoToolbox một phiên nhanh hơn x264 nhiều, nhưng render `vt` thì không | Nút thắt nằm ngoài encoder: nhìn số worker, rồi lần chờ Metal và đọc marker (bên dưới) |
| `prio_speed 1` nhanh hơn, PSNR và dung lượng gần như cũ | Đặt khoá đó trong `engine.mm`, có biến môi trường để tắt |
| 2 hoặc 4 phiên cộng lại nhanh hơn 1 phiên | Máy có nhiều media engine: số worker của `vt` nên theo đó |
| "Same bytes: no" ở `vt` | Đã biết. Ở x264 trên `motion-dom`, `effects` cũng đã biết ([determinism](../pages.md#determinism)). Trang `dom-motion` với x264 mà "no" là lỗi thật |

## Nghi phạm chưa ai đo, xếp theo thứ tự nên thử

1. **`effects` chạy đều 31,6 ms mỗi frame** trong khi tổng CPU chỉ ~0,9 nhân. Nghi GPU ảo; đo trên Mac thật.
2. **Khởi động:** render 1 frame mất ~0,5 s.
3. **Dùng lại phiên VideoToolbox giữa các segment:** bản thử giảm `dom-motion` 6 s từ 2,26 xuống 2,08 s, chưa đưa vào code.
4. **Phần CPU còn lại trong tiến trình chính của Electron** ngoài đổi màu. Tách bằng Instruments hoặc `sample`.

Đã đo ở r68 trên máy ảo M5 Pro: đọc marker trong `vt` mất 0,01 ms, chờ Metal xong mất ~8 ms cho cả clip.

## Bẫy khi đo

- **Máy ảo có thể mất encoder phần cứng giữa chừng.** Cùng một máy: mới khởi động thì `--encoder vt` chạy được, vài chục phút sau `VTCompressionSessionCreate` chờ 30 s rồi trả -12903. Khi đó mọi thứ hỏi VideoToolbox đều chậm theo bội số của 15 s. `mac-probe` in dòng "Hardware H.264 encoder" để biết.
- **Trên máy ảo ở trạng thái đó, một tiến trình `Electron Helper` kẹt trong nhân lúc thoát** (`ps` ghi trạng thái `E`) khoảng 12 s; `SEEK2MP4_MAC_GPU=0` cũng vậy. Node không còn chờ nó, vì pool bỏ stdout/stderr của worker khi đóng (`releaseStdio` trong `src/pool.ts`). Với CLI, thư mục tạm bị xoá muộn chừng ấy, nên test `non-blocking CLI exit` vẫn trượt trên máy đó dù không có gì bị bỏ lại. Khởi động lại máy là hết.
- **Mất context WebGL** từng cho hình sai mà không báo lỗi; giờ render dừng với thông báo rõ. Thấy hash lệch thì so từng frame trước khi nghi encoder.
- `--stats` vẫn ghi "software compositor" khi đang capture bằng Metal. Đừng dùng dòng đó để biết đường nào đang chạy.
- GPU ảo không cho đọc mức bận, nên "trang nặng nghẽn ở GPU" trên máy ảo là suy luận.
