import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { checkTag, heldPlatforms, workflowOutputs } from './release-hold.mjs';

const pkg = (platforms, version = '1.2.0') => ({ version: '1.2.0', releaseHold: { version, platforms } });

test('the checked-in package.json has a valid releaseHold or none', () => {
  heldPlatforms(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')));
});

test('without releaseHold every platform is released', () => {
  assert.deepEqual(workflowOutputs({ version: '1.2.0' }), ['windows=false', 'linux=false', 'prerelease=', 'note=']);
});

test('a listed platform is held back and named in the release', () => {
  const [windows, linux, , note] = workflowOutputs(pkg(['windows']));
  assert.deepEqual([windows, linux], ['windows=true', 'linux=false']);
  assert.match(note, /not available for Windows\./);
  assert.match(workflowOutputs(pkg(['linux', 'windows']))[3], /for Windows and Linux\./);
});

test('a patch number from 90 makes a pre-release', () => {
  const [, , prerelease, note] = workflowOutputs({ version: '0.9.90' });
  assert.equal(prerelease, 'prerelease=true');
  assert.match(note, /This is a beta/);
  assert.equal(workflowOutputs({ version: '0.9.91' })[2], 'prerelease=true');
  for (const version of ['0.9.89', '0.10.0', '0.90.0']) {
    assert.equal(workflowOutputs({ version })[2], 'prerelease=');
  }
  const held = { version: '0.9.90', releaseHold: { version: '0.9.90', platforms: ['linux'] } };
  assert.match(workflowOutputs(held)[3], /beta .* not available for Linux/);
});

test('a typo, macOS, an empty list or another version is an error', () => {
  for (const platforms of [['windwos'], ['Windows'], ['macos'], ['toString'], [['windows']], [], 'windows', undefined]) {
    assert.throws(() => heldPlatforms(pkg(platforms)), /releaseHold\.platforms/);
  }
  assert.throws(() => heldPlatforms(pkg(['windows'], '1.1.0')), /for version 1\.1\.0/);
  assert.throws(() => heldPlatforms({ version: '1.2.0', releaseHold: null }), /releaseHold/);
  for (const key of ['releasehold', 'release_hold', 'releaseHolds']) {
    assert.throws(() => heldPlatforms({ version: '1.2.0', [key]: {} }), /spelled releaseHold/);
  }
});

test('a tag must match the version', () => {
  const run = (type, name) => () => checkTag({ version: '1.2.0' }, { GITHUB_REF_TYPE: type, GITHUB_REF_NAME: name });
  run('tag', 'v1.2.0')();
  run('branch', 'main')();
  assert.throws(run('tag', 'v1.3.0'), /tag is v1\.3\.0/);
  assert.throws(run('tag', 'v1.2.0-rc.1'), /tag is/);
});
