'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { totalMemoryGb } = require('./system-memory');

const eightGiB = () => 8 * 1024 ** 3;

test('totalMemoryGb reads the real memory outside e2e', () => {
  assert.strictEqual(totalMemoryGb({ STENOAI_E2E_TOTAL_MEMORY_GB: '64' }, eightGiB), 8);
});

test('totalMemoryGb takes the e2e override only under STENOAI_E2E=1', () => {
  assert.strictEqual(totalMemoryGb({ STENOAI_E2E: '1', STENOAI_E2E_TOTAL_MEMORY_GB: '16' }, eightGiB), 16);
  assert.strictEqual(totalMemoryGb({ STENOAI_E2E: '1' }, eightGiB), 8);
  assert.strictEqual(totalMemoryGb({ STENOAI_E2E: '1', STENOAI_E2E_TOTAL_MEMORY_GB: 'lots' }, eightGiB), null);
});
