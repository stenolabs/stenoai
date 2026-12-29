import * as React from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ipc, type ChatSessionsBlob } from '@/lib/ipc';

export type ChatSession = ChatSessionsBlob['sessions'][number];
export type ChatMessage = ChatSession['messages'][number];

function newSessionId() {
  return `s-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function emptyBlob(): ChatSessionsBlob {
  return { sessions: [] };
}

const CHAT_KEY = ['chat-sessions'] as const;

// Legacy format written by the old renderer:
// [[meetingName, OldSession[]], ...]
type LegacyMessage = { role: 'user' | 'ai'; content: string };
type LegacySession = { id: string; title: string; messages: LegacyMessage[]; pending: boolean };
type LegacyBlob = [meetingName: string, sessions: LegacySession[]][];

function migrateLegacyBlob(legacy: LegacyBlob): ChatSessionsBlob {
  const sessions: ChatSession[] = legacy.flatMap(([meetingName, oldSessions]) =>
    oldSessions.map((s) => {
      const ts = Number(s.id) || Date.now();
      return {
        id: s.id,
        name: meetingName ? `${meetingName} — ${s.title}` : s.title,
        messages: s.messages.map((m) => ({
          role: m.role === 'ai' ? ('assistant' as const) : ('user' as const),
          content: m.content,
          ts,
        })),
        createdAt: ts,
        updatedAt: ts,
      };
    }),
  );
  return { sessions };
}

async function loadChatBlob(): Promise<ChatSessionsBlob> {
  const res = await ipc().chat.load();
  if (!res.success) throw new Error(res.error);
  const data = res.data;
  if (!data) return emptyBlob();
  if (Array.isArray(data.sessions)) return data;
  // Migrate legacy format: [[meetingName, OldSession[]], ...]
  // Old sessions have {id, title, messages: [{role:'user'|'ai', content}], pending}
  if (Array.isArray(data)) return migrateLegacyBlob(data as unknown as LegacyBlob);
  return emptyBlob();
}

type BlobChange = (blob: ChatSessionsBlob) => ChatSessionsBlob;

/** The history on disk as far as known, and the changes still to be saved. */
interface PendingSaves {
  saved: ChatSessionsBlob;
  queue: { change: BlobChange; resolve: () => void; reject: (err: unknown) => void }[];
}
const pendingSaves = new WeakMap<QueryClient, PendingSaves>();

/**
 * Show a change at once and save it. Every save writes the whole history, so
 * saves run one after another, each on top of what the last one stored: a
 * change whose save fails goes away alone and takes no other one with it.
 * A change may run more than once and must give the same result each time.
 */
function persistChange(queryClient: QueryClient, change: BlobChange): Promise<void> {
  const shown = queryClient.getQueryData<ChatSessionsBlob>(CHAT_KEY) ?? emptyBlob();
  const pending = pendingSaves.get(queryClient) ?? { saved: shown, queue: [] };
  pendingSaves.set(queryClient, pending);
  const { queue } = pending;
  // With nothing under way, what is shown is what is stored.
  if (queue.length === 0) pending.saved = shown;
  queryClient.setQueryData(CHAT_KEY, change(shown));
  const saveAll = async () => {
    while (queue.length > 0) {
      const { change: next, resolve, reject } = queue[0];
      const blob = next(pending.saved);
      try {
        const res = await ipc().chat.save(blob);
        if (!res.success) throw new Error(res.error || 'Failed to save chat sessions');
        pending.saved = blob;
        queue.shift();
        resolve();
      } catch (err) {
        // Shown again without it; the error goes to the caller.
        queue.shift();
        queryClient.setQueryData(CHAT_KEY, queue.reduce((b, job) => job.change(b), pending.saved));
        reject(err);
      }
    }
  };
  return new Promise((resolve, reject) => {
    if (queue.push({ change, resolve, reject }) === 1) void saveAll();
  });
}

/**
 * Returns the full chat blob (every session across every meeting). Used by
 * the Chat tab's Recents list and any future global chat-history view.
 * Shares the same query key as useChatSessions so a save in one place is
 * reflected everywhere.
 */
export function useAllChatSessions() {
  return useQuery<ChatSessionsBlob>({
    queryKey: CHAT_KEY,
    queryFn: loadChatBlob,
    staleTime: Infinity,
  });
}

export function useChatSessions(summaryFile: string | null, meetingName?: string | null) {
  const queryClient = useQueryClient();
  const [activeId, setActiveId] = React.useState<string | null>(null);

  const query = useQuery<ChatSessionsBlob>({
    queryKey: CHAT_KEY,
    queryFn: loadChatBlob,
    staleTime: Infinity,
  });

  const blob = query.data ?? emptyBlob();

  // Expose sessions that belong to this meeting. Legacy sessions migrated from
  // the old renderer don't have a summaryFile (the legacy format only tracked
  // meeting names), so we best-effort match them via the "meetingName — title"
  // prefix the migration writes into the session name. Sessions that can't be
  // associated with any meeting stay in the blob but aren't surfaced here, so
  // they don't leak across meetings.
  const meetingSessions = React.useMemo(() => {
    if (!summaryFile) return [];
    const matched = blob.sessions.filter((s) => s.summaryFile === summaryFile);
    if (!meetingName) return matched;
    const legacyPrefix = `${meetingName} — `;
    const legacyMatches = blob.sessions.filter(
      (s) => !s.summaryFile && s.name.startsWith(legacyPrefix),
    );
    return [...matched, ...legacyMatches];
  }, [blob.sessions, summaryFile, meetingName]);

  // Always read the freshest blob from the cache so that rapid-fire mutations
  // (createSession → appendMessage in the same tick) don't clobber each other
  // via stale closures.
  const readLatest = React.useCallback((): ChatSessionsBlob => {
    return queryClient.getQueryData<ChatSessionsBlob>(CHAT_KEY) ?? emptyBlob();
  }, [queryClient]);

  // When the meeting changes, restore the most recently updated session for
  // that meeting (so returning to a note shows your previous chat).
  React.useEffect(() => {
    if (!summaryFile) {
      setActiveId(null);
      return;
    }
    const sorted = readLatest()
      .sessions.filter((s) => s.summaryFile === summaryFile)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    setActiveId(sorted[0]?.id ?? null);
  }, [summaryFile, readLatest, query.isSuccess]);

  // What a change is applied to. Every change saves the whole history, so it
  // must start from the history on disk: until that has loaded there is no
  // cached blob, and an empty stand-in would be saved over every earlier chat.
  // So a change waits for the load first, and a failed load fails the change.
  // It awaits only when nothing is cached, which keeps a change on a loaded
  // history synchronous up to its save (see createSession), and it reads the
  // cache after the wait, not the loaded value: a second change that waited
  // for the same load must build on what the first one has just put there.
  const loadedBlob = React.useCallback(
    () => queryClient.fetchQuery({ queryKey: CHAT_KEY, queryFn: loadChatBlob, staleTime: Infinity }),
    [queryClient],
  );
  const cachedBlob = React.useCallback(
    () => queryClient.getQueryData<ChatSessionsBlob>(CHAT_KEY),
    [queryClient],
  );

  const persist = React.useCallback((change: BlobChange) => persistChange(queryClient, change), [queryClient]);

  const activeSession = React.useMemo(
    () => meetingSessions.find((s) => s.id === activeId) ?? null,
    [meetingSessions, activeId],
  );

  const createSession = React.useCallback(
    async (name?: string, scopeFolderId?: string | null) => {
      const now = Date.now();
      const session: ChatSession = {
        id: newSessionId(),
        name: name ?? 'New chat',
        ...(scopeFolderId !== undefined ? { scopeFolderId } : {}),
        ...(summaryFile ? { summaryFile } : {}),
        messages: [],
        createdAt: now,
        updatedAt: now,
      };
      if (!cachedBlob()) await loadedBlob();
      // Switch the view to the new empty session immediately. persist() awaits
      // the disk write (ipc().chat.save), which is slow enough on some machines
      // (e.g. Windows) that waiting for it leaves the previous conversation on
      // screen — looking like "New chat" did nothing. setActiveId + the cache
      // update inside persist both run before the first await, so React
      // batches them into one clean switch to the empty session.
      setActiveId(session.id);
      await persist((current) => ({ sessions: [session, ...current.sessions] }));
      return session.id;
    },
    [persist, cachedBlob, loadedBlob, summaryFile],
  );

  const appendMessage = React.useCallback(
    async (sessionId: string, message: ChatMessage) => {
      if (!cachedBlob()) await loadedBlob();
      const updatedAt = Date.now();
      // Should saving a new chat fail while its first message waits, the
      // message brings the chat along instead of having nowhere to go. Only
      // the chat: a message whose own save failed was reported as not sent.
      const shown = readLatest().sessions.find((s) => s.id === sessionId);
      await persist((current) => {
        const missing = shown && !current.sessions.some((s) => s.id === sessionId);
        const sessions = missing ? [{ ...shown, messages: [] }, ...current.sessions] : current.sessions;
        return {
          sessions: sessions.map((s) =>
            s.id === sessionId ? { ...s, messages: [...s.messages, message], updatedAt } : s,
          ),
        };
      });
    },
    [persist, cachedBlob, loadedBlob, readLatest],
  );

  const setScope = React.useCallback(async (sessionId: string, scopeFolderId: string | null) => {
    // An unloaded history holds no session to change, so this needs no wait.
    if (!readLatest().sessions.some((s) => s.id === sessionId)) return;
    const updatedAt = Date.now();
    await persist((current) => ({ sessions: current.sessions.map((s) => s.id === sessionId ? { ...s, scopeFolderId, updatedAt } : s) }));
  }, [persist, readLatest]);

  const renameSession = React.useCallback(
    async (sessionId: string, name: string) => {
      if (!cachedBlob()) await loadedBlob();
      const updatedAt = Date.now();
      await persist((current) => ({
        sessions: current.sessions.map((s) => (s.id === sessionId ? { ...s, name, updatedAt } : s)),
      }));
    },
    [persist, cachedBlob, loadedBlob],
  );

  const deleteSession = React.useCallback(
    async (sessionId: string) => {
      if (!cachedBlob()) await loadedBlob();
      if (activeId === sessionId) setActiveId(null);
      await persist((current) => ({ sessions: current.sessions.filter((s) => s.id !== sessionId) }));
    },
    [persist, cachedBlob, loadedBlob, activeId],
  );

  return {
    sessions: meetingSessions,
    activeId,
    activeSession,
    setActiveId,
    createSession,
    appendMessage,
    renameSession,
    setScope,
    deleteSession,
    isLoading: query.isLoading,
  };
}
