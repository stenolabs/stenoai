'use strict';
// A deleted note's action cards that could not be removed (a lock, a
// scanner holding the file) are tried again. Runs main.js's own
// removeCardsOfDeletedNote, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const fn = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'removeCardsOfDeletedNote');

function load(results, { exists = () => false } = {}) {
  const timers = [];
  const logs = [];
  const calls = [];
  const sandbox = {
    getUserDataDir: () => '/data',
    fs: { lstatSync: (p) => { const r = exists(p); if (r instanceof Error) throw r; return r ? {} : undefined; } },
    removeNoteCards: (dir, p) => { calls.push([dir, p]); return results.shift(); },
    logDelete: (m) => logs.push(m),
    setTimeout: (cb, ms) => { timers.push({ cb, ms }); return {}; },
  };
  assert.ok(fn, 'removeCardsOfDeletedNote must exist');
  vm.runInNewContext(fn.getText(file), sandbox);
  return { run: sandbox.removeCardsOfDeletedNote, timers, logs, calls };
}

test('a failed removal is tried again until it works', () => {
  const t = load([false, false, true]);
  t.run('/out/a_summary.json');
  t.timers.shift().cb();
  t.timers.shift().cb();
  assert.deepEqual(t.calls, Array(3).fill(['/data', '/out/a_summary.json']));
  assert.equal(t.timers.length, 0);
  assert.deepEqual(t.logs, []);
});

test('after four failures it is logged and left', () => {
  const t = load([false, false, false, false]);
  t.run('/out/a_summary.json');
  while (t.timers.length) t.timers.shift().cb();
  assert.equal(t.calls.length, 4);
  assert.deepEqual(t.logs, ['delete: action cards of the note stayed behind']);
});

test('a note of the same name made before the next try keeps its cards', () => {
  let made = false;
  const t = load([false, true], { exists: () => made });
  t.run('/out/a_summary.json');
  made = true;
  t.timers.shift().cb();
  assert.equal(t.calls.length, 1);
});

test('a note path that cannot be checked just now is asked again on the next try', () => {
  let broken = false;
  const t = load([false, true], {
    exists: () => (broken ? Object.assign(new Error('EIO'), { code: 'EIO' }) : false),
  });
  t.run('/out/a_summary.json');
  broken = true;
  t.timers.shift().cb();
  assert.equal(t.calls.length, 1);
  broken = false;
  t.timers.shift().cb();
  assert.equal(t.calls.length, 2);
  assert.deepEqual(t.logs, []);
});

test('a newer note the delete left at that path keeps its cards', () => {
  const t = load([true], { exists: (p) => p === '/out/a_summary.json' });
  t.run('/out/a_summary.json');
  assert.equal(t.calls.length, 0);
  assert.equal(t.timers.length, 0);
});
