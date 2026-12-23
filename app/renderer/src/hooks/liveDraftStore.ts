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
}

interface LiveDraftStore {
  drafts: Record<string, DraftEntry>;
  ensure: (
    sessionName: string,
    defaults: { startedAtMs: number; recordingId?: string | null },
  ) => void;
  setTitle: (sessionName: string, title: string) => void;
  setNotes: (sessionName: string, notes: string) => void;
  /** Drop the draft for a finished session so the next "New note" with the
   *  same sessionName (e.g. the default 'Note') starts clean. */
  clear: (sessionName: string) => void;
  /** Put a previously-snapshot draft back. Used to undo a speculative
   *  `clear()` when the action that motivated it (e.g. start-recording IPC)
   *  later fails. */
  restore: (sessionName: string, draft: DraftEntry) => void;
}

export const useLiveDraftStore = create<LiveDraftStore>((set) => ({
  drafts: {},
  ensure: (sessionName, defaults) =>
    set((state) => {
      const existing = state.drafts[sessionName];
      // A draft bound to another recording is that recording's: a start that
      // bypasses startRecording (the calendar toast) does not clear it, and
      // typing into it would rename the earlier recording's note. The new
      // recording gets its own draft instead.
      const ownedByAnother =
        !!existing?.recordingId &&
        !!defaults.recordingId &&
        existing.recordingId !== defaults.recordingId;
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

// Notes the user renamed by hand on the note page. A live title applied at
// processing-complete must not overwrite such a rename (an instant stop opens
// the note while the batch pass still runs). An entry is forgotten when a
// completion for that file asks for it.
const manualRenames = new Set<string>();

export function noteManualRename(summaryFile: string): void {
  manualRenames.add(summaryFile);
}

/** Whether `summaryFile` was renamed by hand; forgets it once asked. */
export function takeManualRename(summaryFile: string): boolean {
  return manualRenames.delete(summaryFile);
}
