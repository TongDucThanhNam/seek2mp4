#!/usr/bin/env node
// The rules of docs/security-standard.md that a machine can check in a pull request:
//
//   node scripts/check-pr.mjs <base commit> <head commit>
//
// Reads both commits from git and never runs or checks out the pull request's code. Run by
// .github/workflows/pr-rules.yml in main's version, and by release.yml on all changes since the last release.
// Exit code 1 for what may not be merged. Everything else worth a closer look is printed as a notice.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findUnsafe } from './unsafe-commands.mjs';

const WASM = 'electron/cpu-pack.wasm';
const WASM_SOURCE = /^native\/cpu-pack\/|^scripts\/build-cpu-wasm\.mjs$/;
const PROGRAMS = [
  ['a Windows program or DLL', (b) => b.toString('latin1', 0, 2) === 'MZ'],
  ['a Linux program or library', (b) => b.toString('latin1', 0, 4) === '\x7fELF'],
  ['a macOS program or library', (b) => ['cffaedfe', 'cefaedfe', 'feedfacf', 'feedface', 'cafebabe', 'cafebabf'].includes(b.toString('hex', 0, 4))],
  ['WebAssembly', (b) => b.toString('latin1', 0, 4) === '\0asm'],
  ['an archive', (b) => /^(?:PK[\x03\x05]|Rar!|7z\xbc\xaf|\x1f\x8b|BZh|\xfd7zXZ|!<arch>|MSCF|xar!)/.test(b.toString('latin1', 0, 8))]
];
const MEDIA = [
  [/\.png$/i, (b) => b.toString('hex', 0, 4) === '89504e47'],
  [/\.jpe?g$/i, (b) => b.toString('hex', 0, 3) === 'ffd8ff'],
  [/\.gif$/i, (b) => b.toString('latin1', 0, 4) === 'GIF8'],
  [/\.(?:webp|wav|avi)$/i, (b) => b.toString('latin1', 0, 4) === 'RIFF'],
  [/\.(?:mp4|m4a|mov|avif)$/i, (b) => b.toString('latin1', 4, 8) === 'ftyp'],
  [/\.(?:webm|mkv)$/i, (b) => b.toString('hex', 0, 4) === '1a45dfa3'],
  [/\.(?:woff2?|ttf|otf)$/i, (b) => /^(?:wOF[F2]|OTTO|true|\0\x01\0\0)/.test(b.toString('latin1', 0, 4))],
  [/\.(?:mp3|ogg|flac|aac)$/i, (b) => /^(?:ID3|OggS|fLaC|\xff[\xe0-\xff])/.test(b.toString('latin1', 0, 4))]
];
// A person reads these line by line before merging: they run on every user's machine, in CI, or tell
// coding agents what to do.
const SENSITIVE = [
  [/^\.github\//, 'runs in GitHub Actions, or sets the rules of this repository'],
  [/^scripts\//, 'runs in CI, in a release or on the machines of contributors'],
  [/^package(?:-lock)?\.json$|(?:^|\/)\.npmrc$/, 'decides what gets installed'],
  [/(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|SKILL)\.md$|^\.(?:claude|cursor|agents)\/|^skills\//, 'tells coding agents what to do'],
  [/^electron\/vendor\//, 'is minified code that nobody can review: rebuild it with scripts/build-hyperframes.mjs and compare'],
  [/^native\//, 'becomes native code on every user\'s machine'],
  [/^(?:SECURITY\.md|docs\/security-standard\.md)$/, 'is the security policy']
];
const MAX_MEDIA = 5 * 1024 * 1024;
// Text that shows one thing and runs another (Trojan Source). A byte order mark may start a file.
const HIDDEN = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069]|(?<!^)\ufeff/;

const json = (buf) => { try { return JSON.parse(buf.toString('utf8').replace(/^\ufeff/, '')); } catch { return null; } };

/**
 * `files`: [{ path, status: 'A' | 'M' | 'D' | ..., mode, read(), readBase(), added() }], where read() gives
 * the bytes after the change, readBase() those before it or null, and added() the added lines as text.
 */
export function checkFiles(files) {
  const errors = [], notices = [];
  const changed = files.map((f) => f.path);
  for (const f of files) {
    for (const [re, why] of SENSITIVE) if (re.test(f.path)) notices.push(`${f.path}: ${why}`);
    if (f.status === 'D') continue;
    if (f.mode === '120000' || f.mode === '160000') {
      errors.push(`${f.path}: a ${f.mode === '120000' ? 'symbolic link' : 'submodule'}. Add the files themselves.`);
      continue;
    }
    const data = f.read();
    const program = PROGRAMS.find(([, is]) => is(data));
    const media = MEDIA.find(([re]) => re.test(f.path));
    if (f.path === WASM && program?.[0] === 'WebAssembly') {
      if (!changed.some((p) => WASM_SOURCE.test(p))) errors.push(`${WASM}: changed without its source in native/cpu-pack/. CI builds it again and compares the bytes.`);
      continue;
    }
    if (program) {
      errors.push(`${f.path}: ${program[0]}. This repository takes the source and builds the binary in CI, because nobody can review a binary.`);
      continue;
    }
    if (media?.[1](data)) {
      if (data.length > MAX_MEDIA) notices.push(`${f.path}: ${(data.length / 1048576).toFixed(1)} MB stay in the history of every clone`);
      continue;
    }
    if (media || data.subarray(0, 8000).includes(0)) {
      errors.push(`${f.path}: ${media ? 'its content is not what its name says' : 'a binary file of an unknown kind'}. Only pictures, sound, video and fonts may be added as binaries.`);
      continue;
    }
    if (!f.path.startsWith('electron/vendor/') && HIDDEN.test(f.added())) {
      errors.push(`${f.path}: adds invisible or direction-changing characters, which can hide code from a reviewer. Write them as escapes (\\u200b).`);
    }
    // The detector itself and its tests have to spell these commands out.
    if (!/unsafe-commands\.mjs$|^test\/repo-rules\.test\.mjs$/.test(f.path)) {
      for (const u of findUnsafe(f.added())) notices.push(`${f.path}: adds text that ${u.what}`);
    }
    if (!/^(?:scripts\/check-pr\.mjs|test\/repo-rules\.test\.mjs)$/.test(f.path) && /\b0x07230203\b/i.test(f.added())) {
      notices.push(`${f.path}: embeds SPIR-V bytecode (0x07230203); verify it reproduces from shader source`);
    }
    if (path.basename(f.path) === '.npmrc') {
      errors.push(`${f.path}: .npmrc files are not allowed in this repository (they can change registry or script-shell)`);
    }
    if (path.basename(f.path) === 'package.json') {
      const now = json(data), before = json(f.readBase() || Buffer.from('{}')) || {};
      if (!now) errors.push(`${f.path}: not valid JSON`);
      for (const s of ['preinstall', 'install', 'postinstall', 'prepack', 'postpack', 'prepublish', 'prepublishOnly']) {
        if (now?.scripts?.[s] && now.scripts[s] !== before.scripts?.[s]) errors.push(`${f.path}: "${s}" would run automatically during install, pack or publish`);
      }
      for (const s of ['prepare', 'preprepare', 'postprepare']) {
        if (now?.scripts?.[s] && now.scripts[s] !== before.scripts?.[s]) notices.push(`${f.path}: script "${s}" runs on git install/build`);
      }
      for (const kind of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies', 'bundleDependencies', 'bundledDependencies']) {
        for (const name of Object.keys(now?.[kind] || {})) {
          if (now[kind][name] !== before[kind]?.[name]) notices.push(`${f.path}: ${kind} ${name} ${before[kind]?.[name] || '(new)'} -> ${now[kind][name]}`);
        }
      }
    }
    if (path.basename(f.path) === 'package-lock.json') {
      const lock = json(data);
      if (!lock?.packages) errors.push(`${f.path}: not a lock file that npm 7 or later wrote`);
      for (const [name, p] of Object.entries(lock?.packages || {})) {
        if (!name || p.link) continue;
        if (!/^https:\/\/registry\.npmjs\.org\//.test(p.resolved || '')) errors.push(`${f.path}: ${name} does not come from registry.npmjs.org`);
        else if (!/^sha512-/.test(p.integrity || '')) errors.push(`${f.path}: ${name} has no sha512 hash`);
      }
    }
  }
  return { errors, notices };
}

function changedFiles(base, head) {
  const git = (...args) => {
    const r = spawnSync('git', args, { maxBuffer: 1024 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
    return r.stdout;
  };
  const from = git('merge-base', base, head).toString().trim();
  const parts = git('diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', from, head).toString('utf8').split('\0');
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, mode, oldId, id, status] = parts[i].slice(1).split(' ');
    const file = parts[i + 1];
    files.push({
      path: file, status: status[0], mode,
      read: () => git('cat-file', 'blob', id),
      readBase: () => (/^0+$/.test(oldId) ? null : git('cat-file', 'blob', oldId)),
      added: () => git('diff-tree', '-p', '-U0', '--no-renames', '--text', '--no-ext-diff', '--no-textconv', from, head, '--', `:(literal)${file}`).toString('utf8')
        .split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n')
    });
  }
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head] = process.argv.slice(2);
  if (![base, head].every((c) => /^[0-9a-f]{40}$/.test(c || ''))) {
    console.error('usage: node scripts/check-pr.mjs <base commit> <head commit>   (full hashes)');
    process.exit(2);
  }
  const { errors, notices } = checkFiles(changedFiles(base, head));
  // A file name is a stranger's text: without line breaks and "::" GitHub cannot take it for a command.
  const safe = (s) => s.replace(/[\x00-\x1f\x7f]/g, '?').replace(/::/g, ': :').replace(/%/g, '%25');
  const ci = process.env.GITHUB_ACTIONS === 'true';
  for (const n of notices) console.log(ci ? `::notice title=Read this closely::${safe(n)}` : `look  ${safe(n)}`);
  for (const e of errors) console.log(ci ? `::error title=Not allowed in this repository::${safe(e)}` : `FAIL  ${safe(e)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const list = (title, items) => (items.length ? `### ${title}\n\n${items.map((x) => `- ${safe(x).replace(/[<>&`[\]!*_|]/g, '\\$&')}`).join('\n')}\n\n` : '');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, list('Not allowed', errors) + list('Read these closely', notices) || 'Nothing to report.\n');
  }
  console.log(errors.length ? `${errors.length} problem(s). The rules: docs/security-standard.md` : 'The rules of docs/security-standard.md that a script can check are kept.');
  process.exit(errors.length ? 1 : 0);
}
