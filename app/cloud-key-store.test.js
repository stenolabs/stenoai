const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSecretStore } = require('./mcp-secret-store');
const { writeFileAtomicSync } = require('./atomic-write');
const { readCloudTarget, bindingFor, createEarlierKeyRecord, createCloudKeyStore } = require('./cloud-key-store');

// Reversible stand-in for Electron's safeStorage.
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(`enc:${text}`, 'utf8'),
  decryptString: (bytes) => {
    const text = Buffer.from(bytes).toString('utf8');
    if (!text.startsWith('enc:')) throw new Error('not encrypted');
    return text.slice(4);
  },
};

function setup(t, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  const legacyPath = path.join(dir, '.cloud-api-key');
  const setConfig = (value) => fs.writeFileSync(configPath, typeof value === 'string' ? value : JSON.stringify(value));
  if (config !== undefined) setConfig(config);
  // The copy an early Windows or Linux version left in ~/Library: brought in
  // whenever the current file is missing, never removed (main.js).
  const oldCopyPath = path.join(dir, 'old-library-copy');
  const legacy = {
    exists: () => {
      if (!fs.existsSync(legacyPath) && fs.existsSync(oldCopyPath)) fs.copyFileSync(oldCopyPath, legacyPath);
      return fs.existsSync(legacyPath);
    },
    read: () => {
      try { return safeStorage.decryptString(fs.readFileSync(legacyPath)); } catch (_) { return null; }
    },
    remove: () => fs.rmSync(legacyPath, { force: true }),
  };
  const recordPath = path.join(dir, 'cloud-api-keys', 'earlier-key.json');
  const secretStore = createSecretStore({ dir: path.join(dir, 'cloud-api-keys'), safeStorage });
  const readTarget = () => readCloudTarget({ fs, configPath });
  // A new store on the same files, like the next start of the app.
  const start = (overrides = {}) => createCloudKeyStore({
    secretStore,
    readTarget,
    legacy,
    record: createEarlierKeyRecord({ fs, path, writeFileAtomicSync, file: recordPath }),
    brokenConfig: () => {
      const copy = `${configPath}.corrupt`;
      return fs.existsSync(copy) ? fs.readFileSync(copy, 'utf8') : null;
    },
    log: () => {},
    ...overrides,
  });
  const store = start();
  // What a window up to date with the settings sends along with a key.
  const save = (key) => store.save(key, readTarget());
  const writeLegacy = (key) => fs.writeFileSync(legacyPath, safeStorage.encryptString(key));
  const writeOldCopy = (key) => fs.writeFileSync(oldCopyPath, safeStorage.encryptString(key));
  return { dir, store, save, start, setConfig, legacy, secretStore, writeLegacy, writeOldCopy, legacyPath, recordPath, configPath };
}

test('reads the selected service like the backend does', (t) => {
  const { dir } = setup(t);
  const configPath = path.join(dir, 'config.json');
  assert.deepEqual(readCloudTarget({ fs, configPath }), { provider: 'openai', url: '' });
  fs.writeFileSync(configPath, JSON.stringify({ cloud_provider: 'someday', cloud_api_url: 7 }));
  assert.deepEqual(readCloudTarget({ fs, configPath }), { provider: 'openai', url: '' });
  fs.writeFileSync(configPath, JSON.stringify({ cloud_provider: 'custom', cloud_api_url: ' https://llm.example/v1 ' }));
  assert.deepEqual(readCloudTarget({ fs, configPath }), { provider: 'custom', url: ' https://llm.example/v1 ' });
  fs.writeFileSync(configPath, '{"cloud_provider": ');
  assert.equal(readCloudTarget({ fs, configPath }), null);
  fs.writeFileSync(configPath, '[]');
  assert.equal(readCloudTarget({ fs, configPath }), null);
});

test('a custom address is bound by its origin, and needs one', () => {
  assert.deepEqual(bindingFor({ provider: 'custom', url: 'https://LLM.example:443/v1/' }), {
    id: 'custom:https://llm.example',
    origin: 'https://llm.example',
  });
  assert.equal(bindingFor({ provider: 'custom', url: 'https://llm.example/v2' }).id, 'custom:https://llm.example');
  assert.notEqual(
    bindingFor({ provider: 'custom', url: 'http://llm.example/v1' }).id,
    bindingFor({ provider: 'custom', url: 'https://llm.example/v1' }).id,
  );
  assert.equal(bindingFor({ provider: 'custom', url: '' }), null);
  assert.equal(bindingFor({ provider: 'custom', url: 'file:///etc/passwd' }), null);
  assert.equal(bindingFor(null), null);
  assert.deepEqual(bindingFor({ provider: 'anthropic', url: 'https://ignored.example' }), {
    id: 'anthropic',
    origin: 'https://api.anthropic.com',
  });
});

test('a key stays with the service it was entered for', (t) => {
  const { store, save, setConfig } = setup(t, { cloud_provider: 'openai' });
  assert.equal(store.has(), false);
  assert.deepEqual(save('sk-openai'), { success: true });
  assert.deepEqual(store.load(), { key: 'sk-openai', provider: 'openai', url: '' });

  // Another service does not get it ...
  setConfig({ cloud_provider: 'openrouter' });
  assert.equal(store.load(), null);
  assert.equal(store.has(), false);
  assert.deepEqual(save('sk-or'), { success: true });
  assert.equal(store.load().key, 'sk-or');

  // ... and going back finds the first one again.
  setConfig({ cloud_provider: 'openai' });
  assert.equal(store.load().key, 'sk-openai');
});

test('a LiteLLM gateway has an address and keys of its own', (t) => {
  const both = { cloud_api_url: 'https://one.example/v1', litellm_api_url: 'https://gw.example/v1' };
  const { store, save, setConfig } = setup(t, { cloud_provider: 'litellm', ...both });
  assert.deepEqual(save('sk-virtual'), { success: true });
  assert.deepEqual(store.load(), { key: 'sk-virtual', provider: 'litellm', url: 'https://gw.example/v1' });
  // Typed for an address that is not the configured one any more.
  assert.equal(store.save('sk-x', { provider: 'litellm', url: 'https://old.example/v1' }).error_code, 'service_changed');

  setConfig({ cloud_provider: 'custom', ...both });
  assert.equal(store.load(), null);
  // The same address under the other service is still another key.
  setConfig({ cloud_provider: 'custom', cloud_api_url: 'https://gw.example/v1' });
  assert.equal(store.load(), null);
  setConfig({ cloud_provider: 'litellm', litellm_api_url: 'https://two.example/v1' });
  assert.equal(store.load(), null);
  setConfig({ cloud_provider: 'litellm', cloud_api_url: 'https://gw.example/v1' });
  assert.equal(store.save('sk-virtual', { provider: 'litellm', url: '' }).error_code, 'address_missing');
});

test('a custom endpoint keeps its key per address', (t) => {
  const { store, save, setConfig } = setup(t, { cloud_provider: 'custom', cloud_api_url: 'https://one.example/v1' });
  assert.deepEqual(save('key-one'), { success: true });
  assert.deepEqual(store.load(), { key: 'key-one', provider: 'custom', url: 'https://one.example/v1' });

  setConfig({ cloud_provider: 'custom', cloud_api_url: 'https://two.example/v1' });
  assert.equal(store.load(), null);

  // A different path on the same origin is the same party.
  setConfig({ cloud_provider: 'custom', cloud_api_url: 'https://one.example/api/v2' });
  assert.equal(store.load().key, 'key-one');

  setConfig({ cloud_provider: 'custom', cloud_api_url: '' });
  assert.equal(store.load(), null);
  assert.equal(save('key-none').success, false);
});

test('a job is told its service even when there is no key', (t) => {
  const { store, save, setConfig } = setup(t, { cloud_provider: 'litellm', litellm_api_url: 'http://gw:4000/v1' });
  assert.deepEqual(store.env(), { STENOAI_CLOUD_API_KEY_PROVIDER: 'litellm', STENOAI_CLOUD_API_KEY_URL: 'http://gw:4000/v1' });
  save('sk-1');
  assert.equal(store.env().STENOAI_CLOUD_API_KEY, 'sk-1');
  setConfig({ cloud_provider: 'openai', litellm_api_url: 'http://gw:4000/v1' });
  assert.deepEqual(store.env(), { STENOAI_CLOUD_API_KEY_PROVIDER: 'openai', STENOAI_CLOUD_API_KEY_URL: '' });
});

test('an empty key removes only the selected service key', (t) => {
  const { store, save, setConfig } = setup(t, { cloud_provider: 'openai' });
  save('sk-openai');
  setConfig({ cloud_provider: 'anthropic' });
  save('sk-ant');
  assert.deepEqual(save(''), { success: true });
  assert.equal(store.has(), false);
  setConfig({ cloud_provider: 'openai' });
  assert.equal(store.load().key, 'sk-openai');
});

test('the single key of earlier versions moves to the selected service once', (t) => {
  const { store, save, setConfig, writeLegacy, legacyPath } = setup(t, { cloud_provider: 'anthropic' });
  writeLegacy('sk-legacy');
  assert.deepEqual(store.load(), { key: 'sk-legacy', provider: 'anthropic', url: '' });
  assert.equal(fs.existsSync(legacyPath), false);

  setConfig({ cloud_provider: 'openai' });
  assert.equal(store.load(), null);
  setConfig({ cloud_provider: 'anthropic' });
  assert.equal(store.load().key, 'sk-legacy');
});

test('an earlier key whose file cannot be deleted goes to no second service', (t) => {
  const { start, setConfig, legacy, writeLegacy, legacyPath } = setup(t, { cloud_provider: 'openai' });
  writeLegacy('sk-legacy');
  const stuck = { ...legacy, remove: () => {} };
  assert.equal(start({ legacy: stuck }).load().key, 'sk-legacy');
  assert.equal(fs.existsSync(legacyPath), true);

  setConfig({ cloud_provider: 'anthropic' });
  assert.equal(start({ legacy: stuck }).load(), null);
  // Removing it from its own service is final as well.
  setConfig({ cloud_provider: 'openai' });
  assert.equal(start({ legacy: stuck }).save('', { provider: 'openai', url: '' }).success, true);
  assert.equal(start({ legacy: stuck }).load(), null);
});

test('an interrupted move is finished for the same service only', (t) => {
  const { start, setConfig, secretStore, writeLegacy } = setup(t, { cloud_provider: 'openai' });
  writeLegacy('sk-legacy');
  const failing = { ...secretStore, save: () => { throw new Error('disk full'); } };
  start({ secretStore: failing }).load();

  setConfig({ cloud_provider: 'custom', cloud_api_url: 'https://llm.example/v1' });
  assert.equal(start().load(), null);
  setConfig({ cloud_provider: 'openai' });
  assert.equal(start().load().key, 'sk-legacy');
});

test('the copy of an early Windows or Linux version is brought in once', (t) => {
  const { store, save, start, setConfig, writeOldCopy } = setup(t, { cloud_provider: 'openai' });
  writeOldCopy('sk-old');
  assert.equal(store.load().key, 'sk-old');

  setConfig({ cloud_provider: 'openrouter' });
  assert.equal(start().load(), null);

  // A removed key stays removed.
  setConfig({ cloud_provider: 'openai' });
  assert.deepEqual(save(''), { success: true });
  assert.equal(store.load(), null);
  assert.equal(start().load(), null);
});

test('a record with unknown content gives the earlier key to nobody', (t) => {
  for (const content of ['{"someday": 1}', '{"service": 7}', '{"waiting": "yes"}', '{"done": true, "waiting": true}', '{"done": true, "service": "openai"}', '[1]', '"text"', 'null', 'not json']) {
    const { store, writeLegacy, recordPath } = setup(t, { cloud_provider: 'openai' });
    writeLegacy('sk-legacy');
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(recordPath, content);
    assert.equal(store.load(), null, content);
  }
});

test('an earlier key waits while the settings cannot be read', (t) => {
  const { store, start, setConfig, writeLegacy, legacyPath } = setup(t, '{"cloud_provider": ');
  writeLegacy('sk-legacy');
  assert.equal(store.load(), null);
  assert.equal(fs.existsSync(legacyPath), true);
  setConfig({ cloud_provider: 'anthropic' });
  assert.equal(start().load().key, 'sk-legacy');
});

test('settings replaced by defaults do not hand the earlier key to another service', (t) => {
  const broken = '{"cloud_provider": "anthropic", "language": ';
  for (const [now, expected] of [['openai', null], ['anthropic', 'sk-legacy']]) {
    const { store, start, setConfig, writeLegacy, configPath } = setup(t, broken);
    writeLegacy('sk-legacy');
    assert.equal(store.load(), null);
    fs.copyFileSync(configPath, `${configPath}.corrupt`); // src/config.py
    setConfig({ cloud_provider: now });
    assert.equal(start().load()?.key ?? null, expected);
    setConfig({ cloud_provider: 'anthropic' });
    assert.equal(start().load()?.key ?? null, expected);
  }
});

test('an earlier key for a custom service without an address goes to nobody', (t) => {
  const { store, start, setConfig, writeLegacy, legacyPath } = setup(t, { cloud_provider: 'custom', cloud_api_url: '' });
  writeLegacy('sk-legacy');
  assert.equal(store.load(), null);
  assert.equal(fs.existsSync(legacyPath), false);
  setConfig({ cloud_provider: 'openai' });
  assert.equal(start().load(), null);
});

test('the owner of the earlier key is decided before the service is changed', (t) => {
  const { store, save, start, setConfig, writeLegacy } = setup(t, { cloud_provider: 'anthropic' });
  writeLegacy('sk-legacy');
  store.decideEarlierKeyOwner(); // set-cloud-provider and set-cloud-api-url do this first
  setConfig({ cloud_provider: 'openrouter' });
  assert.equal(start().load(), null);
  assert.deepEqual(save('sk-or'), { success: true });
  setConfig({ cloud_provider: 'anthropic' });
  assert.equal(start().load().key, 'sk-legacy');
});

test('no earlier key is released while its record cannot be read', (t) => {
  const { start, writeLegacy, legacyPath } = setup(t, { cloud_provider: 'openai' });
  writeLegacy('sk-legacy');
  const record = { read: () => { throw new Error('EIO'); }, write: () => assert.fail('must not be overwritten') };
  assert.equal(start({ record }).load(), null);
  assert.equal(fs.existsSync(legacyPath), true);
});

test('a decision that cannot be written down stops a change of service and a removal', (t) => {
  const { start, writeLegacy } = setup(t, { cloud_provider: 'anthropic' });
  writeLegacy('sk-legacy');
  const record = { read: () => null, write: () => { throw new Error('ENOSPC'); } };
  const store = start({ record });
  assert.throws(() => store.decideEarlierKeyOwner(), /ENOSPC/); // set-cloud-provider fails with it
  assert.equal(store.load(), null);
  assert.equal(store.save('', { provider: 'anthropic', url: '' }).success, false);
  // Nothing was decided or lost.
  assert.equal(start().load().key, 'sk-legacy');
});

test('a key is saved only for the service it was typed for', (t) => {
  const { store, setConfig } = setup(t, { cloud_provider: 'custom', cloud_api_url: 'https://one.example/v1' });
  const one = { provider: 'custom', url: 'https://one.example/v1' };
  const two = { provider: 'custom', url: 'https://two.example/v1' };
  assert.equal(store.save('key-one', one).success, true);

  // Typed for the new address while the old one is still configured, or for
  // another service, or without saying for which.
  for (const service of [two, { provider: 'openai', url: '' }, undefined, null]) {
    const result = store.save('key-two', service);
    assert.equal(result.success, false);
    assert.equal(result.error_code, 'service_changed');
  }
  assert.equal(store.load().key, 'key-one');
  assert.equal(store.save('', two).success, false);
  assert.equal(store.load().key, 'key-one');

  setConfig({ cloud_provider: 'custom', cloud_api_url: 'https://two.example/v1' });
  assert.equal(store.save('key-two', two).success, true);
  // The address does not matter for the other services.
  setConfig({ cloud_provider: 'openai', cloud_api_url: 'https://two.example/v1' });
  assert.equal(store.save('sk', { provider: 'openai', url: '' }).success, true);
});

test('a new key replaces the single key of earlier versions', (t) => {
  const { store, save, writeLegacy, legacyPath } = setup(t, { cloud_provider: 'openai' });
  writeLegacy('sk-legacy');
  assert.deepEqual(save('sk-new'), { success: true });
  assert.equal(fs.existsSync(legacyPath), false);
  assert.equal(store.load().key, 'sk-new');

  assert.deepEqual(save(''), { success: true });
  assert.equal(store.has(), false);
});

test('a pasted key is saved without the spaces and line breaks around it', (t) => {
  // A key copied from a provider's page often carries a trailing newline or
  // space; sent as is, every request fails with "invalid API key".
  const { store, save } = setup(t, { cloud_provider: 'openai' });
  assert.deepEqual(save('  sk-openai\n'), { success: true });
  assert.equal(store.load().key, 'sk-openai');
  // Only blanks is no key, and does not remove the one saved.
  assert.equal(save(' \n\t').success, false);
  assert.equal(store.load().key, 'sk-openai');
});
