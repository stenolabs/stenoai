'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SILENT_MS, END_MS, createSilentCallWatch } = require('./silent-call');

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
