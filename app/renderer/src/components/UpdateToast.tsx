import * as React from 'react';
import { ArrowDownToLine, X } from 'lucide-react';
import { ipc } from '@/lib/ipc';
import { t } from '@/i18n';

/**
 * Top-right toast that appears when electron-updater has finished
 * downloading a new release in the background. Click "Restart" to call
 * the main-side `install-update` IPC, which asks first if work is still
 * running (QuitDialog), then triggers `quitAndInstall` and relaunches into
 * the new version. Dismiss with × to hide for the rest
 * of the session — the next launch will surface it again if a newer
 * version is still pending.
 */
export function UpdateToast() {
  const [pendingVersion, setPendingVersion] = React.useState<string | null>(null);
  const [dismissed, setDismissed] = React.useState(false);
  const [failed, setFailed] = React.useState<{ canRetry: boolean } | null>(null);

  React.useEffect(() => {
    const offDownloaded = ipc().on.updateDownloaded((evt) => {
      setPendingVersion(evt.version);
      setFailed(null);
      // A newer version arriving overrides any prior dismiss for this
      // session — the user dismissed v0.2.14, but v0.2.15 just landed.
      setDismissed(false);
    });
    const offError = ipc().on.updateError((evt) => {
      if (evt.installFailed) setFailed({ canRetry: evt.canRetry });
    });
    return () => {
      offDownloaded();
      offError();
    };
  }, []);

  if (!pendingVersion || dismissed) return null;

  return (
    <div
      className="update-toast pointer-events-auto fixed right-4 top-4 z-50 flex items-center gap-2 rounded-full px-3 py-1.5 text-[13px]"
      style={{
        background: 'var(--surface-raised)',
        color: 'var(--fg-1)',
        border: '1px solid var(--border-subtle)',
        boxShadow: 'var(--shadow-md)',
        fontFamily: 'var(--font-sans)',
        // Overlaps MainToolbar's draggable top strip. Without an explicit
        // no-drag here, macOS's window-drag hit test (computed from CSS
        // regions, not paint z-order) swallows clicks on the upper portion
        // of the buttons below — only the sliver poking below the strip
        // was clickable.
        WebkitAppRegion: 'no-drag',
      } as React.CSSProperties}
      role="status"
      aria-live="polite"
    >
      <ArrowDownToLine size={13} style={{ color: 'var(--fg-2)' }} />
      <span>
        {failed ? (
          t('updateToast.notInstalled', { version: pendingVersion })
        ) : (
          <>
            Update <span className="tabular-nums">v{pendingVersion}</span> ready
          </>
        )}
      </span>
      {(!failed || failed.canRetry) && (
        <button
          type="button"
          onClick={() => ipc().updates.install()}
          className="ml-1 cursor-pointer rounded-full border-0 px-2.5 py-1 text-[12px] font-medium"
          style={{
            background: 'var(--fg-1)',
            color: 'var(--fg-inverse)',
          }}
        >
          Restart
        </button>
      )}
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="Dismiss update notification"
        className="ml-0.5 inline-flex cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-1"
        style={{ color: 'var(--fg-2)' }}
      >
        <X size={12} />
      </button>
    </div>
  );
}
