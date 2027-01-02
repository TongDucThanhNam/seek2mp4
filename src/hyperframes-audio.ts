// The sound of a HyperFrames composition. Each <audio> or <video> with data-start is a clip, in
// index.html or in a scene file. seek2mp4 fixes the audio track before the first frame is drawn, so
// this reads the HTML files instead of asking the page, with the timing rules the page uses
// (electron/hf-timing.cjs). ffmpeg mixes plain clips in one run; levels that change, speed ramps,
// effects and a script's volume go through electron/hf-audio.cjs.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { insideFolder, isNetworkFile } from './hyperframes-clips.js';

const requireNode = createRequire(import.meta.url);

interface ElementLike {
  readonly tagName: string;
  readonly parentElement: ElementLike | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}
/** A speed, or a lane of speeds (electron/vendor/hyperframes-core.cjs). */
type Rate = number | object;
interface Timing {
  start(el: ElementLike): number;
  duration(el: ElementLike): number | null;
  missingReference(el: ElementLike): string | null;
}
const timing = requireNode('../electron/hf-timing.cjs') as {
  COMP_ATTR: string;
  num(raw: string | null): number | null;
  isMedia(el: ElementLike): boolean;
  mediaOffset(el: ElementLike): number;
  playbackRate(el: ElementLike): Rate;
  sourceTime(rate: Rate, seconds: number): number;
  clipTime(rate: Rate, seconds: number): number;
  parentComposition(el: ElementLike): ElementLike | null;
  createTiming(opts: { elements: ElementLike[]; naturalDuration: (el: ElementLike) => number | null }): Timing;
};
const core = requireNode('../electron/vendor/hyperframes-core.cjs') as {
  VOLUME_TARGET: string;
  clampAudioGain(v: number): number;
  parseAudioFxChain(json: string): unknown;
  enabledAudioFxNodes(chain: unknown): unknown[];
  parseAutomation(json: string): { lanes: Array<{ target: string; points: unknown[] }> } | null;
};
const page = requireNode('../electron/hyperframes.cjs') as {
  SRC_ATTR: string;
  resolveAsset(win: { document: { baseURI: string } }, scenePath: string, raw: string): string;
  declaredDefaults(el: ElementLike | null): Record<string, unknown>;
  hostValues(el: ElementLike): Record<string, unknown>;
};

// ---------------------------------------------------------------------------------------------
// A tree of elements and attributes: all the timing rules need
// ---------------------------------------------------------------------------------------------

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'noscript', 'iframe', 'xmp']);
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

const decodeEntities = (s: string): string => s.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => {
  const code = hex ? parseInt(hex, 16) : (dec ? parseInt(dec, 10) : null);
  if (code !== null) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  return ENTITIES[String(name).toLowerCase()] ?? all;
});

class Node implements ElementLike {
  parentElement: Node | null = null;
  children: Node[] = [];
  constructor(readonly tagName: string, readonly attrs = new Map<string, string>()) {}
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  append(child: Node): void { child.parentElement = this; this.children.push(child); }
  replaceChildren(children: Node[]): void {
    this.children = [];
    for (const c of children) this.append(c);
  }
  /** Descendants in document order; what a <template> holds is not part of the page. */
  *descendants(): Generator<Node> {
    for (const c of this.children) {
      yield c;
      if (c.tagName !== 'template') yield* c.descendants();
    }
  }
  find(test: (n: Node) => boolean): Node | null {
    for (const n of this.descendants()) if (test(n)) return n;
    return null;
  }
}

export function parseHtml(html: string): Node {
  const root = new Node('#document');
  let at: Node = root;
  const token = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<\/([a-z][^\s/>]*)[^>]*>|<([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = token.exec(html)) !== null) {
    if (m[1]) {
      const name = m[1].toLowerCase();
      let open: Node | null = at;
      while (open && open.tagName !== name) open = open.parentElement;
      if (open?.parentElement) at = open.parentElement;
      continue;
    }
    if (!m[2]) continue;
    const el = new Node(m[2].toLowerCase());
    for (const a of m[3].matchAll(/([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      const name = a[1].toLowerCase();
      if (!el.attrs.has(name)) el.attrs.set(name, decodeEntities(a[2] ?? a[3] ?? a[4] ?? ''));
    }
    at.append(el);
    if (RAW_TEXT.has(el.tagName)) {
      const close = new RegExp(`</${el.tagName}[\\s/>]`, 'gi');
      close.lastIndex = token.lastIndex;
      const end = close.exec(html);
      token.lastIndex = end ? end.index : html.length;
      if (end) at = el;
    } else if (!VOID.has(el.tagName) && !/\/$/.test(m[3])) {
      at = el;
    }
  }
  return root;
}

// ---------------------------------------------------------------------------------------------
// The clips
// ---------------------------------------------------------------------------------------------

/** Attributes that change a clip, a group or the whole mix, as written in the page. */
interface Effects { fx: string | null; automation: string | null }
export interface AudioClip extends Effects {
  /** For messages. */
  name: string;
  /** The element's id and its place among the page's <audio> and <video>. */
  id: string;
  media: number;
  file: string;
  /** An <audio>, not the sound of a <video>. */
  isAudio: boolean;
  /** Seconds into the film. */
  start: number;
  /** Seconds it is heard for. */
  duration: number;
  /** Seconds of the clip that are over when it is first heard. */
  lead: number;
  /** Seconds into the file where the clip begins. */
  offset: number;
  rate: Rate;
  volume: number;
  fadeIn: number;
  fadeOut: number;
  loop: boolean;
  mono: boolean;
  /** Index into AudioPlan.groups, or -1. */
  group: number;
}
export interface AudioGroup extends Effects { id: string; volume: number }
export interface MediaInfo { duration: number | null; hasAudio: boolean; mono?: boolean }
export interface AudioPlan {
  clips: AudioClip[];
  groups: AudioGroup[];
  /** Effects on the sum of everything. */
  master: string | null;
  warnings: string[];
}

export const isHyperframesHtml = (html: string): boolean => /data-composition-id/.test(html);

interface Scene { path: string; values: Record<string, unknown>; chain: string[] }

function mountScenes(root: Node, dir: string, entryName: string): Map<Node, Scene> {
  const scenes = new Map<Node, Scene>();
  const sceneOf = (el: Node): Scene | null => {
    for (let p = el.parentElement; p; p = p.parentElement) { const s = scenes.get(p); if (s) return s; }
    return null;
  };
  const mount = (host: Node): void => {
    const parent = sceneOf(host);
    const chain = parent?.chain ?? [];
    const src = (host.getAttribute(page.SRC_ATTR) || '').trim();
    let file = parent?.path ?? entryName;
    let tree: Node;
    let template: Node | null;
    if (src) {
      const beside = path.posix.resolve('/', path.posix.dirname(parent?.path ?? entryName), src).slice(1);
      const found = (src.startsWith('../') ? [beside] : [src, beside])
        .map((f) => path.posix.resolve('/', f.replace(/\\/g, '/')).slice(1)) // never outside the project
        .find((f) => fs.existsSync(path.join(dir, f)));
      // The page reports a missing or circular scene; here it only has no sound.
      if (!found || chain.includes(found) || chain.length >= 20) return;
      file = found;
      tree = parseHtml(fs.readFileSync(path.join(dir, file), 'utf8'));
      template = tree.find((n) => n.tagName === 'template');
    } else {
      const id = host.getAttribute(timing.COMP_ATTR);
      template = host.children.length > 0 ? null : root.find((n) => n.tagName === 'template' && n.getAttribute('id') === `${id}-template`);
      if (!template) return;
      tree = template;
    }
    const content = template ?? tree;
    const hostId = host.getAttribute(timing.COMP_ATTR);
    const isRoot = (n: Node): boolean => n.hasAttribute(timing.COMP_ATTR);
    const inner = content.find((n) => isRoot(n) && n.getAttribute(timing.COMP_ATTR) === hostId) ?? content.find(isRoot);
    scenes.set(host, {
      path: file,
      values: { ...page.declaredDefaults(tree.find((n) => n.tagName === 'html')), ...page.declaredDefaults(inner), ...page.hostValues(host) },
      chain: src ? [...chain, file] : chain
    });
    if (!hostId) host.attrs.set(timing.COMP_ATTR, inner?.getAttribute(timing.COMP_ATTR) || file);
    host.replaceChildren(inner ? inner.children : content.children);
    for (const n of [...host.descendants()]) if (n.hasAttribute(page.SRC_ATTR) || isRoot(n)) mount(n);
  };
  for (const n of [...root.descendants()]) if (n.hasAttribute(page.SRC_ATTR) || n.hasAttribute(timing.COMP_ATTR)) mount(n);
  return scenes;
}

/** Every audible clip of the composition at htmlPath, in film time and cut to totalSec. */
export function planHyperframesAudio(
  htmlPath: string, totalSec: number, probe: (file: string) => MediaInfo,
  opts: { variables?: Record<string, unknown>; baseUrl?: string | null; media?: Record<string, string>; allowFile?: (file: string) => boolean } = {}
): AudioPlan {
  const dir = path.dirname(htmlPath);
  const entryName = path.basename(htmlPath);
  const tree = parseHtml(fs.readFileSync(htmlPath, 'utf8'));
  const scenes = mountScenes(tree, dir, entryName);
  const elements = [...tree.descendants()];
  const warnings: string[] = [];
  const pageRoot = elements.find((n) => n.hasAttribute(timing.COMP_ATTR)) ?? null;
  const pageValues = { ...page.declaredDefaults(elements.find((n) => n.tagName === 'html') ?? null), ...page.declaredDefaults(pageRoot), ...(opts.variables ?? {}) };
  const win = { document: { baseURI: pathToFileURL(htmlPath).href } };

  const files = new Map<Node, string | null>();
  const fileOf = (el: Node): string | null => {
    if (files.has(el)) return files.get(el)!;
    let scene: Scene | null = null;
    for (let p: Node | null = el; p && !scene; p = p.parentElement) scene = scenes.get(p) ?? null;
    const variable = (scene?.values ?? pageValues)[el.getAttribute('data-var-src') ?? ''];
    const url = typeof variable === 'string' ? variable : (variable as { url?: unknown } | undefined)?.url;
    const authored = el.getAttribute('src') || el.children.find((c) => c.tagName === 'source')?.getAttribute('src') || '';
    const src = typeof url === 'string' && url ? url : page.resolveAsset(win, scene?.path ?? entryName, authored);
    let file: string | null = null;
    if (/^(?:https?:)?\/\//i.test(src)) {
      // The project's copy; without one the download failed, and that was reported.
      let url: string | null = null;
      try { url = new URL(src, opts.baseUrl ?? 'https://x/').href; } catch { /* not an address */ }
      file = url && opts.media ? opts.media[url] ?? null : url;
    }
    else if (opts.baseUrl && src && !/^[a-z][a-z\d+.-]+:/i.test(src) && !/^(?:[a-z]:|[\\/])/i.test(src)) {
      const copy = path.resolve(dir, src.split(/[?#]/)[0]); // hyperframes-project.ts copies what is heard
      file = fs.existsSync(copy) && insideFolder(dir, copy) ? copy : new URL(src, opts.baseUrl).href;
    }
    else if (opts.baseUrl && /^\//.test(src)) {
      // From the root of the page's server, as Chromium reads it.
      try { file = new URL(src, opts.baseUrl).href; } catch { /* not an address */ }
    }
    else if (/^(?:data:|blob:)/i.test(src)) warnings.push(`"${src.slice(0, 80)}" is not a file and is left out of the audio mix.`);
    // A page on a web server reaches no file on this computer, as in Chromium.
    else if (opts.baseUrl && src) warnings.push('a page served over http(s) names a file on this computer as audio; it is left out of the audio mix.');
    else if (src) {
      let clean = src.replace(/^file:\/\/\/?(?=[a-z]:|\/)/i, '').split(/[?#]/)[0];
      try { clean = decodeURIComponent(clean); } catch { /* a literal % in a file name */ }
      file = path.resolve(dir, clean);
      if (isNetworkFile(file)) { warnings.push(`the audio file "${src}" is on a network share, which seek2mp4 does not open; copy it into the project on a local drive.`); file = null; }
      else if (!fs.existsSync(file)) { warnings.push(`the audio file "${src}" was not found.`); file = null; }
      else if (opts.allowFile && !opts.allowFile(file)) { warnings.push(`--strict-files: the audio file "${src}" is outside the page's project folder and is left out of the audio mix.`); file = null; }
    }
    files.set(el, file);
    return file;
  };

  const time = timing.createTiming({
    elements,
    naturalDuration: (el) => {
      if (!timing.isMedia(el) || el.hasAttribute('loop')) return null;
      const file = fileOf(el as Node);
      const d = file ? probe(file).duration : null;
      return d === null ? null : timing.clipTime(timing.playbackRate(el), Math.max(0, d - timing.mediaOffset(el)));
    }
  });

  const isHidden = (el: Node): boolean => { for (let p: Node | null = el; p; p = p.parentElement) if (p.hasAttribute('data-hidden')) return true; return false; };
  const sceneHost = (el: Node): Node | null => { for (let p = el.parentElement; p; p = p.parentElement) if (scenes.has(p)) return p; return null; };
  const effectsOf = (el: Node | null): Effects => ({ fx: el?.getAttribute('data-fx-chain') || null, automation: el?.getAttribute('data-automation') || null });
  const volumeOf = (el: Node | null): number => core.clampAudioGain(timing.num(el?.getAttribute('data-volume') ?? null) ?? 1);

  // A scene file used twice has its groups twice, so a group is looked up in the clip's own scene.
  const groups: AudioGroup[] = [];
  const groupIndex = new Map<Node, number>();
  const groupOf = (el: Node): Node | null => {
    const id = el.getAttribute('data-audio-group');
    if (!id) return null;
    const named = elements.filter((n) => n.tagName === 'hf-audio-group' && n.getAttribute('id') === id);
    return named.find((n) => sceneHost(n) === sceneHost(el)) ?? named[0] ?? null;
  };

  const clips: AudioClip[] = [];
  const mediaElements = elements.filter((el) => timing.isMedia(el));
  for (const [media, el] of mediaElements.entries()) {
    if (!el.hasAttribute('data-start') || el.getAttribute('data-has-audio') === 'false') continue;
    if (el.tagName === 'video' && el.hasAttribute('muted')) continue;
    const groupEl = groupOf(el);
    if (isHidden(el) || groupEl?.hasAttribute('data-hidden')) continue;
    const file = fileOf(el);
    if (!file || !probe(file).hasAudio) continue;
    const missing = time.missingReference(el);
    if (missing) warnings.push(`data-start="${el.getAttribute('data-start')}" of ${path.basename(file)} names no clip "${missing}".`);

    const start = time.start(el);
    const authoredEnd = start + (time.duration(el) ?? Infinity);
    // A scene's sound stops with the scene.
    let from = Math.max(0, start);
    let to = Math.min(totalSec, authoredEnd);
    for (let host = timing.parentComposition(el); host; host = timing.parentComposition(host)) {
      from = Math.max(from, time.start(host));
      to = Math.min(to, time.start(host) + (time.duration(host) ?? Infinity));
    }
    if (to - from < 1e-3) continue;
    const duration = to - from;
    let fadeIn = Math.max(0, timing.num(el.getAttribute('data-fade-in')) ?? 0);
    let fadeOut = Math.max(0, timing.num(el.getAttribute('data-fade-out')) ?? 0);
    if (fadeIn + fadeOut > duration) {
      const k = duration / (fadeIn + fadeOut);
      fadeIn *= k;
      fadeOut *= k;
    }
    let group = -1;
    if (groupEl) {
      if (!groupIndex.has(groupEl)) {
        groupIndex.set(groupEl, groups.length);
        groups.push({ id: groupEl.getAttribute('id') ?? '', volume: volumeOf(groupEl), ...effectsOf(groupEl) });
      }
      group = groupIndex.get(groupEl)!;
    }
    const id = el.getAttribute('id') ?? '';
    clips.push({
      name: id ? `#${id}` : path.basename(file), id, media,
      file, isAudio: el.tagName === 'audio', start: from, duration, lead: from - start,
      offset: timing.mediaOffset(el), rate: timing.playbackRate(el), volume: volumeOf(el), fadeIn, fadeOut,
      loop: el.hasAttribute('loop'),
      mono: Boolean(probe(file).mono),
      group, ...effectsOf(el)
    });
  }
  return { clips, groups, master: effectsOf(pageRoot).fx, warnings };
}

const hasEffects = (json: string | null): boolean => {
  if (!json) return false;
  // One that cannot be read counts: electron/hf-audio.cjs reports it.
  try { return core.enabledAudioFxNodes(core.parseAudioFxChain(json)).length > 0; } catch { return true; }
};
const hasVolumeLane = (json: string | null): boolean => {
  if (!json) return false;
  try { return Boolean(core.parseAutomation(json)?.lanes.some((l) => l.target === core.VOLUME_TARGET && l.points.length > 0)); } catch { return true; }
};

/** Whether a script changes a volume: HyperFrames' test, a little wider. */
export const scriptsVolume = (html: string): boolean => [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script/gi)].some((m) => (
  /\.\s*volume\s*=[^=]/i.test(m[1]) || /\.\s*(?:to|from|fromTo|set)\s*\([\s\S]{0,2000}?\bvolume['"]?\s*:/i.test(m[1])
));

/** What the mix needs: one ffmpeg graph, our own mixer, or that mixer in a browser. */
export function mixerFor(plan: AudioPlan, texts: string[]): 'ffmpeg' | 'node' | 'electron' {
  const owners: Effects[] = [...plan.clips, ...plan.groups];
  if (hasEffects(plan.master) || owners.some((o) => hasEffects(o.fx)) || texts.some(scriptsVolume)) return 'electron';
  const own = owners.some((o) => hasVolumeLane(o.automation))
    // A loop runs from the offset to the end of the file; ffmpeg can only loop whole files.
    || plan.clips.some((c) => typeof c.rate === 'object' || (c.loop && c.offset > 0));
  return own ? 'node' : 'ffmpeg';
}

// ---------------------------------------------------------------------------------------------
// ffmpeg
// ---------------------------------------------------------------------------------------------

export function probeMedia(ffmpegBin: string, file: string): MediaInfo {
  const r = spawnSync(ffmpegBin, ['-nostdin', '-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const text = String(r.stderr || '');
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  const audio = /Stream #\S+.*: Audio:.*/.exec(text);
  return {
    duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null,
    hasAudio: Boolean(audio),
    mono: Boolean(audio && /, mono\b/.test(audio[0]))
  };
}

const f6 = (n: number): string => String(+n.toFixed(6));

function atempo(rate: number): string[] {
  const out: string[] = [];
  let r = rate;
  while (r < 0.5) { out.push('atempo=0.5'); r /= 0.5; }
  while (r > 2) { out.push('atempo=2'); r /= 2; }
  if (Math.abs(r - 1) > 1e-9) out.push(`atempo=${f6(r)}`);
  return out;
}

/** ffmpeg arguments from the inputs up to the mixed stream, without the encoder and the output file. */
export function mixArgs({ clips: all, groups }: Pick<AudioPlan, 'clips' | 'groups'>, totalSec: number): string[] {
  const inputs: string[] = [];
  const level = (c: AudioClip): number => c.volume * (groups[c.group]?.volume ?? 1);
  const heard = all.filter((c) => level(c) > 0);
  const clips = heard.length > 0 ? heard : all.slice(0, 1);
  const chains = clips.map((c, i) => {
    const rate = c.rate as number;
    const offset = c.offset + c.lead * rate;
    // -ss before -i cannot be combined with a loop; there the offset is cut in the filter.
    if (c.loop) inputs.push('-stream_loop', '-1', '-i', c.file);
    else inputs.push('-ss', f6(offset), '-i', c.file);
    const from = c.loop ? offset : 0;
    const delay = Math.round(c.start * 48000);
    return `[${i}:a:0]` + [
      `atrim=${f6(from)}:${f6(from + c.duration * rate)}`, 'asetpts=PTS-STARTPTS',
      ...atempo(rate),
      'aresample=48000',
      // aformat alone would play a mono file 3 dB quieter than a browser does.
      ...(c.mono ? ['pan=stereo|c0=c0|c1=c0'] : []),
      'aformat=sample_fmts=fltp:channel_layouts=stereo',
      `volume=${f6(level(c))}`,
      ...(c.fadeIn > 0 ? [`afade=t=in:st=0:d=${f6(c.fadeIn)}`] : []),
      ...(c.fadeOut > 0 ? [`afade=t=out:st=${f6(c.duration - c.fadeOut)}:d=${f6(c.fadeOut)}`] : []),
      // The silence can come without times (ffmpeg 9.1, a clip cut out of a video file). atrim would drop it, and
      // every clip would start at 0.
      ...(delay > 0 ? [`adelay=${delay}S:all=1`, 'asetpts=N/SR/TB'] : []),
      'apad', `atrim=0:${f6(totalSec)}`
    ].join(',') + `[a${i}]`;
  });
  const mix = `${clips.map((_, i) => `[a${i}]`).join('')}amix=inputs=${clips.length}:duration=longest:dropout_transition=0:normalize=0[out]`;
  return [...inputs, '-filter_complex', [...chains, mix].join(';'), '-map', '[out]'];
}
