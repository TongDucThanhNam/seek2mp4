# 9. Checklist: trước khi tối ưu, benchmark chuẩn, sau khi sửa

[← Mục lục](../PERFORMANCE-RESEARCH.md)

## 9.1. Trước khi tối ưu

1. Kiểm tra GPU sạch: `nvidia-smi pmon -c 1`. Cắm sạc.
   - Benchmark warm chạy liền nhau thì GPU luôn ở P0. Muốn đo trải nghiệm thật của daemon/API, phải có khoảng nghỉ > 2 s trước mỗi lần render (vòng 17b).
2. Đo baseline cùng phiên, cùng máy, chạy nối tiếp với bản sửa.
3. Ghi lại giả thuyết theo dạng: "nếu X đúng thì phép đo Y sẽ cho Z". Kiểm tra [mục 5](refuted.md) xem đã bị bác bỏ chưa.
4. Xác định workload đang bị khối nào chặn (`nvidia-smi dmon`). Nếu NVENC/OFA đã ~100% thì tối ưu CPU/shader sẽ không đổi wall time.

## 9.2. Bộ benchmark chuẩn

```powershell
npm run build:native                                             # chỉ khi sửa native/
npm run bench                                                    # reel canvas 15 s, lạnh, mặc định
npm run bench -- --warm 3                                        # reel canvas, ấm
npm run bench -- --page motion-dom --warm 3                      # DOM/SVG nặng; effects và webgl gọi tương tự
npm run bench -- --entry examples/dom-motion.html --width 1080 --height 1920 --fps 60 --duration 2 --subframes 8 --workers 1 --warm 3
npm run bench -- --entry examples/dom-motion.html --width 1080 --height 1920 --fps 60 --duration 8 --nvof --preset fast --workers 2 --warm 3
npm run bench -- --entry examples/dom-motion.html --width 1080 --height 1920 --fps 60 --duration 8 --nvof --atlas --preset fast --workers 2 --warm 3
npm run bench -- --preset fast --stream --chunk-frames 8 --warm 2   # TTFB live fMP4
```

Mốc của trang người ta thật sự render, theo từng máy: [machines.md](machines.md#máy-đã-đo).

Mốc của riêng ống dẫn trên RTX 3060 Laptop (warm, GPU sạch; `--nvof` đo ở QP 14): `dom-motion` 24 s không blur w=2 QP 11 ≈ 1,68 s; `dom-motion` 2 s `sub=8` w=1 ≈ 1,37–1,41 s; `dom-motion` 8 s `--nvof` w=2 ≈ 0,72 s; `--nvof --atlas` ≈ 0,78 s.

Đừng so với các mốc "reel 15 s ≈ 1,34–1,49 s" và "TTFB ≈ 68 ms" ở những vòng đầu: trang đó chỉ phát lại một MP4 và đã bị thay ở [vòng 20](rounds/r20.md).

## 9.3. Sau khi sửa

1. `npm test` phải pass hết (200 test ở vòng 61). Các test giữ an toàn cho tối ưu:
   - byte-identical giữa số worker, giữa cold/warm, giữa stream/file;
   - NVOF warm reuse giữ hash qua nhiều lần chạy;
   - khớp từng frame `<video>` với `reel.mp4` qua ranh giới segment và khi seek giữa GOP;
   - PSNR của shader NVOF so với `sub=8` thật;
   - parity bit-for-bit giữa HLSL native và WebGL2 fallback, giữa muxer native và FFmpeg.
2. So SHA-256 output trước/sau. Nếu khác thì phải giải thích được (ví dụ thuật toán xấp xỉ) và có PSNR.
3. Đo lại bằng chính công cụ đã phát hiện vấn đề (ví dụ đếm lại BMF bằng Perfetto).
4. Gỡ code đo tạm, đối chiếu hash file native với bản sao lưu.
5. Ghi lại vòng vừa làm: [cách thêm một vòng](../PERFORMANCE-RESEARCH.md#thêm-một-vòng).
