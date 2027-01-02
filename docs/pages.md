# Writing pages

[← Docs index](README.md)

- [Page contract](#page-contract)
- [Pages without `window.seek`](#pages-without-windowseek)
- [Determinism](#determinism)
- [Fonts and caching between renders](#fonts-and-caching-between-renders)
- [Layout and performance caveats](#layout-and-performance-caveats)
- [Example pages](#example-pages)

## Page contract

1. Define a global `window.seek(t)`, where `t` is the timestamp in seconds (`0 <= t < duration`).
2. `window.seek(t)` must be a **pure function of `t`**: any timestamp, called in any order, must produce the same picture, because segments render in parallel across workers.
3. `window.seek(t)` may be synchronous or return a `Promise`, which is awaited before the frame is captured. The value itself is ignored, except with `--hold-frames` (`holdFrames: true`): there, exactly `false` (or a `Promise` of it) means "nothing has changed since the last call", and the CPU backend (also for `--transparent`) repeats its last frame instead of drawing it again, which saves work on titles and captions that stand still. It is an option because pages return `false` by accident too (`seek = (t) => (el.hidden = t < 1)`), and would then stand still. The first frame of each segment is always drawn, and pages with managed `<video>` elements are never skipped.
4. Optional `window.ready`: if it is a thenable, seek2mp4 awaits it before rendering (bounded by `--load-timeout`, default `30000` ms, with the virtual-time clock pinned at `0` and `requestAnimationFrame` frozen so waiting never leaks real-time ticks). Even without `window.ready`, seek2mp4 automatically waits for initial in-flight `fetch()`, `XMLHttpRequest`, and `WebAssembly.instantiateStreaming()` loads to settle (~50 ms quiet window, 5 s cap, 0 ms when no initial requests exist, ignoring `EventSource`/`WebSocket`/`text/event-stream`; opt out via `SEEK2MP4_NET_IDLE=0`). `document.fonts.ready` is awaited with a `min(10000, loadTimeout)` ms bound, `<img loading="lazy">` elements already in the DOM at load time (or created during `window.ready`) are flipped to `loading="eager"` and `decode()`-awaited (5 s cap; opt out via `SEEK2MP4_EAGER_IMAGES=0`), and failed subresources (HTTP `>= 400` or network errors) emit warnings to stderr, `RenderResult.warnings`, and `--stats`. Images dynamically inserted with `loading="lazy"` or new `src` *during* capture frames are not retroactively awaited — preload them in `window.ready` or await `img.decode()` inside an `async window.seek(t)`. `canvas.toBlob()`, `OffscreenCanvas.convertToBlob()`, and `requestIdleCallback()` are accelerated both inside `window.ready` and during `window.seek(t)` without offscreen idle-task stalls.
5. No DOM element IDs are required.
6. **No side effects on load.** Each parallel worker loads the page independently, and a page that cannot rewind may be loaded more than once (with `--click` running again on each load). Do not point seek2mp4 at a live app endpoint that writes to a server on load or click; to record a live or signed-in app session, use Playwright's video recording instead.

## Pages without `window.seek`

With the default `--seek auto`, seek2mp4 adapts, in this order:

- a `window.__fx` bridge ([player pages](#player-pages-window__fx));
- a Remotion bundle, or a page exposing `window.remotion_setFrame(frame)` ([Remotion](#remotion));
- HyperFrames: `window.__hf.seek` / `window.seekTo`, or a composition's `window.__timelines` ([HyperFrames](#hyperframes));
- virtual time, if the page calls `requestAnimationFrame`, `setTimeout`, or `setInterval` ([virtual time](#pages-without-windowseek-virtual-time));
- HTML5 `<video>` elements, decoded sequentially on the GPU ([`<video>` on a page](#video-on-a-page));
- CSS / Web Animations (WAAPI), honoring `playbackRate` (including negative rates / `reverse()`), `startTime`, and `delay`, while leaving scroll-driven (`ScrollTimeline` / `ViewTimeline`) animations driven by scroll position;
- SVG SMIL (`<animate>`, `<animateTransform>`, `<animateMotion>`, `<set>`), including standalone SMIL pages, nested `<svg>` roots, and dynamically inserted `<svg>` elements.

A page with none of these fails loudly after a 3 s grace period (reporting detected signals and any JS errors) unless `--allow-static` is passed. Force one adapter with `--seek custom|media|remotion|hyperframes|fx-bridge|virtual-time`.

A render also stops with an error when Chromium loses the WebGL or 2D context of a canvas (the GPU process or the driver restarted, or the page opened more than 16 WebGL contexts), because that canvas would be blank from then on. Contexts the page releases itself do not count. Canvases drawn inside a web worker are not watched.

### Player pages (`window.__fx`)

Some pages are players: a `requestAnimationFrame` loop that only moves time while playing, with play/pause controls. Virtual time cannot drive them, since nothing plays during a render. A player can publish a bridge:

```js
window.__fx = { bridge: 1, ready: false, duration: 24, fps: 60 };        // while loading
// after async init (fonts, assets):
window.__fx = { bridge: 1, ready: true, duration: 24, fps: 60, seek: setT, play, pause };
```

With `--seek auto` (or `--seek fx-bridge`), seek2mp4 waits until `__fx.ready === true`, like it waits for `window.ready` (timers run, the page clock stays at 0, bounded by `--load-timeout`), then renders each frame through `__fx.seek(t)`. `seek` must be a pure function of `t`, as for `window.seek`. The CLI takes `--duration` and `--fps` from `__fx` when they are left out (one extra page load). `--query render=1` adds a query string to the entry URL, local files included, for pages that hide their dev UI in render mode.

### Player pages without a seek API

Many generated "video" pages are players: a `<canvas>` inside a frame with ▶ / scrubber / export buttons, and a `requestAnimationFrame` loop that only moves its clock while playing. Two options render them as they are:

```bash
seek2mp4 render player.html -o out.mp4 --element "#stage" --fps 60 --duration 60
```

- **`--element <selector>`** renders that element alone. It is pinned over the whole frame and everything else on the page is hidden. Its ancestors lose the properties that would trap or restyle it (`transform`, `filter`, `backdrop-filter`, `opacity`, `clip-path`, ...). A `<canvas>`, `<video>` or `<img>` keeps its aspect ratio (letterboxed on black). Without `--width`/`--height`, the CLI takes the element's own size: the `width`/`height` attributes of a canvas, the intrinsic size of a video or image, or the laid-out box of anything else (one extra page load).
- **The play button.** With `--seek auto`, when the page has no seek API and runs on virtual time, seek2mp4 clicks a lone play control (a button whose label starts with `▶`, or reads "Play", "Start", "Phát", "Bắt đầu") at time 0, before the first frame, and says so on stderr. Pause, replay, record and export buttons are never pressed, and nothing is pressed when two controls match. `--click <selector>` (repeatable, clicked in order) chooses the controls instead; `--click none` turns the automatic click off.

The page's clock then runs on virtual time, so the render is deterministic and byte-identical across worker counts. A player that measures its first `dt` from the frame after the click (`if (!lastTs) lastTs = ts`) starts one frame late, as it does in a browser. Sound the page makes with Web Audio is not recorded.

### `<video>` on a page

On any page that is not a HyperFrames composition, seek2mp4 decodes each clip itself and shows its frames on a `<canvas>` right after the hidden `<video>`:

- **It stays part of the page.** A caption, a frame or a tape that lies on the clip stays on it, and the clip moves, turns, fades and is cut off with the elements around it.
- **A clip your code does not seek shows the time of the film,** from its first frame at 0. A later `play()` does not change that.
- **A clip your code seeks** (`video.currentTime = s`) shows that time, whether or not `window.seek(t)` waits for `seeked`. The code may use dozens of clips, make a `<video>` when it needs one, or give it another `src`.
- **The extra element counts in CSS:** `video + .caption` and `:last-child` can stop matching. Use a class, or `video ~ .caption`.
- **In plain block layout,** something that overlaps the clip only through a negative margin needs `position: relative` to stay on top. Grid and flex items do not.

On NVIDIA GPUs, a page that shows one local MP4 and nothing else (no script, no animation) skips Chromium for the picture ([internals](internals.md#native-video-decoding-nvdec)).

### Pages without `window.seek` (virtual time)

Ordinary web animation pages that do not define `window.seek(t)` are driven by a deterministic preload virtual-time shim (`electron/virtual-time.cjs`), installed before any page script executes so libraries that bind `Date.now` or `performance.now` at import time use the virtual clock.

**What is virtualized:**
- `performance.now()`, `Date` (`new Date()`, `Date()`, `Date.now()`, preserving `Date.UTC`/`parse`/`instanceof`), `requestAnimationFrame` timestamps, `requestIdleCallback`, and `DocumentTimeline.prototype.currentTime` all advance in lockstep by `1000 / (fps * subframes)` ms per step. With motion blur and a `--shutter` below 1 the steps are 2 to 4 times finer (2 at the default 0.5), so that every subframe shows its own instant (with a shutter below 0.25, neighbouring subframes can still share one).
- `setTimeout` (`delay > 0`) and `setInterval` are queued on a virtual timer heap and fired in deadline order with microtask draining between callbacks (`setTimeout(fn, 0)` runs natively during page bootstrap so frameworks finish mounting).
- `MessageChannel` macrotasks are yielded before paint when the page instantiates `MessageChannel` (e.g. React 19 Scheduler).
- CSS animations/transitions and `Element.prototype.animate()` on `document.timeline` are tracked by birth time and seeked to `(t - birth) * playbackRate` (including negative rates / `reverse()` and explicit `startTime`); CSS Scroll-Driven Animations (`animation-timeline: scroll()/view()`) are skipped so they stay driven by scroll position (both in `window.seek` and virtual-time modes). During multi-worker fast-forward, microtasks are drained when `Element.prototype.animate` or `queueMicrotask` is used (delivering WAAPI `.finished`/`onfinish` and Motion One keyframe resolvers), and crossed CSS `transitionrun`/`transitionstart`/`transitionend` and `animationstart`/`animationiteration`/`animationend` events are synthesized at exact virtual timestamps.
- SVG SMIL (`<animate>`, `<animateTransform>`, `<animateMotion>`, `<set>`, including nested `<svg>` roots and elements added during playback) are paused and seeked via `setCurrentTime(t)` on every frame.
- View Transitions (`document.startViewTransition()`) are supported: seek2mp4 isolates its internal frame markers (`#__mk` / `#__mk2`) from the root view-transition snapshot and hides marker pseudo-animations from `document.getAnimations()`.
- `<audio>` elements (`play`, `pause`, `currentTime`, `paused`, `ended`, `timeupdate`, `playbackRate`) and `AudioContext.currentTime` (excluding `OfflineAudioContext`) are virtualized against virtual time so audio-synced visuals and Howler (HTML5 and WebAudio modes) stay locked to the capture timeline across workers (opt out via `SEEK2MP4_VIRTUAL_AUDIO=0`). Web Audio synthesis/DSP (`AudioContext` / `AnalyserNode`) still runs on Chromium's real-time audio clock and emits a non-fatal warning to stderr, `RenderResult.warnings`, and `--stats`.
- `<video>` elements (visible, `display: none`, or created in JS without attaching to the DOM, including multiple videos) are seeked **before** the virtual-time step and before `window.seek(t)`, and pixel reads via Canvas 2D (`drawImage`, `createPattern`), `createImageBitmap()`, WebGL 1/2 (`texImage2D`, `texSubImage2D`, `texImage3D`, `texSubImage3D`), and WebGPU (`copyExternalImageToTexture`, `importExternalTexture`) are redirected to the active decoded WebCodecs `VideoFrame` (opt out via `SEEK2MP4_VIDEO_SOURCE_REDIRECT=0`). See [`<video>` on a page](#video-on-a-page).
- `document.hidden = false`, `document.visibilityState = 'visible'`, and a seeded PRNG (`sfc32` for `Math.random`, `crypto.getRandomValues`, `crypto.randomUUID`, opt out via `SEEK2MP4_SEED_RANDOM=0`) are always active.

**Verified libraries:**
- GSAP `3.15.1`
- React `19.3.1` + Framer Motion `15.0.3`
- Three.js `0.187.0` (`Clock` / `Timer`)
- Lottie-web `5.13.0`
- PixiJS `8.23.0` (`Ticker`)
- Anime.js `5.0.1`
- Plain Canvas 2D rAF, JS-toggled CSS `@keyframes`, and timer-driven slides

**Limits:**
- Time inside Web Workers / `OffscreenCanvas` workers and `AudioContext.currentTime` is not virtualized.
- Transient `IntersectionObserver` / `ResizeObserver` callbacks triggered only during the fast-forward window before a parallel worker's segment starts are not fired during JS fast-forward (Blink only dispatches IO/RO notifications on rendering lifecycle frames). When a virtual-time page constructs an `IntersectionObserver` or `ResizeObserver` with `--workers > 1`, seek2mp4 emits a one-line warning on `stderr` and in `--stats`; pass `--workers 1` if observer-driven state diverges across workers.

- Parallel workers fast-forward from `t = 0` to their segment start `t0`. Terminal 2D/WebGL draws are skipped during fast-forward (~10–15 ms per second of skipped video); pixel read-back (`getImageData`, `readPixels`, `toDataURL`, `toBlob`), canvas-to-canvas draws, non-null WebGL framebuffers, or trail canvases that never clear automatically disable draw-skipping for correctness.
- `Date.now()` returns integer milliseconds; with `--subframes > 1`, sub-millisecond steps may share an integer `Date.now()` value.
- Stateful virtual-time pages cannot rewind. When Chromium drops a frame the page has already stepped past (it happens on a busy machine), the worker loads the page again, steps it from the start of the segment to that frame and goes on; the video is byte-identical. `pageReplays` in `segmentStats` counts it. After the second loss in one segment the page runs one frame at a time.
- The same happens to every page, `window.seek` or not, when Chromium's GPU process dies (a crash, a driver reset), because all its canvases are blank from then on. The third death within an hour fails the render: Chromium then stops using the GPU. A canvas that loses its context while the GPU process lives also fails it, because nothing tells which frames were still good.

**Fail-loud and `--allow-static`:**
- Uncaught JS errors and unhandled promise rejections are captured from line 1. If a page throws before starting any animation, render fails immediately (< 2 s) with the error message and source location.
- If a page has no `window.seek`, no rAF/timers, no WAAPI, and no `<video>`, render fails loudly with the detected signals. Pass `--allow-static` (or `allowStatic: true`) to render a static page intentionally.
- If virtual time drives the page but every frame comes out identical (for example a player that waits for play and has no single play button to click), the render fails with `STATIC_OUTPUT` and writes no file: pass `--click <selector>` for its play control, expose `window.seek(t)` or a `window.__fx` bridge, or pass `--allow-static` if a still video is intended. The check hashes every source frame before encoding, so a page that starts moving late is not affected. It runs on every encode path: with Direct NVENC and Media Foundation the frames never leave the GPU, so a compute shader hashes each one there until two differ.

### Remotion

Render the `index.html` of a bundle (`npx remotion bundle` writes it to `build/`):

```
seek2mp4 render build/index.html -o out.mp4 --composition HelloWorld --width 1920 --height 1080 --fps 30 --duration 5
```

seek2mp4 drives the bundle the way `@remotion/renderer` does: it sets the render globals before the bundle runs (so the bundle does not boot the Studio), evaluates the compositions, runs `calculateMetadata()`, and before each frame waits until every `delayRender()` is released, React has committed the frame and its fonts are loaded.

- `--composition <id>` picks the composition; it can be left out when the bundle has only one. `--props <json|file.json>` sets input props (merged over `defaultProps`, like `remotion render --props`). API: `remotion: { composition, props }`.
- `--width`/`--height` must match the composition; the error message gives its size, fps and frame count. `--fps` may differ: output frame `t` shows composition frame `floor(t * compositionFps)`.
- Checked against `npx remotion render` on the HelloWorld template (Remotion 4.0.550): every frame matches the same composition frame. State set in effects, `useDeferredValue` and slow components were checked with React 18.3 and 19.2. Remotion's headless Chrome draws generic `monospace` text in Courier New, seek2mp4 (like desktop Chrome) in Consolas.
- Not supported: `<OffthreadVideo>` (it needs Remotion's frame server) and page audio. `staticFile()` assets load from `file://`, which covers images and fonts but not `fetch()`. For an `http(s)` entry, pass `--seek remotion`: auto-detection reads the local `index.html`.

### HyperFrames

Render a project's `index.html` directly, whether it is one file or has scenes in `compositions/*.html`:

```sh
seek2mp4 render my-video/index.html -o out.mp4 --width 1920 --height 1080 --fps 30 --duration 42 --audio auto
```

seek2mp4 does not load HyperFrames' runtime. `electron/hyperframes.cjs` does its work with the same rules, and the parts whose numbers have to match exactly (clip windows, speed ramps, color grading, effects, audio effects) are HyperFrames' own code, built into `electron/vendor/`:

- **Scene files.** Every `data-composition-src` host gets its scene's markup, CSS and scripts, nested scenes included. Scenes may share ids and class names: a scene's CSS, `document`, `window.__timelines` and `gsap` selectors only reach its own host. `../assets/x.png` counts from the scene file, `assets/x.png` from the project. Render the `index.html`; a scene file alone is refused.
- **Time.** Each GSAP timeline in `window.__timelines` runs on the clock of its composition. `data-start` is a number or a reference (`"intro"`, `"intro + 0.5"`) and counts from the start of the composition the element is in. A timed parent that is not a composition adds nothing. An element with `data-start` is visible from there for `data-duration` seconds (or to `data-end`).
- **Media.** `<video data-start>` is decoded frame-accurately and drawn in its own place, so text can lie over it; `data-media-start`, `data-playback-rate`, speed ramps and `loop` work. MP4 (fragmented and rotated files too), WebM and Matroska clips are read directly, transparent WebM included. A film may be cut out of one long recording with dozens of `<video>` elements: the file is read by its index, a frame when it is needed, so neither its size nor the number of cuts has to fit in memory. A clip Chromium cannot play (ProRes, DNxHD, MPEG-2, AVI; HEVC on the CPU backend) is converted once with ffmpeg before the render, when its name is in the HTML. An animated GIF, WebP, PNG or AVIF in an `<img>` follows the film, not the clock of the browser. Media on other servers is downloaded once before the render.
- **Sound.** `--audio auto` mixes every `<audio>` and unmuted `<video>` clip into one AAC track (needs ffmpeg): volume, fades, offsets, speed, `data-automation` lanes, `data-fx-chain` effects, `hf-audio-group`, effects on the root, and volume that a timeline or script changes. Without `--audio` the output is silent and seek2mp4 says so.
- **Looks.** `data-color-grading`, `data-vfx-chain`, `data-motion-blur`, Studio's custom eases, what was moved, resized or turned by hand in Studio, and the shader transitions of `@hyperframes/shader-transitions`.
- **Also driven:** CSS animations, Web Animations, Lottie (`lottie-web`, or players in `window.__hfLottie`), anime.js, and `hf-seek` listeners (three.js, WebGPU). `window.__hf.buildReady` promises are awaited before the first frame. Variables: `--variables '{"title":"Hi"}'` (or a JSON file), `data-composition-variables`, `data-variable-values`, `getVariables()`, `data-var-text`, `data-var-src`, and `var(--id)`.

A clip that is missing or cannot be played, a missing scene file, a scene script that throws, a scene that registers no timeline within 5 s, a failed `buildReady` promise or a film in which nothing is ever drawn fails the render (`--allow-static` accepts the last one, and turns a clip that cannot be shown into a warning).

**Fonts:** as in HyperFrames, web fonts that a composition names in its HTML files without an `@font-face` come from Google Fonts (not those that only a linked `.css` file names), and a font list that starts with a generic family (`sans-serif`, `system-ui`, `monospace`...) gets Inter in front. Each font comes as one file with the characters of the project, also for a Google Fonts link in the page, so that accented words (Vietnamese) keep their kerning and lines break where HyperFrames breaks them. The names of the fonts and the set of characters the project uses go to Google in the request; the files are kept, so later renders work offline. To avoid the request, declare the fonts with `@font-face` and a local file. A warning lists fonts that could not be found.

**Different from HyperFrames:** the output is SDR H.264 also for HDR sources; there is no alpha (WebM, ProRes) or GIF output; speed ramps in the sound use another time stretch (ffmpeg's `atempo`), with the same timing and loudness; the noise blocks of a shader transition such as `glitch` can fall elsewhere; the `box-shadow` of a `<video>` is drawn; `monospace` on Windows is Consolas, as in Chrome, where `hyperframes render` draws Courier New.

Checked on Windows (RTX 3060 Laptop GPU) against `hyperframes render` 0.10.60 on the same machine, with HyperFrames' own test projects and catalog: eleven template films, compared frame by frame at their own frame rate, have a lowest PSNR of 27-43 dB each and a median of 30-48 dB. The two lowest have a `<video>` with a `box-shadow`, which HyperFrames loses and seek2mp4 draws. Audio with volume lanes, effects, groups and scripted volume has the same timing, with a difference of -51 to -85 dB. Of the 213 catalog blocks, 209 render (not compared); three are scene files without an `index.html`, one lacks an image in the repository. Clips were checked against `hyperframes render` 0.10.63 on 39 small pages (codecs, containers, trims, speeds, loops, GIF, and the kinds of page below): on 37 of them every output frame shows the same source frame. With a 29.97 fps clip in a 30 fps film the two round some frames differently (45 of 150), and on the page that draws its clip into a canvas HyperFrames shows no picture.

**Pages that move themselves:**

- **HyperFrames' runtime in a `<script src>`:** seek2mp4 takes it out before it runs, as `hyperframes render` does, and drives the page like any other.
- **`window.seek(t)`:** runs after the scenes, the timelines and the clips are in place. It may call `__hf.seek` or `__player.renderSeek`; they have nothing left to do.
- **`window.__hf.seek(t)`, or a runtime that comes with a module or a bundle:** that seek moves the page, and seek2mp4 places the frames of its clips by `data-start` and the other attributes.

## Determinism

seek2mp4 guarantees timing and keeps exact pixels only where they are free. Timing: frame N always shows the instant N / fps, because the page runs on a virtual clock; no frame is dropped or repeated however busy the machine is, and that is what lets a render be cut into segments for parallel workers. Pixels: where exact bytes would cost speed and the difference is below what the eye can see (about 47 dB PSNR and up), the faster path wins. `--nvof` is the clearest case: it synthesizes blur from one capture per frame and matches real 8-subframe blur at 48 dB, at about twice the speed of `--subframes 8`.

Output is split into fixed-length segments starting from frame 0, independent of `--workers`. Fixed Chromium raster flags, seeded dithering, per-segment Skia GPU text-atlas purging (when large > 160 px Canvas 2D text is drawn) and fixed encoder threading give **byte-identical MP4s across runs and across worker counts** for light DOM, GPU Canvas 2D, WebGL and `<video>` pages.

The same bytes are the default, not a promise for every page and machine. The test suite asks for the same picture: when the bytes differ, it compares every frame, its time and the sound, and accepts only differences nobody can see (`test/same-picture.mjs`).

Limits (measured on Electron 45 / Chromium 156):

- This holds on one machine with the same GPU, driver, Electron and ffmpeg build. A different driver or encoder build can produce different bytes.
- **Intel HD Graphics 630 (Windows GPU path): capture is not always repeatable.** On the one Intel iGPU tested (i3-7100T, driver 31.0.101.2135), GPU rasterization drew a small block in the wrong place in about 1 frame in 400 of `dom-motion`: about 8x5 pixels in the colour of the page's title text, near the edge of the moving card (up to 220 grey levels off, 40–50 pixels), in a different frame on each run. It was seen with QSV and with lossless x264, and not at all without GPU rasterization or on the CPU backend. Since 0.2.5, seek2mp4 turns GPU rasterization off on Intel GPUs, which was also faster there (`SEEK2MP4_GPU_RASTER=1` turns it back on). Without it the blocks are gone, but runs still do not always give the same bytes: `dom-motion` 6 s gave the same file in 42 of 45 runs through ffmpeg (QSV and x264, 1 and 2 workers, seek2mp4 0.2.3), and `dom-motion` 12 s in 13 of 14 runs through ffmpeg QSV and 20 of 29 through Direct QuickSync; the 15 s canvas reel of `seek2mp4 bench` differed in each of 3 runs in 0.2.5. In each run that differed, one to three captured frames differed by about one grey level (54.9–60 dB PSNR) before they reached the encoder, which carried the difference to the next keyframe; the cause is not known yet. Newer Intel GPUs and AMD GPUs have not been checked.
- **AMD Radeon RX 9060 XT (Windows GPU path): cold renders are not always repeatable.** `canvas-reel` 15 s sometimes gave a different file, mostly on a cold start and also with the default 4 workers: about 100–5,000 pixels on a few frames just after a segment starts, at most 8–19 levels off, which is not visible. The cause is not known yet ([r67](research/rounds/r67.md)).
- **`canvas-reel` on NVIDIA too, on a busy machine.** On an RTX 3060 Laptop with other programs running, some renders of the same 15 s page gave a different file: the difference starts in one small block of a frame (2–6 levels) and spreads through the following frames until the next keyframe, which is not visible. 0.2.9 does the same, down to the same alternative file, and it also happens with `SEEK2MP4_COOP_STEAL=0`.
- **Heavy DOM/SVG and CSS-filter pages** can differ by about 1 grey level at anti-aliased edges between worker counts (PSNR ≥ 50 dB, visually indistinguishable) because Chromium's GPU rasterizer (Skia Ganesh) caches paths, tiles and glyphs per process. On the 5-page benchmark corpus, `dom-motion`, `webgl` and `canvas-reel` are byte-identical across runs and worker counts (except as described above for `canvas-reel`); `motion-dom` (min 50.95 dB) and `effects` (min 50.83 dB) stay above 50 dB.
- **When a worker helps with another's segment (Windows GPU path).** A worker that finishes early renders the end of a slow segment, and where the split falls depends on timing. Up to 0.2.9 such frames could show moving text a fraction of a pixel off, with or without blur, so a busy machine gave a different file on many runs. The helper now builds its layers at the segment's first frame, as the segment's own worker does: on a busy RTX 3060 Laptop, `dom-motion` 6 s gave the usual file 9 times out of 9 instead of 1 out of 9, and with `--subframes 8` the same file as without help (3 out of 3). `SEEK2MP4_COOP_STEAL=0` turns the helping off.
- **Canvas 2D text with a variable-font weight that changes every frame**, on the CPU backend, depends on what the worker drew before, so it can differ between worker counts. In `examples/intro`, the `MP4` letters morph from weight 900 to 140 and back: the frames of that morph differ between 1 and 4 workers (PSNR 71 dB over the whole video, 50 dB on the worst frame), and the same 2 s rendered alone with 2 workers gave one of two results depending on which worker drew which segment. With a fixed weight the bytes are the same, and the pages in the test suite (fixed weights) give the same bytes across worker counts. The cause is not known yet; Chromium's font caches are the first suspect.
- **With `--graphite`**, output is not byte-repeatable across runs on heavy DOM/SVG, CSS-filter or canvas pages (run-to-run PSNR ≥ 47 dB on canvas, ≥ 50 dB on heavy DOM); `webgl` and light `dom-motion` remain byte-identical within Graphite.
- `--segment-seconds auto` derives the segment length from the worker count. Its output is repeatable for a given `--workers`, but not identical across worker counts.
- The page breaks determinism if it uses `Date.now()`, unseeded `Math.random()`, wall-clock CSS animations, or assets that load after `window.ready`.

## Local files

A page opened from a file can read any file you can read, through `fetch()`, `XMLHttpRequest`, an `<iframe>` or a worker: Electron allows it, and Chromium does not. A script that such a page loads from the web could read your private files and send them away. seek2mp4 keeps this by default, so that no project breaks, and a render warns once when a page reads the contents of a file outside its project. Images, video, fonts and scripts load from anywhere, without a warning.

With `--strict-files` (`strictFiles: true` in the API), a page opened from a file loads only the files of its project, as a local web server would serve them. That holds while the CLI first opens the page to read `--duration`, `--fps` or the size of `--element` too, and seek2mp4's own readers of HyperFrames scenes, `<video>` clips and `--audio auto` sounds read no other file for it. Use it for pages that you did not write.

- The project is the folder of the entry file, the nearest folder above it that holds `package.json` or `hyperframes.json`, or above that the root of a workspace (`pnpm-workspace.yaml`, a `package.json` with `workspaces`, `.git`), so that a package of a monorepo loads from the root's `node_modules`. It is never your home folder, a folder above it or the temp folder itself: a page kept right in such a folder gets only the files beside it that are not hidden, and no subfolder.
- Every file inside the project can be loaded, hidden ones included (`.env`, `.git`, `.npmrc`). Keep secrets out of the folder of a page that you did not write, or give such a page a folder of its own.
- A file reached through a symbolic link counts where the link leads. pnpm's links into `node_modules/.pnpm` stay in the workspace; a package linked with `npm link` from elsewhere does not.
- seek2mp4's own files and the copies it makes for this render are always allowed.
- `SEEK2MP4_PAGE_FILES` adds folders, separated as in `PATH` (`:`, or `;` on Windows).

**Network shares are never loaded**, with or without `--strict-files`: a page, a clip, a sound or the entry itself at `\\server\share\…`, `//server/…`, `file://server/…` or `\\?\UNC\…`, or reached through a symbolic link or junction that leads to one. On Windows, opening such a file can send your Windows login (an NTLM hash) to that computer, so a page that names one could collect it. The render warns and goes on without the file, or stops when the entry is on a share. Copy the project to a local drive. A drive letter that you mapped to a share yourself (`Z:`) is not recognised and still loads. A `file:` address that seek2mp4 cannot check, such as one with an encoded slash (`%2F`, `%5C`), is not loaded either.

A page served over `http(s)` loads no local file in either case, as in Chromium. With `--audio auto`, the sound of a HyperFrames page from a server comes only from that server.

## Fonts and caching between renders

Chromium's HTTP, script code and GPU shader caches persist between renders in `%LOCALAPPDATA%\seek2mp4\chromium-cache`, so remote assets are not downloaded again and shaders are not recompiled. Each render still starts with a fresh profile: cookies, storage and service workers do not carry over.

- `SEEK2MP4_CACHE_DIR=<dir>` moves the cache; `SEEK2MP4_CACHE_DIR=off` disables it.
- Deleting the folder is safe when no render is running.

Google Fonts can make renders differ. For the same CSS URL, Google sometimes returns a different font file. In about 1 in 20 renders of an earlier version of `examples/motion-reel` (which loaded Archivo from Google Fonts) that downloaded the fonts, one worker got a different Archivo file, which moved a few glyphs by 1/64 px. The cache keeps repeated renders on one machine identical for 24 hours (and up to 7 more days while the CSS is revalidated). **For byte-identical output on every machine, serve fonts as files next to the page.**

## Layout and performance caveats

- **Viewport height (`vh`):** the offscreen window is `width x (height + 1)`, with a 1-pixel marker row at `y = height`. seek2mp4 constrains `html` to `width x height` and makes it `position: relative`, so `position: absolute` boxes without a positioned ancestor (`inset: 0`, `bottom: ...`, `height: 100%`) are laid out against exactly `width x height`. The viewport itself stays one pixel taller: CSS `100vh` and `position: fixed` boxes anchored to the bottom see `height + 1`. Size root layouts with `100%` or `position: absolute` instead.
- **DPR** is always 1.
- **Linux x64, CPU backend:** a page with a GIF or another animated image, a `<video>`, an iframe, a canvas drawn in a worker, or an open modal dialog, popover or view transition is captured the slower way, without the shared-memory speed-up of [the CPU backend](cpu-backend.md#shared-memory-capture-linux-x64). The output is correct either way; `--stats` shows how many segments used the fast one.
- **Thousands of Canvas 2D strokes per frame:** Chromium's Skia Ganesh tessellates Canvas 2D paths (especially round-cap `stroke()` of many segments) on the CPU, on one GPU-process thread per worker, and more workers barely help because the CPU loses turbo clock under load. On the bundled reel the 9,000-particle scene costs 30–38 ms/frame and dominates the render. Draw large particle fields with WebGL instead (the reel's own WebGL path renders the same 15 s in 7.4 s instead of 14.4 s on one worker, byte-identical across worker counts), or pass `--graphite` (about 2.5x faster, but not byte-repeatable; see options).
- **Canvas 2D color emoji at fractional coordinates:** on Windows Chromium/Skia Ganesh, calling `ctx.fillText()` with color emoji (DirectWrite COLR glyphs, e.g. `Segoe UI Emoji` ZWJ sequences) at changing fractional `x`/`y` coordinates misses Skia's glyph strike cache every frame (~32 ms/frame vs ~1.5 ms/frame, an ~8× slowdown). Round Canvas 2D emoji draw coordinates to integers (`ctx.fillText(emoji, Math.round(x), Math.round(y))`) or animate emoji in DOM elements (`transform: translate3d(...)`) for full speed. seek2mp4 intentionally does not alter page draw coordinates.

## Example pages

`examples/` ships with seek2mp4:

- `motion-reel/index.html`: a 15 s 1080p60 motion reel drawn on canvas 2D by `window.seek(t)` (kinetic type, 9,000 particles, a 3D mesh, charts), with embedded fonts. `--audio` takes its soundtrack from `soundtrack.m4a`. It is the default `seek2mp4 bench` workload. Add `--subframes 8` or `--nvof` for motion blur.
- `intro/index.html`: the 42.5 s 1080p60 explainer at the top of the README, drawn on canvas 2D by `window.seek(t)` with the same fonts and toolkit as the reel. The scenes are choreographed on a 17 s scene clock; an edit list plays them in another order (speed and motion blur first, the mechanism after), and a smoothed time map plays that clock slower where there is text to read. Shake and flashes decay in real time, so they keep their snap. The motion blur scene draws one half from the frame time and the other from the subframe time, so `--subframes 8` blurs only the right half. Render it with `--width 1920 --height 1080 --fps 60 --duration 42.5 --subframes 8`.
- `dom-motion.html`: synthetic DOM/CSS motion, good for testing motion blur.
- `canvas.html`: synthetic Canvas 2D drawing.
