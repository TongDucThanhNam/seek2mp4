// Builds electron/mac-iosurface.node (macOS only): clang + the Node-API headers of this Node.js.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const inc = path.join(path.dirname(path.dirname(process.execPath)), 'include', 'node');
execFileSync('clang', ['-O2', '-arch', 'arm64', '-arch', 'x86_64', '-bundle', '-undefined', 'dynamic_lookup', '-I', inc,
  '-framework', 'IOSurface', '-framework', 'CoreFoundation', path.join(root, 'native/mac-iosurface/iosurface.c'), '-o', path.join(root, 'electron/mac-iosurface.node')], { stdio: 'inherit' });
