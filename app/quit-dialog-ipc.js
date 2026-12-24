'use strict';

/**
 * The quit confirmation, main-process side: puts the in-app dialog on screen
 * (QuitDialog.tsx) and waits for the answer.
 *
 * Reading the question may take a while, so the answer has no time limit. What
 * is bounded is the dialog itself: the renderer reports once it is in the page,
 * and without that report (a wedged React tree) the question ends as "do not
 * quit", which preserves a running recording. It also ends when the page or the
 * window that shows the dialog goes away, so no quit is left waiting for an
 * answer nobody can give any more.
 *
 * Each question has an id that the renderer sends back, so that a report or a
 * click that belongs to an earlier question does not count for this one.
 */
function registerQuitDialog({ ipcMain, getMainWindow, exposeMainWindow, shownTimeoutMs = 5000 }) {
  let open = null;
  let lastId = 0;

  ipcMain.on('quit-dialog-shown', (_event, data) => {
    if (open && data?.id === open.id) open.shown();
  });
  ipcMain.on('quit-dialog-response', (_event, data) => {
    if (open && data?.id === open.id) open.settle(data.confirmed === true);
  });

  /** Resolves true to go on quitting: confirmed, or no window left to ask in. */
  function ask(question) {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return Promise.resolve(true);
    const { webContents } = win;
    const id = lastId += 1;
    return new Promise((resolve) => {
      let timer = null;
      const onClosed = () => settle(true);
      const onGone = () => settle(false);
      const onNavigation = (details) => {
        if (details.isMainFrame && !details.isSameDocument) settle(false);
      };
      const settle = (confirmed) => {
        open = null;
        clearTimeout(timer);
        win.removeListener('closed', onClosed);
        webContents.removeListener('render-process-gone', onGone);
        webContents.removeListener('did-start-navigation', onNavigation);
        resolve(confirmed);
      };
      const show = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          webContents.send('hide-quit-dialog');
          settle(false);
        }, shownTimeoutMs);
        exposeMainWindow();
        webContents.send('show-quit-dialog', { ...question, id });
      };
      win.on('closed', onClosed);
      webContents.on('render-process-gone', onGone);
      webContents.on('did-start-navigation', onNavigation);
      open = { id, show, settle, shown: () => clearTimeout(timer) };
      show();
    });
  }

  /**
   * Another quit while the question is open: bring it back to the front, since
   * the window may be hidden by now. Bounded again, so a renderer that died
   * with the dialog on screen does not swallow every later quit.
   */
  function remind() {
    if (open) open.show();
  }

  return { ask, remind };
}

module.exports = { registerQuitDialog };
