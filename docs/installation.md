# Installation and setup

[← Docs index](README.md)

seek2mp4 needs Node.js `>= 22.12`. It is fastest on **Windows 10 or 11 with a hardware GPU**: NVIDIA GPUs get the fast path (Direct NVENC, NVOF, NVDEC), Intel and AMD GPUs encode on the GPU too (Direct QuickSync, Direct AMF), without ffmpeg. On Linux, containers and Colab it uses the [portable CPU backend](cpu-backend.md) automatically and needs ffmpeg. On macOS it composites on Metal, still encodes with libx264 by default, and needs ffmpeg. See that page for the Linux, macOS and Colab notes. Install it from npm, from GitHub (latest `main`), or build it from a clone.

- [Install with an AI agent](#install-with-an-ai-agent)
- [Install by hand](#install-by-hand)
- [What `setup` does](#what-setup-does)
- [Fixes that need your consent](#fixes-that-need-your-consent)
- [The agent skill](#the-agent-skill)
- [Requirements in detail](#requirements-in-detail)
- [Running the tests](#running-the-tests)

## Install with an AI agent

Paste this into Claude Code, Codex, Cursor or any coding agent running on the machine that will render (Windows, Linux, macOS, a cloud VM or Colab):

```text
Install seek2mp4 for me: run `npx -y seek2mp4 setup --json`, explain each check to me,
and before running any fix it lists, tell me what it changes and what I give up. Then read
the output of `npx -y seek2mp4 skill` (the usage guide; it writes nothing). To keep the guide for
next time, ask me first, then run `npx -y seek2mp4 skill --install`, which lists the files it
writes (--dir <folder> picks another agent's skills folder). If Node.js 22.12+ is missing, ask me
before installing it. In PowerShell, use npx.cmd if running scripts is disabled.
```

## Install by hand

### 1. Install Node.js (and, if needed, git and ffmpeg)

- **git** is only needed to install from GitHub or clone the repository; npm installs do not need it.
- **Visual Studio Build Tools** ("Desktop development with C++") are only needed on Windows to install from GitHub or a clone: the native GPU engine (`native/seek2mp4_gpu.node`) is not in the repository and `npm install` builds it from source. The npm package already contains it, built by the release workflow.
- **ffmpeg** is only needed without an NVIDIA GPU, or for `--encoder qsv|amf|x264`. The CPU backend (Linux, containers, Colab) always needs it. macOS needs it for the default libx264 path; `--encoder vt` writes the MP4 itself when a hardware VideoToolbox encoder is present.

With winget:

```powershell
winget install --id OpenJS.NodeJS.LTS -e
winget install --id Git.Git -e
winget install --id Gyan.FFmpeg -e
```

Without winget (Windows Server, LTSC, or a fresh install where App Installer has not updated yet):

- **Node.js:** download the LTS Windows Installer (`.msi`) from <https://nodejs.org> and run it.
- **ffmpeg:** download `ffmpeg-release-essentials.zip` from <https://www.gyan.dev/ffmpeg/builds/> and extract it, for example to `C:\ffmpeg`. Then either add `C:\ffmpeg\bin` to `PATH`, or run `setx SEEK2MP4_FFMPEG "C:\ffmpeg\bin\ffmpeg.exe"`.
- **git:** install it from <https://git-scm.com>, or use the portable MinGit zip from <https://github.com/git-for-windows/git/releases>. Without git you can still install from npm, or download the source as a ZIP in step 2.

Open a **new** terminal afterwards so it sees the updated `PATH`, and check that `node -v` prints `v22.12` or newer.

> **PowerShell says "running scripts is disabled on this system"?** The default execution policy blocks `npm.ps1` and `npx.ps1`. Type `npm.cmd` / `npx.cmd` instead, or allow local scripts for your account once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`. cmd.exe is not affected.

### 2. Get seek2mp4 and run setup

From npm:

```powershell
npx -y seek2mp4 setup
```

To use it in a Node.js project, run `npm install seek2mp4` there, then `.\node_modules\.bin\seek2mp4 setup` (or `npm install -g seek2mp4` then `seek2mp4 setup`). Calling the installed `seek2mp4` binary directly avoids ~0.6 s (+524–619 ms) of `npx` launcher overhead on every render; add `--daemon` when rendering multiple clips in a row. For the latest unreleased `main` (needs git, and on Windows the Visual Studio Build Tools for the GPU engine), use `npx -y github:TongDucThanhNam/seek2mp4 setup`.

From a clone (needed to change the code or run the tests):

```powershell
git clone https://github.com/TongDucThanhNam/seek2mp4.git
cd seek2mp4
npm install
node dist/cli.js setup
```

Without git, download <https://github.com/TongDucThanhNam/seek2mp4/archive/refs/heads/main.zip>, extract it, `cd` into `seek2mp4-main` and run the last two commands. `npm install` also builds `dist/` (the `prepare` script), and on Windows the native GPU engine `native/seek2mp4_gpu.node` when it is missing. That needs the Visual Studio Build Tools; without them it prints a warning and seek2mp4 runs without the native engine. After pulling a change to `native/seek2mp4_gpu.cpp`, run `npm run build:native`. In a clone, `seek2mp4 <command>` in these docs means `node dist/cli.js <command>`.

Behind a proxy, set `HTTPS_PROXY` and `ELECTRON_GET_USE_PROXY=1` before setup. If github.com is blocked, set `ELECTRON_MIRROR` to a reachable Electron mirror.

## What `setup` does

`setup` does on its own only what stays inside the seek2mp4 install and has no trade-off:

1. Downloads the pinned Electron runtime (about 160 MB, once). `npm install` does not download it, because Electron 45 has no install script.
2. Checks Node.js, the GPU Chromium renders on (and that it is the NVIDIA GPU when there is one), Direct NVENC, NVIDIA Optical Flow and ffmpeg. Without NVENC, ffmpeg is required. With NVENC, a missing ffmpeg is only a warning. On a machine with two GPUs, the NVENC and Optical Flow checks run inside seek2mp4's own `electron.exe`: Windows picks the GPU per `.exe`, so `node.exe` may get the other one. `node.exe` needs no graphics preference.
3. Renders a 1 s self-test end to end.
4. Writes the result to `%LOCALAPPDATA%\seek2mp4\setup-<id>.json`, one file per install folder, so reinstalling the same version in place keeps it (override with `SEEK2MP4_SETUP_STATE=<path>`).

`seek2mp4 setup --json` prints the same checks as JSON for AI agents; progress goes to stderr. Each check has a `status` (`ok`, `warn` or `fail`) and, when something can be fixed, a `fix`.

`render` checks the saved result before it starts. If setup has not passed, or seek2mp4, Electron or the NVIDIA GPUs changed since, it exits with **code 3** and `Error [SETUP_REQUIRED]`. Run setup again in that case. `SEEK2MP4_SKIP_SETUP_CHECK=1` skips the check.

## Fixes that need your consent

Anything that changes the machine is listed, never run. Each `fix` has the command, what it changes (`scope`), the trade-off and how to undo it.

| Check | Fix | Trade-off |
| --- | --- | --- |
| `gpu-adapter`: on a laptop with two GPUs, Electron renders on the integrated GPU | `seek2mp4 setup --apply gpu-preference` sets the Windows graphics preference of seek2mp4's own `electron.exe` to "High performance". Undo: `setup --revert gpu-preference` | Renders use the NVIDIA GPU: much faster, more power drawn while rendering. No other app changes. |
| `ffmpeg` missing | `winget install --id Gyan.FFmpeg -e` | Optional with NVENC; required without it. |
| `node` too old | `winget install --id OpenJS.NodeJS.LTS -e` | Other Node.js projects use the new version too. |

Setup cannot change these, but they matter on laptops:
- render **on AC power** with Windows power mode set to **Best performance**;
- keep the NVIDIA driver current, since an old one can hide NVENC or NVOF.

## The agent skill

[`skills/seek2mp4/SKILL.md`](../skills/seek2mp4/SKILL.md) teaches an agent to run setup, write pages, choose options and explain their trade-offs. It ships inside the package, so it always matches the installed version.

- `seek2mp4 skill` prints SKILL.md to stdout and writes nothing.
- `seek2mp4 skill --install` copies the skill folder to `~/.claude/skills/seek2mp4/` (Claude Code's global skills folder). It prints every file it will create or replace before copying, and writes nothing else: no lock file, no files in the current folder. Remove the skill by deleting that folder.
- `seek2mp4 skill --install --dir <skills folder>` copies to `<skills folder>/seek2mp4/` instead, for example `.claude/skills` for one project or another agent's skills folder.
- `seek2mp4 skill --path` prints the skill folder of this install.

Up to 0.2.0, `seek2mp4 skill` ran the third-party skills CLI (`npx -y skills add`), which wrote `.agents/`, `.claude/` and `skills-lock.json` into the current folder, with the lock pointing at the npx cache. If those files appeared in a repository, delete them.

## Requirements in detail

- **Node.js** `>= 22.12` (required by Electron 45).
- **OS and GPU:** the GPU backend needs Windows with a D3D11 hardware GPU; on Windows, software renderers (SwiftShader, Microsoft Basic Render) are rejected for it. Linux, containers, CI runners and Colab, or `SEEK2MP4_BACKEND=cpu`, use the [portable CPU backend](cpu-backend.md). macOS composites on Metal and copies each frame out before CPU encoding, unless `--encoder vt` finds a hardware encoder ([macOS](cpu-backend.md#macos)).
- **Encoders:** `--encoder auto` tries NVIDIA Direct NVENC → Intel QuickSync → AMD AMF → CPU `libx264`. On Windows, Direct NVENC, Direct QuickSync and Direct AMF need no ffmpeg; if the direct encoder cannot start on Intel or AMD, seek2mp4 falls back to ffmpeg (`h264_qsv`, `h264_amf`); on the CPU backend, `h264_nvenc` is used through ffmpeg when ffmpeg can reach an NVIDIA GPU. `--encoder vt` is macOS only and opt-in.
- **ffmpeg** is never bundled. Pass `--ffmpeg <path>`, set `SEEK2MP4_FFMPEG`, or put it on `PATH`.
- **Electron** is pinned to one exact version (see `package.json`), because the offscreen `sharedTexture` API is experimental.

- **Over SSH or as a Windows service** (session 0, no desktop), Chromium may not reach the GPU: on an Intel HD Graphics 630, `setup` then failed with `No usable hardware GPU in Electron` although the GPU worked from the desktop session. Run setup and renders in the logged-on user's session, or use `SEEK2MP4_BACKEND=cpu`. See [benchmarks](benchmarks.md#over-ssh-or-as-a-service).

Verified on a fresh Windows 11 machine with Node.js 22.24, ffmpeg 9.1 (gyan.dev essentials build) and an NVIDIA RTX 5060, on an RTX 3060 Laptop, on a Windows 11 machine with only an Intel HD Graphics 630 (Node.js 24.21, ffmpeg 9.1 from `winget`, QuickSync), and (CPU backend) on Ubuntu 24.04 x86_64 without a GPU, Node.js 22.23, ffmpeg 6.1.

## Running the tests

From a clone:

```powershell
npm ci
node dist/cli.js setup               # after npm ci has built dist/
node bench/ai-pages/setup.mjs        # once: pinned GSAP, Three.js, Lottie... for one render test
npm test
```

Without `bench/ai-pages/setup.mjs`, the test `warm multi-wave VT renders` fails and says to run it. The tests need ffmpeg with `libx264`; on Windows they also need a hardware GPU. Tests for Direct NVENC, NVIDIA Optical Flow or the CPU backend skip themselves on other machines and say why. A full run took 5–7 minutes on CI, about 5 minutes on an RTX 3060 Laptop and about 8 minutes on an Intel i3-7100T with HD Graphics 630.
