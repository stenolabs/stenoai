'use strict';

/**
 * The API key for cloud summaries, one per service.
 *
 * There used to be a single key, sent to whichever service was selected: a
 * switch from one provider to another, or a new address for the custom
 * endpoint, handed the old key to the new party. A key now belongs to the
 * service it was entered for:
 *   - openai, anthropic, openrouter, bedrock: one key each;
 *   - custom: one key per origin of the configured address.
 * A service without a key of its own gets none, and switching back finds the
 * earlier key again.
 *
 * Storage is mcp-secret-store.js: safeStorage-encrypted, one file per key,
 * bound to its origin and written atomically.
 */

const VALID_CLOUD_PROVIDERS = ['openai', 'anthropic', 'bedrock', 'custom', 'openrouter'];

// Where each fixed service's key goes. Bedrock's host depends on the region,
// the key does not, so it is bound to the service as a whole.
const FIXED_PROVIDER_ORIGINS = {
  openai: 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com',
  openrouter: 'https://openrouter.ai',
  bedrock: 'aws-bedrock',
};

/**
 * The service the backend will talk to, read straight from config.json like
 * src/config.py reads it: an unknown provider counts as openai, a missing
 * file as the defaults. Null when the file is there but cannot be used, so
 * that no key is released against a guess.
 */
function readCloudTarget({ fs, configPath }) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { provider: 'openai', url: '' };
    return null;
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (_) {
    return null;
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const provider = VALID_CLOUD_PROVIDERS.includes(config.cloud_provider) ? config.cloud_provider : 'openai';
  const url = typeof config.cloud_api_url === 'string' ? config.cloud_api_url : '';
  return { provider, url };
}

/** What a key for this target is stored under, or null when it has no address yet. */
function bindingFor(target) {
  if (!target) return null;
  if (target.provider !== 'custom') {
    const origin = FIXED_PROVIDER_ORIGINS[target.provider];
    return origin ? { id: target.provider, origin } : null;
  }
  let parsed;
  try {
    parsed = new URL(target.url.trim());
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  return { id: `custom:${parsed.origin}`, origin: parsed.origin };
}

function createCloudKeyStore({ secretStore, readTarget, legacy, log = console.error }) {
  // The single key of earlier versions belongs to the service that was
  // selected while it was the only key: move it there once, then drop it.
  function migrateLegacy(binding) {
    if (!legacy || !legacy.exists()) return null;
    const key = legacy.read();
    if (typeof key !== 'string' || !key) return null;
    try {
      secretStore.save(binding.id, binding.origin, key);
    } catch (err) {
      log(`Cloud API key could not be moved to its service: ${err.message}`);
      return null;
    }
    legacy.remove();
    return key;
  }

  /** The key for the selected service with what it is bound to, or null. */
  function load() {
    const target = readTarget();
    const binding = bindingFor(target);
    if (!binding) return null;
    let key = secretStore.load(binding.id, binding.origin);
    if (typeof key !== 'string' || !key) key = migrateLegacy(binding);
    if (!key) return null;
    return { key, provider: target.provider, url: target.provider === 'custom' ? target.url : '' };
  }

  function has() {
    return load() !== null;
  }

  /** Save the key for the selected service; an empty key removes it. */
  function save(key) {
    if (typeof key !== 'string') return { success: false, error: 'API key must be a string' };
    const binding = bindingFor(readTarget());
    if (!binding) {
      return { success: false, error: 'Set the address of the service before its API key' };
    }
    if (!key) {
      const removed = secretStore.remove(binding.id);
      // An unmigrated single key would otherwise come back for this service.
      if (legacy && legacy.exists()) legacy.remove();
      return removed ? { success: true } : { success: false, error: 'API key could not be removed' };
    }
    try {
      secretStore.save(binding.id, binding.origin, key);
    } catch (err) {
      return { success: false, error: err.message };
    }
    // A new key for this service replaces whatever the single key was.
    if (legacy && legacy.exists()) legacy.remove();
    return { success: true };
  }

  return { load, has, save };
}

module.exports = {
  VALID_CLOUD_PROVIDERS,
  FIXED_PROVIDER_ORIGINS,
  readCloudTarget,
  bindingFor,
  createCloudKeyStore,
};
