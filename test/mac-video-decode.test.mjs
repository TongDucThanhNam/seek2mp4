// Unit tests for skipping the hardware video decode wait on macOS VMs: setup's probe, its saved
// answer, and the page check. The probe itself is faked: the real one blocks for ~15 s.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mp4VideoCodecs, pagePlaysOnlyLocalH264, probeMacH264Decode, withMacVideoDecodeArgs } from '../dist/mac-video-decode.js';
import { MAC_GPU_ARGS } from '../dist/env.js';
import { packageVersion } from '../dist/setup.js';

const FLAG = '--disable-accelerated-video-decode';
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
};
const track = (handler, codec) => box('trak', box('mdia',
  box('hdlr', Buffer.alloc(8), Buffer.from(handler), Buffer.alloc(13)),
  box('minf', box('stbl', box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), box(codec, Buffer.alloc(78)))))));
const mp4 = (...tracks) => Buffer.concat([box('ftyp', Buffer.from('isom\0\0\0\0')), box('mdat', Buffer.alloc(32)), box('moov', ...tracks)]);

let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-decode-'));
  const files = {
    'h264.mp4': mp4(track('vide', 'avc1'), track('soun', 'mp4a')),
    'my clip.mp4': mp4(track('vide', 'avc3')),
    'hevc.mp4': mp4(track('vide', 'hvc1')),
    'mixed.mp4': mp4(track('vide', 'avc1'), track('vide', 'hev1')),
    'vp9.mp4': mp4(track('vide', 'vp09')),
    'sound.mp4': mp4(track('soun', 'mp4a')),
    'damaged.mp4': mp4(track('vide', 'avc1')).subarray(0, 120),
    'clip.webm': Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    'safe.js': "const c = document.createElement('canvas'); c.setAttribute('id', 'c');",
    'picks.js': "document.querySelector('video').src = 'hevc.mp4';"
  };
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const pageUrl = (html, query = '') => {
  const file = path.join(dir, 'page.html');
  fs.writeFileSync(file, `<!doctype html><html><body>${html}</body></html>`);
  return pathToFileURL(file).href + query;
};
const plays = (html, query) => pagePlaysOnlyLocalH264(pageUrl(html, query));
const H264 = '<video id="v" src="h264.mp4" muted></video>';

describe('setup probe for hardware H.264 decode', () => {
  const probe = (over) => probeMacH264Decode({ platform: 'darwin', inVm: () => true, build: () => '25G83', hardware: () => true, ...over });

  it('records the answer with the macOS build', () => {
    assert.deepEqual(probe({}), { build: '25G83', hardware: true });
    assert.deepEqual(probe({ hardware: () => false }), { build: '25G83', hardware: false });
  });

  it('records nothing when the answer or the build is unknown', () => {
    assert.equal(probe({ hardware: () => null }), undefined);
    assert.equal(probe({ build: () => null }), undefined);
  });

  it('never asks on a physical Mac or another system', () => {
    const hardware = () => assert.fail('must not ask');
    assert.equal(probe({ inVm: () => false, hardware }), undefined);
    assert.equal(probe({ platform: 'linux', hardware }), undefined);
    assert.equal(probe({ platform: 'win32', hardware }), undefined);
  });
});

describe('Chromium switches from the saved probe', () => {
  let prev;
  let statePath;
  before(() => { prev = process.env.SEEK2MP4_SETUP_STATE; });
  beforeEach(() => {
    statePath = path.join(dir, 'state.json');
    fs.rmSync(statePath, { force: true });
    process.env.SEEK2MP4_SETUP_STATE = statePath;
  });
  after(() => { if (prev === undefined) delete process.env.SEEK2MP4_SETUP_STATE; else process.env.SEEK2MP4_SETUP_STATE = prev; });

  const save = (macH264Decode, over) => fs.writeFileSync(statePath, JSON.stringify({ v: 1, packageVersion: packageVersion(), macH264Decode, ...over }));
  const args = (html = H264, platform = 'darwin') => withMacVideoDecodeArgs(MAC_GPU_ARGS, pageUrl(html), platform, () => '25G83');

  it('skips hardware decode when setup found none and the page plays local H.264', () => {
    save({ build: '25G83', hardware: false });
    assert.deepEqual(args(), [...MAC_GPU_ARGS, FLAG]);
    assert.ok(!MAC_GPU_ARGS.includes(FLAG), 'the shared list stays as it is');
  });

  it('keeps the default switches when hardware decode works, or the result is missing or outdated', () => {
    assert.equal(args(), MAC_GPU_ARGS, 'no setup state');
    save(undefined);
    assert.equal(args(), MAC_GPU_ARGS, 'no saved result');
    save({ build: '25G83', hardware: true });
    assert.equal(args(), MAC_GPU_ARGS, 'hardware decode works');
    save({ build: '25F70', hardware: false });
    assert.equal(args(), MAC_GPU_ARGS, 'another macOS build');
    save({ build: '25G83', hardware: false }, { packageVersion: '0.0.1' });
    assert.equal(args(), MAC_GPU_ARGS, 'another seek2mp4 version');
  });

  it('keeps the default switches for other pages and other systems', () => {
    save({ build: '25G83', hardware: false });
    assert.equal(args('<video src="hevc.mp4"></video>'), MAC_GPU_ARGS);
    assert.equal(args('<canvas></canvas>'), MAC_GPU_ARGS);
    assert.equal(args(H264, 'linux'), MAC_GPU_ARGS);
    assert.equal(args(H264, 'win32'), MAC_GPU_ARGS);
  });
});

describe('pages that play only local H.264', () => {
  it('reads the video codecs of an MP4', () => {
    assert.deepEqual(mp4VideoCodecs(path.join(dir, 'mixed.mp4')), ['avc1', 'hev1']);
    assert.deepEqual(mp4VideoCodecs(path.join(dir, 'clip.webm')), []);
    assert.deepEqual(mp4VideoCodecs(path.join(fixtures, 'reel.mp4')), ['avc1']);
  });

  it('accepts video and source elements with local H.264 files', () => {
    for (const html of [
      H264,
      "<VIDEO controls SRC = 'h264.mp4?x=1&amp;y=2#t=1'></VIDEO>",
      '<video src=my%20clip.mp4></video>',
      '<video><source src="h264.mp4" type="video/mp4"><source src="my clip.mp4"></video>',
      `<style>@font-face { font-family: X; src: url(x.woff2) }</style><img src="x.png">${H264}`,
      `${H264}<script src="safe.js"></script><script>
        const v = document.getElementById('v');
        const t = new URLSearchParams(location.search).get('t');
        v.addEventListener('seeked', () => { v.style.opacity = v.currentTime; });</script>`
    ]) assert.equal(plays(html, '?t=1'), true, html);
    assert.equal(pagePlaysOnlyLocalH264(pathToFileURL(path.join(fixtures, 'video.html')).href), true);
  });

  it('rejects HEVC, other codecs, and files it cannot identify', () => {
    for (const src of ['hevc.mp4', 'mixed.mp4', 'vp9.mp4', 'sound.mp4', 'damaged.mp4', 'clip.webm', 'missing.mp4', '']) {
      assert.equal(plays(`<video src="${src}"></video>`), false, src);
    }
    assert.equal(plays('<video><source src="hevc.mp4"><source src="h264.mp4"></video>'), false, 'HEVC with a fallback');
    assert.equal(plays(`${H264}<video src="hevc.mp4"></video>`), false, 'a second video');
  });

  it('rejects remote pages and sources', () => {
    for (const src of ['https://example.com/h264.mp4', '//example.com/h264.mp4', 'blob:x', 'data:video/mp4;base64,AAAA']) {
      assert.equal(plays(`<video src="${src}"></video>`), false, src);
    }
    assert.equal(plays(`<base href="https://example.com/">${H264}`), false);
    assert.equal(plays(`${H264}<script src="https://example.com/x.js"></script>`), false);
    assert.equal(pagePlaysOnlyLocalH264('http://localhost:3000/page.html'), false);
  });

  it('rejects pages that can ask about HEVC', () => {
    for (const code of [
      "v.canPlayType('video/mp4')", "v['canPlay' + 'Type']('x')", "v['canPlay\\x54ype']('x')", "const c = 'hvc1.1.6.L93.B0'", "const c = 'hev1'",
      "const b = 'hvcC'", 'MediaSource.isTypeSupported(t)', 'navigator.mediaCapabilities.decodingInfo(c)', 'VideoDecoder.isConfigSupported(c)'
    ]) assert.equal(plays(`${H264}<script>${code}</script>`), false, code);
    assert.equal(plays('<video><source src="h264.mp4" type=\'video/mp4; codecs="hvc1"\'></video>'), false);
    assert.equal(plays(`${H264}<!-- hevc.mp4 on Safari -->`), false);
  });

  it('rejects pages whose scripts can choose a source, load code or leave the page', () => {
    for (const code of [
      "v.src = 'h264.mp4'", 'v.srcObject = s', "v['s' + 'rc'] = x", "v.setAttribute('src', x)", 'v.setAttribute(name, x)',
      "document.createElement('video')", "document.createElement('source')", 'document.createElement(tag)', "createElementNS(ns, 'video')",
      'box.innerHTML = html', 'document.write(html)', 'fetch(u)', "import('./x.js')", 'eval(code)', "location.href = 'x.html'", 'a.click()'
    ]) assert.equal(plays(`${H264}<script>${code}</script>`), false, code);
    assert.equal(plays(`${H264}<script src="picks.js"></script>`), false, 'an external script');
    assert.equal(plays('<video src="h264.mp4" onerror="this.src=\'hevc.mp4\'"></video>'), false, 'an event handler');
    assert.equal(plays('<video src="h264.mp4" onerror="this.&#115;rc=x"></video>'), false, 'an encoded event handler');
    assert.equal(plays(`${H264}<iframe srcdoc="x"></iframe>`), false, 'a frame');
    for (const page of ['r42-video-hidden-js.html', 'r42-video-vt.html']) {
      assert.equal(pagePlaysOnlyLocalH264(pathToFileURL(path.join(fixtures, page)).href), false, page);
    }
  });
});
