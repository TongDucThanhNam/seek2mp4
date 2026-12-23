import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireCacheSet, type CacheLease, HTTP_CACHE_MAX_BYTES, linkProfileCaches, resolveCacheRoot } from './cache.js';
import { electronDir, electronLaunchArgs, electronSpawnEnv, killProcessTree, resolveBackend, spawnGroupOptions, virtualTimeSteps, waitProcessGroupsExit, type Backend } from './env.js';
import { defaultQpFor } from './qp.js';
import type { AvccSegment } from './mp4-muxer.js';

const EVENT_PREFIX = '__SEEK2MP4_EVENT__ ';

export interface SegmentJob {
  index: number;
  startFrame: number;
  frames: number;
  times: number[];
  outputPath: string;
  rawH264Path?: string;
  ffmpegArgs: string[];
}

/** Per-segment timings and counters reported by the worker that rendered the segment. */
export interface SegmentStats {
  segIndex: number;
  /** Index of the worker slot that rendered this segment. */
  worker: number;
  frames: number;
  subframes: number;
  /** Capture rewinds (a subframe re-requested after a stale or out-of-order paint). */
  rewinds: number;
  captureGaps: number;
  staleCaptures: number;
  /** Paints whose embedded frame marker disagreed with the expected subframe (then re-checked). */
  markerDisagreements: number;
  /** Times the worker resized its window to restart a page compositor that stopped producing frames. */
  compositorKicks: number;
  /**
   * Linux x64 CPU backend: every frame of the segment was read straight from Chromium's shared memory.
   * False when the worker used Electron's 'paint' events instead (same bytes, more CPU).
   */
  sharedMemory: boolean;
  /** Capture loop time, from the first seek to the last subframe accumulated. */
  runMs: number;
  /** Mean time the page's window.seek(t) call took per subframe. */
  seekAvgMs: number;
  /** CPU time spent issuing the accumulation draws (not GPU execution time). */
  accumMs: number;
  /**
   * Readback/encode latency summed over frames. Overlaps with capture, so not part of runMs.
   */
  readMs: number;
  /** Per-segment setup and teardown outside the capture loop (reset, warmup, finish). */
  overheadMs: number;
  /** Time from the last frame to encoder finishing the segment file. */
  drainMs: number;
  totalMs: number;
  /** Segment dispatch timestamp relative to job start (ms). */
  startMs: number;
  /** Capture completion timestamp relative to job start (ms). */
  captureEndMs: number;
  /** Full segment completion timestamp including encoder drain relative to job start (ms). */
  endMs: number;
  /** Worker idle gap before starting this segment (ms; 0 for the worker's first segment). */
  idleBeforeMs: number;
  /** Per-frame capture durations in milliseconds (0-based frame index within this segment). */
  frameMs: number[];
  /** Static hold frames reused without repainting (holdFrames, when window.seek returned false). */
  reusedFrames?: number;
  /**
   * Still-frame check: CRC-32 shared by every frame of the segment, or crc null when frames differ;
   * null when unknown (direct NVENC: frames never reach JavaScript).
   */
  still?: { frames: number; crc: number | null } | null;
  /** The page's seek driver in the worker that rendered this segment (window.seek, virtual-time, ...). */
  seekDriver?: string;
  gpuRenderer: string;
  rawH264?: boolean;
  inMemoryAvcc?: boolean;
}

export interface PersistentPoolOptions {
  electronBin: string;
  url: string;
  width: number;
  height: number;
  fps: number;
  subframes: number;
  seekMode?: string;
  loadTimeout?: number;
  atlas?: boolean;
  compositeTransforms?: boolean;
  backend?: Backend;
  transparent?: boolean;
  holdFrames?: boolean;
  blurMode?: 'subframe' | 'optical-flow';
  shutter?: number;
  encoder?: string;
  preset?: 'fast' | 'balanced' | 'quality';
  qp?: number;
  ditherSeed: number;
  chromiumArgs: string[];
  /** Extra environment for the Electron processes (NVIDIA WebGL on the Linux CPU backend). */
  childEnv?: Record<string, string>;
  workers: number;
  tmpDir: string;
  waitReady?: boolean;
  /** Expected base GPU renderer from cached setup state; worker emits GPU_MISMATCH if actual GPU differs. */
  expectedGpuRenderer?: string;
  /** Expected Direct NVENC availability from cached setup state; worker emits GPU_MISMATCH if unavailable. */
  expectedDirectNvenc?: boolean;
}

export interface DirectChunkRecord {
  segIndex: number;
  chunkIdx: number;
  shmName: string;
  /** Core v4.2: byte offset of this chunk inside the single per-segment SHM; undefined = legacy per-chunk SHM. */
  shmOffset?: number;
  mdatBytes: number;
  sps: Buffer;
  pps: Buffer;
  sampleSizes: Uint32Array;
  syncSamples: Uint32Array;
}

export interface DirectSegmentRecord {
  segIndex: number;
  outMode: 1 | 2 | 3;
  sps: Buffer;
  pps: Buffer;
  sampleSizes: Uint32Array;
  syncSamples: Uint32Array;
  mdatBytes: number;
  directPath?: string;
  directEndOffset?: number;
  shmName?: string;
  chunkCount?: number;
}

export type DirectStreamConfig =
  | {
      mode: 'direct-file';
      outputPath: string;
      reserveBytes: number;
      shmPrefix: string;
      spillDir: string;
      maxShmBytes: number;
      estBytesPerFrame: number;
    }
  | {
      mode: 'fmp4-shm';
      shmPrefix: string;
      chunkFrames?: number;
    };

export interface PoolJobOptions {
  url: string;
  seekMode?: string;
  loadTimeout?: number;
  segments: SegmentJob[];
  directStream?: DirectStreamConfig;
  onSegmentDone?: (seg: DirectSegmentRecord) => void;
  /** Takes each segment that arrives in memory, in completion order, instead of collecting them in avccSegments. */
  onAvccSegment?: (index: number, seg: AvccSegment) => void;
  onLiveChunk?: (chunk: DirectChunkRecord) => void;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
  shutdownWhenIdle?: boolean;
}

export interface PoolJobResult {
  stats: SegmentStats[];
  avccSegments: Array<AvccSegment | undefined>;
  directSegments: Array<DirectSegmentRecord | undefined>;
  headLastSegIndex: number;
  headEndOffset: number;
  vtObservers?: { io: number; ro: number };
  vtAudio?: { ac: number; analyser: number };
  loadWarnings?: string[];
}

export interface PersistentPool {
  readonly workerCount: number;
  readonly gpuRenderer: string;
  runJob(job: PoolJobOptions): Promise<PoolJobResult>;
  releaseShm(names?: string[]): void;
  close(): Promise<void>;
  /** Non-blocking shutdown: tells workers to clean up their own temp dirs & cache locks after app.exit, then unrefs all handles. */
  detachClose(tmpDir?: string): Promise<void>;
}

export interface PoolOptions extends PersistentPoolOptions {
  segments: SegmentJob[];
  directStream?: DirectStreamConfig;
  deferShutdown?: boolean;
  onSegmentDone?: (seg: DirectSegmentRecord) => void;
  /** Takes each segment that arrives in memory, in completion order, instead of collecting them in avccSegments. */
  onAvccSegment?: (index: number, seg: AvccSegment) => void;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
}

export interface PoolResult extends PoolJobResult {
  releaseShm(names?: string[]): void;
  finishShutdown(): Promise<void>;
  detachShutdown(tmpDir?: string): Promise<void>;
  shutdown: Promise<void>;
}

interface WorkerSlot {
  id: number;
  proc: ChildProcess;
  sock: net.Socket | null;
  ready: boolean;
  busy: boolean;
  coopSupported: boolean;
  shuttingDown: boolean;
  exited: boolean;
  stderr: string;
  gpuRenderer: string;
  loadedUrl: string;
  loadedSeekMode: string;
  loadedMtimeMs: number;
  seekDriver: string;
  vtStepped: boolean;
  vtLastFrame: number;
  vtStepFps: number;
  navGenSent: number;
  navGenDone: number;
  ffmpegPids: Set<number>;
  pendingSegs: Set<number>;
}

export interface StealCandidate {
  segIndex: number;
  chunkId: number;
  workerId: number;
  startFrame: number;
  endFrame: number;
  doneFrames: number;
  elapsedMs: number;
  /** Optional recent per-frame capture duration (ms/f) from the latest progress interval. */
  recentMsPerFrame?: number;
  splittable: boolean;
}

export interface StealPlan {
  segIndex: number;
  chunkId: number;
  victimWorkerId: number;
  targetEndFrame: number;
  helperFrames: number;
  estRemainingMs: number;
}

export interface StealPolicy {
  minRemainingFrames?: number;
  minHelperFrames?: number;
  minRemainingMs?: number;
  minHelperMs?: number;
  inFlightMargin?: number;
}

/**
 * Pure cooperative work-stealing target selector.
 * Picks the active splittable chunk with the largest estimated remaining capture time
 * when enough frames and time remain to amortize helper warm-up, without changing segment GOP boundaries.
 */
export function selectCoopStealTarget(
  candidates: readonly StealCandidate[],
  policy: StealPolicy = {}
): StealPlan | null {
  const minRemainingFrames = policy.minRemainingFrames ?? 8;
  const minHelperFrames = policy.minHelperFrames ?? 4;
  const minRemainingMs = policy.minRemainingMs ?? 800;
  const minHelperMs = policy.minHelperMs ?? 350;
  const inFlightMargin = policy.inFlightMargin ?? 3;

  let best: StealPlan | null = null;
  for (const c of candidates) {
    if (!c.splittable) continue;
    const totalFrames = c.endFrame - c.startFrame;
    const doneFrames = Math.max(0, Math.min(totalFrames, c.doneFrames));
    const remFrames = totalFrames - doneFrames;
    if (remFrames < minRemainingFrames) continue;

    let msPerFrame = 0;
    if (typeof c.recentMsPerFrame === 'number' && Number.isFinite(c.recentMsPerFrame) && c.recentMsPerFrame > 0 && doneFrames >= 4) {
      msPerFrame = c.recentMsPerFrame;
    } else if (doneFrames >= 4 && c.elapsedMs > 0) {
      msPerFrame = c.elapsedMs / doneFrames;
    } else if (doneFrames >= 1 && c.elapsedMs >= minRemainingMs) {
      msPerFrame = c.elapsedMs / doneFrames;
    } else if (doneFrames === 0 && c.elapsedMs >= minRemainingMs) {
      msPerFrame = c.elapsedMs;
    } else {
      continue;
    }

    const estRemainingMs = remFrames * msPerFrame;
    if (estRemainingMs < minRemainingMs) continue;

    const safeVictimEnd = c.startFrame + doneFrames + inFlightMargin;
    const halfVictimEnd = c.startFrame + doneFrames + Math.ceil(remFrames / 2);
    const targetEndFrame = Math.max(safeVictimEnd, halfVictimEnd);
    const helperFrames = c.endFrame - targetEndFrame;
    if (helperFrames < minHelperFrames) continue;
    if (helperFrames * msPerFrame < minHelperMs) continue;

    if (
      !best
      || estRemainingMs > best.estRemainingMs
      || (estRemainingMs === best.estRemainingMs && (c.segIndex < best.segIndex || (c.segIndex === best.segIndex && c.chunkId < best.chunkId)))
    ) {
      best = {
        segIndex: c.segIndex,
        chunkId: c.chunkId,
        victimWorkerId: c.workerId,
        targetEndFrame,
        helperFrames,
        estRemainingMs
      };
    }
  }
  return best;
}

interface CoopChunkState {
  chunkId: number;
  segIndex: number;
  workerId: number;
  startFrame: number;
  endFrame: number;
  doneFrames: number;
  startMs: number;
  lastProgFrames: number;
  lastProgMs: number;
  recentMsPerFrame: number;
  shmName: string;
  isOwner: boolean;
  lockedForFeed: boolean;
  truncating: boolean;
  renderDone: boolean;
  nonSplittable?: boolean;
}

interface PendingTruncate {
  reqId: number;
  helperSlot: WorkerSlot;
  victimSlot: WorkerSlot;
  segIndex: number;
  chunkId: number;
  origEndFrame: number;
}

export interface SharedSchedule {
  pendingQueue: SegmentJob[];
  headSegSet: Set<number>;
  headFirstSegIndex: number;
  headLastSegIndex: number;
}

/**
 * Shared dynamic FIFO segment queue ordered by segment index.
 * - No worker sits idle while any segment remains unstarted.
 * - Every worker receives strictly increasing segment indices (no backward virtual-time rewinds).
 * - In direct-file mode:
 *   - workerCount === 1: worker 0 writes every segment directly to outputPath (zero SHM copies).
 *   - workerCount > 1: whichever worker claims the first segment writes it directly to outputPath
 *     at reserveBytes (closeDirect = true); all later segments use the normal SHM/spill path and
 *     are appended in order after headEndOffset in finalizeDirectMp4().
 */
export interface PendingOrderOptions {
  vtSchedEnabled: boolean;
  isVirtualTime: boolean;
  isStreaming: boolean;
}

/**
 * Orders unstarted segments for dispatch without changing GOP boundaries or output bytes.
 * On single-wave virtual-time jobs (segments.length <= workerCount, non-streaming), dispatches
 * highest-index (longest fast-forward) segments first so the earliest-ready worker overlaps its
 * fast-forward with slower workers' boot/reload, while multi-wave jobs stay strictly ascending
 * so no worker ever rewinds virtual time.
 */
export function orderPendingSegments(
  segments: readonly SegmentJob[],
  workerCount: number,
  opts: PendingOrderOptions
): SegmentJob[] {
  const copy = [...segments];
  if (
    opts.vtSchedEnabled
    && opts.isVirtualTime
    && !opts.isStreaming
    && copy.length >= 2
    && copy.length <= workerCount
  ) {
    return copy.sort((a, b) => b.index - a.index);
  }
  return copy.sort((a, b) => a.index - b.index);
}

export interface VtSlotStateInput {
  id: number;
  samePage: boolean;
  isVt: boolean;
  vtLastFrame: number;
  vtStepFps: number;
}

export interface VtSegmentInput {
  index: number;
  startStep: number;
}

export interface VtSlotPlan {
  assignedSegBySlot: Map<number, number>;
  reloadSlotIds: Set<number>;
  unassignedSegIndices: number[];
}

/**
 * Plans warm virtual-time worker reuse without changing GOP boundaries or output bytes.
 * Matches workers already positioned at segment k's last frame (startStep - 1) directly to
 * segment k+1 (zero reload, zero fast-forward), while preserving multi-wave balance via
 * unassignedEarlier <= otherSlots * ceil(N / W) so no earlier segment is starved.
 */
export function planVtSlotAssignments(
  slots: readonly VtSlotStateInput[],
  segments: readonly VtSegmentInput[],
  stepFps: number
): VtSlotPlan {
  const assignedSegBySlot = new Map<number, number>();
  const reloadSlotIds = new Set<number>();
  const N = segments.length;
  const W = slots.length;
  if (N === 0 || W === 0) {
    return { assignedSegBySlot, reloadSlotIds, unassignedSegIndices: segments.map((s) => s.index) };
  }

  const ordered = [...segments].sort((a, b) => a.index - b.index);
  const maxPerWorker = Math.ceil(N / W);
  const assignedSegs = new Set<number>();
  const usedSlots = new Set<number>();

  // Pass 1: exact 0-FF continuation (slot.vtLastFrame === seg.startStep - 1), highest index first.
  for (let pos = ordered.length - 1; pos >= 1; pos--) {
    const seg = ordered[pos];
    const cand = slots.find((s) =>
      !usedSlots.has(s.id)
      && s.samePage
      && s.isVt
      && s.vtStepFps === stepFps
      && s.vtLastFrame >= 0
      && s.vtLastFrame === seg.startStep - 1
    );
    if (!cand) continue;
    let unassignedEarlier = 0;
    for (let j = 0; j < pos; j++) {
      if (!assignedSegs.has(ordered[j].index)) unassignedEarlier++;
    }
    const otherSlots = W - usedSlots.size - 1;
    if (unassignedEarlier <= otherSlots * maxPerWorker) {
      assignedSegBySlot.set(cand.id, seg.index);
      assignedSegs.add(seg.index);
      usedSlots.add(cand.id);
    }
  }

  // Pass 2: every remaining stepped/off-page slot reloads; clean slots stay ready at frame -1.
  for (const s of slots) {
    if (usedSlots.has(s.id)) continue;
    if (!s.samePage || (s.isVt && s.vtLastFrame >= 0)) {
      reloadSlotIds.add(s.id);
    }
  }

  const remaining = ordered.filter((seg) => !assignedSegs.has(seg.index));
  const remainingWorkers = W - usedSlots.size;
  const unassignedSegIndices = (remaining.length >= 2 && remaining.length <= remainingWorkers)
    ? remaining.map((s) => s.index).reverse()
    : remaining.map((s) => s.index);

  return { assignedSegBySlot, reloadSlotIds, unassignedSegIndices };
}

function getUrlMtimeMs(url: string): number {
  if (!url || !url.startsWith('file:')) return 0;
  try {
    return fs.statSync(fileURLToPath(url)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Picks the next virtual-time segment for a worker on multi-wave jobs (round 46).
 * Workers keep contiguous blocks so fast-forward is paid once per block instead of once per
 * segment: a worker that just finished segment k continues with k+1 when it is still pending
 * (zero fast-forward). Otherwise it takes the largest run of pending segments it can reach;
 * when another worker is about to continue into that run, the run is split and the worker
 * takes its second half (classic range splitting). Never changes GOP boundaries or bytes.
 */
export function pickVtSegmentIndex(
  pendingAscending: readonly number[],
  opts: { continuation: number | null; minIndex: number; inProgress: ReadonlySet<number> }
): number | undefined {
  if (opts.continuation !== null && pendingAscending.includes(opts.continuation)) return opts.continuation;
  const reachable = pendingAscending.filter((i) => i >= opts.minIndex);
  if (reachable.length === 0) return undefined;
  let bestStart = reachable[0];
  let bestLen = 0;
  let runStart = reachable[0];
  let runLen = 0;
  for (let i = 0; i < reachable.length; i++) {
    if (i > 0 && reachable[i] === reachable[i - 1] + 1) {
      runLen++;
    } else {
      runStart = reachable[i];
      runLen = 1;
    }
    const nextContinues = i + 1 < reachable.length && reachable[i + 1] === reachable[i] + 1;
    if (!nextContinues && runLen > bestLen) {
      bestLen = runLen;
      bestStart = runStart;
    }
  }
  if (!opts.inProgress.has(bestStart - 1)) return bestStart;
  return bestStart + Math.floor(bestLen / 2);
}

export function createSharedSchedule(
  segments: SegmentJob[],
  workerCount: number,
  directFile: boolean
): SharedSchedule {
  const pendingQueue = [...segments].sort((a, b) => a.index - b.index);
  const headSegSet = new Set<number>();
  let headFirstSegIndex = -1;
  let headLastSegIndex = -1;
  if (directFile && pendingQueue.length > 0) {
    headFirstSegIndex = pendingQueue[0].index;
    if (workerCount <= 1) {
      for (const seg of pendingQueue) {
        headSegSet.add(seg.index);
        headLastSegIndex = seg.index;
      }
    } else {
      headSegSet.add(headFirstSegIndex);
      headLastSegIndex = headFirstSegIndex;
    }
  }
  return { pendingQueue, headSegSet, headFirstSegIndex, headLastSegIndex };
}

export function shouldUseSharedHost(opts: {
  workerCount: number;
  subframes: number;
  hasNativeAddon: boolean;
  backend?: string;
  multiProcessEnv?: string;
}): boolean {
  if (opts.workerCount <= 1) return false;
  if (String(opts.backend || '').toLowerCase() === 'webgl') return false;
  if (!opts.hasNativeAddon) return false;
  const mp = String(opts.multiProcessEnv ?? '');
  if (mp === '1') return false;
  if (mp === '0') return true;
  // Multi-process by default for workerCount >= 2: shared-host serializes all workers on one
  // CrGpuMain thread, slowing heavy canvas pages by ~40% warm (motion-reel w=2: 10.08 -> 6.10 s,
  // w=4: 9.85 -> 5.70 s) while video/DOM warm times are within 0.0-0.4%.
  return false;
}

function readUint32ArrayLE(buf: Buffer): Uint32Array {
  const count = Math.floor(buf.length / 4);
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i++) out[i] = buf.readUInt32LE(i * 4);
  return out;
}

export class StillOutputError extends Error {
  code = 'STATIC_OUTPUT';
}

/**
 * A virtual-time render whose frames are all one image is a failure, not a video: a "player" page
 * whose rAF loop only moves time while playing, or a page that waits for input, renders its first
 * frame for the whole duration. Returns the error to fail with, or null. Virtual time is
 * judged (an explicit window.seek that draws a still card is the page's choice), and HyperFrames
 * compositions whose first frame is empty: there a still video is a scene that never started.
 * --allow-static
 * accepts the still output, and segments with an unknown state skip the check. With a direct encoder
 * (Direct NVENC, Media Foundation) the native engine hashes the frames on the GPU.
 */
export function stillVirtualTimeError(stats: Array<SegmentStats | undefined>, seekMode: string): StillOutputError | null {
  const sep = seekMode.indexOf(':');
  if (sep >= 0) {
    try { if (JSON.parse(seekMode.slice(sep + 1))?.allowStatic) return null; } catch { /* not JSON: no options */ }
  }
  let frames = 0;
  let crc: number | null = null;
  // The adapter found nothing drawn on the first frame. One still picture is a video HyperFrames makes too.
  const hyperframes = stats[0]?.seekDriver === 'hyperframes (empty)';
  for (const st of stats) {
    if (!st || !(hyperframes ? st.seekDriver === 'hyperframes (empty)' : String(st.seekDriver || '').startsWith('virtual-time'))) return null;
    if (!st.still || st.still.crc === null) return null;
    if (crc !== null && st.still.crc !== crc) return null;
    crc = st.still.crc;
    frames += st.still.frames;
  }
  if (frames < 2) return null;
  if (hyperframes) {
    return new StillOutputError(
      `the HyperFrames composition drew nothing: all ${frames} frames are the same empty picture. `
      + 'Check that every timeline is registered in window.__timelines and that data-start / data-duration cover the rendered time, '
      + 'or pass --allow-static if an empty video is intended.'
    );
  }
  return new StillOutputError(
    `virtual time advanced but the page did not change: all ${frames} frames are identical. `
    + 'The page may be a player that waits for play() or for input: pass --click <selector> for its play control, '
    + 'or expose window.seek(t) (or window.__fx with seek), '
    + 'or pass --allow-static if a still video is intended.'
  );
}

interface ActiveJobState {
  segments: SegmentJob[];
  loadTimeout?: number;
  activeWorkers: number;
  totalFrames: number;
  pendingQueue: SegmentJob[];
  slotAssignedSeg: Map<number, SegmentJob>;
  isVirtualTime: boolean | null;
  queueOrdered: boolean;
  pendingNavPromise: Promise<void> | null;
  directStream?: DirectStreamConfig;
  headSegSet: Set<number>;
  headFirstSegIndex: number;
  headLastSegIndex: number;
  headEndOffset: number;
  tailShmEstBytes: number;
  jobStartMs: number;
  segTiming: Map<number, { startMs: number; captureEndMs: number; endMs: number; idleBeforeMs: number }>;
  workerLastCapEndMs: Map<number, number>;
  workerActiveSeg: Map<number, number>;
  segDirectTarget: Map<number, string>;
  segFrameProgress: number[];
  coopAllowed: boolean;
  coopSeq: number;
  coopPrefix: string;
  coopSegments: Map<number, CoopChunkState[]>;
  coopOwnerSlot: Map<number, WorkerSlot>;
  coopOwnerWaitingAt: Map<number, number>;
  coopShmOwner: Map<string, WorkerSlot>;
  pendingTruncates: Map<number, PendingTruncate>;
  coopProbeInFlight: { probeId: number; pending: number } | null;
  coopReprobeTimer: ReturnType<typeof setTimeout> | null;
  results: SegmentStats[];
  avccSegments: Array<AvccSegment | undefined>;
  directSegments: Array<DirectSegmentRecord | undefined>;
  vtObservers: { io: number; ro: number };
  vtAudio: { ac: number; analyser: number };
  loadWarnings: Set<string>;
  completedSegs: number;
  shutdownWhenIdle: boolean;
  onSegmentDone?: (seg: DirectSegmentRecord) => void;
  onAvccSegment?: (index: number, seg: AvccSegment) => void;
  onLiveChunk?: (chunk: DirectChunkRecord) => void;
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  resolve: (res: PoolJobResult) => void;
  reject: (err: Error) => void;
  settled: boolean;
  cleanupAbort: () => void;
}

export async function createPersistentPool(opts: PersistentPoolOptions): Promise<PersistentPool> {
  const { tmpDir } = opts;
  const workerCount = Math.max(1, opts.workers);
  const ipcToken = crypto.randomBytes(16).toString('hex');
  const workerScript = path.join(electronDir(), 'worker.cjs');
  const backend = opts.backend ?? resolveBackend();
  const launchArgs = [...electronLaunchArgs(backend), workerScript];
  const addonPath = path.resolve(electronDir(), '..', 'native', 'seek2mp4_gpu.node');
  const useSharedHost = shouldUseSharedHost({
    workerCount,
    subframes: opts.subframes,
    hasNativeAddon: fs.existsSync(addonPath),
    backend: process.env.SEEK2MP4_BACKEND,
    multiProcessEnv: process.env.SEEK2MP4_MULTI_PROCESS
  });

  const cacheRoot = resolveCacheRoot();
  const prepareProfile = (userDataDir: string, slotIds: number[]) => {
    fs.mkdirSync(userDataDir, { recursive: true });
    let lease: CacheLease | null = cacheRoot ? acquireCacheSet(cacheRoot) : null;
    if (lease && !linkProfileCaches(userDataDir, lease.dir, slotIds)) {
      lease.release();
      lease = null;
    }
    return {
      lease,
      persistentCache: Boolean(lease),
      chromiumArgs: lease
        ? [...opts.chromiumArgs, `--disk-cache-size=${HTTP_CACHE_MAX_BYTES}`]
        : opts.chromiumArgs
    };
  };
  let detachedCleanupActive = false;
  const releaseCacheOnExit = (proc: ChildProcess, lease: CacheLease | null) => {
    if (!lease) return;
    if (typeof proc.pid === 'number' && proc.pid > 0) {
      lease.transferToPid(proc.pid);
    }
    proc.once('close', () => {
      if (!detachedCleanupActive) lease.release();
    });
    proc.on('error', () => {
      if (proc.pid === undefined) lease.release();
    });
  };

  const vtSchedEnabled = process.env.SEEK2MP4_VT_SCHED !== '0';
  const vtContigEnabled = vtSchedEnabled && process.env.SEEK2MP4_VT_CONTIG !== '0';
  const vtSteps = virtualTimeSteps(opts.subframes ?? 1, opts.shutter ?? 0.5);
  const poolStepFps = (Number(opts.fps) || 60) * vtSteps;
  const segStartStep = (seg: SegmentJob): number => (
    seg.times.length > 0 ? Math.round(seg.times[0] * poolStepFps) : seg.startFrame
  );
  const slots: WorkerSlot[] = [];
  const procs = new Set<ChildProcess>();
  let closed = false;
  let poolFatal: Error | null = null;
  let currentUrl = opts.url || '';
  let currentSeekMode = opts.seekMode || 'auto';
  let activeJob: ActiveJobState | null = null;
  let poolNavGen = 0;
  let navWaiters: Map<number, { navGen: number; resolve: () => void }> | null = null;
  let readyWaiters: Array<() => void> = [];
  let detectedGpuRenderer = '';

  // 1. JSON control IPC server
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const ipcPort = typeof addr === 'object' && addr ? addr.port : 0;

  // 2. Zero-disk binary AVCC segment receiver over localhost loopback
  const binServer = net.createServer((sock) => {
    sock.setNoDelay(true);
    const chunks: Buffer[] = [];
    let received = 0;
    let parsedHdr: {
      segIndex: number;
      spsLen: number;
      ppsLen: number;
      sampleSizesLen: number;
      syncSamplesLen: number;
      displayOrderLen: number;
      mdatLen: number;
      expectedTotal: number;
    } | null = null;

    sock.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (!parsedHdr && received >= 60) {
        const hdrAll = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, received);
        const tokenStr = hdrAll.subarray(0, 32).toString('ascii');
        if (tokenStr !== ipcToken) {
          sock.destroy();
          return;
        }
        const segIndex = hdrAll.readUInt32LE(32);
        const spsLen = hdrAll.readUInt32LE(36);
        const ppsLen = hdrAll.readUInt32LE(40);
        const sampleSizesLen = hdrAll.readUInt32LE(44);
        const syncSamplesLen = hdrAll.readUInt32LE(48);
        const displayOrderLen = hdrAll.readUInt32LE(52);
        const mdatLen = hdrAll.readUInt32LE(56);
        parsedHdr = {
          segIndex,
          spsLen,
          ppsLen,
          sampleSizesLen,
          syncSamplesLen,
          displayOrderLen,
          mdatLen,
          expectedTotal: 60 + spsLen + ppsLen + sampleSizesLen + syncSamplesLen + displayOrderLen + mdatLen
        };
      }
      if (parsedHdr && received >= parsedHdr.expectedTotal) {
        const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, received);
        let o = 60;
        const sps = Buffer.from(full.subarray(o, o + parsedHdr.spsLen)); o += parsedHdr.spsLen;
        const pps = Buffer.from(full.subarray(o, o + parsedHdr.ppsLen)); o += parsedHdr.ppsLen;
        const sampleSizes = readUint32ArrayLE(full.subarray(o, o + parsedHdr.sampleSizesLen)); o += parsedHdr.sampleSizesLen;
        const syncSamples = readUint32ArrayLE(full.subarray(o, o + parsedHdr.syncSamplesLen)); o += parsedHdr.syncSamplesLen;
        const displayOrder = parsedHdr.displayOrderLen > 0
          ? readUint32ArrayLE(full.subarray(o, o + parsedHdr.displayOrderLen)) : undefined;
        o += parsedHdr.displayOrderLen;
        const mdat = full.subarray(o, o + parsedHdr.mdatLen);
        if (activeJob && parsedHdr.segIndex >= 0 && parsedHdr.segIndex < activeJob.avccSegments.length) {
          const seg: AvccSegment = { sps, pps, sampleSizes, syncSamples, mdat, ...(displayOrder ? { displayOrder } : {}) };
          if (activeJob.onAvccSegment) {
            try {
              activeJob.onAvccSegment(parsedHdr.segIndex, seg);
            } catch (err) {
              failPool(err instanceof Error ? err : new Error(String(err)));
              return;
            }
          } else {
            activeJob.avccSegments[parsedHdr.segIndex] = seg;
          }
        }
        try { sock.end(Buffer.from([0x4b])); } catch {}
      }
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    binServer.once('error', reject);
    binServer.listen(0, '127.0.0.1', () => {
      binServer.removeListener('error', reject);
      resolve();
    });
  });
  const binAddr = binServer.address();
  const binPort = typeof binAddr === 'object' && binAddr ? binAddr.port : 0;

  const hardCleanup = () => {
    try { server.close(); } catch {}
    try { binServer.close(); } catch {}
    for (const slot of slots) {
      try { slot.sock?.destroy(); } catch {}
      for (const ffPid of slot.ffmpegPids) killProcessTree(ffPid);
      slot.ffmpegPids.clear();
    }
    for (const proc of procs) {
      if (proc.exitCode === null && proc.pid) {
        killProcessTree(proc.pid);
      }
    }
  };
  // POSIX: an exited Electron main can leave children in its process group for a moment.
  const waitTreesGone = () => waitProcessGroupsExit([...procs].map((p) => p.pid || 0));

  const failPool = (err: Error) => {
    if (poolFatal) return;
    poolFatal = err;
    closed = true;
    const job = activeJob;
    activeJob = null;
    if (job && !job.settled) {
      job.settled = true;
      job.cleanupAbort();
      job.reject(err);
    }
    while (readyWaiters.length > 0) {
      const fn = readyWaiters.shift();
      try { fn?.(); } catch {}
    }
    if (navWaiters) {
      const nw = navWaiters;
      navWaiters = null;
      for (const entry of nw.values()) { try { entry.resolve(); } catch {} }
    }
    hardCleanup();
  };

  const checkAllReady = () => {
    if (slots.length === workerCount && slots.every((s) => s.ready && s.sock)) {
      while (readyWaiters.length > 0) {
        const fn = readyWaiters.shift();
        try { fn?.(); } catch {}
      }
    }
  };

  const isSlotNavReady = (s: WorkerSlot): boolean => s.ready && Boolean(s.sock) && s.navGenDone === s.navGenSent;

  const maybeInitJobVtState = (job: ActiveJobState, seekDriver: string) => {
    if (job.queueOrdered) return;
    const isVt = String(seekDriver || '').startsWith('virtual-time');
    job.isVirtualTime = isVt;
    job.queueOrdered = true;
    job.pendingQueue = orderPendingSegments(job.pendingQueue, workerCount, {
      vtSchedEnabled,
      isVirtualTime: isVt,
      isStreaming: job.directStream?.mode === 'fmp4-shm'
    });
  };

  const takeNextJob = (job: ActiveJobState, slot: WorkerSlot): SegmentJob | undefined => {
    const pinned = job.slotAssignedSeg.get(slot.id);
    if (pinned) {
      job.slotAssignedSeg.delete(slot.id);
      return pinned;
    }
    if (
      vtContigEnabled
      && job.isVirtualTime
      && job.segments.length > job.activeWorkers
      && job.directStream?.mode !== 'fmp4-shm'
    ) {
      if (slot.vtLastFrame >= 0 && slot.vtStepFps !== poolStepFps) return undefined;
      let continuation: number | null = null;
      let minIndex = -Infinity;
      if (slot.vtLastFrame >= 0) {
        minIndex = Infinity;
        for (const seg of job.pendingQueue) {
          const st = segStartStep(seg);
          if (st === slot.vtLastFrame + 1) continuation = seg.index;
          if (st > slot.vtLastFrame && seg.index < minIndex) minIndex = seg.index;
        }
      }
      const inProgress = new Set<number>();
      for (const s of slots) {
        if (!s.busy) continue;
        const a = job.workerActiveSeg.get(s.id);
        if (a !== undefined) inProgress.add(a);
      }
      const pendingAscending = job.pendingQueue.map((seg) => seg.index).sort((a, b) => a - b);
      const idx = pickVtSegmentIndex(pendingAscending, { continuation, minIndex, inProgress });
      if (idx === undefined) return undefined;
      const pos = job.pendingQueue.findIndex((seg) => seg.index === idx);
      return pos >= 0 ? job.pendingQueue.splice(pos, 1)[0] : undefined;
    }
    if (!job.isVirtualTime || slot.vtLastFrame < 0) {
      return job.pendingQueue.shift();
    }
    if (slot.vtStepFps !== poolStepFps) return undefined;
    for (let i = 0; i < job.pendingQueue.length; i++) {
      if (slot.vtLastFrame < segStartStep(job.pendingQueue[i])) {
        return job.pendingQueue.splice(i, 1)[0];
      }
    }
    return undefined;
  };

  const isCoopJobActive = (job: ActiveJobState): boolean => {
    if (!job.coopAllowed) return false;
    return slots.every((s) => !s.ready || s.coopSupported);
  };

  const tryFeedOwner = (job: ActiveJobState, segIndex: number) => {
    const waitingAt = job.coopOwnerWaitingAt.get(segIndex);
    if (waitingAt === undefined) return;
    const ownerSlot = job.coopOwnerSlot.get(segIndex);
    const seg = job.segments[segIndex];
    const chunks = job.coopSegments.get(segIndex);
    if (!ownerSlot || !ownerSlot.sock || !seg || !chunks) return;
    if (waitingAt >= seg.frames) {
      job.coopOwnerWaitingAt.delete(segIndex);
      ownerSlot.sock.write(JSON.stringify({ type: 'finish-coop-segment', segIndex }) + '\n');
      return;
    }
    const nextChunk = chunks.find((c) => c.startFrame === waitingAt && !c.isOwner);
    if (!nextChunk) return;
    nextChunk.lockedForFeed = true;
    if (nextChunk.truncating) return;
    job.coopOwnerWaitingAt.delete(segIndex);
    ownerSlot.sock.write(JSON.stringify({
      type: 'feed-coop-chunk',
      segIndex,
      shmName: nextChunk.shmName,
      frameCount: nextChunk.endFrame - nextChunk.startFrame
    }) + '\n');
  };

  const tryStealForSlot = (slot: WorkerSlot): boolean => {
    if (!activeJob || activeJob.settled || activeJob.pendingQueue.length > 0) return false;
    if (!slot.ready || !slot.sock || slot.busy || slot.shuttingDown || !slot.coopSupported) return false;
    if (!isCoopJobActive(activeJob)) return false;
    const now = performance.now();
    const candidates: StealCandidate[] = [];
    for (const chunks of activeJob.coopSegments.values()) {
      for (const c of chunks) {
        candidates.push({
          segIndex: c.segIndex,
          chunkId: c.chunkId,
          workerId: c.workerId,
          startFrame: c.startFrame,
          endFrame: c.endFrame,
          doneFrames: c.doneFrames,
          elapsedMs: Math.max(0, now - c.startMs),
          recentMsPerFrame: c.doneFrames >= 4
            ? Math.max(c.recentMsPerFrame, now - c.lastProgMs)
            : c.recentMsPerFrame,
          splittable: !c.renderDone && !c.lockedForFeed && !c.truncating && !c.nonSplittable
        });
      }
    }
    const plan = selectCoopStealTarget(candidates);
    if (!plan) return false;
    const victimSlot = slots[plan.victimWorkerId];
    const chunks = activeJob.coopSegments.get(plan.segIndex);
    const victimChunk = chunks?.find((c) => c.chunkId === plan.chunkId);
    if (!victimSlot || !victimSlot.sock || !victimChunk || victimChunk.truncating) return false;

    slot.busy = true;
    victimChunk.truncating = true;
    const reqId = ++activeJob.coopSeq;
    activeJob.pendingTruncates.set(reqId, {
      reqId,
      helperSlot: slot,
      victimSlot,
      segIndex: plan.segIndex,
      chunkId: plan.chunkId,
      origEndFrame: victimChunk.endFrame
    });
    victimSlot.sock.write(JSON.stringify({
      type: 'truncate',
      reqId,
      segIndex: plan.segIndex,
      chunkId: plan.chunkId,
      targetEndFrame: plan.targetEndFrame
    }) + '\n');
    return true;
  };

  const clearCoopReprobeTimer = (job: ActiveJobState | null) => {
    if (job && job.coopReprobeTimer) {
      clearTimeout(job.coopReprobeTimer);
      job.coopReprobeTimer = null;
    }
  };

  const scheduleCoopReprobe = (job: ActiveJobState) => {
    if (job.coopReprobeTimer || job.settled || closed || poolFatal) return;
    if (!isCoopJobActive(job) || job.pendingQueue.length > 0) return;
    const hasIdle = slots.some((s) => !s.busy && s.ready && s.sock && !s.shuttingDown && s.coopSupported);
    if (!hasIdle) return;
    let hasSplittable = false;
    for (const chunks of job.coopSegments.values()) {
      if (chunks.some((c) => !c.renderDone && !c.lockedForFeed && !c.truncating && !c.nonSplittable)) { hasSplittable = true; break; }
    }
    if (!hasSplittable) return;
    job.coopReprobeTimer = setTimeout(() => {
      job.coopReprobeTimer = null;
      if (activeJob === job && !job.settled) requestCoopProbe(job);
    }, 250);
  };

  const requestCoopProbe = (job: ActiveJobState): boolean => {
    if (closed || poolFatal || job.settled || job.pendingQueue.length > 0) return false;
    if (!isCoopJobActive(job)) return false;
    if (job.coopProbeInFlight) return true;
    const hasIdle = slots.some((s) => !s.busy && s.ready && s.sock && !s.shuttingDown && s.coopSupported);
    if (!hasIdle) return false;
    const now = performance.now();
    const toProbe: Array<{ slot: WorkerSlot; segIndex: number; chunkId: number }> = [];
    for (const chunks of job.coopSegments.values()) {
      for (const c of chunks) {
        if (c.renderDone || c.lockedForFeed || c.truncating || c.nonSplittable) continue;
        if (now - c.startMs < 400) continue;
        const wSlot = slots[c.workerId];
        if (wSlot && wSlot.sock && !wSlot.exited) {
          toProbe.push({ slot: wSlot, segIndex: c.segIndex, chunkId: c.chunkId });
        }
      }
    }
    if (toProbe.length === 0) {
      scheduleCoopReprobe(job);
      return false;
    }
    clearCoopReprobeTimer(job);
    const probeId = ++job.coopSeq;
    job.coopProbeInFlight = { probeId, pending: toProbe.length };
    for (const item of toProbe) {
      item.slot.sock?.write(JSON.stringify({
        type: 'coop-probe',
        probeId,
        segIndex: item.segIndex,
        chunkId: item.chunkId
      }) + '\n');
    }
    return true;
  };

  const tryDispatchIdleStealers = () => {
    if (closed || poolFatal || !activeJob || activeJob.settled || activeJob.pendingQueue.length > 0) return;
    if (!isCoopJobActive(activeJob)) return;
    for (const s of slots) {
      if (!s.busy && s.ready && s.sock && !s.shuttingDown) {
        tryStealForSlot(s);
      }
    }
    scheduleCoopReprobe(activeJob);
  };

  const dispatchNext = (slot: WorkerSlot) => {
    if (closed || poolFatal || !activeJob || activeJob.settled || !isSlotNavReady(slot) || slot.busy) return;
    maybeInitJobVtState(activeJob, slot.seekDriver);
    const seg = takeNextJob(activeJob, slot);
    if (!seg) {
      if (
        vtContigEnabled
        && activeJob.isVirtualTime
        && activeJob.pendingQueue.length > 0
        && slot.vtLastFrame >= 0
        && currentUrl
      ) {
        // Every pending segment is behind this worker's virtual clock: reload it once so it
        // can take an earlier segment instead of idling until the job ends (round 46).
        const navGen = ++poolNavGen;
        slot.navGenSent = navGen;
        slot.sock!.write(JSON.stringify({
          type: 'navigate', url: currentUrl, seekMode: currentSeekMode, navGen, forceReload: true,
          ...(typeof activeJob.loadTimeout === 'number' ? { loadTimeout: activeJob.loadTimeout } : {})
        }) + '\n');
        return;
      }
      if (isCoopJobActive(activeJob)) {
        requestCoopProbe(activeJob);
        return;
      }
      if (activeJob.shutdownWhenIdle) {
        slot.shuttingDown = true;
        try { slot.sock!.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
      }
      return;
    }
    slot.busy = true;
    if (activeJob.isVirtualTime) slot.vtStepped = true;
    slot.pendingSegs.add(seg.index);
    const now = performance.now();
    const dispatchRel = Number((now - activeJob.jobStartMs).toFixed(2));
    const prevCapEnd = activeJob.workerLastCapEndMs.get(slot.id);
    const idleBeforeMs = prevCapEnd !== undefined ? Number(Math.max(0, dispatchRel - prevCapEnd).toFixed(2)) : 0;
    activeJob.segTiming.set(seg.index, { startMs: dispatchRel, captureEndMs: -1, endMs: -1, idleBeforeMs });
    activeJob.workerActiveSeg.set(slot.id, seg.index);
    activeJob.coopOwnerSlot.set(seg.index, slot);
    activeJob.coopSegments.set(seg.index, [{
      chunkId: 0,
      segIndex: seg.index,
      workerId: slot.id,
      startFrame: 0,
      endFrame: seg.frames,
      doneFrames: 0,
      startMs: now,
      lastProgFrames: 0,
      lastProgMs: now,
      recentMsPerFrame: 0,
      shmName: '',
      isOwner: true,
      lockedForFeed: false,
      truncating: false,
      renderDone: false
    }]);
    let outMode = 0;
    let directTarget = '';
    let directOffset = -1;
    let closeDirect = true;
    const ds = activeJob.directStream;
    if (ds?.mode === 'direct-file') {
      if (activeJob.headSegSet.has(seg.index)) {
        outMode = 1;
        directTarget = ds.outputPath;
        directOffset = seg.index === activeJob.headFirstSegIndex ? ds.reserveBytes : -1;
        closeDirect = seg.index === activeJob.headLastSegIndex;
      } else {
        const segEst = seg.frames * ds.estBytesPerFrame;
        if (activeJob.tailShmEstBytes + segEst <= ds.maxShmBytes) {
          activeJob.tailShmEstBytes += segEst;
          outMode = 2;
          directTarget = `${ds.shmPrefix}-s${seg.index}`;
        } else {
          outMode = 1;
          directTarget = path.join(ds.spillDir, `tail-${seg.index}.avcc`);
          directOffset = 0;
          closeDirect = true;
        }
      }
      activeJob.segDirectTarget.set(seg.index, directTarget);
    } else if (ds?.mode === 'fmp4-shm') {
      const cf = Number(ds.chunkFrames) || 0;
      outMode = cf > 0 ? 3 : 2;
      directTarget = `${ds.shmPrefix}-s${seg.index}`;
      activeJob.segDirectTarget.set(seg.index, directTarget);
    }
    slot.sock!.write(
      JSON.stringify({
        type: 'segment',
        segIndex: seg.index,
        activeWorkers: activeJob.activeWorkers,
        frames: seg.frames,
        times: seg.times,
        ffmpegArgs: seg.ffmpegArgs,
        reportProgress: Boolean(activeJob.onProgress),
        ...(seg.rawH264Path ? { rawH264Path: seg.rawH264Path } : {}),
        ...(outMode > 0 ? { outMode, directTarget, directOffset, closeDirect, ...(outMode === 3 && ds?.mode === 'fmp4-shm' ? { chunkFrames: Number(ds.chunkFrames) || 15 } : {}) } : {})
      }) + '\n'
    );
  };

  const pendingAuthSockets = new Map<number, net.Socket>();
  server.on('connection', (sock) => {
    sock.setNoDelay(true);
    sock.setEncoding('utf8');
    let buf = '';
    const onData = (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      sock.removeListener('data', onData);
      try {
        const msg = JSON.parse(line);
        const workerId = msg?.workerId;
        if (
          msg?.type === 'auth'
          && msg.token === ipcToken
          && Number.isInteger(workerId) && workerId >= 0 && workerId < workerCount
          && !pendingAuthSockets.has(workerId)
        ) {
          const target = slots[workerId];
          if (!target) {
            pendingAuthSockets.set(workerId, sock);
            return;
          }
          if (!target.sock && !target.exited) {
            target.sock = sock;
            checkAllReady();
            dispatchNext(target);
            return;
          }
        }
      } catch {}
      sock.destroy();
    };
    sock.on('data', onData);
    sock.on('error', () => {});
  });

  const emitProgress = (job: ActiveJobState) => {
    if (!job.onProgress) return;
    const done = job.segFrameProgress.reduce((a, b) => a + b, 0);
    job.onProgress(Math.min(done, job.totalFrames), job.totalFrames);
  };

  const attachHostProcess = (proc: ChildProcess, hostedIds: number[]) => {
    procs.add(proc);
    let outBuf = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      let nl = outBuf.indexOf('\n');
      while (nl !== -1) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        nl = outBuf.indexOf('\n');
        if (!line.startsWith(EVENT_PREFIX)) continue;
        let ev: any;
        try { ev = JSON.parse(line.slice(EVENT_PREFIX.length)); } catch { continue; }
        const targetId = (typeof ev.workerId === 'number' && slots[ev.workerId]) ? ev.workerId : hostedIds[0];
        const slot = slots[targetId];
        if (!slot) continue;

        if (ev.type === 'ready') {
          slot.ready = true;
          slot.coopSupported = Boolean(ev.coopSupported);
          slot.seekDriver = String(ev.seekDriver || '');
          slot.loadedUrl = currentUrl;
          slot.loadedSeekMode = currentSeekMode;
          slot.loadedMtimeMs = getUrlMtimeMs(currentUrl);
          slot.vtStepped = false;
          slot.vtLastFrame = -1;
          slot.vtStepFps = 0;
          if (ev.gpuRenderer) {
            slot.gpuRenderer = String(ev.gpuRenderer);
            if (!detectedGpuRenderer) detectedGpuRenderer = slot.gpuRenderer;
          }
          checkAllReady();
          dispatchNext(slot);
        } else if (ev.type === 'coop-supported') {
          slot.coopSupported = Boolean(ev.coopSupported);
        } else if (ev.type === 'navigated') {
          slot.coopSupported = Boolean(ev.coopSupported);
          slot.seekDriver = String(ev.seekDriver || '');
          if (ev.gpuRenderer) {
            slot.gpuRenderer = String(ev.gpuRenderer);
            if (!detectedGpuRenderer) detectedGpuRenderer = slot.gpuRenderer;
          }
          const ackGen = typeof ev.navGen === 'number' ? ev.navGen : slot.navGenSent;
          if (ackGen >= slot.navGenDone) slot.navGenDone = ackGen;
          if (slot.navGenDone === slot.navGenSent && ev.reloaded !== false) {
            slot.vtStepped = false;
            slot.vtLastFrame = -1;
            slot.vtStepFps = 0;
            slot.loadedMtimeMs = getUrlMtimeMs(slot.loadedUrl);
          }
          const waiter = navWaiters?.get(targetId);
          if (waiter && waiter.navGen <= ackGen) {
            navWaiters!.delete(targetId);
            waiter.resolve();
          }
          if (activeJob && isSlotNavReady(slot)) {
            dispatchNext(slot);
          }
        } else if (ev.type === 'ffmpeg' && typeof ev.pid === 'number') {
          slot.ffmpegPids.add(ev.pid);
        } else if (ev.type === 'progress' && activeJob && typeof ev.segIndex === 'number' && typeof ev.frame === 'number') {
          const chunks = activeJob.coopSegments.get(ev.segIndex);
          if (chunks && chunks.length > 0) {
            const cid = typeof ev.chunkId === 'number' ? ev.chunkId : 0;
            const c = chunks.find((x) => x.chunkId === cid);
            if (c) {
              const now = performance.now();
              const df = ev.frame - c.lastProgFrames;
              const dt = now - c.lastProgMs;
              if (df >= 1 && dt >= 20) {
                const inst = dt / df;
                c.recentMsPerFrame = c.recentMsPerFrame > 0 ? (0.25 * c.recentMsPerFrame + 0.75 * inst) : inst;
                c.lastProgFrames = ev.frame;
                c.lastProgMs = now;
              }
              c.doneFrames = ev.frame;
            }
            activeJob.segFrameProgress[ev.segIndex] = chunks.reduce((sum, x) => sum + x.doneFrames, 0);
          } else {
            activeJob.segFrameProgress[ev.segIndex] = ev.frame;
          }
          emitProgress(activeJob);
        } else if (ev.type === 'coop-probe-ack' && activeJob && typeof ev.probeId === 'number') {
          const chunks = activeJob.coopSegments.get(ev.segIndex);
          const c = chunks?.find((x) => x.chunkId === ev.chunkId);
          if (c) {
            if (ev.active) {
              c.doneFrames = Number(ev.doneFrames) || c.doneFrames;
              c.recentMsPerFrame = Number(ev.recentMsPerFrame) || c.recentMsPerFrame;
              c.lastProgMs = performance.now();
              if (ev.splittable === false) c.nonSplittable = true;
            } else {
              c.renderDone = true;
            }
          }
          if (activeJob.coopProbeInFlight && activeJob.coopProbeInFlight.probeId === ev.probeId) {
            activeJob.coopProbeInFlight.pending--;
            if (activeJob.coopProbeInFlight.pending <= 0) {
              activeJob.coopProbeInFlight = null;
              tryDispatchIdleStealers();
            }
          }
        } else if (ev.type === 'truncate-ack' && activeJob && typeof ev.reqId === 'number') {
          const pt = activeJob.pendingTruncates.get(ev.reqId);
          if (!pt) continue;
          activeJob.pendingTruncates.delete(ev.reqId);
          const chunks = activeJob.coopSegments.get(pt.segIndex);
          const victimChunk = chunks?.find((c) => c.chunkId === pt.chunkId);
          if (victimChunk) {
            victimChunk.truncating = false;
            if (ev.nonSplittable) victimChunk.nonSplittable = true;
          }
          if (!ev.accepted || !victimChunk || !chunks || typeof ev.splitFrame !== 'number') {
            pt.helperSlot.busy = false;
            tryFeedOwner(activeJob, pt.segIndex);
            continue;
          }
          const splitFrame = ev.splitFrame;
          const helperFrames = pt.origEndFrame - splitFrame;
          if (helperFrames <= 0) {
            pt.helperSlot.busy = false;
            tryFeedOwner(activeJob, pt.segIndex);
            continue;
          }
          victimChunk.endFrame = splitFrame;
          const newChunkId = ++activeJob.coopSeq;
          const shmName = `${activeJob.coopPrefix}-s${pt.segIndex}-c${newChunkId}`;
          const newChunk: CoopChunkState = {
            chunkId: newChunkId,
            segIndex: pt.segIndex,
            workerId: pt.helperSlot.id,
            startFrame: splitFrame,
            endFrame: pt.origEndFrame,
            doneFrames: 0,
            startMs: performance.now(),
            lastProgFrames: 0,
            lastProgMs: performance.now(),
            recentMsPerFrame: 0,
            shmName,
            isOwner: false,
            lockedForFeed: false,
            truncating: false,
            renderDone: false
          };
          const idx = chunks.indexOf(victimChunk);
          chunks.splice(idx + 1, 0, newChunk);
          activeJob.coopShmOwner.set(shmName, pt.helperSlot);
          const seg = activeJob.segments[pt.segIndex];
          const sub = Math.max(1, Math.round(seg.times.length / Math.max(1, seg.frames)));
          const sliceTimes = seg.times.slice(splitFrame * sub, pt.origEndFrame * sub);
          pt.helperSlot.sock?.write(JSON.stringify({
            type: 'coop-chunk',
            segIndex: pt.segIndex,
            chunkId: newChunkId,
            activeWorkers: activeJob.activeWorkers,
            startFrame: splitFrame,
            frames: helperFrames,
            times: sliceTimes,
            shmName,
            reportProgress: Boolean(activeJob.onProgress)
          }) + '\n');
          tryFeedOwner(activeJob, pt.segIndex);
        } else if (ev.type === 'owner-need-next' && activeJob && typeof ev.segIndex === 'number') {
          const chunks = activeJob.coopSegments.get(ev.segIndex);
          const ownerChunk = chunks?.find((c) => c.isOwner);
          if (ownerChunk) ownerChunk.renderDone = true;
          if (typeof ev.consumedShm === 'string' && ev.consumedShm) {
            const hSlot = activeJob.coopShmOwner.get(ev.consumedShm);
            activeJob.coopShmOwner.delete(ev.consumedShm);
            try { hSlot?.sock?.write(JSON.stringify({ type: 'release-shm', names: [ev.consumedShm] }) + '\n'); } catch {}
          }
          activeJob.coopOwnerWaitingAt.set(ev.segIndex, Number(ev.encodedFrames) || 0);
          tryFeedOwner(activeJob, ev.segIndex);
        } else if (ev.type === 'coop-done' && activeJob && typeof ev.segIndex === 'number') {
          const chunks = activeJob.coopSegments.get(ev.segIndex);
          const c = chunks?.find((x) => x.chunkId === ev.chunkId);
          if (c) {
            c.renderDone = true;
            c.doneFrames = Number(ev.frames) || (c.endFrame - c.startFrame);
          }
          const capRel = Number((performance.now() - activeJob.jobStartMs).toFixed(2));
          activeJob.workerLastCapEndMs.set(targetId, capRel);
          slot.busy = false;
          dispatchNext(slot);
        } else if (ev.type === 'seg-captured') {
          if (activeJob) {
            const capRel = Number((performance.now() - activeJob.jobStartMs).toFixed(2));
            const capSegIdx = typeof ev.segIndex === 'number' ? ev.segIndex : activeJob.workerActiveSeg.get(targetId);
            if (typeof capSegIdx === 'number') {
              const rec = activeJob.segTiming.get(capSegIdx);
              if (rec && rec.captureEndMs < 0) rec.captureEndMs = capRel;
              const chunks = activeJob.coopSegments.get(capSegIdx);
              if (chunks) for (const c of chunks) if (c.isOwner) c.renderDone = true;
              activeJob.coopSegments.delete(capSegIdx);
            }
            activeJob.workerLastCapEndMs.set(targetId, capRel);
            if (ev.vtObservers && typeof ev.vtObservers === 'object') {
              const io = Number(ev.vtObservers.io) || 0;
              const ro = Number(ev.vtObservers.ro) || 0;
              if (io > activeJob.vtObservers.io) activeJob.vtObservers.io = io;
              if (ro > activeJob.vtObservers.ro) activeJob.vtObservers.ro = ro;
            }
            if (ev.vtAudio && typeof ev.vtAudio === 'object') {
              const ac = Number(ev.vtAudio.ac) || 0;
              const analyser = Number(ev.vtAudio.analyser) || 0;
              if (ac > activeJob.vtAudio.ac) activeJob.vtAudio.ac = ac;
              if (analyser > activeJob.vtAudio.analyser) activeJob.vtAudio.analyser = analyser;
            }
            if (Array.isArray(ev.loadWarnings)) {
              for (const w of ev.loadWarnings) {
                if (typeof w === 'string' && w && activeJob.loadWarnings.size < 20) {
                  activeJob.loadWarnings.add(w);
                }
              }
            }
          }
          if (typeof ev.vtLastFrame === 'number' && ev.vtLastFrame >= 0) {
            slot.vtLastFrame = ev.vtLastFrame;
            slot.vtStepFps = poolStepFps;
            slot.vtStepped = true;
          }
          slot.busy = false;
          dispatchNext(slot);
        } else if (ev.type === 'seg-chunk' && activeJob && activeJob.onLiveChunk && ev.chunk) {
          const c = ev.chunk;
          const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
          const rec: DirectChunkRecord = {
            segIndex: num(c.segIndex),
            chunkIdx: num(c.chunkIdx),
            shmName: String(c.shmName || ''),
            ...(typeof c.shmOffset === 'number' && Number.isFinite(c.shmOffset) && c.shmOffset >= 0 ? { shmOffset: c.shmOffset } : {}),
            mdatBytes: num(c.mdatBytes),
            sps: Buffer.from(String(c.spsBase64 || ''), 'base64'),
            pps: Buffer.from(String(c.ppsBase64 || ''), 'base64'),
            sampleSizes: readUint32ArrayLE(Buffer.from(String(c.sampleSizesBase64 || ''), 'base64')),
            syncSamples: readUint32ArrayLE(Buffer.from(String(c.syncSamplesBase64 || ''), 'base64'))
          };
          try { activeJob.onLiveChunk(rec); } catch (cbErr) { failPool(cbErr instanceof Error ? cbErr : new Error(String(cbErr))); }
        } else if (ev.type === 'seg-done' && activeJob && typeof ev.segIndex === 'number') {
          slot.pendingSegs.delete(ev.segIndex);
          const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
          const endRel = Number((performance.now() - activeJob.jobStartMs).toFixed(2));
          const timing = activeJob.segTiming.get(ev.segIndex);
          const startMs = timing ? timing.startMs : 0;
          const captureEndMs = timing ? (timing.captureEndMs >= 0 ? timing.captureEndMs : endRel) : endRel;
          if (timing) {
            timing.endMs = endRel;
            if (timing.captureEndMs < 0) timing.captureEndMs = endRel;
          }
          const frameMs: number[] = Array.isArray(ev.frameMs)
            ? ev.frameMs.map((v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0))
            : [];
          activeJob.results[ev.segIndex] = {
            segIndex: ev.segIndex,
            worker: targetId,
            frames: num(ev.frames),
            subframes: num(ev.subframes),
            rewinds: num(ev.rewinds),
            captureGaps: num(ev.captureGaps),
            staleCaptures: num(ev.rejectedStale),
            markerDisagreements: num(ev.markerDisagreements),
            compositorKicks: num(ev.compositorKicks),
            sharedMemory: ev.sharedMemory === true,
            runMs: num(ev.runMs),
            seekAvgMs: num(ev.seekAvgMs),
            accumMs: num(ev.accumMs),
            readMs: num(ev.readMs),
            overheadMs: Math.max(0, num(ev.preDrainTotalMs) - num(ev.runMs)),
            drainMs: num(ev.drainMs),
            totalMs: num(ev.totalMs),
            startMs,
            captureEndMs,
            endMs: endRel,
            idleBeforeMs: timing ? timing.idleBeforeMs : 0,
            frameMs,
            ...(num(ev.reusedFrames) > 0 ? { reusedFrames: num(ev.reusedFrames) } : {}),
            gpuRenderer: String(ev.gpuRenderer || ''),
            still: (ev.still && typeof ev.still.frames === 'number')
              ? { frames: ev.still.frames, crc: typeof ev.still.crc === 'number' ? ev.still.crc : null }
              : null,
            seekDriver: slot.seekDriver,
            ...(ev.rawH264 ? { rawH264: true } : {}),
            ...(ev.inMemoryAvcc ? { inMemoryAvcc: true } : {})
          };
          if (ev.directMeta && (ev.directMeta.outMode === 1 || ev.directMeta.outMode === 2 || ev.directMeta.outMode === 3)) {
            const dm = ev.directMeta;
            const rec: DirectSegmentRecord = dm.outMode === 3
              ? {
                  segIndex: ev.segIndex,
                  outMode: 3,
                  sps: Buffer.alloc(0),
                  pps: Buffer.alloc(0),
                  sampleSizes: new Uint32Array(0),
                  syncSamples: new Uint32Array(0),
                  mdatBytes: num(dm.mdatBytes),
                  chunkCount: num(dm.chunkCount)
                }
              : {
                  segIndex: ev.segIndex,
                  outMode: dm.outMode === 1 ? 1 : 2,
                  sps: Buffer.from(String(dm.spsBase64 || ''), 'base64'),
                  pps: Buffer.from(String(dm.ppsBase64 || ''), 'base64'),
                  sampleSizes: readUint32ArrayLE(Buffer.from(String(dm.sampleSizesBase64 || ''), 'base64')),
                  syncSamples: readUint32ArrayLE(Buffer.from(String(dm.syncSamplesBase64 || ''), 'base64')),
                  mdatBytes: num(dm.mdatBytes),
                  ...(dm.outMode === 1 ? { directPath: activeJob.segDirectTarget.get(ev.segIndex), directEndOffset: num(dm.directEndOffset) } : {}),
                  ...(dm.outMode === 2 ? { shmName: String(dm.shmName || '') } : {})
                };
            activeJob.directSegments[ev.segIndex] = rec;
            if (ev.segIndex === activeJob.headLastSegIndex && rec.outMode === 1) {
              activeJob.headEndOffset = rec.directEndOffset ?? activeJob.headEndOffset;
            }
            if (activeJob.onSegmentDone) {
              try { activeJob.onSegmentDone(rec); } catch (cbErr) { failPool(cbErr instanceof Error ? cbErr : new Error(String(cbErr))); }
            }
          }
          if (!activeJob) continue;
          activeJob.segFrameProgress[ev.segIndex] = ev.frames;
          emitProgress(activeJob);
          activeJob.completedSegs++;
          if (activeJob.completedSegs === activeJob.segments.length && !activeJob.settled) {
            const finished = activeJob;
            activeJob = null;
            finished.settled = true;
            finished.cleanupAbort();
            const finishResolve = () => {
              if (poolFatal) return;
              if (finished.shutdownWhenIdle) {
                for (const s of slots) {
                  s.shuttingDown = true;
                  try { s.sock?.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
                }
              }
              // After the shutdown message, so a one-shot render's workers still exit on this path.
              const stillErr = stillVirtualTimeError(finished.results, currentSeekMode);
              if (stillErr) {
                finished.reject(stillErr);
                return;
              }
              finished.resolve({
                stats: finished.results,
                avccSegments: finished.avccSegments,
                directSegments: finished.directSegments,
                headLastSegIndex: finished.headLastSegIndex,
                headEndOffset: finished.headEndOffset,
                ...((finished.vtObservers.io > 0 || finished.vtObservers.ro > 0)
                  ? { vtObservers: { ...finished.vtObservers } }
                  : {}),
                ...((finished.vtAudio.ac > 0 || finished.vtAudio.analyser > 0)
                  ? { vtAudio: { ...finished.vtAudio } }
                  : {}),
                ...(finished.loadWarnings.size > 0
                  ? { loadWarnings: Array.from(finished.loadWarnings) }
                  : {})
              });
            };
            if (finished.pendingNavPromise) {
              finished.pendingNavPromise.then(finishResolve, (navErr) => {
                finished.reject(navErr instanceof Error ? navErr : new Error(String(navErr)));
              });
            } else {
              finishResolve();
            }
          }
        } else if (ev.type === 'error') {
          const workerErr = new Error(ev.message || `Worker ${targetId} failed`) as Error & { code?: string };
          if (typeof ev.code === 'string' && ev.code) workerErr.code = ev.code;
          failPool(workerErr);
        }
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      const txt = chunk.toString('utf8');
      for (const id of hostedIds) {
        const s = slots[id];
        if (!s) continue;
        s.stderr += txt;
        if (s.stderr.length > 8192) s.stderr = s.stderr.slice(-8192);
      }
    });

    proc.on('error', (err) => {
      for (const id of hostedIds) if (slots[id]) slots[id].exited = true;
      failPool(new Error(`Worker ${hostedIds[0]} failed to start: ${err.message}`));
    });

    proc.on('close', (code) => {
      for (const id of hostedIds) if (slots[id]) slots[id].exited = true;
      if (closed || poolFatal) return;
      if (!activeJob && hostedIds.every((id) => slots[id]?.shuttingDown)) return;
      const firstSlot = slots[hostedIds[0]];
      const detail = firstSlot?.stderr.trim() ? `\nWorker stderr\n${firstSlot.stderr.trim()}` : '';
      const anyNotShuttingDown = hostedIds.some((id) => slots[id] && !slots[id].shuttingDown);
      const pendingList = hostedIds.flatMap((id) => (slots[id] ? [...slots[id].pendingSegs] : []));
      if (anyNotShuttingDown || code !== 0) {
        failPool(new Error(`Worker ${hostedIds[0]} exited unexpectedly with code ${code ?? -1}${detail}`));
      } else if (pendingList.length > 0) {
        failPool(new Error(`Worker ${hostedIds[0]} shut down before finishing segment(s) ${pendingList.join(', ')}${detail}`));
      } else if (activeJob && slots.every((s) => s.exited)) {
        failPool(new Error(`All workers exited but only ${activeJob.completedSegs} of ${activeJob.segments.length} segments completed`));
      }
    });
  };

  const buildCfg = (
    userDataDir: string,
    profile: { chromiumArgs: string[]; persistentCache: boolean; lease: CacheLease | null },
    workerId: number,
    workerIds: number[]
  ) => ({
    url: currentUrl,
    backend,
    W: opts.width,
    H: opts.height,
    fps: opts.fps,
    sub: opts.subframes,
    seekMode: currentSeekMode,
    ...(typeof opts.loadTimeout === 'number' && Number.isFinite(opts.loadTimeout) && opts.loadTimeout > 0
      ? { loadTimeout: opts.loadTimeout }
      : {}),
    atlas: Boolean(opts.atlas),
    compositeTransforms: opts.compositeTransforms !== false,
    transparent: Boolean(opts.transparent),
    holdFrames: Boolean(opts.holdFrames),
    blurMode: opts.blurMode || 'subframe',
    shutter: opts.shutter ?? 0.5,
    vtSteps,
    encoder: opts.encoder || 'nvenc',
    preset: opts.preset || 'balanced',
    qp: opts.qp ?? defaultQpFor(opts.encoder || 'nvenc'),
    ditherSeed: opts.ditherSeed,
    chromiumArgs: profile.chromiumArgs,
    persistentCache: profile.persistentCache,
    userDataDir,
    cacheLockPath: profile.lease?.lockPath || '',
    cacheLockRand: profile.lease?.rand || '',
    nodeExecPath: process.execPath,
    expectedGpuRenderer: opts.expectedGpuRenderer || '',
    expectedDirectNvenc: Boolean(opts.expectedDirectNvenc),
    ipcPort,
    binPort,
    ipcToken,
    workerId,
    workerIds,
    parentPid: process.pid
  });

  if (useSharedHost) {
    const workerIds = Array.from({ length: workerCount }, (_, i) => i);
    const userDataDir = path.join(tmpDir, 'electron-host');
    const profile = prepareProfile(userDataDir, workerIds);
    const cfgPath = path.join(tmpDir, 'cfg-host.json');
    fs.writeFileSync(cfgPath, JSON.stringify(buildCfg(userDataDir, profile, 0, workerIds)));
    const proc = spawn(opts.electronBin, launchArgs, {
      env: electronSpawnEnv({ ...(opts.childEnv || {}), SEEK2MP4_CFG: cfgPath }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...spawnGroupOptions()
    });
    releaseCacheOnExit(proc, profile.lease);
    for (const id of workerIds) {
      const slot: WorkerSlot = {
        id, proc, sock: null, ready: false, busy: false, coopSupported: false, shuttingDown: false,
        exited: false, stderr: '', gpuRenderer: '', loadedUrl: currentUrl, loadedSeekMode: currentSeekMode,
        loadedMtimeMs: getUrlMtimeMs(currentUrl), seekDriver: '', vtStepped: false, vtLastFrame: -1, vtStepFps: 0,
        navGenSent: 0, navGenDone: 0,
        ffmpegPids: new Set(), pendingSegs: new Set()
      };
      slots.push(slot);
      const earlySock = pendingAuthSockets.get(id);
      if (earlySock) {
        pendingAuthSockets.delete(id);
        slot.sock = earlySock;
      }
    }
    attachHostProcess(proc, workerIds);
  } else {
    for (let i = 0; i < workerCount; i++) {
      const userDataDir = path.join(tmpDir, `electron-${i}`);
      const profile = prepareProfile(userDataDir, [i]);
      const cfgPath = path.join(tmpDir, `cfg-${i}.json`);
      fs.writeFileSync(cfgPath, JSON.stringify(buildCfg(userDataDir, profile, i, [i])));
      const proc = spawn(opts.electronBin, launchArgs, {
        env: electronSpawnEnv({ ...(opts.childEnv || {}), SEEK2MP4_CFG: cfgPath }),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...spawnGroupOptions()
      });
      releaseCacheOnExit(proc, profile.lease);
      const slot: WorkerSlot = {
        id: i, proc, sock: null, ready: false, busy: false, coopSupported: false, shuttingDown: false,
        exited: false, stderr: '', gpuRenderer: '', loadedUrl: currentUrl, loadedSeekMode: currentSeekMode,
        loadedMtimeMs: getUrlMtimeMs(currentUrl), seekDriver: '', vtStepped: false, vtLastFrame: -1, vtStepFps: 0,
        navGenSent: 0, navGenDone: 0,
        ffmpegPids: new Set(), pendingSegs: new Set()
      };
      slots.push(slot);
      const earlySock = pendingAuthSockets.get(i);
      if (earlySock) {
        pendingAuthSockets.delete(i);
        slot.sock = earlySock;
      }
      attachHostProcess(proc, [i]);
    }
  }

  const waitAllReady = async (): Promise<void> => {
    if (poolFatal) throw poolFatal;
    if (slots.every((s) => s.ready && s.sock)) return;
    await new Promise<void>((resolve) => {
      readyWaiters.push(resolve);
      checkAllReady();
    });
    if (poolFatal) throw poolFatal;
  };

  if (opts.waitReady) {
    await waitAllReady();
  }

  // Same URL and seek mode still sends `navigate`: each worker then reloads only if its page holds
  // state that cannot rewind (virtual time already stepped), so warm/daemon re-renders of
  // rAF/timer pages start from t=0 like a cold render. Other pages skip the reload.
  const navigateAll = async (url: string, seekMode: string, loadTimeout?: number): Promise<void> => {
    await waitAllReady();
    currentUrl = url;
    currentSeekMode = seekMode;
    const navGen = ++poolNavGen;
    navWaiters = new Map();
    const promises: Promise<void>[] = [];
    for (const s of slots) {
      s.navGenSent = navGen;
      s.loadedUrl = url;
      s.loadedSeekMode = seekMode;
      promises.push(new Promise<void>((res) => navWaiters!.set(s.id, { navGen, resolve: res })));
      s.sock!.write(JSON.stringify({
        type: 'navigate', url, seekMode, navGen,
        ...(typeof loadTimeout === 'number' && Number.isFinite(loadTimeout) && loadTimeout > 0 ? { loadTimeout } : {})
      }) + '\n');
    }
    await Promise.all(promises);
    navWaiters = null;
    if (poolFatal) throw poolFatal;
  };

  const startSelectiveNavigate = async (
    url: string,
    seekMode: string,
    reloadSlotIds: ReadonlySet<number>,
    loadTimeout?: number
  ): Promise<{ wait: Promise<void> | null }> => {
    await waitAllReady();
    currentUrl = url;
    currentSeekMode = seekMode;
    const navGen = ++poolNavGen;
    if (!navWaiters) navWaiters = new Map();
    const promises: Promise<void>[] = [];
    for (const s of slots) {
      if (!reloadSlotIds.has(s.id)) continue;
      const isSlotVt = s.seekDriver.startsWith('virtual-time');
      s.navGenSent = navGen;
      s.loadedUrl = url;
      s.loadedSeekMode = seekMode;
      promises.push(new Promise<void>((res) => navWaiters!.set(s.id, { navGen, resolve: res })));
      s.sock!.write(JSON.stringify({
        type: 'navigate', url, seekMode, navGen, forceReload: isSlotVt,
        ...(typeof loadTimeout === 'number' && Number.isFinite(loadTimeout) && loadTimeout > 0 ? { loadTimeout } : {})
      }) + '\n');
    }
    if (promises.length === 0) return { wait: null };
    return { wait: Promise.all(promises).then(() => undefined) };
  };

  const runJob = async (jobOpts: PoolJobOptions): Promise<PoolJobResult> => {
    if (closed || poolFatal) throw poolFatal || new Error('Renderer pool is closed');
    if (activeJob) throw new Error('Renderer pool only supports one active render job at a time');
    if (jobOpts.segments.length === 0) {
      return { stats: [], avccSegments: [], directSegments: [], headLastSegIndex: -1, headEndOffset: 0 };
    }
    if (jobOpts.signal?.aborted) throw new Error('Render aborted');

    const nextSeek = jobOpts.seekMode || 'auto';
    let pendingNavPromise: Promise<void> | null = null;
    const slotAssignedSeg = new Map<number, SegmentJob>();
    const totalFrames = jobOpts.segments.reduce((sum, s) => sum + s.frames, 0);
    const schedule = createSharedSchedule(
      jobOpts.segments,
      workerCount,
      jobOpts.directStream?.mode === 'direct-file'
    );
    let initialQueue = schedule.pendingQueue;
    let initialIsVt: boolean | null = null;
    let initialQueueOrdered = false;

    if (jobOpts.url) {
      const urlMtimeMs = getUrlMtimeMs(jobOpts.url);
      const allSamePage = slots.length > 0 && slots.every(
        (s) => s.loadedUrl === jobOpts.url && s.loadedSeekMode === nextSeek && s.loadedMtimeMs === urlMtimeMs
      );
      const anySlotVt = slots.some((s) => s.seekDriver.startsWith('virtual-time'));
      const isStreaming = jobOpts.directStream?.mode === 'fmp4-shm';
      if (vtSchedEnabled && allSamePage && anySlotVt && !opts.atlas && !isStreaming) {
        const plan = planVtSlotAssignments(
          slots.map((s) => ({
            id: s.id,
            samePage: true,
            isVt: s.seekDriver.startsWith('virtual-time'),
            vtLastFrame: s.vtLastFrame,
            vtStepFps: s.vtStepFps
          })),
          jobOpts.segments.map((seg) => ({ index: seg.index, startStep: segStartStep(seg) })),
          poolStepFps
        );
        const segByIdx = new Map(jobOpts.segments.map((seg) => [seg.index, seg]));
        for (const [slotId, segIdx] of plan.assignedSegBySlot.entries()) {
          const seg = segByIdx.get(segIdx);
          if (seg) slotAssignedSeg.set(slotId, seg);
        }
        initialQueue = plan.unassignedSegIndices
          .map((idx) => segByIdx.get(idx))
          .filter((seg): seg is SegmentJob => Boolean(seg));
        initialIsVt = true;
        initialQueueOrdered = true;
        pendingNavPromise = (await startSelectiveNavigate(jobOpts.url, nextSeek, plan.reloadSlotIds, jobOpts.loadTimeout)).wait;
      } else {
        await navigateAll(jobOpts.url, nextSeek, jobOpts.loadTimeout);
      }
    }

    return await new Promise<PoolJobResult>((resolve, reject) => {
      const onAbort = () => failPool(new Error('Render aborted'));
      jobOpts.signal?.addEventListener('abort', onAbort, { once: true });
      const createdJob: ActiveJobState = {
        segments: jobOpts.segments,
        ...(typeof jobOpts.loadTimeout === 'number' && Number.isFinite(jobOpts.loadTimeout) && jobOpts.loadTimeout > 0
          ? { loadTimeout: jobOpts.loadTimeout } : {}),
        activeWorkers: Math.max(1, Math.min(workerCount, jobOpts.segments.length)),
        totalFrames,
        pendingQueue: initialQueue,
        slotAssignedSeg,
        isVirtualTime: initialIsVt,
        queueOrdered: initialQueueOrdered,
        pendingNavPromise,
        directStream: jobOpts.directStream,
        headSegSet: schedule.headSegSet,
        headFirstSegIndex: schedule.headFirstSegIndex,
        headLastSegIndex: schedule.headLastSegIndex,
        headEndOffset: jobOpts.directStream?.mode === 'direct-file' ? jobOpts.directStream.reserveBytes : 0,
        tailShmEstBytes: 0,
        jobStartMs: performance.now(),
        segTiming: new Map(),
        workerLastCapEndMs: new Map(),
        workerActiveSeg: new Map(),
        segDirectTarget: new Map(),
        coopAllowed: Boolean(
          process.env.SEEK2MP4_COOP_STEAL !== '0'
          && Math.max(1, Math.min(workerCount, jobOpts.segments.length)) >= 2
          && jobOpts.segments.length >= 2
          && !opts.atlas
          && (opts.blurMode || 'subframe') === 'subframe'
          && (!opts.encoder || opts.encoder === 'auto' || opts.encoder === 'nvenc')
        ),
        coopSeq: 0,
        coopPrefix: `Local\\seek2mp4-coop-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
        coopSegments: new Map(),
        coopOwnerSlot: new Map(),
        coopOwnerWaitingAt: new Map(),
        coopShmOwner: new Map(),
        pendingTruncates: new Map(),
        coopProbeInFlight: null,
        coopReprobeTimer: null,
        segFrameProgress: new Array<number>(jobOpts.segments.length).fill(0),
        results: new Array<SegmentStats>(jobOpts.segments.length),
        avccSegments: new Array<AvccSegment | undefined>(jobOpts.segments.length).fill(undefined),
        directSegments: new Array<DirectSegmentRecord | undefined>(jobOpts.segments.length).fill(undefined),
        vtObservers: { io: 0, ro: 0 },
        vtAudio: { ac: 0, analyser: 0 },
        loadWarnings: new Set(),
        completedSegs: 0,
        shutdownWhenIdle: Boolean(jobOpts.shutdownWhenIdle),
        onSegmentDone: jobOpts.onSegmentDone,
        onAvccSegment: jobOpts.onAvccSegment,
        onLiveChunk: jobOpts.onLiveChunk,
        onProgress: jobOpts.onProgress,
        resolve,
        reject,
        settled: false,
        cleanupAbort: () => {
          clearCoopReprobeTimer(createdJob);
          jobOpts.signal?.removeEventListener('abort', onAbort);
        }
      };
      activeJob = createdJob;
      for (const s of slots) dispatchNext(s);
    });
  };

  const releaseShm = (names?: string[]): void => {
    const payload = JSON.stringify({ type: 'release-shm', ...(names ? { names } : {}) }) + '\n';
    for (const s of slots) {
      if (s.sock && !s.exited) {
        try { s.sock.write(payload); } catch {}
      }
    }
  };

  const close = async (): Promise<void> => {
    if (closed) {
      hardCleanup();
      await waitTreesGone();
      return;
    }
    closed = true;
    for (const s of slots) {
      s.shuttingDown = true;
      try { s.sock?.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
    }
    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.all([...procs].map((p) => p.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => p.once('close', () => r())))),
        new Promise<void>((r) => {
          // Developer tracing (SEEK2MP4_TRACE_DIR) needs time to write the trace before exit.
          closeTimer = setTimeout(r, process.env.SEEK2MP4_TRACE_DIR ? 60000 : 400);
          closeTimer.unref();
        })
      ]);
    } finally {
      if (closeTimer) clearTimeout(closeTimer);
    }
    hardCleanup();
    await waitTreesGone();
  };

  const detachClose = async (cleanupTmpDir?: string): Promise<void> => {
    if (process.env.SEEK2MP4_TRACE_DIR) return close();
    if (closed) return;
    closed = true;
    detachedCleanupActive = true;
    const payload = JSON.stringify({
      type: 'shutdown',
      detachCleanup: true,
      tmpDir: cleanupTmpDir || ''
    }) + '\n';
    const writeFlushes: Array<Promise<void>> = [];
    for (const s of slots) {
      s.shuttingDown = true;
      const sock = s.sock;
      if (sock && !sock.destroyed && sock.writable) {
        writeFlushes.push(new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            try { sock.end(); } catch {}
            try { sock.unref(); } catch {}
            resolve();
          };
          const t = setTimeout(finish, 50);
          t.unref();
          try {
            sock.write(payload, () => { clearTimeout(t); finish(); });
          } catch {
            clearTimeout(t);
            finish();
          }
        }));
      } else {
        try { sock?.unref(); } catch {}
      }
    }
    if (writeFlushes.length > 0) {
      await Promise.all(writeFlushes);
    }
    try { server.close(); server.unref(); } catch {}
    try { binServer.close(); binServer.unref(); } catch {}
    for (const proc of procs) {
      try { proc.stdout?.removeAllListeners(); proc.stdout?.destroy(); (proc.stdout as any)?.unref?.(); } catch {}
      try { proc.stderr?.removeAllListeners(); proc.stderr?.destroy(); (proc.stderr as any)?.unref?.(); } catch {}
      try { proc.unref(); } catch {}
    }
  };

  return {
    get workerCount() { return workerCount; },
    get gpuRenderer() { return detectedGpuRenderer; },
    runJob,
    releaseShm,
    close,
    detachClose
  };
}

export async function runWorkerPool(opts: PoolOptions): Promise<PoolResult> {
  if (opts.segments.length === 0) {
    return {
      stats: [], avccSegments: [], directSegments: [], headLastSegIndex: -1, headEndOffset: 0,
      releaseShm: () => {}, finishShutdown: () => Promise.resolve(), detachShutdown: () => Promise.resolve(), shutdown: Promise.resolve()
    };
  }
  if (opts.signal?.aborted) throw new Error('Render aborted');

  const workerCount = Math.max(1, Math.min(opts.workers, opts.segments.length));
  const pool = await createPersistentPool({ ...opts, workers: workerCount, waitReady: false });
  const deferShutdown = Boolean(opts.directStream || opts.deferShutdown);
  try {
    const res = await pool.runJob({
      url: opts.url,
      seekMode: opts.seekMode,
      loadTimeout: opts.loadTimeout,
      segments: opts.segments,
      directStream: opts.directStream,
      onSegmentDone: opts.onSegmentDone,
      onAvccSegment: opts.onAvccSegment,
      onProgress: opts.onProgress,
      signal: opts.signal,
      shutdownWhenIdle: !deferShutdown
    });
    if (deferShutdown) {
      let closePromise: Promise<void> | null = null;
      const finishShutdown = () => {
        if (!closePromise) {
          pool.releaseShm();
          closePromise = pool.close();
        }
        return closePromise;
      };
      const detachShutdown = (cleanupTmpDir?: string) => {
        if (!closePromise) {
          pool.releaseShm();
          closePromise = pool.detachClose(cleanupTmpDir);
        }
        return closePromise;
      };
      return { ...res, releaseShm: pool.releaseShm, finishShutdown, detachShutdown, shutdown: Promise.resolve() };
    }
    const shutdown = pool.close();
    return { ...res, releaseShm: pool.releaseShm, finishShutdown: () => shutdown, detachShutdown: () => shutdown, shutdown };
  } catch (err) {
    await pool.close().catch(() => {});
    throw err;
  }
}
