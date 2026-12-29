'use strict';

// The View menu, as Electron's `viewMenu` role builds it, except that Reload
// and Force Reload (Cmd/Ctrl+R, Shift+Cmd/Ctrl+R) ask first whether the
// window may be reloaded. A reload restarts the renderer, and the renderer
// captures the audio of a recording and shows the processing of one: reloading
// in the middle stops the capture or loses the view. The shortcuts come from
// this menu on every platform, also where the menu bar is hidden.
//
// busy() returns null when a reload is fine, else what it would interrupt
// ('recording' or 'processing'); blocked(reason) tells the user. Pure apart
// from the callbacks.
// label: '&View' off macOS gives the menu its Alt+V access key, like &File.
function viewMenuItem({ busy, blocked, label = 'View' }) {
  const reload = (ignoreCache) => (_item, win) => {
    if (!win || win.isDestroyed?.()) return;
    const reason = busy();
    if (reason) {
      blocked(reason, win);
      return;
    }
    if (ignoreCache) win.webContents.reloadIgnoringCache();
    else win.webContents.reload();
  };
  return {
    label,
    submenu: [
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: reload(false) },
      { label: 'Force Reload', accelerator: 'Shift+CmdOrCtrl+R', click: reload(true) },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  };
}

// The message for a refused reload.
function reloadBlockedMessage(reason) {
  return reason === 'recording'
    ? {
        message: 'Steno is recording',
        detail: 'Reloading the window now would stop the recording. Stop the recording first, then reload.',
      }
    : {
        message: 'Steno is processing a recording',
        detail: 'Reloading the window now would lose the processing view. Reload once processing is done.',
      };
}

module.exports = { viewMenuItem, reloadBlockedMessage };
