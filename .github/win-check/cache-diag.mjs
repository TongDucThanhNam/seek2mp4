// Temporary check (not for merging): why http(s) loads fail with ERR_FAILED after some renders.
// Usage: node cache-diag.mjs <seek2mp4 root>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.argv[2];
const tmp = process.env.RUNNER_TEMP || 'D:\\tmp';
const cache = path.join(tmp, 'diag-cache');
const logFile = path.join(tmp, 'electron.log');
fs.rmSync(cache, { recursive: true, force: true });
const srv = http.createServer((req, res) => {
  if (req.url === '/never.js') return; // stalls, as in the test
  if (req.url === '/hang') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><script src="/never.js"></script>'); }
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'max-age=60' });
  res.end('<!doctype html><body style="margin:0;background:#0a0"><script>window.seek=()=>{}</script></body>');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${srv.address().port}`;
const env = { ...process.env, SEEK2MP4_CACHE_DIR: cache, SEEK2MP4_SKIP_SETUP_CHECK: '1', ELECTRON_ENABLE_LOGGING: 'file', ELECTRON_LOG_FILE: logFile };
const render = (url, extra = []) => {
  try { fs.rmSync(logFile, { force: true }); } catch {}
  const r = spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'render', url, '-o', path.join(tmp, 'diag.mp4'), '--width', '160', '--height', '90', '--fps', '10', '--duration', '1', '--workers', '1', '--allow-static', ...extra], { encoding: 'utf8', timeout: 120000, env });
  let log = '';
  try { log = fs.readFileSync(logFile, 'utf8'); } catch {}
  const cacheLines = log.split('\n').filter((l) => /cache|disk_cache|ERR_|net_error/i.test(l)).slice(0, 6);
  return { status: r.status, out: (r.stdout + r.stderr).split('\n').filter((l) => /Error|Rendered/.test(l)).slice(0, 2).join(' | ').slice(0, 220), cacheLines };
};
const tree = () => {
  const out = [];
  const walk = (d, depth) => { let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { out.push(`${d}: ${e.code}`); return; }
    for (const e of ents) { const p = path.join(d, e.name); let extra = ''; try { const st = fs.lstatSync(p); extra = st.isSymbolicLink() ? ' (link)' : e.isDirectory() ? '/' : ` ${st.size}`; } catch {} if (depth < 3) out.push('  '.repeat(depth) + e.name + extra); if (e.isDirectory() && depth < 3) walk(p, depth + 1); } };
  walk(cache, 0);
  return out.slice(0, 40).join('\n');
};
const show = (name, r) => { console.log(`STEP ${name}: exit ${r.status} ${r.out}`); for (const l of r.cacheLines) console.log('    log: ' + l.slice(0, 200)); };
show('1 fresh cache, good page', render(`${base}/ok`));
show('2 good page again', render(`${base}/ok`));
show('3 page that hangs, --load-timeout 900', render(`${base}/hang`, ['--load-timeout', '900']));
show('4 good page after the hung one', render(`${base}/ok`));
show('5 good page again', render(`${base}/ok`));
console.log('CACHE TREE after step 5:\n' + tree());
for (const f of fs.readdirSync(cache).filter((n) => /^set-\d+$/.test(n))) { try { fs.renameSync(path.join(cache, f), path.join(cache, f + '.moved')); console.log(`rename ${f}: ok`); } catch (e) { console.log(`rename ${f}: ${e.code}`); } }
show('6 good page after moving the cache sets away', render(`${base}/ok`));
srv.close();
