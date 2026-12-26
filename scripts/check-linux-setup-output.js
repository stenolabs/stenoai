#!/usr/bin/env node
// Checks the output of the packaged backend's `setup-check --json` after a
// Linux package was installed (build-linux.yml, for the .deb and the .rpm).
//
// Usage: node scripts/check-linux-setup-output.js FILE
//
// Parsed with app/setup-check-parse.js, the same module main.js uses, rather
// than JSON.parse over the whole file. The checks import pywhispercpp and
// ollama, either of which can print to stdout ahead of the payload.

const fs = require('fs');
const { parseSetupCheckOutput } = require('../app/setup-check-parse');

let payload;
try {
  payload = parseSetupCheckOutput(fs.readFileSync(process.argv[2], 'utf8'));
} catch (error) {
  console.error('::error::setup-check emitted an invalid payload — ' + error.message);
  process.exit(1);
}
const failed = payload.checks.filter((c) => c.status === 'fail').map((c) => c.name);
console.log('setup-check parsed: allGood=' + payload.allGood + ', failing=' + (failed.join(',') || 'none'));

// A model not being downloaded is expected here; a bundled native library that
// does not load is not.
const whisper = payload.checks.find((c) => c.name === 'whisper');
if (!whisper || whisper.status !== 'pass') {
  console.error('::error::whisper check failed — the bundled speech recognition does not load');
  process.exit(1);
}
