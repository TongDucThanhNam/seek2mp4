'use strict';
// Page code that runs with Node (the preload's world) reads local files itself for HyperFrames scenes
// and for video clips. Chromium never lets a web page load a file: URL, and neither may these readers:
// only a page that is itself a local file reads local files through Node, and never from a network
// share (file://host/..., \\host\share), which on Windows would also send the user's login to that host.
// With --strict-files, even a local page reads only the files of its own project: see page-files.cjs.
const { fileURLToPath } = require('node:url');

const isNetworkPath = (p) => /^[\\/]{2}/.test(String(p || ''));

// True when `win` and its top window are local files. A cross-origin top throws: not local. The host
// process (hyperframes-audio.ts) passes a stand-in with only document.baseURI, the entry's URL.
function isLocalPage(win) {
  try {
    if (!win) return false;
    const href = win.location ? win.location.href : win.document && win.document.baseURI;
    if (new URL(href).protocol !== 'file:') return false;
    return !win.top || win.top === win || win.top.location.protocol === 'file:';
  } catch {
    return false;
  }
}

// The local path of a file: URL that page code in `win` may read through Node, or null.
function readableLocalPath(win, url, kind = 'read') {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'file:') return null;
  if (u.host && u.host.toLowerCase() !== 'localhost') return null;
  if (!isLocalPage(win)) return null;
  let file;
  try { file = fileURLToPath(u.href.split(/[?#]/)[0]); } catch { return null; }
  if (isNetworkPath(file)) return null;
  return allowedHere(file, kind) ? file : null;
}

// In a page, the main process decides, as for what Chromium loads (page-files.cjs): with --strict-files
// only the files of the page's project. A page that cannot ask reads nothing.
// kind: 'read' for text the page gets (a scene), 'load' for media seek2mp4 decodes itself.
function allowedHere(file, kind) {
  if (process.type !== 'renderer') return true;
  try { return require('electron').ipcRenderer.sendSync('seek2mp4-page-file', file, kind) === true; } catch { return false; }
}

module.exports = { isLocalPage, isNetworkPath, readableLocalPath };
