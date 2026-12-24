import * as React from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert } from 'lucide-react';
import { ipc } from '@/lib/ipc';
import { t } from '@/i18n';

interface DialogState {
  /** Which question this is; goes back to main with the answer. */
  id: number;
  type: 'recording' | 'processing' | 'noteJobs';
  jobCount?: number;
  noteJobCount?: number;
  /** Asked by the update's Restart button: the app comes back afterwards. */
  restart?: boolean;
}

// What quitting says, and what restarting into an update says.
const COPY = {
  quit: {
    recordingBody: () => t('quitDialog.recording.body'),
    processingBody: (count: number) =>
      count !== 1 ? t('quitDialog.processing.body.other', { count }) : t('quitDialog.processing.body.one', { count }),
    noteJobsBody: (count: number) =>
      count !== 1 ? t('quitDialog.noteJobs.body.other', { count }) : t('quitDialog.noteJobs.body.one', { count }),
    confirmRecording: () => t('quitDialog.recording.confirm'),
    confirm: () => t('quitDialog.processing.confirm'),
  },
  restart: {
    recordingBody: () => t('quitDialog.restart.recording.body'),
    processingBody: (count: number) =>
      count !== 1
        ? t('quitDialog.restart.processing.body.other', { count })
        : t('quitDialog.restart.processing.body.one', { count }),
    noteJobsBody: (count: number) =>
      count !== 1
        ? t('quitDialog.restart.noteJobs.body.other', { count })
        : t('quitDialog.restart.noteJobs.body.one', { count }),
    confirmRecording: () => t('quitDialog.restart.recording.confirm'),
    confirm: () => t('quitDialog.restart.processing.confirm'),
  },
};

export function QuitDialog() {
  const [mounted, setMounted] = React.useState(false);
  const [visible, setVisible] = React.useState(false);
  const [state, setState] = React.useState<DialogState>({ id: 0, type: 'recording' });
  const answeredId = React.useRef<number | undefined>(undefined);
  const unmountTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const close = () => {
    setVisible(false);
    clearTimeout(unmountTimer.current);
    unmountTimer.current = setTimeout(() => setMounted(false), 200);
  };

  React.useEffect(() => {
    if (typeof window === 'undefined' || !window.stenoai) return;
    return ipc().on.showQuitDialog((payload) => {
      // Another quit brings the open question back. If its answer is already on its
      // way to main, nobody would wait for a second one.
      if (payload.id === answeredId.current) return;
      clearTimeout(unmountTimer.current);
      setState({
        id: payload.id,
        type: payload.type,
        jobCount: payload.jobCount,
        noteJobCount: payload.noteJobCount,
        restart: payload.restart,
      });
      setMounted(true);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => setVisible(true));
      });
    });
  }, []);

  React.useEffect(() => {
    if (typeof window === 'undefined' || !window.stenoai) return;
    return ipc().on.hideQuitDialog(close);
  }, []);

  // Each question sets a new state object, so a repeated one is reported too.
  React.useEffect(() => {
    if (mounted) ipc().dialog.quitShown(state.id);
  }, [mounted, state]);

  const dismiss = (confirmed: boolean) => {
    // A second click or key press on a question that is on its way out. By now the
    // next one may be open, and this must not close it.
    if (answeredId.current === state.id) return;
    close();
    answeredId.current = state.id;
    ipc().dialog.respondQuit(state.id, confirmed);
  };

  const handleCancel = () => dismiss(false);
  const handleConfirm = () => dismiss(true);

  React.useEffect(() => {
    if (!mounted) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mounted, state]);

  if (!mounted) return null;

  const host = document.getElementById('dialog-host') ?? document.body;

  const isRecording = state.type === 'recording';
  const isNoteJobs = state.type === 'noteJobs';
  const title = isRecording
    ? t('quitDialog.recording.title')
    : isNoteJobs
      ? t('quitDialog.noteJobs.title')
      : t('quitDialog.processing.title');
  const copy = state.restart ? COPY.restart : COPY.quit;
  const count = state.jobCount ?? 1;
  const noteJobCount = state.noteJobCount ?? 0;
  // Work running beside the recording or the queue is stopped as well, so
  // each kind gets its own sentence.
  const body = isNoteJobs
    ? copy.noteJobsBody(count)
    : [
        isRecording ? copy.recordingBody() : copy.processingBody(count),
        isRecording && state.jobCount ? copy.processingBody(state.jobCount) : null,
        noteJobCount > 0 ? copy.noteJobsBody(noteJobCount) : null,
      ].filter(Boolean).join(' ');
  const confirmLabel = isRecording ? copy.confirmRecording() : copy.confirm();

  return createPortal(
    <div
      data-modal-backdrop
      // The second click of a double click on "Restart" lands here, not on the button.
      onClick={(e) => { if (e.target === e.currentTarget && e.detail < 2) handleCancel(); }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 100,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(0,0,0,0.25)',
        opacity: visible ? 1 : 0,
        transition: 'opacity 200ms cubic-bezier(0.2,0,0,1)',
      }}
    >
      <div
        style={{
          background: 'var(--surface-raised)',
          borderRadius: 'var(--radius-xl)',
          boxShadow: 'var(--shadow-lg)',
          border: '1px solid var(--border-subtle)',
          width: 360,
          padding: '24px',
          display: 'flex',
          flexDirection: 'column',
          gap: 20,
          transform: visible ? 'translateY(0)' : 'translateY(8px)',
          transition: 'transform 200ms cubic-bezier(0.2,0,0,1)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <CircleAlert
            size={18}
            strokeWidth={1.5}
            style={{ color: 'var(--danger)', flexShrink: 0, marginTop: 1 }}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <p style={{ margin: 0, fontSize: 15, fontWeight: 500, color: 'var(--fg-1)', lineHeight: 1.3 }}>
              {title}
            </p>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--fg-2)', lineHeight: 1.5 }}>
              {body}
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <CancelButton onClick={handleCancel} />
          {/* A new button for each question, so that a key held down on one does not
              go on to answer the next. */}
          <ConfirmButton key={state.id} onClick={handleConfirm} label={confirmLabel} />
        </div>
      </div>
    </div>,
    host,
  );
}

function CancelButton({ onClick }: { onClick: () => void }) {
  const [hovered, setHovered] = React.useState(false);
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        height: 32,
        padding: '0 14px',
        borderRadius: 8,
        border: '1px solid var(--border-strong)',
        background: hovered ? 'var(--surface-hover)' : 'transparent',
        color: 'var(--fg-1)',
        fontSize: 13,
        fontWeight: 500,
        cursor: 'pointer',
        fontFamily: 'var(--font-sans)',
        transition: 'background 120ms cubic-bezier(0.2,0,0,1)',
      }}
    >
      {t('quitDialog.cancel')}
    </button>
  );
}

function ConfirmButton({ onClick, label }: { onClick: () => void; label: string }) {
  const [hovered, setHovered] = React.useState(false);
  return (
    <button
      type="button"
      // The second click of a double click may already meet the next question.
      onClick={(e) => { if (e.detail < 2) onClick(); }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        height: 32,
        padding: '0 14px',
        borderRadius: 8,
        border: 0,
        background: 'var(--danger)',
        color: '#fff',
        fontSize: 13,
        fontWeight: 500,
        cursor: 'pointer',
        fontFamily: 'var(--font-sans)',
        filter: hovered ? 'brightness(0.9)' : 'none',
        transition: 'filter 120ms cubic-bezier(0.2,0,0,1)',
      }}
    >
      {label}
    </button>
  );
}
