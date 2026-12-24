import { useObsidianNoteState } from '@/hooks/useSettings';
import { t } from '@/i18n';
import { ObsidianConflicts } from '@/routes/connect/ObsidianConflicts';

/** Says on the note itself that its latest changes are not in the vault (#602). */
export function ObsidianNotice({ summaryFile }: { summaryFile: string }) {
  const { data: state } = useObsidianNoteState(summaryFile);
  if (!state) return null;
  const failed =
    state.failureCode !== undefined && t('meeting.obsidian.failed', { code: state.failureCode });
  if (state.conflict) {
    return (
      <ObsidianConflicts
        conflicts={{ [state.stem]: state.conflict }}
        canReplace
        description={
          failed ||
          (state.conflict.replaceable
            ? t('meeting.obsidian.edited')
            : t('meeting.obsidian.otherFile'))
        }
      />
    );
  }
  return (
    <p role="status" className="text-[12.5px]" style={{ color: 'var(--fg-2)' }}>
      {failed}
    </p>
  );
}
