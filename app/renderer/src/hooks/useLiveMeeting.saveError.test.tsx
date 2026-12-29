import * as React from 'react';
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useLiveMeeting } from '@/hooks/useLiveMeeting';
import { useLiveDraftStore } from '@/hooks/liveDraftStore';

/**
 * My notes on the recording page are saved 500 ms after the last keystroke.
 * A failed save was dropped without a word, so the user went on typing into a
 * draft that never reached disk. Now the hook reports the failure until a save
 * of the latest text lands, keeps the text in the draft, and saves it again on
 * retryNotesSave() or the next edit.
 */

const saveNotes = vi.fn();
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({ meetings: { saveNotes } }),
}));
const rec = { status: 'recording', sessionName: 'Weekly', elapsed: 0, recordingId: 'r1' };
vi.mock('@/hooks/useRecording', () => ({ useRecording: () => rec }));

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const settle = async () => {
  await act(async () => { vi.advanceTimersByTime(600); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

describe('useLiveMeeting notes save', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    saveNotes.mockReset();
    useLiveDraftStore.setState({ drafts: {} });
    Object.assign(rec, { status: 'recording', sessionName: 'Weekly', recordingId: 'r1' });
  });

  test('a failed save is reported and the text stays in the draft', async () => {
    saveNotes.mockResolvedValue({ success: false, error: 'disk full' });
    const { result } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('typed'));
    await settle();
    expect(saveNotes).toHaveBeenCalledWith('Weekly', 'typed');
    expect(result.current.notesSaveFailed).toBe(true);
    expect(result.current.notes).toBe('typed');
  });

  test('Try again writes the latest text and clears the warning once it lands', async () => {
    saveNotes.mockResolvedValueOnce({ success: false, error: 'disk full' });
    const { result } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('typed'));
    await settle();
    expect(result.current.notesSaveFailed).toBe(true);
    saveNotes.mockResolvedValue({ success: true });
    act(() => result.current.retryNotesSave());
    await settle();
    expect(saveNotes).toHaveBeenLastCalledWith('Weekly', 'typed');
    expect(result.current.notesSaveFailed).toBe(false);
  });

  test('a later failure is not hidden by an earlier save that lands after it', async () => {
    let first!: (v: unknown) => void;
    saveNotes.mockImplementationOnce(() => new Promise((r) => { first = r; }));
    saveNotes.mockResolvedValueOnce({ success: false, error: 'disk full' });
    const { result } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('a'));
    await settle();
    act(() => result.current.setNotes('ab'));
    await settle();
    expect(result.current.notesSaveFailed).toBe(true);
    await act(async () => { first({ success: true }); await Promise.resolve(); });
    expect(result.current.notesSaveFailed).toBe(true);
  });

  test('a retry that lands while newer text waits for its debounce keeps the warning', async () => {
    saveNotes.mockResolvedValueOnce({ success: false, error: 'disk full' });
    const { result } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('typed'));
    await settle();
    saveNotes.mockResolvedValue({ success: true });
    act(() => result.current.retryNotesSave());
    act(() => result.current.setNotes('typed more'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.notesSaveFailed).toBe(true);
    await settle();
    expect(saveNotes).toHaveBeenLastCalledWith('Weekly', 'typed more');
    expect(result.current.notesSaveFailed).toBe(false);
  });

  test('the warning and Try again survive leaving the page and coming back', async () => {
    saveNotes.mockResolvedValueOnce({ success: false, error: 'disk full' });
    const first = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => first.result.current.setNotes('typed'));
    await settle();
    first.unmount();
    const again = renderHook(() => useLiveMeeting(), { wrapper });
    expect(again.result.current.notesSaveFailed).toBe(true);
    saveNotes.mockResolvedValue({ success: true });
    act(() => again.result.current.retryNotesSave());
    await settle();
    expect(saveNotes).toHaveBeenLastCalledWith('Weekly', 'typed');
    expect(again.result.current.notesSaveFailed).toBe(false);
  });

  test('a save that fails after the page was left still shows on return', async () => {
    let fail!: (v: unknown) => void;
    saveNotes.mockImplementationOnce(() => new Promise((r) => { fail = r; }));
    const first = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => first.result.current.setNotes('typed'));
    await act(async () => { vi.advanceTimersByTime(600); });
    first.unmount();
    await act(async () => { fail({ success: false, error: 'disk full' }); await Promise.resolve(); await Promise.resolve(); });
    const again = renderHook(() => useLiveMeeting(), { wrapper });
    expect(again.result.current.notesSaveFailed).toBe(true);
  });

  test('a failed save of an earlier recording named Note does not reach the next one', async () => {
    Object.assign(rec, { sessionName: 'Note', recordingId: 'r1' });
    let fail!: (v: unknown) => void;
    saveNotes.mockImplementationOnce(() => new Promise((r) => { fail = r; }));
    const first = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => first.result.current.setNotes('meeting one'));
    await act(async () => { vi.advanceTimersByTime(600); });
    first.unmount();
    // The next recording starts under the same default name.
    useLiveDraftStore.getState().clear('Note');
    Object.assign(rec, { sessionName: 'Note', recordingId: 'r2' });
    const second = renderHook(() => useLiveMeeting(), { wrapper });
    await act(async () => { fail({ success: false, error: 'disk full' }); await Promise.resolve(); await Promise.resolve(); });
    expect(second.result.current.notesSaveFailed).toBe(false);
    saveNotes.mockResolvedValue({ success: true });
    act(() => second.result.current.retryNotesSave());
    await settle();
    expect(saveNotes).not.toHaveBeenLastCalledWith('Note', 'meeting one');
  });

  test('a save of the next recording does not hide a failure of the one before', async () => {
    let fail!: (v: unknown) => void;
    saveNotes.mockImplementationOnce(() => new Promise((r) => { fail = r; }));
    saveNotes.mockResolvedValue({ success: true });
    const first = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => first.result.current.setNotes('weekly notes'));
    await act(async () => { vi.advanceTimersByTime(600); });
    first.unmount();
    Object.assign(rec, { sessionName: 'Standup', recordingId: 'r2' });
    const second = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => second.result.current.setNotes('standup notes'));
    await settle();
    await act(async () => { fail({ success: false, error: 'disk full' }); await Promise.resolve(); await Promise.resolve(); });
    expect(useLiveDraftStore.getState().drafts.Weekly?.notesSaveFailed).toBe(true);
    expect(second.result.current.notesSaveFailed).toBe(false);
  });

  test('a save still waiting when the recording stops is not written into the next one', async () => {
    Object.assign(rec, { sessionName: 'Note', recordingId: 'r1' });
    saveNotes.mockResolvedValue({ success: true });
    const { result, rerender } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('meeting one'));
    // Stopped within the debounce, and the next recording starts under the
    // same default name: the stop already handed these notes over.
    Object.assign(rec, { status: 'recording', sessionName: 'Note', recordingId: 'r2' });
    rerender();
    await settle();
    expect(saveNotes).not.toHaveBeenCalledWith('Note', 'meeting one');
  });

  test('a save typed before the id arrived is not written into the next recording of that name', async () => {
    Object.assign(rec, { sessionName: 'Note', recordingId: null });
    saveNotes.mockResolvedValue({ success: true });
    const { result, rerender } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('meeting one'));
    // Stopped and the next one started before the debounce, already with its id.
    Object.assign(rec, { status: 'idle' });
    rerender();
    Object.assign(rec, { status: 'recording', recordingId: 'r2' });
    rerender();
    await settle();
    expect(saveNotes).not.toHaveBeenCalledWith('Note', 'meeting one');
  });

  test('a retry after the page was closed while the next recording of the name started writes that one', async () => {
    Object.assign(rec, { sessionName: 'Note', recordingId: null });
    saveNotes.mockResolvedValueOnce({ success: false, error: 'disk full' });
    const first = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => first.result.current.setNotes('meeting one'));
    await settle();
    first.unmount();
    // Stopped and the next one started while no page was open: its own draft.
    useLiveDraftStore.getState().clear('Note');
    useLiveDraftStore.getState().ensure('Note', { startedAtMs: 1, recordingId: null });
    useLiveDraftStore.getState().setNotes('Note', 'meeting two');
    saveNotes.mockResolvedValue({ success: true });
    const second = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => second.result.current.retryNotesSave());
    await settle();
    expect(saveNotes).toHaveBeenLastCalledWith('Note', 'meeting two');
    expect(saveNotes).toHaveBeenCalledTimes(2);
  });

  test('a save from before the id arrived does not clear a later failure', async () => {
    Object.assign(rec, { sessionName: 'Note', recordingId: null });
    let finishFirst: (v: unknown) => void = () => {};
    saveNotes.mockImplementationOnce(() => new Promise((r) => { finishFirst = r; }));
    saveNotes.mockResolvedValueOnce({ success: false, error: 'disk full' });
    const { result, rerender } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('a'));
    await settle();
    Object.assign(rec, { recordingId: 'r1' });
    rerender();
    act(() => result.current.setNotes('ab'));
    await settle();
    expect(result.current.notesSaveFailed).toBe(true);
    await act(async () => finishFirst({ success: true }));
    await settle();
    expect(result.current.notesSaveFailed).toBe(true);
  });

  test('a save without an id that ends after the next recording started leaves its warning alone', async () => {
    Object.assign(rec, { sessionName: 'Note', recordingId: null });
    let failFirst: (e: unknown) => void = () => {};
    saveNotes.mockImplementationOnce(() => new Promise((_r, j) => { failFirst = j; }));
    const { result, rerender } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('one'));
    await settle();
    Object.assign(rec, { status: 'idle' });
    rerender();
    Object.assign(rec, { status: 'recording', recordingId: 'r2' });
    rerender();
    await act(async () => failFirst(new Error('disk full')));
    await settle();
    expect(result.current.notesSaveFailed).toBe(false);
  });

  test('a failed save is let go once its recording stops', async () => {
    saveNotes.mockResolvedValue({ success: false, error: 'disk full' });
    const { result, rerender } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('typed'));
    await settle();
    expect(result.current.notesSaveFailed).toBe(true);
    Object.assign(rec, { status: 'idle' });
    rerender();
    // Nothing of it is written again, by a retry or the next recording.
    saveNotes.mockClear();
    Object.assign(rec, { status: 'recording', sessionName: 'Weekly', recordingId: 'r2' });
    rerender();
    act(() => result.current.retryNotesSave());
    await settle();
    expect(saveNotes).not.toHaveBeenCalledWith('Weekly', 'typed');
  });

  test('a save still waiting when the recording stops is dropped', async () => {
    saveNotes.mockResolvedValue({ success: true });
    const { result, rerender } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('typed'));
    Object.assign(rec, { status: 'idle' });
    rerender();
    await settle();
    expect(saveNotes).not.toHaveBeenCalled();
  });

  test('a late failure does not mark a draft that has no recording yet', () => {
    useLiveDraftStore.getState().ensure('Note', { startedAtMs: 0, recordingId: null });
    useLiveDraftStore.getState().setNotesSaveFailed('Note', true, 'r1');
    expect(useLiveDraftStore.getState().drafts.Note?.notesSaveFailed).toBeFalsy();
  });

  test('a save sent before the recording had its id still reports a failure', async () => {
    Object.assign(rec, { sessionName: 'Note', recordingId: null });
    let fail!: (v: unknown) => void;
    saveNotes.mockImplementationOnce(() => new Promise((r) => { fail = r; }));
    const { result, rerender } = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => result.current.setNotes('typed'));
    await act(async () => { vi.advanceTimersByTime(600); });
    // The id arrives while the save is in flight.
    Object.assign(rec, { recordingId: 'r1' });
    useLiveDraftStore.setState((st) => ({ drafts: { ...st.drafts, Note: { ...st.drafts.Note!, recordingId: 'r1' } } }));
    rerender();
    await act(async () => { fail({ success: false, error: 'disk full' }); await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.notesSaveFailed).toBe(true);
  });

  test('typing in the next recording does not keep the earlier one warned after its retry lands', async () => {
    saveNotes.mockResolvedValueOnce({ success: false, error: 'disk full' });
    const first = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => first.result.current.setNotes('weekly notes'));
    await settle();
    expect(first.result.current.notesSaveFailed).toBe(true);
    let land!: (v: unknown) => void;
    saveNotes.mockImplementationOnce(() => new Promise((r) => { land = r; }));
    act(() => first.result.current.retryNotesSave());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(typeof land).toBe('function');
    first.unmount();
    Object.assign(rec, { sessionName: 'Standup', recordingId: 'r2' });
    saveNotes.mockResolvedValue({ success: true });
    const second = renderHook(() => useLiveMeeting(), { wrapper });
    act(() => second.result.current.setNotes('standup'));
    await act(async () => { land({ success: true }); await Promise.resolve(); await Promise.resolve(); });
    expect(useLiveDraftStore.getState().drafts.Weekly?.notesSaveFailed).toBe(false);
  });
});
