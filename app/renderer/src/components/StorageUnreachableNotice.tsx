import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HardDrive } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ipc } from '@/lib/ipc';
import { unwrap } from '@/lib/result';
import { navigate } from '@/lib/router';
import { settingsKeys } from '@/hooks/useSettings';
import { meetingsKeys } from '@/hooks/meetingKeys';
import { foldersKeys } from '@/hooks/folderKeys';
import { t } from '@/i18n';

/**
 * Shown while the chosen storage folder is not there: a drive or share that
 * is not connected, or the empty mount point it leaves. Steno then creates
 * nothing there (see unreachableStorageLocation in main.js), so recordings and
 * notes cannot be saved until the folder is back or another one is chosen.
 * Asked on launch and whenever the window comes back to the front.
 */
export function StorageUnreachableNotice({ hidden = false }: { hidden?: boolean }) {
  const status = useQuery({
    queryKey: settingsKeys.storageStatus(),
    queryFn: async () => unwrap(await ipc().settings.getStorageStatus()),
    // Every focus asks again, not only once the default 30 s are over.
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  });
  // Once the folder is back, the notes and folders read while it was away
  // are read again.
  const qc = useQueryClient();
  const reachable = status.data?.reachable;
  const wasUnreachable = React.useRef(false);
  React.useEffect(() => {
    if (reachable === false) wasUnreachable.current = true;
    else if (reachable && wasUnreachable.current) {
      wasUnreachable.current = false;
      void qc.invalidateQueries({ queryKey: meetingsKeys.all });
      void qc.invalidateQueries({ queryKey: foldersKeys.all });
    }
  }, [reachable, qc]);
  // Settings, where another location is chosen, stays clear of it.
  if (hidden || status.data?.reachable !== false) return null;
  return (
    <div
      role="alert"
      data-testid="storage-unreachable"
      className="fixed left-1/2 top-4 z-50 flex w-[min(520px,calc(100%-32px))] -translate-x-1/2 gap-3 rounded-xl border p-4 shadow-lg"
      style={{ background: 'var(--surface-raised)', borderColor: 'var(--border-subtle)' }}
    >
      <HardDrive aria-hidden className="mt-0.5 size-4 shrink-0" style={{ color: 'var(--fg-2)' }} />
      <div className="min-w-0 flex-1">
        <p className="text-[14px] font-medium" style={{ color: 'var(--fg-1)' }}>
          {t('storageUnreachable.title')}
        </p>
        <p className="mt-1 break-words text-[13px] leading-relaxed" style={{ color: 'var(--fg-2)' }}>
          {t('storageUnreachable.body', { path: status.data.path ?? '' })}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" disabled={status.isFetching} onClick={() => void status.refetch()}>
            {t('storageUnreachable.retry')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => navigate('/settings?tab=advanced')}>
            {t('storageUnreachable.chooseOther')}
          </Button>
        </div>
      </div>
    </div>
  );
}
