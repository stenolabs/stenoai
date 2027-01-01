'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { protectFromOllamaMemory, scopeArguments } = require('./linux-ollama-scope');

function recorder(error = null) {
  const calls = { written: [], run: [], logged: [] };
  return {
    calls,
    deps: {
      platform: 'linux',
      fs: { writeFileSync: (file, text) => calls.written.push([file, text]) },
      execFile: (command, args, options, done) => {
        calls.run.push([command, args]);
        done(error);
      },
      log: (line) => calls.logged.push(line),
    },
  };
}

test('Ollama gets its own scope and is the first to be killed', () => {
  const { calls, deps } = recorder();
  protectFromOllamaMemory(4242, deps);
  assert.deepEqual(calls.written, [['/proc/4242/oom_score_adj', '500']]);
  assert.equal(calls.run[0][0], 'busctl');
  assert.deepEqual(calls.run[0][1].slice(-11), [
    'steno-ollama-4242.scope', 'fail', '2', 'PIDs', 'au', '1', '4242', 'CollectMode', 's', 'inactive-or-failed', '0',
  ]);
  assert.deepEqual(calls.logged, []);
});

test('nothing happens off Linux or without a process', () => {
  for (const [platform, pid] of [['darwin', 4242], ['win32', 4242], ['linux', undefined]]) {
    const { calls, deps } = recorder();
    protectFromOllamaMemory(pid, { ...deps, platform });
    assert.deepEqual([calls.written, calls.run], [[], []]);
  }
});

test('a system without systemd only gets a log line', () => {
  const { calls, deps } = recorder(new Error('spawn busctl ENOENT'));
  deps.fs.writeFileSync = () => { throw new Error('EACCES'); };
  protectFromOllamaMemory(4242, deps);
  assert.equal(calls.logged.length, 2);
});

test('the backend makes the same call', () => {
  const python = fs.readFileSync(path.join(__dirname, '..', 'src', 'ollama_manager.py'), 'utf8');
  for (const word of scopeArguments(4242)) {
    if (!word.includes('4242')) assert.ok(python.includes(`'${word}'`), word);
  }
});
