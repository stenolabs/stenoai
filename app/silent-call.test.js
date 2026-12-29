'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  SILENT_MS, END_MS, LOOKUP_MS, createSilentCallWatch, createBrowserCall,
} = require('./silent-call');

const SECONDS = SILENT_MS / 1000;

function setUp() {
  let notices = 0;
  const watch = createSilentCallWatch({ onSilent: () => { notices++; } });
  const play = (seconds, { inCall = true, heard = false, paused = false } = {}) => {
    for (let i = 0; i < seconds; i++) watch.hear({ ms: 1000, inCall, heard, paused });
  };
  return { play, notices: () => notices };
}

test('one notice, counted from the start of the call', () => {
  const { play, notices } = setUp();
  play(2 * SECONDS, { inCall: false });
  play(SECONDS - 1);
  assert.equal(notices(), 0);
  play(1);
  assert.equal(notices(), 1);
  play(5 * SECONDS);
  assert.equal(notices(), 1);
});

test('after one sound of the call the others can be quiet for as long as they like', () => {
  const { play, notices } = setUp();
  play(SECONDS - 1);
  play(1, { heard: true });
  play(10 * SECONDS);
  assert.equal(notices(), 0);
});

test('a sound from before the call does not count', () => {
  const { play, notices } = setUp();
  play(5, { inCall: false, heard: true });
  play(SECONDS);
  assert.equal(notices(), 1);
});

test('a call without its microphone for a moment goes on, a new call starts anew', () => {
  const short = setUp();
  short.play(SECONDS - 1);
  short.play(END_MS / 1000 - 1, { inCall: false });
  short.play(1);
  assert.equal(short.notices(), 1);

  const anew = setUp();
  anew.play(SECONDS - 1);
  anew.play(END_MS / 1000, { inCall: false });
  anew.play(SECONDS - 1);
  assert.equal(anew.notices(), 0);
  anew.play(1);
  assert.equal(anew.notices(), 1);
});

test('a sound while the call is without its microphone for a moment is a sound of it', () => {
  const { play, notices } = setUp();
  play(SECONDS - 5);
  play(5, { inCall: false, heard: true });
  play(SECONDS);
  assert.equal(notices(), 0);
});

test('a pause neither counts nor is listened to, but the call can end in it', () => {
  const same = setUp();
  same.play(SECONDS - 1);
  same.play(2 * SECONDS, { paused: true, heard: true });
  assert.equal(same.notices(), 0);
  same.play(1);
  assert.equal(same.notices(), 1);

  const next = setUp();
  next.play(SECONDS - 1);
  next.play(END_MS / 1000, { paused: true, inCall: false });
  next.play(SECONDS - 1);
  assert.equal(next.notices(), 0);
});

test('says when there is nothing more to find out', () => {
  const watch = createSilentCallWatch({ onSilent: () => {} });
  watch.hear({ ms: 1000, inCall: false, heard: true });
  assert.equal(watch.settled, false);
  watch.hear({ ms: 1000, inCall: true, heard: true });
  assert.equal(watch.settled, true);
});

const settle = () => new Promise((resolve) => { setImmediate(resolve); });

test('a browser is on a call while an event runs, asked every time but looked up rarely', async () => {
  let lookups = 0;
  let running = false;
  const browser = createBrowserCall({
    getEvents: async () => { lookups++; return ['event']; },
    isInEvent: (events) => events.length > 0 && running,
  });
  assert.equal(browser.isOn(500), true); // not known yet
  await settle();
  assert.equal(browser.isOn(500), false);
  running = true;
  assert.equal(browser.isOn(500), true);
  assert.equal(lookups, 1);
  browser.isOn(LOOKUP_MS);
  assert.equal(lookups, 2);
  browser.reset();
  running = false;
  assert.equal(browser.isOn(500), true);
  assert.equal(lookups, 3);
});

test('without a calendar, or one that fails, a browser is on no call', async () => {
  for (const getEvents of [async () => null, async () => { throw new Error('offline'); }]) {
    const browser = createBrowserCall({ getEvents, isInEvent: (events) => events.length > 0 });
    browser.isOn(500);
    await settle();
    assert.equal(browser.isOn(500), false);
  }
});

test('a lookup that fails keeps the events of the one before', async () => {
  let fail = false;
  const browser = createBrowserCall({
    getEvents: async () => { if (fail) throw new Error('offline'); return ['event']; },
    isInEvent: (events) => events.length > 0,
  });
  browser.isOn(500);
  await settle();
  fail = true;
  browser.isOn(LOOKUP_MS);
  await settle();
  assert.equal(browser.isOn(500), true);
});

test('an answer for an earlier browser is not used for the next one', async () => {
  const answers = [];
  const browser = createBrowserCall({
    getEvents: () => new Promise((resolve) => { answers.push(resolve); }),
    isInEvent: (events) => events.length > 0,
  });
  browser.isOn(500);
  browser.reset();
  browser.isOn(500);
  answers[0]([]);
  await settle();
  assert.equal(browser.isOn(500), true); // still not known
  answers[1]([]);
  await settle();
  assert.equal(browser.isOn(500), false);
});

test('the sound of a dictation does not settle the call after it', () => {
  let notices = 0;
  const watch = createSilentCallWatch({ onSilent: () => { notices++; } });
  watch.hear({ ms: 500, inCall: true, heard: false }); // the calendar has not answered
  watch.hear({ ms: 500, inCall: false, over: true, heard: true });
  assert.equal(watch.settled, false);
  watch.hear({ ms: SILENT_MS, inCall: true, heard: false });
  assert.equal(notices, 1);
});
