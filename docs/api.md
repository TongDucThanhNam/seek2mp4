# Programmatic API

[← Docs index](README.md)

Install seek2mp4 into your project:

```powershell
npm install seek2mp4
```

Then run `npx seek2mp4 setup` once. Every option is listed in [options](options.md).

## `render()`: one MP4

```js
import { render } from 'seek2mp4';

const result = await render({
  entry: 'page.html', // a page that defines window.seek(t)
  output: 'out.mp4',
  width: 1080,
  height: 1920,
  fps: 60,
  duration: 3,
  subframes: 8
});
// { frames: 180, wallMs, outputBytes, encoder: 'nvenc', segments, workers, gpuRenderer, segmentStats: [...] }
```

`segmentStats` has one entry per segment: which worker rendered it, and where the time went.

| Field | Meaning |
| --- | --- |
| `runMs` | Capture loop |
| `seekAvgMs` | Average time per `window.seek` call |
| `readMs` | Summed readback latency |
| `overheadMs` | Per-segment setup and teardown |
| `drainMs` | Time to finish the encoder output |
| `rewinds` | How many times a `<video>` had to seek backwards |

The CLI prints the same table with `--stats`.

## `createRenderer()`: many renders, warm

Keeps Electron, the GPU engines and the loaded page alive between renders, which skips about 0.7 s of startup per render:

```js
import { createRenderer } from 'seek2mp4';

const renderer = await createRenderer({ entry: './page.html', width: 1080, height: 1920, fps: 60, blurMode: 'optical-flow' });
try {
  await renderer.render({ output: 'clip1.mp4', duration: 2 });
  await renderer.render({ output: 'clip2.mp4', duration: 5, audio: 'auto' });
} finally {
  await renderer.close();
}
```

Warm renders are byte-identical to cold ones. After more than about 1.5 s of idle time, the GPU clocks down, and the next render pays about 0.2–0.5 s to clock back up ([research, round 17](PERFORMANCE-RESEARCH.md#vòng-17--tầng-sâu-nút-nvenc-và-dvfs-của-gpu)).

## `renderStream()`: live fragmented MP4

Streams CMAF fMP4 fragments while the video is still rendering. Time to first byte is 65–86 ms when warm:

```js
import { renderStream } from 'seek2mp4';

const { stream, done } = renderStream({
  entry: './page.html', width: 1920, height: 1080, fps: 60, duration: 15,
  preset: 'fast',
  chunkFrames: 15 // 8 gives a ~65 ms time to first byte
});
stream.pipe(httpResponse);
const result = await done;
```

`renderer.renderStream()` does the same on a warm renderer. From the CLI, use `-o -`:

```powershell
seek2mp4 render page.html -o - --width 1920 --height 1080 --fps 60 --duration 10 --chunk-frames 15 | ffmpeg -i pipe:0 -c copy out.mp4
```

## `getGpuCapabilities()`

Reports:
- the GPU;
- whether Direct NVENC and NVOF are available;
- how many NVENC engines the NVIDIA GPUs have (detected via `nvml.dll`).

The default worker count scales to use every engine.

On a machine with two GPUs, it starts seek2mp4's own Electron for a moment to ask: Windows picks the GPU per `.exe`, and renders run on Electron's, which can differ from your `node.exe`'s. After a successful `setup` the saved answer is used instead, until the GPUs or drivers change.
