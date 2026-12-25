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
    isCrashed: () => h.crashed,
    send: (channel, payload) => sent.push(payload === undefined ? [channel] : [channel, payload]),
  });
  const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false });
  const ipcMain = new EventEmitter();
  let exposed = 0;
  const boxes = [];
  const h = { crashed: false, boxes, win, webContents, sent, ipcMain, current: win, exposed: () => exposed };
  h.dialog = registerQuitDialog({
    ipcMain,
    dialog: {
      showMessageBox: (window, options) => {
        if (h.boxThrows) throw new Error('bad options');
        return new Promise((resolve, reject) => {
          boxes.push({ window, options, answer: (response) => resolve({ response }), fail: reject });
        });
      },
    },
    getMainWindow: () => h.current,
    exposeMainWindow: () => { exposed += 1; },
  });
  h.ask = (what = QUESTION) => {
    const state = { answer: 'pending' };
    h.dialog.ask(what).then((confirmed) => { state.answer = confirmed; });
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

test('a renderer that never draws the dialog moves the question to a native box', async (t) => {
  for (const [response, confirmed] of [[1, true], [0, false]]) {
    const h = setup(t);
    const question = h.ask();
    await h.after(4_999);
    assert.equal(h.boxes.length, 0);
    await h.after(1);
    assert.equal(question.answer, 'pending');
    assert.deepEqual(h.sent, [['show-quit-dialog', { ...QUESTION, id: 1 }], ['hide-quit-dialog']]);
    assert.equal(h.boxes[0].window, h.win);
    assert.deepEqual(h.boxes[0].options.buttons, ['Cancel', 'Quit anyway']);
    assert.equal(h.boxes[0].options.cancelId, 0, 'closing the box is Cancel');

    h.dialog.remind();
    await h.after(60_000);
    assert.equal(h.boxes.length, 1, 'one box, however often it is asked for');
    h.boxes[0].answer(response);
    await h.after(0);
    assert.equal(question.answer, confirmed);
    assert.equal(h.listeners(), 0);
    t.mock.timers.reset();
  }
});

test('the native box names everything that would be stopped', async (t) => {
  const h = setup(t);
  h.crashed = true;
  for (const [question, detail] of [
    [{ type: 'recording' }, 'Quitting will stop the current recording.'],
    [{ type: 'recording', jobCount: 2, noteJobCount: 1 },
      'Quitting will stop the current recording, cancel processing 2 recordings, and cancel updating 1 note.'],
    [{ type: 'processing', jobCount: 1, noteJobCount: 2, restart: true },
      'Restarting will cancel processing 1 recording and cancel updating 2 notes.'],
    [{ type: 'noteJobs', jobCount: 3 }, 'Quitting will cancel updating 3 notes.'],
  ]) {
    h.ask(question);
    const { options, answer } = h.boxes.at(-1);
    assert.equal(options.detail, `The Steno window is not responding. ${detail}`);
    answer(0);
    await h.after(0);
  }
});

test('once the native box is open, only its answer counts', async (t) => {
  const h = setup(t);
  const question = h.ask();
  await h.after(5_000);
  assert.equal(h.exposed(), 2, 'the window may have been hidden since');
  // The page catches up, and is clicked, crashes or reloads.
  h.shown();
  h.respond(true);
  crash(h);
  reload(h);
  await h.after(0);
  assert.equal(question.answer, 'pending');
  assert.equal(h.boxes.length, 1);
  assert.equal(h.boxes[0].options.signal.aborted, false);
  h.boxes[0].answer(0);
  await h.after(0);
  assert.equal(question.answer, false);
});

test('the native box goes away with its window, and its late answer does not count', async (t) => {
  const h = setup(t);
  const question = h.ask();
  await h.after(5_000);
  h.win.emit('closed');
  await h.after(0);
  assert.equal(question.answer, true);
  assert.equal(h.boxes[0].options.signal.aborted, true);

  const next = h.ask();
  h.shown();
  h.boxes[0].answer(1);
  await h.after(0);
  assert.equal(next.answer, 'pending');
});

test('a report or click for an earlier question does not count for the next', async (t) => {
  const h = setup(t);
  h.ask();
  const late = h.id();
  h.respond(false);
  const next = h.ask();
  assert.notEqual(h.id(), late);
  h.shown(late);
  h.respond(true, late);
  await h.after(1_000);
  assert.equal(next.answer, 'pending');
  await h.after(4_000);
  assert.equal(h.boxes.length, 1, 'the late report did not stop the clock');
});

test('a crashed page is asked about natively at once, and a box that fails does not quit', async (t) => {
  const h = setup(t);
  h.crashed = true;
  const question = h.ask();
  assert.equal(h.boxes.length, 1);
  h.boxes[0].fail(new Error('no display'));
  await h.after(0);
  assert.equal(question.answer, false);

  h.boxThrows = true;
  const next = h.ask();
  await h.after(0);
  assert.equal(next.answer, false);
});

const crash = (h) => h.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
const reload = (h) => h.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });

test('reloading the page that shows the question ends it without quitting', async (t) => {
  const h = setup(t);
  const question = h.ask();
  h.shown();
  reload(h);
  await h.after(60_000);
  assert.equal(question.answer, false);
  assert.equal(h.boxes.length, 0);
  assert.equal(h.listeners(), 0);
});

test('a page that crashes under the question hands it to a native box', async (t) => {
  for (const drawn of [true, false]) {
    const h = setup(t);
    const question = h.ask();
    if (drawn) h.shown();
    crash(h);
    await h.after(60_000);
    assert.equal(question.answer, 'pending');
    assert.equal(h.boxes.length, 1);
    h.boxes[0].answer(1);
    await h.after(0);
    assert.equal(question.answer, true);
    assert.equal(h.listeners(), 0);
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

  // The page hung with the dialog on screen: it does not draw it again.
  h.dialog.remind();
  await h.after(5_000);
  h.boxes[0].answer(0);
  await h.after(0);
  assert.equal(question.answer, false);
  h.dialog.remind();
  assert.equal(h.sent.at(-1)[0], 'hide-quit-dialog', 'nothing left to bring back');
});
