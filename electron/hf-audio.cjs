'use strict';
// Mixes the sound of a HyperFrames composition that one ffmpeg filter graph cannot: volume lanes and
// scripted volume, speed ramps, effect chains, groups and a master chain. The order of the stages is
// that of HyperFrames' mixer (engine/services/audioMixer, 0.10.60):
//
//   clip:   speed -> clip gain -> effects -> volume lane -> fades
//   group:  sum of its clips -> effects -> volume lane or group volume
//   master: sum of everything -> effects
//
// src/hyperframes-audio.ts plans the job and runs this file on its own:
//   electron hf-audio.cjs job.json    when effects (Web Audio) or a script's volume need a browser
//   node hf-audio.cjs job.json        when neither does
// It writes the mix as raw stereo 48 kHz float samples to job.out, and problems to stderr.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const core = require('./vendor/hyperframes-core.cjs');

const RATE = 48000;
const RAMP_SLICE_S = 0.25;
const MAX_RAMP_SLICES = 240;
const DECODERS = 4;
const PAGE_WAIT_MS = 30000;
const say = (text) => fs.writeSync(2, `hf-audio: ${String(text).replace(/\s*\n\s*/g, ' ')}\n`);
const f6 = (n) => String(+n.toFixed(6));

// ---------------------------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------------------------

function atempo(rate) {
  const out = [];
  let r = rate;
  while (r < 0.5 - 1e-9) { out.push('atempo=0.5'); r /= 0.5; }
  while (r > 2 + 1e-9) { out.push('atempo=2'); r /= 2; }
  if (Math.abs(r - 1) > 1e-9) out.push(`atempo=${f6(r)}`);
  return out;
}

// A speed ramp as short pieces of constant speed: atempo keeps the pitch, like a browser does.
function rampGraph(lane, seconds, last) {
  const n = Math.min(MAX_RAMP_SLICES, Math.max(1, Math.ceil(seconds / RAMP_SLICE_S)));
  const step = seconds / n;
  const pieces = Array.from({ length: n }, (_, i) => {
    const from = core.sourceTimeAt(lane, i * step);
    const to = core.sourceTimeAt(lane, (i + 1) * step);
    const chain = [`atrim=start=${f6(from)}:end=${f6(to)}`, 'asetpts=PTS-STARTPTS', ...atempo((to - from) / step),
      'apad', 'asetpts=N/SR/TB', `atrim=0:${f6(step)}`];
    return `[s${i}]${chain.join(',')}[t${i}]`;
  });
  const names = (c) => pieces.map((_, i) => `[${c}${i}]`).join('');
  return [`[0:a:0]asplit=${n}${names('s')}`, ...pieces, `${names('t')}concat=n=${n}:v=0:a=1,${last.join(',')}[out]`].join(';');
}

function decode(ffmpeg, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-nostdin', '-v', 'error', ...args, '-f', 'f32le', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const parts = [];
    let errors = '';
    p.stdout.on('data', (d) => parts.push(d));
    p.stderr.on('data', (d) => { errors += d; });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) { reject(new Error(errors.trim() || `ffmpeg exited with ${code}`)); return; }
      const all = Buffer.concat(parts);
      resolve(new Float32Array(all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength - (all.byteLength % 8))));
    });
  });
}

/** The clip from its own beginning, as interleaved stereo samples. */
async function decodeClip(job, clip, index) {
  const seconds = clip.lead + clip.duration;
  const source = core.sourceTimeAt(clip.rate, seconds);
  const shape = [
    'aresample=48000',
    // A mono file plays at full level on both sides, as in a browser.
    ...(clip.mono ? ['pan=stereo|c0=c0|c1=c0'] : []),
    'aformat=sample_fmts=fltp:channel_layouts=stereo'
  ];
  let input = ['-ss', f6(clip.offset), '-t', f6(source), '-i', clip.file];
  if (clip.loop) {
    // The loop runs from the clip's offset to the end of the file, not over the whole file.
    const cycle = path.join(job.dir, `loop-${index}.wav`);
    await decode(job.ffmpeg, ['-ss', f6(clip.offset), '-i', clip.file, '-map', '0:a:0', '-c:a', 'pcm_f32le', '-ar', String(RATE), '-y', cycle, '-map', '0:a:0', '-t', '0']);
    input = ['-stream_loop', '-1', '-t', f6(source), '-i', cycle];
  }
  const filter = typeof clip.rate === 'object'
    ? ['-filter_complex', rampGraph(clip.rate, seconds, shape), '-map', '[out]']
    : ['-map', '0:a:0', '-af', [...atempo(clip.rate), ...shape].join(',')];
  const samples = await decode(job.ffmpeg, [...input, ...filter, '-t', f6(seconds)]);
  const whole = new Float32Array(2 * Math.round(seconds * RATE));
  whole.set(samples.subarray(0, whole.length));
  return whole;
}

// ---------------------------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------------------------

function multiply(samples, gainAt) {
  for (let i = 0; i < samples.length; i += 2) {
    const g = gainAt(i / 2 / RATE);
    samples[i] *= g;
    samples[i + 1] *= g;
  }
}

/** The gain of an envelope of { time, volume } points; times must not go back. */
function walkEnvelope(points) {
  let at = 0;
  return (t) => {
    while (at < points.length - 2 && t >= points[at + 1].time) at++;
    const a = points[at];
    const b = points[at + 1] || a;
    const span = b.time - a.time;
    return a.volume + (b.volume - a.volume) * (span <= 0 ? 0 : Math.min(1, Math.max(0, (t - a.time) / span)));
  };
}

/** A volume lane as points for walkEnvelope, or null when there is none. */
function lanePoints(automation, seconds, gain, gainAhead) {
  const lane = automation && automation.lanes.find((l) => l.target === core.VOLUME_TARGET);
  if (!lane || lane.points.length === 0) return null;
  const points = core.gainedVolumePoints(lane, gain, gainAhead);
  const out = [];
  if (points[0].t > 0) out.push({ time: 0, volume: points[0].v });
  points.forEach((a, i) => {
    out.push({ time: a.t, volume: a.v });
    const b = points[i + 1];
    if (!b || !core.isBentSegment(a)) return;
    const steps = core.volumeSegmentSampleCount(b.t - a.t);
    for (let k = 1; k < steps; k++) {
      const t = a.t + ((b.t - a.t) * k) / steps;
      out.push({ time: t, volume: core.gainedVolume(core.sampleAutomationLane(lane, t), gain, gainAhead) });
    }
  });
  const last = points[points.length - 1];
  if (seconds > last.t) out.push({ time: seconds, volume: last.v });
  return core.normaliseEnvelope(out, 0, gain);
}

function readEffects(owner, what) {
  try {
    const chain = owner.fx ? core.parseAudioFxChain(owner.fx) : undefined;
    const automation = owner.automation ? core.resolveAutomation(core.parseAutomation(owner.automation), chain) : null;
    const active = Boolean(chain) && core.enabledAudioFxNodes(chain).length > 0;
    return { chain: active ? chain : null, automation };
  } catch (e) {
    throw new Error(`the effects of ${what} cannot be read: ${e.message}`);
  }
}

const fade = (inS, outS, seconds) => (t) => (inS > 0 ? Math.min(1, t / inS) : 1) * (outS > 0 ? Math.min(1, Math.max(0, (seconds - t) / outS)) : 1);

function addTo(bus, samples, atSeconds) {
  const at = 2 * Math.round(atSeconds * RATE);
  const n = Math.min(samples.length, bus.length - at);
  for (let i = 0; i < n; i++) bus[at + i] += samples[i];
}

// ---------------------------------------------------------------------------------------------
// The browser: effects run on Web Audio, and a script's volume tween needs its page
// ---------------------------------------------------------------------------------------------

async function openBrowser(job) {
  const { app, BrowserWindow, ipcMain } = require('electron');
  require('./page-permissions.cjs').denyPermissionsInApp(require('electron'));
  const pageFileAccess = require('./page-files.cjs');
  pageFileAccess.guardPageFilesInApp(require('electron'));
  app.setPath('userData', path.join(job.dir, 'electron'));
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  if (!job.page) app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});
  await app.whenReady();
  const open = (extra) => new BrowserWindow({
    show: false, webPreferences: { offscreen: true, nodeIntegration: false, contextIsolation: false, sandbox: false, backgroundThrottling: false, ...extra }
  });

  let fxWindow = null;
  const effects = async (samples, chain, automation) => {
    if (!fxWindow) {
      fxWindow = open({ nodeIntegration: true });
      const html = path.join(job.dir, 'effects.html');
      fs.writeFileSync(html, '<!doctype html><title>effects</title>'); // a file: AudioWorklet needs a secure page
      await fxWindow.loadFile(html);
      await fxWindow.webContents.executeJavaScript(fs.readFileSync(path.join(__dirname, 'vendor', 'hyperframes-audio-fx.js'), 'utf8') + '\n;0');
    }
    const file = path.join(job.dir, 'effects.f32');
    fs.writeFileSync(file, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
    await fxWindow.webContents.executeJavaScript(`(async () => {
      const fs = require('fs');
      const raw = fs.readFileSync(${JSON.stringify(file)});
      const s = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
      const planes = [0, 1].map((c) => Float32Array.from({ length: s.length / 2 }, (_, i) => s[2 * i + c]));
      const [l, r] = await window.__HF_AUDIO_FX.render(planes, ${RATE}, ${JSON.stringify(JSON.stringify(chain))}, ${automation ? JSON.stringify(JSON.stringify(automation)) : 'undefined'});
      const out = new Float32Array(2 * l.length);
      for (let i = 0; i < l.length; i++) { out[2 * i] = l[i]; out[2 * i + 1] = (r || l)[i]; }
      fs.writeFileSync(${JSON.stringify(file)}, Buffer.from(out.buffer));
    })()`);
    const raw = fs.readFileSync(file);
    return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  };

  /** Per media element of the page, the volume its scripts give it over the film, or null. */
  const scriptedVolumes = async () => {
    const { url, width, height, fps } = job.page;
    const [, mode, extra] = /^([^:]*)(?::(.*))?$/s.exec(job.page.seekMode);
    const seekMode = `${mode}:${JSON.stringify({ ...(extra ? JSON.parse(extra) : {}), audioProbe: true })}`;
    const adapterOpts = JSON.stringify({ fps, mode: seekMode, width, height });
    ipcMain.on('seek2mp4-page-config', (ev) => { ev.returnValue = { seekMode }; });
    const win = open({ preload: path.join(__dirname, 'preload.cjs') });
    win.setContentSize(width, height);
    pageFileAccess.setPageFiles(win.webContents.id, url, job.page.seekMode, [job.dir]);
    await win.loadURL(url);
    const result = await win.webContents.executeJavaScript(`(async () => {
      const wait = window.__seek2mp4VT && window.__seek2mp4VT.natives ? window.__seek2mp4VT.natives.setTimeout : window.setTimeout.bind(window);
      for (let waited = 0; waited < ${PAGE_WAIT_MS}; waited += 50) {
        const r = await window.__seek2mp4InstallAdapter(${adapterOpts});
        if (r && r.installed) break;
        await new Promise((done) => wait(done, 50));
      }
      const state = window.__seek2mp4Hyperframes;
      return state && state.probeVolumes ? state.probeVolumes(${job.totalSec}, ${Math.min(60, fps)}) : null;
    })()`);
    win.destroy();
    return result;
  };
  return { effects, scriptedVolumes, close: () => app.exit(0) };
}

// ---------------------------------------------------------------------------------------------
// The mix
// ---------------------------------------------------------------------------------------------

async function mix(job, browser) {
  const total = 2 * Math.round(job.totalSec * RATE);
  const volumes = job.page ? await browser.scriptedVolumes() : null;
  if (job.page && !volumes) say('the page has no timeline to read volume changes from.');
  const groups = job.groups.map((g) => ({ ...g, bus: null }));
  const master = new Float32Array(total);

  const mixClip = async (clip, index) => {
    const what = `the clip ${clip.name}`;
    const { chain, automation } = readEffects(clip, what);
    const seconds = clip.lead + clip.duration;
    let points = lanePoints(automation, seconds, clip.volume, Boolean(chain));
    const scripted = !points && volumes ? (volumes.find((v) => v.index === clip.media && v.id === clip.id) || {}).points : null;
    if (scripted) points = core.normaliseEnvelope(scripted, clip.start - clip.lead, clip.volume);
    let samples = await decodeClip(job, clip, index);
    if (chain) {
      const gain = core.clipGain(clip.volume, Boolean(scripted));
      if (gain !== 1) multiply(samples, () => gain);
      samples = await inTurn(() => browser.effects(samples, chain, automation)); // may be longer: a reverb rings on
    }
    if (points && points.length > 0) multiply(samples, walkEnvelope(points));
    else if (!chain && clip.volume !== 1) multiply(samples, () => core.clampAudioGain(clip.volume));
    samples = samples.subarray(2 * Math.round(clip.lead * RATE));
    if (clip.fadeIn > 0 || clip.fadeOut > 0) multiply(samples, fade(clip.fadeIn, clip.fadeOut, clip.duration));
    const group = groups[clip.group];
    if (group && !group.bus) group.bus = new Float32Array(total);
    addTo(group ? group.bus : master, samples, clip.start);
  };
  // One effect window, one job at a time.
  let queue = Promise.resolve();
  const inTurn = (run) => { const p = queue.then(run); queue = p.catch(() => {}); return p; };

  const todo = job.clips.map((c, i) => [c, i]);
  await Promise.all(Array.from({ length: DECODERS }, async () => {
    for (let next = todo.shift(); next; next = todo.shift()) await mixClip(...next);
  }));

  for (const g of groups) {
    if (!g.bus) continue;
    const { chain, automation } = readEffects(g, `the audio group ${g.id}`);
    const points = lanePoints(automation, job.totalSec, g.volume, false);
    let samples = g.bus;
    if (chain) samples = await browser.effects(samples, chain, automation);
    const gain = core.clampAudioGain(g.volume);
    multiply(samples, points ? walkEnvelope(points) : () => gain);
    addTo(master, samples, 0);
  }
  const { chain } = readEffects({ fx: job.master }, 'the composition');
  const out = chain ? (await browser.effects(master, chain, null)).subarray(0, total) : master;
  fs.writeFileSync(job.out, Buffer.from(out.buffer, out.byteOffset, out.byteLength));
}

async function main(jobFile) {
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  const browser = process.versions.electron ? await openBrowser(job) : null;
  await mix(job, browser);
  if (browser) browser.close();
}

const jobFile = process.argv.slice(1).reverse().find((a) => /\.json$/i.test(a));
main(jobFile).catch((e) => {
  say(e && e.message ? e.message : String(e));
  if (process.versions.electron) require('electron').app.exit(1); else process.exit(1);
});
