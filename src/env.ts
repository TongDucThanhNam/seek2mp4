import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DITHER_SEED = 1701;

export const CPU_RASTER_ARGS = ['--force-color-profile=srgb', '--disable-lcd-text'];

export const GPU_RASTER_ARGS = [
  ...CPU_RASTER_ARGS,
  '--use-angle=d3d11',
  '--enable-gpu',
  '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization',
  '--enable-accelerated-2d-canvas',
  '--disable-features=StatefulMemoryPressure'
];

/**
 * Chromium switches for the portable CPU backend: software compositing (Chromium's fastest
 * no-GPU path; SwiftShader GPU compositing measured ~10x slower at 1080x1920), with WebGL kept
 * alive through SwiftShader so three.js / PixiJS pages still render.
 */
export const CPU_BACKEND_ARGS = [
  ...CPU_RASTER_ARGS,
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--enable-unsafe-swiftshader',
  '--disable-features=StatefulMemoryPressure'
];

/**
 * CPU backend with an NVIDIA GPU on Linux (Colab T4/L4, cloud VMs): WebGL runs on the GPU through
 * ANGLE's EGL/OpenGL backend while Chromium still composites in software. Measured on a Colab T4,
 * 4 s of 1080x1920@60: a WebGL page 298 s -> ~9 s, three.js 63 s -> 18 s. GPU compositing would be
 * faster still but is not deterministic in offscreen mode there: a WebGL canvas was missing from
 * ~4% of frames; with software compositing every run gave the same bytes.
 */
export const CPU_BACKEND_GPU_WEBGL_ARGS = [
  ...CPU_RASTER_ARGS,
  '--use-gl=angle',
  '--use-angle=gl-egl',
  '--enable-gpu',
  '--ignore-gpu-blocklist',
  '--disable-gpu-compositing',
  '--disable-features=StatefulMemoryPressure'
];

export const CPU_BACKEND_NVIDIA_WEBGL_ARGS = CPU_BACKEND_GPU_WEBGL_ARGS;

/**
 * CPU backend on macOS: SwiftShader cannot start there (ANGLE's Vulkan loader fails, "Internal
 * Vulkan error", and the GPU process exits, so WebGL pages render blank), while every Mac has Metal.
 * WebGL runs on Metal through ANGLE and Chromium still composites in software, as with NVIDIA on
 * Linux. Checked on GitHub's macOS arm64 runners (Apple paravirtual GPU).
 */
export const CPU_BACKEND_METAL_WEBGL_ARGS = [
  ...CPU_RASTER_ARGS,
  '--use-gl=angle',
  '--use-angle=metal',
  '--enable-gpu',
  '--ignore-gpu-blocklist',
  '--disable-gpu-compositing',
  '--disable-features=StatefulMemoryPressure'
];

/**
 * macOS GPU capture: Chromium rasterizes and composites on Metal and paints offscreen into an
 * IOSurface (Electron's shared texture); electron/mac-iosurface.node reads it from unified memory.
 * The worker recognises this mode by --enable-gpu-rasterization on the CPU backend.
 * SEEK2MP4_MAC_GPU=0 goes back to software compositing.
 */
export const MAC_GPU_ARGS = [
  ...CPU_RASTER_ARGS,
  '--use-gl=angle',
  '--use-angle=metal',
  '--enable-gpu',
  '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization',
  '--disable-features=StatefulMemoryPressure'
];

/**
 * Linux zero-copy (SEEK2MP4_ARC=1): Chromium composites with Vulkan and paints into dma-bufs, which
 * electron/arc-acc.cjs hands to a VA-API encoder. The worker recognises this mode by --use-angle=vulkan.
 */
export const ARC_ARGS: string[] = [
  ...CPU_RASTER_ARGS,
  '--use-gl=angle',
  '--use-angle=vulkan',
  '--enable-gpu',
  '--ignore-gpu-blocklist',
  '--enable-gpu-rasterization',
  '--enable-accelerated-2d-canvas',
  '--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan',
  '--disable-features=StatefulMemoryPressure'
];

export interface ArcPlan {
  /** Render node that composites and encodes, or null when the CPU backend renders. */
  device: string | null;
  reason: string;
}

/**
 * Whether a render takes the zero-copy path, or why not; null unless SEEK2MP4_ARC=1 on Linux. This only looks at
 * what is cheap to check: a display without DRI3 or a driver that refuses the frames shows up when
 * the render starts, and render() then falls back to the CPU backend too.
 */
export function arcPlan(
  job: { oneShot?: boolean; fps: number; subframes: number; transparent: boolean; encoder: string },
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  helperDir: string = path.join(packageRoot(), 'native', 'arc')
): ArcPlan | null {
  if (platform !== 'linux' || env.SEEK2MP4_ARC !== '1') return null;
  if (!job.oneShot) return { device: null, reason: 'only render() to an MP4 file uses it' };
  if (job.transparent) return { device: null, reason: 'it has no alpha output' };
  if (job.subframes > 1) return { device: null, reason: 'it has no motion blur' };
  if (!Number.isInteger(job.fps)) return { device: null, reason: 'it needs a whole number of frames per second' };
  if (job.encoder !== 'auto' && job.encoder !== 'vaapi') {
    return { device: null, reason: `--encoder ${job.encoder} was asked for` };
  }
  if (arch !== 'x64') return { device: null, reason: 'it needs Linux x64' };
  if (!fs.existsSync(path.join(helperDir, 'arcenc')) || !fs.existsSync(path.join(helperDir, 'dmabuf.node'))) {
    return { device: null, reason: 'native/arc is not built (bash native/arc/build.sh)' };
  }
  if (!env.DISPLAY) return { device: null, reason: 'it needs an X display with DRI3 (DISPLAY is not set)' };
  const device = findVaapiDevice(env, platform);
  if (!device) return { device: null, reason: 'no VA-API render node is accessible' };
  return { device, reason: '' };
}

export function macGpuCapture(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  return platform === 'darwin' && env.SEEK2MP4_MAC_GPU !== '0' && env.SEEK2MP4_CPU_WEBGL !== 'swiftshader'
    && fs.existsSync(fileURLToPath(new URL('../electron/mac-iosurface.node', import.meta.url)));
}

/**
 * Chromium switches of the CPU backend when WebGL is not moved to an NVIDIA GPU: GPU capture or
 * Metal WebGL on macOS (SEEK2MP4_CPU_WEBGL=swiftshader forces SwiftShader), SwiftShader elsewhere.
 */
export function cpuBackendArgs(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (macGpuCapture(platform, env)) return MAC_GPU_ARGS;
  return platform === 'darwin' && env.SEEK2MP4_CPU_WEBGL !== 'swiftshader' ? CPU_BACKEND_METAL_WEBGL_ARGS : CPU_BACKEND_ARGS;
}

const NVIDIA_EGL = 'libEGL_nvidia.so.0';
const MESA_EGL = 'libEGL_mesa.so.0';
// Where NVIDIA's user-space driver lives: Colab mounts it in /usr/lib64-nvidia, the NVIDIA container
// runtime in /usr/local/nvidia/lib64, distribution packages in the multiarch directory.
const NVIDIA_LIB_DIRS = [
  '/usr/lib64-nvidia', '/usr/local/nvidia/lib64', '/usr/lib/x86_64-linux-gnu', '/usr/lib/aarch64-linux-gnu',
  '/usr/lib64', '/usr/lib'
];
const MESA_LIB_DIRS = [
  '/usr/lib/x86_64-linux-gnu', '/usr/lib/aarch64-linux-gnu', '/lib/x86_64-linux-gnu', '/lib/aarch64-linux-gnu',
  '/usr/lib64', '/usr/lib'
];
const GLVND_VENDOR_DIRS = ['/etc/glvnd/egl_vendor.d', '/usr/share/glvnd/egl_vendor.d'];

export interface NvidiaWebglPlan {
  /** Directory holding the EGL driver library. */
  libDir: string;
  /** Identifies the driver build, so setup's verification is redone after a driver change. */
  key: string;
  /** Environment for the Electron processes (library path and glvnd vendor file when missing). */
  env: Record<string, string>;
  /** EGL driver on Linux: a GPU driver ('nvidia' or 'mesa'), or Mesa's CPU rasterizer ('llvmpipe'). */
  vendor?: 'nvidia' | 'mesa' | 'llvmpipe';
}

export interface LinuxGpuWebglPlan extends NvidiaWebglPlan {
  vendor: 'nvidia' | 'mesa' | 'llvmpipe';
}

/**
 * Finds NVIDIA's EGL driver for the CPU backend on Linux, or null (no NVIDIA device, no driver
 * library, or SEEK2MP4_CPU_WEBGL=swiftshader). Many images ship the driver without registering it
 * with glvnd (Colab lists only Mesa), so a vendor file is written to the temp folder when needed.
 */
export function findNvidiaWebgl(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): LinuxGpuWebglPlan | null {
  if (platform !== 'linux' || env.SEEK2MP4_CPU_WEBGL === 'swiftshader' || env.SEEK2MP4_CPU_WEBGL === 'mesa') return null;
  if (!fs.existsSync('/dev/nvidiactl')) return null;
  const dirs = [...String(env.LD_LIBRARY_PATH || '').split(':').filter(Boolean), ...NVIDIA_LIB_DIRS];
  const libDir = dirs.find((d) => fs.existsSync(path.join(d, NVIDIA_EGL)));
  if (!libDir) return null;
  let key: string;
  try {
    const real = fs.realpathSync(path.join(libDir, NVIDIA_EGL));
    const st = fs.statSync(real);
    key = JSON.stringify([real, st.size, Math.floor(st.mtimeMs)]);
  } catch {
    return null;
  }
  const out: Record<string, string> = { SEEK2MP4_CPU_WEBGL_VENDOR: 'nvidia' };
  const ld = String(env.LD_LIBRARY_PATH || '');
  if (!ld.split(':').includes(libDir)) out.LD_LIBRARY_PATH = ld ? `${libDir}:${ld}` : libDir;
  const registered = GLVND_VENDOR_DIRS.some((d) => {
    try {
      return fs.readdirSync(d).some((f) => /nvidia/i.test(fs.readFileSync(path.join(d, f), 'utf8')));
    } catch {
      return false;
    }
  });
  if (!registered && !env.__EGL_VENDOR_LIBRARY_FILENAMES) {
    try {
      const dir = path.join(os.tmpdir(), 'seek2mp4-egl');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, '10_nvidia.json');
      fs.writeFileSync(file, JSON.stringify({ file_format_version: '1.0.0', ICD: { library_path: NVIDIA_EGL } }));
      out.__EGL_VENDOR_LIBRARY_FILENAMES = file;
    } catch {
      return null;
    }
  }
  return { libDir, key, env: out, vendor: 'nvidia' };
}

/**
 * Finds Mesa's EGL driver for Intel/AMD GPUs on the Linux CPU backend, or null when no accessible
 * DRI render node or libEGL_mesa.so.0 exists (or SEEK2MP4_CPU_WEBGL disables it).
 */
export function findMesaWebgl(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): LinuxGpuWebglPlan | null {
  if (platform !== 'linux' || env.SEEK2MP4_CPU_WEBGL === 'swiftshader' || env.SEEK2MP4_CPU_WEBGL === 'nvidia') return null;
  if (!findVaapiDevice(env, platform)) return null;
  return mesaEglPlan(env, 'mesa', env.SEEK2MP4_CPU_WEBGL === 'mesa');
}

/**
 * Mesa's CPU rasterizer (llvmpipe) for WebGL on machines without a usable GPU, on request only
 * (SEEK2MP4_CPU_WEBGL=llvmpipe). 1.3x to 2.2x faster than SwiftShader on WebGL pages (round 69), and it
 * is forced even when Mesa has a GPU driver, so the bytes do not depend on the GPU. Null without
 * libEGL_mesa.so.0.
 */
export function findLlvmpipeWebgl(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): LinuxGpuWebglPlan | null {
  if (platform !== 'linux' || env.SEEK2MP4_CPU_WEBGL !== 'llvmpipe') return null;
  const plan = mesaEglPlan(env, 'llvmpipe', true);
  if (plan) Object.assign(plan.env, { LIBGL_ALWAYS_SOFTWARE: '1', GALLIUM_DRIVER: 'llvmpipe' });
  return plan;
}

/** Mesa's EGL library and the environment that selects it; `forceMesa` also passes over other registered vendors. */
function mesaEglPlan(env: NodeJS.ProcessEnv, vendor: 'mesa' | 'llvmpipe', forceMesa: boolean): LinuxGpuWebglPlan | null {
  const dirs = [...String(env.LD_LIBRARY_PATH || '').split(':').filter(Boolean), ...MESA_LIB_DIRS];
  const libDir = dirs.find((d) => fs.existsSync(path.join(d, MESA_EGL)));
  if (!libDir) return null;
  let key: string;
  try {
    const real = fs.realpathSync(path.join(libDir, MESA_EGL));
    const st = fs.statSync(real);
    key = JSON.stringify([vendor, real, st.size, Math.floor(st.mtimeMs)]);
  } catch {
    return null;
  }
  const out: Record<string, string> = { SEEK2MP4_CPU_WEBGL_VENDOR: vendor };
  let registeredMesaFile: string | null = null;
  for (const d of GLVND_VENDOR_DIRS) {
    try {
      for (const f of fs.readdirSync(d)) {
        const full = path.join(d, f);
        if (/mesa/i.test(fs.readFileSync(full, 'utf8'))) {
          registeredMesaFile = full;
          break;
        }
      }
      if (registeredMesaFile) break;
    } catch {}
  }
  if (!env.__EGL_VENDOR_LIBRARY_FILENAMES) {
    if (forceMesa && registeredMesaFile) {
      out.__EGL_VENDOR_LIBRARY_FILENAMES = registeredMesaFile;
    } else if (!registeredMesaFile) {
      try {
        const dir = path.join(os.tmpdir(), 'seek2mp4-egl');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, '50_mesa.json');
        fs.writeFileSync(file, JSON.stringify({ file_format_version: '1.0.0', ICD: { library_path: MESA_EGL } }));
        out.__EGL_VENDOR_LIBRARY_FILENAMES = file;
      } catch {
        return null;
      }
    }
  }
  return { libDir, key, env: out, vendor };
}

/**
 * The driver for WebGL on the Linux CPU backend, or null for SwiftShader. NVIDIA is found by itself.
 * Mesa's GPU drivers only on request (SEEK2MP4_CPU_WEBGL=mesa or gpu): they also answer for virtual
 * GPUs (virgl, D3D12 on WSL2), and nobody has shown yet that they give the same bytes twice. Mesa's
 * CPU rasterizer also only on request (llvmpipe): its pixels differ slightly from SwiftShader's.
 */
export function findLinuxGpuWebgl(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): LinuxGpuWebglPlan | null {
  if (platform !== 'linux' || env.SEEK2MP4_CPU_WEBGL === 'swiftshader') return null;
  if (env.SEEK2MP4_CPU_WEBGL === 'llvmpipe') return findLlvmpipeWebgl(env, platform);
  if (env.SEEK2MP4_CPU_WEBGL === 'mesa') return findMesaWebgl(env, platform);
  if (env.SEEK2MP4_CPU_WEBGL === 'nvidia') return findNvidiaWebgl(env, platform);
  if (env.SEEK2MP4_CPU_WEBGL === 'gpu') return findNvidiaWebgl(env, platform) ?? findMesaWebgl(env, platform);
  return findNvidiaWebgl(env, platform);
}

export function findVaapiDevice(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform !== 'linux') return null;
  const explicit = String(env.SEEK2MP4_VAAPI_DEVICE || '').trim();
  if (explicit) {
    try {
      fs.accessSync(explicit, fs.constants.R_OK | fs.constants.W_OK);
      return explicit;
    } catch {
      return null;
    }
  }
  const primary = '/dev/dri/renderD128';
  try {
    fs.accessSync(primary, fs.constants.R_OK | fs.constants.W_OK);
    return primary;
  } catch {}
  try {
    const nodes = fs.readdirSync('/dev/dri')
      .filter((n) => /^renderD\d+$/.test(n))
      .sort();
    for (const node of nodes) {
      const full = path.join('/dev/dri', node);
      try {
        fs.accessSync(full, fs.constants.R_OK | fs.constants.W_OK);
        return full;
      } catch {}
    }
  } catch {}
  return null;
}

/**
 * Which capture backend renders a job:
 * - 'gpu': Windows, Direct3D 11 shared textures (+ NVENC / NVOF when present). The fast path.
 * - 'cpu': everything else (Linux, macOS, cloud VMs, Colab, containers without a GPU), or
 *   SEEK2MP4_BACKEND=cpu anywhere. Electron paints offscreen into a CPU bitmap, JS accumulates
 *   subframes and packs YUV, ffmpeg encodes (h264_nvenc when ffmpeg has it, else libx264).
 */
export type Backend = 'gpu' | 'cpu';

export function resolveBackend(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Backend {
  const v = String(env.SEEK2MP4_BACKEND || '').trim().toLowerCase();
  if (v === 'cpu') return 'cpu';
  if (platform !== 'win32') return 'cpu';
  return 'gpu';
}

/**
 * Switches that must be on Electron's real command line (before the app script): they are read
 * before worker.cjs runs, so app.commandLine.appendSwitch() would be too late for them.
 */
export function electronLaunchArgs(
  backend: Backend,
  platform: NodeJS.Platform = process.platform,
  chromiumArgs: string[] = []
): string[] {
  if (backend !== 'cpu' || platform !== 'linux') return [];
  // Zero-copy (ARC_ARGS): headless Ozone cannot allocate dma-bufs, X11 with DRI3 can.
  if (chromiumArgs.includes('--use-angle=vulkan')) return ['--no-sandbox', '--ozone-platform=x11'];
  // No display server on cloud VMs / Colab / containers: Ozone's headless platform needs none.
  // Chromium refuses to run as root with its sandbox (Colab and most containers run as root), and
  // the SUID helper is rarely configured on pip/npm installs. Pages are the user's own content.
  return ['--no-sandbox', '--ozone-platform=headless'];
}

/**
 * SwiftShader needs no display, but it has no WebGL while DISPLAY names an X server that is gone. Chromium
 * reads DISPLAY before worker.cjs runs, so it is cleared here.
 */
export function swiftShaderEnv(chromiumArgs: string[] = [], platform: NodeJS.Platform = process.platform): Record<string, string> {
  return platform === 'linux' && chromiumArgs.includes('--use-angle=swiftshader-webgl') ? { DISPLAY: '' } : {};
}

export function electronSpawnEnv(
  extra?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...(extra || {}) };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key];
  }
  return env;
}

export function shutterTimes(
  duration: number,
  fromT: number,
  frame: number,
  fps: number,
  sub: number,
  shutter: number
): number[] {
  return Array.from({ length: sub }, (_, k) =>
    Math.min(duration - 1e-4, fromT + frame / fps + (k / sub) * shutter / fps)
  );
}

/**
 * Virtual-time steps per output frame. The page clock moves on a fixed grid, and every shutterTimes()
 * sample must have its own step: with one step per subframe, a shutter below 1 rounds several samples
 * to the same step. Uses the coarsest grid that holds the samples exactly, up to 4 steps per subframe.
 */
export function virtualTimeSteps(subframes: number, shutter: number): number {
  const sub = Math.max(1, Math.floor(Number(subframes)) || 1);
  if (sub === 1) return 1;
  for (let k = 1; k < 4; k++) {
    if (Math.abs(k * shutter - Math.round(k * shutter)) < 1e-9) return sub * k;
  }
  return sub * 4;
}

export function electronDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'electron');
}

// Mirrors electron/install.js isInstalled(): electron 45 ships without a postinstall script,
// so `npm install` leaves no binary and the first require('electron') downloads it.
function electronRuntimeInstalled(pkgDir: string, version: string): boolean {
  try {
    const distVersion = fs.readFileSync(path.join(pkgDir, 'dist', 'version'), 'utf8').trim().replace(/^v/, '');
    const exe = fs.readFileSync(path.join(pkgDir, 'path.txt'), 'utf8').trim();
    return distVersion === version && !!exe && fs.existsSync(path.join(pkgDir, 'dist', exe));
  } catch {
    return false;
  }
}

// Picks the error summary out of install.js stderr (e.g. "TypeError: fetch failed"),
// skipping stack frames; falls back to the last non-empty line.
function installErrorCause(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errLine = lines.find((l) => !l.startsWith('at ') && /\b\w*Error\b/.test(l));
  return (errLine || lines[lines.length - 1] || '').slice(0, 300);
}

/** Pinned Electron version and whether its runtime binary is already downloaded (no network, no spawn). */
export function electronRuntimeStatus(): { version: string; installed: boolean } {
  if (process.env.ELECTRON_OVERRIDE_DIST_PATH) return { version: 'override', installed: true };
  const require = createRequire(import.meta.url);
  const pkgJsonPath = require.resolve('electron/package.json');
  const { version } = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version: string };
  return { version, installed: electronRuntimeInstalled(path.dirname(pkgJsonPath), version) };
}

/** Root folder of this seek2mp4 install (the folder holding package.json, dist/ and electron/). */
export function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * Downloads the pinned Electron runtime into node_modules/electron/dist if it is missing
 * (about 160 MB, once). Resolves true when a download happened.
 */
export async function ensureElectronRuntime(
  log: (line: string) => void = (l) => process.stderr.write(l + '\n')
): Promise<boolean> {
  if (process.env.ELECTRON_OVERRIDE_DIST_PATH) return false;
  const require = createRequire(import.meta.url);
  const pkgJsonPath = require.resolve('electron/package.json');
  const pkgDir = path.dirname(pkgJsonPath);
  const { version } = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version: string };
  if (electronRuntimeInstalled(pkgDir, version)) return false;

  log(`seek2mp4: downloading the Electron ${version} runtime (about 160 MB, first run only)...`);
  // stderr is captured so a failed download ends in one readable error instead of install.js's
  // stack trace. That also hides @electron/get's TTY progress bar, so print a heartbeat instead.
  const started = Date.now();
  const res = await new Promise<{ code: number | null; stderr: string; error?: Error }>((resolve) => {
    const child = spawn(process.execPath, [path.join(pkgDir, 'install.js')], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 16384) stderr = stderr.slice(-16384);
    });
    const heartbeat = setInterval(() => {
      log(`seek2mp4: still downloading Electron (${Math.round((Date.now() - started) / 1000)}s)...`);
    }, 20000);
    child.on('error', (error) => { clearInterval(heartbeat); resolve({ code: null, stderr, error }); });
    child.on('close', (code) => { clearInterval(heartbeat); resolve({ code, stderr }); });
  });
  if (res.code !== 0 || !electronRuntimeInstalled(pkgDir, version)) {
    const cause = res.error ? res.error.message : installErrorCause(res.stderr);
    throw new Error(
      [
        `Could not download the Electron ${version} runtime that seek2mp4 needs (one-time, about 160 MB).`,
        '  Check the internet connection. Behind a proxy, set HTTPS_PROXY and ELECTRON_GET_USE_PROXY=1.',
        '  If github.com downloads are blocked, set ELECTRON_MIRROR to a reachable Electron mirror.',
        '  Then retry, or run the seek2mp4 "setup" command to download it ahead of time.',
        ...(cause ? [`  Cause: ${cause}`] : [])
      ].join('\n')
    );
  }
  log('seek2mp4: Electron runtime ready.');
  return true;
}

// Call ensureElectronRuntime() first: if the runtime is missing, require('electron') downloads
// it synchronously with raw output.
export function resolveElectronBinary(): string {
  const require = createRequire(import.meta.url);
  const bin = require('electron') as unknown;
  if (typeof bin !== 'string' || !bin || !fs.existsSync(bin)) {
    throw new Error('Could not locate Electron binary from installed electron package.');
  }
  return bin;
}

/**
 * Asks the right process what the GPU can do. Windows gives every .exe its own default GPU (Settings >
 * Display > Graphics), and seek2mp4 renders and encodes on the one Electron gets. With two GPUs this
 * process can get the other one: on an Intel + NVIDIA laptop with the preference set for electron.exe
 * only, node.exe planned QuickSync for an engine that ran on NVIDIA (issue #4). So with two or more
 * GPUs Electron answers; with one GPU both get the same, and the extra process is saved.
 * `fingerprint` is getGpuFingerprint(), which has one "dxgi:" line per hardware GPU.
 */
export function probeGpuCaps<T>(fingerprint: string, inThisProcess: () => T, inElectron: () => T | null): T {
  const gpus = fingerprint.split('\n').filter((line) => line.startsWith('dxgi:')).length;
  return (gpus > 1 ? inElectron() : null) ?? inThisProcess();
}

/**
 * The native addon's raw getGpuCapabilities() from inside seek2mp4's own Electron, or null when that
 * fails or the runtime is not downloaded yet (resolveElectronBinary() would start the download).
 */
export function gpuCapsInElectron(addonPath = path.join(packageRoot(), 'native', 'seek2mp4_gpu.node')): any {
  const prefix = '__SEEK2MP4_EVENT__ ';
  try {
    if (!electronRuntimeStatus().installed) return null;
    const out = execFileSync(resolveElectronBinary(), [path.join(electronDir(), 'gpu-caps.cjs'), addonPath], {
      // Plain Node.js mode reads NODE_OPTIONS: keep a debugger's --require out of the probe.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 15000
    });
    const line = out.split(/\r?\n/).find((l) => l.startsWith(prefix));
    return line ? JSON.parse(line.slice(prefix.length)) : null;
  } catch {
    return null;
  }
}

function findInPath(cmd: string): string | null {
  const envPath = process.env.PATH || '';
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd.endsWith(ext) ? cmd : cmd + ext);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {}
    }
  }
  return null;
}

export function resolveFfmpeg(explicitPath?: string): string {
  const chosen = explicitPath || process.env.SEEK2MP4_FFMPEG;
  if (chosen) {
    if (!fs.existsSync(chosen)) {
      throw new Error(
        `ffmpeg binary not found at "${chosen}". Pass a valid path via ffmpegPath / --ffmpeg or set SEEK2MP4_FFMPEG.`
      );
    }
    return chosen;
  }
  const fromPath = findInPath('ffmpeg');
  if (fromPath) return fromPath;
  throw new Error(
    [
      'ffmpeg not found on PATH.',
      '  Install it:   winget install --id Gyan.FFmpeg -e',
      '                then open a new terminal so PATH picks it up.',
      '  No winget?    download ffmpeg-release-essentials.zip from https://www.gyan.dev/ffmpeg/builds/,',
      '                extract it, and pass --ffmpeg <folder>\\bin\\ffmpeg.exe.',
      '  You can also set the SEEK2MP4_FFMPEG environment variable (ffmpegPath in the API).'
    ].join('\n')
  );
}

/**
 * Kept for API compatibility. Every platform is supported now: Windows with a hardware GPU takes the
 * Direct3D 11 path and everything else the portable CPU backend (see resolveBackend()).
 */
export function assertSupportedPlatform(): void {}

export function killProcessTree(pid: number): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true
      });
      return;
    }
  } catch {
    return;
  }
  // POSIX: Electron is spawned as a process-group leader (spawnGroupOptions), and its zygote,
  // renderer, GPU and network-service children stay in that group, so kill the whole group.
  try { process.kill(-pid, 'SIGKILL'); } catch {}
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

/**
 * spawn() options that make a child the leader of its own process group on POSIX, so the whole
 * Electron tree can be signalled and awaited as one (Windows uses taskkill /T instead).
 */
export function spawnGroupOptions(): { detached?: boolean } {
  return process.platform === 'win32' ? {} : { detached: true };
}

function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * POSIX: waits until every process of the given groups has exited, SIGKILLing what is left after
 * `graceMs`. Chromium's network service outlives the Electron main process by a few ms and writes
 * its cache index on the way out; deleting the profile before that left a stray temp folder behind.
 */
export async function waitProcessGroupsExit(pgids: number[], graceMs = 1000): Promise<void> {
  if (process.platform === 'win32') return;
  const groups = pgids.filter((p) => Number.isInteger(p) && p > 0);
  const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let deadline = Date.now() + graceMs;
  while (groups.some(processGroupAlive) && Date.now() < deadline) await sleepMs(20);
  for (const g of groups) {
    if (processGroupAlive(g)) { try { process.kill(-g, 'SIGKILL'); } catch {} }
  }
  deadline = Date.now() + 1000;
  while (groups.some(processGroupAlive) && Date.now() < deadline) await sleepMs(10);
}
