'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { registerQuitDialog } = require('./quit-dialog-ipc');

const QUESTION = { type: 'recording', jobCount: 2 };

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const webContents = Object.assign(new EventEmitter(), {
    send: (channel, payload) => sent.push(payload === undefined ? [channel] : [channel, payload]),
  });
  const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false });
  const ipcMain = new EventEmitter();
  let exposed = 0;
  const h = { win, webContents, sent, ipcMain, current: win, exposed: () => exposed };
  h.dialog = registerQuitDialog({
    ipcMain,
    getMainWindow: () => h.current,
    exposeMainWindow: () => { exposed += 1; },
  });
  h.ask = () => {
    const state = { answer: 'pending' };
    h.dialog.ask(QUESTION).then((confirmed) => { state.answer = confirmed; });
    return state;
  };
  // The dialog reports and answers the question it was last sent.
  h.id = () => sent.findLast(([channel]) => channel === 'show-quit-dialog')?.[1].id;
  h.shown = (id = h.id()) => ipcMain.emit('quit-dialog-shown', {}, { id });
  h.respond = (confirmed, id = h.id()) => ipcMain.emit('quit-dialog-response', {}, { id, confirmed });
  h.after = async (ms) => { t.mock.timers.tick(ms); await new Promise((r) => setImmediate(r)); };
  h.listeners = () => win.listenerCount('closed')
    + webContents.listenerCount('render-process-gone')
    + webContents.listenerCount('did-start-navigation');
  return h;
}

test('an answer counts however long the dialog has been on screen', async (t) => {
  for (const confirmed of [true, false]) {
    const h = setup(t);
    const question = h.ask();
    assert.deepEqual(h.sent, [['show-quit-dialog', { ...QUESTION, id: 1 }]]);
    assert.equal(h.exposed(), 1);
    h.shown();
    await h.after(10 * 60_000);
    assert.equal(question.answer, 'pending', 'still waiting for the person');
    h.respond(confirmed);
    await h.after(0);
    assert.equal(question.answer, confirmed);
    assert.deepEqual(h.sent, [['show-quit-dialog', { ...QUESTION, id: 1 }]], 'an answered dialog is not hidden by main');
    assert.equal(h.listeners(), 0);
    t.mock.timers.reset();
  }
});

test('a renderer that never draws the dialog ends the question without quitting', async (t) => {
  const h = setup(t);
  const question = h.ask();
  await h.after(4_999);
  assert.equal(question.answer, 'pending');
  await h.after(1);
  assert.equal(question.answer, false);
  assert.deepEqual(h.sent, [['show-quit-dialog', { ...QUESTION, id: 1 }], ['hide-quit-dialog']]);
  assert.equal(h.listeners(), 0);

  // The dialog of a renderer that catches up is on its way out: neither its
  // report nor a click on it may count for the next question.
  const late = h.id();
  h.shown(late);
  h.respond(true, late);
  const next = h.ask();
  assert.notEqual(h.id(), late);
  h.shown(late);
  h.respond(true, late);
  await h.after(1_000);
  assert.equal(next.answer, 'pending');
  await h.after(4_000);
  assert.equal(next.answer, false);
});

test('a lost page ends the question without quitting', async (t) => {
  const lose = {
    crash: (h) => h.webContents.emit('render-process-gone', {}, { reason: 'crashed' }),
    reload: (h) => h.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
  };
  for (const [name, act] of Object.entries(lose)) {
    const h = setup(t);
    const question = h.ask();
    h.shown();
    act(h);
    await h.after(0);
    assert.equal(question.answer, false, name);
    assert.equal(h.listeners(), 0, name);
    t.mock.timers.reset();
  }
});

test('moving to another screen or loading a frame keeps the question open', async (t) => {
  const h = setup(t);
  const question = h.ask();
  h.shown();
  h.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  h.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  await h.after(0);
  assert.equal(question.answer, 'pending');
});

test('without a window to ask in, the quit goes on', async (t) => {
  const h = setup(t);
  const question = h.ask();
  h.shown();
  h.win.emit('closed');
  await h.after(0);
  assert.equal(question.answer, true, 'window closed with the dialog open');

  h.current = null;
  assert.equal(await h.dialog.ask(QUESTION), true);
  h.current = { isDestroyed: () => true };
  assert.equal(await h.dialog.ask(QUESTION), true);
});

test('another quit brings the open dialog back, and only an open one', async (t) => {
  const h = setup(t);
  h.dialog.remind();
  assert.deepEqual(h.sent, []);

  const question = h.ask();
  h.shown();
  h.dialog.remind();
  assert.deepEqual(h.sent, [['show-quit-dialog', { ...QUESTION, id: 1 }], ['show-quit-dialog', { ...QUESTION, id: 1 }]]);
  assert.equal(h.exposed(), 2, 'the window may have been hidden');
  h.shown();
  await h.after(60_000);
  assert.equal(question.answer, 'pending');

  // The renderer died with the dialog on screen: it does not draw it again.
  h.dialog.remind();
  await h.after(5_000);
  assert.equal(question.answer, false);
  h.dialog.remind();
  assert.equal(h.sent.at(-1)[0], 'hide-quit-dialog', 'nothing left to bring back');
});
