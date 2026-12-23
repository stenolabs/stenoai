'use strict';

// docs/interop-contract.md is the shared contract with the Swift app. Keep its
// machine-readable limits in step with the codec that enforces them here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { LIMITS } = require('./meeting-transfer-codec');

const CONTRACT = path.join(__dirname, '..', 'docs', 'interop-contract.md');

test('interop contract limits match the meeting-transfer codec', () => {
  const text = fs.readFileSync(CONTRACT, 'utf8').replace(/\r\n/g, '\n');
  const blocks = [...text.matchAll(/```json contract-limits\n([\s\S]*?)\n```/g)];
  assert.equal(blocks.length, 1, 'expected exactly one contract-limits block');
  assert.deepEqual(JSON.parse(blocks[0][1]), { ...LIMITS });
});
