# skip-encoder: a research experiment, not a feature

Nothing in seek2mp4 uses this folder and npm doesn't ship it. It is here so that [round 71](../../../docs/research/rounds/r71.md) (in Vietnamese) can be reviewed and repeated.

**The question.** x264 works by area: a frame where nothing moves still costs 11–12 ms of CPU. How much faster is a render when still blocks cost almost nothing?

**The answer.** Pages that change about 1% of their blocks per frame render 1.4x to 1.6x faster on a 4-vCPU Linux VM without a GPU. Files grow 2.5x to 4x on pages that move more, so it is a trade and stays out of the product.

## Run it

Linux x64 with AVX2, gcc, ffmpeg with libx264, after `npm run build`:

```sh
cd bench/research/skip-encoder
./encode.sh ../../../examples/dom-motion.html 1080 1920 16      # encoding alone: CPU, size, PSNR
./render.sh 3 ../../../examples/dom-motion.html 4 1080 1920     # HTML to MP4, interleaved with x264
```

`changed-rows.mjs` measures the idea without a trade-off: convert only the rows that changed, same bytes. It needs raw frames:

```sh
mkdir -p /tmp/raw
SKIPENC_RAW=/tmp/raw PATH=$PWD:$PATH node ../../../dist/cli.js render ../../../examples/dom-motion.html -o /tmp/raw/r.mp4 --width 1080 --height 1920 --fps 60 --duration 0.8 --workers 1
node changed-rows.mjs /tmp/raw/*.yuv 1080 1920
```

## Files

| File | What it does |
| --- | --- |
| `skipenc.c` | The encoder: raw YUV420p in, H.264 out |
| `ffmpeg` | Stands in for ffmpeg at the front of `PATH`, so seek2mp4 itself is unchanged |
| `encode.sh`, `render.sh` | The two measurements |
| `changed-rows.mjs` | seek2mp4's WASM kernel on changed rows only |

## What it doesn't do

- No B-frames, CABAC, sub-pixel motion, deblocking or rate control. That is where the bigger files come from.
- One I frame per run, so it relies on seek2mp4 starting a new encoder for each segment.
- Only decoded with ffmpeg so far: no browser, phone or editor. Only QP 14 and 16 were tried.
