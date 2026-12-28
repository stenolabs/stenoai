'use strict';

// The CI-only Playwright reporter that turns an all-skipped pipeline lane red
// (e2e/fixtures/skip-guard-reporter.js). It acts only when the lane sets
// STENOAI_E2E_FAIL_ON_ALL_SKIPPED=1.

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

const ON = { STENOAI_E2E_FAIL_ON_ALL_SKIPPED: '1' };

// env: the environment the reporter sees; null builds it without options,
// so it reads process.env.
function finish(tests, status = 'passed', env = ON) {
  const reporter = env === null ? new SkipGuardReporter() : new SkipGuardReporter({ env });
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

test('without STENOAI_E2E_FAIL_ON_ALL_SKIPPED=1 the guard is off', () => {
  assert.strictEqual(finish([tc('skipped'), tc('skipped')], 'passed', {}), undefined);
  assert.strictEqual(
    finish([tc('skipped')], 'passed', { STENOAI_E2E_FAIL_ON_ALL_SKIPPED: '0' }),
    undefined,
  );
});

test('the guard reads process.env when no env option is given', () => {
  const prev = process.env.STENOAI_E2E_FAIL_ON_ALL_SKIPPED;
  try {
    delete process.env.STENOAI_E2E_FAIL_ON_ALL_SKIPPED;
    assert.strictEqual(finish([tc('skipped')], 'passed', null), undefined);
    process.env.STENOAI_E2E_FAIL_ON_ALL_SKIPPED = '1';
    assert.deepStrictEqual(finish([tc('skipped')], 'passed', null), { status: 'failed' });
  } finally {
    if (prev === undefined) delete process.env.STENOAI_E2E_FAIL_ON_ALL_SKIPPED;
    else process.env.STENOAI_E2E_FAIL_ON_ALL_SKIPPED = prev;
  }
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
