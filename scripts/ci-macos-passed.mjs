#!/usr/bin/env node
// Has this code already passed on macOS? Then a nightly run or a release need not wait for a Mac again.
//
//   node scripts/ci-macos-passed.mjs [commit]      needs gh, GITHUB_REPOSITORY and GH_TOKEN
//
// Yes when the last commits of main that passed the macOS workflow differ from this one only in files
// no test reads, or in the version number: what a release commit changes. Writes passed=true to
// $GITHUB_OUTPUT. Any doubt means no.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const NOT_TESTED = /^(docs|assets|\.github)\/|^[^/]+\.md$/;
const VERSION_LINE = /^[+-]\s*"version": "\d+\.\d+\.\d+[^"]*",?\s*$/;

/** The files (as GitHub's compare API lists them) that could change a test's result. */
export function filesThatMatter(files) {
  return files.filter((f) => {
    if ([f.filename, f.previous_filename].filter(Boolean).every((n) => NOT_TESTED.test(n))) return false;
    if (f.filename !== 'package.json' && f.filename !== 'package-lock.json') return true;
    const changed = (f.patch || '').split('\n').filter((l) => /^[+-]/.test(l));
    // package.json holds one version, the lock file the same one twice; more would be a dependency.
    return changed.length === 0 || changed.length > (f.filename === 'package.json' ? 2 : 4) || !changed.every((l) => VERSION_LINE.test(l));
  }).map((f) => f.filename);
}

function main() {
  const repo = process.env.GITHUB_REPOSITORY, head = process.argv[2] || process.env.GITHUB_SHA;
  const api = (what) => JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${what}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  const runs = api('actions/workflows/macos.yml/runs?branch=main&status=success&per_page=20').workflow_runs.filter((r) => r.event !== 'pull_request');
  for (const sha of [...new Set(runs.map((r) => r.head_sha))].slice(0, 5)) {
    // A nightly run that found nothing new passes too; the run that tested the code is further down.
    const tested = runs.some((r) => r.head_sha === sha && api(`actions/runs/${r.id}/jobs`).jobs.some((j) => j.name.startsWith('Test (macOS') && j.conclusion === 'success'));
    if (!tested) continue;
    const diff = sha === head ? { status: 'identical', files: [] } : api(`compare/${sha}...${head}`);
    // The API lists at most 300 files.
    const matter = ['identical', 'ahead'].includes(diff.status) && diff.files.length < 300 ? filesThatMatter(diff.files) : ['(not a later commit, or too many files)'];
    console.log(`${sha.slice(0, 7)} passed on macOS; since then ${matter.length ? `${matter.slice(0, 5).join(', ')} changed` : 'nothing that a test reads has changed'}.`);
    if (matter.length === 0) return true;
  }
  console.log('This code has not passed on macOS yet.');
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let passed = false;
  // A failure here must not stop a release: it only means that the tests run.
  try { passed = main(); } catch (err) { console.log(`Could not look it up, so the tests run: ${err.message}`); }
  if (passed && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'passed=true\n');
}
