import * as React from 'react';
import { test, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ChatSessionsBlob } from '@/lib/ipc';

const h = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));
vi.mock('@/lib/ipc', () => ({ ipc: () => ({ chat: h }) }));
import { useChatSessions } from './useChatSessions';

test('scope changes cannot overwrite history before loading or after a session disappears', async () => {
  let finish!: (value: { success: true; data: ChatSessionsBlob }) => void;
  h.load.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  h.save.mockResolvedValue({ success: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useChatSessions('__global__'), { wrapper });
  await act(() => result.current.setScope('saved', '__general__'));
  expect(h.save).not.toHaveBeenCalled();
  const session = { id: 'saved', name: 'Retained', summaryFile: '__global__', messages: [], createdAt: 1, updatedAt: 1 };
  await act(async () => finish({ success: true, data: { sessions: [session] } }));
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  await act(() => result.current.setScope('missing', null));
  expect(h.save).not.toHaveBeenCalled();
  await act(() => result.current.setScope('saved', '__general__'));
  expect(h.save).toHaveBeenCalledWith({ sessions: [{ ...session, scopeFolderId: '__general__', updatedAt: expect.any(Number) }] });
});

function harness() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useChatSessions('__global__'), { wrapper });
}

const saved = { id: 'saved', name: 'Retained', summaryFile: '__global__', messages: [], createdAt: 1, updatedAt: 1 };

test('a chat started before the history has loaded is added to it, not saved in its place', async () => {
  h.load.mockReset();
  h.save.mockReset();
  let finish!: (value: { success: true; data: ChatSessionsBlob }) => void;
  h.load.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  h.save.mockResolvedValue({ success: true });
  const { result } = harness();
  let created!: Promise<string>;
  act(() => { created = result.current.createSession('First'); });
  await Promise.resolve();
  expect(h.save).not.toHaveBeenCalled();
  await act(async () => { finish({ success: true, data: { sessions: [saved] } }); await created; });
  expect(h.save).toHaveBeenCalledTimes(1);
  expect(h.save.mock.calls[0][0].sessions.map((s: { id: string }) => s.id)).toEqual([await created, 'saved']);
});

test('two changes that waited for the same load are both kept', async () => {
  h.load.mockReset();
  h.save.mockReset();
  let finish!: (value: { success: true; data: ChatSessionsBlob }) => void;
  h.load.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  h.save.mockResolvedValue({ success: true });
  const { result } = harness();
  let first!: Promise<string>;
  let second!: Promise<string>;
  act(() => {
    first = result.current.createSession('First');
    second = result.current.createSession('Second');
  });
  await act(async () => { finish({ success: true, data: { sessions: [saved] } }); await Promise.all([first, second]); });
  const last = h.save.mock.calls[h.save.mock.calls.length - 1][0] as ChatSessionsBlob;
  expect(last.sessions.map((s) => s.id)).toEqual([await second, await first, 'saved']);
});

test('nothing is saved while the history cannot be loaded', async () => {
  h.load.mockReset();
  h.save.mockReset();
  h.load.mockResolvedValue({ success: false, error: 'EACCES' });
  h.save.mockResolvedValue({ success: true });
  const { result } = harness();
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  await expect(result.current.createSession('First')).rejects.toThrow('EACCES');
  await expect(result.current.appendMessage('saved', { role: 'user', content: 'hi', ts: 1 })).rejects.toThrow('EACCES');
  expect(h.save).not.toHaveBeenCalled();
  // Once the file reads again, the next change builds on what it holds.
  h.load.mockResolvedValue({ success: true, data: { sessions: [saved] } });
  await act(() => result.current.renameSession('saved', 'Renamed'));
  expect(h.save).toHaveBeenCalledWith({ sessions: [{ ...saved, name: 'Renamed', updatedAt: expect.any(Number) }] });
});

test('a save that fails takes only its own change with it', async () => {
  h.load.mockReset();
  h.save.mockReset();
  h.load.mockResolvedValue({ success: true, data: { sessions: [saved] } });
  let failFirst!: (value: { success: false; error: string }) => void;
  h.save.mockReturnValueOnce(new Promise((resolve) => { failFirst = resolve; })).mockResolvedValue({ success: true });
  const { result } = harness();
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  const message = (content: string) => ({ role: 'user' as const, content, ts: 1 });
  let first!: Promise<void>;
  let second!: Promise<void>;
  act(() => {
    first = result.current.appendMessage('saved', message('one'));
    second = result.current.appendMessage('saved', message('two'));
  });
  const contents = () => result.current.sessions[0].messages.map((m) => m.content);
  await waitFor(() => expect(contents()).toEqual(['one', 'two']));
  await act(async () => {
    failFirst({ success: false, error: 'disk full' });
    await expect(first).rejects.toThrow('disk full');
    await second;
  });
  await waitFor(() => expect(contents()).toEqual(['two']));
  const last = h.save.mock.calls[h.save.mock.calls.length - 1][0] as ChatSessionsBlob;
  expect(last.sessions[0].messages.map((m) => m.content)).toEqual(['two']);
});

test('a message waiting behind a new chat that could not be saved is still stored', async () => {
  h.load.mockReset();
  h.save.mockReset();
  h.load.mockResolvedValue({ success: true, data: { sessions: [saved] } });
  h.save.mockResolvedValueOnce({ success: false, error: 'busy' }).mockResolvedValue({ success: true });
  const { result } = harness();
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  await act(async () => {
    const created = result.current.createSession('New').catch(() => 'failed');
    const id = (h.save.mock.calls[0][0] as ChatSessionsBlob).sessions[0].id;
    await result.current.appendMessage(id, { role: 'user', content: 'one', ts: 1 });
    expect(await created).toBe('failed');
  });
  const last = h.save.mock.calls[h.save.mock.calls.length - 1][0] as ChatSessionsBlob;
  expect(last.sessions.map((s) => s.messages.map((m) => m.content))).toEqual([['one'], []]);
});
