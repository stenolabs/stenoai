'use strict';
// Which queued recordings become due for the org auto-backup, run from main.js's
// own functions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const functionText = (name) => {
  const node = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name);
  assert.ok(node, `${name} must exist`);
  return node.getText(file);
};

// The changes made to the pending marks when a recording is queued.
function queue({ config, session = { adapterUrl: 'https://org', orgId: 'acme' }, shared = false, appendTo = null }) {
  const changes = [];
  const sandbox = {
    readConfigFile: () => config,
    configJsonPath: () => '/config.json',
    loadOrgSession: () => session,
    isOrgBackupAttempted: () => shared,
    recordPendingOrgBackup: (note, org) => changes.push(`due ${note} for ${org.orgId} at ${org.adapterUrl}`),
    dropPendingOrgBackup: (note) => changes.push(`dropped ${note}`),
  };
  vm.runInNewContext(`${functionText('updateOrgBackupDue')}\n${functionText('isOrgAutoBackupOff')}`, sandbox);
  sandbox.updateOrgBackupDue(appendTo, appendTo || 'new');
  return changes;
}

const ON = { org_auto_backup_enabled: true };
const OFF = { org_auto_backup_enabled: false };

test('a new recording is due only while signed in with auto-backup on', () => {
  assert.deepEqual(queue({ config: ON }), ['due new for acme at https://org']);
  assert.deepEqual(queue({ config: {} }), ['due new for acme at https://org'], 'not stored yet: the upload decides');
  assert.deepEqual(queue({ config: OFF }), []);
  assert.deepEqual(queue({ config: null }), [], 'unreadable');
  assert.deepEqual(queue({ config: ON, session: null }), []);
  assert.deepEqual(queue({ config: ON, shared: true }), []);
});

test('a part recorded while auto-backup is off keeps the whole note private', () => {
  assert.deepEqual(queue({ config: ON, appendTo: 'old' }), []);
  assert.deepEqual(queue({ config: OFF, appendTo: 'old' }), ['dropped old']);
});
