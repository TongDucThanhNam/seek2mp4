'use strict';
// Which files on this computer a page opened from a file may load. Electron lets such a page load any
// file the user can read, which Chromium itself never allows: a script that the page loads from the
// web could read private files and send them away.
//
// By default nothing changes: the page loads what it loads in 0.2.12, and a render warns once when the
// page reads the contents of a file outside its project (fetch(), XMLHttpRequest, an <iframe>), the
// way a script would steal one. With --strict-files (strictFiles in the page's seek mode) the page,
// and seek2mp4's own readers of its scenes and clips, get only:
// - the project: the folder of the entry file, or the nearest folder above it with package.json or
//   hyperframes.json in it, or above that the root of a workspace (pnpm-workspace.yaml, package.json
//   with "workspaces", .git), but never the home folder or one above it. A page kept right in such a
//   folder gets the files beside it that are not hidden, and no subfolder.
// - seek2mp4's own files, the copies it makes in the temp folder, the files the render passes in the
//   page's seek mode (fonts, media), and the folders named in SEEK2MP4_PAGE_FILES (separated as in PATH).
// A file reached through a symbolic link counts where the link leads.
// A page served over http(s) loads no local file in either mode: Chromium sees to that, and
// local-files.cjs to seek2mp4's own readers.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');

const PROJECT_MARKERS = ['package.json', 'hyperframes.json'];
const MAX_LEVELS = 12;

// A network share: \\\\server\\share, //server/share, \\\\?\\UNC\\... and the sentinels above. On Windows, opening one can
// send the user's Windows login (an NTLM hash) to that computer, so seek2mp4 loads none, with or without --strict-files.
const isNetworkPath = (p) => /^[\\/]{2}/.test(String(p || '')) || /^(?:\\\\|\/\/)[?.][\\/]UNC[\\/]/i.test(String(p || ''));
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const realpathNative = fs.realpathSync.native || fs.realpathSync;
// On Windows, native realpath turns a mapped drive (Z:\x) into \\server\share\x; the JS walk keeps the drive letter.
const realpathOne = (p) => {
  const r = realpathNative(p);
  if (process.platform === 'win32' && DRIVE_PATH.test(p) && isNetworkPath(r)) {
    try { return fs.realpathSync(p); } catch {}
  }
  return r;
};
// Resolves symbolic links even when the leaf does not exist yet (by resolving the nearest existing parent).
const real = (p) => {
  const abs = path.resolve(p);
  try { return realpathOne(abs); } catch {}
  const tail = [];
  let cur = abs;
  for (let i = 0; i < 64; i++) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
    try { return path.join(realpathOne(cur), ...tail); } catch {}
  }
  return abs;
};
const OWN = real(__dirname);
const pathKey = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
const samePath = (a, b) => a !== null && b !== null && pathKey(a) === pathKey(b);
const inside = (dir, file) => {
  const rel = path.relative(dir, file);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};
const homeDir = () => { try { return real(os.homedir()); } catch { return null; } };
// Home, or a folder above it: a page there would reach every file of the user.
// The temp folder itself holds every program's files, as the root of a drive does.
const tmpRoot = () => { try { return real(os.tmpdir()); } catch { return null; } };
const tooWide = (dir, home) => path.dirname(dir) === dir || (home !== null && inside(dir, home)) || samePath(dir, tmpRoot());

const isWorkspaceRoot = (dir) => {
  if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml')) || fs.existsSync(path.join(dir, '.git'))) return true;
  try { return Boolean(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).workspaces); } catch { return false; }
};

/** The project folder of a local entry file: { dir, flat }. flat: only the files right in dir. */
function projectOf(entryFile) {
  const start = path.dirname(real(entryFile));
  const home = homeDir();
  if (tooWide(start, home)) return { dir: start, flat: true };
  let nearest = null;
  let workspace = null;
  let dir = start;
  for (let n = 0; n < MAX_LEVELS && !tooWide(dir, home); n++) {
    if (!nearest && PROJECT_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) nearest = dir;
    if (isWorkspaceRoot(dir)) workspace = dir; // the highest one: a package of a monorepo uses the root's node_modules
    dir = path.dirname(dir);
  }
  return { dir: workspace ?? nearest ?? start, flat: false };
}

const extraFolders = () => String(process.env.SEEK2MP4_PAGE_FILES || '').split(path.delimiter).filter(Boolean).map((d) => ({ dir: real(d), flat: false }));

/**
 * The files of the page at entryUrl. opts.strict: only these may be loaded; otherwise reading others
 * is only reported. opts.files: files and folders the render itself made for the page. Null for a
 * page that is not a local file: Chromium gives such a page no file.
 */
function pageFiles(entryUrl, opts = {}) {
  let entry;
  try {
    const u = new URL(String(entryUrl));
    if (u.protocol !== 'file:' || (u.host && u.host.toLowerCase() !== 'localhost')) return null;
    entry = fileURLToPath(u.href.split(/[?#]/)[0]);
  } catch {
    return null;
  }
  const strict = Boolean(opts.strict);
  const allowed = new Set();
  const folders = [];
  for (const f of opts.files || []) {
    if (!f) continue;
    const r = real(f);
    let isDir = false;
    try { isDir = fs.statSync(r).isDirectory(); } catch {}
    if (isDir) folders.push({ dir: r, flat: false });
    else allowed.add(pathKey(r));
  }
  const project = projectOf(entry);
  return { strict, project, roots: [project, ...folders, ...(strict ? extraFolders() : [])], files: allowed, warned: false };
}

/** Whether `file` (a local path) is one of the policy's files. */
function inProject(policy, file) {
  if (!policy || !file || isNetworkFile(file)) return false;
  const r = real(file);
  if (isNetworkFile(r)) return false;
  if (inside(OWN, r) || policy.files.has(pathKey(r))) return true;
  return policy.roots.some(({ dir, flat }) => (flat ? samePath(path.dirname(r), dir) && !path.basename(r).startsWith('.') : inside(dir, r)));
}

/** Whether the policy lets the page load `file`: always without strict, and never a network share. */
function mayRead(policy, file) {
  if (!file || isNetworkFile(file)) return false;
  if (!policy || !policy.strict) return true;
  return inProject(policy, file);
}

// A file: URL that names no path seek2mp4 can check, such as an encoded slash.
const UNREADABLE = '\\\\?unreadable';
/** The local path of a file: URL, '\\\\remote' for another computer, UNREADABLE, or null (not a file: URL). */
function filePathOf(url) {
  let u;
  try { u = new URL(String(url)); } catch { return /^file:/i.test(String(url)) ? UNREADABLE : null; }
  if (u.protocol !== 'file:') return null;
  if (u.host && u.host.toLowerCase() !== 'localhost') return '\\\\remote';
  try { return fileURLToPath(u.href.split(/[?#]/)[0]); } catch { return UNREADABLE; }
}

const NETWORK_TARGET = /^(?:[\\/]{2}|\\\?\?\\UNC\\|UNC\\)/i;
/**
 * Windows: whether a local path reaches a network share through a symbolic link or junction on the way
 * (C:\\proj\\media -> \\\\server\\share). Reads the links only, never what they point to, so it opens no
 * connection itself. Elsewhere a share is a mounted folder that the user set up: false.
 */
function linksToNetwork(file, platform = process.platform) {
  if (platform !== 'win32' || !file) return false;
  const p = path.win32;
  let rest = p.resolve(String(file)).split(/[\\/]+/).filter(Boolean);
  let cur = '';
  for (let hops = 0; rest.length > 0 && hops < 64; hops++) {
    const part = rest.shift();
    cur = cur ? p.join(cur, part) : part + p.sep;
    let st;
    try { st = fs.lstatSync(cur); } catch { return false; }
    if (!st.isSymbolicLink()) continue;
    let target;
    try { target = fs.readlinkSync(cur); } catch { return false; }
    if (NETWORK_TARGET.test(target)) return true;
    const next = p.resolve(p.dirname(cur), target.replace(/^\\\\\?\\/, ''));
    rest = [...next.split(/[\\/]+/).filter(Boolean), ...rest];
    cur = '';
  }
  return false;
}
/** Whether seek2mp4 must not open `file` because it is, or leads to, a network share. */
const isNetworkFile = (file) => isNetworkPath(file) || linksToNetwork(file);
/** The same for a file: URL (file://server/... included). */
const isNetworkUrl = (url) => { const f = filePathOf(url); return f !== null && f !== UNREADABLE && isNetworkFile(f); };

// What a warning shows of a path: no control characters, which a terminal would act on.
const shown = (s) => {
  const t = String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?');
  return t.length > 160 ? `${t.slice(0, 157)}...` : t;
};

const warningFor = (policy, file) => `seek2mp4: warning — the page read a file outside its project folder ${shown(policy.project.dir)}: ${shown(file)}. A script on the page could read your other files the same way; render it with --strict-files to block that (docs/pages.md, "Local files").`;

// Main process: the page of each webContents, and a guard on every session.
const policies = new Map();
const warners = new Map();

/** The files the render passes to the page in its seek mode: the font sheet's folder, media copies. */
function seekModeFiles(parsed) {
  const out = [];
  if (parsed.fonts && path.isAbsolute(parsed.fonts) && fs.existsSync(parsed.fonts)) out.push(path.dirname(parsed.fonts));
  if (parsed.media) out.push(...Object.values(parsed.media).filter((v) => typeof v === 'string'));
  return out;
}

const parseMode = (seekMode) => {
  try { return require('./page-hosts.cjs').parseSeekMode(seekMode); } catch { return {}; }
};

/** Call before webContents `id` loads entryUrl, with the page's seek mode. more: further files. */
function setPageFiles(webContentsId, entryUrl, seekMode, more = []) {
  const parsed = parseMode(seekMode);
  const policy = pageFiles(entryUrl, { strict: parsed.strictFiles, files: [...seekModeFiles(parsed), ...more] });
  if (policy) policies.set(webContentsId, policy);
  else policies.delete(webContentsId);
  if (parsed.strictFiles) processStrict = true;
}

/** The same for a page that is only probed (its length, fps or element size): strict or not. */
function setProbePageFiles(webContentsId, entryUrl, strict) {
  const policy = pageFiles(entryUrl, { strict });
  if (policy) policies.set(webContentsId, policy);
  if (strict) processStrict = true;
}
// Set once a page of this process was opened with --strict-files: a request that names no page is then refused.
let processStrict = false;
const forgetPageFiles = (webContentsId) => { policies.delete(webContentsId); warners.delete(webContentsId); };
/** fn(message) gets the warning of webContents `id` (once for each page load). */
const onPageFileWarning = (webContentsId, fn) => warners.set(webContentsId, fn);

/**
 * Whether webContents `id` may load the local path `file`. Requests that name no known page (a worker
 * of the page, a window Electron gives no id) are judged by the pages of this process: strict when
 * every page is strict. kind 'read': the page reads the contents (fetch, XHR, an iframe, a reader of
 * seek2mp4), which is reported without strict.
 */
function webContentsMayRead(id, file, kind = 'load') {
  if (!file) return false;
  const own = policies.get(id);
  // A network share, or a file: URL that names no path seek2mp4 can check: never, in any mode
  // (isNetworkPath). Neither is a file that a link on the way leads to a share (Windows).
  if (isNetworkFile(file)) return false;
  if (own) {
    if (own.strict) return inProject(own, file);
    if (kind === 'read' && !own.warned && !inProject(own, file)) {
      own.warned = true;
      const fn = warners.get(id);
      if (fn) { try { fn(warningFor(own, file)); } catch {} }
    }
    return true;
  }
  const all = [...policies.values()];
  if (all.length === 0) return !processStrict;
  // Fail closed: once any page of this process is strict, untracked/worker requests get only strict project files.
  if (processStrict || all.some((p) => p.strict)) return all.some((p) => p.strict && inProject(p, file));
  return true;
}

const READS = new Set(['xhr', 'subFrame', 'object']);

function guardPageFiles(ses) {
  if (!ses || !ses.webRequest || ses.__seek2mp4Files) return;
  ses.__seek2mp4Files = true;
  ses.webRequest.onBeforeRequest((details, callback) => {
    const file = filePathOf(details.url);
    if (file === null) return callback({});
    callback({ cancel: !webContentsMayRead(details.webContentsId, file, READS.has(details.resourceType) ? 'read' : 'load') });
  });
}

/** Guards every session of this Electron process, and answers local-files.cjs in its pages. */
function guardPageFilesInApp(electron) {
  electron.app.on('session-created', guardPageFiles);
  electron.app.whenReady().then(() => guardPageFiles(electron.session.defaultSession));
  electron.ipcMain.on('seek2mp4-page-file', (ev, file, kind) => {
    ev.returnValue = typeof file === 'string' && webContentsMayRead(ev.sender.id, file, kind === 'load' ? 'load' : 'read');
  });
}

/** The project folder of webContents `id`, for messages; null when its page is not a local file. */
const projectFolderOf = (id) => { const p = policies.get(id); return p && p.strict ? p.project.dir : null; };

module.exports = { projectFolderOf, setProbePageFiles, isNetworkFile, isNetworkUrl, linksToNetwork, pageFiles, mayRead, inProject, filePathOf, projectOf, setPageFiles, forgetPageFiles, onPageFileWarning, webContentsMayRead, guardPageFiles, guardPageFilesInApp, shown };
