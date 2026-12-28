import { beforeEach, describe, expect, test } from 'vitest';
import {
  draftBelongsTo,
  draftNotesFor,
  getLiveDraft,
  renameByHand,
  renameMarkDepthForTest,
  takeManualRename,
  noteRecordingFinished,
  parkLiveTitle,
  restoreDraft,
  resetLiveTitleState,
  takePendingTitle,
  useLiveDraftStore,
  type DraftEntry,
} from './liveDraftStore';

const draft = (recordingId: string | null | undefined): DraftEntry => ({
  title: 'Budget review',
  notes: '',
  startedAtMs: 0,
  recordingId,
});

describe('draftBelongsTo', () => {
  test('matches the recording the draft was typed in', () => {
    expect(draftBelongsTo(draft('rec-1'), 'rec-1')).toBe(true);
  });

  test('does not match another recording', () => {
    expect(draftBelongsTo(draft('rec-1'), 'rec-2')).toBe(false);
    expect(draftBelongsTo(draft('rec-1'), null)).toBe(false);
  });

  test('a missing id on either side is not ownership', () => {
    // A reprocess or import completion carries no recordingId; a draft whose id
    // has not arrived yet must not be taken or cleared by it.
    expect(draftBelongsTo(draft(null), undefined)).toBe(false);
    expect(draftBelongsTo(draft(undefined), null)).toBe(false);
    expect(draftBelongsTo(draft(null), 'rec-1')).toBe(false);
  });

  test('no draft is never ownership', () => {
    expect(draftBelongsTo(undefined, 'rec-1')).toBe(false);
  });
});

describe('ensure', () => {
  beforeEach(() => {
    useLiveDraftStore.setState({ drafts: {} });
    resetLiveTitleState();
  });

  test('binds the recording id that arrives after the optimistic start', () => {
    const { ensure, setTitle } = useLiveDraftStore.getState();
    ensure('Note', { startedAtMs: 1, recordingId: null });
    setTitle('Note', 'Budget review');
    ensure('Note', { startedAtMs: 1, recordingId: 'rec-1' });
    expect(getLiveDraft('Note')).toMatchObject({ title: 'Budget review', recordingId: 'rec-1' });
  });

  test("a later recording with the same name does not type into an earlier one's draft", () => {
    // A start that bypasses startRecording (the calendar toast) does not clear
    // the earlier recording's draft. The later recording must get its own, or
    // its title would be applied to the earlier recording's note.
    const { ensure, setTitle } = useLiveDraftStore.getState();
    ensure('Team sync', { startedAtMs: 1, recordingId: 'rec-a' });
    setTitle('Team sync', 'Title typed in A');
    ensure('Team sync', { startedAtMs: 2, recordingId: 'rec-b' });
    const d = getLiveDraft('Team sync');
    expect(d).toMatchObject({ title: 'Team sync', notes: '', startedAtMs: 2, recordingId: 'rec-b' });
    expect(draftBelongsTo(d, 'rec-a')).toBe(false);
  });
});

describe('draftNotesFor', () => {
  beforeEach(() => {
    useLiveDraftStore.setState({ drafts: {} });
  });

  test("a stopping recording does not flush another recording's notes", () => {
    // B was started from the calendar toast and stopped without its editor
    // ever opening, so the only draft under the name is still A's.
    const { ensure, setNotes } = useLiveDraftStore.getState();
    ensure('Team sync', { startedAtMs: 1, recordingId: 'rec-a' });
    setNotes('Team sync', 'private notes typed in A');
    expect(draftNotesFor('Team sync', 'rec-b')).toBeUndefined();
    expect(draftNotesFor('Team sync', 'rec-a')).toBe('private notes typed in A');
  });

  test('a draft whose id has not arrived yet is flushed', () => {
    const { ensure, setNotes } = useLiveDraftStore.getState();
    ensure('Note', { startedAtMs: 1, recordingId: null });
    setNotes('Note', 'typed in the first second');
    expect(draftNotesFor('Note', 'rec-1')).toBe('typed in the first second');
    expect(draftNotesFor('Other', 'rec-1')).toBeUndefined();
  });
});

describe('renameByHand', () => {
  test('the rename counts while its request is still in flight', async () => {
    let answer: () => void = () => {};
    const pending = renameByHand('inflight_summary.md', () => new Promise<void>((r) => { answer = r; }));
    // A completion landing now must already see the rename.
    expect(takeManualRename('inflight_summary.md', 0)).toBe(true);
    answer();
    await pending;
  });

  test('a failed rename is forgotten and its error passed on', async () => {
    await expect(
      renameByHand('failed_summary.md', async () => { throw new Error('disk full'); }),
    ).rejects.toThrow('disk full');
    expect(takeManualRename('failed_summary.md', 0)).toBe(false);
  });

  test('a failed rename does not forget a later rename of the same note', async () => {
    let fail: (e: Error) => void = () => {};
    const first = renameByHand('twice_summary.md', () => new Promise<void>((_, reject) => { fail = reject; }));
    await renameByHand('twice_summary.md', async () => {});
    fail(new Error('first failed'));
    await expect(first).rejects.toThrow('first failed');
    expect(takeManualRename('twice_summary.md', 0)).toBe(true);
  });

  test('a failed rename keeps the mark of an earlier rename that went through', async () => {
    await renameByHand('kept_summary.md', async () => {});
    await expect(
      renameByHand('kept_summary.md', async () => { throw new Error('second failed'); }),
    ).rejects.toThrow('second failed');
    expect(takeManualRename('kept_summary.md', 0)).toBe(true);
  });

  test('renames that went through do not keep a growing chain of marks', async () => {
    for (let i = 0; i < 5; i += 1) await renameByHand('many_summary.md', async () => {});
    expect(renameMarkDepthForTest('many_summary.md')).toBe(1);
    await expect(
      renameByHand('many_summary.md', async () => { throw new Error('then failed'); }),
    ).rejects.toThrow('then failed');
    expect(takeManualRename('many_summary.md', 0)).toBe(true);
  });

  test('two renames that both fail leave no mark, whatever order they fail in', async () => {
    let failFirst: (e: Error) => void = () => {};
    let failSecond: (e: Error) => void = () => {};
    const first = renameByHand('both_summary.md', () => new Promise<void>((_, reject) => { failFirst = reject; }));
    const second = renameByHand('both_summary.md', () => new Promise<void>((_, reject) => { failSecond = reject; }));
    failFirst(new Error('first failed'));
    await expect(first).rejects.toThrow('first failed');
    failSecond(new Error('second failed'));
    await expect(second).rejects.toThrow('second failed');
    expect(takeManualRename('both_summary.md', 0)).toBe(false);
  });
});

describe('parkLiveTitle', () => {
  const bound = (title: string, recordingId: string | null = 'rec-a'): DraftEntry => ({
    title,
    notes: '',
    startedAtMs: 5,
    recordingId,
  });

  beforeEach(() => {
    resetLiveTitleState();
  });

  test('keeps a changed title of a bound draft once', () => {
    parkLiveTitle('Note', bound('Budget review'));
    expect(takePendingTitle('rec-a')).toEqual({ title: 'Budget review', startedAtMs: 5 });
    expect(takePendingTitle('rec-a')).toBeUndefined();
  });

  test('keeps nothing for an unbound draft, an empty title or the default name', () => {
    parkLiveTitle('Note', bound('Budget review', null));
    parkLiveTitle('Note', bound(''));
    parkLiveTitle('Note', bound('Note'));
    parkLiveTitle('Note', undefined);
    expect(takePendingTitle('rec-a')).toBeUndefined();
    expect(takePendingTitle(null)).toBeUndefined();
  });

  test('a title changed back to the default drops what was kept', () => {
    parkLiveTitle('Note', bound('Budget review'));
    parkLiveTitle('Note', bound('Note'));
    expect(takePendingTitle('rec-a')).toBeUndefined();
  });
});

describe('parked titles', () => {
  beforeEach(() => {
    resetLiveTitleState();
  });

  test('a parked title is not dropped however many others are parked after it', () => {
    for (let i = 0; i < 30; i++) {
      parkLiveTitle('Note', {
        title: `Title ${i}`,
        notes: '',
        startedAtMs: i,
        recordingId: `rec-${i}`,
      });
    }
    expect(takePendingTitle('rec-0')).toEqual({ title: 'Title 0', startedAtMs: 0 });
  });
});

describe('restoreDraft', () => {
  const entry = (title: string, recordingId: string | null): DraftEntry => ({
    title, notes: '', startedAtMs: 5, recordingId,
  });

  beforeEach(() => {
    resetLiveTitleState();
    useLiveDraftStore.setState({ drafts: {} });
  });

  test('puts back a draft whose recording is still processing and drops its parked title', () => {
    parkLiveTitle('Note', entry('Budget review', 'rec-a'));
    useLiveDraftStore.getState().restore('Note', entry('', null));
    restoreDraft('Note', entry('Budget review', 'rec-a'));
    expect(useLiveDraftStore.getState().drafts.Note?.recordingId).toBe('rec-a');
    expect(takePendingTitle('rec-a')).toBeUndefined();
  });

  test('leaves a draft another recording took meanwhile, and the parked title with it', () => {
    parkLiveTitle('Note', entry('Budget review', 'rec-a'));
    useLiveDraftStore.getState().restore('Note', entry('Design sync', 'rec-c'));
    restoreDraft('Note', entry('Budget review', 'rec-a'));
    expect(useLiveDraftStore.getState().drafts.Note?.recordingId).toBe('rec-c');
    expect(takePendingTitle('rec-a')).toEqual({ title: 'Budget review', startedAtMs: 5 });
  });

  test('does not put back a finished recording, and parks nothing for it', () => {
    noteRecordingFinished('rec-a');
    parkLiveTitle('Note', entry('Budget review', 'rec-a'));
    expect(takePendingTitle('rec-a')).toBeUndefined();
    useLiveDraftStore.getState().restore('Note', entry('', null));
    restoreDraft('Note', entry('Budget review', 'rec-a'));
    expect(useLiveDraftStore.getState().drafts.Note).toBeUndefined();
  });
});
