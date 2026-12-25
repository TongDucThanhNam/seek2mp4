#!/usr/bin/env node
// Turns failed tests in a node:test TAP file into GitHub Actions error annotations, so a failure
// shows its test name and message on the run page (and through the checks API) without opening
// the log.  Usage: node scripts/ci-annotate.mjs <results.tap> [more.tap]
import fs from 'node:fs';

const files = process.argv.slice(2);
const missing = files.filter((f) => !fs.existsSync(f));
if (files.length === 0 || missing.length > 0) {
  console.log(`::error title=Tests::no TAP results at ${missing.join(', ') || '(none)'}; the test run did not start or crashed`);
}

const esc = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const lines = files.filter((f) => !missing.includes(f)).flatMap((f) => fs.readFileSync(f, 'utf8').split(/\r?\n/));

/** The YAML diagnostic block after a test line: `---` ... `...`, at a deeper indent. */
function diagnostics(start, indent) {
  const out = {};
  if (!/^\s*---\s*$/.test(lines[start + 1] || '')) return out;
  let key = null;
  for (let i = start + 2; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*\.\.\.\s*$/.test(l)) break;
    const m = /^(\s*)([A-Za-z]+):\s?(.*)$/.exec(l);
    if (m && m[1].length <= indent + 2) {
      key = m[2];
      const v = m[3].trim();
      out[key] = /^[|>][-+]?$/.test(v) ? '' : v.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
    } else if (key) {
      out[key] += (out[key] ? '\n' : '') + l.trim();
    }
  }
  return out;
}

let count = 0;
lines.forEach((line, i) => {
  const m = /^(\s*)not ok \d+ - (.*?)(\s+#.*)?$/.exec(line);
  if (!m) return;
  const d = diagnostics(i, m[1].length);
  // A suite fails because a test inside it failed; that test gets its own annotation.
  if (d.failureType === 'subtestsFailed') return;
  // The line that failed, when the error came through the test file. A test that test/parts.mjs chose
  // for a shard has that file as its location, which says nothing.
  const loc = /([^\s()]+\.test\.mjs):(\d+):\d+/.exec(d.stack || '') || /([^\s()]+\.test\.mjs):(\d+):\d+/.exec(d.location || '');
  const props = [`title=${escProp(m[2])}`];
  if (loc) {
    const rel = loc[1].replace(/^file:\/\//, '').replace(/\\/g, '/').replace(new RegExp(`^${process.cwd().replace(/\\/g, '/')}/`), '');
    props.push(`file=${escProp(rel)}`, `line=${loc[2]}`);
  }
  const msg = (d.error || d.failureType || 'failed').split('\n').slice(0, 20).join('\n');
  console.log(`::error ${props.join(',')}::${esc(msg)}`);
  count++;
});
if (!count && missing.length < files.length) console.log('::error title=Tests::the test run failed but its TAP output has no failed test (crash or timeout?)');
