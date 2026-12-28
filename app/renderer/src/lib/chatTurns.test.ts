import { expect, test } from 'vitest';
import { chatTurnInMessages, type ChatTurn } from './chatTurns';

const turn: ChatTurn = { sessionId: 's', streamId: 'q', context: 'notes', savingTs: 1700000000000 };
const sameTs = [{ role: 'assistant', ts: 1700000000000 }];

test('the answer being saved is in the session once its message is there', () => {
  expect(chatTurnInMessages(turn, sameTs)).toBe(true);
  expect(chatTurnInMessages(turn, [{ role: 'user', ts: 1700000000000 }])).toBe(false);
  expect(chatTurnInMessages({ ...turn, savingTs: undefined }, sameTs)).toBe(false);
});

test('after a failed save no message stands in for the answer, even one with the same timestamp', () => {
  expect(chatTurnInMessages({ ...turn, saveFailed: true }, sameTs)).toBe(false);
});
