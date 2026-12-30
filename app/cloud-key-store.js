'use strict';

/**
 * The API key for cloud summaries, one per service.
 *
 * There used to be a single key, sent to whichever service was selected: a
 * switch from one provider to another, or a new address for the custom
 * endpoint, handed the old key to the new party. A key now belongs to the
 * service it was entered for:
 *   - openai, anthropic, openrouter, bedrock: one key each;
 *   - custom and litellm: one key per origin of the configured address, each
 *     service with an address and keys of its own.
 * A service without a key of its own gets none, and switching back finds the
 * earlier key again.
 *
 * Storage is mcp-secret-store.js: safeStorage-encrypted, one file per key,
 * bound to its origin and written atomically.
 */

const VALID_CLOUD_PROVIDERS = ['openai', 'anthropic', 'bedrock', 'custom', 'openrouter', 'litellm'];

// The services reached at an address the person enters, and the setting that
// holds it (src/config.py, _cloud_api_url_key).
const ADDRESS_SETTING = { custom: 'cloud_api_url', litellm: 'litellm_api_url' };
const hasAddress = (provider) => Object.hasOwn(ADDRESS_SETTING, provider);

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
  const address = config[ADDRESS_SETTING[provider] || 'cloud_api_url'];
  const url = typeof address === 'string' ? address : '';
  return { provider, url };
}

/** What a key for this target is stored under, or null when it has no address yet. */
function bindingFor(target) {
  if (!target) return null;
  if (!hasAddress(target.provider)) {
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
  return { id: `${target.provider}:${parsed.origin}`, origin: parsed.origin };
}

/** Whether a key entered for `expected` belongs to `target`, the service configured now. */
function sameService(target, expected) {
  if (!target || !expected || typeof expected !== 'object') return false;
  if (expected.provider !== target.provider) return false;
  if (!hasAddress(target.provider)) return true;
  return typeof expected.url === 'string' && expected.url.trim() === target.url.trim();
}

/**
 * What became of the single key of earlier versions, kept in a small file of
 * its own: { service } once its owner is known, { waiting: true } while the
 * settings could not be read, { done: true } when it is settled for good. No
 * secret is in it.
 */
function createEarlierKeyRecord({ path, fs, writeFileAtomicSync, file }) {
  return {
    /**
     * Null when nothing was decided yet; throws when the file cannot be read.
     * One with other content counts as settled: the key goes to nobody.
     */
    read() {
      let raw;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw err;
      }
      let record = null;
      try {
        record = JSON.parse(raw);
      } catch (_) {
        // settled, like any other content below
      }
      if (!record || record.done) return { done: true };
      if (typeof record.service === 'string' && record.service) return { service: record.service };
      return record.waiting === true ? { waiting: true } : { done: true };
    },
    write(record) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileAtomicSync(file, JSON.stringify(record));
    },
  };
}

/**
 * Whether a config.json that would not parse already named this service. The
 * backend replaces such a file with its defaults at the next change, so the
 * settings that can be read afterwards may name another one.
 */
function brokenConfigNames(text, target) {
  const last = (name) => {
    const found = [...text.matchAll(new RegExp(`"${name}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`, 'g'))].pop();
    try {
      return found ? JSON.parse(found[1]) : null;
    } catch (_) {
      return null;
    }
  };
  const provider = last('cloud_provider');
  return sameService(target, { provider, url: last(ADDRESS_SETTING[provider] || 'cloud_api_url') });
}

/**
 * `legacy` is the single key of earlier versions, `record` what was decided
 * about it, and `brokenConfig` returns the text of the config.json the backend
 * could not read and set aside, or null.
 */
function createCloudKeyStore({
  secretStore,
  readTarget,
  legacy,
  record,
  brokenConfig = () => null,
  log = console.error,
}) {
  function settleForGood() {
    record.write({ done: true });
    legacy.remove();
  }

  /**
   * The service the single key of earlier versions belongs to: the one that
   * was selected at the first look after the update. That is decided once and
   * written down before anything is moved, so an interrupted move, a file that
   * cannot be deleted or a second copy of it never gives the key to a service
   * selected later. Null when there is no such key (any more) or its service
   * cannot be told. Throws when the decision cannot be read or written down: a
   * change of service must then wait, or the next look would name the wrong one.
   */
  function decideEarlierKeyOwner() {
    const known = record.read();
    if (known && known.done) return null;
    if (known && known.service) return known.service;
    if (!legacy.exists()) {
      try {
        settleForGood();
      } catch (err) {
        log(`Not noted that there is no earlier cloud API key: ${err.message}`);
      }
      return null;
    }
    const target = readTarget();
    if (!target) {
      // Unreadable settings: keep the key, release it to nobody.
      if (!known) record.write({ waiting: true });
      return null;
    }
    const binding = bindingFor(target);
    const broken = known && known.waiting ? brokenConfig() : null;
    // A custom service without an address could not have used the key, and
    // settings replaced by defaults no longer say whose it was.
    if (!binding || (broken !== null && !brokenConfigNames(broken, target))) {
      settleForGood();
      return null;
    }
    record.write({ service: binding.id });
    return binding.id;
  }

  function takeOverEarlierKey(binding) {
    const key = legacy.read();
    if (typeof key !== 'string' || !key) return null;
    try {
      secretStore.save(binding.id, binding.origin, key);
      settleForGood();
    } catch (err) {
      log(`Cloud API key could not be moved to its service: ${err.message}`);
    }
    return key;
  }

  /** The key for the selected service with what it is bound to, or null. */
  function load() {
    let owner = null;
    try {
      owner = decideEarlierKeyOwner();
    } catch (err) {
      log(`The earlier cloud API key is not used: ${err.message}`);
    }
    const target = readTarget();
    const binding = bindingFor(target);
    if (!binding) return null;
    let key = secretStore.load(binding.id, binding.origin);
    if ((typeof key !== 'string' || !key) && owner === binding.id) key = takeOverEarlierKey(binding);
    if (!key) return null;
    return { key, provider: target.provider, url: hasAddress(target.provider) ? target.url : '' };
  }

  /**
   * What a backend job gets in its environment: the service it is started for
   * and that service's key, if it has one. The service is named without a key
   * too, because a LiteLLM gateway may need none and a job that waited must
   * still not go to another gateway.
   */
  function env() {
    const cloud = load();
    const target = cloud || readTarget();
    if (!target) return {};
    return {
      ...(cloud ? { STENOAI_CLOUD_API_KEY: cloud.key } : {}),
      STENOAI_CLOUD_API_KEY_PROVIDER: target.provider,
      STENOAI_CLOUD_API_KEY_URL: hasAddress(target.provider) ? target.url : '',
    };
  }

  function has() {
    return load() !== null;
  }

  /**
   * Save the key for the service it was typed for; an empty key removes it.
   * `expected` is that service as the window showed it ({ provider, url }).
   * When another one is configured by now, nothing is saved.
   */
  function save(key, expected) {
    if (typeof key !== 'string') return { success: false, error: 'API key must be a string' };
    // A pasted key often brings a space or line break along, which every
    // request would then fail on. Only blanks is no key, not a removal.
    const typed = key;
    key = key.trim();
    if (typed && !key) return { success: false, error: 'API key is empty' };
    const target = readTarget();
    if (!sameService(target, expected)) {
      return {
        success: false,
        error: 'The API key was entered for another service than the configured one',
        error_code: 'service_changed',
      };
    }
    const binding = bindingFor(target);
    if (!binding) {
      return {
        success: false,
        error: 'Set the address of the service before its API key',
        error_code: 'address_missing',
      };
    }
    if (!key) {
      try {
        // First, or a removed key could come back from the earlier file.
        if (decideEarlierKeyOwner() === binding.id) settleForGood();
      } catch (err) {
        log(`The earlier cloud API key could not be settled: ${err.message}`);
        return { success: false, error: 'API key could not be removed' };
      }
      return secretStore.remove(binding.id)
        ? { success: true }
        : { success: false, error: 'API key could not be removed' };
    }
    try {
      secretStore.save(binding.id, binding.origin, key);
    } catch (err) {
      return { success: false, error: err.message };
    }
    try {
      if (decideEarlierKeyOwner() === binding.id) settleForGood();
    } catch (err) {
      log(`The earlier cloud API key could not be settled: ${err.message}`);
    }
    return { success: true };
  }

  return { load, env, has, save, decideEarlierKeyOwner };
}

module.exports = {
  VALID_CLOUD_PROVIDERS,
  FIXED_PROVIDER_ORIGINS,
  readCloudTarget,
  bindingFor,
  createEarlierKeyRecord,
  createCloudKeyStore,
};
