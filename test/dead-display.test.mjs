import { describe, it } from './parts.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CPU_BACKEND_ARGS, CPU_BACKEND_GPU_WEBGL_ARGS, swiftShaderEnv } from '../dist/env.js';
import { probePage, render } from '../dist/index.js';

describe('DISPLAY names an X server that does not exist', () => {
  it('is only cleared for SwiftShader on Linux', () => {
    assert.deepEqual(swiftShaderEnv(CPU_BACKEND_ARGS, 'linux'), { DISPLAY: '' });
    assert.deepEqual(swiftShaderEnv(CPU_BACKEND_GPU_WEBGL_ARGS, 'linux'), {});
    assert.deepEqual(swiftShaderEnv(CPU_BACKEND_ARGS, 'darwin'), {});
    assert.deepEqual(swiftShaderEnv(), {});
  });

  it('a WebGL page still renders and can still be probed', { skip: process.platform !== 'linux' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek2mp4-display-'));
    const env = { DISPLAY: ':9999', SEEK2MP4_CPU_WEBGL: 'swiftshader', SEEK2MP4_ARC: '0' };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      const entry = path.join(dir, 'page.html');
      const output = path.join(dir, 'out.mp4');
      fs.writeFileSync(entry, `<body><script>
        if (!document.createElement('canvas').getContext('webgl')) throw new Error('no WebGL');
        window.__fx = { bridge: 1, ready: true, duration: 0.5, fps: 10, seek() {} };
        window.seek = (t) => { document.body.style.background = 'rgb(' + Math.round(t * 400) + ',0,0)'; };
      </script>`);
      assert.equal((await probePage({ entry })).fx?.duration, 0.5);
      const res = await render({ entry, output, width: 128, height: 96, fps: 10, duration: 0.5, workers: 1, encoder: 'x264' });
      assert.equal(res.frames, 5);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
