#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computePoolTelemetry,
  formatPoolTelemetryLines,
  probePage,
  render,
  renderStream,
  type AudioOption,
  type BlurMode,
  type EncoderChoice,
  type NvencPreset,
  type OutputFormat,
  type RenderResult,
  type SeekMode,
  type SegmentStats
} from './index.js';
import { applyGpuPreference, checkSetup, packageVersion, printSetupReport, revertGpuPreference, runSetup, SetupRequiredError } from './setup.js';
import { packageRoot, printable } from './env.js';
import { getDaemonStatus, renderViaDaemon, runDaemonServer, startDaemon, stopDaemon } from './daemon.js';

// How the user invoked this CLI, for hints: "seek2mp4" when installed as a package,
// "node dist/cli.js" when run from a source checkout.
function selfCommand(): string {
  const script = process.argv[1] || '';
  if (!script || script.split(/[\\/]/).includes('node_modules')) return 'seek2mp4';
  const rel = path.relative(process.cwd(), script) || script;
  return `node ${/\s/.test(rel) ? `"${rel}"` : rel}`;
}

function printUsage(): void {
  console.log(`Usage:
  seek2mp4 setup [--ffmpeg <path>] [--json] [--apply|--revert gpu-preference]
  seek2mp4 skill [--path | --install [--dir <skills folder>]]
  seek2mp4 bench [options]        (seek2mp4 bench --help)
  seek2mp4 render <entry> -o <output.mp4> --width <W> --height <H> [--fps <fps>] [--duration <sec>] [options]
  seek2mp4 daemon <start|status|stop> [--idle-ms <ms>]
  seek2mp4 --version

Commands:
  setup                       Download the Electron runtime (about 160 MB, once), check Node.js,
                              the GPU, NVENC/NVOF and ffmpeg, and render a 1 s self-test.
                              Run it once after installing; "render" refuses to start until it passes.
                              --json prints the checks for AI agents. Fixes that change the machine
                              are never applied on their own: each one lists its command and trade-off.
  skill                       Print the seek2mp4 agent skill (SKILL.md) to stdout. Writes nothing.
                              --path prints the skill folder of this install.
                              --install copies it to <skills folder>/seek2mp4/ (default:
                              ~/.claude/skills, Claude Code's global folder; --dir picks another,
                              e.g. .claude/skills for one project). It lists each file first.
  bench                       Benchmark this machine on the bundled 15 s 1080p60 canvas motion reel.
  render                      Render an HTML page that defines window.seek(t) to MP4.

Render options:
  -o, --output <path>         Output video path (.mp4, or .mov/.webm with --transparent), or "-" for live fMP4
  --transparent               Preserve RGBA alpha channel (ProRes 4444 .mov by default, or VP9 .webm for .webm)
  --hold-frames               Repeat the last frame when window.seek(t) returns exactly false (CPU backend)
  --format <fmt>              mp4 (+faststart, default) | fmp4 | mov (ProRes 4444 alpha) | webm (VP9 alpha)
  --chunk-frames <n>          CMAF live fMP4 chunk size in frames for -o - (default: 15; 0=per-segment)
  --daemon                    Render via the persistent auto-idle warm background daemon
  --width <px>                Frame width, even integer (required unless --element gives it)
  --height <px>               Frame height, even integer (required unless --element gives it)
  --fps <n>                   Frames per second (required unless the page's window.__fx gives fps)
  --duration <sec>            Duration in seconds (required unless the page's window.__fx gives duration)
  --query <k=v[&k=v]>         Add a query string to the entry URL, local files included (repeatable)
  --subframes <n>             Motion-blur subframes per frame, 1-16 (default: 1)
  --shutter <n>               Shutter angle fraction, 0-1 (default: 0.5)
  --blur-mode <mode>          subframe | optical-flow (default: subframe)
  --nvof                      Shorthand for --blur-mode optical-flow (NVIDIA hardware NVOF blur)
  --workers <n>               Parallel workers (default: hardware-aware cap from physical cores, VRAM, NVENC)
  --segment-seconds <sec|auto> Canonical segment length in seconds (default: 2 on the GPU backend; CPU
                              backend: duration/12 within 1-2 s; from 0.25 s with --subframes > 1);
                              auto = one segment per worker
  --seek <mode>               auto | custom | media | remotion | hyperframes | fx-bridge | virtual-time (default: auto)
  --allow-static              Render a static page even if no animation driver is detected
  --strict-files              A local page loads only the files of its own project (use for pages you did not write)
  --element <selector>        Render only this element (a player's canvas): it fills the frame and the
                              rest of the page is hidden. Without --width/--height, the frame takes
                              the element's own size (a canvas's width/height attributes)
  --click <selector|none>     Click this element at time 0, before the first frame (repeatable, in
                              order). --seek auto already clicks a lone "play" button when the page
                              only runs on virtual time; --click none turns that off
  --variables <json|file.json> HyperFrames: values for the composition's variables, like hyperframes
                              render --variables (--variables-file <path> also works)
  --composition <id>          Remotion bundle: composition to render (needed if it has more than one)
  --props <json|file.json>    Remotion bundle: input props, like remotion render --props
  --atlas                     Paint up to 8 subframes (--subframes 2+) or 4-8 consecutive output
                              frames (Temporal Frame Atlas with --subframes 1 / --nvof) per paint
                              (local files only; slower on <video> pages)
  --graphite                  Experimental: rasterize with Skia Graphite. Heavy canvas 2D is ~2.5x
                              faster, but output is not byte-repeatable and some paths can mis-draw
  --no-composite-transforms   Disable automatic will-change: transform promotion (on by default;
                              pass this to force per-frame DOM re-rasterization)
  --composite-transforms      Explicitly enable automatic transform compositing (default)
  --encoder <mode>            auto | nvenc | qsv | amf | vaapi | vt | x264 (default: auto; vaapi = Linux VA-API, vt = Apple VideoToolbox)
  --preset <mode>             Hardware preset: fast | balanced | quality (default: balanced)
  --audio [auto|none|<path>]  Mux audio: AAC/MP4 natively or .mp3/.wav/.ogg via FFmpeg (default: none; bare --audio = auto)
  --load-timeout <ms>         Timeout in ms for page load and window.ready (default: 30000; fonts capped at 10000)
  --qp <n>                    Constant QP (default: 11 for NVENC, 14 for QSV/AMF)
  --crf <n>                   x264 CRF value (default: 16)
  --ffmpeg <path>             Path to ffmpeg binary (or set SEEK2MP4_FFMPEG)
  --stats                     Print per-segment timings after rendering
  -h, --help                  Show this help
`);
}

// --props takes inline JSON or a path to a .json file, like `remotion render --props`.
function parseProps(v: string, flag = '--props'): Record<string, unknown> {
  const text = v.trim().startsWith('{') ? v : fs.readFileSync(v, 'utf8');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (err) {
    throw new Error(`Invalid ${flag}: not valid JSON (${(err as Error).message}).`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Invalid ${flag}: must be a JSON object.`);
  return parsed as Record<string, unknown>;
}

function parseArgs(argv: string[]) {
  // skill/bench pass their arguments (including --help) through to the tool they wrap.
  const passThrough = argv[0] === 'skill' || argv[0] === 'bench';
  if (argv.length === 0 || (!passThrough && (argv.includes('-h') || argv.includes('--help')))) {
    printUsage();
    process.exit(0);
  }
  const cmd = argv[0];
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    console.log(packageVersion());
    process.exit(0);
  }
  if (cmd === 'skill') return { cmd: 'skill', args: argv.slice(1) } as const;
  if (cmd === 'bench') return { cmd: 'bench', args: argv.slice(1) } as const;
  if (cmd !== 'render' && cmd !== 'setup' && cmd !== 'daemon') {
    console.error(`Unknown command "${cmd}". Expected "setup", "render", "skill", "bench" or "daemon".`);
    printUsage();
    process.exit(1);
  }
  if (cmd === 'daemon') {
    const action = argv[1] || 'status';
    let idleTimeoutMs: number | undefined;
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === '--idle-ms' && i + 1 < argv.length) idleTimeoutMs = Number(argv[++i]);
      else throw new Error(`Unknown daemon option "${argv[i]}"`);
    }
    return { cmd: 'daemon', action, idleTimeoutMs } as const;
  }

  if (cmd === 'setup') {
    let ffmpegPath: string | undefined;
    let json = false;
    let apply: string | undefined;
    let revert: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--ffmpeg' && i + 1 < argv.length) ffmpegPath = argv[++i];
      else if (argv[i] === '--json') json = true;
      else if (argv[i] === '--apply' && i + 1 < argv.length) apply = argv[++i];
      else if (argv[i] === '--revert' && i + 1 < argv.length) revert = argv[++i];
      else throw new Error(`"setup" accepts --ffmpeg <path>, --json, --apply <fix> and --revert <fix> (got "${argv[i]}").`);
    }
    for (const fix of [apply, revert]) {
      if (fix !== undefined && fix !== 'gpu-preference') throw new Error(`Unknown fix "${fix}". Known fixes: gpu-preference.`);
    }
    return { cmd, ffmpegPath, json, apply, revert } as const;
  }

  let entry = '';
  let output = '';
  let width = NaN;
  let height = NaN;
  let fps = NaN;
  let duration = NaN;
  const queryParts: string[] = [];
  let subframes: number | undefined;
  let shutter: number | undefined;
  let blurMode: BlurMode | undefined;
  let workers: number | undefined;
  let segmentSeconds: number | 'auto' | undefined;
  let seek: SeekMode | undefined;
  let allowStatic: boolean | undefined;
  let strictFiles: boolean | undefined;
  let element: string | undefined;
  const clickParts: string[] = [];
  let composition: string | undefined;
  let props: Record<string, unknown> | undefined;
  let variables: Record<string, unknown> | undefined;
  let encoder: EncoderChoice | undefined;
  let transparent = false;
  let holdFrames = false;
  let format: OutputFormat | undefined;
  let preset: NvencPreset | undefined;
  let audio: AudioOption | undefined;
  let loadTimeout: number | undefined;
  let qp: number | undefined;
  let crf: number | undefined;
  let ffmpegPath: string | undefined;
  let stats = false;
  let atlas = false;
  let graphite = false;
  let compositeTransforms = true;
  let daemon = false;
  let chunkFrames: number | undefined;

  const take = (i: number, flag: string): string => {
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[i + 1];
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--output') { output = take(i++, a); }
    else if (a === '--width') { width = Number(take(i++, a)); }
    else if (a === '--height') { height = Number(take(i++, a)); }
    else if (a === '--fps') { fps = Number(take(i++, a)); }
    else if (a === '--duration') { duration = Number(take(i++, a)); }
    else if (a === '--query') { queryParts.push(take(i++, a).replace(/^\?/, '')); }
    else if (a === '--subframes') { subframes = Number(take(i++, a)); }
    else if (a === '--shutter') { shutter = Number(take(i++, a)); }
    else if (a === '--blur-mode') { blurMode = take(i++, a) as BlurMode; }
    else if (a === '--nvof') { blurMode = 'optical-flow'; }
    else if (a === '--workers') { workers = Number(take(i++, a)); }
    else if (a === '--segment-seconds') { const v = take(i++, a); segmentSeconds = v.toLowerCase() === 'auto' ? 'auto' : Number(v); }
    else if (a === '--seek') { seek = take(i++, a) as SeekMode; }
    else if (a === '--allow-static') { allowStatic = true; }
    else if (a === '--strict-files') { strictFiles = true; }
    else if (a === '--element') { element = take(i++, a); }
    else if (a === '--click') { clickParts.push(take(i++, a)); }
    else if (a === '--composition') { composition = take(i++, a); }
    else if (a === '--props') { props = parseProps(take(i++, a)); }
    else if (a === '--variables' || a === '--variables-file') { variables = parseProps(take(i++, a), a); }
    else if (a === '--encoder') { encoder = take(i++, a) as EncoderChoice; }
    else if (a === '--transparent') { transparent = true; }
    else if (a === '--hold-frames') { holdFrames = true; }
    else if (a === '--format') { format = take(i++, a) as OutputFormat; }
    else if (a === '--preset') { preset = take(i++, a) as NvencPreset; }
    else if (a === '--audio') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-') && (next === 'auto' || next === 'none' || Boolean(entry) || /\.(?:mp4|m4a|mov|aac)$/i.test(next))) {
        audio = argv[++i];
      } else {
        audio = 'auto';
      }
    }
    else if (a.startsWith('--audio=')) { audio = a.slice('--audio='.length); }
    else if (a === '--load-timeout') { loadTimeout = Number(take(i++, a)); }
    else if (a === '--qp') { qp = Number(take(i++, a)); }
    else if (a === '--crf') { crf = Number(take(i++, a)); }
    else if (a === '--ffmpeg') { ffmpegPath = take(i++, a); }
    else if (a === '--stats') { stats = true; }
    else if (a === '--atlas') { atlas = true; }
    else if (a === '--graphite') { graphite = true; }
    else if (a === '--composite-transforms') { compositeTransforms = true; }
    else if (a === '--no-composite-transforms') { compositeTransforms = false; }
    else if (a === '--daemon') { daemon = true; }
    else if (a === '--chunk-frames') { chunkFrames = Number(take(i++, a)); }
    else if (a.startsWith('-')) {
      throw new Error(`Unknown option: ${a}`);
    } else if (!entry) {
      entry = a;
    } else {
      throw new Error(`Unexpected positional argument: ${a}`);
    }
  }

  const query = queryParts.length > 0 ? queryParts.join('&') : undefined;
  if (clickParts.includes('none') && clickParts.length > 1) throw new Error('--click none cannot be combined with other --click selectors.');
  const click: string[] | 'none' | undefined = clickParts.length === 0 ? undefined : (clickParts[0] === 'none' ? 'none' : clickParts);
  return { cmd: 'render' as const, entry, output, query, format, width, height, fps, duration, subframes, shutter, blurMode, workers, segmentSeconds, seek, allowStatic, strictFiles, element, click, variables,
    remotion: composition !== undefined || props !== undefined ? { composition, props } : undefined,
    encoder, transparent, holdFrames, preset, audio, loadTimeout, qp, crf, ffmpegPath, stats, atlas, graphite, compositeTransforms, daemon, chunkFrames };
}

// --duration / --fps left out: take them from the page's window.__fx bridge. --width / --height left
// out with --element: take the element's own size. One extra page load, only when something is missing;
// an invalid value still fails validation as before.
async function fillFromPage(opts: { entry: string; query?: string; width: number; height: number; loadTimeout?: number; fps: number; duration: number; element?: string; strictFiles?: boolean }): Promise<void> {
  const timing = [Number.isNaN(opts.duration) ? '--duration' : '', Number.isNaN(opts.fps) ? '--fps' : ''].filter(Boolean);
  const size = opts.element !== undefined && (Number.isNaN(opts.width) || Number.isNaN(opts.height));
  if ((timing.length === 0 && !size) || !opts.entry) return;
  const info = await probePage({
    entry: opts.entry, query: opts.query, loadTimeout: opts.loadTimeout, element: size ? opts.element : undefined, fx: timing.length > 0, strictFiles: opts.strictFiles,
    width: Number.isNaN(opts.width) ? undefined : opts.width, height: Number.isNaN(opts.height) ? undefined : opts.height
  });
  const notes: string[] = [];
  if (timing.length > 0) {
    if (Number.isNaN(opts.duration) && info.fx?.duration) opts.duration = info.fx.duration;
    if (Number.isNaN(opts.fps) && info.fx?.fps) opts.fps = info.fx.fps;
    const still = [Number.isNaN(opts.duration) ? '--duration' : '', Number.isNaN(opts.fps) ? '--fps' : ''].filter(Boolean);
    if (still.length > 0) {
      throw new Error(`Missing ${still.join(' and ')}: ${info.fx ? 'the page\'s window.__fx does not give ' + (still.length > 1 ? 'them' : 'it') : 'the page has no window.__fx bridge to read ' + (still.length > 1 ? 'them' : 'it') + ' from'}; pass ${still.join(' and ')}.`);
    }
    notes.push(`${timing.map((m) => (m === '--duration' ? `duration ${opts.duration}s` : `fps ${opts.fps}`)).join(', ')} from window.__fx`);
  }
  if (size) {
    const el = info.element;
    // Frame sizes must be even (yuv420): round the element's size up; the extra pixel is letterbox.
    const even = (v: number) => Math.max(2, Math.ceil(v / 2) * 2);
    if (!el || !(el.width > 0) || !(el.height > 0)) {
      throw new Error(`Missing --width/--height: --element "${opts.element}" has no size on the page; pass --width and --height.`);
    }
    if (Number.isNaN(opts.width)) opts.width = even(el.width);
    if (Number.isNaN(opts.height)) opts.height = even(el.height);
    notes.push(`size ${opts.width}x${opts.height} from <${el.tag}> ${opts.element}`);
  }
  process.stderr.write(`seek2mp4: ${notes.join('; ')}\n`);
}

function printStats(res: RenderResult): void {
  const cols: Array<[string, (s: SegmentStats) => string]> = [
    ['seg', (s) => String(s.segIndex)],
    ['worker', (s) => String(s.worker)],
    ['frames', (s) => String(s.frames)],
    ['run ms', (s) => s.runMs.toFixed(0)],
    ['seek avg ms', (s) => s.seekAvgMs.toFixed(2)],
    ['accum ms', (s) => s.accumMs.toFixed(0)],
    ['read ms', (s) => s.readMs.toFixed(0)],
    ['overhead ms', (s) => s.overheadMs.toFixed(0)],
    ['drain ms', (s) => s.drainMs.toFixed(0)],
    ['rewinds', (s) => String(s.rewinds)]
  ];
  const rows = res.segmentStats.map((s) => cols.map(([, f]) => f(s)));
  const widths = cols.map(([h], c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
  const line = (cells: string[]) => cells.map((v, c) => v.padStart(widths[c])).join('  ');
  console.log(`GPU: ${res.gpuRenderer}`);
  const shared = res.segmentStats.filter((s) => s.sharedMemory).length;
  if (shared > 0) console.log(`Capture: shared memory for ${shared} of ${res.segmentStats.length} segments`);
  console.log(line(cols.map(([h]) => h)));
  for (const r of rows) console.log(line(r));
  // Segments are rendered back to back, so a worker's busy time is the sum of its segments.
  // Whatever the busiest worker leaves of the wall time is startup, concat and waiting.
  const busy = new Map<number, number>();
  for (const s of res.segmentStats) busy.set(s.worker, (busy.get(s.worker) ?? 0) + s.totalMs);
  const busiest = Math.max(0, ...busy.values());
  const secs = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
  console.log(`Mux: ${res.muxMs} ms (${res.muxer})`);
  console.log(`Busiest worker: ${secs(busiest)} of ${secs(res.wallMs)} wall `
    + `(startup, mux and idle: ${secs(Math.max(0, res.wallMs - busiest))})`);
  const reusedTotal = res.segmentStats.reduce((sum, s) => sum + (s.reusedFrames ?? 0), 0);
  if (reusedTotal > 0) {
    console.log(`Reused hold frames: ${reusedTotal}/${res.frames} (${((reusedTotal / Math.max(1, res.frames)) * 100).toFixed(1)}%)`);
  }
  const poolStats = res.poolStats ?? computePoolTelemetry(res.segmentStats, res.workers);
  for (const l of formatPoolTelemetryLines(res.wallMs, poolStats)) {
    console.log(l);
  }
  if (res.warnings && res.warnings.length > 0) {
    for (const w of res.warnings) console.log(w);
  }
}

async function main(): Promise<void> {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.cmd === 'setup') {
      const say = opts.json ? (l: string) => process.stderr.write(l + '\n') : (l: string) => console.log(l);
      if (opts.revert) {
        say(`Removed the Windows GPU preference for ${revertGpuPreference()}.`);
        process.exit(0);
      }
      if (opts.apply) say(`Set the Windows GPU preference to "High performance" for ${applyGpuPreference()}.`);
      if (!opts.json) console.log('seek2mp4 setup');
      const report = await runSetup({ ffmpegPath: opts.ffmpegPath, log: say });
      const self = selfCommand();
      if (opts.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      } else {
        printSetupReport(report);
        const pending = report.checks.filter((c) => c.fix);
        console.log(report.ok
          ? `\nReady. Next: ${self} render page.html -o out.mp4 --width 1080 --height 1920 --fps 60 --duration 3`
          : `\nNot ready: fix the "fail" items above, then run "${self} setup" again.`);
        if (pending.length > 0) {
          console.log('Fixes listed above change this machine, so seek2mp4 does not run them on its own. Read the trade-off first.');
        }
      }
      process.exit(report.ok ? 0 : 1);
    }
    if (opts.cmd === 'skill') {
      process.exit(skillCommand(opts.args));
    }
    if (opts.cmd === 'bench') {
      process.exit(await runChild(process.execPath, [path.join(packageRoot(), 'scripts', 'bench.mjs'), ...opts.args], false));
    }
    if (opts.cmd === 'daemon') {
      if (opts.action === '_serve') {
        await runDaemonServer({ idleTimeoutMs: opts.idleTimeoutMs });
        return;
      }
      if (opts.action === 'start') {
        const st = await startDaemon({ idleTimeoutMs: opts.idleTimeoutMs });
        console.log(`seek2mp4 daemon running (pid=${st.pid}, port=${st.port}, idleTimeoutMs=${st.idleTimeoutMs})`);
        return;
      }
      if (opts.action === 'stop') {
        const stopped = await stopDaemon();
        console.log(stopped ? 'seek2mp4 daemon stopped.' : 'seek2mp4 daemon was not running.');
        return;
      }
      const st = await getDaemonStatus();
      console.log(st.running ? JSON.stringify(st) : 'seek2mp4 daemon is not running.');
      return;
    }
    checkSetup({ gpu: !opts.daemon });
    await fillFromPage(opts);
    if (opts.output === '-') {
      if (opts.format === 'mp4') {
        throw new Error('Streaming to stdout ("-o -") requires --format fmp4 (omit --format or pass --format fmp4).');
      }
      const { stream, done } = renderStream(opts);
      const pipeDone = new Promise<void>((resolve, reject) => {
        stream.once('end', resolve);
        stream.once('error', reject);
        process.stdout.once('error', reject);
      });
      stream.pipe(process.stdout, { end: false });
      const [res] = await Promise.all([done, pipeDone]);
      const kb = (res.outputBytes / 1024).toFixed(1);
      process.stderr.write(
        `Streamed ${res.frames} frames (${res.segments} fragments, ${res.workers} workers, ${res.encoder}, ${res.muxer}) -> stdout `
        + `(${kb} KB in ${(res.wallMs / 1000).toFixed(2)}s)\n`
      );
      return;
    }
    const detachShutdown = process.env.SEEK2MP4_DETACH_EXIT !== '0';
    const res = opts.daemon ? await renderViaDaemon(opts) : await render({ ...opts, detachShutdown });
    if (opts.daemon && res.warnings && res.warnings.length > 0) {
      for (const w of res.warnings) process.stderr.write(w + '\n');
    }
    const kb = (res.outputBytes / 1024).toFixed(1);
    const nvInfo = res.encoder === 'nvenc' && res.nvencEngines > 1 ? ` [${res.nvencEngines} NVENC engines]` : '';
    const isComputeFlow = res.blurMode === 'optical-flow' && /\+\s*Compute Flow\b/i.test(res.gpuRenderer || '');
    const blurInfo = res.blurMode === 'optical-flow'
      ? (isComputeFlow ? ', compute flow blur' : ', NVOF blur')
      : '';
    const audioInfo = res.audio ? `, audio=${res.audioTrack?.codec ?? 'mp4a'}` : '';
    console.log(
      `Rendered ${res.frames} frames (${res.segments} segment${res.segments === 1 ? '' : 's'}, `
      + `${res.workers} worker${res.workers === 1 ? '' : 's'}, ${res.encoder}${nvInfo}${blurInfo}${audioInfo}) -> ${opts.output} `
      + `(${kb} KB in ${(res.wallMs / 1000).toFixed(2)}s)`
    );
    if (opts.stats) printStats(res);
  } catch (err) {
    if (err instanceof SetupRequiredError) {
      console.error(`Error [${err.code}]: ${err.message}`);
      process.exit(3);
    }
    console.error('Error:', printable(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}

function runChild(cmd: string, args: string[], shell: boolean): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit', shell, windowsHide: false });
    child.on('error', (err) => { console.error(`Error: could not start ${cmd}: ${err.message}`); resolve(1); });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

// `skill` prints the skill and writes nothing. `skill --install` copies the skill folder itself:
// no third-party installer runs, and no lock file records where the copy came from (under npx that
// would be the npx cache, which npm may delete at any time).
function skillCommand(args: string[]): number {
  const skillDir = path.join(packageRoot(), 'skills', 'seek2mp4');
  if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) {
    console.error(`Error: the skill is missing from this install (${skillDir}).`);
    return 1;
  }
  let install = false;
  let dir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--path') { console.log(skillDir); return 0; }
    if (a === '-h' || a === '--help') {
      console.log(`Usage: ${selfCommand()} skill [--path | --install [--dir <skills folder>]]`);
      return 0;
    }
    if (a === '--install') install = true;
    else if (a === '--dir') {
      dir = args[++i];
      if (!dir) { console.error('Error: --dir needs a folder.'); return 1; }
    } else {
      console.error(`Error: unknown skill option "${a}". Use --path, --install or --dir <skills folder>.`);
      return 1;
    }
  }
  if (!install) {
    if (dir !== undefined) { console.error('Error: --dir only goes with --install.'); return 1; }
    process.stdout.write(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'));
    return 0;
  }
  const target = path.join(path.resolve(dir ?? path.join(os.homedir(), '.claude', 'skills')), 'seek2mp4');
  const files = (fs.readdirSync(skillDir, { recursive: true }) as string[])
    .filter((f) => fs.statSync(path.join(skillDir, f)).isFile()).sort();
  console.log(`Installing the seek2mp4 ${packageVersion()} skill into ${target}:`);
  for (const f of files) {
    const dest = path.join(target, f);
    console.log(`  ${fs.existsSync(dest) ? 'replace' : 'create '} ${dest}`);
  }
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(target, f)), { recursive: true });
    fs.copyFileSync(path.join(skillDir, f), path.join(target, f));
  }
  console.log(`Done. Nothing else was written. Remove the skill with: rm -r ${/\s/.test(target) ? `"${target}"` : target}`);
  return 0;
}

void main();
