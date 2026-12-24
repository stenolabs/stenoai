const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createSecretStore } = require('./mcp-secret-store');
const { readCloudTarget, bindingFor, createCloudKeyStore } = require('./cloud-key-store');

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
  const legacy = {
    exists: () => fs.existsSync(legacyPath),
    read: () => {
      try { return safeStorage.decryptString(fs.readFileSync(legacyPath)); } catch (_) { return null; }
    },
    remove: () => fs.rmSync(legacyPath, { force: true }),
  };
  const store = createCloudKeyStore({
    secretStore: createSecretStore({ dir: path.join(dir, 'cloud-api-keys'), safeStorage }),
    readTarget: () => readCloudTarget({ fs, configPath }),
    legacy,
    log: () => {},
  });
  const writeLegacy = (key) => fs.writeFileSync(legacyPath, safeStorage.encryptString(key));
  return { dir, store, setConfig, writeLegacy, legacyPath };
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
  const { store, setConfig } = setup(t, { cloud_provider: 'openai' });
  assert.equal(store.has(), false);
  assert.deepEqual(store.save('sk-openai'), { success: true });
  assert.deepEqual(store.load(), { key: 'sk-openai', provider: 'openai', url: '' });

  // Another service does not get it ...
  setConfig({ cloud_provider: 'openrouter' });
  assert.equal(store.load(), null);
  assert.equal(store.has(), false);
  assert.deepEqual(store.save('sk-or'), { success: true });
  assert.equal(store.load().key, 'sk-or');

  // ... and going back finds the first one again.
  setConfig({ cloud_provider: 'openai' });
  assert.equal(store.load().key, 'sk-openai');
});

test('a custom endpoint keeps its key per address', (t) => {
  const { store, setConfig } = setup(t, { cloud_provider: 'custom', cloud_api_url: 'https://one.example/v1' });
  assert.deepEqual(store.save('key-one'), { success: true });
  assert.deepEqual(store.load(), { key: 'key-one', provider: 'custom', url: 'https://one.example/v1' });

  setConfig({ cloud_provider: 'custom', cloud_api_url: 'https://two.example/v1' });
  assert.equal(store.load(), null);

  // A different path on the same origin is the same party.
  setConfig({ cloud_provider: 'custom', cloud_api_url: 'https://one.example/api/v2' });
  assert.equal(store.load().key, 'key-one');

  setConfig({ cloud_provider: 'custom', cloud_api_url: '' });
  assert.equal(store.load(), null);
  assert.equal(store.save('key-none').success, false);
});

test('an empty key removes only the selected service key', (t) => {
  const { store, setConfig } = setup(t, { cloud_provider: 'openai' });
  store.save('sk-openai');
  setConfig({ cloud_provider: 'anthropic' });
  store.save('sk-ant');
  assert.deepEqual(store.save(''), { success: true });
  assert.equal(store.has(), false);
  setConfig({ cloud_provider: 'openai' });
  assert.equal(store.load().key, 'sk-openai');
});

test('the single key of earlier versions moves to the selected service once', (t) => {
  const { store, setConfig, writeLegacy, legacyPath } = setup(t, { cloud_provider: 'anthropic' });
  writeLegacy('sk-legacy');
  assert.deepEqual(store.load(), { key: 'sk-legacy', provider: 'anthropic', url: '' });
  assert.equal(fs.existsSync(legacyPath), false);

  setConfig({ cloud_provider: 'openai' });
  assert.equal(store.load(), null);
  setConfig({ cloud_provider: 'anthropic' });
  assert.equal(store.load().key, 'sk-legacy');
});

test('the single key is not released while the service is unknown', (t) => {
  const { store, setConfig, writeLegacy, legacyPath } = setup(t, '{"cloud_provider": ');
  writeLegacy('sk-legacy');
  assert.equal(store.load(), null);
  setConfig({ cloud_provider: 'custom', cloud_api_url: '' });
  assert.equal(store.load(), null);
  assert.equal(fs.existsSync(legacyPath), true);
  setConfig({ cloud_provider: 'openai' });
  assert.equal(store.load().key, 'sk-legacy');
});

test('a new key replaces the single key of earlier versions', (t) => {
  const { store, writeLegacy, legacyPath } = setup(t, { cloud_provider: 'openai' });
  writeLegacy('sk-legacy');
  assert.deepEqual(store.save('sk-new'), { success: true });
  assert.equal(fs.existsSync(legacyPath), false);
  assert.equal(store.load().key, 'sk-new');

  writeLegacy('sk-legacy-2');
  assert.deepEqual(store.save(''), { success: true });
  assert.equal(store.has(), false);
});
