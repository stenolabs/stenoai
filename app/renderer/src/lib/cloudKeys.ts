// Helpers for the guided cloud-key step in onboarding: where each provider
// issues keys, which provider a pasted key belongs to, and what a failed key
// test means in plain words.

import type { CloudProvider } from '@/lib/ipc';
import { ResultError } from '@/lib/result';

/** The key-based providers onboarding walks people through. LiteLLM has its
 *  own card (a gateway URL, not a key page); Bedrock and custom endpoints stay
 *  available under "Other providers" and in Settings. */
export type GuidedProvider = 'openai' | 'anthropic' | 'openrouter';

export const GUIDED_PROVIDERS: readonly GuidedProvider[] = ['openrouter', 'openai', 'anthropic'];

/** Each provider's own API-key page, opened through the main process's
 *  http(s)-only openExternal. */
export const KEY_PAGE_URL: Record<GuidedProvider, string> = {
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  openrouter: 'https://openrouter.ai/settings/keys',
};

/**
 * The provider a pasted key belongs to, from its prefix:
 * sk-ant- is Anthropic, sk-or- is OpenRouter, any other sk- (including
 * sk-proj-) is OpenAI. Returns null when the format says nothing, and the
 * caller falls back to the card the person picked.
 */
export function detectCloudProvider(key: string): GuidedProvider | null {
  const k = (key ?? '').trim();
  if (k.startsWith('sk-ant-')) return 'anthropic';
  if (k.startsWith('sk-or-')) return 'openrouter';
  if (k.startsWith('sk-')) return 'openai';
  return null;
}

export type CloudErrorKind = 'invalid_key' | 'no_credit' | 'network' | 'unknown';

const KINDS: readonly CloudErrorKind[] = ['invalid_key', 'no_credit', 'network', 'unknown'];

// Mirrors classify_cloud_error in src/cloud_providers.py, for errors that did
// not come back with a code (IPC failures, older backends).
const NO_CREDIT = /\b402\b|insufficient[_ ]quota|insufficient credits|credit balance|billing|exceeded your current quota|payment required|budget[_ ]exceeded|budget has been exceeded/i;
const INVALID_KEY = /\b401\b|\b403\b|invalid[_ ]api[_ ]key|incorrect api key|authentication|unauthori[sz]ed|no auth credentials|invalid x-api-key|user not found/i;
const NETWORK = /connection error|connecterror|timed out|timeout|name or service not known|nodename nor servname|getaddrinfo|network is unreachable|temporary failure in name resolution|failed to establish|connection refused|urlopen error|enotfound|econnrefused/i;

export function cloudErrorKind(error: unknown): CloudErrorKind {
  if (error instanceof ResultError && error.code && (KINDS as readonly string[]).includes(error.code)) {
    return error.code as CloudErrorKind;
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (NO_CREDIT.test(message)) return 'no_credit';
  if (INVALID_KEY.test(message)) return 'invalid_key';
  if (NETWORK.test(message)) return 'network';
  return 'unknown';
}

export function isGuidedProvider(p: CloudProvider): p is GuidedProvider {
  return (GUIDED_PROVIDERS as readonly string[]).includes(p);
}

/** LiteLLM's OpenAI-compatible routes people paste along with the address. */
const OPENAI_ENDPOINT_SUFFIXES = ['/chat/completions', '/completions', '/models'];

/**
 * The OpenAI-compatible base for a LiteLLM gateway address, or null when it is
 * not a plain http(s) URL. Mirrors normalize_gateway_url in
 * src/cloud_providers.py: "https://litellm.example.com", ".../v1", a trailing
 * slash or a pasted ".../v1/chat/completions" all become
 * "https://litellm.example.com/v1". Credentials, a query or a fragment in the
 * URL are refused (the virtual key has its own field).
 */
export function normalizeGatewayUrl(raw: string): string | null {
  const text = (raw ?? '').trim();
  if (!/^https?:\/\//i.test(text) || /[?#]/.test(text) || /^https?:\/\/[^/]*@/i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!url.hostname || url.username || url.password) return null;
  let path = url.pathname.replace(/\/+$/, '');
  for (const suffix of OPENAI_ENDPOINT_SUFFIXES) {
    if (path.endsWith(suffix)) {
      path = path.slice(0, -suffix.length).replace(/\/+$/, '');
      break;
    }
  }
  if (!path.endsWith('/v1')) path = `${path}/v1`;
  return `${url.protocol}//${url.host}${path}`;
}

/** The gateway's host, for telling people where a request goes. */
export function gatewayHost(raw: string): string {
  const base = normalizeGatewayUrl(raw);
  return base ? new URL(base).host : '';
}
