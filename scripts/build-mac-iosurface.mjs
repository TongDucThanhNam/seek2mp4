// Builds electron/mac-iosurface.node (macOS only): clang + the Node-API headers of this Node.js.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const testing = args.includes('--testing');
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : path.join(root, 'electron/mac-iosurface.node');
const inc = path.join(path.dirname(path.dirname(process.execPath)), 'include', 'node');
const flags = ['-O2', ...(testing ? ['-DSEEK2MP4_TESTING'] : ['-arch', 'arm64', '-arch', 'x86_64']), '-bundle', '-undefined', 'dynamic_lookup', '-I', inc,
  '-framework', 'IOSurface', '-framework', 'CoreFoundation', path.join(root, 'native/mac-iosurface/iosurface.c'), '-o', outFile];
execFileSync('clang', flags, { stdio: 'inherit' });
