import * as React from 'react';
import { describe, expect, test, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useUpdateMeeting } from '@/hooks/useMeetings';
import { takeManualRename } from '@/hooks/liveDraftStore';

/**
 * A rename through useUpdateMeeting (the Home and sidebar context menu) is a
 * rename by hand: a live title applied when the note's processing completes
 * must not overwrite it, the same as a rename on the note page.
 */

const updateMock = vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true }));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({ meetings: { update: updateMock } }),
}));
vi.mock('@/hooks/useRecording', () => ({
  useRecording: () => ({ status: 'idle', sessionName: null, elapsed: 0 }),
}));

function renderUpdate() {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return renderHook(() => useUpdateMeeting(), { wrapper });
}

describe('useUpdateMeeting rename', () => {
  test('a name change is recorded as a rename by hand', async () => {
    const { result } = renderUpdate();
    await act(async () => {
      await result.current.mutateAsync({ summaryFile: 'note_summary.json', patch: { name: 'Renamed' } });
    });
    expect(takeManualRename('note_summary.json', 0)).toBe(true);
  });

  test('a patch without a name is not a rename', async () => {
    const { result } = renderUpdate();
    await act(async () => {
      await result.current.mutateAsync({ summaryFile: 'other_summary.json', patch: { user_notes: 'x' } });
    });
    expect(takeManualRename('other_summary.json', 0)).toBe(false);
  });

  test('a rename that fails is not left recorded as a rename by hand', async () => {
    updateMock.mockResolvedValueOnce({ success: false, error: 'disk full' });
    const { result } = renderUpdate();
    await act(async () => {
      await result.current
        .mutateAsync({ summaryFile: 'failed_summary.json', patch: { name: 'Renamed' } })
        .catch(() => {});
    });
    expect(takeManualRename('failed_summary.json', 0)).toBe(false);
  });

  test('a rename that throws is not left recorded as a rename by hand', async () => {
    updateMock.mockRejectedValueOnce(new Error('ipc gone'));
    const { result } = renderUpdate();
    await act(async () => {
      await result.current
        .mutateAsync({ summaryFile: 'thrown_summary.json', patch: { name: 'Renamed' } })
        .catch(() => {});
    });
    expect(takeManualRename('thrown_summary.json', 0)).toBe(false);
  });
});
