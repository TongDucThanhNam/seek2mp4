// Builds electron/mac-vt.node (macOS only).
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const inc = path.join(path.dirname(path.dirname(process.execPath)), 'include', 'node');
execFileSync('clang++', [
  '-O2', '-std=c++17', '-fobjc-arc', '-arch', 'arm64', '-bundle', '-undefined', 'dynamic_lookup',
  '-I', inc,
  '-framework', 'Foundation', '-framework', 'Metal', '-framework', 'CoreVideo',
  '-framework', 'IOSurface', '-framework', 'VideoToolbox', '-framework', 'CoreMedia',
  path.join(root, 'native/mac-vt/engine.mm'),
  '-o', path.join(root, 'electron/mac-vt.node')
], { stdio: 'inherit' });
