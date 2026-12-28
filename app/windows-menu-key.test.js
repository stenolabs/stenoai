'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createWindowsMenuKey } = require('./windows-menu-key');

function setup() {
  const opened = [];
  const win = Object.assign(new EventEmitter(), { webContents: new EventEmitter() });
  const menuKey = createWindowsMenuKey(target => opened.push(target));
  menuKey.attach(win);
  const key = (type, name, extra = {}) => {
    let prevented = false;
    win.webContents.emit('before-input-event', { preventDefault() { prevented = true; } }, {
      type, key: name, isAutoRepeat: false, alt: false, control: false, shift: false, meta: false, ...extra,
    });
    return prevented;
  };
  return { win, menuKey, opened, key };
}

test('Alt on its own opens the menu on release, once', () => {
  const { win, opened, key } = setup();
  assert.equal(key('keyDown', 'Alt', { alt: true }), false);
  assert.equal(opened.length, 0);
  assert.equal(key('keyUp', 'Alt'), true);
  assert.deepEqual(opened, [win]);
  assert.equal(key('keyUp', 'Alt'), false);
  assert.equal(opened.length, 1);
});

test('F10 opens the menu, but not with a modifier or while held', () => {
  const { opened, key } = setup();
  assert.equal(key('keyDown', 'F10'), true);
  assert.equal(opened.length, 1);
  for (const extra of [{ alt: true }, { control: true }, { shift: true }, { meta: true }, { isAutoRepeat: true }]) {
    assert.equal(key('keyDown', 'F10', extra), false);
  }
  assert.equal(opened.length, 1);
});

test('Alt used for something else does not open the menu', () => {
  const between = {
    'another key': ({ key }) => key('keyDown', 'a', { alt: true }),
    'a click': ({ win }) => win.webContents.emit('before-mouse-event', {}, { type: 'mouseDown' }),
    'leaving the window': ({ win }) => win.emit('blur'),
    'a global shortcut': ({ menuKey }) => menuKey.cancel(),
    'holding it': ({ key }) => key('keyDown', 'Alt', { alt: true, isAutoRepeat: true }),
  };
  for (const [name, act] of Object.entries(between)) {
    const ctx = setup();
    ctx.key('keyDown', 'Alt', { alt: true });
    act(ctx);
    assert.equal(ctx.key('keyUp', 'Alt'), false, name);
    assert.equal(ctx.opened.length, 0, name);
  }
  const { opened, key } = setup();
  key('keyDown', 'Alt', { alt: true, control: true });
  key('keyUp', 'Alt');
  assert.equal(opened.length, 0);
});
