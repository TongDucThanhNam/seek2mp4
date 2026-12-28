'use strict';
// Page side of the canvas-direct experiment: window.seek(t), then the canvas goes straight to an encoder
// (new VideoFrame(canvas)) instead of through Chromium's compositor.
const cp = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { ipcRenderer } = require('electron');

const cfg = JSON.parse(process.env.SEEK2MP4_CANVAS_DIRECT);
const { W, H, fps, sub, totalFrames, segments } = cfg;
const log = (line) => ipcRenderer.send('log', line);
const now = () => performance.now();

// The YUV kernels of the CPU backend, which cpu-acc.cjs does not export: same dither, same bytes.
function loadCreateKernels() {
  const file = path.resolve(__dirname, '../../../electron/cpu-acc.cjs');
  const mod = new Module(file);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(fs.readFileSync(file, 'utf8') + '\n;module.exports.createKernels = createKernels;', file);
  return mod.exports.createKernels;
}

// A WebGL drawing buffer is only guaranteed until the task that drew it ends.
const nativeGetContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function getContext(type, opts) {
  return nativeGetContext.call(this, type, String(type).startsWith('webgl') ? { ...opts, preserveDrawingBuffer: true } : opts);
};

const file = (s, ext) => `${cfg.out}.${String(s).padStart(3, '0')}.${ext}`;

function createX264Sink() {
  const kernels = loadCreateKernels()(W, H, sub, cfg.ditherSeed);
  const bgra = Buffer.alloc(W * H * 4);
  const source = { readInto: (dst, off, len, pos) => dst.set(bgra.subarray(pos, pos + len), off) };
  let ff = null;
  return {
    start(s) {
      ff = cp.spawn(cfg.ffmpeg, ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s:v', `${W}x${H}`, '-r', String(fps),
        '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-i', 'pipe:0',
        // the CPU backend's x264 settings (src/index.ts)
        '-c:v', 'libx264', '-preset', 'superfast', '-crf', '16', '-threads', '3', '-x264-params', 'sync-lookahead=0:mbtree=1:rc-lookahead=10',
        '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-f', 'mp4', file(s, 'mp4')], { stdio: ['pipe', 'ignore', 'inherit'] });
    },
    async capture(canvas, i, k) {
      const frame = new VideoFrame(canvas, { timestamp: 0, alpha: 'discard' });
      await frame.copyTo(bgra, { rect: { x: 0, y: 0, width: W, height: H }, layout: [{ offset: 0, stride: W * 4 }], format: 'BGRX' });
      frame.close();
      if (sub > 1) kernels.accumulateShared(source, k === 0);
      if (k < sub - 1) return;
      const yuv = Buffer.from(sub > 1 ? kernels.packSum() : kernels.packShared(source));
      if (!ff.stdin.write(yuv)) await new Promise((r) => ff.stdin.once('drain', r));
    },
    end: () => new Promise((resolve, reject) => {
      ff.on('close', (code) => (code ? reject(new Error(`ffmpeg exited with ${code}`)) : resolve()));
      ff.stdin.end();
    })
  };
}

function createWebCodecsSink() {
  let enc = null, fd = -1, error = null;
  return {
    async start(s) {
      const config = { codec: 'avc1.640033', width: W, height: H, framerate: fps, latencyMode: 'quality', hardwareAcceleration: cfg.hw, avc: { format: 'annexb' } };
      if (cfg.qp === undefined) Object.assign(config, { bitrateMode: 'variable', bitrate: cfg.bitrate });
      else config.bitrateMode = 'quantizer';
      if (!(await VideoEncoder.isConfigSupported(config)).supported) throw new Error(`WebCodecs cannot encode this here: ${JSON.stringify(config)}`);
      fd = fs.openSync(file(s, 'h264'), 'w');
      enc = new VideoEncoder({
        output: (chunk) => { const b = new Uint8Array(chunk.byteLength); chunk.copyTo(b); fs.writeSync(fd, b); },
        error: (err) => { error = err; }
      });
      enc.configure(config);
    },
    async capture(canvas, i) {
      const frame = new VideoFrame(canvas, { timestamp: Math.round(i * 1e6 / fps), alpha: 'discard', visibleRect: { x: 0, y: 0, width: W, height: H } });
      enc.encode(frame, { keyFrame: i === 0, ...(cfg.qp === undefined ? {} : { avc: { quantizer: cfg.qp } }) });
      frame.close();
      while (enc.encodeQueueSize > 3 && !error) await new Promise((r) => setTimeout(r, 0));
      if (error) throw error;
    },
    async end() { await enc.flush(); enc.close(); fs.closeSync(fd); if (error) throw error; }
  };
}

// Draws and waits until the pixels exist, nothing else: the floor of every way to skip the compositor.
// Not getImageData: after a few calls Chromium moves a GPU canvas to the CPU.
function createNullSink() {
  const px = new Uint8Array(16);
  return {
    start() {},
    async capture(canvas) {
      const frame = new VideoFrame(canvas, { timestamp: 0, alpha: 'discard' });
      await frame.copyTo(px, { rect: { x: 0, y: 0, width: 2, height: 2 }, format: 'BGRX' });
      frame.close();
    },
    end() {}
  };
}

async function run() {
  if (window.ready) await window.ready;
  await document.fonts.ready;
  if (typeof window.seek !== 'function') throw new Error('the page has no window.seek(t)');
  window.seek(0);
  const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!canvas || canvas.width !== W || canvas.height < H || canvas.height > H + 1) {
    throw new Error(`the page needs one ${W}x${H} canvas (largest: ${canvas ? `${canvas.width}x${canvas.height}` : 'none'})`);
  }
  const sink = { null: createNullSink, x264: createX264Sink, webcodecs: createWebCodecsSink }[cfg.sink]();
  const len = Math.ceil(totalFrames / segments);
  const lastT = totalFrames / fps - 1e-4;
  let frames = 0, seekMs = 0, busyMs = 0;
  for (let s = 0; s * len < totalFrames; s++) {
    try { fs.mkdirSync(`${cfg.out}.claim${s}`); } catch { continue; } // another process has this segment
    const first = s * len, n = Math.min(len, totalFrames - first), t0 = now();
    await sink.start(s);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < sub; k++) {
        const a = now();
        window.seek(Math.min(lastT, first / fps + i / fps + (k / sub) * 0.5 / fps)); // as shutterTimes() in src/env.ts
        seekMs += now() - a;
        await sink.capture(canvas, i, k);
      }
    }
    await sink.end();
    frames += n;
    busyMs += now() - t0;
  }
  if (frames) log(`process ${cfg.proc}: ${frames} frames, ${(busyMs / frames).toFixed(2)} ms/frame, of which window.seek ${(seekMs / frames).toFixed(2)}`);
}

if (location.href !== 'about:blank') {
  window.addEventListener('load', () => {
    run().then(() => ipcRenderer.send('done', 0), (err) => { log(String(err && err.stack || err)); ipcRenderer.send('done', 1); });
  });
}
