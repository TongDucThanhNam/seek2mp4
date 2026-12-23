# 8. Việc còn bỏ ngỏ

[← Mục lục](../PERFORMANCE-RESEARCH.md)

| Việc | Lý do | Lợi ích dự kiến |
| --- | --- | --- |
| Gỡ phạt DVFS sau khi nghỉ (vòng 17b) | Mỗi lần render sau > ~1,5 s nghỉ chậm thêm 204–486 ms | 15–25% với clip 15 s, gần 2× với clip ngắn. Kích tải ngắn bằng copy D3D11 đã thử và thất bại (vòng 18); còn lại: kích tải qua engine video (encode vài frame rỗng), giữ GPU ấm có timeout, profile driver |
| OFA trên ảnh nửa độ phân giải cho `--nvof` | `--nvof` balanced bị OFA chặn (89%); probe cho thấy sức chứa OFA ×2,8 ở 704×960 | `--nvof` balanced có thể nhanh thêm tới ~1,5×; cần kiểm PSNR so với `sub=8` |
| Quét vách QP trên NVENC Ada và trên AMF | QP 11 đã kiểm trên RTX 3060 Laptop và RTX 5060 Blackwell ([vòng 15](rounds/r15.md)); trên Intel HD 630, QP không đổi tốc độ ([vòng 57](rounds/r57.md)). Đời khác thì chưa | Có thể cần QP mặc định theo từng đời GPU |
| Nâng trần 4 worker mỗi NVENC | Đặt trên RTX 3060 Laptop. Trên RTX 5060, reel canvas mất 3,58 s ở 4 worker và 2,81 s ở 8 ([vòng 54](rounds/r54.md)) | Tới ~20% trên trang nặng ở máy mạnh; cần đo trên nhiều máy |
| Cướp việc làm lệch byte ở `--subframes 8` với 2 worker | Nghi phạm khớp nhất là `selectCoopStealTarget`; chưa đo với `SEEK2MP4_COOP_STEAL=0` ([vòng 54](rounds/r54.md)) | Tất định |
| Chữ variable font đổi weight trên canvas lệch theo lịch sử worker (backend CPU) | Nghi bộ đệm font của Chromium; chưa kiểm chứng ([vòng 55](rounds/r55.md)) | Tất định |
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
| HyperFrames: xuất HDR, alpha (WebM/ProRes) và GIF | Project nhiều file, media, âm thanh, hiệu ứng, transition và font đã chạy (`docs/pages.md`, "HyperFrames") | Tương thích |
| Trang đồng hồ ảo thỉnh thoảng dừng với `cannot rewind from step N to M` khi máy bận | Chromium bỏ mất khung khi có nhiều khung đang chờ, engine đòi chụp lại, mà đồng hồ ảo không lùi được. CI macOS dính ngày 22 và 23/12 (`816dc71`, `7418d23`), Windows dính 1 lần khi chạy hai bộ test cùng lúc. Báo lỗi rõ, không ra hình sai | Render lại segment đó từ đầu trang, hoặc chỉ giữ 1 khung đang chờ sau lần mất khung đầu tiên. Đo: lặp render `g-canvas-particles.html` lúc máy bận, đếm số lần lỗi |
| Render lại đoạn hỏng khi mất context canvas | Giờ render dừng và báo lỗi (`seek2mp4-context-lost` trong `electron/preload.cjs`), chưa tự render lại segment đó. Canvas trong worker của trang chưa được theo dõi | Máy có GPU chập chờn (Mac ảo, vòng 63) không phải chạy lại tay |
| Chạy `bench/mac-probe.mjs` trên Mac thật ([macos.md](macos.md)) | Mọi số của r62, r63 là của máy ảo | Quyết định số worker, `--encoder vt`, `prio_speed` |
| Số worker tự động trên macOS | Tự động mở 5 trên 6 nhân ảo; 2 worker nhanh hơn ở cả bốn trang (vòng 63) | 1,1–2,0× trên máy ảo; Mac thật chưa biết |
| Phát hành `mac-iosurface.node` trong gói npm | Người dùng Mac đang chạy đường ghép lớp bằng CPU. Workflow `build-mac-iosurface.yml` đã build được | 1,4–1,9× (đo trên M4, `docs/cpu-backend.md`) |
| Vá Electron cho paint phần mềm không copy (backend CPU, vòng 50). **Linux x64 không cần nữa (vòng 61)**, chỉ còn ý nghĩa cho macOS và Linux Arm | Electron copy mỗi frame hai lần vào buffer 8 MB mới (~4.400 fault/frame, ~9–10 ms trên ~48 ms CPU). Phương án A: dùng lại bitmap `backing_` (vài dòng). Phương án B: chế độ paint phần mềm cùng hợp đồng với `useSharedTexture` (Buffer view vào pool shared memory + `release()`, ~100–200 dòng). Chưa làm vì phải tự build, phân phối và rebase Electron; nên gửi PR upstream khi có người dùng render số lượng lớn trên CPU | ~20% CPU/frame; không blur từ 1,57× lên ~1,9–2× so với Playwright |
| Đo A100 và L4 trên Colab | Vòng 51 mới đo runtime CPU và T4; A100 không có NVENC | Xác nhận A100 encode bằng libx264 |
| Compositor GPU tất định trên Linux NVIDIA | Chế độ GL đầy đủ nhanh hơn (`dom` 2 s: 4,9 s so với 7,3 s) nhưng ~4% frame mất canvas WebGL (vòng 51); cần tìm chỗ đua giữa WebGL và compositor trong viz | Trang không WebGL trên T4 nhanh ~1,5× |
| Capture GPU trên Linux (dmabuf / shared texture + Vulkan/EGL) | Hiện Linux luôn capture bằng CPU kể cả khi có GPU NVIDIA | Mang đường zero-copy sang server Linux có GPU; cần kiểm tra Electron có hỗ trợ OSR shared texture trên Linux không |
| Đo lại Colab (CPU và T4) với vòng 61 | Số Colab trong tài liệu là của 0.2.1. Colab là Linux x64 nên cả đường shared memory lẫn cấu hình x264 mới đều áp dụng | Trên T4, hai bản copy là khâu lớn nhất (30 ms/frame, vòng 52), nên có thể lợi nhiều hơn máy 4 vCPU. Chưa đo |
| Chạy `npm test` của vòng 61 trên Windows có GPU | `preload.cjs` và `worker.cjs` là code dùng chung với đường GPU, mà CI không có máy Windows nào | Xác nhận không hồi quy; xác nhận bản sửa `showModal()` trên đường GPU |
| Đọc vùng nhớ của viz bằng addon native (`mmap` + `memcpy`) thay cho `/proc/self/mem` | 1,15 → 0,48 ms mỗi lần đọc 8 MB trong bài đo C (vòng 61) | 2–3% trên Linux; đổi lại phải build và phát hành addon cho Linux |
| Đường shared memory cho Linux Arm và macOS (trên macOS không cần nữa khi có addon Metal) | Arm không hứa thứ tự ghi nên marker không chứng minh được frame đã vẽ xong; macOS không có `/proc` | Bỏ hai bản copy như trên Linux x64; cần cách khác để biết frame đã xong |
| Trang có GIF, `<video>`, iframe hoặc canvas trong worker vẫn đi qua `paint` trên Linux | Những thứ này vẽ mà không cần main frame của trang (vòng 61) | 1,2× không blur, 1,4× khi blur 8 (đo trên `dom-motion`, vòng 61); cần cách giữ compositor đứng yên lúc đọc |

Ngoài phạm vi "1 máy": phân tán segment qua nhiều GPU/máy (segment đã độc lập và cho kết quả trùng từng byte), replay display list trên GPU, ghép ở tầng bitstream.
