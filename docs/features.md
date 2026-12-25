# Features and trade-offs

[← Docs index](README.md)

- [Motion blur: subframes](#motion-blur-subframes)
- [Atlas mode](#atlas-mode)
- [Hardware optical-flow blur (`--nvof`)](#hardware-optical-flow-blur---nvof)
- [Audio](#audio)
- [Live streaming](#live-streaming)
- [Warm renderer and daemon](#warm-renderer-and-daemon)
- [Encoders and multiple NVENC engines](#encoders-and-multiple-nvenc-engines)
- [Limitations](#limitations)

## Motion blur: subframes

`--subframes N` renders N subframes per output frame, spread over the shutter interval (`--shutter`, default 0.5). The subframes are summed as integers on the GPU (in RGB, before NV12 conversion), so the result does not depend on summation order. This is real temporal blur, but it costs N Chromium paints per frame.

## Atlas mode

Most of the time with subframes goes into Chromium's fixed cost per paint. `--atlas` loads up to 8 copies of the page into one window, laid out as a grid, and shows a different subframe in each copy, so one paint carries up to 8 subframes. With `--subframes 1` or `--nvof`, it packs 4–8 consecutive output frames into one paint instead (Temporal Frame Atlas). Atlas mode needs a local file entry.

RTX 3060 Laptop, 8 subframes, 60 fps, 3 alternating runs each:

| Workload | Normal | `--atlas` |
| --- | --- | --- |
| `dom-motion.html` 1080x1920, 2 s, 1 worker | 2.41–2.85 s | 1.44–1.58 s |
| `dom-motion.html` 1080x1920, 8 s | 4.08–4.94 s (4 workers) | 2.58–3.21 s (2 workers) |
| `canvas.html` 1920x1080, 4 s, 2 workers | 3.08–3.57 s | 1.61–1.78 s |

Trade-offs:

- **Output differs slightly.** Raster tiles start at other offsets inside the grid, so gradients can come out one level apart (about 54 dB PSNR against normal mode). Pages without gradients are byte-identical, and atlas output is repeatable and independent of `--workers`.
- **Pages that decode video get slower.** Every copy decodes its own video: a full-frame 15 s 1080p60 `<video>` page with 8 subframes took 6.4 s instead of 3.8 s.
- Each copy loads and runs the page's scripts separately, which adds about 0.15 s of startup.
- With 2 or more workers the GPU becomes the limit (98–99% busy, where normal mode saturates the CPU), so adding workers stops helping sooner.

## Hardware optical-flow blur (`--nvof`)

On NVIDIA RTX 20 series and newer, `--nvof` (`blurMode: 'optical-flow'`) synthesizes directional motion blur from **one capture per frame** (plus one look-ahead frame per segment). It uses NVIDIA's Optical Flow Accelerator and a compute shader. Other GPUs, AMD included, return a clear error: use `--subframes 8` there.

```powershell
seek2mp4 render page.html -o out.mp4 --width 1920 --height 1080 --fps 60 --duration 10 --nvof --shutter 0.5
```

- **Works with any page**, including `http(s)://` URLs and `<video>` pages, without multiplying page copies or decoders.
- **Close to real blur:** about 47 dB PSNR against real 8-subframe blur on `dom-motion`.
- **Deterministic:** flow resets at segment boundaries, so output is byte-identical across worker counts.
- **The OFA speed level follows `--preset`:** `fast` uses `NV_OF_PERF_LEVEL_FAST`; `balanced` and `quality` use `MEDIUM`. FAST costs about 0.35 dB and cuts OFA load from about 73% to 55–64%. `SEEK2MP4_NVOF_PERF` overrides it.

Implementation details: [internals](internals.md#optical-flow-blur).

## Audio

`--audio` (or `audio: 'auto'`) copies the AAC track of the page's local `<video>`/`<audio>` MP4 into the output, trimmed to the render duration. `--audio file.m4a` uses an explicit file. ffmpeg is not involved and the audio is not re-encoded. For a HyperFrames composition, `auto` mixes all its audio clips with ffmpeg ([pages](pages.md#hyperframes)).

- The source must be an MP4/M4A/MOV file; its audio track (normally AAC) is copied as is.
- For other audio (WAV, MP3, mixing several tracks), mux afterwards: `ffmpeg -i video.mp4 -i audio.wav -c:v copy -c:a aac -shortest -movflags +faststart out.mp4`.
- Live fMP4 output (`--format fmp4`, `-o -`, `renderStream()`) has no audio yet.

## Live streaming

`-o -` (CLI), `renderStream()` and `renderer.renderStream()` stream CMAF fragmented MP4 while rendering:
- a fragment every `--chunk-frames` frames (default 15);
- 65–86 ms time to first byte when warm;
- the same throughput as file output.

Examples: [API](api.md#renderstream-live-fragmented-mp4).

## Warm renderer and daemon

Starting Electron and the GPU engines costs about 0.7 s per cold render. Two ways to pay it once:

- **API:** `createRenderer()` ([API](api.md#createrenderer-many-renders-warm)).
- **CLI:** `seek2mp4 render ... --daemon` starts a background daemon on first use and reuses it. Manage it with `seek2mp4 daemon start|status|stop`. It exits after an idle timeout (`--idle-ms`).

Both keep RAM and VRAM in use while alive. Output is byte-identical to cold renders, except where Linux [zero-copy](cpu-backend.md#linux-zero-copy-on-intel-arc) is on: it serves cold renders only.

## Encoders and multiple NVENC engines

- `--encoder auto` tries NVIDIA Direct NVENC → Intel Direct QuickSync / AMD Direct AMF → NVENC, QuickSync or AMF through ffmpeg → `libx264` (on Linux, VA-API first where [zero-copy](cpu-backend.md#linux-zero-copy-on-intel-arc) is on, elsewhere `--encoder vaapi` is opt-in for opaque H.264; `prores_videotoolbox` is picked automatically for `--transparent` `.mov` on macOS when alpha-verified). Direct NVENC, Direct QuickSync and Direct AMF encode in VRAM and write the MP4 themselves, so the frames never leave the GPU and ffmpeg is not needed; the others pipe raw frames through ffmpeg. Direct QuickSync and Direct AMF go through the driver's Media Foundation H.264 encoder (`SEEK2MP4_MF=0` turns them off to encode through ffmpeg).
- On macOS, `--encoder vt` is opt-in. It packs NV12 on Metal and encodes with a hardware VideoToolbox session, then writes the MP4 without ffmpeg. `auto` keeps libx264, because VideoToolbox output is not the same bytes. The encoder refuses Apple's software VideoToolbox encoder. A Mac VM used for the measurements in [research round 62](PERFORMANCE-RESEARCH.md) had no hardware encoder: `--encoder vt` exited with OSStatus -12903 and wrote no file. Its two addons are not in the npm package yet ([how to build them](cpu-backend.md#macos-on-apple-silicon-gpu-capture)).
- GPUs with several NVENC engines (for example 2 on RTX 4080/4090/5070 Ti/5080, 3 on RTX 5090) are detected automatically, and the default worker count uses all of them. `SEEK2MP4_NVENC_ENGINES=<n>` overrides the detection. Not yet measured on a GPU with more than one NVENC engine: every benchmark so far ran on single-engine cards (RTX 3060 Laptop, RTX 5060).
- Each worker opens one NVENC session. Consumer GPUs limit concurrent sessions, so if encoding fails to start with many workers or while another app records, lower `--workers`.

## Limitations

- **Windows GPU path** needs a hardware D3D11 GPU (verified on NVIDIA and on an Intel iGPU). Linux without that path uses the [portable CPU backend](cpu-backend.md). macOS composites on Metal and still copies each frame out before CPU YUV conversion and libx264, unless `--encoder vt` is set and a hardware encoder is present. `--nvof` and `--atlas` stay unavailable off the Windows GPU path.
- **One exact Electron version** (the one in `package.json`): the offscreen `sharedTexture` API is experimental and may change.
- **`100vh` is one pixel too tall** ([pages](pages.md#layout-and-performance-caveats)).
- **Remotion:** no `<OffthreadVideo>` or page audio. **HyperFrames:** SDR H.264 output only ([pages](pages.md#hyperframes)).
- **H.264 for opaque output;** ProRes 4444 `.mov` and VP9 `.webm` are supported with `--transparent`. No HEVC/AV1 output yet.
