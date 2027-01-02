import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { hyperframesFontSheet } from './hyperframes-fonts.js';
import { usesHyperframesEffects, loadHyperframesProject, type HyperframesProject } from './hyperframes-project.js';
import { isHyperframesHtml, mixArgs, mixerFor, planHyperframesAudio, probeMedia, scriptsVolume, type AudioPlan, type MediaInfo } from './hyperframes-audio.js';
import { isNetworkFile, projectFileFilter } from './hyperframes-clips.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultQpFor } from './qp.js';
import { isCpuWebglVerified, readCachedEncoderProbe, readValidatedSetupGpuCaps } from './setup.js';
import {
  computePoolTelemetry,
  formatPoolTelemetryLines,
  type PoolTelemetry,
  type SlowFrameEntry,
  type WorkerGanttRow,
  type WorkerGanttSegment
} from './stats.js';
import {
  CPU_BACKEND_ARGS,
  cpuBackendArgs,
  CPU_BACKEND_GPU_WEBGL_ARGS,
  CPU_BACKEND_NVIDIA_WEBGL_ARGS,
  findLinuxGpuWebgl,
  findNvidiaWebgl,
  findVaapiDevice,
  type LinuxGpuWebglPlan,
  type NvidiaWebglPlan,
  ARC_ARGS,
  arcPlan,
  DITHER_SEED,
  electronDir,
  electronLaunchArgs,
  electronSpawnEnv,
  ensureElectronRuntime,
  GPU_RASTER_ARGS,
  gpuCapsInElectron,
  killProcessTree,
  macGpuCapture,
  probeGpuCaps,
  spawnGroupOptions,
  swiftShaderEnv,
  waitProcessGroupsExit,
  resolveBackend,
  type Backend,
  printable,
  resolveElectronBinary,
  resolveFfmpeg,
  shutterTimes
} from './env.js';
import {
  buildFmp4InitSegment,
  buildFmp4MediaSegment,
  buildFmp4MediaSegmentParts,
  computeFaststartReserve,
  extractMp4AudioTrack,
  patchFaststartHeader,
  resolveMp4Timescale,
  writeFaststartMp4,
  type AvccSegment,
  type AvccSegmentMeta,
  type ExtractedAudioTrack
} from './mp4-muxer.js';
import {
  createPersistentPool,
  runWorkerPool,
  type DirectChunkRecord,
  type DirectSegmentRecord,
  type DirectStreamConfig,
  type PersistentPool,
  type SegmentJob,
  type SegmentStats
} from './pool.js';
import { createSegmentWriter, resolveWriteTarget, type SegmentWriter } from './stream-mux.js';

export type EncoderChoice = 'auto' | 'nvenc' | 'qsv' | 'amf' | 'vaapi' | 'vt' | 'x264';
export type SeekMode = 'auto' | 'custom' | 'media' | 'remotion' | 'hyperframes' | 'fx-bridge' | 'virtual-time';

/** Remotion bundle options (the entry is the bundle's index.html, e.g. from `npx remotion bundle`). */
export interface RemotionOptions {
  /** Composition id. Optional when the bundle has exactly one composition. */
  composition?: string;
  /** Input props, merged over the composition's defaultProps (like `remotion render --props`). */
  props?: Record<string, unknown>;
}

// The pool, daemon and worker carry the seek mode as one string; Remotion options ride along as
// "remotion:{json}" (or "auto:{json}"), parsed again in electron/page-hosts.cjs.
function validateRemotionOptions(remotion: RemotionOptions | undefined, seek: SeekMode): void {
  if (remotion === undefined) return;
  if (seek !== 'auto' && seek !== 'remotion') {
    throw new Error(`Remotion options (composition, props) need seek "auto" or "remotion", not "${seek}".`);
  }
  if (remotion.composition !== undefined && (typeof remotion.composition !== 'string' || remotion.composition === '')) {
    throw new Error('Invalid Remotion composition: must be a non-empty string.');
  }
  if (remotion.props !== undefined && (remotion.props === null || typeof remotion.props !== 'object' || Array.isArray(remotion.props))) {
    throw new Error('Invalid Remotion props: must be a JSON object.');
  }
}

/** Page preparation before frame 0: which element to keep, which controls to click. */
export interface PageOptions {
  /**
   * CSS selector of the element to render on its own (a player's <canvas>, say): it fills the
   * frame and everything else on the page is hidden. A <canvas>, <video> or <img> keeps its
   * aspect ratio (letterboxed on black).
   */
  element?: string;
  /**
   * CSS selectors clicked in order at virtual time 0, before the first frame (a player's play
   * button). 'none' turns off the automatic play click of --seek auto.
   */
  click?: string[] | 'none';
  /**
   * A page opened from a file may load only the files of its project (the folder of the entry, or
   * the root of its package or workspace, never the home folder), and seek2mp4 reads no other file
   * for it. Without it, such a page can read any file the user can, as in 0.2.12, and a render warns
   * when it reads one outside its project. Use it for pages that you did not write. In
   * createRenderer(), it is set for the whole renderer; create another renderer to change it.
   */
  strictFiles?: boolean;
}

/** Values for a HyperFrames composition's variables, like `hyperframes render --variables`. */
export type HyperframesVariables = Record<string, unknown>;

/** What the page is told about a HyperFrames project. */
interface PageComposition { fps?: number; fonts?: string; media?: Record<string, string>; served?: 'document' | 'fragment'; effects?: boolean }
interface PreparedComposition extends PageComposition { project: HyperframesProject | null; warnings: string[] }

// A HyperFrames project names fonts, and may be served over http: read its files before the page opens.
// Dispose the project when the render is over: the page reads its copies of remote media.
async function prepareComposition(entry: string, seek: SeekMode | undefined, fps: number, variables?: HyperframesVariables, opts: { media?: boolean; sound?: boolean; ffmpegPath?: string; strictFiles?: boolean } = {}): Promise<PreparedComposition> {
  const none: PreparedComposition = { project: null, warnings: [] };
  if (seek !== undefined && seek !== 'auto' && seek !== 'hyperframes') return none;
  const project = await loadHyperframesProject(entry, { variables, media: opts.media, sound: opts.sound, ffmpeg: () => resolveFfmpeg(opts.ffmpegPath), strictFiles: opts.strictFiles });
  if (!project) return none;
  const sheet = await hyperframesFontSheet(project.texts, { styles: project.styles, remote: project.baseUrl !== null });
  const missing = sheet?.unavailable ?? [];
  return {
    project,
    fps,
    fonts: sheet?.file ?? (sheet?.css || undefined),
    media: project.media,
    served: project.served,
    effects: usesHyperframesEffects(project.texts),
    warnings: [...project.warnings, ...(missing.length === 0 ? [] : [
      `seek2mp4: warning — Google Fonts could not be reached for ${missing.join(', ')}. Text in ${missing.length === 1 ? 'that font' : 'those fonts'} uses a font of this machine; connect once, or add an @font-face with a local file.`
    ])]
  };
}

function validateVariables(variables: unknown): void {
  if (variables !== undefined && (variables === null || typeof variables !== 'object' || Array.isArray(variables))) {
    throw new Error('Invalid variables: must be a JSON object of variable id to value.');
  }
}

function seekModeWire(seek: SeekMode | undefined, remotion: RemotionOptions | undefined, allowStatic?: boolean, page?: PageOptions, composition?: PageComposition & { variables?: HyperframesVariables }): string {
  const mode = seek ?? 'auto';
  const payload: Record<string, unknown> = {};
  if (remotion && remotion.composition !== undefined) payload.composition = remotion.composition;
  if (remotion && remotion.props !== undefined) payload.props = remotion.props;
  if (allowStatic) payload.allowStatic = true;
  if (composition?.variables && Object.keys(composition.variables).length > 0) payload.variables = composition.variables;
  if (composition?.fonts) payload.fonts = composition.fonts;
  if (composition?.media && Object.keys(composition.media).length > 0) payload.media = composition.media;
  if (composition?.served) payload.served = composition.served;
  if (composition?.effects) payload.effects = true;
  if (composition?.fps) payload.fps = composition.fps;
  if (page?.element) payload.element = page.element;
  if (page?.click === 'none' || (Array.isArray(page?.click) && page.click.length > 0)) payload.click = page.click;
  if (page?.strictFiles) payload.strictFiles = true;
  if (Object.keys(payload).length === 0) return mode;
  return `${mode}:${JSON.stringify(payload)}`;
}
export type BlurMode = 'subframe' | 'optical-flow';
export type NvencPreset = 'fast' | 'balanced' | 'quality';
export type ResolvedEncoder = 'nvenc' | 'qsv' | 'amf' | 'vaapi' | 'vt' | 'x264' | 'prores' | 'prores-vt' | 'vp9';
export type AudioOption = 'none' | 'auto' | (string & {});

export interface AudioTrackSummary {
  codec: string;
  sampleRate: number;
  channels: number;
  samples: number;
  bytes: number;
  sourcePath?: string;
}
export type OutputFormat = 'mp4' | 'fmp4' | 'mov' | 'webm';
/**
 * Segment length in seconds, or "auto": one segment per worker for MP4 file renders
 * (max(1, ceil(duration / workers)) seconds). Live fMP4 streams keep the 2 s default with "auto".
 * With "auto" the keyframe positions follow the worker count, so output bytes differ between
 * worker counts (frames differ only at the encoder level). Use a fixed number for byte-identical
 * output across worker counts.
 */
export type SegmentSecondsOption = number | 'auto';
export type ResolvedMuxer = 'direct-stream' | 'fmp4-stream' | 'native-mp4' | 'ffmpeg';

export interface GpuDeviceCapability {
  name: string;
  nvencEngines: number;
  vramMiB: number;
}

export interface GpuCapabilities {
  gpuRenderer: string;
  nvencAvailable: boolean;
  nvencEngines: number;
  nvencEnginesSource: 'env' | 'nvml' | 'dxgi' | 'none';
  physicalGpus: number;
  vramMiB: number;
  physicalCores: number;
  gpus: GpuDeviceCapability[];
  nvofAvailable: boolean;
  nvofApiVersion: string;
  /** Compute-shader optical flow can run here (experimental, only with SEEK2MP4_FLOW_SOURCE=compute). */
  computeFlowAvailable?: boolean;
  /** Active optical-flow source on this machine ("nvof", "compute", or ""). */
  opticalFlowSource?: string;
  /** PCI vendor of the render adapter (0x8086 Intel, 0x1002 AMD, 0x10de NVIDIA), 0 if unknown. */
  adapterVendorId: number;
  /** Hardware H.264 encoder MFT of an Intel or AMD render adapter ("" if none). */
  mfEncoder: string;
  /** Direct AMF runtime (amfrt64.dll) available on an AMD render adapter. */
  amfAvailable?: boolean;
}

export interface DefaultWorkersInput {
  /** Physical CPU core count (<= 0 if unavailable). */
  physicalCores?: number;
  /** Logical CPU thread count (e.g. os.cpus().length). */
  logicalCores: number;
  /** Dedicated GPU VRAM in MiB (<= 0 if unavailable). */
  vramMiB?: number;
  /** Detected NVENC engine count (0 for non-NVENC encoders or unknown). */
  nvencEngines: number;
  /** Resolved video encoder. */
  encoder: ResolvedEncoder;
  /** Optional segment count upper bound. */
  segments?: number;
  /** Optional one-shot clip duration in seconds for the short-clip worker cap: duration x subframes <= 4 s: 1, <= 8 s: 2. */
  durationSec?: number;
  /** Capture backend (default 'gpu'). */
  backend?: Backend;
  /** Captures per output frame: --subframes, or 1 with optical flow (CPU backend sizing and the short-clip cap). */
  subframes?: number;
  /** CPU backend with macOS GPU capture (Metal compositing into an IOSurface). */
  macGpu?: boolean;
}

export interface RenderOptions {
  entry: string;
  /**
   * Query string added to the entry URL ("render=1" or "?render=1&t=0"); keys already in the
   * URL are replaced. Works for local files too, where there is no other way to pass one.
   */
  query?: string;
  output: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  subframes?: number;
  shutter?: number;
  /**
   * Motion-blur method:
   * - "subframe" (default): capture `subframes` shutter timestamps per frame and average on GPU.
   * - "optical-flow": capture 1 frame per step (+1 segment lookahead) and synthesize motion blur
   *   via NVIDIA Hardware Optical Flow (NVOF) + directional blur compute shaders.
   */
  blurMode?: BlurMode;
  workers?: number;
  segmentSeconds?: SegmentSecondsOption;
  seek?: SeekMode;
  /** Allow rendering a static page with no seek(), rAF, timers, WAAPI, or <video>. */
  allowStatic?: boolean;
  /** See PageOptions.strictFiles. */
  strictFiles?: boolean;
  /** See PageOptions.element. */
  element?: string;
  /** See PageOptions.click. */
  click?: string[] | 'none';
  /** HyperFrames: values for the composition's variables. */
  variables?: HyperframesVariables;
  /** Remotion bundle options: which composition to render and its input props. */
  remotion?: RemotionOptions;
  /**
   * Rasterize with Chromium's Skia Graphite instead of Ganesh. Heavy canvas 2D (thousands of
   * strokes per frame) renders about 2.5x faster, but output is not byte-repeatable (it changes
   * between runs and worker counts) and Graphite can mis-draw some paths. Off by default.
   */
  graphite?: boolean;
  /**
   * Automatically promote JS-animated DOM elements (inline `style.transform !== 'none'`) with
   * `will-change: transform` so Chromium composites cached GPU tiles instead of re-rasterizing
   * them every frame. On by default; set to `false` (`--no-composite-transforms`) to force
   * per-frame DOM re-rasterization. Skips elements scaled >2x, perspective/preserve-3d, and caps
   * promoted layer area to protect VRAM.
   */
  compositeTransforms?: boolean;
  /**
   * With subframes >= 2, paint up to 8 subframes of a frame in one Chromium paint, one per copy
   * of the page in a grid (local file entries only). Output is repeatable but not byte-identical
   * to a normal render: gradients can differ by one level. Pages that decode video get slower,
   * because every copy decodes its own video.
   */
  atlas?: boolean;
  /** Preserve RGBA transparency and output ProRes 4444 (.mov) or VP9 alpha (.webm). */
  transparent?: boolean;
  /**
   * CPU backend: when the page's own window.seek(t) returns exactly false ("nothing changed since the
   * last call"), repeat the last frame instead of drawing it again. Default false, and the return
   * value is ignored: a page that returns false by accident would stand still.
   */
  holdFrames?: boolean;
  encoder?: EncoderChoice;
  /** Output container format: "mp4" (+faststart, default), "fmp4" (fragmented streaming MP4), "mov" (ProRes 4444 alpha), or "webm" (VP9 alpha). */
  format?: OutputFormat;
  /** Hardware speed/quality preset: "balanced" (default), "fast" (peak FPS), or "quality". */
  preset?: NvencPreset;
  /** Audio muxing: "none" (default), "auto" (detect local <video>/<audio>), or explicit audio/video file path (.mp4/.m4a natively, .mp3/.wav/.ogg via FFmpeg). */
  audio?: AudioOption;
  /** Timeout in ms for page load and window.ready (default: 30000; document.fonts.ready capped at 10000). */
  loadTimeout?: number;
  /**
   * Constant QP. Default: 11 for NVENC, 14 for QSV/AMF. On NVENC (measured on an RTX 3060
   * Laptop) QP <= 12 encodes 9-25% faster than QP 14 at higher quality; see
   * docs/PERFORMANCE-RESEARCH.md.
   */
  qp?: number;
  crf?: number;
  ffmpegPath?: string;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
  /**
   * When true, return after the output MP4 is fully written and closed without awaiting Electron's
   * OS teardown; each worker cleans up its own temp/user-data dir and cache lock after exiting.
   * Defaults to false for the programmatic API (the one-shot CLI enables it unless SEEK2MP4_DETACH_EXIT=0).
   */
  detachShutdown?: boolean;
}

export interface RenderResult {
  frames: number;
  wallMs: number;
  outputBytes: number;
  encoder: ResolvedEncoder;
  blurMode: BlurMode;
  muxer: ResolvedMuxer;
  muxMs: number;
  nvencEngines: number;
  segments: number;
  workers: number;
  /** True if an audio track was muxed into the output MP4. */
  audio?: boolean;
  /** Metadata of the muxed audio track, when present. */
  audioTrack?: AudioTrackSummary;
  /** GPU renderer string of the device that captured the frames. */
  gpuRenderer: string;
  /** Per-segment timings and counters, in segment order. */
  segmentStats: SegmentStats[];
  /** Pool scheduling Gantt, idle ratios, and per-frame duration percentiles. */
  poolStats: PoolTelemetry;
  /** Non-fatal warnings detected during rendering (e.g. multi-worker VT observers). */
  warnings?: string[];
}

export interface RendererOptions {
  /** Optional initial HTML file path or http(s) URL to pre-load during warm startup. */
  entry?: string;
  /**
   * Query string added to the entry URL ("render=1" or "?render=1&t=0"); keys already in the
   * URL are replaced. Works for local files too, where there is no other way to pass one.
   */
  query?: string;
  width: number;
  height: number;
  fps: number;
  subframes?: number;
  shutter?: number;
  blurMode?: BlurMode;
  workers?: number;
  seek?: SeekMode;
  allowStatic?: boolean;
  strictFiles?: boolean;
  element?: string;
  click?: string[] | 'none';
  /** HyperFrames: values for the composition's variables. */
  variables?: HyperframesVariables;
  remotion?: RemotionOptions;
  graphite?: boolean;
  compositeTransforms?: boolean;
  atlas?: boolean;
  transparent?: boolean;
  /** See RenderOptions.holdFrames. */
  holdFrames?: boolean;
  encoder?: EncoderChoice;
  preset?: NvencPreset;
  qp?: number;
  crf?: number;
  ffmpegPath?: string;
  loadTimeout?: number;
}

export interface RendererJobOptions {
  /** Optional entry override; omits navigation cost when unchanged from the warm page. */
  entry?: string;
  /** Query string for this job's entry; defaults to the renderer's query. */
  query?: string;
  output: string;
  duration: number;
  format?: OutputFormat;
  segmentSeconds?: SegmentSecondsOption;
  seek?: SeekMode;
  allowStatic?: boolean;
  /** Must match the renderer's strictFiles setting when given; create another renderer to change it. */
  strictFiles?: boolean;
  element?: string;
  click?: string[] | 'none';
  /** HyperFrames: values for the composition's variables. */
  variables?: HyperframesVariables;
  remotion?: RemotionOptions;
  audio?: AudioOption;
  loadTimeout?: number;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
}

export type RenderStreamOptions = Omit<RenderOptions, 'output' | 'format' | 'transparent'> & { chunkFrames?: number };

export interface RenderStreamHandle {
  /** Live Fragmented MP4 (fMP4) byte stream emitting fragments in real time as GPU segments complete. */
  stream: Readable;
  /** Resolves with full render statistics once the stream has ended cleanly. */
  done: Promise<RenderResult>;
}

export type RendererStreamJobOptions = Omit<RendererJobOptions, 'output' | 'format'> & { chunkFrames?: number };

export interface Renderer {
  readonly workers: number;
  readonly encoder: ResolvedEncoder;
  readonly blurMode: BlurMode;
  readonly nvencEngines: number;
  readonly gpuRenderer: string;
  render(job: RendererJobOptions): Promise<RenderResult>;
  /** Streams live Fragmented MP4 (fMP4) chunks directly from warm workers with near-zero startup TTFB. */
  renderStream(job: RendererStreamJobOptions): RenderStreamHandle;
  close(): Promise<void>;
}

function validatePageOptions(opts: PageOptions & { atlas?: boolean }): void {
  if (opts.element !== undefined && (typeof opts.element !== 'string' || !opts.element.trim())) {
    throw new Error('Invalid element: give a CSS selector.');
  }
  if (opts.click !== undefined && opts.click !== 'none'
    && !(Array.isArray(opts.click) && opts.click.every((c) => typeof c === 'string' && c.trim() !== ''))) {
    throw new Error('Invalid click: give CSS selectors, or "none".');
  }
  if (opts.atlas && (opts.element || Array.isArray(opts.click))) {
    throw new Error('--element and --click do not work with --atlas.');
  }
}

const VALID_OUTPUT_FORMATS = new Set<string>(['mp4', 'fmp4', 'mov', 'webm']);

export function resolveOutputFormat(
  output: string,
  format: OutputFormat | undefined,
  transparent: boolean | undefined
): OutputFormat {
  if (format !== undefined && !VALID_OUTPUT_FORMATS.has(format)) {
    throw new Error(`Invalid format (${String(format)}): must be "mp4", "fmp4", "mov", or "webm".`);
  }
  const extMatch = /\.(mp4|mov|webm)$/i.exec(output);
  const ext = extMatch ? extMatch[1].toLowerCase() : null;
  if (transparent) {
    if (format === 'mp4' || format === 'fmp4') {
      throw new Error(`Transparent output (--transparent) requires format "mov" (ProRes 4444) or "webm" (VP9 alpha), not "${format}".`);
    }
    const resolved: OutputFormat = format ?? (ext === 'webm' ? 'webm' : 'mov');
    if (ext && ext !== resolved) {
      if (ext === 'mp4') {
        throw new Error('Transparent output (--transparent) cannot use an .mp4 container (H.264 has no alpha). Use a .mov (ProRes 4444) or .webm (VP9 alpha) output path.');
      }
      throw new Error(`Output extension ".${ext}" does not match format "${resolved}". Use a .${resolved} output path or pass --format ${ext}.`);
    }
    return resolved;
  }
  if (format === 'mov' || format === 'webm') {
    throw new Error(`Format "${format}" requires --transparent (transparent: true).`);
  }
  return format ?? 'mp4';
}

function validateOptions(opts: RenderOptions): void {
  if (!opts.entry || typeof opts.entry !== 'string') {
    throw new Error('Missing required option: entry (file path or http(s) URL).');
  }
  if (!opts.output || typeof opts.output !== 'string') {
    throw new Error('Missing required option: output (path to output .mp4 file).');
  }
  validatePageOptions(opts);
  if (!Number.isInteger(opts.width) || opts.width <= 0 || opts.width % 2 !== 0) {
    throw new Error(`Invalid width (${opts.width}): width must be a positive even integer for yuv420p.`);
  }
  if (!Number.isInteger(opts.height) || opts.height <= 0 || opts.height % 2 !== 0) {
    throw new Error(`Invalid height (${opts.height}): height must be a positive even integer for yuv420p.`);
  }
  if (typeof opts.fps !== 'number' || !Number.isFinite(opts.fps) || opts.fps <= 0) {
    throw new Error(`Invalid fps (${opts.fps}): fps must be a positive number.`);
  }
  if (typeof opts.duration !== 'number' || !Number.isFinite(opts.duration) || opts.duration <= 0) {
    throw new Error(`Invalid duration (${opts.duration}): duration must be a positive number of seconds.`);
  }
  const sub = opts.subframes ?? 1;
  if (!Number.isInteger(sub) || sub < 1 || sub > 16) {
    throw new Error(`Invalid subframes (${sub}): subframes must be an integer between 1 and 16.`);
  }
  const shutter = opts.shutter ?? 0.5;
  if (typeof shutter !== 'number' || !Number.isFinite(shutter) || shutter < 0 || shutter > 1) {
    throw new Error(`Invalid shutter (${shutter}): shutter must be a number between 0 and 1.`);
  }
  if (opts.workers !== undefined && (!Number.isInteger(opts.workers) || opts.workers < 1)) {
    throw new Error(`Invalid workers (${opts.workers}): workers must be a positive integer.`);
  }
  resolveSegmentSeconds(opts.segmentSeconds, opts.duration, opts.workers ?? 1);
  const seekMode = opts.seek ?? 'auto';
  if (seekMode !== 'auto' && seekMode !== 'custom' && seekMode !== 'media' && seekMode !== 'remotion' && seekMode !== 'hyperframes' && seekMode !== 'fx-bridge' && seekMode !== 'virtual-time') {
    throw new Error(`Invalid seek mode (${seekMode}): must be "auto", "custom", "media", "remotion", "hyperframes", "fx-bridge", or "virtual-time".`);
  }
  validateRemotionOptions(opts.remotion, seekMode);
  validateVariables(opts.variables);
  const blurMode = opts.blurMode ?? 'subframe';
  if (blurMode !== 'subframe' && blurMode !== 'optical-flow') {
    throw new Error(`Invalid blurMode (${blurMode}): must be "subframe" or "optical-flow".`);
  }
  if (blurMode === 'optical-flow' && opts.subframes !== undefined && opts.subframes > 1) {
    throw new Error('Cannot combine blurMode "optical-flow" (--nvof) with subframes > 1: NVOF synthesizes motion blur from 1 capture per frame using --shutter.');
  }
  if ((opts as any).format !== undefined && !['mp4', 'fmp4', 'mov', 'webm'].includes((opts as any).format)) {
    throw new Error(`Invalid format (${String((opts as any).format)}): must be "mp4", "fmp4", "mov", or "webm".`);
  }
  const transparent = Boolean(opts.transparent);
  if (transparent) {
    resolveOutputFormat(opts.output, opts.format, true);
    if (blurMode === 'optical-flow') {
      throw new Error('Cannot combine --transparent with blurMode "optical-flow" (--nvof). Use --subframes N for motion blur with alpha.');
    }
    if (opts.atlas) {
      throw new Error('Cannot combine --transparent with --atlas.');
    }
  } else if (opts.format === 'mov' || opts.format === 'webm') {
    throw new Error(`Format "${opts.format}" is for transparent alpha output; pass --transparent (or use format "mp4" / "fmp4" for opaque H.264).`);
  }
  const preset = opts.preset ?? 'balanced';
  if (preset !== 'fast' && preset !== 'balanced' && preset !== 'quality') {
    throw new Error(`Invalid preset (${preset}): must be "fast", "balanced", or "quality".`);
  }
  const enc = opts.encoder ?? 'auto';
  if (enc !== 'auto' && enc !== 'nvenc' && enc !== 'qsv' && enc !== 'amf' && enc !== 'vaapi' && enc !== 'vt' && enc !== 'x264') {
    throw new Error(`Invalid encoder (${enc}): must be "auto", "nvenc", "qsv", "amf", "vaapi", "vt", or "x264".`);
  }
  if (transparent && enc !== 'auto') {
    const resolvedFmt = resolveOutputFormat(opts.output, opts.format, true);
    if (!(resolvedFmt === 'mov' && enc === 'vt')) {
      throw new Error(`Encoder "${enc}" does not support --transparent alpha output (omit --encoder for auto ProRes 4444 / VP9 alpha).`);
    }
  }
  if (opts.audio !== undefined && (typeof opts.audio !== 'string' || !opts.audio.trim())) {
    throw new Error('Invalid audio option: expected "none", "auto", or a path to an audio/MP4 file.');
  }
  if (opts.loadTimeout !== undefined && (!Number.isFinite(opts.loadTimeout) || opts.loadTimeout <= 0)) {
    throw new Error(`Invalid loadTimeout (${opts.loadTimeout}): must be a positive number of milliseconds.`);
  }
}

/**
 * Default segment length on the CPU backend. Each segment starts with an IDR frame, so segment
 * boundaries must not depend on the worker count or the output would differ between machines
 * (README: byte-identical across worker counts). 2 s segments left workers idle on short clips
 * (2 s sub=8: 13.5 s on one worker vs 7.1 s split), so the clip is cut into 12 pieces instead
 * (balances 1, 2, 3, 4 and 6 workers). A segment is never longer than 2 s, nor shorter than
 * max(0.25, 1/sub) s: 1 s without blur, where frames are cheap. So a 2 s clip is 2 segments at
 * sub=1 and 8 at sub=4; 24 s and longer is 2 s segments. Until 0.2.3 sub=1 used 6 pieces: on the
 * 15 s canvas reel, whose middle costs ~4x the rest per frame, two 2 s segments then kept two
 * workers busy to the end while the third ran dry (21.0 s, against 19.0 s with 12 pieces and +1.6%
 * file size; dom-motion 12 s: same time, -15% size). Pass segmentSeconds: 'auto' to split by worker
 * count instead (output then depends on the worker count).
 */
export function cpuCanonicalSegmentSeconds(duration: number, subframes: number): number {
  const sub = Math.max(1, Math.floor(subframes) || 1);
  const minLen = Math.max(0.25, 1 / sub);
  return Math.min(2, Math.max(minLen, duration / 12));
}

/**
 * Round 18 (B1): splits totalFrames across workers so segment frame counts differ by at most 1.
 */
export function computeAutoSegmentFrames(totalFrames: number, workers: number): number[] {
  const total = Math.max(1, Math.floor(totalFrames) || 1);
  const w = Math.max(1, Math.min(Math.floor(workers) || 1, total));
  const base = Math.floor(total / w);
  const rem = total % w;
  return Array.from({ length: w }, (_, i) => base + (i < rem ? 1 : 0));
}

/**
 * Resolves the segmentSeconds option to a concrete segment length. "auto" splits frames evenly across
 * workers (differing by at most 1 frame, duration / workers s) for MP4 file renders, removing the
 * per-segment compositor reset and NVENC reconfigure between segments; streams keep the 2 s default so
 * TTFB does not grow. The explicit default stays 2 s so existing outputs stay byte-identical.
 */
export function resolveSegmentSeconds(value: SegmentSecondsOption | undefined, duration: number, workers: number, streaming = false): number {
  if (value === undefined) return 2;
  if (value === 'auto') {
    if (streaming) return 2;
    return duration / Math.max(1, Math.floor(workers) || 1);
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid segmentSeconds (${String(value)}): segmentSeconds must be a positive number or "auto".`);
  }
  return value;
}

export function applyEntryQuery(url: string, query: string | undefined): string {
  if (query === undefined || query === '') return url;
  const u = new URL(url);
  for (const [k, v] of new URLSearchParams(query.replace(/^\?/, ''))) u.searchParams.set(k, v);
  return u.href;
}

const NETWORK_ENTRY = 'is on a network share, which seek2mp4 does not open: on Windows, opening it could send your Windows login to that computer. Copy the project to a local drive and render it from there (docs/pages.md, "Local files").';

function resolveEntryUrl(entry: string, query?: string): string {
  if (/^https?:\/\//i.test(entry)) return applyEntryQuery(entry, query);
  if (/^file:\/\//i.test(entry)) {
    let host = '';
    try { host = new URL(entry).host.toLowerCase(); } catch { /* Chromium reports it */ }
    let file: string | null = null;
    try { file = fileURLToPath(entry.split(/[?#]/)[0]); } catch { /* not a path */ }
    if ((host && host !== 'localhost') || (file && isNetworkFile(file))) throw new Error(`The entry ${entry} ${NETWORK_ENTRY}`);
    return applyEntryQuery(entry, query);
  }
  const abs = path.resolve(entry);
  if (isNetworkFile(abs)) throw new Error(`The entry "${abs}" ${NETWORK_ENTRY}`);
  if (!fs.existsSync(abs)) {
    throw new Error(`Entry file not found: "${abs}".`);
  }
  return applyEntryQuery(pathToFileURL(abs).href, query);
}

export interface PageInfo {
  /** The page's window.__fx bridge ({ bridge: 1, ready: true, duration, fps, seek }), or null. */
  fx: { duration: number | null; fps: number | null } | null;
  /** With probePage({ element }): that element's tag and own size (a canvas's width/height attributes). */
  element?: { tag: string; width: number; height: number } | null;
}

/**
 * Loads the entry once in Electron and reads its window.__fx bridge (after waiting for
 * __fx.ready), so a render can take duration and fps from the page. Costs one page load.
 */
export async function probePage(opts: { entry: string; query?: string; width?: number; height?: number; loadTimeout?: number; element?: string; fx?: boolean; strictFiles?: boolean }): Promise<PageInfo> {
  const url = resolveEntryUrl(opts.entry, opts.query);
  await ensureElectronRuntime();
  const backend = resolveBackend();
  const loadTimeoutMs = opts.loadTimeout ?? 30000;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-probe-'));
  const cfgPath = path.join(tmpDir, 'probe.json');
  const userDataDir = path.join(tmpDir, 'ud');
  fs.mkdirSync(userDataDir, { recursive: true });
  const chromiumArgs = backend === 'cpu' ? cpuBackendArgs() : GPU_RASTER_ARGS;
  fs.writeFileSync(cfgPath, JSON.stringify({
    probePage: { url, loadTimeoutMs, element: opts.element ?? null, fx: opts.fx ?? true, strictFiles: Boolean(opts.strictFiles) },
    backend,
    W: opts.width ?? 640,
    H: opts.height ?? 360,
    sub: 1,
    chromiumArgs,
    userDataDir,
    parentPid: process.pid
  }));
  const proc = spawn(resolveElectronBinary(), [...electronLaunchArgs(backend), path.join(electronDir(), 'worker.cjs')], {
    env: electronSpawnEnv({ ...swiftShaderEnv(chromiumArgs), SEEK2MP4_CFG: cfgPath }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...spawnGroupOptions()
  });
  return new Promise<PageInfo>((resolve, reject) => {
    const prefix = '__SEEK2MP4_EVENT__ ';
    let out = '';
    let stderr = '';
    let settled = false;
    const finish = (err: Error | null, info?: PageInfo) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (proc.pid && (proc.exitCode === null || process.platform !== 'win32')) killProcessTree(proc.pid);
      void waitProcessGroupsExit(proc.pid ? [proc.pid] : []).finally(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        if (err) reject(err);
        else resolve(info as PageInfo);
      });
    };
    const timer = setTimeout(() => finish(new Error(`Page probe of ${url} timed out`)), loadTimeoutMs * 2 + 30000);
    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      for (const line of out.split(/\r?\n/)) {
        if (!line.startsWith(prefix)) continue;
        try {
          const ev = JSON.parse(line.slice(prefix.length));
          if (ev.type === 'page-info') finish(null, { fx: ev.fx ?? null, element: ev.element ?? null });
          else if (ev.type === 'error') finish(new Error(String(ev.message)));
        } catch {}
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    proc.on('error', (err) => finish(err));
    proc.on('exit', (code) => {
      setTimeout(() => finish(new Error(
        `Electron exited with code ${code} while probing ${url}${stderr.trim() ? ': ' + stderr.trim().slice(-500) : ''}`
      )), 200);
    });
  });
}

const requireNode = createRequire(import.meta.url);

function tryLoadNativeAddonNode(): any {
  try {
    const addonPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'native', 'seek2mp4_gpu.node');
    return requireNode(addonPath);
  } catch {
    return null;
  }
}

let memoizedLiveGpuCaps: GpuCapabilities | null = null;
let memoizedGpuFingerprint: string | null = null;

function sanitizeNvencForVendor(caps: GpuCapabilities): GpuCapabilities {
  // nvencAvailable from the addon only means nvEncodeAPI64.dll loads and creates its function
  // list; a machine with leftover NVIDIA driver files but an AMD/Intel render adapter (no
  // usable NVIDIA device) still reports a phantom NVENC engine, and Direct NVENC then produces
  // no segment at all. Direct NVENC frames stay on the render adapter, so only trust the probe
  // when that adapter is NVIDIA; an unknown vendor (0) keeps the old behaviour.
  if (caps.adapterVendorId && caps.adapterVendorId !== 0x10de) {
    const isAmd = caps.adapterVendorId === 0x1002 || caps.adapterVendorId === 0x1022;
    return {
      ...caps,
      nvencAvailable: false,
      nvencEngines: 0,
      nvencEnginesSource: 'none',
      nvofAvailable: false,
      nvofApiVersion: '',
      ...(isAmd && caps.computeFlowAvailable
        ? { computeFlowAvailable: true }
        : {})
    };
  }
  return caps;
}

function applyNvencEnginesEnvOverride(caps: GpuCapabilities): GpuCapabilities {
  const envRaw = Number(process.env.SEEK2MP4_NVENC_ENGINES);
  if (Number.isInteger(envRaw) && envRaw >= 1 && envRaw <= 16) {
    return {
      ...caps,
      nvencEngines: envRaw,
      nvencEnginesSource: 'env',
      gpus: caps.gpus.map((g) => ({ ...g }))
    };
  }
  return {
    ...caps,
    gpus: caps.gpus.map((g) => ({ ...g }))
  };
}

/** Lightweight hardware + driver fingerprint (~15 ms cold) used to validate cached setup GPU capabilities. */
export function getGpuFingerprint(options?: { fresh?: boolean }): string {
  if (!options?.fresh && memoizedGpuFingerprint !== null) return memoizedGpuFingerprint;
  const addon = tryLoadNativeAddonNode();
  if (addon && typeof addon.getGpuFingerprint === 'function') {
    try {
      const fp = String(addon.getGpuFingerprint() || '');
      memoizedGpuFingerprint = fp;
      return fp;
    } catch {}
  }
  memoizedGpuFingerprint = '';
  return '';
}

/** Clears in-process memoized GPU capabilities and fingerprint (used on cache fallback and in tests). */
export function invalidateGpuCapsCache(): void {
  memoizedLiveGpuCaps = null;
  memoizedGpuFingerprint = null;
}

function probeLiveGpuCapabilities(): GpuCapabilities {
  const addon = tryLoadNativeAddonNode();
  if (addon && typeof addon.getGpuCapabilities === 'function') {
    try {
      const c = probeGpuCaps(getGpuFingerprint({ fresh: true }), () => addon.getGpuCapabilities(), () => gpuCapsInElectron());
      const caps: GpuCapabilities = {
        gpuRenderer: String(c.gpuRenderer || ''),
        nvencAvailable: Boolean(c.nvencAvailable),
        nvencEngines: Number(c.nvencEngines) || 0,
        nvencEnginesSource: (c.nvencEnginesSource || 'none') as GpuCapabilities['nvencEnginesSource'],
        physicalGpus: Number(c.physicalGpus) || 0,
        vramMiB: Number(c.vramMiB) || 0,
        physicalCores: Number(c.physicalCores) || 0,
        gpus: Array.isArray(c.gpus)
          ? c.gpus.map((g: any) => ({
            name: String(g.name || ''),
            nvencEngines: Number(g.nvencEngines) || 0,
            vramMiB: Number(g.vramMiB) || 0
          }))
          : [],
        nvofAvailable: Boolean(c.nvofAvailable),
        nvofApiVersion: String(c.nvofApiVersion || ''),
        computeFlowAvailable: Boolean(c.computeFlowAvailable),
        opticalFlowSource: String(c.opticalFlowSource || ''),
        adapterVendorId: Number(c.adapterVendorId) || 0,
        mfEncoder: String(c.mfEncoder || ''),
        amfAvailable: Boolean(c.amfAvailable)
      };
      const sanitized = sanitizeNvencForVendor(caps);
      if (!process.env.SEEK2MP4_NVENC_ENGINES) {
        memoizedLiveGpuCaps = sanitized;
      }
      return applyNvencEnginesEnvOverride(sanitized);
    } catch {}
  }
  const fallback: GpuCapabilities = {
    gpuRenderer: '',
    nvencAvailable: false,
    nvencEngines: 0,
    nvencEnginesSource: 'none',
    physicalGpus: 0,
    vramMiB: 0,
    physicalCores: 0,
    gpus: [],
    nvofAvailable: false,
    nvofApiVersion: '',
    computeFlowAvailable: false,
    opticalFlowSource: '',
    adapterVendorId: 0,
    mfEncoder: '',
    amfAvailable: false
  };
  return applyNvencEnginesEnvOverride(fallback);
}

function resolveGpuCapabilitiesInternal(live: boolean): { caps: GpuCapabilities; fromSetupCache: boolean } {
  if (!live && process.env.SEEK2MP4_GPU_CAPS_CACHE !== '0') {
    if (memoizedLiveGpuCaps) {
      return { caps: applyNvencEnginesEnvOverride(memoizedLiveGpuCaps), fromSetupCache: false };
    }
    const cached = readValidatedSetupGpuCaps();
    if (cached) {
      return { caps: applyNvencEnginesEnvOverride(sanitizeNvencForVendor(cached)), fromSetupCache: true };
    }
  }
  return { caps: probeLiveGpuCapabilities(), fromSetupCache: false };
}

export function getGpuCapabilities(options?: { live?: boolean }): GpuCapabilities {
  return resolveGpuCapabilitiesInternal(Boolean(options?.live)).caps;
}

/** Whether the CPU backend's worker count follows macOS GPU capture. SEEK2MP4_MAC_WORKERS=0 keeps the general rule. */
export function macWorkerSizing(backend: Backend, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return backend === 'cpu' && env.SEEK2MP4_MAC_WORKERS !== '0' && macGpuCapture(platform, env);
}

export function computeDefaultWorkers(input: DefaultWorkersInput): number {
  if (input.backend === 'cpu') {
    // CPU backend: each worker is a single-threaded capture loop (Electron main thread) plus
    // compositor, renderer and libx264 (3 threads), so throughput scales with cores until they saturate.
    // Measured on 4 cores, dom-motion 1080x1920, with shared-memory capture: sub=1 best at 3 workers
    // (3.9 s; 4 workers 4.5 s), sub=8 best at 4. The canvas reel (15 s) is the same at 3 and 4. No
    // NVENC or GPU start-up cost to amortize, so there is no short-clip cap; short clips are cut into
    // shorter segments instead (cpuCanonicalSegmentSeconds).
    const logical = Math.max(1, Number(input.logicalCores) || 1);
    // Leave a core for libx264 only when it runs on the CPU. A hardware encoder through ffmpeg
    // (h264_nvenc on a Colab/cloud NVIDIA GPU, QSV, AMF) frees it: simulated on 2 cores with a
    // near-free encoder, 2 workers beat 1 by ~1.3x (5.7-6.5 s vs 7.8-8.2 s, 6 s 1080x1920@60).
    const reserveForCpuEnc = (input.encoder === 'x264' || input.encoder === 'prores' || input.encoder === 'vp9')
      && (input.subframes ?? 1) <= 1;
    let w = reserveForCpuEnc ? logical - 1 : logical;
    // macOS GPU capture: the GPU composites, and each worker brings a GPU process and up to two
    // libx264 processes. One worker per three cores: on 6 cores 2 workers beat the 5 above on every
    // page measured, with and without blur (round 68).
    if (input.macGpu && input.encoder === 'x264') w = Math.round(logical / 3);
    w = Math.max(1, Math.min(8, w));
    if (typeof input.segments === 'number' && input.segments > 0) w = Math.min(w, input.segments);
    return w;
  }
  const physicalCores = Number(input.physicalCores) || 0;
  const logicalCores = Math.max(1, Number(input.logicalCores) || 1);
  const vramMiB = Number(input.vramMiB) || 0;
  const nvencEngines = input.encoder === 'nvenc' ? Math.max(1, Number(input.nvencEngines) || 1) : 0;
  const minForNvenc = input.encoder === 'nvenc' ? nvencEngines : 1;

  let workers: number;
  if (physicalCores > 0 || vramMiB > 0) {
    // Hardware-aware cap (round 29 USL + VRAM study):
    // - Reserve 1 physical core for OS/Electron main/NVENC/mux (avoids +47% SMT sibling penalty).
    // - Keep 20% VRAM headroom + 1024 MiB desktop baseline, ~700 MiB per heavy worker.
    // - Scale NVENC cap at max(4, nvencEngines * 4).
    const cpuCap = physicalCores > 0
      ? Math.max(1, physicalCores - 1)
      : Math.max(1, Math.floor(logicalCores / 2));
    const vramCap = vramMiB > 0
      ? Math.max(1, Math.floor((vramMiB * 0.8 - 1024) / 700))
      : Infinity;
    const nvencCap = Math.max(4, nvencEngines * 4);
    const hwCap = Math.min(cpuCap, vramCap);
    const floor = Math.min(Math.max(2, minForNvenc), hwCap);
    workers = Math.max(floor, Math.min(hwCap, nvencCap));
  } else {
    // Fallback when physical core / VRAM queries are unavailable.
    const maxAutoWorkers = Math.max(4, minForNvenc * 2);
    workers = Math.max(minForNvenc, Math.min(maxAutoWorkers, Math.floor(logicalCores / 2)));
  }

  const envNvencRaw = Number(process.env.SEEK2MP4_NVENC_ENGINES);
  const hasExplicitNvencOverride = Number.isInteger(envNvencRaw) && envNvencRaw >= 1 && envNvencRaw <= 16;
  if (
    typeof input.durationSec === 'number'
    && Number.isFinite(input.durationSec)
    && input.durationSec > 0
    && process.env.SEEK2MP4_DURATION_WORKER_CAP !== '0'
    && !hasExplicitNvencOverride
  ) {
    // Short one-shot renders: each extra worker costs ~150-200 ms of serialized D3D11/NVENC start-up, which pays
    // off only with enough captures to share (round 38, measured at subframes 1). The work is frames x subframes,
    // so the cap counts capture-seconds: a 6 s clip with --subframes 8 is 48 s of captures and keeps the hardware
    // default (RTX 5060: 2 workers took 3.04 s where 3 took 2.25 s). Optical flow arrives here as subframes 1.
    const captureSec = input.durationSec * Math.max(1, Math.floor(Number(input.subframes) || 1));
    if (captureSec <= 4) workers = Math.min(workers, 1);
    else if (captureSec <= 8) workers = Math.min(workers, 2);
  }

  if (typeof input.segments === 'number' && input.segments > 0) {
    workers = Math.min(workers, input.segments);
  }
  return Math.max(1, workers);
}

/**
 * Hardware upper limit for adaptive worker scaling.
 * Reserves 1 physical core and 20% VRAM headroom (+ 1 GiB baseline, ~700 MiB/worker),
 * and caps AMD at 6 until the 8-worker variance on canvas-reel is explained.
 */
export function computeMaxWorkers(input: DefaultWorkersInput & { adapterVendorId?: number }): number {
  if (input.backend === 'cpu') return computeDefaultWorkers(input);
  const physicalCores = Number(input.physicalCores) || 0;
  const logicalCores = Math.max(1, Number(input.logicalCores) || 1);
  const vramMiB = Number(input.vramMiB) || 0;
  const isAmd = input.adapterVendorId === 0x1002 || input.adapterVendorId === 0x1022;
  const nvencEngines = input.encoder === 'nvenc' ? Math.max(1, Number(input.nvencEngines) || 1) : 0;
  const cpuCap = physicalCores > 0
    ? Math.max(1, physicalCores - 1)
    : Math.max(1, Math.floor(logicalCores / 2));
  const vramCap = vramMiB > 0
    ? Math.max(1, Math.floor((vramMiB * 0.8 - 1024) / 700))
    : Infinity;
  const hwCap = Math.min(cpuCap, vramCap);
  const encCap = isAmd ? 6 : Math.max(4, nvencEngines * 4);
  let max = Math.max(1, Math.min(hwCap, encCap));
  if (
    typeof input.durationSec === 'number'
    && Number.isFinite(input.durationSec)
    && input.durationSec > 0
    && process.env.SEEK2MP4_DURATION_WORKER_CAP !== '0'
  ) {
    const captureSec = input.durationSec * Math.max(1, Math.floor(Number(input.subframes) || 1));
    if (captureSec <= 4) max = Math.min(max, 1);
    else if (captureSec <= 8) max = Math.min(max, 2);
  }
  if (typeof input.segments === 'number' && input.segments > 0) {
    max = Math.min(max, input.segments);
  }
  return Math.max(1, max);
}

// Direct encoders that were found but could not start in this process (old GPU/driver, refused frame
// size, no free session): the rest of the process moves down the chain (AMF -> Media Foundation -> ffmpeg).
let amfStartFailed = false;
let mfStartFailed = false;

export function directAmfStartFailed(): boolean {
  return amfStartFailed;
}

export function mediaFoundationStartFailed(): boolean {
  return mfStartFailed;
}

/**
 * True when `err` says that Direct AMF or the Media Foundation encoder could not start, which happens
 * before any frame is encoded. The caller renders again with the next encoder in the chain.
 */
export function noteMfStartFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const am = /Direct AMF encoder could not start: (.*?) failed/.exec(msg);
  if (am) {
    if (!amfStartFailed) {
      amfStartFailed = true;
      process.stderr.write(`warning: Direct AMF encoder could not start (${am[1]}). Encoding with the next available encoder instead.\n`);
    }
    return true;
  }
  const m = /Media Foundation encoder \(([^)]*)\) could not start: (.*?) failed/.exec(msg);
  if (!m) return false;
  if (!mfStartFailed) {
    mfStartFailed = true;
    process.stderr.write(`warning: the GPU driver's encoder (${m[1]}) could not start (${m[2]}). Encoding through ffmpeg instead, which is slower.\n`);
  }
  return true;
}

/**
 * Whether the native engine drives AMD's AMF runtime (amfrt64.dll) directly on this machine.
 * SEEK2MP4_AMF=0 returns to Media Foundation; SEEK2MP4_MF=0 turns both off (ffmpeg).
 */
export function nativeAmfEncoder(gpuCaps?: GpuCapabilities): boolean {
  if (process.platform !== 'win32' || resolveBackend() !== 'gpu') return false;
  if (String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() === 'webgl') return false;
  if (String(process.env.SEEK2MP4_MF ?? '').trim() === '0') return false;
  if (String(process.env.SEEK2MP4_AMF ?? '').trim() === '0' || amfStartFailed) return false;
  const caps = gpuCaps ?? getGpuCapabilities();
  const isAmd = caps.adapterVendorId === 0x1002 || caps.adapterVendorId === 0x1022;
  if (!isAmd || caps.amfAvailable !== true) return false;
  return getNativeDirectAddon() !== null;
}

/**
 * The hardware encoder that the native engine drives directly without NVENC on this machine:
 * 'qsv' on an Intel render adapter (Media Foundation), 'amf' on AMD (Direct AMF, or Media
 * Foundation with SEEK2MP4_AMF=0), else null. Frames stay on the GPU as with Direct NVENC, and
 * ffmpeg is not needed. SEEK2MP4_MF=0 turns both off (ffmpeg).
 */
export function nativeMfEncoder(gpuCaps?: GpuCapabilities): 'qsv' | 'amf' | null {
  if (process.platform !== 'win32' || resolveBackend() !== 'gpu') return null;
  if (String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() === 'webgl') return null;
  const mf = String(process.env.SEEK2MP4_MF ?? '').trim();
  if (mf === '0') return null;
  const caps = gpuCaps ?? getGpuCapabilities();
  const isAmd = caps.adapterVendorId === 0x1002 || caps.adapterVendorId === 0x1022;
  const kind = caps.adapterVendorId === 0x8086 ? 'qsv' : isAmd ? 'amf' : null;
  if (!kind) return null;
  const hasAmf = isAmd && String(process.env.SEEK2MP4_AMF ?? '').trim() !== '0' && !amfStartFailed && caps.amfAvailable === true;
  const hasMf = !mfStartFailed && Boolean(caps.mfEncoder);
  if (!hasAmf && !hasMf) return null;
  return getNativeDirectAddon() !== null ? kind : null;
}

const vtReadySizes = new Set<string>();

/**
 * Whether the macOS engine (electron/mac-vt.node: IOSurface -> Metal -> VideoToolbox, no ffmpeg) can
 * encode this size, and why not. It creates a VideoToolbox session that requires the media engine, so a
 * VM without one is refused with the OSStatus; Apple's software encoder is never used. Only success is
 * remembered: a busy encoder can free up.
 */
export function nativeVtStatus(width = 1080, height = 1920): { ok: boolean; reason: string } {
  const no = (reason: string) => ({ ok: false, reason });
  if (process.platform !== 'darwin') return no('it requires macOS on Apple Silicon');
  const mux = String(process.env.SEEK2MP4_MUX || '').toLowerCase();
  if (mux === 'ffmpeg' || mux === 'memory') return no(`it always writes the MP4 itself, but SEEK2MP4_MUX=${mux} is set`);
  if (!macGpuCapture()) return no('macOS GPU capture is off (SEEK2MP4_MAC_GPU=0, SEEK2MP4_CPU_WEBGL=swiftshader, a failed setup self-test, or no electron/mac-iosurface.node)');
  const size = `${width}x${height}`;
  if (vtReadySizes.has(size)) return { ok: true, reason: '' };
  let probe: { ok: boolean; hardware: boolean; status: number };
  try {
    probe = requireNode(path.join(electronDir(), 'mac-vt.node')).probeHardware(width, height);
  } catch (err) {
    return no(`electron/mac-vt.node did not load; node scripts/build-mac-vt.mjs builds it (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!probe.ok) return no(`VideoToolbox has no hardware H.264 encoder for ${size} (OSStatus ${probe.status})`);
  vtReadySizes.add(size);
  return { ok: true, reason: '' };
}

/** Whether the native engine encodes this encoder itself (Direct NVENC, Media Foundation or VideoToolbox), without ffmpeg. */
export function hasDirectEncoder(encoder: ResolvedEncoder, gpuCaps?: GpuCapabilities): boolean {
  if (encoder === 'vt') return vtReadySizes.size > 0 || nativeVtStatus().ok;
  if (encoder === 'nvenc') return hasNativeNvencFast(gpuCaps);
  if (encoder === 'qsv' || encoder === 'amf') return nativeMfEncoder(gpuCaps) === encoder;
  return false;
}

function hasNativeNvencFast(gpuCaps?: GpuCapabilities): boolean {
  // The CPU backend encodes through ffmpeg even when the machine has an NVIDIA GPU and the addon loads
  // (Windows with SEEK2MP4_BACKEND=cpu, e.g. over SSH where Chromium cannot reach the GPU).
  if (resolveBackend() !== 'gpu') return false;
  if (String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() === 'webgl') return false;
  if (String(process.env.SEEK2MP4_NVENC || '').toLowerCase() === 'ffmpeg') return false;
  if (gpuCaps) {
    // Caps cached by an older setup state can still claim NVENC on an AMD/Intel adapter.
    if (gpuCaps.adapterVendorId && gpuCaps.adapterVendorId !== 0x10de) return false;
    return gpuCaps.nvencAvailable && getNativeDirectAddon() !== null;
  }
  const addon = tryLoadNativeAddonNode();
  return Boolean(addon && typeof addon.hasNativeNvenc === 'function' && addon.hasNativeNvenc());
}

export function probeNvenc(ffmpegBin: string): boolean {
  try {
    execFileSync(
      ffmpegBin,
      [
        '-v', 'error',
        '-f', 'lavfi',
        // 256x256: h264_nvenc rejects frames below its minimum size, so a tiny probe reports a false negative.
        '-i', 'color=c=black:s=256x256:r=30:d=0.04',
        '-frames:v', '1',
        '-pix_fmt', 'yuv420p',
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',
        '-tune', 'hq',
        '-rc', 'constqp',
        '-qp', '14',
        '-spatial-aq', '1',
        '-aq-strength', '1',
        '-f', 'null',
        '-'
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    return true;
  } catch {
    return false;
  }
}

export function probeQsv(ffmpegBin: string): boolean {
  try {
    execFileSync(
      ffmpegBin,
      [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.04',
        '-frames:v', '1', '-pix_fmt', 'nv12', '-c:v', 'h264_qsv',
        '-global_quality', '18', '-look_ahead', '0', '-bf', '0', '-f', 'null', '-'
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    return true;
  } catch {
    return false;
  }
}

export function probeAmf(ffmpegBin: string): boolean {
  try {
    execFileSync(
      ffmpegBin,
      [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.04',
        '-frames:v', '1', '-pix_fmt', 'yuv420p', '-c:v', 'h264_amf',
        '-rc', 'cqp', '-qp_i', '14', '-qp_p', '14', '-bf', '0', '-f', 'null', '-'
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    return true;
  } catch {
    return false;
  }
}

/** Apple VideoToolbox (h264_videotoolbox), hardware only: the media engine of Apple Silicon. */
export function probeVt(ffmpegBin: string): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync(
      ffmpegBin,
      [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.04',
        '-frames:v', '1', '-pix_fmt', 'yuv420p', '-c:v', 'h264_videotoolbox',
        '-allow_sw', '0', '-q:v', '70', '-bf', '0', '-f', 'null', '-'
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    return true;
  } catch {
    return false;
  }
}

export function probeVaapi(ffmpegBin: string, device?: string | null): boolean {
  const dev = device === undefined ? findVaapiDevice() : device;
  if (!dev) return false;
  try {
    execFileSync(
      ffmpegBin,
      [
        '-v', 'error', '-vaapi_device', dev,
        '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.04',
        '-frames:v', '1', '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi',
        '-rc_mode', 'CQP', '-qp', '18', '-bf', '0', '-f', 'null', '-'
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    return true;
  } catch {
    return false;
  }
}

export function probeProresVideotoolbox(ffmpegBin: string): boolean {
  if (process.platform !== 'darwin') return false;
  const tmpFile = path.join(os.tmpdir(), `seek2mp4-prvt-${process.pid}-${crypto.randomBytes(4).toString('hex')}.mov`);
  try {
    execFileSync(
      ffmpegBin,
      [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red@0.5:s=64x64:r=30:d=0.04,format=bgra',
        '-frames:v', '1', '-vf', 'scale=out_color_matrix=bt709:out_range=tv',
        '-c:v', 'prores_videotoolbox', '-profile:v', '4', '-pix_fmt', 'ayuv64le',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        tmpFile
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    const decoded = execFileSync(
      ffmpegBin,
      ['-v', 'error', '-i', tmpFile, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'bgra', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 10000 }
    );
    return decoded.length >= 4 && decoded[2] >= 245 && decoded[3] > 20 && decoded[3] < 235;
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

export interface EncoderProbes {
  hasNativeNvenc: () => boolean;
  /** Encoder the native engine drives through Media Foundation (see nativeMfEncoder), if any. */
  nativeMf?: () => 'qsv' | 'amf' | null;
  probeNvenc: () => boolean;
  probeQsv: () => boolean;
  probeVaapi?: () => boolean;
  probeAmf: () => boolean;
  probeVt?: () => boolean;
}

/**
 * Resolves an EncoderChoice using the priority chain:
 *   auto: native NVENC -> native Media Foundation (Intel QuickSync, AMD) -> ffmpeg h264_nvenc ->
 *   Intel QuickSync (h264_qsv) -> AMD AMF (h264_amf) -> libx264.
 * The native encoders come first because they need no ffmpeg.
 * Linux VA-API (`vaapi`) and macOS VideoToolbox (`vt`) are opt-in for opaque H.264 so `auto` stays
 * byte-repeatable on `libx264`.
 */
export function resolveEncoderChoice(
  choice: EncoderChoice,
  probes: EncoderProbes
): { encoder: ResolvedEncoder; fallbackNote?: string } {
  if (choice === 'auto') {
    if (probes.hasNativeNvenc()) return { encoder: 'nvenc' };
    const mf = probes.nativeMf?.() ?? null;
    if (mf) return { encoder: mf };
    if (probes.probeNvenc()) return { encoder: 'nvenc' };
    if (probes.probeQsv()) {
      return { encoder: 'qsv', fallbackNote: 'seek2mp4: h264_nvenc unavailable, using Intel QuickSync (h264_qsv).' };
    }
    if (probes.probeAmf()) {
      return { encoder: 'amf', fallbackNote: 'seek2mp4: h264_nvenc/h264_qsv unavailable, using AMD AMF (h264_amf).' };
    }
    return { encoder: 'x264', fallbackNote: 'seek2mp4: hardware H.264 encoders (nvenc/qsv/amf) unavailable, falling back to libx264.' };
  }
  if (choice === 'qsv') {
    if (probes.nativeMf?.() === 'qsv') return { encoder: 'qsv' };
    if (!probes.probeQsv()) {
      throw new Error('Encoder "qsv" (h264_qsv) is unavailable on this machine (requires Intel GPU/iGPU with QuickSync driver).');
    }
    return { encoder: 'qsv' };
  }
  if (choice === 'vaapi') {
    if (!probes.probeVaapi?.()) {
      throw new Error('Encoder "vaapi" (h264_vaapi) is unavailable on this machine (requires Linux with /dev/dri/renderD* and VA-API driver).');
    }
    return { encoder: 'vaapi' };
  }
  if (choice === 'amf') {
    if (probes.nativeMf?.() === 'amf') return { encoder: 'amf' };
    if (!probes.probeAmf()) {
      throw new Error('Encoder "amf" (h264_amf) is unavailable on this machine (requires AMD GPU with Adrenalin/AMF runtime).');
    }
    return { encoder: 'amf' };
  }
  if (choice === 'vt' && !probes.probeVt?.()) {
    throw new Error('Encoder "vt" (h264_videotoolbox) is unavailable on this machine (requires macOS on Apple Silicon with a hardware H.264 encoder).');
  }
  return { encoder: choice };
}

export function buildFfmpegArgs(
  ffmpegBin: string,
  width: number,
  height: number,
  fps: number,
  encoder: ResolvedEncoder,
  qp: number,
  crf: number,
  outputPath: string,
  preset: NvencPreset = 'balanced',
  backend: Backend = resolveBackend(),
  vaapiDevice?: string
): string[] {
  if (encoder === 'prores' || encoder === 'prores-vt' || encoder === 'vp9') {
    const alphaInput = [
      ffmpegBin,
      '-v', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'bgra',
      '-s:v', `${width}x${height}`, '-r', String(fps),
      '-i', 'pipe:0'
    ];
    const bt709Scale = ['-vf', 'scale=out_color_matrix=bt709:out_range=tv'];
    const colorTags = [
      '-colorspace', 'bt709', '-color_primaries', 'bt709',
      '-color_trc', 'bt709', '-color_range', 'tv'
    ];
    if (encoder === 'prores-vt') {
      return [
        ...alphaInput,
        ...bt709Scale,
        '-c:v', 'prores_videotoolbox', '-profile:v', '4',
        '-pix_fmt', 'ayuv64le',
        ...colorTags, '-movflags', '+faststart', outputPath
      ];
    }
    if (encoder === 'prores') {
      return [
        ...alphaInput,
        ...bt709Scale,
        '-c:v', 'prores_ks', '-profile:v', '4', '-alpha_bits', '16', '-vendor', 'apl0',
        '-pix_fmt', 'yuva444p10le', '-threads', '3',
        ...colorTags, '-movflags', '+faststart', outputPath
      ];
    }
    const vp9CpuUsed = preset === 'fast' ? '6' : preset === 'quality' ? '2' : '4';
    const vp9Deadline = preset === 'fast' ? 'realtime' : 'good';
    return [
      ...alphaInput,
      ...bt709Scale,
      '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p',
      '-crf', String(crf), '-b:v', '0',
      '-deadline', vp9Deadline, '-cpu-used', vp9CpuUsed,
      '-row-mt', '1', '-threads', '3', '-auto-alt-ref', '0',
      ...colorTags, outputPath
    ];
  }

  const vaapiDev = encoder === 'vaapi' ? (vaapiDevice || findVaapiDevice() || '/dev/dri/renderD128') : '';
  const inputArgs = [
    ffmpegBin,
    '-v', 'error', '-y',
    ...(vaapiDev ? ['-vaapi_device', vaapiDev] : []),
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p',
    '-s:v', `${width}x${height}`, '-r', String(fps),
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-i', 'pipe:0'
  ];

  let codecArgs: string[];
  let outPixFmt: string | null = 'yuv420p';
  if (encoder === 'nvenc') {
    codecArgs = [
      '-c:v', 'h264_nvenc',
      '-preset', preset === 'fast' ? 'p1' : preset === 'quality' ? 'p6' : 'p2',
      '-tune', 'hq', '-rc', 'constqp', '-qp', String(qp),
      '-spatial-aq', '1', '-aq-strength', '1'
    ];
  } else if (encoder === 'qsv') {
    const qsvPreset = preset === 'fast' ? 'veryfast' : preset === 'quality' ? 'veryslow' : 'medium';
    codecArgs = [
      '-c:v', 'h264_qsv', '-preset', qsvPreset,
      '-global_quality', String(qp), '-look_ahead', '0', '-bf', '0'
    ];
    outPixFmt = 'nv12';
  } else if (encoder === 'vaapi') {
    codecArgs = [
      '-vf', 'format=nv12,hwupload',
      '-c:v', 'h264_vaapi',
      '-rc_mode', 'CQP', '-qp', String(qp), '-bf', '0'
    ];
    outPixFmt = null;
  } else if (encoder === 'amf') {
    const amfQuality = preset === 'fast' ? 'speed' : preset === 'quality' ? 'quality' : 'balanced';
    codecArgs = [
      '-c:v', 'h264_amf', '-quality', amfQuality,
      '-rc', 'cqp', '-qp_i', String(qp), '-qp_p', String(qp), '-bf', '0'
    ];
  } else if (encoder === 'vt') {
    // render() does not come here: --encoder vt encodes and muxes natively (electron/vt-acc.cjs).
    // Opt-in only (--encoder vt), never picked by auto: VideoToolbox MP4 bytes differ from run to
    // run, and auto keeps libx264 so the default output stays byte-identical.
    // VideoToolbox has no constant QP; -q:v is its quality scale (1-100, higher is better).
    // 100 - 2*qp: default qp 14 gives 72. allow_sw 0: never fall back to Apple's software encoder.
    const q = Math.max(1, Math.min(100, 100 - 2 * qp));
    codecArgs = ['-c:v', 'h264_videotoolbox', '-allow_sw', '0', '-q:v', String(q), '-bf', '0', '-profile:v', 'high'];
  } else {
    // sync-lookahead=0: x264's lookahead thread decides the frame types and QPs of the last
    // rc-lookahead frames of a segment depending on when it sees the end of input, so under CPU
    // load the same frames occasionally encoded to different bytes (0.1-0.5% of encodes of a
    // 30-frame segment on GitHub's Linux runners; one macroblock 10 frames before the segment end).
    // That broke byte-identical output across worker counts. The lookahead now runs inside the
    // encoding threads (30000 of 30000 encodes identical under load) and the third thread makes up
    // for the lookahead thread it replaces: pure encode is 5-11% slower than before, file size is
    // unchanged.
    let x264Preset = preset === 'fast' ? 'superfast' : preset === 'quality' ? 'medium' : 'veryfast';
    let x264Params = 'sync-lookahead=0';
    // On the CPU backend libx264 competes with page compositing for the same cores and is the
    // largest single stage. 'superfast' alone turns off macroblock-tree rate control and lookahead,
    // which costs 4-6x the bits; with both back on (10 frames) it beats 'veryfast'. Same source
    // frames, 8 clips (DOM, blur, SVG film, canvas reel, slides, Lottie, three.js, CSS effects):
    // 13-40% less CPU per frame, size -28% to +7%, PSNR -0.20 to +0.29 dB.
    if (backend === 'cpu' && preset !== 'quality') {
      x264Preset = 'superfast';
      x264Params += ':mbtree=1:rc-lookahead=10' + (preset === 'fast' ? ':subme=0' : '');
    }
    codecArgs = ['-c:v', 'libx264', '-preset', x264Preset, '-crf', String(crf), '-threads', '3', '-x264-params', x264Params];
  }

  // A pipe cannot be rewound to write the index first, so the segment is sent as fragments.
  const containerArgs = outputPath === 'pipe:1'
    ? ['-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4']
    : ['-movflags', '+faststart'];
  return [
    ...inputArgs, ...codecArgs,
    ...(outPixFmt ? ['-pix_fmt', outPixFmt] : []),
    '-colorspace', 'bt709', '-color_primaries', 'bt709',
    '-color_trc', 'bt709', '-color_range', 'tv', ...containerArgs, outputPath
  ];
}

function summarizeAudioTrack(track: ExtractedAudioTrack | null, format: OutputFormat = 'mp4'): AudioTrackSummary | undefined {
  if (!track) return undefined;
  return {
    codec: format === 'webm' ? 'opus' : track.codec,
    sampleRate: track.sampleRate, channels: track.channels,
    samples: track.sampleSizes.length, bytes: track.mdat.length,
    ...(track.sourcePath ? { sourcePath: track.sourcePath } : {})
  };
}

export interface ResolveAudioOptions {
  /** The entry's HyperFrames project and variables, already read. */
  project?: HyperframesProject | null;
  variables?: HyperframesVariables;
  /** How the page is opened, for a mix that has to ask its scripts. */
  page?: { url: string; seekMode: string; width: number; height: number; fps: number };
  ffmpegPath?: string;
  tmpDir?: string;
  warnings?: string[];
  tempFiles?: string[];
  /** --strict-files: only sound files of the page's project go into the mix. */
  strictFiles?: boolean;
}

const TRANSCODABLE_AUDIO_EXT = /\.(?:mp3|wav|wave|ogg|oga|opus|flac|aac|mka|webm|aif|aiff)$/i;

function tryFindFfmpegForAudio(explicitPath?: string): string | null {
  try {
    return resolveFfmpeg(explicitPath);
  } catch {
    return null;
  }
}

function encodeAudioTrack(
  inputArgs: string[],
  what: string,
  durationSec: number,
  ffmpegBin: string,
  opts?: ResolveAudioOptions
): ExtractedAudioTrack {
  const dir = opts?.tmpDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const tmpM4a = path.join(dir, `seek2mp4-audio-${process.pid}-${crypto.randomBytes(6).toString('hex')}.m4a`);
  const args = [
    '-nostdin', '-v', 'error', '-y',
    ...inputArgs,
    '-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '160k',
    ...(Number.isFinite(durationSec) && durationSec > 0 ? ['-t', durationSec.toFixed(6)] : []),
    '-movflags', '+faststart',
    tmpM4a
  ];
  try {
    execFileSync(ffmpegBin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: 60000 });
  } catch (err) {
    try { fs.unlinkSync(tmpM4a); } catch {}
    const stderr = (err as { stderr?: Buffer | string })?.stderr;
    const detail = stderr ? String(stderr).trim() : (err instanceof Error ? err.message : String(err));
    throw new Error(`Failed to transcode ${what} to AAC via ffmpeg: ${detail || 'unknown error'}`);
  }
  const track = extractMp4AudioTrack(tmpM4a, durationSec);
  if (!track) {
    try { fs.unlinkSync(tmpM4a); } catch {}
    throw new Error(`Transcoded ${what} did not produce a supported AAC audio track.`);
  }
  if (opts?.tmpDir || opts?.tempFiles) {
    opts.tempFiles?.push(tmpM4a);
  } else {
    try { fs.unlinkSync(tmpM4a); } catch {}
  }
  return track;
}

/** The entry's path and text when it is a HyperFrames composition. */
function readHyperframesEntry(entry: string, project?: HyperframesProject | null): { htmlPath: string; html: string } | null {
  if (project) return project;
  if (/^https?:\/\//i.test(entry)) return null;
  try {
    const htmlPath = /^file:\/\//i.test(entry) ? fileURLToPath(entry.split(/[?#]/)[0]) : path.resolve(entry);
    const html = fs.readFileSync(htmlPath, 'utf8');
    return isHyperframesHtml(html) ? { htmlPath, html } : null;
  } catch {
    return null;
  }
}

const MIXER_TIMEOUT_MS = 10 * 60 * 1000;
// A film with a hundred cuts: Windows takes 32767 characters on a command line.
const MAX_GRAPH_CHARS = 24000;

/** Runs electron/hf-audio.cjs; returns the ffmpeg arguments that read its result. */
function runHyperframesMixer(
  plan: AudioPlan, totalSec: number, dir: string, ffmpeg: string, browser: boolean,
  page: ResolveAudioOptions['page'], warn: (msg: string) => void
): string[] {
  const out = path.join(dir, 'mix.f32');
  const job = path.join(dir, 'job.json');
  fs.writeFileSync(job, JSON.stringify({ ...plan, totalSec, dir, out, ffmpeg, page }));
  const script = path.join(electronDir(), 'hf-audio.cjs');
  const env: NodeJS.ProcessEnv = { ...process.env };
  // process.execPath is Electron itself when an Electron app renders with seek2mp4.
  if (browser) delete env.ELECTRON_RUN_AS_NODE; else env.ELECTRON_RUN_AS_NODE = '1';
  const r = spawnSync(
    browser ? resolveElectronBinary() : process.execPath, [...(browser ? electronLaunchArgs(resolveBackend()) : []), script, job],
    { encoding: 'utf8', windowsHide: true, env, timeout: MIXER_TIMEOUT_MS, stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 1 << 26 }
  );
  // Chromium writes to stderr too.
  const said = String(r.stderr ?? '').split(/\r?\n/).filter((l) => l.startsWith('hf-audio: ')).map((l) => l.slice(10));
  if (r.status !== 0) {
    throw new Error(`The audio of this HyperFrames composition could not be mixed: ${said.pop() ?? r.error?.message ?? `the mixer exited with ${r.status ?? r.signal}`}`);
  }
  for (const line of said) warn(line);
  return ['-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', out, '-map', '0:a:0'];
}

// The clips of a HyperFrames composition as one AAC track. undefined: it has none, so the plain
// --audio auto scan applies.
function mixHyperframesAudio(
  htmlPath: string,
  durationSec: number,
  cache?: Map<string, ExtractedAudioTrack>,
  opts?: ResolveAudioOptions
): ExtractedAudioTrack | null | undefined {
  const warn = (msg: string) => opts?.warnings?.push(`seek2mp4: warning — --audio auto: ${msg}`);
  const allowFile = opts?.project?.allowFile ?? (opts?.strictFiles ? projectFileFilter(htmlPath) : undefined);
  const planOpts = { variables: opts?.variables, baseUrl: opts?.project?.baseUrl, media: opts?.project?.media, allowFile };
  const ff = tryFindFfmpegForAudio(opts?.ffmpegPath);
  if (!ff) {
    const assumed = planHyperframesAudio(htmlPath, durationSec, () => ({ duration: null, hasAudio: true }), planOpts);
    if (assumed.clips.length === 0) return undefined;
    warn('mixing the audio clips of a HyperFrames composition needs ffmpeg (not found); output will have no audio.');
    return null;
  }
  const probed = new Map<string, MediaInfo>();
  const probe = (file: string): MediaInfo => {
    if (!probed.has(file)) probed.set(file, probeMedia(ff, file));
    return probed.get(file)!;
  };
  const plan = planHyperframesAudio(htmlPath, durationSec, probe, planOpts);
  for (const w of plan.warnings) warn(w);
  if (plan.clips.length === 0) return undefined;
  const texts = opts?.project?.texts ?? [];
  let mixer = mixerFor(plan, texts);
  const graph = mixer === 'ffmpeg' ? mixArgs(plan, durationSec) : [];
  if (graph.join(' ').length > MAX_GRAPH_CHARS) mixer = 'node';
  const key = `hyperframes|${durationSec}|` + JSON.stringify([plan.groups, plan.master, mixer === 'electron' ? [texts, opts?.variables] : 0, plan.clips.map((c) => {
    if (/^https?:/i.test(c.file)) return [c];
    const st = fs.statSync(c.file);
    return [c, st.mtimeMs, st.size];
  })]);
  const cached = cache?.get(key);
  if (cached) return cached;
  const what = `the ${plan.clips.length} audio clips of "${htmlPath}"`;
  const dir = mixer === 'ffmpeg' ? null : fs.mkdtempSync(path.join(opts?.tmpDir || os.tmpdir(), 'seek2mp4-mix-'));
  let track: ExtractedAudioTrack;
  try {
    const input = dir ? runHyperframesMixer(plan, durationSec, dir, ff, mixer === 'electron', texts.some(scriptsVolume) ? opts?.page : undefined, warn) : graph;
    track = encodeAudioTrack(input, what, durationSec, ff, opts);
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Chromium may still hold a file; the system's temp cleanup gets it */ } }
  }
  cache?.set(key, track);
  return track;
}

export function resolveAudioTrackForEntry(
  audio: AudioOption | undefined,
  entry: string,
  durationSec: number,
  cache?: Map<string, ExtractedAudioTrack>,
  opts?: ResolveAudioOptions
): ExtractedAudioTrack | null {
  if (audio === 'none') return null;
  if (!audio) {
    const hf = opts?.warnings ? readHyperframesEntry(entry, opts?.project) : null;
    if (hf) {
      const { clips } = planHyperframesAudio(hf.htmlPath, durationSec, () => ({ duration: null, hasAudio: true }), { variables: opts?.variables, baseUrl: opts?.project?.baseUrl, media: opts?.project?.media, allowFile: opts?.project?.allowFile ?? (opts?.strictFiles ? projectFileFilter(hf.htmlPath) : undefined) });
      // A <video> may have no sound of its own; only <audio> clips are certainly missed.
      const count = clips.filter((c) => c.isAudio && c.volume > 0).length;
      if (count > 0) {
        opts!.warnings!.push(`seek2mp4: warning — this HyperFrames composition has ${count} audio clip${count === 1 ? '' : 's'}, and the output has no sound. Pass --audio auto to mix them, or --audio none to hide this warning.`);
      }
    }
    return null;
  }
  // Round 18 (A5): reuse extracted audio track in warm renderer when file mtime/size/duration are unchanged.
  const cacheKeyFor = (absPath: string): string | null => {
    if (!cache) return null;
    try {
      const st = fs.statSync(absPath);
      if (st.isFile()) return `${absPath}|${st.mtimeMs}|${st.size}|${durationSec}`;
    } catch {}
    return null;
  };
  const extractCached = (absPath: string): ExtractedAudioTrack | null => {
    const key = cacheKeyFor(absPath);
    if (key && cache && cache.has(key)) return cache.get(key)!;
    const track = extractMp4AudioTrack(absPath, durationSec);
    if (track && key && cache) cache.set(key, track);
    return track;
  };
  const extractOrTranscode = (absPath: string): { track: ExtractedAudioTrack | null; reason?: string } => {
    const native = extractCached(absPath);
    if (native) return { track: native };
    if (!fs.existsSync(absPath)) return { track: null, reason: 'file not found' };
    const key = cacheKeyFor(absPath);
    if (key && cache && cache.has(key)) return { track: cache.get(key)! };
    const ff = tryFindFfmpegForAudio(opts?.ffmpegPath);
    if (!ff) {
      return {
        track: null,
        reason: TRANSCODABLE_AUDIO_EXT.test(absPath)
          ? 'requires ffmpeg to transcode non-MP4 audio to AAC (ffmpeg not found)'
          : 'no ISO-BMFF AAC track found and ffmpeg not found for transcoding'
      };
    }
    try {
      const transcoded = encodeAudioTrack(['-i', absPath, '-vn'], `audio file "${absPath}"`, durationSec, ff, opts);
      if (key && cache) cache.set(key, transcoded);
      return { track: transcoded };
    } catch (err) {
      return { track: null, reason: err instanceof Error ? err.message : String(err) };
    }
  };
  if (audio === 'auto') {
    const hf = readHyperframesEntry(entry, opts?.project);
    const mixed = hf ? mixHyperframesAudio(hf.htmlPath, durationSec, cache, opts) : undefined;
    if (mixed !== undefined) return mixed;
    if (hf && opts?.project?.baseUrl) return null; // its files were read: it has no sound
    let htmlPath: string | null = null;
    if (/^file:\/\//i.test(entry)) {
      try { htmlPath = fileURLToPath(entry); } catch { htmlPath = null; }
    } else if (!/^https?:\/\//i.test(entry)) {
      htmlPath = path.resolve(entry);
    } else {
      opts?.warnings?.push(
        `seek2mp4: warning — --audio auto cannot scan remote URL "${entry}" for local audio files; output will have no audio. Pass --audio <path> explicitly.`
      );
      return null;
    }
    if (!htmlPath || !fs.existsSync(htmlPath)) return null;
    const st = fs.statSync(htmlPath);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    const html = fs.readFileSync(htmlPath, 'utf8');
    const dir = path.dirname(htmlPath);
    const allowFile = opts?.strictFiles ? projectFileFilter(htmlPath) : null;
    const re = /<(video|audio|source)\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
    const seen = new Set<string>();
    const skippedReasons: string[] = [];
    let sawAudioTag = /<audio\b/i.test(html);
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const tag = String(m[1] || '').toLowerCase();
      const rawSrc = (m[2] || m[3] || m[4] || '').trim();
      if (!rawSrc) continue;
      if (/^(?:https?:|data:|blob:)/i.test(rawSrc)) {
        if (tag === 'audio' || tag === 'source' || TRANSCODABLE_AUDIO_EXT.test(rawSrc)) {
          skippedReasons.push(`"${rawSrc}" (remote/non-file source)`);
        }
        continue;
      }
      if (rawSrc.startsWith('#')) continue;
      const clean = rawSrc.split(/[?#]/)[0];
      let decoded = clean;
      try { decoded = decodeURIComponent(clean); } catch {}
      const candidate = path.resolve(dir, decoded);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (isNetworkFile(candidate)) {
        if (tag === 'audio' || TRANSCODABLE_AUDIO_EXT.test(candidate)) skippedReasons.push(`"${rawSrc}" (on a network share, which seek2mp4 does not open)`);
        continue;
      }
      if (allowFile && !allowFile(candidate)) {
        if (tag === 'audio' || TRANSCODABLE_AUDIO_EXT.test(candidate)) skippedReasons.push(`"${rawSrc}" (outside the page's project folder, with --strict-files)`);
        continue;
      }
      const native = extractCached(candidate);
      if (native) return native;
      if (tag === 'audio' || TRANSCODABLE_AUDIO_EXT.test(candidate)) {
        const res = extractOrTranscode(candidate);
        if (res.track) return res.track;
        skippedReasons.push(`"${rawSrc}" (${res.reason || 'unsupported format'})`);
      }
    }
    const sawJsAudio = /\bnew\s+(?:window\.)?Howl\s*\(|\bnew\s+(?:window\.)?Audio\s*\(/.test(html);
    if (skippedReasons.length > 0) {
      opts?.warnings?.push(
        `seek2mp4: warning — --audio auto could not mux detected audio (${skippedReasons.join(', ')}); output will have no audio. Pass --audio <path> (with ffmpeg for .mp3/.wav/.ogg).`
      );
    } else if (sawJsAudio || sawAudioTag) {
      opts?.warnings?.push(
        'seek2mp4: warning — --audio auto detected JavaScript or dynamic <audio> (e.g. Howler / new Audio()) without a muxable local HTML src; output will have no audio. Pass --audio <path> explicitly.'
      );
    }
    return null;
  }
  const abs = path.resolve(audio);
  if (!fs.existsSync(abs)) throw new Error(`Audio file not found: "${abs}".`);
  const native = extractCached(abs);
  if (native) return native;
  const ff = tryFindFfmpegForAudio(opts?.ffmpegPath);
  if (!ff) {
    throw new Error(
      `No supported ISO-BMFF audio track (MP4/M4A/MOV) found in "${abs}", and ffmpeg was not found to transcode it to AAC. `
      + 'Install ffmpeg or pass --ffmpeg <path>.'
    );
  }
  const key = cacheKeyFor(abs);
  if (key && cache && cache.has(key)) {
    const cached = cache.get(key)!;
    if (!cached.sourcePath || fs.existsSync(cached.sourcePath)) return cached;
    cache.delete(key);
  }
  const transcoded = encodeAudioTrack(['-i', abs, '-vn'], `audio file "${abs}"`, durationSec, ff, opts);
  if (key && cache) cache.set(key, transcoded);
  return transcoded;
}

export async function concatRawH264ToMp4(
  ffmpegBin: string,
  h264Paths: string[],
  outputPath: string,
  fps: number,
  audioSourcePath?: string,
  durationSec?: number,
  bt709Vui = false
): Promise<void> {
  // The Media Foundation encoders leave the colour description out of the SPS. The direct muxer
  // writes a colr box; through ffmpeg the SPS gets it, or players and decoders assume BT.601.
  const vuiArgs = bt709Vui
    ? ['-bsf:v', 'h264_metadata=video_full_range_flag=0:colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1']
    : [];
  const audioArgs = audioSourcePath
    ? [
        '-i', audioSourcePath, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'copy',
        ...(durationSec && durationSec > 0 ? ['-t', durationSec.toFixed(6)] : ['-shortest'])
      ]
    : ['-c:v', 'copy'];
  const containerArgs = FFMPEG_NAMES_CONTAINER.test(outputPath) ? [] : ['-f', 'mp4'];
  if (h264Paths.length === 1) {
    execFileSync(
      ffmpegBin,
      ['-v', 'error', '-y', '-f', 'h264', '-r', String(fps), '-i', h264Paths[0], ...audioArgs, ...vuiArgs, '-movflags', '+faststart', ...containerArgs, outputPath],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
    );
    return;
  }
  const proc = spawn(
    ffmpegBin,
    ['-v', 'error', '-y', '-f', 'h264', '-r', String(fps), '-i', 'pipe:0', ...audioArgs, ...vuiArgs, '-movflags', '+faststart', ...containerArgs, outputPath],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true }
  );
  let stderr = '';
  proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
  const exitP = new Promise<void>((res, rej) => {
    proc.once('error', rej);
    proc.once('close', (code) => {
      if (code === 0) res();
      else rej(new Error(`ffmpeg h264 mux exited with code ${code ?? -1}${stderr ? ': ' + stderr.trim() : ''}`));
    });
  });
  let readErr: unknown = null;
  async function* readSegments(): AsyncGenerator<Buffer> {
    try {
      for (const p of h264Paths) {
        const stream = fs.createReadStream(p, { highWaterMark: 2 * 1024 * 1024 });
        const closed = new Promise<void>((resolve) => { stream.once('close', () => resolve()); });
        try {
          for await (const chunk of stream) yield chunk as Buffer;
        } finally {
          stream.destroy();
          await closed; // the caller deletes the segments next
        }
      }
    } catch (err) {
      readErr = err;
      throw err;
    }
  }
  const pumpP = pipeline(readSegments(), proc.stdin).catch((err) => {
    if (readErr) proc.kill();
    throw err;
  });
  const [pumpRes, exitRes] = await Promise.allSettled([pumpP, exitP]);
  if (readErr) throw readErr;
  if (exitRes.status === 'rejected') throw exitRes.reason; // ffmpeg's own message, not the EPIPE that follows from it
  // ffmpeg calls a file complete that ends where its input broke off. It never stops reading by itself here: the
  // last raw H.264 frame only ends at the end of the input, and -t is the length of the whole video.
  if (pumpRes.status === 'rejected') throw pumpRes.reason;
}

// Extensions ffmpeg itself maps to a container that holds H.264; anything else gets MP4.
const FFMPEG_NAMES_CONTAINER = /\.(mp4|m4v|mov|mkv|ts|3gp)$/i;

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('Render aborted');
}

/** Runs write() on a temporary file beside outputPath and renames it over outputPath when that worked. */
async function writeThenReplace(outputPath: string, write: (file: string) => void | Promise<void>, signal?: AbortSignal): Promise<void> {
  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  const target = resolveWriteTarget(outputPath, path.extname(outputPath));
  try {
    await write(target.writePath);
    throwIfAborted(signal);
    if (target.finalPath) {
      if (target.mode !== undefined) fs.chmodSync(target.writePath, target.mode);
      fs.renameSync(target.writePath, target.finalPath);
    }
  } catch (err) {
    if (target.finalPath) { try { fs.unlinkSync(target.writePath); } catch {} }
    throw err;
  }
}

/** Fails before the render, not after it, when ffmpeg lacks an encoder that WebM output needs. */
function assertWebmEncoders(ffmpegBin: string, audio: AudioOption | undefined): void {
  for (const name of ['libvpx-vp9', ...(audio && audio !== 'none' ? ['libopus'] : [])]) {
    const r = spawnSync(ffmpegBin, ['-hide_banner', '-h', `encoder=${name}`], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (!`${r.stdout}`.includes(`Encoder ${name}`)) {
      throw new Error(`WebM output needs an ffmpeg with ${name}, and this one does not have it: ${ffmpegBin}. Use a full ffmpeg build, or a .mov output path.`);
    }
  }
}

async function concatSegments(
  ffmpegBin: string,
  segments: SegmentJob[],
  segmentStats: SegmentStats[],
  outputPath: string,
  tmpDir: string,
  fps: number,
  audioSourcePath?: string,
  durationSec?: number,
  bt709Vui = false,
  format: OutputFormat = 'mp4'
): Promise<void> {
  const allRawH264 = format === 'mp4' && segments.length > 0 && segments.every((s, idx) => Boolean(segmentStats[idx]?.rawH264 && s.rawH264Path));
  if (allRawH264) {
    await concatRawH264ToMp4(ffmpegBin, segments.map((s) => s.rawH264Path!), outputPath, fps, audioSourcePath, durationSec, bt709Vui);
    return;
  }
  const segmentPaths: string[] = [];
  for (let idx = 0; idx < segments.length; idx++) {
    const s = segments[idx];
    if (segmentStats[idx]?.rawH264 && s.rawH264Path) {
      await concatRawH264ToMp4(ffmpegBin, [s.rawH264Path], s.outputPath, fps, undefined, undefined, bt709Vui);
    }
    segmentPaths.push(s.outputPath);
  }
  const faststartArgs = format === 'webm' ? [] : ['-movflags', '+faststart'];
  const containerArgs = format === 'webm'
    ? ['-metadata:s:v:0', 'alpha_mode=1', '-f', 'webm']
    : (format === 'mov' ? ['-f', 'mov'] : (FFMPEG_NAMES_CONTAINER.test(outputPath) ? [] : ['-f', 'mp4']));
  const audioCodecArgs = format === 'webm' ? ['-c:a', 'libopus', '-b:a', '160k'] : ['-c:a', 'copy'];
  const audioMuxArgs = audioSourcePath
    ? [
        '-i', audioSourcePath, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', ...audioCodecArgs,
        ...(durationSec && durationSec > 0 ? ['-t', durationSec.toFixed(6)] : ['-shortest'])
      ]
    : ['-c', 'copy'];
  if (segmentPaths.length === 1) {
    if (!audioSourcePath) {
      fs.copyFileSync(segmentPaths[0], outputPath);
      return;
    }
    execFileSync(
      ffmpegBin,
      ['-v', 'error', '-y', '-i', segmentPaths[0], ...audioMuxArgs, ...faststartArgs, ...containerArgs, outputPath],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
    );
    return;
  }
  const listPath = path.join(tmpDir, 'concat.txt');
  const lines = segmentPaths.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(listPath, lines.join('\n') + '\n', 'utf8');
  execFileSync(
    ffmpegBin,
    ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listPath, ...audioMuxArgs, ...faststartArgs, ...containerArgs, outputPath],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
  );
}

interface NativeDirectAddon {
  appendShmToFile(filePath: string, offset: number, entries: Array<{ name: string; bytes: number }>): number;
  appendFilesToFile(dstPath: string, offset: number, srcPaths: string[]): number;
  readShmBuffer(shmName: string, bytes: number, offset?: number, keepOpen?: boolean): Buffer;
  closeShmReader?(shmName: string): void;
}

function getNativeDirectAddon(): NativeDirectAddon | null {
  const addon = tryLoadNativeAddonNode();
  if (addon && typeof addon.appendShmToFile === 'function' && typeof addon.readShmBuffer === 'function') {
    return addon as NativeDirectAddon;
  }
  return null;
}

function shouldUseDirectStream(encoder: ResolvedEncoder, gpuCaps?: GpuCapabilities): boolean {
  if (!hasDirectEncoder(encoder, gpuCaps)) return false;
  const ov = String(process.env.SEEK2MP4_MUX || '').toLowerCase();
  if (ov === 'ffmpeg' || ov === 'memory') return false;
  return encoder === 'vt' || getNativeDirectAddon() !== null;
}

/** Live fMP4 passes chunks through the Windows engine's shared memory; the macOS engine only writes files. */
function canStreamFmp4(encoder: ResolvedEncoder, gpuCaps?: GpuCapabilities): boolean {
  return encoder !== 'vt' && shouldUseDirectStream(encoder, gpuCaps);
}

/** Bytes that tail segments may keep in shared memory; the macOS engine has none and spills each to a file. */
function maxTailShmBytes(encoder: ResolvedEncoder): number {
  return encoder === 'vt' ? 0 : (Number(process.env.SEEK2MP4_MUX_RAM_MB) || 512) * 1024 * 1024;
}

function shouldUseMemoryMux(encoder: ResolvedEncoder, width: number, height: number, totalFrames: number, gpuCaps?: GpuCapabilities): boolean {
  if (!hasDirectEncoder(encoder, gpuCaps)) return false;
  if (String(process.env.SEEK2MP4_MUX || '').toLowerCase() === 'ffmpeg') return false;
  if (shouldUseDirectStream(encoder, gpuCaps)) return true;
  const ramLimitMb = Number(process.env.SEEK2MP4_MUX_RAM_MB) || 512;
  const estMb = (totalFrames * width * height) / (1920 * 1080 * 12);
  return estMb <= ramLimitMb;
}

/**
 * Whether ffmpeg hands its segments over in memory and seek2mp4 writes the MP4 itself, once, while
 * rendering (src/stream-mux.ts). Joining segment files with ffmpeg writes the video four times: each
 * segment and the output, and `+faststart` rewrites both. Linux and macOS; SEEK2MP4_MUX=ffmpeg
 * keeps the files. A segment travels as one buffer, so very long ones (over 2 GB at 4 bits per
 * pixel, about 8 s of 4K at 60 fps) stay on files.
 */
export function shouldStreamFfmpegSegments(
  segmentSeconds: number, width: number, height: number, fps: number,
  env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform
): boolean {
  if ((platform !== 'linux' && platform !== 'darwin') || String(env.SEEK2MP4_MUX || '').toLowerCase() === 'ffmpeg') return false;
  return segmentSeconds * fps * width * height / 2 < 2 ** 31;
}

function createJobSegmentWriter(
  segments: SegmentJob[],
  job: { outputPath: string; width: number; height: number; fps: number; encoder: ResolvedEncoder; tmpDir: string; audioTrack?: ExtractedAudioTrack | null }
): SegmentWriter {
  return createSegmentWriter({
    outputPath: job.outputPath, width: job.width, height: job.height, fps: job.fps,
    segmentFrames: segments.map((s) => s.frames), audioTrack: job.audioTrack,
    reorders: job.encoder === 'x264' || job.encoder === 'nvenc',
    maxWaitingBytes: (Number(process.env.SEEK2MP4_MUX_RAM_MB) || 512) * 1024 * 1024,
    spillDir: job.tmpDir
  });
}

/** Removes what a failed render wrote. Never a device or a pipe that the user named as the output. */
function removeOutputFile(file: string): void {
  try { if (fs.lstatSync(file).isFile()) fs.unlinkSync(file); } catch {}
}

function prepareDirectMp4File(outputPath: string, reserveBytes: number): void {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const fd = fs.openSync(outputPath, 'w');
  try {
    fs.ftruncateSync(fd, reserveBytes);
  } finally {
    fs.closeSync(fd);
  }
}

/** appendFilesToFile of the Windows addon, for segment files that the macOS engine wrote. */
function appendFilesToFile(dstPath: string, offset: number, srcPaths: string[]): number {
  let total = 0;
  const fd = fs.openSync(dstPath, 'r+');
  try {
    for (const src of srcPaths) {
      const data = fs.readFileSync(src);
      for (let off = 0; off < data.length;) off += fs.writeSync(fd, data, off, data.length - off, offset + total + off);
      total += data.length;
    }
  } finally {
    fs.closeSync(fd);
  }
  return total;
}

function finalizeDirectMp4(params: {
  directSegments: Array<DirectSegmentRecord | undefined>;
  headLastSegIndex: number;
  headEndOffset: number;
  reserveBytes: number;
  width: number;
  height: number;
  fps: number;
  outputPath: string;
  audioTrack?: ExtractedAudioTrack | null;
}): { muxer: 'direct-stream'; muxMs: number; outputBytes: number } {
  const tMux = performance.now();
  const addon = getNativeDirectAddon();
  if (!addon && params.directSegments.some((s) => s?.outMode !== 1)) throw new Error('Native direct streaming finalizer unavailable');
  const segs: DirectSegmentRecord[] = [];
  for (let i = 0; i < params.directSegments.length; i++) {
    const s = params.directSegments[i];
    if (!s || s.sps.length === 0 || s.pps.length === 0 || s.sampleSizes.length === 0) {
      throw new Error(`Missing direct stream metadata for segment ${i}`);
    }
    // The MP4 has one avcC. Each VideoToolbox segment comes from its own session, so check that they agree.
    if (!addon && i > 0 && !(s.sps.equals(segs[0].sps) && s.pps.equals(segs[0].pps))) {
      throw new Error(`Segment ${i} has other H.264 parameter sets than segment 0`);
    }
    segs.push(s);
  }
  let cursor = params.headEndOffset;
  let i = params.headLastSegIndex + 1;
  while (i < segs.length) {
    if (segs[i].outMode === 2) {
      const shmBatch: Array<{ name: string; bytes: number }> = [];
      while (i < segs.length && segs[i].outMode === 2) {
        shmBatch.push({ name: segs[i].shmName || '', bytes: segs[i].mdatBytes });
        i++;
      }
      cursor += addon!.appendShmToFile(params.outputPath, cursor, shmBatch);
    } else {
      const fileBatch: string[] = [];
      while (i < segs.length && segs[i].outMode === 1) {
        if (segs[i].directPath) fileBatch.push(segs[i].directPath!);
        i++;
      }
      cursor += addon
        ? addon.appendFilesToFile(params.outputPath, cursor, fileBatch)
        : appendFilesToFile(params.outputPath, cursor, fileBatch);
    }
  }
  let audioMdatOffset: bigint | undefined;
  const audioTrack = params.audioTrack ?? undefined;
  if (audioTrack && audioTrack.mdat.length > 0 && audioTrack.sampleSizes.length > 0) {
    audioMdatOffset = BigInt(cursor);
    const fd = fs.openSync(params.outputPath, 'r+');
    try {
      let off = 0;
      while (off < audioTrack.mdat.length) {
        const n = fs.writeSync(fd, audioTrack.mdat, off, audioTrack.mdat.length - off, cursor + off);
        if (n <= 0) throw new Error('Short write while appending audio samples to direct MP4');
        off += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    cursor += audioTrack.mdat.length;
  }
  const metaList: AvccSegmentMeta[] = segs.map((s) => ({
    sps: s.sps, pps: s.pps, sampleSizes: s.sampleSizes, syncSamples: s.syncSamples, mdatBytes: s.mdatBytes
  }));
  const patched = patchFaststartHeader({
    outputPath: params.outputPath, reserveBytes: params.reserveBytes,
    width: params.width, height: params.height, fps: params.fps, segments: metaList,
    ...(audioTrack ? { audioTrack, audioMdatOffset } : {})
  });
  return { muxer: 'direct-stream', muxMs: Math.round(performance.now() - tMux), outputBytes: patched.totalBytes };
}

function createFmp4LiveEmitter(params: {
  width: number; height: number; fps: number;
  onChunk?: (buf: Buffer) => void;
  onParts?: (parts: Buffer[]) => void;
  releaseShm: (names: string[]) => void;
}) {
  const addon = getNativeDirectAddon();
  if (!addon) throw new Error('Live fMP4 streaming requires the native D3D11 Direct NVENC addon.');
  const { sampleDelta } = resolveMp4Timescale(params.fps);
  const pendingSegs = new Map<number, DirectSegmentRecord>();
  const pendingChunks = new Map<string, DirectChunkRecord>();
  const segChunkCounts = new Map<number, number>();
  // Core v4.2: segments whose chunks are slices of one shared SHM; released once after their last chunk.
  const segSharedShm = new Map<number, string>();
  const finishSeg = (segIndex: number) => {
    const name = segSharedShm.get(segIndex);
    if (name) {
      segSharedShm.delete(segIndex);
      addon.closeShmReader?.(name);
      params.releaseShm([name]);
    }
  };
  const dispose = () => {
    for (const name of segSharedShm.values()) addon.closeShmReader?.(name);
    segSharedShm.clear();
  };
  let nextSeg = 0, nextChunk = 0, seqNum = 1, emittedInit = false, dts = 0n, totalBytes = 0, muxMs = 0, firstByteAt = 0;
  const emitParts = (parts: Buffer[]) => {
    if (!firstByteAt) firstByteAt = performance.now();
    for (const p of parts) totalBytes += p.length;
    if (params.onParts) params.onParts(parts);
    else if (params.onChunk) params.onChunk(parts.length === 1 ? parts[0] : Buffer.concat(parts));
  };
  const emitFragment = (sps: Buffer, pps: Buffer, shmName: string | undefined, mdatBytes: number, sampleSizes: Uint32Array, syncSamples: Uint32Array, shmOffset?: number) => {
    const t0 = performance.now();
    const shared = typeof shmOffset === 'number';
    const mdat = shmName ? addon.readShmBuffer(shmName, mdatBytes, shared ? shmOffset : 0, shared) : Buffer.alloc(0);
    if (shmName && !shared) params.releaseShm([shmName]);
    if (!emittedInit) {
      const initBuf = buildFmp4InitSegment({ width: params.width, height: params.height, fps: params.fps, sps, pps });
      emittedInit = true;
      emitParts([initBuf]);
    }
    const parts = buildFmp4MediaSegmentParts({
      sequenceNumber: seqNum++, baseMediaDecodeTime: dts, sampleDelta,
      mdat, sampleSizes, syncSamples
    });
    dts += BigInt(sampleSizes.length) * BigInt(sampleDelta);
    muxMs += performance.now() - t0;
    emitParts(parts);
  };
  const drain = () => {
    while (true) {
      const ckey = `${nextSeg}:${nextChunk}`;
      if (pendingChunks.has(ckey)) {
        const c = pendingChunks.get(ckey)!;
        pendingChunks.delete(ckey);
        if (typeof c.shmOffset === 'number' && c.shmName) segSharedShm.set(c.segIndex, c.shmName);
        emitFragment(c.sps, c.pps, c.shmName, c.mdatBytes, c.sampleSizes, c.syncSamples, c.shmOffset);
        nextChunk++;
        if (segChunkCounts.has(nextSeg) && nextChunk >= segChunkCounts.get(nextSeg)!) {
          finishSeg(nextSeg);
          nextSeg++; nextChunk = 0;
        }
        continue;
      }
      if (segChunkCounts.has(nextSeg) && nextChunk >= segChunkCounts.get(nextSeg)!) {
        finishSeg(nextSeg);
        nextSeg++; nextChunk = 0;
        continue;
      }
      if (nextChunk === 0 && pendingSegs.has(nextSeg)) {
        const seg = pendingSegs.get(nextSeg)!;
        pendingSegs.delete(nextSeg);
        emitFragment(seg.sps, seg.pps, seg.shmName, seg.mdatBytes, seg.sampleSizes, seg.syncSamples);
        nextSeg++;
        continue;
      }
      break;
    }
  };
  const pushChunk = (chunk: DirectChunkRecord): void => {
    pendingChunks.set(`${chunk.segIndex}:${chunk.chunkIdx}`, chunk);
    drain();
  };
  const pushSegment = (rec: DirectSegmentRecord): void => {
    if (rec.outMode === 3) {
      segChunkCounts.set(rec.segIndex, rec.chunkCount ?? 0);
    } else {
      pendingSegs.set(rec.segIndex, rec);
    }
    drain();
  };
  return { pushChunk, pushSegment, dispose, get totalBytes() { return totalBytes; }, get muxMs() { return Math.round(muxMs); }, get firstByteAt() { return firstByteAt; }, get fragmentsEmitted() { return seqNum - 1; } };
}

function buildSegments(params: {
  duration: number;
  fps: number;
  segmentSeconds: number;
  autoWorkers?: number;
  blurMode: BlurMode;
  subframes: number;
  shutter: number;
  width: number;
  height: number;
  encoder: ResolvedEncoder;
  preset: NvencPreset;
  qp: number;
  crf: number;
  ffmpegBin: string;
  tmpDir: string;
  useMemoryMux: boolean;
  /** ffmpeg writes each segment to a pipe instead of a file (shouldStreamFfmpegSegments). */
  streamSegments?: boolean;
  /** The native engine encodes (Direct NVENC or Media Foundation); default: encoder === 'nvenc'. */
  directEncode?: boolean;
  format?: OutputFormat;
}): { totalFrames: number; segments: SegmentJob[] } {
  const segExt = params.format === 'mov' ? 'mov' : params.format === 'webm' ? 'webm' : 'mp4';
  const totalFrames = Math.max(1, Math.round(params.duration * params.fps));
  const segFramesTarget = Math.max(1, Math.round(params.segmentSeconds * params.fps));
  const frameCounts = params.autoWorkers
    ? computeAutoSegmentFrames(totalFrames, params.autoWorkers)
    : (() => {
        const counts: number[] = [];
        for (let s = 0; s < totalFrames; s += segFramesTarget) counts.push(Math.min(segFramesTarget, totalFrames - s));
        return counts;
      })();
  const segments: SegmentJob[] = [];
  for (let startFrame = 0, segIdx = 0; segIdx < frameCounts.length; startFrame += frameCounts[segIdx], segIdx++) {
    const frames = frameCounts[segIdx];
    const fromT = startFrame / params.fps;
    const times: number[] = [];
    if (params.blurMode === 'optical-flow') {
      for (let f = 0; f < frames; f++) times.push((startFrame + f) / params.fps);
      const lookaheadFrame = Math.min(startFrame + frames, totalFrames - 1);
      times.push(lookaheadFrame / params.fps);
    } else {
      for (let f = 0; f < frames; f++) {
        times.push(...shutterTimes(params.duration, fromT, f, params.fps, params.subframes, params.shutter));
      }
    }
    const segOut = path.join(params.tmpDir, `seg-${String(segIdx).padStart(4, '0')}.${segExt}`);
    const segH264 = (params.directEncode ?? params.encoder === 'nvenc') && !params.useMemoryMux
      ? path.join(params.tmpDir, `seg-${String(segIdx).padStart(4, '0')}.h264`)
      : undefined;
    segments.push({
      index: segIdx,
      startFrame,
      frames,
      times,
      outputPath: segOut,
      ...(segH264 ? { rawH264Path: segH264 } : {}),
      ffmpegArgs: params.ffmpegBin
        ? buildFfmpegArgs(params.ffmpegBin, params.width, params.height, params.fps, params.encoder, params.qp, params.crf,
            params.streamSegments ? 'pipe:1' : segOut, params.preset)
        : []
    });
  }
  return { totalFrames, segments };
}

async function muxOutput(params: {
  avccSegments: Array<AvccSegment | undefined>;
  segments: SegmentJob[];
  segmentStats: SegmentStats[];
  width: number;
  height: number;
  fps: number;
  durationSec?: number;
  audioTrack?: ExtractedAudioTrack | null;
  outputPath: string;
  tmpDir: string;
  ffmpegBin: string;
  ffmpegPathOpt?: string;
  /** Raw H.264 from a Media Foundation encoder: add the BT.709 colour description to the SPS. */
  bt709Vui?: boolean;
  format?: OutputFormat;
  signal?: AbortSignal;
}): Promise<{ muxer: ResolvedMuxer; muxMs: number; outputBytes: number }> {
  const tMux = performance.now();
  fs.mkdirSync(path.dirname(params.outputPath), { recursive: true });
  const allInMemoryAvcc = (params.format ?? 'mp4') === 'mp4'
    && params.segments.length > 0
    && params.avccSegments.length === params.segments.length
    && params.avccSegments.every((s) => Boolean(s && s.sps.length > 0 && s.pps.length > 0 && s.sampleSizes.length > 0));
  if (allInMemoryAvcc) {
    const outputBytes = writeFaststartMp4({
      width: params.width, height: params.height, fps: params.fps,
      segments: params.avccSegments as AvccSegment[], outputPath: params.outputPath,
      ...(params.audioTrack ? { audioTrack: params.audioTrack } : {})
    });
    return { muxer: 'native-mp4', muxMs: Math.round(performance.now() - tMux), outputBytes };
  }
  const ff = params.ffmpegBin || resolveFfmpeg(params.ffmpegPathOpt);
  await writeThenReplace(params.outputPath, (file) => concatSegments(
    ff, params.segments, params.segmentStats, file, params.tmpDir, params.fps,
    params.audioTrack?.sourcePath, params.durationSec, params.bt709Vui, params.format ?? 'mp4'
  ), params.signal);
  return { muxer: 'ffmpeg', muxMs: Math.round(performance.now() - tMux), outputBytes: fs.statSync(params.outputPath).size };
}

/** Environment of the Electron workers. They pick Direct AMF / Media Foundation from the encoder's name alone, so they are told which step down the chain to use. */
function workerEnv(options: Parameters<typeof cpuWebglPlan>[0], rc: { backend: ReturnType<typeof resolveBackend>; encoder: ResolvedEncoder; gpuCaps: GpuCapabilities }): Record<string, string> | undefined {
  const env: Record<string, string> = { ...(cpuWebglPlan(options, rc.backend)?.env) };
  let changed = Object.keys(env).length > 0;
  if (rc.encoder === 'qsv' || rc.encoder === 'amf') {
    if (nativeMfEncoder(rc.gpuCaps) === null) {
      env.SEEK2MP4_MF = '0';
      changed = true;
    } else if (rc.encoder === 'amf' && !nativeAmfEncoder(rc.gpuCaps)) {
      env.SEEK2MP4_AMF = '0';
      changed = true;
    }
  }
  return changed ? env : undefined;
}

function isWorkerGpuMismatchError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if ((err as { code?: unknown }).code === 'GPU_MISMATCH') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /GPU_MISMATCH|requires the native D3D11 addon|Optical Flow|NVOF|No usable hardware GPU|D3D11CreateDevice|NVENC/i.test(msg);
}

function removeNonWorkerTmpEntries(tmpDir: string): void {
  try {
    for (const ent of fs.readdirSync(tmpDir)) {
      if (ent.startsWith('electron-') || /^cfg-.*\.json$/i.test(ent)) continue;
      try { fs.rmSync(path.join(tmpDir, ent), { recursive: true, force: true }); } catch {}
    }
  } catch {}
}

function resolveRuntimeConfig(opts: {
  width: number;
  height: number;
  fps: number;
  subframes?: number;
  shutter?: number;
  blurMode?: BlurMode;
  workers?: number;
  encoder?: EncoderChoice;
  transparent?: boolean;
  format?: OutputFormat;
  preset?: NvencPreset;
  qp?: number;
  crf?: number;
  ffmpegPath?: string;
  estimatedFrames?: number;
  durationSec?: number;
  liveGpuProbe?: boolean;
  /** The caller can use the Linux zero-copy path (arcPlan); 'failed': it did not start, so do not try again. */
  arc?: boolean | 'failed';
}) {
  const transparent = Boolean(opts.transparent);
  const defaultBackend = resolveBackend();
  const backend: Backend = transparent ? 'cpu' : defaultBackend;
  if (transparent && defaultBackend === 'gpu') {
    process.stderr.write('seek2mp4: --transparent uses the CPU capture backend to preserve straight RGBA alpha.\n');
  }
  const blurMode: BlurMode = opts.blurMode ?? 'subframe';
  const subframes = blurMode === 'optical-flow' ? 1 : (opts.subframes ?? 1);
  const shutter = opts.shutter ?? 0.5;
  const preset: NvencPreset = opts.preset ?? 'balanced';
  const crf = opts.crf ?? 16;

  let ffmpegBin = opts.ffmpegPath ? resolveFfmpeg(opts.ffmpegPath) : '';

  let { caps: gpuCaps, fromSetupCache: usedCachedGpuCaps } = resolveGpuCapabilitiesInternal(Boolean(opts.liveGpuProbe));
  if (blurMode === 'optical-flow') {
    if (String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() === 'webgl') {
      throw new Error('blurMode "optical-flow" (--nvof) requires the native D3D11 backend (unset SEEK2MP4_BACKEND=webgl).');
    }
    const forceCompute = /^(?:compute|cs)$/i.test(String(process.env.SEEK2MP4_FLOW_SOURCE || '').trim());
    // Compute-shader flow (r66, r67) tears letter edges on fast zooms, so it only runs when asked for by name.
    const hasOpticalFlow = (c: GpuCapabilities) => Boolean(c.nvofAvailable || (forceCompute && c.computeFlowAvailable));
    if (!hasOpticalFlow(gpuCaps) && usedCachedGpuCaps) {
      ({ caps: gpuCaps, fromSetupCache: usedCachedGpuCaps } = resolveGpuCapabilitiesInternal(true));
    }
    if (!hasOpticalFlow(gpuCaps)) {
      throw new Error('blurMode "optical-flow" (--nvof) requires an NVIDIA Turing+ GPU with nvofapi64.dll (NVOF unavailable on this machine). Use subframes (--subframes 8) for motion blur instead.');
    }
  }

  let encChoice = opts.encoder ?? 'auto';
  const plan = opts.arc === 'failed'
    ? null
    : arcPlan({ oneShot: opts.arc, fps: opts.fps, subframes, transparent, encoder: encChoice });
  if (plan && !plan.device) {
    process.stderr.write(`seek2mp4: SEEK2MP4_ARC=1 is ignored for this render: ${plan.reason}. Using the CPU backend.\n`);
  }
  const arc = plan?.device ? { device: plan.device } : null;
  const ensureFfmpeg = () => {
    if (!ffmpegBin) ffmpegBin = resolveFfmpeg(opts.ffmpegPath);
    return ffmpegBin;
  };
  // Setup already trial-encoded with each hardware encoder; reuse that answer while the ffmpeg binary
  // and GPU driver are unchanged instead of sequential ffmpeg launches per render.
  let cachedProbe: ReturnType<typeof readCachedEncoderProbe> | undefined;
  // Not after a failed zero-copy start: the driver can have broken since, so the encoders are tried again.
  if (opts.arc === 'failed') cachedProbe = null;
  const probeCache = () => (cachedProbe === undefined ? (cachedProbe = readCachedEncoderProbe(ensureFfmpeg())) : cachedProbe);
  // SEEK2MP4_ARC=1 --encoder vaapi without a working VA-API driver is no error: the CPU backend picks its own encoder.
  const arcFellBack = !arc && !transparent && encChoice === 'vaapi' && (plan !== null || opts.arc === 'failed');
  if (arcFellBack && !probeVaapi(ensureFfmpeg())) encChoice = 'auto';
  let encoder: ResolvedEncoder;
  if (arc) {
    encoder = 'vaapi';
  } else if (transparent) {
    ensureFfmpeg();
    if (opts.format === 'webm') {
      encoder = 'vp9';
    } else {
      // A "yes" from setup is tried again: the hardware encoder can be gone since, and every segment would fail.
      const hasPrVt = probeCache()?.proresVt !== false && probeProresVideotoolbox(ffmpegBin);
      if (encChoice === 'vt' && !hasPrVt) {
        throw new Error('Encoder "vt" (prores_videotoolbox with alpha) is unavailable on this machine.');
      }
      encoder = hasPrVt ? 'prores-vt' : 'prores';
    }
  } else {
    const resolvedEnc = resolveEncoderChoice(encChoice, {
      hasNativeNvenc: () => hasNativeNvencFast(gpuCaps),
      nativeMf: () => nativeMfEncoder(gpuCaps),
      probeNvenc: () => probeCache()?.nvenc ?? probeNvenc(ensureFfmpeg()),
      probeQsv: () => probeCache()?.qsv ?? probeQsv(ensureFfmpeg()),
      probeVaapi: () => arcFellBack || (probeCache()?.vaapi ?? probeVaapi(ensureFfmpeg())),
      probeAmf: () => probeCache()?.amf ?? probeAmf(ensureFfmpeg()),
      probeVt: () => {
        const vt = nativeVtStatus(opts.width, opts.height);
        if (!vt.ok) throw new Error(`Encoder "vt" (Apple VideoToolbox) is unavailable: ${vt.reason}.`);
        return true;
      }
    });
    if (resolvedEnc.fallbackNote) process.stderr.write(resolvedEnc.fallbackNote + '\n');
    encoder = resolvedEnc.encoder;
  }
  const qp = opts.qp ?? defaultQpFor(encoder);

  const estFrames = opts.estimatedFrames ?? Math.round(opts.fps * 15);
  const canMemoryMux = !transparent && shouldUseMemoryMux(encoder, opts.width, opts.height, estFrames, gpuCaps);
  if (!canMemoryMux && !ffmpegBin) {
    ffmpegBin = resolveFfmpeg(opts.ffmpegPath);
  }

  const detectedNvencEngines = encoder === 'nvenc' ? Math.max(1, gpuCaps.nvencEngines || 1) : 0;
  const defaultWorkers = computeDefaultWorkers({
    physicalCores: gpuCaps.physicalCores,
    logicalCores: os.cpus().length,
    vramMiB: gpuCaps.vramMiB,
    nvencEngines: detectedNvencEngines,
    encoder,
    durationSec: opts.durationSec,
    backend,
    subframes,
    macGpu: macWorkerSizing(backend)
  });
  // Zero-copy: one worker until there is a better rule. At 4K two were slower on a page that is mostly GPU work.
  const requestedWorkers = opts.workers ?? (arc ? 1 : defaultWorkers);
  // Opt-in: 13-18% faster on 60 s canvas-reel (RX 9060 XT), but cold 15 s motion-dom lost 5.6% (r67).
  const adaptiveOn = String(process.env.SEEK2MP4_ADAPTIVE_WORKERS ?? '').trim() === '1';
  const maxWorkers = (opts.workers !== undefined || !adaptiveOn || backend !== 'gpu')
    ? requestedWorkers
    : Math.max(requestedWorkers, computeMaxWorkers({
        physicalCores: gpuCaps.physicalCores,
        logicalCores: os.cpus().length,
        vramMiB: gpuCaps.vramMiB,
        nvencEngines: detectedNvencEngines,
        encoder,
        durationSec: opts.durationSec,
        backend,
        subframes,
        adapterVendorId: gpuCaps.adapterVendorId
      }));

  return { backend, transparent, blurMode, subframes, shutter, preset, qp, crf, encoder, ffmpegBin, detectedNvencEngines, requestedWorkers, maxWorkers, gpuCaps, usedCachedGpuCaps, arc };
}

/**
 * Chromium switches for a render: GPU raster (plus Skia Graphite when asked for) on the Windows GPU
 * backend, software compositing on the CPU backend with WebGL on SwiftShader (Linux), Metal (macOS)
 * or a verified NVIDIA GPU (Linux).
 */
const WEBGL_HINT = /\bwebgl2?\b|experimental-webgl|WebGL2?RenderingContext|\bTHREE\.|three(?:\.module)?(?:\.min)?\.js|\bPIXI\b|pixi(?:\.min)?\.js|babylon|regl|twgl/i;
const SCRIPT_REF = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']|\bimport\s*(?:[^'"]*?\bfrom\s*)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gi;

/**
 * Whether a local page uses WebGL, from its HTML and the local scripts it loads (followed through
 * <script src> and static/dynamic imports, at most 40 files and 32 MB). URLs and unreadable pages
 * count as not using WebGL.
 */
export function pageUsesWebgl(entry: string | undefined): boolean {
  if (!entry || /^https?:\/\//i.test(entry)) return false;
  let start: string;
  try {
    start = /^file:\/\//i.test(entry) ? fileURLToPath(entry) : path.resolve(entry);
  } catch {
    return false;
  }
  const seen = new Set<string>();
  const queue = [start];
  let bytes = 0;
  while (queue.length > 0 && seen.size < 40 && bytes < 32 * 1024 * 1024) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    bytes += text.length;
    if (WEBGL_HINT.test(text)) return true;
    for (const m of text.matchAll(SCRIPT_REF)) {
      const ref = (m[1] || m[2] || m[3] || '').split(/[?#]/)[0];
      if (!ref || /^(?:[a-z]+:)?\/\//i.test(ref) || /^(?:data|blob):/i.test(ref)) continue;
      if (!ref.startsWith('.') && !ref.startsWith('/')) continue;
      queue.push(path.resolve(path.dirname(file), ref));
    }
  }
  return false;
}

/**
 * GPU WebGL (NVIDIA or Intel/AMD Mesa) for the Linux CPU backend, or null for SwiftShader. Used
 * when setup verified it with this exact driver build and the page uses WebGL: it composites in
 * software either way, and on pages without WebGL keeping the GPU process on SwiftShader was faster
 * (Colab T4, dom-motion 15 s vs 23-25 s). SEEK2MP4_CPU_WEBGL=nvidia|mesa|gpu forces it,
 * =swiftshader turns it off.
 */
export function cpuWebglPlan(
  options: { entry?: string } = {},
  backend = resolveBackend(),
  platform: NodeJS.Platform = process.platform
): LinuxGpuWebglPlan | null {
  if (backend !== 'cpu') return null;
  const plan = findLinuxGpuWebgl(process.env, platform);
  if (!plan) return null;
  const mode = process.env.SEEK2MP4_CPU_WEBGL;
  if (mode === 'nvidia' || mode === 'mesa' || mode === 'gpu') return plan;
  return isCpuWebglVerified(plan.key) && pageUsesWebgl(options.entry) ? plan : null;
}

/**
 * Whether Chromium should rasterize on the GPU (Windows GPU backend). Off by default on Intel
 * GPUs: on an Intel HD Graphics 630 the iGPU is shared by raster, compositing, colour conversion
 * and the encoder, and CPU raster was faster (dom-motion 6 s 8.23 -> 6.76 s, motion-reel 34.9 ->
 * 31.0 s, round 56) and repeatable (GPU raster gave 9 different files in 10 runs; CPU raster 42
 * identical of 45). SEEK2MP4_GPU_RASTER=1 forces GPU raster, =0 turns it off on any GPU.
 */
export function useGpuRasterization(renderer: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.SEEK2MP4_GPU_RASTER ?? '').trim();
  if (v === '1') return true;
  if (v === '0') return false;
  return !/\bintel\b/i.test(renderer);
}

export function chromiumArgsFor(
  options: { graphite?: boolean; entry?: string },
  backend = resolveBackend(),
  platform: NodeJS.Platform = process.platform,
  renderer?: string
): string[] {
  if (backend === 'cpu') return cpuWebglPlan(options, backend, platform) ? CPU_BACKEND_GPU_WEBGL_ARGS : cpuBackendArgs(platform);
  // Skia Graphite rasterizes on the GPU by design.
  if (options.graphite) return [...GPU_RASTER_ARGS, '--enable-skia-graphite'];
  if (renderer === undefined) {
    try { renderer = platform === 'win32' ? getGpuCapabilities().gpuRenderer : ''; } catch { renderer = ''; }
  }
  if (useGpuRasterization(renderer)) return GPU_RASTER_ARGS;
  return [...GPU_RASTER_ARGS.filter((a) => a !== '--enable-gpu-rasterization'), '--disable-gpu-rasterization'];
}

function streamBackendHint(): string {
  return resolveBackend() === 'cpu'
    ? ' The portable CPU backend encodes with ffmpeg, so it renders to a file only: use -o out.mp4 instead of -o -.'
    : '';
}

/** Rejects options that only the Windows GPU backend implements, with a reason the user can act on. */
function assertBackendSupports(opts: { atlas?: boolean; blurMode?: BlurMode }): void {
  if (resolveBackend() !== 'cpu') return;
  const where = process.platform === 'win32'
    ? 'SEEK2MP4_BACKEND=cpu is set'
    : `this machine runs ${process.platform}, which has no Direct3D 11`;
  if (opts.blurMode === 'optical-flow') {
    throw new Error(`blurMode "optical-flow" (--nvof) needs the Windows GPU backend with an NVIDIA GPU (${where}). Use subframes (--subframes N) for motion blur instead.`);
  }
  if (opts.atlas) {
    throw new Error(`--atlas needs the Windows GPU backend (${where}).`);
  }
}

/**
 * Why the zero-copy path could not start (no DRI3, no X server, a Vulkan driver that crashes Chromium's GPU
 * process, a VA-API driver that refuses the size or the frames), or null for errors of the page itself, which
 * the CPU backend would only repeat. Failures after the first frame are not looked at here: they stay errors.
 */
export function arcStartError(err: unknown): string | null {
  const line = (err instanceof Error ? err.message : String(err)).split(/\r?\n/, 1)[0];
  return /Arc zero-copy: |^Worker \d+ (?:exited unexpectedly|failed to start)|stalled: the page produced no frame|stream stalled waiting for subframe 1\/|^Chromium's GPU process died/.test(line) ? line : null;
}

export async function render(options: RenderOptions): Promise<RenderResult> {
  const tStart = performance.now();
  validateOptions(options);
  throwIfAborted(options.signal); // before an existing output file is opened
  assertBackendSupports(options);
  const format: OutputFormat = resolveOutputFormat(options.output, options.format, options.transparent);
  const transparent = Boolean(options.transparent);
  if (format === 'fmp4') {
    if (options.audio && options.audio !== 'none' && options.audio !== 'auto') {
      throw new Error('Audio pass-through is not yet supported with format "fmp4".');
    }
    const outPath = path.resolve(options.output);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    // A new file grows in place, so a player can open it while it renders. A video that is there already is
    // only replaced once the new one is complete, and a device such as /dev/null is never removed.
    const isNew = !fs.existsSync(outPath);
    const target = isNew ? { writePath: outPath, finalPath: null, mode: undefined } : resolveWriteTarget(outPath);
    const { stream, done } = renderStream(options);
    const ws = fs.createWriteStream(target.writePath);
    const pipeDone = new Promise<void>((resolve, reject) => {
      ws.once('finish', resolve);
      ws.once('error', reject);
      stream.once('error', reject);
    });
    stream.pipe(ws);
    try {
      const [res] = await Promise.all([done, pipeDone]);
      if (target.finalPath) {
        if (target.mode !== undefined) fs.chmodSync(target.writePath, target.mode);
        fs.renameSync(target.writePath, target.finalPath);
      }
      return res;
    } catch (err) {
      // The file may only be opened after this point: wait, or it would come back after it was removed.
      const ours = isNew || target.finalPath;
      if (ours && !ws.closed) await new Promise<void>((resolve) => { ws.once('close', () => resolve()); ws.destroy(); });
      else ws.destroy();
      if (ours) removeOutputFile(target.writePath);
      throw err;
    }
  }

  const url = resolveEntryUrl(options.entry, options.query);
  if (options.atlas && !url.startsWith('file:')) {
    throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
  }
  const totalFramesEst = Math.max(1, Math.round(options.duration * options.fps));
  await ensureElectronRuntime();
  const electronBin = resolveElectronBinary();
  const composition = await prepareComposition(options.entry, options.seek, options.fps, options.variables, { sound: Boolean(options.audio) && options.audio !== 'none', ffmpegPath: options.ffmpegPath, strictFiles: options.strictFiles });
  const seekWire = seekModeWire(options.seek, options.remotion, options.allowStatic, options, { ...composition, variables: options.variables });
  const audioWarnings: string[] = [...composition.warnings];
  const audioTempFiles: string[] = [];
  const cleanupAudioTemps = () => {
    composition.project?.dispose();
    for (const f of audioTempFiles) {
      try { fs.unlinkSync(f); } catch {}
    }
    audioTempFiles.length = 0;
  };
  const outPath = path.resolve(options.output);
  const wantDetach = Boolean(options.detachShutdown) && process.env.SEEK2MP4_DETACH_EXIT !== '0';

  try {
  const audioTrack = resolveAudioTrackForEntry(options.audio, options.entry, options.duration, undefined, {
    strictFiles: options.strictFiles,
    ffmpegPath: options.ffmpegPath,
    warnings: audioWarnings,
    tempFiles: audioTempFiles,
    project: composition.project,
    variables: options.variables,
    page: { url, seekMode: seekWire, width: options.width, height: options.height, fps: options.fps }
  });
  let arcFailed = false;
  let liveGpuProbe = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const rc = resolveRuntimeConfig({
      ...options,
      format,
      transparent,
      estimatedFrames: totalFramesEst,
      durationSec: options.duration,
      liveGpuProbe,
      arc: arcFailed ? 'failed' : true
    });
    if (format === 'webm') assertWebmEncoders(rc.ffmpegBin, options.audio);
    const useDirect = !transparent && shouldUseDirectStream(rc.encoder, rc.gpuCaps);
    const segmentSecondsOpt = options.segmentSeconds
      ?? (rc.backend === 'cpu' ? cpuCanonicalSegmentSeconds(options.duration, rc.subframes) : undefined);
    const segmentSeconds = resolveSegmentSeconds(segmentSecondsOpt, options.duration, rc.requestedWorkers);
    const useMemoryMux = !transparent && shouldUseMemoryMux(rc.encoder, options.width, options.height, totalFramesEst, rc.gpuCaps);
    const streamSegments = !transparent && !rc.arc && rc.encoder !== 'vt' && shouldStreamFfmpegSegments(Math.min(segmentSeconds, options.duration), options.width, options.height, options.fps);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-'));
    let detached = false;
    try {
      const { totalFrames, segments } = buildSegments({
        duration: options.duration, fps: options.fps, segmentSeconds,
        autoWorkers: segmentSecondsOpt === 'auto' ? rc.requestedWorkers : undefined,
        blurMode: rc.blurMode, subframes: rc.subframes, shutter: rc.shutter,
        width: options.width, height: options.height, encoder: rc.encoder,
        preset: rc.preset, qp: rc.qp, crf: rc.crf, ffmpegBin: rc.ffmpegBin, tmpDir, useMemoryMux, streamSegments,
        directEncode: !transparent && (Boolean(rc.arc) || hasDirectEncoder(rc.encoder, rc.gpuCaps)),
        format
      });

      const effectiveWorkers = Math.max(1, Math.min(rc.requestedWorkers, segments.length));
      const jobTag = crypto.randomBytes(6).toString('hex');
      let reserveBytes = 0;
      let directStream: DirectStreamConfig | undefined;

      if (useDirect) {
        reserveBytes = computeFaststartReserve({
          totalFrames, segmentCount: segments.length,
          audioSamples: audioTrack?.sampleSizes.length,
          audioStsdBytes: audioTrack?.stsdBox.length,
          audioSttsEntries: audioTrack?.sttsEntries.length
        });
        prepareDirectMp4File(outPath, reserveBytes);
        const estBytesPerFrame = Math.max(4096, Math.round((options.width * options.height) / (1920 * 1080) * 85 * 1024));
        directStream = {
          mode: 'direct-file', outputPath: outPath, reserveBytes,
          shmPrefix: `Local\\seek2mp4-shm-${process.pid}-${jobTag}`, spillDir: tmpDir,
          maxShmBytes: maxTailShmBytes(rc.encoder), estBytesPerFrame
        };
      }

      const writer = streamSegments
        ? createJobSegmentWriter(segments, {
            outputPath: outPath, width: options.width, height: options.height, fps: options.fps,
            encoder: rc.encoder, tmpDir, audioTrack
          })
        : null;

      const verifyCachedGpu = rc.usedCachedGpuCaps && rc.backend === 'gpu' && String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() !== 'webgl';
      let arcStarted = false;
      let poolResult: Awaited<ReturnType<typeof runWorkerPool>>;
      try {
        poolResult = await runWorkerPool({
          electronBin, url, width: options.width, height: options.height, fps: options.fps,
          subframes: rc.subframes, seekMode: seekWire, loadTimeout: options.loadTimeout, atlas: Boolean(options.atlas),
          compositeTransforms: options.compositeTransforms !== false,
          backend: rc.backend, transparent, holdFrames: options.holdFrames,
          blurMode: rc.blurMode, shutter: rc.shutter, encoder: rc.encoder, preset: rc.preset, qp: rc.qp,
          ditherSeed: DITHER_SEED,
          chromiumArgs: rc.arc ? ARC_ARGS : chromiumArgsFor(options, rc.backend),
          childEnv: rc.arc ? { SEEK2MP4_VAAPI_DEVICE: rc.arc.device } : workerEnv(options, rc),
          workers: effectiveWorkers,
          maxWorkers: options.workers !== undefined || options.atlas ? effectiveWorkers : Math.min(rc.maxWorkers, segments.length),
          tmpDir, segments, directStream, deferShutdown: Boolean(directStream || wantDetach),
          expectedGpuRenderer: verifyCachedGpu ? rc.gpuCaps.gpuRenderer : undefined,
          expectedDirectNvenc: verifyCachedGpu ? useDirect : undefined,
          onAvccSegment: writer?.push,
          onProgress: rc.arc
            ? (done: number, total: number) => {
                arcStarted = true;
                options.onProgress?.(done, total);
              }
            : options.onProgress,
          signal: options.signal
        });
      } catch (err) {
        writer?.abort();
        if (directStream) { try { fs.unlinkSync(outPath); } catch {} }
        const arcError = rc.arc && !arcStarted && !options.signal?.aborted ? arcStartError(err) : null;
        if (arcError) {
          process.stderr.write(`seek2mp4: the zero-copy path did not start (${arcError}). Using the CPU backend.\n`);
          arcFailed = true;
          continue;
        }
        if (nativeMfEncoder(rc.gpuCaps) === rc.encoder && noteMfStartFailure(err)) continue;
        if (!liveGpuProbe && rc.usedCachedGpuCaps && isWorkerGpuMismatchError(err)) {
          liveGpuProbe = true;
          invalidateGpuCapsCache();
          getGpuCapabilities({ live: true });
          continue;
        }
        if (err instanceof Error && /stream stalled/.test(err.message) && effectiveWorkers > 1) {
          err.message += `\nThe GPU may be overloaded by ${effectiveWorkers} parallel workers. `
            + `Retry with fewer, e.g. --workers ${Math.max(1, Math.floor(effectiveWorkers / 2))} (workers in the API).`;
        }
        throw err;
      }

      let muxRes: { muxer: ResolvedMuxer; muxMs: number; outputBytes: number } | null = null;
      let muxErr: unknown = null;
      try {
        throwIfAborted(options.signal);
        if (directStream?.mode === 'direct-file' && (rc.encoder === 'vt' || poolResult.directSegments.every((s) => Boolean(s)))) {
          muxRes = finalizeDirectMp4({
            directSegments: poolResult.directSegments,
            headLastSegIndex: poolResult.headLastSegIndex,
            headEndOffset: poolResult.headEndOffset,
            reserveBytes,
            width: options.width, height: options.height, fps: options.fps,
            outputPath: outPath, audioTrack
          });
        } else if (writer) {
          muxRes = { muxer: 'direct-stream', ...writer.finish() };
        } else {
          const lost = directStream?.mode === 'direct-file'
            ? segments.findIndex((s, i) => !poolResult.directSegments[i] && !poolResult.avccSegments[i] && !fs.existsSync(s.outputPath) && !(s.rawH264Path && fs.existsSync(s.rawH264Path)))
            : -1;
          if (lost >= 0) {
            throw new Error(`The GPU encoder returned no video for segment ${lost + 1} of ${segments.length}. The GPU may be overloaded: render again with fewer programs using it.`);
          }
          muxRes = await muxOutput({
            signal: options.signal,
            avccSegments: poolResult.avccSegments, segments, segmentStats: poolResult.stats,
            width: options.width, height: options.height, fps: options.fps,
            durationSec: totalFrames / options.fps, audioTrack,
            outputPath: outPath, tmpDir, ffmpegBin: rc.ffmpegBin, ffmpegPathOpt: options.ffmpegPath,
            bt709Vui: rc.encoder !== 'nvenc' && hasDirectEncoder(rc.encoder, rc.gpuCaps),
            format
          });
        }
      } catch (err) {
        writer?.abort();
        muxErr = err;
      }

      if (!muxErr && wantDetach) {
        removeNonWorkerTmpEntries(tmpDir);
        await poolResult.detachShutdown(tmpDir);
        detached = true;
      } else {
        await poolResult.finishShutdown();
      }
      if (muxErr) throw muxErr;

      const warnings = buildRenderWarnings({
        vtObservers: poolResult.vtObservers,
        vtAudio: poolResult.vtAudio,
        loadWarnings: poolResult.loadWarnings,
        audioWarnings,
        workers: effectiveWorkers
      });
      for (const w of warnings) process.stderr.write(w + '\n');

      const finalWorkers = Math.max(effectiveWorkers, poolResult.workersUsed ?? effectiveWorkers);
      return {
        frames: totalFrames,
        wallMs: Math.round(performance.now() - tStart),
        outputBytes: muxRes!.outputBytes,
        encoder: rc.encoder,
        blurMode: rc.blurMode,
        muxer: muxRes!.muxer,
        muxMs: muxRes!.muxMs,
        nvencEngines: rc.detectedNvencEngines,
        segments: segments.length,
        workers: finalWorkers,
        audio: Boolean(audioTrack),
        ...(audioTrack ? { audioTrack: summarizeAudioTrack(audioTrack, format) } : {}),
        gpuRenderer: poolResult.stats.find((s) => s?.gpuRenderer)?.gpuRenderer ?? '',
        segmentStats: poolResult.stats,
        poolStats: computePoolTelemetry(poolResult.stats, finalWorkers),
        ...(warnings.length > 0 ? { warnings } : {})
      };
    } finally {
      if (!detached) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    }
  }
  throw new Error('Render failed after GPU capability fallback retry.');
  } finally {
    cleanupAudioTemps();
  }
}

export function renderStream(options: RenderStreamOptions): RenderStreamHandle {
  const stream = new PassThrough();
  const done = (async (): Promise<RenderResult> => {
    const tStart = performance.now();
    if ((options as RenderOptions).transparent) {
      throw new Error('renderStream() does not support --transparent (alpha output renders to a .mov or .webm file).');
    }
    validateOptions({ ...options, output: '<stream>' });
    assertBackendSupports(options);
    const url = resolveEntryUrl(options.entry, options.query);
    if (options.atlas && !url.startsWith('file:')) {
      throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
    }
    const composition = await prepareComposition(options.entry, options.seek, options.fps, options.variables, { ffmpegPath: options.ffmpegPath, strictFiles: options.strictFiles });
    const seekWire = seekModeWire(options.seek, options.remotion, options.allowStatic, options, { ...composition, variables: options.variables });
    const totalFramesEst = Math.max(1, Math.round(options.duration * options.fps));
    const rc = resolveRuntimeConfig({ ...options, estimatedFrames: totalFramesEst });
    if (!canStreamFmp4(rc.encoder, rc.gpuCaps)) {
      throw new Error('renderStream() requires the native D3D11 Direct NVENC engine (NVIDIA GPU without SEEK2MP4_MUX=ffmpeg / --encoder x264).' + streamBackendHint());
    }
    await ensureElectronRuntime();
    const electronBin = resolveElectronBinary();
    const segmentSeconds = resolveSegmentSeconds(options.segmentSeconds, options.duration, rc.requestedWorkers, true);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-stream-'));
    let pool: PersistentPool | null = null;
    try {
      const { totalFrames, segments } = buildSegments({
        duration: options.duration, fps: options.fps, segmentSeconds,
        blurMode: rc.blurMode, subframes: rc.subframes, shutter: rc.shutter,
        width: options.width, height: options.height, encoder: rc.encoder,
        preset: rc.preset, qp: rc.qp, crf: rc.crf, ffmpegBin: '', tmpDir, useMemoryMux: true
      });
      const effectiveWorkers = Math.max(1, Math.min(rc.requestedWorkers, segments.length));
      pool = await createPersistentPool({
        electronBin, url, width: options.width, height: options.height, fps: options.fps,
        subframes: rc.subframes, seekMode: seekWire, loadTimeout: options.loadTimeout, atlas: Boolean(options.atlas),
        compositeTransforms: options.compositeTransforms !== false,
        blurMode: rc.blurMode, shutter: rc.shutter, encoder: rc.encoder, preset: rc.preset, qp: rc.qp,
        ditherSeed: DITHER_SEED, chromiumArgs: chromiumArgsFor(options), childEnv: workerEnv(options, rc), workers: effectiveWorkers,
        tmpDir, waitReady: false
      });
      const jobTag = crypto.randomBytes(6).toString('hex');
      const emitter = createFmp4LiveEmitter({
        width: options.width, height: options.height, fps: options.fps,
        onParts: (parts) => {
          if (stream.destroyed) return;
          stream.cork();
          for (const p of parts) stream.write(p);
          stream.uncork();
        },
        releaseShm: (names) => { pool?.releaseShm(names); }
      });
      let res;
      try {
        res = await pool.runJob({
          url, seekMode: seekWire, loadTimeout: options.loadTimeout, segments,
          directStream: { mode: 'fmp4-shm', shmPrefix: `Local\\seek2mp4-shm-${process.pid}-${jobTag}`, chunkFrames: options.chunkFrames ?? 15 },
          onLiveChunk: (chunk) => emitter.pushChunk(chunk),
          onSegmentDone: (rec) => emitter.pushSegment(rec),
          onProgress: options.onProgress, signal: options.signal, shutdownWhenIdle: false
        });
      } finally {
        emitter.dispose();
      }
      stream.end();
      pool.releaseShm();
      await pool.close();
      pool = null;
      const warnings = buildRenderWarnings({
        vtObservers: res.vtObservers,
        vtAudio: res.vtAudio,
        loadWarnings: res.loadWarnings,
        audioWarnings: composition.warnings,
        workers: effectiveWorkers
      });
      for (const w of warnings) process.stderr.write(w + '\n');
      return {
        frames: totalFrames,
        wallMs: Math.round(performance.now() - tStart),
        outputBytes: emitter.totalBytes,
        encoder: rc.encoder,
        blurMode: rc.blurMode,
        muxer: 'fmp4-stream',
        muxMs: emitter.muxMs,
        nvencEngines: rc.detectedNvencEngines,
        segments: segments.length,
        workers: effectiveWorkers,
        gpuRenderer: res.stats.find((s) => s?.gpuRenderer)?.gpuRenderer ?? '',
        segmentStats: res.stats,
        poolStats: computePoolTelemetry(res.stats, effectiveWorkers),
        ...(warnings.length > 0 ? { warnings } : {})
      };
    } catch (err) {
      if (pool) { try { pool.releaseShm(); await pool.close(); } catch {} }
      if (!stream.destroyed) stream.destroy(err instanceof Error ? err : new Error(String(err)));
      throw err;
    } finally {
      composition.project?.dispose();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  })();
  return { stream, done };
}

export async function createRenderer(options: RendererOptions): Promise<Renderer> {
  const transparent = Boolean(options.transparent);
  validateOptions({
    entry: options.entry || 'about:blank', output: transparent ? 'warm.mov' : 'warm.mp4',
    width: options.width, height: options.height, fps: options.fps, duration: 1,
    subframes: options.subframes, shutter: options.shutter, blurMode: options.blurMode,
    workers: options.workers, seek: options.seek, remotion: options.remotion, atlas: options.atlas,
    transparent, encoder: options.encoder, preset: options.preset, qp: options.qp, crf: options.crf, ffmpegPath: options.ffmpegPath
  });
  assertBackendSupports(options);

  const initialUrl = options.entry ? resolveEntryUrl(options.entry, options.query) : '';
  if (options.atlas && initialUrl && !initialUrl.startsWith('file:')) {
    throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
  }
  const initial = options.entry ? await prepareComposition(options.entry, options.seek, options.fps, options.variables, { media: false, strictFiles: options.strictFiles }) : null;
  initial?.project?.dispose();
  const seekWire = seekModeWire(options.seek, options.remotion, options.allowStatic, options, { ...initial, media: undefined, variables: options.variables });
  // The wire names the font sheet, and one that differs from the warm page's makes the job load it again.
  const jobWire = (job: Pick<RendererJobOptions, 'seek' | 'remotion' | 'allowStatic' | 'strictFiles' | 'element' | 'click' | 'variables'>, composition: PreparedComposition): string => seekModeWire(
    job.seek ?? options.seek, job.remotion ?? options.remotion, job.allowStatic ?? options.allowStatic,
    { element: job.element ?? options.element, click: job.click ?? options.click, strictFiles: job.strictFiles ?? options.strictFiles }, { ...composition, variables: job.variables ?? options.variables }
  );
  let rc = resolveRuntimeConfig(options);
  await ensureElectronRuntime();
  const electronBin = resolveElectronBinary();
  let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-warm-'));
  let jobCounter = 0;
  let closed = false;
  const openPool = (verifyCachedGpu: boolean): Promise<PersistentPool> => createPersistentPool({
    electronBin, url: initialUrl, width: options.width, height: options.height, fps: options.fps,
    subframes: rc.subframes, seekMode: seekWire, loadTimeout: options.loadTimeout, atlas: Boolean(options.atlas),
    compositeTransforms: options.compositeTransforms !== false,
    backend: rc.backend, transparent, holdFrames: options.holdFrames,
    blurMode: rc.blurMode, shutter: rc.shutter, encoder: rc.encoder, preset: rc.preset, qp: rc.qp,
    ditherSeed: DITHER_SEED, chromiumArgs: chromiumArgsFor(options, rc.backend), childEnv: workerEnv(options, rc),
    workers: rc.requestedWorkers,
    maxWorkers: options.workers !== undefined || options.atlas ? rc.requestedWorkers : rc.maxWorkers,
    expectedGpuRenderer: verifyCachedGpu ? rc.gpuCaps.gpuRenderer : undefined,
    expectedDirectNvenc: verifyCachedGpu ? shouldUseDirectStream(rc.encoder, rc.gpuCaps) : undefined,
    tmpDir, waitReady: true
  });
  let pool: PersistentPool;
  try {
    try {
      pool = await openPool(rc.usedCachedGpuCaps && rc.backend === 'gpu' && String(process.env.SEEK2MP4_BACKEND || '').toLowerCase() !== 'webgl');
    } catch (err) {
      if (!rc.usedCachedGpuCaps || !isWorkerGpuMismatchError(err)) throw err;
      invalidateGpuCapsCache();
      rc = resolveRuntimeConfig({ ...options, liveGpuProbe: true });
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-warm-'));
      pool = await openPool(false);
    }
  } catch (err) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    throw err;
  }

  // The workers start Direct AMF / Media Foundation in the background, so a failure shows in the first job:
  // open new workers using the next encoder in the chain and render that job again.
  let reopening: Promise<void> | null = null;
  const reopenNextEncoder = (): Promise<void> => {
    if (!reopening) {
      reopening = (async () => {
        await pool.close();
        rc = resolveRuntimeConfig(options);
        pool = await openPool(false);
      })().finally(() => { reopening = null; });
    }
    return reopening;
  };

  const rendererStrictFiles = Boolean(options.strictFiles);
  const assertJobStrictFiles = (jobStrictFiles: boolean | undefined) => {
    if (jobStrictFiles !== undefined && Boolean(jobStrictFiles) !== rendererStrictFiles) {
      throw new Error(`strictFiles (${Boolean(jobStrictFiles)}) does not match this renderer (${rendererStrictFiles}); create another renderer for it.`);
    }
  };
  let activeUrl = initialUrl;
  const audioCache = new Map<string, ExtractedAudioTrack>();

  const renderer: Renderer = {
    get workers() { return pool.workerCount; },
    get encoder() { return rc.encoder; },
    get blurMode() { return rc.blurMode; },
    get nvencEngines() { return rc.detectedNvencEngines; },
    get gpuRenderer() { return pool.gpuRenderer; },
    async render(job: RendererJobOptions): Promise<RenderResult> {
      if (reopening) await reopening;
      if (closed) throw new Error('Renderer has been closed');
      assertJobStrictFiles(job.strictFiles);
      const tStart = performance.now();
      if (!job.output || typeof job.output !== 'string') throw new Error('Missing required option: output (path to output .mp4 file).');
      if (typeof job.duration !== 'number' || !Number.isFinite(job.duration) || job.duration <= 0) {
        throw new Error(`Invalid duration (${job.duration}): duration must be a positive number of seconds.`);
      }
      const format: OutputFormat = resolveOutputFormat(job.output, job.format, transparent);
      if (!transparent && (format === 'mov' || format === 'webm')) {
        throw new Error(`Format "${format}" requires a renderer created with transparent: true.`);
      }
      if (transparent && format === 'webm' && options.encoder === 'vt') {
        throw new Error('Encoder "vt" is only supported for ProRes 4444 .mov transparent output, not "webm".');
      }
      const jobEncoder: ResolvedEncoder = transparent
        ? (format === 'webm' ? 'vp9' : (rc.encoder === 'prores-vt' ? 'prores-vt' : 'prores'))
        : rc.encoder;
      const jobSegmentSeconds = job.segmentSeconds
        ?? (rc.backend === 'cpu' && format !== 'fmp4' ? cpuCanonicalSegmentSeconds(job.duration, rc.subframes) : undefined);
      const segmentSeconds = resolveSegmentSeconds(jobSegmentSeconds, job.duration, rc.requestedWorkers, format === 'fmp4');
      const jobUrl = job.entry ? resolveEntryUrl(job.entry, job.query ?? options.query) : activeUrl;
      if (!jobUrl) throw new Error('Missing required option: entry (specify in createRenderer() or renderer.render()).');
      if (job.remotion !== undefined) validateRemotionOptions(job.remotion, job.seek ?? options.seek ?? 'auto');
      if (options.atlas && !jobUrl.startsWith('file:')) {
        throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
      }
      activeUrl = jobUrl;

      if (format !== 'mp4' && format !== 'fmp4' && format !== 'mov' && format !== 'webm') throw new Error(`Invalid format (${String(format)}): must be "mp4", "fmp4", "mov", or "webm".`);
      const totalFramesEst = Math.max(1, Math.round(job.duration * options.fps));
      const useDirect = !transparent && shouldUseDirectStream(jobEncoder, rc.gpuCaps);
      if (format === 'fmp4' && !canStreamFmp4(jobEncoder, rc.gpuCaps)) throw new Error('format "fmp4" requires the native D3D11 Direct NVENC engine.' + streamBackendHint());
      const useMemoryMux = !transparent && shouldUseMemoryMux(jobEncoder, options.width, options.height, totalFramesEst, rc.gpuCaps);
      const ffmpegBin = useMemoryMux ? rc.ffmpegBin : (rc.ffmpegBin || resolveFfmpeg(options.ffmpegPath));
      if (format === 'webm') assertWebmEncoders(ffmpegBin, job.audio);
      if (format === 'fmp4' && job.audio && job.audio !== 'none' && job.audio !== 'auto') {
        throw new Error('Audio pass-through is not yet supported with format "fmp4".');
      }
      const streamSegments = !transparent && format === 'mp4' && jobEncoder !== 'vt'
        && shouldStreamFfmpegSegments(Math.min(segmentSeconds, job.duration), options.width, options.height, options.fps);
      const usedMf = nativeMfEncoder(rc.gpuCaps) === rc.encoder;
      const jobTmpDir = path.join(tmpDir, `job-${++jobCounter}`);
      fs.mkdirSync(jobTmpDir, { recursive: true });
      validateVariables(job.variables);
      const composition = await prepareComposition(job.entry ?? jobUrl, job.seek ?? options.seek, options.fps, job.variables ?? options.variables, { sound: Boolean(job.audio) && job.audio !== 'none', ffmpegPath: options.ffmpegPath, strictFiles: job.strictFiles ?? options.strictFiles });
      const seekWire = jobWire(job, composition);
      const audioWarnings: string[] = [...composition.warnings];
      const outPath = path.resolve(job.output);
      let fmp4Fd: number | null = null;
      let fmp4Emitter: ReturnType<typeof createFmp4LiveEmitter> | null = null;
      let writer: SegmentWriter | null = null;
      let directStream: DirectStreamConfig | undefined;
      try {
      const audioTrack = format === 'fmp4' ? null : resolveAudioTrackForEntry(job.audio, job.entry ?? jobUrl, job.duration, audioCache, {
        strictFiles: job.strictFiles ?? options.strictFiles,
        ffmpegPath: options.ffmpegPath,
        tmpDir,
        warnings: audioWarnings,
        project: composition.project,
        variables: job.variables ?? options.variables,
        page: { url: jobUrl, seekMode: seekWire, width: options.width, height: options.height, fps: options.fps }
      });
        const { totalFrames, segments } = buildSegments({
          duration: job.duration, fps: options.fps, segmentSeconds,
          autoWorkers: job.segmentSeconds === 'auto' && format !== 'fmp4' ? rc.requestedWorkers : undefined,
          blurMode: rc.blurMode, subframes: rc.subframes, shutter: rc.shutter,
          width: options.width, height: options.height, encoder: jobEncoder,
          preset: rc.preset, qp: rc.qp, crf: rc.crf, ffmpegBin, tmpDir: jobTmpDir, useMemoryMux, streamSegments,
          directEncode: !transparent && hasDirectEncoder(jobEncoder, rc.gpuCaps),
          format
        });
        const jobTag = crypto.randomBytes(6).toString('hex');
        let reserveBytes = 0;
        if (useDirect && format === 'fmp4') {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fmp4Fd = fs.openSync(outPath, 'w');
          directStream = { mode: 'fmp4-shm', shmPrefix: `Local\\seek2mp4-shm-${process.pid}-${jobTag}` };
          // Round 18 (A3): write fMP4 parts directly to fd without Buffer.concat.
          fmp4Emitter = createFmp4LiveEmitter({
            width: options.width, height: options.height, fps: options.fps,
            onParts: (parts) => { if (fmp4Fd !== null) for (const p of parts) fs.writeSync(fmp4Fd, p); },
            releaseShm: (names) => pool.releaseShm(names)
          });
        } else if (useDirect) {
          reserveBytes = computeFaststartReserve({
            totalFrames, segmentCount: segments.length,
            audioSamples: audioTrack?.sampleSizes.length,
            audioStsdBytes: audioTrack?.stsdBox.length,
            audioSttsEntries: audioTrack?.sttsEntries.length
          });
          prepareDirectMp4File(outPath, reserveBytes);
          const estBytesPerFrame = Math.max(4096, Math.round((options.width * options.height) / (1920 * 1080) * 85 * 1024));
          directStream = {
            mode: 'direct-file', outputPath: outPath, reserveBytes,
            shmPrefix: `Local\\seek2mp4-shm-${process.pid}-${jobTag}`, spillDir: jobTmpDir,
            maxShmBytes: maxTailShmBytes(rc.encoder), estBytesPerFrame
          };
        }
        if (streamSegments) {
          writer = createJobSegmentWriter(segments, {
            outputPath: outPath, width: options.width, height: options.height, fps: options.fps,
            encoder: jobEncoder, tmpDir: jobTmpDir, audioTrack
          });
        }
        const jobCaptureSec = job.duration * Math.max(1, Math.floor(rc.subframes || 1));
        const jobIsShort = options.workers === undefined && process.env.SEEK2MP4_DURATION_WORKER_CAP !== '0' && jobCaptureSec <= 8;
        const jobStartW = options.workers !== undefined
          ? Math.min(options.workers, segments.length)
          : Math.min(computeDefaultWorkers({
              physicalCores: rc.gpuCaps.physicalCores,
              logicalCores: os.cpus().length,
              vramMiB: rc.gpuCaps.vramMiB,
              nvencEngines: rc.detectedNvencEngines,
              encoder: jobEncoder,
              durationSec: job.duration,
              backend: rc.backend,
              subframes: rc.subframes,
              macGpu: macWorkerSizing(rc.backend),
              segments: segments.length
            }), segments.length);
        const jobMaxW = (options.workers !== undefined || options.atlas || jobIsShort)
          ? jobStartW
          : Math.min(rc.maxWorkers, segments.length);
        const res = await pool.runJob({
          url: jobUrl, seekMode: seekWire, loadTimeout: job.loadTimeout ?? options.loadTimeout, segments, directStream,
          startWorkers: jobStartW,
          maxWorkers: jobMaxW,
          isShortClip: jobIsShort,
          onSegmentDone: fmp4Emitter ? (rec) => fmp4Emitter!.pushSegment(rec) : undefined,
          onAvccSegment: writer?.push,
          onProgress: job.onProgress, signal: job.signal, shutdownWhenIdle: false
        });
        let muxRes: { muxer: ResolvedMuxer; muxMs: number; outputBytes: number };
        try {
          throwIfAborted(job.signal);
          if (directStream?.mode === 'fmp4-shm' && fmp4Emitter) {
            if (fmp4Fd !== null) { fs.closeSync(fmp4Fd); fmp4Fd = null; }
            muxRes = { muxer: 'fmp4-stream', muxMs: fmp4Emitter.muxMs, outputBytes: fmp4Emitter.totalBytes };
          } else if (directStream?.mode === 'direct-file' && (rc.encoder === 'vt' || res.directSegments.every((s) => Boolean(s)))) {
            muxRes = finalizeDirectMp4({
              directSegments: res.directSegments, headLastSegIndex: res.headLastSegIndex,
              headEndOffset: res.headEndOffset, reserveBytes,
              width: options.width, height: options.height, fps: options.fps, outputPath: outPath, audioTrack
            });
          } else if (writer) {
            muxRes = { muxer: 'direct-stream', ...writer.finish() };
          } else {
            muxRes = await muxOutput({
              signal: job.signal,
              avccSegments: res.avccSegments, segments, segmentStats: res.stats,
              width: options.width, height: options.height, fps: options.fps,
              durationSec: totalFrames / options.fps, audioTrack,
              outputPath: outPath, tmpDir: jobTmpDir, ffmpegBin, ffmpegPathOpt: options.ffmpegPath,
              bt709Vui: jobEncoder !== 'nvenc' && hasDirectEncoder(jobEncoder, rc.gpuCaps),
              format
            });
          }
        } finally {
          if (fmp4Fd !== null) { try { fs.closeSync(fmp4Fd); } catch {} fmp4Fd = null; }
          if (directStream) pool.releaseShm();
        }
        const usedWorkers = Math.min(Math.max(1, res.workersUsed ?? pool.workerCount), segments.length);
        const warnings = buildRenderWarnings({
          vtObservers: res.vtObservers,
          vtAudio: res.vtAudio,
          loadWarnings: res.loadWarnings,
          audioWarnings,
          workers: usedWorkers
        });
        for (const w of warnings) process.stderr.write(w + '\n');
        return {
          frames: totalFrames,
          wallMs: Math.round(performance.now() - tStart),
          outputBytes: muxRes.outputBytes,
          encoder: jobEncoder,
          blurMode: rc.blurMode,
          muxer: muxRes.muxer,
          muxMs: muxRes.muxMs,
          nvencEngines: rc.detectedNvencEngines,
          segments: segments.length,
          workers: usedWorkers,
          audio: Boolean(audioTrack),
          ...(audioTrack ? { audioTrack: summarizeAudioTrack(audioTrack, format) } : {}),
          gpuRenderer: res.stats.find((s) => s?.gpuRenderer)?.gpuRenderer ?? pool.gpuRenderer,
          segmentStats: res.stats,
          poolStats: computePoolTelemetry(res.stats, usedWorkers),
          ...(warnings.length > 0 ? { warnings } : {})
        };
      } catch (err) {
        writer?.abort();
        if (fmp4Fd !== null) { try { fs.closeSync(fmp4Fd); } catch {} fmp4Fd = null; }
        const canRetryStart = usedMf && !closed && (format !== 'fmp4' || (fmp4Emitter?.totalBytes ?? 0) === 0);
        if (canRetryStart && noteMfStartFailure(err)) {
          if (directStream) { try { fs.unlinkSync(outPath); } catch {} }
          await reopenNextEncoder();
          return await renderer.render(job);
        }
        throw err;
      } finally {
        fmp4Emitter?.dispose();
        composition.project?.dispose();
        try { fs.rmSync(jobTmpDir, { recursive: true, force: true }); } catch {}
      }
    },
    renderStream(job: RendererStreamJobOptions): RenderStreamHandle {
      const stream = new PassThrough();
      const done = (async (): Promise<RenderResult> => {
        const tStart = performance.now();
        if (closed) throw new Error('Renderer has been closed');
        assertJobStrictFiles(job.strictFiles);
        if (transparent) {
          throw new Error('renderer.renderStream() does not support transparent renderers (alpha output renders to a .mov or .webm file).');
        }
        if (typeof job.duration !== 'number' || !Number.isFinite(job.duration) || job.duration <= 0) {
          throw new Error(`Invalid duration (${job.duration}): duration must be a positive number of seconds.`);
        }
        const segmentSeconds = resolveSegmentSeconds(job.segmentSeconds, job.duration, rc.requestedWorkers, true);
        if (!canStreamFmp4(rc.encoder, rc.gpuCaps)) {
          throw new Error('renderer.renderStream() requires the native D3D11 Direct NVENC engine.' + streamBackendHint());
        }
        const jobUrl = job.entry ? resolveEntryUrl(job.entry, job.query ?? options.query) : activeUrl;
        if (!jobUrl) throw new Error('Missing required option: entry (specify in createRenderer() or renderer.renderStream()).');
        if (options.atlas && !jobUrl.startsWith('file:')) {
          throw new Error('--atlas needs a local file entry: the atlas page must be able to script every copy of the page.');
        }
        activeUrl = jobUrl;
        const composition = await prepareComposition(jobUrl, job.seek ?? options.seek, options.fps, job.variables ?? options.variables, { ffmpegPath: options.ffmpegPath, strictFiles: job.strictFiles ?? options.strictFiles });
        const seekWire = jobWire(job, composition);
        const jobTmpDir = path.join(tmpDir, `stream-${++jobCounter}`);
        fs.mkdirSync(jobTmpDir, { recursive: true });
        try {
          const { totalFrames, segments } = buildSegments({
            duration: job.duration, fps: options.fps, segmentSeconds,
            blurMode: rc.blurMode, subframes: rc.subframes, shutter: rc.shutter,
            width: options.width, height: options.height, encoder: rc.encoder,
            preset: rc.preset, qp: rc.qp, crf: rc.crf, ffmpegBin: '', tmpDir: jobTmpDir, useMemoryMux: true
          });
          const jobTag = crypto.randomBytes(6).toString('hex');
          const emitter = createFmp4LiveEmitter({
            width: options.width, height: options.height, fps: options.fps,
            onParts: (parts) => {
          if (stream.destroyed) return;
          stream.cork();
          for (const p of parts) stream.write(p);
          stream.uncork();
        },
            releaseShm: (names) => pool.releaseShm(names)
          });
          let res;
          try {
            res = await pool.runJob({
              url: jobUrl, seekMode: seekWire, loadTimeout: job.loadTimeout ?? options.loadTimeout, segments,
              directStream: { mode: 'fmp4-shm', shmPrefix: `Local\\seek2mp4-shm-${process.pid}-${jobTag}`, chunkFrames: job.chunkFrames ?? 15 },
              onLiveChunk: (chunk) => emitter.pushChunk(chunk),
              onSegmentDone: (rec) => emitter.pushSegment(rec),
              onProgress: job.onProgress, signal: job.signal, shutdownWhenIdle: false
            });
          } finally {
            emitter.dispose();
          }
          stream.end();
          pool.releaseShm();
          const usedWorkers = Math.min(Math.max(1, res.workersUsed ?? pool.workerCount), segments.length);
          const warnings = buildRenderWarnings({
            vtObservers: res.vtObservers,
            vtAudio: res.vtAudio,
            loadWarnings: res.loadWarnings,
            audioWarnings: composition.warnings,
            workers: usedWorkers
          });
          for (const w of warnings) process.stderr.write(w + '\n');
          return {
            frames: totalFrames,
            wallMs: Math.round(performance.now() - tStart),
            outputBytes: emitter.totalBytes,
            encoder: rc.encoder,
            blurMode: rc.blurMode,
            muxer: 'fmp4-stream',
            muxMs: emitter.muxMs,
            nvencEngines: rc.detectedNvencEngines,
            segments: segments.length,
            workers: usedWorkers,
            gpuRenderer: res.stats.find((s) => s?.gpuRenderer)?.gpuRenderer ?? pool.gpuRenderer,
            segmentStats: res.stats,
            poolStats: computePoolTelemetry(res.stats, usedWorkers),
            ...(warnings.length > 0 ? { warnings } : {})
          };
        } catch (err) {
          pool.releaseShm();
          if (!stream.destroyed) stream.destroy(err instanceof Error ? err : new Error(String(err)));
          throw err;
        } finally {
          composition.project?.dispose();
          try { fs.rmSync(jobTmpDir, { recursive: true, force: true }); } catch {}
        }
      })();
      return { stream, done };
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      audioCache.clear();
      await pool.close();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  };
  return renderer;
}

export { DITHER_SEED, shutterTimes, resolveFfmpeg } from './env.js';
export { DEFAULT_NVENC_QP, DEFAULT_QP, defaultQpFor } from './qp.js';
export {
  writeFaststartMp4,
  annexBToAvccSegment,
  computeFaststartReserve,
  patchFaststartHeader,
  buildFmp4InitSegment,
  buildFmp4MediaSegment,
  resolveMp4Timescale,
  type AvccSegment,
  type AvccSegmentMeta,
  type FaststartMp4Options,
  type Fmp4InitOptions,
  type Fmp4MediaSegmentOptions
} from './mp4-muxer.js';
export type { SegmentStats } from './pool.js';
function buildRenderWarnings(params: {
  vtObservers?: { io: number; ro: number };
  vtAudio?: { ac: number; analyser: number };
  loadWarnings?: string[];
  audioWarnings?: string[];
  workers: number;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (text: string) => {
    const w = text && printable(text);
    if (w && !seen.has(w)) {
      seen.add(w);
      out.push(w);
    }
  };
  if (params.audioWarnings) {
    for (const w of params.audioWarnings) add(w);
  }
  if (params.loadWarnings) {
    for (const w of params.loadWarnings) add(w);
  }
  if (params.vtObservers && params.workers > 1) {
    const names: string[] = [];
    if (params.vtObservers.io > 0) names.push('IntersectionObserver');
    if (params.vtObservers.ro > 0) names.push('ResizeObserver');
    if (names.length > 0) {
      add(
        `seek2mp4: warning — virtual-time page registered ${names.join('/')} with workers=${params.workers}; `
        + 'transient observer callbacks during multi-worker fast-forward may be skipped. Use --workers 1 if output diverges.'
      );
    }
  }
  if (params.vtAudio) {
    if (params.vtAudio.analyser > 0) {
      add(
        'seek2mp4: warning — virtual-time page used Web Audio API (AudioContext/AnalyserNode); '
        + 'real-time audio hardware clock is not synchronized with virtual-time capture and analyser output will be non-deterministic.'
      );
    } else if (params.vtAudio.ac > 0) {
      add(
        'seek2mp4: warning — virtual-time page created an AudioContext; '
        + 'Web Audio synthesis/DSP runs on the real-time hardware clock (only AudioContext.currentTime is virtualized for playback sync).'
      );
    }
  }
  return out;
}

export {
  computePoolTelemetry,
  formatPoolTelemetryLines,
  type PoolTelemetry,
  type SlowFrameEntry,
  type WorkerGanttRow,
  type WorkerGanttSegment
} from './stats.js';
export { startDaemon, stopDaemon, getDaemonStatus, renderViaDaemon, type DaemonStatus } from './daemon.js';

export { extractMp4AudioTrack, type ExtractedAudioTrack } from './mp4-muxer.js';
