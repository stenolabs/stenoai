import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useReplaceObsidianCopy } from '@/hooks/useSettings';
import { t } from '@/i18n';
import type { ObsidianConflict } from '@/lib/ipc';

/** The file a question or an error is about. */
type Copy = { stem: string; path: string };

/** A file in the vault the way Obsidian shows it. */
export const obsidianName = (vaultRelPath: string) => vaultRelPath.replace(/\.md$/, '');

/**
 * Notes whose vault copy was changed outside Steno, so the sync leaves it alone.
 * Each one can be handed back to Steno, which is the only way out of the
 * conflict short of deleting the file by hand (#602).
 */
export function ObsidianConflicts({
  conflicts,
  canReplace,
  description,
}: {
  conflicts: Record<string, ObsidianConflict>;
  canReplace: boolean;
  /** Said above the list in place of the count. */
  description?: string;
}) {
  const replace = useReplaceObsidianCopy();
  const [asking, setAsking] = useState<Copy | null>(null);
  const [failed, setFailed] = useState<(Copy & { trashed: boolean }) | null>(null);

  const isReplaceable = ({ stem, path }: Copy) =>
    canReplace && conflicts[stem]?.path === path && conflicts[stem].replaceable;
  // The list is polled, so a conflict can go away or name another file while its
  // question or error is on screen. The question must not pass on to that file, and
  // neither may come back with a later conflict of the same note.
  if (asking && !isReplaceable(asking)) setAsking(null);
  if (failed && !isReplaceable(failed)) setFailed(null);

  const stems = Object.keys(conflicts);
  if (stems.length === 0) return null;
  const nameOf = (stem: string) =>
    conflicts[stem] ? obsidianName(conflicts[stem].vaultRelPath) : '';

  return (
    <div className="mt-3 text-[12.5px]" style={{ color: 'var(--fg-2)' }} data-obsidian-conflicts>
      <p role={description && 'status'}>
        {description ??
          (stems.length === 1
            ? t('connect.obsidian.conflicts.skipped.one', { count: stems.length })
            : t('connect.obsidian.conflicts.skipped.other', { count: stems.length }))}
      </p>
      <ul className="mt-1.5 max-h-56 overflow-y-auto">
        {stems.map((stem) => (
          <li key={stem} className="flex min-h-[30px] items-center justify-between gap-3">
            <span
              className="min-w-0 truncate"
              style={{ color: 'var(--fg-1)' }}
              title={nameOf(stem)}
            >
              {nameOf(stem)}
            </span>
            {conflicts[stem].reason === 'external-edit-on-delete' ? (
              <span className="shrink-0 px-2">{t('connect.obsidian.conflicts.deleted')}</span>
            ) : (
              isReplaceable({ stem, path: conflicts[stem].path }) && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-[26px] shrink-0 px-2 text-[12.5px]"
                  aria-label={t('connect.obsidian.conflicts.replaceAria', { name: nameOf(stem) })}
                  onClick={() => setAsking({ stem, path: conflicts[stem].path })}
                >
                  {t('connect.obsidian.conflicts.replace')}
                </Button>
              )
            )}
          </li>
        ))}
      </ul>
      {failed && (
        <p role="alert" className="mt-1.5" style={{ color: 'var(--danger)' }}>
          {failed.trashed
            ? t('connect.obsidian.conflicts.replaceUnwritten', { name: nameOf(failed.stem) })
            : t('connect.obsidian.conflicts.replaceFailed', { name: nameOf(failed.stem) })}
        </p>
      )}
      {asking && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setAsking(null)}
          title={t('connect.obsidian.conflicts.replaceTitle')}
          description={
            <span className="[overflow-wrap:anywhere]">
              {t('connect.obsidian.conflicts.replaceDescription', { path: asking.path })}
            </span>
          }
          confirmLabel={t('connect.obsidian.conflicts.replaceConfirm')}
          cancelLabel={t('actions.cancel')}
          destructive
          onConfirm={async () => {
            setFailed(null);
            await replace
              .mutateAsync(asking)
              .catch((e: Error) => setFailed({ ...asking, trashed: e.message === 'trashed' }));
            setAsking((now) => (now === asking ? null : now)); // by now maybe another one
          }}
        />
      )}
    </div>
  );
}
