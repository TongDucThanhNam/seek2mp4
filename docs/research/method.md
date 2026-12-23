# 2. Quy trình tìm bottleneck

[← Mục lục](../PERFORMANCE-RESEARCH.md) · Phép thử dừng, sáu câu phải có số trước khi kết luận, nằm ở [AGENTS.md](../../AGENTS.md).

Đây là phần khó nhất và dễ mất nhất. Mọi bước nhảy trong đợt này đều đi qua cùng một vòng lặp.

## 2.1. Vòng lặp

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

Bước 8 quan trọng ngang bước 3. Ở vòng cuối, việc phản biện câu "đã đo đủ từ silicon tới Blink" tìm ra 4 chỗ sai trong báo cáo trước (xem [vòng 14](rounds/r14.md)).

## 2.2. Mười ba mẫu suy luận đã tìm ra bottleneck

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

## 2.3. Thang các tầng đo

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

## 2.4. Quy tắc rút ra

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

## 2.5. Bộ câu hỏi hai bước và các phép đo bổ sung (từ vòng 27)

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
