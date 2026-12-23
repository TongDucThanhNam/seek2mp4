# Benchmarks

[← Docs index](README.md) · How these numbers were reached: [performance research](PERFORMANCE-RESEARCH.md) (Vietnamese)

- [Benchmark your machine](#benchmark-your-machine)
- [Current numbers (RTX 3060 Laptop)](#current-numbers-rtx-3060-laptop)
- [Current numbers (RTX 5060 desktop)](#current-numbers-rtx-5060-desktop)
- [Current numbers: Windows with an Intel iGPU (no NVIDIA)](#current-numbers-windows-with-an-intel-igpu-no-nvidia)
- [Current numbers: Linux and Colab (CPU backend)](#current-numbers-linux-and-colab-cpu-backend)
- [Current numbers: macOS cloud VM](#current-numbers-macos-cloud-vm)
- [History by version](#history-by-version)
- [Reference GPU (RTX 5060, older version)](#reference-gpu-rtx-5060-older-version)
- [Tuning workers for long renders](#tuning-workers-for-long-renders)
- [Compared with Playwright screenshots + ffmpeg](#compared-with-playwright-screenshots--ffmpeg)
- [Measuring fairly](#measuring-fairly)

## Benchmark your machine

```powershell
seek2mp4 bench
```

It renders `examples/motion-reel/index.html`: 15 s of 1920x1080 at 60 fps (900 frames), drawn by the page itself. A hand-written canvas 2D renderer computes every frame from `t`: kinetic type with embedded fonts, 9,000 particles, a 320-face 3D mesh, isometric grids, charts and a HUD. So the default benchmark measures HTML rendering, which is what most pages cost.

Pass render options to try other settings:

```powershell
seek2mp4 bench --warm 3
seek2mp4 bench --workers 4 --subframes 4 -o motion-reel-out.mp4
seek2mp4 bench --preset fast --warm 3 --segment-seconds auto
```

`--warm N` keeps one renderer alive and renders N times, which shows the speed without Electron startup. From a clone, `npm run bench -- <options>` does the same.

## Current numbers (RTX 3060 Laptop)

Ryzen 5 5600H (6 cores), 1920x1080 at 60 fps, 15 s (900 frames), default settings: `balanced` (P2 + AQ), QP 11, 2 s segments. The default worker count on this machine is 4.

| Page (`seek2mp4 bench --page <name>`) | Warm, `w=2` | Warm, `w=4` | Cold, `w=4` | Limited by | Same bytes for any worker count? |
| --- | --- | --- | --- | --- | --- |
| `canvas-reel` (default) | 5.96 s | **4.3–5.0 s** | 6.2–6.5 s | CPU: Skia draws the paths on `CrGpuMain` | Yes (1 render in 21 differed) |
| `motion-dom` (748 DOM/SVG nodes) | 4.01 s | **2.5–2.8 s** | 4.2 s | Chromium raster | No, invisibly ([determinism](pages.md#determinism)) |
| `effects` (blur, backdrop, masks, blending) | not measured | **3.5 s** | 4.6 s | Chromium raster and compositing | No, invisibly |
| `webgl` (WebGL2 FBM, 6,400 triangles) | 1.14 s for a 10 s clip | **1.6 s** | not measured | NVENC and capture sync | Yes |
| `dom-motion` (light DOM) | 0.78 s for a 10 s clip | **1.08 s** | 2.0 s | NVENC | Yes |

Recorded in research rounds [36](research/rounds/r36.md), [37](research/rounds/r37.md), [38](research/rounds/r38.md), [39](research/rounds/r39.md) and [48](research/rounds/r48.md) (December 2026, 0.1.x, commits `a430f31` to `a1a43a0`), in separate sessions with up to about 20% background GPU load. The five pages have not been measured in one session since, nor with 0.2.x. The older table that this one replaces is under [History by version](#history-by-version).

Other modes of the canvas reel, warm, from commit `5c9b24f` (before workers shared one queue; not measured again since):

> **Until 0.1.3, `motion-reel` was a page that only played a pre-rendered `reel.mp4`.** Numbers measured on it are left out here; they measured video decode and encode, not page rendering. The research log keeps them.

| Options | Wall time | Realtime |
| --- | --- | --- |
| `--nvof --warm 3` (`w=2`) | 5.7 s | 2.6x |
| `--graphite --warm 3` (`w=2`, experimental) | 2.2 s | 6.8x |
| `--subframes 8 --workers 4 --warm 2` | 44.3 s | 0.34x |

The canvas reel is limited by Chromium's Skia Ganesh raster on Scene S5 (9,000 additive particles at `t=7.0–9.2 s`, ~45 ms/frame on `CrGpuMain`), not by seek2mp4. Multi-process workers (`shouldUseSharedHost` off by default for `w >= 2`) give each worker its own GPU process so light scenes no longer stall behind S5, cutting warm `w=2` time by ~40% (10.1 s → 5.7–6.1 s) without slowing `<video>` or DOM pages. `--nvof` motion blur adds almost nothing on top. `--graphite` switches Chromium to the Skia Graphite rasterizer, which draws S5 about 2.5x faster; it is opt-in because heavy canvas output is then not byte-repeatable and S5 shows a few stray lines. The original page accumulated 5 to 24 subframes per frame itself; seek2mp4 renders one instant per `seek(t)` and leaves blur to `--subframes` or `--nvof`.

DOM motion page (`examples/dom-motion.html`), rounds 16–18, 2 workers:

| Workload | Mode | Wall time | Realtime |
| --- | --- | --- | --- |
| `dom-motion` 24 s 1080x1920, defaults | Warm renderer | 1.81 s | 13x |
| `dom-motion` 24 s, `--nvof`, defaults | Warm renderer | 2.63 s | 9x |

Output is byte-identical across `--workers 1` to `4`.

## Current numbers (RTX 5060 desktop)

Measured on December 19, 2026 with seek2mp4 0.2.2: NVIDIA GeForce RTX 5060 (driver 617.42, 8 GB, 1 NVENC engine), Intel Core i5-12400F (6 cores, 12 threads), 32 GB RAM, Windows 11 24H2, High performance power plan, Node.js 22.24. Warm median of 3 runs (`--warm 3`) unless a row says otherwise; the default worker count resolves to 4 on this machine. The desktop was not fully idle (a browser and an editor were open; the GPU sat near idle).

### Five-page benchmark corpus (RTX 5060 desktop, 0.2.2)

1920×1080 @ 60 fps, 15 s (900 frames), `balanced` (P2 + AQ, QP 11), `segmentSeconds=2`. `motion-dom`, `effects` and `webgl` are in `bench/pages/` of a clone, not in the npm package; from npm, pass them with `--entry`.

| Page | Ganesh w=1 / w=2 / w=4 | Graphite w=1 / w=2 / w=4 | Same bytes across workers (Ganesh / Graphite)? |
| --- | --- | --- | --- |
| `motion-dom` (748 DOM/SVG nodes) | 4.47 / 2.46 / 1.67 s | 4.13 / 2.40 / 1.64 s | No / No |
| `effects` (1080p blur/backdrop/mask/blend) | 3.75 / 2.49 / 1.76 s | 4.13 / 2.61 / 2.30 s | No / No |
| `webgl` (WebGL2 FBM + 6,400 tris) | 1.76 / 1.46 / 1.41 s | 1.69 / 1.44 / 1.41 s | Yes / Yes |
| `canvas-reel` (`examples/motion-reel`) | 9.77 / 5.36 / 3.58 s | 4.79 / 2.71 / 1.94 s | **Yes** / No |
| `dom-motion` (light DOM reference) | 1.63 / 0.93 / 0.86 s | 1.75 / 0.94 / 0.87 s | Yes / Yes |

- Bytes differ across workers on `motion-dom` and `effects`, as on the RTX 3060 Laptop, where the differences measured 50.8–51.0 dB at worst (invisible). This run did not measure PSNR.
- `canvas-reel` with Ganesh is byte-identical across 1, 2 and 4 workers here; on the RTX 3060 Laptop at commit `5c9b24f` it was not (53.55 dB at worst). The reel has since been changed to paint an opaque background at the start of every frame, which removed one way the previous seek could blend into anti-aliased edges.
- Graphite draws the canvas reel 1.85x faster, is slower on `effects` (2.30 s against 1.76 s at `w=4`) and makes no difference elsewhere.

### Canvas reel modes (RTX 5060 desktop, 0.2.2)

`seek2mp4 bench` page, 15 s 1080p60, warm median of 3 unless noted.

| Mode | Median | Realtime |
| --- | --- | --- |
| Default (4 workers, Ganesh) | **3.58 s** | 4.2x |
| `--graphite` | **1.94 s** | 7.7x |
| `--workers 6` / `--workers 8` | 3.00 s / **2.81 s** | 5.0x / 5.3x |
| `--preset fast`, `--segment-seconds auto`, `--no-composite-transforms` | 3.58–3.66 s | 4.1–4.2x |
| `--preset quality` | 4.44 s | 3.4x |
| `--nvof` | 4.34 s | 3.5x |
| `--subframes 8` | 23.86 s | 0.63x |
| `--subframes 8 --nvof` (2 runs) | 4.49 s | 3.3x |
| `--subframes 8 --atlas` (2 runs) | 28.72 s | 0.52x |
| `--encoder x264` (ffmpeg) | 14.75 s | 1.0x |
| Cold `seek2mp4 bench` (no `--warm`, 3 runs) | 4.70 s | 3.2x |
| `seek2mp4 bench --stream` (cold, 1 run) | 4.69 s, first bytes after 754 ms | 3.2x |

- `--nvof` costs more than no blur on this page (4.34 s against 3.58 s); on the RTX 3060 Laptop the two were level. With `--nvof`, `--subframes 8` still captures one image per frame, so it costs the same as `--nvof` alone.
- `--atlas` is slower than plain `--subframes 8` on this page.
- 6 and 8 workers beat the automatic 4 here. The automatic count stops at 4 per NVENC engine, a cap set on the RTX 3060 Laptop; whether to raise it needs measurements on more machines.
- Direct NVENC writes 118 MB for the reel, x264 37 MB. QSV and AMF could not be measured (no Intel iGPU on the i5-12400F, no AMD GPU).

Other pages with motion blur (1920x1080 @ 60 fps, 15 s, Ganesh):

| Page | No blur (`w=4`) | `--nvof` | `--subframes 8` (`w=4`) |
| --- | --- | --- | --- |
| `dom-motion` | 0.86 s | 0.90 s | 3.44 s |
| `webgl` | 1.41 s | 1.40 s | 5.67 s |
| `motion-dom` | 1.67 s | 1.77 s | 9.83 s (2 runs) |
| `effects` | 1.76 s | not run | 12.41 s (2 runs) |

### QP on this GPU (0.2.2)

`dom-motion` 24 s 1080x1920 @ 60 fps, `--daemon --preset fast`, 4 workers, median of 3; bytes identical across the 3 runs at every QP. Times are the renderer's own; the whole `npx` process adds about 0.7 s.

| QP | 8 | **11** (default) | 12 | 13 | 14 | 18 | 22 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Wall time | 1.39 s | **1.36 s** | 1.36 s | 1.39 s | 1.58 s | 1.78 s | 1.63 s |
| File size | 27.1 MiB | 14.7 MiB | 12.4 MiB | 10.8 MiB | 8.9 MiB | 4.0 MiB | 2.6 MiB |

The QP default chosen on the RTX 3060 Laptop still holds on this Blackwell GPU: encoding is fastest at QP ≤ 13 and slows from QP 14. Files are larger than with 0.1.0 at the same QP (14.7 against 11.4 MiB at QP 11, table in [History](#history-by-version)); this run does not show why.

## Current numbers: Windows with an Intel iGPU (no NVIDIA)

Measured on December 20, 2026 on an Intel Core i3-7100T (2 cores, 4 threads, 2017) with Intel HD Graphics 630 (driver 31.0.101.2135), 12 GB RAM, Windows 11 Pro (build 26200), Balanced power plan, Node.js 24.21, ffmpeg 9.1 (gyan.dev full build). The machine was otherwise idle. Renders ran in the logged-on desktop session; over SSH they cannot reach the GPU ([below](#over-ssh-or-as-a-service)). This is one old, low-end iGPU; newer Intel GPUs and AMD GPUs have not been measured.

Since 0.2.5, seek2mp4 encodes on Intel GPUs through **Direct QuickSync**: the Media Foundation H.264 encoder of the Intel driver takes the NV12 frames straight from VRAM, as Direct NVENC does on NVIDIA, and seek2mp4 writes the MP4 itself. It uses the driver's low-power encoder (VDENC), fixed-function hardware that leaves the 3D engine to Chromium; the main encoder searches motion on the 3D engine Chromium draws with, and was 12-18% slower here (`SEEK2MP4_MF_LOWPOWER=0` selects it). 0.2.3 copied every frame back to the CPU and piped it to `h264_qsv` in ffmpeg, which on this 2-core CPU cost about a third of the CPU time. 0.2.5 also turns GPU rasterization off on Intel GPUs: it was faster there and removed rare stray blocks ([determinism](pages.md#determinism)). Wall times include starting the CLI; seek2mp4 chose 1 worker on this CPU (`--workers 2` was slower in every mode).

Canvas reel (`seek2mp4 bench`, 15 s 1080p60), 3 cold runs each:

| Version and mode | Wall time | Realtime | Output |
| --- | --- | --- | --- |
| **0.2.5, default (Direct QuickSync)** | **26.5 s** (26.2–26.6 s) | 0.57x | 101.1 MB |
| 0.2.3, default (`h264_qsv` through ffmpeg, GPU rasterization) | 34.9 s (34.6–35.4 s) | 0.43x | 37.0 MB |
| 0.2.3, `SEEK2MP4_CHROMIUM_ARGS=--disable-gpu-rasterization` (2 runs) | 31.0 s | 0.48x | 37.0 MB |
| 0.2.3, `--encoder x264` | 78.9 s (78.5–79.4 s) | 0.19x | |

`dom-motion` at 1080x1920 @ 60 fps against [`scripts/baseline-playwright.mjs`](../scripts/baseline-playwright.mjs) (Playwright 1.66.1, Chromium 161, JPEG q90, measured with 0.2.3 on the same day), QuickSync at quality 14 on both sides, median of 3 to 5 runs. Playwright was fastest with 4 browsers here (2: 17.2 s, 6: 15.7 s; with libx264: 15.0 s):

| Clip | Playwright x4 + ffmpeg | seek2mp4 0.2.3 | seek2mp4 0.2.5 | 0.2.5 against Playwright |
| --- | --- | --- | --- | --- |
| 6 s | 13.65 s (13.53–13.69 s) | 8.23 s (8.14–8.85 s) | **3.49 s** (3.47–3.94 s, 5 runs, same bytes 5/5) | **3.91x** |
| 2 s, 8-subframe blur | 35.55 s (34.87–35.79 s) | 12.89 s (12.89–13.63 s) | **7.95 s** (7.89–8.48 s) | **4.47x** |
| 6 s, `--encoder x264` (Playwright with libx264) | 15.0 s | 18.42 s | **9.25 s** (9.01–9.91 s); 0.2.7: 9.89 s | **1.62x**; 0.2.7: 1.52x |
| 6 s, `SEEK2MP4_MF=0` (QuickSync through ffmpeg) | 13.65 s | | 6.73 s (6.72–7.08 s) | 2.03x |

- **Shorter and smaller clips gain too.** 4 s at 1280x720, Direct QuickSync against QuickSync through ffmpeg: Lottie 1.34–1.35 s against 2.03–2.06 s, slides 1.26–1.27 s against 1.96 s, Three.js 1.86–2.12 s against 2.72 s. `dom-motion` 12 s: 6.38–6.90 s against 12.88–13.15 s.
- **File size depends on the page.** Direct QuickSync encodes at constant QP, like Direct NVENC; `h264_qsv` in ffmpeg uses Intel's ICQ rate control, which spends fewer bits on frames that need fewer. On `dom-motion` 12 s the low-power encoder at QP 14 writes 10.5 MB, smaller than ICQ 14's 14.8 MB (the main encoder: 20.5 MB at 50.90 dB PSNR, against ICQ's 50.58 dB; low power is about 0.15 dB below the main encoder). On the canvas reel it writes 101 MB against ICQ's 37 MB (Direct NVENC: 118 MB). The QP does not change the speed here; pass `--qp 18` for smaller files, or `SEEK2MP4_MF=0` to go back to ffmpeg.
- **Presets.** With the main encoder (`SEEK2MP4_MF_LOWPOWER=0`, one 12 s segment), `--preset fast` took 6.34–6.94 s, the default 6.98–7.39 s and `--preset quality` 7.66–7.73 s.
- **What limits it now.** On `dom-motion` 12 s, no GPU engine is full (3D 59%, the encoder 56%); the 2-core CPU is (77% of its 4 threads: Chromium's GPU process and renderer about 80% of a thread each, seek2mp4 63%, the Windows kernel 48%). Most of the kernel time is Windows 11 rebuilding large memory pages after page faults in Chromium; on the canvas reel, Chromium's accelerated canvas 2D causes about 33,000 faults per second and the kernel uses close to a full thread. `--workers 2` stays slower on this CPU.
- **Byte repeatability.** `dom-motion` 6 s gave the same bytes 5/5 and 12 s 2/3; the canvas reel gave three different files in three runs. Tracing the NV12 frames before the encoder showed 1 to 3 of its 900 frames differing between runs, with or without low power, so it comes from capture on this GPU ([determinism](pages.md#determinism)).
- **x264 is faster than in 0.2.3** because the Windows GPU path now runs x264 at preset `veryfast` (`medium` before), as the Playwright baseline does; `--preset quality` keeps `medium`.
- **0.2.7 gives up 8% of x264 speed for repeatable bytes.** libx264's lookahead thread made the same frames encode to different bytes now and then under load; 0.2.7 runs the lookahead in the encoding threads ([research round 59](research/rounds/r59.md)). Interleaved A/B on this machine, 4 runs each: the 0.2.6 arguments took 9.17 s (9.09–9.24 s) and wrote three different files in four runs, 0.2.7 took 9.89 s (9.78–9.95 s) with the same bytes 4/4. Direct QuickSync, the default here, does not use libx264 (3.93 s in the same session).
- **The CPU backend** (`SEEK2MP4_BACKEND=cpu`, 4 workers, 0.2.3) took 10.95 s on 6 s and 18.12 s on the 2 s blur clip.
- **Checked:** all five AI-generated pages of `bench/ai-pages`, sizes from 640x360 to 1920x1080 (correct dimensions and frame counts, no decode errors), `renderStream()` and `-o -` (fMP4), CMAF chunks, the warm renderer and the daemon, `<video>` pages, and the frozen-page check (`STATIC_OUTPUT`). The Windows test suite runs these on Direct QuickSync.

### Over SSH or as a service

Windows runs SSH sessions and services in session 0, which has no desktop. There, Chromium could not create a WebGL2 context on this machine, and `setup` failed with `No usable hardware GPU in Electron: WebGL2 context unavailable`, although the same command in the logged-on desktop session found the GPU. To render on a Windows machine you reach over SSH, start the command in the user's desktop session (for example with a scheduled task set to run only when the user is logged on), or use `SEEK2MP4_BACKEND=cpu`. Not yet checked with an NVIDIA GPU.

## Current numbers: Linux and Colab (CPU backend)

Without Windows and Direct3D 11, seek2mp4 uses the [CPU backend](cpu-backend.md): Chromium composites on the CPU, each frame is copied out of it and encoded by libx264, or by `h264_nvenc` through ffmpeg when an NVIDIA GPU is reachable. Measured in December 2026 on `main` after 0.2.1 (commit `11814c6`), cold runs of `seek2mp4 bench` with default options, installed the way a user would (`npm i` from GitHub, `seek2mp4 setup`):

| Canvas reel (`seek2mp4 bench`, 15 s 1080p60) | Workers | Encoder | Wall time | Realtime | Output | Playwright + ffmpeg, same machine |
| --- | --- | --- | --- | --- | --- | --- |
| Cloud VM, 4 vCPU (Xeon 2.3 GHz), no GPU (`main` after 0.2.9) | 3 | libx264 | **19.4 s** (18.5–20.0 s, 3 runs; 0.2.9 in the same session: 20.4 s) | 0.77x | 37.2 MB | 34.9 s with 6 browsers (33.7–36.4 s, 3 runs): seek2mp4 **1.80x** faster |
| Antigravity VM, 4 vCPU (Xeon 2.0 GHz), no GPU (0.2.2, `b2db578`) | 3 | libx264 | **35.6 s** (35.4–40.7 s, 3 runs) | 0.42x | 35.2 MB | 62.7 s with 6 browsers (61.6–63.3 s, 3 runs): seek2mp4 **1.76x** faster |
| Google Colab, CPU runtime (2 vCPU = 1 core) | 1 | libx264 | **127 s** (124–132 s, 3 runs) | 0.12x | 35.2 MB | not run on the reel (on `dom-motion`: 1.7x, below) |
| Google Colab, T4 runtime (2 vCPU = 1 core) | 2 | `h264_nvenc` (ffmpeg) | **84 s** (82.7–86.2 s, 3 runs) | 0.18x | 117.8 MB | not run on the reel (on `dom-motion`: 2.2x, below) |
| For scale: RTX 3060 Laptop, Windows GPU path | 4 | Direct NVENC | 6.2–6.5 s | 2.3–2.4x | | |

The Playwright baseline is [`scripts/baseline-playwright.mjs`](../scripts/baseline-playwright.mjs) (`window.seek(t)`, two animation frames, JPEG q90 screenshot, libx264 `veryfast` QP 14 per browser, then concat). It spends 55 ms per frame in `seek` and 88 ms in `page.screenshot()` on the VM, and writes a 104 MB file. The gain on the reel (1.8x) is smaller than on `dom-motion` (2.2x) because the reel's own drawing, which both pipelines pay, is a larger share of each frame.

- **The reel is the hard case for a CPU.** It draws 9,000 particles, a 3D mesh and type on canvas 2D every frame, and Chromium rasterizes all of it in software: `seek2mp4 bench` reports 24 ms of page drawing per frame on the VM and 90 ms on Colab's single core, before any copy or encode. Pages with less to draw per frame are much closer to realtime: `dom-motion` (1080x1920@60) renders 6 s in 3.7 s on the VM.
- **Colab is one physical core** with two hyperthreads, whatever the runtime. The T4 removes libx264 from that core (127 s to 84 s) but cannot take the page drawing or the frame copies: capture stays on the CPU on Linux. A second worker on the T4 is within run-to-run noise of one (1 worker: 82.9–87.3 s, 8 runs).
- **NVENC files are larger** at the default constant QP 11 (118 MB against 35 MB for libx264 CRF 16 on this reel). Pass `--qp` for smaller files.
- Until this round `seek2mp4 bench` picked its worker count with the Windows GPU formula, so on Linux it ran fewer workers than `render` would (2 instead of 3 on the VM, ~5% slower; 1 instead of 2 on the T4). It now leaves the choice to `render()`.

Against Playwright screenshots into ffmpeg on the same machines, see [On a machine without a GPU](#on-a-machine-without-a-gpu-portable-cpu-backend) below and [Colab: what to expect](cpu-backend.md#colab-what-to-expect).

## History by version

QP on the RTX 5060 desktop with 0.1.0 (same method as the 0.2.2 table above):

| QP | 8 | **11** (default) | 12 | 13 | 14 | 18 | 22 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Wall time | 1.46 s | **1.42 s** | 1.47 s | 1.48 s | 1.67 s | 1.94 s | 1.81 s |
| File size | 23.4 MiB | 11.4 MiB | 9.4 MiB | 8.1 MiB | 6.5 MiB | 2.4 MiB | 1.6 MiB |

Five pages on the RTX 3060 Laptop at commit `5c9b24f` (0.1.7, round 24), 15 s, warm median of 3 runs, before the shared queue (round 28) and cached layers for moving elements (rounds 28–30). It is still the only comparison of Ganesh and Graphite at 1, 2 and 4 workers on this machine:

| Page | Ganesh w=1 / w=2 / w=4 | Graphite w=1 / w=2 / w=4 | Primary bottleneck | Byte-identical (`w=1 == w=2`)? |
| --- | --- | --- | --- | --- |
| `motion-dom` (748 DOM/SVG nodes) | 29.16 / 22.33 / 15.57 s | 33.96 / 24.09 / 17.07 s (−8 to −16%) | Chromium `CrGpuMain` OOP-Raster | No (min 50.95 dB, invisible) |
| `effects` (1080p blur/backdrop/mask/blend) | 13.63 / 8.57 / 5.23 s | 10.81 / 7.33 / 4.74 s (+9 to +21%) | OOP-Raster + Viz 29 RenderPass | No (min 50.83 dB, invisible) |
| `webgl` (WebGL2 FBM + 6,400 tris) | 2.16 / 1.68 / 1.64 s | 1.78 / 1.60 / 1.61 s (+18% at w=1) | NVENC + OSR sync | **Yes (100% SHA-256)** |
| `canvas-reel` (`examples/motion-reel`) | 10.67 / 6.29 / 5.96 s | 3.92 / 2.34 / 2.12 s (2.7–2.8x, stray lines at S5) | `CrGpuMain` `internalDrawPath` + S5 straggler | No (min 53.55 dB, invisible) |
| `dom-motion` (light DOM reference) | 1.47 / 1.12 / 1.08 s | 1.44 / 1.15 / 1.09 s (flat) | NVENC | **Yes (100% SHA-256)** |

These rows were measured on the same RTX 3060 Laptop under Core v3 to v4.2, at the old defaults (balanced = P4, QP 14). Each round's before/after is in the [performance research](PERFORMANCE-RESEARCH.md).

| Workload | Mode | Wall time | FPS | Realtime | Mux / TTFB |
| --- | --- | --- | --- | --- | --- |
| `dom-motion` 2 s (1080x1920@60, 120f) | Cold, `w=1`, `sub=8` | 2.28 s | 53 | 0.9x | 5 ms |
| `dom-motion` 2 s | Warm, `w=1`, `sub=8 --preset fast` | 1.42–1.45 s | 83–85 | 1.4x | 1 ms |
| `dom-motion` 8 s (480f) | Cold, `w=4`, `sub=8` | 4.29 s | 112 | 1.9x | 4 ms |
| `dom-motion` 6 s (360f) | Warm, `w=2`, `--nvof --segment-seconds 3 --preset fast` (v4.1; v4: 0.64 s) | 0.53–0.54 s | 667–679 | 11.2x | 2 ms |
| `dom-motion` 8 s | Warm, `w=2`, `--nvof --preset fast` (v4.1; v4: 0.87 s) | 0.72 s | 667 | 11.1x | 2 ms |
| `dom-motion` 8 s | Warm, `w=2`, `--nvof --atlas --preset fast` (v4.1; v4: 0.96 s) | 0.78 s | 615 | 10.3x | 2 ms |
| `dom-motion` 8 s | Warm, `w=2`, `sub=1 --atlas --preset fast` | 0.74 s | 646 | 10.8x | 2 ms |

## Reference GPU (RTX 5060, older version)

These numbers were measured on an early version, before Direct NVENC, NVDEC and the warm renderer existed. They show the ffmpeg-based path.

Machine: Windows 11, NVIDIA GeForce RTX 5060 (driver 617.42), Intel Core i5-12400F (12 threads), 32 GB RAM, Node.js 22.24, ffmpeg 9.1. The page is `examples/dom-motion.html`, encoded with `h264_nvenc` at QP 14. Wall times include Electron startup. Each row is 6 s of video, best of 2 runs, with 3 segments (so 3 workers unless noted).

| Output | Subframes | Workers | Wall time | Frames/s | Realtime |
| --- | --- | --- | --- | --- | --- |
| 1080x1920 @ 60 fps | 1 | 3 | 2.57 s | 140 | 2.33x |
| 1080x1920 @ 60 fps | 8 | 3 | 9.04 s | 40 | 0.66x |
| 1080x1920 @ 60 fps | 8 | 1 | 22.97 s | 16 | 0.26x |
| 1920x1080 @ 30 fps | 1 | 3 | 1.92 s | 94 | 3.12x |
| 1920x1080 @ 30 fps | 8 | 3 | 5.20 s | 35 | 1.15x |

`libx264` instead of `h264_nvenc` took 9.60 s instead of 9.04 s for the 1080x1920, 8-subframe row (about 6% slower).

## Tuning workers for long renders

On a strong GPU, more workers and shorter segments go faster until the GPU saturates. `dom-motion`, 24 s of 1080x1920 @ 60 fps with 8 subframes and `--segment-seconds 1`, RTX 5060 desktop, seek2mp4 0.2.2, warm, 2 runs each:

| `--workers` | 4 | 6 | 8 | 10 |
| --- | --- | --- | --- | --- |
| Wall time | 5.17 s | **4.88 s** | 4.99 s | 5.36 s |

An early version took 27.0 s at 4 workers and 18.0 s at its best (8 workers), and stalled at 12.

- Past the GPU's limit, renders slow down or stall: 12 workers on the RTX 3060 Laptop took 72–129 s. Raise `--workers` step by step.
- Output bytes do not depend on `--workers`, but they do depend on `--segment-seconds`.
- `--segment-seconds auto` gives every worker one segment, which skips per-segment resets. Its output depends on the worker count.

## Compared with Playwright screenshots + ffmpeg

The usual alternative drives headless Chromium with Playwright: for each frame it calls `window.seek(t)`, waits two animation frames, takes `page.screenshot()` and pipes it into ffmpeg. [`scripts/baseline-playwright.mjs`](../scripts/baseline-playwright.mjs) does exactly that, tuned to use the whole machine:
- 6 headless browsers run in parallel, each rendering a contiguous share of the frames into its own ffmpeg (`h264_nvenc`, constant QP);
- motion blur takes 8 screenshots per frame, at the same subframe times seek2mp4 uses, averaged with ffmpeg `tmix`;
- the wall time includes browser launches and the final concat, as seek2mp4's cold time includes Electron startup.

RTX 5060 desktop, Playwright 1.66 (Chromium 161), `examples/dom-motion.html` at 1080x1920 @ 60 fps, 6 s (360 frames), QP 14 on both sides, median of 3 runs. seek2mp4 times are the renderer's own report, which includes Electron start-up; launching it through `npx` adds about 0.65 s.

| Pipeline | No motion blur | 8-subframe motion blur |
| --- | --- | --- |
| Playwright x6, JPEG q90 | 4.52 s | 27.77 s |
| Playwright x6, PNG | 14.06 s | not run |
| **seek2mp4 `main` (`68ee119`), cold** (default workers) | **0.90 s** (5.0x faster than JPEG, 16x than PNG) | **1.92 s** with `--subframes 8`, 3 workers (14.5x faster) |
| **seek2mp4 `main` (`68ee119`), cold, `--nvof`** | — | **0.90 s** (31x faster) |
| seek2mp4 0.2.2, cold (default workers) | 0.87 s (5.2x) | 3.04 s with `--subframes 8`, 2 workers (9.1x); `--nvof` 0.91 s (31x) |
| seek2mp4 0.1.1, cold (Playwright 1.66 with Chromium 160 then: 4.50 s, 13.75 s, 27.56 s) | 1.07 s (4.2x) | 2.25 s (12.2x); `--nvof` 1.18 s (23x) |
| seek2mp4 0.1.1, warm renderer (2 workers, QP 11) | 0.43 s | 0.44 s with `--nvof` |

- **Why 8-subframe blur got slower in 0.2.2, and the fix:** since 0.2.0 a one-shot render of a clip up to 8 s long starts at most 2 workers, because each extra worker costs 150–200 ms of driver start-up ([round 38](research/rounds/r38.md), measured without blur). The cap did not count subframes, so this 6 s clip with 8 captures per frame ran on 2 workers instead of 3. The cap now counts capture work (duration × subframes; `--nvof` counts 1). Re-measured on this machine with `main` at `68ee119`, installed from GitHub (3 runs each): `--subframes 8` starts 3 workers and takes 1.96, 1.92 and 1.92 s, faster than 0.1.1 (2.25 s); without blur and with `--nvof` it still starts 2 workers and takes 0.88–0.91 s, with the same bytes as 0.2.2.
- **8-subframe blur and worker counts:** three 0.2.2 runs (2 workers, 3 segments) gave three different files (2,616,737 to 2,619,588 bytes). With `main` at `68ee119`, 3 runs each: 1 worker and 3 workers both gave `befb0182cf30…` every time, while 2 workers gave `8ec3731c6d51…` twice and `90c6627e660a…` once. The 2-worker files differ only in the tail of the last segment (frames 318 or 319 to 359; 59.4 dB on average, 48.7 dB on the worst frame between two runs, 46.1 dB against the 3-worker file): the frames that the idle worker renders for the slow one (`SEEK2MP4_COOP_STEAL`). Without blur and with `--nvof` the bytes are the same on every run. See [determinism](pages.md#determinism).

- **Where Playwright's time goes:** `page.screenshot()` costs 44 ms per capture as JPEG and 205 ms as PNG, against 10.6 ms for the seek and two animation frames. seek2mp4 never copies a frame off the GPU.
- **Same picture:** without blur, the Playwright JPEG output matches seek2mp4 at 43.1 dB PSNR, and with blur at 43.9 dB (46.0 and 46.2 dB with 0.1.1 and Chromium 160; the two sides now rasterize with different Chromium versions). `--nvof` matches seek2mp4's own 8-subframe blur at 49.2 dB (48.3 dB with 0.1.1).
- **The baseline is stable:** the same Playwright runs on this machine on December 14 took 4.42 s (JPEG), 13.89 s (PNG) and 27.87 s (blur), within 2% of these. In that older measurement seek2mp4 itself took 3.18 s and 6.18 s.
- The 0.1.1 warm row with 8-subframe blur is missing on purpose: `seek2mp4 bench` then used 2 workers by default while `render` used 4 on this 12-thread CPU, and real blur scales with workers, so warm `bench --subframes 8` (2.88 s) was slower than the cold render. Since 0.2.2 `bench` picks the worker count the way `render` does.
- A simple sequential Playwright script (one browser) is several times slower again: on an RTX 3060 Laptop, 79 s with PNG for the same 6 s clip.

### On a machine without a GPU (portable CPU backend)

On Linux and other cloud machines without the Mac Metal path, seek2mp4 uses the [CPU backend](cpu-backend.md#speed). 1080x1920@60 `dom-motion`, the same Playwright script, libx264 for both (on the T4, `h264_nvenc` for both), wall time including start-up:

| Machine | Clip | Playwright + ffmpeg | seek2mp4 | Speed-up |
| --- | --- | --- | --- | --- |
| Cloud VM, 4 vCPU, no GPU (`main` after 0.2.9) | 6 s | 8.01 s (6 browsers) | 3.72 s (0.2.9: 5.19 s) | 2.15x |
| | 12 s | 15.69 s | 6.95 s (0.2.9: 9.66 s) | 2.26x |
| | 2 s, 8-subframe blur | 17.38 s | 5.06 s (0.2.9: 7.36 s) | 3.43x |
| Antigravity VM, 4 vCPU (Xeon 2.0 GHz), no GPU | 6 s | 13.9–16.6 s (6 browsers; 4 browsers: 14.7–15.1 s) | 9.1–10.3 s | 1.46x |
| | 12 s | 26.8–27.6 s | 15.3–16.5 s (`bench`) | 1.72x |
| | 2 s, 8-subframe blur | 31.7–32.8 s | 13.1–14.2 s | 2.40x |
| Colab CPU runtime | 6 s | 45–49 s (4 browsers) | 24–31 s | 1.7x |
| | 2 s, 8-subframe blur | 100 s | 35–38 s | 2.7x |
| Colab T4 runtime | 6 s | 34–36 s | 15–17 s | 2.2x |
| | `webgl.html` 4 s | 269 s | 18–19 s | 14x |

On the T4 the WebGL page runs on the GPU in seek2mp4, while Playwright's headless Chromium falls back to SwiftShader. Details and the per-frame cost breakdown are in [CPU backend: speed](cpu-backend.md#speed).

## Current numbers: macOS cloud VM

Measured on 22 December 2026 on one cloud VM, not a physical Mac: Apple M5 Pro (Virtual), macOS 26.6.2, 6 CPUs. Default `auto` path: Metal capture, CPU YUV, libx264. Wall time of the render line, one run unless noted. Failed options are listed in [cpu-backend: macOS](cpu-backend.md#macos) and [research round 62](PERFORMANCE-RESEARCH.md).

| Clip | seek2mp4 | Playwright on the same VM |
| --- | --- | --- |
| `dom-motion` 6 s, 1080x1920 at 60 fps, 2 workers | 1.84 s | 48.55 s, one browser, PNG; 6.84 s, four browsers, JPEG |
| `dom-motion` 3 s, 540x960 at 30 fps, 2 workers | 0.84 s | |

`--encoder vt` wrote no file on this VM (OSStatus -12903). A 100x target against the one-browser PNG baseline would be 0.49 s for the 6 s clip; 1.84 s is about 26x, not 100x.

## Compared with Remotion and HyperFrames' own renderers

The same project rendered by each framework's CLI and by seek2mp4, stock pages, no shims. RTX 5060 desktop, i5-12400F, seek2mp4 0.1.3 (December 2026). Wall times are measured around `npx` on both sides, so both include process startup; renderers' browsers were already downloaded.

| Project | Framework's renderer | seek2mp4, cold | Same frames? |
| --- | --- | --- | --- |
| Remotion 4.0.550 `HelloWorld`, 1920x1080 @ 30 fps, 5 s | `npx remotion render --crf 10`: 5.83 s | `--composition HelloWorld --qp 8`: **2.34 s** (2.5x faster; 1.08 s render) | 0 of 150 frames misaligned; 33.2 dB in RGB |
| HyperFrames 0.10.46 scaffold + tweens + a 4–8 s clip, 1920x1080 @ 30 fps, 10 s | `hyperframes render`: 12.35 s | `--qp 8`: **2.27 s** (5.4x faster; 1.18 s render) | clip boundaries on the same frames; 32.5 dB |

- The PSNR is limited by text rasterisation, not timing: each framework renders in its own headless Chrome, whose fonts and hinting differ from Electron's by about 1 px. Remotion also writes full-range YUV, so compare in RGB ([pages](pages.md#remotion)).
- About half of seek2mp4's wall time here is npx, Node and Electron startup; a warm renderer or `--daemon` removes it.

## AI-written pages without `window.seek()` (virtual time)

Ordinary animation pages that never define `window.seek(t)` — using `requestAnimationFrame`, `setTimeout`/`setInterval`, CSS class toggles, or common animation libraries — render automatically via virtual time (`--seek auto` or `--seek virtual-time`). Run the full corpus yourself with `node bench/ai-pages/setup.mjs && node scripts/ai-corpus.mjs`.

RTX 3060 Laptop, Ryzen 5 5600H, 1920x1080 @ 60 fps, 6 s (360 frames), `--subframes 1`, cold renders (December 2026). Every animated page flips a 120x120 indicator from red to green at `t = 1000 ms` (frame 60; frame 61 on `c-threejs` and `g-canvas-particles` due to IEEE-754 float accumulation `60 * (1/60) < 1.0`, matching real browsers):

| Page | Library / Driver | 1000 ms Event Frame | w=1 Repeat | w=1 vs w=2 | Cold Wall w=1 | Cold Wall w=2 |
| --- | --- | --- | --- | --- | --- | --- |
| `a-gsap` | GSAP 3.15.1 | 60 | SHA-256 exact | SHA-256 exact | 2.52 s | 2.18 s |
| `b-react-framer` | React 19.3.1 + Framer Motion 15.0.3 | 60 | SHA-256 exact | SHA-256 exact | 2.55 s | 2.21 s |
| `c-threejs` | Three.js 0.187.0 (`Clock`) | 61 | SHA-256 exact | SHA-256 exact | 2.52 s | 2.28 s |
| `d-lottie` | Lottie-web 5.13.0 (SVG) | 60 | 70.7 dB\* | 76.6 dB\* | 2.46 s | 2.15 s |
| `e-pixi` | PixiJS 8.23.0 (`Ticker`) | 60 | 89.4 dB | 89.2 dB | 2.65 s | 2.43 s |
| `f-anime` | Anime.js 5.0.1 | 60 | SHA-256 exact | SHA-256 exact | 2.49 s | 2.34 s |
| `g-canvas-particles` | Plain Canvas 2D rAF (300 particles) | 61 | SHA-256 exact | SHA-256 exact | 2.40 s | 2.28 s |
| `h-css-toggle` | JS `setTimeout` + CSS `@keyframes` | 60 | SHA-256 exact | SHA-256 exact | 2.56 s | 2.19 s |
| `i-slides-timers` | `setTimeout` / `setInterval` slides | 60 | SHA-256 exact | SHA-256 exact | 2.48 s | 2.20 s |

\* `d-lottie` is SHA-256 exact across `w=1` and `w=2` when Chromium GPU OOP-Raster is disabled (`--disable-gpu-rasterization`); the ~71–77 dB difference is GPU SVG path anti-aliasing only.

- **Fail-loud and edge cases:** `j-js-error` (uncaught startup exception) fails in ~0.7 s with the exact JS error message and source line; `k-static` fails loudly with detected signals and passes with `--allow-static`; `l-slow-start` (animation begins at `t = 2 s`) renders cleanly with no false positive.
- **Fast-forward overhead at `t0 = 8 s` (480 skipped frames, 1080p60):** 69.9 ms on `g-canvas-particles` (145k Canvas 2D calls, 99.3 ms without draw-skip), 103.5 ms on `c-threejs` (49k WebGL calls, 110.3 ms without draw-skip), and 109.4 ms on `e-pixi` (960 WebGL calls, 97.3 ms without draw-skip) — about 9–14 ms per second of skipped video.

## Measuring fairly

- Compare warm runs, or leave the same pause before every run. After more than about 1.5 s idle, the GPU clocks down and the next render pays 0.2–0.5 s ([round 17](research/rounds/r17.md)).
- Check that nothing else uses the GPU: `nvidia-smi pmon -c 1`.
- Laptops should be on AC power with Windows power mode set to Best performance.
- The canonical command list with reference numbers is in the [research checklists](research/checklists.md); reference numbers per machine are in [machines](research/machines.md) (both Vietnamese).
