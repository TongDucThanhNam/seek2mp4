// What a hostile page, a damaged file or another program on the computer may not do.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { after, describe, it, timed } from './parts.mjs';
import { getDaemonStatus, rendererConfigKey, startDaemon, stopDaemon } from '../dist/daemon.js';
import { printable, resolveBackend, windowsTool } from '../dist/env.js';
import { createRenderer, extractMp4AudioTrack, render } from '../dist/index.js';
import { dropWhenSilent } from '../dist/pool.js';

const { parseMp4VideoTrack } = createRequire(import.meta.url)('../electron/media-seek.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-security-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const u32 = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((x, i) => b.writeUInt32BE(x, i * 4)); return b; };
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type), body]); };
/** An MP4 of a few hundred bytes whose sample table claims `count` samples of `size` bytes each. */
const claims = (handler, count, size) => {
  const entry = handler === 'soun'
    ? box('mp4a', Buffer.alloc(6), Buffer.from([0, 1]), Buffer.alloc(8), Buffer.from([0, 2, 0, 16, 0, 0, 0, 0]), u32(48000 * 65536 >>> 0))
    : box('avc1', Buffer.alloc(6), Buffer.from([0, 1]), Buffer.alloc(16), Buffer.from([0, 64, 0, 48]), Buffer.alloc(50), box('avcC', Buffer.from([1, 0x64, 0, 10, 0xff, 0xe0, 0])));
  return Buffer.concat([
    box('ftyp', Buffer.from('isom'), u32(0)),
    box('moov', box('trak',
      box('tkhd', Buffer.alloc(84)),
      box('mdia',
        box('mdhd', u32(0, 0, 0, 48000, 48000, 0)),
        box('hdlr', u32(0, 0), Buffer.from(handler), Buffer.alloc(13)),
        box('minf', box('stbl',
          box('stsd', u32(0, 1), entry),
          box('stts', u32(0, 1, count, 0)),
          box('stsc', u32(0, 1, 1, 0xffffffff, 1)),
          box('stsz', u32(0, size, count)),
          box('stco', u32(0, 1, 8)))))))
  ]);
};

describe('damaged media files', () => {
  it('cannot ask for more memory than they are worth', () => {
    const file = path.join(dir, 'claims.m4a');
    for (const [count, size] of [[2 ** 30, 1], [2 ** 32 - 1, 1], [2 ** 32 - 1, 2 ** 32 - 1]]) {
      fs.writeFileSync(file, claims('soun', count, size));
      const before = process.memoryUsage().arrayBuffers;
      assert.throws(() => extractMp4AudioTrack(file, 1), /is damaged: its header names \d+ audio samples/);
      const video = claims('vide', count, size);
      assert.equal(parseMp4VideoTrack(video.buffer.slice(video.byteOffset, video.byteOffset + video.length)) ?? null, null);
      assert.ok(process.memoryUsage().arrayBuffers - before < 50e6, 'no large buffer was made');
    }
  });
});

describe('the output of a failed render', () => {
  // renderStream() needs the Windows engine: everywhere else this fails at once, which is what is tested.
  const options = { entry: path.resolve('examples/dom-motion.html'), format: 'fmp4', width: 320, height: 240, fps: 10, duration: 1 };
  const canStream = process.platform === 'win32' || resolveBackend() === 'gpu';

  it('leaves a video that was there before', { skip: canStream }, async () => {
    const output = path.join(dir, 'kept.mp4');
    fs.writeFileSync(output, 'the previous video');
    await assert.rejects(render({ ...options, output }));
    assert.equal(fs.readFileSync(output, 'utf8'), 'the previous video');
    const fresh = path.join(dir, 'fresh.mp4');
    await assert.rejects(render({ ...options, output: fresh }));
    assert.deepEqual(fs.readdirSync(dir).filter((f) => /kept|fresh/.test(f)), ['kept.mp4'], 'and no unfinished file');
  });

  it('never removes a device or a pipe', { skip: canStream }, async () => {
    const output = path.join(dir, 'pipe');
    execFileSync('mkfifo', [output]);
    const reader = fs.openSync(output, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      await assert.rejects(render({ ...options, output }));
      await new Promise((r) => { setTimeout(r, 200); });
      assert.ok(fs.lstatSync(output).isFIFO());
    } finally {
      fs.closeSync(reader);
    }
  });
});

describe('a page', () => {
  it('opens no window and saves no file', async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.url);
      const send = (type, body, more = {}) => { res.writeHead(200, { 'Content-Type': type, Connection: 'close', ...more }); res.end(body); };
      if (req.url === '/') {
        send('text/html', `<!doctype html><body style="margin:0;background:#123"><a id="d" href="/file.bin" download="x.bin">x</a><script>
          let w; try { w = window.open('/popup'); } catch (e) { w = e; }
          fetch('/opened-' + (w === null));
          document.getElementById('d').click();
          window.seek = (t) => { document.body.style.background = 'rgb(' + Math.round(t * 200) + ',20,60)'; };
        </script></body>`);
      } else if (req.url === '/file.bin') send('application/octet-stream', 'x', { 'Content-Disposition': 'attachment' });
      else send('text/html', '<script>fetch("/popup-ran")</script>');
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    try {
      const res = await render({ entry: `http://127.0.0.1:${server.address().port}/`, output: path.join(dir, 'page.mp4'), width: 320, height: 240, fps: 10, duration: 1, workers: 1 });
      assert.equal(res.frames, 10);
      assert.ok(seen.includes('/opened-true'), `window.open() gave null: ${seen}`);
      assert.ok(!seen.some((u) => u.startsWith('/popup')), `no window was loaded: ${seen}`);
    } finally {
      server.close();
    }
  });

  it('cannot write to the terminal through a warning', () => {
    assert.equal(printable('a\x1b]0;title\x07b\r\nc\td\x9b2J\u202e'), 'a?]0;title?b\nc\td?2J?');
    assert.equal(printable('Không mở được trang — 404 ✓'), 'Không mở được trang — 404 ✓');
  });
});

describe('Windows\' own tools', () => {
  it('are started from the system folder, not from wherever seek2mp4 runs', () => {
    assert.equal(windowsTool('taskkill', { SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\taskkill.exe');
    assert.equal(windowsTool('reg', {}), 'C:\\Windows\\System32\\reg.exe');
    if (process.platform === 'win32') for (const t of ['taskkill', 'tasklist', 'reg']) assert.ok(fs.existsSync(windowsTool(t)), t);
  });
});

describe('the daemon', () => {
  timed('drops a program that sends without end, and goes on serving its user', async () => {
    const before = process.env.SEEK2MP4_DAEMON_FILE;
    process.env.SEEK2MP4_DAEMON_FILE = path.join(dir, 'daemon.json');
    try {
      const { port, pid } = await startDaemon({ idleTimeoutMs: 60000 });
      const answer = (text) => new Promise((resolve) => {
        const sock = net.connect(port, '127.0.0.1', () => sock.write(text));
        let got = '';
        sock.on('data', (d) => { got += d; });
        sock.on('error', () => {});
        sock.on('close', () => resolve(got));
      });
      assert.match(await answer('{"cmd":"ping","token":"no"}\n'), /Unauthorized/);
      assert.match(await answer('{"cmd":"ping"}\n'), /Unauthorized/);
      assert.match(await answer('nonsense\n'), /Malformed/);
      const started = Date.now();
      const sent = await new Promise((resolve) => {
        const sock = net.connect(port, '127.0.0.1');
        const block = 'x'.repeat(1 << 20);
        let n = 0;
        const more = () => { while (n < 256 && !sock.destroyed) { n++; if (!sock.write(block)) { sock.once('drain', more); return; } } };
        sock.on('connect', more);
        sock.on('error', () => {});
        sock.on('close', () => resolve(n));
      });
      assert.ok(sent < 256, `cut off after about ${sent} MB`);
      assert.ok(Date.now() - started < 15000, `${Date.now() - started} ms`);
      const st = await getDaemonStatus();
      assert.deepEqual([st.running, st.pid], [true, pid]);
    } finally {
      await stopDaemon().catch(() => {});
      if (before === undefined) delete process.env.SEEK2MP4_DAEMON_FILE;
      else process.env.SEEK2MP4_DAEMON_FILE = before;
    }
  });

  timed('answers more than 32 clients that wait at the same time', async () => {
    const before = process.env.SEEK2MP4_DAEMON_FILE;
    const stateFile = path.join(dir, 'daemon-many.json');
    process.env.SEEK2MP4_DAEMON_FILE = stateFile;
    try {
      const { port } = await startDaemon({ idleTimeoutMs: 60000 });
      const { token } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const count = 48;
      const sockets = await Promise.all(Array.from({ length: count }, () => new Promise((resolve) => {
        const sock = net.connect(port, '127.0.0.1');
        sock.on('error', () => resolve(sock));
        sock.once('connect', () => resolve(sock));
      })));
      const req = JSON.stringify({ cmd: 'ping', token }) + '\n';
      const results = await Promise.all(sockets.map((sock) => new Promise((resolve) => {
        let got = '';
        sock.on('data', (d) => { got += d; });
        sock.on('error', () => {});
        sock.on('close', () => {
          try { resolve(Boolean(JSON.parse(got.trim()).ok)); } catch { resolve(false); }
        });
        if (!sock.destroyed && sock.writable) sock.write(req);
        else resolve(false);
      })));
      assert.equal(results.filter(Boolean).length, count, `expected all ${count} clients to get ok:true`);
    } finally {
      await stopDaemon().catch(() => {});
      if (before === undefined) delete process.env.SEEK2MP4_DAEMON_FILE;
      else process.env.SEEK2MP4_DAEMON_FILE = before;
    }
  });
});

describe('strictFiles per renderer', () => {
  it('keys daemon pools by strictFiles and treats missing as false', () => {
    const base = { entry: 'a.html', output: 'a.mp4', width: 320, height: 240, fps: 10, duration: 1 };
    assert.equal(rendererConfigKey(base), rendererConfigKey({ ...base, strictFiles: false }));
    assert.notEqual(rendererConfigKey({ ...base, strictFiles: true }), rendererConfigKey({ ...base, strictFiles: false }));
  });

  timed('rejects a job whose strictFiles differs from its renderer in both directions', async () => {
    const entry = path.join(dir, 'strict-renderer.html');
    fs.writeFileSync(entry, '<!doctype html><script>window.seek=()=>{}</script>');
    for (const [rendererStrict, jobStrict] of [[false, true], [true, false]]) {
      const r = await createRenderer({ entry, width: 320, height: 240, fps: 10, workers: 1, strictFiles: rendererStrict });
      try {
        await assert.rejects(
          r.render({ output: path.join(dir, `mismatch-${rendererStrict}.mp4`), duration: 0.2, strictFiles: jobStrict }),
          /create another renderer/
        );
        await assert.rejects(
          r.renderStream({ duration: 0.2, strictFiles: jobStrict }).done,
          /create another renderer/
        );
      } finally {
        await r.close();
      }
    }
  });
});

describe('silent connection timer', () => {
  timed('accepts data that arrived during a stall longer than the limit and still drops a silent socket', async () => {
    const runStall = () => new Promise((resolve) => {
      const srv = net.createServer((sock) => {
        let gotData = false;
        sock.on('error', () => {});
        const stop = dropWhenSilent(sock, 300, 100);
        sock.on('data', () => { gotData = true; stop(); sock.end(); });
        sock.on('close', () => { srv.close(); resolve(gotData); });
        const end = Date.now() + 900;
        while (Date.now() < end);
      });
      srv.listen(0, '127.0.0.1', () => {
        const w = new Worker(`const n=require('net');const s=n.connect(${srv.address().port},'127.0.0.1',()=>s.write('auth\\n'));s.on('error',()=>{});setTimeout(()=>s.destroy(),1600)`, { eval: true });
        w.unref();
      });
    });
    let accepted = 0;
    for (let i = 0; i < 5; i++) accepted += (await runStall()) ? 1 : 0;
    assert.equal(accepted, 5, 'all 5 connections whose data arrived during the stall are accepted');

    const started = Date.now();
    await new Promise((resolve) => {
      const srv = net.createServer((sock) => {
        sock.on('error', () => {});
        dropWhenSilent(sock, 300, 100);
        sock.on('close', () => { srv.close(); resolve(); });
      });
      srv.listen(0, '127.0.0.1', () => {
        const client = net.connect(srv.address().port, '127.0.0.1');
        client.on('error', () => {});
        srv.once('close', () => client.destroy());
      });
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 200 && elapsed < 2000, `silent socket closed after ${elapsed} ms`);
  });
});
