'use strict';
// What a person moved, resized or turned by hand in HyperFrames Studio. Studio keeps it on the element
// (custom properties and data-hf-studio-*), and GSAP writes over the CSS it comes from (translate,
// rotate, width) each time it draws. HyperFrames puts it back after each seek, and so does this module.

const px = (name) => `var(--hf-studio-${name}, 0px)`;
const EDITED = (name) => `[data-hf-studio-${name}="true"]`;
const MOTION_ATTR = 'data-hf-studio-motion';
const ANY = `${EDITED('path-offset')},${EDITED('box-size')},${EDITED('rotation')},[${MOTION_ATTR}]`;

/** The parts of a CSS value: "calc(1px + 2px) 3px" has two. */
function splitValue(value) {
  const parts = [];
  let depth = 0;
  let part = '';
  for (const c of value.trim()) {
    if (c === '(') depth++;
    if (c === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(c) && depth === 0) {
      if (part) parts.push(part);
      part = '';
    } else part += c;
  }
  return part ? [...parts, part] : parts;
}

/** The translate a drag leaves: on top of the one the author wrote. */
function translateOf(original) {
  const own = original && original.trim() !== 'none' ? splitValue(original) : [];
  if (own.length === 0) return `${px('offset-x')} ${px('offset-y')}`;
  const x = `calc(${own[0]} + ${px('offset-x')})`;
  const y = own.length > 1 ? `calc(${own[1]} + ${px('offset-y')})` : px('offset-y');
  return [x, y, ...own.slice(2, 3)].join(' ');
}

function rotationOf(original) {
  const turned = 'var(--hf-studio-rotation, 0deg)';
  const own = (original || '').trim();
  return /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|rad|turn|grad)$/.test(own) ? `calc(${own} + ${turned})` : turned;
}

// GSAP moves the translate it found into the transform, where it would count twice.
function dropTransformOffset(win, el) {
  const transform = el.style.getPropertyValue('transform');
  if (!transform || transform === 'none') return;
  let m;
  try { m = new win.DOMMatrix(transform); } catch { return; } // relative units
  if (m.m41 === 0 && m.m42 === 0) return;
  m.m41 = 0;
  m.m42 = 0;
  if (m.isIdentity) el.style.removeProperty('transform');
  else el.style.setProperty('transform', m.toString());
}

// The motion Studio records: one tween per element, { start, duration, from, to, ease, customEase }.
function createMotion(win) {
  const { gsap, CustomEase } = win;
  const elements = Array.from(win.document.querySelectorAll(`[${MOTION_ATTR}]`));
  if (elements.length === 0 || !gsap || typeof gsap.timeline !== 'function') return null;
  const timeline = gsap.timeline({ paused: true, defaults: { overwrite: 'auto' } });
  let tweens = 0;
  for (const el of elements) {
    let motion;
    try { motion = JSON.parse(el.getAttribute(MOTION_ATTR)); } catch { continue; }
    if (!motion || !Number.isFinite(motion.start) || !(motion.duration > 0) || !Number.isFinite(motion.duration)) continue;
    let ease = typeof motion.ease === 'string' ? motion.ease : 'none';
    const custom = motion.customEase;
    if (custom && custom.id && custom.data && CustomEase && typeof CustomEase.create === 'function') {
      try {
        gsap.registerPlugin(CustomEase);
        CustomEase.create(custom.id, custom.data);
        ease = custom.id;
      } catch { /* a curve GSAP cannot read: the named ease */ }
    }
    timeline.fromTo(el, { ...motion.from }, { ...motion.to, duration: motion.duration, ease, overwrite: 'auto', immediateRender: false }, motion.start);
    tweens++;
  }
  return tweens > 0 ? timeline : null;
}

/** Call it when the page is built. Returns reapply(t), to run after each seek, or null: no edits. */
function createStudioEdits(win) {
  const doc = win.document;
  if (!doc.querySelector(ANY)) return null;
  const edited = (name) => Array.from(doc.querySelectorAll(EDITED(name))).filter((el) => el.style);
  const has = (el, ...names) => names.some((name) => el.style.getPropertyValue(`--hf-studio-${name}`));
  const moved = edited('path-offset').filter((el) => has(el, 'offset-x', 'offset-y'));
  const sized = edited('box-size').filter((el) => has(el, 'width', 'height'));
  const turned = edited('rotation').filter((el) => has(el, 'rotation'));
  const motion = createMotion(win);
  return (t) => {
    for (const el of moved) {
      el.style.setProperty('translate', translateOf(el.getAttribute('data-hf-studio-original-translate')));
      dropTransformOffset(win, el);
    }
    for (const el of sized) {
      for (const side of ['width', 'height']) {
        const value = el.style.getPropertyValue(`--hf-studio-${side}`);
        if (value) el.style.setProperty(side, value);
      }
    }
    for (const el of turned) {
      el.style.setProperty('rotate', rotationOf(el.getAttribute('data-hf-studio-original-rotate')));
      dropTransformOffset(win, el);
    }
    if (motion) motion.totalTime(t, false);
  };
}

module.exports = { createStudioEdits, translateOf, rotationOf };
