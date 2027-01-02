import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Eight squares = frame number in binary (stale or late frames), WebGL canvas and 2D canvas (lost canvases),
// card with system-ui text and shadow (fonts, raster tiles), dot (transforms), and @media rules so settings
// of the desktop (dark mode, reduced motion) must not reach the page. The moving wash and the blur make a
// frame cost about what real pages cost, so that the times compare rendering and not start-up.
export const ARC_CHECK_PAGE = `<!doctype html><html><head><style>
body{margin:0;background:#20262e;color:#fff;overflow:hidden;font:600 44px system-ui,sans-serif}
.b{position:absolute}.bit{position:absolute;top:20px;width:100px;height:100px}
#card{left:80px;top:640px;width:520px;height:300px;border-radius:32px;background:linear-gradient(120deg,#3b82f6,#a855f7);box-shadow:0 24px 48px rgba(0,0,0,.5)}
#wash{inset:-200px;background:linear-gradient(60deg,#1e3a5f,#20262e 40%,#4a2545);opacity:.6}#blur{left:1240px;top:560px;width:420px;height:420px;border-radius:50%;background:radial-gradient(#22d3ee,#1d4ed8);filter:blur(24px)}
#card p{margin:40px}#dot{left:760px;top:700px;width:160px;height:160px;border-radius:50%;background:#facc15;opacity:.85}
@media (prefers-color-scheme:dark){#dot{background:#000}}@media (prefers-reduced-motion:reduce){#card{display:none}}
</style></head><body><div class="b" id="wash"></div><div class="b" id="blur"></div><div id="bits"></div>
<canvas class="b" id="gl" width="640" height="440" style="left:80px;top:160px"></canvas><canvas class="b" id="c2" width="640" height="440" style="left:800px;top:160px"></canvas>
<div class="b" id="card"><p>Zero-copy check 0123<br><span id="n"></span></p></div><div class="b" id="dot"></div>
<script>
const bits=[...Array(8)].map((_,i)=>{const d=document.createElement('div');d.className='bit';d.style.left=(80+i*130)+'px';document.getElementById('bits').append(d);return d});
const gl=document.getElementById('gl').getContext('webgl',{antialias:false,powerPreference:'high-performance'}),c=document.getElementById('c2').getContext('2d');let P;
if(gl){const s=(t,x)=>{const o=gl.createShader(t);gl.shaderSource(o,x);gl.compileShader(o);return o};P=gl.createProgram();gl.attachShader(P,s(gl.VERTEX_SHADER,'attribute vec2 p;varying vec2 v;void main(){v=p;gl_Position=vec4(p,0.,1.);}'));gl.attachShader(P,s(gl.FRAGMENT_SHADER,'precision mediump float;varying vec2 v;uniform float t;void main(){gl_FragColor=vec4(.5+.4*sin(v.x*3.+t*4.),.5+.4*cos(v.y*3.-t*3.),.5+.3*sin(t*5.),1.);}'));gl.linkProgram(P);gl.useProgram(P);gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);const l=gl.getAttribLocation(P,'p');gl.enableVertexAttribArray(l);gl.vertexAttribPointer(l,2,gl.FLOAT,false,0,0)}
window.seek=t=>{const f=Math.round(t*60);bits.forEach((d,i)=>d.style.background=(f>>i)&1?'#e5e7eb':'#4b5563');
if(gl){gl.uniform1f(gl.getUniformLocation(P,'t'),t);gl.drawArrays(gl.TRIANGLES,0,3)}
c.fillStyle='#0f766e';c.fillRect(0,0,640,440);c.fillStyle='#f97316';for(let i=0;i<6;i++)c.fillRect(2*Math.round(((f*8+i*110)%700)/2)-60,20+i*70,60,50);
document.getElementById('wash').style.transform=\`translate(\${f%160-80}px,\${f%90-45}px)\`;document.getElementById('blur').style.transform=\`translate(\${-f}px,\${(f*2)%120-60}px)\`;document.getElementById('card').style.transform=\`translateX(\${f*2}px)\`;document.getElementById('dot').style.transform=\`translate(\${f*5}px,\${(f%40)}px)\`;document.getElementById('n').textContent='frame '+f};
</script></body></html>`;

// On an Arc A380 this page scores 49.4 dB per frame and 37 dB per block. A lost canvas, one stale or half-torn frame,
// a missing 128 px tile, the BT.601 matrix, the wrong range and another font all fall below 36 dB or 23 dB.
export const MIN_FRAME_DB = 40;
export const MIN_BLOCK_DB = 30;

export type ArcVerdict = { ok: true; arcMs: number; cpuMs: number } | { ok: false; reason: string };

export interface CompareResult {
  frames: number;
  frame: { psnr: number; index: number };
  block: { psnr: number; index: number };
}

export function framePsnr(a: Uint8Array, b: Uint8Array, width: number, height: number): { frame: number; block: number } {
  const ySize = width * height;
  const cw = width >> 1;
  const ch = height >> 1;
  const uvSize = cw * ch;
  const blocksX = Math.ceil(width / 64);
  const blocksY = Math.ceil(height / 64);
  const blockSqErr = new Float64Array(blocksX * blocksY);
  let totalSqErr = 0;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const byOff = (y >> 6) * blocksX;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      const d = a[idx] - b[idx];
      const sq = d * d;
      totalSqErr += sq;
      blockSqErr[byOff + (x >> 6)] += sq;
    }
  }

  const uOff = ySize;
  const vOff = ySize + uvSize;
  for (let cy = 0; cy < ch; cy++) {
    const rowOff = cy * cw;
    const byOff = (cy >> 5) * blocksX;
    for (let cx = 0; cx < cw; cx++) {
      const idx = rowOff + cx;
      const du = a[uOff + idx] - b[uOff + idx];
      const dv = a[vOff + idx] - b[vOff + idx];
      const sq = du * du + dv * dv;
      totalSqErr += sq;
      blockSqErr[byOff + (cx >> 5)] += sq;
    }
  }

  const totalSamples = ySize + 2 * uvSize;
  const frame = totalSqErr === 0 ? 99 : Math.min(99, 10 * Math.log10((255 * 255 * totalSamples) / totalSqErr));

  let block = 99;
  for (let by = 0; by < blocksY; by++) {
    const bh = Math.min(64, height - by * 64);
    const cbh = Math.min(32, ch - by * 32);
    for (let bx = 0; bx < blocksX; bx++) {
      const bw = Math.min(64, width - bx * 64);
      const cbw = Math.min(32, cw - bx * 32);
      const samples = bw * bh + 2 * cbw * cbh;
      const sq = blockSqErr[by * blocksX + bx];
      const p = sq === 0 ? 99 : Math.min(99, 10 * Math.log10((255 * 255 * samples) / sq));
      if (p < block) block = p;
    }
  }

  return { frame, block };
}

/** Reads fixed-size frames from a stream into one reusable buffer; the returned view is valid until the next call. */
class FrameReader {
  private frameBuf: Buffer | null = null;
  private rest: Buffer = Buffer.alloc(0);
  private restOffset = 0;
  private iter: AsyncIterator<Buffer>;
  private done = false;

  constructor(stream: NodeJS.ReadableStream) {
    this.iter = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  async nextFrame(frameBytes: number): Promise<Uint8Array | null> {
    if (!this.frameBuf || this.frameBuf.length !== frameBytes) {
      this.frameBuf = Buffer.allocUnsafe(frameBytes);
    }
    let filled = 0;
    const rem = this.rest.length - this.restOffset;
    if (rem > 0) {
      const take = Math.min(rem, frameBytes);
      this.rest.copy(this.frameBuf, 0, this.restOffset, this.restOffset + take);
      this.restOffset += take;
      filled += take;
    }
    while (filled < frameBytes) {
      if (this.done) {
        if (filled === 0) return null;
        throw new Error('truncated yuv420p frame from ffmpeg');
      }
      const { value, done } = await this.iter.next();
      if (done) {
        this.done = true;
      } else {
        const take = Math.min(value.length, frameBytes - filled);
        value.copy(this.frameBuf, filled, 0, take);
        filled += take;
        if (take < value.length) {
          this.rest = value;
          this.restOffset = take;
        }
      }
    }
    return this.frameBuf;
  }
}

function spawnRawVideo(ffmpegBin: string, file: string, signal?: AbortSignal) {
  const proc = spawn(
    ffmpegBin,
    ['-v', 'error', '-xerror', '-i', file, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL' }
  );
  let stderr = '';
  proc.stderr.on('data', (d: Buffer) => {
    stderr += d.toString();
    if (stderr.length > 4096) stderr = stderr.slice(-4096);
  });
  const exitPromise = new Promise<void>((resolve, reject) => {
    let failed: Error | null = null;
    proc.on('error', (err) => { failed = err; if (proc.pid === undefined) reject(err); });
    proc.on('close', (code) => {
      if (failed) reject(failed); // an abort, once the process is gone
      else if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
    });
  });
  // Avoid unhandledRejection when comparePictures throws before awaiting exitPromise (e.g. mismatch or SIGKILL in finally).
  exitPromise.catch(() => {});
  return { proc, exitPromise };
}

export async function comparePictures(
  ffmpegBin: string,
  fileA: string,
  fileB: string,
  width: number,
  height: number,
  signal?: AbortSignal
): Promise<CompareResult> {
  const frameBytes = width * height + 2 * (width >> 1) * (height >> 1);
  let a: ReturnType<typeof spawnRawVideo> | undefined;
  let b: ReturnType<typeof spawnRawVideo> | undefined;
  try {
    a = spawnRawVideo(ffmpegBin, fileA, signal);
    b = spawnRawVideo(ffmpegBin, fileB, signal);
    const readerA = new FrameReader(a.proc.stdout);
    const readerB = new FrameReader(b.proc.stdout);
    let frames = 0;
    let minFrame = { psnr: 99, index: 0 };
    let minBlock = { psnr: 99, index: 0 };

    while (true) {
      const [fa, fb] = await Promise.all([readerA.nextFrame(frameBytes), readerB.nextFrame(frameBytes)]);
      if (fa === null && fb === null) break;
      if (fa === null || fb === null) {
        await (fa === null ? a.exitPromise : b.exitPromise);
        throw new Error(`frame count mismatch at frame ${frames}`);
      }
      const { frame, block } = framePsnr(fa, fb, width, height);
      if (frame < minFrame.psnr) minFrame = { psnr: frame, index: frames };
      if (block < minBlock.psnr) minBlock = { psnr: block, index: frames };
      frames++;
    }

    await Promise.all([a.exitPromise, b.exitPromise]);
    if (frames === 0) throw new Error('ffmpeg decoded no frames');
    return { frames, frame: minFrame, block: minBlock };
  } finally {
    if (a && a.proc.exitCode === null && a.proc.signalCode === null) a.proc.kill('SIGKILL');
    if (b && b.proc.exitCode === null && b.proc.signalCode === null) b.proc.kill('SIGKILL');
    // 'close' only comes when nobody has to read the rest.
    a?.proc.stdout.destroy();
    b?.proc.stdout.destroy();
    await Promise.allSettled([a?.exitPromise, b?.exitPromise]);
  }
}

export async function probeVideoStreamLine(
  ffmpegBin: string,
  file: string,
  signal?: AbortSignal
): Promise<{ video: string; durationSec: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegBin, ['-hide_banner', '-i', file], {
      stdio: ['ignore', 'ignore', 'pipe'],
      signal,
      killSignal: 'SIGKILL'
    });
    let stderr = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 4096) stderr = stderr.slice(-4096);
    });
    let failed: Error | null = null;
    proc.on('error', (err) => { failed = err; if (proc.pid === undefined) reject(err); });
    proc.on('close', () => {
      if (failed) { reject(failed); return; }
      const lines = stderr.split(/\r?\n/);
      const video = lines.find((l) => /Stream #.*Video:/.test(l))?.trim() ?? '';
      const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const durationSec = durMatch
        ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
        : NaN;
      resolve({ video, durationSec });
    });
  });
}

async function defaultArcRunner(
  mode: '0' | '1',
  output: string,
  ffmpegPath?: string,
  signal?: AbortSignal,
  device?: string
): Promise<{ wallMs: number; gpuRenderer: string }> {
  const { render } = await import('./index.js');
  if (signal?.aborted) throw new Error('aborted');
  const page = path.join(path.dirname(output), 'page.html');
  if (!fs.existsSync(page)) fs.writeFileSync(page, ARC_CHECK_PAGE);
  const res = await render({
    entry: page,
    output,
    width: 1920,
    height: 1080,
    fps: 60,
    duration: 4,
    segmentSeconds: 1,
    ffmpegPath,
    signal,
    ...(mode === '0' ? { arc: 'off' } : { arc: 'only', arcDevice: device })
  } as import('./index.js').InternalRenderOptions);
  return { wallMs: res.wallMs, gpuRenderer: res.gpuRenderer };
}

function firstLineWithoutPrefix(err: unknown): string {
  const line = (err instanceof Error ? err.message : String(err)).split(/\r?\n/, 1)[0];
  return line.replace(/^seek2mp4 /, '');
}

function raceAbort<T>(
  fn: () => Promise<T>,
  signal: AbortSignal,
  track?: (p: Promise<unknown>) => void
): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  const promise = fn();
  promise.catch(() => {});
  track?.(promise);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); }
    );
  });
}

export async function checkArc(
  options: { ffmpegPath?: string; device?: string; deadlineMs?: number } = {},
  run: (mode: '0' | '1', output: string, signal?: AbortSignal) => Promise<{ wallMs: number; gpuRenderer: string }> = (m, out, sig) =>
    defaultArcRunner(m, out, options.ffmpegPath, sig, options.device),
  compare: (ffmpegBin: string, fileA: string, fileB: string, width: number, height: number, signal?: AbortSignal) => Promise<CompareResult> = comparePictures,
  describeVideo: (ffmpegBin: string, file: string, signal?: AbortSignal) => Promise<{ video: string; durationSec: number }> = probeVideoStreamLine
): Promise<ArcVerdict> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-arc-check-'));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.deadlineMs ?? 120_000);
  let pendingOp: Promise<unknown> | null = null;
  const track = (p: Promise<unknown>) => { pendingOp = p; };
  try {
    const cpuFile = path.join(tmpDir, 'cpu.mp4');
    const arcFile = path.join(tmpDir, 'arc.mp4');

    const runPair = async (): Promise<
      { ok: true; cpuMs: number; arcMs: number } | { ok: false; reason: string }
    > => {
      const cpuRes = await raceAbort(() => run('0', cpuFile, controller.signal), controller.signal, track);
      let arcRes: { wallMs: number; gpuRenderer: string };
      try {
        arcRes = await raceAbort(() => run('1', arcFile, controller.signal), controller.signal, track);
      } catch (err) {
        if (controller.signal.aborted) throw err;
        return { ok: false, reason: firstLineWithoutPrefix(err) };
      }

      if (!arcRes.gpuRenderer.startsWith('Zero-copy')) {
        return { ok: false, reason: 'it did not start' };
      }

      const { resolveFfmpeg } = await import('./index.js');
      if (controller.signal.aborted) throw new Error('aborted');
      const ffmpegBin = resolveFfmpeg(options.ffmpegPath);
      const desc = await raceAbort(() => describeVideo(ffmpegBin, arcFile, controller.signal), controller.signal, track);
      if (
        !/Video: h264\b/.test(desc.video) ||
        !/\byuv420p\(tv, bt709(?:, progressive)?\)/.test(desc.video) ||
        !/, 1920x1080\b/.test(desc.video) ||
        !/, 60 fps,/.test(desc.video) ||
        !(Math.abs(desc.durationSec - 4) <= 0.02)
      ) {
        return { ok: false, reason: `the video is described wrongly (${desc.video.slice(0, 160)})` };
      }

      const cmp = await raceAbort(() => compare(ffmpegBin, cpuFile, arcFile, 1920, 1080, controller.signal), controller.signal, track);
      if (cmp.frames !== 240) {
        return { ok: false, reason: `expected 240 frames, got ${cmp.frames}` };
      }
      if (cmp.frame.psnr < MIN_FRAME_DB) {
        return { ok: false, reason: `frame ${cmp.frame.index} differs from the CPU backend (${cmp.frame.psnr.toFixed(1)} dB)` };
      }
      if (cmp.block.psnr < MIN_BLOCK_DB) {
        return { ok: false, reason: `part of frame ${cmp.block.index} differs from the CPU backend (${cmp.block.psnr.toFixed(1)} dB)` };
      }
      return { ok: true, cpuMs: cpuRes.wallMs, arcMs: arcRes.wallMs };
    };

    const first = await runPair();
    if (!first.ok) return first;

    let cpuMs = first.cpuMs;
    let arcMs = first.arcMs;
    if (arcMs >= 0.9 * cpuMs) {
      const second = await runPair();
      if (!second.ok) return second;
      cpuMs = Math.min(cpuMs, second.cpuMs);
      arcMs = Math.min(arcMs, second.arcMs);
    }
    if (arcMs >= 0.9 * cpuMs) {
      return { ok: false, reason: `it is not faster here (${(arcMs / 1000).toFixed(2)} s against ${(cpuMs / 1000).toFixed(2)} s)` };
    }

    return { ok: true, arcMs, cpuMs };
  } catch (err) {
    if (controller.signal.aborted) {
      return { ok: false, reason: 'the check took longer than 120 s' };
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (pendingOp) {
      let grace: NodeJS.Timeout | undefined;
      await Promise.race([
        (pendingOp as Promise<unknown>).catch(() => {}),
        new Promise((r) => { grace = setTimeout(r, 5000); })
      ]);
      clearTimeout(grace);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
