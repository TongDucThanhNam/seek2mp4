# 3. Bộ công cụ đo

[← Mục lục](../PERFORMANCE-RESEARCH.md)

Code đo luôn là code tạm: thêm vào, đo, rồi gỡ ra và đối chiếu hash file native với bản sao lưu. Riêng các test determinism thì được giữ lại trong `test/render.test.mjs`.

## 3.1. Đo wall time từng chặng

- **Cách làm:** gắn mốc thời gian tạm ở từng chặng (khởi động Electron, tạo cửa sổ/tải trang/khởi tạo GPU, warm-up, vòng render, xả NVENC, chuyển segment, mux, chờ Electron thoát). Chạy 3 lần, lấy trung vị.
- **Tìm ra:** vòng render chiếm ~63%, khởi tạo ~21%, mỗi khoản khác dưới 5%. Phần cố định ngoài vòng render là 0,64–1,15 s (29–55% tổng). Từ đó có warm renderer và daemon.
- Hiện tại một phần có sẵn qua `--stats` (overhead, run ms, mux ms theo segment).

## 3.2. Probe thu nhỏ bài toán và probe chạy tự do

- **Thu nhỏ:** trang trống đổi màu nền ở 64×64 so với 1080×1920.
- **Chạy tự do:** gọi `window.seek` trong mỗi `requestAnimationFrame` mà không chờ `captured`, đo subframe/s.
- **Tìm ra:** bottleneck đầu tiên (stop-and-wait) và chứng minh 1 cửa sổ Chromium tự nó đạt 350–360 subframe/s.

## 3.3. Đo trần silicon riêng từng khối

| Khối | Cách đo | Kết quả chính |
| --- | --- | --- |
| NVENC thuần, VRAM | Gọi thẳng `nvEncodeAPI64.dll` (`NV_ENC_DEVICE_TYPE_DIRECTX`), 0 Chromium, 0 FFmpeg, NV12 1080×1920, QP 14 | P1 HQ 873,5 fps · P4 HQ 419,3 fps · P6 HQ 250,6 fps (khung tĩnh lặp lại, nên lạc quan) |
| NVENC với nội dung thật | `ffmpeg` raw NV12 → `h264_nvenc` QP 14, 1.200 frame | P1: sắc nét 599 fps · blur 8 subframe 664 fps · blur NVOF 775 fps · motion-reel 712 fps |
| NVENC đúng đường production | `benchNvencD3D11()` gọi đúng `Engine::initNvencSession()`; đối chứng `ffmpeg -hwaccel cuda -hwaccel_output_format cuda` trên frame liên tục | reel 661–674 fps (EOS/reconfigure giữa segment: 0% phạt) · dom 746–749 fps |
| OFA thuần | `nvOFExecute` riêng, 0 Chromium, 0 shader blur | slow 212 fps · medium 478 fps · fast 713 fps |
| Shader | `D3D11_QUERY_TIMESTAMP`, 200 vòng, 1080×1920 | Xem [vòng 10](rounds/r10.md) |

**Bài học:** mỗi cách đo cho một trần khác nhau. Luôn ghi rõ trần nào, đo bằng gì, nội dung gì.

## 3.4. `nvidia-smi`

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

## 3.5. CPU theo process, theo luồng, theo DLL

1. **Theo loại process:** `psutil` trên cây process con của `bench.mjs` (lọc bỏ app ngoài), chia ra `browser`/`main`, `gpu-process`, `renderer`.
2. **Theo luồng (user/kernel):** Win32 `GetThreadTimes`. Đặt tên luồng native bằng `SetThreadDescription` (`seek2mp4-gpuThread`, `seek2mp4-nvThread`, `seek2mp4-ioThread`, có từ v4.3) để đọc được bằng `GetThreadDescription`.
3. **Theo DLL:** `NtQueryInformationThread(ThreadQuerySetWin32StartAddress)` rồi ánh xạ địa chỉ bắt đầu sang module.

Ba bước này đã giải thích được 99,4% CPU của browser process, điều mà nhìn tổng % không làm được.

## 3.6. Perfetto trace của Chromium

- Thu trace từ cửa sổ OSR (`--trace-startup=<file> --trace-startup-duration=<s>`), đọc protobuf.
- Các chỉ số đã dùng:
  - `PipelineReporter`: thời gian từng chặng của một frame (BeginMainFrame → Commit, raster, activate → submit, Viz draw).
  - Số lượng `cc::Scheduler::SendDidNotProduceFrame`, `LayerTreeHostImpl::DidNotProduceFrame`, `BeginMainFrame`, so với số paint thật.
- **Tìm ra:** bão BeginFrame rỗng (1.628 `DidNotProduceFrame` / 100 paint) ⇒ v4 và v4.3.

Công việc thật của Chromium mỗi frame 1080×1920 (100 frame): BeginMainFrame→Commit 1,19 ms, raster 0,33 ms, activate→submit 0,30 ms, Viz draw 1,31 ms; tổng trung bình 3,13 ms (p50 2,35 ms).

## 3.7. Micro-benchmark D3D11 bằng C++

- Chương trình C++ riêng biên dịch bằng `cl /O2`, lặp 300–1.000 lần từng thao tác trong `native/seek2mp4_gpu.cpp`, đo avg/p50/p90/p99.
- **Lưu ý quan trọng:** benchmark độc lập chỉ đo texture nội bộ. Để đo đúng production phải gắn timer **bên trong** `seek2mp4_gpu.cpp`, trên shared texture thật từ Chromium (xem [vòng 14](rounds/r14.md)).

## 3.8. Shader: GPU timestamp và DXBC

```powershell
fxc /T cs_5_0 /E main /O3 /Fc out.asm shader.hlsl   # đọc dcl_temps, số lệnh, số sample/ld
```

- Thời gian GPU đo bằng `D3D11_QUERY_TIMESTAMP` + `TIMESTAMP_DISJOINT`, 200 vòng, rồi quy ra băng thông hiệu dụng để biết shader bị giới hạn bởi bộ nhớ hay tính toán.

## 3.9. Counter instrument trong native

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

## 3.10. Kiểm tra đúng/sai của output

- **SHA-256 file output:** `w=1` với `w=N`, cold với warm run 1..3, đường mới với đường cũ (qua biến môi trường).
- **Khớp từng frame với video gốc:** so luma vùng `<video>` của cả 900 frame với `reel.mp4` (MAD trung bình/tối đa). Phát hiện đường WebCodecs cũ lệch 24/900 frame; NVDEC native lệch 0/900.
- **PSNR:** `ffmpeg -lavfi psnr` khi dùng thuật toán xấp xỉ (NVOF, atlas, NVDEC native so với WebCodecs).
- **PSNR so với nguồn ở độ phân giải đầy đủ:** `ffmpeg -i out.mp4 -i reel.mp4 -lavfi "[0:v][1:v]psnr=shortest=1" -f null -`. Đường đúng đạt ~50 dB ở QP 11; thấp hơn ~46 dB là có lỗi. Lọt lỗi lệch nửa pixel cho tới vòng 19 vì chỉ so ở 160x90.
- **Kiểm tra bằng mắt:** trích PNG ở vài mốc thời gian, xem timecode, font, viền, màu.
- **Cố tình làm hỏng code để chắc test bắt được lỗi** (đã làm với test seek giữa GOP).

## 3.11. Các phép đo khác đã dùng

- `--trace-gc` của V8: kiểm tra GC pause (kết quả: 1,51 ms tổng, không đáng kể).
- Probe CDP qua `webContents.debugger`: kiểm tra `HeadlessExperimental.beginFrame` có dùng được không (không).
- `app.getGPUFeatureStatus()`: kiểm tra Canvas2D có được tăng tốc phần cứng không (có).
- Mở đồng thời 3/5/8/10 session `h264_nvenc`: kiểm tra giới hạn session của driver (không giới hạn).
- Counter PDH `% DPC Time`, `DPCs Queued/sec`, `% Interrupt Time`; registry `HwSchMode` (HAGS).
- Ghim luồng bằng `SetThreadAffinityMask` để thử ảnh hưởng của vị trí nhân.
- **Trần của capture, không tính encoder (backend CPU):** đưa cho `--ffmpeg` một script: khi tham số có `-i pipe:0` thì đọc hết stdin rồi chép một segment MP4 có sẵn ra file đích, còn lại gọi ffmpeg thật. Video ra vô nghĩa, chỉ đọc thời gian. Chênh lệch với lượt thật là phần nhiều nhất mà một encoder nhanh hơn có thể cho (vòng 63).
- **macOS:** `node bench/mac-probe.mjs` đo từng bước, từng encoder và cả lượt render, in ra Markdown. Xem [macos.md](macos.md).
