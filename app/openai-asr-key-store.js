'use strict';

const crypto = require('crypto');
const net = require('net');
const { domainToUnicode } = require('url');

const OPENAI_ASR_DEFAULT_URL = 'https://api.openai.com/v1';
const OPENAI_ASR_MAX_KEY_LENGTH = 4096;

function isValidOpenAiAsrApiKey(key) {
  return typeof key === 'string'
    && key.length > 0
    && key.length <= OPENAI_ASR_MAX_KEY_LENGTH
    && /^[\x21-\x7e]+$/.test(key);
}

// Mirrors src/config.py's _is_private_http_host: plain HTTP is accepted only
// for loopback and private networks (LAN, VPN, Tailscale's 100.64.0.0/10).
// Link-local stays excluded. Python is the gate that writes config.json; this
// copy must accept exactly the canonical URLs Python accepts. The host form is
// only the first gate: the Python transcriber resolves a name on every
// connection and connects only to a checked private address.
const PRIVATE_HTTP_SUFFIXES = ['.local', '.home.arpa', '.internal', '.lan'];
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function isPrivateIpv4(hostname) {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!v4) return null;
  const octets = v4.slice(1).map(Number);
  // Canonical dotted-quad only: no leading zeros, every octet <= 255.
  if (octets.some((n, i) => n > 255 || String(n) !== v4[i + 1])) return false;
  const [a, b] = octets;
  return a === 127
    || a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127);
}

// Mirrors src/config.py's _is_plausible_a_label. Whether WHATWG URL accepts
// a malformed xn-- label (xn--a) differs between Node versions; Python never
// does, so refuse any that does not decode to non-ASCII text.
function isPlausibleALabel(label) {
  if (!label.startsWith('xn--')) return true;
  const decoded = domainToUnicode(label);
  if (!decoded || decoded === label || !/[^\x00-\x7f]/.test(decoded)) return false;
  return [...decoded].every((ch) => ch.codePointAt(0) >= 0xa0 || /[a-z0-9-]/i.test(ch));
}

function isPrivateHttpHost(hostname) {
  if (typeof hostname !== 'string' || !hostname) return false;
  if (hostname === 'localhost') return true;
  const v4 = isPrivateIpv4(hostname);
  if (v4 !== null) return v4;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    const v6 = hostname.slice(1, -1);
    if (v6.includes('%') || !/^[0-9a-f:]+$/.test(v6) || !net.isIPv6(v6)) return false;
    if (v6 === '::1') return true;
    // Callers pass WHATWG's canonical serialisation, so a ULA (fc00::/7)
    // always starts with a full first hextet.
    const first = /^([0-9a-f]{1,4}):/.exec(v6);
    return Boolean(first) && (parseInt(first[1], 16) & 0xfe00) === 0xfc00;
  }
  const labels = hostname.split('.');
  if (!labels.every(isPlausibleALabel)) return false;
  // Anything an inet_aton-style resolver could read as a number is ambiguous.
  if (labels.some((label) => /^\d+$/.test(label) || /^0x[0-9a-f]*$/.test(label))) return false;
  if (!labels.every((label) => DNS_LABEL.test(label))) return false;
  if (labels.length === 1) return true;
  return PRIVATE_HTTP_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

// The host exactly as typed, lowercased: WHATWG URL rewrites numeric IPv4
// spellings (0x7f000001, 127.1) and compresses IPv6, which Python does not.
// Plain HTTP requires the typed host to already be canonical so both agree.
function rawAuthorityHost(rawUrl) {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(rawUrl);
  if (!match) return null;
  const authority = match[1];
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    return close === -1 ? null : authority.slice(0, close + 1).toLowerCase();
  }
  return authority.replace(/:\d*$/, '').toLowerCase();
}

function normalizeOpenAiAsrApiUrl(apiUrl) {
  try {
    if (typeof apiUrl !== 'string' || !apiUrl.trim()) return null;
    const rawUrl = apiUrl.trim();
    // Keep Electron and Python on one strict representation. WHATWG URL would
    // otherwise repair backslashes, percent-encode spaces, and IDNA-map raw
    // Unicode while urllib preserves or interprets those inputs differently.
    if (!/^[\x21-\x7e]+$/.test(rawUrl) || rawUrl.includes('\\')) return null;
    // Python reads any userinfo, even an empty one (http://@host), as
    // credentials and rejects it; WHATWG reports empty strings instead.
    const rawAuthority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)/i.exec(rawUrl);
    if (!rawAuthority || rawAuthority[1].includes('@')) return null;
    const endpoint = new URL(rawUrl);
    // WHATWG resolves dot segments and percent-encodes some characters,
    // urllib keeps the path as typed: accept only a path both read alike.
    if ((rawAuthority[2] || '/') !== endpoint.pathname) return null;
    // Newer WHATWG parsers also percent-encode '^'; refuse it on every version.
    if (endpoint.pathname.includes('^')) return null;
    if (!endpoint.hostname.split('.').every(isPlausibleALabel)) return null;
    const hostname = endpoint.hostname.toLowerCase();
    // `URL.search` / `.hash` are empty for a bare '?' / '#', but those are
    // still query/fragment delimiters and must not reach the child argv.
    if (
      !hostname
      || endpoint.username
      || endpoint.password
      || endpoint.search
      || endpoint.hash
      || endpoint.href.includes('?')
      || endpoint.href.includes('#')
    ) return null;
    if (endpoint.protocol === 'http:') {
      if (rawAuthorityHost(rawUrl) !== hostname || !isPrivateHttpHost(hostname)) return null;
    } else if (endpoint.protocol !== 'https:') {
      return null;
    }
    if (endpoint.origin === 'null') return null;
    // Match Python's config normaliser: retain a meaningful base path such as
    // /v1, but remove trailing slashes and canonicalise scheme/host/port.
    const pathname = endpoint.pathname.replace(/\/+$/, '');
    return `${endpoint.origin}${pathname}`;
  } catch (_) {
    return null;
  }
}

/**
 * Read one config-file snapshot and derive the exact endpoint pair that a
 * transcription job may use. Keep the canonical URL and origin together:
 * reading them separately would let a config change bind an origin-scoped
 * credential to the wrong request URL.
 */
function readOpenAiAsrConfigSnapshot({ fs, configPath }) {
  let config = null;
  try {
    let apiUrl = OPENAI_ASR_DEFAULT_URL;
    // Read directly instead of checking existsSync first. A transient access
    // failure must fail closed, never masquerade as a missing config whose
    // default endpoint could activate an origin-bound credential.
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
      if (!error || error.code !== 'ENOENT') return null;
    }
    if (config && Object.prototype.hasOwnProperty.call(config, 'openai_asr_api_url')) {
      apiUrl = config.openai_asr_api_url;
    }
    const canonicalUrl = normalizeOpenAiAsrApiUrl(apiUrl);
    const endpoint = canonicalUrl
      ? { apiUrl: canonicalUrl, origin: new URL(canonicalUrl).origin }
      : null;
    const rawKey = config && typeof config.openai_asr_api_key === 'string'
      ? config.openai_asr_api_key
      : null;
    const legacy = rawKey === null || rawKey.length === 0 ? null : {
      key: isValidOpenAiAsrApiKey(rawKey.trim()) ? rawKey.trim() : null,
      origin: endpoint?.origin || null,
      snapshotDigest: legacyCredentialSnapshotDigest(rawKey, apiUrl),
    };
    return { endpoint, legacy };
  } catch (_) {
    return null;
  }
}

function readOpenAiAsrEndpointSnapshot({ fs, configPath }) {
  return readOpenAiAsrConfigSnapshot({ fs, configPath })?.endpoint || null;
}

function legacyCredentialSnapshotDigest(rawKey, apiUrl) {
  // Match src.config._legacy_openai_asr_snapshot_digest exactly. The digest
  // covers the raw on-disk values, while ``key`` below is separately
  // normalised and validated for migration. It is a compare-and-delete
  // capability, never a substitute credential. Do not use JSON UTF-8 here:
  // JavaScript strings can contain unpaired UTF-16 surrogates, which JSON and
  // Python encode differently. This versioned framing hashes the exact UTF-16
  // code units instead, including those otherwise-invalid raw legacy values.
  const appendString = (chunks, value) => {
    const codeUnits = value.length;
    if (codeUnits > 0xffffffff) throw new Error('Legacy credential snapshot is too large');
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(codeUnits);
    const encoded = Buffer.allocUnsafe(codeUnits * 2);
    for (let index = 0; index < codeUnits; index += 1) {
      encoded.writeUInt16BE(value.charCodeAt(index), index * 2);
    }
    chunks.push(length, encoded);
  };

  const chunks = [Buffer.from('stenoai:legacy-openai-asr-snapshot:v1\0', 'ascii'), Buffer.from([1])];
  appendString(chunks, rawKey);
  if (typeof apiUrl === 'string') {
    chunks.push(Buffer.from([1]));
    appendString(chunks, apiUrl);
  } else {
    chunks.push(Buffer.from([0]));
  }
  return crypto.createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
}

function readLegacyCredentialSnapshot({ fs, configPath }) {
  return readOpenAiAsrConfigSnapshot({ fs, configPath })?.legacy || null;
}

// Exclusive creation prevents following a pre-existing symlink. Only clean up
// a path after this call acquired its file descriptor successfully.
function writePrivateTemp(fs, target, bytes) {
  const fd = fs.openSync(target, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    try { fs.unlinkSync(target); } catch (_) {}
    throw error;
  }
}

function clearedMarkerPath(keyPath) {
  return `${keyPath}.cleared`;
}

function isEncryptedKeyCleared({ fs, keyPath }) {
  return fs.existsSync(clearedMarkerPath(keyPath));
}

/**
 * Persist the cleared state before best-effort removal of stale encrypted
 * bytes. The marker is the authority, so a filesystem failure cannot make an
 * old key active again on the next config refresh.
 */
function markEncryptedKeyClearedAtomically({ fs, path, processId, now, keyPath }) {
  const markerPath = clearedMarkerPath(keyPath);
  const tempPath = `${markerPath}.${processId}.${now}.${crypto.randomUUID()}.tmp`;
  const keyDir = path.dirname(keyPath);
  let tempCreated = false;

  if (!fs.existsSync(keyDir)) fs.mkdirSync(keyDir, { recursive: true });
  if (!fs.existsSync(markerPath)) {
    try {
      writePrivateTemp(fs, tempPath, 'cleared\n');
      tempCreated = true;
      fs.renameSync(tempPath, markerPath);
    } catch (error) {
      try {
        if (tempCreated && fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (_) {}
      throw new Error('OpenAI ASR API key clear state was not saved', { cause: error });
    }
  }

  try {
    if (fs.existsSync(keyPath)) fs.unlinkSync(keyPath);
  } catch (_) {
    // The durable marker keeps stale encrypted bytes inactive. A later clear
    // or migration pass can retry their physical removal.
  }
  return true;
}

function legacyKeyMigrationAction({ cleared, legacyKey, storedKey }) {
  if (!legacyKey) return 'none';
  if (cleared) return 'remove-legacy';
  if (!storedKey) return 'secure';
  // An explicit encrypted key is authoritative. Any surviving plaintext is
  // stale, even if a later rotation made the values differ.
  return 'remove-legacy';
}

function decodeKeyEnvelope(value, origin) {
  try {
    const envelope = JSON.parse(value);
    if (
      !envelope
      || envelope.version !== 1
      || envelope.origin !== origin
      || typeof envelope.key !== 'string'
      || !isValidOpenAiAsrApiKey(envelope.key)
    ) {
      return null;
    }
    return envelope.key;
  } catch (_) {
    // Pre-envelope safeStorage blobs intentionally fail closed. We cannot
    // prove which endpoint received the key that they contain.
    return null;
  }
}

function loadEncryptedKeyForOrigin({ fs, keyPath, origin, safeStorage }) {
  if (typeof origin !== 'string' || !origin) return null;
  try {
    if (!fs.existsSync(keyPath)) return null;
    return decodeKeyEnvelope(safeStorage.decryptString(fs.readFileSync(keyPath)), origin);
  } catch (_) {
    return null;
  }
}

/**
 * Atomically replace an encrypted OpenAI ASR credential and verify that the
 * committed bytes decrypt to the requested plaintext. The previous blob is
 * captured before encryption starts, so an early safeStorage failure cannot
 * be mistaken for "there was no previous credential".
 */
function saveEncryptedKeyAtomically({ fs, path, processId, now, keyPath, key, origin, safeStorage }) {
  const tempPath = `${keyPath}.${processId}.${now}.${crypto.randomUUID()}.tmp`;
  const rollbackPath = `${tempPath}.rollback`;
  const markerPath = clearedMarkerPath(keyPath);
  const keyDir = path.dirname(keyPath);
  let tempCreated = false;
  let hadPrevious = false;
  let previous = null;
  let rollbackPrepared = false;
  let committed = false;
  let clearedStateRemoved = false;

  try {
    if (typeof origin !== 'string' || !origin) {
      throw new Error('OpenAI ASR API key endpoint is invalid');
    }
    if (!isValidOpenAiAsrApiKey(key)) {
      throw new Error('OpenAI ASR API key has an invalid format');
    }
    if (!fs.existsSync(keyDir)) fs.mkdirSync(keyDir, { recursive: true });

    hadPrevious = fs.existsSync(keyPath);
    if (hadPrevious) previous = fs.readFileSync(keyPath);

    const envelope = JSON.stringify({ version: 1, origin, key });
    const encrypted = safeStorage.encryptString(envelope);
    writePrivateTemp(fs, tempPath, encrypted);
    tempCreated = true;
    if (hadPrevious) {
      // Prepare the encrypted recovery blob before replacing keyPath. A disk
      // error can therefore abort while the old path is still authoritative.
      writePrivateTemp(fs, rollbackPath, previous);
      rollbackPrepared = true;
    }
    fs.renameSync(tempPath, keyPath);
    committed = true;

    const readback = decodeKeyEnvelope(
      safeStorage.decryptString(fs.readFileSync(keyPath)), origin,
    );
    if (readback !== key) throw new Error('safeStorage readback did not match saved key');
    if (fs.existsSync(markerPath)) {
      // Only a verified explicit replacement may reactivate the credential.
      // Keep the encrypted rollback copy until this succeeds, so a failure
      // leaves the authoritative marker and prior bytes intact.
      fs.unlinkSync(markerPath);
      clearedStateRemoved = true;
    }
    if (rollbackPrepared) {
      try {
        fs.unlinkSync(rollbackPath);
        rollbackPrepared = false;
      } catch (cleanupError) {
        // After the clear marker is removed, the verified replacement is the
        // authoritative state. A stale encrypted recovery blob is safer than
        // attempting to roll back to an already-cleared key.
        if (!clearedStateRemoved) throw cleanupError;
      }
    }
    return true;
  } catch (error) {
    const rollbackFailures = [];

    try {
      if (tempCreated && fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (cleanupError) {
      rollbackFailures.push(cleanupError);
    }

    // Before renameSync succeeds the previous keyPath is still authoritative,
    // so touching it would turn an early failure into credential loss.
    if (committed) {
      try {
        if (hadPrevious) {
          fs.renameSync(rollbackPath, keyPath);
          rollbackPrepared = false;
        } else if (fs.existsSync(keyPath)) {
          fs.unlinkSync(keyPath);
        }
      } catch (rollbackError) {
        rollbackFailures.push(rollbackError);
      }
    }

    // If restoration itself failed, retain the encrypted recovery blob rather
    // than turning a filesystem error into permanent loss of the old key.
    if (!committed || rollbackFailures.length === 0) {
      try {
        if (rollbackPrepared && fs.existsSync(rollbackPath)) fs.unlinkSync(rollbackPath);
      } catch (cleanupError) {
        rollbackFailures.push(cleanupError);
      }
    }

    const detail = rollbackFailures.length > 0
      ? '; rollback also failed'
      : '; prior credential state restored';
    throw new Error(`OpenAI ASR API key was not saved${detail}`, { cause: error });
  }
}

module.exports = {
  isEncryptedKeyCleared,
  isValidOpenAiAsrApiKey,
  legacyCredentialSnapshotDigest,
  legacyKeyMigrationAction,
  loadEncryptedKeyForOrigin,
  markEncryptedKeyClearedAtomically,
  isPrivateHttpHost,
  normalizeOpenAiAsrApiUrl,
  readOpenAiAsrConfigSnapshot,
  readOpenAiAsrEndpointSnapshot,
  readLegacyCredentialSnapshot,
  saveEncryptedKeyAtomically,
};
