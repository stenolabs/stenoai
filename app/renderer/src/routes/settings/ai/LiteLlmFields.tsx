// LiteLLM gateway fields, shared by onboarding (routes/Setup.tsx) and
// Settings -> AI (CloudProviderConfig): gateway URL, optional virtual key, a
// model picker filled from the gateway's GET /v1/models (typing a name is the
// fallback when listing fails), and a test that sends one tiny completion.
//
// Everything is saved through the normal cloud settings: the URL as
// litellm_api_url (normalised to the /v1 base), the key through the encrypted
// cloud-key store, the model as the litellm entry of cloud_models.

import * as React from 'react';
import { Check, Loader2, X } from 'lucide-react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { t } from '@/i18n';
import { cn } from '@/lib/utils';
import { cloudErrorKind, gatewayHost, normalizeGatewayUrl } from '@/lib/cloudKeys';
import { ResultError } from '@/lib/result';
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

const isServiceChanged = (err: unknown) => err instanceof ResultError && err.code === 'service_changed';

function urlErrorMessage(err: unknown): string {
  const code = err instanceof ResultError ? err.code : undefined;
  if (code === 'insecure_url') return t('litellm.urlInsecure');
  if (code === 'invalid_url') return t('litellm.urlInvalid');
  return t('litellm.urlSaveError');
}

/** What a failed list or test means, in words. */
export function gatewayErrorMessage(err: unknown): string {
  if (isServiceChanged(err)) return t('settings.ai.cloud.keyServiceChanged');
  const kind = cloudErrorKind(err);
  if (kind === 'invalid_key') return t('litellm.error.invalidKey');
  if (kind === 'no_credit') return t('litellm.error.noCredit');
  if (kind === 'network') return t('litellm.error.network');
  return t('litellm.error.unknown', { message: shortDetail(err) });
}

// Shared by every opening of these fields, so that what one of them still has
// to save (or remove) never lands on top of what a later one saved.
const saveQueues = new WeakMap<QueryClient, Promise<unknown>>();
// The address asked for last while its save is still waiting or running. Until
// then it, not the stored one, is what the fields show and compare with.
const pendingUrls = new WeakMap<QueryClient, { url: string }>();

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
  /** Make litellm the configured cloud provider before anything is saved.
   *  `isOpen`: whether these fields are still there, for a choice that has to wait. */
  ensureProvider?: (isOpen: () => boolean) => Promise<void>;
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

  const [url, setUrl] = React.useState(() => pendingUrls.get(queryClient)?.url ?? initialUrl);
  // Typed in and not saved yet.
  const [urlTouched, setUrlTouched] = React.useState(false);
  const [urlError, setUrlError] = React.useState('');
  const [key, setKey] = React.useState('');
  const [keyError, setKeyError] = React.useState('');
  const [model, setModel] = React.useState(initialModel);
  const [typing, setTyping] = React.useState(false);
  const [list, setList] = React.useState<ListState>({ state: 'idle' });
  const [test, setTest] = React.useState<TestState>({ state: 'idle' });

  // Settings: follow the saved values when they load or change elsewhere
  // (adjusting state during render, not in an effect).
  const [seen, setSeen] = React.useState({ url: initialUrl, model: initialModel });
  if (seen.url !== initialUrl || seen.model !== initialModel) {
    setSeen({ url: initialUrl, model: initialModel });
    // Text typed meanwhile stays, and so does an address that waits to be
    // saved or that a typed key is meant for.
    const keep = urlTouched || pendingUrls.has(queryClient) || key.trim() !== '';
    if (url.trim() === '' || (url === seen.url && !keep)) setUrl(initialUrl);
    if (model.trim() === '' || model === seen.model) setModel(initialModel);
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

  // Saves run one after another, so an address is stored before the key and
  // the model meant for it. Each names the gateway it is for, so one that was
  // asked for finishes even when these fields are gone by then. Only choosing
  // the service, loading and testing end with them.
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const enqueue = <T,>(work: () => Promise<T>): Promise<T> => {
    const result = (saveQueues.get(queryClient) ?? Promise.resolve()).then(work);
    saveQueues.set(queryClient, result.catch(() => {}));
    return result;
  };
  /** Queue work that saves the address in the field, and remember it until then. */
  const enqueueGateway = <T,>(work: () => Promise<T>): Promise<T> => {
    if (!normalized) return enqueue(work);
    const pending = { url: normalized };
    pendingUrls.set(queryClient, pending);
    return enqueue(work).finally(() => {
      if (pendingUrls.get(queryClient) === pending) pendingUrls.delete(queryClient);
    });
  };
  // Counts edits of the address and the key: an answer that was asked for with
  // earlier ones is dropped.
  const edits = React.useRef(0);
  // Counts edits of the model, so a list that arrives later leaves them alone.
  const modelEdits = React.useRef(0);
  // The typed key, with the gateway it was first sent to: it goes to no other.
  // Typing starts a new one, and a save that waits keeps the one it was asked for.
  const typedKey = React.useRef<{ origin: string | null }>({ origin: null });

  /** Save provider, address and a typed key; the saved address, or null when it was refused.
   *  `asked` is what `edits` was when the save was asked for, which can be long before it runs. */
  const saveGateway = async (entry: { origin: string | null }, asked: number): Promise<string | null> => {
    // Setup saves only while it is open; there is no saving on leaving a field.
    if (!mounted.current && variant === 'setup') return null;
    const base = normalizeGatewayUrl(url);
    if (!base) {
      setUrlError(t('litellm.urlInvalid'));
      return null;
    }
    setUrlError('');
    setKeyError('');
    await ensureProvider?.(() => mounted.current);
    if (!mounted.current && variant === 'setup') return null;
    let saved = base;
    try {
      const result = await setCloudUrl.mutateAsync({ url: base, provider: 'litellm' });
      saved = result.cloud_api_url || base;
    } catch (err) {
      setUrlError(urlErrorMessage(err));
      return null;
    }
    if (edits.current === asked) {
      setUrl(saved);
      setUrlTouched(false);
    }
    // An empty field keeps a key stored for this gateway (Remove key clears it).
    if (trimmedKey) {
      const origin = new URL(saved).origin;
      if (entry.origin && entry.origin !== origin) {
        if (entry === typedKey.current) {
          setKey('');
          setKeyError(t('litellm.keyForOtherGateway'));
        }
        return null;
      }
      entry.origin = origin;
      await setCloudKey.mutateAsync({ key: trimmedKey, service: { provider: 'litellm', url: saved } });
    }
    return mounted.current ? saved : null;
  };

  // Settings saves on leaving a field, like the other services' fields.
  const saveOnBlur = () => {
    if (variant !== 'settings' || !url.trim()) return;
    if (normalized === (pendingUrls.get(queryClient)?.url ?? initialUrl) && !trimmedKey) {
      setUrlTouched(false);
      return;
    }
    const entry = typedKey.current;
    const asked = edits.current;
    void enqueueGateway(() => saveGateway(entry, asked)).catch((err) => setKeyError(gatewayErrorMessage(err)));
  };

  const saveModel = (next: string) => {
    if (variant !== 'settings' || !next) return;
    void enqueue(() => setCloudModel.mutateAsync({ model: next, provider: 'litellm' })).catch(() => {});
  };

  const onLoadModels = async () => {
    const started = edits.current;
    const modelStarted = modelEdits.current;
    const entry = typedKey.current;
    setList({ state: 'loading' });
    try {
      const result = await enqueueGateway(async () => ((await saveGateway(entry, started)) && mounted.current ? listModels.mutateAsync() : null));
      if (!result || !mounted.current || edits.current !== started) {
        setList({ state: 'idle' });
        return;
      }
      const listed = result.models ?? [];
      setList({ state: 'ok', models: listed });
      if (listed.length === 0 || modelEdits.current !== modelStarted) {
        setTyping(true);
      } else {
        setTyping(false);
        if (!listed.includes(trimmedModel)) {
          setModel(listed[0]);
          saveModel(listed[0]);
        }
      }
    } catch (err) {
      if (edits.current !== started) {
        setList({ state: 'idle' });
        return;
      }
      const message =
        cloudErrorKind(err) === 'unknown' && !isServiceChanged(err)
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
    const started = edits.current;
    const entry = typedKey.current;
    setTest({ state: 'testing' });
    try {
      const base = await enqueueGateway(async () => {
        const saved = await saveGateway(entry, started);
        if (!saved) return null;
        await setCloudModel.mutateAsync({ model: trimmedModel, provider: 'litellm' });
        if (!mounted.current) return null;
        await testCloudApi.mutateAsync();
        return saved;
      });
      if (!base || edits.current !== started) {
        setTest({ state: 'idle' });
        return;
      }
      void queryClient.invalidateQueries({ queryKey: aiKeys.provider() });
      setTest({ state: 'ok', url: base, key: trimmedKey, model: trimmedModel });
    } catch (err) {
      setTest(edits.current === started ? { state: 'error', message: gatewayErrorMessage(err) } : { state: 'idle' });
    }
  };

  const onRemoveKey = async () => {
    edits.current += 1;
    typedKey.current = { origin: null };
    setKey('');
    setList({ state: 'idle' });
    setKeyError('');
    setTest({ state: 'idle' });
    try {
      // The stored key belongs to the saved address, whatever is typed by now.
      await enqueue(() => setCloudKey.mutateAsync({ key: '', service: { provider: 'litellm', url: initialUrl } }));
    } catch (err) {
      setKeyError(isServiceChanged(err) ? gatewayErrorMessage(err) : t('litellm.removeKeyError'));
    }
  };

  const onModelSelect = (next: string) => {
    if (next === TYPE_MODEL) {
      setTyping(true);
      return;
    }
    modelEdits.current += 1;
    setModel(next);
    // Settings saves a pick straight away, like the other providers' pickers.
    saveModel(next);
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
            edits.current += 1;
            setUrl(e.target.value);
            setUrlTouched(true);
            // The models belong to the address they were loaded from.
            setList({ state: 'idle' });
            if (urlError) setUrlError('');
          }}
          onBlur={() => {
            if (url.trim() && !normalized) setUrlError(t('litellm.urlInvalid'));
            else saveOnBlur();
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
            onChange={(e) => {
              edits.current += 1;
              typedKey.current = { origin: null };
              setKey(e.target.value);
              // A key decides which models a gateway lists.
              setList({ state: 'idle' });
              if (keyError) setKeyError('');
            }}
            onBlur={() => {
              if (trimmedKey) saveOnBlur();
            }}
            aria-invalid={keyError ? true : undefined}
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
        <p id={`${id}-key-hint`} className={cn(hintClass, keyError && 'text-destructive')} role={keyError ? 'alert' : undefined}>
          {keyError || t('litellm.keyHint')}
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
              onChange={(e) => {
                modelEdits.current += 1;
                setModel(e.target.value);
              }}
              onBlur={() => {
                saveModel(trimmedModel);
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
