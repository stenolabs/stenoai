'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { totalMemoryGb, isAppleSilicon } = require('./system-memory');

const eightGiB = () => 8 * 1024 ** 3;

test('totalMemoryGb reads the real memory outside e2e', () => {
  assert.strictEqual(totalMemoryGb({ STENOAI_E2E_TOTAL_MEMORY_GB: '64' }, eightGiB), 8);
});

test('totalMemoryGb takes the e2e override only under STENOAI_E2E=1', () => {
  assert.strictEqual(totalMemoryGb({ STENOAI_E2E: '1', STENOAI_E2E_TOTAL_MEMORY_GB: '16' }, eightGiB), 16);
  assert.strictEqual(totalMemoryGb({ STENOAI_E2E: '1' }, eightGiB), 8);
  assert.strictEqual(totalMemoryGb({ STENOAI_E2E: '1', STENOAI_E2E_TOTAL_MEMORY_GB: 'lots' }, eightGiB), null);
});

test('isAppleSilicon is only an arm64 Mac', () => {
  assert.strictEqual(isAppleSilicon('darwin', 'arm64'), true);
  assert.strictEqual(isAppleSilicon('darwin', 'x64'), false);
  assert.strictEqual(isAppleSilicon('linux', 'arm64'), false);
  assert.strictEqual(isAppleSilicon('win32', 'x64'), false);
});
