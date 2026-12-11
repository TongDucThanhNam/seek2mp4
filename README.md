# seek2mp4

Expose `window.seek(t)` as a pure function of time `t` (in seconds) on any HTML page, and `seek2mp4` renders it to a deterministic H.264 MP4.

## How it works

Each worker runs an offscreen Electron window that captures D3D11 shared textures directly into a WebGL2 accumulator for subframe motion blur, seeded dithering, and BT.709 TV-range YUV420p packing, then pipes raw frames to `ffmpeg` and concatenates canonical segments into the final MP4.

## Requirements

- **Node.js** `>= 20`
- **OS & GPU**: Verified on **Windows with a D3D11 hardware GPU**. Software WebGL renderers (SwiftShader, Microsoft Basic Render) are rejected.
- **ffmpeg**: Must be installed separately (never bundled). Pass `--ffmpeg <path>`, set `SEEK2MP4_FFMPEG`, or put `ffmpeg` on `PATH`.
- **NVENC (optional)**: An NVIDIA GPU with `h264_nvenc` support enables hardware encoding; otherwise `encoder: 'auto'` falls back to `libx264`.
- **Electron pin**: `package.json` pins `electron` to `45.0.0` exactly because Electron's offscreen `sharedTexture` API is experimental.

## Quick start

```bash
npm install
npm run build

# Render the included DOM motion example (1080x1920, 60 fps, 3 s, 8x motion blur)
node dist/cli.js render examples/dom-motion.html -o out.mp4 \
  --width 1080 --height 1920 --fps 60 --duration 3 --subframes 8
```

Programmatic API:

```js
import { render } from 'seek2mp4';

const result = await render({
  entry: 'examples/canvas.html',
  output: 'out.mp4',
  width: 1080,
  height: 1920,
  fps: 60,
  duration: 3,
  subframes: 8,
  shutter: 0.5,
  encoder: 'auto'
});

console.log(result);
// { frames: 180, wallMs: ..., outputBytes: ..., encoder: 'nvenc', segments: 2, workers: 2 }
```

## Page contract

1. Define a global `window.seek(t)` function where `t` is the timestamp in seconds (`0 <= t < duration`).
2. `window.seek(t)` must be a pure function of `t` (calling it with any timestamp must produce the same visual output regardless of call order, because segments render in parallel across workers).
3. `window.seek(t)` may be synchronous or return a `Promise` (awaited before the frame marker is committed).
4. Optional `window.ready`: if present and thenable, `seek2mp4` awaits it before rendering begins. `document.fonts.ready` is always awaited.
5. No specific DOM element IDs are required. `seek2mp4` sizes the offscreen viewport to `width x (height + 1)` at DPR 1 and constrains `html` to `width x height` with `overflow: hidden`.

## Options

| API Option | CLI Flag | Default | Description |
| --- | --- | --- | --- |
| `entry` | `<entry>` | *(required)* | Local HTML file path or `http(s)://` URL |
| `output` | `-o, --output` | *(required)* | Output `.mp4` path |
| `width` | `--width` | *(required)* | Frame width in pixels (even integer) |
| `height` | `--height` | *(required)* | Frame height in pixels (even integer) |
| `fps` | `--fps` | *(required)* | Frames per second (`> 0`) |
| `duration` | `--duration` | *(required)* | Duration in seconds (`> 0`) |
| `subframes` | `--subframes` | `1` | Motion-blur subframes per frame (`1..16`) |
| `shutter` | `--shutter` | `0.5` | Shutter angle fraction (`0..1`) |
| `workers` | `--workers` | `min(4, cores/2)` | Parallel Electron worker processes |
| `segmentSeconds` | `--segment-seconds` | `2` | Canonical segment length in seconds |
| `encoder` | `--encoder` | `'auto'` | `'auto'`, `'nvenc'`, or `'x264'` |
| `qp` | `--qp` | `14` | `h264_nvenc` constant QP |
| `crf` | `--crf` | `16` | `libx264` CRF (encoded with fixed `-threads 2`) |
| `ffmpegPath` | `--ffmpeg` | `SEEK2MP4_FFMPEG` / `PATH` | Path to `ffmpeg` executable |
| `onProgress` | — | — | Callback `(completedFrames, totalFrames) => void` |
| `signal` | — | — | `AbortSignal` to cancel a render |

## Determinism

Output MP4s are partitioned into canonical fixed-length segments starting from frame 0, independent of `workers`. Chromium rasterization flags (`--force-color-profile=srgb`, `--disable-lcd-text`, `--run-all-compositor-stages-before-draw`, `--disable-new-content-rendering-timeout`, `--disable-partial-raster`, `--disable-checker-imaging`), static seeded dithering (`DITHER_SEED = 1701`), and fixed encoder threading (`-threads 2` for `libx264`) give byte-identical MP4 output across runs and across different `workers` counts. This holds on one machine with the same GPU, driver, Electron and `ffmpeg` build; a different GPU driver or encoder build can produce different bytes. It also depends on the page: `Date.now()`, unseeded `Math.random()`, wall-clock CSS animations and assets that load after `window.ready` break it.

## Limitations

- **Viewport height (`vh`)**: Because the offscreen window is `width x (height + 1)` to reserve a 1-pixel marker row at `y = height`, CSS `100vh` evaluates to `height + 1` pixels. Size root layouts with `100%` or `document.documentElement.clientHeight` instead of `vh`.
- **No audio muxing yet**: `seek2mp4` outputs video-only MP4s. Mux an audio track with `ffmpeg`:
  ```bash
  ffmpeg -i video.mp4 -i audio.wav -c:v copy -c:a aac -shortest -movflags +faststart out.mp4
  ```
- **Platform support**: Only Windows + D3D11 shared textures on an NVIDIA GPU have been verified. There is no screenshot or CPU-only capture fallback, so a machine without a hardware GPU (most CI runners) cannot render.
- **Experimental Electron API**: `sharedTexture` is marked experimental in the Electron documentation and may change. Only Electron `45.0.0` has been tested.
- **NVENC sessions**: each worker opens one NVENC session, and NVIDIA limits concurrent sessions on consumer GPUs. If encoding fails to start with many workers or while another app is recording, lower `--workers` or use `--encoder x264`.

## Benchmarks

Reproducible benchmark scripts and measurements will be published in `bench/`.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
