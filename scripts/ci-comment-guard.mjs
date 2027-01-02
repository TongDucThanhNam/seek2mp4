#!/usr/bin/env node
// Answers an issue, pull request text or comment that tells readers to download and run something, so that
// the next reader sees a warning. A comment by someone who never contributed here is hidden as well; the
// maintainer can show it again. Run by .github/workflows/comment-guard.yml.
//
//   node scripts/ci-comment-guard.mjs [--dry-run]     needs gh, GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GH_TOKEN
//
// The text comes from strangers. It is only read from the event file and matched: it never reaches a
// shell, a log line that GitHub interprets, or the answer.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { findUnsafe } from './unsafe-commands.mjs';

const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** What to do about a GitHub event: null, or { number, key, hide, what }. */
export function decide(event) {
  const thing = event.comment || event.issue || event.pull_request;
  const number = (event.issue || event.pull_request)?.number;
  if (!thing || !Number.isInteger(number) || TRUSTED.has(thing.author_association) || thing.user?.type === 'Bot') return null;
  const found = findUnsafe(`${event.comment ? '' : thing.title || ''}\n${thing.body || ''}`);
  if (found.length === 0) return null;
  return {
    number,
    key: event.comment ? `comment-${thing.id}` : `text-${number}`,
    hide: event.comment && thing.author_association !== 'CONTRIBUTOR' ? thing.node_id : null,
    what: [...new Set(found.map((f) => f.what))]
  };
}

export function answer(d, repo) {
  return [
    `<!-- comment-guard:${d.key} -->`,
    `**Please do not run the command or open the download in the ${d.key.startsWith('comment') ? 'comment above' : 'text of this page'}.** An automatic check found that it ${d.what.join(', and that it ')}.`,
    '',
    `Attackers post "fixes" like this in the issues of many projects to install password stealers. seek2mp4 is only ever fixed by a new version on npm, and its maintainer never asks you to run something from another site: [SECURITY.md](https://github.com/${repo}/blob/main/SECURITY.md#commands-in-issues-and-comments).`,
    '',
    'The check can be wrong. If this is harmless, there is nothing you need to do: the maintainer will look at it.'
  ].join('\n');
}

function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const d = decide(JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')));
  if (!d) return console.log('Nothing to warn about.');
  console.log(`Warning on #${d.number} (${d.key}): ${d.what.join('; ')}`);
  if (process.argv.includes('--dry-run')) return;
  const gh = (args, input) => execFileSync('gh', ['api', ...args], { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  // Once for each text, also when it is edited again.
  const seen = gh([`repos/${repo}/issues/${d.number}/comments?per_page=100`, '--paginate', '--jq', '.[] | select(.user.type == "Bot") | .body']);
  if (!seen.includes(`<!-- comment-guard:${d.key} -->`)) {
    gh([`repos/${repo}/issues/${d.number}/comments`, '--input', '-'], JSON.stringify({ body: answer(d, repo) }));
  }
  if (d.hide) {
    gh(['graphql', '--input', '-'], JSON.stringify({
      query: 'mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: SPAM }) { minimizedComment { isMinimized } } }',
      variables: { id: d.hide }
    }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
