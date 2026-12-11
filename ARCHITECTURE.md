# Architecture

`seek2mp4` separates orchestration (Node.js) from GPU capture, accumulation, and encoding (Electron worker processes).

## Process model

1. **Orchestrator (`src/index.ts`, `src/pool.ts`)**:
   - Validates options, resolves `ffmpeg` and `electron`, probes `h264_nvenc` when `encoder === 'auto'`.
   - Partitions the timeline `[0, duration)` into canonical segments of `segmentSeconds` frames starting at frame 0.
   - Starts a loopback TCP server (`127.0.0.1`, ephemeral port, 128-bit random `ipcToken`) and spawns `workers` persistent Electron processes (`electron/worker.cjs`).
   - Dispatches segments in longest-processing-time-first order. When all segments finish, concatenates them with `ffmpeg -f concat -safe 0 -c copy -movflags +faststart`.

2. **Electron worker (`electron/worker.cjs`)**:
   - Owns two hidden `BrowserWindow` instances:
     - **Source (`src`)**: Offscreen window (`W x (H + 1)`, DPR 1, `offscreen: { useSharedTexture: true }`, `preload.cjs`).
     - **Accumulator (`acc`)**: Hidden WebGL2 window (`acc.html`, `nodeIntegration: true`).
   - Connects to the orchestrator over loopback TCP, emits `__SEEK2MP4_EVENT__ ` JSON lines on `stdout`, and relays shared textures from `src`'s `paint` event to `acc` via `sharedTexture.importSharedTexture` / `sendSharedTexture`.
   - Tracks every captured texture token and enforces zero leaks at segment boundaries.

3. **Source renderer (`electron/preload.cjs`)**:
   - Runs a bounded run-ahead controller (`maxInFlight = 2`, cap 4).
   - Calls `window.seek(t)` (awaiting if it returns a `Promise`), then paints a 24-bit marker `(epoch << 20) | seqId` into an 8x1 px non-composited `<div id="__mk">` at `y = H`.
   - Handles `captured`, `copied`, `ack`, `rewind`, and `abort` control messages.

4. **WebGL2 accumulator (`electron/acc.html`)**:
   - Imports each shared texture as a `VideoFrame`, uploads it to a ring-buffered `RGBA8` texture, and reads back the 8x1 px marker row via a PBO + `gl.fenceSync` (or synchronously at barriers).
   - Releases the `VideoFrame` and `importedSharedTexture` only after the GPU fence signals.

## Marker protocol & epoch rewind

Chromium's offscreen `paint` events can arrive out of order, duplicate a prior frame, or skip an intermediate frame under load. To guarantee exact subframe ordering:

- The marker encodes a 4-bit `epoch` and a 20-bit 1-based `seqId` in the RGB channels of `#__mk` (`8x1` px at `y = H`).
- `decodeMarker` requires exact RGB consensus across all 8 pixels; any disagreement rejects the frame as stale.
- If `id < nextExpected` or `ep !== epoch`, the frame is ignored.
- If `id > nextExpected`, `acc` discards the partial frame accumulation, increments `epoch = (epoch + 1) & 0xf`, and sends a `rewind` message to `src` to restart the current frame cleanly.

## Accumulation and colour math

1. **Subframe accumulation (`addP`)**: Each verified subframe is converted to exact integer 8-bit values (`floor(texel * 255.0 + 0.5)`) and additively blended (`GL_ONE, GL_ONE`) into an `RGBA32F` accumulation buffer. A per-frame bitmask verifies every subframe `0..sub-1` is accumulated exactly once.
2. **Rounding & dither (`yuvFinP`)**: The integer sum is rounded with `(sum + (sub >> 1)) / sub` (matching integer box-filter rounding). A static, deterministic `{-1, 0, +1}` per-channel dither derived from a 3D PCG hash (`uSeed = 1701`) is added before clamping to `[0, 255]`.
3. **BT.709 TV-range YUV420p packing**: The same shader packs Y (`[16, 235]`), U (`[16, 240]`), and V (`[16, 240]`) planes into an `R8` texture of size `W x (H * 3 / 2)` using 2x2 box-averaged chroma and BT.709 coefficients.
4. **Async PBO readback & pipe**: A 2-slot `PIXEL_PACK_BUFFER` ring reads back packed YUV frames asynchronously via `gl.fenceSync` and streams them through a pooled buffer ring into `ffmpeg`'s `stdin`.
