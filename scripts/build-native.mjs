import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Builds native/seek2mp4_gpu.node (the Windows D3D11 / NVENC engine) from native/seek2mp4_gpu.cpp.
// The binary is not committed: the release workflow builds it on a GitHub Windows runner
// (.github/workflows/build-windows-native.yml) and puts it into the npm package.
//   --if-missing  do nothing when the file is already there, or when this is not Windows (`prepare` uses this)
//   --strict      fail instead of skipping when MSVC or fxc is missing (CI uses this)
const args = new Set(process.argv.slice(2));
const strict = args.has('--strict');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'native', 'seek2mp4_gpu.cpp');
const out = path.join(root, 'native', 'seek2mp4_gpu.node');
const obj = path.join(root, 'native', 'seek2mp4_gpu.obj');

if (args.has('--if-missing') && (process.platform !== 'win32' || fs.existsSync(out))) process.exit(0);
if (process.platform !== 'win32') {
  console.error('native/seek2mp4_gpu.node is a Windows addon: build it on Windows with the MSVC Build Tools.');
  process.exit(strict ? 1 : 0);
}

function findVcvars() {
  const bases = [
    'C:\\Program Files (x86)\\Microsoft Visual Studio',
    'C:\\Program Files\\Microsoft Visual Studio'
  ];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    for (const year of fs.readdirSync(base).sort().reverse()) {
      const yp = path.join(base, year);
      if (!fs.statSync(yp).isDirectory()) continue;
      for (const ed of ['BuildTools', 'Community', 'Professional', 'Enterprise']) {
        const vc = path.join(yp, ed, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
        if (fs.existsSync(vc)) return vc;
      }
    }
  }
  return null;
}

const vcvars = findVcvars();
if (!vcvars) {
  console.error('MSVC Build Tools not found; skipping native D3D11 addon build (WebGL2 fallback will be used).');
  process.exit(strict ? 1 : 0);
}

const cppText = fs.readFileSync(src, 'utf8');
const shaderNames = [
  'kAccumCsHlsl',
  'kPackYuvSumCsHlsl',
  'kPackYuvDirectCsHlsl',
  'kPackNv12DirectCsHlsl',
  'kPackNv12SumCsHlsl',
  'kNvofPrepFlowCsHlsl',
  'kNvofDilateHCsHlsl',
  'kNvofDilateVCsHlsl',
  'kNvofBlurNv12CsHlsl',
  'kNvofBlurYuvCsHlsl',
  'kCsFlowDownsampleHlsl',
  'kCsFlowMatchCoarseHlsl',
  'kCsFlowMatchRefineHlsl',
  'kCsFlowMedian3x3Hlsl',
  'kCsFlowFinalizeL0Hlsl',
  'kCsFlowCutDetectHlsl',
  'kCsFlowPrepConfCsHlsl',
  'kCsFlowBlurNv12CsHlsl',
  'kCompositeVideoNv12CsHlsl',
  'kCompositeVideoBgraCsHlsl',
  'kStillDigestCsHlsl'
];
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-fxc-'));
let usePrecompiled = false;
try {
  try {
    const parts = ['#pragma once\n// Auto-generated build-time precompiled CS 5.0 DXBC bytecode.\n'];
    const fxcCmds = [];
    const headerPaths = [];
    for (const name of shaderNames) {
      const re = new RegExp(`static const char\\* ${name} = R"HLSL\\(([\\s\\S]*?)\\)HLSL";`);
      const m = re.exec(cppText);
      if (!m) throw new Error(`Shader ${name} not found in ${src}`);
      const hlslPath = path.join(tmpDir, `${name}.hlsl`);
      const outH = path.join(tmpDir, `${name}.h`);
      fs.writeFileSync(hlslPath, m[1], 'ascii');
      const varName = name.replace(/Hlsl$/, 'Dxbc');
      fxcCmds.push(`fxc /nologo /T cs_5_0 /O3 /Vn ${varName} /Fh "${outH}" "${hlslPath}"`);
      headerPaths.push(outH);
    }
    execSync(`"${vcvars}" >nul && ${fxcCmds.join(' && ')}`, { stdio: 'inherit', shell: 'cmd.exe' });
    for (const hp of headerPaths) parts.push(fs.readFileSync(hp, 'ascii'));
    fs.writeFileSync(path.join(tmpDir, 'shaders_dxbc.h'), parts.join('\n'), 'ascii');
    usePrecompiled = true;
  } catch (err) {
    if (strict) throw err;
    console.warn('fxc.exe precompilation skipped (falling back to runtime D3DCompile):', err?.message || err);
  }

  const extraFlags = usePrecompiled ? `/DUSE_PRECOMPILED_DXBC /I "${tmpDir}"` : '';
  const cmd = `"${vcvars}" >nul && cl /nologo /LD /O2 /EHsc ${extraFlags} "${src}" /Fe:"${out}" /Fo:"${obj}"`;
  execSync(cmd, { stdio: 'inherit', shell: 'cmd.exe' });
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  for (const ext of ['.obj', '.lib', '.exp']) {
    const p = path.join(root, 'native', 'seek2mp4_gpu' + ext);
    try { fs.unlinkSync(p); } catch {}
  }
}
console.log(`Built native D3D11 addon (${usePrecompiled ? 'precompiled DXBC' : 'runtime D3DCompile'}):`, out);
