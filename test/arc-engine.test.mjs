import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from './parts.mjs';
import { ARC_ARGS, arcChildEnv, arcKey, arcPlan, electronLaunchArgs, findNvidiaRenderNode } from '../dist/env.js';
import { comparePictures } from '../dist/arc-check.js';
import { arcStartError, monotonicProgress, render, resolveFfmpeg } from '../dist/index.js';

const require = createRequire(import.meta.url);
const { createArcAddon } = require('../electron/arc-acc.cjs');
const { createNativeAccumulator } = require('../electron/native-acc.cjs');

const W = 64, H = 48;
const READY = 1, RELEASED = 2, FINISHED = 3, ERROR = 4;

const tex = (fd, { width = W, height = H + 1, pixelFormat = 'bgra', modifier = '0', stride = W * 4, offset = 0, size = (H + 1) * W * 4, planes } = {}) => ({
  codedSize: { width, height },
  pixelFormat,
  handle: {
    nativePixmap: {
      modifier,
      planes: planes ?? [{ fd, stride, offset, size }]
    }
  }
});

function fakeNat(over = {}) {
  const queue = [[READY, 0, 0, 0, 0, '']];
  const calls = [];
  let sentFrames = 0;
  let markerMap = new Map();
  return {
    queue,
    calls,
    setMarker: (fd, val) => markerMap.set(fd, val),
    start: (args) => { calls.push(['start', args]); return [10, 1234]; },
    recv: (_sock, _ms) => queue.shift() ?? null,
    send: (_sock, type, fd, ...rest) => {
      calls.push(['send', type, fd, ...rest]);
      if (type === 2 && ++sentFrames === 1) queue.push([RELEASED, 1, 0, 0, 0, '']); // the engine waits for the first frame
      if (type === 3 && !queue.some((m) => m[0] === FINISHED || m[0] === ERROR)) {
        queue.push([FINISHED, sentFrames, sentFrames, 1.5, 2.5, '']);
      }
      return 0;
    },
    marker: (fd, off, size, stride, w, h) => {
      calls.push(['marker', fd, off, size, stride, w, h]);
      return markerMap.has(fd) ? markerMap.get(fd) : fd;
    },
    stop: (sock, pid, kill) => { calls.push(['stop', sock, pid, kill]); },
    ...over
  };
}

function startArc(nat, frames = 4) {
  const addon = createArcAddon(nat);
  const init = addon.init(W, H, 1, 1701, false, 60, 18);
  assert.equal(init.ok, true);
  assert.equal(init.directEncoder, 'vaapi');
  assert.deepEqual(addon.beginSegment(init.id, frames, 0, '/tmp/seg0.h264', 0, '', 0, 0, 0), { ok: true });
  return { addon, id: init.id };
}

describe('arc-acc: marker protocol', () => {
  it('accepts frames in order, drops stale/repeated/torn, rewinds on gap, marks done and ignores after', () => {
    const nat = fakeNat();
    const { addon, id } = startArc(nat, 4);
    nat.setMarker(1, 1);
    assert.deepEqual(addon.processTexture(id, tex(1)), {
      status: 'ok', id: 1, epoch: 0, emitted: true, done: false, frames: 1, pendingYuv: 0, holdTex: true
    });
    assert.equal(addon.processTexture(id, tex(1)).status, 'stale'); // repeated id
    nat.setMarker(2, (3 << 20) | 2);
    assert.equal(addon.processTexture(id, tex(2)).status, 'stale'); // stale epoch
    nat.setMarker(3, -1);
    assert.equal(addon.processTexture(id, tex(3)).status, 'stale'); // torn marker (-1)
    nat.setMarker(4, 3);
    assert.deepEqual(addon.processTexture(id, tex(4)), { status: 'rewind', rewindId: 2, epoch: 1 });
    for (const fid of [2, 3, 4]) {
      nat.setMarker(10 + fid, (1 << 20) | fid);
      const r = addon.processTexture(id, tex(10 + fid));
      assert.equal(r.status, 'ok');
      assert.equal(r.done, fid === 4);
    }
    nat.setMarker(99, (1 << 20) | 5);
    assert.equal(addon.processTexture(id, tex(99)).status, 'ignore');
  });
});

describe('arc-acc: texture releases', () => {
  it('holds textures until RELEASED, reports the count, and waits when more than 6 are held', () => {
    const nat = fakeNat();
    const { addon, id } = startArc(nat, 12);
    const paint = (i) => addon.processTexture(id, tex(i));
    for (let i = 1; i <= 7; i++) assert.equal(paint(i).holdTex, true);
    assert.equal(addon.pollTexReleases(id, false), 1); // the first frame; 2-7 are held
    nat.queue.push([RELEASED, 2, 0, 0, 0, '']);
    assert.equal(addon.pollTexReleases(id, false), 2);
    for (const i of [8, 9]) assert.equal(paint(i).status, 'ok');

    let waited = 0;
    const recv = nat.recv;
    nat.recv = (sock, ms) => recv(sock, ms) ?? (ms > 0 ? (waited++, [RELEASED, 1, 0, 0, 0, '']) : null);
    assert.equal(paint(10).status, 'ok'); // the 7th held texture
    assert.equal(waited, 1);
  });

  it('does not accept the first frame until the helper has imported it', () => {
    const nat = fakeNat({ send: (_sock, type) => { if (type === 2) nat.queue.push([ERROR, 0, 0, 0, 0, 'cannot import']); return 0; } });
    const { addon, id } = startArc(nat, 2);
    assert.deepEqual(addon.processTexture(id, tex(1)), { status: 'fatal', error: 'Arc zero-copy: cannot import' });
  });
});

describe('arc-acc: helper errors', () => {
  it('records ERROR reply in lastError() and makes next processTexture fatal', () => {
    const nat = fakeNat();
    const { addon, id } = startArc(nat, 4);
    nat.queue.push([ERROR, 0, 0, 0, 0, 'vaapi encode boom']);
    assert.equal(addon.pollTexReleases(id, false), 0);
    assert.equal(addon.lastError(id), 'Arc zero-copy: vaapi encode boom');
    nat.setMarker(1, 1);
    assert.deepEqual(addon.processTexture(id, tex(1)), { status: 'fatal', error: 'Arc zero-copy: vaapi encode boom' });
  });

  it('reports queued helper error message when send fails', () => {
    const nat = fakeNat({
      send: (_sock, type) => {
        if (type === 2) {
          nat.queue.push([ERROR, 0, 0, 0, 0, 'helper died on frame']);
          return -1;
        }
        return 0;
      }
    });
    const { addon, id } = startArc(nat, 2);
    nat.setMarker(1, 1);
    const r = addon.processTexture(id, tex(1));
    assert.equal(r.status, 'fatal');
    assert.match(r.error, /helper died on frame/);
  });

  it('finishNvencSegment fails when helper wrote fewer frames than segment has', () => {
    const nat = fakeNat({
      send: (_sock, type) => {
        if (type === 3) nat.queue.push([FINISHED, 2, 1, 1, 1, '']);
        return 0;
      }
    });
    const { addon, id } = startArc(nat, 2);
    const fin = addon.finishNvencSegment(id);
    assert.equal(fin.ok, false);
    assert.match(fin.error, /wrote 1 of 2 frames/);
  });
});

describe('arc-acc: invalid dma-buf frames', () => {
  it('returns fatal for wrong format, tiled modifier, missing marker row, and bad stride', () => {
    const nat = fakeNat();
    const { addon, id } = startArc(nat, 4);
    assert.equal(addon.processTexture(id, tex(1, { pixelFormat: 'rgba' })).status, 'fatal');
    assert.equal(addon.processTexture(id, tex(1, { modifier: '1234' })).status, 'fatal');
    assert.equal(addon.processTexture(id, tex(1, { height: H })).status, 'fatal');
    assert.equal(addon.processTexture(id, tex(1, { stride: W * 4 - 4 })).status, 'fatal');
    assert.equal(addon.processTexture(id, tex(1, { stride: W * 4 + 2 })).status, 'fatal');
  });
});

describe('arc-acc: still detection', () => {
  it('sets stillFrames and non-negative stillDigest for equal hashes, -1 for different, omits when null', () => {
    // Equal hashes
    const nat1 = fakeNat();
    const a1 = startArc(nat1, 2);
    nat1.setMarker(1, [1, '0000002a']);
    nat1.setMarker(2, [2, '0000002a']);
    a1.addon.processTexture(a1.id, tex(1));
    a1.addon.processTexture(a1.id, tex(2));
    const f1 = a1.addon.finishNvencSegment(a1.id);
    assert.equal(f1.ok, true);
    assert.equal(f1.stillFrames, 2);
    assert.equal(f1.stillDigest, 0x2a);

    // One different hash
    const nat2 = fakeNat();
    const a2 = startArc(nat2, 2);
    nat2.setMarker(1, [1, '0000002a']);
    nat2.setMarker(2, [2, '0000002b']);
    a2.addon.processTexture(a2.id, tex(1));
    a2.addon.processTexture(a2.id, tex(2));
    const f2 = a2.addon.finishNvencSegment(a2.id);
    assert.equal(f2.stillDigest, -1);

    // Null hash
    const nat3 = fakeNat();
    const a3 = startArc(nat3, 1);
    nat3.setMarker(1, [1, null]);
    a3.addon.processTexture(a3.id, tex(1));
    const f3 = a3.addon.finishNvencSegment(a3.id);
    assert.equal('stillFrames' in f3, false);
    assert.equal('stillDigest' in f3, false);
  });
});

describe('arc-acc: init', () => {
  it('reports an addon that does not load as an init error', () => {
    const load = mock.method(Module, '_load', () => { throw new Error('wrong ELF class'); });
    try {
      assert.deepEqual(createArcAddon().init(W, H, 1, 1701, false, 60, 18), { ok: false, error: 'wrong ELF class' });
      assert.match(load.mock.calls[0].arguments[0], /dmabuf\.node$/);
    } finally {
      load.mock.restore();
    }
  });

  it('refuses subframes > 1', () => {
    const addon = createArcAddon(fakeNat());
    const res = addon.init(W, H, 2, 1701, false, 60, 18);
    assert.equal(res.ok, false);
  });
});

describe('arc-acc through createNativeAccumulator', () => {
  const seg = { segIndex: 0, segEpoch: 1, frames: 2, ffmpegArgs: ['no-ffmpeg'], initialEpoch: 0, rawH264Path: '/tmp/arc-test.h264' };

  it('forwards helper failure to onFatal and failed finish to fatalError', async () => {
    const fatals = [];
    const nat = fakeNat();
    const acc = await createNativeAccumulator({
      W, H, sub: 1, ditherSeed: 1701, encoder: 'vaapi', fps: 60, qp: 18,
      onFatal: (e) => fatals.push(e),
      addonOverride: createArcAddon(nat)
    });
    assert.equal(acc.beginSegment(seg).ok, true);
    nat.setMarker(1, 1);
    assert.equal(acc.processPaint(tex(1), () => {}).status, 'ok');
    nat.queue.push([ERROR, 0, 0, 0, 0, 'helper crashed mid-seg']);
    nat.setMarker(2, 2);
    assert.equal(acc.processPaint(tex(2), () => {}).status, 'fatal');
    assert.ok(fatals.some((m) => m.includes('helper crashed mid-seg')));
    const fin = await acc.finishAsyncDrain(0, 1);
    assert.match(fin.fatalError, /helper crashed mid-seg/);
    acc.destroy();
  });

  it('reports why the helper could not finish a segment', async () => {
    const nat = fakeNat();
    const acc = await createNativeAccumulator({
      W, H, sub: 1, ditherSeed: 1701, encoder: 'vaapi', fps: 60, qp: 18, onFatal: () => {}, addonOverride: createArcAddon(nat)
    });
    acc.beginSegment(seg);
    for (const i of [1, 2]) assert.equal(acc.processPaint(tex(i), () => {}).status, 'ok');
    nat.queue.push([RELEASED, 1, 0, 0, 0, ''], [ERROR, 0, 0, 0, 0, 'disk full']);
    const fin = await acc.finishAsyncDrain(0, 1);
    assert.match(fin.fatalError, /disk full/);
    acc.destroy();
  });
});

describe('arcStartError (which failures fall back to the CPU backend)', () => {
  it('takes failures of the path itself and leaves page errors alone', async () => {
    const nat = fakeNat({ recv: () => [ERROR, 0, 0, 0, 0, 'vaGetDisplayDRM failed'] });
    const init = await createNativeAccumulator({ W, H, sub: 1, encoder: 'vaapi', fps: 60, qp: 18, addonOverride: createArcAddon(nat) }).then(() => null, (e) => e);
    assert.match(arcStartError(init), /vaGetDisplayDRM failed/);
    assert.equal(arcStartError(new Error('Worker 0 exited unexpectedly with code 1\nWorker stderr\nMissing X server')), 'Worker 0 exited unexpectedly with code 1');
    assert.ok(arcStartError(new Error('seek2mp4 segment 0 stalled: the page produced no frame for 30 s')));
    // The page's own watchdog (electron/preload.cjs): only before the first frame is it a display without usable paints.
    assert.match(fs.readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8'), /'seek2mp4 stream stalled waiting for subframe ' \+ \(ackedIdx \+ 1\) \+ '\/'/);
    assert.ok(arcStartError(new Error('seek2mp4 stream stalled waiting for subframe 1/60')));
    assert.equal(arcStartError(new Error('seek2mp4 stream stalled waiting for subframe 12/60')), null);
    assert.ok(arcStartError(new Error("Chromium's GPU process died 3 times (last: crashed), so it stopped using the GPU. Check the driver.")));
    assert.equal(arcStartError(new Error('page bug')), null);
    assert.equal(arcStartError(new Error('window.seek is missing\nArc zero-copy: x')), null);

    // started = true (automatic mode mid-render fallback)
    assert.ok(arcStartError(new Error('Arc zero-copy: vaapi encode failed'), true));
    assert.ok(arcStartError(new Error('seek2mp4 Arc zero-copy: vaapi encode failed'), true));
    assert.ok(arcStartError(new Error('Worker 1 exited unexpectedly with code 1'), true));
    assert.equal(arcStartError(new Error('Worker 1 failed to start'), true), null);
    assert.ok(arcStartError(new Error('Worker 1 failed to start'), false));
    assert.ok(arcStartError(new Error('seek2mp4 stream stalled waiting for subframe 12/60'), true));
    assert.ok(arcStartError(new Error("Chromium's GPU process died 3 times"), true));
    assert.ok(arcStartError(new Error('source renderer crashed'), false));
    assert.ok(arcStartError(new Error('seek2mp4 source renderer crashed'), true));
    assert.ok(arcStartError(new Error('seek2mp4 shared texture handle lost'), true));
    assert.equal(arcStartError(new Error('my page: shared texture data unavailable'), true), null);
    assert.equal(arcStartError(new Error('shared texture handle lost'), false), null);
    for (const started of [false, true]) {
      assert.ok(arcStartError(new Error('Render frame was disposed before the request completed'), started)); // the X server went away
      assert.ok(arcStartError(new Error('seek2mp4 accumulator __beginSegment failed: Arc zero-copy: vaapi failed'), started));
      assert.ok(arcStartError(new Error('Chromium lost the WebGL context of a canvas'), started));
      assert.ok(arcStartError(new Error('Chromium lost the 2D context of a canvas'), started));
      assert.equal(arcStartError(new Error('Too many active WebGL contexts. Oldest context will be lost.'), started), null);
    }
    assert.equal(arcStartError(new Error('page bug'), true), null);
    assert.equal(arcStartError(new Error('window.seek(t) rejected: Error: boom'), true), null);
  });

  it('monotonicProgress never goes backwards', () => {
    const seen = [];
    const report = monotonicProgress((done, total) => seen.push([done, total]));
    report(10, 100);
    report(10, 100);
    report(5, 100);
    report(25, 100);
    report(0, 100);
    report(100, 100);
    assert.deepEqual(seen, [[10, 100], [25, 100], [100, 100]]);
  });
});

describe('arcPlan and electronLaunchArgs', () => {
  it('returns null without SEEK2MP4_ARC=1 or on non-linux', () => {
    assert.equal(arcPlan({ oneShot: true, fps: 60, subframes: 1, transparent: false, encoder: 'auto' }, {}, 'linux', 'x64'), null);
    assert.equal(arcPlan({ oneShot: true, fps: 60, subframes: 1, transparent: false, encoder: 'auto' }, { SEEK2MP4_ARC: '1' }, 'win32', 'x64'), null);
    assert.equal(arcPlan({ oneShot: true, fps: 60, subframes: 1, transparent: false, encoder: 'auto' }, { SEEK2MP4_ARC: '1' }, 'darwin', 'x64'), null);
  });

  it('returns each reason in order and succeeds with valid helperDir, DISPLAY and VAAPI device', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-plan-'));
    const helperDir = path.join(tmp, 'helper');
    fs.mkdirSync(helperDir);
    const devFile = path.join(tmp, 'renderD128');
    fs.writeFileSync(devFile, '');
    const baseEnv = { SEEK2MP4_ARC: '1', DISPLAY: ':0', SEEK2MP4_VAAPI_DEVICE: devFile };
    const baseJob = { oneShot: true, fps: 60, subframes: 1, transparent: false, encoder: 'auto' };

    try {
      assert.equal(arcPlan({ ...baseJob, oneShot: false }, baseEnv, 'linux', 'x64', helperDir)?.reason, 'only render() to an MP4 file uses it');
      assert.equal(arcPlan({ ...baseJob, transparent: true }, baseEnv, 'linux', 'x64', helperDir)?.reason, 'it has no alpha output');
      assert.equal(arcPlan({ ...baseJob, subframes: 2 }, baseEnv, 'linux', 'x64', helperDir)?.reason, 'it has no motion blur');
      assert.match(arcPlan({ ...baseJob, fps: 29.97 }, baseEnv, 'linux', 'x64', helperDir)?.reason, /whole number/);
      assert.equal(arcPlan({ ...baseJob, encoder: 'x264' }, baseEnv, 'linux', 'x64', helperDir)?.reason, '--encoder x264 was asked for');
      assert.equal(arcPlan(baseJob, baseEnv, 'linux', 'arm64', helperDir)?.reason, 'it needs Linux x64');
      assert.equal(arcPlan(baseJob, baseEnv, 'linux', 'x64', helperDir)?.reason, 'native/arc is not built (bash native/arc/build.sh)');

      fs.writeFileSync(path.join(helperDir, 'arcenc'), '');
      fs.writeFileSync(path.join(helperDir, 'dmabuf.node'), '');
      assert.equal(arcPlan(baseJob, { SEEK2MP4_ARC: '1', SEEK2MP4_VAAPI_DEVICE: devFile }, 'linux', 'x64', helperDir)?.reason, 'it needs an X display with DRI3 (DISPLAY is not set)');
      assert.equal(arcPlan(baseJob, { SEEK2MP4_ARC: '1', DISPLAY: ':0', SEEK2MP4_VAAPI_DEVICE: path.join(tmp, 'missing') }, 'linux', 'x64', helperDir)?.reason, 'no VA-API render node is accessible');

      const ok = arcPlan(baseJob, baseEnv, 'linux', 'x64', helperDir);
      assert.deepEqual(ok, { device: devFile, nvidia: false, reason: '' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('electronLaunchArgs uses x11 for ARC_ARGS on linux cpu, leaves default unchanged, and [] on darwin', () => {
    const arcLaunch = electronLaunchArgs('cpu', 'linux', ARC_ARGS);
    assert.ok(arcLaunch.includes('--ozone-platform=x11'));
    assert.ok(!arcLaunch.includes('--ozone-platform=headless'));
    assert.ok(electronLaunchArgs('cpu', 'linux').includes('--ozone-platform=headless'));
    assert.deepEqual(electronLaunchArgs('cpu', 'darwin', ARC_ARGS), []);
  });
});

// Electron cannot open this display, so the zero-copy attempt really starts and really fails. It never gets as far as
// the helper, so arcPlan() may think that native/arc is built.
describe('render() with SEEK2MP4_ARC=1 on a display that does not exist', { skip: process.platform !== 'linux' || process.arch !== 'x64' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-render-'));
  const env = { SEEK2MP4_ARC: '1', DISPLAY: ':9999', SEEK2MP4_VAAPI_DEVICE: path.join(tmp, 'renderD128') };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  before(() => {
    fs.writeFileSync(env.SEEK2MP4_VAAPI_DEVICE, '');
    Object.assign(process.env, env);
    const { existsSync } = fs;
    mock.method(fs, 'existsSync', (p) => /[\\/]native[\\/]arc[\\/](?:arcenc|dmabuf\.node)$/.test(String(p)) || existsSync(p));
  });
  after(() => {
    mock.restoreAll();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (const encoder of ['auto', 'vaapi']) {
    it(`renders once more on the CPU backend, WebGL included, with --encoder ${encoder}`, async () => {
      const entry = path.join(tmp, 'page.html');
      const output = path.join(tmp, encoder + '.mp4');
      fs.writeFileSync(entry, '<body><script>if (!document.createElement("canvas").getContext("webgl")) throw new Error("no WebGL"); '
        + 'window.seek = (t) => { document.body.style.background = `rgb(${Math.round(t * 400)},0,0)`; }</script>');
      const notes = [];
      const write = process.stderr.write;
      process.stderr.write = (chunk, ...rest) => { notes.push(String(chunk)); return write.call(process.stderr, chunk, ...rest); };
      let res;
      try {
        res = await render({ entry, output, width: 160, height: 96, fps: 30, duration: 0.5, encoder });
      } finally {
        process.stderr.write = write;
      }
      assert.equal(notes.filter((n) => /zero-copy path did not start \(Worker 0 exited/.test(n)).length, 1, notes.join(''));
      assert.notEqual(res.encoder, 'vaapi');
      assert.equal(res.frames, 15);
      const frames = execFileSync(resolveFfmpeg(), ['-v', 'error', '-i', output, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 26 });
      assert.equal(frames.length, 15 * 160 * 96);
    });
  }
});

describe('arcPlan automatic mode, arcKey, and ARC_ARGS', () => {
  it('ARC_ARGS includes headless font and reduced-motion switches', () => {
    assert.ok(ARC_ARGS.includes('--system-font-family=sans'));
    assert.ok(ARC_ARGS.includes('--force-prefers-no-reduced-motion'));
  });

  it('arcPlan automatic mode checks conditions, skips isVerified when ineligible, and calls isVerified with device', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-arcplan-'));
    try {
      fs.writeFileSync(path.join(tmp, 'arcenc'), 'bin1');
      fs.writeFileSync(path.join(tmp, 'dmabuf.node'), 'bin2');
      const devDir = path.join(tmp, 'dri');
      fs.mkdirSync(devDir);
      // Note: findVaapiDevice reads /dev/dri, so we only test up to DISPLAY / isVerified if /dev/dri/renderD128 exists,
      // or we test all the early-return conditions where isVerified must NOT be called.
      const fakeDev = path.join(tmp, 'renderD128');
      fs.writeFileSync(fakeDev, '');
      const baseJob = { oneShot: true, fps: 60, subframes: 1, transparent: false, encoder: 'auto' };
      const baseEnv = { DISPLAY: ':0', SEEK2MP4_VAAPI_DEVICE: fakeDev };

      let calls = 0;
      const neverCalled = () => { calls++; return true; };

      assert.equal(arcPlan(baseJob, { ...baseEnv, SEEK2MP4_ARC: '0' }, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan(baseJob, { ...baseEnv, SEEK2MP4_BACKEND: 'cpu' }, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan(baseJob, { ...baseEnv, SEEK2MP4_BACKEND: ' CPU ' }, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan(baseJob, { ...baseEnv, SEEK2MP4_CPU_WEBGL: 'swiftshader' }, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan(baseJob, { ...baseEnv, SEEK2MP4_CPU_WASM: '1' }, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan(baseJob, { ...baseEnv, SEEK2MP4_SHM_CAPTURE: '0' }, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan({ ...baseJob, cpuOnly: true }, baseEnv, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan({ ...baseJob, oneShot: false }, baseEnv, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan({ ...baseJob, transparent: true }, baseEnv, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan({ ...baseJob, subframes: 2 }, baseEnv, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan({ ...baseJob, fps: 29.97 }, baseEnv, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan({ ...baseJob, encoder: 'x264' }, baseEnv, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan(baseJob, baseEnv, 'linux', 'arm64', tmp, neverCalled), null);
      assert.equal(arcPlan(baseJob, { SEEK2MP4_VAAPI_DEVICE: fakeDev }, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(arcPlan(baseJob, baseEnv, 'linux', 'x64', path.join(tmp, 'missing'), neverCalled), null);
      assert.equal(calls, 0);

      // isVerified => false returns null
      assert.equal(arcPlan(baseJob, baseEnv, 'linux', 'x64', tmp, () => false), null);

      // SEEK2MP4_ARC=1 ignores isVerified
      const asked = arcPlan({ ...baseJob, oneShot: false }, { ...baseEnv, SEEK2MP4_ARC: '1' }, 'linux', 'x64', tmp, neverCalled);
      assert.equal(asked?.device, null);
      assert.ok(asked?.reason.includes('render()'));
      assert.equal(calls, 0);

      // SEEK2MP4_ARC=0 wins over SEEK2MP4_BACKEND etc.
      assert.equal(arcPlan(baseJob, { DISPLAY: ':0', SEEK2MP4_VAAPI_DEVICE: fakeDev, SEEK2MP4_ARC: '0' }, 'linux', 'x64', tmp, neverCalled), null);
      assert.equal(calls, 0);

      // Accepted case: temporary file as SEEK2MP4_VAAPI_DEVICE, isVerified called once with that device
      const seenDevs = [];
      const accepted = arcPlan(baseJob, baseEnv, 'linux', 'x64', tmp, (d) => {
        seenDevs.push(d);
        return true;
      });
      assert.deepEqual(accepted, { device: fakeDev, nvidia: false, reason: '' });
      assert.deepEqual(seenDevs, [fakeDev]);

      // SEEK2MP4_ARC=1 ignores cpuOnly
      const forcedCpuOnly = arcPlan({ ...baseJob, cpuOnly: true }, { ...baseEnv, SEEK2MP4_ARC: '1' }, 'linux', 'x64', tmp, neverCalled);
      assert.deepEqual(forcedCpuOnly, { device: fakeDev, nvidia: false, reason: '' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('arcKey returns empty string without sysfs identity, and changes with env vars and helper files', { skip: process.platform === 'win32' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-arckey-'));
    try {
      const arcenc = path.join(tmp, 'arcenc');
      const dmabuf = path.join(tmp, 'dmabuf.node');
      fs.writeFileSync(arcenc, 'v1');
      fs.writeFileSync(dmabuf, 'd1');

      // Plain temp file has rdev 0 -> no sysfs identity -> ''
      const plainFile = path.join(tmp, 'plain');
      fs.writeFileSync(plainFile, '');
      assert.equal(arcKey(plainFile, { DISPLAY: ':0' }, tmp), '');

      // Fake sysfs root for rdev 0 (0:0)
      const sysRoot = path.join(tmp, 'sys');
      const devDir = path.join(sysRoot, 'dev', 'char', '0:0', 'device');
      fs.mkdirSync(devDir, { recursive: true });
      fs.writeFileSync(path.join(devDir, 'vendor'), '0x8086\n');
      fs.writeFileSync(path.join(devDir, 'device'), '0x56a5\n');

      const baseEnv = { DISPLAY: ':0', LIBVA_DRIVERS_PATH: '' };
      const k1 = arcKey(plainFile, baseEnv, tmp, sysRoot);
      const k2 = arcKey(plainFile, baseEnv, tmp, sysRoot);
      assert.ok(k1.length > 0);
      assert.equal(k1, k2);

      for (const [k, v] of [
        ['DISPLAY', ':1'],
        ['LIBVA_DRIVER_NAME', 'iHD'],
        ['LIBVA_DRIVERS_PATH', '/opt/va'],
        ['VK_DRIVER_FILES', '/opt/vk.json'],
        ['VK_ICD_FILENAMES', '/opt/icd.json'],
        ['DRI_PRIME', '1'],
        ['LD_LIBRARY_PATH', '/opt/lib'],
        ['LD_PRELOAD', '/opt/preload.so'],
        ['SEEK2MP4_CHROMIUM_ARGS', '--foo']
      ]) {
        assert.notEqual(k1, arcKey(plainFile, { ...baseEnv, [k]: v }, tmp, sysRoot), `${k} should change arcKey`);
      }

      fs.writeFileSync(arcenc, 'v2');
      assert.notEqual(k1, arcKey(plainFile, baseEnv, tmp, sysRoot));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('arcPlan with fake sysRoot handles NVIDIA and Intel nodes, encoders, and automatic mode', { skip: process.platform === 'win32' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-arcplan-nv-'));
    try {
      const devFile = path.join(tmp, 'renderD128');
      fs.writeFileSync(devFile, '');
      const sysRoot = path.join(tmp, 'sys');
      const devDir = path.join(sysRoot, 'dev', 'char', '0:0', 'device');
      fs.mkdirSync(devDir, { recursive: true });
      const helperDir = path.join(tmp, 'arc');
      const nvDir = path.join(helperDir, 'nvidia');
      fs.mkdirSync(nvDir, { recursive: true });
      fs.writeFileSync(path.join(helperDir, 'dmabuf.node'), '');

      const baseJob = { oneShot: true, fps: 60, subframes: 1, transparent: false, encoder: 'auto' };
      const askedEnv = { SEEK2MP4_ARC: '1', DISPLAY: ':0', SEEK2MP4_VAAPI_DEVICE: devFile };
      const autoEnv = { DISPLAY: ':0', SEEK2MP4_VAAPI_DEVICE: devFile };
      const neverCalled = () => { throw new Error('isVerified should not be called'); };

      // NVIDIA node with only VA-API helper built
      fs.writeFileSync(path.join(devDir, 'vendor'), '0x10de\n');
      fs.writeFileSync(path.join(helperDir, 'arcenc'), '');
      assert.equal(
        arcPlan(baseJob, askedEnv, 'linux', 'x64', helperDir, undefined, sysRoot)?.reason,
        'the NVIDIA part of native/arc is not built (bash native/arc/build.sh nvidia)'
      );
      assert.equal(arcPlan(baseJob, autoEnv, 'linux', 'x64', helperDir, neverCalled, sysRoot), null);

      // Build NVIDIA files too
      fs.writeFileSync(path.join(nvDir, 'nvarcenc'), '');
      fs.writeFileSync(path.join(nvDir, 'libvkimport_layer.so'), '');
      fs.writeFileSync(path.join(nvDir, 'vkimport_layer.json'), '');
      assert.deepEqual(arcPlan(baseJob, askedEnv, 'linux', 'x64', helperDir, undefined, sysRoot), { device: devFile, nvidia: true, reason: '' });
      assert.deepEqual(arcPlan({ ...baseJob, encoder: 'nvenc' }, askedEnv, 'linux', 'x64', helperDir, undefined, sysRoot), { device: devFile, nvidia: true, reason: '' });
      assert.equal(arcPlan({ ...baseJob, encoder: 'vaapi' }, askedEnv, 'linux', 'x64', helperDir, undefined, sysRoot)?.reason, '--encoder vaapi was asked for');
      assert.equal(arcPlan({ ...baseJob, encoder: 'vaapi' }, autoEnv, 'linux', 'x64', helperDir, neverCalled, sysRoot), null);

      // Intel node with only NVIDIA helper built
      fs.writeFileSync(path.join(devDir, 'vendor'), '0x8086\n');
      fs.rmSync(path.join(helperDir, 'arcenc'));
      assert.equal(
        arcPlan(baseJob, askedEnv, 'linux', 'x64', helperDir, undefined, sysRoot)?.reason,
        'native/arc is not built (bash native/arc/build.sh)'
      );
      assert.equal(arcPlan(baseJob, autoEnv, 'linux', 'x64', helperDir, neverCalled, sysRoot), null);

      // Intel node with VA-API helper built
      fs.writeFileSync(path.join(helperDir, 'arcenc'), '');
      assert.deepEqual(arcPlan(baseJob, askedEnv, 'linux', 'x64', helperDir, undefined, sysRoot), { device: devFile, nvidia: false, reason: '' });
      assert.deepEqual(arcPlan({ ...baseJob, encoder: 'vaapi' }, askedEnv, 'linux', 'x64', helperDir, undefined, sysRoot), { device: devFile, nvidia: false, reason: '' });
      assert.equal(arcPlan({ ...baseJob, encoder: 'nvenc' }, askedEnv, 'linux', 'x64', helperDir, undefined, sysRoot)?.reason, '--encoder nvenc was asked for');
      assert.equal(arcPlan({ ...baseJob, encoder: 'nvenc' }, autoEnv, 'linux', 'x64', helperDir, neverCalled, sysRoot), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('findNvidiaRenderNode skips an integrated GPU that comes first', { skip: process.platform !== 'linux' }, () => {
    // Two character devices that always exist stand in for the render nodes: the vendor is looked up by device number.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-two-gpus-'));
    try {
      const dri = path.join(tmp, 'dri');
      const sysRoot = path.join(tmp, 'sys');
      fs.mkdirSync(dri);
      for (const [node, dev, id, vendor] of [['renderD128', '/dev/null', '1:3', '0x1002'], ['renderD129', '/dev/zero', '1:5', '0x10de']]) {
        fs.symlinkSync(dev, path.join(dri, node));
        fs.mkdirSync(path.join(sysRoot, 'dev', 'char', id, 'device'), { recursive: true });
        fs.writeFileSync(path.join(sysRoot, 'dev', 'char', id, 'device', 'vendor'), vendor + '\n');
      }
      assert.equal(findNvidiaRenderNode(sysRoot, dri), path.join(dri, 'renderD129'));
      fs.rmSync(path.join(dri, 'renderD129'));
      assert.equal(findNvidiaRenderNode(sysRoot, dri), null);
      assert.equal(findNvidiaRenderNode(sysRoot, path.join(tmp, 'missing')), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('arcKey separates Intel and NVIDIA fingerprints', { skip: process.platform === 'win32' }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-arckey-nv-'));
    try {
      const helperDir = path.join(tmp, 'arc');
      const nvDir = path.join(helperDir, 'nvidia');
      fs.mkdirSync(nvDir, { recursive: true });
      fs.writeFileSync(path.join(helperDir, 'arcenc'), 'a1');
      fs.writeFileSync(path.join(helperDir, 'dmabuf.node'), 'd1');
      const nvarcenc = path.join(nvDir, 'nvarcenc');
      const layer = path.join(nvDir, 'libvkimport_layer.so');
      fs.writeFileSync(nvarcenc, 'n1');
      fs.writeFileSync(layer, 'l1');

      const devFile = path.join(tmp, 'renderD128');
      fs.writeFileSync(devFile, '');
      const sysRoot = path.join(tmp, 'sys');
      const devDir = path.join(sysRoot, 'dev', 'char', '0:0', 'device');
      fs.mkdirSync(devDir, { recursive: true });
      fs.writeFileSync(path.join(devDir, 'vendor'), '0x8086\n');
      fs.writeFileSync(path.join(devDir, 'device'), '0x56a5\n');

      const procRoot = path.join(tmp, 'proc');
      const nvVer = path.join(procRoot, 'driver', 'nvidia', 'version');
      fs.mkdirSync(path.dirname(nvVer), { recursive: true });
      fs.writeFileSync(nvVer, 'NVRM version: 550.00\n');

      const baseEnv = { DISPLAY: ':0', LIBVA_DRIVERS_PATH: '' };
      const intel1 = arcKey(devFile, baseEnv, helperDir, sysRoot, procRoot);
      fs.writeFileSync(nvarcenc, 'n2');
      fs.writeFileSync(nvVer, 'NVRM version: 555.00\n');
      assert.equal(intel1, arcKey(devFile, baseEnv, helperDir, sysRoot, procRoot));

      fs.writeFileSync(path.join(devDir, 'vendor'), '0x10de\n');
      const nv1 = arcKey(devFile, baseEnv, helperDir, sysRoot, procRoot);
      assert.notEqual(nv1, intel1);

      fs.writeFileSync(nvarcenc, 'n3');
      const nv2 = arcKey(devFile, baseEnv, helperDir, sysRoot, procRoot);
      assert.notEqual(nv2, nv1);

      fs.writeFileSync(layer, 'l2');
      const nv3 = arcKey(devFile, baseEnv, helperDir, sysRoot, procRoot);
      assert.notEqual(nv3, nv2);

      fs.writeFileSync(nvVer, 'NVRM version: 560.00\n');
      const nv4 = arcKey(devFile, baseEnv, helperDir, sysRoot, procRoot);
      assert.notEqual(nv4, nv3);

      assert.notEqual(nv4, arcKey(devFile, { ...baseEnv, VK_INSTANCE_LAYERS: 'custom' }, helperDir, sysRoot, procRoot));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('arcChildEnv sets device and NVIDIA Vulkan layer variables', () => {
    const helperDir = '/opt/arc';
    assert.deepEqual(arcChildEnv({ device: '/dev/dri/renderD128', nvidia: false }, {}, helperDir), {
      SEEK2MP4_VAAPI_DEVICE: '/dev/dri/renderD128'
    });
    assert.deepEqual(arcChildEnv({ device: '/dev/dri/renderD129', nvidia: true }, {}, helperDir), {
      SEEK2MP4_VAAPI_DEVICE: '/dev/dri/renderD129',
      SEEK2MP4_ARC_NVIDIA: '1',
      VK_ADD_LAYER_PATH: path.join(helperDir, 'nvidia'),
      VK_INSTANCE_LAYERS: 'VK_LAYER_SEEK2MP4_dmabuf_import'
    });
    assert.deepEqual(
      arcChildEnv(
        { device: '/dev/dri/renderD129', nvidia: true },
        { VK_ADD_LAYER_PATH: '/user/layers', VK_INSTANCE_LAYERS: 'VK_LAYER_USER' },
        helperDir
      ),
      {
        SEEK2MP4_VAAPI_DEVICE: '/dev/dri/renderD129',
        SEEK2MP4_ARC_NVIDIA: '1',
        VK_ADD_LAYER_PATH: `${path.join(helperDir, 'nvidia')}:/user/layers`,
        VK_INSTANCE_LAYERS: 'VK_LAYER_SEEK2MP4_dmabuf_import:VK_LAYER_USER'
      }
    );
  });

  it('createArcAddon(fake, true) starts nvidia/nvarcenc and names nvarcenc on timeout', () => {
    let startedArgv = null;
    const fake = {
      start: (argv) => { startedArgv = argv; return [1, 2]; },
      recv: () => null,
      stop: () => {}
    };
    const res = createArcAddon(fake, true).init(1280, 720, 1, 0, false, 60, 18);
    assert.equal(res.ok, false);
    assert.ok(startedArgv[0].endsWith(path.join('nvidia', 'nvarcenc')));
    assert.match(res.error, /nvarcenc timed out/);
  });
});

const packageDir = path.resolve(import.meta.dirname, '..');
const nvidiaPlan = process.platform === 'linux' && process.arch === 'x64'
  ? arcPlan({ oneShot: true, fps: 30, subframes: 1, transparent: false, encoder: 'nvenc' }, { ...process.env, SEEK2MP4_ARC: '1' })
  : null;
describe('NVIDIA zero-copy render', { skip: !nvidiaPlan?.nvidia && 'needs an NVIDIA GPU, native/arc built for it, and an X display' }, () => {
  it('draws a high-performance WebGL canvas and fract() noise like the CPU backend', { timeout: 60000 }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-nv-webgl-'));
    const before = { arc: process.env.SEEK2MP4_ARC, webgl: process.env.SEEK2MP4_CPU_WEBGL };
    try {
      // The background shader of bench/pages/webgl.html, from the time on where fused arithmetic tears it.
      const page = fs.readFileSync(path.join(packageDir, 'bench', 'pages', 'webgl.html'), 'utf8');
      const entry = path.join(tmp, 'page.html');
      fs.writeFileSync(entry, page.replace('</body>', '<script>{ const seek = window.seek; window.seek = (t) => seek(14.5 + t); }</script></body>'));
      const files = {};
      for (const arc of ['0', '1']) {
        process.env.SEEK2MP4_ARC = arc;
        process.env.SEEK2MP4_CPU_WEBGL = 'swiftshader';
        files[arc] = path.join(tmp, `${arc}.mp4`);
        const res = await render({ entry, output: files[arc], width: 1920, height: 1080, fps: 30, duration: 0.5, workers: 1, encoder: arc === '1' ? 'nvenc' : 'x264', qp: arc === '1' ? 6 : undefined });
        assert.equal(res.frames, 15);
        if (arc === '1') assert.equal(res.encoder, 'nvenc');
      }
      const { frame } = await comparePictures(resolveFfmpeg(), files['0'], files['1'], 1920, 1080);
      assert.ok(frame.psnr >= 40, `frame ${frame.index} differs from the CPU backend: ${frame.psnr.toFixed(1)} dB`);
    } finally {
      for (const [name, value] of [['SEEK2MP4_ARC', before.arc], ['SEEK2MP4_CPU_WEBGL', before.webgl]]) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
