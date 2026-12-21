'use strict';
// Page preparation before frame 0, for pages built as a player rather than as a composition:
//
// - element: render one element on its own (the player's <canvas>). The element is pinned to the
//   viewport and everything else is hidden. Ancestors lose the properties that would make them the
//   containing block of a position:fixed child (transform, filter, backdrop-filter, contain, ...) or
//   that would change how the element paints (opacity, clip-path, mask, blend modes).
// - click: press the player's play button at virtual time 0, so the page's own clock runs. In
//   --seek auto with plain virtual time and no --click, a single button labelled as "play" is
//   pressed automatically: a page whose time only moves while playing renders a still otherwise.

const ELEMENT_ATTR = 'data-seek2mp4-element';
const ANCESTOR_ATTR = 'data-seek2mp4-ancestor';
const STYLE_ID = '__seek2mp4-element-style';

const buildElementCss = (transparent) => [
  `html,body{background:${transparent ? 'transparent' : '#000'}!important}`,
  'body *{visibility:hidden!important}',
  `[${ELEMENT_ATTR}],[${ELEMENT_ATTR}] *,[data-seek2mp4-video-overlay="1"]{visibility:visible!important}`,
  `[${ANCESTOR_ATTR}]{transform:none!important;translate:none!important;rotate:none!important;scale:none!important;`
    + 'filter:none!important;backdrop-filter:none!important;perspective:none!important;contain:none!important;'
    + 'will-change:auto!important;clip-path:none!important;mask:none!important;opacity:1!important;'
    + 'mix-blend-mode:normal!important;content-visibility:visible!important;container-type:normal!important;zoom:1!important}',
  `[${ELEMENT_ATTR}]{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;`
    + 'max-width:none!important;max-height:none!important;min-width:0!important;min-height:0!important;margin:0!important;'
    + 'transform:none!important;translate:none!important;rotate:none!important;scale:none!important;'
    + 'z-index:2147483646!important;box-sizing:border-box!important}',
  `canvas[${ELEMENT_ATTR}],video[${ELEMENT_ATTR}],img[${ELEMENT_ATTR}]{object-fit:contain!important}`
].join('\n');

const ELEMENT_CSS = buildElementCss(false);

// A label that starts with a play glyph or says only "play". Anything about pausing, replaying,
// recording, exporting or downloading is never pressed.
const PLAY_GLYPH = /^[\u25B6\u25BA\u23F5\u25B7]\uFE0F?/;
const PLAY_WORDS = /^(?:play|play video|play animation|start|phát|phát video|bắt đầu|chạy)$/;
const NOT_PLAY = /pause|tạm dừng|dừng|stop|\u23F8|\u23F9|\u23FA|replay|restart|again|xem lại|phát lại|record|ghi|quay|export|xuất|download|tải|save|lưu/;

function normalizeLabel(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function controlLabel(el) {
  const aria = el.getAttribute && el.getAttribute('aria-label');
  if (aria) return aria;
  const text = el.textContent;
  if (text && text.trim()) return text;
  if (el.title) return el.title;
  return el.value || '';
}

function isPlayLabel(raw) {
  const label = normalizeLabel(raw);
  if (!label || label.length > 40 || NOT_PLAY.test(label)) return false;
  if (PLAY_GLYPH.test(label)) return true;
  const words = label.replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return PLAY_WORDS.test(words);
}

function findPlayButtons(doc) {
  const out = [];
  for (const el of doc.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]')) {
    if (el.disabled || el.getClientRects().length === 0) continue;
    if (isPlayLabel(controlLabel(el))) out.push(el);
  }
  return out;
}

function describe(el) {
  const label = String(controlLabel(el) || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const id = el.id ? `#${el.id}` : el.tagName.toLowerCase();
  return label ? `"${label}" (${id})` : id;
}

function intrinsicSize(el) {
  const tag = el.tagName.toLowerCase();
  if (tag === 'canvas' && el.width > 0 && el.height > 0) return { width: el.width, height: el.height };
  if (tag === 'video' && el.videoWidth > 0 && el.videoHeight > 0) return { width: el.videoWidth, height: el.videoHeight };
  if (tag === 'img' && el.naturalWidth > 0 && el.naturalHeight > 0) return { width: el.naturalWidth, height: el.naturalHeight };
  const r = el.getBoundingClientRect();
  return { width: Math.round(r.width), height: Math.round(r.height) };
}

function queryOne(doc, selector, flag) {
  let el;
  try { el = doc.querySelector(selector); } catch (e) {
    throw new Error(`${flag} "${selector}" is not a valid CSS selector: ${e && e.message ? e.message : e}`);
  }
  if (!el) throw new Error(`${flag} "${selector}" matched no element on the page.`);
  return el;
}

function isolateElement(doc, selector, transparent = false) {
  const el = queryOne(doc, selector, '--element');
  if (el === doc.documentElement || el === doc.body) {
    throw new Error(`--element "${selector}" is the whole page; leave --element out instead.`);
  }
  const size = intrinsicSize(el);
  el.setAttribute(ELEMENT_ATTR, '');
  for (let a = el.parentElement; a && a !== doc.documentElement; a = a.parentElement) a.setAttribute(ANCESTOR_ATTR, '');
  let style = doc.getElementById(STYLE_ID);
  if (!style) {
    style = doc.createElement('style');
    style.id = STYLE_ID;
    (doc.head || doc.documentElement).appendChild(style);
  }
  style.textContent = transparent ? buildElementCss(true) : ELEMENT_CSS;
  return { tag: el.tagName.toLowerCase(), ...size };
}

// opts: { element?: string, click?: string[] | 'none', mode: string, driver: string|null }
function preparePage(win, opts = {}) {
  const doc = win.document;
  const out = { element: null, clicked: [], autoClicked: null };
  const click = opts.click;
  if (Array.isArray(click)) {
    for (const sel of click) {
      const el = queryOne(doc, sel, '--click');
      out.clicked.push(describe(el));
      el.click();
    }
  } else if (click !== 'none' && opts.mode === 'auto' && /^virtual-time/.test(String(opts.driver || ''))) {
    const found = findPlayButtons(doc);
    if (found.length === 1) {
      out.autoClicked = describe(found[0]);
      found[0].click();
    }
  }
  if (opts.element) out.element = isolateElement(doc, opts.element, Boolean(opts.transparent));
  return out;
}

// For the page probe (a window without the preload): an expression that evaluates to the size an
// --element render defaults to, or throws like --element does.
function elementSizeScript(selector) {
  // A synchronous throw reaches executeJavaScript as "Script failed to execute": return it instead.
  return `(() => {
    const queryOne = ${queryOne.toString()};
    const intrinsicSize = ${intrinsicSize.toString()};
    try {
      const el = queryOne(document, ${JSON.stringify(selector)}, '--element');
      return { tag: el.tagName.toLowerCase(), ...intrinsicSize(el) };
    } catch (e) {
      return { error: String(e && e.message ? e.message : e) };
    }
  })()`;
}

module.exports = { preparePage, elementSizeScript, isPlayLabel, ELEMENT_CSS };
