'use strict';

// The CI-only Playwright reporter that turns an all-skipped e2e lane red
// (e2e/fixtures/skip-guard-reporter.js).

const { test } = require('node:test');
const assert = require('node:assert');

const SkipGuardReporter = require('../e2e/fixtures/skip-guard-reporter');
const { summarizeSkips } = SkipGuardReporter;

// A test case whose attempts ended with these statuses. outcome() mirrors
// Playwright: all skipped -> skipped, a mix with a pass or skip after a
// failure -> flaky.
function tc(outcome, results = 1, statuses) {
  const list = statuses ?? Array.from({ length: results }, () => (outcome === 'skipped' ? 'skipped' : 'passed'));
  return { outcome: () => outcome, results: list.map((status) => ({ status })) };
}

function finish(tests, status = 'passed') {
  const reporter = new SkipGuardReporter();
  reporter.onBegin({}, { allTests: () => tests });
  const origWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    return reporter.onEnd({ status });
  } finally {
    process.stderr.write = origWrite;
  }
}

test('a run in which every test skipped fails', () => {
  assert.deepStrictEqual(finish([tc('skipped'), tc('skipped')]), { status: 'failed' });
});

test('a run with one executed test among skips passes', () => {
  assert.strictEqual(finish([tc('skipped'), tc('expected'), tc('skipped')]), undefined);
});

test('a flaky pass counts as executed', () => {
  assert.strictEqual(finish([tc('skipped'), tc('flaky', 0, ['failed', 'passed'])]), undefined);
});

test('a failed attempt followed by a skipped retry still counts as skipped', () => {
  // Playwright calls failed -> skipped "flaky", which passes the run.
  assert.deepStrictEqual(finish([tc('flaky', 0, ['failed', 'skipped'])]), { status: 'failed' });
  assert.deepStrictEqual(finish([tc('flaky', 0, ['timedOut', 'skipped']), tc('skipped')]), { status: 'failed' });
});

test('a run that executed nothing (--list, empty grep) is left alone', () => {
  assert.strictEqual(finish([tc('skipped', 0), tc('skipped', 0)]), undefined);
  assert.strictEqual(finish([]), undefined);
});

test('an already failed run keeps its own status', () => {
  assert.strictEqual(finish([tc('skipped')], 'failed'), undefined);
});

test('summarizeSkips counts only tests that ran', () => {
  assert.deepStrictEqual(summarizeSkips([tc('skipped'), tc('expected'), tc('skipped', 0)]), {
    allSkipped: false,
    ran: 2,
    skipped: 1,
  });
});
