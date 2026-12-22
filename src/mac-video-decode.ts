import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageVersion, setupStatePath } from './setup.js';

/**
 * macOS VMs without hardware video decode: the first VideoToolbox decode query of every Chromium GPU
 * process blocks for ~15 s before it answers "no", and Chromium then decodes H.264 in software anyway.
 * --disable-accelerated-video-decode skips the query, but it also removes HEVC, which Chromium cannot
 * decode in software, and so changes canPlayType. Hence two conditions: setup recorded that this
 * macOS build has no hardware H.264 decode, and everything the page can play is local H.264.
 */
const SKIP_HARDWARE_DECODE_ARG = '--disable-accelerated-video-decode';

/** Setup's answer to "does VideoToolbox decode H.264 in hardware here?", for one macOS build. */
export interface MacH264Decode {
  build: string;
  hardware: boolean;
}

export function macosBuild(): string | null {
  try {
    const plist = fs.readFileSync('/System/Library/CoreServices/SystemVersion.plist', 'utf8');
    return /<key>ProductBuildVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null;
  } catch {
    return null;
  }
}

function runsInMacVm(): boolean {
  const r = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.hv_vmm_present'], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 && r.stdout.trim() === '1';
}

function hardwareH264Decode(): boolean | null {
  const script = "ObjC.import('CoreFoundation'); ObjC.import('VideoToolbox');"
    + "ObjC.bindFunction('VTIsHardwareDecodeSupported', ['unsigned char', ['unsigned int']]);"
    + 'function run() { return String(Number($.VTIsHardwareDecodeSupported(0x61766331))); }'; // 'avc1'
  const r = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', timeout: 60_000 });
  const answer = r.status === 0 ? r.stdout.trim() : '';
  return answer === '1' ? true : answer === '0' ? false : null;
}

/**
 * Asks VideoToolbox about H.264 (setup only: the answer takes ~15 s where it is "no"). Undefined on
 * other systems, on physical Macs, which all decode H.264 in hardware, and when the question failed.
 */
export function probeMacH264Decode(probe = {
  platform: process.platform as NodeJS.Platform, inVm: runsInMacVm, build: macosBuild, hardware: hardwareH264Decode
}): MacH264Decode | undefined {
  if (probe.platform !== 'darwin' || !probe.inVm()) return undefined;
  const build = probe.build();
  if (!build) return undefined;
  const hardware = probe.hardware();
  return hardware === null ? undefined : { build, hardware };
}

function setupFoundNoHardwareH264(build: string | null): boolean {
  try {
    const state = JSON.parse(fs.readFileSync(setupStatePath(), 'utf8')) as
      { v?: number; packageVersion?: string; macH264Decode?: MacH264Decode };
    return state.v === 1 && state.packageVersion === packageVersion()
      && build !== null && state.macH264Decode?.build === build && state.macH264Decode.hardware === false;
  } catch {
    return false;
  }
}

/** Chromium switches for loading `pageUrl`: `args`, plus the switch above when both conditions hold. */
export function withMacVideoDecodeArgs(
  args: string[], pageUrl: string, platform: NodeJS.Platform = process.platform, build: () => string | null = macosBuild
): string[] {
  if (platform !== 'darwin' || !setupFoundNoHardwareH264(build()) || !pagePlaysOnlyLocalH264(pageUrl)) return args;
  return [...args, SKIP_HARDWARE_DECODE_ARG];
}

// ---------------------------------------------------------------------------------------------
// Page check. It reads the page's text before Chromium starts and has to be certain, so it does
// not try to understand scripts: anything that could pick a video, load more code or markup, leave
// the page, or ask which codecs work means "not certain", and the page keeps the default switches.
// ---------------------------------------------------------------------------------------------

const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_MOOV_BYTES = 64 * 1024 * 1024;

const NOT_CERTAIN = [
  // Codec support, HEVC in particular.
  /canPlayType|isTypeSupported|decodingInfo|mediaCapabilities|isConfigSupported|VideoDecoder|MediaSource|getCapabilities|RTCPeerConnection/i,
  /hvc1|hev1|hvcC|hevc|h\.?265|dvh1|dvhe/i,
  // Sources and elements chosen by script. Literal src attributes, createElement('div') and
  // setAttribute('id', ...) are taken out before this runs.
  /\bsrc(?:Object|doc)?\b/i,
  /\b(?:createElement(?:NS)?|setAttribute\w*|createAttribute\w*|setNamedItem\w*)\b/,
  /\b(?:innerHTML|outerHTML|insertAdjacentHTML|setHTML\w*|parseHTMLUnsafe|createContextualFragment|DOMParser|XSLTProcessor)\b/,
  /\bwrite(?:ln)?\s*\(|\bnew\s+Audio\b/,
  // More code, or another page.
  /\b(?:eval|Function|importScripts|fetch|XMLHttpRequest|Worker|SharedWorker|serviceWorker)\b|(?<!@)\bimport\b/,
  /\blocation\b(?!\s*\.\s*(?:search|hash)\b)|\bopen\s*\(|\.\s*navigate\s*\(|\b(?:click|submit|requestSubmit)\s*\(/,
  /http-equiv\s*=\s*["']?\s*refresh/i,
  /<(?:base|iframe|frame|object|embed|audio|fencedframe)\b/i
];
const MEDIA_OR_CODE_TAG = /^(?:video|audio|source|script|link|base|template|iframe|frame|object|embed|fencedframe|meta|form)$/i;

interface Attr { name: string; value: string; start: number; end: number }

/** Attributes of the start tag whose name ends at `i` (HTML tokenizer rules), or null if it never closes. */
function readAttributes(html: string, i: number): Attr[] | null {
  const attrs: Attr[] = [];
  const skip = (re: RegExp) => { while (i < html.length && re.test(html[i])) i++; };
  for (;;) {
    skip(/[\s/]/);
    if (i >= html.length) return null;
    if (html[i] === '>') return attrs;
    const start = i++;
    skip(/[^\s/>=]/);
    const name = html.slice(start, i).toLowerCase();
    let end = i;
    let value = '';
    skip(/\s/);
    if (html[i] === '=') {
      i++;
      skip(/\s/);
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        if (close < 0) return null;
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        const from = i;
        skip(/[^\s>]/);
        value = html.slice(from, i);
      }
      end = i;
    }
    attrs.push({ name, value, start, end });
  }
}

const codePoint = (digits: string, radix: number) => {
  const n = parseInt(digits, radix);
  return n <= 0x10ffff ? String.fromCodePoint(n) : '';
};
const decodeEntities = (s: string) => s
  .replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => codePoint(h, 16))
  .replace(/&#(\d+);?/g, (_, d: string) => codePoint(d, 10));

/** Page or script text as the browser would see it, for the NOT_CERTAIN patterns. */
function isCertain(text: string): boolean {
  const seen = decodeEntities(text)
    .replace(/\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|u\{([0-9a-f]+)\})/gi, (_, x?: string, u?: string, b?: string) => codePoint(x ?? u ?? b ?? '', 16))
    .replace(/(['"`])\s*\+\s*(['"`])/g, '') // 'canPlay' + 'Type'
    .replace(/@font-face\s*\{[^{}]*\}/gi, '')
    .replace(/\bcreateElement(?:NS\s*\([^,()]+,|\s*\()\s*(['"`])([\w:-]+)\1/g, (m, _q, tag: string) => (MEDIA_OR_CODE_TAG.test(tag) ? m : ''))
    .replace(/\bsetAttribute\s*\(\s*(['"`])([\w:-]+)\1/g, (_, _q, name: string) => ` ${name} `);
  return !NOT_CERTAIN.some((re) => re.test(seen));
}

function readText(file: string): string | null {
  return fs.statSync(file).size <= MAX_TEXT_BYTES ? fs.readFileSync(file, 'utf8') : null;
}

/** The local file a src attribute names, or null for anything else. */
function localFile(src: string, pageUrl: string): string | null {
  const url = new URL(decodeEntities(src).replace(/&amp;/gi, '&'), pageUrl);
  return url.protocol === 'file:' && url.host === '' ? fileURLToPath(url) : null;
}

/**
 * True only when the page is a local HTML file with at least one <video> source, every <video> source
 * is a local MP4 whose video is H.264, and nothing in its markup or scripts could load another one.
 */
export function pagePlaysOnlyLocalH264(pageUrl: string): boolean {
  try {
    if (!/^file:/i.test(pageUrl)) return false;
    const pageFile = localFile(pageUrl, pageUrl);
    if (!pageFile || !/^\.html?$/i.test(path.extname(pageFile))) return false;
    const html = readText(pageFile);
    if (html === null) return false;

    const videos = new Set<string>();
    const scripts = new Set<string>();
    let rest = '';
    let from = 0;
    // Every occurrence counts, also in comments and strings: extra ones can only lead to "false".
    for (const tag of html.matchAll(/<(video|source|script|img|track|input)(?=[\s/>])/gi)) {
      const name = tag[1].toLowerCase();
      const attrs = readAttributes(html, tag.index + tag[0].length);
      if (!attrs) return false;
      for (const a of attrs) {
        if (name === 'script' && (a.name === 'href' || a.name === 'xlink:href')) return false;
        if (a.name !== 'src') continue;
        if (name === 'video' || name === 'source' || name === 'script') {
          const file = localFile(a.value, pageUrl);
          if (!file) return false;
          (name === 'script' ? scripts : videos).add(file);
        }
        if (a.start >= from) {
          rest += html.slice(from, a.start);
          from = a.end;
        }
      }
    }
    rest += html.slice(from);

    if (videos.size === 0 || !isCertain(rest)) return false;
    for (const file of scripts) {
      const text = readText(file);
      if (text === null || !isCertain(text)) return false;
    }
    return [...videos].every((file) => {
      const codecs = mp4VideoCodecs(file);
      return codecs.length > 0 && codecs.every((c) => c === 'avc1' || c === 'avc3');
    });
  } catch {
    return false; // missing or unreadable file, invalid URL, damaged MP4
  }
}

/** Sample entry types of all video tracks in an MP4/MOV file; empty when it is not one. Throws when damaged. */
export function mp4VideoCodecs(file: string): string[] {
  const moov = readMoov(file);
  if (!moov) return [];
  const codecs: string[] = [];
  for (const trak of boxes(moov, 'trak')) {
    for (const mdia of boxes(trak, 'mdia')) {
      if (boxes(mdia, 'hdlr')[0]?.toString('latin1', 8, 12) !== 'vide') continue;
      const stsd = boxes(mdia, 'minf').flatMap((b) => boxes(b, 'stbl')).flatMap((b) => boxes(b, 'stsd'));
      const entries = stsd.flatMap((b) => childBoxes(b.subarray(8)));
      if (entries.length === 0) throw new Error('video track without a sample description');
      codecs.push(...entries.map((e) => e.type));
    }
  }
  return codecs;
}

function readMoov(file: string): Buffer | null {
  const fd = fs.openSync(file, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const head = Buffer.alloc(16);
    for (let pos = 0; pos + 8 <= fileSize;) {
      const got = fs.readSync(fd, head, 0, 16, pos);
      const type = head.toString('latin1', 4, 8);
      if (pos === 0 && type !== 'ftyp') return null;
      let size = head.readUInt32BE(0);
      let header = 8;
      if (size === 1 && got === 16) { size = Number(head.readBigUInt64BE(8)); header = 16; }
      if (size === 0) size = fileSize - pos;
      if (size < header || pos + size > fileSize) return null;
      if (type === 'moov') {
        if (size > MAX_MOOV_BYTES) return null;
        const body = Buffer.alloc(size - header);
        fs.readSync(fd, body, 0, body.length, pos + header);
        return body;
      }
      pos += size;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function childBoxes(buf: Buffer): Array<{ type: string; body: Buffer }> {
  const out: Array<{ type: string; body: Buffer }> = [];
  for (let pos = 0; pos + 8 <= buf.length;) {
    const size = buf.readUInt32BE(pos);
    if (size === 0 && out.length > 0) break; // QuickTime ends some lists with a zero word
    if (size < 8 || pos + size > buf.length) throw new Error('damaged MP4 box');
    out.push({ type: buf.toString('latin1', pos + 4, pos + 8), body: buf.subarray(pos + 8, pos + size) });
    pos += size;
  }
  return out;
}

const boxes = (buf: Buffer, type: string) => childBoxes(buf).filter((b) => b.type === type).map((b) => b.body);
