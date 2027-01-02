'use strict';
// Rendered pages get no permission: camera, microphone, location, notifications, the clipboard,
// opening another program through a link with another scheme (openExternal), and the rest. A render
// needs none of them, and Electron grants them all when no handler is set. Fullscreen stays allowed:
// it does nothing in an offscreen window, and some pages call it. Pages open no window and save no file.
const ALLOWED = new Set(['fullscreen']);

function denyPagePermissions(ses) {
  if (!ses || ses.__seek2mp4Permissions) return;
  ses.__seek2mp4Permissions = true;
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED.has(permission));
  // A download would ask on the user's screen where to save the file.
  ses.on('will-download', (ev) => ev.preventDefault());
}

// Every session of this Electron process, the default one and each partition made later.
function denyPermissionsInApp(electron) {
  // A window that a page opens would load and show on the user's screen, and is never part of the video.
  electron.app.on('web-contents-created', (_ev, wc) => wc.setWindowOpenHandler(() => ({ action: 'deny' })));
  electron.app.on('session-created', denyPagePermissions);
  electron.app.whenReady().then(() => denyPagePermissions(electron.session.defaultSession));
}

module.exports = { denyPagePermissions, denyPermissionsInApp };
