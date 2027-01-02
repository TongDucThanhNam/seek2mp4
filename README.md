<div align="center">

# seek2mp4

### HTML animation to MP4, faster than a screenshot loop, with real motion blur

**Give it a page, get back an H.264 video. On an NVIDIA GPU the frame never leaves the GPU: 5x faster than Playwright screenshots, 14.5x when both render 8-subframe motion blur, 31x with optical-flow blur. Without a GPU it still beats the screenshot loop on the same machine.**

[![npm version](https://img.shields.io/npm/v/seek2mp4?color=257de0&label=npm)](https://www.npmjs.com/package/seek2mp4)
[![npm downloads](https://img.shields.io/npm/dm/seek2mp4?color=257de0)](https://www.npmjs.com/package/seek2mp4)
[![CI](https://github.com/TongDucThanhNam/seek2mp4/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/TongDucThanhNam/seek2mp4/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/node/v/seek2mp4?color=339933&logo=node.js&logoColor=white)](https://nodejs.org)
[![Platforms](https://img.shields.io/badge/runs_on-Windows%20%7C%20Linux%20%7C%20macOS%20%7C%20Colab-555)](#where-it-runs)
[![License](https://img.shields.io/badge/license-Apache--2.0-555)](LICENSE)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/TongDucThanhNam/seek2mp4)

[Quick start](#quick-start) · [Why seek2mp4](#why-seek2mp4) · [Benchmarks](#benchmarks) · [FAQ](#faq) · [Docs](#documentation)

<img src="https://raw.githubusercontent.com/TongDucThanhNam/seek2mp4/main/assets/readme/intro.webp" alt="A 42-second explainer: the speed-up over a Playwright screenshot loop (up to 31x), one sample per frame next to eight averaged subframes, the GPU and CPU pipelines, window.seek(t) jumping across a timeline, the page types seek2mp4 renders (CSS, canvas, SVG, WebGL, video), frames captured one at a time into out.mp4, and two runs with different worker counts giving the same sha256" width="720">

<sub>How seek2mp4 works, in 42 seconds. <a href="examples/intro/index.html"><code>examples/intro</code></a> is one canvas page with <code>window.seek(t)</code>; seek2mp4 rendered it with 8-subframe motion blur in about 160 s on a 4-vCPU Linux VM without a GPU, then it was cut down to a 20 fps WebP for this page.</sub>

</div>

## Why seek2mp4?

- **Faster than a screenshot loop.** A screenshot loop encodes every frame to JPEG or PNG, ships it out of the browser and decodes it again for ffmpeg. seek2mp4 hands the frame straight to the encoder; on Windows with an NVIDIA GPU it goes from Chromium's D3D11 texture to NVENC without leaving the GPU. Against Playwright screenshots into ffmpeg on the same machine: 4.2x on an RTX 5060, 12x with 8-subframe motion blur, 23x with `--nvof`, and 1.5–2.7x on a CPU-only Linux VM or Colab ([benchmarks](#benchmarks)).
- **Real motion blur, the part you can see.** `--subframes 8` renders 8 instants inside each frame's shutter and averages them, the way a camera shutter integrates motion: a fast object leaves a streak instead of jumping from frame to frame. `--nvof` gets close to that from one capture per frame with NVIDIA's Optical Flow Accelerator (48 dB PSNR against real 8-subframe blur) and is the fastest mode.
- **Uses the hardware you have.** Windows with an NVIDIA GPU: zero-copy capture, Direct NVENC and the Optical Flow Accelerator. Windows with an Intel GPU: zero-copy capture and Direct QuickSync. Windows with an AMD GPU: zero-copy capture and Direct AMF. Linux with an NVIDIA GPU (Colab T4/L4): NVENC through ffmpeg and WebGL on the GPU. macOS on Apple Silicon composites on Metal and reads each frame from an IOSurface; YUV conversion and libx264 still run on the CPU, and `--encoder vt` is opt-in. Docker, CI, Colab CPU and Linux without a usable GPU path use a portable CPU path with WebAssembly SIMD. Same commands, same output format.
- **Frame-accurate, then as fast as possible.** The page runs on a virtual clock, so frame N always shows the instant N / fps: a busy machine never drops or repeats a frame, and the timeline can be cut into segments that workers render in parallel. Exact pixels are kept where they cost nothing (light DOM, WebGL and `<video>` pages give the same bytes across runs and worker counts) and traded for speed where the difference is below what the eye can see: `--nvof` approximates real blur, heavy DOM pages may differ by one grey level at edges, `--graphite` gives up repeatability for faster raster ([what that covers](docs/pages.md#determinism)).
- **Works with the pages you already have.** `window.seek(t)` gives the most control, but GSAP, Three.js, Lottie, PixiJS, CSS animations, `<video>`, Remotion bundles and player pages with a ▶ button render without changes.
- **Made for AI agents.** `setup --json` explains every check and proposes fixes without applying them, and `seek2mp4 skill` prints a usage guide that coding agents can follow.

## Works with

| Your page | How seek2mp4 drives it |
| --- | --- |
| Defines `window.seek(t)` | Calls it once per frame. Exact, and the fastest in parallel |
| `requestAnimationFrame`, timers, GSAP, Framer Motion, Three.js, Lottie, PixiJS, Anime.js | Virtual time: the page's clock advances one frame at a time |
| CSS animations, transitions, Web Animations | Seeked to the exact time, reversed and delayed animations included |
| `<video>` elements | Decoded frame-accurately. `--audio` copies the soundtrack |
| Remotion bundle, HyperFrames composition | Built-in adapters (Remotion: `--composition`, `--props`) |
| A player: a canvas with ▶, pause and export buttons around it | `--element "#canvas"` keeps only the canvas; a lone ▶ button is clicked at time 0 |

Nothing matches? The render fails with the signals it found instead of writing a still video. Details in [writing pages](docs/pages.md).

## Where it runs

| Machine | Backend (picked automatically) | Speed |
| --- | --- | --- |
| Windows 10/11, NVIDIA RTX 20 series or newer | GPU: D3D11 → Direct NVENC, frames never leave the GPU | Fastest: 5x Playwright without blur, 14.5x with 8-subframe blur |
| Windows 10/11, Intel GPU | GPU: D3D11 → Direct QuickSync (the driver's Media Foundation encoder), frames never leave the GPU | Intel HD Graphics 630 (a 2017 iGPU): 3.9x Playwright without blur, 4.5x with 8-subframe blur ([details](docs/benchmarks.md#current-numbers-windows-with-an-intel-igpu-no-nvidia)). Newer Intel GPUs not measured yet |
| Windows 10/11, AMD GPU | GPU: D3D11 → Direct AMF (`amfrt64.dll`), frames never leave the GPU | Radeon RX 9060 XT: 4.7x Playwright without blur, 14.4x with 8-subframe blur ([details](docs/benchmarks.md#current-numbers-windows-with-an-amd-gpu-direct-amf)) |
| Linux, containers, CI, Colab (CPU runtime) | [Portable CPU backend](docs/cpu-backend.md): software compositor → WASM SIMD → ffmpeg libx264 | 1.5–3.4x faster than Playwright on the same machine |
| Linux with an NVIDIA GPU that ffmpeg can reach (Colab T4/L4) | CPU capture, `h264_nvenc` through ffmpeg, WebGL on the GPU | Colab T4: 2.2x Playwright on a DOM page, 14x on a WebGL page |
| macOS on Apple Silicon | GPU capture: Metal compositing read from the IOSurface, ffmpeg libx264. `--encoder vt` (opt-in, addons built from source) encodes on the media engine | 1.4x to 1.9x faster than software compositing on an M4 ([numbers](docs/cpu-backend.md#macos-on-apple-silicon-gpu-capture)). `--encoder vt` not measured on a physical Mac yet |

The CPU backend needs ffmpeg and cannot do `--nvof`, `--atlas` or live streaming (`-o -`); use `--subframes N` for motion blur and render to a file. Intel Macs have not been tested. A physical Apple Silicon Mac has not been measured in this repository; one external comment on PR #5 reported `--encoder vt` working on an M4 Max.

## Quick start

### Install with your AI agent

Paste this into Claude Code, Codex, Cursor or any coding agent on the machine that will render (Windows, Linux, macOS or a cloud VM):

```text
Install seek2mp4 for me: run `npx -y seek2mp4 setup --json`, explain each check to me,
and before running any fix it lists, tell me what it changes and what I give up. Then read
the output of `npx -y seek2mp4 skill` (the usage guide; it writes nothing). To keep the guide for
next time, ask me first, then run `npx -y seek2mp4 skill --install`, which lists the files it
writes (--dir <folder> picks another agent's skills folder). If Node.js 22.12+ is missing, ask me
before installing it. In PowerShell, use npx.cmd if running scripts is disabled.
```

`setup` downloads the Electron runtime, checks the machine and renders a self-test. Changes to the machine are only suggested, each with its trade-off, and `render` will not start until setup has passed. On Linux, `setup` reports the CPU backend as a warning, which is expected. On macOS it reports Metal capture when the IOSurface addon loaded. If Chromium's system libraries are missing it prints the exact `apt-get` command. Details: [installation](docs/installation.md).

### Install by hand

Needs Node.js `>= 22.12`. ffmpeg is needed everywhere except Windows with an NVIDIA or Intel GPU.

<details open>
<summary><strong>Windows (PowerShell)</strong></summary>

```powershell
winget install --id OpenJS.NodeJS.LTS -e   # if Node.js is missing or older than 22.12
npx -y seek2mp4 setup
```

</details>

<details>
<summary><strong>Linux (Debian / Ubuntu)</strong></summary>

On Ubuntu 24.04, use `libgtk-3-0t64 libasound2t64`.

```bash
sudo apt-get install -y ffmpeg libnss3 libgtk-3-0 libgbm1 libasound2 libxkbcommon0 libdrm2
npx -y seek2mp4 setup
```

</details>

<details>
<summary><strong>Google Colab</strong></summary>

A notebook cell, about 30–60 s. The runtime already has Node.js 22 and ffmpeg, but images from December 17, 2026 on lack Chromium's GTK libraries. Ignore the `debconf` warnings.

```bash
!apt-get install -y -qq libnss3 libgtk-3-0t64 libgbm1 libasound2t64 libxkbcommon0 libdrm2 > /dev/null
!npx -y seek2mp4 setup
```

</details>

<details>
<summary><strong>macOS (Apple Silicon)</strong></summary>

Checked on GitHub's macOS arm64 runners, and measured on one Apple Silicon cloud VM (see [where it runs](#where-it-runs)). A physical Mac is still unmeasured in this repository.

```bash
brew install ffmpeg        # and Node.js 22.12+ if you don't have it: brew install node
npx -y seek2mp4 setup
```

</details>

Linux, macOS and Colab need seek2mp4 0.2.0 or newer; 0.1.x installs on Windows only (`EBADPLATFORM`).

### Render your first video

Save this as `page.html`:

```html
<!doctype html>
<html>
<body style="margin:0;background:#111">
  <div id="box" style="position:absolute;top:860px;width:200px;height:200px;background:#4af"></div>
  <script>
    window.seek = (t) => {
      document.getElementById('box').style.left = (t / 3) * 880 + 'px';
    };
  </script>
</body>
</html>
```

Render 3 s of 1080x1920 at 60 fps with 8x motion blur:

```bash
npx -y seek2mp4 render page.html -o out.mp4 --width 1080 --height 1920 --fps 60 --duration 3 --subframes 8
```

From Node.js, after `npm install seek2mp4`:

```js
import { render } from 'seek2mp4';
await render({ entry: 'page.html', output: 'out.mp4', width: 1080, height: 1920, fps: 60, duration: 3, subframes: 8 });
```

> **Rendering many clips?** `npx` adds about 0.6 s to every call. Install once (`npm install -g seek2mp4`) and call `seek2mp4` directly, or pass `--daemon` to keep a warm renderer between renders.

> **Only render pages you trust.** seek2mp4 runs the page without Chromium's sandbox (on every platform), so rendering a page is close to running its scripts as a program on your machine. Don't let an agent render a URL it found on its own; for pages you don't trust, use a throwaway container or VM. Details: [SECURITY.md](SECURITY.md).

## Features

| Feature | Option | Notes |
| --- | --- | --- |
| Encoder speed and quality | `--preset fast\|balanced\|quality`, `--qp N` | On the CPU backend: x264 `superfast` with lookahead (`fast` also skips subpixel motion search) or `medium` (`quality`) |
| Motion blur | `--subframes N`, `--nvof` | `--nvof`: NVIDIA on Windows only |
| Render one element | `--element <selector>` | At the element's own size ([player pages](docs/pages.md#player-pages-without-a-seek-api)) |
| Drive a player | `--click <selector>`, `--query render=1` | Clicks before frame 0; adds a query string to local files |
| Audio | `--audio` | Copies the audio of the page's local `<video>` |
| Live streaming | `-o -` | Fragmented MP4 to stdout while rendering (NVIDIA on Windows only) |
| Warm renderer | `--daemon`, `createRenderer()` | Many renders in a row without restarting Electron |
| Diagnostics | `--stats` | Per-segment table, worker timeline, idle ratios, frame latency percentiles |

The worker count is picked from the machine: physical cores, GPU memory and NVENC engines. Every option, command and environment variable is in [options](docs/options.md); the Node.js API is in [API](docs/api.md).

## Benchmarks

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/TongDucThanhNam/seek2mp4/main/assets/readme/benchmark-dark.svg">
  <img src="https://raw.githubusercontent.com/TongDucThanhNam/seek2mp4/main/assets/readme/benchmark-light.svg" alt="Speed-up over Playwright screenshots + ffmpeg on the same machine. Windows RTX 5060: DOM page 5.0x, 8-subframe blur 14.5x, blur with --nvof 31x. Windows Intel Core i3-7100T with HD 630 iGPU (Direct QuickSync): DOM page 3.9x, 8-subframe blur 4.5x. Linux VM 4 vCPU without GPU: canvas reel 1.8x, DOM page 2.2x, blur 3.4x. Colab CPU: DOM page 1.7x, blur 2.7x. Colab T4: DOM page 2.2x, WebGL page 14x." width="880">
</picture>

The baseline is [`scripts/baseline-playwright.mjs`](scripts/baseline-playwright.mjs): 4–6 parallel headless browsers, each calling `window.seek(t)`, taking `page.screenshot()` and piping into its own ffmpeg. Wall times include start-up on both sides. The gap comes from where the frame travels: a screenshot is encoded to JPEG or PNG and sent over the DevTools protocol, while seek2mp4 hands the frame to the encoder directly (on Windows it never leaves the GPU).

Run `npx -y seek2mp4 bench` to measure your own machine. Raw numbers, machines and history: [benchmarks](docs/benchmarks.md).

## FAQ

<details>
<summary><strong>Can it replace Playwright for recording a live app?</strong></summary>

No. seek2mp4 renders pages whose picture depends only on time. It runs timers on a virtual clock, starts each render with a fresh profile (no cookies or signed-in session), supports only a single initial `--click` at time 0, and loads the page once per parallel worker (and again when a page cannot rewind). To record a live, signed-in or interactive app session, use Playwright's `recordVideo` or `page.screencast`. To turn an animation or composition into a video, use seek2mp4.

</details>

<details>
<summary><strong>Why not just take screenshots with Playwright or Puppeteer?</strong></summary>

That works, and it is the baseline in the chart above. It is slower because every frame is encoded as an image, copied out of the browser and decoded again by ffmpeg: on an RTX 5060, `page.screenshot()` costs 43 ms as JPEG and 202 ms as PNG, against 7.5–11 ms for the seek itself. It is also easy to get wrong: a page that animates with `requestAnimationFrame` keeps running on the wall clock between screenshots, so frames are skipped or repeated. seek2mp4 controls the page's clock.

</details>

<details>
<summary><strong>Do I have to rewrite my page?</strong></summary>

Usually not. Pages that animate with `requestAnimationFrame`, timers, CSS or `<video>` are detected and driven by virtual time. Adding `window.seek(t)` is still the best choice for long or heavy pages, because each worker can then jump straight to its first frame instead of replaying the timeline. See [writing pages](docs/pages.md).

</details>

<details>
<summary><strong>Is the output the same every run?</strong></summary>

The timing always is: frame N shows the instant N / fps, whatever the load on the machine, because the page runs on a virtual clock. That is also what lets seek2mp4 split a render across workers.

The pixels are the same where that is free. Light DOM, WebGL and `<video>` pages give byte-identical MP4s across runs and worker counts on the same machine, and the test suite compares the renders of every code change, frame by frame when the bytes differ. Known exceptions, still being investigated: on the Windows GPU path with `--subframes`, frames that a second worker renders to finish a slow segment can differ slightly between runs (RTX 5060: 46 dB on the worst frame; 1 or 3 workers gave the same bytes every time); on the CPU backend, canvas text whose variable-font weight changes every frame depends on the worker count (50 dB on the worst frame); and on an Intel HD Graphics 630, where seek2mp4 turns GPU rasterization off because it drew rare stray blocks, one or two captured frames still differ by about one grey level in some runs (the same file in 20 of 29 runs of `dom-motion` 12 s with Direct QuickSync). Where exact pixels would cost speed and the difference cannot be seen, seek2mp4 takes the speed: `--nvof` synthesizes blur that matches real 8-subframe blur at 48 dB PSNR; heavy DOM/SVG, CSS filters and GPU canvas can differ by about one grey level at anti-aliased edges between worker counts (PSNR ≥ 50 dB); `--graphite` (opt-in) rasterizes heavy canvas about 2.5x faster but is not byte-repeatable. Details: [determinism](docs/pages.md#determinism).

</details>

<details>
<summary><strong>Does it work without a GPU, in Docker or on Colab?</strong></summary>

Yes, through the CPU backend, picked automatically on anything that is not Windows. It is slower than the Windows GPU path (a heavy 15 s 1080p60 canvas reel takes 19 s on a 4 vCPU VM against 7 s on an RTX 3060 Laptop) but still faster than screenshot loops on the same machine. Colab runtimes have one physical core, so expect 85–130 s for that reel there. See [CPU backend](docs/cpu-backend.md).

</details>

<details>
<summary><strong>My video came out frozen, or the render failed with <code>STATIC_OUTPUT</code>.</strong></summary>

The page's clock advanced but nothing on screen changed. This is typical of a player that waits for a play button. Pass `--click <selector>` for its play control, expose `window.seek(t)`, or pass `--allow-static` if a still video is what you want. seek2mp4 refuses to write a frozen file silently, on every encoder: with Direct NVENC and Direct QuickSync the frames are compared on the GPU, elsewhere as ffmpeg receives them.

</details>

<details>
<summary><strong>Is audio supported?</strong></summary>

`--audio` copies the soundtrack of the page's local `<video>` into the MP4. Sound made with Web Audio (`AudioContext`) is not recorded; seek2mp4 prints a warning when a page uses it.

</details>

<details>
<summary><strong>Can I use it with Remotion?</strong></summary>

Yes. Point seek2mp4 at the `index.html` of a Remotion bundle (`npx remotion bundle`); `--composition` and `--props` work like in `remotion render`. `<OffthreadVideo>` and page audio are not supported. See [Remotion](docs/pages.md#remotion).

</details>

## Documentation

| Guide | What it covers |
| --- | --- |
| [Installation](docs/installation.md) | Manual install, what `setup` checks, fixes, the agent skill, tests |
| [Writing pages](docs/pages.md) | Page contract, adapters, determinism, fonts and caching |
| [Options](docs/options.md) | Every option, CLI command and environment variable, and which to pick |
| [API](docs/api.md) | `render()`, `createRenderer()`, `renderStream()` |
| [Features](docs/features.md) | Motion blur, atlas, `--nvof`, audio, streaming, daemon, limitations |
| [CPU backend](docs/cpu-backend.md) | Linux, macOS, cloud and Colab: install, speed, Mac measurements and rejected options, differences from the GPU path |
| [Benchmarks](docs/benchmarks.md) | Current numbers, history, comparison with Playwright |
| [Architecture](docs/architecture.md) and [internals](docs/internals.md) | How the pipeline works |
| [Releasing](docs/releasing.md) | How versions reach npm: the release workflow and its checks |
| [Performance research](docs/PERFORMANCE-RESEARCH.md) | How every bottleneck was found and fixed (Vietnamese) |

## Contributing

Bug reports with a page that reproduces the problem are the most useful thing you can send: [open an issue](https://github.com/TongDucThanhNam/seek2mp4/issues/new/choose) and pick the form for a setup or a render problem; both ask for the output of `npx seek2mp4 setup --json`. Security problems go through [SECURITY.md](SECURITY.md) instead. Pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) for how to build and test.

Built with TypeScript, [Electron](https://www.electronjs.org/) offscreen rendering, D3D11 and NVENC through a native addon on Windows, WebAssembly SIMD on the CPU path, and [ffmpeg](https://ffmpeg.org/).

If seek2mp4 saves you time, a ⭐ on GitHub helps other people find it.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
