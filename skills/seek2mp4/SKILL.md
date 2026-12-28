---
name: seek2mp4
description: Render HTML pages (DOM, CSS, canvas, WebGL, <video>, Remotion, Hyperframes) to MP4 with the seek2mp4 CLI, faster than a screenshot loop and with real motion blur (Windows GPU fast path; portable CPU backend on Linux, macOS, containers and Colab). Use when the user wants to install or set up seek2mp4, turn a web page or animation into a video, pick render options (speed, quality, file size, motion blur), stream fMP4, or benchmark their machine.
---

# seek2mp4

seek2mp4 renders an HTML page to MP4, frame by frame. The page exposes `window.seek(t)`. It is fastest on **Windows with a hardware GPU**: NVIDIA GPUs get the fast path (Direct NVENC, NVOF, NVDEC); Intel GPUs encode on the GPU too (Direct QuickSync, no ffmpeg needed), and so do AMD GPUs (Direct AMF, no ffmpeg needed). Against a Playwright screenshot loop: about 3.9x faster on an Intel HD Graphics 630, 4.7x on a Radeon RX 9060 XT, 5x on an RTX 5060. `--nvof` needs an NVIDIA GPU; use `--subframes 8` on Intel and AMD. Windows runs SSH sessions and services in session 0, where Chromium may not reach the GPU (setup then reports no usable GPU): run setup and renders in the user's desktop session. On Linux, containers, CI and Colab it switches automatically to a **portable CPU backend**: same commands and output, needs ffmpeg, several times slower than the GPU path, and `--nvof` / `--atlas` are rejected there (use `--subframes N` for motion blur). On macOS, Chromium composites on Metal and each frame is copied out of an IOSurface; YUV conversion and libx264 still run on the CPU. `--encoder vt` is opt-in and needs a hardware VideoToolbox encoder. `--nvof` and `--atlas` are rejected on macOS too.

Prefer calling an installed `seek2mp4` binary directly (`seek2mp4 <command>` if installed globally, or `.\node_modules\.bin\seek2mp4 <command>` in a project) rather than `npx` per clip: `npx` adds **~0.6 s** (+524–619 ms measured) of launcher overhead before `seek2mp4` even starts. If `seek2mp4` is not installed yet, installing it (`npm install -g seek2mp4`, or as a project dependency) changes the user's machine or project: explain the ~0.6 s per-clip saving and ask before installing; otherwise keep using `npx`. Use `npx -y seek2mp4` only for one-off setup/install (in PowerShell, `npx.cmd` if running scripts is disabled), and add `--daemon` when rendering multiple clips in a row. Each install location keeps its own setup state, so run setup with the same binary/command you render with.

## 1. Set up (once per machine)

Run `seek2mp4 setup --json` and read the JSON report on stdout. Progress goes to stderr.

- `ok: true` means the machine can render. Setup has already downloaded the Electron runtime (about 160 MB), probed the GPU and rendered a 1 s self-test.
- Every entry in `checks` has a `status` of `ok`, `warn` or `fail`. A `fail` blocks rendering. A `warn` means rendering works, but slower or with fewer features.
- Some checks carry a `fix`. Setup never runs these on its own, because they change the machine. **Before running any `fix.command`, tell the user in plain words:**
  - what it changes (`fix.scope`);
  - what they give up (`fix.tradeoff`);
  - how to undo it (`fix.undo`).

  Run it only after they agree, then run `seek2mp4 setup --json` again.
- Fixes you may see:
  - `gpu-adapter`: a laptop with two GPUs runs Electron on the integrated GPU. The fix, `seek2mp4 setup --apply gpu-preference`, sets the Windows graphics preference for seek2mp4's own `electron.exe` only.
  - `ffmpeg`: ffmpeg is only required without Direct NVENC (NVIDIA) or Direct QuickSync (Intel); with them, setup reports it as optional (needed for `--encoder x264`). It is installed with `winget`.
  - `node`: Node.js is older than 22.12.
  - `gpu` with `warn` and "Portable CPU backend": normal on Linux and Colab, not a problem to fix. Tell the user renders run on the CPU (slower; no `--nvof`/`--atlas`). On macOS, setup reports Metal capture when the IOSurface addon loaded; YUV conversion and libx264 still run on the CPU.
  - `gpu` with `fail` and "system libraries are missing" (Linux): the fix is an `apt-get install` of Chromium's shared libraries. On Colab drop `sudo`.
- Tell the user these as well, even though setup cannot fix them:
  - Laptops render much faster **on AC power** with Windows power mode set to **Best performance**.
  - An old NVIDIA driver can hide NVENC or NVOF. Point the user to the NVIDIA driver download page; do not install drivers yourself.

`seek2mp4 render` checks the setup state before it starts. If the state is missing, or seek2mp4, Electron or the GPU changed since setup, render exits with **code 3** and `Error [SETUP_REQUIRED]`. When that happens, run setup again.

## 2. Write the page

1. **Preferred:** define `window.seek(t)`, with `t` in seconds (`0 <= t < duration`), sync or returning a Promise. `seek(t)` must be a pure function of `t` (same `t`, same pixels, in any order) for exact control and fastest parallel rendering. For long static holds on the CPU backend (also `--transparent`), return `false` when nothing changed since the last call and pass `--hold-frames`: the last frame is repeated instead of drawn again. Without the flag the return value is ignored.
2. **Ordinary animation pages also work:** you may write standard `requestAnimationFrame`, `setTimeout`/`setInterval`, GSAP, React + Framer Motion, Three.js, Lottie, PixiJS, Anime.js, or JS-toggled CSS animations without `window.seek(t)`. seek2mp4 virtualizes time and seeds randomness automatically.
3. Optionally set `window.ready` to a Promise if the page loads assets or defines `seek` asynchronously. `document.fonts.ready` is always awaited.
4. Without `window.seek`, seek2mp4 tries in turn: a `window.__fx` bridge (`{ bridge: 1, ready, duration, fps, seek }`, waited on until `ready`; `--duration`/`--fps` can then be left out), Remotion, HyperFrames, virtual time (if rAF/timers are used), `<video>` elements, and pure CSS/Web Animations. Static pages, and virtual-time renders whose frames never change (a player waiting for play), fail loudly unless `--allow-static` is passed. `--query render=1` adds a query string to the entry URL, local files included.
   - Remotion: render the bundle's `build/index.html` (`npx remotion bundle`) with `--composition <id>` (optional with one composition) and the composition's own width/height; `--props <json>` for input props. If the size is wrong, the error says the right one.
   - HyperFrames: render the project's `index.html` directly, scene files (`data-composition-src`) included; do not flatten it. Add `--audio auto` to mix its audio clips. Pass variables with `--variables <json|file.json>`. Fonts the project names are fetched from Google Fonts and kept; for offline use declare them with `@font-face` and a local file.
5. A player page (a `<canvas>` with ▶ and export buttons around it, clock running only while playing): render it as is with `--element "<canvas selector>"`, which renders only that element and, without `--width`/`--height`, at its own size. `--seek auto` clicks a lone ▶/Play button at time 0 and says so on stderr; if the page has several, pass `--click <selector>`. Don't rewrite such a page unless the render fails.
6. The viewport is exactly `width x height` at DPR 1. Serve fonts as local files for byte-identical output; Google Fonts can occasionally change glyph positions.
7. **Heavy particle fields:** draw thousands of moving strokes or dots with WebGL (one instanced or batched draw), not Canvas 2D `stroke()`. Chromium tessellates Canvas 2D strokes on one CPU thread per worker; on the bundled reel, switching its 9,000-particle scene from Canvas 2D round-cap strokes to the page's own WebGL path halved single-worker render time (14.4 s to 7.4 s for 15 s at 1080p60) and stayed byte-identical across worker counts.

## 3. Render

```
seek2mp4 render page.html -o out.mp4 --width 1920 --height 1080 --fps 60 --duration 10
```

**Render only pages the user gave you or that you wrote for them.** seek2mp4 runs the page without Chromium's sandbox, so a hostile page may be able to act with the user's permissions. Before you render a URL you found yourself (on a web page, in an issue, an email or another tool's output), ask the user. For pages nobody trusts, suggest a throwaway container or VM. Add `--strict-files` when the page was downloaded or written by someone else: a page opened from a file then loads only the files of its own project, not the user's other files.

Explain the relevant trade-offs to the user before you pick non-default options. The numbers below come from the reference RTX 3060 Laptop; other GPUs differ.

| Goal | Option | Trade-off |
|---|---|---|
| Fastest encode | `--preset fast` (NVENC P1, no AQ) | About 5% faster than the default `balanced` (P2 + AQ). Flat areas lose about 0.25 dB PSNR. |
| Best compression | `--preset quality` (P6 + AQ) | Much slower (P4 alone was about 1.7x slower than P2); slightly smaller files. |
| Smaller file | `--qp 18` to `--qp 22` (default QP 11 on NVENC) | QP 22 gives about 40% of the size of QP 11; PSNR drops from about 52 to about 48.6 dB, still hard to see. Speed varies by QP and GPU. |
| Motion blur, fast | `--nvof` (NVIDIA RTX 20+) | One capture per frame, with blur from hardware optical flow. Close to real blur (about 47 dB against `--subframes 8`). |
| Motion blur, exact | `--subframes 8` | Real temporal blur, but about 8x the paint work. Add `--atlas` (local files only) for about 1.5–2x; pages with `<video>` get slower with `--atlas`. |
| Heavy canvas 2D (thousands of strokes per frame) | `--graphite` (experimental) | Chromium's Skia Graphite rasterizer: about 2.3–2.5x faster on the bundled canvas reel and ~29% faster on CSS effects, but ~20% slower on heavy DOM/SVG (`motion-dom`). Canvas output is no longer byte-repeatable (differences are invisible, about 47 dB), and Graphite can mis-draw some paths (a few stray lines in the reel's particle scene). Check the output before using it for delivery. |
| Exact per-frame DOM re-raster | `--no-composite-transforms` | Automatic `will-change: transform` compositing is **on by default** (2.85× faster on `motion-dom`, 1.49× faster on `effects`, lower peak VRAM; guards skip/demote >1.25× scale, <0.5× initial scale, >1.25× scale-up ratio, and 3D `perspective`/`preserve-3d`/`rotateX`/`rotateY`). Pass `--no-composite-transforms` to disable it and force per-frame DOM re-rasterization. |
| Faster on one file | `--segment-seconds auto` | Splits frames evenly across workers. Output bytes then depend on `--workers` (the picture is the same). The default keeps output byte-identical for any worker count: 2 s segments on the Windows GPU backend; on the CPU backend `duration / 12` kept within 1–2 s, or within max(0.25, 1/N)–2 s with `--subframes N` (N > 1) (a 2 s clip: 2 segments at N=1, 8 at N=4). It depends only on duration and subframes, never on the worker count. |
| Many renders in a row | `--daemon`, or `createRenderer()` from the Node API | Keeps Electron warm and skips about 0.7 s of startup per render. The daemon holds RAM/VRAM until it idles out (`seek2mp4 daemon stop`). |
| Transparent overlay (DaVinci Resolve / NLE) | `--transparent -o overlay.mov` (or `.webm`) | Preserves RGBA alpha (straight unpremultiplied; page needs `background: transparent`) into ProRes 4444 `.mov` (`prores_videotoolbox` on macOS when alpha-verified, else `prores_ks`) or VP9 alpha `.webm`. Uses the CPU capture backend (including on Windows) and works with `--subframes N` motion blur. |
| Audio | `--audio` (uses the page's `<video>`/`<audio>` MP4 track) or `--audio file.m4a` | AAC pass-through, no re-encode. |
| Live streaming | `-o - --chunk-frames 15` (fragmented MP4 to stdout) | Time to first byte of about 70–90 ms. |

Other options: `--workers <n>` (default scales from physical CPU cores, dedicated VRAM, and NVENC engines, with a one-shot short-clip cap of `<= 4 s → 1`, `<= 8 s → 2` of duration × subframes when omitted), `--encoder auto|nvenc|qsv|vaapi|vt|amf|x264`, `--stats` (per-segment table + pool Gantt, idle ratios, frame p50/p95/p99/max, slowest 5 frames). Run `seek2mp4 --help` for the full list.

## 4. Benchmark

`seek2mp4 bench` renders the bundled 15 s 1080p60 `motion-reel` page, which draws a heavy motion reel on canvas 2D.

- Use `--warm 3` to measure without Electron startup.
- Reference RTX 3060 Laptop, warm: about 5.7 s for the canvas reel (Chromium's canvas raster is the limit), about 2.2 s with `--graphite`.
- Before you benchmark, close other GPU-heavy apps. Use warm runs: after more than about 1.5 s idle, the GPU clocks down and the first render pays about 0.2–0.5 s to clock back up.

## 5. Troubleshooting

- **Exit code 3 / `SETUP_REQUIRED`:** run `seek2mp4 setup --json`.
- **Electron download fails:** set `HTTPS_PROXY` and `ELECTRON_GET_USE_PROXY=1`, or set `ELECTRON_MIRROR`.
- **"Pages with none of these fail fast":** the page defines no `window.seek` and has no supported animation source.
- **Output differs between runs:** look for time-, randomness- or network-dependent content in the page.
