import { describe, it } from './parts.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('aborting a render', () => {
  it('stops while the workers start, keeps an existing output, and takes an abort from the progress call that ends a segment', async () => {
    const { createRenderer, render } = await import('../dist/index.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-abort-'));
    const stray = [];
    const onStray = (err) => stray.push(err);
    process.on('unhandledRejection', onStray);
    process.on('uncaughtException', onStray);
    try {
      const entry = path.join(dir, 'p.html');
      const output = path.join(dir, 'out.mp4');
      fs.writeFileSync(entry, '<!doctype html><body><script>window.seek=(t)=>{document.body.style.background="rgb("+Math.round(t*200)+",40,40)"};</script></body>');
      fs.writeFileSync(output, 'old');
      const page = { entry, width: 160, height: 90, fps: 10, workers: 1, encoder: 'x264' };

      await assert.rejects(render({ ...page, output, duration: 1, signal: AbortSignal.abort() }), /abort/i);
      const early = new AbortController();
      setTimeout(() => early.abort(), 5);
      await assert.rejects(render({ ...page, output, duration: 1, signal: early.signal }), /abort/i);
      assert.equal(fs.readFileSync(output, 'utf8'), 'old');

      // The last frame is reported twice: by the capture loop and when the segment is done.
      const withRenderer = async (use) => {
        const renderer = await createRenderer(page);
        try { await use(renderer); } finally { await renderer.close(); }
      };
      await withRenderer(async (renderer) => {
        const late = new AbortController();
        let full = 0;
        await assert.rejects(renderer.render({
          output, duration: 1, signal: late.signal,
          onProgress: (done, total) => { if (done === total && ++full === 2) late.abort(); }
        }), /abort/i);
      });
      // Right after the call, between two awaits of a renderer that is ready.
      for (const wait of [(f) => queueMicrotask(f), (f) => setImmediate(f), (f) => setTimeout(f, 2)]) {
        await withRenderer(async (renderer) => {
          const soon = new AbortController();
          const job = renderer.render({ output, duration: 1, signal: soon.signal });
          wait(() => soon.abort());
          await assert.rejects(job, /abort/i);
        });
      }
      // close() while a job still waits for its page: a few moments, because the wait is short.
      for (const ms of [0, 1, 2, 4]) {
        const closing = await createRenderer(page);
        const outcome = closing.render({ output, duration: 1 }).then(() => 'rendered', (err) => err.message);
        await new Promise((resolve) => setTimeout(resolve, ms));
        await closing.close();
        const late = new Promise((resolve) => setTimeout(resolve, 5000, 'never settled').unref());
        assert.match(await Promise.race([outcome, late]), /abort|closed/i, `closed after ${ms} ms`);
      }
      // A second job is refused, and its abort does not end the first one.
      await withRenderer(async (renderer) => {
        const second = new AbortController();
        const first = renderer.render({ output: path.join(dir, 'first.mp4'), duration: 1 });
        const refused = renderer.render({ output: path.join(dir, 'second.mp4'), duration: 1, signal: second.signal });
        const outcome = assert.rejects(refused, /one active render job/);
        await outcome;
        second.abort();
        assert.equal((await first).frames, 10);
      });
      assert.equal(fs.readFileSync(output, 'utf8'), 'old');
      assert.deepEqual(stray, []);
    } finally {
      process.off('unhandledRejection', onStray);
      process.off('uncaughtException', onStray);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
