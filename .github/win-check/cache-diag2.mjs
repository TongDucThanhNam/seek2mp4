// Temporary check (not for merging): which cache setting makes http(s) loads fail with ERR_FAILED.
// Usage: node cache-diag2.mjs <seek2mp4 root>
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.argv[2];
const tmp = process.env.RUNNER_TEMP || 'D:\\tmp';
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><body style="margin:0;background:#0a0"><script>window.seek=()=>{}</script></body>');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}/ok`;
const render = (env, cliRoot = root) => {
  const r = spawnSync(process.execPath, [path.join(cliRoot, 'dist', 'cli.js'), 'render', url, '-o', path.join(tmp, 'diag.mp4'), '--width', '160', '--height', '90', '--fps', '10', '--duration', '1', '--workers', '1'], { encoding: 'utf8', timeout: 120000, env: { ...process.env, SEEK2MP4_SKIP_SETUP_CHECK: '1', ...env } });
  return r.status === 0 ? 'ok' : ((r.stdout + r.stderr).match(/ERR_[A-Z_]+/) || ['fail'])[0];
};
const unset = { SEEK2MP4_CACHE_DIR: undefined };
const variants = [
  ['default cache root', {}],
  ['cache off', { SEEK2MP4_CACHE_DIR: 'off' }],
  ['cache root on D:', { SEEK2MP4_CACHE_DIR: path.join(tmp, 'c-d') }],
  ['cache root in %TEMP% (C:)', { SEEK2MP4_CACHE_DIR: path.join(os.tmpdir(), 'c-c') }],
];
// A copy of the build whose profiles link every cache but the HTTP cache ('Cache').
const noHttp = path.join(tmp, 'nohttp');
fs.rmSync(noHttp, { recursive: true, force: true });
fs.cpSync(path.join(root, 'dist'), path.join(noHttp, 'dist'), { recursive: true });
for (const d of ['electron', 'node_modules', 'package.json', 'native', 'bench']) { try { fs.symlinkSync(path.join(root, d), path.join(noHttp, d), 'junction'); } catch (e) { try { fs.copyFileSync(path.join(root, d), path.join(noHttp, d)); } catch {} } }
const cjs = path.join(noHttp, 'dist', 'cache.js');
fs.writeFileSync(cjs, fs.readFileSync(cjs, 'utf8').replace("['Cache', 'Code Cache',", "['Code Cache',"));
console.log('patched:', /\['Code Cache', 'GPUCache'/.test(fs.readFileSync(cjs, 'utf8')));
for (let n = 1; n <= 3; n++) {
  for (const [name, env] of variants) console.log(`ROUND ${n} ${name}: ${render(env)}`);
  console.log(`ROUND ${n} default root, HTTP cache not linked: ${render({ SEEK2MP4_CACHE_DIR: path.join(tmp, 'c-nohttp') }, noHttp)}`);
}
const cacheRoot = path.join(process.env.LOCALAPPDATA || '', 'seek2mp4', 'chromium-cache');
try { console.log('default root:', cacheRoot, fs.readdirSync(cacheRoot).join(', ')); } catch (e) { console.log('default root:', e.code); }
try { const p = path.join(cacheRoot, 'set-0', 'part-0', 'Cache'); const st = fs.lstatSync(p); console.log('set-0/part-0/Cache', st.isDirectory() ? 'dir' : '?', fs.readdirSync(p).join(', ') || '(empty)'); } catch (e) { console.log('set-0 Cache:', e.code); }
srv.close();
