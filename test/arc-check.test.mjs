import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from './parts.mjs';
import { ARC_CHECK_PAGE, checkArc, comparePictures, framePsnr } from '../dist/arc-check.js';
import { resolveFfmpeg } from '../dist/index.js';
import { isArcVerified, replaceSetupState, verifyAndSaveArcState } from '../dist/setup.js';

function makeYuv420p(width, height, fillY = 128, fillU = 128, fillV = 128) {
  const ySize = width * height;
  const uvSize = (width >> 1) * (height >> 1);
  const buf = new Uint8Array(ySize + 2 * uvSize);
  buf.fill(fillY, 0, ySize);
  buf.fill(fillU, ySize, ySize + uvSize);
  buf.fill(fillV, ySize + uvSize);
  return buf;
}

describe('framePsnr', () => {
  it('returns 99 for identical frames', () => {
    const a = makeYuv420p(128, 128);
    const b = makeYuv420p(128, 128);
    assert.deepEqual(framePsnr(a, b, 128, 128), { frame: 99, block: 99 });
  });

  it('one changed 64x64 block lowers block PSNR but hardly frame PSNR', () => {
    const w = 256, h = 256;
    const a = makeYuv420p(w, h, 100);
    const b = makeYuv420p(w, h, 100);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        b[y * w + x] = 200;
      }
    }
    const res = framePsnr(a, b, w, h);
    assert.ok(res.block < 15, `expected block < 15, got ${res.block}`);
    assert.ok(res.frame > 20, `expected frame > 20, got ${res.frame}`);
    assert.ok(res.frame - res.block > 10);
  });

  it('detects chroma-only changes', () => {
    const w = 128, h = 128;
    const a = makeYuv420p(w, h, 128, 128, 128);
    const b = makeYuv420p(w, h, 128, 200, 128);
    const res = framePsnr(a, b, w, h);
    assert.ok(res.frame < 30);
    assert.ok(res.block < 30);
  });

  it('handles sizes that are not multiples of 64', () => {
    const w = 100, h = 70;
    const a = makeYuv420p(w, h, 128);
    const b = makeYuv420p(w, h, 128);
    b[69 * w + 99] = 255;
    const res = framePsnr(a, b, w, h);
    assert.ok(res.block < res.frame);
    assert.ok(res.block < 50);
  });
});

describe('comparePictures', () => {
  it('compares equal, frame-replaced, and different-length lavfi videos', async () => {
    const ffmpeg = resolveFfmpeg();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-cmp-'));
    try {
      const f1 = path.join(tmp, 'a.mp4');
      const f2 = path.join(tmp, 'b.mp4');
      const f3 = path.join(tmp, 'c.mp4');
      const fShort = path.join(tmp, 'short.mp4');

      execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=10:d=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f1]);
      fs.copyFileSync(f1, f2);
      // Frame 2 (t=0.2..0.3) is white
      execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', "color=c=black:s=64x64:r=10:d=0.5,drawbox=t=fill:color=white:enable='eq(n,2)'", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f3]);
      execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=10:d=0.3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fShort]);

      const eq = await comparePictures(ffmpeg, f1, f2, 64, 64);
      assert.equal(eq.frames, 5);
      assert.ok(eq.frame.psnr >= 99);
      assert.ok(eq.block.psnr >= 99);

      const diff = await comparePictures(ffmpeg, f1, f3, 64, 64);
      assert.equal(diff.frames, 5);
      assert.equal(diff.frame.index, 2);
      assert.ok(diff.frame.psnr < 20);

      await assert.rejects(() => comparePictures(ffmpeg, f1, fShort, 64, 64), /frame count mismatch/);

      // 300-frame vs 3-frame: rejects without unhandledRejection from the killed ffmpeg's exitPromise
      const f300 = path.join(tmp, 'f300.mp4');
      execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=60:d=5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f300]);
      let unhandled = 0;
      const onUnhandled = () => { unhandled++; };
      process.on('unhandledRejection', onUnhandled);
      try {
        await assert.rejects(() => comparePictures(ffmpeg, f300, fShort, 64, 64), /frame count mismatch/);
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(unhandled, 0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }

      // Non-video file: error mentions ffmpeg
      const notVideo = path.join(tmp, 'not-a-video.mp4');
      fs.writeFileSync(notVideo, 'not a video');
      await assert.rejects(() => comparePictures(ffmpeg, fShort, notVideo, 64, 64), /ffmpeg/);

      // Odd chunk boundaries: 160x120 yuv420p is 28800 bytes per frame (not a divisor/multiple of 64 KB)
      const fOddA = path.join(tmp, 'oddA.mp4');
      const fOddB = path.join(tmp, 'oddB.mp4');
      execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=30:d=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fOddA]);
      execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=30:d=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fOddB]);
      const oddRes = await comparePictures(ffmpeg, fOddA, fOddB, 160, 120);
      assert.equal(oddRes.frames, 15);
      assert.ok(oddRes.frame.psnr >= 99);
      assert.ok(oddRes.block.psnr >= 99);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('comparePictures: abort', { skip: process.platform === 'win32' }, () => {
  it('rejects only after decoders that ignore SIGTERM are gone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-check-abort-'));
    try {
      const stuck = path.join(dir, 'stuck.sh');
      fs.writeFileSync(stuck, `#!/bin/sh\ntrap '' TERM\necho $$ >> "${dir}/pids"\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 });
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 300);
      await assert.rejects(comparePictures(stuck, 'a', 'b', 64, 64, abort.signal));
      const pids = fs.readFileSync(path.join(dir, 'pids'), 'utf8').trim().split('\n').map(Number);
      assert.equal(pids.length, 2);
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('checkArc', () => {
  const okCompare = async () => ({ frames: 240, frame: { psnr: 50, index: 0 }, block: { psnr: 35, index: 0 } });
  const okDescribe = async () => ({
    video: 'Stream #0:0[0x1](und): Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080, 60 fps, 60 tbr',
    durationSec: 4.0
  });
  const okRun = async (mode) => ({
    wallMs: mode === '0' ? 3000 : 1500,
    gpuRenderer: mode === '0' ? 'SwiftShader' : 'Zero-copy (VA-API)'
  });

  it('returns ok when zero-copy starts, picture matches, and it is faster', async () => {
    const res = await checkArc({}, okRun, okCompare, okDescribe);
    assert.deepEqual(res, { ok: true, arcMs: 1500, cpuMs: 3000 });
  });

  it('fails when zero-copy did not start', async () => {
    const res = await checkArc({}, async () => ({
      wallMs: 2000,
      gpuRenderer: 'SwiftShader'
    }), okCompare, okDescribe);
    assert.equal(res.ok, false);
    assert.ok(res.reason.length > 0);
  });

  it('returns first line without seek2mp4 prefix when zero-copy render throws', async () => {
    const res = await checkArc({}, async (mode) => {
      if (mode === '1') throw new Error('seek2mp4 Arc zero-copy: vaapi failed\nsecond line');
      return { wallMs: 2000, gpuRenderer: 'SwiftShader' };
    }, okCompare, okDescribe);
    assert.deepEqual(res, { ok: false, reason: 'Arc zero-copy: vaapi failed' });
  });

  it('fails when picture differs', async () => {
    const res = await checkArc({}, okRun, async () => ({ frames: 240, frame: { psnr: 19.5, index: 51 }, block: { psnr: 9.3, index: 51 } }), okDescribe);
    assert.deepEqual(res, { ok: false, reason: 'frame 51 differs from the CPU backend (19.5 dB)' });
  });

  it('fails when only block threshold fails', async () => {
    const res = await checkArc({}, okRun, async () => ({ frames: 240, frame: { psnr: 45, index: 0 }, block: { psnr: 25.0, index: 12 } }), okDescribe);
    assert.deepEqual(res, { ok: false, reason: 'part of frame 12 differs from the CPU backend (25.0 dB)' });
  });

  it('fails when frame count is not 240', async () => {
    const res = await checkArc({}, okRun, async () => ({ frames: 239, frame: { psnr: 50, index: 0 }, block: { psnr: 35, index: 0 } }), okDescribe);
    assert.equal(res.ok, false);
    assert.match(res.reason, /239/);
  });

  it('fails when video stream description is wrong', async () => {
    const good = { video: 'Stream #0:0[0x1](und): Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080, 60 fps, 60 tbr', durationSec: 4.0 };
    assert.equal((await checkArc({}, okRun, okCompare, async () => good)).ok, true);
    const bads = [
      { ...good, video: good.video.replace('60 fps,', '160 fps,') },
      { ...good, video: good.video.replace('bt709, progressive', 'bt709/smpte170m/smpte170m') },
      { ...good, video: good.video.replace('1920x1080', '1280x720') },
      { ...good, video: good.video.replace('h264', 'hevc') },
      { ...good, durationSec: 1.5 }
    ];
    for (const bad of bads) {
      const res = await checkArc({}, okRun, okCompare, async () => bad);
      assert.equal(res.ok, false);
      assert.match(res.reason, /^the video is described wrongly \(/);
    }
  });

  it('fails when slower twice or within 10% margin (0.95)', async () => {
    const res = await checkArc({}, async (mode) => ({
      wallMs: mode === '0' ? 2900 : 3100,
      gpuRenderer: mode === '0' ? 'SwiftShader' : 'Zero-copy (VA-API)'
    }), okCompare, okDescribe);
    assert.deepEqual(res, { ok: false, reason: 'it is not faster here (3.10 s against 2.90 s)' });

    let pairs = 0;
    const res95 = await checkArc({}, async (mode) => {
      if (mode === '0') pairs++;
      return { wallMs: mode === '0' ? 1000 : 950, gpuRenderer: mode === '0' ? 'SwiftShader' : 'Zero-copy (VA-API)' };
    }, okCompare, okDescribe);
    assert.equal(pairs, 2);
    assert.equal(res95.ok, false);
  });

  it('rejects when slow first pair is followed by a bad second pair', async () => {
    let n = 0;
    const res = await checkArc({}, async (mode) => {
      n++;
      if (n <= 2) return { wallMs: mode === '0' ? 2900 : 3100, gpuRenderer: mode === '0' ? 'SwiftShader' : 'Zero-copy (VA-API)' };
      return { wallMs: mode === '0' ? 3000 : 2000, gpuRenderer: 'SwiftShader' };
    }, okCompare, okDescribe);
    assert.deepEqual(res, { ok: false, reason: 'it did not start' });

    let call = 0;
    const resBadPic = await checkArc({}, async (mode) => ({
      wallMs: mode === '0' ? 2900 : 3100,
      gpuRenderer: mode === '0' ? 'SwiftShader' : 'Zero-copy (VA-API)'
    }), async () => {
      call++;
      return call === 1
        ? { frames: 240, frame: { psnr: 50, index: 0 }, block: { psnr: 35, index: 0 } }
        : { frames: 240, frame: { psnr: 19.5, index: 5 }, block: { psnr: 9.3, index: 5 } };
    }, okDescribe);
    assert.deepEqual(resBadPic, { ok: false, reason: 'frame 5 differs from the CPU backend (19.5 dB)' });

    let descCall = 0;
    const resBadDesc = await checkArc({}, async (mode) => ({
      wallMs: mode === '0' ? 2900 : 3100,
      gpuRenderer: mode === '0' ? 'SwiftShader' : 'Zero-copy (VA-API)'
    }), okCompare, async () => {
      descCall++;
      return descCall === 1 ? await okDescribe() : { video: 'Stream #0:0: Video: vp9', durationSec: 4.0 };
    });
    assert.equal(resBadDesc.ok, false);
    assert.match(resBadDesc.reason, /^the video is described wrongly/);
  });

  it('succeeds when slower first then faster on retry', async () => {
    let n = 0;
    const res = await checkArc({}, async (mode) => {
      n++;
      if (n <= 2) return { wallMs: mode === '0' ? 2900 : 3100, gpuRenderer: mode === '0' ? 'SwiftShader' : 'Zero-copy (VA-API)' };
      return { wallMs: mode === '0' ? 3000 : 2000, gpuRenderer: mode === '0' ? 'SwiftShader' : 'Zero-copy (VA-API)' };
    }, okCompare, okDescribe);
    assert.deepEqual(res, { ok: true, arcMs: 2000, cpuMs: 2900 });
  });

  it('returns deadline reason when runner never resolves', async () => {
    const res = await checkArc({ deadlineMs: 50 }, () => new Promise(() => {}), okCompare, okDescribe);
    assert.deepEqual(res, { ok: false, reason: 'the check took longer than 120 s' });
  });

  it('waits for running operation to settle on deadline before removing temp folder', async () => {
    let dirExistsAtEnd = false;
    const res = await checkArc({ deadlineMs: 30 }, async (_mode, output) => {
      await new Promise((r) => setTimeout(r, 200));
      dirExistsAtEnd = fs.existsSync(path.dirname(output));
      return { wallMs: 100, gpuRenderer: 'SwiftShader' };
    }, okCompare, okDescribe);
    assert.deepEqual(res, { ok: false, reason: 'the check took longer than 120 s' });
    assert.equal(dirExistsAtEnd, true);
  });

  it('ARC_CHECK_PAGE contains no external URL', () => {
    assert.equal(/https?:\/\//i.test(ARC_CHECK_PAGE), false);
  });
});

describe('isArcVerified and verifyAndSaveArcState', () => {
  it('returns true only for matching key and packageVersion', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-state-'));
    const stateFile = path.join(tmp, 'setup.json');
    const prev = process.env.SEEK2MP4_SETUP_STATE;
    process.env.SEEK2MP4_SETUP_STATE = stateFile;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
      fs.writeFileSync(stateFile, JSON.stringify({ v: 1, packageVersion: pkg.version, arcKey: 'key-1' }));
      assert.equal(isArcVerified('key-1'), true);
      assert.equal(isArcVerified('key-2'), false);
      assert.equal(isArcVerified(''), false);

      fs.writeFileSync(stateFile, JSON.stringify({ v: 1, packageVersion: '0.0.0-other', arcKey: 'key-1' }));
      assert.equal(isArcVerified('key-1'), false);
    } finally {
      if (prev === undefined) delete process.env.SEEK2MP4_SETUP_STATE;
      else process.env.SEEK2MP4_SETUP_STATE = prev;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('removes old approval when check fails and never keeps an old key', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-arcstate-'));
    const statePath = path.join(tmp, 'setup.json');
    const baseState = {
      v: 1, packageVersion: '0.2.10', electronVersion: '35.0.0', gpuRenderer: 'SwiftShader',
      nvidiaGpus: [], nvenc: false, nvof: false, ffmpeg: 'ffmpeg', checkedAt: new Date().toISOString()
    };
    try {
      fs.writeFileSync(statePath, JSON.stringify({ ...baseState, arcKey: 'old-key' }));
      const failCheck = await verifyAndSaveArcState({
        state: baseState,
        statePath,
        device: '/dev/dri/renderD128',
        getArcKey: () => 'new-key',
        check: async () => ({ ok: false, reason: 'too slow' })
      });
      assert.equal(failCheck.status, 'warn');
      assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).arcKey, undefined);

      // Changed key during check
      let n = 0;
      const changedCheck = await verifyAndSaveArcState({
        state: baseState,
        statePath,
        device: '/dev/dri/renderD128',
        getArcKey: () => (++n === 1 ? 'k1' : 'k2'),
        check: async () => ({ ok: true, arcMs: 1000, cpuMs: 2000 })
      });
      assert.equal(changedCheck.status, 'warn');
      assert.match(changedCheck.summary, /changed during the check/);
      assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).arcKey, undefined);

      // Success saves new key
      const okCheck = await verifyAndSaveArcState({
        state: baseState,
        statePath,
        device: '/dev/dri/renderD128',
        getArcKey: () => 'verified-key',
        check: async () => ({ ok: true, arcMs: 1000, cpuMs: 2000 })
      });
      assert.equal(okCheck.status, 'ok');
      assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).arcKey, 'verified-key');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps the unapproved state when the approval cannot be written', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-state-'));
    const statePath = path.join(dir, 'state.json');
    try {
      const { renameSync } = fs;
      let n = 0;
      t.mock.method(fs, 'renameSync', (...a) => { if (++n === 2) throw new Error('disk full'); return renameSync(...a); });
      const check = await verifyAndSaveArcState({
        state: { v: 1, packageVersion: 'x' }, statePath, device: '/dev/x', getArcKey: () => 'key',
        check: async () => ({ ok: true, arcMs: 1000, cpuMs: 3000 })
      });
      assert.equal(check.status, 'warn');
      assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), { v: 1, packageVersion: 'x' });
      assert.deepEqual(fs.readdirSync(dir), ['state.json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says so when an older approval can be neither replaced nor removed', (t) => {
    const fail = () => { throw new Error('read-only'); };
    for (const name of ['writeFileSync', 'renameSync', 'rmSync']) t.mock.method(fs, name, fail);
    const check = replaceSetupState({ v: 1, packageVersion: 'x' }, path.join(os.tmpdir(), 'arc-state-none.json'));
    assert.match(check.summary, /cannot be saved .*SEEK2MP4_ARC=0/);
  });
});
