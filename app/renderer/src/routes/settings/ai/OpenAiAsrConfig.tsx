import * as React from 'react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { t } from '@/i18n';
import { useOpenAiAsrConfig, useSetOpenAiAsrConfig, useSetOpenAiAsrKey } from '@/hooks/useModels';
import { COMPACT_BTN, COMPACT_INPUT } from '../primitives';

// Registry defaults, mirrored from src/config.py's _get_default_config. Clearing
// a field resets to these rather than persisting a blank value (the backend
// rejects a blank URL/model - see set_openai_asr_api_url / set_openai_asr_model).
export const DEFAULT_OPENAI_ASR_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_ASR_MODEL = 'whisper-1';

/**
 * Config sub-panel shown when the OpenAI-compatible cloud ASR engine is
 * active. The API URL + model round-trip through config.json; the API key is
 * held encrypted by the main process (safeStorage) and only its set/not-set
 * state is ever surfaced (`api_key_set`) - the value is never read back.
 */
export function OpenAiAsrConfig() {
  const config = useOpenAiAsrConfig();
  const setConfig = useSetOpenAiAsrConfig();
  const setKey = useSetOpenAiAsrKey();

  const [apiUrl, setApiUrl] = React.useState('');
  const [model, setModel] = React.useState('');
  const [apiKey, setApiKey] = React.useState('');
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const configSaveTail = React.useRef<Promise<unknown>>(Promise.resolve());
  const keySaveTail = React.useRef<Promise<unknown>>(Promise.resolve());
  const fieldEdits = React.useRef({ api_url: 0, model: 0 });
  const dirtyFields = React.useRef({ api_url: false, model: false });
  const committedFields = React.useRef({ api_url: DEFAULT_OPENAI_ASR_URL, model: DEFAULT_OPENAI_ASR_MODEL });
  const keyEdit = React.useRef(0);

  React.useEffect(() => {
    if (config.data) {
      committedFields.current = { api_url: config.data.api_url, model: config.data.model };
      if (!dirtyFields.current.api_url) setApiUrl(config.data.api_url);
      if (!dirtyFields.current.model) setModel(config.data.model);
    }
  }, [config.data?.api_url, config.data?.model]);

  const saveEndpointField = (field: 'api_url' | 'model', value: string) => {
    const edit = fieldEdits.current[field];
    // Preserve blur order even when a later edit returns to the cached value.
    const operation = configSaveTail.current
      .catch(() => undefined)
      .then(() => setConfig.mutateAsync({ [field]: value }));
    configSaveTail.current = operation;
    void operation
      .then((saved) => {
        committedFields.current[field] = saved[field] ?? (field === 'api_url' ? DEFAULT_OPENAI_ASR_URL : DEFAULT_OPENAI_ASR_MODEL);
        if (fieldEdits.current[field] !== edit) return;
        dirtyFields.current[field] = false;
        setSaveError(null);
        if (field === 'api_url') setApiUrl(saved.api_url ?? DEFAULT_OPENAI_ASR_URL);
        else setModel(saved.model ?? DEFAULT_OPENAI_ASR_MODEL);
      })
      .catch(() => {
        if (fieldEdits.current[field] !== edit) return;
        dirtyFields.current[field] = false;
        // The backend rejected or failed to save the edit. Restore the
        // displayed committed value instead of leaving a value that is not
        // actually active, especially important for an audio-upload endpoint.
        setSaveError(t('settings.ai.cloudAsr.saveSettingError'));
        if (field === 'api_url') setApiUrl(committedFields.current.api_url);
        else setModel(committedFields.current.model);
      });
  };

  const saveKey = (key: string) => {
    const edit = keyEdit.current;
    // Blur fires before a clicked Clear button. Serialize credential writes so
    // the later clear always commits after any replacement queued by blur.
    const operation = keySaveTail.current
      .catch(() => undefined)
      .then(() => setKey.mutateAsync(key));
    keySaveTail.current = operation;
    void operation
      .then(() => setSaveError(null))
      .catch(() => {
        setSaveError(t('settings.ai.cloudAsr.saveKeyError'));
      })
      .finally(() => {
        // Do not retain a plaintext credential in renderer state after either
        // outcome. The visible error is sufficient for retry.
        if (keyEdit.current === edit) setApiKey('');
      });
  };

  const editField = (field: OpenAiAsrField, value: string) => {
    if (field === 'key') {
      keyEdit.current += 1;
      setApiKey(value);
      return;
    }
    fieldEdits.current[field] += 1;
    dirtyFields.current[field] = true;
    if (field === 'api_url') setApiUrl(value);
    else setModel(value);
  };

  const saveEditedField = (field: OpenAiAsrField) => {
    if (field === 'key') {
      if (apiKey) saveKey(apiKey);
      return;
    }
    // Clearing a field restores its default. Blank values cannot be saved.
    const value = field === 'api_url' ? apiUrl : model;
    const next = value.trim() || (field === 'api_url' ? DEFAULT_OPENAI_ASR_URL : DEFAULT_OPENAI_ASR_MODEL);
    if (next !== value) {
      if (field === 'api_url') setApiUrl(next);
      else setModel(next);
    }
    if (dirtyFields.current[field] || next !== config.data?.[field]) saveEndpointField(field, next);
  };

  return (
    <div className="py-4" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
      <OpenAiAsrFields
        apiUrl={apiUrl}
        model={model}
        apiKey={apiKey}
        keySet={config.data?.api_key_set ?? false}
        onChange={editField}
        onBlur={saveEditedField}
        onClear={() => {
          keyEdit.current += 1;
          setApiKey('');
          saveKey('');
        }}
        error={saveError}
      />
    </div>
  );
}

type OpenAiAsrField = 'api_url' | 'model' | 'key';

export function OpenAiAsrFields({
  apiUrl,
  model,
  apiKey,
  keySet,
  onChange,
  onBlur,
  onClear,
  error,
  disabled,
  compact,
}: {
  apiUrl: string;
  model: string;
  apiKey: string;
  keySet: boolean;
  onChange: (field: OpenAiAsrField, value: string) => void;
  onBlur?: (field: OpenAiAsrField) => void;
  onClear?: () => void;
  error?: string | null;
  disabled?: boolean;
  compact?: boolean;
}) {
  const keyDescriptionId = React.useId();
  // #584: show the private-network restriction before saving an HTTP URL.
  const plainHttp = apiUrl.trim().toLowerCase().startsWith('http://');
  const keyDescription = keySet
    ? (onClear ? t('settings.ai.cloudAsr.keySavedDescription') : t('setup.speech.savedKey'))
    : t('settings.ai.cloudAsr.keyEmptyDescription');

  return (
    <div
      className={compact ? 'grid gap-x-4 gap-y-2 sm:grid-cols-[1.25fr_0.75fr_1fr]' : 'space-y-3'}
      data-testid="openai-asr-config"
    >
      <div>
        <label
          htmlFor="openai-asr-api-url"
          className="mb-1 block text-[12px] font-medium uppercase"
          style={{ letterSpacing: '0.06em', color: 'var(--fg-2)' }}
        >
          {t('settings.ai.cloudAsr.apiBaseUrlLabel')}
        </label>
        <Input
          id="openai-asr-api-url"
          value={apiUrl}
          onChange={(e) => onChange('api_url', e.target.value)}
          disabled={disabled}
          placeholder={t('settings.ai.cloudAsr.apiUrlPlaceholder')}
          onBlur={() => onBlur?.('api_url')}
          className={COMPACT_INPUT}
          aria-describedby={plainHttp ? 'openai-asr-api-url-http' : undefined}
        />
        {plainHttp && (
          <p id="openai-asr-api-url-http" className="mt-1 text-[11.5px]" style={{ color: 'var(--fg-muted)' }}>
            {t('settings.ai.cloudAsr.plainHttpHint')}
          </p>
        )}
      </div>
      <div>
        <label
          htmlFor="openai-asr-model"
          className="mb-1 block text-[12px] font-medium uppercase"
          style={{ letterSpacing: '0.06em', color: 'var(--fg-2)' }}
        >
          {t('settings.ai.cloudAsr.modelLabel')}
        </label>
        <Input
          id="openai-asr-model"
          value={model}
          onChange={(e) => onChange('model', e.target.value)}
          disabled={disabled}
          placeholder={t('settings.ai.cloudAsr.modelPlaceholder')}
          onBlur={() => onBlur?.('model')}
          className={COMPACT_INPUT}
        />
      </div>
      <div>
        <label
          htmlFor="openai-asr-api-key"
          className="mb-1 block text-[12px] font-medium uppercase"
          style={{ letterSpacing: '0.06em', color: 'var(--fg-2)' }}
        >
          {t('settings.ai.cloudAsr.apiKeyLabel')}
        </label>
        <div className="flex items-center gap-2">
          <Input
            id="openai-asr-api-key"
            type="password"
            value={apiKey}
            onChange={(e) => onChange('key', e.target.value)}
            disabled={disabled}
            placeholder={keySet ? '••••••••' : t('settings.ai.cloudAsr.apiKeyPlaceholder')}
            onBlur={() => onBlur?.('key')}
            className={cn(COMPACT_INPUT, 'flex-1')}
            aria-describedby={keyDescriptionId}
          />
          {keySet && onClear && (
            <Button
              variant="ghost"
              size="sm"
              className={COMPACT_BTN}
              onClick={onClear}
              disabled={disabled}
            >
              {t('settings.ai.cloudAsr.clearAction')}
            </Button>
          )}
        </div>
        {!compact && <div id={keyDescriptionId} className="mt-1 text-[11.5px] text-muted-foreground">{keyDescription}</div>}
        {error && <p role="alert" className="mt-1 text-[11.5px] text-destructive">{error}</p>}
      </div>
      {compact && <p id={keyDescriptionId} className="text-[11.5px] text-muted-foreground sm:col-span-3">{keyDescription}</p>}
    </div>
  );
}

export function CloudAsrConsentDialog(props: Pick<React.ComponentProps<typeof ConfirmDialog>, 'open' | 'onOpenChange' | 'onConfirm'>) {
  return (
    <ConfirmDialog
      title={t('settings.ai.cloudAsr.confirmTitle')}
      description={t('settings.ai.cloudAsr.confirmDescription')}
      confirmLabel={t('settings.ai.cloudAsr.confirmAction')}
      {...props}
    />
  );
}
