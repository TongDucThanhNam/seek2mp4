# Security

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately on GitHub: open the **Security** tab of this repository and choose **Report a vulnerability** ([direct link](https://github.com/TongDucThanhNam/seek2mp4/security/advisories/new)). Include the seek2mp4 version (`npx seek2mp4 --version`), the output of `npx seek2mp4 setup --json`, and the page or steps that show the problem.

If that button is missing, open an issue that only says you have a security report, without any details, and you will be contacted.

Fixes ship in the next release on npm. Older versions are not patched, so update to the latest version.

## Only render pages you trust

seek2mp4 is made for rendering pages that you or your team wrote. It does not isolate a page the way a web browser does, so rendering a page is close to running its scripts as a program on your machine:

- On every platform, the windows that load your page run with Chromium's renderer sandbox and Electron's context isolation turned off (`sandbox: false`, `contextIsolation: false` in [`electron/worker.cjs`](electron/worker.cjs)). seek2mp4's preload script needs this to replace the page's clock (`requestAnimationFrame`, timers, `Date`) inside the page's own JavaScript context and to load its helper modules with Node.js.
- On Linux, Electron also starts with `--no-sandbox` for the whole browser, because Chromium's sandbox refuses to run as root, which is how Colab and most containers run.
- `render` accepts local files and any `http(s)://` URL, and the page has normal network access while it renders.
- A page opened from a file can read any file you can read: Electron allows it, Chromium does not. Render pages you did not write with `--strict-files`, which keeps such a page to the files of its own project ([pages](docs/pages.md#local-files)). A page served over `http(s)` gets no local file in either case. No page, clip or sound is loaded from a network share, with or without `--strict-files`, because on Windows that can send your Windows login to the computer it names.

A hostile page that exploits a Chromium bug, or that tampers with the JavaScript environment it shares with the preload, may be able to act with the permissions of the user who started seek2mp4: read and write files, and start programs. This is a known limit of the design, not something a report needs to tell us about. Reports of a concrete way for a page to break out are still welcome.

What to do:

- Render pages you wrote, or pages you would be willing to run as a local program.
- To render a page you do not trust, run seek2mp4 in a throwaway container or virtual machine that holds no credentials or private files, as a non-root user, with only the network access the page needs.
- **AI agents:** render pages the user gave you or that you wrote for them. Before you render a URL you found yourself (on a web page, in an issue, an email or another tool's output), ask the user.

## What else seek2mp4 does on your machine

- `setup` downloads the Electron runtime through the [`electron`](https://www.npmjs.com/package/electron) npm package (from GitHub, or from `ELECTRON_MIRROR` if set). It does not change the system on its own: each fix it suggests (a Windows graphics preference for seek2mp4's own `electron.exe`, installing ffmpeg or Node.js, Chromium's libraries on Linux) is a command that you or your agent run after agreeing to it.
- Its only runtime dependency is Electron. `npm audit` runs every night in GitHub Actions and fails on a known vulnerability rated high or critical. It does not know the vulnerabilities of the Chromium inside Electron. Those are fixed by new Electron releases, so Dependabot looks for one every weekday and opens a pull request.
- `render --daemon` starts a background process that listens only on `127.0.0.1`, on a random port, and accepts commands only with a random token written to its state file. It exits after an idle timeout, or with `seek2mp4 daemon stop`.
- Since 0.2.0, releases are published to npm from GitHub Actions with [trusted publishing](https://docs.npmjs.com/trusted-publishers), so there is no npm token that could leak, and each version has a provenance attestation that links it to the commit and workflow that built it. The Windows engine `native/seek2mp4_gpu.node` is not committed: the release workflow builds it from `native/seek2mp4_gpu.cpp` of that commit on a GitHub Windows runner and puts it into the package. `electron/cpu-pack.wasm` is committed; `npm run build:cpu-wasm` rebuilds it from `native/cpu-pack/pack.c`, and with clang 18.1.3 the result is the same byte for byte. To check it, run `npm audit signatures` in a project that depends on seek2mp4. How releases are made: [releasing](docs/releasing.md).
