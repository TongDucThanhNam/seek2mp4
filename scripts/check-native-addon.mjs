// Checks a built native/seek2mp4_gpu.node: it loads in Node, exports every function that
// native/seek2mp4_gpu.cpp registers (export_fn calls) and nothing else, and, with --compare <file>,
// exports the same functions as another build. Also prints what the GPU probe answers on this machine.
//   node scripts/check-native-addon.mjs [--compare <other.node>]
// Windows only. Used by .github/workflows/build-windows-native.yml.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const addonPath = path.join(root, 'native', 'seek2mp4_gpu.node');
const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const compareIdx = argv.indexOf('--compare');
const comparePath = compareIdx >= 0 ? path.resolve(argv[compareIdx + 1] || '') : null;

function fail(msg) {
  console.error(`FAIL  ${msg}`);
  process.exit(1);
}
const ok = (msg) => console.log(`ok    ${msg}`);

if (process.platform !== 'win32') fail('this is a Windows addon; run the check on Windows');
if (!fs.existsSync(addonPath)) fail(`${path.relative(root, addonPath)} is missing: run npm run build:native`);

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const buf = fs.readFileSync(addonPath);
const pe = buf.readUInt32LE(0x3c);
if (buf.toString('latin1', 0, 2) !== 'MZ' || buf.toString('latin1', pe, pe + 4) !== 'PE\0\0' || buf.readUInt16LE(pe + 4) !== 0x8664) {
  fail('not an x64 Windows DLL');
}
ok(`x64 DLL, ${buf.length} bytes, sha256 ${sha(addonPath)}`);

const source = fs.readFileSync(path.join(root, 'native', 'seek2mp4_gpu.cpp'), 'utf8');
const declared = [...source.matchAll(/export_fn\(env, exports, "(\w+)"/g)].map((m) => m[1]).sort();
if (declared.length === 0) fail('found no export_fn calls in native/seek2mp4_gpu.cpp');

const exportsOf = (file) => {
  const mod = require(file);
  const names = Object.keys(mod).sort();
  const notFns = names.filter((n) => typeof mod[n] !== 'function');
  if (notFns.length) fail(`${path.basename(file)} exports non-functions: ${notFns.join(', ')}`);
  return names;
};
const diff = (a, b) => ({ missing: b.filter((n) => !a.includes(n)), extra: a.filter((n) => !b.includes(n)) });

const built = exportsOf(addonPath);
{
  const d = diff(built, declared);
  if (d.missing.length || d.extra.length) fail(`exports differ from the source: missing ${d.missing.join(', ') || '-'}; extra ${d.extra.join(', ') || '-'}`);
  ok(`loads in Node ${process.version} and exports the ${built.length} functions the source declares`);
}

if (comparePath) {
  if (!fs.existsSync(comparePath)) fail(`--compare ${comparePath} does not exist`);
  // A different file name, so Windows loads it as its own module.
  const copy = path.join(path.dirname(comparePath), `compare-${process.pid}-${path.basename(comparePath)}`);
  fs.copyFileSync(comparePath, copy);
  const other = exportsOf(copy);
  const d = diff(built, other);
  if (d.missing.length || d.extra.length) fail(`exports differ from ${path.basename(comparePath)}: missing ${d.missing.join(', ') || '-'}; extra ${d.extra.join(', ') || '-'}`);
  ok(`same ${built.length} exports as ${path.basename(comparePath)} (sha256 ${sha(comparePath)})`);
}

// The GPU probe, in a child process: on a runner without a GPU this shows what the addon answers
// there. Informational only; the real check is npm test on a Windows machine with a GPU.
const probe = spawnSync(process.execPath, ['-e', `
  const a = require(${JSON.stringify(addonPath)});
  let nvenc; try { nvenc = a.hasNativeNvenc(); } catch (e) { nvenc = 'threw: ' + e.message; }
  let caps; try { caps = a.getGpuCapabilities(); } catch (e) { caps = 'threw: ' + e.message; }
  console.log(JSON.stringify({ hasNativeNvenc: nvenc, getGpuCapabilities: caps }));
`], { encoding: 'utf8', timeout: 60000 });
if (probe.status === 0) console.log(`info  GPU probe on this machine: ${probe.stdout.trim()}`);
else console.log(`info  GPU probe ended with ${probe.status ?? probe.signal}: ${(probe.stderr || '').trim().slice(-500)}`);
console.log('native addon checks passed');
