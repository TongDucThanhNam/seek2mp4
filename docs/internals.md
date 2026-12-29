# Pipeline internals

[← Docs index](README.md) · Process and thread model: [architecture](architecture.md) · How each step was found and measured: [performance research](PERFORMANCE-RESEARCH.md) (Vietnamese)

This page lists what the direct NVIDIA pipeline does at each step and which environment variable turns each step off. All numbers are from an RTX 3060 Laptop.

## Overview

Each worker slot runs an offscreen Electron window. Its D3D11 shared textures are opened zero-copy in-process by a native Direct3D 11 addon (`native/seek2mp4_gpu.node`, precompiled DXBC shaders, one isolated `ID3D11Device` per engine). The addon does:
- subframe accumulation or optical-flow blur;
- seeded PCG3D dithering;
- BT.709 TV-range NV12 packing;
- encoding in VRAM through NVIDIA NVENC (`nvEncodeAPI64.dll`).

AVCC frames stream from C++ straight into the final `+faststart` MP4, or into live fragmented MP4. No ffmpeg, temp video files or V8/TCP video copies are involved.

Fallbacks: non-NVIDIA GPUs, `--encoder x264` and `SEEK2MP4_BACKEND=webgl` use planar YUV420p from the WebGL2 accumulator (`electron/acc.html`) piped into ffmpeg.

## Direct-to-file streaming (`direct-stream`, default with Direct NVENC)

- Worker 0's `nvThread` writes 4-byte AVCC frames into double-buffered 512 KB slabs. A dedicated `nvIoThread` flushes them with `WriteFile` after a reserved header region, so NVENC never waits on disk.
- Tail workers stream AVCC into `SEC_RESERVE` named shared memory (`Local\seek2mp4-shm-...`). Nothing is copied when a segment finishes; only about 750 bytes of JSON metadata go back to Node. Past `SEEK2MP4_MUX_RAM_MB` (512) a segment spills to an `.avcc` file.
- At the end, native `appendShmToFile()` and `patchFaststartHeader()` finish the MP4 in 1–2 ms (`w=1`) or 10–15 ms (`w=2`, 45 MB). The video is written once and the output is byte-identical across worker counts.
- On Linux and macOS, where ffmpeg encodes, `src/stream-mux.ts` does the same in Node: segments arrive in memory and are written once, in order ([cpu-backend.md](cpu-backend.md#the-video-is-written-once-linux-and-macos)).
- `SEEK2MP4_MUX=memory` (Node muxer over loopback) and `SEEK2MP4_MUX=ffmpeg` (ffmpeg remux) remain as fallbacks.

## Native audio pass-through

The source MP4's `moov` is parsed with positioned reads, without reading the whole file. The `soun` sample table is trimmed to `[0, duration)`, keeping the AAC priming delay through `edts/elst`. The raw samples are appended to `mdat`, and a second track is written into the `+faststart` `moov`.

- The total mux cost is 2–3 ms.
- The extracted track is cached per `createRenderer()`; the cache key is path, mtime, size and duration.

## Live CMAF fMP4 (`fmp4-stream`)

`nvThread` writes each segment's NALs into **one** shared-memory block. Every `chunkFrames` frames, while the segment is still rendering, it announces the new `(offset, bytes)` slice to Node via `napi_threadsafe_function`.

- Node maps each slice and writes `moof + mdat` through `cork()/write()/uncork()`, with no `Buffer.concat`.
- The time to first byte is 65–86 ms when warm.
- When writing fMP4 to a file, each part is written as soon as it arrives and the mapping is kept open for the whole segment.
- `SEEK2MP4_CMAF_SEGMENT_SHM=0` restores one shared-memory block per chunk.

## Native video decoding (NVDEC)

On a page that shows one local MP4 and nothing else, `IMFSourceReader` (DXVA/NVDEC) decodes H.264/HEVC straight into VRAM NV12 on the engine's own device. One fused compute pass (`csCompositeVideoNv12`) composites rounded corners and the DOM layer and writes straight into NVENC's input.

- This skips WebCodecs, Canvas2D and Chromium's video compositing.
- The picture lies over the finished page, in the box the `<video>` had at the start. So any script, animation, other visible element, transform or partial opacity on the page sends it to WebCodecs instead (`showsOnlyVideo()` in `electron/media-seek.cjs`), and so do rotated and fragmented MP4 files, which `IMFSourceReader` plays wrong.
- Average seek time on a full-frame 1080p60 `<video>` page drops from 0.66 ms to 0.20 ms.
- Quality: 51.76 dB PSNR against WebCodecs.
- After a keyframe rewind, only the final decoded frame is copied.
- `SEEK2MP4_NATIVE_VIDEO=0` disables native decoding.

## GPU-to-GPU synchronization (Core v4)

The CPU no longer spin-waits on `nvReadyQuery` or `ofDoneQuery` per frame. The synchronous `Map(D3D11_MAP_READ)` of the flow output (about 632 µs per frame) is also gone. Ordering relies on WDDM's GPU dependency tracking: `ctx->Flush()` plus a GPU-only `CopySubresourceRegion` barrier, with D3D11.4 `ID3D11Fence` used only on blocking drains.

- Since round 18, there is only one `Flush()` per frame.
- Temporal Atlas NVOF copies are batched into a 4–16 slot frame ring.

## Optical-flow blur

- **Adaptive blur shader (Core v4.1):**
  - each thread blurs one 2x2 block inside one 4x4 flow cell and shares one flow fetch per tap;
  - it runs `clamp(ceil(1.5 x blur px), 4, 16)` taps in a loop;
  - the DXBC dropped from 957 to 239 instruction slots;
  - GPU time at 1080x1920 with 5 px motion fell from about 410–545 µs to about 104–108 µs;
  - against real 8-subframe blur the output moves by −0.02 dB.
- **Direct `<video>` composite into the OFA ring (Core v4.2):** the composite shader writes straight into the optical-flow input ring, which removes an 8.3 MB intermediate texture and one copy per frame. If the driver refuses a UAV-capable texture, seek2mp4 falls back to the old path automatically. `SEEK2MP4_NVOF_DIRECT_COMP=0` forces the old path. Output is bit-identical either way.
- **No locks on the OFA/NVENC hot path (Core v4.2–4.3):**
  - Engines submit OFA work without a process-global lock (`SEEK2MP4_NVOF_LOCK=1` restores it).
  - They rely on D3D11 `SetMultithreadProtected(TRUE)` instead of holding the per-engine device lock across `nvOFExecute` and NVENC calls (`SEEK2MP4_DEV_LOCK=1` restores it).
  - Result: `dom-motion 8 s --nvof --atlas w=2` went from 819 to 776 ms.

## Paint scheduling (Core v4.3)

- `electron/preload.cjs` only requests an animation frame while captures are in flight. The stall watchdog moved to a 250 ms timer.
- This removed idle Blink `BeginMainFrame` calls: on `dom-motion --nvof --atlas` they dropped from 300 to 29.
- The offscreen paint cadence is 720 Hz for normal renders and 480 Hz for atlas renders. It falls to 30 Hz after 2 s idle. `SEEK2MP4_PAINT_RATE` overrides it.
- Effect: `dom-motion 2 s sub=8 w=1` went from 1,500–1,540 ms to 1,371–1,408 ms, with 22% less GPU-process and browser CPU.

## Segments and determinism

- Every segment, including the first, seeks to its first timestamp and resets the compositor before capturing. Cold, warm, single-worker and multi-worker renders are therefore byte-identical, even on pages where CSS transforms promote layers.
- Worker progress is sent to Node only when someone listens (`onProgress`), at most every 50 ms per segment.
- Chromium raster flags:
  - `--force-color-profile=srgb`
  - `--disable-lcd-text`
  - `--run-all-compositor-stages-before-draw`
  - `--disable-new-content-rendering-timeout`
  - `--disable-partial-raster`
  - `--disable-checker-imaging`
- Other fixed settings: the dithering seed is `DITHER_SEED = 1701`, and `libx264` uses `-threads 2`.
