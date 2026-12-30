#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const vendorDir = path.join(root, 'vendor');
const srcDir = path.join(root, 'src');

fs.mkdirSync(vendorDir, { recursive: true });

// The versions of every library and of everything they need are fixed in libs/package-lock.json, with a hash for
// each: this runs in CI and in the release tests. No install script runs; esbuild works without its own.
for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(root, 'libs', f), path.join(vendorDir, f));

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
console.log('Installing pinned AI-page corpus libraries into bench/ai-pages/vendor/ ...');
execFileSync(npmCmd, ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
  cwd: vendorDir,
  stdio: 'inherit',
  shell: process.platform === 'win32'
});

const esbuildBin = path.join(vendorDir, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild');
const bundles = [
  ['b-react-framer.jsx', 'b-react-framer.bundle.js'],
  ['c-threejs.js', 'c-threejs.bundle.js'],
  ['e-pixi.js', 'e-pixi.bundle.js'],
  ['f-anime.js', 'f-anime.bundle.js']
];

const esbuildEnv = { ...process.env, NODE_PATH: path.join(vendorDir, 'node_modules') };
for (const [src, out] of bundles) {
  execFileSync(esbuildBin, [
    path.join(srcDir, src),
    '--bundle',
    '--format=iife',
    `--outfile=${path.join(vendorDir, out)}`
  ], {
    cwd: vendorDir,
    env: esbuildEnv,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
}

fs.copyFileSync(path.join(srcDir, 'd-lottie.json'), path.join(vendorDir, 'd-lottie.json'));
console.log('bench/ai-pages/vendor/ is ready.');
