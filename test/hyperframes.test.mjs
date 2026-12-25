// HyperFrames compositions that seek2mp4 drives without HyperFrames' runtime: scene files, clip
// times, <video>, audio, and the errors that replace a silent black video. The expected frames were
// compared with `hyperframes render` 0.10.60 on a project with the same cases.
import assert from 'node:assert/strict';
import { hyperframesFontSheet, loadedFontFamilies, textRuns } from '../dist/hyperframes-fonts.js';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, before, describe, it } from './parts.mjs';
import { render, resolveAudioTrackForEntry, resolveFfmpeg } from '../dist/index.js';
import { mixArgs, parseHtml, planHyperframesAudio } from '../dist/hyperframes-audio.js';

const require = createRequire(import.meta.url);
const timing = require('../electron/hf-timing.cjs');
const { scopeSelectorList, resolveAsset } = require('../electron/hyperframes.cjs');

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
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function frames(file) {
  const r = spawnSync(ffmpegBin, ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28, windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  return (i, x, y) => [...r.stdout.subarray((i * H + y) * W * 3 + x * 3, (i * H + y) * W * 3 + x * 3 + 3)];
}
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
    assert.equal(sha256(one), sha256(three));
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
    assert.equal(sha256(outs[0]), sha256(outs[1]));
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
      assert.equal(sha256(outs[0]), sha256(outs[1]));
    } finally {
      server.close();
    }
  });
});
