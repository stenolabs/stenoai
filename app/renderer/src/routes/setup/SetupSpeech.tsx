import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { t } from '@/i18n';
import { Button } from '@/components/ui/button';
import { Muted } from '@/components/ui/typography';
import {
  openaiAsrKeys,
  transcriptionEngineKeys,
  useOpenAiAsrConfig,
  useSetActiveTranscription,
  useTranscriptionEngine,
} from '@/hooks/useModels';
import { ipc, type TranscriptionEngine } from '@/lib/ipc';
import { unwrap } from '@/lib/result';
import {
  sameCloudAsrOrigin,
  saveSetupCloudAsr,
  SetupCloudAsrError,
  type SetupTranscriptionChoice,
} from '@/lib/setupTranscription';
import { cn, isMac } from '@/lib/utils';
import {
  DEFAULT_OPENAI_ASR_MODEL,
  DEFAULT_OPENAI_ASR_URL,
  OpenAiAsrFields,
} from '@/routes/settings/ai/OpenAiAsrConfig';

export const PARAKEET_DOWNLOAD_SIZE = formatModelSize(isMac ? '2.5GB' : '670MB');

/** The catalog writes sizes such as "1.6GB". */
export function formatModelSize(size: string): string {
  return '~' + size.replace(/(\d)\s*([KMGT]B)$/i, '$1 $2');
}

const engines = ['parakeet', 'whisper', 'openai-asr'] as const;

export function useSetupSpeech() {
  const qc = useQueryClient();
  const active = useTranscriptionEngine();
  const [choice, setChoice] = React.useState<TranscriptionEngine>();
  const selected = choice ?? active.data;
  const parakeet = useQuery({
    queryKey: ['setup', 'parakeetStatus'],
    queryFn: async () => unwrap(await ipc().parakeetModels.status()),
  });
  const whisper = useQuery({
    queryKey: ['setup', 'whisperCatalog'],
    queryFn: async () => unwrap(await ipc().whisperModels.list()),
  });
  const cloud = useOpenAiAsrConfig(selected === 'openai-asr');
  const activate = useSetActiveTranscription();

  const [apiUrlEdit, setApiUrlEdit] = React.useState<string>();
  const [modelEdit, setModelEdit] = React.useState<string>();
  const [apiKey, setApiKey] = React.useState('');
  const apiUrl = apiUrlEdit ?? cloud.data?.api_url ?? '';
  const model = modelEdit ?? cloud.data?.model ?? '';
  const cloudDirty = apiUrlEdit !== undefined || modelEdit !== undefined || apiKey.length > 0;

  const [saveError, setSaveError] = React.useState<string | null>(null);
  const choose = (engine: TranscriptionEngine) => {
    if (engine === selected) return;
    setChoice(engine);
    setSaveError(null);
    if (engine !== 'openai-asr') setApiKey('');
  };

  // The catalog returns the saved Whisper choice even when another engine is
  // active, with the backend default for a fresh install.
  const whisperId = whisper.data?.current_model;
  const whisperModel = whisperId ? whisper.data?.supported_models[whisperId] : undefined;
  const readError = active.isError || (active.isSuccess && !active.data)
    ? t('setup.speech.engineReadError')
    : (selected === 'whisper' && (whisper.isError || (whisper.isSuccess && !whisperModel))) ||
        (selected === 'parakeet' && parakeet.isError)
      ? t('setup.transcription.statusUnavailable')
      : selected === 'openai-asr' && cloud.isError
        ? t('setup.speech.cloudReadError')
        : null;
  const readPending = active.isPending ||
    (selected === 'whisper' && whisper.isPending) ||
    (selected === 'parakeet' && parakeet.isPending) ||
    (selected === 'openai-asr' && cloud.isPending);

  const retryRead = () => {
    if (!active.data || active.isError) void active.refetch();
    else if (selected === 'parakeet') void parakeet.refetch();
    else if (selected === 'whisper') void whisper.refetch();
    else if (selected === 'openai-asr') void cloud.refetch();
  };

  const canSave = Boolean(selected && !readError && !readPending);

  const save = async (): Promise<SetupTranscriptionChoice | null> => {
    if (!selected || !canSave) return null;
    let next: SetupTranscriptionChoice;
    if (selected === 'whisper') {
      if (!whisperId) return null;
      next = { engine: 'whisper', model: whisperId };
    } else {
      next = { engine: selected };
    }
    setSaveError(null);
    const key = apiKey.trim();
    if (selected === 'openai-asr') {
      try {
        const saved = await ipc().openaiAsr.getConfig();
        if (!saved.success) throw new SetupCloudAsrError('config');
        // Keep the key in this field through a failed write. Calling IPC
        // directly keeps it out of React Query's mutation cache.
        const result = await saveSetupCloudAsr(saved, {
          api_url: apiUrl.trim() || DEFAULT_OPENAI_ASR_URL,
          model: model.trim() || DEFAULT_OPENAI_ASR_MODEL,
          key,
        }, (expectedEngine) => activate.mutateAsync({ engine: 'openai-asr', expectedEngine }));
        qc.setQueryData(openaiAsrKeys.config(), unwrap(result));
      } catch (err) {
        void qc.invalidateQueries({ queryKey: openaiAsrKeys.config() });
        void qc.invalidateQueries({ queryKey: transcriptionEngineKeys.all });
        const errors = {
          config: t('setup.speech.cloudSaveError'),
          engine: t('setup.speech.engineSaveError'),
          key: t('settings.ai.cloudAsr.saveKeyError'),
          missingKey: t('setup.speech.keyRequired'),
        };
        setSaveError(errors[err instanceof SetupCloudAsrError ? err.kind : 'config']);
        return null;
      }
      setApiUrlEdit(undefined);
      setModelEdit(undefined);
      setApiKey('');
      return next;
    }

    try {
      await activate.mutateAsync({ engine: next.engine });
    } catch {
      setSaveError(t('setup.speech.engineSaveError'));
      return null;
    }
    if (next.engine === 'whisper') void whisper.refetch();
    return next;
  };

  const onCloudEdit = (field: 'api_url' | 'model' | 'key', value: string) => {
    setSaveError(null);
    if (field === 'api_url') setApiUrlEdit(value);
    if (field === 'model') setModelEdit(value);
    if (field === 'key') setApiKey(value);
  };

  return {
    selected,
    choose,
    save,
    saveError,
    readError,
    readPending,
    retryRead,
    canSave,
    cloudDirty,
    cloudFields: cloud.data ? {
      apiUrl,
      model,
      apiKey,
      keySet: cloud.data.api_key_set && sameCloudAsrOrigin(
        apiUrl.trim() || DEFAULT_OPENAI_ASR_URL,
        cloud.data.api_url,
      ),
      onChange: onCloudEdit,
    } : null,
    whisperModel,
    refreshLocalStatus: (engine: TranscriptionEngine) => {
      if (engine === 'whisper') void whisper.refetch();
      if (engine === 'parakeet') void parakeet.refetch();
    },
    parakeetInstalled: parakeet.data?.installed ?? false,
  };
}

export function SetupSpeechFields({
  speech,
  disabled,
  preparing,
}: {
  speech: ReturnType<typeof useSetupSpeech>;
  disabled: boolean;
  preparing: boolean;
}) {
  const {
    selected, choose, whisperModel, parakeetInstalled, readError, readPending,
    retryRead, saveError, cloudFields,
  } = speech;
  const names: Record<TranscriptionEngine, string> = {
    parakeet: t('setup.speech.parakeet'),
    whisper: whisperModel?.name ?? t('setup.speech.whisper'),
    'openai-asr': t('settings.ai.cloudAsr.providerLabel'),
  };
  const details: Record<TranscriptionEngine, string> = {
    parakeet: parakeetInstalled
      ? t('setup.speech.installed')
      : t('setup.speech.downloadSize', { size: PARAKEET_DOWNLOAD_SIZE }),
    whisper: whisperModel?.installed
      ? t('setup.speech.installed')
      : whisperModel?.size ? t('setup.speech.downloadSize', { size: formatModelSize(whisperModel.size) }) : '',
    'openai-asr': t('setup.speech.noLocalModel'),
  };

  return (
    <section className="mb-4">
      <fieldset disabled={disabled || !selected}>
        <legend className="mb-2 text-sm font-medium text-foreground">{t('setup.speech.label')}</legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {engines.map((engine) => (
            <label key={engine} className={cn('block', !disabled && selected && 'cursor-pointer')}>
              <input
                type="radio"
                name="setup-transcription-engine"
                value={engine}
                checked={selected === engine}
                onChange={() => choose(engine)}
                className="peer sr-only"
              />
              <span className={cn(
                'block h-full rounded-lg border px-3 py-2 peer-focus-visible:ring-2 peer-focus-visible:ring-ring',
                'bg-[var(--surface-raised)] text-sm',
                selected === engine ? 'border-foreground' : 'border-[var(--border-subtle)]',
              )}>
                <span className="block font-medium">{names[engine]}</span>
                <span className="block text-xs text-muted-foreground">{details[engine]}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {selected === 'openai-asr' && cloudFields && (
        <div className="mt-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-raised)] px-4 py-3">
          <Muted className="mb-2 text-xs">{t('setup.speech.cloudDisclosure')}</Muted>
          <OpenAiAsrFields {...cloudFields} disabled={disabled} compact />
        </div>
      )}
      {readError && (
        <div className="mt-2 flex items-center gap-2">
          <span role="alert" className="text-xs text-destructive">{readError}</span>
          <Button size="sm" variant="outline" onClick={retryRead} disabled={disabled}>
            {t('setup.retry')}
          </Button>
        </div>
      )}
      {readPending && (
        <Muted role="status" className="mt-2 text-xs">{t('setup.speech.loading')}</Muted>
      )}
      {preparing && <Muted role="status" className="mt-2 text-xs">{t('setup.speech.preparing')}</Muted>}
      {saveError && <p role="alert" className="mt-2 text-xs text-destructive">{saveError}</p>}
    </section>
  );
}
