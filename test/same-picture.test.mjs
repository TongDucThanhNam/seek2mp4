// The comparison that most render tests rely on: noise passes, mistakes do not.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from './parts.mjs';
import { assertSamePicture, comparePictures } from './same-picture.mjs';
import { resolveFfmpeg } from '../dist/index.js';

describe('assertSamePicture', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-same-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const film = (name, filter, { source = 'testsrc2=s=320x180:r=30:d=1', more = ['-an'], qp = '0' } = {}) => {
    const out = path.join(dir, name);
    const r = spawnSync(resolveFfmpeg(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', source, '-f', 'lavfi', '-i', 'sine=f=440:d=1', '-map', '0:v', '-vf', filter,
      ...more, '-c:v', 'libx264', '-pix_fmt', 'yuv444p', '-qp', qp, out], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    return out;
  };
  // As in an ordinary run, and without notices: those are for renders that really differed.
  const strictOff = (fn) => {
    const saved = { ...process.env };
    delete process.env.SEEK2MP4_TEST_SAME_BYTES;
    delete process.env.GITHUB_ACTIONS;
    try { return fn(); } finally {
      for (const k of ['SEEK2MP4_TEST_SAME_BYTES', 'GITHUB_ACTIONS']) if (saved[k] !== undefined) process.env[k] = saved[k];
    }
  };

  it('accepts the same frames in other bytes, and noise nobody can see', () => strictOff(() => {
    const a = film('a.mp4', 'null'), other = film('b.mp4', 'null', { more: ['-an', '-g', '5'] }), noisy = film('c.mp4', 'noise=alls=3:allf=t');
    assert.equal(assertSamePicture(a, a).bytes, true);
    const r = assertSamePicture(a, other);
    assert.equal(r.bytes, false);
    assert.deepEqual(r.differ, []);
    assert.equal(assertSamePicture(a, noisy).differ.length, 30);
    process.env.SEEK2MP4_TEST_SAME_BYTES = '1';
    try { assert.throws(() => assertSamePicture(a, other), /every decoded frame is the same/); } finally { delete process.env.SEEK2MP4_TEST_SAME_BYTES; }
  }));

  it('finds a small object that is wrong in one frame', () => strictOff(() => {
    const a = film('d.mp4', 'null'), dot = film('e.mp4', "drawbox=x=200:y=100:w=8:h=8:color=white:t=fill:enable='eq(n,17)'");
    const r = comparePictures(a, dot);
    assert.deepEqual(r.differ, [17]);
    assert.ok(r.psnr > 30, `the whole frame hardly changes: ${r.psnr} dB`);
    assert.throws(() => assertSamePicture(a, dot, 'a dot'), /a dot\n.*1 of 30 frames differ \(17\)/);
  }));

  it('finds one late frame, also in a slow fade', () => strictOff(() => {
    const fade = { source: 'color=black:s=320x180:r=30:d=1' }, level = (n) => `geq=lum='16+2.5*${n}':cb=128:cr=128`;
    const a = film('f.mp4', level('N'), fade), late = film('g.mp4', level('(N-eq(N,12))'), fade);
    const r = comparePictures(a, late);
    assert.ok(r.block < 6, `each step of the fade is small: ${r.block}`);
    assert.deepEqual(r.wrongTime, [12]);
    assert.throws(() => assertSamePicture(a, late), /frames that look like their neighbour: 12/);
  }));

  it('finds missing frames, another speed, another size and another sound', () => strictOff(() => {
    const a = film('h.mp4', 'null', { more: ['-map', '1:a'] });
    const throws = (name, filter, opts, why) => assert.throws(() => assertSamePicture(a, film(name, filter, opts)), why);
    throws('i.mp4', 'trim=end_frame=29', { more: ['-map', '1:a'] }, /decoded frames and sound packets/);
    throws('j.mp4', 'setpts=PTS+3', { more: ['-map', '1:a'] }, /other times from decoded frame/);
    throws('k.mp4', 'scale=318:180', { more: ['-map', '1:a'] }, /size 320x180 and 318x180/);
    throws('l.mp4', 'null', { more: ['-map', '1:a', '-af', 'volume=0.5'] }, /the sound differs/);
  }));
});
