# 9.4. Bất biến của capture shared memory (Linux x64)

[← Mục lục](../PERFORMANCE-RESEARCH.md)

Đọc trước khi sửa `electron/preload.cjs`, `worker.cjs`, `shm-frames.cjs` hoặc các cờ Chromium. Vỡ một điều là output rách hình mà không có lỗi nào:

1. Trang chỉ nộp frame trong callback rAF của mình, và mỗi lượt rAF chờ (`awaitRead`) tới khi frame đã gửi được đọc xong.
2. `--run-all-compositor-stages-before-draw` và `--disable-threaded-animation` phải còn: nhờ chúng mà mỗi lần vẽ đều cần một main frame.
3. Marker là thứ được vẽ cuối cùng. Thứ gì có thể nằm trên nó phải làm trang quay về `paint` trước khi nộp frame đó (`installMarkerGuard`).
4. Thứ gì vẽ mà không cần main frame của trang (ảnh động, `<video>`, iframe, canvas trong worker) cũng phải quay về `paint`.
5. `<video>` mà seek2mp4 tự vẽ phải bị ẩn từ trước lần vẽ đầu tiên (`hideVideosFromStart` trong `media-seek.cjs`). Dưới cờ ở mục 2, Chromium chờ khung đầu của `<video>` không giới hạn; ẩn nó giữa lúc đó thì trang ngừng vẽ, và `segmentStats[].compositorKicks` lớn hơn 0.
6. Test giữ các điều này: nhóm `shared-memory capture` trong `test/render.test.mjs`. Khi thêm một nguồn vẽ mới, thêm một dòng vào bảng `REDRAWS` ở đó. So SHA-256 với `SEEK2MP4_SHM_CAPTURE=0` không đủ, vì trang mà mọi chuyển động đi qua `seek` không lộ lỗi rách.
