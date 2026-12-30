# Contributing to seek2mp4

Thanks for helping. The most useful contribution is a bug report that someone else can reproduce.

## Reporting a bug

[Open an issue](https://github.com/TongDucThanhNam/seek2mp4/issues/new/choose) and pick a form: **Setup or install problem** or **Render problem**. They ask for:

1. the smallest HTML page that shows the problem (inline it, or attach it);
2. the exact command or `render()` call;
3. the output of `npx seek2mp4 setup --json` (Node.js, the Electron runtime, the GPU, NVENC, ffmpeg and the self-test), plus `npx seek2mp4 --version` and your OS, CPU and GPU, which the report does not include;
4. what you expected and what you got. For wrong frames, say which time `t` and attach a frame if you can (`ffmpeg -ss <t> -i out.mp4 -frames:v 1 frame.png`).

Please report security problems privately, as described in [SECURITY.md](SECURITY.md), not in a public issue.

Do not post a command that downloads something and runs it, or attach a program or an archive, and do not run one that somebody else posted. An automatic check answers such comments with a warning, and hides those of people who are new here. If it got yours wrong, the maintainer shows it again.

## Building and testing

Needs Node.js `>= 22.12` and ffmpeg (on Windows with an NVIDIA GPU, ffmpeg is optional).

```bash
git clone https://github.com/TongDucThanhNam/seek2mp4.git
cd seek2mp4
npm ci
npm run build
node dist/cli.js setup        # downloads Electron and runs the self-test
node bench/ai-pages/setup.mjs # once: pinned libraries that one render test needs
npm test                      # builds, then runs test/*.test.mjs (scripts/test.mjs)
```

- Tests that need NVENC, NVIDIA optical flow or D3D11 skip themselves on other machines and say why. CI runs the suite on Ubuntu, split over three machines: on pull requests with the latest Node.js 22, on `main` with 22.12.0 too. A change to documentation only does not run it.
- macOS arm64 runs every night, before a release and for changes to macOS files, because GitHub often has no Mac free. If your change can matter there, start the **macOS** workflow on your branch, or ask for it.
- In a test file, import `describe` and `it` from `./parts.mjs`, and write a test that measures time with `timed(` instead of `it(`: it then runs alone, after the others.
- If you change the GPU path (D3D11, NVENC, NVOF), please run `npm test` on a Windows machine with an NVIDIA GPU and say so in the pull request: CI has no GPU.
- Repeatable output is a feature: two runs, and runs with different `--workers`, normally give the same file. If your change can alter output bytes, run `SEEK2MP4_TEST_SAME_BYTES=1 npm test`, which asks for the same bytes everywhere, and mention the result.
- To compare two renders in a test, use `assertSamePicture` from `./same-picture.mjs`, not a hash. It accepts other bytes when no frame differs visibly, and fails on a late frame, a missing one, a visible difference or other sound.
- Performance claims need numbers: the command, the machine and the wall time before and after, ideally the median of 3 runs. `npx seek2mp4 bench` and `--stats` help.

## Pull requests

- Keep one change per pull request, with a test that fails without it.
- **PR rules** checks every pull request, and **CI result** sums up the tests. Both have to pass. The rules, with the reasons, are in the [security standard](docs/security-standard.md#pull-requests). In short: no binaries (send the source, CI builds it), no install scripts, no new dependency without a reason, no hidden characters.
- Changes to workflows, scripts, native code, `package.json` and the files for coding agents get read line by line, so they take longer. Keep them apart from the rest if you can.
- If your change opens files, listens on a port, starts a program or passes something from the page to Node.js, say what a hostile page or file could do with it.
- An AI may write the code. You read every line before you send it, and you answer for it.
- Update the docs in `docs/` when behaviour visible to users changes. Leave `package.json`'s version and `CHANGELOG.md` to the maintainer: a version that is not on npm yet is published as soon as it reaches `main` ([releasing](docs/releasing.md)).

By contributing you agree that your contribution is licensed under the Apache-2.0 license of this project.
