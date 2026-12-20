import { LiveAsrModelProgress } from '@/components/LiveAsrModelProgress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { isMac } from '@/lib/utils';
import { t } from '@/i18n';
import type { LiveAsrBackend } from '@/lib/ipc';
import { useLiveAsrBackend, useLiveAsrBackendBusy, useSetLiveAsrBackend } from '@/hooks/useModels';
import { COMPACT_TRIGGER, SettingRow } from '../primitives';

// Labels are functions so each t() call keeps a static key (the copy
// inventory requires it) and resolves at render time.
const LIVE_ASR_OPTIONS: ReadonlyArray<{
  value: LiveAsrBackend;
  label: () => string;
  macOnly?: boolean;
}> = [
  { value: 'off', label: () => t('settings.ai.liveAsr.option.off') },
  {
    value: 'parakeet',
    label: () =>
      isMac ? t('settings.ai.liveAsr.option.parakeetGpu') : t('settings.ai.liveAsr.option.parakeet'),
  },
  {
    value: 'fluidaudio-parakeet',
    label: () => t('settings.ai.liveAsr.option.fluidaudioParakeet'),
    macOnly: true,
  },
];

/**
 * Live (during-recording) transcription, chosen independently of the batch
 * model: a Whisper or cloud batch user can still see a live transcript, and
 * the Neural Engine option keeps live decoding off the GPU that batch
 * Parakeet uses. Picking an option downloads its model first and only then
 * saves (the CLI refuses a backend whose model is missing), so the trigger
 * shows the pending choice with a spinner until that finishes.
 */
export function LiveTranscriptionSetting() {
  const backend = useLiveAsrBackend();
  const setBackend = useSetLiveAsrBackend();
  // Also true while the live panel's Download runs, so the two can't overlap.
  const busy = useLiveAsrBackendBusy();
  const options = LIVE_ASR_OPTIONS.filter((option) => isMac || !option.macOnly);
  const current =
    (setBackend.isPending ? setBackend.variables : backend.data?.backend) ?? 'parakeet';

  let description = t('settings.ai.liveAsr.description');
  if (busy) description = t('settings.ai.liveAsr.downloading');
  else if (setBackend.isError) description = t('settings.ai.liveAsr.saveError');

  return (
    <SettingRow
      label={t('settings.ai.liveAsr.label')}
      description={description}
      descriptionId="live-asr-backend-description"
    >
      <div className="flex items-center gap-2">
        {/* A measured bar for the Neural Engine model; picking "Parakeet (GPU)"
            reuses batch Parakeet's download, whose progress shows in the
            post-meeting model list, so it gets the spinner here. */}
        {busy && <LiveAsrModelProgress className="w-[200px]" />}
        <Select
          value={current}
          onValueChange={(value) => setBackend.mutate(value as LiveAsrBackend)}
          disabled={!backend.data || busy}
        >
          <SelectTrigger
            className={COMPACT_TRIGGER}
            data-testid="live-asr-backend-select"
            aria-label={t('settings.ai.liveAsr.label')}
            aria-describedby="live-asr-backend-description"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label()}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </SettingRow>
  );
}
