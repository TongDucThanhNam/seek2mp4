'use strict';
// The clock a HyperFrames composition runs on while it is rendered: rAF callbacks, Date,
// performance.now() and timers follow film time, so a chart library, an iframe or a script that
// animates on its own shows the frame that belongs to the seek. The rules, and the seed of
// Math.random, are those of HyperFrames 0.10.60, or the same page would draw other numbers:
//
// - a seek first fires the timers due by then, each at its own time, then the waiting rAF callbacks
//   once, and jumps there however far it is;
// - timers keep the wall clock until the first seek, because set-up code waits on them;
// - a page whose first seek is not 0 is shown 0 first, so every worker starts it the same way.
//
// installFilmClock(win) also serves the iframes of the page, each with a clock of its own.
function installFilmClock(win) {
  if (win.__seek2mp4FilmClock) return win.__seek2mp4FilmClock;
  const vt = win.__seek2mp4VT;
  const native = (name) => (vt && vt.natives && vt.natives[name]) || win[name].bind(win);
  const setNative = native('setTimeout');
  const setNativeInterval = native('setInterval');
  const clearNative = native('clearTimeout');
  const clearNativeInterval = native('clearInterval');
  const NativeDate = (vt && vt.natives && vt.natives.Date) || win.Date;
  const saved = [];
  const replace = (obj, name, value) => {
    saved.push([obj, name, Object.getOwnPropertyDescriptor(obj, name)]);
    Object.defineProperty(obj, name, { value, configurable: true, writable: true, enumerable: true });
  };

  let now = 0; // ms
  let running = false; // since the first seek
  let nextId = 1e9;
  let firing = 0;
  let frames = [];
  let timers = [];

  // Mulberry32, seeded with the time of the seek.
  let seed = 0;
  const reseed = (ms) => { seed = (Math.imul(Math.floor(ms) | 0, -1640531527) + 0x9e3779b9) | 0; };
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  reseed(0);
  replace(win.Math, 'random', random);
  if (win.crypto && typeof win.crypto.getRandomValues === 'function') {
    replace(win.crypto, 'getRandomValues', (arr) => {
      if (!arr || !arr.buffer) return arr;
      const view = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
      let i = 0;
      for (; i + 4 <= arr.byteLength; i += 4) view.setUint32(i, (random() * 4294967296) >>> 0, true);
      for (; i < arr.byteLength; i++) view.setUint8(i, (random() * 256) | 0);
      return arr;
    });
  }

  function FilmDate(...args) {
    if (!new.target) return NativeDate(...(args.length ? args : [now]));
    return Reflect.construct(NativeDate, args.length ? args : [now], new.target);
  }
  FilmDate.prototype = NativeDate.prototype;
  Object.setPrototypeOf(FilmDate, NativeDate);
  FilmDate.now = () => now;
  replace(win, 'Date', FilmDate);
  replace(win.performance, 'now', () => now);

  replace(win, 'requestAnimationFrame', (callback) => {
    if (typeof callback !== 'function') return 0;
    frames.push({ id: ++nextId, callback });
    return nextId;
  });
  replace(win, 'cancelAnimationFrame', (id) => {
    const f = frames.find((x) => x.id === id);
    if (f) f.callback = null;
    frames = frames.filter((x) => x.callback);
  });
  const add = (callback, delay, args, repeats) => {
    // A timer set by a timer waits at least 1 ms, or a chain of zero delays would never end.
    const ms = Math.max(firing > 0 ? 1 : 0, Number(delay) || 0);
    timers.push({ id: ++nextId, callback, args, due: now + ms, every: repeats ? Math.max(1, ms) : 0 });
    return nextId;
  };
  const drop = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.callback = null;
    return Boolean(t);
  };
  replace(win, 'setTimeout', (callback, delay, ...args) => (running && typeof callback === 'function'
    ? add(callback, delay, args, false) : setNative(callback, delay, ...args)));
  replace(win, 'setInterval', (callback, delay, ...args) => (running && typeof callback === 'function'
    ? add(callback, delay, args, true) : setNativeInterval(callback, delay, ...args)));
  replace(win, 'clearTimeout', (id) => { if (!drop(id)) clearNative(id); });
  replace(win, 'clearInterval', (id) => { if (!drop(id)) clearNativeInterval(id); });

  const report = (err) => setNative(() => { throw err; }, 0);
  const seek = (ms) => {
    const at = Math.max(0, Number(ms) || 0);
    if (!running) {
      running = true;
      if (at > 0) seek(0);
    }
    reseed(at);
    for (;;) {
      let next = null;
      // Frame times are fractions: a timer due on this frame may be a rounding error past it.
      for (const t of timers) if (t.callback && t.due <= at + 1e-6 && (!next || t.due < next.due)) next = t;
      if (!next) break;
      const { callback } = next;
      now = next.due;
      if (next.every) next.due += next.every; else next.callback = null;
      firing++;
      try { callback.apply(win, next.args); } catch (err) { report(err); }
      firing--;
    }
    timers = timers.filter((t) => t.callback);
    now = at;
    const due = frames;
    frames = [];
    for (const f of due) if (f.callback) { try { f.callback.call(win, now); } catch (err) { report(err); } }
    for (let i = 0; i < win.frames.length; i++) {
      try { const child = win.frames[i].__seek2mp4FilmClock; if (child) child.seek(at); } catch { /* another origin */ }
    }
  };
  // The page turned out to have a window.seek of its own: give it the clock it had.
  const uninstall = () => {
    for (const [obj, name, desc] of saved.reverse()) { if (desc) Object.defineProperty(obj, name, desc); else delete obj[name]; }
    delete win.__seek2mp4FilmClock;
    for (const f of frames) if (f.callback) win.requestAnimationFrame(f.callback);
    frames = [];
  };
  const clock = { seek, uninstall, wait: (ms) => new Promise((r) => { setNative(r, ms); }) };
  Object.defineProperty(win, '__seek2mp4FilmClock', { value: clock, configurable: true });
  return clock;
}

module.exports = { installFilmClock };
