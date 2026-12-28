# canvas-direct: a research experiment, not a feature

Nothing in seek2mp4 uses this folder and npm doesn't ship it. It is here so that [round 73](../../../docs/research/rounds/r73.md) (in Vietnamese) can be repeated, above all on a Windows GPU, where it has not run yet.

**The question.** When a page is one full-size canvas, does it pay to skip Chromium's compositor and hand the canvas straight to an encoder?

**The answer so far (4-vCPU Linux VM, no GPU).** Yes with x264: 1.15x to 1.34x faster without blur, 2.1x with 8 subframes, and every decoded frame is identical to a normal render. No with WebCodecs: Chromium's software encoder looks worse than x264 at the same bitrate and gives other bytes on every run.

## Run it

After `npm run build`, on a page with `window.seek(t)` and a canvas of exactly the output size:

```sh
node bench/research/canvas-direct/run.mjs --page examples/motion-reel/index.html --duration 6 --processes 3 --segments 6 -o direct.mp4
node dist/cli.js render examples/motion-reel/index.html -o normal.mp4 --width 1920 --height 1080 --fps 60 --duration 6 --workers 3
```

On Windows with a GPU, three numbers decide whether the idea is worth more work there:

```sh
npm run bench -- --page canvas-reel --workers 1 --warm 3
node bench/research/canvas-direct/run.mjs --page examples/motion-reel/index.html --duration 15 --sink null
node bench/research/canvas-direct/run.mjs --page examples/motion-reel/index.html --duration 15 --sink webcodecs --hw prefer-hardware --qp 14 -o wc.mp4
```

Divide the first wall time by 900 to get ms per frame. `--sink null` only draws and waits for the pixels, so its `ms/frame` is the floor of every way to skip the compositor. If the normal render is already close to it, there is nothing to win. If `webcodecs` is slower than the normal render, Direct NVENC stays.

| `--sink` | What happens to a frame |
| --- | --- |
| `x264` (default) | `new VideoFrame(canvas)` → `copyTo` → the CPU backend's WASM kernels → ffmpeg with the CPU backend's settings |
| `webcodecs` | `new VideoFrame(canvas)` → `VideoEncoder` (`--hw`, and `--qp` or `--bitrate`) |
| `null` | drawn, two pixels read back, dropped |

It takes the largest canvas on the page and ignores everything else, so text or images in the DOM are missing from the output.
