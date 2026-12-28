const { beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  BUTTONS_LIFETIME_MS, checkNotificationServer, closeNativeNotifications, escapeBodyMarkup, nativeNotificationFor,
  parseCapabilities, showNativeNotification,
} = require('./linux-notifications');

test('the body is escaped for servers that read markup, the title is not', () => {
  assert.equal(escapeBodyMarkup('R&D <b>'), 'R&amp;D &lt;b&gt;');
  assert.equal(escapeBodyMarkup(undefined), '');
  const { options } = nativeNotificationFor({ title: 'R&D', body: 'Q&A' });
  assert.equal(options.title, 'R&D');
  assert.equal(options.body, 'Q&amp;A');
});

test('a generic toast keeps its buttons and its lifetime', () => {
  const n = nativeNotificationFor({ title: 'Note ready', detail: '3 action items', body: 'Weekly', actions: [{ text: 'Summarise' }] });
  assert.equal(n.options.title, 'Note ready · 3 action items');
  assert.deepEqual(n.options.actions, [{ type: 'button', text: 'Summarise' }]);
  assert.deepEqual(n.keys, ['action:0']);
  assert.equal(n.options.timeoutType, 'default');
  assert.equal(n.options.urgency, 'normal');
  const paused = nativeNotificationFor({ title: 'Recording paused' }, { persistent: true }).options;
  assert.deepEqual([paused.timeoutType, paused.urgency], ['never', 'critical']);
});

test('pre-meeting toasts get Join & take notes, or Open when asked', () => {
  const join = nativeNotificationFor({ title: 'Standup', premeeting: true, time: '10:00', attendees: 'Ana, Bo', meeting_url: 'https://meet.example/x' });
  assert.equal(join.options.body, '10:00\nAna, Bo');
  assert.deepEqual(join.options.actions.map((a) => a.text), ['Join & take notes']);
  assert.deepEqual(join.keys, ['join']);
  const noUrl = nativeNotificationFor({ title: 'Standup', premeeting: true, meeting_url: 'javascript:alert(1)' });
  assert.equal(noUrl.options.actions[0].text, 'Take notes');
  const ask = { title: 'Open Standup?', premeeting: true, autoOpen: 'ask', body: 'meet.example', time: '10:00' };
  const open = nativeNotificationFor({ ...ask, meeting_url: 'https://meet.example/x' });
  assert.equal(open.options.body, '10:00\nmeet.example');
  assert.deepEqual(open.keys, ['open']);
  assert.deepEqual(nativeNotificationFor(ask).keys, []);
});

const WITH_BUTTONS = "(['actions', 'body'],)\n";
function answerWith(stdout) {
  checkNotificationServer({ run: (_file, _args, _options, done) => done(null, stdout) });
}
beforeEach(() => answerWith(WITH_BUTTONS));

function fakeElectron({ supported = true, closeEmits = true } = {}) {
  const made = [];
  class Fake extends EventEmitter {
    constructor(options) { super(); this.options = options; made.push(this); }
    show() { this.shown = true; this.emit('show'); }
    close() { this.closeCalls = (this.closeCalls || 0) + 1; if (closeEmits) this.emit('close'); }
    static isSupported() { return supported; }
  }
  return { Fake, made };
}

function record() {
  const seen = [];
  return {
    seen,
    onShow: () => seen.push('show'),
    onAction: (key) => seen.push(key),
    onClosed: () => seen.push('closed'),
    onFailed: () => seen.push('failed'),
  };
}

test('a click or a button is routed by key once, and the notification is gone after it', () => {
  // Electron reports no close after a click.
  for (const [event, details, key] of [['click', undefined, 'default'], ['action', { actionIndex: 0 }, 'action:0']]) {
    const { Fake, made } = fakeElectron({ closeEmits: false });
    const r = record();
    showNativeNotification(Fake, { title: 'Paused', actions: [{ text: 'Resume' }] }, r);
    made[0].emit('action', { actionIndex: 4 });
    made[0].emit(event, details);
    made[0].emit('click');
    made[0].emit('close');
    assert.deepEqual(r.seen, ['show', key, 'closed']);
    assert.equal(made[0].closeCalls, 1);
  }
});

test('an action that closes the notification itself still reports one close', () => {
  const { Fake, made } = fakeElectron();
  const r = record();
  const handle = showNativeNotification(Fake, { title: 'x' }, { ...r, onAction: () => handle.close() });
  made[0].emit('click');
  assert.deepEqual(r.seen, ['show', 'closed']);
  assert.equal(made[0].closeCalls, 1);
});

test('buttons do not outlive their moment, plain and persistent notifications stay', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Fake, made } = fakeElectron();
  const actions = [{ text: 'Take Notes' }];
  showNativeNotification(Fake, { title: 'Meeting detected', actions }, record());
  showNativeNotification(Fake, { title: 'Note ready' }, record());
  const paused = showNativeNotification(Fake, { title: 'Paused', actions }, { ...record(), persistent: true });
  t.mock.timers.tick(BUTTONS_LIFETIME_MS);
  assert.deepEqual(made.map((n) => n.closeCalls || 0), [1, 0, 0]);
  paused.close();
});

test('quitting closes what is still there', () => {
  const { Fake, made } = fakeElectron();
  showNativeNotification(Fake, { title: 'a' }, record());
  showNativeNotification(Fake, { title: 'b' }, record());
  closeNativeNotifications();
  assert.deepEqual(made.map((n) => n.closeCalls), [1, 1]);
});

test('a server without buttons leaves it to the toast', () => {
  answerWith("(['body', 'body-markup'],)\n");
  assert.equal(showNativeNotification(fakeElectron().Fake, { title: 'x' }, record()), null);
  assert.deepEqual(parseCapabilities("(['actions', 'body'],)\n"), ['actions', 'body']);
  assert.deepEqual(parseCapabilities('(@as [],)'), []);
  assert.deepEqual(parseCapabilities('?'), []);
});

test('a server without markup gets the body as it is', () => {
  for (const [capabilities, body] of [["'body-markup', ", 'Q&amp;A'], ['', 'Q&A']]) {
    answerWith(`([${capabilities}'actions'],)`);
    const { Fake, made } = fakeElectron();
    showNativeNotification(Fake, { title: 'x', body: 'Q&A' }, record());
    assert.equal(made[0].options.body, body);
  }
});

test('the toast is used until the server has answered, and a failed question is asked again', () => {
  const { Fake } = fakeElectron();
  const show = () => showNativeNotification(Fake, { title: 'x' }, record());
  const questions = [];
  checkNotificationServer({ run: (_file, _args, _options, done) => questions.push(done) });
  assert.equal(show(), null);
  assert.equal(questions.length, 1, 'one question at a time');
  questions[0](new Error('timeout'), '');
  assert.equal(show(), null);
  assert.equal(questions.length, 2);
  questions[1](null, WITH_BUTTONS);
  const handle = show();
  assert.ok(handle);
  handle.close();
  assert.equal(questions.length, 2);
});

test('close() reports exactly once, whether or not Electron emits close', () => {
  for (const closeEmits of [true, false]) {
    const { Fake, made } = fakeElectron({ closeEmits });
    const r = record();
    const handle = showNativeNotification(Fake, { title: 'x' }, r);
    handle.close();
    handle.close();
    assert.equal(made[0].closeCalls, 1);
    assert.deepEqual(r.seen, ['show', 'closed']);
  }
});

test('no support returns null, and a refused notification reports failed only', () => {
  assert.equal(showNativeNotification(fakeElectron({ supported: false }).Fake, { title: 'x' }, record()), null);
  const { Fake, made } = fakeElectron();
  Fake.prototype.show = function show() { this.emit('failed'); };
  const r = record();
  const handle = showNativeNotification(Fake, { title: 'x' }, r);
  handle.close();
  assert.deepEqual(r.seen, ['failed']);
  assert.equal(made[0].closeCalls, undefined);
});
