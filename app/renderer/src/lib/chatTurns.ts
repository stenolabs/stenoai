import * as React from 'react';

/**
 * In-flight Chat-tab answers, by session. The answer belongs to the request,
 * not the page: leaving a conversation mid-answer must neither lose the
 * reply nor stop it being saved, and coming back must show it streaming.
 * ChatTurnPersister (mounted once in App) saves each finished turn;
 * ChatConversation reads the live one for its session from here.
 */
export interface ChatTurn {
  sessionId: string;
  streamId: string;
  /** The message context the answer is saved with (folder id or 'notes'). */
  context: string;
  /**
   * Saving the finished answer failed (after a retry). The turn and its
   * stream stay until the user retries or dismisses it, so the answer is
   * never dropped silently (ChatTurnPersister, ChatConversation).
   */
  saveFailed?: boolean;
  /**
   * `ts` of the assistant message being saved for this turn. The session
   * shows that message as soon as the save starts, so the live bubble steps
   * aside while it is there (ChatConversation), instead of both showing.
   */
  savingTs?: number;
}

let turns: ChatTurn[] = [];
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function trackChatTurn(turn: ChatTurn) {
  turns = [...turns.filter((t) => t.sessionId !== turn.sessionId), turn];
  notify();
}

export function untrackChatTurn(streamId: string) {
  const next = turns.filter((t) => t.streamId !== streamId);
  if (next.length !== turns.length) {
    turns = next;
    notify();
  }
}

/** Flag (or clear, to retry) a turn whose save failed. */
export function setChatTurnSaveFailed(streamId: string, saveFailed: boolean) {
  const current = turns.find((t) => t.streamId === streamId);
  if (!current || Boolean(current.saveFailed) === saveFailed) return;
  // A failed save's message is gone; a retry records the ts of its own.
  turns = turns.map((t) => (t.streamId === streamId
    ? { ...t, saveFailed, ...(saveFailed ? { savingTs: undefined } : {}) }
    : t));
  notify();
}

/** Record which message a turn's save wrote (see ChatTurn.savingTs). */
export function setChatTurnSaving(streamId: string, savingTs: number) {
  const current = turns.find((t) => t.streamId === streamId);
  if (!current || current.savingTs === savingTs) return;
  turns = turns.map((t) => (t.streamId === streamId ? { ...t, savingTs } : t));
  notify();
}

/** The turn's answer is already in the session's messages (being saved). */
export function chatTurnInMessages(
  turn: ChatTurn | null,
  messages: ReadonlyArray<{ role: string; ts?: number }>,
): boolean {
  // A failed save took its message back out, so nothing in the session can
  // stand in for the answer, even a message with the same timestamp.
  if (turn?.savingTs === undefined || turn.saveFailed) return false;
  return messages.some((m) => m.role === 'assistant' && m.ts === turn.savingTs);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useChatTurns(): ChatTurn[] {
  return React.useSyncExternalStore(subscribe, () => turns);
}

export function useChatTurn(sessionId: string): ChatTurn | null {
  const all = useChatTurns();
  return all.find((t) => t.sessionId === sessionId) ?? null;
}
