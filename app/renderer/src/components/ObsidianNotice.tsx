import { useObsidianNoteState } from '@/hooks/useSettings';
import { t } from '@/i18n';
import { ObsidianConflicts, obsidianName } from '@/routes/connect/ObsidianConflicts';

/** Says on the note itself when its vault copy is behind or not the one they edited (#602). */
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
          (!state.conflict.replaceable
            ? t('meeting.obsidian.otherFile')
            : state.editedCopy
              ? t('meeting.obsidian.bothEdited', { name: obsidianName(state.editedCopy) })
              : t('meeting.obsidian.edited'))
        }
      />
    );
  }
  return (
    <p role="status" className="text-[12.5px]" style={{ color: 'var(--fg-2)' }}>
      {state.failureCode === undefined
        ? t('meeting.obsidian.beside', {
            name: obsidianName(state.editedCopy),
            copy: obsidianName(state.vaultRelPath),
          })
        : failed}
    </p>
  );
}
