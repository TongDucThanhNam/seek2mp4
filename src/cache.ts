import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Chromium caches kept between renders. Each render still gets a fresh Electron profile (cookies,
// storage and service workers start empty, so pages behave the same every run); only these folders
// are directory junctions into a kept cache set. Measured on motion-reel (RTX 3060 Laptop): the
// HTTP cache skips the Google Fonts download (~300 ms) and the GPU shader caches skip Skia/ANGLE
// shader compiles (~100 ms of load and render time). Output bytes are unchanged.
const PROFILE_CACHE_DIRS = ['GrShaderCache', 'ShaderCache', 'GPUPersistentCache'];
const PARTITION_CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache'];
// One set per concurrently running Electron process; a set is never used by two at once.
const MAX_CACHE_SETS = 16;
// Per HTTP cache (one per slot partition): plenty for fonts, images and scripts.
export const HTTP_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/** Cache root, or null when disabled with SEEK2MP4_CACHE_DIR=off. */
export function resolveCacheRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = String(env.SEEK2MP4_CACHE_DIR ?? '').trim();
  if (/^(0|off|false|no|none)$/i.test(v)) return null;
  if (v) return path.resolve(v);
  const base = env.LOCALAPPDATA
    || (process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Local')
      : (env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')));
  return path.join(base, 'seek2mp4', 'chromium-cache');
}

const heldLockTokens = new Set<string>();

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function createLockFile(lockPath: string, content: string): boolean {
  try {
    fs.writeFileSync(lockPath, content, { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

function lockIsStale(lockPath: string): boolean {
  try {
    const owner = fs.readFileSync(lockPath, 'utf8');
    const pid = Number(owner.split(':')[0]);
    // An empty lock is still being written by its creator; only old garbage is stale.
    if (!(pid > 0)) return Date.now() - fs.statSync(lockPath).mtimeMs > 10_000;
    // Otherwise it is stale when its process is gone, or when it names this process but no
    // render here holds it (left by a crash).
    return pid === process.pid ? !heldLockTokens.has(owner) : !pidAlive(pid);
  } catch {
    return false;
  }
}

function tryLock(root: string, lockPath: string): string | null {
  const token = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
  let locked = createLockFile(lockPath, token);
  if (!locked && lockIsStale(lockPath)) {
    // Reclaim under a short-lived mutex: without it, two processes reclaiming the same stale
    // lock could each delete it, and one could delete the other's fresh lock.
    const mutex = path.join(root, 'reclaim.lock');
    if (createLockFile(mutex, String(process.pid))) {
      try {
        if (lockIsStale(lockPath)) {
          try { fs.unlinkSync(lockPath); } catch {}
          locked = createLockFile(lockPath, token);
        }
      } finally {
        try { fs.unlinkSync(mutex); } catch {}
      }
    } else if (lockIsStale(mutex)) {
      try { fs.unlinkSync(mutex); } catch {}  // Left by a crash; the next render can reclaim.
    }
  }
  if (!locked) return null;
  heldLockTokens.add(token);
  return token;
}

export interface CacheLease {
  dir: string;
  readonly lockPath: string;
  readonly rand: string;
  /** Reassigns lock ownership from this Node process to a spawned child PID so back-to-back renders never reclaim it while the child is still running. */
  transferToPid(pid: number): string;
  release(): void;
}

/**
 * Windows: whether a process still has files of a cache set open. A render's Electron can exit while
 * its network service keeps the HTTP cache open a moment longer; a render that takes that set then
 * cannot create its cache, and every http(s) load of the page fails with ERR_FAILED. Windows refuses to
 * rename a folder while a file in it is open. Only called on a set whose lock this process holds.
 */
export function cacheSetInUse(dir: string, platform: string = process.platform): boolean {
  if (platform !== 'win32' || !fs.existsSync(dir)) return false;
  const probe = `${dir}.check-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(dir, probe);
  } catch {
    return true;
  }
  try {
    fs.renameSync(probe, dir);
  } catch {
    try { fs.rmSync(probe, { recursive: true, force: true }); } catch {} // a cache: starting empty is fine
  }
  return false;
}

/** Locks the first free cache set under root, or returns null if none is free. */
export function acquireCacheSet(root: string): CacheLease | null {
  try {
    fs.mkdirSync(root, { recursive: true });
  } catch {
    return null;
  }
  for (let i = 0; i < MAX_CACHE_SETS; i++) {
    const lockPath = path.join(root, `set-${i}.lock`);
    const initialToken = tryLock(root, lockPath);
    if (!initialToken) continue;
    if (cacheSetInUse(path.join(root, `set-${i}`))) {
      heldLockTokens.delete(initialToken);
      try { if (fs.readFileSync(lockPath, 'utf8') === initialToken) fs.unlinkSync(lockPath); } catch {}
      continue;
    }
    let token: string = initialToken;
    const rand = token.slice(token.indexOf(':') + 1);
    let released = false;
    return {
      dir: path.join(root, `set-${i}`),
      lockPath,
      rand,
      transferToPid: (pid: number): string => {
        if (released || !(pid > 0)) return token;
        const nextToken = `${pid}:${rand}`;
        try {
          if (fs.readFileSync(lockPath, 'utf8') === token) {
            fs.writeFileSync(lockPath, nextToken);
            heldLockTokens.delete(token);
            token = nextToken;
          }
        } catch {}
        return token;
      },
      release: () => {
        if (released) return;
        released = true;
        heldLockTokens.delete(token);
        try {
          if (fs.readFileSync(lockPath, 'utf8') === token) fs.unlinkSync(lockPath);
        } catch {}
      }
    };
  }
  return null;
}

/**
 * Links the cache folders of a fresh Electron profile (userDataDir) to a cache set. Slot
 * partitions are named 'persist:seek2mp4-slot-<id>' and get one partition cache each, by
 * position, so a set used by a single-slot process always reuses part-0.
 */
export function linkProfileCaches(userDataDir: string, setDir: string, slotIds: number[]): boolean {
  const link = (linkPath: string, target: string) => {
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(target, linkPath, 'junction');
  };
  try {
    for (const name of PROFILE_CACHE_DIRS) link(path.join(userDataDir, name), path.join(setDir, name));
    slotIds.forEach((slotId, pos) => {
      const partition = path.join(userDataDir, 'Partitions', `seek2mp4-slot-${slotId}`);
      for (const name of PARTITION_CACHE_DIRS) {
        link(path.join(partition, name), path.join(setDir, `part-${pos}`, name));
      }
    });
    return true;
  } catch {
    return false;
  }
}
