import { describe, expect, test } from 'vitest';
import { boundedChatHistory, collectRequestAttachments, countConversationAttachments, formatActiveModel, pastedDocumentFiles, shortActiveModel, shortModelName } from './chat';
import type { ChatAttachment } from './ipc';

const doc = (id: string): ChatAttachment => ({ id, name: `${id}.pdf`, kind: 'pdf', chars: 10, truncated: false });

describe('a conversation keeps its documents in context', () => {
  test('earlier user messages\' attachments ride along with the new ones, oldest first, once each', () => {
    const messages = [
      { role: 'user' as const, attachments: [doc('a')] },
      { role: 'assistant' as const },
      { role: 'user' as const, attachments: [doc('b'), doc('a')] },
      { role: 'user' as const },
    ];
    // "a" was attached again later, so it counts as newer than "b".
    expect(collectRequestAttachments(messages, [doc('c')])).toEqual([
      { id: 'b', name: 'b.pdf' }, { id: 'a', name: 'a.pdf' }, { id: 'c', name: 'c.pdf' },
    ]);
    expect(collectRequestAttachments([], [])).toEqual([]);
  });
  test('a document that was cut when attached says so with every question', () => {
    expect(collectRequestAttachments([], [{ ...doc('a'), truncated: true }, doc('b')])).toEqual([
      { id: 'a', name: 'a.pdf', truncated: true }, { id: 'b', name: 'b.pdf' },
    ]);
  });
  test('counts the distinct documents a conversation holds, pending included', () => {
    const messages = [
      { role: 'user' as const, attachments: [doc('a'), doc('b')] },
      { role: 'assistant' as const },
      { role: 'user' as const, attachments: [doc('a')] },
    ];
    expect(countConversationAttachments(messages, [doc('c')])).toBe(3);
    expect(countConversationAttachments([], [])).toBe(0);
  });
  test('a paste attaches only documents the preload can resolve to a path', () => {
    const file = (name: string, type = '') => new File(['x'], name, { type });
    const files = [file('brief.pdf'), file('shot.png', 'image/png'), file('nopath.docx'), file('notes.MD'), file('data.csv')];
    const pathFor = (f: File) => (f.name === 'nopath.docx' ? '' : `/tmp/${f.name}`);
    expect(pastedDocumentFiles(files, pathFor).map((f) => f.name)).toEqual(['brief.pdf', 'notes.MD', 'data.csv']);
    // An image-only paste yields nothing (the composer then leaves the event alone).
    expect(pastedDocumentFiles([file('shot.png', 'image/png')], pathFor)).toEqual([]);
    // A preload that throws (no path for a synthetic File) is treated as no path.
    expect(pastedDocumentFiles([file('a.pdf')], () => { throw new Error('no path'); })).toEqual([]);
  });
  test('over the cap, the newest documents win', () => {
    const messages = Array.from({ length: 7 }, (_, i) => ({ role: 'user' as const, attachments: [doc(`m${i}`)] }));
    expect(collectRequestAttachments(messages, [doc('now')]).map((a) => a.id)).toEqual(['m3', 'm4', 'm5', 'm6', 'now']);
    expect(collectRequestAttachments(messages, [], 2).map((a) => a.id)).toEqual(['m5', 'm6']);
  });
});

describe('conversation history follows explicit context', () => {
  test('switching back to an org meeting excludes private general and local-note turns', () => {
    const messages = [
      { role: 'user' as const, content: 'Shared question' },
      { role: 'assistant' as const, content: 'Shared answer', context: '__meeting__' },
      { role: 'user' as const, content: 'Private question', context: '__general__' },
      { role: 'assistant' as const, content: 'Private note', context: 'notes' },
    ];
    expect(boundedChatHistory(messages, '__meeting__', '__meeting__').map((m) => m.content)).toEqual(['Shared question', 'Shared answer']);
    expect(boundedChatHistory(messages, '__general__', '__meeting__').map((m) => m.content)).toEqual(['Private question']);
  });
  test('caps turns, per-turn content and total content', () => {
    const messages = Array.from({ length: 10 }, () => ({ role: 'user' as const, content: 'x'.repeat(6000) }));
    const history = boundedChatHistory(messages, 'notes', 'notes');
    expect(history).toHaveLength(3);
    expect(history.every((m) => m.content.length === 4000)).toBe(true);
    const short = Array.from({ length: 10 }, (_, i) => ({ role: 'user' as const, content: String(i) }));
    expect(boundedChatHistory(short, 'notes', 'notes').map((m) => m.content)).toEqual(['4', '5', '6', '7', '8', '9']);
  });
});

describe('short model names', () => {
  test.each([
    ['gemma4:e2b-it-qat', 'Gemma 4 E2B'],
    ['qwen3.5:9b', 'Qwen 3.5 9B'],
    ['gpt-oss:20b', 'GPT-OSS 20B'],
    ['deepseek-r1:14b', 'DeepSeek R1 14B'],
    ['llama3.2:3b', 'Llama 3.2 3B'],
    ['gemma4:12b', 'Gemma 4 12B'],
    ['qwen3:8b', 'Qwen 3 8B'],
    ['hf.co/bartowski/google_gemma-4-E2B-it-GGUF:Q4_K_M', 'Gemma 4 E2B'],
    ['hf.co/bartowski/Llama-3.2-1B-Instruct-GGUF:Q4_K_M', 'Llama 3.2 1B'],
    ['mistral-small:latest', 'Mistral Small'],
  ])('%s -> %s', (id, label) => {
    expect(shortModelName(id)).toBe(label);
  });
});

describe('OpenRouter model labels', () => {
  const p = { ai_provider: 'cloud' as const, cloud_provider: 'openrouter' as const, cloud_model: 'google/gemini-2.5-flash', model: '' };
  test('the tooltip names the provider and the full id', () => {
    expect(formatActiveModel(p)).toBe('OpenRouter · google/gemini-2.5-flash');
  });
  test('the chip drops the vendor path', () => {
    expect(shortActiveModel(p)).toBe('gemini-2.5-flash');
  });
  test('other cloud providers are unchanged', () => {
    const openai = { ...p, cloud_provider: 'openai' as const, cloud_model: 'gpt-4o' };
    expect(formatActiveModel(openai)).toBe('openai · gpt-4o');
    expect(shortActiveModel(openai)).toBe('gpt-4o');
  });
});
