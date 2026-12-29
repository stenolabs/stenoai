// Shared helpers for the Chat tab + conversation view.

import type { AiProvider, ChatAttachment, CloudProvider } from '@/lib/ipc';
import { UI_LOCALE } from './locale';

/** The AI-provider config fields the active-model label reads. */
export type ActiveModelFields = {
  ai_provider: AiProvider;
  cloud_provider: CloudProvider;
  cloud_model: string;
  model: string;
};

/** Provider-readiness fields the chat composer gates on. */
type ChatProviderFields = {
  ai_provider: AiProvider;
  cloud_provider?: CloudProvider;
  cloud_api_key_set?: boolean;
  cloud_api_url?: string;
  remote_ollama_url?: string;
};

/** Display names for cloud providers whose id is not already readable. */
const CLOUD_PROVIDER_LABEL: Partial<Record<CloudProvider, string>> = {
  openrouter: 'OpenRouter',
  litellm: 'LiteLLM',
};

/**
 * Whether the cloud/local/remote provider is configured well enough to answer
 * chat: local always works, remote needs its Ollama URL, cloud needs its key
 * (a LiteLLM gateway needs its URL instead: its virtual key is optional).
 * The adapter is not covered here (it needs a session) and neither is the org
 * shared scope: see chatComposerReady and its callers.
 */
export function chatProviderReady(p: ChatProviderFields | undefined): boolean {
  if (!p) return false;
  switch (p.ai_provider) {
    case 'local':
      return true;
    case 'remote':
      return !!p.remote_ollama_url;
    case 'cloud':
      if (p.cloud_provider === 'litellm') return !!p.cloud_api_url;
      return !!p.cloud_api_key_set;
    default:
      return false;
  }
}

/**
 * Readiness of the Chat tab and conversation composers: the above, plus the
 * organisation adapter while signed in (signed out it could only fail). Both
 * must use this, or a chat can be started that refuses follow-up questions.
 */
export function chatComposerReady(p: ChatProviderFields | undefined, orgSignedIn: boolean): boolean {
  return chatProviderReady(p) || (p?.ai_provider === 'adapter' && orgSignedIn);
}

/**
 * Human label for the model that will actually answer, driven by the ACTIVE
 * `ai_provider`. The stored `cloud_*` prefs persist even when local/adapter is
 * the active engine, so keying off them (the old behaviour) showed e.g.
 * "openai · gpt-4o" to a local user — this keys off the active provider so the
 * label can't lie. Returns 'Auto' until provider config has loaded.
 */
export function formatActiveModel(p: ActiveModelFields | undefined): string {
  if (!p) return 'Auto';
  // Guard each interpolation: an optimistic provider switch can briefly leave the
  // cache holding {ai_provider} without the model fields, which would otherwise
  // render "Ollama · undefined" for a frame.
  switch (p.ai_provider) {
    case 'cloud':
      return (
        [CLOUD_PROVIDER_LABEL[p.cloud_provider] ?? p.cloud_provider, p.cloud_model]
          .filter(Boolean)
          .join(' · ') || 'Cloud'
      );
    case 'remote':
      return p.model ? `Remote Ollama · ${p.model}` : 'Remote Ollama';
    case 'adapter':
      // The org adapter brokers the model server-side; the desktop has no id.
      return 'Organisation';
    case 'local':
    default:
      return p.model ? `Ollama · ${p.model}` : 'Ollama';
  }
}

const MODEL_WORDS: Record<string, string> = { gpt: 'GPT', oss: 'OSS', deepseek: 'DeepSeek', phi: 'Phi' };
const MODEL_NOISE = new Set(['it', 'qat', 'instruct', 'gguf', 'latest', 'chat']);

/**
 * A short, readable name for an Ollama model id, for the chat composer:
 * "gemma4:e2b-it-qat" -> "Gemma 4 E2B", "qwen3.5:9b" -> "Qwen 3.5 9B",
 * "hf.co/bartowski/google_gemma-4-E2B-it-GGUF:Q4_K_M" -> "Gemma 4 E2B".
 * The full id stays available in the indicator's tooltip.
 */
export function shortModelName(id: string): string {
  let [name, tag = ''] = id.split(':');
  if (name.includes('/')) {
    name = name.split('/').pop() ?? name;
    name = name.replace(/^[a-z]+_/i, ''); // vendor prefix, e.g. google_gemma-4
    tag = ''; // a quantisation such as Q4_K_M
  }
  const words = name
    .replace(/^([a-z]+)(\d)/i, '$1-$2') // gemma4 -> gemma-4, qwen3.5 -> qwen-3.5
    .split(/[-_]/)
    .filter((w) => w && !MODEL_NOISE.has(w.toLowerCase()))
    .map((w) => {
      const lower = w.toLowerCase();
      if (MODEL_WORDS[lower]) return MODEL_WORDS[lower];
      if (/^[a-z]*\d+(\.\d+)?[bkm]?$/i.test(w)) return w.toUpperCase(); // 4, 3.5, E2B, 9B, R1
      return w.charAt(0).toUpperCase() + w.slice(1);
    });
  const size = tag.split('-')[0];
  if (size && /^[a-z]?\d+(\.\d+)?[bm]$/i.test(size)) words.push(size.toUpperCase());
  const label = words.join(' ').replace('GPT OSS', 'GPT-OSS');
  return label || id;
}

/** The composer's compact model label; formatActiveModel is its tooltip. */
export function shortActiveModel(p: ActiveModelFields | undefined): string {
  if (!p) return 'Auto';
  switch (p.ai_provider) {
    case 'cloud':
      // OpenRouter ids (and often LiteLLM ones) carry a vendor path
      // (google/gemini-2.5-flash); show the short vendor-free id so the
      // composer chip stays compact.
      if ((p.cloud_provider === 'openrouter' || p.cloud_provider === 'litellm') && p.cloud_model) {
        return p.cloud_model.split('/').pop() || p.cloud_model;
      }
      return p.cloud_model || p.cloud_provider || 'Cloud';
    case 'adapter':
      return 'Organisation';
    case 'remote':
    case 'local':
    default:
      return p.model ? shortModelName(p.model) : 'Ollama';
  }
}

// Sentinel summaryFile that marks a chat session as belonging to the global
// Chat tab rather than any specific meeting. Stored on the session record so
// the Recents list can filter to chat-tab sessions and skip in-meeting
// AskBar history.
export const GLOBAL_SCOPE = '__global__';

export function deriveSessionName(question: string): string {
  const trimmed = question.trim().replace(/\s+/g, ' ');
  if (trimmed.length <= 40) return trimmed;
  return trimmed.slice(0, 40) + '…';
}

// Bucket label for grouped chat-history lists (matches the Granola
// History dropdown's "Today / Last 2 weeks / April" pattern). Returns a
// stable key (not localized) so consumers can sort/group; format the key
// with toBucketLabel() before display.
export function bucketKey(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const startOfDay = today.getTime();
  if (ts >= startOfDay) return 'today';
  // Day-difference comparisons. Subtracting fixed 24h offsets breaks across
  // DST boundaries (a Sunday morning shift means "yesterday" really started
  // 23h ago, not 24h), so step back by calendar day instead.
  const dayBefore = (n: number): number => {
    const t = new Date(today);
    t.setDate(t.getDate() - n);
    return t.getTime();
  };
  if (ts >= dayBefore(1)) return 'yesterday';
  if (ts >= dayBefore(7)) return 'this-week';
  if (ts >= dayBefore(14)) return 'last-2-weeks';
  // Same calendar month
  if (
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth()
  ) {
    return 'this-month';
  }
  // Same calendar year — return month name as the key
  if (d.getFullYear() === today.getFullYear()) {
    return `month-${d.getMonth()}`;
  }
  return `year-${d.getFullYear()}`;
}

export function toBucketLabel(key: string): string {
  if (key === 'today') return 'Today';
  if (key === 'yesterday') return 'Yesterday';
  if (key === 'this-week') return 'This week';
  if (key === 'last-2-weeks') return 'Last 2 weeks';
  if (key === 'this-month') return 'This month';
  if (key.startsWith('month-')) {
    const m = parseInt(key.slice(6), 10);
    return new Date(2000, m, 1).toLocaleString(UI_LOCALE, { month: 'long' });
  }
  if (key.startsWith('year-')) return key.slice(5);
  return key;
}

export function relativeTime(ts: number): string {
  const now = Date.now();
  const diff = Math.max(0, now - ts);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(months / 12)}y`;
}

/** Documents one question may carry (main's MAX_ATTACHMENTS_PER_REQUEST / the backend's MAX_ATTACHMENTS). */
export const MAX_CHAT_ATTACHMENTS = 5;

/**
 * The documents a question goes out with: those attached to this message plus
 * the ones attached earlier in the conversation, so a file stays in context
 * for follow-ups. Newest first when choosing which to keep within the cap,
 * returned oldest first so the prompt reads in order; the same id once.
 */
export function collectRequestAttachments(
  messages: Array<{ role: 'user' | 'assistant'; attachments?: ChatAttachment[] }>,
  pending: ChatAttachment[],
  max: number = MAX_CHAT_ATTACHMENTS,
): Array<{ id: string; name: string; truncated?: true }> {
  const ordered: ChatAttachment[] = [];
  for (const m of messages) if (m.role === 'user' && m.attachments) ordered.push(...m.attachments);
  ordered.push(...pending);
  const seen = new Set<string>();
  const kept: ChatAttachment[] = [];
  for (let i = ordered.length - 1; i >= 0 && kept.length < max; i -= 1) {
    const a = ordered[i];
    if (!a || seen.has(a.id)) continue;
    seen.add(a.id);
    kept.push(a);
  }
  // `truncated` travels too: the model must know a document is only a part.
  return kept.reverse().map(({ id, name, truncated }) => ({ id, name, ...(truncated ? { truncated: true as const } : {}) }));
}

/**
 * How many distinct documents a conversation holds (sent messages plus the
 * composer's pending ones). Over MAX_CHAT_ATTACHMENTS, the oldest are no
 * longer sent with questions and the composer says so.
 */
export function countConversationAttachments(
  messages: Array<{ role: 'user' | 'assistant'; attachments?: ChatAttachment[] }>,
  pending: ChatAttachment[],
): number {
  const ids = new Set<string>();
  for (const m of messages) if (m.role === 'user' && m.attachments) for (const a of m.attachments) if (a) ids.add(a.id);
  for (const a of pending) ids.add(a.id);
  return ids.size;
}

const DOCUMENT_FILE = /\.(pdf|docx|txt|md|csv)$/i;

/**
 * The pasted files the composer can attach: documents by extension, with a
 * path the preload could resolve. An image-only paste yields nothing, so the
 * composer leaves the paste event alone.
 */
export function pastedDocumentFiles(files: File[], pathFor: (file: File) => string): File[] {
  return files.filter((f) => {
    if (!f || typeof f.name !== 'string' || !DOCUMENT_FILE.test(f.name)) return false;
    try {
      return Boolean(pathFor(f));
    } catch {
      return false;
    }
  });
}

/** "12,400" — the character count on an attachment card. */
export function formatAttachmentChars(chars: number): string {
  return new Intl.NumberFormat(UI_LOCALE).format(Math.max(0, Math.floor(chars)));
}

/** Keep follow-up history within the backend contract and the selected scope. */
export function boundedChatHistory(messages: Array<{ role: 'user' | 'assistant'; content: string; context?: string; error?: string }>, context: string, legacyContext: string) {
  // A failed answer ("Ollama isn't running") is UI, not conversation: leave it out.
  const turns = messages.filter((m) => (m.context ?? legacyContext) === context && !m.error)
    .slice(-6).map(({ role, content }) => ({ role, content: content.slice(-4000) }));
  while (turns.reduce((n, t) => n + t.content.length, 0) > 12000) turns.shift();
  return turns;
}
