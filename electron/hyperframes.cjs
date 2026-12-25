'use strict';
// Drives a HyperFrames composition without HyperFrames' runtime (window.__hf).
//
// A HyperFrames project is an index.html whose hosts (data-composition-src) name scene files, each
// one a <template> with its own <style>, markup and <script>. Nothing in a browser loads those, so
// this module does what HyperFrames' compiler and runtime do (checked against 0.10.60):
//
// 1. While index.html is still being parsed, before its scripts run, put every scene's markup and
//    CSS into its host (mountPending). Scenes reuse ids and class names, so a scene's CSS is
//    limited to its host and its root loses its id.
// 2. When the seek adapter is installed, run each scene's scripts with a document, window and gsap
//    that only see that scene (runScripts), then collect the timelines they register.
// 3. On each seek, move everything to its own local time: GSAP timelines, CSS animations, Lottie,
//    Anime.js, hf-seek listeners and <video>, and hide what is outside its window.
//
// Whatever would leave a scene empty (a missing file, a script that throws, no timeline) fails the
// render: a black video that reports success is worse than an error.

const fs = require('fs');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');
const { installFilmClock } = require('./hf-clock.cjs');
const { primeEffects, waitForBuild, createEffects } = require('./hf-effects.cjs');
const { createStudioEdits } = require('./hf-studio.cjs');
const { COMP_ATTR, num, isMedia, mediaOffset, playbackRate, sourceTime, clipTime, parentComposition, createTiming } = require('./hf-timing.cjs');
const { isClipOnScreenAt, clampAudioGain } = require('./vendor/hyperframes-core.cjs');

const SRC_ATTR = 'data-composition-src';
const SCOPE_ATTR = 'data-seek2mp4-hf-scope';
const ROOT_ATTR = 'data-seek2mp4-hf-root';
const AUTHORED_ID_ATTR = 'data-hf-authored-id';
const HIDDEN_ATTR = 'data-seek2mp4-hf-hidden';
const STATE_KEY = '__seek2mp4Hyperframes';
const MAX_DEPTH = 20;
const TIMELINE_WAIT_MS = 5000;
const ASSET_WAIT_MS = 10000;
// The scene's root is folded into its host, which carries the timing.
const HOST_OWNED_ATTRS = [COMP_ATTR, SRC_ATTR, 'data-composition-file', 'data-start', 'data-duration', 'data-end', 'data-track-index', 'data-track'];
const EPS = 1e-6;

// HyperFrames' runtime on the page would move everything a second time and hold each <video> on its
// first frame. HyperFrames takes this script out before it renders, and so does dropRuntime().
const RUNTIME_ATTR = 'data-hyperframes-preview-runtime';
const RUNTIME_FILE = /(?:^|[/\\])hyperframes?[.-]runtime[\w.-]*\.m?js$/i;
const isRuntimeScript = (src, marked) => marked || RUNTIME_FILE.test(String(src || '').trim().split(/[?#]/)[0]);
// A page that brings the runtime in another way (an import, a bundle) is driven through it.
const loadsOwnRuntime = (html) => /(?:\bsrc\s*=\s*["']?[^"'>\s]*|\b(?:from|import)\s*\(?\s*["'][^"']*)(?:hyperframes?[.-]runtime|@hyperframes\/(?:core|player))/i.test(
  html.replace(/<script\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi, (tag) => {
    const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    return isRuntimeScript(src && (src[1] || src[2] || src[3]), tag.includes(RUNTIME_ATTR)) ? '' : tag;
  })
);
const isTimeline = (tl) => Boolean(tl) && (typeof tl.totalTime === 'function' || typeof tl.seek === 'function');

function getState(win) {
  if (!win[STATE_KEY]) {
    Object.defineProperty(win, STATE_KEY, {
      value: { mounts: [], media: {}, errors: [], warnings: [], now: 0, runtimeDropped: false, nextScope: 1, bound: new WeakSet(), frames: new WeakSet(), fontsDone: new WeakSet(), cssVariables: new Set(), clock: null, install: null },
      configurable: true
    });
  }
  return win[STATE_KEY];
}

// ---------------------------------------------------------------------------------------------
// Files and asset paths
// ---------------------------------------------------------------------------------------------

const localPath = (url) => {
  try { return new URL(url).protocol === 'file:' ? fileURLToPath(url.split(/[?#]/)[0]) : null; } catch { return null; }
};

// Synchronous on purpose: the parser must not reach the page's own scripts first.
function readText(win, url) {
  const file = localPath(url);
  if (file) {
    try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
  }
  try {
    const xhr = new win.XMLHttpRequest();
    xhr.open('GET', url, false);
    xhr.send();
    return xhr.status >= 200 && xhr.status < 300 ? xhr.responseText : null;
  } catch {
    return null;
  }
}

const isRelativeUrl = (raw) => Boolean(raw) && !/^(?:[a-z][a-z\d+.-]+:|\/|#)/i.test(raw);

// Scene files address assets two ways: "../assets/x.png" from the file itself, and "assets/x.png"
// from the project root unless that file sits next to the scene. "../" never leaves the project.
function resolveAsset(win, scenePath, raw) {
  const value = String(raw || '').trim();
  if (!isRelativeUrl(value)) return raw;
  const cut = value.search(/[?#]/);
  const base = (cut < 0 ? value : value.slice(0, cut)).replace(/\\/g, '/');
  if (!base) return raw;
  const beside = path.posix.resolve('/', path.posix.dirname(scenePath), base).slice(1);
  if (!base.startsWith('../')) {
    if (beside === base) return raw;
    const file = localPath(new URL(beside, win.document.baseURI).href);
    if (!file || !fs.existsSync(file)) return raw;
  }
  return beside + (cut < 0 ? '' : value.slice(cut));
}

const rewriteCssUrls = (css, resolve) => css.replace(
  /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi,
  (all, a, b, c) => {
    const raw = a !== undefined ? a : (b !== undefined ? b : c);
    const next = resolve(raw);
    return next === raw ? all : `url("${next.replace(/"/g, '%22')}")`;
  }
);

const rewriteSrcset = (raw, resolve) => (/^\s*data:/i.test(raw) ? raw : raw.split(',').map((part) => {
  const m = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
  return m ? m[1] + resolve(m[2]) + m[3] : part;
}).join(','));

function rewriteMarkupUrls(root, resolve) {
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const name of ['src', 'href', 'xlink:href', 'poster']) {
      const raw = el.getAttribute(name);
      if (raw) el.setAttribute(name, resolve(raw));
    }
    const srcset = el.getAttribute('srcset');
    if (srcset) el.setAttribute('srcset', rewriteSrcset(srcset, resolve));
    const style = el.getAttribute('style');
    if (style && /url\(/i.test(style)) el.setAttribute('style', rewriteCssUrls(style, resolve));
  }
}

// ---------------------------------------------------------------------------------------------
// CSS and selector scoping
// ---------------------------------------------------------------------------------------------

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function splitSelectorList(list) {
  const out = [];
  let depth = 0;
  let quote = '';
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === '\\') i++;
    else if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) { out.push(list.slice(from, i)); from = i + 1; }
  }
  out.push(list.slice(from));
  return out.map((s) => s.trim()).filter(Boolean);
}

// The scene's root lost its id and its composition id to the host; point selectors at their new names.
function renameRoot(selector, scope) {
  let s = selector;
  const authored = scope.rootId ? `[${AUTHORED_ID_ATTR}="${scope.rootId}"]` : '';
  if (authored) {
    const re = new RegExp(`("(?:\\\\.|[^"])*"|'(?:\\\\.|[^'])*')|#${escapeRe(scope.rootId)}(?![\\w\\\\-])`, 'g');
    s = s.replace(re, (all, quoted) => quoted || authored);
  }
  for (const id of scope.compIds) {
    const attr = `\\[\\s*${COMP_ATTR}\\s*=\\s*(?:"${escapeRe(id)}"|'${escapeRe(id)}'|${escapeRe(id)})\\s*\\]`;
    if (authored) {
      const a = escapeRe(authored);
      s = s.replace(new RegExp(`${attr}(?=${a})|(?<=${a})${attr}`, 'g'), '');
    }
    s = s.replace(new RegExp(attr, 'g'), () => scope.selector);
  }
  return s;
}

function scopeSelector(selector, scope) {
  const box = `${scope.selector} > [${ROOT_ATTR}]`;
  if (selector === '*') return selector;
  if (/^(?:html|body|:root)$/i.test(selector)) return box;
  const s = renameRoot(selector, scope);
  if (s === scope.selector) return box;
  return s.includes(scope.selector) ? s : `${scope.selector} ${s}`;
}

const scopeSelectorList = (list, scope) => splitSelectorList(list).map((s) => scopeSelector(s, scope)).join(', ');

// Nested style rules inherit the scope from their parent; @keyframes and @font-face stay global.
function scopeRules(rules, scope) {
  for (const rule of Array.from(rules)) {
    if (typeof rule.selectorText === 'string') {
      if ('cssRules' in rule) rule.selectorText = scopeSelectorList(rule.selectorText, scope);
    } else if (rule.cssRules && !/keyframes/i.test(rule.constructor.name)) {
      scopeRules(rule.cssRules, scope);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------------------------

function declaredDefaults(el) {
  const out = {};
  try {
    const list = JSON.parse((el && el.getAttribute('data-composition-variables')) || '[]');
    for (const v of Array.isArray(list) ? list : []) {
      if (v && typeof v.id === 'string' && v.default !== undefined) out[v.id] = v.default;
    }
  } catch {}
  return out;
}

function hostValues(el) {
  try {
    const v = JSON.parse(el.getAttribute('data-variable-values') || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function pageVariables(win) {
  const doc = win.document;
  const root = doc.querySelector(`[${COMP_ATTR}]`);
  return { ...declaredDefaults(doc.documentElement), ...declaredDefaults(root), ...(win.__hfVariables || {}) };
}

const isScalar = (v) => ['string', 'number', 'boolean'].includes(typeof v);

function setOwnText(el, text) {
  if (el.childElementCount === 0) { el.textContent = text; return; }
  let done = false;
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType !== 3) continue;
    node.nodeValue = done ? '' : text;
    done = true;
  }
  if (!done) el.insertBefore(el.ownerDocument.createTextNode(text), el.firstChild);
}

function bindVariables(state, elements, carrier, values) {
  for (const [id, value] of Object.entries(values)) {
    const css = isScalar(value) ? String(value) : (value && typeof value.name === 'string' ? value.name : null);
    if (css !== null && carrier) carrier.style.setProperty(`--${id}`, css.replace(/[;{}<>\r\n]/g, ''));
  }
  for (const el of elements) {
    if (state.bound.has(el)) continue;
    const textId = el.getAttribute('data-var-text');
    const srcId = el.getAttribute('data-var-src');
    if (!textId && !srcId) continue;
    state.bound.add(el);
    if (textId && isScalar(values[textId])) setOwnText(el, String(values[textId]));
    if (srcId && /^(?:img|video|audio|source)$/i.test(el.tagName)) {
      const v = values[srcId];
      const url = typeof v === 'string' ? v : (v && typeof v.url === 'string' ? v.url : '');
      if (url && !/^(?:javascript|vbscript|data:(?!image\/|video\/|audio\/))/i.test(url.trim())) el.setAttribute('src', url);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Mounting scene files
// ---------------------------------------------------------------------------------------------

const JS_TYPES = /^(?:|module|importmap|(?:text|application)\/(?:x-)?(?:java|ecma)script)$/i;
const runsAsScript = (s) => JS_TYPES.test((s.getAttribute('type') || '').trim()) && !s.hasAttribute('nomodule');

function describeHost(host) {
  const id = host.getAttribute('id') || host.getAttribute(COMP_ATTR);
  return id ? `#${id}` : `<${host.tagName.toLowerCase()}>`;
}

// While the page is being parsed, an element is complete once something follows it.
function isParsed(el) {
  const doc = el.ownerDocument;
  if (doc.readyState !== 'loading') return true;
  for (let n = el; n && n !== doc; n = n.parentNode) if (n.nextSibling) return true;
  return false;
}

function parentMount(state, host) {
  const el = host.parentElement && host.parentElement.closest(`[${SCOPE_ATTR}]`);
  return el ? state.mounts.find((m) => m.host === el) || null : null;
}

// source: { path, html } for a scene file, or { path, template } for a <template id="X-template">.
function mountScene(win, state, host, source) {
  const doc = win.document;
  const parent = parentMount(state, host);
  const parsed = source.html !== undefined ? new win.DOMParser().parseFromString(source.html, 'text/html') : null;
  const template = source.template || parsed.querySelector('template');
  const content = template ? template.content : parsed.body;
  const heads = !template && parsed ? [parsed.head] : [];
  const pick = (selector) => [...heads, content].flatMap((n) => Array.from(n.querySelectorAll(selector)));

  const hostId = (host.getAttribute(COMP_ATTR) || '').trim();
  const roots = Array.from(content.querySelectorAll(`[${COMP_ATTR}]`));
  const inner = roots.find((r) => r.getAttribute(COMP_ATTR) === hostId) || roots[0] || null;
  const innerId = inner ? (inner.getAttribute(COMP_ATTR) || '').trim() : '';
  const resolve = (raw) => resolveAsset(win, source.path, raw);

  const styles = pick('style');
  const scripts = pick('script').filter(runsAsScript);
  const links = [...(parsed && template ? [parsed.head] : []), ...heads, content]
    .flatMap((n) => Array.from(n.querySelectorAll('link[rel="stylesheet"], link[rel="preconnect"]')));

  const mount = {
    host,
    path: source.path,
    depth: parent ? parent.depth + 1 : 1,
    chain: [...(parent ? parent.chain : []), source.path],
    registry: Object.create(win.__timelines || null),
    values: { ...declaredDefaults(parsed && parsed.documentElement), ...declaredDefaults(inner), ...hostValues(host) },
    scripts: scripts.map((s) => ({
      type: (s.getAttribute('type') || '').trim().toLowerCase(),
      src: s.getAttribute('src') ? new URL(resolve(s.getAttribute('src')), doc.baseURI).href : null,
      crossOrigin: s.getAttribute('crossorigin'),
      code: s.textContent || ''
    })),
    sheets: [],
    scope: null
  };
  const scopeId = String(state.nextScope++);
  mount.scope = {
    selector: `[${SCOPE_ATTR}="${scopeId}"]`,
    rootId: inner ? (inner.getAttribute('id') || '').trim() : '',
    compIds: [...new Set([hostId, innerId].filter(Boolean))]
  };

  for (const el of [...styles, ...scripts, ...links]) el.remove();

  let body;
  if (inner) {
    body = doc.importNode(inner, true);
    for (const name of HOST_OWNED_ATTRS) body.removeAttribute(name);
    if (mount.scope.rootId) {
      body.removeAttribute('id');
      body.setAttribute(AUTHORED_ID_ATTR, mount.scope.rootId);
    }
    const w = num(inner.getAttribute('data-width'));
    const h = num(inner.getAttribute('data-height'));
    body.style.width = w ? `${w}px` : '100%';
    body.style.height = h ? `${h}px` : '100%';
    if (w && !host.hasAttribute('data-width')) host.setAttribute('data-width', String(w));
    if (h && !host.hasAttribute('data-height')) host.setAttribute('data-height', String(h));
  } else {
    body = doc.createElement('div');
    body.style.width = body.style.height = '100%';
    body.appendChild(doc.importNode(content, true));
  }
  body.setAttribute(ROOT_ATTR, '');
  rewriteMarkupUrls(body, resolve);

  const head = doc.head || doc.documentElement;
  for (const link of links) {
    const el = doc.importNode(link, false);
    el.setAttribute('href', resolve(link.getAttribute('href') || ''));
    if (el.rel === 'stylesheet') {
      mount.sheets.push(new Promise((done) => { el.onload = done; el.onerror = () => done(el.href); }));
    }
    head.appendChild(el);
  }
  for (const style of styles) {
    const el = doc.createElement('style');
    if (style.media) el.media = style.media;
    el.textContent = rewriteCssUrls(style.textContent || '', resolve);
    head.appendChild(el);
    if (el.sheet) scopeRules(el.sheet.cssRules, mount.scope);
  }

  host.removeAttribute(SRC_ATTR);
  host.setAttribute('data-composition-file', source.path);
  host.setAttribute(SCOPE_ATTR, scopeId);
  if (!hostId) host.setAttribute(COMP_ATTR, innerId || `scene-${scopeId}`);
  host.replaceChildren(body);
  state.mounts.push(mount);
  bindVariables(state, body.querySelectorAll('[data-var-text], [data-var-src]'), host, mount.values);
}

// A nested host names its file from the project root, or from the scene that contains it.
function loadScene(win, state, host) {
  const src = host.getAttribute(SRC_ATTR).trim();
  const parent = parentMount(state, host);
  const base = win.document.baseURI;
  const candidates = [src];
  if (parent && isRelativeUrl(src)) {
    const beside = path.posix.resolve('/', path.posix.dirname(parent.path), src).slice(1);
    if (src.startsWith('../')) candidates[0] = beside; else candidates.push(beside);
  }
  const chain = parent ? parent.chain : [];
  for (const candidate of candidates) {
    const file = path.posix.normalize(candidate.replace(/\\/g, '/'));
    if (chain.includes(file)) throw new Error(`"${src}" includes itself (${[...chain, file].join(' > ')}).`);
    const html = readText(win, new URL(file, base).href);
    if (html !== null) {
      if (chain.length >= MAX_DEPTH) throw new Error(`"${src}" is nested more than ${MAX_DEPTH} levels deep.`);
      if (!html.trim()) throw new Error(`"${src}" is empty.`);
      return { path: file, html };
    }
  }
  throw new Error(`cannot read "${src}" (data-composition-src of ${describeHost(host)}).`);
}

// A host without a file whose content is <template id="{composition id}-template"> on the page.
function pageTemplateFor(doc, host) {
  if (host.firstElementChild || host.hasAttribute(SCOPE_ATTR)) return null;
  const t = doc.getElementById(`${host.getAttribute(COMP_ATTR)}-template`);
  return t && t.localName === 'template' && isParsed(t) ? t : null;
}

function mountPending(win, state) {
  const doc = win.document;
  for (let progress = true; progress;) {
    progress = false;
    for (const host of doc.querySelectorAll(`[${SRC_ATTR}], [${COMP_ATTR}]`)) {
      if (!host.isConnected || !isParsed(host)) continue;
      let source = null;
      try {
        if (host.getAttribute(SRC_ATTR)) source = loadScene(win, state, host);
        else {
          const template = pageTemplateFor(doc, host);
          if (template) source = { path: 'index.html', template };
        }
        if (!source) continue;
        mountScene(win, state, host, source);
      } catch (e) {
        state.errors.push(e && e.message ? e.message : String(e));
        host.removeAttribute(SRC_ATTR);
      }
      progress = true;
    }
  }
  const bound = Array.from(doc.querySelectorAll('[data-var-text], [data-var-src]'))
    .filter((el) => !state.bound.has(el) && isParsed(el) && !el.closest(`[${SCOPE_ATTR}]`));
  const root = doc.querySelector(`[${COMP_ATTR}]`);
  if (root) bindVariables(state, bound, root, pageVariables(win));
}

// What HyperFrames' compiler and runtime set on every page, below the page's own rules. A file that
// is only a fragment also gets a reset and a black page.
const BASE_CSS = 'html,body,*{text-rendering:geometricPrecision}';
const FRAGMENT_CSS = '*{margin:0;padding:0;box-sizing:border-box}body{background:#000;font-family:"Inter",sans-serif}';
const isFragment = (html) => !/^\s*(?:<!doctype\s+html|<html)/i.test(html);

function addBaseStyle(win, state) {
  const doc = win.document;
  const parent = doc.head || doc.documentElement;
  if (state.baseCss && parent) {
    state.baseStyle = doc.createElement('style');
    state.baseStyle.textContent = state.baseCss;
    state.baseCss = null;
    parent.prepend(state.baseStyle);
  }
}


// Media on the web that src/hyperframes-project.ts copied: a page opened from a file loads the copy.
function useLocalMedia(win, state) {
  if (win.location.protocol !== 'file:') return;
  for (const el of win.document.querySelectorAll('video[src], audio[src], source[src]')) {
    const file = state.media[el.src];
    if (file) el.src = pathToFileURL(file).href;
  }
}

// The faces src/hyperframes-fonts.ts found for the families this project names and does not load.
function addFonts(win, state) {
  const parent = win.document.head || win.document.documentElement;
  if (!state.fontCss || !parent) return;
  const style = win.document.createElement('style');
  if (/@font-face/.test(state.fontCss)) style.textContent = state.fontCss;
  else { try { style.textContent = fs.readFileSync(state.fontCss, 'utf8'); } catch { /* missingFonts() reports it */ } }
  state.fontCss = null;
  state.fontStyle = parent.appendChild(style);
}

// Where two faces cover a character the later one wins, so the sheet goes behind the page's own font
// links and those of its scenes. After <body>, where no :last-child of the page can see it.
function fontsLast(win, state) {
  if (state.fontStyle) win.document.documentElement.appendChild(state.fontStyle);
}

// A font list in a <style> or a style attribute that starts with a generic or system family gets Inter
// in front, monospace and serif too: HyperFrames does this so that every machine draws the same text.
// It leaves the font shorthand and linked stylesheets alone (core/fonts/deterministicFonts.ts).
const GENERIC_FIRST = /^\s*["']?(?:(?:ui-)?(?:sans-serif|serif|monospace)|cursive|fantasy|system-ui|emoji|math|fangsong|-apple-system|blinkmacsystemfont)["']?\s*(?:,|$)/i;

function withInter(value, isDefined) {
  if (GENERIC_FIRST.test(value)) return `Inter, ${value.trim()}`;
  const m = /^\s*var\(\s*(--[\w-]+)\s*,([^()]*)\)(.*)$/is.exec(value);
  return m && GENERIC_FIRST.test(m[2]) && !isDefined(m[1]) ? `var(${m[1]}, Inter, ${m[2].trim()})${m[3]}` : null;
}

function addInter(state, declarations, text) {
  const names = Array.from(declarations).filter((n) => n.startsWith('--') || (n === 'font-family' && /font-family\s*:/i.test(text)));
  for (const n of names) if (n.startsWith('--')) state.cssVariables.add(n);
  for (const n of names) {
    const next = withInter(declarations.getPropertyValue(n), (v) => state.cssVariables.has(v));
    if (next) declarations.setProperty(n, next, declarations.getPropertyPriority(n));
  }
}

function normalizeFonts(win, state, records) {
  const rules = (list) => {
    for (const rule of list) {
      if (rule.style && rule.constructor.name !== 'CSSFontFaceRule') addInter(state, rule.style, rule.cssText);
      if (rule.cssRules) rules(rule.cssRules);
    }
  };
  for (const el of win.document.querySelectorAll('style')) {
    if (state.fontsDone.has(el) || !el.sheet || !isParsed(el)) continue;
    state.fontsDone.add(el);
    if (/font-family|--/i.test(el.textContent)) rules(el.sheet.cssRules);
  }
  for (const { addedNodes } of records) {
    for (const node of addedNodes) {
      if (node.nodeType !== 1) continue;
      for (const el of [node, ...node.querySelectorAll('[style]')]) {
        const text = el.getAttribute('style');
        if (text && !state.fontsDone.has(el) && /font-family|--/i.test(text)) { state.fontsDone.add(el); addInter(state, el.style, text); }
      }
    }
  }
}

// An iframe of the same origin keeps the window it is inserted with when its page loads, so a clock
// put there now is in place before that page's scripts run.
function clockFrames(win, state) {
  if (!state.clock) return;
  for (const frame of win.document.querySelectorAll('iframe')) {
    if (state.frames.has(frame)) continue;
    state.frames.add(frame);
    try { installFilmClock(frame.contentWindow); } catch { /* another origin */ }
  }
}

// Runs before the parser starts the script. The page may still call the player it expects there.
function dropRuntime(win, state) {
  for (const el of win.document.querySelectorAll(`script[src],script[${RUNTIME_ATTR}]`)) {
    if (!isRuntimeScript(el.getAttribute('src'), el.hasAttribute(RUNTIME_ATTR))) continue;
    el.remove();
    state.runtimeDropped = true;
    if (!win.__player) win.__player = createPlayer(win, state);
  }
}

// Each frame is in place before window.seek(t) of the page runs, so its calls have nothing to do.
function createPlayer(win, state) {
  const nothing = () => {};
  return {
    [STATE_KEY]: true,
    play: nothing, pause: nothing, seek: nothing, renderSeek: nothing,
    getTime: () => state.now, isPlaying: () => false,
    getDuration: () => { const root = win.document.querySelector(`[${COMP_ATTR}]`); return (root && num(root.getAttribute('data-duration'))) || 0; }
  };
}

// The seek of a HyperFrames runtime that does run on the page: { seek, ready }, or null.
function runtimeOf(win) {
  const { __player: player, __hf: hf } = win;
  const state = win[STATE_KEY];
  if (hf && typeof hf.seek === 'function' && !(state && state.install)) {
    return { seek: (t) => hf.seek(t), ready: typeof hf.duration !== 'number' || hf.duration > 0 };
  }
  if (!player || player[STATE_KEY] || typeof player.renderSeek !== 'function') return null;
  return { seek: (t) => player.renderSeek(t), ready: win.__renderReady !== false && typeof player.getDuration === 'function' && player.getDuration() > 0 };
}

// The page is not a composition this module drives: it gets the browser's clock and style back.
function releasePage(win) {
  const state = win[STATE_KEY];
  if (state && state.baseStyle) { state.baseStyle.remove(); state.baseStyle = null; }
  if (win.__hf && !win.__hf.seek) for (const name of ['__hf', '__HF_VIRTUAL_TIME__', 'HyperShader']) delete win[name];
  if (!state || !state.clock) return;
  state.clock.uninstall();
  state.clock = null;
}

// Chromium decodes the first picture of every <video>, most often on the GPU: about 40 MB each, and a film
// that is cut out of one recording has dozens. seek2mp4 decodes the clips itself (openMedia). With a poster
// and preload="metadata", Chromium reads the length and the size of the file and stops there. A box can
// take its size from the poster, so it is as large as a <video> without a file, then as large as the
// file. It has to stay: when it goes, Chromium shows a video that has no picture yet and stops
// drawing the page, until the worker resizes the window 2 s later (kickCompositor in worker.cjs).
const emptyPicture = (w, h) => `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'/%3E`;
const NO_PICTURE = emptyPicture(300, 150);
function lightenVideos(win, state) {
  for (const v of win.document.querySelectorAll('video[data-start]')) {
    if (state.seenVideos.has(v)) continue;
    state.seenVideos.add(v);
    if (v.autoplay) continue;
    v.preload = 'metadata';
    if (v.hasAttribute('poster')) continue;
    v.poster = NO_PICTURE;
    v.addEventListener('loadedmetadata', () => {
      if (v.getAttribute('poster') === NO_PICTURE && v.videoWidth) v.poster = emptyPicture(v.videoWidth, v.videoHeight);
    }, { once: true, capture: true });
  }
}

// Called by page-hosts.cjs before any page script. A MutationObserver's callback runs before the
// parser starts the next inline script, so the page's scripts already find the scenes in place.
function nativeTimers(win) {
  const vt = win.__seek2mp4VT && win.__seek2mp4VT.natives;
  const timers = {};
  for (const name of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) timers[name] = (vt && vt[name]) || win[name].bind(win);
  timers.requestAnimationFrame = (vt && vt.raf) || win.requestAnimationFrame.bind(win);
  return timers;
}

function primeHyperframes(win, html, { variables = null, fonts = null, media = null, audioProbe = false, effects = false, fps = null } = {}) {
  if (!win.__timelines) win.__timelines = {};
  if (variables) win.__hfVariables = variables;
  // Components that sample their own motion read the frame rate here.
  if (fps) win.__HF_EXPORT_RENDER_SEEK_CONFIG = { mode: 'strict-boundary', fps, fpsSource: 'render-options', owner: 'runtime' };
  if (html && loadsOwnRuntime(html)) {
    win.__HF_RENDER_CAPTURE_MODE = true; // as HyperFrames' renderer does: no preview players
    getState(win).media = media || {};
    return;
  }
  const state = getState(win);
  if (!win.__hyperframes) {
    win.__hyperframes = {
      getVariables: () => pageVariables(win),
      assetUrl: (p) => new URL(p, win.document.baseURI).href
    };
  }
  const doc = win.document;
  state.media = media || {};
  state.audioProbe = audioProbe;
  const localMedia = Object.keys(state.media).length > 0;
  state.seenVideos = new WeakSet();
  state.timers = nativeTimers(win);
  primeEffects(win, state.timers, effects);
  state.clock = installFilmClock(win);
  state.fontCss = fonts;
  state.baseCss = html ? BASE_CSS + (isFragment(html) ? FRAGMENT_CSS : '') : null;
  addBaseStyle(win, state);
  addFonts(win, state);
  const observer = new win.MutationObserver((records) => {
    dropRuntime(win, state);
    addBaseStyle(win, state);
    addFonts(win, state);
    normalizeFonts(win, state, records);
    mountPending(win, state);
    lightenVideos(win, state);
    if (localMedia) useLocalMedia(win, state);
    clockFrames(win, state);
  });
  observer.observe(doc, { childList: true, subtree: true });
  doc.addEventListener('DOMContentLoaded', () => {
    normalizeFonts(win, state, observer.takeRecords());
    mountPending(win, state);
    normalizeFonts(win, state, observer.takeRecords()); // of the scenes mounted just now
    observer.disconnect();
    fontsLast(win, state);
    lightenVideos(win, state);
    if (localMedia) useLocalMedia(win, state);
    clockFrames(win, state);
  }, { once: true });
}

// ---------------------------------------------------------------------------------------------
// Scene scripts
// ---------------------------------------------------------------------------------------------

function createSceneGlobals(win, mount) {
  const doc = win.document;
  const { host, scope } = mount;
  const bindTo = (target, value) => (typeof value === 'function' && value.prototype === undefined && Object.keys(value).length === 0
    ? value.bind(target) : value);

  const queryAll = (selector) => Array.from(doc.querySelectorAll(
    splitSelectorList(String(selector)).map((s) => renameRoot(s, scope)).join(', ')
  )).filter((el) => host.contains(el));
  const byId = (id) => (scope.rootId && String(id) === scope.rootId
    ? host.querySelector(`:scope > [${ROOT_ATTR}]`)
    : host.querySelector(`#${win.CSS.escape(String(id))}`));

  // Where HyperFrames puts the scripts of its scenes: at the end of the page.
  const currentScript = doc.createElement('script');
  Object.defineProperty(currentScript, 'parentElement', { get: () => doc.body });
  Object.defineProperty(currentScript, 'parentNode', { get: () => doc.body });
  const sceneDocument = new Proxy(doc, {
    get(target, prop) {
      if (prop === 'querySelector') return (s) => queryAll(s)[0] || null;
      if (prop === 'querySelectorAll') return queryAll;
      if (prop === 'getElementById') return byId;
      if (prop === 'currentScript') return currentScript;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set: (target, prop, value) => Reflect.set(target, prop, value, target)
  });

  const targets = (t) => {
    if (typeof t !== 'string' && !Array.isArray(t)) return t;
    const list = (Array.isArray(t) ? t : [t]).flatMap((item) => (typeof item === 'string' ? queryAll(item) : [item]));
    if (list.length === 0) list.toString = () => String(t); // GSAP names a missing target in its warning
    return list;
  };
  const withTargets = (owner, fn) => (first, ...rest) => fn.call(owner, targets(first), ...rest);
  const scopeTimeline = (tl) => {
    for (const name of ['to', 'from', 'fromTo', 'set']) {
      if (typeof tl[name] === 'function') tl[name] = withTargets(tl, tl[name]);
    }
    return tl;
  };
  const TARGET_FIRST = new Set(['to', 'from', 'fromTo', 'set', 'quickTo', 'quickSetter', 'getProperty', 'killTweensOf', 'getTweensOf']);
  let scopedFor = null;
  let scoped = null;
  const sceneGsap = () => {
    const gsap = win.gsap;
    if (!gsap || gsap === scopedFor) return gsap ? scoped : gsap;
    scopedFor = gsap;
    const utils = gsap.utils && new Proxy(gsap.utils, {
      get(target, prop) {
        if (prop === 'toArray') return withTargets(target, target.toArray);
        if (prop === 'selector') {
          return (base) => {
            const el = typeof base === 'string' ? queryAll(base)[0] : (base || host);
            return (s) => queryAll(s).filter((n) => !el || el.contains(n));
          };
        }
        return Reflect.get(target, prop, target);
      }
    });
    scoped = new Proxy(gsap, {
      get(target, prop) {
        if (prop === 'timeline') return (...args) => scopeTimeline(target.timeline(...args));
        if (prop === 'utils') return utils;
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return TARGET_FIRST.has(prop) ? withTargets(target, value) : bindTo(target, value);
      }
    });
    return scoped;
  };

  const base = win.__hyperframes || {};
  const sceneHyperframes = {
    ...base,
    getVariables: () => ({ ...mount.values }),
    assetUrl: (p) => new URL(resolveAsset(win, mount.path, p), doc.baseURI).href
  };

  const sceneWindow = new Proxy(win, {
    get(target, prop, self) {
      if (prop === 'window' || prop === 'self' || prop === 'globalThis') return self;
      if (prop === 'document') return sceneDocument;
      if (prop === 'gsap') return sceneGsap();
      if (prop === '__timelines') return mount.registry;
      if (prop === '__hyperframes') return sceneHyperframes;
      return bindTo(target, Reflect.get(target, prop, target));
    },
    set(target, prop, value) {
      if (prop === '__timelines') {
        if (value && value !== mount.registry) Object.assign(mount.registry, value);
        return true;
      }
      return Reflect.set(target, prop, value, target);
    }
  });
  return { sceneDocument, sceneWindow, sceneGsap, sceneHyperframes };
}

function loadScriptElement(win, { type, src, crossOrigin, code }) {
  return new Promise((resolve, reject) => {
    const el = win.document.createElement('script');
    if (type) el.type = type;
    if (crossOrigin !== null) el.crossOrigin = crossOrigin;
    el.async = false;
    if (type === 'importmap') {
      el.textContent = code;
      win.document.head.appendChild(el);
      resolve();
      return;
    }
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(src ? `could not load the script ${src}` : 'its module script failed to load'));
    if (src) el.src = src; else el.textContent = code;
    win.document.head.appendChild(el);
  });
}

const sleep = (win, ms) => new Promise((r) => { win.setTimeout(r, ms); });

// A page's Content-Security-Policy may forbid building a function from text and still allow the
// inline script the scene would be in HyperFrames' own page.
function compileScript(win, names, code) {
  try { return new win.Function(...names, code); } catch (e) {
    if (e.name !== 'EvalError') throw e;
  }
  const el = win.document.createElement('script');
  const failures = [];
  const onError = (ev) => { failures.push(ev.message); ev.preventDefault(); };
  win.addEventListener('error', onError);
  el.textContent = `window.__seek2mp4Compiled=function(${names.join(',')}){${code}\n}`;
  win.document.head.appendChild(el);
  win.removeEventListener('error', onError);
  el.remove();
  const run = win.__seek2mp4Compiled;
  delete win.__seek2mp4Compiled;
  if (typeof run !== 'function') throw new Error(failures[0] || "the page's Content-Security-Policy blocks inline scripts");
  return run;
}

async function runScripts(win, state) {
  const loaded = new Set(Array.from(win.document.scripts, (s) => s.src).filter(Boolean));
  for (const mount of state.mounts) {
    const globals = createSceneGlobals(win, mount);
    let failure = null;
    for (const script of mount.scripts) {
      try {
        if (script.src) {
          if (loaded.has(script.src)) continue;
          loaded.add(script.src);
          await loadScriptElement(win, script);
        } else if (script.type === 'module' || script.type === 'importmap') {
          await loadScriptElement(win, script);
        } else {
          // The inner block lets a scene declare its own `const gsap` or `const document`.
          const run = compileScript(win, ['document', 'gsap', 'window', '__hyperframes', '__timelines'],
            `{\n${script.code}\n}\n//# sourceURL=${mount.path.replace(/\s/g, '%20')}`);
          run.call(win, globals.sceneDocument, globals.sceneGsap(), globals.sceneWindow, globals.sceneHyperframes, mount.registry);
        }
      } catch (e) {
        failure = failure || (e && e.message ? e.message : String(e));
      }
    }
    if (!failure) continue;
    if (Object.keys(mount.registry).length === 0) {
      const noGsap = !win.gsap && mount.scripts.some((s) => /\bgsap\b/.test(s.code));
      throw new Error(`HyperFrames scene ${mount.path} did not start: ${failure}.`
        + (noGsap ? ' GSAP is not on the page: check that its <script src> can be loaded (offline, or a blocked CDN).' : ''));
    }
    state.warnings.push(`HyperFrames scene ${mount.path}: a script failed after registering its timeline (${failure}).`);
  }
  // A scene may build its timeline later, for example after document.fonts.ready.
  const missing = () => state.mounts.filter((m) => !Object.values(m.registry).some(isTimeline)
    && !m.host.hasAttribute('data-no-timeline')
    && m.scripts.some((s) => !s.src && s.type !== 'module' && /__timelines/.test(s.code)));
  const root = win.document.querySelector(`[${COMP_ATTR}]`);
  const rootLate = () => Boolean(root) && !root.hasAttribute('data-no-timeline') && !Object.values(win.__timelines || {}).some(isTimeline)
    && Array.from(win.document.scripts).some((s) => !s.src && /__timelines\s*(?:\[|\.\s*[\w$]+\s*=[^=])/.test(s.textContent));
  // Not Date: it stands still until the film runs.
  for (let waited = 0; waited < TIMELINE_WAIT_MS && (missing().length > 0 || rootLate()); waited += 10) await sleep(win, 10);
  if (rootLate()) state.warnings.push(`HyperFrames: the page's script registered no timeline in window.__timelines within ${TIMELINE_WAIT_MS / 1000} s; only what moves without one is animated.`);
  const late = missing();
  if (late.length > 0) {
    throw new Error(`HyperFrames scene ${late.map((m) => m.path).join(', ')} registered no timeline in window.__timelines within ${TIMELINE_WAIT_MS / 1000} s.`);
  }
}

// ---------------------------------------------------------------------------------------------
// Layout defaults and seeking
// ---------------------------------------------------------------------------------------------

// HyperFrames lays the root's timed children over each other, each as large as the stage unless
// the page's CSS gives it a size.
function applyStageLayout(win, root) {
  const { documentElement, body } = win.document;
  for (const el of [documentElement, body]) Object.assign(el.style, { margin: '0', padding: '0', overflow: 'hidden' });
  if (!root.style.position) root.style.position = 'relative';
  root.style.overflow = 'hidden';
  for (const side of ['width', 'height']) {
    const px = num(root.getAttribute(`data-${side}`));
    // The page as large as the root, or the page's overflow: hidden would cut it.
    if (px) for (const el of [documentElement, body, root]) el.style[side] = `${px}px`;
    // Without a size a root whose children are all positioned is 0 px high, and overflow: hidden
    // would cut everything: it gets the size of the video.
    else if (win.getComputedStyle(root)[side] === '0px') root.style[side] = side === 'width' ? '100vw' : '100vh';
  }
  for (const el of root.children) {
    if (!el.hasAttribute('data-start') || /^(?:audio|script|style|link|meta)$/i.test(el.tagName)) continue;
    const cs = win.getComputedStyle(el);
    // Read before the element leaves the flow: a block that fills its parent has no size of its own.
    const own = { width: cs.width, height: cs.height };
    if (cs.position !== 'absolute' && cs.position !== 'fixed') el.style.position = 'absolute';
    const replaced = /^(?:img|video)$/i.test(el.tagName);
    for (const side of ['width', 'height']) {
      if (el.style[side]) continue;
      const px = num(el.getAttribute(`data-${side}`));
      const none = own[side] === '0px' || own[side] === 'auto';
      if (px && none) el.style[side] = `${px}px`;
      else if (!px && !replaced && own[side] === '0px') el.style[side] = '100%';
    }
  }
}

function collectTimelines(win, state, timing) {
  const found = new Map(); // timeline -> film time of its zero
  const pageRoot = win.document.querySelector(`[${COMP_ATTR}]`);
  const add = (tl, comp) => { if (isTimeline(tl) && !found.has(tl)) found.set(tl, timing.origin(comp)); };
  const page = win.__timelines || {};
  for (const key of Object.keys(page)) {
    const comp = Array.from(win.document.querySelectorAll(`[${COMP_ATTR}]`)).find((el) => el.getAttribute(COMP_ATTR) === key);
    add(page[key], comp || pageRoot);
  }
  for (const m of state.mounts) for (const key of Object.keys(m.registry)) add(m.registry[key], m.host);
  // A timeline added to another registered one is moved by it.
  const global = win.gsap && win.gsap.globalTimeline;
  for (const tl of [...found.keys()]) {
    for (let p = tl.parent; p && p !== global; p = p.parent) if (found.has(p)) { found.delete(tl); break; }
  }
  return found;
}

// GSAP does not run a set() at 0 while the timeline stands where it was created: step off it once.
function startTimeline(tl) {
  try {
    tl.pause();
    if (typeof tl.progress !== 'function') return;
    if (typeof tl.duration === 'function' && !(tl.duration() > 0)) {
      tl.progress(1, true);
      tl.progress(0, false);
    } else tl.progress(0.0001, true);
    tl.pause();
  } catch {}
}

function createAnimationSeeker(win, timing) {
  const doc = win.document;
  const seen = new Map(); // animation -> film time (s) of its zero
  const isA = (a, name) => typeof win[name] === 'function' && a instanceof win[name];
  return (t) => {
    for (const a of doc.getAnimations()) {
      if (seen.has(a) || a.timeline !== doc.timeline) continue;
      const target = a.effect && a.effect.target;
      if (!target) continue;
      // A transition starts when a seek changes a style: there is no film time to give it.
      if (isA(a, 'CSSTransition')) { a.finish(); continue; }
      const clip = isA(a, 'CSSAnimation') ? target.closest(`[data-start], [${COMP_ATTR}]`) : null;
      a.pause();
      seen.set(a, clip ? timing.start(clip) : 0);
    }
    for (const [a, zero] of seen) {
      // CSS cancelled it (and may have started a new one): setting currentTime would revive it.
      if (a.playState === 'idle') { seen.delete(a); continue; }
      a.currentTime = Math.max(0, t - zero) * 1000;
    }
  };
}

function seekLibraries(win, t) {
  const lottie = win.lottie || win.bodymovin;
  const animations = new Set(win.__hfLottie || []);
  if (lottie && typeof lottie.getRegisteredAnimations === 'function') for (const a of lottie.getRegisteredAnimations()) animations.add(a);
  for (const a of animations) {
    if (typeof a.goToAndStop === 'function') a.goToAndStop(t * 1000, false);
    else if (typeof a.setFrame === 'function' && a.duration > 0) {
      a.pause();
      a.setFrame(Math.min(a.totalFrames - 1, (t / a.duration) * a.totalFrames));
    }
  }
  for (const a of win.__hfAnime || []) if (typeof a.seek === 'function') a.seek(t * 1000);
  win.__hfThreeTime = t;
  win.__hfTypegpuTime = t;
  const pending = [];
  win.dispatchEvent(new win.CustomEvent('hf-seek', { detail: { time: t, waitUntil: (p) => pending.push(p) } }));
  return pending;
}

// Scenes may start loading images and Lottie files only now, after the worker's network wait.
async function waitForAssets(win, state) {
  const settled = (el, done, events) => done() || new Promise((r) => { for (const e of events) el.addEventListener(e, r, { once: true }); });
  const lottie = win.lottie || win.bodymovin;
  const players = [...(win.__hfLottie || []), ...(lottie && lottie.getRegisteredAnimations ? lottie.getRegisteredAnimations() : [])];
  const untimedAudio = Array.from(win.document.querySelectorAll('audio[data-start]:not([data-duration]):not([data-end])'));
  const waits = [
    ...Array.from(win.document.images).filter((i) => i.loading !== 'lazy').map((i) => settled(i, () => i.complete, ['load', 'error'])),
    ...players.filter((p) => typeof p.addEventListener === 'function')
      .map((p) => settled(p, () => p.isLoaded !== false, ['DOMLoaded', 'load', 'data_failed', 'loadError'])),
    // Another clip may start where this one ends, so its length is needed.
    // A box may take its height from the clip in it.
    ...Array.from(win.document.querySelectorAll('video')).filter((v) => v.getAttribute('poster') === NO_PICTURE && (v.networkState === 1 || v.networkState === 2))
      .map((v) => settled(v, () => v.readyState >= 1 || v.error, ['loadedmetadata', 'error'])),
    ...untimedAudio.map((a) => { a.preload = 'metadata'; return settled(a, () => a.readyState >= 1 || a.error, ['loadedmetadata', 'error']); })
  ];
  let timer = null;
  const late = await Promise.race([
    Promise.all(waits).then(() => false),
    new Promise((r) => { timer = win.setTimeout(() => r(true), ASSET_WAIT_MS); })
  ]);
  win.clearTimeout(timer);
  if (late) state.warnings.push(`HyperFrames: an image, Lottie file, video or audio clip was still loading after ${ASSET_WAIT_MS / 1000} s.`);
}

// A face loads when text first uses it, which may be in the middle of the film (a display: none scene).
async function loadFonts(win, root) {
  const doc = win.document;
  if (doc.fonts.size === 0) return;
  const uses = new Map();
  for (const el of root.querySelectorAll('*')) {
    if (/^(?:script|style|template)$/i.test(el.tagName)) continue;
    let text = '';
    for (const n of el.childNodes) if (n.nodeType === 3) text += n.nodeValue;
    for (const pseudo of ['', '::before', '::after']) {
      const cs = pseudo || text.trim() ? win.getComputedStyle(el, pseudo || null) : null;
      if (!cs) continue;
      const own = pseudo ? (/["'](.+)["']/.exec(cs.content) || [])[1] : text;
      if (!own) continue;
      const font = `${cs.fontStyle} ${cs.fontWeight} 16px ${cs.fontFamily}`;
      if (!uses.has(font)) uses.set(font, new Set());
      const drawn = uses.get(font);
      for (const c of own + (cs.textTransform === 'none' ? '' : own.toUpperCase() + own.toLowerCase())) drawn.add(c);
    }
  }
  await Promise.all(Array.from(uses, ([font, drawn]) => doc.fonts.load(font, [...drawn].join('')).catch(() => {})));
}

// HyperFrames' compiler downloads the web fonts a composition names; a browser silently draws the
// text in another font. SYSTEM_FONTS are stacks written to fall back.
const SYSTEM_FONTS = /^(?:-|system-ui$|ui-|blinkmac|sf |segoe|helvetica|arial$|(?:sans-)?serif$|monospace$|cursive$|fantasy$|math$|emoji$|inherit$)/i;

function missingFonts(win, root) {
  const doc = win.document;
  const declared = new Set(Array.from(doc.fonts, (f) => f.family.replace(/^["']|["']$/g, '').toLowerCase()));
  const names = new Map();
  for (const el of root.querySelectorAll('*')) {
    if (!Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.nodeValue.trim())) continue;
    if (/^(?:script|style)$/i.test(el.tagName)) continue;
    const m = /^\s*(?:"([^"]+)"|'([^']+)'|([^,]+))/.exec(win.getComputedStyle(el).fontFamily);
    const name = m && (m[1] || m[2] || m[3]).trim();
    if (name && !SYSTEM_FONTS.test(name) && !declared.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  if (names.size === 0) return [];
  // A font that is not there leaves the width of the fallback, whichever fallback it is.
  const probe = doc.createElement('span');
  probe.textContent = 'mmmmmmmmmmlli0Oa';
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;font-size:72px';
  doc.body.appendChild(probe);
  const width = (family) => { probe.style.fontFamily = family; return probe.getBoundingClientRect().width; };
  const plain = ['serif', 'monospace'].map((f) => [f, width(f)]);
  const missing = [...names.values()].filter((n) => plain.every(([f, w]) => width(`"${n}", ${f}`) === w));
  probe.remove();
  return missing;
}

const sourceSeconds = (el, driver) => {
  const d = driver && driver.durationSec > 0 ? driver.durationSec : el.duration;
  return Number.isFinite(d) && d > 0 ? d : null;
};

// Whether anything can be seen on the page as it stands. A canvas, a frame or a video counts: what
// they show is not in the DOM.
function drawsSomething(win, root) {
  const clear = /^(?:transparent|rgba\(.*,\s*0\))$/;
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (/^(?:script|style|template|audio|source)$/i.test(el.tagName)) continue;
    const cs = win.getComputedStyle(el);
    const picture = /^(?:img|canvas|video|iframe|svg|object|embed|input)$/i.test(el.tagName);
    const text = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.nodeValue.trim());
    const box = cs.backgroundImage !== 'none' || (el !== root && !clear.test(cs.backgroundColor));
    if (!picture && !text && !box) continue;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < win.innerWidth && r.top < win.innerHeight) return true;
  }
  return false;
}

// Shows and hides the timed elements the way HyperFrames does: visibility, so that the layout stays,
// but display: none for a clip that shares the flow with others, which may take its place.
function createVisibility(win) {
  const displays = new Map();
  const hide = (el) => {
    if (!displays.has(el)) displays.set(el, [el.style.getPropertyValue('display'), el.style.getPropertyPriority('display')]);
    el.style.display = 'none';
  };
  const inFlowLeaf = new Map();
  const leavesFlow = (el) => {
    if (!inFlowLeaf.has(el)) {
      inFlowLeaf.set(el, /^(?:static|relative|sticky)$/.test(win.getComputedStyle(el).position) && !el.querySelector('[data-start]'));
    }
    return inFlowLeaf.get(el);
  };
  return (el, shown) => {
    el.toggleAttribute(HIDDEN_ATTR, !shown);
    if (!shown) {
      if (leavesFlow(el)) hide(el);
      return;
    }
    const before = displays.get(el);
    if (before) {
      displays.delete(el);
      if (before[0]) el.style.setProperty('display', ...before); else el.style.removeProperty('display');
    }
    // A stylesheet may hide every clip until it is due. A script's own visibility stays.
    if (!el.style.visibility && win.getComputedStyle(el).visibility === 'hidden'
      && el.parentElement && win.getComputedStyle(el.parentElement).visibility === 'visible') el.style.visibility = 'visible';
  };
}

// For electron/hf-audio.cjs: the volume a script gives each <audio> and <video> over the film.
// It replaces the element's volume before the first seek, because a browser refuses values above 1.
const lengthOnly = async (video) => {
  if (video.currentSrc || video.src || video.querySelector('source')) {
    for (let waited = 0; !(video.duration > 0) && !video.error && waited < ASSET_WAIT_MS; waited += 20) await sleep(video.ownerDocument.defaultView, 20);
  }
  return { seekTo() {}, durationSec: video.duration };
};
function createVolumeProbe(win, seekTimelines) {
  const tracks = Array.from(win.document.querySelectorAll('audio, video')).map((el, index) => {
    const authored = num(el.getAttribute('data-volume'));
    const track = { index, id: el.id || '', value: clampAudioGain(authored === null ? 1 : authored), points: [] };
    Object.defineProperty(el, 'volume', {
      configurable: true, get: () => track.value, set: (v) => { if (Number.isFinite(Number(v))) track.value = clampAudioGain(Number(v)); }
    });
    return { ...track, live: track, authored: track.value };
  });
  return (seconds, fps) => {
    const steps = Math.ceil(seconds * fps);
    const seen = tracks.map(() => null);
    for (let i = 0; i <= steps; i++) {
      const time = Math.min(seconds, i / fps);
      seekTimelines(time);
      tracks.forEach((track, k) => {
        const sample = { time, volume: track.live.value };
        const last = track.points[track.points.length - 1];
        if (!last || Math.abs(last.volume - sample.volume) > 1e-4) {
          // Constant until just before this change.
          if (last && seen[k] && seen[k].time > last.time) track.points.push(seen[k]);
          track.points.push(sample);
        }
        seen[k] = sample;
      });
    }
    return tracks.map(({ index, id, authored, points }) => ({
      index, id, points: points.some((p) => Math.abs(p.volume - authored) > 1e-4) ? points : null
    }));
  };
}

// ---------------------------------------------------------------------------------------------
// <video> and animated images
// ---------------------------------------------------------------------------------------------

// Element -> what draws it: every <video>, and every <img> that moves (a GIF would run on the clock
// of the browser). opts: createVideoDriver, createImageDriver, allowStatic; see installComposition.
async function openMedia(win, state, opts) {
  const drivers = new Map();
  const failed = [];
  for (const v of win.document.querySelectorAll('video')) {
    const blank = v.getAttribute('src') === ''; // left empty on purpose
    if (blank) v.removeAttribute('src'); // or it loads the page itself as a video
    const driver = await (state.audioProbe ? lengthOnly(v) : opts.createVideoDriver(v, state.media));
    if (driver.failed && !blank) (driver.kind === 'none' ? state.warnings : failed).push(`HyperFrames: ${describeHost(v)} shows nothing: ${driver.failed}.`);
    drivers.set(v, driver);
  }
  // As in HyperFrames: a film without one of its clips is not the film that was asked for.
  if (failed.length > 0 && !opts.allowStatic) throw new Error(failed.join(' '));
  state.warnings.push(...failed);
  if (state.audioProbe) return drivers;
  for (const img of win.document.querySelectorAll('img')) {
    try {
      const driver = await opts.createImageDriver(img);
      if (driver) drivers.set(img, driver);
    } catch (e) {
      state.warnings.push(`HyperFrames: ${describeHost(img)} is an animated image that could not be decoded (${e.message}), so it does not follow the film.`);
    }
  }
  return drivers;
}

function createPageTiming(win, state, drivers, registered) {
  return createTiming({
    elements: Array.from(win.document.querySelectorAll(`[id], [data-start], [${COMP_ATTR}]`)),
    naturalDuration: (el) => {
      if (isMedia(el)) {
        const d = sourceSeconds(el, drivers.get(el));
        return d === null || el.hasAttribute('loop') ? null : clipTime(playbackRate(el), Math.max(0, d - mediaOffset(el)));
      }
      if (!el.hasAttribute(COMP_ATTR)) return null;
      const mount = state.mounts.find((m) => m.host === el);
      const tl = mount ? Object.values(mount.registry).find(isTimeline) : registered[el.getAttribute(COMP_ATTR)];
      return tl && typeof tl.duration === 'function' ? num(tl.duration()) : null;
    }
  });
}

// When el is on screen. A plain <video> always is.
function windowOf(el, timing) {
  const start = timing.start(el);
  const d = el.hasAttribute('data-start') ? timing.duration(el) : null;
  return { el, start, end: d === null ? Infinity : start + d, shown: null };
}

// Returns seek(t), which answers with the promises of the pictures that are not there yet.
function createMediaSeeker(drivers, timing, inWindow, setShown, onShown) {
  const media = Array.from(drivers, ([el, driver]) => {
    const w = windowOf(el, timing);
    const length = sourceSeconds(el, driver);
    if (isMedia(el)) return { ...w, driver, offset: mediaOffset(el), rate: playbackRate(el), length, plays: el.hasAttribute('loop') ? Infinity : 1 };
    // HyperFrames makes a clip of an animated GIF: one without a length stays to the end.
    const open = !el.hasAttribute('data-duration') && !el.hasAttribute('data-end');
    return { ...w, end: open ? Infinity : w.end, driver, offset: 0, rate: 1, length, plays: driver.plays };
  });
  const seek = (t) => {
    const pending = [];
    for (const m of media) {
      const shown = inWindow(m, t);
      if (shown !== m.shown) {
        m.shown = shown;
        if (m.el.hasAttribute('data-start')) setShown(m.el, shown);
        onShown(m.el, shown);
        if (m.driver.setShown) m.driver.setShown(shown);
      }
      if (!shown) continue;
      let at = m.offset + sourceTime(m.rate, Math.max(0, t - m.start));
      const loop = m.length - m.offset;
      if (loop > 0 && at >= m.length && at - m.offset < loop * m.plays) at = m.offset + ((at - m.offset) % loop);
      const p = m.driver.seekTo(at);
      if (p && typeof p.then === 'function') pending.push(p);
    }
    return pending;
  };
  // Again after something moved the elements.
  seek.place = () => { for (const m of media) if (m.shown && m.driver.place) m.driver.place(); };
  return seek;
}

// A page that moves itself (window.__hf.seek, or HyperFrames' runtime): its renderer still has to
// put the frames of its clips in place, in the windows their attributes give. Returns seek(t).
async function installPageSeek(win, opts) {
  const doc = win.document;
  const state = getState(win);
  const drivers = await openMedia(win, state, opts);
  const missed = () => (typeof win.__hfWaitForSeekCompletion === 'function' ? win.__hfWaitForSeekCompletion() : undefined);
  if (drivers.size === 0) return { seek: (t) => { const r = opts.seek(t); const wait = missed(); return wait && wait.then ? wait : r; }, warnings: state.warnings };
  const root = doc.querySelector(`[${COMP_ATTR}]`);
  addHiddenStyle(doc);
  const timing = createPageTiming(win, state, drivers, { ...(win.__timelines || {}) });
  const filmEnd = (root && num(root.getAttribute('data-duration'))) || 0;
  const seekMedia = createMediaSeeker(drivers, timing, (w, t) => isClipOnScreenAt(t, w.start, w.end, opts.fps, filmEnd), createVisibility(win), () => {});
  return {
    warnings: state.warnings,
    // The frames first, for code that draws a <video> on a canvas. Then the page may move or fade
    // the clip, and its picture has to follow.
    seek: async (raw) => {
      const t = Math.max(0, Number(raw) || 0);
      await Promise.all(seekMedia(t));
      await opts.seek(t);
      await missed();
      seekMedia.place();
    }
  };
}

function addHiddenStyle(doc) {
  const style = doc.createElement('style');
  // Doubled for weight, and with the contents: GSAP's autoAlpha sets visibility on children.
  style.textContent = `[${HIDDEN_ATTR}][${HIDDEN_ATTR}],[${HIDDEN_ATTR}][${HIDDEN_ATTR}] *{visibility:hidden!important}`
    + '[data-hidden][data-hidden],hf-audio-group[data-hidden]{display:none!important}hf-audio-group{display:contents!important}';
  doc.head.appendChild(style);
}

async function buildSeek(win, state, opts) {
  const doc = win.document;
  const { fps } = opts;
  const root = doc.querySelector(`[${COMP_ATTR}]`);

  addHiddenStyle(doc);
  const drivers = await openMedia(win, state, opts);
  const registered = { ...(win.__timelines || {}) };
  const timing = createPageTiming(win, state, drivers, registered);

  // A clip that runs to the end of the film stays on its last frame when more is rendered.
  const filmEnd = root ? num(root.getAttribute('data-duration')) : null;
  const inWindow = (w, t) => isClipOnScreenAt(t, w.start, w.end, fps, filmEnd || 0);
  const timed = Array.from(doc.querySelectorAll('[data-start]'));
  for (const el of timed) {
    const ref = timing.missingReference(el);
    if (ref) state.warnings.push(`HyperFrames: data-start="${el.getAttribute('data-start')}" of ${describeHost(el)} names no clip "${ref}"; it starts at the beginning of its composition.`);
  }
  const clips = timed.filter((el) => el !== root && !drivers.has(el) && !isMedia(el)).map((el) => windowOf(el, timing));
  // Times written as if a timed parent that is not a composition had a clock of its own.
  const byElement = new Map(clips.map((c) => [c.el, c]));
  const misread = clips.filter((c) => {
    const parent = byElement.get(c.el.parentElement && c.el.parentElement.closest('[data-start]'));
    return parent && !parent.el.hasAttribute(COMP_ATTR) && !(filmEnd && parent.start >= filmEnd) && c.start < parent.start - EPS && c.end < parent.end - EPS;
  });
  if (misread.length > 0) {
    const { el } = misread[0];
    state.warnings.push(`HyperFrames: ${misread.length} clip${misread.length === 1 ? '' : 's'} (first: ${describeHost(el)}, data-start="${el.getAttribute('data-start')}") start before the timed element around them and end before it does. `
      + 'data-start counts from the start of the composition, not of the parent clip: add the parent\'s start to it, or give the parent a data-composition-id.');
  }
  const lastLocal = new Map();
  // silent: a pose read of HyperFrames' motion blur, which fires no callbacks.
  const seekTimelines = (t, silent = false) => {
    for (const [tl, zero] of collectTimelines(win, state, timing)) {
      if (!lastLocal.has(tl)) startTimeline(tl);
      let local = Math.max(0, t - zero);
      if (typeof tl.totalDuration === 'function') local = Math.min(local, tl.totalDuration());
      if (lastLocal.get(tl) === local) continue; // a scene that is over, or not on yet
      lastLocal.set(tl, local);
      if (typeof tl.totalTime === 'function') tl.totalTime(local, silent); else tl.seek(local, silent);
    }
  };
  if (state.audioProbe) state.probeVolumes = createVolumeProbe(win, seekTimelines);
  const setShown = createVisibility(win);
  const seekAnimations = createAnimationSeeker(win, timing);
  const effects = root && !state.audioProbe && await createEffects(win, state.timers, state.warnings, {
    root, fps, duration: filmEnd,
    rootTimeline: () => registered[root.getAttribute(COMP_ATTR)] || (win.__timelines || {})[root.getAttribute(COMP_ATTR)] || null,
    timelines: () => [...collectTimelines(win, state, timing).keys()],
    seek: (t, silent) => {
      seekTimelines(t, silent);
      seekAnimations(t);
      if (!silent) seekLibraries(win, t);
    }
  });

  const reapplyStudioEdits = createStudioEdits(win);
  const seekMedia = createMediaSeeker(drivers, timing, inWindow, setShown, (el, shown) => { if (effects) effects.shown(el, shown); });

  return (raw) => {
    const t = Math.max(0, Number(raw) || 0);
    state.now = t;
    seekTimelines(t);
    for (const c of clips) {
      const shown = inWindow(c, t);
      if (shown === c.shown) continue;
      c.shown = shown;
      setShown(c.el, shown);
      if (effects) effects.shown(c.el, shown);
    }
    seekAnimations(t);
    if (reapplyStudioEdits) reapplyStudioEdits(t);
    const frames = seekMedia(t);
    // Page code may draw a <video> on a canvas, so it runs once the video shows its frame.
    const runPage = () => {
      const pending = seekLibraries(win, t);
      if (state.clock) state.clock.seek(t * 1000);
      if (!effects) return pending.length > 0 ? Promise.all(pending) : undefined;
      return pending.length > 0 ? Promise.all(pending).then(() => effects.draw(t)) : effects.draw(t);
    };
    return frames.length > 0 ? Promise.all(frames).then(runPage) : runPage();
  };
}

// The page has scene files, mounted or not: only this module can load them.
const hasScenes = (win) => {
  const state = win[STATE_KEY];
  return Boolean(state && (state.mounts.length > 0 || state.errors.length > 0 || state.install))
    || Boolean(win.document.querySelector(`[${COMP_ATTR}] [${SRC_ATTR}]`));
};

// Something on the page only moves by HyperFrames' rules, even if the page has a window.seek of its
// own (which then runs after them): scene files, a clip with a time, or what its runtime would do.
const needsHost = (win) => {
  if (hasScenes(win)) return true;
  if (runtimeOf(win)) return false;
  const state = win[STATE_KEY];
  const root = win.document.querySelector(`[${COMP_ATTR}]`);
  return isComposition(root) && (Boolean(state && state.runtimeDropped) || Boolean(root.querySelector('[data-start]')));
};

// A composition may have nothing on a GSAP timeline: CSS, a chart library, an iframe, a still.
const isComposition = (root) => Boolean(root)
  && (root.hasAttribute('data-no-timeline') || num(root.getAttribute('data-duration')) > 0);

// Returns null when the page is not a composition this module should drive. opts.forced: --seek
// hyperframes, which needs no more than a data-composition-id. createVideoDriver(video, media)
// resolves to { seekTo, setShown?, place?, durationSec?, failed? }, createImageDriver(img) to the
// same with plays, or null for a still. opts.allowStatic: a clip that cannot be shown is a warning.
async function installComposition(win, opts) {
  const doc = win.document;
  const composition = hasScenes(win)
    || Object.values(win.__timelines || {}).some(isTimeline)
    || (opts.forced ? Boolean(doc.querySelector(`[${COMP_ATTR}]`)) : isComposition(doc.querySelector(`[${COMP_ATTR}]`)));
  if (!composition) {
    const inTemplate = !doc.querySelector(`[${COMP_ATTR}]`) && doc.readyState === 'complete'
      && Array.from(doc.querySelectorAll('template')).map((t) => t.content.querySelector(`[${COMP_ATTR}]`)).find(Boolean);
    if (inTemplate && getState(win).timers) {
      throw new Error(`HyperFrames: this file is one scene ("${inTemplate.getAttribute(COMP_ATTR)}" in a <template>), not a film. Render the index.html that mounts it with data-composition-src.`);
    }
    return null;
  }
  const state = getState(win);
  if (!state.install) {
    state.install = (async () => {
      opts.beforeScripts();
      if (!state.timers) state.timers = nativeTimers(win);
      if (!state.clock) state.clock = installFilmClock(win);

      mountPending(win, state); // an http(s) page, or hosts its own scripts added
      if (!win.__player) win.__player = createPlayer(win, state);
      if (state.errors.length > 0) throw new Error(`HyperFrames: ${state.errors.join(' ')}`);
      const failed = (await Promise.all(state.mounts.flatMap((m) => m.sheets))).filter((href) => typeof href === 'string');
      for (const href of failed) state.warnings.push(`HyperFrames: could not load the stylesheet ${href}.`);
      const root = doc.querySelector(`[${COMP_ATTR}]`);
      if (root) applyStageLayout(win, root); // first: scripts may measure their scene
      await runScripts(win, state);
      await waitForBuild(win, state.timers);
      await waitForAssets(win, state);
      if (root) await loadFonts(win, root);
      const fonts = root ? missingFonts(win, root) : [];
      if (fonts.length > 0) {
        state.warnings.push(`HyperFrames: ${fonts.join(', ')} ${fonts.length === 1 ? 'is' : 'are'} not installed and no @font-face loads ${fonts.length === 1 ? 'it' : 'them'}, so the text uses a fallback font. Add an @font-face with a local file.`);
      }
      const seek = await buildSeek(win, state, opts);
      // composite-transforms.cjs decides on the first transform it sees of an element. Show every
      // worker the start of the film, or one that begins in the middle decides differently. (GSAP
      // writes the start of a fromTo() only at the next render, so this cannot be done before.)
      await seek(0);
      if (typeof win.__seek2mp4FlushCompositeTransforms === 'function') win.__seek2mp4FlushCompositeTransforms();
      return { seek, warnings: state.warnings, empty: Boolean(root) && !drawsSomething(win, root) };
    })();
  }
  return state.install;
}

module.exports = {
  loadsOwnRuntime, primeHyperframes, installComposition, installPageSeek, runtimeOf, releasePage, hasScenes, needsHost, splitSelectorList, scopeSelectorList, resolveAsset, declaredDefaults, hostValues, SRC_ATTR
};
