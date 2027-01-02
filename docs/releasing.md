# Releasing

A push to `main` whose `package.json` version is not on npm yet is built, tested and staged on npm. It reaches users when the maintainer approves it there with a second factor. Then it gets its tag and its GitHub release. Nobody runs `npm publish`, by hand or in a workflow. Why: [security standard](security-standard.md).

## Steps

1. Bump the version in `package.json` and `package-lock.json`, without a git tag:

   ```bash
   npm version 0.2.1 --no-git-tag-version
   ```

2. Add a `## 0.2.1 - YYYY-MM-DD` section at the top of [`CHANGELOG.md`](../CHANGELOG.md). The release fails without it, and the section becomes the GitHub release notes. If the file has a `## Unreleased` section, rename that one: the workflow only reads the section named after the version, so anything left under `Unreleased` would be missing from the release notes.
3. Check locally (optional; CI runs the same):

   ```bash
   node bench/ai-pages/setup.mjs   # once: pinned libraries one test renders
   npm test
   node scripts/release-check.mjs verify
   ```

   `verify` needs `native/seek2mp4_gpu.node`, which is not committed: build it first with `npm run build:native` on Windows, or skip this check on other systems. The release workflow builds it itself.

4. Merge to `main`. The [Release workflow](../.github/workflows/release.yml) builds, tests and stages the version. Nobody can install it yet.
5. Approve it, as below.

### Approve it

The run page says when the version is staged. Go through the [checklist](security-standard.md#checklist-before-you-approve). For the comparison, in a clean checkout of the commit that the run built (needs npm 11.15 or later, and `npm login`):

```bash
npm stage list seek2mp4                 # shows the stage id
npm stage download <stage-id>
npm ci --ignore-scripts
node scripts/release-check.mjs compare seek2mp4-<version>.tgz
```

`compare` compiles `dist/` again and checks every file of the package against the commit. Then approve on npmjs.com (**Packages**, `seek2mp4`, **Staged Packages**), or with `npm stage approve <stage-id>`. Both ask for your second factor. To throw the version away: `npm stage reject <stage-id>`.

The [Release tag workflow](../.github/workflows/release-tag.yml) makes the tag and the GitHub release within two hours. **Actions**, **Release tag**, **Run workflow** does it at once.

A version with a pre-release suffix (`0.3.0-beta.1`) is published under the npm dist-tag `next` and marked as a pre-release on GitHub, so `npx seek2mp4` keeps installing the latest stable version.

## What the workflow checks

| Job | What it does | Stops the release when |
| --- | --- | --- |
| `plan` | `release-check.mjs plan`: reads the registry and the tags on origin | The version is already on npm (nothing to publish); tag `v<version>` exists on another commit; or `check-pr.mjs` finds something that is [not allowed](security-standard.md#pull-requests) in the changes since the last release |
| `test` | The CI workflow: Ubuntu 24.04, Node 22.12.0 (the `engines` minimum) and current 22, ffmpeg from apt, `setup`, the whole test suite in three parts. The push itself does not start CI a second time | Any test fails. Windows GPU tests skip on Linux with a reason |
| `test-macos` | The macOS workflow: the whole suite on Apple Silicon. Passes at once when this code has passed there already, that is when only documentation, workflows and the version number have changed since | Any test fails, or GitHub has no Mac free. In that case the **macOS retry** workflow starts the job again up to three times; after that, use **Re-run failed jobs** |
| `windows-native` | `build-windows-native.yml`: builds `native/seek2mp4_gpu.node` from `native/seek2mp4_gpu.cpp` with MSVC on a GitHub Windows runner, checks that it loads in Node and exports every function the source declares, and keeps it as an artifact | MSVC or fxc is missing, or the build or the check fails. The runner has no GPU, so the GPU path itself is only tested by `npm test` on a Windows machine |
| `pack` | Takes the addon from `windows-native` and checks its SHA-256, installs the locked dependencies without install scripts, builds, and makes the `.tgz` with `release-check.mjs pack` | The addon is missing, is not an x64 Windows DLL or is not the file `windows-native` built; version, lockfile or CHANGELOG disagree; `package.json` has an `os`/`cpu` restriction; the tarball misses a runtime file or ships `src/`, `test/`, `docs/` or secret-shaped files |
| `smoke` | `release-check.mjs smoke`: installs that `.tgz` into an empty project, like a user | `--version`, `setup --json` or a 1 s render fails (checked with ffprobe: h264, 540x960, 30 frames) |
| `publish` | Checks the hash of the `.tgz` and runs `npm stage publish --provenance` on it. It is the only job that can sign in to npm, so it has no checkout and runs no other code. npm itself is one version with a fixed hash | The file is not the one that `pack` made, a job before it failed, or npm refuses |

**Release tag** (`release-tag.yml`) looks every two hours at what `latest` and `next` on npm are. It fails, and GitHub mails you, when one of them was not built by `release.yml` from `main`: then somebody published it another way ([what to do](security-standard.md#if-a-bad-version-got-out)). When the version in `package.json` is on npm without a tag, it tags the commit that npm's provenance names.

## Releasing faster

Linux needs about 3 minutes. What can take long is waiting for a Mac.

- **Before the release:** after the last code change is on `main`, open **Actions**, **macOS**, **Run workflow**. Once it has passed, the release commit does not need a Mac. The nightly run does the same.
- **Urgent fix, and no Mac free:** cancel the waiting run, then open **Actions**, **Release**, **Run workflow** and tick **Publish without the macOS tests** (it still waits for your approval). All other checks still apply. macOS does find mistakes that Linux does not (6 CI runs between 19 and 24 December 2026 failed there with a real error or different bytes), so look at the next nightly run.

## A new Electron version

seek2mp4 ships the Chromium of one exact Electron version, and turns off the sandbox that would contain a flaw in it. So a Chromium fix reaches users only through a release of seek2mp4.

- **Dependabot** looks for a new version of the same major every weekday and opens a pull request three days after it came out. That one runs the Linux and the macOS tests.
- **Before you merge it**, run `npm test` on a Windows machine with an NVIDIA GPU, because CI has none, and compare the speed with `npm run bench`.
- **Then release.** When the [Chrome release notes](https://chromereleases.googleblog.com/) say that an exploit for one of the fixed flaws exists in the wild, do not wait for Dependabot: `npm install electron@<version> --save-exact`.
- **A new major** is not proposed: it can change the offscreen API, and needs its own measurements. Electron supports its [latest three majors](https://www.electronjs.org/docs/latest/tutorial/electron-timelines).

The **Known vulnerabilities** workflow runs `npm audit` every night and when a dependency changes. It does not see flaws in Chromium: it reported nothing for Electron 45.0.0, which has CVE-2026-125350. It does not hold back a release.

## One-time setup

The code can ask for these, but only the maintainer can switch them on. Do them in this order: a wrong order only means that a release fails, never that one gets out unchecked.

### 1. Your accounts

- **npm** and **GitHub**: two-factor sign-in with a security key or a passkey, not SMS, and the recovery codes on paper. A program that steals browser sessions gets past a password, not past a key that you have to touch.
- **npm**, Access Tokens: delete every token. Nothing needs one.
- **GitHub**, Settings, Applications, and Developer settings: remove tokens, SSH keys and apps that you do not use.

### 2. GitHub: the environment `npm`

**Settings**, **Environments**, `npm` (the first release run makes it, or add it):

- **Deployment branches and tags**: *Selected branches and tags*, one rule, `main`. Then no other branch can sign in to npm.
- Switch off **Allow administrators to bypass configured protection rules**.
- **Required reviewers** can stay off: the approval on npm is the one that counts, and it does not depend on the GitHub account.

### 3. npm: trusted publishing, for staging only

The workflow signs in to npm with GitHub's OIDC token, so no npm token is stored anywhere. On npmjs.com, **Packages**, `seek2mp4`, **Settings**, **Trusted publishing**, **GitHub Actions** (fields are case-sensitive; if an existing entry cannot be changed, delete it and add a new one):

- Organization or user: `TongDucThanhNam`
- Repository: `seek2mp4`
- Workflow filename: `release.yml` (the file name only, not the path)
- Environment name: `npm`
- Allowed actions: only `npm stage publish`. Not `npm publish`, not `npm dist-tag`.

npm drops a new entry that has not published anything within 2 days, so do this right before a release, and approve that release within the 2 days.

Then, under **Settings**, **Publishing access**: **Require two-factor authentication and disallow tokens**.

npm only checks this when the workflow runs. If something is missing or wrong, `publish` fails with `npm error 404 Not Found` ("you do not have permission") or `ENEEDAUTH`, and nothing is staged. The run page shows npm's error. Provenance (the "Built and signed on GitHub Actions" badge) needs a public repository and a `repository.url` in `package.json` that names it exactly.

### 4. GitHub: rules for branches and tags

**Settings**, **Rules**, **Rulesets**:

- **Protect main** (there already, against deletion and force pushes): add **Require a pull request before merging** with **0** approvals, and **Require status checks to pass** with `PR rules` and `CI result`. With one maintainer, a required approval or a required review from code owners would lock you out of your own pull requests. Set it to 1 as soon as a second person can merge.
- A new ruleset for tags, `v*`: **Restrict updates** and **Restrict deletions**. Leave **Restrict creations** off, because the workflow makes the tags.

### 5. GitHub: Actions and security

**Settings**, **Actions**, **General**:

- **Allow** actions by GitHub only (`actions/*`), and **Require actions to be pinned to a full-length commit SHA**.
- **Approval for running fork pull request workflows**: *Require approval for first-time contributors*. The stricter choice makes regular contributors wait for you on every push, and gains little: these runs have no secrets and a read-only token.
- **Workflow permissions**: *Read repository contents*, and not *Allow GitHub Actions to create and approve pull requests*.

**Settings**, **Advanced Security**: private vulnerability reporting (on), Dependabot alerts, secret scanning and push protection.
**Settings**, **General**, **Releases**: *Enable release immutability*.

## Not covered by CI

GitHub's runners have no GPU. These are checked by hand before a release that touches them:

- The Windows GPU path (D3D11 capture, NVENC, NVOF): `npm test` on Windows with an NVIDIA GPU.
- Colab: `scripts/colab-bench.py` on a CPU and a T4 runtime ([cpu-backend.md](cpu-backend.md#colab-what-to-expect)).
- macOS: the suite runs on GitHub's arm64 runners every night and before a release. They are virtual machines. A physical Mac and Intel Macs are not tested. The Mac VM numbers and the options that failed there are in [cpu-backend.md](cpu-backend.md#macos) and research round 62.
