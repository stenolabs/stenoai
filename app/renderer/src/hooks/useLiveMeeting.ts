import * as React from 'react';
import { useRecording } from '@/hooks/useRecording';
import { useSaveMeetingNotes } from '@/hooks/useMeetings';
import { useLiveDraftStore } from '@/hooks/liveDraftStore';

// The newest notes handed to a save and a counter of the saves sent, shared
// by every mount of the hook: the recording page can be left and opened again
// while a save is in flight.
// It outlives the page, so the result is taken from mutateAsync: callbacks
// passed to mutate() are dropped once the page that sent the save unmounts.
// recordingId tells apart back-to-back recordings that share the name 'Note'.
type NotesSave = { name: string; notes: string; recordingId: string | null; run: number };
const notesSaves: { seq: Map<string, number>; latest: NotesSave | null; latestOf: Map<string, NotesSave> } = {
  seq: new Map(),
  latest: null,
  latestOf: new Map(),
};
// Keyed by the recording a save was typed in, not by its id: saves before
// and after the id arrived are one recording and share one counter.
const saveKey = (save: NotesSave) => `${save.run}\u0000${save.name}`;

// The recording running now, also across mounts of the hook. `run` counts the
// recordings: a save typed before the recording had its id is told apart from
// the next recording under the same name by it.
type Running = { active: boolean; sessionName: string | null; recordingId: string | null; run: number };
let running: Running = { active: false, sessionName: null, recordingId: null, run: 0 };
function followRecording(next: Omit<Running, 'run'>) {
  const prev = running;
  const another =
    next.active &&
    (!prev.active ||
      prev.sessionName !== next.sessionName ||
      (prev.recordingId !== null && next.recordingId !== null && prev.recordingId !== next.recordingId));
  if (prev.active && (!next.active || another)) forgetRun(prev.run);
  if (
    another ||
    prev.active !== next.active ||
    prev.sessionName !== next.sessionName ||
    prev.recordingId !== next.recordingId
  ) {
    running = { ...next, run: another ? prev.run + 1 : prev.run };
  }
}
// Stopped: its notes went with the stop, so their text is not kept here. The
// counter stays, so a save still in flight still says how it went.
function forgetRun(run: number) {
  for (const [key, save] of notesSaves.latestOf) {
    if (save.run === run) notesSaves.latestOf.delete(key);
  }
  if (notesSaves.latest?.run === run) notesSaves.latest = null;
}

export function useLiveMeeting() {
  const recording = useRecording();
  const saveNotes = useSaveMeetingNotes();

  const sessionName = recording.sessionName;
  const recordingId = recording.recordingId ?? null;
  const status = recording.status;
  const active = status === 'recording' || status === 'paused';

  const draft = useLiveDraftStore((s) =>
    sessionName ? s.drafts[sessionName] : undefined,
  );
  const ensure = useLiveDraftStore((s) => s.ensure);
  const setTitleStore = useLiveDraftStore((s) => s.setTitle);
  const setNotesStore = useLiveDraftStore((s) => s.setNotes);

  // Initialize the draft entry the first time we see a sessionName.
  React.useEffect(() => {
    if (!sessionName) return;
    const startedAtMs = Date.now() - recording.elapsed * 1000;
    ensure(sessionName, { startedAtMs, recordingId: recording.recordingId });
  }, [sessionName, recording.elapsed, recording.recordingId, ensure]);

  // Debounced notes save. Re-arm on every notes change; flush after 500 ms.
  // A failed save is shown until a save of the newest text lands; the text
  // itself stays in the draft store meanwhile, and the next edit or
  // retryNotesSave() writes it again.
  const debounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // The notes file is named after the session only, so a save of a
  // recording that has stopped would write into the draft of the next one
  // under the same name; the stop already handed its notes over from the
  // draft store.
  // After commit, so a render React throws away cannot end a recording here;
  // a layout effect still runs before any timer or input of this render.
  React.useLayoutEffect(() => {
    followRecording({ active, sessionName: sessionName ?? null, recordingId });
  }, [active, sessionName, recordingId]);
  const setNotesSaveFailed = useLiveDraftStore((s) => s.setNotesSaveFailed);
  const { mutateAsync } = saveNotes;
  const saveLatest = React.useCallback(() => {
    const latest = notesSaves.latest;
    if (!latest) return;
    if (
      !running.active ||
      running.run !== latest.run ||
      running.sessionName !== latest.name ||
      (latest.recordingId !== null && running.recordingId !== latest.recordingId)
    ) {
      notesSaves.latestOf.delete(saveKey(latest));
      if (notesSaves.latest === latest) notesSaves.latest = null;
      return;
    }
    // Counted per recording: a save of the next recording does not hide a
    // failure of this one.
    const key = saveKey(latest);
    const seq = (notesSaves.seq.get(key) ?? 0) + 1;
    notesSaves.seq.set(key, seq);
    // Only the newest save says how things stand, and a success only while
    // no newer text waits for its debounce.
    // A save without an id cannot name its draft, so once the next recording
    // runs its outcome would land there; it is left unsaid.
    const stillOurs = () => latest.recordingId !== null || running.run === latest.run;
    mutateAsync({ name: latest.name, notes: latest.notes }).then(
      () => {
        if (!stillOurs()) return;
        // No text kept for it any more: its recording stopped, nothing newer comes.
        if (seq === notesSaves.seq.get(key) && (notesSaves.latestOf.get(key) ?? latest) === latest) {
          setNotesSaveFailed(latest.name, false, latest.recordingId);
          // Saved: the text is no longer needed here.
          notesSaves.latestOf.delete(key);
        }
      },
      () => {
        if (stillOurs() && seq === notesSaves.seq.get(key)) setNotesSaveFailed(latest.name, true, latest.recordingId);
      },
    );
  }, [mutateAsync, setNotesSaveFailed]);
  const setNotes = React.useCallback(
    (next: string) => {
      if (!sessionName) return;
      setNotesStore(sessionName, next);
      const save = { name: sessionName, notes: next, recordingId: recordingId ?? null, run: running.run };
      notesSaves.latest = save;
      notesSaves.latestOf.set(saveKey(save), save);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(saveLatest, 500);
    },
    [sessionName, recordingId, setNotesStore, saveLatest],
  );
  const draftNotes = draft?.notes;
  const retryNotesSave = React.useCallback(() => {
    if (!sessionName) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    // The text comes from the draft of the recording shown now, never from
    // what an earlier save kept: that may be of a recording that stopped
    // while the page was closed, under the same name.
    const save = { name: sessionName, notes: draftNotes ?? '', recordingId: recordingId ?? null, run: running.run };
    notesSaves.latest = save;
    notesSaves.latestOf.set(saveKey(save), save);
    saveLatest();
  }, [sessionName, recordingId, draftNotes, saveLatest]);

  React.useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const setTitle = React.useCallback(
    (next: string) => {
      if (!sessionName) return;
      setTitleStore(sessionName, next);
    },
    [sessionName, setTitleStore],
  );

  return {
    active,
    sessionName,
    status,
    elapsed: recording.elapsed,
    title: draft?.title ?? sessionName ?? '',
    notes: draft?.notes ?? '',
    startedAt: draft ? new Date(draft.startedAtMs) : null,
    setTitle,
    setNotes,
    notesSaveFailed: Boolean(draft?.notesSaveFailed),
    retryNotesSave,
  };
}
