# Changelog

Each release on npm has a section here, newest first. The release workflow publishes a version only when this file has a `## <version>` section for it, and uses that section as the GitHub release notes.

## 0.2.13 - 2027-01-02

A security release: releases wait for human 2FA approval on npm, a page from the web gets no file of this computer into the sound, the EGL vendor file on Linux is private, network shares are blocked, and a new `--strict-files` keeps a local page to the files of its project.

- **Releases wait for a person.** A version is built and tested on GitHub, and reaches npm users only after the maintainer has approved it with a second factor (`docs/security-standard.md`).
- **`--strict-files`** (`strictFiles` in the API and the daemon): a page opened from a file loads only the files of its project, through Chromium and through seek2mp4's readers of scenes, clips and `--audio auto` sounds, also while the CLI first opens the page to read `--duration`, `--fps` or an `--element` size. In `createRenderer()`, it is set for the whole renderer (create another renderer to change it), and the daemon keeps a separate pool for each setting. Files inside the project, hidden ones included, stay readable. The project is the folder of the entry file, the nearest folder above it with `package.json` or `hyperframes.json`, or above that the root of a workspace (`pnpm-workspace.yaml`, `package.json` with `workspaces`, `.git`), never your home folder or the temp folder itself. `SEEK2MP4_PAGE_FILES` adds folders (`docs/pages.md`, "Local files").
- **A page from the web gets no local sound or clip** in HyperFrames, and the warning about it no longer repeats what the page wrote.
- **A page opens no window and saves no file.** `window.open()` gives `null` during a render, and a download is dropped.
- **`--format fmp4`**: a failed render leaves the video that was at the output path before, and never removes a device or a pipe.
- **Damaged MP4 and M4A files** with impossible sample counts end with a clear error instead of using up the memory.
- **The daemon and worker pool** drop connections that send without end or never say who they are, and use constant-time token comparison (`crypto.timingSafeEqual`). On Linux and macOS, the default Chromium cache folder and each `set-N` subfolder are tightened to `0700`; a folder set through `SEEK2MP4_CACHE_DIR` keeps its permissions (refused only if owned by neither you nor root, or world-writable without the sticky bit, with a warning).
- **Linux: the EGL vendor file** goes into a new folder for each process that only you can open, removed at exit.
- **Linux: WebGL pages render when `DISPLAY` names an X server that is gone** (#36, by @SagLe26), for example after a closed SSH session. They used to stop with "WebGL2 unavailable" on the CPU backend.
- **Warnings** show what a page wrote without control characters.
- **Windows:** `taskkill`, `tasklist`, `reg` and the GPU driver's DLLs are taken from the system folder only.
- `setup` on Linux suggests the Node.js snap, no longer a script that is downloaded and run as root.

**Please update:** in 0.2.12 and earlier, a HyperFrames page served over `http(s)` and rendered with `--audio auto` could name a local sound or video file and get it into the output. On Linux, the EGL vendor file that turns on GPU WebGL was written under a fixed name in the shared temp folder, where another user of the computer could choose the library it loads.

**Still true by default:** a page opened from a file can read any file you can read, through `fetch()`, `XMLHttpRequest`, an `<iframe>` or a worker, because Electron allows it and Chromium does not. A script that such a page loads from the web could read your private files and send them away. 0.2.13 keeps this behaviour, so that no project breaks, and warns once per render when a page reads a file outside its project. Render pages that you did not write with `--strict-files`.

**Check before you update:**

- A HyperFrames page served over `http(s)` gets no local sound file or clip. A sound named with a path from the root of the server (`/audio/a.wav`) is now read from that server.
- A render may print a new warning that the page read a file outside its project folder.
- **Network shares are no longer loaded**, with or without `--strict-files`: a page, clip or sound at `\\server\share`, `//server`, `file://server` or `\\?\UNC`, or behind a link or junction that leads there, and a `file:` address with an encoded slash. In 0.2.12 Chromium loaded them, and on Windows that could send your Windows login to any computer a page named. An entry on a share now stops with an error. Copy the project to a local drive; a drive letter that you mapped yourself still works.

## 0.2.12 - 2026-12-28

A security fix: a page reads a local file only when the page itself is a local file, and rendered pages get no permissions.

**Please update:** 0.2.11 and earlier let any page, including a page from the web, read local files through Node for HyperFrames scenes and `<video>` clips. Chromium does not allow that. A path on a network share could also send a Windows login to that host. Rendered pages also got Electron's default permissions: camera, microphone, location, notifications, and opening another program through a link.

**Check before you update:**

- A page served over `http(s)` can no longer load a local HyperFrames scene file or a local `<video>` clip through seek2mp4. Open the page as a local file, or serve those files over HTTP.

- **Local files only for a local page** (#31). Page code reads a local file through Node only when the page itself is a local file, and never from a network share. The Windows native video driver opens only clips of a local page on a local drive. A local page can still load any other local file through Chromium (see 0.2.13, `--strict-files`), and a page from the web could still name local sound files (fixed in 0.2.13).
- **No page permissions.** Rendered pages get no permissions, fullscreen aside.

## 0.2.11 - 2026-12-25

A security update of Chromium; pages with footage, and films cut with HyperFrames, come out right; an aborted render stops at any moment. Thanks to @SagLe26 for three pull requests in this release.

**Please update:** 0.2.10 and earlier bundle Electron 45.0.0, whose Chromium has a flaw that is used in attacks (CVE-2026-125350). seek2mp4 renders pages without Chromium's sandbox, so a malicious page could run code with your rights. Only render pages you trust, with this version too.

**Check before you update:**

- Pages with `<video>`: a clip is now drawn in its own place on the page, on a `<canvas>` right after the hidden `<video>`. CSS such as `video + .caption` or `:last-child` can stop matching (`docs/pages.md`, "`<video>` on a page").
- HyperFrames pages: a clip that is missing or cannot be played now fails the render. `--allow-static` turns that into a warning.

- **Electron 45.8.2** (was 45.0.0). Same speed and same picture on the four benchmark pages compared on an RTX 3060 Laptop.
- **Pages with `<video>` draw their clips in place.** A clip used to lie over the whole page: it covered text and frames on top of it, and did not turn, fade or move with the elements around it. On a page that seeks 24 clips itself, 0 of 192 frames are wrong now. A page with one clip that also runs `requestAnimationFrame` is about 7% slower, because it no longer uses the native decoder, which drew it wrong.
- **HyperFrames: films cut out of long footage.** Eleven editing projects were compared with `hyperframes render` 0.10.63, frame by frame and with their sound: cuts, speed ramps, picture in picture, a screen recording, vertical reels, phone footage, scene files, 159 real clips in one film, and three minutes with 86 cuts.
  - **Sound at the right time.** With ffmpeg 9.1, the sound of clips cut out of a video file could start at 0, all at once, with silence after it.
  - **Memory.** Every cut read its whole source file and kept a decoder. The 3-minute film needed more than 12 GB; it now renders in 53 s with 4.5 GB at most (RTX 3060 Laptop). Source files over 2 GB work.
  - **Many cuts.** The sound of about a hundred cuts or more failed on Windows with `ENAMETOOLONG`.
- **HyperFrames: more kinds of pages and clips.** Pages that bring HyperFrames' runtime or their own seek show their clips at the right time. WebM (transparent too), Matroska, fragmented and rotated MP4, and animated GIF, WebP, PNG and AVIF are read directly; ProRes, DNxHD, MPEG-2 and AVI are converted with ffmpeg first. What was moved, resized or turned by hand in Studio is kept.
- **No more half-made pictures.** When a page finishes a seek later (a `Promise`), Chromium could draw it half done, and that picture was taken for the frame before. Rare: 3 of 227 renders of one test page on a virtual Mac, 0 of 227 now.
- **A stall on busy machines** at the start of a segment ("no frame for 30 s") is found and repaired in one more case.
- **Abort works at any moment** (#15, by @SagLe26): while the workers start, when a segment ends, and before the output file is replaced.
- **ffmpeg's own message when it stops early** (#14, by @SagLe26), for example on a full disk. It used to end the whole Node process, or leave a video that was cut short.
- **Linux, opt-in: zero-copy rendering on Intel Arc** (#12, by @SagLe26) with `SEEK2MP4_ARC=1`, after building `native/arc` yourself. See `docs/cpu-backend.md`.

## 0.2.10 - 2026-12-24

HyperFrames projects render directly, with sound; AMD GPUs encode without leaving the GPU; transparent video for overlays; a faster CPU backend on Linux x64; GPU capture on macOS; motion blur that samples every subframe. Thanks to everyone who sent a pull request, a report or a measurement for this release: @kyozxx, @ndntran14, @neyako, @SagLe26 and @viettranx.

**Check before you update:**

- HyperFrames pages: `data-start` now counts from the composition an element is in, as in HyperFrames. It no longer adds up through timed parent elements, so a page written for the old rule renders differently.
- HyperFrames pages: a font list that starts with a generic family (`sans-serif`) gets Inter in front, also as in HyperFrames.
- The colours of some `<video>` sources (SD, or with colour tags) differ from 0.2.9.

- **AMD GPUs on Windows encode without leaving the GPU.** seek2mp4 now drives AMD's encoder directly (`amfrt64.dll`, installed with the driver) and writes the MP4 itself, so ffmpeg is no longer needed there. Against the path through ffmpeg that 0.2.9 used, cold, on a Radeon RX 9060 XT: `dom-motion` 6 s 1.86 → 0.90 s, `canvas-reel` 15 s 6.16 → about 4.2 s, with the same decoded picture. Research rounds 64 and 65 have the details.
  - If the driver's encoder cannot start, the render goes on through the driver's Media Foundation encoder, then through ffmpeg. `SEEK2MP4_AMF=0` and `SEEK2MP4_MF=0` skip the first two.
  - Measured on this one AMD card only. Cold renders of `canvas-reel` sometimes differed in a few pixels there (not visible; see `docs/pages.md`).
  - `--nvof` still needs an NVIDIA GPU; use `--subframes 8` for motion blur on AMD.
- **HyperFrames projects render directly.** `seek2mp4 render <project>/index.html --audio auto` draws what `hyperframes render` 0.10.60 draws, without flattening the project first: scene files (nested and repeated), relative `data-start`, `--variables`, `<video>` in its own layer, color grading, effects, motion blur and shader transitions. `--audio auto` mixes every clip with its volume changes, fades and effects, also for projects served over http(s). Of 19 HyperFrames test projects compared frame by frame, 18 are above the limit everywhere; in the other one HyperFrames loses the shadow of a `<video>`. HDR and GIF output are not covered. Bundled HyperFrames (Apache-2.0) and pretext (MIT) code is listed in `NOTICE`.
  - Fonts a composition names without loading them come from Google Fonts and are kept, so the font names and the characters used are sent to Google. Declare `@font-face` with local files to avoid that.
  - An empty film, a missing scene file or a failing scene script is now an error instead of a black video with exit code 0.
- **Transparent video** (#2, by @neyako). `--transparent` keeps the page's alpha for overlays and titles: ProRes 4444 `.mov` by default, VP9 `.webm` by name. It uses the CPU backend on every system.
- **Linux: VA-API encoding and WebGL on Mesa, both opt-in** (#2, by @neyako). `--encoder vaapi` encodes H.264 on Intel and AMD GPUs; `auto` never picks it. `SEEK2MP4_CPU_WEBGL=mesa` draws WebGL on the GPU through Mesa.
- **`--hold-frames`** (#2, by @neyako) repeats the last frame on the CPU backend when the page's `window.seek(t)` returns exactly `false`. Off by default.
- **Remotion: no more frames that show the previous frame** (#9, found and fixed by @ndntran14). seek2mp4 could capture a frame before React had committed it, without an error; a component that sets state in effects had up to 222 wrong frames of 240. It now waits until React has no pending work, `delayRender()` is released and the fonts are loaded. The page is black behind the composition, as in Remotion's own renders.
- **Renders go on when Chromium's GPU process dies.** The process or the driver can restart in the middle of a render; Chromium then blanks every canvas, and the render used to finish with blank frames and exit code 0. seek2mp4 now loads the page again and goes on from the first missing frame, and the video is the same byte for byte. After the third time within an hour it stops with an error. A canvas lost for another reason, such as a page with more than 16 WebGL contexts, is also an error now.
- **No more `cannot rewind from step N to M`.** On a busy machine Chromium can drop a frame, and pages without `window.seek` then failed. The page is now loaded again and stepped to the missing frame, with the same bytes.
- **The same file on a busy machine.** When one worker helped with the end of another's segment, moving text could land a fraction of a pixel off, and the bytes changed from run to run. On a busy RTX 3060 Laptop, `dom-motion` 6 s now gives the same file 9 times out of 9; before this fix it was 1 out of 9. `canvas-reel` can still differ now and then in a way you cannot see (`docs/pages.md`).
- **Windows: no more leftovers in the temp folder.** Now and then a finished `seek2mp4 render` left its browser profile (about 1 MB) in `%TEMP%`, and sometimes a `node.exe` that never ran. Folders named `seek2mp4-…` from earlier versions can be deleted when no render is running.
- **Node programs that call `render()` exit right away.** On a virtual Mac, a Chromium helper process that was slow to exit kept them alive for about 12 s. `close()` on a renderer now also rejects a render that is still running, instead of leaving it pending.
- **Runs from terminals that set `ELECTRON_RUN_AS_NODE`** (#2, by @neyako), such as the ones inside Electron-based editors.
- **Linux x64 reads frames straight from Chromium's shared memory.** Electron copies every software-rendered frame twice into new 8 MB buffers before seek2mp4 sees it. The CPU backend now reads the finished frame from the memory Chromium draws into, so both copies are gone; no patched Electron, native addon or extra privileges are needed. Output bytes are the same as with the old capture. On a 4 vCPU VM without a GPU, against 0.2.9 in the same session: `dom-motion` 1080x1920@60 6 s 5.19 → 3.72 s (2.2x faster than Playwright screenshots, was 1.5x), 2 s with 8-subframe blur 7.36 → 5.06 s (3.4x, was 2.4x). Pages that spend most of their time drawing themselves gain little: canvas reel 15 s 20.40 → 19.43 s, close to run-to-run noise. These times include the x264 and segment changes below; the new capture alone is worth 1.2x without blur and 1.4x with 8 subframes.
  - Pages with a GIF or another animated image, a `<video>`, an iframe, a canvas drawn in a worker, or an open modal dialog, popover or view transition go back to the old capture by themselves, because Chromium can redraw or cover them while a frame is being read. `--stats` prints how many segments used shared memory; `SEEK2MP4_SHM_CAPTURE=0` turns it off.
- **New libx264 settings on the CPU backend (Linux, macOS, Colab).** The default is now `superfast` with macroblock-tree rate control and a 10-frame lookahead instead of `veryfast`; `--preset fast` uses the same with `subme=0`, and `--preset quality` keeps `medium`. On the same source frames of 8 clips it takes 13–40% less CPU per frame, with files from 28% smaller to 7% larger and PSNR within -0.20 to +0.29 dB. The Windows GPU path is unchanged.
- **Shorter default segments on the CPU backend without blur:** `duration / 12`, kept within 1–2 s (was `duration / 6`), so that one slow part of a page does not leave the other workers idle at the end. Clips of 24 s or longer still get 2 s segments.
- **Linux writes the video once.** ffmpeg used to write segment files and then join them, which wrote the video four times. The encoded segments now stay in memory and go straight into the output file, as with Direct NVENC on Windows, with audio stored between them. In a 94 s render of a 2.4 GB file the disk received 2.43 GB instead of 7.27 GB. Short renders save only the joining time, because Linux never stored their segment files: `dom-motion` 6 s 3.22 → 3.02 s. The encoded frames and their times are unchanged. `SEEK2MP4_MUX=ffmpeg` goes back to segment files; macOS still uses them. (#6)
  - The video is written to a hidden `.part` file next to the output and renamed over it when the render finishes, so a render that fails leaves an existing file of the same name untouched.
- **Output bytes of the CPU backend differ from 0.2.9** because of these changes. They still do not depend on the worker count, apart from the known limits in `docs/pages.md`.
- **A page that calls `showModal()` renders.** The dialog's backdrop tinted the row seek2mp4 uses to recognize frames, so the render stalled for 30 s and failed. A test covers it on the CPU backend; the Windows GPU path shares the fix but has not been run with it yet.
- **`--encoder vt` on macOS (opt-in) encodes on the media engine without ffmpeg.** The IOSurface goes to Metal for YUV and motion blur, then to VideoToolbox, and seek2mp4 writes the MP4 itself. `auto` never picks it, so default output stays byte-identical. It needs `electron/mac-iosurface.node` and `electron/mac-vt.node`, which are not in the npm package yet: build them with `node scripts/build-mac-iosurface.mjs` and `node scripts/build-mac-vt.mjs`. `setup` checks it once they are built. An earlier version ran on an Apple M4 Max, measured by @viettranx: hardware encoding worked, and it was faster than libx264 with `--subframes 8` (2.65 s against 3.34 s for `dom-motion` 6 s) and slower on a light page without blur. The merged version has run only on a virtual Mac, whose hardware encoder comes and goes. `node bench/mac-probe.mjs` measures any Mac; `docs/research/macos.md` says what is still open. (#5)
- **macOS can capture frames from the GPU** (#1, by @kyozxx). Chromium composites on Metal, `electron/mac-iosurface.node` reads each frame from its IOSurface in unified memory, and ffmpeg gets its input through a real pipe instead of Node's stdin stream. On an M4 it was 1.4x to 1.9x faster than software compositing. The addon is not in the npm package yet, so a normal install keeps software compositing; build it with `node scripts/build-mac-iosurface.mjs` (see `docs/cpu-backend.md`). With the addon, output bytes differ from software compositing. `SEEK2MP4_MAC_GPU=0` and `SEEK2MP4_MAC_PIPE=0` turn the two parts off.
- **Motion blur samples every subframe at its own instant with virtual time** (#7, by @viettranx). The page clock moved one step per subframe, so a shutter below 1 rounded several samples to the same step: at the default shutter 0.5, 8 subframes landed on as few as 5 instants. The clock now takes up to 4 steps per subframe so that every sample is distinct. Virtual-time renders with `--subframes` and a shutter below 1 change their bytes, the default shutter included; shutter 1 is unchanged. A page that moves by counting `requestAnimationFrame` calls instead of reading the time now moves further per frame (16 calls per frame at shutter 0.5 with 8 subframes, was 8).
- **Hybrid laptops (Intel iGPU and NVIDIA) render after `setup --apply gpu-preference`** (#8, reported by @SagLe26 in #4). Windows picks the GPU per `.exe`, so `node.exe` saw the Intel GPU while Electron ran on the NVIDIA one, seek2mp4 planned the encoder for the wrong GPU, and the render failed at the end with `ENOENT ... seg-0000.mp4`. On a machine with two GPUs the capability check now runs inside seek2mp4's own Electron. A worker that has neither an encoder nor ffmpeg now stops at the first segment with a clear message. @SagLe26 confirmed the fix on the reported laptop, without the workaround.
- **`SEEK2MP4_ADAPTIVE_WORKERS=1` (experimental, Windows GPU path)** lets a long render add workers while it runs. Off by default: on the AMD card `canvas-reel` 60 s went from 7.26 to 6.31 s, but `motion-dom` 15 s got 6% slower.
- **Not measured yet:** Colab and a physical Mac with these changes. The Colab numbers in the docs are from 0.2.1. Measurements, rejected options and the rules that keep the new capture from tearing are in research round 61 of `docs/PERFORMANCE-RESEARCH.md`.

## 0.2.9 - 2026-12-21

AMD and Intel GPUs on Windows machines with leftover NVIDIA driver files.

- **Do not mistake leftover NVIDIA DLLs for Direct NVENC on non-NVIDIA GPUs.** On a Windows machine with an AMD Radeon RX 9060 XT and leftover `nvEncodeAPI64.dll` / `nvofapi64.dll` files (no usable NVIDIA device), the native addon reported `nvencAvailable: true` with `nvencEngines: 1` because loading `nvEncodeAPI64.dll` succeeded. `setup` and `render` then chose Direct NVENC on the AMD adapter, which produced no segments and failed with `ENOENT ... seg-0000.mp4`. Both the native addon (`queryCapabilities` and `hasNativeNvenc`) and TypeScript (`sanitizeNvencForVendor` for live and cached caps, plus `hasNativeNvencFast`) now only trust NVENC/NVOF when the render adapter vendor is NVIDIA (`0x10de`) or unknown (`0`). Hybrid machines keep their NVML device list so the `gpu-adapter` check still fires. A unit test covers non-NVIDIA vendor rejection (it failed before this change).

## 0.2.8 - 2026-12-20

View Transitions on a loaded machine.

- **View Transitions start on the same frame however busy the machine is.** Chromium starts the `::view-transition-*` animations at a rendering update of its own. When the request for the next frame came late (a loaded machine; seen on macOS CI with two workers), the animations started between two frames and were pinned to the previous frame's time, so the whole transition ran one frame early and two renders of the same page could differ. They now start at the next frame, as they did whenever the frame request came on time; renders that were not affected keep the same bytes. A test delays one frame request by 400 ms and requires the same bytes (it failed before this change). Research round 60 of `docs/PERFORMANCE-RESEARCH.md`.

## 0.2.7 - 2026-12-20

Repeatable libx264 output, and Windows with an Intel iGPU in the README chart.

- **libx264 writes the same bytes for the same frames.** x264's lookahead thread decides the frame types and QPs of the last frames of a segment depending on when it sees the end of input, so under CPU load the same frames now and then encoded to different bytes: 0–0.5% of encodes of a 30-frame segment on GitHub's Linux runners, and three different files in four renders of `dom-motion` 6 s with `--encoder x264` on an Intel i3-7100T. It broke byte-identical output across worker counts, and was the rare Linux CI failure of the `compositeTransforms:false` w=1/w=2 test (the frames handed to ffmpeg were identical; the encoder was not). seek2mp4 now runs libx264 with `-threads 3 -x264-params sync-lookahead=0`: 30,000 of 30,000 encodes under load gave the same bytes, and 4 of 4 renders on the i3-7100T. A unit test keeps the arguments.
  - **Speed:** whole renders on the CPU backend (Linux, macOS, Colab) are unchanged, since libx264 is not their bottleneck. Where it is (Windows without a hardware encoder, `--encoder x264`), encoding is 5–11% slower; `dom-motion` 6 s on the i3-7100T 9.17 → 9.89 s. Direct NVENC and Direct QuickSync do not use libx264.
  - **Output:** file sizes are unchanged, but libx264 output bytes differ from 0.2.6. Measurements and the rejected options (one thread: 25–30% slower; sliced threads; `weightp=0`) are in research round 59 of `docs/PERFORMANCE-RESEARCH.md`.
- **README chart:** Windows with an Intel iGPU through Direct QuickSync (Core i3-7100T, HD 630): 3.9x Playwright without blur, 4.5x with 8-subframe blur.

## 0.2.6 - 2026-12-20

The CPU backend on Windows machines with an NVIDIA GPU, and `bench` on the CPU backend.

- **`SEEK2MP4_BACKEND=cpu` works on Windows with an NVIDIA GPU.** The CPU backend chose Direct NVENC whenever the native addon found an NVIDIA GPU, so no worker wrote the segment files and every render failed with `ENOENT ... seg-0000.mp4`. This is the fallback that `setup` and the docs suggest over SSH, where Chromium cannot reach the GPU. The CPU backend now encodes through ffmpeg there (`h264_nvenc`, or libx264), as on Linux. Intel and AMD machines were not affected. A unit test covers the choice.
- **`seek2mp4 bench` runs the worker count a render would on the CPU backend.** It always cut 2 s segments, while `render` sizes CPU-backend segments to its workers, so on CPUs with more than 4 threads bench ran fewer workers than a render of the same clip (3 instead of 6 on a 12-thread CPU) and reported a slower time. The GPU path is unchanged.

## 0.2.5 - 2026-12-20

Direct QuickSync on Intel GPUs, the frozen-page check on every encoder, and fixes from testing on a real Intel laptop.

- **Direct QuickSync: Intel GPUs encode without leaving the GPU.** On Windows with an Intel GPU, the Media Foundation H.264 encoder of the Intel driver now takes the NV12 frames straight from VRAM, as Direct NVENC does on NVIDIA, and seek2mp4 writes the MP4 itself: no readback, no pipe and no ffmpeg (ffmpeg becomes optional there; `setup` says so). It uses Intel's low-power encoder (VDENC), fixed-function hardware that leaves the 3D engine to Chromium; the main encoder searches motion on that engine and was 12-18% slower (`SEEK2MP4_MF_LOWPOWER=0` selects it). Intel HD Graphics 630 (i3-7100T), 1080x1920@60: `dom-motion` 6 s 8.23 s in 0.2.3 → 3.49 s (3.91x faster than Playwright screenshots, was 1.66x), 2 s with 8-subframe blur 12.89 → 7.95 s (4.47x), canvas reel 15 s 34.9 → 26.5 s. `renderStream()`, `-o -`, CMAF, the warm renderer and the daemon work on it, and the Windows test suite runs them there. Like Direct NVENC it encodes at constant QP (14), so file size against ffmpeg's ICQ depends on the page: `dom-motion` 12 s 10.5 MB against 14.8 MB, the canvas reel 101 MB against 37 MB; `--qp 18` gives smaller files at the same speed. `SEEK2MP4_MF=0` goes back to `h264_qsv` through ffmpeg. The same path can drive AMD's encoder with `SEEK2MP4_MF=1`; it is off by default because it has not run on an AMD GPU.
- **Frozen pages fail on every encoder.** `STATIC_OUTPUT` (a virtual-time render whose frames never change) was checked only on the ffmpeg path, so with Direct NVENC a paused player page rendered as a still video with exit code 0. Direct NVENC and Direct QuickSync now compare the frames on the GPU (a 64-bit digest per frame, stopped as soon as two differ, so moving pages pay for about two frames per segment). `--allow-static` still turns it off.
- **GPU rasterization is off on Intel GPUs.** On the HD 630 it drew a small stray block in about 1 frame in 400 and was slower than Chromium's software raster; canvas stays GPU-accelerated. `SEEK2MP4_GPU_RASTER=1` turns it back on (`0` turns it off elsewhere).
- **libx264 is faster on the Windows GPU path:** preset `veryfast` by default, as on the CPU backend (`medium` before; `--preset quality` keeps `medium`, `fast` uses `superfast`). HD 630, `dom-motion` 6 s with `--encoder x264`: 18.42 → 9.25 s.
- **Setup over SSH.** Windows runs SSH sessions and services in session 0, where Chromium cannot reach the GPU. When setup finds no usable GPU there, it now says so and suggests running in the desktop session, instead of only suggesting `SEEK2MP4_BACKEND=cpu`.
- **Daemon token file is private.** The daemon's state folder is created with mode `0700` and its token file with `0600` (both were default permissions), so other users on a shared Linux or macOS machine cannot read the token and send render requests.
- **Skill and docs:** the skill no longer says the frozen-page check is skipped with Direct NVENC, and describes Direct QuickSync; setup's message for GPUs without a direct encoder no longer quotes old numbers. The Intel numbers in `docs/benchmarks.md` and the README are for 0.2.5, and the Intel byte-repeatability limit is described as measured (`docs/pages.md`).

## 0.2.4 - 2026-12-20

Faster QuickSync encoding, first numbers for an Intel iGPU, and a trust warning for agents.

- **QuickSync (Intel) renders faster.** Each `h264_qsv` ffmpeg process takes about 375 ms to start, and at every segment boundary capture waited for the previous segment's ffmpeg to take its last frames. The next segment's ffmpeg now starts while the previous one finishes. Intel HD Graphics 630 (i3-7100T), 1 worker: `dom-motion` 1080x1920@60 12 s 12.4 → 11.3 s, 6 s 6.5 → 5.9 s; canvas reel 15 s 29.5 → 28.5 s. Same bytes as 0.2.3. While two processes overlap, frame data waiting for ffmpeg is capped at 256 MB (`SEEK2MP4_YUV_BACKLOG_MB`): peak memory 772 MB, against 831 MB in 0.2.3. `SEEK2MP4_FF_OVERLAP=0` restores the old behaviour; libx264, AMF and NVENC through ffmpeg are unchanged unless that variable is set.
- **Skill (`seek2mp4 skill`):** Intel and AMD are no longer described as "several times slower": it gives the HD 630 numbers and says AMD is untested. It also notes that over SSH (Windows session 0) Chromium may not reach the GPU, that the frozen-frame check does not run yet with Direct NVENC, and that agents should render only pages the user gave them or wrote for them, because pages run without Chromium's sandbox.
- **Docs:** `SECURITY.md`; issue forms that ask for `seek2mp4 setup --json`; a README warning about untrusted pages; numbers for Windows with an Intel iGPU (HD 630: 1.7x faster than Playwright screenshots without blur, 2.8x with 8-subframe blur) and its byte repeatability; paths that are not measured yet (Intel/AMD before this release, GPUs with several NVENC engines) are marked as such.

## 0.2.3 - 2026-12-19

Faster 8-subframe blur on short clips, WebGL on macOS, and a determinism fix.

- **8-subframe motion blur on short clips is fast again.** Since 0.2.0 a one-shot render of a clip up to 8 s long started at most 2 workers, because each extra worker costs 150-200 ms of driver start-up. The cap counted only the clip's length, so a 6 s clip with `--subframes 8` (8 captures per frame) ran on 2 workers instead of 3. It now counts capture work, duration x subframes (`--nvof` counts 1). RTX 5060 desktop, `dom-motion` 6 s 1080x1920@60, `--subframes 8`: 3.04 s in 0.2.2, 1.92 s now (2.25 s in 0.1.1), 14.5x faster than Playwright screenshots with the same blur. Without blur and with `--nvof` nothing changes (0.90 s, same bytes).
- **macOS: WebGL pages render.** SwiftShader cannot start on macOS, so WebGL pages came out blank. The CPU backend now runs WebGL through ANGLE's Metal backend there, with software compositing kept for repeatable output; `SEEK2MP4_CPU_WEBGL=swiftshader` forces SwiftShader. `setup` reports the Metal renderer. Checked with the full test suite on GitHub's macOS arm64 runners (virtual machines), not yet on a physical Mac or an Intel Mac.
- **Compositor recovery no longer lets a wrong-size frame through.** When a page's compositor stops producing frames during a segment reset, the worker resizes its window by 1 px and back. It did not wait for the page to see the restored size, so a seek could lay out from the wrong viewport and its frame was accepted. It now waits until `innerWidth`/`innerHeight` are back, then resets the segment again. `--stats` and `SegmentStats` report `compositorKicks`.
- **Docs:** the README leads with speed and motion blur, with a 42 s explainer rendered by seek2mp4 (`examples/intro`) and a benchmark chart; numbers for the RTX 5060 desktop, a 4-vCPU Linux VM and Colab; macOS installation, marked as checked only on GitHub's runners. Two known determinism limits. On the Windows GPU path with `--subframes`, frames that a second worker renders for a slow segment (cooperative straggler rendering) can differ slightly between runs: on an RTX 5060, `dom-motion` with 2 workers gave different bytes in the last 41-42 frames (46 dB PSNR on the worst frame), while 1 and 3 workers gave the same bytes every time; `SEEK2MP4_COOP_STEAL=0` turns that rendering off. On the CPU backend, canvas text whose variable-font weight changes every frame depends on the worker count (50 dB on the worst frame). LICENSE and NOTICE name the copyright holder.

## 0.2.2 - 2026-12-19

Player pages, and benchmark numbers for Linux and Colab.

- **Player pages render as they are.** Many generated "video" pages are players: a `<canvas>` inside a frame of play, scrub and export buttons, with a `requestAnimationFrame` loop whose clock only moves while playing. Under virtual time they rendered as a still video (`STATIC_OUTPUT` since 0.2.1).
  - **`--element <selector>`** renders one element alone: it fills the frame and the rest of the page is hidden. Its ancestors lose the properties that would trap or restyle it (`transform`, `backdrop-filter`, `opacity`, ...), and a `<canvas>`, `<video>` or `<img>` keeps its aspect ratio. Without `--width`/`--height`, the CLI takes the element's own size, such as a canvas's `width`/`height` attributes.
  - **Automatic play click.** With `--seek auto`, when a page with no seek API runs on virtual time, seek2mp4 clicks a lone play control (a label starting with ▶, or "Play", "Start", "Phát", "Bắt đầu") at time 0, before the first frame, and says so on stderr. Pause, replay, record and export buttons are never pressed; when two controls match, none is.
  - **`--click <selector>`** (repeatable) chooses the controls to click instead; `--click none` turns the automatic click off. API: `element` and `click` options.
- **`seek2mp4 bench` runs the worker count a render would.** It computed its own default with the Windows GPU inputs, so on Linux it ran fewer workers than `render`: 2 instead of 3 on a 4-vCPU VM (about 6% slower), 1 instead of 2 on a Colab T4. It now leaves the choice to the renderer.
- **Docs:** `seek2mp4 bench` numbers for a 4-vCPU Linux VM (21.9 s, 1.49x faster than Playwright screenshots into ffmpeg on the same VM), Colab CPU (127 s) and Colab T4 (84 s); Colab images from December 17, 2026 need Chromium's libraries installed first (`apt-get install` line in the README).

## 0.2.1 - 2026-12-19

Fixes from testing 0.2.0 on a Linux container without a GPU.

- **A player page no longer renders as a still video with exit code 0.** Under virtual time, a page whose `requestAnimationFrame` loop only moves time while playing produced a full-length MP4 of frame 0. seek2mp4 now hashes every source frame before encoding and fails with `STATIC_OUTPUT` (no output file) when a virtual-time render never changes, unless `--allow-static` is passed. A page that starts moving late is not affected. The check runs on the ffmpeg encode path, not yet on Windows Direct NVENC.
- **`window.__fx` bridge.** `--seek auto` (and the new `--seek fx-bridge`) recognises `window.__fx = { bridge: 1, ready, duration, fps, seek }`, waits for `ready === true` and renders through `__fx.seek(t)`: no adapter script or HTTP server needed. The CLI takes `--duration` and `--fps` from `__fx` when they are left out (`probePage()` in the API).
- **`--query <k=v>`** adds a query string to the entry URL, local files included (`--query render=1`).
- **`seek2mp4 skill` prints the skill and writes nothing.** It used to run the unpinned third-party `npx -y skills add`, which wrote `.agents/`, `.claude/` and `skills-lock.json` (pointing at the npx cache) into the current folder. `seek2mp4 skill --install [--dir <folder>]` now copies the skill itself (default `~/.claude/skills/seek2mp4/`), lists each file first and writes no lock file. The install prompt in the README says so.
- **Docs:** the CPU backend's default segment length (`duration / 6` within 1-2 s, or `duration / 12` with subframe blur) was documented as 2 s.

## 0.2.0 - 2026-12-18

Changes since 0.1.3, the previous npm release. Versions 0.1.4 to 0.1.22 were development versions and were not published.

### Runs on Linux, macOS, containers and Colab

- **Portable CPU backend.** On any machine that is not Windows, or with `SEEK2MP4_BACKEND=cpu`, seek2mp4 captures from Chromium's software compositor, converts to YUV in WASM SIMD and encodes through ffmpeg. No GPU and no display server are needed. Windows with a D3D11 GPU keeps the GPU path. See [docs/cpu-backend.md](https://github.com/TongDucThanhNam/seek2mp4/blob/main/docs/cpu-backend.md).
- The npm package no longer declares `"os": ["win32"]`, so `npx -y seek2mp4` installs on Linux and macOS.
- On Linux with an NVIDIA driver (Colab T4/L4, cloud VMs), `setup` checks that WebGL can run on the GPU and then uses it for pages that use WebGL. Compositing stays in software, which keeps output deterministic. `SEEK2MP4_CPU_WEBGL=nvidia|swiftshader` overrides the choice.
- Measured on Colab: 1.7x faster than Playwright on the CPU runtime and 2.2x on a T4 for a DOM page. On a T4, WebGL pages are 14x faster.
- With a hardware encoder reached through ffmpeg (NVENC, QSV, AMF), the CPU backend uses every core for capture.
- `setup` saves its encoder probes, so `render` no longer runs ffmpeg probes on every call.
- On Linux, `setup` prints the `apt-get` command when Chromium's system libraries are missing.

### Pages without `window.seek`

- **Virtual time.** Pages that animate with CSS, WAAPI, `requestAnimationFrame` or timers render deterministically without `window.seek`.
- `--allow-static` renders a page with no detected animation driver.
- `--load-timeout <ms>` sets the timeout for page load and `window.ready`.

### Speed

- One Electron process per worker by default (canvas reel -41%).
- Workers share one segment queue, and finished workers help with the last segment, so no worker sits idle.
- Transform compositing is on by default. Turn it off with `--no-composite-transforms`.
- `--graphite` is an opt-in Skia Graphite raster (heavy canvas 2D about 2.5x faster).
- WebGL pages use a 360 Hz paint rate at 3 or more workers.
- Lower fixed cost for one-shot CLI renders.
- Virtual-time fast-forward is cheaper.
- `--stats` prints a per-segment Gantt chart.
- `SEEK2MP4_TRACE_DIR` writes Chromium traces.

### Fixes

- A one-microtask same-rAF guard doubled the frame time on timer, async and video pages.
- `requestIdleCallback` inside `window.seek` hung until the watchdog fired.
- `OffscreenCanvas.convertToBlob` stalled for 1 s per call.
- `<img loading=lazy>` drew late and differently from run to run.
- WAAPI `playbackRate`, `reverse` and `startTime` were ignored.
- ScrollTimeline and ViewTimeline animations were paused.
- View Transitions hid the frame marker.
- SVG SMIL crashed or drifted.
- `<video>` drawn into canvas, WebGL or WebGPU showed the wrong frame.
- Fixed network races, missing fast-forward events, load hangs and the audio clock.
- CSS events leaked real time during slow page loads.
- Idle-task starvation during page load caused `toBlob` stalls of 1 to 6.7 s.
- Virtual-time fast-forward lost drawings on a canvas's first frame.
- A warning is printed when a virtual-time page uses IntersectionObserver or ResizeObserver with more than one worker.
- A page's compositor could stop producing frames during a segment reset, so the render failed after 30 s with "segment reset stalled". This happened about 1 in 30 renders of a `<video>` page with 2 workers on a busy machine. A reset that waits for frames for 2 s now resizes the offscreen window by 1 px and back, which brings frames back within ~150 ms, and the output stays byte-identical.

### Other

- The motion-reel example draws the reel on canvas through `window.seek`, and the video-only reel page was removed.
- `scripts/colab-bench.py` benchmarks a Colab runtime.
- `scripts/release-check.mjs` runs the release checks, and GitHub Actions runs the tests and publishes releases.

## 0.1.3 - 2026-12-15

Windows only: Electron offscreen GPU capture, native D3D11 motion blur and direct NVENC encoding.
