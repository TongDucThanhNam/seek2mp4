import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { createRunAheadController, MAX_IN_FLIGHT_CAP } = require(path.join(root, 'electron', 'preload.cjs'));

function loadYuvBufferRing() {
  const html = fs.readFileSync(path.join(root, 'electron', 'acc.html'), 'utf8');
  const start = html.indexOf('// BEGIN YUV_BUFFER_RING');
  const end = html.indexOf('// END YUV_BUFFER_RING');
  assert.ok(start !== -1 && end > start, 'YUV_BUFFER_RING markers must exist in acc.html');
  const src = html.slice(start, end);
  return new Function(`${src}; return createYuvBufferRing;`)();
}

function loadDecodeMarker() {
  const html = fs.readFileSync(path.join(root, 'electron', 'acc.html'), 'utf8');
  const m = /const decodeMarker = \(px\) => \{[\s\S]*?\n\};/.exec(html);
  assert.ok(m, 'decodeMarker must exist in acc.html');
  return new Function(`const MK = 8; let markerDisagreements = 0; ${m[0]}; return { decodeMarker, getDisagreements: () => markerDisagreements };`)();
}

describe('run-ahead controller', () => {
  it('enforces maxInFlight cap and early unblock rules', () => {
    const ctrl = createRunAheadController({ maxInFlight: 99, initialEpoch: 3 });
    assert.equal(ctrl.effectiveInFlight(), MAX_IN_FLIGHT_CAP);
    assert.equal(ctrl.epoch, 3);

    const c2 = createRunAheadController({ maxInFlight: 2, initialEpoch: 0 });
    assert.equal(c2.canPump({ busy: false, canPaint: true }), true);
    assert.equal(c2.canEarlyUnblock({ isBarrier: false }), true);
    assert.equal(c2.canEarlyUnblock({ isBarrier: true }), false);

    c2.onSent({ id: 1, frame: 0, k: 0 }, true);
    assert.equal(c2.awaitingPaint, true);
    assert.equal(c2.canPump({ busy: false, canPaint: true }), false);

    assert.equal(c2.onCaptured({ id: 1, epoch: 1 }), false); // wrong epoch
    assert.equal(c2.onCaptured({ id: 1, epoch: 0 }), true);
    assert.equal(c2.awaitingPaint, false);
    assert.equal(c2.canPump({ busy: false, canPaint: true }), true);

    c2.onSent({ id: 2, frame: 0, k: 1 }, true);
    assert.equal(c2.inFlight.length, 2);
    assert.throws(() => c2.onSent({ id: 3, frame: 0, k: 2 }, true), /overflow/i);

    const ack1 = c2.onAck({ id: 1, epoch: 0 });
    assert.equal(ack1.accepted, true);
    assert.equal(ack1.empty, false);
    const ack2 = c2.onAck({ id: 2, epoch: 0 });
    assert.equal(ack2.accepted, true);
    assert.equal(ack2.empty, true);
  });

  it('drops to lockstep on repeated same-frame rewinds and recovers on progress', () => {
    const ctrl = createRunAheadController({ maxInFlight: 2, initialEpoch: 0 });
    ctrl.onSent({ id: 1, frame: 0, k: 0 }, true);
    const rw1 = ctrl.onRewind({ rewindId: 1, epoch: 1 }, 8);
    assert.equal(rw1.epoch, 1);
    assert.equal(rw1.sameFrameRewinds, 1);
    assert.equal(rw1.effectiveInFlight, 2);
    assert.equal(ctrl.canEarlyUnblock(), false);

    const rw2 = ctrl.onRewind({ rewindId: 1, epoch: 2 }, 8);
    assert.equal(rw2.sameFrameRewinds, 2);
    assert.equal(rw2.effectiveInFlight, 1);
    assert.equal(ctrl.inFlight.length, 0);

    ctrl.onSent({ id: 2, frame: 0, k: 1 }, true);
    ctrl.onAck({ id: 2, epoch: 2 });
    assert.equal(ctrl.sameFrameRewinds, 0);
    assert.equal(ctrl.effectiveInFlight(), 2);
  });
});

describe('YUV buffer ring', () => {
  it('handles backpressure drain and abort cleanly', async () => {
    const createYuvBufferRing = loadYuvBufferRing();
    const written = [];
    let allowImmediate = false;
    const stream = new EventEmitter();
    stream.writable = true;
    stream.write = (buf, cb) => {
      written.push(buf[0]);
      setImmediate(cb);
      return allowImmediate;
    };

    const ring = createYuvBufferRing({
      frameBytes: 16,
      poolSize: 2,
      getStream: () => stream,
      isDeferred: () => false,
      isClosed: () => false,
      hasPendingGpu: () => false
    });

    const b1 = ring.borrow(); b1[0] = 11;
    const b2 = ring.borrow(); b2[0] = 22;
    ring.enqueue(b1, 1);
    ring.enqueue(b2, 1);
    assert.equal(ring.stats().writePaused, true);
    assert.equal(written.length, 1);

    allowImmediate = true;
    stream.emit('drain');
    await ring.waitIdle();
    assert.deepEqual(written, [11, 22]);
    assert.equal(ring.stats().writePaused, false);

    // Abort clears queued items and resolves waitIdle.
    allowImmediate = false;
    const b3 = ring.borrow(); b3[0] = 33;
    const b4 = ring.borrow(); b4[0] = 44;
    let doneCalled = false;
    ring.enqueue(b3, 1);
    ring.enqueue(b4, 1, () => { doneCalled = true; });
    ring.abort();
    await ring.waitIdle();
    assert.equal(doneCalled, true);
    assert.equal(ring.stats().queueLength, 0);
  });
});

describe('8-px marker consensus', () => {
  it('decodes exact 8-pixel consensus and rejects any single-pixel disagreement', () => {
    const { decodeMarker, getDisagreements } = loadDecodeMarker();
    const mk = new Uint8Array(8 * 4);
    const raw = (0x5 << 20) | 12345;
    const r = raw & 255;
    const g = (raw >> 8) & 255;
    const b = (raw >> 16) & 255;
    for (let i = 0; i < 8; i++) {
      mk[i * 4] = r;
      mk[i * 4 + 1] = g;
      mk[i * 4 + 2] = b;
      mk[i * 4 + 3] = 255;
    }
    assert.equal(decodeMarker(mk), raw);
    assert.equal(getDisagreements(), 0);

    mk[5 * 4 + 1] = (g + 1) & 255;
    assert.equal(decodeMarker(mk), -1);
    assert.equal(getDisagreements(), 1);
  });
});
