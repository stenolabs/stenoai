import { create } from 'zustand';

/**
 * In-memory draft state for the in-progress recording. Title lives only in
 * memory until the recording finishes (we apply the rename on
 * processingComplete via useUpdateMeeting). Notes are mirrored to disk via
 * `save-meeting-notes` on a 500ms debounce in useLiveMeeting.
 *
 * Keyed by sessionName so a quick stop+start with a different name doesn't
 * leak the previous title.
 */

export interface DraftEntry {
  title: string;
  notes: string;
  startedAtMs: number;
  /** The recording this draft was typed in. Back-to-back recordings share the
   *  default name 'Note', so a processing-complete uses this, not the name, to
   *  tell whether the draft is its own. */
  recordingId?: string | null;
  /** The last save of these notes failed and no later one has landed yet
   *  (useLiveMeeting). Kept here, not in the page, so leaving the recording
   *  page and coming back still shows it. */
  notesSaveFailed?: boolean;
}

interface LiveDraftStore {
  drafts: Record<string, DraftEntry>;
  ensure: (
    sessionName: string,
    defaults: { startedAtMs: number; recordingId?: string | null },
  ) => void;
  setTitle: (sessionName: string, title: string) => void;
  setNotes: (sessionName: string, notes: string) => void;
  /** With a `recordingId`, only for the draft of that recording: back-to-back
   *  recordings share the default name 'Note'. */
  setNotesSaveFailed: (sessionName: string, failed: boolean, recordingId?: string | null) => void;
  /** Drop the draft for a finished session so the next "New note" with the
   *  same sessionName (e.g. the default 'Note') starts clean. */
  clear: (sessionName: string) => void;
  /** Put a previously-snapshot draft back. Used to undo a speculative
   *  `clear()` when the action that motivated it (e.g. start-recording IPC)
   *  later fails. */
  restore: (sessionName: string, draft: DraftEntry) => void;
}

// Live titles of drafts that a later recording displaced while their own
// recording was still processing, by recording id. Back-to-back recordings
// share the default name 'Note', so the next start clears or replaces the
// draft long before the earlier recording's processing-complete arrives.
// An entry goes with that completion or with a rollback of the start that
// parked it. Not capped: dropping one would lose a title still to apply.
interface PendingTitle {
  title: string;
  startedAtMs: number;
}
const pendingTitles = new Map<string, PendingTitle>();
// Recordings whose processing-complete has arrived, so a start that fails
// afterwards does not put their finished draft back. Only the last few are
// needed: a failing start waits seconds, not many completions.
const finishedRecordings = new Set<string>();
const FINISHED_LIMIT = 20;

/** Keep the live title of `draft` for its recording's processing-complete
 *  before a new recording under `sessionName` clears or replaces it. Only a
 *  bound draft whose title was changed has anything to keep; a title changed
 *  back drops what was kept earlier. */
export function parkLiveTitle(sessionName: string, draft: DraftEntry | undefined): void {
  // A finished recording's completion has come and gone: nothing would take it.
  if (!draft?.recordingId || finishedRecordings.has(draft.recordingId)) return;
  pendingTitles.delete(draft.recordingId);
  if (!draft.title || draft.title === sessionName) return;
  pendingTitles.set(draft.recordingId, { title: draft.title, startedAtMs: draft.startedAtMs });
}

/** The parked live title of `recordingId`, if any; forgets it once asked. */
export function takePendingTitle(recordingId: string | null | undefined): PendingTitle | undefined {
  if (!recordingId) return undefined;
  const pending = pendingTitles.get(recordingId);
  pendingTitles.delete(recordingId);
  return pending;
}

/** Record that `recordingId`'s processing-complete arrived. */
export function noteRecordingFinished(recordingId: string | null | undefined): void {
  if (!recordingId) return;
  finishedRecordings.add(recordingId);
  if (finishedRecordings.size > FINISHED_LIMIT) {
    const oldest = finishedRecordings.values().next().value;
    if (oldest !== undefined) finishedRecordings.delete(oldest);
  }
}

/** Put back a draft cleared for a start that then failed or was cancelled.
 *  The draft carries its title again, so anything parked for it is dropped.
 *  A draft whose recording completed meanwhile stays gone, and so does the
 *  unbound draft the failed start's editor may have opened in its place. */
export function restoreDraft(sessionName: string, draft: DraftEntry): void {
  // Another recording took the name meanwhile (a calendar toast starts
  // without startRecording): its draft stays, and so does the title parked
  // for this one.
  const current = useLiveDraftStore.getState().drafts[sessionName];
  if (current?.recordingId && current.recordingId !== draft.recordingId) return;
  if (draft.recordingId) {
    pendingTitles.delete(draft.recordingId);
    if (finishedRecordings.has(draft.recordingId)) {
      if (current && !current.recordingId) useLiveDraftStore.getState().clear(sessionName);
      return;
    }
  }
  useLiveDraftStore.getState().restore(sessionName, draft);
}

/** Forget parked titles, finished recordings and hand renames (tests). */
export function resetLiveTitleState(): void {
  pendingTitles.clear();
  finishedRecordings.clear();
  manualRenames.clear();
}

export const useLiveDraftStore = create<LiveDraftStore>((set) => ({
  drafts: {},
  ensure: (sessionName, defaults) =>
    set((state) => {
      const existing = state.drafts[sessionName];
      // A draft bound to another recording is that recording's: a start that
      // bypasses startRecording (the calendar toast) does not clear it, and
      // typing into it would rename the earlier recording's note. The new
      // recording gets its own draft instead, and the earlier one's title is
      // kept for its processing-complete.
      const ownedByAnother =
        !!existing?.recordingId &&
        !!defaults.recordingId &&
        existing.recordingId !== defaults.recordingId;
      if (ownedByAnother) parkLiveTitle(sessionName, existing);
      if (existing && !ownedByAnother) {
        // The id arrives a poll after the optimistic start; bind it once.
        if (existing.recordingId || !defaults.recordingId) return state;
        return {
          drafts: {
            ...state.drafts,
            [sessionName]: { ...existing, recordingId: defaults.recordingId },
          },
        };
      }
      return {
        drafts: {
          ...state.drafts,
          [sessionName]: {
            title: sessionName,
            notes: '',
            startedAtMs: defaults.startedAtMs,
            recordingId: defaults.recordingId ?? null,
          },
        },
      };
    }),
  setTitle: (sessionName, title) =>
    set((state) => {
      const existing = state.drafts[sessionName];
      if (!existing) return state;
      return {
        drafts: { ...state.drafts, [sessionName]: { ...existing, title } },
      };
    }),
  setNotes: (sessionName, notes) =>
    set((state) => {
      const existing = state.drafts[sessionName];
      if (!existing) return state;
      return {
        drafts: { ...state.drafts, [sessionName]: { ...existing, notes } },
      };
    }),
  setNotesSaveFailed: (sessionName, failed, recordingId) =>
    set((state) => {
      const existing = state.drafts[sessionName];
      if (!existing || Boolean(existing.notesSaveFailed) === failed) return state;
      // A save sent before the recording had its id still counts for it.
      if (recordingId && existing.recordingId !== recordingId) return state;
      return {
        drafts: { ...state.drafts, [sessionName]: { ...existing, notesSaveFailed: failed } },
      };
    }),
  clear: (sessionName) =>
    set((state) => {
      if (!state.drafts[sessionName]) return state;
      const { [sessionName]: _drop, ...rest } = state.drafts;
      return { drafts: rest };
    }),
  restore: (sessionName, draft) =>
    set((state) => ({
      drafts: { ...state.drafts, [sessionName]: draft },
    })),
}));

/** Non-hook accessor for the current draft (use inside event handlers). */
export function getLiveDraft(sessionName: string): DraftEntry | undefined {
  return useLiveDraftStore.getState().drafts[sessionName];
}

/** The draft notes to flush when `recordingId` stops: those of a draft bound
 *  to that recording, or of one whose id has not arrived yet. A draft bound to
 *  another recording with the same name (one started from the calendar toast
 *  whose editor never opened) is not this recording's. */
export function draftNotesFor(sessionName: string, recordingId: string | null): string | undefined {
  const draft = getLiveDraft(sessionName);
  if (!draft) return undefined;
  if (draft.recordingId && recordingId && draft.recordingId !== recordingId) return undefined;
  return draft.notes;
}

/** Whether `draft` belongs to the recording a processing-complete reports.
 *  Both ids must be present and equal: a reprocess or import completion
 *  carries none, and a draft whose id has not arrived yet must not be taken
 *  or cleared by it. */
export function draftBelongsTo(
  draft: DraftEntry | undefined,
  recordingId: string | null | undefined,
): draft is DraftEntry {
  return Boolean(draft?.recordingId) && draft?.recordingId === recordingId;
}

/** Bind the draft under `sessionName` to the recording whose start just
 *  succeeded. Normally the editor binds it when the id arrives, but the user
 *  may have left the editor by then, and an unbound draft is never applied or
 *  cleared by a completion. A draft that is already bound is left alone. */
export function bindDraft(sessionName: string, recordingId: string): void {
  useLiveDraftStore.setState((state) => {
    const existing = state.drafts[sessionName];
    if (!existing || existing.recordingId) return state;
    return {
      drafts: { ...state.drafts, [sessionName]: { ...existing, recordingId } },
    };
  });
}

// Notes the user renamed by hand, with the time of the rename. A live title
// applied at processing-complete must not overwrite such a rename (an instant
// stop opens the note while the batch pass still runs). An entry is forgotten
// when a completion for that file asks for it.
// Keyed by file name: the note page holds the resolved path (get-meeting
// realpaths it) while a completion carries the path the backend saved under,
// and the two differ when the storage path crosses a symlink.
// Each mark is its own object, so a failed rename can tell whether a later
// rename of the same note has replaced it, and links the mark it replaced, so
// the failure can put back the last rename that did not fail.
interface RenameMark {
  at: number;
  previous?: RenameMark;
  failed?: boolean;
}
const manualRenames = new Map<string, RenameMark>();
const renameKey = (summaryFile: string) => summaryFile.split(/[\\/]/).pop() ?? summaryFile;

export function noteManualRename(summaryFile: string): void {
  manualRenames.set(renameKey(summaryFile), { at: Date.now() });
}

/** Run a rename by hand. It is marked before the request goes out, because a
 *  completion can land while the request runs, and undone if the request
 *  fails, so a rename that did not happen does not block the live title. An
 *  earlier rename's mark comes back; a later rename's mark is left alone. */
export async function renameByHand<T>(summaryFile: string, run: () => Promise<T>): Promise<T> {
  const key = renameKey(summaryFile);
  const mark: RenameMark = { at: Date.now(), previous: manualRenames.get(key) };
  manualRenames.set(key, mark);
  try {
    const result = await run();
    // A rename that went through is where a later failure stops walking back,
    // so the marks before it are never needed again.
    mark.previous = undefined;
    return result;
  } catch (err) {
    mark.failed = true;
    if (manualRenames.get(key) === mark) {
      let back = mark.previous;
      while (back?.failed) back = back.previous;
      if (back) manualRenames.set(key, back);
      else manualRenames.delete(key);
    }
    throw err;
  }
}

/** How many marks a note's rename chain holds. Only for tests. */
export function renameMarkDepthForTest(summaryFile: string): number {
  let depth = 0;
  for (let m = manualRenames.get(renameKey(summaryFile)); m; m = m.previous) depth += 1;
  return depth;
}

/** Whether `summaryFile` was renamed by hand at or after `sinceMs` (the start
 *  of the recording whose title is about to be applied). An older rename, for
 *  a note the recording continued, does not count. Forgets it once asked. */
export function takeManualRename(summaryFile: string, sinceMs: number): boolean {
  const key = renameKey(summaryFile);
  const renamedAt = manualRenames.get(key);
  manualRenames.delete(key);
  return renamedAt !== undefined && renamedAt.at >= sinceMs;
}
