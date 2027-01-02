# Releasing

Releases are automatic. A push to `main` whose `package.json` version is not on npm yet is tested, checked, published to npm and tagged, with a GitHub release. Nobody runs `npm publish` by hand.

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

4. Merge to `main`. The [Release workflow](../.github/workflows/release.yml) does the rest.

A version with a pre-release suffix (`0.3.0-beta.1`) is published under the npm dist-tag `next` and marked as a pre-release on GitHub, so `npx seek2mp4` keeps installing the latest stable version.

## What the workflow checks

| Job | What it does | Stops the release when |
| --- | --- | --- |
| `plan` | `release-check.mjs plan`: reads the registry and the tags on origin | The version is already on npm (nothing to publish); or tag `v<version>` exists on another commit |
| `test` | The CI workflow: Ubuntu 24.04, Node 22.12.0 (the `engines` minimum) and current 22, ffmpeg from apt, `setup`, the whole test suite in three parts. The push itself does not start CI a second time | Any test fails. Windows GPU tests skip on Linux with a reason |
| `test-macos` | The macOS workflow: the whole suite on Apple Silicon. Passes at once when this code has passed there already, that is when only documentation, workflows and the version number have changed since | Any test fails, or GitHub has no Mac free. In that case the **macOS retry** workflow starts the job again up to three times; after that, use **Re-run failed jobs** |
| `windows-native` | `build-windows-native.yml`: builds `native/seek2mp4_gpu.node` from `native/seek2mp4_gpu.cpp` with MSVC on a GitHub Windows runner, checks that it loads in Node and exports every function the source declares, and keeps it as an artifact | MSVC or fxc is missing, or the build or the check fails. The runner has no GPU, so the GPU path itself is only tested by `npm test` on a Windows machine |
| `publish` | Takes the addon from `windows-native` and checks its SHA-256, then `release-check.mjs verify`, then `npm publish --provenance` | The addon is missing, is not an x64 Windows DLL or is not the file `windows-native` built; version, lockfile or CHANGELOG disagree; `package.json` has an `os`/`cpu` restriction; the tarball misses a runtime file or ships `src/`, `test/`, `docs/` or secret-shaped files; the tarball, installed into an empty project, fails `--version`, `setup --json` or a 1 s render (checked with ffprobe: h264, 540x960, 30 frames) |
| `github-release` | Creates tag `v<version>` on the published commit and the GitHub release from the CHANGELOG section | — |

Each run decides publishing and tagging separately. If a run publishes but fails before tagging, the next run (push or **Run workflow**) sees the version on npm without a tag and tags the commit npm recorded as `gitHead`.

## Releasing faster

Linux needs about 3 minutes. What can take long is waiting for a Mac.

- **Before the release:** after the last code change is on `main`, open **Actions**, **macOS**, **Run workflow**. Once it has passed, the release commit does not need a Mac. The nightly run does the same.
- **Urgent fix, and no Mac free:** cancel the waiting run, then open **Actions**, **Release**, **Run workflow** and tick **Publish without the macOS tests**. All other checks still apply. macOS does find mistakes that Linux does not (6 CI runs between 19 and 24 December 2026 failed there with a real error or different bytes), so look at the next nightly run.

## A new Electron version

seek2mp4 ships the Chromium of one exact Electron version, and turns off the sandbox that would contain a flaw in it. So a Chromium fix reaches users only through a release of seek2mp4.

- **Dependabot** looks for a new version of the same major every weekday and opens a pull request three days after it came out. That one runs the Linux and the macOS tests.
- **Before you merge it**, run `npm test` on a Windows machine with an NVIDIA GPU, because CI has none, and compare the speed with `npm run bench`.
- **Then release.** When the [Chrome release notes](https://chromereleases.googleblog.com/) say that an exploit for one of the fixed flaws exists in the wild, do not wait for Dependabot: `npm install electron@<version> --save-exact`.
- **A new major** is not proposed: it can change the offscreen API, and needs its own measurements. Electron supports its [latest three majors](https://www.electronjs.org/docs/latest/tutorial/electron-timelines).

The **Known vulnerabilities** workflow runs `npm audit` every night and when a dependency changes. It does not see flaws in Chromium: it reported nothing for Electron 45.0.0, which has CVE-2026-125350. It does not hold back a release.

## One-time setup: npm trusted publishing

The workflow signs in to npm with GitHub's OIDC token (trusted publishing), so no npm token is stored in the repository. npm has to trust the workflow once:

1. Sign in to npmjs.com as a maintainer of `seek2mp4`.
2. Open **Packages**, `seek2mp4`, **Settings**, **Trusted publishing**, **Add trusted publisher**, and choose **GitHub Actions**.
3. Fill in, exactly (the fields are case-sensitive):
   - Organization or user: `TongDucThanhNam`
   - Repository: `seek2mp4`
   - Workflow filename: `release.yml` (the file name only, not the path)
   - Environment name: leave empty
   - Allowed actions: allow `npm publish`
4. Save, then within 2 days open **Actions**, **Release**, **Run workflow** on `main`. npm expires a trusted publisher whose first publish does not happen within 2 days.
5. Optional: under **Settings**, **Publishing access**, choose **Require two-factor authentication and disallow tokens**. Trusted publishing keeps working; leaked tokens can no longer publish.

npm only checks this configuration at publish time. If it is missing or wrong, the `Publish` step fails with `npm error 404 Not Found - PUT https://registry.npmjs.org/seek2mp4` ("you do not have permission"), or `ENEEDAUTH`, and nothing is published. The run page shows npm's error as an annotation. Trusted publishing needs npm 11.5.1+ and Node.js 22.14+; the workflow installs both. Provenance (the "Built and signed on GitHub Actions" badge on npm) comes with it, since the repository is public; it needs `repository.url` in `package.json` to match the GitHub repository exactly.

## Not covered by CI

GitHub's runners have no GPU. These are checked by hand before a release that touches them:

- The Windows GPU path (D3D11 capture, NVENC, NVOF): `npm test` on Windows with an NVIDIA GPU.
- Colab: `scripts/colab-bench.py` on a CPU and a T4 runtime ([cpu-backend.md](cpu-backend.md#colab-what-to-expect)).
- macOS: the suite runs on GitHub's arm64 runners every night and before a release. They are virtual machines. A physical Mac and Intel Macs are not tested. The Mac VM numbers and the options that failed there are in [cpu-backend.md](cpu-backend.md#macos) and research round 62.
