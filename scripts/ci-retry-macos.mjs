#!/usr/bin/env node
// Starts a run's macOS job again when GitHub had no Mac free, up to three times. Such a job ends as
// cancelled after 15 minutes without running a step. A run with a failed test is left alone.
//
//   node scripts/ci-retry-macos.mjs <run id> [--dry-run]     needs gh, GITHUB_REPOSITORY and GH_TOKEN
//
// It waits for each new attempt itself: what a workflow starts with GITHUB_TOKEN sends no event that
// would start .github/workflows/macos-retry.yml a second time.
import { execFileSync } from 'node:child_process';

const [run, flag] = process.argv.slice(2);
const repo = process.env.GITHUB_REPOSITORY;
if (!/^\d+$/.test(run || '') || !repo) throw new Error('usage: GITHUB_REPOSITORY=owner/name node scripts/ci-retry-macos.mjs <run id> [--dry-run]');
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const api = (what) => JSON.parse(gh('api', `repos/${repo}/${what}`));
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

function gotNoMachine() {
  const { jobs } = api(`actions/runs/${run}/jobs?per_page=100`);
  const failed = jobs.filter((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out');
  if (failed.length > 0) {
    console.log(`Left alone: ${failed.map((j) => j.name).join(', ')} failed.`);
    return false;
  }
  // Someone who cancels a waiting job leaves no steps either, but not this message.
  const waiting = jobs.filter((j) => j.conclusion === 'cancelled' && j.steps.length === 0
    && api(`check-runs/${j.id}/annotations`).some((a) => a.message.includes('not acquired by Runner')));
  console.log(waiting.length > 0 ? `No machine for: ${waiting.map((j) => j.name).join(', ')}` : 'No job was left without a machine.');
  return waiting.length > 0;
}

for (let again = 1; again <= 3 && gotNoMachine(); again++) {
  console.log(`Starting it again (${again} of 3).`);
  if (flag === '--dry-run') break;
  gh('run', 'rerun', run, '--failed', '--repo', repo);
  do await sleep(60); while (api(`actions/runs/${run}`).status !== 'completed');
}
