import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { Meeting } from '@/lib/ipc';
import { streamCache, pendingTitleRegens, summaryFailures } from '@/lib/meetingDetailState';

/**
 * The regenerate guard, driven through the REAL MeetingDetail wiring rather
 * than a standalone dialog component.
 *
 * Every path here rebuilds the note from the transcript, which throws away the
 * user's corrections. The guard is only worth having if it fires on all of them
 * (the header CTA, the retry banner, and the floating Generate-notes bar that
 * MeetingDetail publishes for a stale/pending note) and only if it stays quiet
 * on a note with nothing to lose. So the tests click the real controls and
 * assert against the real reprocess mutation, not against a prop.
 *
 * Radix Dialog/Popover/Select need these; jsdom implements none of them.
 */
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
// MeetingDetail remembers the last opened note. Node's global localStorage is
// unavailable without --localstorage-file, so give it an in-memory one.
if (!globalThis.localStorage) {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    },
  });
}

type JobEvent = { summaryFile: string; success: boolean; error_code?: string };

const h = vi.hoisted(() => {
  const noop = () => () => {};
  return {
    meeting: null as Meeting | null,
    reprocess: { mutate: vi.fn(), isPending: false },
    retranscribe: { mutate: vi.fn(), isPending: false },
    recordingAvailable: { data: false as boolean | undefined },
    recording: {
      status: 'idle' as 'idle' | 'recording' | 'paused', isLoading: false,
      reprocessingSummaryFiles: new Set<string>(), recordingSummaryFile: null as string | null,
    },
    userNotesSave: vi.fn(),
    deleteMeeting: vi.fn(),
    userNotesMutate: vi.fn(),
    publish: vi.fn(),
    clear: vi.fn(),
    navigate: vi.fn(),
    noop,
    summaryComplete: null as ((event: JobEvent) => void) | null,
    processingComplete: null as ((event: JobEvent) => void) | null,
  };
});

vi.mock('@/components/MeetingsShell', () => ({
  MeetingsShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/hooks/useMeetings', () => ({
  meetingsKeys: {
    all: ['meetings'] as const,
    detail: (f: string) => ['meetings', 'detail', f] as const,
  },
  useMeeting: () => ({
    data: h.meeting,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
  }),
  useReprocessMeeting: () => h.reprocess,
  useRetranscribeMeeting: () => h.retranscribe,
  useRecordingAvailable: () => h.recordingAvailable,
  useKeptRecordings: () => ({ data: h.recordingAvailable.data ? 'all' : 'none' }),
  useDeleteMeeting: () => ({ mutate: vi.fn(), mutateAsync: h.deleteMeeting, isPending: false }),
  useGenerateReport: () => ({ mutate: vi.fn(), isPending: false }),
  useSetActiveReport: () => ({ mutate: vi.fn() }),
  useDeleteReport: () => ({ mutate: vi.fn() }),
  useAutosaveNote: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useUpdateReportBody: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  // The wrapper is deliberately fresh on every render, like useMutation.
  // Depending on the whole object would turn an effect cleanup into a save.
  useUpdateUserNotes: () => ({ mutate: h.userNotesMutate, mutateAsync: h.userNotesSave }),
}));

vi.mock('@/hooks/useTemplates', () => ({ useTemplates: () => ({ templates: [] }) }));

vi.mock('@/hooks/useOrg', () => ({
  useOrgSession: () => ({ data: { signedIn: false } }),
  useShareToOrg: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useOrgBackupState: () => ({ data: undefined }),
  useUnshareFromOrgBySummary: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/useFolders', () => ({
  useFolders: () => ({ data: [] }),
  useAddMeetingToFolder: () => ({ mutateAsync: vi.fn() }),
  useRemoveMeetingFromFolder: () => ({ mutateAsync: vi.fn() }),
  useCreateFolder: () => ({ mutateAsync: vi.fn() }),
}));

vi.mock('@/lib/askBarContext', () => ({ useActiveMeeting: () => {} }));

vi.mock('@/lib/router', () => ({
  navigate: (...a: unknown[]) => h.navigate(...a),
  setNavigationGuard: () => () => {},
}));

vi.mock('@/hooks/useRecording', () => ({
  useRecording: () => h.recording,
}));

vi.mock('@/hooks/reprocessBridgeStore', () => ({
  useReprocessBridge: (select: (s: unknown) => unknown) =>
    select({ publish: h.publish, clear: h.clear }),
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    app: { platform: 'darwin' },
    on: {
      summaryChunk: h.noop,
      summaryComplete: (cb: NonNullable<typeof h.summaryComplete>) => {
        h.summaryComplete = cb;
        return () => {};
      },
      summaryDiscarded: h.noop,
      processingComplete: (cb: NonNullable<typeof h.processingComplete>) => {
        h.processingComplete = cb;
        return () => {};
      },
      noteUpdated: h.noop,
      processingProgress: h.noop,
    },
    meetings: {
      revealFolder: vi.fn(),
      exportTranscript: vi.fn(),
      exportNotePdf: vi.fn(),
      regenTitle: vi.fn(),
    },
  }),
}));

// Imported after the mocks so the module graph picks them up.
const { MeetingDetail } = await import('./MeetingDetail');

const SUMMARY_FILE = '/tmp/output/quarterly_summary.md';

function makeMeeting(overrides: Partial<Meeting> = {}): Meeting {
  return {
    session_info: {
      name: 'Quarterly Review',
      summary_file: SUMMARY_FILE,
      date: '2026-07-28T10:00:00',
      duration_seconds: 600,
    },
    summary: 'The team agreed to ship on Friday.',
    key_points: ['Ship Friday'],
    action_items: ['Alice pings the vendor'],
    discussion_areas: [{ title: 'Billing', analysis: 'Blocked on the vendor.' }],
    participants: ['Alice'],
    transcript: 'Alice: we ship Friday.',
    ...overrides,
  } as Meeting;
}

function renderDetail(meeting: Meeting, summaryFile = SUMMARY_FILE) {
  h.meeting = meeting;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MeetingDetail summaryFile={summaryFile} />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={qc}>
        <TooltipProvider>{children}</TooltipProvider>
      </QueryClientProvider>
    ),
  });
}

const headerRegenerate = () => screen.getByRole('button', { name: 'Generate notes' });

/** The confirm dialog if it is on screen, else null. */
function dialog() {
  return document.querySelector('[data-confirm-dialog]');
}

/** ConfirmDialog's handler is async (it awaits onConfirm before clearing its
 *  busy flag), so the click has to be flushed inside act. */
async function clickConfirm(name: RegExp) {
  const button = within(dialog() as HTMLElement).getByRole('button', { name });
  await act(async () => {
    fireEvent.click(button);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Module-level state that outlives a render: a previous test's "analyzing"
  // entry would trip startReprocess's re-entrancy guard in the next one and
  // make a broken guard look like a working one.
  streamCache.clear();
  summaryFailures.clear();
  pendingTitleRegens.clear();
  h.reprocess = { mutate: vi.fn(), isPending: false };
  h.retranscribe = { mutate: vi.fn(), isPending: false };
  h.recordingAvailable = { data: false };
  h.recording = {
    status: 'idle', isLoading: false,
    reprocessingSummaryFiles: new Set(), recordingSummaryFile: null,
  };
  h.userNotesSave.mockReset().mockImplementation(async ({ userNotes }) => userNotes);
});

afterEach(() => vi.useRealTimers());

describe('My notes autosave', () => {
  test('shows a failed write, retains the draft and retries the same unconfirmed value', async () => {
    vi.useFakeTimers();
    h.userNotesSave.mockRejectedValueOnce(new Error('Synthetic disk failure'));
    renderDetail(makeMeeting({ user_notes: '' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    const input = screen.getByTestId('my-notes-input');
    fireEvent.change(input, { target: { value: 'Keep this draft.' } });
    await act(async () => { fireEvent.blur(input); });
    expect(screen.getByRole('alert').textContent).toContain('could not be saved');
    expect((input as HTMLTextAreaElement).value).toBe('Keep this draft.');
    // Failure/status rerenders must not retry by themselves.
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(h.userNotesSave).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(h.userNotesSave).toHaveBeenCalledTimes(2);
    expect(h.userNotesSave).toHaveBeenLastCalledWith({ summaryFile: SUMMARY_FILE, userNotes: 'Keep this draft.', baseNotes: '' });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(input);
    expect(h.userNotesSave).toHaveBeenCalledTimes(2);
  });

  test('persists the latest draft after unmount, even when it returns to the confirmed value', async () => {
    let release!: () => void;
    h.userNotesSave.mockImplementationOnce(() => new Promise<string>((resolve) => { release = () => resolve('First edit'); }));
    const view = renderDetail(makeMeeting({ user_notes: 'Original' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    const input = screen.getByTestId('my-notes-input');
    fireEvent.change(input, { target: { value: 'First edit' } });
    fireEvent.blur(input);
    expect(h.userNotesSave).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: 'Original' } });
    fireEvent.blur(input);
    expect(h.userNotesSave).toHaveBeenCalledTimes(1);
    view.unmount();
    await act(async () => release());
    expect(h.userNotesSave.mock.calls).toEqual([
      [{ summaryFile: SUMMARY_FILE, userNotes: 'First edit', baseNotes: 'Original' }],
      [{ summaryFile: SUMMARY_FILE, userNotes: 'Original', baseNotes: 'First edit' }],
    ]);
    expect(h.userNotesSave).toHaveBeenCalledTimes(2);
  });

  test('debounces typing despite fresh mutation wrappers, then flushes once on unmount', async () => {
    vi.useFakeTimers();
    const view = renderDetail(makeMeeting({ user_notes: '' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    fireEvent.change(screen.getByTestId('my-notes-input'), { target: { value: 'A new note.' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(799); });
    expect(h.userNotesMutate).not.toHaveBeenCalled();
    expect(h.userNotesSave).not.toHaveBeenCalled();
    await act(async () => view.unmount());
    expect(h.userNotesSave).toHaveBeenCalledTimes(1);
    expect(h.userNotesSave).toHaveBeenCalledWith({ summaryFile: SUMMARY_FILE, userNotes: 'A new note.', baseNotes: '' });
  });

  test('shows notes a continued recording added, but not while someone types', async () => {
    h.userNotesSave.mockResolvedValueOnce('Edited\n\nAdded');
    renderDetail(makeMeeting({ user_notes: 'Original' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    const input = screen.getByTestId('my-notes-input') as HTMLTextAreaElement;
    act(() => input.focus());
    vi.useFakeTimers();
    fireEvent.change(input, { target: { value: 'Edited' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(input.value).toBe('Edited');
    await act(async () => { input.blur(); await vi.advanceTimersByTimeAsync(10); });
    expect(input.value).toBe('Edited\n\nAdded');
    fireEvent.change(input, { target: { value: 'Edited' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(h.userNotesSave).toHaveBeenLastCalledWith({
      summaryFile: SUMMARY_FILE, userNotes: 'Edited', baseNotes: 'Edited\n\nAdded',
    });
  });

  test('keeps a text that could not be saved across a tab change, and writes it then', async () => {
    h.userNotesSave.mockRejectedValue(new Error('Synthetic disk failure'));
    renderDetail(makeMeeting({ user_notes: 'Original' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    fireEvent.change(screen.getByTestId('my-notes-input'), { target: { value: 'Typed' } });
    await act(async () => { fireEvent.click(screen.getByTestId('tab-summary')); });
    expect(screen.queryByTestId('my-notes-input')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('tab-notes')); });
    expect((screen.getByTestId('my-notes-input') as HTMLTextAreaElement).value).toBe('Typed');
    expect(screen.getByRole('alert').textContent).toContain('could not be saved');
    h.userNotesSave.mockReset().mockImplementation(async ({ userNotes }) => userNotes);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(h.userNotesSave).toHaveBeenCalledWith({ summaryFile: SUMMARY_FILE, userNotes: 'Typed', baseNotes: 'Original' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a save still under way when the editor returns is not sent twice', async () => {
    let release!: () => void;
    h.userNotesSave.mockImplementationOnce(() => new Promise<string>((resolve) => { release = () => resolve('Typed'); }));
    renderDetail(makeMeeting({ user_notes: 'Original' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    fireEvent.change(screen.getByTestId('my-notes-input'), { target: { value: 'Typed' } });
    fireEvent.click(screen.getByTestId('tab-summary'));
    fireEvent.click(screen.getByTestId('tab-notes'));
    const input = screen.getByTestId('my-notes-input') as HTMLTextAreaElement;
    expect(input.value).toBe('Typed');
    fireEvent.change(input, { target: { value: 'Typed more' } });
    fireEvent.blur(input);
    expect(h.userNotesSave).toHaveBeenCalledTimes(1);
    await act(async () => release());
    expect(h.userNotesSave.mock.calls.slice(1)).toEqual([
      [{ summaryFile: SUMMARY_FILE, userNotes: 'Typed more', baseNotes: 'Typed' }],
    ]);
    expect(input.value).toBe('Typed more');
  });

  test('an earlier editor never writes over what was typed later', async () => {
    const releases: (() => void)[] = [];
    h.userNotesSave.mockImplementation(({ userNotes }) =>
      new Promise<string>((resolve) => { releases.push(() => resolve(userNotes)); }));
    renderDetail(makeMeeting({ user_notes: '' }));
    const type = (value: string) => {
      fireEvent.click(screen.getByTestId('tab-notes'));
      fireEvent.change(screen.getByTestId('my-notes-input'), { target: { value } });
    };
    type('X');
    fireEvent.blur(screen.getByTestId('my-notes-input'));
    type('XY');
    fireEvent.click(screen.getByTestId('tab-summary'));
    type('XYZ');
    fireEvent.click(screen.getByTestId('tab-summary'));
    fireEvent.click(screen.getByTestId('tab-notes'));
    for (let i = 0; i < releases.length; i += 1) await act(async () => releases[i]());
    expect(h.userNotesSave.mock.calls.map(([args]) => args.userNotes)).toEqual(['X', 'XYZ']);
    expect((screen.getByTestId('my-notes-input') as HTMLTextAreaElement).value).toBe('XYZ');
    h.userNotesSave.mockReset().mockImplementation(async ({ userNotes }) => userNotes);
  });

  test('deleting the note drops a text that could not be saved', async () => {
    h.userNotesSave.mockRejectedValue(new Error('Synthetic disk failure'));
    const view = renderDetail(makeMeeting({ user_notes: 'Original' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    fireEvent.change(screen.getByTestId('my-notes-input'), { target: { value: 'Typed' } });
    await act(async () => { fireEvent.blur(screen.getByTestId('my-notes-input')); });
    fireEvent.click(screen.getByRole('button', { name: /more options/i }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete note' })); });
    await act(async () => view.unmount());
    // Once on blur, once before the delete, never after it.
    expect(h.userNotesSave).toHaveBeenCalledTimes(2);
    expect(h.userNotesSave.mock.invocationCallOrder[1]).toBeLessThan(h.deleteMeeting.mock.invocationCallOrder[0]);
    h.userNotesSave.mockReset().mockImplementation(async ({ userNotes }) => userNotes);
    // Another recording may get the same file name later.
    renderDetail(makeMeeting({ user_notes: '' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    expect((screen.getByTestId('my-notes-input') as HTMLTextAreaElement).value).toBe('');
  });

  test('a refused delete keeps a text that could not be saved', async () => {
    h.userNotesSave.mockRejectedValue(new Error('Synthetic disk failure'));
    h.deleteMeeting.mockRejectedValueOnce(new Error('note is busy'));
    renderDetail(makeMeeting({ user_notes: 'Original' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    fireEvent.change(screen.getByTestId('my-notes-input'), { target: { value: 'Typed' } });
    await act(async () => { fireEvent.blur(screen.getByTestId('my-notes-input')); });
    fireEvent.click(screen.getByRole('button', { name: /more options/i }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete note' })); });
    h.userNotesSave.mockReset().mockImplementation(async ({ userNotes }) => userNotes);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(h.userNotesSave).toHaveBeenCalledWith({ summaryFile: SUMMARY_FILE, userNotes: 'Typed', baseNotes: 'Original' });
  });

  test('the autosave timer does not repeat a write that just failed', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    h.userNotesSave
      .mockImplementationOnce(() => new Promise<string>((resolve) => { release = () => resolve('X'); }))
      .mockRejectedValue(new Error('Synthetic disk failure'));
    renderDetail(makeMeeting({ user_notes: '' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    const input = screen.getByTestId('my-notes-input');
    fireEvent.change(input, { target: { value: 'X' } });
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: 'XY' } });
    await act(async () => release());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(h.userNotesSave).toHaveBeenCalledTimes(2);
    h.userNotesSave.mockReset().mockImplementation(async ({ userNotes }) => userNotes);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  });

  test('typing that leads back to the text being written does not repeat its failure', async () => {
    vi.useFakeTimers();
    let fail!: () => void;
    h.userNotesSave.mockImplementationOnce(() =>
      new Promise<string>((_, reject) => { fail = () => reject(new Error('EIO')); }));
    renderDetail(makeMeeting({ user_notes: '' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    const input = screen.getByTestId('my-notes-input');
    fireEvent.change(input, { target: { value: 'X' } });
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: 'XY' } });
    fireEvent.change(input, { target: { value: 'X' } });
    await act(async () => fail());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(h.userNotesSave).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  });

  test('a rebuild waits for a job started elsewhere', async () => {
    h.recording = { ...h.recording, reprocessingSummaryFiles: new Set([SUMMARY_FILE]) };
    renderDetail(makeMeeting());
    fireEvent.click(headerRegenerate());
    await act(async () => {});
    expect(h.reprocess.mutate).not.toHaveBeenCalled();
  });

  test('shows the added notes after a save failed and the edit was taken back', async () => {
    let fail!: () => void;
    h.userNotesSave.mockImplementationOnce(() => new Promise<string>((_, reject) => { fail = () => reject(new Error('EIO')); }));
    const view = renderDetail(makeMeeting({ user_notes: 'Original' }));
    fireEvent.click(screen.getByTestId('tab-notes'));
    const input = screen.getByTestId('my-notes-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'Edited' } });
    fireEvent.blur(input);
    expect(h.userNotesSave).toHaveBeenCalledTimes(1);
    // The continued recording adds its notes while the save runs.
    h.meeting = makeMeeting({ user_notes: 'Original\n\nAdded' });
    view.rerender(<MeetingDetail summaryFile={SUMMARY_FILE} />);
    fireEvent.change(input, { target: { value: 'Original' } });
    fireEvent.blur(input);
    await act(async () => fail());
    expect(input.value).toBe('Original\n\nAdded');
    expect(h.userNotesSave).toHaveBeenCalledTimes(1);
  });

  test.each([SUMMARY_FILE, '/tmp/output/quarterly_summary.json'])('saves H2 headings in %s', async (file) => {
    renderDetail(makeMeeting({ user_notes: '' }), file);
    fireEvent.click(screen.getByTestId('tab-notes'));
    const input = screen.getByTestId('my-notes-input');
    fireEvent.change(input, { target: { value: '## My heading' } });
    await act(async () => { fireEvent.blur(input); });
    expect(h.userNotesSave).toHaveBeenCalledWith({ summaryFile: file, userNotes: '## My heading', baseNotes: '' });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

test('an active recording on this note disables generated-note editing', () => {
  h.recording = { ...h.recording, status: 'recording', recordingSummaryFile: SUMMARY_FILE };
  renderDetail(makeMeeting());
  // Read-only with a hint: no inline fields while the recording appends.
  expect(screen.queryByRole('textbox', { name: 'Summary' })).toBeNull();
  expect(screen.getByTestId('note-readonly-hint')).toBeTruthy();
});

test('an idle markdown note is editable in place', () => {
  renderDetail(makeMeeting());
  expect(screen.getByRole('textbox', { name: 'Summary' })).toBeTruthy();
  expect(screen.queryByTestId('note-readonly-hint')).toBeNull();
});

test('a note with no transcript (a recording never processed) offers Re-transcribe, not Generate notes', () => {
  // The note the next launch gives a recording the app quit before processing
  // (pending-recordings.js): reprocess needs a transcript and would only fail.
  h.recordingAvailable = { data: true };
  renderDetail(makeMeeting({
    session_info: {
      name: 'Weekly sync', summary_file: SUMMARY_FILE, date: '2026-07-28T10:00:00', notes_generated: false,
    },
    summary: '', key_points: [], action_items: [], discussion_areas: [], participants: [], transcript: '',
  } as Partial<Meeting>));
  expect(screen.queryByRole('button', { name: 'Generate notes' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /more options/i }));
  expect(screen.getByTestId('retranscribe-action')).toBeTruthy();
});

test('a note opened after its summary failed names the cause until a new attempt', () => {
  summaryFailures.set(SUMMARY_FILE, 'generation_not_configured');
  const pending = makeMeeting({
    session_info: {
      name: 'Weekly sync', summary_file: SUMMARY_FILE, date: '2026-07-28T10:00:00', notes_generated: false,
    },
    summary: '', key_points: [], action_items: [], discussion_areas: [], participants: [],
  } as Partial<Meeting>);
  const first = renderDetail(pending);
  const banner = screen.getByTestId('reprocess-retry');
  expect(banner.textContent).toContain('The AI service is not configured.');
  // Its text points to a button below, which is not there now.
  expect(screen.queryByTestId('no-notes-yet')).toBeNull();
  first.unmount();

  const second = renderDetail(pending);
  fireEvent.click(within(screen.getByTestId('reprocess-retry')).getByRole('button', { name: 'Generate notes' }));
  expect(h.reprocess.mutate).toHaveBeenCalledTimes(1);
  second.unmount();
  streamCache.clear();

  renderDetail(pending);
  expect(screen.queryByTestId('reprocess-retry')).toBeNull();
  expect(screen.getByTestId('no-notes-yet')).toBeTruthy();
});

test.each([
  ['the route', '/link/output/quarterly_summary.md'],
  ['the resolved path', SUMMARY_FILE],
])('the cause is found by %s when the two differ', (_label, key) => {
  summaryFailures.set(key, 'generation_connection_failed');
  const route = '/link/output/quarterly_summary.md';
  const pending = makeMeeting();
  pending.session_info.notes_generated = false;
  const view = renderDetail(pending, route);
  expect(screen.getByTestId('reprocess-retry').textContent).toContain('Could not reach the AI service.');
  view.unmount();

  // Hidden while a new attempt runs, and never on a note that has its notes.
  h.recording.reprocessingSummaryFiles = new Set([key]);
  const running = renderDetail(pending, route);
  expect(screen.queryByTestId('reprocess-retry')).toBeNull();
  running.unmount();
  h.recording.reprocessingSummaryFiles = new Set();
  const finished = renderDetail(makeMeeting(), route);
  expect(screen.queryByTestId('reprocess-retry')).toBeNull();
  finished.unmount();

  // An attempt started elsewhere reports under either path. A failure before any
  // text only sends the closing event; a success clears the cause for good.
  vi.useFakeTimers();
  try {
    const open = renderDetail(pending, route);
    act(() => h.processingComplete?.({ summaryFile: key, success: false, error_code: 'generation_not_configured' }));
    expect(screen.getByTestId('reprocess-retry').textContent).toContain('The AI service is not configured.');
    // A saved transcript whose summary failed is a success that carries the cause.
    act(() => {
      h.summaryComplete?.({ summaryFile: key, success: false, error_code: 'generation_connection_failed' });
      h.processingComplete?.({ summaryFile: key, success: true, error_code: 'generation_connection_failed' });
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByTestId('reprocess-retry').textContent).toContain('Could not reach the AI service.');
    act(() => {
      h.summaryComplete?.({ summaryFile: key, success: true });
      h.processingComplete?.({ summaryFile: key, success: true });
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByTestId('reprocess-retry')).toBeNull();
    open.unmount();
  } finally {
    vi.useRealTimers();
  }

  // A new attempt forgets it under both paths.
  renderDetail(pending, route);
  fireEvent.click(within(screen.getByTestId('reprocess-retry')).getByRole('button', { name: 'Generate notes' }));
  expect(summaryFailures.size).toBe(0);
});

describe('the regenerate guard', () => {
  test('asks before regenerating a note that has edits, naming the sections', () => {
    renderDetail(makeMeeting({ edited_fields: ['summary', 'action_items'] }));
    fireEvent.click(headerRegenerate());

    expect(h.reprocess.mutate).not.toHaveBeenCalled();
    const box = dialog();
    expect(box).toBeTruthy();
    // Human section names, not the raw field keys the sidecar stores.
    expect(within(box as HTMLElement).getByText(/Summary/)).toBeTruthy();
    expect(within(box as HTMLElement).getByText(/Action items/)).toBeTruthy();
    expect(box!.textContent).not.toContain('action_items');
    // The edited version's fate is stated once, not "replaced" and "kept" in
    // the same breath, and it names the on-screen control (the menu next to
    // the Summary switcher) rather than the data-testid.
    expect(box!.textContent).toContain(
      'Your edited version stays available as "Standard" with a timestamp, in the menu next to Summary.'
    );
    expect(box!.textContent).not.toContain('note view menu');
  });

  test('confirming goes ahead with the rebuild', async () => {
    renderDetail(makeMeeting({ edited_fields: ['summary'] }));
    fireEvent.click(headerRegenerate());
    await clickConfirm(/regenerate notes/i);
    expect(h.reprocess.mutate).toHaveBeenCalledTimes(1);
    expect(h.reprocess.mutate.mock.calls[0][0]).toMatchObject({ summaryFile: SUMMARY_FILE });
  });

  test('cancelling does nothing at all', async () => {
    renderDetail(makeMeeting({ edited_fields: ['summary'] }));
    fireEvent.click(headerRegenerate());
    await clickConfirm(/keep my edits/i);
    expect(h.reprocess.mutate).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
  });

  // The three shapes that all mean "nothing to lose". A prompt on any of them
  // teaches the user to click through the one that matters.
  test.each([
    ['an empty list', [] as string[]],
    ['a missing field', undefined],
    ['a null field', null as unknown as string[]],
  ])('regenerates immediately with %s', (_label, editedFields) => {
    renderDetail(makeMeeting({ edited_fields: editedFields }));
    fireEvent.click(headerRegenerate());
    expect(dialog()).toBeNull();
    expect(h.reprocess.mutate).toHaveBeenCalledTimes(1);
  });

  test('the retry banner CTA is guarded too', async () => {
    renderDetail(makeMeeting({ edited_fields: ['key_points'] }));
    // Drive the banner the way the user does: a failed regenerate renders it.
    fireEvent.click(headerRegenerate());
    await clickConfirm(/regenerate notes/i);
    const onError = h.reprocess.mutate.mock.calls[0][1].onError as () => void;
    act(() => onError());
    h.reprocess.mutate.mockClear();

    const banner = screen.getByTestId('reprocess-retry');
    fireEvent.click(within(banner).getByRole('button', { name: /generate notes/i }));
    expect(h.reprocess.mutate).not.toHaveBeenCalled();
    expect(within(dialog() as HTMLElement).getByText(/Key points/)).toBeTruthy();
  });

  // The floating GenerateNotesBar doesn't live in this tree: MeetingDetail
  // publishes a `start` callback to the bridge and the bar calls it. If the
  // guard sat on the click handlers instead of on the shared entry point, this
  // path would regenerate with no prompt at all.
  test('the published Generate-notes trigger is guarded too', () => {
    renderDetail(
      makeMeeting({
        edited_fields: ['summary'],
        session_info: {
          ...makeMeeting().session_info,
          notes_stale: true,
        },
      })
    );
    const published = h.publish.mock.calls.at(-1)?.[0] as { start: () => void };
    expect(published).toBeTruthy();
    act(() => published.start());
    expect(h.reprocess.mutate).not.toHaveBeenCalled();
    expect(within(dialog() as HTMLElement).getByText(/Summary/)).toBeTruthy();
  });

  // Re-transcribe re-runs ASR and then rewrites the note, so it discards edits
  // exactly like a reprocess. It already had a confirm; the guard has to make
  // that confirm say what it is about to throw away rather than add a second
  // dialog on top of it.
  test('the re-transcribe confirm names the edited sections', () => {
    h.recordingAvailable = { data: true };
    renderDetail(makeMeeting({ edited_fields: ['discussion_areas'] }));
    fireEvent.click(screen.getByRole('button', { name: /more options/i }));
    fireEvent.click(screen.getByTestId('retranscribe-action'));
    const box = dialog() as HTMLElement;
    // Human section names, not the raw field keys the sidecar stores.
    expect(within(box).getByText(/Key topics/)).toBeTruthy();
    expect(box.textContent).not.toContain('discussion_areas');
    expect(within(box).getByText(/This re-runs transcription/).textContent).toBe(
      'This re-runs transcription with your current transcription settings, replacing the transcript and regenerating the summary.' +
      ' You edited Key topics. Your edited version stays available as "Standard" with a timestamp, in the menu next to Summary.'
    );
    // The edited version's fate is stated once, not "replaced" and "kept" in
    // the same breath, and it names the on-screen control (the menu next to
    // the Summary switcher) rather than the data-testid.
    expect(box.textContent).toContain(
      'Your edited version stays available as "Standard" with a timestamp, in the menu next to Summary.'
    );
    expect(box.textContent).not.toContain('note view menu');
    expect(h.retranscribe.mutate).not.toHaveBeenCalled();
  });

  test('the re-transcribe confirm stays plain when nothing was edited', () => {
    h.recordingAvailable = { data: true };
    renderDetail(makeMeeting({ edited_fields: [] }));
    fireEvent.click(screen.getByRole('button', { name: /more options/i }));
    fireEvent.click(screen.getByTestId('retranscribe-action'));
    const box = dialog() as HTMLElement;
    expect(box.textContent).not.toMatch(/edited/i);
  });
});

describe('describeEditedSections', () => {
  test('maps the stored field keys to the names the note editor uses', async () => {
    const { describeEditedSections } = await import('./MeetingDetail');
    expect(
      describeEditedSections(['summary', 'key_points', 'action_items', 'discussion_areas'])
    ).toEqual(['Summary', 'Key topics', 'Key points', 'Action items']);
  });

  // Canonical order, not the order the sidecar happened to accumulate them in:
  // the dialog should read the same way whichever section was edited first.
  test('lists sections in the order the note shows them', async () => {
    const { describeEditedSections } = await import('./MeetingDetail');
    expect(describeEditedSections(['action_items', 'summary'])).toEqual([
      'Summary',
      'Action items',
    ]);
  });

  // A newer app version could record a field this one has no label for. Naming
  // it readably beats either printing a raw key or silently not warning.
  test('humanises a field key it does not know', async () => {
    const { describeEditedSections } = await import('./MeetingDetail');
    expect(describeEditedSections(['summary', 'decision_log'])).toEqual([
      'Summary',
      'Decision log',
    ]);
  });

  test('is empty for every "nothing was edited" shape', async () => {
    const { describeEditedSections } = await import('./MeetingDetail');
    expect(describeEditedSections([])).toEqual([]);
    expect(describeEditedSections(undefined)).toEqual([]);
    expect(describeEditedSections(null as unknown as string[])).toEqual([]);
    expect(describeEditedSections('summary' as unknown as string[])).toEqual([]);
  });
});

const untranscribedNote = () => makeMeeting({
  session_info: {
    name: 'Weekly sync', summary_file: SUMMARY_FILE, date: '2026-07-28T10:00:00', notes_generated: false,
  },
  summary: '', key_points: [], action_items: [], discussion_areas: [], participants: [], transcript: '',
} as Partial<Meeting>);

test('a failed re-transcription of a note without a transcript keeps Re-transcribe on the card', async () => {
  h.recordingAvailable = { data: true };
  renderDetail(untranscribedNote());
  fireEvent.click(screen.getByRole('button', { name: 'Re-transcribe recording' }));
  await clickConfirm(/^Re-transcribe$/);
  expect(h.retranscribe.mutate).toHaveBeenCalledTimes(1);
  const options = h.retranscribe.mutate.mock.calls[0][1] as { onError: (e: unknown) => void };
  await act(async () => options.onError(new Error('Synthetic failure')));
  const banner = screen.getByTestId('reprocess-retry');
  // Generate notes needs a transcript, so the banner offers none.
  expect(within(banner).queryByRole('button')).toBeNull();
  const card = screen.getByTestId('untranscribed-recording');
  expect(within(card).getByRole('button', { name: 'Re-transcribe recording' })).toBeTruthy();
});

test('a refused re-transcription does not offer the same attempt again', async () => {
  const { ResultError } = await import('@/lib/result');
  h.recordingAvailable = { data: true };
  renderDetail(untranscribedNote());
  fireEvent.click(screen.getByRole('button', { name: 'Re-transcribe recording' }));
  await clickConfirm(/^Re-transcribe$/);
  const options = h.retranscribe.mutate.mock.calls[0][1] as { onError: (e: unknown) => void };
  await act(async () => options.onError(new ResultError('Synthetic refusal', 'retranscribe_no_audio')));
  expect(screen.getByTestId('reprocess-retry')).toBeTruthy();
  expect(screen.queryByTestId('untranscribed-recording')).toBeNull();
});

describe('the first-run editing tip', () => {
  const anchor = () => screen.getByTestId('inline-note').getAttribute('data-tip-anchor');

  test('points at a note with notes', () => {
    renderDetail(makeMeeting());
    expect(anchor()).toBe('note-body');
  });

  test('not at a note whose card offers Re-transcribe', () => {
    h.recordingAvailable = { data: true };
    renderDetail(untranscribedNote());
    expect(screen.getByTestId('untranscribed-recording')).toBeTruthy();
    expect(anchor()).toBeNull();
  });

  test('not at an empty note', () => {
    renderDetail(makeMeeting({ summary: '', key_points: [], action_items: [], discussion_areas: [] }));
    expect(anchor()).toBeNull();
  });

  test('not under the card of a failed attempt', () => {
    const meeting = makeMeeting();
    renderDetail(meeting);
    act(() => h.processingComplete?.({
      summaryFile: meeting.session_info.summary_file, success: false, error_code: 'generation_connection_failed',
    }));
    expect(screen.getByTestId('reprocess-retry')).toBeTruthy();
    expect(anchor()).toBeNull();
  });
});
