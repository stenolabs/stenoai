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

// Everything but the models comes with the package. ffmpeg and Ollama have to be
// its own: setup-check also accepts the ones of the system.
const needed = ['Python', 'Ollama', 'ffmpeg', 'whisper', 'ollama-python'];
const passed = (name) => payload.checks.some((c) => c.name === name && c.status === 'pass'
  && (!['Ollama', 'ffmpeg'].includes(name) || c.detail === 'bundled'));
const broken = new Set([
  ...failed.filter((name) => name !== 'llm-model'),
  ...needed.filter((name) => !passed(name)),
]);
if (broken.size > 0) {
  console.error('::error::setup-check failed in the installed package: ' + [...broken].join(', '));
  process.exit(1);
}
