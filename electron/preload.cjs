'use strict';
const hasElectron = typeof process !== 'undefined' && Boolean(process.versions && process.versions.electron);
const ipcRenderer = hasElectron ? require('electron').ipcRenderer : null;

// Production run-ahead & rewind state controller (pure & exported for unit testing).
// Enforces: 0 <= inFlight <= effectiveInFlight <= maxInFlight, epoch monotonicity,
// and lockstep fallback on repeated same-frame rewinds.
const MAX_IN_FLIGHT_CAP = 4;

function createRunAheadController(opts = {}) {
  const maxInFlight = Math.max(1, Math.min(MAX_IN_FLIGHT_CAP, Number(opts.maxInFlight) || 2));
  let epoch = (Number(opts.initialEpoch) || 0) & 0xf;
  let awaitingPaint = false;
  let lastSentId = 0;
  let rewinds = 0;
  let sameFrameRewinds = 0;
  let lastRewindId = -1;
  const inFlight = [];

  const effectiveInFlight = () => (sameFrameRewinds >= 2 ? 1 : maxInFlight);

  const assertBoundedFlight = () => {
    const cap = effectiveInFlight();
    if (inFlight.length < 0 || inFlight.length > maxInFlight || (sameFrameRewinds >= 2 && inFlight.length > cap)) {
      throw new Error(`seek2mp4 run-ahead bound violated: inFlight=${inFlight.length}, effectiveCap=${cap}, max=${maxInFlight}`);
    }
  };

  const canEarlyUnblock = (ctx = {}) => Boolean(
    effectiveInFlight() > 1
    && sameFrameRewinds === 0
    && !ctx.isBarrier
  );

  const canPump = (ctx = {}) => (
    !ctx.busy
    && !awaitingPaint
    && inFlight.length < effectiveInFlight()
    && Boolean(ctx.canPaint)
  );

  const onSent = (item, trackInFlight = true) => {
    if (trackInFlight) {
      if (inFlight.length >= effectiveInFlight()) {
        throw new Error(`seek2mp4 run-ahead overflow on send: inFlight=${inFlight.length}, cap=${effectiveInFlight()}`);
      }
      inFlight.push(item);
    }
    lastSentId = item.id;
    awaitingPaint = true;
    assertBoundedFlight();
  };

  const onCaptured = (msg) => {
    if (!msg || msg.epoch !== epoch) return false;
    if (msg.id === lastSentId && awaitingPaint) {
      awaitingPaint = false;
      return true;
    }
    return false;
  };

  const onCopied = (msg) => {
    if (!msg || msg.epoch !== epoch) return false;
    if (msg.id === lastSentId) {
      awaitingPaint = false;
      return true;
    }
    return false;
  };

  const onAck = (msg) => {
    if (!msg || msg.epoch !== epoch) return { accepted: false, empty: inFlight.length === 0 };
    const pos = inFlight.findIndex((item) => item.id === msg.id);
    if (pos !== -1) inFlight.splice(pos, 1);
    if (msg.id === lastSentId) awaitingPaint = false;
    if (msg.id > lastRewindId) sameFrameRewinds = 0;
    assertBoundedFlight();
    return { accepted: true, empty: inFlight.length === 0 };
  };

  const onRewind = (msg, sub) => {
    rewinds++;
    epoch = (Number(msg.epoch) || 0) & 0xf;
    const rewindFrame = typeof msg.rewindFrame === 'number'
      ? msg.rewindFrame
      : Math.floor((msg.rewindId - 1) / sub);
    const rewindId = typeof msg.rewindId === 'number' ? msg.rewindId : (rewindFrame * sub + 1);
    if (rewindId === lastRewindId) {
      sameFrameRewinds++;
    } else {
      lastRewindId = rewindId;
      sameFrameRewinds = 1;
    }
    inFlight.length = 0;
    awaitingPaint = false;
    lastSentId = 0;
    assertBoundedFlight();
    return { rewindFrame, rewindId, epoch, sameFrameRewinds, effectiveInFlight: effectiveInFlight() };
  };

  const clearAwaiting = () => { awaitingPaint = false; };

  return {
    get epoch() { return epoch; },
    get awaitingPaint() { return awaitingPaint; },
    get lastSentId() { return lastSentId; },
    get rewinds() { return rewinds; },
    get sameFrameRewinds() { return sameFrameRewinds; },
    get inFlight() { return inFlight; },
    effectiveInFlight,
    canEarlyUnblock,
    canPump,
    onSent,
    onCaptured,
    onCopied,
    onAck,
    onRewind,
    clearAwaiting,
    assertBoundedFlight
  };
}

const runSegmentImpl = (segCfg) => new Promise((resolve, reject) => {
  const times = Array.isArray(segCfg.times) ? segCfg.times : [];
  const sub = Number(segCfg.sub) || 1;
  const maxInFlight = Number(segCfg.maxInFlight) || 2;
  if (times.length === 0) {
    resolve({ producerMs: 0, rewinds: 0, seekAvgMs: 0 });
    return;
  }

  let nextIdx = 0;
  let ackedIdx = 0;
  const ctrl = createRunAheadController({ maxInFlight, initialEpoch: segCfg.initialEpoch });
  let busy = false;
  let pokeCount = 0;
  let finished = false;
  let seekTotalMs = 0;
  let pokeToggle = false;
  let pumpScheduled = false;
  const tStart = performance.now();
  let lastProgress = tStart;
  let lastAck = tStart;

  const schedulePump = () => {
    if (finished || pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      step(true);
    });
  };

  const setMarker = (idx) => {
    const raw = ((ctrl.epoch & 0xf) << 20) | ((idx + 1) & 0xfffff);
    window.__mk.style.background = 'rgb(' + (raw & 255) + ',' + ((raw >> 8) & 255) + ',' + ((raw >> 16) & 255) + ')';
  };

  const commitPaint = (idx) => {
    setMarker(idx);
    const id = idx + 1;
    ctrl.onSent({ id, frame: Math.floor(idx / sub), k: idx % sub }, true);
    pokeCount = 0;
    ipcRenderer.send('seek2mp4-painted-req', {
      id,
      epoch: ctrl.epoch,
      canEarlyUnblock: ctrl.canEarlyUnblock({ isBarrier: false }),
      maxInFlight: ctrl.effectiveInFlight()
    });
  };

  const paintIdx = (idx) => {
    const a = performance.now();
    const res = window.seek(times[idx]);
    if (res && typeof res.then === 'function') {
      const myEpoch = ctrl.epoch;
      busy = true;
      res.then(() => {
        seekTotalMs += performance.now() - a;
        busy = false;
        if (finished || myEpoch !== ctrl.epoch) return;
        commitPaint(idx);
        nextIdx = idx + 1;
        lastProgress = performance.now();
        schedulePump();
      }, (err) => {
        busy = false;
        if (!finished) {
          finished = true;
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      return false;
    }
    seekTotalMs += performance.now() - a;
    commitPaint(idx);
    return true;
  };

  const cleanup = () => {
    ipcRenderer.removeListener('ctrl', onCtrl);
    if (window.__mk) window.__mk.style.background = 'rgb(0,0,0)';
  };

  const onCtrl = (_event, msg) => {
    if (finished) return;
    const now = performance.now();
    lastProgress = now;
    if (msg.type === 'abort') {
      finished = true;
      cleanup();
      reject(new Error(msg.error || 'seek2mp4 stream aborted'));
      return;
    }
    if (msg.type === 'captured') {
      if (ctrl.onCaptured(msg)) {
        pokeCount = 0;
        schedulePump();
      }
    } else if (msg.type === 'copied') {
      if (ctrl.onCopied(msg)) {
        pokeCount = 0;
        schedulePump();
      }
    } else if (msg.type === 'ack') {
      const res = ctrl.onAck(msg);
      if (!res.accepted) return;
      if (msg.id > ackedIdx) {
        ackedIdx = msg.id;
        lastAck = now;
      }
      pokeCount = 0;
      if (msg.done) {
        finished = true;
        cleanup();
        resolve({
          producerMs: now - tStart,
          rewinds: ctrl.rewinds,
          seekAvgMs: seekTotalMs / Math.max(1, times.length)
        });
        return;
      }
      schedulePump();
    } else if (msg.type === 'rewind') {
      const rw = ctrl.onRewind(msg, sub);
      nextIdx = rw.rewindId - 1;
      ackedIdx = rw.rewindId - 1;
      pokeCount = 0;
      lastAck = now;
      schedulePump();
    }
  };

  ipcRenderer.on('ctrl', onCtrl);

  function step(fromImmediate) {
    if (finished) return;
    const now = performance.now();
    if (now - lastAck > 30000) {
      finished = true;
      cleanup();
      reject(new Error('seek2mp4 stream stalled waiting for subframe ' + (ackedIdx + 1) + '/' + times.length));
      return;
    }
    if (ctrl.canPump({ busy, canPaint: nextIdx < times.length })) {
      try {
        const sync = paintIdx(nextIdx);
        if (sync) {
          nextIdx++;
          lastProgress = now;
        }
      } catch (err) {
        finished = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
    } else if (!busy && ackedIdx < times.length && (now - lastProgress) > 1500) {
      pokeToggle = !pokeToggle;
      if (window.__mk2) {
        window.__mk2.style.background = pokeToggle ? 'rgb(255,255,255)' : 'rgb(0,0,0)';
      }
      pokeCount++;
      // Nudge compositor without mutating DOM/canvas for the first 3 pokes.
      if (pokeCount >= 4) {
        nextIdx = ackedIdx;
        ctrl.inFlight.length = 0;
        pokeCount = 0;
        ctrl.clearAwaiting();
      }
      lastProgress = now;
      ipcRenderer.send('seek2mp4-invalidate');
    }
    if (fromImmediate !== true) requestAnimationFrame(() => step(false));
  }
  requestAnimationFrame(() => step(false));
});

if (typeof window !== 'undefined') {
  window.__runSegment = runSegmentImpl;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createRunAheadController, MAX_IN_FLIGHT_CAP };
}
