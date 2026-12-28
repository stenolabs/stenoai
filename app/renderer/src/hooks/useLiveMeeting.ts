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
type NotesSave = { name: string; notes: string; recordingId: string | null };
const notesSaves: { seq: Map<string, number>; latest: NotesSave | null; latestOf: Map<string, NotesSave> } = {
  seq: new Map(),
  latest: null,
  latestOf: new Map(),
};
const saveKey = (save: NotesSave) => `${save.recordingId ?? ''}\u0000${save.name}`;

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
  // The recording running now. The notes file is named after the session
  // only, so a save of a recording that has stopped would write into the
  // draft of the next one under the same name; the stop already handed its
  // notes over from the draft store.
  const runningRef = React.useRef({ recordingId, sessionName, active });
  runningRef.current = { recordingId, sessionName, active };
  const setNotesSaveFailed = useLiveDraftStore((s) => s.setNotesSaveFailed);
  const { mutateAsync } = saveNotes;
  const saveLatest = React.useCallback(() => {
    const latest = notesSaves.latest;
    if (!latest) return;
    const running = runningRef.current;
    if (
      !running.active ||
      running.sessionName !== latest.name ||
      (latest.recordingId !== null && running.recordingId !== latest.recordingId)
    ) {
      notesSaves.latestOf.delete(saveKey(latest));
      notesSaves.seq.delete(saveKey(latest));
      return;
    }
    // Counted per recording: a save of the next recording does not hide a
    // failure of this one.
    const key = saveKey(latest);
    const seq = (notesSaves.seq.get(key) ?? 0) + 1;
    notesSaves.seq.set(key, seq);
    // Only the newest save says how things stand, and a success only while
    // no newer text waits for its debounce.
    mutateAsync({ name: latest.name, notes: latest.notes }).then(
      () => {
        if (seq === notesSaves.seq.get(key) && notesSaves.latestOf.get(key) === latest) {
          setNotesSaveFailed(latest.name, false, latest.recordingId);
          // Saved: the text is no longer needed here.
          notesSaves.latestOf.delete(key);
        }
      },
      () => {
        if (seq === notesSaves.seq.get(key)) setNotesSaveFailed(latest.name, true, latest.recordingId);
      },
    );
  }, [mutateAsync, setNotesSaveFailed]);
  const setNotes = React.useCallback(
    (next: string) => {
      if (!sessionName) return;
      setNotesStore(sessionName, next);
      const save = { name: sessionName, notes: next, recordingId: recordingId ?? null };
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
    // After the page was left and opened again, the draft holds the text.
    const latest = notesSaves.latest;
    if (latest?.name !== sessionName || latest.recordingId !== (recordingId ?? null)) {
      const save = { name: sessionName, notes: draftNotes ?? '', recordingId: recordingId ?? null };
      notesSaves.latest = save;
      notesSaves.latestOf.set(saveKey(save), save);
    }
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
