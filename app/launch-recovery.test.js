'use strict';
// A recording start clears the notes draft of its name, so what a crashed run
// left behind has to be recovered before the window can ask for one, and in the
// storage folder the user chose. Reads and runs main.js's own code.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const recover = file.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name.text === 'recoverLastRun');
assert.ok(recover, 'recoverLastRun must exist');

const callsTo = (name) => {
  const found = [];
  (function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(file) === name) found.push(node);
    ts.forEachChild(node, visit);
  })(file);
  return found;
};

test('the recovery is over before the first window opens', () => {
  assert.equal(recover.modifiers, undefined, 'an async pass would let a recording start first');
  const calls = callsTo('recoverLastRun');
  assert.equal(calls.length, 1);
  const statement = calls[0].parent;
  const siblings = statement.parent.statements;
  const at = siblings.indexOf(statement);
  const opens = siblings.findIndex((node) => node.getText(file) === 'createWindow();');
  assert.ok(at >= 0 && opens > at, 'it must stand before createWindow() in the launch sequence');
  let awaits = 0;
  for (const node of siblings.slice(0, opens)) {
    (function visit(child) {
      if (ts.isFunctionLike(child)) return;
      if (ts.isAwaitExpression(child)) awaits += 1;
      ts.forEachChild(child, visit);
    })(node);
  }
  assert.equal(awaits, 0, 'macOS activate could open a window while the launch sequence waits');
});

function run({ config, isE2e = false, failing = false }) {
  const seen = [];
  const context = {
    IS_E2E: isE2e,
    _cachedCustomStoragePath: null,
    configJsonPath: () => '/config.json',
    readConfigFileAtLaunch: () => config,
    recoverPendingDeletesOnLaunch: () => {
      seen.push(['deletes', context._cachedCustomStoragePath]);
      if (failing) throw new Error('unreadable');
    },
    resolveRecordingsDir: () => context._cachedCustomStoragePath,
    pendingRecordings: {
      surfaceUnprocessed: ({ recordingsDir }) => {
        seen.push(['recordings', recordingsDir]);
        if (failing) throw new Error('unreadable');
      },
    },
    summaryFileForAudio: () => '',
    console: { log() {}, warn() {} },
  };
  vm.runInNewContext(`${recover.getText(file)}; recoverLastRun();`, context);
  return seen;
}

test('both passes look in the chosen storage folder', () => {
  assert.deepEqual(run({ config: { storage_path: '/notes' } }), [['deletes', '/notes'], ['recordings', '/notes']]);
});

test('a test run stays in its own data folder', () => {
  assert.deepEqual(run({ config: { storage_path: '/notes' }, isE2e: true }), [['deletes', null], ['recordings', null]]);
});

test('without a readable setting they use the default folder', () => {
  for (const config of [null, {}, { storage_path: '' }, { storage_path: 5 }]) {
    assert.deepEqual(run({ config }), [['deletes', null], ['recordings', null]]);
  }
});

test('a pass that fails stops neither the other nor the launch', () => {
  assert.equal(run({ config: null, failing: true }).length, 2);
});
