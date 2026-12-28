'use strict';
// Electron main process of the canvas-direct experiment: one hidden window, no compositor output.
// Settings come from run.mjs in SEEK2MP4_CANVAS_DIRECT (JSON).
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const cfg = JSON.parse(process.env.SEEK2MP4_CANVAS_DIRECT);

app.whenReady().then(async () => {
  ipcMain.on('log', (_e, line) => process.stdout.write(line + '\n'));
  ipcMain.on('done', (_e, code) => app.exit(code));
  const win = new BrowserWindow({
    show: false, width: cfg.W, height: cfg.H,
    webPreferences: { sandbox: false, contextIsolation: false, backgroundThrottling: false, preload: path.join(__dirname, 'preload.cjs') }
  });
  const wc = win.webContents;
  wc.on('render-process-gone', (_e, d) => { process.stdout.write(`renderer gone: ${d.reason}\n`); app.exit(2); });
  // A window that is never shown can report a 1x1 viewport. Pages get W x (H + 1), as in a real render,
  // where the extra row holds the frame marker.
  await win.loadURL('about:blank');
  wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: cfg.W, height: cfg.H + 1, deviceScaleFactor: 1, mobile: false });
  await win.loadURL(cfg.url);
}).catch((err) => { process.stdout.write(`${err && err.stack || err}\n`); app.exit(1); });
