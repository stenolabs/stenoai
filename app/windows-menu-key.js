'use strict';

// Without a native title bar, Alt no longer reveals the menu bar on Windows.
// This keeps the keyboard route to the application menu: Alt pressed and
// released on its own, or F10, calls openMenu.
function createWindowsMenuKey(openMenu) {
  let altAlone = false;
  const cancel = () => { altAlone = false; };
  return {
    cancel,
    attach(win) {
      win.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown') {
          altAlone = input.key === 'Alt' && !input.isAutoRepeat
            && !input.control && !input.shift && !input.meta;
          if (input.key === 'F10' && !input.isAutoRepeat
            && !input.alt && !input.control && !input.shift && !input.meta) {
            event.preventDefault();
            openMenu(win);
          }
          return;
        }
        if (input.type === 'keyUp' && input.key === 'Alt' && altAlone) {
          altAlone = false;
          event.preventDefault();
          openMenu(win);
        }
      });
      win.webContents.on('before-mouse-event', (_event, mouse) => {
        if (mouse.type === 'mouseDown') cancel();
      });
      win.on('blur', cancel);
    },
  };
}

module.exports = { createWindowsMenuKey };
