'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { pickLanguages, setUpSpellcheck } = require('./spellcheck');

const AVAILABLE = ['de', 'de-DE', 'en-GB', 'en-US', 'es', 'pt-BR', 'pt-PT'];

function setUp({ enabled = false, platform = 'linux', preferred = ['de-DE', 'en-US'] } = {}) {
  const app = Object.assign(new EventEmitter(), { getPreferredSystemLanguages: () => preferred });
  const seen = { enabled };
  const spellcheck = setUpSpellcheck({ app, isEnabled: () => seen.enabled, platform });
  const createSession = () => {
    const session = {
      languages: ['de'], on: true, availableSpellCheckerLanguages: AVAILABLE,
      setSpellCheckerLanguages(l) { this.languages = l; },
      setSpellCheckerEnabled(on) { this.on = on; },
    };
    app.emit('session-created', session);
    return session;
  };
  return { seen, spellcheck, createSession };
}
const stateOf = ({ languages, on }) => ({ languages, on });

test('no session has a language while the setting is off, so none gets a dictionary', () => {
  const { createSession } = setUp();
  assert.deepEqual(stateOf(createSession()), { languages: [], on: false });
  assert.deepEqual(stateOf(createSession()), { languages: [], on: false });
});

test('a session that starts with the setting on has the languages of the system', () => {
  assert.deepEqual(stateOf(setUp({ enabled: true }).createSession()), { languages: ['de-DE', 'en-US'], on: true });
  // None of them has a dictionary: no spell checking, rather than an English one.
  assert.deepEqual(stateOf(setUp({ enabled: true, preferred: ['tlh'] }).createSession()), { languages: [], on: false });
});

test('the setting applies to running sessions, on and off', () => {
  const { seen, spellcheck, createSession } = setUp();
  const session = createSession();
  seen.enabled = true;
  spellcheck.apply();
  assert.deepEqual(stateOf(session), { languages: ['de-DE', 'en-US'], on: true });
  seen.enabled = false;
  spellcheck.apply();
  assert.deepEqual(stateOf(session), { languages: [], on: false });
});

test('macOS is left alone', () => {
  const { spellcheck, createSession } = setUp({ platform: 'darwin' });
  const session = createSession();
  spellcheck.apply();
  assert.deepEqual(stateOf(session), { languages: ['de'], on: true });
});

test('a language without a dictionary of its own gets the closest, or none', () => {
  assert.deepEqual(pickLanguages(['de-AT', 'en-gb', 'tlh', 'pt'], AVAILABLE), ['de', 'en-GB', 'pt-BR']);
  assert.deepEqual(pickLanguages(['de-DE', 'de', 'en-GB', 'en-US', 'en'], AVAILABLE), ['de-DE', 'en-GB', 'en-US']);
  assert.deepEqual(pickLanguages([], AVAILABLE), []);
});
