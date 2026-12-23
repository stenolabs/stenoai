import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useReplaceObsidianCopy } from '@/hooks/useSettings';
import { t } from '@/i18n';
import type { ObsidianConflict } from '@/lib/ipc';

/**
 * Notes whose vault copy was changed outside Steno, so the sync leaves it alone.
 * Each one can be handed back to Steno, which is the only way out of the
 * conflict short of deleting the file by hand (#602).
 */
export function ObsidianConflicts({
  conflicts,
  canReplace,
}: {
  conflicts: Record<string, ObsidianConflict>;
  canReplace: boolean;
}) {
  const replace = useReplaceObsidianCopy();
  const [asking, setAsking] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const stems = Object.keys(conflicts);
  if (stems.length === 0) return null;
  const nameOf = (stem: string | null) =>
    (stem && conflicts[stem]?.vaultRelPath.replace(/\.md$/, '')) || '';

  return (
    <div className="mt-3 text-[12.5px]" style={{ color: 'var(--fg-2)' }} data-obsidian-conflicts>
      <p>
        {stems.length === 1
          ? t('connect.obsidian.conflicts.skipped.one', { count: stems.length })
          : t('connect.obsidian.conflicts.skipped.other', { count: stems.length })}
      </p>
      <ul className="mt-1.5 max-h-56 overflow-y-auto">
        {stems.map((stem) => (
          <li key={stem} className="flex min-h-[30px] items-center justify-between gap-3">
            <span className="min-w-0 truncate" style={{ color: 'var(--fg-1)' }} title={nameOf(stem)}>
              {nameOf(stem)}
            </span>
            {conflicts[stem].reason === 'external-edit-on-delete' ? (
              <span className="shrink-0 px-2">{t('connect.obsidian.conflicts.deleted')}</span>
            ) : (
              canReplace && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-[26px] shrink-0 px-2 text-[12.5px]"
                  aria-label={t('connect.obsidian.conflicts.replaceAria', { name: nameOf(stem) })}
                  onClick={() => setAsking(stem)}
                >
                  {t('connect.obsidian.conflicts.replace')}
                </Button>
              )
            )}
          </li>
        ))}
      </ul>
      {failed && conflicts[failed] && (
        <p role="alert" className="mt-1.5" style={{ color: 'var(--danger)' }}>
          {t('connect.obsidian.conflicts.replaceFailed', { name: nameOf(failed) })}
        </p>
      )}
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t('connect.obsidian.conflicts.replaceTitle')}
        description={t('connect.obsidian.conflicts.replaceDescription', { name: nameOf(asking) })}
        confirmLabel={t('connect.obsidian.conflicts.replaceConfirm')}
        cancelLabel={t('actions.cancel')}
        destructive
        onConfirm={async () => {
          if (!asking) return;
          setFailed(null);
          await replace.mutateAsync(asking).catch(() => setFailed(asking));
          setAsking(null);
        }}
      />
    </div>
  );
}
