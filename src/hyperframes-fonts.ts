// The web fonts a HyperFrames composition names but does not load. HyperFrames' compiler supplies
// them ("font-family: Inter" just works there), so a composition written for it usually has no
// @font-face, and a browser would draw another font without a word. This finds the names in the
// project's files, takes the faces from Google Fonts and writes one stylesheet for the page
// (electron/hyperframes.cjs adds it). Files are kept, so only the first render needs the network.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveCacheRoot } from './cache.js';

const requireNode = createRequire(import.meta.url);
/** Lower-case family name -> the Google Fonts family HyperFrames draws it with. */
const ALIASES = requireNode('../electron/hf-font-aliases.json') as Record<string, string>;

/** Weights HyperFrames ships as Latin files of their own, in families of ALIASES (no italics). */
const shippedWeights = (family: string): string[] => (
  /^(?:Archivo Black|League Gothic)$/.test(family) ? ['400']
    : /^(?:Inter|Lato|Montserrat|Nunito|Outfit|Playfair Display|Poppins|Roboto)$/.test(family) ? ['400', '700', '900'] : ['400', '700']
);
const SHIPPED = new Set(Object.values(ALIASES));
const SHIPPED_NAMES = new Set(Object.keys(ALIASES));
const LATIN = /U\+0000-00FF/i;
/** Longest encoded `text=` of a request. */
const TEXT_LIMIT = 1700;
const STANDALONE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\uAC00-\uD7A3]$/u;

/** hyperframes.cjs, like HyperFrames, puts Inter in front of a list that starts with one of these. */
const GENERIC = /^(?:(?:ui-)?(?:sans-serif|serif|monospace)|cursive|fantasy|system-ui|emoji|math|fangsong|-apple-system|blinkmacsystemfont)$/i;
const NOT_A_FONT = /^(?:sans-serif|serif|monospace|cursive|fantasy|system-ui|ui-.*|emoji|math|fangsong|-apple-system|blinkmacsystemfont|inherit|initial|unset|revert|revert-layer|none|normal|auto|apple color emoji|segoe ui emoji|segoe ui symbol|noto color emoji)$/i;
const CSS_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const MISSING_MAX_AGE_MS = 24 * 3600 * 1000;
const FETCH_TIMEOUT_MS = 8000;
// Google serves woff2 with unicode ranges only to a browser it knows.
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const unquote = (s: string): string => s.trim().replace(/^[\\"'`]+|[\\"'`]+$/g, '').trim();

/** The names of a font-family list that starts at text[from]; `rest` is what was read. */
function readFamilies(text: string, from: number): { names: string[]; rest: string } {
  let rest = text.slice(from, from + 400);
  const end = rest.search(/[;}\n<]|["'`]\s*>|!important/);
  if (end >= 0) rest = rest.slice(0, end);
  const names: string[] = [];
  for (const part of rest.replace(/var\(\s*--[\w-]+\s*,?/g, ',').replace(/[()]/g, ',').split(',')) {
    const name = unquote(part);
    if (!name) continue;
    if (!/^[\p{L}-][\p{L}\p{N} +&_.-]*$/u.test(name) || name.length > 60) break; // past the end of the list
    names.push(name);
    if (/["'`]$/.test(part.trim()) && !/^[\\"'`]/.test(part.trim())) break; // the string that held the list ended
  }
  return { names, rest };
}

/** Font families named in HTML, CSS or script text, by lower-case name. */
export function usedFontFamilies(text: string): Map<string, string> {
  const decoded = text.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
  const found = new Map<string, string>();
  const add = (names: string[]): void => {
    if (names[0] && GENERIC.test(names[0]) && !found.has('inter')) found.set('inter', 'Inter');
    for (const n of names) if (!NOT_A_FONT.test(n) && !found.has(n.toLowerCase())) found.set(n.toLowerCase(), n);
  };
  const variables = new Set<string>();
  const list = (from: number): void => {
    const { names, rest } = readFamilies(decoded, from);
    add(names);
    for (const v of rest.matchAll(/var\(\s*(--[\w-]+)/g)) variables.add(v[1]);
  };
  for (const m of decoded.matchAll(/font-?family["']?\s*[:=]\s*/gi)) list(m.index + m[0].length);
  // font: 700 48px/1.1 "Inter", sans-serif   ctx.font = `700 ${size}px Inter`
  for (const m of decoded.matchAll(/\bfont["']?\s*[:=]\s*["'`]?[^;}\n<"'`]*?(?:\d|\})(?:px|r?em|v[wh]|pt|%)(?:\s*\/\s*[\w.%]+)?\s+/gi)) list(m.index + m[0].length);
  for (const m of decoded.matchAll(/\bfont["']?\s*[:=]\s*["'`]?\s*var\(\s*(--[\w-]+)/gi)) variables.add(m[1]);
  // Custom properties: those a font declaration uses, and those named after a font.
  for (const m of decoded.matchAll(/(--[\w-]+)["']?\s*[:,]\s*/g)) {
    if (variables.has(m[1]) || /font|typeface/i.test(m[1])) add(readFamilies(decoded, m.index + m[0].length).names);
  }
  for (const m of decoded.matchAll(/\{[^{}]*"type"\s*:\s*"font"[^{}]*(?:\{[^{}]*\})?[^{}]*\}/g)) {
    for (const d of m[0].matchAll(/"(?:default|name)"\s*:\s*"([^"]+)"/g)) add(readFamilies(d[1], 0).names);
  }
  return found;
}

/**
 * Families the text loads itself: @font-face rules and Google Fonts links. A link to one of the fonts
 * HyperFrames ships does not count: a page that links EB Garamond 400 and writes italic text gets the
 * real italic there, not a slanted regular.
 */
export function loadedFontFamilies(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/@font-face\s*\{[^}]*?font-family\s*:\s*([^;}]+)/gi)) out.add(unquote(m[1]).toLowerCase());
  for (const m of text.matchAll(/fonts\.googleapis\.com\/css2?\?([^"')\s>]+)/gi)) {
    for (const f of m[1].replace(/&amp;/g, '&').matchAll(/(?:^|&)family=([^&]+)/g)) {
      let value = f[1].replace(/\+/g, ' ');
      try { value = decodeURIComponent(value); } catch { /* as written */ }
      for (const entry of value.split('|')) {
        const name = entry.split(':')[0].trim().toLowerCase();
        if (!(name in ALIASES)) out.add(name);
      }
    }
  }
  return out;
}

/** Google Fonts links of the text: lower-case family -> its `family=` value ("Lobster:wght@400"). */
function linkedFamilies(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/fonts\.googleapis\.com\/css2\?([^"')\s>]+)/gi)) {
    for (const f of m[1].replace(/&amp;/g, '&').matchAll(/(?:^|&)family=([^&]+)/g)) {
      const name = decodeURIComponent(f[1].split(':')[0].replace(/\+/g, ' ')).trim().toLowerCase();
      if (!SHIPPED_NAMES.has(name)) out.set(name, f[1]);
    }
  }
  return out;
}

/**
 * The characters of the project as `text=` requests; null when those that shape together (all but
 * CJK) do not fit one. Google answers with one file that has them all, so a Vietnamese word keeps
 * its kerning. Its usual files split Latin from Vietnamese, the browser shapes each part on its own,
 * and lines get wider and break elsewhere than in HyperFrames.
 */
export function textRuns(text: string): string[] | null {
  const characters = [...new Set([...text, ...text.toUpperCase(), ...text.toLowerCase()])].filter((c) => !/\p{C}/u.test(c)).sort();
  const size = (s: string): number => encodeURIComponent(s).length;
  const whole = characters.join('');
  if (size(whole) <= TEXT_LIMIT) return [whole];
  const runs = [characters.filter((c) => !STANDALONE.test(c)).join('')];
  if (size(runs[0]) > TEXT_LIMIT) return null;
  for (const c of characters.filter((x) => STANDALONE.test(x))) {
    if (size(runs[runs.length - 1] + c) > TEXT_LIMIT) runs.push('');
    runs[runs.length - 1] += c;
  }
  return runs;
}

interface Face { block: string; url: string; covers: (codes: number[]) => boolean }
const hex = (code: number): string => `U+${code.toString(16).toUpperCase()}`;

/** The faces, claiming exactly these characters. */
function ranged(faces: Face[], characters: string): Face[] {
  const range = `unicode-range: ${[...characters].map((c) => hex(c.codePointAt(0)!)).join(', ')};`;
  return faces.map((f) => ({ ...f, block: f.block.replace(/\s*unicode-range:[^;}]*;?/i, '').replace(/\s*\}$/, `\n  ${range}\n}`) }));
}

function parseFaces(css: string): Face[] {
  return [...css.matchAll(/@font-face\s*\{[^}]*\}/g)].flatMap(([block]) => {
    const url = /url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/.exec(block)?.[1];
    if (!url) return [];
    const range = /unicode-range:\s*([^;}]+)/i.exec(block)?.[1];
    const spans = range?.split(',').map((r) => {
      const m = /U\+([\da-f]+)(?:-([\da-f]+))?/i.exec(r);
      return m ? [parseInt(m[1], 16), parseInt(m[2] ?? m[1], 16)] : [1, 0];
    });
    return [{ block, url, covers: (codes: number[]) => !spans || codes.some((c) => spans.some(([a, b]) => c >= a && c <= b)) }];
  });
}

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);

function writeAtomic(file: string, data: string | Uint8Array): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data);
  try { fs.renameSync(tmp, file); } catch (err) {
    fs.rmSync(tmp, { force: true });
    if (!fs.existsSync(file)) throw err; // another render wrote it first
  }
}

/** The family's stylesheet, '' when Google Fonts has no such family, null when it cannot be reached. */
async function familyCss(family: string, dir: string | null, characters = '', link = ''): Promise<string | null> {
  const url = `https://fonts.googleapis.com/css2?family=${link || `${encodeURIComponent(family.replace(/\+/g, ' '))}`
    + ':ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,700'}`
    + (characters ? `&text=${encodeURIComponent(characters)}` : '');
  const file = dir && path.join(dir, `${sha(url)}.css`);
  let kept: string | null = null;
  if (file) {
    try {
      kept = fs.readFileSync(file, 'utf8');
      const age = Date.now() - fs.statSync(file).mtimeMs;
      if (age < (kept ? CSS_MAX_AGE_MS : MISSING_MAX_AGE_MS)) return kept;
    } catch { /* not kept yet */ }
  }
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const body = await res.text();
    if (!res.ok && res.status !== 400 && res.status !== 404) return kept;
    const css = res.ok ? body : '';
    if (file) writeAtomic(file, css);
    return css;
  } catch {
    return kept;
  }
}

async function fontFile(url: string, dir: string): Promise<string | null> {
  const file = path.join(dir, `${sha(url)}.woff2`);
  if (fs.existsSync(file)) return fs.statSync(file).size > 0 ? file : null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    // A font without the characters asked for answers 400. An empty file remembers it.
    if (res.status === 400) writeAtomic(file, '');
    if (!res.ok) { await res.body?.cancel(); return null; }
    writeAtomic(file, new Uint8Array(await res.arrayBuffer()));
    return file;
  } catch {
    return null;
  }
}

const rename = (block: string, name: string): string => (
  block.replace(/font-family:\s*[^;]+;/, `font-family: ${JSON.stringify(name)};`).replace(/font-display:\s*[^;]+;/, 'font-display: block;')
);

/** The rule of a face with its file kept in `dir`; null when there is no such file. */
async function pageFace(face: Face, name: string, dir: string, remote?: boolean): Promise<string | null> {
  const file = await fontFile(face.url, dir);
  return file && rename(remote ? face.block : face.block.replace(face.url, `"${pathToFileURL(file).href}"`), name);
}

export interface FontSheet { file: string | null; css: string; unavailable: string[] }

/**
 * A stylesheet with the fonts `texts` (the project's HTML and CSS files) name without loading them.
 * Null when there are none. styles: those of `texts` that are linked stylesheets; HyperFrames supplies
 * no font that only they name, and a film would get other line breaks if this did (the page warns
 * about it). remote: the page is not a local file, so it cannot read local fonts.
 */
export async function hyperframesFontSheet(texts: string[], opts: { styles?: string[]; remote?: boolean } = {}): Promise<FontSheet | null> {
  const text = texts.join('\n');
  const loaded = loadedFontFamilies(text);
  const used = [...usedFontFamilies(texts.filter((t) => !opts.styles?.includes(t)).join('\n')).values()];
  const wanted = used.filter((n) => !loaded.has(n.toLowerCase()));
  // The page loads these itself, split by script. The file with all its characters is added.
  const faced = loadedFontFamilies(text.replace(/fonts\.googleapis\.com/gi, ''));
  const links = linkedFamilies(text);
  const linked = used.filter((n) => links.has(n.toLowerCase()) && !faced.has(n.toLowerCase()));
  if (wanted.length === 0 && linked.length === 0) return null;
  const root = resolveCacheRoot();
  let dir = root && path.join(root, 'hyperframes-fonts');
  if (dir) { try { fs.mkdirSync(dir, { recursive: true }); } catch { dir = null; } }

  // text-transform and scripts can change the case of what is written.
  const codes = [...new Set([...text, ...text.toUpperCase(), ...text.toLowerCase()])].map((c) => c.codePointAt(0)!);
  const runs = textRuns(text);
  const sheets = new Map<string, Promise<string | null>>();
  const unavailable: string[] = [];
  const rules = await Promise.all(wanted.map(async (name) => {
    const family = ALIASES[name.toLowerCase()] ?? name;
    if (!sheets.has(family)) sheets.set(family, familyCss(family, dir));
    const css = await sheets.get(family)!;
    if (css === null) unavailable.push(name);
    if (!css) return '';
    const listed = parseFaces(css);
    const parts = dir && runs ? await Promise.all(runs.map((run) => familyCss(family, dir, run))) : [null];
    const whole = parts.every(Boolean);
    let extra = whole ? parts.flatMap((part, i) => ranged(parseFaces(part!), runs![i])) : [];
    if (whole && SHIPPED.has(family)) {
      // HyperFrames draws the Latin of these weights with files it ships. They come last to win.
      const latin = listed.filter((f) => LATIN.test(f.block) && /font-style:\s*normal/.test(f.block)
        && shippedWeights(family).includes(/font-weight:\s*(\d+)\s*;/.exec(f.block)?.[1] ?? ''));
      extra.push(...latin);
    }
    if (!whole) {
      // An arrow or a check mark can be in the font and in none of the ranges Google lists. Asked for
      // by name it comes as a face of its own.
      const unlisted = codes.filter((c) => c > 0xff && !/\p{C}|\p{Z}|\p{M}|\p{Emoji_Presentation}/u.test(String.fromCodePoint(c))
        && !listed.some((f) => f.covers([c]))).sort((a, b) => a - b).slice(0, 200);
      const characters = String.fromCodePoint(...unlisted);
      if (characters) extra = ranged(parseFaces(await familyCss(family, dir, characters) ?? ''), characters);
    }
    // Later faces win where ranges overlap. The listed ones stay for characters nobody saw in the
    // files (data loaded by a script): Chromium fetches those itself.
    const own = new Set(extra);
    const faces = await Promise.all([...listed, ...extra].map(async (face) => {
      const local = own.has(face) || (!whole && !opts.remote && face.covers(codes));
      const block = dir && local ? await pageFace(face, name, dir, opts.remote) : null;
      if (!block && own.has(face) && !listed.includes(face)) return ''; // the font does not have them
      return block || rename(face.block, name);
    }));
    return faces.join('\n');
  }));
  if (dir && runs) {
    rules.push(...await Promise.all(linked.map(async (name) => {
      const parts = await Promise.all(runs.map((run) => familyCss(name, dir, run, links.get(name.toLowerCase()))));
      const faces = parts.flatMap((part, i) => ranged(parseFaces(part ?? ''), runs[i]));
      return (await Promise.all(faces.map((face) => pageFace(face, name, dir!, opts.remote)))).filter(Boolean).join('\n');
    })));
  }
  const css = rules.filter(Boolean).join('\n');
  if (!css) return unavailable.length > 0 ? { file: null, css, unavailable } : null;
  if (!dir) return { file: null, css, unavailable };
  const file = path.join(dir, `page-${sha(css)}.css`);
  if (!fs.existsSync(file)) writeAtomic(file, css);
  return { file, css, unavailable };
}
