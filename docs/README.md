# seek2mp4 docs

[← Project README](../README.md)

Start with the [project README](../README.md). Each page below goes one level deeper.

## Using seek2mp4

| Page | Read it when you want to… |
| --- | --- |
| [installation.md](installation.md) | Install by hand or with an AI agent, understand what `setup` checks and the fixes it suggests, install the agent skill, run the tests |
| [pages.md](pages.md) | Write a page: the `window.seek(t)` contract, adapters for Remotion/Hyperframes/`<video>`/CSS animations, determinism, fonts and caching, `vh` caveat |
| [options.md](options.md) | Look up every render option, CLI command and environment variable, and which option to pick for a goal |
| [api.md](api.md) | Render from Node.js: `render()`, warm `createRenderer()`, live `renderStream()` |
| [features.md](features.md) | Understand motion blur (subframes, atlas, `--nvof`), audio, live streaming, the daemon, encoders, and current limitations |
| [benchmarks.md](benchmarks.md) | Benchmark your machine and compare with reference numbers |
| [cpu-backend.md](cpu-backend.md) | Render on Linux, macOS, a container or Colab: install, speed, what failed on the Mac VM, and what differs from the Windows GPU path |

## Working on seek2mp4

| Page | Read it when you want to… |
| --- | --- |
| [architecture.md](architecture.md) | Learn the process and thread model: orchestrator, Electron hosts, native addon, muxers |
| [internals.md](internals.md) | See what each step of the direct NVIDIA pipeline does and which variable disables it |
| [PERFORMANCE-RESEARCH.md](PERFORMANCE-RESEARCH.md) | Continue optimizing: an index of every experiment so far, by topic, with its result, the refuted ideas and the open work. Method, tools, hardware ceilings and one file per round are in [`research/`](research/) (Vietnamese) |
| [research/machines.md](research/machines.md) | Tune seek2mp4 for one machine, old or new: reference numbers, steps, and which defaults were tuned on which hardware (Vietnamese) |
| [../skills/seek2mp4/SKILL.md](../skills/seek2mp4/SKILL.md) | See what AI agents are told about seek2mp4 |
