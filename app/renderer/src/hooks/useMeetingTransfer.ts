import * as React from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { meetingsKeys } from '@/hooks/meetingKeys';
import { ipc } from '@/lib/ipc';
import { hasUnsentAttachments } from '@/lib/unsentAttachments';
import { navigate } from '@/lib/router';

export const MEETING_TRANSFER_COPY = {
  importAction: 'Import Steno package…',
  importDescription: 'Open a Steno note package from another device.',
  importBlocked: 'Wait until recording and processing have finished.',
  exportAction: 'Share Steno package…',
  drop: 'Drop audio or a Steno package to import',
  importedAside: 'The meeting was imported. You can find it in your notes. This chat stays open because it has files you have not sent yet.',
  failed: 'Steno package transfer failed',
} as const;

export function isMeetingPackage(name: string) {
  return name.toLowerCase().endsWith('.stenomeeting');
}

function showFailure(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  window.alert(`${MEETING_TRANSFER_COPY.failed}: ${detail}`);
}

async function ensureSuccess<T extends { success: boolean; error?: string }>(
  operation: Promise<T>
): Promise<T> {
  try {
    const result = await operation;
    if (!result.success) throw new Error(result.error || MEETING_TRANSFER_COPY.failed);
    return result;
  } catch (error) {
    showFailure(error);
    throw error;
  }
}

export function importMeetingPackage(filePath?: string) {
  return ensureSuccess(ipc().meetingTransfer.importPackage(filePath));
}

export function useImportMeetingPackage() {
  return useMutation({ mutationFn: (filePath?: string) => importMeetingPackage(filePath) });
}

export function useExportMeetingPackage() {
  return useMutation({
    mutationFn: (summaryFile: string) =>
      ensureSuccess(ipc().meetingTransfer.exportPackage(summaryFile)),
  });
}

export function useMeetingTransferEvents() {
  const queryClient = useQueryClient();

  React.useEffect(() => {
    if (typeof window === 'undefined' || !window.stenoai) return;

    const off = ipc().on.meetingTransferImported(({ summaryFile }) => {
      void queryClient.invalidateQueries({ queryKey: meetingsKeys.all }).then(() => {
        // Leaving the chat would throw away the files attached there.
        if (hasUnsentAttachments()) {
          ipc().window.focus(); // the window can be closed meanwhile, see showWindow in main
          window.alert(MEETING_TRANSFER_COPY.importedAside);
          return;
        }
        navigate(`/meetings/${encodeURIComponent(summaryFile)}`);
      });
    });

    void ensureSuccess(ipc().meetingTransfer.ready()).catch(() => {
      // ensureSuccess already surfaced the failure.
    });
    return off;
  }, [queryClient]);
}
