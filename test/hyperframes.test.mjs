// HyperFrames compositions that seek2mp4 drives without HyperFrames' runtime: scene files, clip
// times, <video>, audio, and the errors that replace a silent black video. The expected frames were
// compared with `hyperframes render` 0.10.60 on a project with the same cases.
import assert from 'node:assert/strict';
import { hyperframesFontSheet, loadedFontFamilies, textRuns } from '../dist/hyperframes-fonts.js';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { after, before, describe, it } from './parts.mjs';
import { assertSamePicture } from './same-picture.mjs';
import { render, resolveAudioTrackForEntry, resolveFfmpeg } from '../dist/index.js';
import { mixArgs, parseHtml, planHyperframesAudio } from '../dist/hyperframes-audio.js';
import { projectFileFilter } from '../dist/hyperframes-clips.js';
import { clipCodec, clipsIn, needsConversion } from '../dist/hyperframes-clips.js';

const require = createRequire(import.meta.url);
const timing = require('../electron/hf-timing.cjs');
const { scopeSelectorList, resolveAsset, loadsOwnRuntime } = require('../electron/hyperframes.cjs');
const { parseVideoTrack } = require('../electron/media-seek.cjs');
const { fromFile } = require('../electron/media-file.cjs');

const W = 320;
const H = 180;
const FPS = 30;
let dir;
let ffmpegBin;

const write = (name, text) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const ffmpeg = (...args) => execFileSync(ffmpegBin, ['-v', 'error', '-y', ...args], { windowsHide: true });

function frames(file) {
  const r = spawnSync(ffmpegBin, ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28, windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  return (i, x, y) => [...r.stdout.subarray((i * H + y) * W * 3 + x * 3, (i * H + y) * W * 3 + x * 3 + 3)];
}
// A recording whose picture is another colour in each second, with a tone in both channels.
const COLORS = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [255, 0, 255], [0, 255, 255]];
const recording = (name, ...args) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const hex = (c) => c.map((v) => v.toString(16).padStart(2, '0')).join('');
  ffmpeg(...COLORS.flatMap((c) => ['-f', 'lavfi', '-i', `color=0x${hex(c)}:s=${W}x${H}:r=${FPS}:d=1`]),
    '-f', 'lavfi', '-i', `sine=440:d=${COLORS.length}:r=48000`,
    '-filter_complex', `${COLORS.map((_, i) => `[${i}:v]`).join('')}concat=n=${COLORS.length},noise=alls=12:allf=t,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v];[${COLORS.length}:a]pan=stereo|c0=c0|c1=c0[a]`,
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-g', '45', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:a', 'aac', '-b:a', '192k', ...args, file);
  return file;
};
const near = (got, want, what, tolerance = 12) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= tolerance), `${what}: expected ${want}, got ${got}`);

// A page without GSAP: seek2mp4 needs totalTime() and pause() of a timeline, no more. bar() is a
// timeline that moves an element 100 px per second.
const LIB = `<script>
window.bar = (el) => { let t = 0; return { pause() {}, duration: () => 1, totalDuration: () => 60,
  totalTime(v) { if (v === undefined) return t; t = v; el.style.transform = 'translateX(' + v * 100 + 'px)'; return this; } }; };
window.__timelines = window.__timelines || {};</script>`;
const CSS = `<style>html,body{margin:0;background:#000}#root{position:relative;width:${W}px;height:${H}px}.box{position:absolute;width:20px;height:20px}</style>`;
const indexPage = (body, scripts = '') => `<!doctype html><html><head>${LIB}${CSS}</head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="${W}" data-height="${H}">
${body}
</div>
${scripts}</body></html>`;
// Every scene uses the same ids, class and script names, as scenes written one by one do.
const scene = (id, color, extra = '') => `<template><style>#root{position:absolute;inset:0;background:${color}}.box{background:#fff}#p{top:10px;left:0}</style>
<div id="root" data-composition-id="${id}" data-width="${W}" data-height="${H}"><div class="box" id="p"></div>${extra}</div>
<script>const tl = bar(document.getElementById('p')); window.__timelines['${id}'] = tl;</script></template>`;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-hf-'));
  ffmpegBin = resolveFfmpeg();
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('HyperFrames timing rules', () => {
  const el = (attrs, parent = null, tagName = 'div') => ({
    tagName, parentElement: parent, getAttribute: (n) => attrs[n] ?? null, hasAttribute: (n) => n in attrs
  });

  it('reads data-start as a number or a reference to another clip', () => {
    assert.deepEqual(timing.parseStart('1.5'), { at: 1.5 });
    assert.deepEqual(timing.parseStart('intro'), { ref: 'intro', offset: 0 });
    assert.deepEqual(timing.parseStart('intro + 0.5'), { ref: 'intro', offset: 0.5 });
    assert.deepEqual(timing.parseStart('intro - .25'), { ref: 'intro', offset: -0.25 });
    assert.equal(timing.parseStart(''), null);
    assert.equal(timing.parseStart('1 + 2'), null);
  });

  it('counts from the composition, not from a timed parent', () => {
    const main = el({ 'data-composition-id': 'main', 'data-start': '0' });
    const host = el({ id: 'b', 'data-composition-id': 'b', 'data-start': 'a + 1', 'data-duration': '3', 'data-media-start': '0.5' }, main);
    const a = el({ id: 'a', 'data-start': '1', 'data-duration': '2' }, main);
    const inA = el({ 'data-start': '1.5' }, a);
    const inHost = el({ 'data-start': '1', 'data-end': '3' }, host);
    const video = el({ 'data-start': '1', 'data-end': '3' }, host, 'video');
    const loop1 = el({ id: 'x', 'data-start': 'y', 'data-duration': '1' }, main);
    const loop2 = el({ id: 'y', 'data-start': 'x', 'data-duration': '1' }, main);
    const bad = el({ 'data-start': 'nope' }, main);
    const t = timing.createTiming({ elements: [main, host, a, inA, inHost, video, loop1, loop2, bad] });
    assert.equal(t.start(inA), 1.5);
    assert.equal(t.start(host), 4);
    assert.equal(t.start(inHost), 4.5, 'the host skips 0.5 s into the scene');
    assert.equal(t.duration(video), 2);
    assert.ok(Number.isFinite(t.start(loop1)), 'circular references end');
    assert.equal(t.missingReference(bad), 'nope');
  });
});

describe('HyperFrames scene scoping', () => {
  const scope = { selector: '[s="1"]', rootId: 'root', compIds: ['a'] };
  it('limits a scene\'s selectors to its host', () => {
    assert.equal(scopeSelectorList('.x, #y > p', scope), '[s="1"] .x, [s="1"] #y > p');
    assert.equal(scopeSelectorList('#root .x', scope), '[s="1"] [data-hf-authored-id="root"] .x');
    assert.equal(scopeSelectorList('#root-2', scope), '[s="1"] #root-2');
    assert.equal(scopeSelectorList('[data-composition-id="a"] .x', scope), '[s="1"] .x');
    assert.equal(scopeSelectorList('body', scope), '[s="1"] > [data-seek2mp4-hf-root]');
    assert.equal(scopeSelectorList(':is(.a, .b)', scope), '[s="1"] :is(.a, .b)');
  });
  it('finds assets from the scene file and from the project root', () => {
    const win = { document: { baseURI: 'http://127.0.0.1/p/index.html' } };
    assert.equal(resolveAsset(win, 'compositions/a.html', '../assets/x.png?v=1'), 'assets/x.png?v=1');
    assert.equal(resolveAsset(win, 'compositions/a.html', '../../../x.png'), 'x.png');
    assert.equal(resolveAsset(win, 'compositions/a.html', 'assets/x.png'), 'assets/x.png');
    assert.equal(resolveAsset(win, 'compositions/a.html', 'https://x.test/a.png'), 'https://x.test/a.png');
    assert.equal(resolveAsset(win, 'compositions/a.html', '#clip'), '#clip');
  });
});

describe('HyperFrames clips', () => {
  it('finds the local clips of a page and how much of each it needs', () => {
    for (const f of ['a.mov', 'scenes/b c.mov', 'd.mov']) write(`find/${f}`, '');
    const root = path.join(dir, 'find');
    const found = (text, from = '') => clipsIn(text, from, root).map((c) => [path.relative(root, c.file).replace(/\\/g, '/'), c.until]);
    assert.deepEqual(found('<video src="a.mov?x=1" data-media-start="2" data-duration="3"></video><video src=\'gone.mov\'></video><img src="d.mov">'), [['a.mov', 6]]);
    assert.deepEqual(found('<video loop src="a.mov" data-duration="3"></video><video src="a.mov" data-playback-rate="2" data-duration="3"></video>'), [['a.mov', null], ['a.mov', null]]);
    assert.deepEqual(found('<video data-duration="1"><source src="b%20c.mov" type="video/quicktime"><source src="https://x.test/e.mov"></video><video src="d.mov"></video>', 'scenes/s.html'), [['scenes/b c.mov', 2], ['d.mov', null]]);
  });

  it('takes no file outside a served project, as Chromium gives a web page none', () => {
    const secret = write('served-private/secret.mov', '');
    const root = path.join(dir, 'served');
    write('served/own.mov', '');
    let linkSrc = 'link.mov';
    try {
      fs.symlinkSync(secret, path.join(root, 'link.mov'));
    } catch (err) {
      if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
      // Non-admin Windows disallows file symlinks; a directory junction exercises the same escape check.
      fs.symlinkSync(path.dirname(secret), path.join(root, 'linkdir'), 'junction');
      linkSrc = 'linkdir/secret.mov';
    }
    const found = (served) => clipsIn(`<video src="${pathToFileURL(secret).href}"></video><video src="own.mov"></video><video src="${linkSrc}"></video><video src="a/../../served-private/secret.mov"></video>`, '', root, served)
      .map((c) => path.relative(root, c.file).replace(/\\/g, '/'));
    assert.deepEqual(found(true), ['own.mov'], 'a page from a web server');
    assert.deepEqual(found(false), ['../served-private/secret.mov', 'own.mov', linkSrc, '../served-private/secret.mov'], 'a local page reads what it names');
  });

  it('converts only what Chromium cannot play', () => {
    const clip = (name, ...codec) => {
      const file = path.join(dir, name);
      ffmpeg('-f', 'lavfi', '-i', 'color=red:s=32x32:r=30:d=0.1', ...codec, file);
      return file;
    };
    for (const [file, codec, convert] of [
      [clip('c.mp4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'), 'avc1', false],
      [clip('c.mov', '-c:v', 'prores_ks'), 'apch', true],
      [clip('c.webm', '-c:v', 'libvpx-vp9'), 'V_VP9', false],
      [clip('c.avi', '-c:v', 'mpeg4'), null, true],
      [write('c.txt.mp4', 'no video'), null, false]
    ]) {
      assert.equal(clipCodec(file), codec, file);
      assert.equal(needsConversion(file), convert, file);
    }
  });

  it('reads a recording by its index, and gives the bytes of every frame', () => {
    for (const [name, ...args] of [['end.mp4'], ['start.mp4', '-movflags', '+faststart'], ['pieces.mp4', '-movflags', '+frag_keyframe+empty_moov'], ['obs.mkv']]) {
      const file = recording(`index/${name}`, ...args);
      const all = fs.readFileSync(file);
      const whole = parseVideoTrack(all);
      const real = fs.readSync;
      let bytesRead = 0;
      let track;
      fs.readSync = (...a) => { const n = real(...a); bytesRead += n; return n; };
      try { track = parseVideoTrack(fromFile(file)); } finally { fs.readSync = real; }
      if (name.endsWith('.mp4')) assert.ok(bytesRead < all.length / 5, `${name}: read ${bytesRead} of ${all.length} bytes for the index`);
      assert.equal(track.samples.length, COLORS.length * FPS, name);
      assert.deepEqual(track.samples, whole.samples, name);
      for (const s of track.samples) assert.ok(Buffer.from(track.bytes(s.offset, s.size)).equals(all.subarray(s.offset, s.offset + s.size)), `${name}: frame at ${s.ptsUs} us`);
    }
  });

  it('knows a runtime it can take out of the page from one it cannot', () => {
    assert.equal(loadsOwnRuntime('<script src="https://x.test/hyperframe.runtime.iife.js"></script>'), false);
    assert.equal(loadsOwnRuntime('<script data-hyperframes-preview-runtime="1" src="/api/hyperframe.runtime.js"></script>'), false);
    assert.equal(loadsOwnRuntime('<script type="module">import { play } from "https://x.test/@hyperframes/player";</script>'), true);
    assert.equal(loadsOwnRuntime('<p>made with @hyperframes/core</p>'), false);
  });
});

describe('HyperFrames audio', () => {
  const known = () => ({ duration: 10, hasAudio: true });

  it('parses the HTML the timing rules need', () => {
    const root = parseHtml('<!-- <audio data-start="0"> --><div id=a class="x>y"><script>"<audio>"</script><img src=q><p title=\'&amp;1\'>t</p></div><b></b>');
    const all = [...root.descendants()].map((n) => `${n.parentElement.tagName}>${n.tagName}`);
    assert.deepEqual(all, ['#document>div', 'div>script', 'div>img', 'div>p', '#document>b']);
    assert.equal(root.find((n) => n.tagName === 'p').getAttribute('title'), '&1');
  });

  it('places clips of the page and of its scenes, and cuts a scene\'s sound with the scene', () => {
    for (const f of ['a.wav', 'b.wav', 'scenes/c.wav']) write(`plan/${f}`, '');
    write('plan/scenes/s.html', '<template><div data-composition-id="s"><audio src="../b.wav" data-start="0.5" data-duration="9"></audio><audio src="c.wav" data-start="0"></audio></div></template>');
    const entry = write('plan/index.html', `<div data-composition-id="main" data-start="0">
      <audio id="v" src="a.wav" data-start="1" data-duration="2" data-volume="0.5" data-fade-in="3" data-fade-out="1"></audio>
      <div data-composition-id="s" data-composition-src="scenes/s.html" data-start="v + 1" data-duration="2"></div>
      <video muted src="a.wav" data-start="0"></video><audio src="gone.wav" data-start="0"></audio></div>`);
    const plan = planHyperframesAudio(entry, 5.5, known);
    const brief = plan.clips.map((c) => [path.basename(c.file), c.start, c.duration, c.offset]);
    assert.deepEqual(brief, [['a.wav', 1, 2, 0], ['b.wav', 4.5, 1, 0], ['c.wav', 4, 1.5, 0]]);
    assert.deepEqual([plan.clips[0].volume, plan.clips[0].fadeIn, plan.clips[0].fadeOut], [0.5, 1.5, 0.5], 'fades longer than the clip shrink');
    assert.match(plan.warnings.join(), /"gone\.wav" was not found/);
  });

  it('takes no sound from this computer for a page served over http', () => {
    const secret = write('heard-private/secret.wav', '');
    write('heard/own.wav', '');
    let linkSrc = 'link.wav';
    try {
      fs.symlinkSync(secret, path.join(dir, 'heard', 'link.wav'));
    } catch (err) {
      if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
      fs.symlinkSync(path.dirname(secret), path.join(dir, 'heard', 'linkdir'), 'junction');
      linkSrc = 'linkdir/secret.wav';
    }
    const entry = write('heard/index.html', `<div data-composition-id="main" data-start="0" data-duration="2">
      <audio src="${pathToFileURL(secret).href}" data-start="0"></audio><audio src="${secret.replace(/\\/g, '/')}" data-start="0"></audio>
      <audio src="${linkSrc}" data-start="0"></audio><audio src="own.wav" data-start="0"></audio></div>`);
    const web = 'http://127.0.0.1:9/index.html';
    const plan = planHyperframesAudio(entry, 2, known, { baseUrl: web });
    const files = plan.clips.map((c) => c.file);
    assert.ok(files.every((f) => /^https?:/.test(f) || f === path.join(dir, 'heard', 'own.wav')), `only the project's copies and the server: ${files}`);
    assert.ok(files.includes(path.join(dir, 'heard', 'own.wav')) && files.includes(`http://127.0.0.1:9/${linkSrc}`), String(files));
    assert.match(plan.warnings.join(), /served over http\(s\) names a file on this computer/);
    assert.ok(!plan.warnings.join().includes('secret'), 'the warning does not repeat what the page wrote');
    // The same page as a local file reads what it names.
    assert.equal(planHyperframesAudio(entry, 2, known).clips.length, 4);
  });

  it('with strictFiles mixes only the sounds of the page\'s project', () => {
    const secret = write('strict-heard-private/secret.wav', '');
    write('strict-heard/package.json', '{}');
    write('strict-heard/own.wav', '');
    const entry = write('strict-heard/index.html', `<div data-composition-id="main" data-start="0" data-duration="2">
      <audio src="${pathToFileURL(secret).href}" data-start="0"></audio><audio src="../strict-heard-private/secret.wav" data-start="0"></audio>
      <audio src="own.wav" data-start="0"></audio></div>`);
    const plan = planHyperframesAudio(entry, 2, known, { allowFile: projectFileFilter(entry) });
    assert.deepEqual(plan.clips.map((c) => path.basename(c.file)), ['own.wav']);
    assert.match(plan.warnings.join('\n'), /--strict-files: the audio file "file:.*secret\.wav" is outside the page's project folder/);
  });

  it('mixes the clips at their times and levels', () => {
    fs.mkdirSync(path.join(dir, 'mix'), { recursive: true });
    ffmpeg('-f', 'lavfi', '-i', 'sine=440:d=3', path.join(dir, 'mix', 'tone.wav'));
    const entry = write('mix/index.html', `<div data-composition-id="main" data-start="0" data-duration="2">
      <audio src="tone.wav" data-start="0.5" data-duration="0.5"></audio><audio src="tone.wav" data-start="1.5" data-duration="0.5" data-volume="0.5"></audio></div>`);
    const plan = planHyperframesAudio(entry, 2, () => ({ duration: 3, hasAudio: true, mono: true }));
    const pcm = execFileSync(ffmpegBin, ['-v', 'error', ...mixArgs(plan, 2), '-f', 'f32le', '-'], { maxBuffer: 1 << 26, windowsHide: true });
    assert.equal(pcm.length, 2 * 48000 * 2 * 4);
    const rms = (from, to) => {
      let sum = 0;
      const a = Math.round(from * 48000) * 8;
      const b = Math.round(to * 48000) * 8;
      for (let i = a; i < b; i += 4) sum += pcm.readFloatLE(i) ** 2;
      return Math.sqrt(sum / ((b - a) / 4));
    };
    const source = 0.125 / Math.SQRT2; // ffmpeg's sine is 1/8 of full scale
    assert.ok(rms(0, 0.49) < 1e-4 && rms(1.01, 1.49) < 1e-4, 'silence between clips');
    assert.ok(Math.abs(rms(0.55, 0.95) / source - 1) < 0.05, 'a mono file keeps its level');
    assert.ok(Math.abs(rms(1.55, 1.95) / source - 0.5) < 0.03, 'data-volume');

    const track = resolveAudioTrackForEntry('auto', entry, 2, undefined, {});
    assert.equal(track.sampleRate, 48000);
    const warnings = [];
    assert.equal(resolveAudioTrackForEntry(undefined, entry, 2, undefined, { warnings }), null);
    assert.match(warnings.join(), /2 audio clips.*--audio auto/);
    const none = [];
    assert.equal(resolveAudioTrackForEntry('none', entry, 2, undefined, { warnings: none }), null);
    assert.deepEqual(none, []);
  });

  it('keeps the times of clips that are cut out of a video file, for a few and for many', () => {
    recording('cuts/take.mp4');
    const clip = (start, length, from) => `<video src="take.mp4" data-start="${start}" data-duration="${length}" data-media-start="${from}" data-has-audio="true"></video>`;
    const page = (name, seconds, clips) => write(name, `<div data-composition-id="main" data-start="0" data-duration="${seconds}">${clips.join('')}</div>`);
    const heard = (pcm, from, to) => {
      let sum = 0;
      const a = Math.round(from * 48000) * 8;
      const b = Math.round(to * 48000) * 8;
      for (let i = a; i < b; i += 4) sum += pcm.readFloatLE(i) ** 2;
      return Math.sqrt(sum / ((b - a) / 4)) > 0.03;
    };
    const few = page('cuts/few.html', 4, [clip(1, 0.5, 2.3), clip(2, 0.5, 0.7), clip(3, 0.5, 4.1)]);
    const plan = planHyperframesAudio(few, 4, () => ({ duration: 6, hasAudio: true, mono: false }));
    const pcm = execFileSync(ffmpegBin, ['-v', 'error', ...mixArgs(plan, 4), '-f', 'f32le', '-'], { maxBuffer: 1 << 26, windowsHide: true });
    const at = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => heard(pcm, i / 2 + 0.05, i / 2 + 0.45));
    assert.deepEqual(at, [false, false, true, false, true, false, true, false]);

    // More than fits on a command line.
    const cuts = Array.from({ length: 150 }, (_, i) => clip(i / 10 + 1, 0.1, (i * 7) % 50 / 10));
    const track = resolveAudioTrackForEntry('auto', page('cuts/many.html', 17, cuts), 17, undefined, {});
    assert.equal(track.sampleRate, 48000);
  });
});

describe('HyperFrames fonts', () => {
  it('completes a linked font that HyperFrames ships, and leaves other links and @font-face alone', () => {
    const link = (f) => `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${f}&display=swap">`;
    assert.deepEqual([...loadedFontFamilies(link('EB+Garamond:wght@400'))], []);
    assert.deepEqual([...loadedFontFamilies(link('Lobster'))], ['lobster']);
    assert.deepEqual([...loadedFontFamilies('@font-face { font-family: "EB Garamond"; src: url(a.woff2) }')], ['eb garamond']);
  });
  it('asks for the characters that shape together in one file', () => {
    const runs = textRuns('Mạng cũ nén cả câu vào một “ký ức”');
    assert.equal(runs.length, 1);
    for (const c of 'MạngcũnéảâộýứcỨ“”') assert.ok(runs[0].includes(c), c);
    const kanji = String.fromCodePoint(...Array.from({ length: 400 }, (_, i) => 0x4e00 + i));
    const split = textRuns(`abcấ${kanji}`);
    assert.ok(split.length > 1 && split.every((x) => encodeURIComponent(x).length <= 1700));
    assert.ok(split[0].includes('ấ') && split[0].includes('a'));
    assert.equal(textRuns(String.fromCodePoint(...Array.from({ length: 400 }, (_, i) => 0x400 + i))), null);
  });
  it('supplies no font that only a linked stylesheet names', async () => {
    const css = 'h1 { font-family: "Lobster" }';
    assert.equal(await hyperframesFontSheet(['<h1>x</h1>', css], { styles: [css] }), null);
  });
});

describe('HyperFrames renders', () => {
  const base = { width: W, height: H, fps: FPS, duration: 2, audio: 'none' };

  it('renders a project of scene files: scoped scenes, relative starts, nesting, variables; same bytes for 1 and 3 workers', async () => {
    write('multi/scenes/a.html', scene('a', '#ff0000', `<div data-composition-id="deep" data-composition-src="scenes/deep.html" data-start="0.5" data-duration="0.3"></div>
      <div class="box" data-start="0.2" data-duration="0.2" style="left:300px;top:10px"><i style="position:absolute;inset:0;visibility:visible;background:#ff0"></i></div>`));
    write('multi/scenes/deep.html', `<template><style>#root{position:absolute;left:200px;top:100px;width:50px;height:50px;background:#0000ff}</style><div id="root" data-composition-id="deep"></div></template>`);
    write('multi/scenes/b.html', `<!doctype html><html data-composition-variables='[{"id":"bg","default":"#00ff00"}]'><body>${scene('b', 'var(--bg)')}</body></html>`);
    const entry = write('multi/index.html', indexPage(`
      <div id="a" data-composition-id="a" data-composition-src="scenes/a.html" data-start="0" data-duration="1"></div>
      <div id="b" data-composition-id="b" data-composition-src="scenes/b.html" data-start="a" data-duration="0.5"></div>
      <div id="c" data-composition-id="c" data-composition-src="scenes/b.html" data-start="b" data-duration="0.5" data-variable-values='{"bg":"#808080"}'></div>`,
      // Runs before anything is mounted unless the scenes go in while the page is parsed.
      '<script>if (!document.querySelector("#a .box")) throw new Error("scenes are not there yet"); window.found = true;</script>'));
    const one = path.join(dir, 'multi1.mp4');
    const three = path.join(dir, 'multi3.mp4');
    const res = await render({ ...base, entry, output: one, workers: 1, segmentSeconds: 0.5 });
    await render({ ...base, entry, output: three, workers: 3, segmentSeconds: 0.5 });
    assert.deepEqual(res.warnings ?? [], []);
    assertSamePicture(one, three);
    const at = frames(one);
    near(at(6, 160, 90), [255, 0, 0], 'scene a');
    near(at(6, 25, 20), [255, 255, 255], 'its box after 0.2 s');
    near(at(6, 310, 20), [255, 255, 0], 'clip inside its window');
    near(at(13, 310, 20), [255, 0, 0], 'a hidden clip hides children that set visibility');
    near(at(14, 225, 125), [255, 0, 0], 'nested scene before its start');
    near(at(15, 225, 125), [0, 0, 255], 'nested scene from 0.5 s');
    near(at(24, 225, 125), [255, 0, 0], 'nested scene over');
    near(at(29, 160, 90), [255, 0, 0], 'last frame of scene a');
    near(at(30, 160, 90), [0, 255, 0], 'scene b starts where a ends');
    near(at(30, 10, 20), [255, 255, 255], 'and runs on its own clock');
    near(at(45, 160, 90), [128, 128, 128], 'the same file again with another variable');
  });

  it('draws a <video> clip in its place: source offset, and text over it', async () => {
    const clip = path.join(dir, 'clip.mp4');
    ffmpeg('-f', 'lavfi', '-i', 'color=red:s=64x64:r=30:d=1', '-f', 'lavfi', '-i', 'color=blue:s=64x64:r=30:d=1',
      '-filter_complex', '[0][1]concat,scale=out_color_matrix=bt709,format=yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:v', 'libx264', clip);
    fs.mkdirSync(path.join(dir, 'video'), { recursive: true });
    fs.copyFileSync(clip, path.join(dir, 'video', 'clip.mp4'));
    const entry = write('video/index.html', indexPage(`
      <video id="v" muted src="clip.mp4" data-start="0.5" data-duration="1" data-media-start="0.5" style="position:absolute;left:100px;top:40px;width:64px;height:64px"></video>
      <div class="box" style="left:120px;top:60px;background:#fff"></div><div class="box" id="m" style="top:150px;background:#0f0"></div>`,
      '<script>window.__timelines.main = bar(document.getElementById("m"));</script>'));
    const out = path.join(dir, 'video.mp4');
    await render({ ...base, entry, output: out, workers: 1 });
    const at = frames(out);
    near(at(14, 105, 45), [0, 0, 0], 'before the clip');
    near(at(16, 105, 45), [255, 0, 0], 'source second 0.5', 24); // a decoded pure colour is a little off, more so on the CPU backend
    near(at(33, 105, 45), [0, 0, 255], 'source second 1.1', 24);
    near(at(33, 130, 70), [255, 255, 255], 'a later element covers the video');
    near(at(46, 105, 45), [0, 0, 0], 'after the clip');
  });

  // Frame n of these clips is a flat grey of 7 * n, so a picture tells which source frame it is.
  const greys = (name, ...codec) => {
    fs.mkdirSync(path.join(dir, 'clips'), { recursive: true });
    ffmpeg('-f', 'lavfi', '-i', "nullsrc=s=64x64:r=30:d=1,geq=lum='16+6*N':cb=128:cr=128,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
      ...codec, path.join(dir, 'clips', name));
  };
  const X264 = ['-c:v', 'libx264', '-crf', '4', '-pix_fmt', 'yuv420p'];
  const videoAt = (name, left, attrs = '') => `<video id="v${left}" muted src="${name}" data-start="0.5" data-duration="1.2" ${attrs} style="position:absolute;left:${left}px;top:40px;width:64px;height:64px"></video>`;
  // Shown from output frame 15 to 50: the thirty frames of the clip, then its last one.
  const follows = (at, x, what) => {
    near(at(14, x, 70), [0, 0, 0], `${what}: before the clip`);
    for (const i of [15, 16, 29, 43, 44, 50]) {
      const grey = Math.min(29, i - 15) * 6 * 255 / 219;
      near(at(i, x, 70), [grey, grey, grey], `${what}: output frame ${i}`, 3);
    }
    near(at(51, x, 70), [0, 0, 0], `${what}: after the clip`);
  };

  it('cuts a film out of one recording, in boxes that take their height from it', async () => {
    recording('film/take.mp4');
    // The boxes have no height of their own, so 100% of it is the height that the file gives.
    const cuts = [4, 0, 5, 2, 1, 3, 0, 4, 2, 5];
    const entry = write('film/index.html', indexPage(cuts.map((c, i) => `<div style="position:absolute;left:0;top:0;width:160px">
      <video src="take.mp4" data-start="${i / 5}" data-duration="0.2" data-media-start="${c + 0.4}" muted playsinline style="display:block;width:100%;height:100%"></video></div>`).join('')));
    const { warnings, segmentStats } = await render({ ...base, entry, output: path.join(dir, 'film.mp4'), workers: 2 });
    assert.deepEqual(warnings ?? [], []);
    // A page that stops being drawn once it has loaded is woken after 2 s, in every worker. A busy machine
    // can do that to one of them.
    const first = segmentStats.filter((st) => !segmentStats.some((o) => o.worker === st.worker && o.segIndex < st.segIndex));
    assert.ok(first.some((st) => st.compositorKicks === 0), 'every worker had to wake its page');
    const px = frames(path.join(dir, 'film.mp4'));
    cuts.forEach((c, i) => {
      for (const f of [i * 6, i * 6 + 5]) {
        near(px(f, 80, 80), COLORS[c], `frame ${f}: second ${c} of the recording`, 30);
        near(px(f, 80, 100), [0, 0, 0], `frame ${f}: nothing below the 90 px of the clip`);
      }
    });
  });

  it('plays the clips of a page however the page is driven', async () => {
    greys('a.mp4', ...X264);
    // What HyperFrames' runtime does to a page it runs on: it owns the clips and stops them.
    write('clips/lib/hyperframe.runtime.iife.js', 'window.runtimeRan = true; window.__hf = {}; window.__player = { getDuration: () => 2, renderSeek() { document.querySelector("video").currentTime = 0; } };');
    const box = '<div class="box" id="m" style="background:#0f0"></div>';
    const move = 'document.getElementById("m").style.left = t * 100 + "px"; if (window.runtimeRan) document.body.innerHTML = "";';
    const pages = {
      runtime: ['<script src="lib/hyperframe.runtime.iife.js?v=2"></script>', `<script>window.__timelines.main = bar(document.getElementById("m"));</script>`],
      'runtime and a window.seek that calls it': ['<script src="lib/hyperframe.runtime.iife.js"></script>', `<script>window.seek = (t) => { window.__hf.seek(t); window.__player.renderSeek(t); ${move} };</script>`],
      'window.seek': ['', `<script>window.seek = (t) => { ${move} };</script>`],
      '__hf.seek': ['', `<script>window.__hf = { duration: 2, seek(t) { ${move} document.querySelector('video').currentTime = 0; } };</script>`]
    };
    for (const [what, [head, script]] of Object.entries(pages)) {
      const entry = write('clips/index.html', indexPage(box + videoAt('a.mp4', 100), script).replace('</head>', `${head}</head>`));
      const out = path.join(dir, 'driven.mp4');
      await render({ ...base, entry, output: out, workers: 2, segmentSeconds: 0.5 });
      const at = frames(out);
      near(at(30, 110, 10), [0, 255, 0], `${what}: the page moves too`);
      follows(at, 130, what);
    }
  });

  it('plays fragmented MP4, WebM, ProRes and GIF clips', async () => {
    greys('fragments.mp4', ...X264, '-bf', '0', '-g', '10', '-movflags', 'frag_keyframe+empty_moov');
    greys('vp9.webm', '-c:v', 'libvpx-vp9', '-lossless', '1', '-pix_fmt', 'yuv420p');
    greys('prores.mov', '-c:v', 'prores_ks', '-pix_fmt', 'yuv422p10le');
    // Four frames of 0.1 s, for ever: red, green, blue, white.
    ffmpeg('-f', 'lavfi', '-i', "color=red:s=64x64:r=10:d=0.4,format=rgb24,geq=r='255*(eq(N,0)+eq(N,3))':g='255*(eq(N,1)+eq(N,3))':b='255*(eq(N,2)+eq(N,3))'", '-loop', '0', path.join(dir, 'clips', 'four.gif'));
    const entry = write('clips/index.html', indexPage(`${videoAt('fragments.mp4', 0)}${videoAt('vp9.webm', 64)}${videoAt('prores.mov', 128)}
      <img src="four.gif" data-start="0.5" style="position:absolute;left:192px;top:40px;width:64px;height:64px">`));
    const outs = [1, 2].map((workers) => path.join(dir, `formats${workers}.mp4`));
    for (const [i, output] of outs.entries()) {
      const res = await render({ ...base, entry, output, workers: i + 1, segmentSeconds: 0.5 });
      assert.deepEqual(res.warnings ?? [], []);
    }
    assertSamePicture(outs[0], outs[1]);
    const at = frames(outs[0]);
    follows(at, 30, 'fragmented MP4');
    follows(at, 94, 'WebM');
    follows(at, 158, 'ProRes');
    near(at(14, 220, 70), [0, 0, 0], 'before the GIF');
    for (const [i, color] of [[15, [255, 0, 0]], [18, [0, 255, 0]], [23, [0, 0, 255]], [24, [255, 255, 255]], [27, [255, 0, 0]], [59, [0, 0, 255]]]) near(at(i, 220, 70), color, `GIF, output frame ${i}`, 24);
  });

  it('turns a clip by its rotation and keeps the transparency of a WebM', async () => {
    fs.mkdirSync(path.join(dir, 'clips'), { recursive: true });
    const clip = (name) => path.join(dir, 'clips', name);
    ffmpeg('-f', 'lavfi', '-i', 'color=red:s=64x32:r=30:d=1,format=yuv444p,drawbox=x=32:w=32:h=32:color=blue:t=fill,format=yuv420p', '-c:v', 'libx264', clip('flat.mp4'));
    ffmpeg('-display_rotation', '-90', '-i', clip('flat.mp4'), '-c', 'copy', clip('turned.mp4'));
    ffmpeg('-f', 'lavfi', '-i', "color=white:s=64x64:r=30:d=1,format=rgba,geq=r=255:g=255:b=255:a='255*lt(X,32)'", '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', clip('half.webm'));
    const entry = write('clips/index.html', indexPage(`<div class="box" style="left:100px;top:40px;width:64px;height:64px;background:#0f0"></div>
      <video id="t" muted src="turned.mp4" data-start="0" style="position:absolute;left:0;top:40px;width:32px;height:64px"></video>
      <video id="h" muted src="half.webm" data-start="0" style="position:absolute;left:100px;top:40px;width:64px;height:64px"></video>`));
    const out = path.join(dir, 'turned.mp4');
    await render({ ...base, entry, output: out, workers: 1, duration: 0.5 });
    const at = frames(out);
    near(at(10, 16, 50), [255, 0, 0], 'the left half is on top', 40);
    near(at(10, 16, 95), [0, 0, 255], 'the right half is below', 40);
    near(at(10, 110, 70), [255, 255, 255], 'opaque', 24);
    near(at(10, 150, 70), [0, 255, 0], 'transparent', 24);
  });

  it('puts back what was moved by hand in Studio', async () => {
    // GSAP writes its own translate, width and rotate; bar() stands in for it.
    const entry = write('studio/index.html', indexPage(`<div class="box" id="m" data-hf-studio-path-offset="true" data-hf-studio-box-size="true" style="background:#0f0;--hf-studio-offset-x:80px;--hf-studio-offset-y:50px;--hf-studio-width:60px"></div>`,
      `<script>const m = document.getElementById("m"); window.__timelines.main = { pause() {}, totalTime() { m.style.translate = 'none'; m.style.width = '10px'; m.style.transform = 'translate(200px, 0px)'; return this; } };</script>`));
    const out = path.join(dir, 'studio.mp4');
    await render({ ...base, entry, output: out, workers: 1, duration: 0.5 });
    const at = frames(out);
    near(at(5, 85, 60), [0, 255, 0], 'moved');
    near(at(5, 135, 60), [0, 255, 0], 'wider');
    near(at(5, 145, 60), [0, 0, 0], 'the transform does not move it again');
  });

  it('fails when a clip is missing or is not a video', async () => {
    write('clips/text.mp4', 'not a video');
    for (const [name, message] of [['gone.mp4', /#v0 shows nothing: .*gone\.mp4 could not be loaded/], ['text.mp4', /#v0 shows nothing/]]) {
      const entry = write('clips/index.html', indexPage(`<div class="box" style="background:#fff"></div>${videoAt(name, 0)}`));
      await assert.rejects(render({ ...base, entry, output: path.join(dir, 'gone.mp4'), workers: 1, duration: 0.5 }), message);
      const res = await render({ ...base, entry, output: path.join(dir, 'gone.mp4'), workers: 1, duration: 0.5, allowStatic: true });
      assert.match((res.warnings ?? []).join('\n'), message);
    }
  });

  it('seeks CSS animations, Lottie players and hf-seek listeners', async () => {
    const entry = write('libs/index.html', indexPage(`
      <style>@keyframes go{to{transform:translateX(100px)}}</style>
      <div class="box" data-start="0.5" data-duration="1" style="background:#f00;animation:go 1s linear both"></div>
      <div class="box" id="l" style="top:50px;background:#0f0"></div><div class="box" id="h" style="top:100px;background:#00f"></div>`,
      `<script>window.__timelines.main = bar(document.createElement('i'));
      window.__hfLottie = [{ goToAndStop: (ms) => { document.getElementById('l').style.left = ms / 10 + 'px'; } }];
      addEventListener('hf-seek', (e) => e.detail.waitUntil(Promise.resolve().then(() => { document.getElementById('h').style.left = e.detail.time * 100 + 'px'; })));</script>`));
    const out = path.join(dir, 'libs.mp4');
    await render({ ...base, entry, output: out, workers: 1 });
    const at = frames(out);
    near(at(30, 60, 10), [255, 0, 0], 'a CSS animation starts with its clip');
    near(at(30, 110, 60), [0, 255, 0], 'Lottie');
    near(at(30, 110, 110), [0, 0, 255], 'hf-seek');
  });

  it("a worker that starts mid-film treats an element like one that saw the film's start", async () => {
    // composite-transforms.cjs gives an element a layer or not from the first scale it sees.
    write('layer/s.html', scene('s', '#000').replace(/const tl = [^;]*;/, `const p = document.getElementById('p');
      const tl = { pause() {}, totalTime(t) { p.style.transform = 'scale(' + Math.min(1, 0.6 + 0.8 * t) + ')'; } };
      window.addEventListener('hf-seek', () => { p.style.background = getComputedStyle(p).willChange === 'auto' ? '#0f0' : '#f00'; });`));
    const entry = write('layer/index.html', indexPage('<div data-composition-id="s" data-composition-src="s.html" data-start="0" data-duration="2"></div>'));
    for (const workers of [1, 2]) {
      const out = path.join(dir, `layer${workers}.mp4`);
      await render({ ...base, entry, output: out, workers, segmentSeconds: 1 });
      near(frames(out)(45, 10, 20), [0, 255, 0], `${workers} worker(s)`);
    }
  });

  it('fails instead of writing a video without its scenes', async () => {
    const host = (src) => indexPage(`<div id="h" data-composition-id="s" data-composition-src="${src}" data-start="0" data-duration="2"></div>`);
    write('bad/throws.html', scene('s', '#123').replace('const tl', 'missing(); const tl'));
    write('bad/loop.html', '<template><div data-composition-id="s"><div data-composition-id="t" data-composition-src="loop.html"></div></div></template>');
    write('bad/empty.html', scene('s', 'transparent').replace('id="p"', 'id="p" hidden'));
    const run = (name) => render({ ...base, entry: write(`bad/i-${name}`, host(name)), output: path.join(dir, 'bad.mp4'), workers: 1, duration: 0.5 });
    await assert.rejects(run('gone.html'), /cannot read "gone\.html" \(data-composition-src of #h\)/);
    await assert.rejects(run('throws.html'), /scene throws\.html did not start: missing is not defined/);
    await assert.rejects(render({ ...base, entry: path.join(dir, 'bad/loop.html'), output: path.join(dir, 'bad.mp4'), workers: 1 }), /this file is one scene \("s" in a <template>\)/);
    await assert.rejects(run('loop.html'), /"loop\.html" includes itself/);
    await assert.rejects(run('empty.html'), /HyperFrames composition drew nothing/);
  });

  it('warns about a missing font and about times counted from a parent clip', async () => {
    const entry = write('warn/index.html', indexPage(`<div id="m" class="box" style="background:#fff;font-family:'No Such Font 7',sans-serif">x</div>
      <div id="outer" data-start="1" data-duration="1"><div id="inner" data-start="0" data-duration="1">y</div></div>`,
      '<script>window.__timelines.main = bar(document.getElementById("m"));</script>'));
    const res = await render({ ...base, entry, output: path.join(dir, 'warn.mp4'), workers: 1 });
    const text = (res.warnings ?? []).join('\n');
    assert.match(text, /No Such Font 7 is not installed/);
    assert.match(text, /1 clip \(first: #inner, data-start="0"\) start before/);
  });

  it('takes an empty src and a parent parked after the end of the film without a warning', async () => {
    const entry = write('quiet/index.html', indexPage(`<div id="m" class="box" style="background:#fff"></div><video id="v" src="" data-start="0" data-duration="1"></video>
      <div data-start="999999" data-duration="1"><div data-start="0" data-duration="1">y</div></div>`,
      '<script>window.__timelines.main = bar(document.getElementById("m"));</script>'));
    const res = await render({ ...base, entry, output: path.join(dir, 'quiet.mp4'), workers: 1, duration: 0.5 });
    assert.deepEqual(res.warnings ?? [], []);
  });

  it('tells components the frame rate, and draws generic font families with Inter first', async () => {
    const entry = write('told/index.html', indexPage(`<style>#t{font-family:system-ui,sans-serif;--f:monospace}#u{font:20px serif}</style>
      <div id="m" class="box" style="background:#fff"></div><p id="t"></p><p id="u"></p><p id="i" style="font-family:sans-serif"></p><p id="v" style="font-family:var(--none, serif)"></p>`,
      `<script>window.__timelines.main = bar(document.getElementById("m"));
      const family = (id) => getComputedStyle(document.getElementById(id)).fontFamily;
      const seen = [window.__HF_EXPORT_RENDER_SEEK_CONFIG.fps, family('t'), getComputedStyle(document.getElementById('t')).getPropertyValue('--f'), family('u'), family('i'), family('v')].join('|');
      window.__hf.buildReady = { check: seen === '30|Inter, system-ui, sans-serif|Inter, monospace|serif|Inter, sans-serif|Inter, serif' ? 1 : Promise.reject(new Error(seen)) };</script>`));
    await render({ ...base, entry, output: path.join(dir, 'told.mp4'), workers: 1, duration: 0.2 });
  });

  it('waits for __hf.buildReady, and says which build failed', async () => {
    const page = (build) => indexPage('<div id="m" class="box"></div>', `<script>window.__timelines.main = bar(document.getElementById("m"));
      window.__hf = window.__hf || {}; window.__hf.buildReady = { world: ${build} };</script>`);
    const late = write('build/index.html', page('new Promise((r) => setTimeout(() => { document.getElementById("m").style.background = "#0f0"; r(); }, 700))'));
    const out = path.join(dir, 'build.mp4');
    await render({ ...base, entry: late, output: out, workers: 1, duration: 0.3 });
    near(frames(out)(0, 10, 10), [0, 255, 0], 'the first frame has what the build made');
    const bad = write('build/bad.html', page('Promise.reject(new Error("no model"))'));
    await assert.rejects(render({ ...base, entry: bad, output: out, workers: 1, duration: 0.3 }), /buildReady\["world"\] failed: no model/);
  });

  it('draws color grading and shader transitions; same bytes for 1 and 2 workers', async () => {
    // The library itself comes from npm. All it does in a render is list its transitions and switch the scenes.
    const entry = write('fx/index.html', indexPage(`<img id="g" src="g.png" style="position:absolute;left:0;top:0;width:60px;height:60px" data-color-grading='{"adjust":{"saturation":-1}}'>
      <div id="s1" style="position:absolute;left:80px;top:0;width:240px;height:180px;background:#f00"></div>
      <div id="s2" style="position:absolute;left:80px;top:0;width:240px;height:180px;background:#00f;opacity:0"></div>`,
      `<script>window.HyperShader = { init(c) { window.__hf.transitions = c.transitions.map((x, i) => ({ ...x, fromScene: c.scenes[i], toScene: c.scenes[i + 1] })); } };
      HyperShader.init({ bgColor: '#000', scenes: ['s1', 's2'], transitions: [{ time: 0.5, duration: 1, shader: 'flash-through-white' }] });
      window.__timelines.main = { pause() {}, duration: () => 2, totalTime(v) { document.getElementById('s1').style.opacity = v < 1 ? 1 : 0; document.getElementById('s2').style.opacity = v < 1 ? 0 : 1; } };</script>`));
    ffmpeg('-f', 'lavfi', '-i', 'color=0x20c020:s=60x60', '-frames:v', '1', path.join(dir, 'fx', 'g.png'));
    const outs = [];
    let res;
    for (const workers of [1, 2]) {
      outs.push(path.join(dir, `fx${workers}.mp4`));
      res = await render({ ...base, entry, output: outs.at(-1), workers, segmentSeconds: 1 });
    }
    assert.deepEqual(res.warnings ?? [], []);
    const at = frames(outs[0]);
    const [r, g, b] = at(3, 30, 30);
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 12, `a picture without saturation is gray, got ${[r, g, b]}`);
    near(at(5, 200, 90), [255, 0, 0], 'before the transition');
    assert.ok(Math.min(...at(30, 200, 90)) > 150, `the middle of the transition is a flash, got ${at(30, 200, 90)}`);
    near(at(50, 200, 90), [0, 0, 255], 'after the transition');
    assertSamePicture(outs[0], outs[1]);
  });

  it('smears a moving element with data-motion-blur="on"', async () => {
    const soft = {};
    for (const blur of ['on', 'off']) {
      const entry = write(`blur/${blur}.html`, indexPage('<div id="m" class="box" style="top:80px;background:#fff"></div>', `<script>const m = document.getElementById('m');
        window.__timelines.main = { pause() {}, duration: () => 2, totalDuration: () => 2, totalTime(v) { if (v === undefined) return this.t || 0; this.t = v; m.style.transform = 'translateX(' + v * 600 + 'px)'; return this; } };</script>`)
        .replace('data-composition-id="main"', `data-composition-id="main" data-motion-blur="${blur}"`));
      const out = path.join(dir, `blur-${blur}.mp4`);
      const res = await render({ ...base, entry, output: out, workers: 1, duration: 0.4 });
      assert.deepEqual(res.warnings ?? [], []);
      const at = frames(out);
      soft[blur] = Array.from({ length: 160 }, (_, i) => at(5, 60 + i, 90)[0]).filter((v) => v > 30 && v < 225).length;
    }
    assert.ok(soft.on >= 8 && soft.off <= 4, `columns between black and white: ${soft.on} with blur, ${soft.off} without`);
  });

  it('plays volume lanes, effects and groups of the sound, and volume set by a timeline', async () => {
    const lane = JSON.stringify({ version: 1, lanes: [{ target: 'volume', points: [{ t: 0, v: 1 }, { t: 1, v: 0.1 }] }] });
    const chain = JSON.stringify({ version: 1, nodes: [{ type: 'lowpass', id: 'n', params: { frequency: 200 } }] });
    fs.mkdirSync(path.join(dir, 'sound'), { recursive: true });
    ffmpeg('-f', 'lavfi', '-i', 'sine=2000:d=3', '-ac', '2', path.join(dir, 'sound', 'tone.wav'));
    const levels = async (name, body, script = '') => {
      const entry = write(`sound/${name}.html`, indexPage(`<div id="m" class="box" style="background:#fff"></div>${body}`,
        `<script>const tl = bar(document.getElementById("m")); window.__timelines.main = tl; ${script}</script>`));
      const out = path.join(dir, `${name}.mp4`);
      const res = await render({ ...base, entry, output: out, workers: 1, audio: 'auto' });
      assert.deepEqual(res.warnings ?? [], [], name);
      const pcm = execFileSync(ffmpegBin, ['-v', 'error', '-i', out, '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'], { maxBuffer: 1 << 26, windowsHide: true });
      return (from, to) => {
        let sum = 0;
        for (let i = Math.round(from * 48000); i < to * 48000; i++) sum += pcm.readFloatLE(i * 4) ** 2;
        return Math.sqrt(sum / ((to - from) * 48000));
      };
    };
    const clip = (attrs) => `<audio id="a" src="tone.wav" data-start="0" data-duration="2" ${attrs}></audio>`;
    const plain = await levels('plain', clip(''));
    const full = plain(0.2, 1.8);
    const near1 = (got, want, what) => assert.ok(Math.abs(got / full - want) < 0.06, `${what}: ${(got / full).toFixed(3)} of full level, expected ${want}`);
    const swept = await levels('lane', clip(`data-automation='${lane}'`));
    near1(swept(0.45, 0.55), 0.55, 'half-way down the volume lane');
    near1(swept(1.2, 1.8), 0.1, 'after the last point');
    near1((await levels('group', `<hf-audio-group id="g" data-volume="0.5"></hf-audio-group>${clip('data-audio-group="g"')}`))(0.2, 1.8), 0.5, 'the volume of the group');
    assert.ok((await levels('filter', clip(`data-fx-chain='${chain}'`)))(0.2, 1.8) < full * 0.1, 'a 200 Hz low-pass removes 2 kHz');
    const scripted = await levels('scripted', clip(''), 'const go = tl.totalTime; tl.totalTime = (v) => { if (v !== undefined) document.getElementById("a").volume = v < 1 ? 1 : 0.2; return go.call(tl, v); };');
    near1(scripted(0.2, 0.8), 1, 'before the script turns it down');
    near1(scripted(1.2, 1.8), 0.2, 'after it');
  });

  it('renders a project served over http like the files, sound included', async () => {
    fs.mkdirSync(path.join(dir, 'web', 'assets'), { recursive: true });
    ffmpeg('-f', 'lavfi', '-i', 'sine=440:d=3', '-ac', '2', path.join(dir, 'web', 'assets', 'tone.wav'));
    write('web/scenes/a.html', scene('a', '#ff0000', '<audio src="../assets/tone.wav" data-start="0.5" data-duration="0.5"></audio>'));
    const entry = write('web/index.html', indexPage('<div data-composition-id="a" data-composition-src="scenes/a.html" data-start="0" data-duration="2"></div><audio src="assets/tone.wav" data-start="1.5" data-duration="0.5"></audio>'));
    const server = http.createServer((req, res) => {
      const file = path.join(dir, 'web', decodeURIComponent(req.url.split('?')[0]));
      const there = fs.existsSync(file);
      res.writeHead(there ? 200 : 404, { Connection: 'close', 'Content-Type': file.endsWith('.html') ? 'text/html' : 'audio/wav' });
      res.end(there ? fs.readFileSync(file) : 'no');
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    try {
      const outs = [];
      for (const [name, from] of [['file', entry], ['http', `http://127.0.0.1:${server.address().port}/index.html`]]) {
        outs.push(path.join(dir, `web-${name}.mp4`));
        const res = await render({ ...base, entry: from, output: outs.at(-1), workers: 1, audio: 'auto' });
        assert.deepEqual(res.warnings ?? [], [], name);
      }
      near(frames(outs[1])(15, 160, 90), [255, 0, 0], 'the scene');
      assertSamePicture(outs[0], outs[1]);
    } finally {
      server.close();
    }
  });

  // Not in `dir`: a page may read seek2mp4's own copies in the temp folder, and `dir` looks like one.
  const own = (name, text) => {
    const file = path.join(os.tmpdir(), `s2m-pagetest-${process.pid}`, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const link = (target, name, type) => {
    const file = path.join(os.tmpdir(), `s2m-pagetest-${process.pid}`, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(file, { recursive: true, force: true });
    if (type === 'junction' && process.platform === 'win32') {
      fs.symlinkSync(path.resolve(path.dirname(file), target), file, 'junction');
      return file;
    }
    try {
      fs.symlinkSync(target, file, type);
      return file;
    } catch (err) {
      if (process.platform === 'win32' && err?.code === 'EPERM') return null;
      throw err;
    }
  };
  const READS = ['the project file', 'fetch() of the outside file', 'fetch() through the link', 'an <iframe>', 'a worker'];
  // Chromium on Windows does not read a file: URL through a symbolic link, in 0.2.12 as well, so there that read is not checked.
  const unchecked = process.platform === 'win32' ? ['fetch() through the link'] : [];
  const assertReads = (px, what) => {
    if (Math.abs(px[1] - 255) <= 12 && px[0] <= 12 && px[2] <= 12) return;
    const mask = Math.round(px[0] / 8) * 8; // the video is within a few levels of the colour
    const bad = READS.filter((_, i) => mask & (128 >> i));
    if (px[1] <= 12 && px[2] >= 240 && bad.length > 0 && bad.every((b) => unchecked.includes(b))) return;
    assert.fail(`${what}: wrong for ${bad.join(', ') || 'an unknown read'} (pixel ${px})`);
  };
  const fileOutside = () => own('proj4-private/secret.txt', 'secret');
  // Green when the project's file loads and the other ways to read come back as `others`.
  const readingPage = (others) => {
    const secret = fileOutside();
    own('proj4/package.json', '{}');
    own('proj4/data/inside.txt', 'inside');
    link(secret, 'proj4/data/link.txt');
    return own('proj4/page/index.html', `<!doctype html><body style="margin:0;background:#f00"><script>
      const get = (u) => fetch(u).then((r) => r.text(), () => null);
      const frame = (u) => new Promise((done) => { const f = document.createElement('iframe'); f.src = u;
        f.onload = () => { let t = null; try { t = f.contentDocument.body.textContent; } catch {} f.remove(); done(t || null); }; document.body.appendChild(f); });
      const worker = () => new Promise((done) => { const w = new Worker(URL.createObjectURL(new Blob([\`fetch(${JSON.stringify(pathToFileURL(secret).href)}).then((r) => r.text(), () => null).then(postMessage)\`]))); w.onmessage = (e) => done(e.data); w.onerror = () => done(null); });
      window.ready = (async () => {
        const got = [await get(${JSON.stringify(pathToFileURL(secret).href)}), await get('../data/link.txt'), await frame(${JSON.stringify(pathToFileURL(secret).href)}), await worker()];
        const want = ${JSON.stringify(others)};
        // Red tells which reads went wrong: 128 the project's file, then 64, 32, 16, 8 for the four others in order.
        const bad = ((await get('../data/inside.txt')) === 'inside' ? 0 : 128) | got.reduce((m, t, i) => m | (t === want ? 0 : 64 >> i), 0);
        document.body.style.background = bad ? 'rgb(' + bad + ',0,255)' : '#0f0';
      })();
    </script></body>`);
  };

  it('by default lets a local page read any file, as 0.2.12 did, and warns once about one outside its project', async () => {
    const out = path.join(dir, 'files-open.mp4');
    const res = await render({ ...base, entry: readingPage('secret'), output: out, workers: 1, allowStatic: true });
    assertReads(frames(out)(15, 160, 90), 'every file loaded');
    const warned = (res.warnings ?? []).filter((w) => /outside its project folder/.test(w));
    assert.equal(warned.length, 1, String(res.warnings));
    assert.match(warned[0], /secret\.txt.*--strict-files/);
  });

  it('with strictFiles lets a local page load the files of its project and no other, as a web server would', async () => {
    const out = path.join(dir, 'files-strict.mp4');
    const res = await render({ ...base, entry: readingPage(null), output: out, workers: 1, allowStatic: true, strictFiles: true });
    assertReads(frames(out)(15, 160, 90), 'only the project file loaded');
    assert.ok(!(res.warnings ?? []).some((w) => /outside its project/.test(w)), 'nothing to warn about: it was not read');
  });

  it('with --strict-files the CLI\'s first look at the page (for --duration and --fps) is held to the project too', () => {
    const secret = fileOutside();
    own('proj5/package.json', '{}');
    // The page asks for 2 s when it could read the file outside its project, 1 s when it could not.
    const page = own('proj5/index.html', `<!doctype html><body style="margin:0;background:#00f"><script>
      window.__fx = { bridge: 1, ready: false, duration: 1, fps: 10, seek() {} };
      fetch(${JSON.stringify(pathToFileURL(secret).href)}).then((r) => r.text(), () => null).then((t) => { if (t === 'secret') window.__fx.duration = 2; window.__fx.ready = true; });
    </script></body>`);
    const cli = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-z]:)/i, '$1')), '..', 'dist', 'cli.js');
    const run = (...flags) => spawnSync(process.execPath, [cli, 'render', page, '-o', path.join(dir, 'probe-files.mp4'), '--width', '160', '--height', '90', '--allow-static', ...flags], { encoding: 'utf8', timeout: 120000, env: { ...process.env, SEEK2MP4_SKIP_SETUP_CHECK: '1' } });
    const strict = run('--strict-files');
    assert.equal(strict.status, 0, strict.stderr);
    assert.match(strict.stdout + strict.stderr, /Rendered 10 frames/, 'the probe could not read the file outside the project');
    const open = run();
    assert.equal(open.status, 0, open.stderr);
    assert.match(open.stdout + open.stderr, /Rendered 20 frames/, 'without --strict-files it can, as in 0.2.12');
  });

  it('with strictFiles a package of an npm or pnpm workspace still loads from the node_modules of the root', async () => {
    own('npm-ws/package.json', '{"workspaces":["packages/*"]}');
    own('npm-ws/node_modules/lib-a/index.js', 'window.libA = 1;');
    own('npm-ws/packages/app/package.json', '{}');
    own('pnpm-ws/pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    own('pnpm-ws/package.json', '{}');
    own('pnpm-ws/node_modules/.pnpm/lib-b@1.0.0/node_modules/lib-b/index.js', 'window.libB = 1;');
    own('pnpm-ws/packages/app/package.json', '{}');
    link('../../../node_modules/.pnpm/lib-b@1.0.0/node_modules/lib-b', 'pnpm-ws/packages/app/node_modules/lib-b', 'junction');
    const page = (script, global) => `<!doctype html><body style="margin:0;background:#f00"><script src="${script}"></script><script>
      window.ready = Promise.resolve().then(() => { document.body.style.background = window.${global} === 1 ? '#0f0' : '#00f'; });</script></body>`;
    for (const [name, entry] of [
      ['npm', own('npm-ws/packages/app/index.html', page('../../node_modules/lib-a/index.js', 'libA'))],
      ['pnpm', own('pnpm-ws/packages/app/index.html', page('node_modules/lib-b/index.js', 'libB'))]
    ]) {
      const out = path.join(dir, `files-${name}.mp4`);
      await render({ ...base, entry, output: out, workers: 1, allowStatic: true, strictFiles: true });
      near(frames(out)(15, 160, 90), [0, 255, 0], `${name}: the library loaded`);
    }
  });

  it('reads a local scene only for a local page, as Chromium would, and with strictFiles only of its project', async () => {
    own('proj2/package.json', '{}');
    const outside = own('proj2/private/scene.html', scene('s', '#00ff00', ''));
    const entry = own('proj2/web2/index.html', indexPage(`<div data-composition-id="s" data-composition-src="${pathToFileURL(outside).href}" data-start="0" data-duration="2"></div>`));
    const local = path.join(dir, 'web2-file.mp4');
    await render({ ...base, entry, output: local, workers: 1, strictFiles: true });
    near(frames(local)(15, 160, 90), [0, 255, 0], 'a local page reads the scene of its project');
    const other = own('proj3/index.html', indexPage(`<div data-composition-id="s" data-composition-src="${pathToFileURL(outside).href}" data-start="0" data-duration="2"></div>`));
    const open = path.join(dir, 'web3-file.mp4');
    await render({ ...base, entry: other, output: open, workers: 1 });
    near(frames(open)(15, 160, 90), [0, 255, 0], 'by default a local page of another project reads it too, as in 0.2.12');
    await assert.rejects(render({ ...base, entry: other, output: path.join(dir, 'web3-strict.mp4'), workers: 1, strictFiles: true }), /cannot read/, 'with strictFiles it does not');
    const server = http.createServer((req, res) => {
      res.writeHead(200, { Connection: 'close', 'Content-Type': 'text/html' });
      res.end(fs.readFileSync(entry));
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    try {
      await assert.rejects(
        render({ ...base, entry: `http://127.0.0.1:${server.address().port}/index.html`, output: path.join(dir, 'web2-http.mp4'), workers: 1 }),
        /cannot read/,
        'a page served over http does not'
      );
    } finally {
      server.close();
    }
  });
});
