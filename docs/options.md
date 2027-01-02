# Options and environment variables

[← Docs index](README.md)

## Render options

The same options work from the CLI (`seek2mp4 render <entry> ...`) and from the API (`render({...})`). `seek2mp4 --help` prints the CLI list.

| API option | CLI flag | Default | Description |
| --- | --- | --- | --- |
| `entry` | `<entry>` | *(required)* | Local HTML file path or `http(s)://` URL |
| `output` | `-o, --output` | *(required)* | Output video path (`.mp4`, or `.mov`/`.webm` with `--transparent`), or `-` (CLI) to stream live fMP4 to stdout |
| `width` | `--width` | *(required)* | Frame width in pixels (even integer). With `--element`, the CLI takes the element's own size when left out |
| `height` | `--height` | *(required)* | Frame height in pixels (even integer). With `--element`, the CLI takes the element's own size when left out |
| `fps` | `--fps` | *(required)* | Frames per second (`> 0`). The CLI reads it from `window.__fx` when left out |
| `duration` | `--duration` | *(required)* | Duration in seconds (`> 0`). The CLI reads it from the page's `window.__fx` when the flag is left out; the library API needs it, or call `probePage()` |
| `transparent` | `--transparent` | off (`false`) | Preserve RGBA transparency for overlays/titles (the page should set `html, body { background: transparent }`): outputs ProRes 4444 `.mov` (`prores_videotoolbox` on macOS when alpha-verified, else `prores_ks` `yuva444p10le`) by default, or VP9 alpha `.webm` (`libvpx-vp9` `yuva420p`) for `.webm` paths. Premultiplied frames are unpremultiplied cleanly, including across `--subframes` motion blur. Uses the CPU capture backend (including on Windows) |
| `holdFrames` | `--hold-frames` | off (`false`) | CPU backend: repeat the last frame when the page's own `window.seek(t)` returns exactly `false`, meaning nothing changed since the last call ([pages](pages.md)). Off, the return value is ignored |
| `format` | `--format` | `'mp4'` (or `'mov'`/`'webm'` with `--transparent`) | `'mp4'` (`+faststart`), `'fmp4'` (fragmented MP4), `'mov'` (ProRes 4444 alpha), or `'webm'` (VP9 alpha) |
| `chunkFrames` | `--chunk-frames` | `15` (streams) | CMAF chunk size in frames for live fMP4 (`0` = one chunk per segment) |
| — | `--daemon` | off | Render through the warm background daemon ([features](features.md#warm-renderer-and-daemon)) |
| `subframes` | `--subframes` | `1` | Motion-blur subframes per frame (`1..16`) |
| `shutter` | `--shutter` | `0.5` | Shutter angle fraction (`0..1`) |
| `blurMode` | `--blur-mode` / `--nvof` | `'subframe'` | `'subframe'` or `'optical-flow'` (NVIDIA only) |
| `atlas` | `--atlas` | off | Paint several subframes or frames per Chromium paint (local files only; use only on very light pages — 2–2.8x slower on heavy DOM/CSS pages) |
| `graphite` | `--graphite` | off | Experimental: rasterize with Chromium's Skia Graphite. Faster on heavy canvas 2D and CSS effects, 8–16% slower on heavy DOM/SVG; output is not byte-repeatable on heavy pages |
| `compositeTransforms` | `--no-composite-transforms` / `--composite-transforms` | **on** (`true`) | Automatically add `will-change: transform` to JS-animated elements (inline `style.transform !== 'none'`) so Chromium composites cached GPU tiles instead of re-rasterizing every frame (~3.2× faster on `motion-dom`, ~1.5× on `effects`, lower peak VRAM). Guards skip/demote elements scaled `>1.25×`, `<0.5×`, zoomed `>1.25×` above promoted scale (keeping promotion for smooth-only empty gradient/shadow/blur layers while still demoting text, images, borders, and child subtrees; opt-out via `SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0`), 3D `perspective`/`preserve-3d`/`rotateX`/`rotateY`/`rotate3d`, and cap total promoted layer area (32 Mpx/worker) to protect VRAM. Pass `--no-composite-transforms` (`compositeTransforms: false`) to disable and force per-frame DOM re-rasterization |
| `workers` | `--workers` | auto | Parallel workers. Hardware default uses `min(physicalCores - 1, floor((vramMiB * 0.8 - 1024) / 700), max(4, nvencEngines * 4))`, floored to `max(2, nvencEngines)` where hardware allows and clamped to `<= segments` (e.g. 6C/6 GB/1 NVENC → 4; 16C/24 GB/2 NVENC → 8; 4C/4 GB/1 NVENC → 3), falling back to `floor(logicalCores / 2)`. For one-shot `render()` when `--workers` is omitted (not `createRenderer()` / `--daemon`), short clips cap workers to avoid multi-process driver-init serialization, counting capture work (duration × subframes; 1 with `--nvof`): `<= 4 s → 1`, `<= 8 s → 2`, else the hardware default (opt-out: `SEEK2MP4_DURATION_WORKER_CAP=0`). A render on the [zero-copy path](cpu-backend.md#linux-zero-copy-on-intel-arc-opt-in) gets 1 |
| `segmentSeconds` | `--segment-seconds` | `2` (CPU backend: by duration and subframes, see [CPU backend](cpu-backend.md)) | Segment length in seconds, or `'auto'`: split MP4 file renders evenly across workers (frame counts differ by at most 1); live streams keep 2 s |
| `query` | `--query` | none | Query string added to the entry URL (`render=1`), local files included; repeat `--query` to add more |
| `seek` | `--seek` | `'auto'` | `'auto'`, `'custom'`, `'media'`, `'remotion'`, `'hyperframes'`, `'fx-bridge'` or `'virtual-time'` ([pages](pages.md#pages-without-windowseek)) |
| `allowStatic` | `--allow-static` | `false` | Render a static page even when no `window.seek`, rAF, timer, WAAPI, or `<video>` driver is detected, or when virtual time produces identical frames throughout |
| `strictFiles` | `--strict-files` | `false` | A page opened from a file loads only the files of its own project, and seek2mp4 reads no other file for it. Use it for pages you did not write ([pages](pages.md#local-files)). In `createRenderer()`, it is set for the whole renderer; create another renderer to change it |
| `element` | `--element` | none | CSS selector of one element to render on its own (a player's `<canvas>`): it fills the frame, the rest of the page is hidden, and a `<canvas>`/`<video>`/`<img>` keeps its aspect ratio on black (or transparent with `--transparent`) ([pages](pages.md#player-pages-without-a-seek-api)) |
| `click` | `--click` (repeatable) | automatic | CSS selectors clicked in order at time 0, before the first frame. When left out, `--seek auto` on virtual time clicks a lone play button (`▶`, "Play", "Phát"); `'none'` turns that off |
| `remotion` | `--composition`, `--props` | — | Remotion bundles: `{ composition, props }`. `--props` takes JSON or a `.json` file ([pages](pages.md#remotion)) |
| `variables` | `--variables`, `--variables-file` | none | HyperFrames: values for the composition's variables, `{ id: value }`. The CLI takes JSON or a `.json` file ([pages](pages.md#hyperframes)) |
| `encoder` | `--encoder` | `'auto'` | `'auto'` (NVENC → QSV → AMF → x264), `'nvenc'`, `'qsv'`, `'vaapi'` (opt-in Linux Intel/AMD VA-API via `/dev/dri/renderD128`), `'amf'`, `'vt'` or `'x264'`. On Windows, NVENC and (on an Intel GPU) QSV are driven by the native engine: frames stay on the GPU and ffmpeg is not needed. QSV on other systems, VA-API (except on the [zero-copy path](cpu-backend.md#linux-zero-copy-on-intel-arc-opt-in)), AMF and x264 go through ffmpeg. `'vt'` is macOS only, opt-in, and requires a hardware VideoToolbox encoder; `auto` never picks it, so default output stays the libx264 bytes. On a Mac VM without that encoder, `--encoder vt` exits with the VideoToolbox OSStatus and writes no file. For `--transparent` `.mov` on macOS, `prores_videotoolbox` is picked automatically when alpha-verified |
| `preset` | `--preset` | `'balanced'` | `'fast'` (NVENC P1, OFA fast / QSV `veryfast`, or speed 0 through Media Foundation / AMF `speed`), `'balanced'` (P2 + AQ / `medium`, or 50 / `balanced`), `'quality'` (P6 + AQ / `veryslow`, or 100 / `quality`) |
| `qp` | `--qp` | `11` (NVENC), `14` (QSV, VA-API, AMF) | Constant QP. Lower values mean larger files and higher quality. On NVENC, QP ≤ 12 also encodes faster than QP 13–14 ([research, round 15](research/rounds/r15.md)) |
| `crf` | `--crf` | `16` | `libx264` CRF (fixed `-threads 3`, lookahead inside the encoding threads so that the same frames always give the same bytes) and VP9 (`--transparent` `.webm`) CRF |
| `audio` | `--audio` | `'none'` | `'auto'` (detect local `<video>`/`<audio>`; in a HyperFrames composition, mix all its clips with ffmpeg), an explicit audio/video file path (`.mp4`/`.m4a`/`.mov` pass-through natively; `.mp3`/`.wav`/`.ogg`/etc. transcoded to AAC via FFmpeg when available, or Opus for `.webm` output, or clear error otherwise), or `'none'`. A bare `--audio` means `auto` and warns when it finds unsupported or JS-only audio (e.g. Howler) instead of silently writing silent video |
| `loadTimeout` | `--load-timeout` | `30000` | Timeout in milliseconds for initial page load (`loadURL`) and `window.ready` (`document.fonts.ready` is capped at `min(10000, loadTimeout)` ms). Failed subresources (HTTP `>= 400` or network errors) emit warnings to stderr, `RenderResult.warnings`, and `--stats` |
| `ffmpegPath` | `--ffmpeg` | `SEEK2MP4_FFMPEG` / `PATH` | Path to `ffmpeg` (needed for `--encoder x264`, `SEEK2MP4_MUX=ffmpeg`, or transcoding non-MP4 `--audio` files) |
| — | `--stats` | off | Print per-segment timings plus pool scheduling Gantt, `idle(unstarted)` / `idle(tail)` ratios, per-frame `p50`/`p95`/`p99`/`max`, `segStart p50`, `firstAfterIdle`, and the slowest 5 frames with `(seg:localFrame, worker)` |
| `onProgress` | — | — | `(completedFrames, totalFrames) => void` |
| `signal` | — | — | `AbortSignal` to cancel a render |

### Choosing options

| Goal | Option | Trade-off (RTX 3060 Laptop) |
| --- | --- | --- |
| Fastest encode | `--preset fast` | About 5% faster than `balanced`; about −0.25 dB PSNR in flat areas (no AQ) |
| Smaller files | `--qp 18` … `--qp 22` | QP 22 is about 40% of the size of QP 11 (≈ 52 → 48.6 dB PSNR) |
| Motion blur, fast | `--nvof` | One capture per frame; blur from optical flow, about 47 dB against real 8-subframe blur |
| Motion blur, exact | `--subframes 8` (+ `--atlas`) | About 8x the paint work; `--atlas` wins back 1.5–2x on very light pages without `<video>`, but is 2–2.8x slower on heavy DOM/CSS pages |
| Heavy canvas 2D / CSS effects | `--graphite` | Canvas reel 5.4 → 2.3 s (2.3x), CSS effects ~29% faster; **~20% slower on heavy DOM/SVG** (`motion-dom`). Light DOM and WebGL stay byte-identical within Graphite, but heavy pages change run to run (worst frame 47 dB apart on canvas, not visible) and Graphite can mis-draw paths: in the reel's 9,000-particle scene a few stray lines appear |
| Exact per-frame DOM re-raster | `--no-composite-transforms` | Automatic transform compositing is **on by default** (2.85× faster on `motion-dom`, 1.49× faster on `effects`, lower peak VRAM, no visible difference under guards). Pass `--no-composite-transforms` if you need exact pre-composited per-frame DOM re-rasterization bytes |
| Heavy DOM/SVG page | `--workers 6` (about the number of physical CPU cores) | After the shared dynamic queue (round 28), w=4 already drops `motion-dom` from 14.67 → 8.8–10.3 s (−30%); `--workers 6` trims another ~8% (9.1 s / 8.0 s). Not a free win everywhere: CSS-effects pages can be ~10% slower at 6, light and `<video>` pages are flat, and more workers increase RAM/VRAM and cold start |
| Faster single render | `--segment-seconds auto` | Output then depends on `--workers`. Can be slower on `<video>` pages when the split lands mid-GOP |
| Many renders in a row | `--daemon` / `createRenderer()` | Skips about 0.7 s of Electron startup per render; holds RAM/VRAM until idle. Also prefer the installed `seek2mp4` binary (`./node_modules/.bin/seek2mp4` or global install) over `npx` per clip: `npx` adds ~0.6 s (+524–619 ms) of launcher overhead before seek2mp4 even starts |

## CLI commands

| Command | Purpose |
| --- | --- |
| `seek2mp4 setup [--json] [--ffmpeg <path>] [--apply\|--revert gpu-preference]` | Download Electron, check the machine, self-test ([installation](installation.md#what-setup-does)) |
| `seek2mp4 render <entry> -o <out> ...` | Render; exits with code 3 (`SETUP_REQUIRED`) until setup has passed |
| `seek2mp4 skill [--path \| --install [--dir <folder>]]` | Print the agent skill; `--install` copies it ([installation](installation.md#the-agent-skill)) |
| `seek2mp4 bench [options]` | Benchmark this machine ([benchmarks](benchmarks.md)) |
| `seek2mp4 daemon start\|status\|stop [--idle-ms <ms>]` | Manage the warm background daemon |

## Environment variables

| Variable | Effect |
| --- | --- |
| `SEEK2MP4_FFMPEG=<path>` | ffmpeg binary |
| `SEEK2MP4_CACHE_DIR=<dir>\|off` | Chromium cache location, or disable it ([pages](pages.md#fonts-and-caching-between-renders)) |
| `SEEK2MP4_PAGE_FILES=<dir>[:<dir>...]` | With `--strict-files`: more folders a local page may load files from, besides its project (`;` between folders on Windows) ([pages](pages.md#local-files)) |
| `SEEK2MP4_SETUP_STATE=<path>` | Where `setup` stores its result (default `%LOCALAPPDATA%\seek2mp4\setup-<id>.json`, one per install folder) |
| `SEEK2MP4_SKIP_SETUP_CHECK=1` | Let `render` start without a passed setup |
| `SEEK2MP4_GPU_CAPS_CACHE=0` | Disable reusing cached GPU capabilities from the setup state file (forces a live ~230 ms D3D11/NVENC/NVML probe in `checkSetup()` and `getGpuCapabilities()`; with two GPUs it runs in Electron, plus that process's start) |
| `SEEK2MP4_DURATION_WORKER_CAP=0` | Disable the one-shot short-clip default worker cap (duration × subframes `<= 4 s → 1`, `<= 8 s → 2`) and always use the full hardware default |
| `SEEK2MP4_DETACH_EXIT=0` | Make the one-shot CLI await full Electron OS teardown before exiting instead of returning right after the output MP4 is written and closed |
| `SEEK2MP4_ASYNC_INIT=0` | Run native D3D11/NVENC `addon.init()` synchronously on Electron's main thread instead of overlapping `loadURL` via N-API async work |
| `SEEK2MP4_TOBLOB_FAST=0` | Disable the `HTMLCanvasElement.prototype.toBlob` and `OffscreenCanvas.prototype.convertToBlob` `toDataURL -> Blob` fast paths (delegates calls to native Chromium, still covered by the on-demand idle pump during page load) |
| `SEEK2MP4_IDLE_PUMP=0` | Disable the on-demand 20 Hz OSR idle-period pump during page load / `window.ready` for `requestIdleCallback`, delegated `OffscreenCanvas.convertToBlob`, and delegated `toBlob` calls |
| `SEEK2MP4_RIC_CAPTURE=0` | Disable deterministic macrotask delivery of `requestIdleCallback` during active capture / `window.seek(t)` (delegates directly to Chromium's native `requestIdleCallback`, which may starve at high OSR paint rates) |
| `SEEK2MP4_EAGER_IMAGES=0` | Disable flipping `<img loading="lazy">` elements to `loading="eager"` and awaiting `img.decode()` (with a 5 s timeout) before capture begins |
| `SEEK2MP4_VIDEO_SOURCE_REDIRECT=0` | Disable redirecting `<video>` pixel reads in Canvas 2D (`drawImage`, `createPattern`), `createImageBitmap()`, WebGL 1/2 (`texImage2D`/`texSubImage2D`/`texImage3D`/`texSubImage3D`), and WebGPU (`copyExternalImageToTexture`/`importExternalTexture`) to the active decoded WebCodecs `VideoFrame`. On `window.seek` pages the clips are then left to Chromium |
| `SEEK2MP4_NET_IDLE=0` | Disable waiting for initial in-flight `fetch()` / `XMLHttpRequest` / `WebAssembly.instantiateStreaming` requests (~50 ms quiet window, 5 s cap, 0 ms when no initial requests) before frame 0 |
| `SEEK2MP4_VIRTUAL_AUDIO=0` | Disable the virtual `<audio>` element clock (`play`/`pause`/`currentTime`/`paused`/`ended`/`timeupdate`) and `AudioContext.currentTime` virtualization in virtual-time mode |
| `SEEK2MP4_VT_CONTIG=0` | Disable contiguous virtual-time scheduling (round 46): give each warm worker the next segment of its own block and reload an idle tail worker mid-job; `0` restores the round 37 stride order |
| `SEEK2MP4_VT_PRELOAD_CSS_GUARD=0` | Disable dropping CSS `animationstart`/`animationiteration`/`animationend`/`transition*` events that Blink fires in real time during a slow page load, before the first virtual frame |
| `SEEK2MP4_FF_SCOPED_CLIP=0` | Treat every Canvas 2D `clip()` as unsafe for no-op fast-forward again (round 47 lets a `clip()` inside `save()`/`restore()` keep no-op fast-forward on, e.g. Chart.js) |
| `SEEK2MP4_FF_PUTIMAGE=0` | Always run `putImageData` during virtual-time fast-forward (round 47 skips it on canvases that are cleared every frame) |
| `SEEK2MP4_FF_STRICT_2D=0` | Skip Canvas 2D draws during fast-forward even on canvases never seen cleared (pre-round 47 behaviour; loses first-frame-only drawings in later segments) |
| `SEEK2MP4_TRACE_DIR=<dir>` | Developer profiling: write a Chromium trace of each worker (browser, renderer and GPU processes) to `<dir>/trace-<pid>.pftrace`; summarise with `scripts/trace-top.py`. `SEEK2MP4_TRACE_CATEGORIES` overrides the trace categories |
| `SEEK2MP4_DAEMON_FILE=<path>` | Daemon state file |
| `SEEK2MP4_BACKEND=webgl` | Use the WebGL2 accumulator instead of the native D3D11 addon |
| `SEEK2MP4_BACKEND=cpu` | Use the [portable CPU backend](cpu-backend.md) on Windows too (it is automatic on every other OS) |
| `SEEK2MP4_FF_OVERLAP=<n>` | Encoding through ffmpeg (QuickSync with `SEEK2MP4_MF=0`, AMF, libx264): how many ffmpeg processes of earlier segments may still be finishing when a segment starts. Default `1` with `h264_qsv` (each QuickSync process spends ~375 ms starting up; on an Intel HD 630 this made `dom-motion` 12 s 8.5% faster) and with libx264 on [macOS GPU capture](cpu-backend.md#macos-on-apple-silicon-gpu-capture), `0` with the other encoders; `h264_nvenc` through ffmpeg always uses `0`. `0` restores the 0.2.3 behaviour |
| `SEEK2MP4_YUV_BACKLOG_MB=<n>` | Maximum frame data (MB, default 64 on macOS, 256 elsewhere) queued for ffmpeg-piped encoders before capture waits for the encoder (bounds memory during macOS GPU capture, segment overlap, `--transparent` and `--hold-frames`) |
| `SEEK2MP4_ENCODER_PROBE_CACHE=0` | Trial-encode with ffmpeg hardware encoders (`h264_nvenc`, `h264_qsv`, `h264_vaapi`, `prores_videotoolbox`, `h264_amf`) on every render instead of reusing the result `setup` recorded for the same ffmpeg binary and GPU driver |
| `SEEK2MP4_MAC_WORKERS=0` | macOS GPU capture: use the general CPU backend worker count instead of one worker per three cores |
| `SEEK2MP4_MAC_NATIVE=0` | macOS GPU capture: copy each IOSurface into a Buffer and convert it with WASM, instead of keeping the surfaces mapped and converting them in place with NEON (same bytes, slower) |
| `SEEK2MP4_CPU_WASM=0` | CPU backend: use the JavaScript kernels instead of WASM SIMD (same bytes, slower) |
| `SEEK2MP4_SHM_CAPTURE=0` | CPU backend on Linux x64: take frames from Electron's `paint` events instead of Chromium's shared memory (same bytes, slower; [how it works](cpu-backend.md#shared-memory-capture-linux-x64)) |
| `SEEK2MP4_CPU_WEBGL=nvidia\|mesa\|gpu\|swiftshader` | CPU backend on Linux with an NVIDIA or Intel/AMD Mesa driver: WebGL on the GPU for every page, or never (`swiftshader`). Default: on an NVIDIA GPU for pages that use WebGL, once `setup` verified it; Mesa only with `mesa` or `gpu` |
| `SEEK2MP4_VAAPI_DEVICE=<path>` | Linux VA-API render node override (default: `/dev/dri/renderD128` or first accessible `/dev/dri/renderD*`) |
| `SEEK2MP4_ARC=1` | Linux x64 with an Intel Arc GPU, opt-in: Chromium's frames go to a VA-API encoder without being read back to the CPU, with one worker unless `--workers` is given. `--encoder auto` then means VA-API. Needs the helper built from source and an X display with DRI3; renders that cannot use it stay on the CPU backend ([details](cpu-backend.md#linux-zero-copy-on-intel-arc-opt-in)) |
| `SEEK2MP4_ARC_HELPER_LOG=<file>` | Developer profiling of `SEEK2MP4_ARC=1`: append the helper's errors and, per segment, its average time per frame to `<file>` |
| `SEEK2MP4_NVENC=ffmpeg` | Pipe YUV420p to ffmpeg `h264_nvenc` instead of Direct NVENC |
| `SEEK2MP4_AMF=0` | Windows AMD GPU path: skip Direct AMF (`amfrt64.dll`) and use the driver's Media Foundation H.264 encoder (`AMDh264Encoder`) instead |
| `SEEK2MP4_MF=0\|1` | Windows GPU path without NVIDIA: Direct AMF (`amfrt64.dll`) on AMD, and Media Foundation H.264 encoding (Direct QuickSync on Intel, `AMDh264Encoder` on AMD with `SEEK2MP4_AMF=0`), keeping frames in VRAM like Direct NVENC (Intel HD Graphics 630: `dom-motion` 12 s 12.9 → 6.4 s; AMD Radeon RX 9060 XT: `dom-motion` 6 s 1.86 → 0.90–0.96 s cold, 0.48–0.50 s warm, `canvas-reel` 15 s 6.16 → 4.18 s cold / 2.76 s warm at 6 workers). On by default on Intel and AMD GPUs; `0` turns both off and encodes through ffmpeg again |
| `SEEK2MP4_MF_LOWPOWER=0` | Direct QuickSync: encode on the GPU's main encoder instead of Intel's low-power fixed-function encoder (VDENC). Low power is the default when the driver supports it, because the main encoder searches motion on the same 3D engine Chromium draws with: on an HD Graphics 630 it was 12-18% faster and wrote about half the bytes at the same QP, 0.15 dB lower PSNR. Set `0` to compare, or if an Intel GPU gives wrong output with it |
| `SEEK2MP4_GPU_RASTER=0\|1` | Windows GPU path: GPU rasterization in Chromium. Default on, except on Intel GPUs, where software rasterization was faster and avoided rare stray blocks on an HD Graphics 630 ([determinism](pages.md#determinism)); `1` turns it back on there |
| `SEEK2MP4_SEED_RANDOM=0` | Disable the default deterministic seeded PRNG (`Math.random`, `crypto.getRandomValues`, `crypto.randomUUID`) |
| `SEEK2MP4_COOP_STEAL=0` | Turn off cooperative straggler rendering (an idle worker steals part of a slow segment with ≥ 450 ms remaining and feeds it to the same encoder; re-probes every 100 ms). Runs with Direct NVENC and Direct AMF / AMD Media Foundation (not Intel QuickSync), with or without `--subframes`; with `--subframes`, those frames can differ slightly from run to run ([determinism](pages.md#determinism)). It is already off with `--nvof` and `--atlas`, on virtual-time pages and for segments that draw large canvas text (over about 160 px) |
| `SEEK2MP4_COMPOSITE_SMOOTH_SCALE=0` | Disable the smooth-only exemption on `--composite-transforms`'s `1.25×` relative scale-up demotion guard (demotes smooth empty gradient/box-shadow/blur elements above `1.25×` promoted scale like text/sharp elements) |
| `SEEK2MP4_VT_SYNC=0` | Always use the asynchronous virtual-time seek (one extra BeginMainFrame per frame). Escape hatch only: the synchronous path is byte-identical and up to 2x faster at 1 worker |
| `SEEK2MP4_VT_FAST_FF=0` | Disable synchronous virtual-time fast-forward stepping and deferred Canvas 2D `fillStyle`/`strokeStyle` parsing/path skipping during fast-forward (output is byte-identical) |
| `SEEK2MP4_VT_SCHED=0` | Disable virtual-time-aware scheduling (warm worker continuation from segment k to k+1, selective non-blocking reload, and longest-fast-forward-first dispatch on single-wave non-streaming VT jobs; output is byte-identical) |
| `SEEK2MP4_NVENC_PRESET=p1..p7` | Override the NVENC preset level |
| `SEEK2MP4_NVENC_TUNING=hq\|ll\|ull` | NVENC tuning |
| `SEEK2MP4_NVENC_ENGINES=<n>` | Override the detected NVENC engine count |
| `SEEK2MP4_FLOW_SOURCE=compute` | Experimental: run `--nvof` with a compute-shader optical flow, on NVIDIA or AMD. Not recommended: letter edges tear on fast zooms ([r67](research/rounds/r67.md)) |
| `SEEK2MP4_ADAPTIVE_WORKERS=1` | Windows GPU path: let the render add workers while it runs, when it estimates that they pay for their start-up (off by default; at most 6 workers on AMD). Worth trying on long, heavy pages: on an RX 9060 XT, `canvas-reel` 60 s went from 7.26 to 6.31 s cold, but `motion-dom` 15 s from 2.54 to 2.68 s ([r67](research/rounds/r67.md)). Ignored when `--workers` is explicit or on short clips (`duration × subframes <= 8 s`) |
| `SEEK2MP4_COOP_MULTI=0\|1` | Split a straggler segment across all idle helpers in one `truncate` pass (default `1`); `0` falls back to one-helper-at-a-time halving |
| `SEEK2MP4_ADAPTIVE_LOG=1` | Print adaptive scaling and cooperative steal decisions to `stderr` |
| `SEEK2MP4_NVOF_PERF=slow\|medium\|fast` | Optical Flow Accelerator level (overrides `--preset`) |
| `SEEK2MP4_NVOF_LOCK=1` | Global lock around `nvOFExecute` (debugging) |
| `SEEK2MP4_NVOF_DIRECT_COMP=0` | Keep the intermediate `<video>` composite texture for `--nvof` |
| `SEEK2MP4_DEV_LOCK=1` | Hold the per-engine device lock across OFA/NVENC calls (debugging) |
| `SEEK2MP4_NATIVE_VIDEO=0\|1` | Native NVDEC decoding of pages that show one `<video>` and nothing else |
| `SEEK2MP4_MUX=direct\|memory\|ffmpeg` | Muxer (default `direct`). On Linux and macOS, `ffmpeg` goes back to segment files joined by ffmpeg, which writes the video four times instead of once |
| `SEEK2MP4_MUX_RAM_MB=512` | Memory for finished segments that wait for an earlier one, before they spill to disk |
| `SEEK2MP4_CMAF_SEGMENT_SHM=0` | One shared-memory block per CMAF chunk instead of per segment |
| `SEEK2MP4_ASYNC_PAINT=0\|1` | Asynchronous paint submission |
| `SEEK2MP4_PAINT_RATE=<hz>` | Offscreen paint cadence |
| `SEEK2MP4_MULTI_PROCESS=0\|1` | Force a shared Electron host (`0`) or one process per worker (`1`) |
| `HTTPS_PROXY`, `ELECTRON_GET_USE_PROXY=1`, `ELECTRON_MIRROR` | Electron download behind a proxy or mirror |
