// Builds electron/vendor/hyperframes-*.js: the parts of HyperFrames whose numbers a render has to
// match exactly (speed ramps, clip windows, volume lanes, colour grading, effects, audio effects),
// bundled from HyperFrames' own source. The adapter itself (electron/hyperframes.cjs) is ours.
//
//   node scripts/build-hyperframes.mjs <hyperframes checkout> <@chenglou/pretext package> <esbuild binary>
//
// The results are committed, so only a move to another HyperFrames version needs this.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [source, pretext, esbuild] = process.argv.slice(2).map((p) => path.resolve(p));
if (!esbuild) {
  console.error('usage: node scripts/build-hyperframes.mjs <hyperframes checkout> <pretext package> <esbuild binary>');
  process.exit(1);
}
const packages = path.join(source, 'packages');
const core = path.join(packages, 'core', 'src').replace(/\\/g, '/');
const version = JSON.parse(fs.readFileSync(path.join(packages, 'core', 'package.json'), 'utf8')).version;

// HyperFrames' packages import each other by the names in their exports maps.
const alias = [['@chenglou/pretext', path.join(pretext, 'dist', 'layout.js')]];
for (const name of ['core', 'parsers']) {
  const { exports } = JSON.parse(fs.readFileSync(path.join(packages, name, 'package.json'), 'utf8'));
  for (const [key, entry] of Object.entries(exports)) {
    const file = typeof entry === 'string' ? entry : (entry.bun || entry.source || entry.import || entry.default);
    if (!/\.(?:ts|js)$/.test(file || '')) continue;
    const target = path.join(packages, name, file.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'));
    if (fs.existsSync(target)) alias.push([`@hyperframes/${name}${key.slice(1)}`, target]);
  }
}
alias.sort((a, b) => b[0].length - a[0].length);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-hf-build-'));
const from = (file, names) => `export { ${names} } from "${core}/${file}";`;
const bundles = {
  // Pure functions, for the page and for the audio mixer in Node.
  'hyperframes-core.cjs': {
    format: 'cjs',
    entry: [
      from('speedRamp.ts', 'sourceTimeAt, timeAtSourceTime'),
      from('runtime/playbackRate.ts', 'normalizeRateSpec'),
      from('speedRamp.ts', 'resolveRateSpec'),
      from('runtime/clipWindow.ts', 'isClipOnScreenAt'),
      from('audioFade.ts', 'readElementFades, clampFadesToDuration'),
      from('audioGain.ts', 'clampAudioGain, clipGain'),
      from('audioFx.ts', 'parseAudioFxChain, enabledAudioFxNodes'),
      from('audioAutomation.ts', 'parseAutomation, resolveAutomation, gainedVolume, gainedVolumePoints, isBentSegment, volumeSegmentSampleCount, sampleAutomationLane, VOLUME_TARGET'),
      from('audio/audioFxTail.ts', 'chainTailSeconds'),
      from('runtime/mediaVolumeEnvelope.ts', 'normaliseEnvelope')
    ]
  },
  // window.__hfFx: what a composition may use on the page beyond GSAP and CSS.
  'hyperframes-effects.js': {
    format: 'iife', global: '__hfFx',
    entry: [
      from('runtime/colorGrading.ts', 'createColorGradingRuntime, installAuthoredOpacityCapture'),
      from('runtime/vfx.ts', 'initVfx, paintVfx'),
      from('runtime/captureMotionBlur/index.ts', 'initCaptureMotionBlur, paintCaptureMotionBlur, releaseCaptureMotionBlurFrame, trackAcceleratedCanvases'),
      from('runtime/adapters/gsap.ts', 'holdFrameMarks, muteDiscreteCallbacks'),
      from('runtime/positionEdits.ts', 'applyPositionEdits'),
      from('runtime/customEase.ts', 'installStudioCustomEase'),
      from('text/fitTextFontSize.ts', 'fitTextFontSize'),
      from('text/pretext.ts', 'pretext')
    ]
  },
  // window.__hfTransitions: draws the shader transitions of @hyperframes/shader-transitions.
  'hyperframes-transitions.js': {
    format: 'iife', global: '__hfTransitions', aliases: [['html2canvas', path.join(work, 'none.js')]],
    entry: [`export { installPageSideCompositor } from "${core}/../../shader-transitions/src/engineModePageComposite.ts";`]
  },
  // window.__HF_AUDIO_FX.render(planes, rate, chain, automation)
  'hyperframes-audio-fx.js': { format: 'iife', file: path.join(packages, 'core', 'stubs', 'audio-fx-runtime-entry.ts') }
};

try {
  fs.writeFileSync(path.join(work, 'none.js'), 'export default null;');
  for (const [name, { format, global, entry, file, aliases = [] }] of Object.entries(bundles)) {
    const input = file ?? path.join(work, 'entry.ts');
    if (entry) fs.writeFileSync(input, entry.join('\n'));
    const out = path.join(repo, 'electron', 'vendor', name);
    const r = spawnSync(esbuild, [
      input, '--bundle', `--format=${format}`, ...(global ? [`--global-name=${global}`] : []), '--target=chrome120',
      '--minify-syntax', '--minify-whitespace', '--legal-comments=inline', '--charset=utf8', `--outfile=${out}`,
      `--banner:js=/* Built by scripts/build-hyperframes.mjs from HyperFrames ${version} (Apache-2.0, https://github.com/heygen-com/hyperframes). See NOTICE. */`,
      ...[...aliases, ...alias].map(([a, t]) => `--alias:${a}=${t}`)
    ], { cwd: work, stdio: 'inherit' });
    if (r.status !== 0) process.exit(1);
    console.log(`${name}: ${fs.statSync(out).size} bytes`);
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
