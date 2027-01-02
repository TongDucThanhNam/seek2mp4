# Portable CPU backend (Linux, macOS, cloud, Colab)

[← Docs index](README.md)

macOS is covered in [macOS](#macos): Chromium composites on Metal there, and the frame is still copied out before CPU YUV conversion and libx264.

seek2mp4 picks its backend when it starts:

| Machine | Backend | How frames travel |
| --- | --- | --- |
| Windows 10/11 with a hardware GPU | **GPU** (default) | Chromium texture → D3D11 shared texture → native motion blur → NVENC, never leaving the GPU |
| Linux, containers, Colab, CI, or `SEEK2MP4_BACKEND=cpu` | **CPU** | Chromium software compositor → BGRA bitmap → WASM SIMD motion blur and YUV conversion (or straight-alpha BGRA with `--transparent`) → ffmpeg (`h264_nvenc`, opt-in `h264_vaapi`, `prores_ks`/`libvpx-vp9` for alpha, or `libx264`). WebGL runs on SwiftShader, or on an NVIDIA GPU on Linux when setup verified one (Intel/AMD through Mesa: [opt-in](#gpu-webgl-on-linux-nvidia-and-intelamd-mesa)) |
| macOS | **Metal capture** (default) | Chromium composites on Metal → IOSurface → copy into a Buffer → WASM SIMD motion blur and YUV conversion (or straight-alpha BGRA with `--transparent`) → ffmpeg (`libx264`, or `prores_videotoolbox`/`prores_ks`/`libvpx-vp9` for alpha). `--encoder vt` skips that copy and encodes opaque H.264 with VideoToolbox when a hardware encoder exists. `SEEK2MP4_MAC_GPU=0` goes back to software compositing |

Tested on Linux x86_64 (Ubuntu 24.04, 4-core VM without a GPU) and on Google Colab. macOS numbers below are from one cloud VM, not a physical Mac or an Intel Mac. The full test suite runs on GitHub's macOS arm64 runners every night and before a release.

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

| Clip | Playwright + ffmpeg (6 browsers) | seek2mp4 0.2.9 | seek2mp4, `main` after 0.2.9 | Against Playwright |
| --- | --- | --- | --- | --- |
| 6 s, no blur | 8.01 s | 5.19 s | 3.72 s | 2.2x |
| 12 s, no blur | 15.69 s | 9.66 s | 6.95 s | 2.3x |
| 2 s, 8-subframe blur | 17.38 s | 7.36 s | 5.06 s | 3.4x |
| 6 s, no blur, 2 cores (`taskset -c 0,1`) | 13.87 s (4 browsers) | 10.06 s | 7.22 s | 1.9x |
| 15 s canvas reel, 1920x1080 (`examples/motion-reel`) | 34.91 s | 20.40 s | 19.43 s | 1.8x |

Wall clock including process start-up, mean of 3 runs each, the three programs taking turns on December 22, 2026. The same VM varies by up to ±10% from run to run and from day to day. More numbers, including Colab, are in [benchmarks](benchmarks.md#current-numbers-linux-and-colab-cpu-backend).

What changed after 0.2.9: frames are read from Chromium's shared memory ([below](#shared-memory-capture-linux-x64)), x264 runs `superfast` with lookahead instead of `veryfast`, and clips without blur are cut into 12 pieces instead of 6. Pages whose own drawing is most of the cost gain little: the canvas reel 5% here (11% and 16% in two earlier sessions), an SVG film with heavy filters 5% (12 s: 14.15 s to 13.48 s), both close to run-to-run noise.

### Where the time goes

Same VM, default options. The machine is CPU-bound: 88–93% of its 4 vCPUs are busy over the whole run, start-up included. CPU time per output frame:

| Process | `dom-motion`, no blur | `dom-motion`, 8 subframes | Canvas reel | Can seek2mp4 remove it? |
| --- | --- | --- | --- | --- |
| ffmpeg (libx264) | 14.9 ms | 19.1 ms | 23.2 ms | Only by trading quality or size (`--preset fast`) |
| Chromium renderer: the page's JavaScript, layout, raster | 4.0 ms | 25.2 ms | 31.7 ms | No, it is the page |
| Chromium software compositor (GPU process) | 5.7 ms | 44.5 ms | 5.2 ms | No |
| Electron's main process: reading frames, blur sums, YUV conversion, pipe, Chromium's browser thread | 8.5 ms | 52.8 ms | 10.0 ms | Partly, see below |
| Start-up and the rest | 2.0 ms | 8.8 ms | 2.8 ms | |
| **Total** | **35.1 ms** | **150.4 ms** | **72.9 ms** | |

In the main process, with one worker and 8 subframes, a capture costs 1.7 ms to read 8 MB and 1.9 ms to add it to the subframe sum or pack it; the rest is Chromium's own browser thread. A native addon could map the region instead of reading it (1.15 ms becomes 0.48 ms in a C test), worth about 2–3% of the total, which does not justify a compiled dependency on Linux.

Tried and rejected, with the measurement: a lower paint rate (360 or 180 Hz instead of 720: no change beyond noise), one x264 thread per worker instead of two (4.14 s against 4.15 s), more workers than the default on light pages (~15% slower), and a compact dither table (the kernel is not memory-bound).

**Transparent huge pages** (`/sys/kernel/mm/transparent_hugepage/enabled` set to `always`) made renders ~5% faster in 0.2.9 and earlier by halving ~4,400 page faults per frame. Shared-memory capture leaves about 230, so there is little left to gain on Linux x64; it can still help where capture goes through `paint` (Arm).

## macOS on Apple Silicon: GPU capture

**Availability:** the addon is not committed to the repository or shipped in the npm package yet, so a normal install keeps software compositing, exactly as before this section. GPU capture turns on only when `electron/mac-iosurface.node` is present: build it from `native/mac-iosurface/iosurface.c` with `node scripts/build-mac-iosurface.mjs` (needs Xcode's clang), or take the file from the "Build mac-iosurface.node" workflow. Without the file nothing loads it.

`--encoder vt` needs that addon and a second one, `electron/mac-vt.node` (Metal NV12 packing and the VideoToolbox session, from `native/mac-vt/`). It is not shipped either: build it with `node scripts/build-mac-vt.mjs` on the Mac, after `node scripts/build-mac-iosurface.mjs`. Once it is built, `setup` checks it with the same hardware probe that `render` uses.

On a Mac the page is not composited on the CPU. Chromium rasterizes and composites on Metal and paints offscreen into an IOSurface (Electron's shared texture); `electron/mac-iosurface.node` reads that surface in place, because Apple Silicon shares memory between GPU and CPU, and copies it into a reused buffer. From there the frame takes the CPU pipeline unchanged: marker check, WASM subframe sums and YUV conversion, ffmpeg.

Measured on a MacBook Pro with an M4 (Mac16,1: 10 cores, 16 GB; macOS 27.0, ffmpeg 9.0.2, Node.js 24.3; other apps running), 1080x1920 at 60 fps, libx264, wall clock including start-up, median of 3 interleaved runs:

| Clip | Software compositing (`SEEK2MP4_MAC_GPU=0 SEEK2MP4_MAC_PIPE=0`) | GPU capture (default) | Speed-up |
| --- | --- | --- | --- |
| `dom-motion` 12 s | 9.1 s | 4.9 s | 1.85x |
| `dom-motion` 2 s, `--subframes 8` | 10.2 s | 5.7 s | 1.8x |
| `bench/ai-pages/a-gsap.html` 8 s | 7.1 s | 3.8 s | 1.9x |
| `bench/ai-pages/b-react-framer.html` 8 s | 5.4 s | 3.4 s | 1.6x |
| `bench/ai-pages/c-threejs.html` 6 s | 9.4 s | 6.6 s | 1.4x |

Against the usual way and against the Windows GPU path, the two clips of [benchmarks](benchmarks.md#compared-with-playwright-screenshots--ffmpeg) (`dom-motion`, 6 s, 1080x1920 at 60 fps, libx264 on the Mac, median of 3 runs, same M4 under load from other apps):

| Pipeline | No motion blur | 8-subframe motion blur |
| --- | --- | --- |
| Playwright x6, JPEG q90 | 4.7 s | 25.4 s |
| seek2mp4 with software compositing (as before) | 4.4 s (1.07x) | 23.2 s (1.1x) |
| seek2mp4 with GPU capture | **2.8 s** (1.7x) | **8.2 s** (3.1x) |
| For reference: RTX 5060 desktop, from the benchmarks page | 0.90 s (5.0x over its own Playwright run) | 1.92 s (14.5x) |

Three things changed for macOS:

- **GPU capture.** Capturing 120 frames of `dom-motion` took a worker 3.4 s with software compositing (a `top` sample during that render showed 47% system time machine-wide; Electron makes two fresh 8 MB copies per frame there) and 1.0-1.2 s from the IOSurface. Output with libx264 is still byte-identical across runs and worker counts. Against software compositing, frames differ only in anti-aliasing (lowest per-frame PSNR: 49.1 dB on `dom-motion`, 52.4 dB on `canvas`, 46.5 dB on `effects`; `bench/pages/webgl.html` is identical).
- **A real pipe to ffmpeg.** Node gives a child's stdin a socketpair and writes it from the event loop a few KB per wakeup. With 3 MB frames that held six ffmpeg processes to 230 fps in total while 60% of the CPU was idle. A pipe written by `fs.write` on the libuv threadpool reached 480 fps in the same test (ffmpeg reading a file: 605 fps). `SEEK2MP4_MAC_PIPE=0` goes back to Node's stdin.
- **A bound on frames waiting for ffmpeg.** Capture is now faster than libx264, and the queue of converted frames had no limit on the CPU backend: 8 workers held 4-5 GB, and a 16 GB Mac started compressing memory. On macOS the queue is held to 64 MB per worker (`SEEK2MP4_YUV_BACKLOG_MB`).

Not measured: an Intel Mac (the addon is built for x86_64 too, but its GPU memory is not shared the same way), other Apple Silicon chips, 4K frames. `SEEK2MP4_MAC_GPU=0` returns to software compositing with WebGL on Metal. The addon is built by `node scripts/build-mac-iosurface.mjs` (clang and this Node.js's headers).

## macOS

Measured on 22 December 2026 on one cloud VM: Apple M5 Pro (Virtual), `VirtualMac2,1`, macOS 26.6.2 (25G83), 6 CPUs, 10 GiB, `kern.hv_vmm_present=1`. This is not a physical Mac. The research log, including the options that failed, is [round 62](research/rounds/r62.md).

Default path: Chromium composites on Metal, seek2mp4 copies the IOSurface into a Buffer, converts YUV on the CPU, and encodes with libx264. `--stats` still prints `GPU: CPU (Chromium software compositor, SwiftShader WebGL)` on this path, so that line does not say which capture path ran.

| Clip | Result |
| --- | --- |
| `examples/dom-motion.html`, 6 s, 1080x1920 at 60 fps, 2 workers | 1.84 s. Playwright on the same VM, earlier the same day: 48.55 s with one browser and PNG screenshots, 6.84 s with four browsers and JPEG |
| `examples/dom-motion.html`, 3 s, 540x960 at 30 fps, 2 workers | 0.84 s, hash `4b74302946a69085c71fc925f875964273a9395dd8289889dbf48950ea9a46d5` |
| Local H.264 `<video>` page, 2 s, 540x960 at 30 fps | 15.50–17.84 s: Chromium waits about 15 s for VideoToolbox decode on this VM. A skip for that wait was measured (0.94–0.98 s) but is not in seek2mp4 yet; see round 62 |
| HEVC `<video>` page, same size | about 31–33 s |

`--encoder vt` needs a hardware VideoToolbox encoder. This VM returned OSStatus -12903, and the render wrote no file. `auto` stays on libx264.

On this VM, Chromium waits about 15 s the first time a page decodes H.264 or HEVC, because VideoToolbox has no hardware decoder there. Round 62 measured a skip for local H.264 pages, but it is not in seek2mp4 yet; a physical Apple Silicon Mac decodes in hardware and does not wait.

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

**On a virtual Mac, try `--workers 2`.** On a second VM (Apple M6, 6 CPUs) the automatic count of 5 was slower than 2 on all four pages measured, by 1.1x to 2.0x. The default has not changed, because no physical Mac has been measured for it. Where each frame goes, which Apple APIs are still unused and what to measure next is in [research/macos.md](research/macos.md) (Vietnamese); `node bench/mac-probe.mjs` measures a Mac in one command.

Everything except the M4 numbers above comes from virtual machines. One comment on [PR #5](https://github.com/TongDucThanhNam/seek2mp4/pull/5) reported that `--encoder vt` ran on an M4 Max; that comment was not remeasured here, and it did not check repeatability, `<video>`, WebGL or long clips.

## Colab: what to expect

Measured on Google Colab in December 2026 (runtime image `20261216`, Ubuntu 24.04, Node.js 22.23 and ffmpeg 6.1 preinstalled), 1080x1920 at 60 fps, default options, through [colab-cli](https://github.com/googlecolab/google-colab-cli) over `colab ssh`:

| | CPU runtime | T4 runtime |
| --- | --- | --- |
| Machine | 2 vCPU = 1 Xeon core at 2.2 GHz with 2 hyperthreads (AVX2), 12 GB | 2 vCPU = 1 Xeon core at 2.0 GHz with 2 hyperthreads (AVX-512), 12 GB, Tesla T4, driver 580 |
| `setup` | passes as is: no package to install | passes as is; detects NVENC and NVIDIA WebGL |
| Encoder | libx264, 1 worker | `h264_nvenc` through ffmpeg, 2 workers |
| WebGL | SwiftShader | the T4, for pages that use WebGL ([below](#gpu-webgl-on-linux-nvidia-and-intelamd-mesa)) |
| `dom-motion` 6 s | 24-31 s (Playwright with 4 browsers: 45-49 s, 1.7x) | 15-17 s (Playwright: 34-36 s, 2.2x) |
| `dom-motion` 2 s, `--subframes 8` | 35-38 s (Playwright: 100 s, 2.7x) | |
| `bench/pages/webgl.html` 4 s | | 18-19 s (SwiftShader: 298 s; Playwright: 269 s) |
| three.js page 4 s | | 18 s (SwiftShader: 63 s) |
| PixiJS page 4 s | | 18 s (SwiftShader: 69 s) |

These numbers were measured with 0.2.1, before shared-memory capture and the x264 change. Colab is Linux x64, so both apply there, but they have not been measured on it yet.

What decides the speed there:

- **One physical core.** Both runtimes are CPU-bound with a single worker (96-98% busy); a second worker or other segment lengths change nothing, and runs vary by about ±15% from one to the next. Per frame, libx264 costs ~50 ms of CPU, Electron's two frame copies ~40 ms (half of it kernel time: a page fault costs ~3 µs on these VMs) and the compositor ~15 ms.
- **What the T4 adds.** NVENC takes libx264 off the CPU (CPU runtime 24-31 s, T4 15-17 s for the same clip). Capture stays on the CPU, because the zero-copy path is built on Direct3D 11, which Linux does not have.
- **WebGL pages.** On the T4 runtime WebGL runs on the GPU, 3.5x to 16x faster than SwiftShader. On the CPU runtime it stays on SwiftShader: keep WebGL pages short there, or use a T4 runtime.
- **A100.** It has no NVENC, so a render encodes with libx264 like the CPU runtime `[Unverified: not run]`.
- **Not available on Colab:** transparent huge pages are read-only (`/sys` is mounted read-only).

## GPU WebGL on Linux (NVIDIA and Intel/AMD Mesa)

On Linux with an NVIDIA driver (Colab T4 or L4, cloud VMs), `setup` tries WebGL on the GPU through ANGLE's EGL backend and keeps it only when a test page really gets a hardware renderer:

```text
  warn  Portable CPU backend: CPU compositing, WebGL on ANGLE (Intel, Mesa Intel(R) UHD Graphics (TGL GT1), OpenGL ES 3.2)
```

- **Intel/AMD through Mesa is opt-in:** set `SEEK2MP4_CPU_WEBGL=mesa` (or `gpu`: NVIDIA first, then Mesa). It needs `libEGL_mesa.so.0` and a render node such as `/dev/dri/renderD128`. Mesa also answers for virtual GPUs (virgl, D3D12 on WSL2), and nobody has measured yet whether its output repeats byte for byte, so check that on your machine first.
- seek2mp4 looks for `libEGL_nvidia.so.0` and `/dev/nvidiactl` (Mesa: see above) and writes a temp glvnd vendor file when the image does not register the driver. Nothing on the machine changes.
- A render uses it when the page uses WebGL: its HTML or a local script it loads (through `<script src>` and imports) mentions WebGL, three.js, PixiJS, Babylon.js, regl or twgl. Other pages keep SwiftShader, which was faster for them (`dom-motion` 15 s against 23-25 s), so their output does not change at all.
- Chromium still composites in software for byte-repeatable output across runs and worker counts.
- `SEEK2MP4_CPU_WEBGL=nvidia|mesa|gpu` forces GPU WebGL for every page (also for a warm renderer created without an `entry`), `SEEK2MP4_CPU_WEBGL=swiftshader` turns it off. A driver update is detected by the driver library's path, size and date, and `setup` checks again.

To measure your own runtime, [`scripts/colab-bench.py`](../scripts/colab-bench.py) installs everything on a fresh runtime, runs `setup --json`, and times seek2mp4 against Playwright screenshots into ffmpeg on the same runtime. With [colab-cli](https://github.com/googlecolab/google-colab-cli) (Linux or macOS; on Windows use WSL):

```bash
uv tool install google-colab-cli          # or: pip install google-colab-cli
curl -fsSLO https://raw.githubusercontent.com/TongDucThanhNam/seek2mp4/main/scripts/colab-bench.py
colab run --timeout 0 colab-bench.py > colab-cpu.txt
colab run --timeout 0 --gpu T4 colab-bench.py > colab-t4.txt
```

Each run takes about 5-10 minutes and ends with a JSON result between `BEGIN-RESULT` and `END-RESULT`. On a GPU runtime it also times `--encoder x264`, which shows what NVENC adds. `colab run` releases the runtime when the script ends.

Checks on another Linux machine: `node -v` must print 22.12 or newer, and `ffmpeg -hide_banner -encoders | grep nvenc` shows whether ffmpeg can reach NVENC at all.

## Linux zero-copy on Intel Arc

On a Linux machine where `setup` verified it, renders do not read frames back to the CPU: Chromium composites with Vulkan and paints into a dma-buf, and a small helper process encodes that buffer with VA-API.

```text
Chromium (ANGLE Vulkan, X11 with DRI3), offscreen shared texture → dma-buf
  → native/arc/dmabuf.node: marker row and a still-frame hash, read with a Vulkan compute queue
  → the file descriptor goes to native/arc/arcenc over a socket (SCM_RIGHTS), same stale/rewind rules as every engine
  → arcenc (plain libva): RGB → NV12 BT.709 on the GPU → H.264 High, constant QP, no B-frames → one raw .h264 per segment
  → ffmpeg joins the segments, without re-encoding
```

**Availability:** the helpers are built from source; seek2mp4 ships no binaries of them. In a checkout, run `bash native/arc/build.sh` (a C compiler, `libva-dev`, `libdrm-dev`, `libvulkan-dev`; it needs this Node.js's headers). At run time it needs `libva.so.2`, `libva-drm.so.2`, `libvulkan.so.1`, a VA-API driver with H.264 encoding, and ffmpeg (5.1 or newer for the check by `setup`).

**An X display with DRI3 is needed**, because Chromium's headless platform cannot allocate dma-bufs. Without a monitor, TigerVNC's server (1.14 or newer, for `-rendernode`) on a private display is enough. In the checkout, after `npm run build`:

```bash
Xtigervnc :56 -geometry 4400x4400 -depth 24 -rfbport -1 -rfbunixpath /tmp/seek2mp4-x56.sock -SecurityTypes None -nolisten tcp -rendernode /dev/dri/renderD128 &
for i in $(seq 50); do [ -S /tmp/.X11-unix/X56 ] && break; sleep 0.2; done
export DISPLAY=:56
node dist/cli.js setup    # checks the zero-copy path and turns it on
node dist/cli.js render page.html -o out.mp4 --width 3840 --height 2160 --fps 60 --duration 10
```

**When it is on:** `setup` renders a 4 s test page on both backends and turns zero-copy on only if every frame matches the CPU backend (at least 40 dB per frame and 30 dB per 64x64 block, so a lost canvas, a stale frame or wrong colours turn it off) and the render was faster. The result is kept for this display, GPU, kernel, driver, helper build and Electron version; after a change to one of them renders use the CPU backend again, without a note, until the next `setup`. `SEEK2MP4_ARC=0` turns zero-copy off. `SEEK2MP4_ARC=1` uses it whatever `setup` found, and says why when it cannot.

**What uses it:** opaque MP4 files from `render` and `render()`, with `--encoder auto` or `vaapi`. `--subframes` above 1, `--transparent`, a fractional `--fps` and other encoders stay on the CPU backend; so do, unless `SEEK2MP4_ARC=1` is set, `--crf`, `--preset quality`, `--hold-frames` and the `SEEK2MP4_CPU_*`, `SEEK2MP4_SHM_CAPTURE` and `SEEK2MP4_BACKEND=cpu` settings. A render that cannot start on this path (no display, no DRI3, no accessible render node, a driver that cannot import or encode the first frame) goes on with the CPU backend and says so. If the path fails later, the render starts again on the CPU backend; with `SEEK2MP4_ARC=1` it ends with an error instead. `createRenderer()` and the daemon always use the CPU backend; streaming still needs Direct NVENC. `--qp` sets the quality; `--preset` and `--hold-frames` have no effect.

**Workers and segments:** one worker and 2 s segments by default. On the 4K canvas scene below two workers were slower than one (14.7 s against 6.5 s, both with the shim), on the 106 s cartoon, which has heavier scripts, they were faster (103.8 s against 121.3 s); `--workers 2` is worth a try on pages that are mostly JavaScript.

**Measured** on one machine: Arc A380 6 GB, Core i7-4790 (4 cores), 16 GB, a board without Resizable BAR, Ubuntu 26.04, kernel 7.0 (i915), Mesa 26.2.4. Wall clock including start-up, median of 3, default options; the CPU backend picked `h264_qsv`.

| Page | CPU backend | Zero-copy | With the shim (below) |
| --- | --- | --- | --- |
| `bench/pages/webgl.html`, 1920x1080, 15 s | 155.0 s | 6.7 s | 6.6 s |
| `bench/pages/effects.html`, 1920x1080, 15 s | 81.2 s | 9.7 s | 9.6 s |
| `bench/pages/motion-dom.html`, 1920x1080, 15 s | 21.3 s | 8.2 s | 8.4 s |
| A canvas scene, 3840x2160, 10 s | 28.1 s | 15.9 s | 6.5 s |
| A canvas cartoon with audio, 2160x3840, 106 s, `--qp 20` | 251.9 s | 123.2 s | 121.3 s |

**The picture.** Against the CPU backend (libx264, CRF 4), 900 frames of each page at 1920x1080: lowest frame 45.75 dB on `webgl`, 45.71 dB on `effects`, 42.57 dB on `motion-dom`; lowest 64x64 block 29.19, 37.57 and 35.25 dB (the one under 30 dB is anti-aliasing along triangle edges, SwiftShader against the GPU). Ten runs of each page with 1 and with 2 workers gave the same values. Compare only renders with the same `--segment-seconds`: text in moving layers can sit up to a pixel higher or lower depending on where its segment starts. `webgl` gave the same file in all 20 runs; `effects` and `motion-dom` did not, but two runs differ by little (lowest frame 53 dB, lowest block 49 dB).

**The desktop behind `DISPLAY`:** `system-ui` text uses the font of headless Chromium, and the desktop's dark mode and "reduce motion" settings do not reach the page.

**Boards without Resizable BAR, at 4K.** The kernel may place Chromium's capture buffers in system memory, and the video engine then reads 33 MB per frame over PCIe. `bash native/arc/build.sh shim` also builds `native/arc/gbmtile.so`, which asks for them in VRAM only (i915 driver). It is only in the repository, not in the npm package, and it is never loaded by itself: add `LD_PRELOAD=/path/to/native/arc/gbmtile.so` to the render command. At 1080p it made no difference, and on the cartoon little.

**On NVIDIA (first version).** When the render node belongs to an NVIDIA GPU, the same path encodes with NVENC: `bash native/arc/build.sh nvidia` (a C compiler, `libvulkan-dev`, `libdrm-dev`, `libffmpeg-nvenc-dev`) builds `dmabuf.node`, the helper `native/arc/nvidia/nvarcenc` and a small Vulkan layer. `setup` checks it in the same way, `--encoder nvenc` is accepted in place of `vaapi`, and it falls back to the CPU backend in the same cases. Four things differ:

- **The Vulkan layer.** Chromium chains `VkExportMemoryAllocateInfo` to the memory it imports from a dma-buf. NVIDIA's driver then allocates new memory without an error, and every frame is empty. The layer removes that structure from dma-buf imports. It is loaded for the render's own Electron process and helper only (`VK_ADD_LAYER_PATH`, `VK_INSTANCE_LAYERS`), and nothing is installed.
- **Shader arithmetic.** With ANGLE on Vulkan, NVIDIA's compiler fuses multiplications and additions differently in different places of one shader. Noise built on `fract(x * big)` then tears into blocks, plain to see in `bench/pages/webgl.html` (34 dB). The same Vulkan layer marks float arithmetic `NoContraction`, and the picture matches SwiftShader again (46.5 dB per frame, 29.2 dB per block).
- **WebGL power preference.** ANGLE runs on Vulkan, as on Intel. There, NVIDIA's driver gives a canvas with `powerPreference: 'high-performance'` no WebGL context, so the preload asks for `default` instead (one GPU draws everything anyway). ANGLE on EGL had no such limit on a GTX 1650, but on a desktop with an RTX 5090 and an AMD integrated GPU every WebGL canvas stayed empty. WebGL inside a worker (`OffscreenCanvas`) that asks for `high-performance` is not covered.
- **Two GPUs.** Without `SEEK2MP4_VAAPI_DEVICE`, the NVIDIA render node is taken even when it is not the first one.

It needs the driver's `libcuda.so.1`, `libnvidia-encode.so.1` and Vulkan driver, and an X display on the same GPU.

**Not checked:** any other GPU (Intel integrated, AMD, other Arc cards), boards with Resizable BAR, the xe kernel driver, and two-GPU machines other than NVIDIA + AMD integrated on a Wayland desktop through XWayland (checked with an RTX 5090, driver 620.85): the X server's render node, Chromium's Vulkan device and `SEEK2MP4_VAAPI_DEVICE` must be the same GPU.

## What is different on the CPU backend

| | GPU backend | CPU backend | Why |
| --- | --- | --- | --- |
| `--subframes N` motion blur | D3D11 compute | WASM SIMD (JS fallback) | Same rounding and dither: equal inputs give equal bytes |
| `--nvof`, `--atlas` | yes | rejected with a clear error | Both need D3D11 / NVIDIA Optical Flow |
| Live fMP4 streaming (`-o -`, `renderStream()`) | NVIDIA only | no: render to a file | Streaming is built on Direct NVENC (same limit as Windows with an Intel or AMD GPU) |
| x264 settings for `--preset fast / balanced / quality` | superfast / veryfast / medium | superfast + mbtree + 10-frame lookahead + `subme=0` / superfast + mbtree + 10-frame lookahead / medium | x264 is the largest single stage on CPU. Against `veryfast` on the same source frames of 8 clips, the default uses 13-40% less CPU per frame, with files 28% smaller to 7% larger and PSNR within -0.20 to +0.29 dB. Pass `--preset quality` for the GPU-path quality |
| Default segment length | 2 s | `duration / 12`, kept within 1–2 s without blur and within max(0.25, 1/N)–2 s with `--subframes N` (N > 1). A 2 s clip is 2 segments at `--subframes 1` and 8 at `--subframes 4`; 24 s or longer always gets 2 s segments | Each segment starts with a keyframe, so a fixed length keeps output byte-identical for any worker count. `--segment-seconds auto` splits by worker count instead: 6–9% faster, but the bytes then depend on the core count |
| Default workers | cores, VRAM and NVENC engines | `cores - 1` with libx264 (or software ProRes/VP9) and no blur; `cores` with blur or with a hardware encoder (`h264_nvenc`, QSV, VA-API, VideoToolbox, AMF); at most 8 | Only CPU software encoders need a core of their own. On 2 cores with a near-free encoder, 2 workers beat 1 by ~1.3x |
| WebGL | hardware | SwiftShader (software); the GPU on Linux with an NVIDIA driver (Mesa opt-in), or Metal on macOS | Heavy WebGL/Three.js pages are much slower on SwiftShader |
| `<video>` colour | exact BT.709 | blue-difference chroma ~4.6% weaker | Chromium's software YUV→RGB conversion; Playwright on the same machine shows the same shift. Frame timing is unaffected |

## Determinism

Output with `libx264` is byte-identical across runs and across worker counts on the same machine, as on the GPU path (opt-in hardware encoders such as `--encoder vaapi` and `--encoder vt` can vary across drivers or runs; keep `--encoder auto` or `--encoder x264` if you need strict byte-level determinism, and `--encoder x264` where zero-copy is on). Across different CPUs, Chromium's software rasterizer can pick different SIMD code paths, so anti-aliased edges may differ by a grey level between machines.

## Environment variables

| Variable | Effect |
| --- | --- |
| `SEEK2MP4_BACKEND=cpu` | Use the CPU backend on Windows too (for comparisons, or a GPU driver that will not start). Other values (`native`, `webgl`) choose the accumulator of the GPU backend and are ignored elsewhere |
| `SEEK2MP4_CPU_WASM=0` | Use the JavaScript kernels instead of WASM SIMD (about 3x slower YUV conversion; same bytes) |
| `SEEK2MP4_SHM_CAPTURE=0` | Linux x64: capture through Electron's `paint` events instead of [shared memory](#shared-memory-capture-linux-x64) (same bytes, slower) |
| `SEEK2MP4_MAC_GPU=0` | macOS: composite on the CPU instead of Metal ([GPU capture](#macos-on-apple-silicon-gpu-capture)) |
| `SEEK2MP4_MAC_PIPE=0` | macOS: feed ffmpeg through Node's stdin stream instead of a pipe |
| `SEEK2MP4_CPU_WEBGL=nvidia\|mesa\|gpu\|swiftshader` | Linux with an NVIDIA or Mesa driver: run WebGL on the GPU for every page, or never ([GPU WebGL on Linux](#gpu-webgl-on-linux-nvidia-and-intelamd-mesa)) |
| `SEEK2MP4_VAAPI_DEVICE=<path>` | Linux VA-API render node override (default: `/dev/dri/renderD128`) |
| `SEEK2MP4_ARC=0\|1` | Linux x64: never use [zero-copy on Intel Arc](#linux-zero-copy-on-intel-arc), or use it without the check by `setup`. Default: when `setup` verified it |

## How it works

```text
window.seek(t) / virtual time
  → Chromium software compositor paints W x (H+1) into a CPU bitmap (offscreen: true)
      the extra row carries the 8-pixel frame-id marker, as on the GPU path
  → Linux x64: read from Chromium's shared memory in 64-row strips (next section)
    elsewhere: Electron 'paint' event → image.toBitmap() (BGRA)
  → marker check: stale frames dropped, out-of-order frames rewound
  → subframes: Uint16 RGB sums (WASM i16x8 adds)
  → pack: rounding divide, PCG3D dither, BT.709 TV-range YUV420p in Q16 fixed point (WASM SIMD)
  → the same YUV ring and ffmpeg pipe as the GPU path's ffmpeg route
  → Linux: encoded segments come back in memory and go straight into the output file (below)
    macOS: ffmpeg writes segment files and joins them
```

The CPU accumulator (`electron/cpu-acc.cjs`) implements the native addon's interface, so the rest of the pipeline (segments, workers, streaming, audio, the daemon) is shared. The WASM module is built from `native/cpu-pack/pack.c` with `npm run build:cpu-wasm` (needs clang with the wasm32 target); at load time it is checked byte-for-byte against the JavaScript kernels and is not used if they differ.

## The video is written once (Linux)

Joining segment files with ffmpeg writes the video to disk four times: every segment and the output are each written, then rewritten by `+faststart` to move the index to the front. On Linux seek2mp4 writes it once, as Direct NVENC does on Windows:

- ffmpeg writes each segment to a pipe as fragmented MP4 (`electron/frag-mp4.cjs` reads it). Unlike raw H.264, the fragments say when each frame is shown, which libx264's B-frames need.
- The worker hands the finished segment to the parent process over loopback, and `src/stream-mux.ts` appends it to the output file, after a reserved header that is filled in at the end. Audio is stored between the segments.
- Segments are written in order, so the bytes do not depend on the worker count. One that finishes early waits in memory; past `SEEK2MP4_MUX_RAM_MB` (512) it waits in a temporary file and is written twice.

The encoded frames and their times are the same as with segment files; only the container differs. While the render runs, the video goes to a hidden temporary file next to the output (`.<name>.<pid>-<random>.part`), which is renamed to the output name when the render finishes. In the same folder the rename moves no data, so the video is still written once, and a render that fails leaves an existing file of that name untouched. A symbolic link is followed, so the file it points to is replaced; the previous file's permissions are kept. A temporary file can be left behind only if the process is killed. What reaches the disk depends on how long the render takes. Linux keeps new file data in memory for about 30 s first, so the segment files of a short render are deleted before they are ever stored: there, only the joining time is saved (`dom-motion` 6 s: 120 ms to 2 ms, whole render 3.22 s to 3.02 s, median of 5). In a 94 s render of a 2.4 GB file (70 s of moving noise, 1080x1920@60) the disk received 7.27 GB before and 2.43 GB now; the render time was the same.

`SEEK2MP4_MUX=ffmpeg` goes back to segment files. So do segments too long for one buffer (about 8 s of 4K at 60 fps), which only happens with a long `--segment-seconds`.

## Shared-memory capture (Linux x64)

Chromium's software compositor (viz, in the GPU process) draws straight into a shared memory region that Electron maps in its main process. Electron's `paint` event then makes two fresh copies of every frame:

```text
viz shared memory (pixels already there, no copy needed)
  → OffScreenRenderWidgetHostView copies into a newly allocated SkBitmap (backing store)   copy 1, ~2,000 page faults
  → 'paint' event → NativeImage → toBitmap() copies into a newly allocated Buffer       copy 2, ~2,000 page faults
  → seek2mp4 copies into WASM memory and packs YUV
```

Both buffers are 8 MB at 1080x1920, above PartitionAlloc's direct-map threshold, so every frame maps fresh pages and the kernel zero-fills them on first touch: a copy into a fresh buffer takes 2.9 ms on the 4-core VM, into a warm one 0.95 ms.

On Linux x64 seek2mp4 skips all of that. During a segment it stops Electron's painting (`webContents.stopPainting()`: viz keeps drawing, Electron stops copying) and reads the finished frame from the region itself, 64 rows at a time into a small buffer that stays in the CPU's L2 cache, where it is packed or added to the subframe sum at once.

- **Finding the region.** By its exact size in `/proc/self/maps`, read through `/proc/self/mem` of its own process: no privileges, no native addon, nothing that depends on Electron's object layout. The region is used only after its bytes matched a real `paint` bitmap; otherwise capture stays on `paint`.
- **Knowing that a frame is finished.** viz draws back to front on one thread, and the frame marker is the topmost layer of the page, so it is written last. x86-64 keeps the order of stores (Arm does not promise it, hence x64 only). Halfway through a frame the marker's pixels show the page background, so the marker is the frame id plus its inverse, and only the frame being waited for is accepted.
- **Keeping the next frame out.** The page works out frame N + 1 while frame N is drawn and read, then waits: no main frame of the page finishes before N has been read. seek2mp4 already runs Chromium so that every draw waits for a main frame (`--run-all-compositor-stages-before-draw`, `--disable-threaded-animation`), so a CSS animation that `seek` does not control cannot redraw the picture in the middle of a read either. If Chromium does not draw for 3 s, or the region disappears (its GPU process restarted), capture goes back to `paint` and the render continues.
- **When that is not enough, `paint` takes over by itself**, before the frame in question and without losing one:
  - something may be drawn above the marker: a modal dialog, a popover, fullscreen, a view transition, an element added after it;
  - something draws without the page's main frames: `<video>`, an `OffscreenCanvas` in a worker, an iframe, or an animated image (GIF, and animated WebP, APNG or AVIF, told apart by the first bytes of the file). Animated images keep the worker on `paint` for the rest of the render.

The output is byte-identical to capture through `paint`; pages that go back to `paint` render at the speed of 0.2.9's capture. `--stats` prints `Capture: shared memory for N of N segments`; `SEEK2MP4_SHM_CAPTURE=0` turns it off. On its own it makes `dom-motion` 1.2x faster without blur (6 s: 4.84 s to 4.06 s) and 1.4x faster with 8 subframes (2 s: 7.90 s to 5.69 s); the rest of the gain over 0.2.9 comes from the x264 settings and the segment length.

macOS keeps the `paint` path. A patched Electron would remove the copies there too (reuse the backing bitmap between frames, or a software paint mode with the same `release()` contract as `useSharedTexture`), but that means building Chromium for every release, so it only makes sense as a pull request to Electron.
