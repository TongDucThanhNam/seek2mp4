import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { electronDir, killProcessTree } from './env.js';

const EVENT_PREFIX = '__SEEK2MP4_EVENT__ ';

export interface SegmentJob {
  index: number;
  startFrame: number;
  frames: number;
  times: number[];
  outputPath: string;
  ffmpegArgs: string[];
}

export interface SegmentResult {
  segIndex: number;
  frames: number;
  subframes: number;
  rewinds: number;
  gpuRenderer: string;
  totalMs: number;
}

export interface PoolOptions {
  electronBin: string;
  url: string;
  width: number;
  height: number;
  subframes: number;
  ditherSeed: number;
  chromiumArgs: string[];
  workers: number;
  tmpDir: string;
  segments: SegmentJob[];
  onProgress?: (completedFrames: number, totalFrames: number) => void;
  signal?: AbortSignal;
}

interface WorkerSlot {
  id: number;
  proc: ChildProcess;
  sock: net.Socket | null;
  ready: boolean;
  busy: boolean;
  shuttingDown: boolean;
  exited: boolean;
  stderr: string;
  ffmpegPids: Set<number>;
}

export async function runWorkerPool(opts: PoolOptions): Promise<SegmentResult[]> {
  const { segments, workers, tmpDir, signal } = opts;
  if (segments.length === 0) return [];
  if (signal?.aborted) throw new Error('Render aborted');

  const totalFrames = segments.reduce((sum, s) => sum + s.frames, 0);
  const segFrameProgress = new Array<number>(segments.length).fill(0);
  const results = new Array<SegmentResult>(segments.length);
  let completedSegs = 0;

  // Longest-processing-time-first queue (most frames first, tie-break by segment index).
  const queue = [...segments].sort((a, b) => (b.frames - a.frames) || (a.index - b.index));
  const workerCount = Math.max(1, Math.min(workers, segments.length));
  const ipcToken = crypto.randomBytes(16).toString('hex');
  const workerScript = path.join(electronDir(), 'worker.cjs');

  const slots: WorkerSlot[] = [];
  let aborted = false;
  let fatalError: Error | null = null;
  let resolveAll!: (res: SegmentResult[]) => void;
  let rejectAll!: (err: Error) => void;
  const donePromise = new Promise<SegmentResult[]>((res, rej) => {
    resolveAll = res;
    rejectAll = rej;
  });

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

  const cleanup = () => {
    try { server.close(); } catch {}
    for (const slot of slots) {
      try { slot.sock?.destroy(); } catch {}
      for (const ffPid of slot.ffmpegPids) killProcessTree(ffPid);
      slot.ffmpegPids.clear();
      if (!slot.exited && slot.proc.pid) {
        killProcessTree(slot.proc.pid);
      }
    }
  };

  const fail = (err: Error) => {
    if (aborted) return;
    aborted = true;
    fatalError = err;
    cleanup();
    rejectAll(err);
  };

  const onAbort = () => fail(new Error('Render aborted'));
  signal?.addEventListener('abort', onAbort, { once: true });

  const dispatchNext = (slot: WorkerSlot) => {
    if (aborted || !slot.ready || !slot.sock || slot.busy) return;
    const job = queue.shift();
    if (!job) {
      slot.shuttingDown = true;
      try { slot.sock.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
      return;
    }
    slot.busy = true;
    slot.sock.write(
      JSON.stringify({
        type: 'segment',
        segIndex: job.index,
        frames: job.frames,
        times: job.times,
        ffmpegArgs: job.ffmpegArgs
      }) + '\n'
    );
  };

  const pendingAuthSockets: net.Socket[] = [];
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
        if (msg?.type === 'auth' && msg.token === ipcToken) {
          const target = slots.find((s) => !s.sock && !s.exited);
          if (target) {
            target.sock = sock;
            dispatchNext(target);
          } else {
            pendingAuthSockets.push(sock);
          }
          return;
        }
      } catch {}
      sock.destroy();
    };
    sock.on('data', onData);
    sock.on('error', () => {});
  });

  const emitProgress = () => {
    if (!opts.onProgress) return;
    const done = segFrameProgress.reduce((a, b) => a + b, 0);
    opts.onProgress(done, totalFrames);
  };

  for (let i = 0; i < workerCount; i++) {
    const userDataDir = path.join(tmpDir, `ud-${i}`);
    fs.mkdirSync(userDataDir, { recursive: true });
    const cfgPath = path.join(tmpDir, `worker-${i}.json`);
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        url: opts.url,
        W: opts.width,
        H: opts.height,
        sub: opts.subframes,
        ditherSeed: opts.ditherSeed,
        chromiumArgs: opts.chromiumArgs,
        userDataDir,
        ipcPort,
        ipcToken,
        parentPid: process.pid,
        maxInFlight: 2
      })
    );

    const proc = spawn(opts.electronBin, [workerScript], {
      env: { ...process.env, SEEK2MP4_CFG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    const slot: WorkerSlot = {
      id: i,
      proc,
      sock: pendingAuthSockets.shift() ?? null,
      ready: false,
      busy: false,
      shuttingDown: false,
      exited: false,
      stderr: '',
      ffmpegPids: new Set()
    };
    slots.push(slot);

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
        if (ev.type === 'ready') {
          slot.ready = true;
          dispatchNext(slot);
        } else if (ev.type === 'ffmpeg' && typeof ev.pid === 'number') {
          slot.ffmpegPids.add(ev.pid);
        } else if (ev.type === 'progress' && typeof ev.segIndex === 'number' && typeof ev.frame === 'number') {
          segFrameProgress[ev.segIndex] = ev.frame;
          emitProgress();
        } else if (ev.type === 'seg-captured') {
          slot.busy = false;
          dispatchNext(slot);
        } else if (ev.type === 'seg-done' && typeof ev.segIndex === 'number') {
          results[ev.segIndex] = {
            segIndex: ev.segIndex,
            frames: ev.frames,
            subframes: ev.subframes,
            rewinds: ev.rewinds || 0,
            gpuRenderer: ev.gpuRenderer || '',
            totalMs: ev.totalMs || 0
          };
          segFrameProgress[ev.segIndex] = ev.frames;
          emitProgress();
          completedSegs++;
          if (completedSegs === segments.length && !aborted) {
            aborted = true;
            signal?.removeEventListener('abort', onAbort);
            try { server.close(); } catch {}
            for (const s of slots) {
              try { s.sock?.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch {}
            }
            resolveAll(results);
          }
        } else if (ev.type === 'error') {
          fail(new Error(ev.message || `Worker ${i} failed`));
        }
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      slot.stderr += chunk.toString('utf8');
      if (slot.stderr.length > 8192) slot.stderr = slot.stderr.slice(-8192);
    });

    proc.on('error', (err) => {
      slot.exited = true;
      fail(new Error(`Worker ${i} failed to start: ${err.message}`));
    });

    proc.on('close', (code) => {
      slot.exited = true;
      if (slot.shuttingDown && code === 0) return;
      if (!aborted && completedSegs < segments.length) {
        const detail = slot.stderr.trim() ? `\nWorker stderr\n${slot.stderr.trim()}` : '';
        fail(new Error(`Worker ${i} exited unexpectedly with code ${code ?? -1}${detail}`));
      }
    });
  }

  try {
    const out = await donePromise;
    // Give workers a brief moment to exit cleanly after shutdown, then clean up any stragglers.
    await Promise.race([
      Promise.all(slots.map((s) => s.exited ? Promise.resolve() : new Promise<void>((r) => s.proc.once('close', () => r())))),
      new Promise<void>((r) => setTimeout(r, 1500))
    ]);
    cleanup();
    return out;
  } catch (err) {
    signal?.removeEventListener('abort', onAbort);
    cleanup();
    throw fatalError || err;
  }
}
