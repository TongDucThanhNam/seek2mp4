#!/usr/bin/env node
import { render, type EncoderChoice } from './index.js';

function printUsage(): void {
  console.log(`Usage:
  seek2mp4 render <entry> -o <output.mp4> --width <W> --height <H> --fps <fps> --duration <sec> [options]

Options:
  -o, --output <path>         Output MP4 file path (required)
  --width <px>                Frame width, even integer (required)
  --height <px>               Frame height, even integer (required)
  --fps <n>                   Frames per second (required)
  --duration <sec>            Duration in seconds (required)
  --subframes <n>             Motion-blur subframes per frame, 1-16 (default: 1)
  --shutter <n>               Shutter angle fraction, 0-1 (default: 0.5)
  --workers <n>               Parallel worker processes (default: min(4, cores/2))
  --segment-seconds <sec>     Canonical segment length in seconds (default: 2)
  --encoder <mode>            auto | nvenc | x264 (default: auto)
  --qp <n>                    NVENC constqp value (default: 14)
  --crf <n>                   x264 CRF value (default: 16)
  --ffmpeg <path>             Path to ffmpeg binary (or set SEEK2MP4_FFMPEG)
  -h, --help                  Show this help
`);
}

function parseArgs(argv: string[]) {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    printUsage();
    process.exit(0);
  }
  const cmd = argv[0];
  if (cmd !== 'render') {
    console.error(`Unknown command "${cmd}". Expected "render".`);
    printUsage();
    process.exit(1);
  }

  let entry = '';
  let output = '';
  let width = NaN;
  let height = NaN;
  let fps = NaN;
  let duration = NaN;
  let subframes: number | undefined;
  let shutter: number | undefined;
  let workers: number | undefined;
  let segmentSeconds: number | undefined;
  let encoder: EncoderChoice | undefined;
  let qp: number | undefined;
  let crf: number | undefined;
  let ffmpegPath: string | undefined;

  const take = (i: number, flag: string): string => {
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[i + 1];
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--output') { output = take(i++, a); }
    else if (a === '--width') { width = Number(take(i++, a)); }
    else if (a === '--height') { height = Number(take(i++, a)); }
    else if (a === '--fps') { fps = Number(take(i++, a)); }
    else if (a === '--duration') { duration = Number(take(i++, a)); }
    else if (a === '--subframes') { subframes = Number(take(i++, a)); }
    else if (a === '--shutter') { shutter = Number(take(i++, a)); }
    else if (a === '--workers') { workers = Number(take(i++, a)); }
    else if (a === '--segment-seconds') { segmentSeconds = Number(take(i++, a)); }
    else if (a === '--encoder') { encoder = take(i++, a) as EncoderChoice; }
    else if (a === '--qp') { qp = Number(take(i++, a)); }
    else if (a === '--crf') { crf = Number(take(i++, a)); }
    else if (a === '--ffmpeg') { ffmpegPath = take(i++, a); }
    else if (a.startsWith('-')) {
      throw new Error(`Unknown option: ${a}`);
    } else if (!entry) {
      entry = a;
    } else {
      throw new Error(`Unexpected positional argument: ${a}`);
    }
  }

  return { entry, output, width, height, fps, duration, subframes, shutter, workers, segmentSeconds, encoder, qp, crf, ffmpegPath };
}

async function main(): Promise<void> {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const res = await render(opts);
    const kb = (res.outputBytes / 1024).toFixed(1);
    console.log(
      `Rendered ${res.frames} frames (${res.segments} segment${res.segments === 1 ? '' : 's'}, `
      + `${res.workers} worker${res.workers === 1 ? '' : 's'}, ${res.encoder}) -> ${opts.output} `
      + `(${kb} KB in ${(res.wallMs / 1000).toFixed(2)}s)`
    );
  } catch (err) {
    console.error('Error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

void main();
