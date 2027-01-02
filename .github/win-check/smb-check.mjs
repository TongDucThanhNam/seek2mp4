// Temporary check (not for merging): does a page reach a network share? The share is the runner's own
// admin share (\\127.0.0.1\C$), so the only SMB server involved is this machine.
// Usage: node smb-check.mjs <seek2mp4 root> <label>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const [root, label] = process.argv.slice(2);
const shareDir = 'C:\\s2m-smb';
const work = path.join(process.env.RUNNER_TEMP || 'D:\\tmp', `smb-${label.replace(/\W+/g, '-')}`);
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(shareDir, { recursive: true });
fs.writeFileSync(path.join(shareDir, 'secret.txt'), 'SMBSECRET');
fs.writeFileSync(path.join(shareDir, 'page.html'), '<!doctype html><body style="background:#0f0"><script>window.seek=()=>{}</script></body>');
spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=1', path.join(shareDir, 'tone.wav')]);
const unc = '\\\\127.0.0.1\\C$\\s2m-smb';
const uncUrl = 'file://127.0.0.1/C$/s2m-smb';
const smb = () => {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', "(Get-SmbConnection -ErrorAction SilentlyContinue | Where-Object { $_.ServerName -eq '127.0.0.1' } | Measure-Object).Count"], { encoding: 'utf8' });
  return Number(String(r.stdout).trim()) || 0;
};
const drop = () => spawnSync('powershell', ['-NoProfile', '-Command', "Get-SmbConnection -ErrorAction SilentlyContinue | Where-Object { $_.ServerName -eq '127.0.0.1' } | ForEach-Object { net use \\\\127.0.0.1\\$($_.ShareName) /delete /y 2>$null }; Start-Sleep 1"], { encoding: 'utf8' });

const results = [];
const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { results.push(b); res.end('ok'); }); });
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const report = `http://127.0.0.1:${srv.address().port}/r`;

fs.mkdirSync(path.join(work, 'proj'), { recursive: true });
fs.writeFileSync(path.join(work, 'proj', 'package.json'), '{}');
let linkMade = 'yes';
try { fs.symlinkSync(`${unc}\\secret.txt`, path.join(work, 'proj', 'link.txt')); } catch (e) { linkMade = e.code; }
try { fs.symlinkSync(unc, path.join(work, 'proj', 'dirlink'), 'junction'); } catch (e) { linkMade += '/junction ' + e.code; }
const page = path.join(work, 'proj', 'index.html');
fs.writeFileSync(page, `<!doctype html><body style="margin:0;background:#00f"><script>
  const get = (u) => fetch(u).then((r) => r.text(), (e) => 'ERR');
  const frame = (u) => new Promise((done) => { const f = document.createElement('iframe'); f.src = u; f.onload = () => { let t = null; try { t = f.contentDocument.body.textContent; } catch {} done(t || 'EMPTY'); }; f.onerror = () => done('ERR'); document.body.appendChild(f); setTimeout(() => done('TIMEOUT'), 5000); });
  const media = (u) => new Promise((done) => { const a = new Audio(); a.oncanplay = () => done('LOADED'); a.onerror = () => done('ERR'); a.src = u; setTimeout(() => done('TIMEOUT'), 5000); });
  const worker = (u) => new Promise((done) => { const w = new Worker(URL.createObjectURL(new Blob(['fetch(' + JSON.stringify(u) + ').then((r) => r.text(), () => "ERR").then(postMessage)']))); w.onmessage = (e) => done(e.data); w.onerror = () => done('ERR'); });
  window.ready = (async () => {
    const r = {
      fetchUrl: await get(${JSON.stringify(uncUrl + '/secret.txt')}),
      fetchBackslash: await get(${JSON.stringify(unc + '\\secret.txt')}),
      fetchSlashes: await get('//127.0.0.1/C$/s2m-smb/secret.txt'),
      fetchLink: await get('link.txt'),
      fetchJunction: await get('dirlink/secret.txt'),
      iframe: await frame(${JSON.stringify(uncUrl + '/secret.txt')}),
      worker: await worker(${JSON.stringify(uncUrl + '/secret.txt')}),
      audio: await media(${JSON.stringify(uncUrl + '/tone.wav')}),
    };
    await fetch(${JSON.stringify(report)}, { method: 'POST', body: JSON.stringify(r) });
  })();
</script></body>`);
// A HyperFrames page with a sound on the share: --audio auto makes seek2mp4 read it.
const hf = path.join(work, 'proj', 'hf.html');
fs.writeFileSync(hf, `<!doctype html><html><body><div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="160" data-height="90"><audio src="${unc}\\tone.wav" data-start="0" data-duration="1"></audio><div style="width:160px;height:90px;background:#0a0"></div></div></body></html>`);

const cli = (args) => spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'render', ...args, '--width', '160', '--height', '90', '--fps', '10', '--duration', '1', '--allow-static', '--workers', '1'], { encoding: 'utf8', timeout: 180000, env: { ...process.env, SEEK2MP4_SKIP_SETUP_CHECK: '1' } });
const lines = (r) => (r.stdout + r.stderr).split('\n').filter((l) => /network share|warning|Error|error/i.test(l) && !/hardware H.264/.test(l)).slice(0, 6).map((l) => '      ' + l.trim().slice(0, 240)).join('\n');

console.log(`[${label}] links made: ${linkMade}`);
for (const [name, args] of [['page, default', [page, '-o', path.join(work, 'a.mp4')]], ['page, --strict-files', [page, '-o', path.join(work, 'b.mp4'), '--strict-files']], ['entry on the share', [`${unc}\\page.html`, '-o', path.join(work, 'c.mp4')]], ['HyperFrames sound on the share, --audio auto', [hf, '-o', path.join(work, 'd.mp4'), '--audio', 'auto']]]) {
  drop();
  const before = smb();
  results.length = 0;
  const r = cli(args);
  await new Promise((res) => setTimeout(res, 500));
  const after = smb();
  console.log(`[${label}] ${name}: exit ${r.status}; SMB connections to 127.0.0.1 before ${before}, after ${after}; page saw ${results[0] ?? '(nothing)'}`);
  const l = lines(r); if (l) console.log(l);
}
srv.close();
