// The files of a HyperFrames project as seek2mp4 needs them before the page opens: index.html, the
// scene files it mounts and its stylesheets. A project served over http(s) is copied to a temporary
// folder first, so the font and audio planners read files either way. Media on other servers is
// copied too: most of them do not let a page read it, and every worker would load it again.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { isHyperframesHtml } from './hyperframes-audio.js';
import { clipsIn, convertClips, projectFileFilter, type Clip } from './hyperframes-clips.js';

const { loadsOwnRuntime } = createRequire(import.meta.url)('../electron/hyperframes.cjs') as { loadsOwnRuntime(html: string): boolean };

const FETCH_TIMEOUT_MS = 10000;
const MAX_FILES = 200;
const MEDIA_TIMEOUT_MS = 180000;
const MEDIA_CONNECTIONS = 8;

export interface HyperframesProject {
  /** With --strict-files: the local files that the page may use (clips and sounds of its project). */
  allowFile?: (file: string) => boolean;
  htmlPath: string;
  html: string;
  /** index.html, scene files and linked stylesheets. */
  texts: string[];
  /** Those of `texts` that are linked stylesheets. */
  styles: string[];
  /** Address of index.html when the project is served; its other files are read from there. */
  baseUrl: string | null;
  /** For a served index.html without HyperFrames' own runtime: a whole page, or only markup. */
  served?: 'document' | 'fragment';
  /** Address -> file: copies of the video and audio files on the web, and clips that were converted. */
  media: Record<string, string>;
  warnings: string[];
  /** Removes the copies: call it when the render is over. */
  dispose(): void;
}

const unescapeHtml = (s: string): string => s.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#0*39;|&apos;/gi, "'");

/** The addresses of video and audio on the web that the markup or a variable names. */
export function remoteMediaUrls(texts: string[], variables: Record<string, unknown> = {}): string[] {
  const found = new Set<string>();
  const add = (raw: string): void => {
    const url = unescapeHtml(raw.trim());
    if (!/^(?:https?:)?\/\//i.test(url)) return;
    try { found.add(new URL(url, 'https://x/').href); } catch { /* not an address */ }
  };
  for (const text of texts) {
    for (const tag of text.matchAll(/<(?:video|audio|source)\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi)) {
      const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag[0]);
      if (src) add(src[1] ?? src[2] ?? src[3]);
    }
  }
  // The defaults and host values of variables are JSON in an attribute.
  const values = [JSON.stringify(variables), ...texts.map((t) => unescapeHtml((t.match(/\bdata-(?:composition-variables|variable-values)\s*=\s*(?:"[^"]*"|'[^']*')/gi) ?? []).join('\n')))];
  for (const m of values.join('\n').matchAll(/https?:\/\/[^\s"'<>\\]+?\.(?:mp4|m4v|mov|webm|mp3|wav|m4a|aac|ogg|oga|opus|flac)(?:\?[^\s"'<>\\]*)?(?=["'\s<>\\])/gi)) add(m[0]);
  return [...found];
}

// Not fetch(): in Node 26 it ends the process when a server closes the connection while the file is
// still being written (an assertion in undici's parser).
async function download(url: string, file: string, redirects = 5): Promise<void> {
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).get(url, { signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS), headers: { 'User-Agent': 'seek2mp4' } }, resolve);
    req.on('error', reject);
  });
  const status = res.statusCode ?? 0;
  if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
    res.resume();
    return download(new URL(res.headers.location, url).href, file, redirects - 1);
  }
  if (status !== 200) { res.resume(); throw new Error(`HTTP ${status}`); }
  const part = `${file}.part`;
  await pipeline(res, fs.createWriteStream(part));
  fs.renameSync(part, file);
}

async function downloadMedia(urls: string[], dir: string, warnings: string[]): Promise<Record<string, string>> {
  const media: Record<string, string> = {};
  const queue = urls.map((url, i) => ({ url, file: path.join(dir, `media-${i}${path.posix.extname(new URL(url).pathname).slice(0, 8)}`) }));
  const work = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { url, file } = next;
      try {
        await download(url, file);
        media[url] = file;
      } catch (e) {
        const cause = (e as { code?: string }).code;
        warnings.push(`seek2mp4: warning — could not download ${url} (${cause ?? (e as Error).message}); a clip that uses it is missing.`);
      }
    }
  };
  await Promise.all(Array.from({ length: MEDIA_CONNECTIONS }, work));
  return media;
}

/** Whether a page needs electron/vendor/hyperframes-effects.js from its first script on. */
export const usesHyperframesEffects = (texts: string[]): boolean => texts.some((t) => (
  /\bdata-(?:color-grading|vfx-chain|motion-blur|hf-edit-base-[xy])\b|\b(?:fitTextFontSize|pretext)\b|["'`](?:custom|spring|wiggle)\(/.test(t)
));

/** Sounds of a served project that the audio planner reads: relative addresses of <audio> and <video>. */
function relativeSounds(text: string): string[] {
  return [...text.matchAll(/<(audio|video|source)\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi)].flatMap(([tag, name]) => {
    const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    const url = src ? unescapeHtml((src[1] ?? src[2] ?? src[3]).trim()) : '';
    const silent = /^video$/i.test(name) && /\smuted(?=[\s=>/])/i.test(tag);
    return !url || silent || /^(?:[a-z][a-z\d+.-]+:|\/|#)/i.test(url) ? [] : [url];
  });
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const text = await res.text(); // an answer left unread keeps its connection, and Node trips over that during spawnSync
    return res.ok ? text : null;
  } catch {
    return null;
  }
}

/** Null when the entry is not a HyperFrames composition, or cannot be read (the page load reports that). */
export async function loadHyperframesProject(entry: string, opts: { variables?: Record<string, unknown>; media?: boolean; sound?: boolean; ffmpeg?: () => string; strictFiles?: boolean } = {}): Promise<HyperframesProject | null> {
  const remote = /^https?:\/\//i.test(entry);
  let htmlPath: string;
  let html: string | null = null;
  let dir: string | null = null;
  if (remote) {
    html = await fetchText(entry);
    if (html === null || !isHyperframesHtml(html)) return null;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-hf-'));
    htmlPath = path.join(dir, 'index.html');
    fs.writeFileSync(htmlPath, html);
  } else {
    try {
      htmlPath = /^file:\/\//i.test(entry) ? fileURLToPath(entry.split(/[?#]/)[0]) : path.resolve(entry);
      html = fs.readFileSync(htmlPath, 'utf8');
    } catch {
      return null;
    }
    if (!isHyperframesHtml(html)) return null;
  }

  const root = path.dirname(htmlPath);
  const inside = (file: string): string => path.posix.resolve('/', file).slice(1); // never outside the project
  const copySounds = async (text: string, from: string): Promise<void> => {
    await Promise.all([...new Set(relativeSounds(text))].map(async (ref) => {
      const clean = ref.split(/[?#]/)[0].replace(/\\/g, '/');
      const beside = inside(path.posix.join(path.posix.dirname(from), clean));
      for (const file of new Set(clean.startsWith('../') ? [beside] : [beside, inside(clean)])) {
        const target = path.join(root, file);
        if (fs.existsSync(target)) return;
        try {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          await download(new URL(file, entry).href, target);
          return;
        } catch { /* not there: ffmpeg tries the address itself and reports it */ }
      }
    }));
  };
  const read = async (file: string): Promise<string | null> => {
    const target = path.join(root, file);
    if (!remote) { try { return fs.readFileSync(target, 'utf8'); } catch { return null; } }
    const text = await fetchText(new URL(file, entry).href);
    if (text !== null) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    return text;
  };
  const texts = [html];
  const styles: string[] = [];
  const clips: Clip[] = clipsIn(html, '', root, remote);
  const seen = new Set<string>();
  const follow = async (text: string, from: string): Promise<void> => {
    const refs = [
      ...text.matchAll(/\bdata-composition-src\s*=\s*(?:"([^"]+)"|'([^']+)')/gi),
      ...[...text.matchAll(/<link\b[^>]*>/gi)].filter((m) => /stylesheet/i.test(m[0]))
        .flatMap((m) => [...m[0].matchAll(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)]),
      ...text.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi)
    ].map((m) => (m[1] ?? m[2]).trim()).filter((r) => r && !/^(?:[a-z][a-z\d+.-]+:|\/|#)/i.test(r));
    for (const ref of refs) {
      const clean = ref.split(/[?#]/)[0].replace(/\\/g, '/');
      // From the project root, or from the file that names it; never outside the project.
      const candidates = [clean, path.posix.join(path.posix.dirname(from), clean)]
        .map(inside);
      for (const file of new Set(candidates)) {
        if (seen.has(file) || seen.size >= MAX_FILES) break;
        const next = await read(file);
        if (next === null) continue;
        seen.add(file);
        texts.push(next);
        clips.push(...clipsIn(next, file, root, remote));
        if (/\.css$/i.test(file)) styles.push(next);
        if (remote && opts.sound) await copySounds(next, file);
        await follow(next, file);
        break;
      }
    }
  };
  if (remote && opts.sound) await copySounds(html, '');
  await follow(html, '');
  // The default font electron/hyperframes.cjs gives a page that is only a fragment.
  const fragment = !/^\s*(?:<!doctype\s+html|<html)/i.test(html);
  if (fragment) texts.push('body { font-family: "Inter" }');
  const warnings: string[] = [];
  const urls = opts.media === false ? [] : remoteMediaUrls(texts, opts.variables);
  if (urls.length > 0) dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-hf-'));
  const media = urls.length > 0 ? await downloadMedia(urls, dir!, warnings) : {};
  const allowFile = !remote && opts.strictFiles ? projectFileFilter(htmlPath) : undefined;
  const usable = allowFile ? clips.filter((c) => allowFile(c.file)) : clips;
  if (usable.length < clips.length) warnings.push(`seek2mp4: warning — --strict-files: ${clips.length - usable.length} video clip${clips.length - usable.length === 1 ? ' is' : 's are'} outside the page's project folder, so seek2mp4 leaves ${clips.length - usable.length === 1 ? 'it' : 'them'} out (docs/pages.md, "Local files").`);
  if (opts.media !== false && opts.ffmpeg) await convertClips(usable, media, () => (dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-hf-'))), opts.ffmpeg, warnings);
  return {
    ...(allowFile ? { allowFile } : {}),
    ...(remote && !loadsOwnRuntime(html) ? { served: fragment ? 'fragment' as const : 'document' as const } : {}),
    htmlPath, html, texts, styles, baseUrl: remote ? entry.split(/[?#]/)[0] : null, media, warnings,
    dispose: () => { if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the system's temp cleanup gets it */ } } }
  };
}
