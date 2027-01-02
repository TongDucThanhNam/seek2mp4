#!/usr/bin/env node
// Release checks for seek2mp4, used by .github/workflows/release.yml and runnable by hand.
//
//   node scripts/release-check.mjs plan                 decide what the release job must do
//   node scripts/release-check.mjs verify [--no-smoke]  check the package that `npm publish` would upload
//   node scripts/release-check.mjs notes <out.md>       write this version's CHANGELOG section
//
// plan prints JSON and, inside GitHub Actions, writes `version`, `publish` and `tag` to $GITHUB_OUTPUT:
//   publish=true  this version is not on npm yet
//   tag=true      the git tag v<version> does not exist on origin yet
// Both are decided separately, so a run that published but failed before tagging is finished by the
// next run instead of being skipped.
//
// verify fails (exit 1) on the first problem; every check prints one line.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;

// Files a working install needs on every platform. A missing one has broken a release before it
// reached a user only if this list says so, so keep it in step with what the runtime loads.
const REQUIRED_FILES = [
  'package.json', 'README.md', 'LICENSE', 'NOTICE',
  'dist/cli.js', 'dist/index.js', 'dist/index.d.ts', 'dist/env.js', 'dist/pool.js', 'dist/setup.js',
  'electron/worker.cjs', 'electron/preload.cjs', 'electron/cpu-acc.cjs', 'electron/cpu-pack.wasm', 'electron/shm-frames.cjs', 'electron/animated-image.cjs',
  'electron/native-acc.cjs', 'electron/gpu-caps.cjs', 'electron/virtual-time.cjs', 'electron/acc.html',
  'native/seek2mp4_gpu.node',
  'examples/dom-motion.html',
  'skills/seek2mp4/SKILL.md'
];
// Never published: sources of truth that are not needed at run time, and anything secret-shaped.
const FORBIDDEN = [/^src\//, /^test\//, /^bench\//, /^docs\//, /^\.github\//, /(^|\/)\.env/, /\.npmrc$/, /\.pem$/, /\.key$/, /^scripts\/(?!bench\.mjs$)/];
const MAX_PACKED_BYTES = 5 * 1024 * 1024;

const log = (ok, msg) => console.log(`${ok ? 'ok  ' : 'FAIL'}  ${msg}`);
function fail(msg) {
  log(false, msg);
  // In GitHub Actions, also as an error annotation: readable on the run page and through the checks API.
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log(`::error title=release-check::${msg.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
  }
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, shell: process.platform === 'win32' && cmd.endsWith('.cmd'), ...opts });
  if (r.error) throw r.error;
  return r;
}

/** The CHANGELOG.md section for `v`: the lines after `## <v>` (optionally ` - date`) up to the next `## `. */
function changelogSection(text, v) {
  const lines = text.split(/\r?\n/);
  const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const head = new RegExp(`^## \\[?${esc}\\]?(\\s|$)`);
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}

/** 'published' | 'absent', from the registry; throws on anything else (network, auth) so a release never guesses. */
function npmState(name, v) {
  const r = run(NPM, ['view', `${name}@${v}`, 'version', '--json'], { cwd: os.tmpdir() });
  const out = (r.stdout || '').trim();
  if (r.status === 0) {
    if (!out) return 'absent'; // npm prints nothing for a missing version of an existing package
    const got = JSON.parse(out);
    if (got === v || (Array.isArray(got) && got.includes(v))) return 'published';
    throw new Error(`npm view ${name}@${v} returned ${out}`);
  }
  if (/E404|404 Not Found|is not in this registry/i.test((r.stderr || '') + out)) return 'absent';
  throw new Error(`npm view ${name}@${v} failed (exit ${r.status}): ${(r.stderr || out).slice(0, 400)}`);
}

/** The commit the tag points at on origin (peeled for annotated tags), or '' when there is no such tag. */
function tagCommit(tag) {
  const r = run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { cwd: ROOT });
  if (r.status !== 0) throw new Error(`git ls-remote failed (exit ${r.status}): ${(r.stderr || '').slice(0, 400)}`);
  const refs = Object.fromEntries(r.stdout.trim().split('\n').filter(Boolean).map((l) => l.split('\t').reverse()));
  return refs[`refs/tags/${tag}^{}`] || refs[`refs/tags/${tag}`] || '';
}

/** The git commit npm recorded for a published version (gitHead), or '' if it has none. */
function npmGitHead(name, v) {
  const r = run(NPM, ['view', `${name}@${v}`, 'gitHead', '--json'], { cwd: os.tmpdir() });
  if (r.status !== 0 || !r.stdout.trim()) return '';
  const head = JSON.parse(r.stdout);
  return typeof head === 'string' && /^[0-9a-f]{40}$/.test(head) ? head : '';
}

function setOutput(values) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  fs.appendFileSync(file, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(''));
}

function plan() {
  const head = process.env.GITHUB_SHA || run('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).stdout.trim();
  const state = npmState(pkg.name, version);
  const tagSha = tagCommit(`v${version}`);
  const publish = state === 'absent';
  // A tag that already names this version must be the commit being published, or the release
  // would put one commit on npm and another under the tag.
  if (publish && tagSha && tagSha !== head) {
    fail(`tag v${version} already points at ${tagSha}, not at ${head}: bump the version or move the tag`);
  }
  // The commit to tag: this one when it is published now, else the one npm recorded for the version.
  const target = publish ? head : (tagSha ? '' : npmGitHead(pkg.name, version));
  const result = { name: pkg.name, version, head, npm: state, publish, tag: !tagSha, target, prerelease: version.includes('-') };
  console.log(JSON.stringify(result));
  if (!publish && !tagSha && !target) console.log(`warning: ${version} is on npm without a gitHead, so no tag is created`);
  setOutput({ version, publish: String(publish), tag: String(result.tag), target, prerelease: String(result.prerelease) });
}

function checkMetadata() {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail(`package.json version "${version}" is not semver`);
  log(true, `version ${version}`);

  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  if (lock.version !== version || lock.packages?.['']?.version !== version) {
    fail(`package-lock.json says ${lock.version} / ${lock.packages?.['']?.version}, package.json says ${version}: run npm install --package-lock-only`);
  }
  log(true, 'package-lock.json matches');

  // 0.1.x shipped with "os": ["win32"], which made npm refuse to install on Linux and macOS.
  if (pkg.os || pkg.cpu) fail(`package.json restricts platforms (os=${JSON.stringify(pkg.os)} cpu=${JSON.stringify(pkg.cpu)}); the CPU backend runs everywhere`);
  log(true, 'no os/cpu restriction');

  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  const notes = changelogSection(changelog, version);
  if (!notes) fail(`CHANGELOG.md has no non-empty "## ${version}" section`);
  log(true, `CHANGELOG.md has ${version} (${notes.split('\n').length} lines)`);
}

function packTarball(dest) {
  // npm pack runs `prepare` (the TypeScript build), so dist/ in the tarball is what src/ compiles to.
  const r = run(NPM, ['pack', '--json', '--pack-destination', dest], { cwd: ROOT });
  if (r.status !== 0) fail(`npm pack failed: ${(r.stderr || '').slice(0, 800)}`);
  const info = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')))[0];
  return { file: path.join(dest, info.filename), info };
}

// native/seek2mp4_gpu.node is not committed: the release workflow builds it on a Windows runner
// (build-windows-native.yml) and puts it here before this check. A release without it would lose the
// Windows GPU path, so it has to be there and has to be an x64 Windows DLL.
function checkNativeAddon() {
  const file = path.join(ROOT, 'native', 'seek2mp4_gpu.node');
  if (!fs.existsSync(file)) {
    fail('native/seek2mp4_gpu.node is missing. In the release workflow the windows-native job builds it; locally, build it on Windows with npm run build:native');
  }
  const buf = fs.readFileSync(file);
  const pe = buf.length > 0x40 ? buf.readUInt32LE(0x3c) : 0;
  if (buf.toString('latin1', 0, 2) !== 'MZ' || pe + 6 > buf.length || buf.toString('latin1', pe, pe + 4) !== 'PE\0\0' || buf.readUInt16LE(pe + 4) !== 0x8664) {
    fail('native/seek2mp4_gpu.node is not an x64 Windows DLL');
  }
  log(true, `native/seek2mp4_gpu.node: x64 DLL, ${(buf.length / 1024).toFixed(0)} KB, sha256 ${crypto.createHash('sha256').update(buf).digest('hex')}`);
}

function checkContents(info) {
  const files = info.files.map((f) => f.path.replace(/\\/g, '/'));
  const missing = REQUIRED_FILES.filter((f) => !files.includes(f));
  if (missing.length) fail(`tarball is missing ${missing.join(', ')}`);
  const forbidden = files.filter((f) => FORBIDDEN.some((re) => re.test(f)));
  if (forbidden.length) fail(`tarball contains files that must not ship: ${forbidden.join(', ')}`);
  if (info.size > MAX_PACKED_BYTES) fail(`tarball is ${info.size} bytes, more than ${MAX_PACKED_BYTES}`);
  log(true, `tarball ${info.filename}: ${files.length} files, ${(info.size / 1024).toFixed(0)} KB packed`);

}

function frameCount(ffprobe, file) {
  const r = run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=codec_name,width,height,nb_read_frames', '-of', 'json', file]);
  if (r.status !== 0) fail(`ffprobe ${file}: ${r.stderr}`);
  return JSON.parse(r.stdout).streams[0];
}

function smoke(tarball) {
  // Install the tarball like a user would, in an empty project, then setup + render through the
  // installed bin (shebang, executable bit and the files list all have to be right for this to work).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-release-'));
  // Keep the throwaway install's setup state (one file per install folder) out of the user's state folder.
  const stateDir = path.join(dir, 'state');
  const env = { ...process.env, XDG_STATE_HOME: stateDir, ...(process.platform === 'win32' ? { LOCALAPPDATA: stateDir } : {}) };
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'release-smoke', private: true }));
    const inst = run(NPM, ['install', '--no-audit', '--no-fund', tarball], { cwd: dir });
    if (inst.status !== 0) fail(`npm install of the tarball failed: ${(inst.stderr || '').slice(-1500)}`);
    log(true, 'tarball installs into an empty project');

    const bin = path.join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'seek2mp4.cmd' : 'seek2mp4');
    const v = run(bin, ['--version'], { cwd: dir, env });
    if (v.status !== 0 || v.stdout.trim() !== version) fail(`installed bin --version printed "${v.stdout.trim()}" (exit ${v.status}), expected ${version}`);
    log(true, `installed bin reports ${version}`);

    const setup = run(bin, ['setup', '--json'], { cwd: dir, env });
    let report;
    try { report = JSON.parse(setup.stdout); } catch { fail(`setup --json printed no JSON (exit ${setup.status}): ${(setup.stderr || '').slice(-1500)}`); }
    const bad = report.checks.filter((c) => c.status === 'fail');
    if (!report.ok || setup.status !== 0 || bad.length) fail(`setup failed: ${JSON.stringify(bad.length ? bad : report.checks)}`);
    log(true, `setup passes (${report.checks.map((c) => `${c.id}:${c.status}`).join(' ')})`);

    const entry = path.join(dir, 'node_modules', 'seek2mp4', 'examples', 'dom-motion.html');
    const out = path.join(dir, 'smoke.mp4');
    const r = run(bin, ['render', entry, '-o', out, '--width', '540', '--height', '960', '--fps', '30', '--duration', '1'], { cwd: dir, env });
    if (r.status !== 0) fail(`render failed (exit ${r.status}): ${(r.stderr || '').slice(-1500)}`);
    const ffmpeg = report.checks.find((c) => c.id === 'ffmpeg')?.detail?.split('\n')[0];
    const ffprobe = ffmpeg && fs.existsSync(ffmpeg) ? path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe') : 'ffprobe';
    const s = frameCount(ffprobe, out);
    if (s.codec_name !== 'h264' || s.width !== 540 || s.height !== 960 || Number(s.nb_read_frames) !== 30) {
      fail(`render output is ${JSON.stringify(s)}, expected h264 540x960 with 30 frames`);
    }
    log(true, 'installed package renders a 1 s clip: h264 540x960, 30 frames');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function verify(args) {
  checkMetadata();
  checkNativeAddon();
  const b = run(NPM, ['run', 'build'], { cwd: ROOT });
  if (b.status !== 0) fail(`build failed: ${b.stdout}${b.stderr}`);
  log(true, 'build');
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-pack-'));
  try {
    const { file, info } = packTarball(dest);
    checkContents(info);
    if (args.includes('--no-smoke')) log(true, 'smoke test skipped (--no-smoke)');
    else smoke(file);
  } finally {
    fs.rmSync(dest, { recursive: true, force: true });
  }
  console.log(`release checks passed for ${pkg.name}@${version}`);
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'plan') plan();
  else if (cmd === 'verify') verify(rest);
  else if (cmd === 'notes') {
    if (!rest[0]) fail('notes needs an output path');
    const notes = changelogSection(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), version);
    if (!notes) fail(`CHANGELOG.md has no "## ${version}" section`);
    fs.writeFileSync(rest[0], notes + '\n');
    log(true, `wrote ${version} notes to ${rest[0]}`);
  } else {
    console.error('usage: node scripts/release-check.mjs plan | verify [--no-smoke] | notes <out.md>');
    process.exit(2);
  }
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
