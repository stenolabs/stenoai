// LiteLLM gateway fields, shared by onboarding (routes/Setup.tsx) and
// Settings -> AI (CloudProviderConfig): gateway URL, optional virtual key, a
// model picker filled from the gateway's GET /v1/models (typing a name is the
// fallback when listing fails), and a test that sends one tiny completion.
//
// Everything is saved through the normal cloud settings: the URL as
// cloud_api_url (normalised to the /v1 base), the key through the encrypted
// cloud-key store, the model as the litellm entry of cloud_models.

import * as React from 'react';
import { Check, Loader2, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { t } from '@/i18n';
import { cn } from '@/lib/utils';
import { cloudErrorKind, gatewayHost, normalizeGatewayUrl } from '@/lib/cloudKeys';
import {
  aiKeys,
  useListCloudModels,
  useSetCloudApiKey,
  useSetCloudApiUrl,
  useSetCloudModel,
  useTestCloudApi,
} from '@/hooks/useAi';
import { COMPACT_BTN, COMPACT_INPUT } from '../primitives';

const TYPE_MODEL = '__type_model__';
const MAX_DETAIL = 200;

function shortDetail(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return message.length > MAX_DETAIL ? `${message.slice(0, MAX_DETAIL)}…` : message;
}

/** What a failed list or test means, in words. */
export function gatewayErrorMessage(err: unknown): string {
  const kind = cloudErrorKind(err);
  if (kind === 'invalid_key') return t('litellm.error.invalidKey');
  if (kind === 'no_credit') return t('litellm.error.noCredit');
  if (kind === 'network') return t('litellm.error.network');
  return t('litellm.error.unknown', { message: shortDetail(err) });
}

type ListState =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ok'; models: string[] }
  | { state: 'error'; message: string };

type TestState =
  | { state: 'idle' }
  | { state: 'testing' }
  | { state: 'ok'; url: string; key: string; model: string }
  | { state: 'error'; message: string };

export interface LiteLlmFieldsProps {
  /** 'setup' renders onboarding-sized fields; 'settings' the compact ones. */
  variant: 'setup' | 'settings';
  initialUrl?: string;
  initialModel?: string;
  /** A key is already stored (Settings): an empty key field keeps it. */
  keyStored?: boolean;
  /** Make litellm the configured cloud provider before anything is saved. */
  ensureProvider?: () => Promise<void>;
  /** The model that answered the last test, or null once anything changes. */
  onConnectedChange?: (model: string | null) => void;
}

export function LiteLlmFields({
  variant,
  initialUrl = '',
  initialModel = '',
  keyStored = false,
  ensureProvider,
  onConnectedChange,
}: LiteLlmFieldsProps) {
  const id = React.useId();
  const queryClient = useQueryClient();
  const setCloudUrl = useSetCloudApiUrl();
  const setCloudKey = useSetCloudApiKey();
  const setCloudModel = useSetCloudModel();
  const listModels = useListCloudModels();
  const testCloudApi = useTestCloudApi();

  const [url, setUrl] = React.useState(initialUrl);
  const [urlError, setUrlError] = React.useState('');
  const [key, setKey] = React.useState('');
  const [model, setModel] = React.useState(initialModel);
  const [typing, setTyping] = React.useState(false);
  const [list, setList] = React.useState<ListState>({ state: 'idle' });
  const [test, setTest] = React.useState<TestState>({ state: 'idle' });

  // Settings: follow the saved values when they load or change elsewhere
  // (adjusting state during render, not in an effect).
  const [seen, setSeen] = React.useState({ url: initialUrl, model: initialModel });
  if (seen.url !== initialUrl || seen.model !== initialModel) {
    setSeen({ url: initialUrl, model: initialModel });
    if (initialUrl && initialUrl !== seen.url) setUrl(initialUrl);
    if (initialModel && initialModel !== seen.model) setModel(initialModel);
  }

  const normalized = normalizeGatewayUrl(url);
  const trimmedKey = key.trim();
  const trimmedModel = model.trim();
  const connected =
    test.state === 'ok' && test.url === normalized && test.key === trimmedKey && test.model === trimmedModel;
  const connectedModel = connected ? trimmedModel : null;

  React.useEffect(() => {
    onConnectedChange?.(connectedModel);
  }, [connectedModel, onConnectedChange]);

  const models = list.state === 'ok' ? list.models : [];
  const showPicker = models.length > 0 && !typing;
  const busy = list.state === 'loading' || test.state === 'testing';
  const host = gatewayHost(url);

  /** Save provider + URL (+ key) and return the normalised base, or null. */
  const saveGateway = async (): Promise<string | null> => {
    const base = normalizeGatewayUrl(url);
    if (!base) {
      setUrlError(t('litellm.urlInvalid'));
      return null;
    }
    setUrlError('');
    setUrl(base);
    await ensureProvider?.();
    await setCloudUrl.mutateAsync(base);
    // Onboarding always writes the key, so an empty field clears a key saved
    // for another provider: a gateway must never receive someone else's key.
    // In Settings an empty field keeps the stored key (Remove key clears it).
    if (trimmedKey || variant === 'setup') await setCloudKey.mutateAsync(trimmedKey);
    return base;
  };

  const onLoadModels = async () => {
    setList({ state: 'loading' });
    try {
      if (!(await saveGateway())) {
        setList({ state: 'idle' });
        return;
      }
      const result = await listModels.mutateAsync();
      const listed = result.models ?? [];
      setList({ state: 'ok', models: listed });
      if (listed.length === 0) {
        setTyping(true);
      } else {
        setTyping(false);
        if (!listed.includes(trimmedModel)) setModel(listed[0]);
      }
    } catch (err) {
      const message =
        cloudErrorKind(err) === 'unknown'
          ? t('litellm.error.listFailed', { message: shortDetail(err) })
          : gatewayErrorMessage(err);
      setList({ state: 'error', message });
      setTyping(true);
    }
  };

  const onTest = async () => {
    if (!trimmedModel) {
      setTest({ state: 'error', message: t('litellm.chooseModel') });
      return;
    }
    setTest({ state: 'testing' });
    try {
      const base = await saveGateway();
      if (!base) {
        setTest({ state: 'idle' });
        return;
      }
      await setCloudModel.mutateAsync(trimmedModel);
      await testCloudApi.mutateAsync();
      void queryClient.invalidateQueries({ queryKey: aiKeys.provider() });
      setTest({ state: 'ok', url: base, key: trimmedKey, model: trimmedModel });
    } catch (err) {
      setTest({ state: 'error', message: gatewayErrorMessage(err) });
    }
  };

  const onRemoveKey = async () => {
    setKey('');
    await setCloudKey.mutateAsync('');
  };

  const onModelSelect = (next: string) => {
    if (next === TYPE_MODEL) {
      setTyping(true);
      return;
    }
    setModel(next);
    // Settings saves a pick straight away, like the other providers' pickers.
    if (variant === 'settings') setCloudModel.mutate(next);
  };

  const compact = variant === 'settings';
  const inputClass = compact ? COMPACT_INPUT : undefined;
  const buttonClass = compact ? COMPACT_BTN : undefined;
  const labelClass = compact
    ? 'mb-1 block text-[12px] font-medium uppercase tracking-[0.06em] text-[color:var(--fg-muted)]'
    : 'mb-1 block text-[12px] font-medium text-foreground';
  const hintClass = 'mt-1 text-[11.5px] text-muted-foreground';

  return (
    <div className="space-y-3" data-litellm-fields>
      <div>
        <label className={labelClass} htmlFor={`${id}-url`}>
          {t('litellm.urlLabel')}
        </label>
        <Input
          id={`${id}-url`}
          aria-describedby={`${id}-url-hint`}
          aria-invalid={urlError ? true : undefined}
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            if (urlError) setUrlError('');
          }}
          onBlur={() => {
            if (url.trim() && !normalizeGatewayUrl(url)) setUrlError(t('litellm.urlInvalid'));
          }}
          placeholder={t('litellm.urlPlaceholder')}
          autoComplete="off"
          spellCheck={false}
          className={inputClass}
        />
        <p id={`${id}-url-hint`} className={cn(hintClass, urlError && 'text-destructive')} data-litellm-url-hint>
          {urlError || t('litellm.urlHint')}
        </p>
      </div>

      <div>
        <label className={labelClass} htmlFor={`${id}-key`}>
          {t('litellm.keyLabel')}
        </label>
        <div className="flex items-center gap-2">
          <Input
            id={`${id}-key`}
            aria-describedby={`${id}-key-hint`}
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={keyStored ? t('litellm.keyStoredPlaceholder') : t('litellm.keyPlaceholder')}
            autoComplete="off"
            spellCheck={false}
            className={inputClass}
          />
          {compact && keyStored && !trimmedKey && (
            <Button variant="ghost" size="sm" className={buttonClass} onClick={() => void onRemoveKey()}>
              {t('litellm.removeKey')}
            </Button>
          )}
        </div>
        <p id={`${id}-key-hint`} className={hintClass}>
          {t('litellm.keyHint')}
        </p>
      </div>

      <div>
        <div className="mb-1 flex items-center justify-between gap-2">
          <label className={cn(labelClass, 'mb-0')} htmlFor={`${id}-model`}>
            {t('litellm.modelLabel')}
          </label>
          <Button
            variant="outline"
            size="sm"
            className={cn('h-7 px-2.5 text-[12px]', buttonClass)}
            onClick={() => void onLoadModels()}
            disabled={busy || !url.trim()}
          >
            {list.state === 'loading' && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
            {list.state === 'loading' ? t('litellm.loadingModels') : t('litellm.loadModels')}
          </Button>
        </div>
        {showPicker ? (
          <Select value={trimmedModel || undefined} onValueChange={onModelSelect}>
            <SelectTrigger id={`${id}-model`} className={cn('text-[13px]', compact ? COMPACT_INPUT : 'h-9')} data-litellm-model-select>
              <SelectValue placeholder={t('litellm.modelPlaceholder')} />
            </SelectTrigger>
            <SelectContent>
              {trimmedModel && !models.includes(trimmedModel) && <SelectItem value={trimmedModel}>{trimmedModel}</SelectItem>}
              {models.map((m) => (
                <SelectItem key={m} value={m}>
                  {m}
                </SelectItem>
              ))}
              <SelectItem value={TYPE_MODEL}>{t('litellm.typeModel')}</SelectItem>
            </SelectContent>
          </Select>
        ) : (
          <div className="flex items-center gap-2">
            <Input
              id={`${id}-model`}
              value={model}
              onChange={(e) => setModel(e.target.value)}
              onBlur={() => {
                if (variant === 'settings' && trimmedModel) setCloudModel.mutate(trimmedModel);
              }}
              placeholder={t('litellm.modelInputPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              className={inputClass}
              data-litellm-model-input
            />
            {models.length > 0 && (
              <Button variant="ghost" size="sm" className={buttonClass} onClick={() => setTyping(false)}>
                {t('settings.ai.cloud.pickFromList')}
              </Button>
            )}
          </div>
        )}
        <div className={cn(hintClass, 'min-h-[16px]')} role="status" data-litellm-list-status={list.state}>
          {list.state === 'ok'
            ? models.length > 0
              ? t('litellm.modelsLoaded', { count: models.length })
              : t('litellm.noModels')
            : list.state === 'error'
              ? `${list.message} ${t('litellm.typeInstead')}`
              : null}
        </div>
        <p className={hintClass}>
          {host ? t('litellm.privacy', { host }) : t('litellm.privacyNoHost')}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant={compact ? 'outline' : 'secondary'}
          size="sm"
          className={buttonClass}
          onClick={() => void onTest()}
          disabled={busy || !url.trim()}
        >
          {test.state === 'testing' ? t('settings.ai.testing') : t('settings.ai.testConnection')}
        </Button>
        <span role="status" className="min-h-[18px] text-[12px]" data-litellm-test-status={connected ? 'ok' : test.state}>
          {connected ? (
            <span className="inline-flex items-center gap-1.5 text-foreground">
              <Check className="size-3.5" aria-hidden="true" />
              {t('litellm.connected', { model: trimmedModel })}
            </span>
          ) : test.state === 'error' ? (
            <span className="inline-flex items-center gap-1.5 text-destructive">
              <X className="size-3.5 shrink-0" aria-hidden="true" />
              {test.message}
            </span>
          ) : test.state === 'testing' ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              {t('litellm.testing')}
            </span>
          ) : null}
        </span>
      </div>
    </div>
  );
}
