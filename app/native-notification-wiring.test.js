'use strict';
// main.js's Notification class on Linux: what a native notification's buttons,
// click, failure and tag do. E2E keeps the toast, so nothing else runs this.
const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { checkNotificationServer, closeNativeNotifications, showNativeNotification } = require('./linux-notifications');

afterEach(closeNativeNotifications); // their timers would keep a failed run waiting

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('class Notification extends EventEmitter {');
const classSource = source.slice(start, source.indexOf('\n}\n', start) + 2);

function load({ capabilities = "'actions'", refuses = false } = {}) {
  checkNotificationServer({ run: (_file, _args, _options, done) => done(null, `([${capabilities}],)`) });
  const calls = [];
  const shown = [];
  class ElectronNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; this.open = true; shown.push(this); }
    show() { this.emit(refuses ? 'failed' : 'show'); }
    close() { this.open = false; this.emit('close'); }
  }
  const log = (name) => (...args) => { calls.push([name, ...args.filter((a) => typeof a !== 'object')]); };
  const sandbox = {
    EventEmitter, isQuitting: false, nativeNotificationsByTag: new Map(), showNativeNotification,
    require: () => ({ Notification: ElectronNotification }),
    useLinuxNativeNotifications: () => true,
    toastScheduler: { show: (n) => { calls.push(['toast', n.payload.title]); }, cancel: () => { calls.push(['toast gone']); return 'removed'; } },
    trackEvent: () => {}, exposeMainWindow: log('window'), openExternalUrl: log('open'),
    startRecordingFromUi: async (_event, ...args) => { calls.push(['record', ...args]); },
  };
  const Notification = vm.runInNewContext(`${classSource}; Notification`, sandbox);
  const show = (options, payload = {}) => {
    const n = new Notification(options);
    Object.assign(n.payload, payload);
    for (const event of ['show', 'click', 'action', 'close']) n.on(event, (arg) => calls.push([event, ...(arg ? [arg.actionIndex] : [])]));
    n.show();
    return n;
  };
  return { sandbox, calls, shown, show };
}

test('a button or a click reaches the caller, and closes the notification', () => {
  const t = load();
  const actions = [{ text: 'Resume' }, { text: 'Stop' }];
  t.show({ title: 'Paused', actions, persistent: true });
  assert.equal(t.shown[0].options.timeoutType, 'never');
  t.shown[0].emit('action', { actionIndex: 1 });
  t.show({ title: 'Note ready' });
  assert.equal(t.shown[1].options.timeoutType, 'default');
  t.shown[1].emit('click');
  assert.deepEqual(t.calls, [['show'], ['action', 1], ['close'], ['show'], ['click'], ['close']]);
  assert.deepEqual(t.shown.map((n) => n.open), [false, false]);
});

test('a pre-meeting notification opens the link and records, or only shows the window', () => {
  const meeting = { premeeting: true, meeting_url: 'https://meet.example/x', event_id: 'e1' };
  for (const [payload, press, expected] of [
    [meeting, ['action', { actionIndex: 0 }], [['open', 'https://meet.example/x', 'e1'], ['record', 'Standup', 'notification_click']]],
    [{ ...meeting, autoOpen: 'ask' }, ['action', { actionIndex: 0 }], [['open', 'https://meet.example/x', 'e1']]],
    [meeting, ['click'], [['window']]],
  ]) {
    const t = load();
    t.show({ title: 'Standup' }, payload);
    t.shown[0].emit(...press);
    assert.deepEqual(t.calls, [['show'], ...expected, ['close']]);
  }
});

test('nothing starts and nothing new appears while the app quits', () => {
  const t = load();
  t.show({ title: 'Standup' }, { premeeting: true, meeting_url: 'https://meet.example/x' });
  t.sandbox.isQuitting = true;
  t.shown[0].emit('action', { actionIndex: 0 });
  t.show({ title: 'Later' });
  assert.equal(t.shown.length, 1);
  assert.deepEqual(t.calls, [['show'], ['close'], ['close']]);
});

test('without buttons, or when the notification is refused, the toast is shown once', () => {
  const none = load({ capabilities: "'body'" });
  none.show({ title: 'x' });
  assert.equal(none.shown.length, 0);
  assert.deepEqual(none.calls, [['toast', 'x']]);

  const atOnce = load({ refuses: true });
  const n = atOnce.show({ title: 'x', tag: 'paused' });
  assert.deepEqual(atOnce.calls, [['toast', 'x']]);
  assert.equal(n._native ?? null, null, 'close() is for the toast now');
  assert.equal(atOnce.sandbox.nativeNotificationsByTag.size, 0);

  const later = load();
  const failed = later.show({ title: 'x', tag: 'paused' });
  later.shown[0].emit('failed');
  assert.equal(later.sandbox.nativeNotificationsByTag.size, 0);
  failed.close();
  assert.deepEqual(later.calls.slice(0, 3), [['show'], ['toast', 'x'], ['toast gone']]);
});

test('one with the same tag takes the place of the earlier one', () => {
  const t = load();
  t.show({ title: 'a', tag: 'paused' });
  const second = t.show({ title: 'b', tag: 'paused' });
  assert.deepEqual(t.shown.map((n) => n.open), [false, true]);
  assert.equal(t.sandbox.nativeNotificationsByTag.get('paused'), second);
  const third = t.show({ title: 'c', tag: 'paused' });
  assert.deepEqual(t.shown.map((n) => n.open), [false, false, true], 'the second is still known by its tag');
  third.close();
  assert.equal(t.shown[2].open, false);
  assert.equal(t.sandbox.nativeNotificationsByTag.size, 0);
});
