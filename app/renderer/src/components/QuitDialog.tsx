import * as React from 'react';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ipc } from '@/lib/ipc';
import { t } from '@/i18n';

interface DialogState {
  type: 'recording' | 'processing' | 'noteJobs';
  jobCount?: number;
  noteJobCount?: number;
}

export function QuitDialog() {
  const [open, setOpen] = React.useState(false);
  const [state, setState] = React.useState<DialogState>({ type: 'recording' });

  React.useEffect(() => {
    if (typeof window === 'undefined' || !window.stenoai) return;
    return ipc().on.showQuitDialog((payload) => {
      setState({ type: payload.type, jobCount: payload.jobCount, noteJobCount: payload.noteJobCount });
      setOpen(true);
    });
  }, []);

  const respond = (confirmed: boolean) => {
    setOpen(false);
    ipc().dialog.respondQuit(confirmed);
  };

  const isRecording = state.type === 'recording';
  const isNoteJobs = state.type === 'noteJobs';
  const title = isRecording
    ? t('quitDialog.recording.title')
    : isNoteJobs
      ? t('quitDialog.noteJobs.title')
      : t('quitDialog.processing.title');
  const count = state.jobCount ?? 1;
  const noteJobsBody = (n: number) =>
    n !== 1 ? t('quitDialog.noteJobs.body.other', { count: n }) : t('quitDialog.noteJobs.body.one', { count: n });
  const noteJobCount = state.noteJobCount ?? 0;
  const processingBody = (n: number) =>
    n !== 1 ? t('quitDialog.processing.body.other', { count: n }) : t('quitDialog.processing.body.one', { count: n });
  // Work running beside the recording or the queue is stopped as well, so
  // each kind gets its own sentence.
  const body = isNoteJobs
    ? noteJobsBody(count)
    : [
        isRecording ? t('quitDialog.recording.body') : processingBody(count),
        isRecording && state.jobCount ? processingBody(state.jobCount) : null,
        noteJobCount > 0 ? noteJobsBody(noteJobCount) : null,
      ].filter(Boolean).join(' ');
  const confirmLabel = isRecording ? t('quitDialog.recording.confirm') : t('quitDialog.processing.confirm');

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && open) respond(false);
      }}
      title={title}
      description={body}
      confirmLabel={confirmLabel}
      cancelLabel={t('quitDialog.cancel')}
      destructive
      onConfirm={() => respond(true)}
    />
  );
}
