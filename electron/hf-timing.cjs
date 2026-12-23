'use strict';
// When each element of a HyperFrames composition is on screen. Pure: it only calls getAttribute,
// hasAttribute, tagName and parentElement, so the page (electron/hyperframes.cjs, real DOM) and the
// audio mixer (src/hyperframes-audio.ts, a parsed tree) get the same answer.
//
// The rules follow HyperFrames' own resolver (@hyperframes/core runtime/startResolver, 0.10.60):
// - data-start counts from the start of the composition the element is in. A timed parent that is
//   not a composition adds nothing.
// - data-start may name another clip: "intro" is where intro ends, "intro + 0.5" half a second later.
// - data-playback-start / data-media-start on a composition host skips into that composition.
// - A clip's speed is data-playback-rate, or a "rate" lane in data-automation that changes over it.

const core = require('./vendor/hyperframes-core.cjs');

const COMP_ATTR = 'data-composition-id';
const REF_ID = /^[A-Za-z_][\w.:-]*$/;

function num(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// { at } in seconds, { ref, offset }, or null when there is no usable data-start.
function parseStart(raw) {
  const s = String(raw === null || raw === undefined ? '' : raw).trim();
  if (!s) return null;
  const n = num(s);
  if (n !== null) return { at: n };
  if (REF_ID.test(s)) return { ref: s, offset: 0 };
  const m = /^(.+?)\s*([+-])\s*(\d+(?:\.\d+)?|\.\d+)$/.exec(s);
  if (!m || !REF_ID.test(m[1])) return null;
  return { ref: m[1], offset: (m[2] === '-' ? -1 : 1) * Number(m[3]) };
}

const isMedia = (el) => /^(?:video|audio)$/i.test(el.tagName || '');
const IMAGE_SECONDS = 3; // an <img data-start> that does not say how long it stays

function mediaOffset(el) {
  for (const name of ['data-playback-start', 'data-media-start']) {
    const n = num(el.getAttribute(name));
    if (n !== null && n >= 0) return n;
  }
  return 0;
}

// A number, or a lane for the two functions below.
function playbackRate(el) {
  const n = parseFloat(el.getAttribute('data-playback-rate'));
  return core.resolveRateSpec(el.getAttribute('data-automation'), core.normalizeRateSpec(n));
}
// Seconds of the file that t seconds of the clip use up, and the other way round.
const sourceTime = (rate, t) => core.sourceTimeAt(rate, t);
const clipTime = (rate, seconds) => core.timeAtSourceTime(rate, seconds);

function parentComposition(el) {
  for (let p = el.parentElement; p; p = p.parentElement) if (p.hasAttribute(COMP_ATTR)) return p;
  return null;
}

// elements: every element of the assembled composition. naturalDuration(el): the length of an
// element without data-duration / data-end (a media file, a registered timeline), or null.
function createTiming({ elements, naturalDuration }) {
  const starts = new Map();
  const visiting = new Set();

  const findTarget = (ref, from) => {
    const scope = parentComposition(from);
    const byId = elements.filter((el) => el.getAttribute('id') === ref);
    return byId.find((el) => parentComposition(el) === scope) || byId[0]
      || elements.find((el) => el.getAttribute(COMP_ATTR) === ref) || null;
  };

  // A composition without its own data-start is timed by what shows it.
  const inheritedHost = (el) => {
    if (!el.hasAttribute(COMP_ATTR) || parseStart(el.getAttribute('data-start'))) return null;
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p.hasAttribute('data-start') || p.hasAttribute(COMP_ATTR)) return p;
    }
    return null;
  };

  // Film time at which the composition's own clock reads 0.
  const origin = (comp) => (comp ? start(comp) - mediaOffset(inheritedHost(comp) || comp) : 0);

  function start(el) {
    if (starts.has(el)) return starts.get(el);
    if (visiting.has(el)) return 0; // "a" starts after "b" starts after "a"
    visiting.add(el);
    try {
      const expr = parseStart(el.getAttribute('data-start'));
      const base = origin(parentComposition(el));
      let value;
      if (!expr) {
        const host = inheritedHost(el);
        value = host ? start(host) : Math.max(0, base);
      } else if (expr.at !== undefined) {
        // Older projects wrote the film time of a video or sound inside a scene, and say so.
        const absolute = isMedia(el) && /^\s*global\s*$/i.test(el.getAttribute('data-hf-media-start-basis') || '');
        value = (absolute ? 0 : base) + Math.max(0, expr.at);
      } else {
        const target = findTarget(expr.ref, el);
        value = target
          ? Math.max(Math.min(0, base), start(target) + (duration(target) || 0) + expr.offset)
          : base;
      }
      starts.set(el, value);
      return value;
    } finally {
      visiting.delete(el);
    }
  }

  // Seconds, or null when nothing says how long the element lasts.
  function duration(el) {
    const d = num(el.getAttribute('data-duration'));
    if (d !== null && d > 0) return d;
    const end = num(el.getAttribute('data-end'));
    if (end !== null) {
      const from = isMedia(el) ? start(el) - origin(parentComposition(el)) : start(el);
      if (end > from) return end - from;
    }
    if (/^img$/i.test(el.tagName) && el.hasAttribute('data-start')) return IMAGE_SECONDS;
    const natural = naturalDuration ? naturalDuration(el) : null;
    return natural !== null && natural !== undefined && natural > 0 ? natural : null;
  }

  // The clip a data-start refers to, when it does not exist.
  const missingReference = (el) => {
    const expr = parseStart(el.getAttribute('data-start'));
    return expr && expr.ref !== undefined && !findTarget(expr.ref, el) ? expr.ref : null;
  };

  return { start, duration, origin, missingReference };
}

module.exports = {
  COMP_ATTR, num, parseStart, isMedia, mediaOffset, playbackRate, sourceTime, clipTime, parentComposition, createTiming
};
