#!/usr/bin/env node
// Runs the test suite: first everything in parallel, then the tests that measure time (timed() in
// test/parts.mjs) one at a time, because they fail when the machine is busy.
//
//   node scripts/test.mjs [--shard=2/3] [--tap=<name>] [test files] [options of node --test]
//
// --shard runs one of n parts, so CI can spread the suite over n machines.
// --tap also writes <name>-1.tap and <name>-2.tap, which scripts/ci-annotate.mjs reads.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let shard = '1/1';
let tap = '';
let files = [];
const options = [];
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--shard=')) shard = arg.slice('--shard='.length);
  else if (arg.startsWith('--tap=')) tap = arg.slice('--tap='.length);
  else if (arg.endsWith('.test.mjs')) files.push(arg);
  else options.push(arg);
}
if (files.length === 0) files = fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => `test/${f}`);

function run(part, timing, chosen, extra) {
  if (chosen.length === 0) return 0;
  const reporters = tap
    ? ['--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap', `--test-reporter-destination=${tap}-${part}.tap`]
    : [];
  const r = spawnSync(process.execPath, ['--test', ...reporters, ...extra, ...options, ...chosen], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, SEEK2MP4_TEST_SHARD: shard, SEEK2MP4_TEST_TIMING: timing }
  });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

const withTimed = files.filter((f) => /^\s*timed\(/m.test(fs.readFileSync(path.resolve(root, f), 'utf8')));
const all = run(1, 'skip', files, []);
console.log('\nTests that measure time, one at a time:');
const alone = run(2, 'only', withTimed, ['--test-concurrency=1']);
process.exit(all || alone);
