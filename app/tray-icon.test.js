// The tray icon is set once per change (main.js). Setting it twice in a row
// loses the recording dot in GNOME's indicator extension.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const functionSource = (name) => {
  const match = source.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(match, `${name} must exist in main.js`);
  return match[0];
};

function trayOn(platform, { recording = false } = {}) {
  const icons = [];
  const handlers = [];
  const calls = [];
  const iconName = (icon) => path.basename(icon.path, '.png');
  class Tray {
    constructor(icon) { icons.push(iconName(icon)); }
    setImage(icon) { icons.push(iconName(icon)); }
    setToolTip() {}
    on(event, handler) { handlers.push([event, handler]); }
  }
  const context = vm.createContext({
    Tray,
    path,
    process: { platform },
    app: { isPackaged: false },
    __dirname: '/app',
    nativeImage: { createFromPath: (p) => ({ path: p, setTemplateImage() {} }) },
    currentRecordingProcess: null,
    systemAudioRecordingActive: recording,
    updateTrayMenu() {},
    syncTrayRecordingIndicator() {},
    IS_E2E_HEADLESS: false,
    mayExposeMainWindow: () => true,
    mainWindow: {
      isDestroyed: () => false,
      isMinimized: () => true,
      isVisible: () => false,
      restore: () => calls.push('restore'),
      show: () => calls.push('show'),
      focus: () => calls.push('focus'),
    },
  });
  vm.runInContext([
    'let tray = null; let trayShowsRecordingIcon = false;',
    ...['getTrayIconPath', 'wantsRecordingIcon', 'createTray', 'updateTrayIcon', 'showAndFocusWindow', 'exposeMainWindow'].map(functionSource),
    'createTray();',
  ].join('\n'), context);
  return { icons, update: context.updateTrayIcon, handlers, calls };
}

test('starting a recording sets the icon once, although two places report it', () => {
  const { icons, update } = trayOn('linux');
  update(true);
  update(true);
  update(false);
  update(false);
  assert.deepEqual(icons, ['trayIconLinux', 'trayIconRecordingLinux', 'trayIconLinux']);
});

test('a tray created during a recording has the dot from the start', () => {
  const { icons, update } = trayOn('linux', { recording: true });
  update(true);
  assert.deepEqual(icons, ['trayIconRecordingLinux']);
});

test('macOS keeps the plain icon', () => {
  const { icons, update } = trayOn('darwin', { recording: true });
  update(true);
  assert.deepEqual(icons, ['trayIconTemplate']);
});

// Windows and KDE do nothing on a left click unless the app handles it.
test('on Linux and Windows a click on the tray icon shows the window', () => {
  for (const platform of ['linux', 'win32']) {
    const { handlers, calls } = trayOn(platform);
    assert.deepEqual(handlers.map(([event]) => event), ['click']);
    assert.deepEqual(calls, []);
    handlers[0][1]();
    assert.deepEqual(calls, ['restore', 'show', 'focus']);
  }
});

test('macOS keeps its own click behaviour', () => {
  assert.deepEqual(trayOn('darwin').handlers, []);
});
