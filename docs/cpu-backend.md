# Portable CPU backend (Linux, macOS, cloud, Colab)

[← Docs index](README.md)

macOS is covered in [macOS](#macos): Chromium composites on Metal there, and the frame is still copied out before CPU YUV conversion and libx264.

seek2mp4 picks its backend when it starts:

| Machine | Backend | How frames travel |
| --- | --- | --- |
| Windows 10/11 with a hardware GPU | **GPU** (default) | Chromium texture → D3D11 shared texture → native motion blur → NVENC, never leaving the GPU |
| Linux, containers, Colab, CI, or `SEEK2MP4_BACKEND=cpu` | **CPU** | Chromium software compositor → BGRA bitmap → WASM SIMD motion blur and YUV conversion → ffmpeg. WebGL runs on SwiftShader, or on an NVIDIA GPU on Linux when setup verified one |
| macOS | **Metal capture** (default) | Chromium composites on Metal → IOSurface → copy into a Buffer → WASM SIMD motion blur and YUV conversion → ffmpeg libx264. `--encoder vt` skips that copy and encodes with VideoToolbox when a hardware encoder exists. `SEEK2MP4_MAC_GPU=0` goes back to software compositing |

Tested on Linux x86_64 (Ubuntu 24.04, 4-core VM without a GPU) and on Google Colab. macOS numbers below are from one cloud VM, not a physical Mac or an Intel Mac. CI runs the full test suite on GitHub's macOS arm64 runners.

On macOS, WebGL runs on Metal: SwiftShader cannot start there (ANGLE's Vulkan initialization fails and the GPU process exits, so WebGL pages came out blank in 0.2.2 and earlier). `SEEK2MP4_CPU_WEBGL=swiftshader` forces SwiftShader and also turns Metal capture off.

You do not choose anything: `setup` and `render` work the same everywhere. `setup` reports the CPU backend as a warning, not a failure, so you know which path you are on:

```text
  ok    Node.js 22.23.5
  ok    Electron runtime downloaded
  warn  Portable CPU backend: CPU compositing, WebGL on SwiftShader (software)
  ok    ffmpeg 6.1.1-3ubuntu5
        encoders: h264_nvenc no, h264_qsv no, h264_amf no, libx264 yes
  ok    Rendered a 1 s self-test in 1.85 s (x264)
```

## Install on Linux or Colab

```bash
# Debian/Ubuntu: Node.js 22.12+, ffmpeg, and the libraries Chromium links against
sudo apt-get install -y ffmpeg libnss3 libgtk-3-0 libgbm1 libasound2 libxkbcommon0 libdrm2
npx -y seek2mp4 setup
npx -y seek2mp4 render page.html -o out.mp4 --width 1080 --height 1920 --fps 60 --duration 3
```

Linux, macOS and Colab need seek2mp4 0.2.0 or newer; 0.1.x installs on Windows only (`EBADPLATFORM`).

- No display server is needed: Electron runs with Ozone's headless platform.
- Running as root (Colab, most containers) works: on Linux the CPU backend starts Chromium with `--no-sandbox`. Pages run without a sandbox on every platform, so render only pages you trust, and use a throwaway container or VM for anything else ([SECURITY.md](../SECURITY.md)).
- Ubuntu 24.04 renamed some packages: use `libgtk-3-0t64 libasound2t64` there. If Electron cannot start because a `.so` is missing, `setup` prints the exact `apt-get` command.
- On Colab, install Chromium's libraries first: `!apt-get install -y -qq libnss3 libgtk-3-0t64 libgbm1 libasound2t64 libxkbcommon0 libdrm2`, then `!npx -y seek2mp4 setup`. The image of December 16, 2026 had them; the image of December 17 (`20261217`) does not, and `setup` then fails with `libatk-1.0.so.0` missing and prints this command. The install takes about 20 s and needs no `apt-get update`. See [Colab: what to expect](#colab-what-to-expect).

## Speed

The CPU backend is not as fast as the Windows GPU path: Chromium composites on the CPU and every frame is copied out of it. It is still faster than the usual way of rendering HTML on a server, Playwright screenshots piped into ffmpeg, because it skips PNG/JPEG encoding, decodes nothing, keeps each worker's page warm, and averages motion-blur subframes in WASM SIMD instead of in ffmpeg.

1080x1920 at 60 fps, `examples/dom-motion.html`, 4-core cloud VM with no GPU, libx264 for both:

| Clip | Playwright + ffmpeg (6 browsers) | seek2mp4 CPU backend (default options) | Speed-up |
| --- | --- | --- | --- |
| 6 s, no blur | 7.61 s | 4.85 s | 1.57x |
| 12 s, no blur | 14.08 s | 8.67 s | 1.62x |
| 2 s, 8-subframe blur | 17.00 s | 7.23 s | 2.35x |
| 6 s, no blur, 2 cores (`taskset -c 0,1`) | 12.81 s (4 browsers) | 8.48 s | 1.5x |

Wall clock including process start-up, mean of 3 runs each. Numbers for `seek2mp4 bench` (the 15 s 1080p60 canvas reel) on this VM and on Colab are in [benchmarks](benchmarks.md#current-numbers-linux-and-colab-cpu-backend).

Why no-blur clips gain less: about half of the CPU time per frame is libx264, which both pipelines pay. With blur, a frame costs `N` captures but only one encode, so the capture path (where seek2mp4 is faster) dominates.

### Where the time goes

Measured on the same 4-core VM, 1080x1920@60, `dom-motion`, 3 workers: the machine is CPU-bound (3.5 of 4 cores busy during capture), at about 48 ms of CPU per frame:

| Stage | CPU per frame | Can seek2mp4 remove it? |
| --- | --- | --- |
| libx264 `veryfast` | ~14 ms | Only by trading quality or size (`--preset fast` uses `superfast`: 10 ms, files ~3x larger) |
| Electron copying each frame twice into fresh 8 MB buffers (OSR backing store, then `toBitmap()`) | ~9-10 ms, most of it kernel page faults (~4,400 per frame) | No: both copies are inside Electron, and its API cannot fill an existing buffer. See the huge-pages tip below |
| Chromium software compositor and page raster | ~10 ms | No |
| seek2mp4's YUV conversion (WASM SIMD) and copy into WASM memory | ~3.5 ms | Compute-bound already; a rewrite would save under 1 ms |
| Pipe to ffmpeg, V8 garbage collection | ~1.5 ms | Not worth it |

Tried and rejected, with the measurement: cropping the frame into strips under the allocator's 1 MB threshold (slower: `crop()` copies too), glibc malloc tunables (Chromium uses PartitionAlloc), copying only Chromium's dirty rectangle (`toBitmap()` still copies the full frame; at most 0.7 ms saved), and a compact dither table (the kernel is not memory-bound).

**Optional, machine-wide: transparent huge pages.** The page faults above shrink by half when the kernel backs large allocations with 2 MB pages. On a machine dedicated to rendering, `echo always | sudo tee /sys/kernel/mm/transparent_hugepage/enabled` made renders ~5% faster here (sys time 5.1 s -> 3.9 s, output unchanged). It affects every process on the machine (more memory use, occasional latency spikes), so seek2mp4 never changes it; `echo madvise | sudo tee ...` restores the usual default.

## macOS

Measured on 22 December 2026 on one cloud VM: Apple M5 Pro (Virtual), `VirtualMac2,1`, macOS 26.6.2 (25G83), 6 CPUs, 10 GiB, `kern.hv_vmm_present=1`. This is not a physical Mac. The research log, including the options that failed, is [round 62](PERFORMANCE-RESEARCH.md).

Default path: Chromium composites on Metal, seek2mp4 copies the IOSurface into a Buffer, converts YUV on the CPU, and encodes with libx264. `--stats` still prints `GPU: CPU (Chromium software compositor, SwiftShader WebGL)` on this path, so that line does not say which capture path ran.

| Clip | Result |
| --- | --- |
| `examples/dom-motion.html`, 6 s, 1080x1920 at 60 fps, 2 workers | 1.84 s. Playwright on the same VM, earlier the same day: 48.55 s with one browser and PNG screenshots, 6.84 s with four browsers and JPEG |
| `examples/dom-motion.html`, 3 s, 540x960 at 30 fps, 2 workers | 0.84 s, hash `4b74302946a69085c71fc925f875964273a9395dd8289889dbf48950ea9a46d5` |
| Local H.264 `<video>` page, 2 s, 540x960 at 30 fps, after `setup` recorded no hardware H.264 decode | 0.94–0.98 s. The same page took 15.50–17.84 s before that wait was skipped |
| HEVC `<video>` page, same size | about 31–33 s. The decode-wait skip is not used, because `--disable-accelerated-video-decode` removes HEVC |

`--encoder vt` needs a hardware VideoToolbox encoder. This VM returned OSStatus -12903, and the render wrote no file. `auto` stays on libx264.

On a macOS VM, `setup` asks VideoToolbox whether H.264 decode is hardware. The first such query can take about 15 s. If the saved answer is no for the current macOS build, a one-shot `render` adds `--disable-accelerated-video-decode` only when every video on the page is a local H.264 file. HEVC, a remote source, a source chosen in script, `canPlayType`, `--daemon` and `createRenderer()` keep the old path. An older install has to run `setup` again.

Tried on this VM and not kept:

| Option | What happened |
| --- | --- |
| Put VideoToolbox in `auto` | No hardware encoder here, and VideoToolbox bytes would not match libx264 |
| Accept Apple's software encoder when the hardware probe fails | A session opened, but the hardware query returned -12900. The 183.8 fps encode was not shown to be hardware |
| `SEEK2MP4_VIDEO_DECODER=software` | The H.264 page still took 15.47 s, with the same hash. The wait happens before the decoder is chosen |
| Always pass `--disable-accelerated-video-decode` | Local H.264 dropped to about 1 s. An HEVC page then failed with `DEMUXER_ERROR_NO_SUPPORTED_STREAMS`, and `canPlayType` for HEVC changed from `probably` to an empty string |
| `SEEK2MP4_MAC_GPU=0` | The 3 s 540x960 clip took 0.47 s instead of 0.84 s, and the hash changed from `4b743029…` to `2aa03794…` |
| `--preset fast` on that clip | 0.81 s against 0.84 s, file 1244.2 KB against 369.5 KB, different hash |
| Half-precision blur instead of the Q16 packer | 4.42–6.05% of pixels differed |

A physical Apple Silicon Mac is still unmeasured in this repository. One comment on [PR #5](https://github.com/TongDucThanhNam/seek2mp4/pull/5) reported that `--encoder vt` ran on an M4 Max; that comment was not remeasured here, and it did not check repeatability, `<video>`, WebGL or long clips.

## Colab: what to expect

Measured on Google Colab in December 2026 (runtime image `20261216`, Ubuntu 24.04, Node.js 22.23 and ffmpeg 6.1 preinstalled), 1080x1920 at 60 fps, default options, through [colab-cli](https://github.com/googlecolab/google-colab-cli) over `colab ssh`:

| | CPU runtime | T4 runtime |
| --- | --- | --- |
| Machine | 2 vCPU = 1 Xeon core at 2.2 GHz with 2 hyperthreads (AVX2), 12 GB | 2 vCPU = 1 Xeon core at 2.0 GHz with 2 hyperthreads (AVX-512), 12 GB, Tesla T4, driver 580 |
| `setup` | passes as is: no package to install | passes as is; detects NVENC and NVIDIA WebGL |
| Encoder | libx264, 1 worker | `h264_nvenc` through ffmpeg, 2 workers |
| WebGL | SwiftShader | the T4, for pages that use WebGL ([below](#nvidia-webgl-on-linux)) |
| `dom-motion` 6 s | 24-31 s (Playwright with 4 browsers: 45-49 s, 1.7x) | 15-17 s (Playwright: 34-36 s, 2.2x) |
| `dom-motion` 2 s, `--subframes 8` | 35-38 s (Playwright: 100 s, 2.7x) | |
| `bench/pages/webgl.html` 4 s | | 18-19 s (SwiftShader: 298 s; Playwright: 269 s) |
| three.js page 4 s | | 18 s (SwiftShader: 63 s) |
| PixiJS page 4 s | | 18 s (SwiftShader: 69 s) |

What decides the speed there:

- **One physical core.** Both runtimes are CPU-bound with a single worker (96-98% busy); a second worker or other segment lengths change nothing, and runs vary by about ±15% from one to the next. Per frame, libx264 costs ~50 ms of CPU, Electron's two frame copies ~40 ms (half of it kernel time: a page fault costs ~3 µs on these VMs) and the compositor ~15 ms.
- **What the T4 adds.** NVENC takes libx264 off the CPU (CPU runtime 24-31 s, T4 15-17 s for the same clip). Capture stays on the CPU, because the zero-copy path is built on Direct3D 11, which Linux does not have.
- **WebGL pages.** On the T4 runtime WebGL runs on the GPU, 3.5x to 16x faster than SwiftShader. On the CPU runtime it stays on SwiftShader: keep WebGL pages short there, or use a T4 runtime.
- **A100.** It has no NVENC, so a render encodes with libx264 like the CPU runtime `[Unverified: not run]`.
- **Not available on Colab:** transparent huge pages are read-only (`/sys` is mounted read-only), so the tip in [Where the time goes](#where-the-time-goes) does not apply.

## NVIDIA WebGL on Linux

On Linux with an NVIDIA driver (Colab T4 or L4, a cloud VM, the NVIDIA container runtime), `setup` tries WebGL on the GPU through ANGLE's EGL backend and keeps it only when a test page really gets a hardware renderer:

```text
  warn  Portable CPU backend: CPU compositing, WebGL on ANGLE (NVIDIA Corporation, Tesla T4/PCIe/SSE2, OpenGL ES 3.2)
```

- seek2mp4 finds `libEGL_nvidia.so.0` in the usual driver folders (`/usr/lib64-nvidia` on Colab, `/usr/local/nvidia/lib64`, the multiarch folder), adds that folder to the library path of its own Electron processes, and writes a glvnd vendor file to the temp folder when the image does not register the driver (Colab registers only Mesa). Nothing on the machine changes.
- A render uses it when the page uses WebGL: its HTML or a local script it loads (through `<script src>` and imports) mentions WebGL, three.js, PixiJS, Babylon.js, regl or twgl. Other pages keep SwiftShader, which was faster for them (`dom-motion` 15 s against 23-25 s), so their output does not change at all.
- Chromium still composites in software. With GPU compositing as well, `dom-motion` was faster still (2 s clip: 4.9 s against 7.3 s), but a WebGL canvas was missing from about 4% of frames on the T4, at every paint rate, with `preserveDrawingBuffer` and with one frame in flight. With software compositing every run gave the same bytes, across runs and worker counts.
- `SEEK2MP4_CPU_WEBGL=nvidia` forces it for every page (also for a warm renderer created without an `entry`), `SEEK2MP4_CPU_WEBGL=swiftshader` turns it off. A driver update is detected by the driver library's path, size and date, and `setup` checks again.

To measure your own runtime, [`scripts/colab-bench.py`](../scripts/colab-bench.py) installs everything on a fresh runtime, runs `setup --json`, and times seek2mp4 against Playwright screenshots into ffmpeg on the same runtime. With [colab-cli](https://github.com/googlecolab/google-colab-cli) (Linux or macOS; on Windows use WSL):

```bash
uv tool install google-colab-cli          # or: pip install google-colab-cli
curl -fsSLO https://raw.githubusercontent.com/TongDucThanhNam/seek2mp4/main/scripts/colab-bench.py
colab run --timeout 0 colab-bench.py > colab-cpu.txt
colab run --timeout 0 --gpu T4 colab-bench.py > colab-t4.txt
```

Each run takes about 5-10 minutes and ends with a JSON result between `BEGIN-RESULT` and `END-RESULT`. On a GPU runtime it also times `--encoder x264`, which shows what NVENC adds. `colab run` releases the runtime when the script ends.

Checks on another Linux machine: `node -v` must print 22.12 or newer, and `ffmpeg -hide_banner -encoders | grep nvenc` shows whether ffmpeg can reach NVENC at all.

## What is different on the CPU backend

| | GPU backend | CPU backend | Why |
| --- | --- | --- | --- |
| `--subframes N` motion blur | D3D11 compute | WASM SIMD (JS fallback) | Same rounding and dither: equal inputs give equal bytes |
| `--nvof`, `--atlas` | yes | rejected with a clear error | Both need D3D11 / NVIDIA Optical Flow |
| Live fMP4 streaming (`-o -`, `renderStream()`) | NVIDIA only | no: render to a file | Streaming is built on Direct NVENC (same limit as Windows with an Intel or AMD GPU) |
| x264 preset for `--preset fast / balanced / quality` | medium for all | superfast / veryfast / medium | x264 is the bottleneck on CPU; `veryfast` is 2.85x faster at ~3 dB lower PSNR (52.4 vs 55.5 dB on `dom-motion` at default quality). Pass `--preset quality` for the GPU-path quality |
| Default segment length | 2 s | `duration / 6`, kept within 1–2 s, without blur; `duration / 12`, kept within max(0.25, 1/N)–2 s, with `--subframes N` (N > 1). A 2 s clip is 2 segments at `--subframes 1` and 8 at `--subframes 4`; 12 s or longer always gets 2 s segments | Each segment starts with a keyframe, so a fixed length keeps output byte-identical for any worker count. `--segment-seconds auto` splits by worker count instead: 6–9% faster, but the bytes then depend on the core count |
| Default workers | cores, VRAM and NVENC engines | `cores - 1` with libx264 and no blur; `cores` with blur or with a hardware encoder through ffmpeg (`h264_nvenc`, QSV, AMF); at most 8 | Only libx264 needs a core of its own. On 2 cores with a near-free encoder, 2 workers beat 1 by ~1.3x |
| WebGL | hardware | SwiftShader (software); the GPU on Linux with an NVIDIA driver | Heavy WebGL/Three.js pages are much slower on SwiftShader |
| `<video>` colour | exact BT.709 | blue-difference chroma ~4.6% weaker | Chromium's software YUV→RGB conversion; Playwright on the same machine shows the same shift. Frame timing is unaffected |

## Determinism

Output is byte-identical across runs and across worker counts on the same machine, as on the GPU path. Across different CPUs, Chromium's software rasterizer can pick different SIMD code paths, so anti-aliased edges may differ by a grey level between machines.

## Environment variables

| Variable | Effect |
| --- | --- |
| `SEEK2MP4_BACKEND=cpu` | Use the CPU backend on Windows too (for comparisons, or a GPU driver that will not start). Other values (`native`, `webgl`) choose the accumulator of the GPU backend and are ignored elsewhere |
| `SEEK2MP4_CPU_WASM=0` | Use the JavaScript kernels instead of WASM SIMD (about 3x slower YUV conversion; same bytes) |
| `SEEK2MP4_CPU_WEBGL=nvidia\|swiftshader` | Linux with an NVIDIA driver: run WebGL on the GPU for every page, or never ([NVIDIA WebGL on Linux](#nvidia-webgl-on-linux)). On macOS, `swiftshader` also turns Metal capture off |
| `SEEK2MP4_MAC_GPU=0` | macOS: software compositing and bitmap capture. Output bytes differ from the default Metal path |

## How it works

```text
window.seek(t) / virtual time
  → Chromium software compositor paints W x (H+1) into a CPU bitmap (offscreen: true)
      the extra row carries the 8-pixel frame-id marker, as on the GPU path
  → Electron 'paint' event → image.toBitmap() (BGRA, ~4 ms at 1080x1920)
  → marker check: stale frames dropped, out-of-order frames rewound
  → subframes: Uint16 RGB sums (WASM i16x8 adds)
  → pack: rounding divide, PCG3D dither, BT.709 TV-range YUV420p in Q16 fixed point (WASM SIMD)
  → the same YUV ring, ffmpeg pipe and MP4 muxer as the GPU path's ffmpeg route
```

The CPU accumulator (`electron/cpu-acc.cjs`) implements the native addon's interface, so the rest of the pipeline (segments, workers, streaming, audio, the daemon) is shared. The WASM module is built from `native/cpu-pack/pack.c` with `npm run build:cpu-wasm` (needs clang with the wasm32 target); at load time it is checked byte-for-byte against the JavaScript kernels and is not used if they differ.

## Future work: zero-copy software paint in Electron

On the GPU path no frame is ever copied: Electron hands JavaScript a handle to a texture from a pool, and the texture goes back to the pool when the code calls `release()`. On the CPU path, Chromium's software compositor already shares its pixels with the browser process through shared memory. Electron then makes two fresh copies of every frame:

```text
viz shared memory (pixels already there, no copy needed)
  → OffScreenRenderWidgetHostView copies into a newly allocated SkBitmap (backing store)   copy 1, ~2,000 page faults
  → 'paint' event → NativeImage → toBitmap() copies into a newly allocated Buffer       copy 2, ~2,000 page faults
  → seek2mp4 copies into WASM memory (0.8 ms) and packs YUV
```

Both buffers are 8 MB, above PartitionAlloc's direct-map threshold, so every frame maps fresh pages and the kernel zero-fills them on first touch. That costs ~9-10 ms of CPU per frame, about 20% of the total. The limit is Electron's API, not the CPU: nothing on the CPU prevents two processes from sharing memory without copying.

| Patch to Electron | Size | Expected gain |
| --- | --- | --- |
| A: reuse the backing-store bitmap between frames | a few lines | removes the faults of copy 1 (~4 ms/frame) |
| B: a software-paint mode with the same contract as `useSharedTexture`: a Buffer view into a pooled shared-memory region plus `release()` | ~100-200 lines | removes both copies and their faults: ~20% less CPU per frame, ~1.9-2x over Playwright without blur instead of 1.57x |

Not done for now. Shipping a patched Electron means building Chromium for every platform, hosting the binaries, and rebasing the patch on each Electron release (about every 8 weeks). The way to get it is a pull request to Electron upstream, worth doing once real users render at volume on CPU machines. Patch B also has to handle a frame that JavaScript keeps without calling `release()`: the pool must then allocate a new buffer or drop frames, and must never write into a buffer that JavaScript still holds.

Rejected shortcut: a native addon that reads the SkBitmap pointer inside a NativeImage. It depends on Electron's internal object layout, which has no stable ABI, so it would break silently on updates.
