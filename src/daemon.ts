import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRenderer, type Renderer, type RenderOptions, type RenderResult } from './index.js';

export interface DaemonStateFile {
  pid: number;
  port: number;
  token: string;
  startedAt: number;
  idleTimeoutMs: number;
}

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  port?: number;
  uptimeMs?: number;
  idleTimeoutMs?: number;
  jobsServed?: number;
  activeKey?: string | null;
}

const DEFAULT_IDLE_MS = 5 * 60 * 1000;
// Any program on this computer can connect, and the token is only known once a whole line is in: a line may
// not grow without end, nor a connection wait for ever. A request is options and page variables, not media.
const MAX_REQUEST_CHARS = 64 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
// A queued render client keeps its socket open while waiting for its turn, so 32 drops real users.
const MAX_CONNECTIONS = 256;

/** Compares two secrets in a time that does not tell how much of them agrees. */
export function sameToken(given: unknown, token: string): boolean {
  if (typeof given !== 'string') return false;
  const digest = (s: string) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(digest(given), digest(token));
}

export function resolveDaemonStatePath(): string {
  const envPath = String(process.env.SEEK2MP4_DAEMON_FILE || '').trim();
  if (envPath) return path.resolve(envPath);
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'seek2mp4', 'daemon.json');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err && err.code === 'EPERM';
  }
}

function readStateFile(): DaemonStateFile | null {
  const p = resolveDaemonStatePath();
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!raw || typeof raw.port !== 'number' || typeof raw.token !== 'string' || typeof raw.pid !== 'number') {
      return null;
    }
    return raw as DaemonStateFile;
  } catch {
    return null;
  }
}

function removeStateFile(): void {
  try { fs.unlinkSync(resolveDaemonStatePath()); } catch {}
}

function sendRpc(port: number, payload: Record<string, unknown>, timeoutMs = 15000): Promise<any> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    sock.setNoDelay(true);
    sock.setEncoding('utf8');
    let buf = '';
    let settled = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error('seek2mp4 daemon RPC timed out'));
    }, timeoutMs) : null;

    const finish = (err: Error | null, res?: any) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(res);
    };

    sock.once('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    sock.once('connect', () => {
      sock.write(JSON.stringify(payload) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        try {
          finish(null, JSON.parse(line));
        } catch (err) {
          finish(err instanceof Error ? err : new Error('Invalid daemon response'));
        }
      }
    });
    sock.once('close', () => {
      if (!settled) finish(new Error('seek2mp4 daemon closed connection unexpectedly'));
    });
  });
}

export function rendererConfigKey(opts: RenderOptions): string {
  return JSON.stringify({
    width: opts.width,
    height: opts.height,
    fps: opts.fps,
    subframes: opts.subframes ?? 1,
    shutter: opts.shutter ?? 0.5,
    blurMode: opts.blurMode ?? 'subframe',
    atlas: Boolean(opts.atlas),
    graphite: Boolean(opts.graphite),
    compositeTransforms: opts.compositeTransforms !== false,
    transparent: Boolean(opts.transparent),
    holdFrames: Boolean(opts.holdFrames),
    strictFiles: Boolean(opts.strictFiles),
    encoder: opts.encoder ?? 'auto',
    preset: opts.preset ?? 'balanced',
    qp: opts.qp ?? null,
    crf: opts.crf ?? 16,
    workers: opts.workers ?? null,
    ffmpegPath: opts.ffmpegPath ?? ''
  });
}

export async function runDaemonServer(opts: { idleTimeoutMs?: number } = {}): Promise<void> {
  const idleTimeoutMs = Math.max(5000, Number(opts.idleTimeoutMs) || DEFAULT_IDLE_MS);
  const token = crypto.randomBytes(16).toString('hex');
  const startedAt = Date.now();

  let renderer: Renderer | null = null;
  let activeKey: string | null = null;
  let jobsServed = 0;
  let shuttingDown = false;
  let idleTimer: NodeJS.Timeout | null = null;
  let queue: Promise<void> = Promise.resolve();

  const statePath = resolveDaemonStatePath();
  // The state file holds the token that authorises render requests: only this user may read it
  // (POSIX modes; on Windows the per-user %LOCALAPPDATA% ACL already does this).
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });

  const server = net.createServer();

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    try { server.close(); } catch {}
    removeStateFile();
    if (renderer) {
      const r = renderer;
      renderer = null;
      activeKey = null;
      try { await r.close(); } catch {}
    }
    process.exit(0);
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { void shutdown(); }, idleTimeoutMs);
  };

  const executeRender = async (reqOpts: RenderOptions): Promise<RenderResult> => {
    resetIdleTimer();
    const key = rendererConfigKey(reqOpts);
    if (!renderer || activeKey !== key) {
      if (renderer) {
        try { await renderer.close(); } catch {}
        renderer = null;
        activeKey = null;
      }
      renderer = await createRenderer({
        entry: reqOpts.entry,
        query: reqOpts.query,
        width: reqOpts.width,
        height: reqOpts.height,
        fps: reqOpts.fps,
        subframes: reqOpts.subframes,
        shutter: reqOpts.shutter,
        blurMode: reqOpts.blurMode,
        workers: reqOpts.workers,
        seek: reqOpts.seek,
        allowStatic: reqOpts.allowStatic,
      strictFiles: reqOpts.strictFiles === true,
        element: reqOpts.element,
        click: reqOpts.click,
        variables: reqOpts.variables,
        remotion: reqOpts.remotion,
        atlas: reqOpts.atlas,
        graphite: reqOpts.graphite,
        compositeTransforms: reqOpts.compositeTransforms,
        transparent: reqOpts.transparent,
        holdFrames: reqOpts.holdFrames,
        encoder: reqOpts.encoder,
        preset: reqOpts.preset,
        qp: reqOpts.qp,
        crf: reqOpts.crf,
        ffmpegPath: reqOpts.ffmpegPath,
        loadTimeout: reqOpts.loadTimeout
      });
      activeKey = key;
    }
    const res = await renderer.render({
      entry: reqOpts.entry,
      query: reqOpts.query,
      seek: reqOpts.seek,
      allowStatic: reqOpts.allowStatic,
      strictFiles: reqOpts.strictFiles === true,
      element: reqOpts.element,
      click: reqOpts.click,
      variables: reqOpts.variables,
      remotion: reqOpts.remotion,
      output: reqOpts.output,
      format: reqOpts.format,
      duration: reqOpts.duration,
      segmentSeconds: reqOpts.segmentSeconds,
      audio: reqOpts.audio,
      loadTimeout: reqOpts.loadTimeout
    });
    jobsServed++;
    resetIdleTimer();
    return res;
  };

  server.maxConnections = MAX_CONNECTIONS;
  server.on('connection', (sock) => {
    sock.setNoDelay(true);
    sock.setEncoding('utf8');
    const parts: string[] = [];
    let chars = 0;
    let done = false;
    const waiting = setTimeout(() => sock.destroy(), REQUEST_TIMEOUT_MS);
    sock.on('close', () => clearTimeout(waiting));
    const reply = (obj: Record<string, unknown>) => {
      if (!sock.destroyed) {
        try { sock.end(JSON.stringify(obj) + '\n'); } catch {}
      }
    };
    sock.on('data', (data) => {
      if (done) return;
      const chunk = String(data);
      const nl = chunk.indexOf('\n');
      parts.push(nl === -1 ? chunk : chunk.slice(0, nl));
      chars += chunk.length;
      if (chars > MAX_REQUEST_CHARS) { sock.destroy(); return; }
      if (nl === -1) return;
      done = true;
      clearTimeout(waiting);
      const line = parts.join('').trim();
      parts.length = 0;
      let msg: any;
      try { msg = JSON.parse(line); } catch { reply({ ok: false, error: 'Malformed JSON' }); return; }
      if (!msg || !sameToken(msg.token, token)) { reply({ ok: false, error: 'Unauthorized' }); return; }

      if (msg.cmd === 'ping') {
        resetIdleTimer();
        reply({
          ok: true,
          pid: process.pid,
          port: (server.address() as net.AddressInfo)?.port || 0,
          uptimeMs: Date.now() - startedAt,
          idleTimeoutMs,
          jobsServed,
          activeKey
        });
        return;
      }

      if (msg.cmd === 'stop') {
        reply({ ok: true });
        setTimeout(() => { void shutdown(); }, 20);
        return;
      }

      if (msg.cmd === 'render' && msg.options) {
        const job = async () => {
          try {
            const result = await executeRender(msg.options as RenderOptions);
            reply({ ok: true, result });
          } catch (err) {
            reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        };
        queue = queue.then(job, job);
        return;
      }

      reply({ ok: false, error: 'Unknown daemon command' });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as net.AddressInfo;
  const state: DaemonStateFile = {
    pid: process.pid,
    port: addr.port,
    token,
    startedAt,
    idleTimeoutMs
  };
  // Create the file afresh so it never exists with wider permissions, even for a moment.
  try { fs.unlinkSync(statePath); } catch {}
  fs.writeFileSync(statePath, JSON.stringify(state), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  resetIdleTimer();

  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}

export async function getDaemonStatus(): Promise<DaemonStatus> {
  const st = readStateFile();
  if (!st || !isPidAlive(st.pid)) {
    if (st) removeStateFile();
    return { running: false };
  }
  try {
    const res = await sendRpc(st.port, { token: st.token, cmd: 'ping' }, 2000);
    if (res && res.ok) {
      return {
        running: true,
        pid: res.pid,
        port: res.port,
        uptimeMs: res.uptimeMs,
        idleTimeoutMs: res.idleTimeoutMs,
        jobsServed: res.jobsServed,
        activeKey: res.activeKey ?? null
      };
    }
  } catch {}
  return { running: false };
}

export async function startDaemon(opts: { idleTimeoutMs?: number } = {}): Promise<DaemonStatus> {
  const existing = await getDaemonStatus();
  if (existing.running) return existing;

  const cliJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
  const args = [cliJs, 'daemon', '_serve'];
  if (opts.idleTimeoutMs) args.push('--idle-ms', String(opts.idleTimeoutMs));

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env }
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const status = await getDaemonStatus();
    if (status.running) return status;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('seek2mp4 daemon failed to start within 8 s');
}

export async function stopDaemon(): Promise<boolean> {
  const st = readStateFile();
  if (!st) return false;
  if (!isPidAlive(st.pid)) {
    removeStateFile();
    return false;
  }
  try {
    await sendRpc(st.port, { token: st.token, cmd: 'stop' }, 3000);
  } catch {}
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isPidAlive(st.pid)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  removeStateFile();
  return true;
}

export async function renderViaDaemon(
  options: RenderOptions,
  daemonOpts: { idleTimeoutMs?: number } = {}
): Promise<RenderResult> {
  await startDaemon(daemonOpts);
  const st = readStateFile();
  if (!st) throw new Error('seek2mp4 daemon state missing after start');
  const resolvedEntry = /^https?:\/\//i.test(options.entry) || /^file:/i.test(options.entry)
    ? options.entry
    : path.resolve(options.entry);
  const resolvedOutput = path.resolve(options.output);
  const res = await sendRpc(st.port, {
    token: st.token,
    cmd: 'render',
    options: {
      ...options,
      entry: resolvedEntry,
      output: resolvedOutput,
      onProgress: undefined,
      signal: undefined
    }
  }, 0);
  if (!res || !res.ok) {
    throw new Error((res && res.error) || 'seek2mp4 daemon render failed');
  }
  return res.result as RenderResult;
}
