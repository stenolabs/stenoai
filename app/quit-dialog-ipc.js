'use strict';

/**
 * The quit confirmation, main-process side: puts the in-app dialog on screen
 * (QuitDialog.tsx) and waits for the answer.
 *
 * Reading the question may take a while, so the answer has no time limit. What
 * is bounded is the dialog itself: the renderer reports once it is in the page,
 * and without that report (a page that hangs or has crashed) the question moves
 * to a native message box, which needs no page. So there is always a way to
 * answer, and no quit has to guess one. Reloading the page that shows the
 * question ends it as "do not quit"; closing the window lets the quit go on.
 *
 * Each question has an id that the renderer sends back, so that a report or a
 * click that belongs to an earlier question does not count for this one.
 */
function registerQuitDialog({ ipcMain, dialog, getMainWindow, exposeMainWindow, shownTimeoutMs = 5000 }) {
  let open = null;
  let lastId = 0;

  ipcMain.on('quit-dialog-shown', (_event, data) => {
    if (open && data?.id === open.id) open.shown();
  });
  ipcMain.on('quit-dialog-response', (_event, data) => {
    if (open && data?.id === open.id) open.respond(data.confirmed === true);
  });

  /** Resolves true to go on quitting: confirmed, or no window left to ask in. */
  function ask(question) {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return Promise.resolve(true);
    const { webContents } = win;
    const id = lastId += 1;
    return new Promise((resolve) => {
      let timer = null;
      let nativeBox = null; // AbortController of the message box, once there is one
      const onClosed = () => settle(true);
      const onGone = () => { if (!nativeBox) askNatively(); };
      const onNavigation = (details) => {
        if (!nativeBox && details.isMainFrame && !details.isSameDocument) settle(false);
      };
      const settle = (confirmed) => {
        open = null;
        clearTimeout(timer);
        nativeBox?.abort();
        win.removeListener('closed', onClosed);
        webContents.removeListener('render-process-gone', onGone);
        webContents.removeListener('did-start-navigation', onNavigation);
        resolve(confirmed);
      };
      // From here on only the box counts: not a late click in the page, nor what
      // becomes of the page.
      const askNatively = async () => {
        clearTimeout(timer);
        nativeBox = new AbortController();
        let confirmed = false;
        try {
          exposeMainWindow(); // it may have been hidden since the question was asked
          webContents.send('hide-quit-dialog');
          const { response } = await dialog.showMessageBox(
            win, { ...nativeQuestion(question), signal: nativeBox.signal });
          confirmed = response === 1;
        } catch { /* no box, no answer: do not quit */ }
        if (open?.id === id) settle(confirmed);
      };
      const show = () => {
        if (!nativeBox && webContents.isCrashed()) {
          askNatively();
          return;
        }
        exposeMainWindow();
        if (nativeBox) return;
        // From the first show without a report: repeating it must not put the
        // native box off.
        timer ??= setTimeout(askNatively, shownTimeoutMs);
        webContents.send('show-quit-dialog', { ...question, id });
      };
      win.on('closed', onClosed);
      webContents.on('render-process-gone', onGone);
      webContents.on('did-start-navigation', onNavigation);
      open = {
        id,
        show,
        shown: () => { clearTimeout(timer); timer = null; },
        respond: (confirmed) => { if (!nativeBox) settle(confirmed); },
      };
      show();
    });
  }

  /**
   * Another quit while the question is open: bring it back to the front, since
   * the window may be hidden by now. Bounded again, so a page that hung with
   * the dialog on screen does not swallow every later quit.
   */
  function remind() {
    if (open) open.show();
  }

  return { ask, remind };
}

// Not the renderer's wording: this one is only seen when the page is stuck.
function nativeQuestion({ type, restart, jobCount = 0, noteJobCount = 0 }) {
  const verb = restart ? 'Restart' : 'Quit';
  const recordings = type === 'noteJobs' ? 0 : jobCount;
  const notes = type === 'noteJobs' ? jobCount : noteJobCount;
  const work = new Intl.ListFormat('en').format([
    type === 'recording' && 'stop the current recording',
    recordings > 0 && `cancel processing ${recordings} recording${recordings === 1 ? '' : 's'}`,
    notes > 0 && `cancel updating ${notes} note${notes === 1 ? '' : 's'}`,
  ].filter(Boolean));
  return {
    type: 'warning',
    message: type === 'recording' ? 'Recording in progress' : 'Work in progress',
    detail: `The Steno window is not responding. ${restart ? 'Restarting' : 'Quitting'} will ${work}.`,
    buttons: ['Cancel', `${verb} anyway`],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

module.exports = { registerQuitDialog };
