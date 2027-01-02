import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  arcBuilt,
  arcKey,
  arcPlan,
  cpuBackendArgs,
  CPU_BACKEND_GPU_WEBGL_ARGS,
  findLinuxGpuWebgl,
  findArcDevice,
  findVaapiDevice,
  electronDir,
  electronLaunchArgs,
  electronSpawnEnv,
  electronRuntimeStatus,
  ensureElectronRuntime,
  GPU_RASTER_ARGS,
  killProcessTree,
  macGpuCapture,
  resolveBackend,
  packageRoot,
  resolveElectronBinary,
  resolveFfmpeg,
  spawnGroupOptions,
  swiftShaderEnv,
  waitProcessGroupsExit
} from './env.js';
import { checkArc } from './arc-check.js';
import { directAmfStartFailed, getGpuCapabilities, getGpuFingerprint, invalidateGpuCapsCache, mediaFoundationStartFailed, nativeAmfEncoder, nativeMfEncoder, nativeVtStatus, probeAmf, probeNvenc, probeProresVideotoolbox, probeQsv, probeVaapi, type GpuCapabilities } from './index.js';

const EVENT_PREFIX = '__SEEK2MP4_EVENT__ ';
const MIN_NODE = [22, 12] as const;


/**
 * Windows session of this process, or null when unknown. Session 0 holds services and SSH logons:
 * it has no desktop, and Chromium there may not reach the GPU.
 */
function windowsSessionId(): number | null {
  if (process.platform !== 'win32') return null;
  try {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${process.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const fields = String(r.stdout || '').trim().split('","');
    const n = Number(String(fields[3] || '').replace(/"/g, ''));
    return Number.isInteger(n) ? n : null;
  } catch {
    return null;
  }
}

export interface SetupOptions {
  ffmpegPath?: string;
  /** Progress lines (Electron download heartbeat). Default: stdout. */
  log?: (line: string) => void;
}

function nodeVersionOk(): boolean {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

// Install commands for the tools setup may ask for, per platform. All need the user's consent.
function installHint(tool: 'node' | 'ffmpeg'): { command: string; scope: string; undo?: string } {
  if (process.platform === 'win32') {
    return tool === 'node'
      ? { command: 'winget install --id OpenJS.NodeJS.LTS -e', scope: 'Installs or upgrades Node.js for the whole user account' }
      : { command: 'winget install --id Gyan.FFmpeg -e', scope: 'Installs ffmpeg for the whole user account and adds it to PATH (open a new terminal afterwards)', undo: 'winget uninstall --id Gyan.FFmpeg -e' };
  }
  if (process.platform === 'darwin') {
    return tool === 'node'
      ? { command: 'brew install node@22', scope: 'Installs Node.js 22 with Homebrew' }
      : { command: 'brew install ffmpeg', scope: 'Installs ffmpeg with Homebrew', undo: 'brew uninstall ffmpeg' };
  }
  return tool === 'node'
    ? { command: 'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs', scope: 'Installs Node.js 22 system-wide from NodeSource (Debian/Ubuntu; use your distro\'s package manager elsewhere)' }
    : { command: 'sudo apt-get install -y ffmpeg', scope: 'Installs ffmpeg system-wide (Debian/Ubuntu; use your distro\'s package manager elsewhere)', undo: 'sudo apt-get remove -y ffmpeg' };
}

/**
 * Chromium's runtime libraries, by Debian/Ubuntu package (libgtk-3-0 pulls in ATK, Cairo, Pango and
 * the X11 client libraries). Bare cloud images (Colab, Docker slim, CI runners) often lack them.
 * Ubuntu 24.04 renamed some packages with a t64 suffix, so try that set if the first one fails.
 */
const ELECTRON_LINUX_PACKAGES = 'libnss3 libgtk-3-0 libgbm1 libasound2 libxkbcommon0 libdrm2';
const ELECTRON_LINUX_PACKAGES_T64 = 'libnss3 libgtk-3-0t64 libgbm1 libasound2t64 libxkbcommon0 libdrm2';

export function electronLibraryFix(stderr: string, platform: NodeJS.Platform = process.platform): SetupFix | null {
  if (platform !== 'linux') return null;
  const m = /error while loading shared libraries: (\S+?):/.exec(stderr);
  if (!m) return null;
  return {
    command: `sudo apt-get install -y ${ELECTRON_LINUX_PACKAGES} || sudo apt-get install -y ${ELECTRON_LINUX_PACKAGES_T64}`,
    consent: true,
    scope: `Electron cannot start: ${m[1]} is missing. Installs the shared libraries Chromium needs, system-wide (Debian/Ubuntu; on Colab drop "sudo").`,
    tradeoff: 'About 50-100 MB of system libraries; nothing else changes.'
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function indent(text: string): string {
  return text.split('\n').map((l) => '        ' + l).join('\n');
}

function ffmpegEncoders(ffmpegBin: string): {
  version: string;
  x264: boolean;
  nvencListed: boolean;
  qsvListed: boolean;
  vaapiListed: boolean;
  proresVtListed: boolean;
  amfListed: boolean;
} {
  const ver = spawnSync(ffmpegBin, ['-hide_banner', '-version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const enc = spawnSync(ffmpegBin, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const version = (ver.stdout || '').split(/\r?\n/)[0]?.replace(/\s*Copyright.*$/, '').replace(/^ffmpeg version /, '').trim() || 'unknown version';
  const list = enc.stdout || '';
  return {
    version,
    x264: /\blibx264\b/.test(list),
    nvencListed: /\bh264_nvenc\b/.test(list),
    qsvListed: /\bh264_qsv\b/.test(list),
    vaapiListed: /\bh264_vaapi\b/.test(list),
    proresVtListed: /\bprores_videotoolbox\b/.test(list),
    amfListed: /\bh264_amf\b/.test(list)
  };
}

// Launches one offscreen Electron worker in probe mode: it creates the WebGL2 accumulator,
// reports the GPU renderer string and exits, without loading a page or encoding.
function probeGpu(electronBin: string, backend = resolveBackend(), override?: { args: string[]; env: Record<string, string> }): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-setup-'));
  const cfgPath = path.join(tmpDir, 'probe.json');
  const userDataDir = path.join(tmpDir, 'ud');
  fs.mkdirSync(userDataDir, { recursive: true });
  const chromiumArgs = override?.args ?? (backend === 'cpu' ? cpuBackendArgs() : GPU_RASTER_ARGS);
  fs.writeFileSync(cfgPath, JSON.stringify({
    probeEnvOnly: true,
    backend,
    W: 16,
    H: 16,
    sub: 1,
    chromiumArgs,
    userDataDir,
    parentPid: process.pid
  }));

  return new Promise<string>((resolve, reject) => {
    const proc = spawn(electronBin, [...electronLaunchArgs(backend), path.join(electronDir(), 'worker.cjs')], {
      env: electronSpawnEnv({ ...swiftShaderEnv(chromiumArgs), ...(override?.env || {}), SEEK2MP4_CFG: cfgPath }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...spawnGroupOptions()
    });
    let out = '';
    let stderr = '';
    let settled = false;
    const finish = (err: Error | null, renderer?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // On POSIX kill the whole process group even after the leader exited: Chromium helpers can
      // outlive it and keep writing into userDataDir, so wait for them before removing tmpDir.
      if (proc.pid && (proc.exitCode === null || process.platform !== 'win32')) killProcessTree(proc.pid);
      void waitProcessGroupsExit(proc.pid ? [proc.pid] : []).finally(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        if (err) reject(err);
        else resolve(renderer || '');
      });
    };
    const timer = setTimeout(() => finish(new Error('GPU probe timed out after 60s')), 60000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      for (const line of out.split(/\r?\n/)) {
        if (!line.startsWith(EVENT_PREFIX)) continue;
        try {
          const ev = JSON.parse(line.slice(EVENT_PREFIX.length));
          if (ev.type === 'env') finish(null, String(ev.gpuRenderer || ''));
          else if (ev.type === 'error') finish(new Error(String(ev.message)));
        } catch {}
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    proc.on('error', (err) => finish(err));
    proc.on('exit', (code) => {
      // Give a trailing stdout chunk a moment to arrive before reporting a silent exit.
      setTimeout(() => finish(new Error(
        `Electron exited with code ${code} before reporting a GPU${stderr.trim() ? ': ' + stderr.trim().slice(-500) : ''}`
      )), 200);
    });
  });
}


// ---------------------------------------------------------------------------------------------
// Setup checks, setup state and render preflight.
//
// Rule: `setup` does on its own only what stays inside this seek2mp4 install and has no trade-off
// (download the Electron runtime, probe the GPU, render a short self-test, write the state file).
// Anything that changes the machine or trades something away is reported as a check with a `fix`
// marked `consent: true`; the user (or their AI agent, after explaining the trade-off) runs it.
// ---------------------------------------------------------------------------------------------

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface SetupFix {
  /** Command that applies the fix. */
  command: string;
  /** True when the user must agree first (changes the machine or trades something away). */
  consent: boolean;
  /** What the command changes. */
  scope: string;
  /** How to undo it, when it can be undone. */
  undo?: string;
  /** What the user gives up or should know before agreeing. */
  tradeoff: string;
}

export interface SetupCheck {
  id: 'node' | 'electron' | 'gpu' | 'gpu-adapter' | 'nvenc' | 'encoder' | 'nvof' | 'ffmpeg' | 'self-test' | 'zero-copy';
  status: CheckStatus;
  summary: string;
  detail?: string;
  fix?: SetupFix;
}

export interface SetupReport {
  ok: boolean;
  checks: SetupCheck[];
  statePath: string;
}

interface SetupState {
  v: 1;
  packageVersion: string;
  electronVersion: string;
  gpuRenderer: string;
  nvidiaGpus: string[];
  nvenc: boolean;
  nvof: boolean;
  ffmpeg: string | null;
  checkedAt: string;
  /** Hardware/driver fingerprint for reusing cached gpuCaps without a ~230 ms live D3D11/NVENC/NVML probe. */
  gpuKey?: string;
  /** Cached output of getGpuCapabilities() from setup (without SEEK2MP4_NVENC_ENGINES override). */
  gpuCaps?: GpuCapabilities;
  /** ffmpeg hardware-encoder probes from setup, so each render skips ~3 trial encodes (~120 ms). */
  encoderProbe?: EncoderProbeCache;
  /** NVIDIA driver build (findNvidiaWebgl().key) whose WebGL setup verified for the Linux CPU backend. */
  cpuWebglKey?: string;
  /** Linux zero-copy environment fingerprint (arcKey(device)) verified by setup. */
  arcKey?: string;
}

interface EncoderProbeCache {
  key: string;
  nvenc: boolean;
  qsv: boolean;
  amf: boolean;
  vaapi?: boolean;
  proresVt?: boolean;
}

/**
 * Identifies what the hardware-encoder probes depend on: the ffmpeg binary itself and the GPU driver.
 * Windows: the GPU fingerprint (adapter + driver version). Linux: whether NVIDIA or DRI render nodes
 * exist, so installing a driver or passing a GPU later invalidates a cached probe.
 */
export function encoderProbeKey(ffmpegBin: string): string {
  const st = fs.statSync(ffmpegBin);
  const driver = process.platform === 'win32'
    ? getGpuFingerprint()
    : `nvidiactl=${fs.existsSync('/dev/nvidiactl') ? 1 : 0},dri=${findVaapiDevice() || ''}`;
  return JSON.stringify([path.resolve(ffmpegBin), st.size, Math.floor(st.mtimeMs), driver]);
}

/**
 * Hardware-encoder availability recorded by the last successful setup for this exact ffmpeg binary
 * and GPU driver, or null (probe live). SEEK2MP4_ENCODER_PROBE_CACHE=0 always probes live.
 */
export function readCachedEncoderProbe(ffmpegBin: string): {
  nvenc: boolean;
  qsv: boolean;
  amf: boolean;
  vaapi?: boolean;
  proresVt?: boolean;
} | null {
  if (process.env.SEEK2MP4_ENCODER_PROBE_CACHE === '0') return null;
  try {
    const state = JSON.parse(fs.readFileSync(setupStatePath(), 'utf8')) as SetupState;
    if (state.v !== 1 || state.packageVersion !== packageVersion()) return null;
    const c = state.encoderProbe;
    if (!c || typeof c.key !== 'string' || c.key !== encoderProbeKey(ffmpegBin)) return null;
    return {
      nvenc: c.nvenc === true,
      qsv: c.qsv === true,
      amf: c.amf === true,
      ...(typeof c.vaapi === 'boolean' ? { vaapi: c.vaapi } : {}),
      ...(typeof c.proresVt === 'boolean' ? { proresVt: c.proresVt } : {})
    };
  } catch {
    return null;
  }
}

/** True when the last successful setup verified NVIDIA WebGL with this exact driver build. */
export function isCpuWebglVerified(key: string): boolean {
  try {
    const state = JSON.parse(fs.readFileSync(setupStatePath(), 'utf8')) as SetupState;
    return state.v === 1 && state.packageVersion === packageVersion() && state.cpuWebglKey === key;
  } catch {
    return false;
  }
}

/** True when the last successful setup verified Linux zero-copy rendering with this arcKey (GPU, kernel, DISPLAY, drivers, helpers); a change means run setup again. */
export function isArcVerified(key: string): boolean {
  if (!key) return false;
  try {
    const state = JSON.parse(fs.readFileSync(setupStatePath(), 'utf8')) as SetupState;
    return state.v === 1 && state.packageVersion === packageVersion() && state.arcKey === key;
  } catch {
    return false;
  }
}

export function writeSetupState(state: SetupState, statePath: string = setupStatePath(), atomicOnly = false): boolean {
  let tmp: string | undefined;
  try {
    const dir = path.dirname(statePath);
    fs.mkdirSync(dir, { recursive: true });
    tmp = path.join(dir, `.state-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
    fs.renameSync(tmp, statePath);
    return true;
  } catch {
    if (tmp) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }
  if (atomicOnly) return false; // keeps the state that is there
  // A file in a folder that cannot be written to (SEEK2MP4_SETUP_STATE).
  try {
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
    return true;
  } catch {
    return false;
  }
}

function isValidCachedGpuCaps(c: unknown): c is GpuCapabilities {
  if (!c || typeof c !== 'object') return false;
  const o = c as Record<string, unknown>;
  return (
    typeof o.gpuRenderer === 'string'
    && typeof o.nvencAvailable === 'boolean'
    && typeof o.nvencEngines === 'number'
    && typeof o.nvencEnginesSource === 'string'
    && typeof o.physicalGpus === 'number'
    && typeof o.vramMiB === 'number'
    && typeof o.physicalCores === 'number'
    && typeof o.nvofAvailable === 'boolean'
    && typeof o.nvofApiVersion === 'string'
    && typeof o.adapterVendorId === 'number'
    && typeof o.mfEncoder === 'string'
    && (
      (o.adapterVendorId !== 0x1002 && o.adapterVendorId !== 0x1022)
        ? (o.amfAvailable === undefined || typeof o.amfAvailable === 'boolean')
        : typeof o.amfAvailable === 'boolean'
    )
    && (o.computeFlowAvailable === undefined || typeof o.computeFlowAvailable === 'boolean')
    && (o.opticalFlowSource === undefined || typeof o.opticalFlowSource === 'string')
    && Array.isArray(o.gpus)
  );
}

/**
 * Reads cached GPU capabilities from setup state when version, Electron runtime and hardware/driver
 * fingerprint all match. Returns null on any mismatch or when SEEK2MP4_GPU_CAPS_CACHE=0.
 */
export function readValidatedSetupGpuCaps(): GpuCapabilities | null {
  if (process.env.SEEK2MP4_GPU_CAPS_CACHE === '0') return null;
  let state: SetupState;
  try {
    state = JSON.parse(fs.readFileSync(setupStatePath(), 'utf8')) as SetupState;
  } catch {
    return null;
  }
  if (state.v !== 1 || state.packageVersion !== packageVersion()) return null;
  const rt = electronRuntimeStatus();
  if (!rt.installed || state.electronVersion !== rt.version) return null;
  if (typeof state.gpuKey !== 'string' || !state.gpuKey || !isValidCachedGpuCaps(state.gpuCaps)) return null;
  const fp = getGpuFingerprint();
  if (!fp || fp !== state.gpuKey) return null;
  return {
    ...state.gpuCaps,
    gpus: state.gpuCaps.gpus.map((g) => ({ ...g }))
  };
}

// The state lives outside the install folder: `npx github:` reinstalls the package in place and
// wiped a state file kept inside it. One file per install folder, because the GPU preference and
// the Electron runtime belong to that install's electron.exe.
function defaultStateDir(): string {
  if (process.env.LOCALAPPDATA || process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'seek2mp4');
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'seek2mp4');
}
const GPU_PREF_KEY = 'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences';

/** Setup state file: `<install>/.seek2mp4-setup.json`, or SEEK2MP4_SETUP_STATE (e.g. for read-only installs). */
export function setupStatePath(): string {
  if (process.env.SEEK2MP4_SETUP_STATE) return process.env.SEEK2MP4_SETUP_STATE;
  const key = createHash('sha256').update(path.resolve(packageRoot()).toLowerCase()).digest('hex').slice(0, 12);
  return path.join(defaultStateDir(), `setup-${key}.json`);
}

export function packageVersion(): string {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(packageRoot(), 'package.json'), 'utf8')).version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

function selfCmd(): string {
  const script = process.argv[1] || '';
  if (!script || script.split(/[\\/]/).includes('node_modules')) return 'seek2mp4';
  const rel = path.relative(process.cwd(), script) || script;
  return `node ${/\s/.test(rel) ? `"${rel}"` : rel}`;
}

function isNvidiaRenderer(renderer: string): boolean {
  return /nvidia/i.test(renderer);
}

// Windows per-app GPU preference ("Settings > System > Display > Graphics"), scoped to one exe.
function readGpuPreference(exe: string): string | null {
  const r = spawnSync('reg', ['query', GPU_PREF_KEY, '/v', exe], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (r.status !== 0) return null;
  const line = (r.stdout || '').split(/\r?\n/).find((l) => /REG_SZ/.test(l));
  return line ? line.replace(/^.*REG_SZ\s+/, '').trim() : null;
}

/**
 * Makes Windows run seek2mp4's own Electron runtime on the high-performance (NVIDIA) GPU on
 * laptops with two GPUs. Only this electron.exe is affected; other apps keep their setting.
 */
export function applyGpuPreference(): string {
  const exe = resolveElectronBinary();
  const prev = readGpuPreference(exe);
  const parts = (prev || '').split(';').map((p) => p.trim()).filter((p) => p && !/^GpuPreference=/i.test(p));
  const value = [...parts, 'GpuPreference=2', ''].join(';');
  const r = spawnSync('reg', ['add', GPU_PREF_KEY, '/v', exe, '/t', 'REG_SZ', '/d', value, '/f'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (r.status !== 0) throw new Error(`Could not set the Windows GPU preference: ${(r.stderr || r.stdout || '').trim()}`);
  return exe;
}

/** Removes the per-app GPU preference that applyGpuPreference() set. */
export function revertGpuPreference(): string {
  const exe = resolveElectronBinary();
  const prev = readGpuPreference(exe);
  if (prev === null) return exe;
  const parts = prev.split(';').map((p) => p.trim()).filter((p) => p && !/^GpuPreference=/i.test(p));
  const r = parts.length === 0
    ? spawnSync('reg', ['delete', GPU_PREF_KEY, '/v', exe, '/f'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    : spawnSync('reg', ['add', GPU_PREF_KEY, '/v', exe, '/t', 'REG_SZ', '/d', [...parts, ''].join(';'), '/f'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (r.status !== 0) throw new Error(`Could not remove the Windows GPU preference: ${(r.stderr || r.stdout || '').trim()}`);
  return exe;
}

// Renders one short frame sequence end to end (Electron + GPU + encoder + muxer) into a temp file.
async function selfTest(ffmpegPath?: string): Promise<{ ms: number; encoder: string }> {
  const { render } = await import('./index.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-selftest-'));
  try {
    const page = path.join(tmpDir, 'page.html');
    fs.writeFileSync(page, '<!doctype html><html><body style="margin:0;background:#111">'
      + '<div id="b" style="position:absolute;width:64px;height:64px;background:#4af"></div>'
      + '<script>window.seek=(t)=>{document.getElementById("b").style.transform="translateX("+(t*200)+"px)"};'
      + 'window.ready=Promise.resolve();</script></body></html>');
    const out = path.join(tmpDir, 'out.mp4');
    // The required self-test is about the CPU backend, whatever SEEK2MP4_ARC or an earlier setup says.
    const res = await render({
      entry: page, output: out, width: 320, height: 180, fps: 30, duration: 1, workers: 1, ffmpegPath,
      arc: 'off'
    } as import('./index.js').InternalRenderOptions);
    if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new Error('self-test produced an empty file');
    return { ms: res.wallMs, encoder: res.encoder };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Prefetches the Electron runtime, checks Node.js, the GPU (and which adapter Chromium renders
 * on), NVENC/NVOF and ffmpeg, renders a 1 s self-test and, when everything needed passes, writes
 * the setup state that `seek2mp4 render` checks before rendering.
 */
export async function runSetup(options: SetupOptions = {}): Promise<SetupReport> {
  const log = options.log ?? ((l: string) => console.log(l));
  const checks: SetupCheck[] = [];
  const self = selfCmd();
  const statePath = setupStatePath();

  checks.push(nodeVersionOk()
    ? { id: 'node', status: 'ok', summary: `Node.js ${process.versions.node}` }
    : {
        id: 'node', status: 'warn',
        summary: `Node.js ${process.versions.node}: Electron 45 expects >= ${MIN_NODE.join('.')}`,
        fix: { ...installHint('node'), consent: true, tradeoff: 'Other Node.js projects on this machine will also use the new version.' }
      });

  let electronBin = '';
  try {
    const downloaded = await ensureElectronRuntime((l) => log('        ' + l.replace(/^seek2mp4: /, '')));
    electronBin = resolveElectronBinary();
    checks.push({ id: 'electron', status: 'ok', summary: `Electron runtime ${downloaded ? 'downloaded' : 'already installed'}`, detail: electronBin });
  } catch (err) {
    checks.push({ id: 'electron', status: 'fail', summary: 'Electron runtime could not be downloaded', detail: errorMessage(err) });
  }

  const backend = resolveBackend();
  let caps = getGpuCapabilities({ live: true });
  const gpuKey = getGpuFingerprint({ fresh: true });
  const nvidiaGpus = caps.gpus.map((g) => g.name).filter(Boolean);
  let renderer = '';
  // Linux CPU backend with an NVIDIA or Intel/AMD Mesa driver: try WebGL on the GPU; keep it only
  // if the page really gets a hardware WebGL renderer, otherwise stay on SwiftShader.
  const linuxGpuWebgl = backend === 'cpu' ? findLinuxGpuWebgl() : null;
  let cpuWebglKey: string | undefined;
  let gpuWebglNote = '';
  let metalWebgl = false;
  if (electronBin && linuxGpuWebgl) {
    const label = linuxGpuWebgl.vendor === 'mesa' ? 'Mesa' : 'NVIDIA';
    try {
      const r = await probeGpu(electronBin, backend, { args: CPU_BACKEND_GPU_WEBGL_ARGS, env: linuxGpuWebgl.env });
      if (/swiftshader|llvmpipe|softpipe|^no webgl$/i.test(r) || !r) gpuWebglNote = `${label} WebGL unavailable (got ${r || 'no WebGL'}); using SwiftShader.`;
      else { cpuWebglKey = linuxGpuWebgl.key; renderer = r; }
    } catch (err) {
      gpuWebglNote = `${label} WebGL failed to start (${errorMessage(err).slice(0, 200)}); using SwiftShader.`;
    }
  }
  if (electronBin) {
    try {
      if (!cpuWebglKey) renderer = await probeGpu(electronBin, backend);
      metalWebgl = backend === 'cpu' && !cpuWebglKey && /\bMetal\b/i.test(renderer);
      const gpuVendorLabel = linuxGpuWebgl?.vendor === 'mesa' ? 'Mesa' : 'NVIDIA';
      checks.push(backend === 'cpu' && metalWebgl && macGpuCapture()
        ? {
            id: 'gpu', status: 'ok',
            summary: `macOS GPU capture: Metal compositing, WebGL on ${renderer}`,
            detail: 'Chromium composites on Metal and each frame is read from its IOSurface in unified memory '
              + '(electron/mac-iosurface.node); YUV conversion and libx264 run on the CPU. SEEK2MP4_MAC_GPU=0 composites on the CPU instead; '
              + '--encoder vt encodes on the media engine (opt-in: auto keeps libx264 so output stays byte-identical). --nvof and --atlas are unavailable.'
          }
        : backend === 'cpu'
        ? {
            id: 'gpu', status: 'warn',
            summary: `Portable CPU backend: CPU compositing, WebGL on ${cpuWebglKey || metalWebgl ? renderer : 'SwiftShader (software)'}`,
            detail: process.platform === 'win32'
              ? 'SEEK2MP4_BACKEND=cpu is set. Unset it to use the Direct3D 11 GPU path, which is several times faster.'
              : (metalWebgl
                ? `${process.platform} has no Direct3D 11, so pages are composited on the CPU; WebGL runs on the GPU through Metal. `
                : cpuWebglKey
                ? `${process.platform} has no Direct3D 11, so pages are composited on the CPU; WebGL runs on the ${gpuVendorLabel} GPU (${linuxGpuWebgl?.libDir}). `
                : `${process.platform} has no Direct3D 11, so pages are composited on the CPU (WebGL through SwiftShader). `)
                + 'Renders work everywhere but are several times slower than the Windows GPU path; --nvof and --atlas are unavailable.'
                + (gpuWebglNote ? ' ' + gpuWebglNote : '')
          }
        : { id: 'gpu', status: 'ok', summary: `GPU ${renderer}` });
    } catch (err) {
      const libFix = electronLibraryFix(errorMessage(err));
      checks.push({
        id: 'gpu', status: 'fail',
        summary: libFix
          ? 'Electron could not start: system libraries are missing'
          : backend === 'cpu' ? 'Electron could not start for the CPU backend' : 'No usable hardware GPU in Electron',
        detail: errorMessage(err)
          + (backend === 'gpu'
            ? (windowsSessionId() === 0
              ? '\nThis runs in Windows session 0 (an SSH logon or a service), which has no desktop: Chromium cannot reach the GPU there.'
                + ' Run setup and renders in the logged-on desktop session (for example through a scheduled task that runs only when the user is logged on),'
                + ' or set SEEK2MP4_BACKEND=cpu to render on the CPU (several times slower).'
              : '\nNo GPU? Set SEEK2MP4_BACKEND=cpu to render on the CPU instead (several times slower).')
            : ''),
        ...(libFix ? { fix: libFix } : {})
      });
    }
  }

  // Laptops with an integrated GPU + NVIDIA: Windows may start Electron on the integrated GPU,
  // which silently loses NVENC, NVOF and NVDEC.
  const exe = electronBin;
  const pref = exe ? readGpuPreference(exe) : null;
  const gpuFix: SetupFix = {
    command: `${self} setup --apply gpu-preference`,
    consent: true,
    scope: `Sets the Windows graphics preference of seek2mp4's own Electron runtime (${exe || 'electron.exe'}) to "High performance". No other app changes.`,
    undo: `${self} setup --revert gpu-preference`,
    tradeoff: 'Renders use the NVIDIA GPU: much faster, but it draws more power (shorter battery life while rendering).'
  };
  if (renderer && nvidiaGpus.length > 0 && !isNvidiaRenderer(renderer)) {
    checks.push({
      id: 'gpu-adapter', status: 'fail',
      summary: `Electron renders on "${renderer}", not on the NVIDIA GPU (${nvidiaGpus.join(', ')})`,
      detail: 'Direct NVENC, NVOF and NVDEC need Chromium and seek2mp4 on the NVIDIA GPU.'
        + (pref ? ` Current Windows preference for this exe: "${pref}".` : ''),
      fix: gpuFix
    });
  } else if (renderer && nvidiaGpus.length > 0) {
    checks.push({ id: 'gpu-adapter', status: 'ok', summary: 'Electron renders on the NVIDIA GPU' });
  }

  // Encoder the native engine drives itself (frames stay on the GPU, no ffmpeg): Direct NVENC, or
  // QuickSync / AMF through Direct AMF or Media Foundation.
  const mfKind = backend === 'cpu' || caps.nvencAvailable ? null : nativeMfEncoder(caps);
  const usingDirectAmf = mfKind === 'amf' && nativeAmfEncoder(caps);
  const directEncode = backend !== 'cpu' && (caps.nvencAvailable || mfKind !== null);
  if (backend === 'cpu') {
    // Encoding goes through ffmpeg; the ffmpeg check below reports which encoders it has.
    // --encoder vt is the exception: electron/mac-vt.node encodes on the media engine without ffmpeg.
    // It is not in the npm package (node scripts/build-mac-vt.mjs builds it), so setup only checks it
    // once it was built, with the same probe render() uses.
    if (process.platform === 'darwin' && fs.existsSync(path.join(electronDir(), 'mac-vt.node'))) {
      const vt = nativeVtStatus();
      checks.push(vt.ok
        ? { id: 'encoder', status: 'ok', summary: '--encoder vt: VideoToolbox on the media engine (electron/mac-vt.node; ffmpeg not needed)' }
        : { id: 'encoder', status: 'warn', summary: `--encoder vt will not work: ${vt.reason}` });
    }
  } else if (mfKind) {
    checks.push({
      id: 'encoder', status: 'ok',
      summary: usingDirectAmf
        ? 'Direct AMF (amfrt64.dll; frames stay on the GPU; ffmpeg not needed)'
        : `Direct ${mfKind === 'qsv' ? 'QuickSync' : 'AMF'} through Media Foundation: ${caps.mfEncoder} (frames stay on the GPU; ffmpeg not needed)`
    });
  } else if (caps.nvencAvailable) {
    checks.push({ id: 'nvenc', status: 'ok', summary: `Direct NVENC: ${caps.nvencEngines} engine${caps.nvencEngines === 1 ? '' : 's'}` });
    checks.push(caps.nvofAvailable
      ? { id: 'nvof', status: 'ok', summary: `NVIDIA Optical Flow (--nvof) API ${caps.nvofApiVersion || 'ok'}` }
      : { id: 'nvof', status: 'warn', summary: 'NVIDIA Optical Flow not available: --nvof will not work (needs RTX 20 series or newer and a current driver)' });
  } else {
    checks.push({
      id: 'nvenc', status: 'warn',
      summary: 'No direct GPU encoder: encoding goes through ffmpeg (Intel QuickSync, AMD AMF or libx264), which copies every frame'
        + ' to the CPU and is slower than Direct NVENC, Direct QuickSync or Direct AMF',
      detail: nvidiaGpus.length > 0 ? 'An NVIDIA GPU is present: update the NVIDIA driver from https://www.nvidia.com/Download/index.aspx' : undefined
    });
  }

  // ffmpeg is only needed without Direct NVENC (or for --encoder qsv|amf|x264).
  let ffmpegBin: string | null = null;
  let encoderProbe: EncoderProbeCache | undefined;
  const ffmpegFix: SetupFix = {
    ...installHint('ffmpeg'),
    consent: true,
    tradeoff: directEncode
      ? `Optional on this machine: only needed for --encoder ${mfKind ? 'x264 or SEEK2MP4_MF=0' : 'qsv|amf|x264'}.`
      : 'Required on this machine: without Direct NVENC, Direct QuickSync or Direct AMF every render encodes through ffmpeg.'
  };
  try {
    const bin = resolveFfmpeg(options.ffmpegPath);
    const { version, x264, nvencListed, qsvListed, vaapiListed, proresVtListed, amfListed } = ffmpegEncoders(bin);
    const qsv = qsvListed && probeQsv(bin);
    const vaapi = vaapiListed && probeVaapi(bin);
    const proresVt = proresVtListed && probeProresVideotoolbox(bin);
    const amf = amfListed && probeAmf(bin);
    const nvenc = nvencListed && probeNvenc(bin);
    try { encoderProbe = { key: encoderProbeKey(bin), nvenc, qsv, amf, vaapi, proresVt }; } catch {}
    const encParts = [
      `h264_nvenc ${nvenc ? 'yes' : 'no'}`,
      `h264_qsv ${qsv ? 'yes' : 'no'}`,
      ...(process.platform === 'linux' ? [`h264_vaapi ${vaapi ? 'yes' : 'no'}`] : []),
      ...(process.platform === 'darwin' ? [`prores_videotoolbox ${proresVt ? 'yes' : 'no'}`] : []),
      `h264_amf ${amf ? 'yes' : 'no'}`,
      `libx264 ${x264 ? 'yes' : 'no'}`
    ];
    const encoders = encParts.join(', ');
    if (!x264 && !nvenc && !qsv && !vaapi && !amf) {
      checks.push({
        id: 'ffmpeg', status: directEncode ? 'warn' : 'fail',
        summary: `ffmpeg ${version} has no working H.264 encoder`, detail: `${bin}\nUse a full build such as gyan.dev "release essentials".`, fix: ffmpegFix
      });
    } else {
      ffmpegBin = bin;
      checks.push({ id: 'ffmpeg', status: 'ok', summary: `ffmpeg ${version}`, detail: `${bin}\nencoders: ${encoders}` });
    }
  } catch (err) {
    checks.push(directEncode
      ? {
          id: 'ffmpeg', status: 'warn', fix: ffmpegFix,
          summary: mfKind
            ? 'ffmpeg not found (optional with Media Foundation encoding; needed only for --encoder x264 or SEEK2MP4_MF=0)'
            : 'ffmpeg not found (optional with Direct NVENC; needed only for --encoder qsv|amf|x264)'
        }
      : { id: 'ffmpeg', status: 'fail', summary: 'ffmpeg not found (required without NVIDIA NVENC)', detail: errorMessage(err), fix: ffmpegFix });
  }

  const blocking = checks.some((c) => c.status === 'fail');
  if (!blocking) {
    try {
      const prevWebgl = process.env.SEEK2MP4_CPU_WEBGL;
      if (cpuWebglKey && linuxGpuWebgl && prevWebgl === undefined) process.env.SEEK2MP4_CPU_WEBGL = linuxGpuWebgl.vendor;
      let t: { ms: number; encoder: string };
      try {
        t = await selfTest(options.ffmpegPath);
      } finally {
        if (prevWebgl === undefined) delete process.env.SEEK2MP4_CPU_WEBGL;
      }
      const amfFailed = usingDirectAmf && directAmfStartFailed();
      const mfFailed = mfKind !== null && mediaFoundationStartFailed();
      if (amfFailed) caps = { ...caps, amfAvailable: false };
      if (mfFailed) caps = { ...caps, mfEncoder: '' };
      if (amfFailed || mfFailed) {
        // Saved with the capabilities, so renders on this machine skip broken encoders at once.
        const check = checks.find((c) => c.id === 'encoder');
        if (check) {
          check.status = 'warn';
          check.summary = (mfFailed || !caps.mfEncoder)
            ? `${amfFailed ? 'Direct AMF and ' : ''}${caps.mfEncoder || 'Media Foundation encoder'} could not start: encoding goes through ffmpeg (${t.encoder}), which is slower. Updating the GPU driver may fix it; then run setup again.`
            : `Direct AMF could not start: encoding through Media Foundation (${caps.mfEncoder}) instead. Updating the GPU driver may fix it; then run setup again.`;
        }
      }
      checks.push({ id: 'self-test', status: 'ok', summary: `Rendered a 1 s self-test in ${(t.ms / 1000).toFixed(2)} s (${t.encoder})` });
    } catch (err) {
      checks.push({ id: 'self-test', status: 'fail', summary: 'Self-test render failed', detail: errorMessage(err) });
    }
  }

  const ok = !checks.some((c) => c.status === 'fail');
  if (ok) {
    const state: SetupState = {
      v: 1,
      packageVersion: packageVersion(),
      electronVersion: electronRuntimeStatus().version,
      gpuRenderer: renderer,
      nvidiaGpus,
      nvenc: caps.nvencAvailable,
      nvof: caps.nvofAvailable,
      ffmpeg: ffmpegBin,
      checkedAt: new Date().toISOString(),
      ...(gpuKey && !process.env.SEEK2MP4_NVENC_ENGINES ? { gpuKey, gpuCaps: caps } : {}),
      ...(encoderProbe ? { encoderProbe } : {}),
      ...(cpuWebglKey ? { cpuWebglKey } : {})
    };

    const hasArc = arcBuilt() || arcBuilt(undefined, true);
    if (process.platform === 'linux' && backend === 'cpu' && process.env.SEEK2MP4_ARC !== '0' && hasArc) {
      const plan = arcPlan({ oneShot: true, fps: 60, subframes: 1, transparent: false, encoder: 'auto' }, { ...process.env, SEEK2MP4_ARC: '1' });
      if (plan && !plan.device) {
        checks.push(replaceSetupState(state, statePath)
          ?? { id: 'zero-copy', status: 'warn', summary: `Zero-copy rendering is off: ${plan.reason}` });
      } else if (plan?.device) {
        checks.push(await verifyAndSaveArcState({
          state,
          statePath,
          device: plan.device,
          check: () => checkArc({ ffmpegPath: options.ffmpegPath, device: plan.device as string })
        }));
      }
    } else {
      // Only an install that has the helper can have an older approval to lose.
      const unsaved = hasArc ? replaceSetupState(state, statePath) : (writeSetupState(state, statePath), null);
      if (unsaved) checks.push(unsaved);
    }
  } else {
    invalidateGpuCapsCache();
    try { fs.rmSync(statePath, { force: true }); } catch {}
  }
  return { ok, checks, statePath };
}

/** Writes a state without a zero-copy approval; returns what to report when that fails, after trying to remove the old file. */
export function replaceSetupState(state: SetupState, statePath: string): SetupCheck | null {
  if (writeSetupState(state, statePath)) return null;
  let still = '';
  try { fs.rmSync(statePath, { force: true }); } catch { still = ' (set SEEK2MP4_ARC=0 if renders still use it)'; }
  return { id: 'zero-copy', status: 'warn', summary: `Zero-copy rendering is off: the result cannot be saved in ${statePath}${still}` };
}

export async function verifyAndSaveArcState(opts: {
  state: SetupState;
  statePath: string;
  device: string;
  check: () => Promise<import('./arc-check.js').ArcVerdict>;
  getArcKey?: (device: string) => string;
}): Promise<SetupCheck> {
  // '' when renders would by now take another device than the one that was tried.
  const getKey = opts.getArcKey ?? ((d: string) => (findArcDevice() === d ? arcKey(d) : ''));
  const beforeKey = getKey(opts.device);
  const unsaved = replaceSetupState(opts.state, opts.statePath);
  if (unsaved) return unsaved;
  if (!beforeKey) {
    return { id: 'zero-copy', status: 'warn', summary: 'Zero-copy rendering is off: the GPU cannot be identified (no /sys)' };
  }
  try {
    const verdict = await opts.check();
    if (!verdict.ok) {
      return { id: 'zero-copy', status: 'warn', summary: `Zero-copy rendering is off: ${verdict.reason}` };
    }
    const afterKey = getKey(opts.device);
    if (afterKey !== beforeKey) {
      return { id: 'zero-copy', status: 'warn', summary: 'Zero-copy rendering is off: the driver or the helper changed during the check' };
    }
    if (!writeSetupState({ ...opts.state, arcKey: afterKey }, opts.statePath, true)) {
      return { id: 'zero-copy', status: 'warn', summary: `Zero-copy rendering is off: the result cannot be saved in ${opts.statePath}` };
    }
    const ratio = (verdict.cpuMs / verdict.arcMs).toFixed(1);
    const a = (verdict.arcMs / 1000).toFixed(2);
    const b = (verdict.cpuMs / 1000).toFixed(2);
    return {
      id: 'zero-copy',
      status: 'ok',
      summary: `Zero-copy rendering on the GPU: ${ratio}x as fast as the CPU backend on a 4 s test with start-up (${a} s against ${b} s), same picture`,
      detail: 'SEEK2MP4_ARC=0 turns it off. Renders with --subframes, --transparent or another encoder use the CPU backend.'
    };
  } catch (err) {
    const msg = errorMessage(err).split(/\r?\n/, 1)[0];
    return { id: 'zero-copy', status: 'warn', summary: `Zero-copy rendering is off: ${msg}` };
  }
}

/** Back-compatible wrapper: prints the checks and returns true when this machine can render. */
export async function setup(options: SetupOptions = {}): Promise<boolean> {
  const log = options.log ?? ((l: string) => console.log(l));
  const report = await runSetup(options);
  printSetupReport(report, log);
  return report.ok;
}

export function printSetupReport(report: SetupReport, log: (line: string) => void = (l) => console.log(l)): void {
  for (const c of report.checks) {
    log(`  ${c.status.padEnd(4)}  ${c.summary}`);
    if (c.detail) log(indent(c.detail));
    if (c.fix) {
      log(`        fix: ${c.fix.command}`);
      log(`             changes: ${c.fix.scope}`);
      log(`             trade-off: ${c.fix.tradeoff}`);
      if (c.fix.undo) log(`             undo: ${c.fix.undo}`);
    }
  }
}

export class SetupRequiredError extends Error {
  readonly code = 'SETUP_REQUIRED';
}

/**
 * Cheap check run by `seek2mp4 render` before it starts Electron: the setup state exists and
 * still matches this install (seek2mp4 and Electron versions, runtime on disk and, unless
 * `gpu: false`, the NVIDIA GPUs).
 * Throws SetupRequiredError otherwise. SEEK2MP4_SKIP_SETUP_CHECK=1 skips it.
 */
export function checkSetup(options: { gpu?: boolean } = {}): void {
  if (process.env.SEEK2MP4_SKIP_SETUP_CHECK === '1') return;
  const self = selfCmd();
  const fail = (why: string) => {
    throw new SetupRequiredError(`${why} Run "${self} setup" first (it is quick once the runtime is downloaded).`);
  };
  let state: SetupState;
  try {
    state = JSON.parse(fs.readFileSync(setupStatePath(), 'utf8')) as SetupState;
  } catch {
    return fail('seek2mp4 has not been set up on this machine yet.');
  }
  if (state.v !== 1 || state.packageVersion !== packageVersion()) return fail('seek2mp4 was updated since the last setup.');
  const rt = electronRuntimeStatus();
  if (!rt.installed) return fail('The Electron runtime is missing.');
  if (state.electronVersion !== rt.version) return fail('The Electron runtime changed since the last setup.');
  if (options.gpu === false) return;
  if (
    process.env.SEEK2MP4_GPU_CAPS_CACHE !== '0'
    && typeof state.gpuKey === 'string'
    && state.gpuKey
    && isValidCachedGpuCaps(state.gpuCaps)
  ) {
    const fp = getGpuFingerprint();
    if (fp && fp === state.gpuKey) {
      const cachedNames = state.gpuCaps.gpus.map((g) => g.name).filter(Boolean);
      if (cachedNames.join('|') !== (state.nvidiaGpus || []).join('|')) {
        return fail('The NVIDIA GPUs changed since the last setup.');
      }
      return;
    }
  }
  const now = getGpuCapabilities({ live: true }).gpus.map((g) => g.name).filter(Boolean);
  if (now.join('|') !== (state.nvidiaGpus || []).join('|')) return fail('The NVIDIA GPUs changed since the last setup.');
}
