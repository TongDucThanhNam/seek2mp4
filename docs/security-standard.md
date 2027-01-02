# Security standard

seek2mp4 runs on the computers of everyone who types `npx seek2mp4`, without a sandbox around it. This page says what has to be true before code gets there. [SECURITY.md](../SECURITY.md) is the page for users: how to report a hole, and what to render.

A rule with a script behind it is marked **checked**. The others need a person.

## What we protect against

| Who | How they would reach users | What stops them |
| --- | --- | --- |
| Someone with a stolen GitHub session, a leaked token, or a coding agent that was talked into it | Push code, and let the release workflow publish it | The workflow can only stage. A person approves on npmjs.com with a second factor that GitHub does not hold |
| A hijacked npm package or GitHub action | Run inside our build | Lock files with hashes, actions by commit, and no foreign code in the job that signs in to npm |
| A pull request with something hidden in it | Get merged | No binaries, no install scripts, no hidden characters, and a list of the files to read closely |
| A stranger with a "fix" in an issue | Talk users into running it | An automatic warning, and [SECURITY.md](../SECURITY.md#commands-in-issues-and-comments) |
| A page or a media file | Use what seek2mp4 may do on the machine | [SECURITY.md](../SECURITY.md#only-render-pages-you-trust), and the rules for code below |

## Releases

1. Only [`release.yml`](../.github/workflows/release.yml) on `main` makes a release, and it only stages it. Nobody runs `npm publish`, and there is no npm token anywhere. **Checked** (`test/repo-rules.test.mjs`)
2. The job that signs in to npm has no checkout and runs nothing of ours or of a dependency. It takes the file that another job packed, by its hash. **Checked**
3. A person approves every version, after the checklist below.
4. What users get now must have come from that workflow. [`release-tag.yml`](../.github/workflows/release-tag.yml) looks every two hours and fails if not. **Checked**

### Checklist before you approve

- [ ] I started this release: the version, and the commit on the run page, are the ones I merged.
- [ ] Every commit since the last tag is one I know: `git log --stat v<last>..main`.
- [ ] `npm stage download <stage-id>` and then `node scripts/release-check.mjs compare <file.tgz>`, in a clean checkout of that commit, says that every file is the same.
- [ ] The hash that it shows for `native/seek2mp4_gpu.node` is the one in the summary of the run's Windows job.
- [ ] If the release touches the GPU path, `npm test` passed on Windows with an NVIDIA GPU.
- [ ] If it fixes a hole, the advisory is written, and goes out only after the version is on npm.

If one of these is not so, reject the version (`npm stage reject <stage-id>`) and find out why before anything else.

### If a bad version got out

1. `npm deprecate seek2mp4@<version> "Do not use: security problem"`, and point `latest` at the last good version: `npm dist-tag add seek2mp4@<good> latest`. Both work at once. Within 72 hours, `npm unpublish seek2mp4@<version>` may be possible too.
2. On another computer: change the GitHub and npm passwords, end all sessions, delete tokens and SSH keys you do not know, and remove the trusted publisher on npm.
3. Publish an advisory that names the versions and says what to do.

## Pull requests

[`pr-rules.yml`](../.github/workflows/pr-rules.yml) runs [`check-pr.mjs`](../scripts/check-pr.mjs) from `main` on every pull request, whoever sent it. A first pull request waits until the maintainer lets its workflows run. A pull request can change that workflow file, so read changes in `.github/` first; the release checks everything since the last version again. **Checked**

1. **No binaries.** No program, library, archive or WebAssembly, also not "just for testing". CI builds them from source. The one exception is `electron/cpu-pack.wasm`, together with its source: CI compiles it again and compares the bytes. **Checked**
2. **No install scripts** (`preinstall`, `install`, `postinstall`): they run on the machine of everyone who installs. **Checked**
3. **Dependencies.** Electron is the only one at run time, and it stays that way unless the maintainer decides otherwise in an issue. A package in a lock file comes from registry.npmjs.org and has a sha512 hash. **Checked.** For a new development dependency, the pull request says why, who maintains it and how old the version is: at least three days, unless it fixes a hole.
4. **No hidden characters**, which make code read differently from what it does. **Checked**
5. **GitHub actions by commit**, with the version in a comment, and `persist-credentials: false`. A workflow asks for the rights it needs and no more. A stranger's text reaches a command through `env`, never through `${{ }}`. No workflow uses `pull_request_target`, which runs with the rights of `main` and which GitHub blocks in public repositories. **Checked**
6. **Read closely** what the check lists: workflows, scripts, native code, minified bundles, and the files that tell coding agents what to do (`AGENTS.md`, `skills/`).
7. **Do not run a stranger's branch on your own computer before you have read it.** CI runs it on a machine that is thrown away and has nothing to steal.
8. The maintainer merges. Nobody merges their own change without a green **PR rules** and **CI result**.

## Code

- **A page is a stranger**, also when most people render their own. Whatever a page can name (a path, an address, a size, a header) is checked where it is used: in the main process, not in the page.
- **Files:** a page from the web reads no local file. A local page reads what it could before, and with `--strict-files` only its own project.
- **Numbers from a file** (counts, sizes, offsets) are compared with the size of the file before memory is reserved for them.
- **Programs** are started with an argument list, never through a shell, and Windows' own tools and DLLs by their full path or from System32 only.
- **Output:** only regular files are replaced or removed, and one that was there stays until the new one is complete.
- **Temporary files** go into a new folder from `mkdtemp`, never under a fixed name in a shared folder.
- **Sockets** listen on 127.0.0.1, take a random token before anything else, and limit what they hold before that.
- **Text from a page** loses its control characters before it reaches a terminal (`printable()`).
- A fix for a hole comes with a test that fails without it.

## Reports of holes

- They arrive under **Security**, **Report a vulnerability**. Answer within 3 days, also if only to say that you are looking.
- Work on the fix in the advisory's private fork, or on your machine. This repository is public: a pushed branch shows the hole.
- Merge, release, approve, and only then publish the advisory, with the versions it affects and a thank-you to the finder.
- If somebody describes a hole in a public issue, ask them to use the private form, and hide the details.

## Settings outside this repository

These are not in the code, so nothing here can check them. Look at them every three months: [releasing, "One-time setup"](releasing.md#one-time-setup).
