import * as React from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  ipc,
  type DiarizationEngine,
  type ListedModel,
  type TranscriptionEngine,
  type ParakeetPullProgressEvent,
  type SpeakerModelsProgressEvent,
} from '@/lib/ipc';
import { unwrap } from '@/lib/result';
import { aiKeys, useAiProvider } from '@/hooks/useAi';
import { speakerModelsStatusKey } from '@/hooks/useSpeakerModels';
import { PARAKEET_LANGUAGE_CODES } from '@/lib/transcription-languages';

export const modelsKeys = {
  all: ['models'] as const,
  list: () => [...modelsKeys.all, 'list'] as const,
  current: () => [...modelsKeys.all, 'current'] as const,
  ollama: () => [...modelsKeys.all, 'ollama'] as const,
  // Choosing a model ends "set up notes later", so it sits under the
  // models key that every choice refreshes.
  summariesDeferred: () => [...modelsKeys.all, 'summariesDeferred'] as const,
};

export const whisperKeys = {
  all: ['whisperModels'] as const,
  list: () => [...whisperKeys.all, 'list'] as const,
};

export const parakeetKeys = {
  all: ['parakeetModels'] as const,
  list: () => [...parakeetKeys.all, 'list'] as const,
  status: () => [...parakeetKeys.all, 'status'] as const,
};

export const transcriptionEngineKeys = {
  all: ['transcriptionEngine'] as const,
  current: () => [...transcriptionEngineKeys.all, 'current'] as const,
};

export const diarizationEngineKeys = {
  all: ['diarizationEngine'] as const,
  current: () => [...diarizationEngineKeys.all, 'current'] as const,
  // Under the shared speaker-models status prefix, so onboarding's
  // invalidation after its download also refreshes Settings.
  models: (engine: DiarizationEngine) => [...speakerModelsStatusKey, engine] as const,
};

export const openaiAsrKeys = {
  all: ['openaiAsrConfig'] as const,
  config: () => [...openaiAsrKeys.all, 'config'] as const,
};

function parseSizeGb(size?: string): number | undefined {
  if (!size) return undefined;
  const match = size.match(/^([\d.]+)\s*(GB|MB|KB|B)?$/i);
  if (!match) return undefined;
  const value = parseFloat(match[1]);
  const unit = (match[2] ?? 'B').toUpperCase();
  if (unit === 'GB') return value;
  if (unit === 'MB') return value / 1024;
  if (unit === 'KB') return value / (1024 * 1024);
  return value / (1024 * 1024 * 1024);
}

export function useModels() {
  return useQuery({
    queryKey: modelsKeys.list(),
    queryFn: async (): Promise<{
      models: ListedModel[];
      current: string;
      provider: string;
      totalRamGb?: number;
    }> => {
      const raw = unwrap(await ipc().models.list());
      const models: ListedModel[] = Object.entries(raw.supported_models).map(([id, info]) => ({
        name: id,
        displayName: info.name,
        size_gb: parseSizeGb(info.size),
        installed: info.installed ?? false,
        current: id === raw.current_model,
        deprecated: info.deprecated,
        description: info.description,
        speed: info.speed,
        quality: info.quality,
        mlxTag: info.mlx_tag,
        mlxInstalled: info.mlx_installed,
        mlxSizeGb: parseSizeGb(info.mlx_size),
        ggufInstalled: info.gguf_installed,
        unusedMlxTag: info.unused_mlx_tag,
        unusedMlxSizeGb: parseSizeGb(info.unused_mlx_size),
      }));
      return { models, current: raw.current_model, provider: raw.provider, totalRamGb: raw.total_ram_gb };
    },
  });
}

export function useCurrentModel() {
  return useQuery({
    queryKey: modelsKeys.current(),
    queryFn: async () => unwrap(await ipc().models.getCurrent()).model,
  });
}

export function useOllamaStatus() {
  return useQuery({
    queryKey: modelsKeys.ollama(),
    queryFn: async () => unwrap(await ipc().models.checkOllama()),
  });
}

// The model a running Ollama download selects when it completes. Shared by
// every mount of usePullModel and cleared by useSetCurrentModel, so the
// latest choice wins and the selection does not depend on Settings staying
// open. `name` is the canonical GGUF id -- what models.set() must receive once
// the pull succeeds. `pullTarget` is what was actually requested from Ollama,
// which on Apple Silicon is the NVFP4 sibling (see pullAndSelect below) -- IPC
// progress/completion events report THAT string, so matching against it (not
// `name`) is what lets this resolve correctly.
const ollamaSelect: { pending: { name: string; pullTarget: string } | null } = {
  pending: null,
};

// Hands out the pending selection for `pullTarget` once: the completion event
// and the pull request both report the outcome, and only one may apply it.
function takeOllamaSelect(pullTarget: string) {
  const pending = ollamaSelect.pending;
  if (pending?.pullTarget !== pullTarget) return null;
  ollamaSelect.pending = null;
  return pending;
}

// Every models.set() is its own backend process, so a choice made while a
// completed download is still being saved could be written first and then
// overwritten. Saving one at a time keeps the latest choice last.
let lastModelWrite: Promise<unknown> = Promise.resolve();

function saveSummaryModel(name: string) {
  const write = lastModelWrite.then(() => ipc().models.set(name));
  lastModelWrite = write.catch(() => {});
  return write;
}

/** Whether notes were left to be set up later in first-run setup. */
export function useSummariesDeferred() {
  return useQuery({
    queryKey: modelsKeys.summariesDeferred(),
    queryFn: async () => unwrap(await ipc().settings.getSummariesDeferred()).summaries_deferred,
  });
}

/**
 * "Set up notes later" was chosen and the local provider is still the active
 * one: no model may answer or be downloaded until one is chosen in Settings,
 * so chat would fail every question. Any other provider answers as usual.
 */
export function useLocalAiNotSetUp(): boolean {
  const deferred = useSummariesDeferred().data === true;
  const provider = useAiProvider({ enabled: deferred });
  return deferred && provider.data?.ai_provider === 'local';
}

export function useSetCurrentModel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => unwrap(await saveSummaryModel(name)),
    onMutate: async (name) => {
      // Before the first await, so a download completing now cannot undo this.
      ollamaSelect.pending = null;
      await qc.cancelQueries({ queryKey: modelsKeys.current() });
      const previous = qc.getQueryData(modelsKeys.current());
      qc.setQueryData(modelsKeys.current(), name);
      return { previous };
    },
    onError: (_err, _name, ctx) => {
      if (ctx?.previous !== undefined) qc.setQueryData(modelsKeys.current(), ctx.previous);
    },
    onSettled: () => {
      // The chat model indicator reads the model from the provider query.
      void qc.invalidateQueries({ queryKey: aiKeys.provider() });
      return qc.invalidateQueries({ queryKey: modelsKeys.all });
    },
  });
}

// Shared by usePullModel and useSwitchToFasterBuild: both parse the same
// "<status> <pct>% (<completed>/<total>)" progress string (see pull_model's
// print format in simple_recorder.py) into a live bytes/sec figure, keyed by
// model so multiple downloads can be tracked independently.
function useByteRateTracker() {
  const [bytesPerSecond, setBytesPerSecond] = React.useState<Record<string, number>>({});
  const rateSamplesRef = React.useRef<Record<string, { bytes: number; at: number }>>({});

  const sample = React.useCallback((model: string, progress: string) => {
    const byteMatch = progress.match(/\((\d+)\/(\d+)\)/);
    if (!byteMatch) return;
    const completed = Number(byteMatch[1]);
    const now = Date.now();
    const prevSample = rateSamplesRef.current[model];
    if (prevSample && now > prevSample.at && completed >= prevSample.bytes) {
      const rate = (completed - prevSample.bytes) / ((now - prevSample.at) / 1000);
      setBytesPerSecond((prev) => ({ ...prev, [model]: rate }));
    }
    rateSamplesRef.current[model] = { bytes: completed, at: now };
  }, []);

  const drop = React.useCallback((model: string) => {
    delete rateSamplesRef.current[model];
    setBytesPerSecond((prev) => {
      const { [model]: _drop, ...rest } = prev;
      return rest;
    });
  }, []);

  return { bytesPerSecond, sample, drop };
}

export function usePullModel() {
  const qc = useQueryClient();
  const [progress, setProgress] = React.useState<Record<string, string>>({});
  const inFlightPullsRef = React.useRef(new Set<string>());
  const { bytesPerSecond, sample, drop } = useByteRateTracker();

  React.useEffect(() => {
    const offProgress = ipc().on.modelPullProgress(({ model, progress: p }) => {
      setProgress((prev) => ({ ...prev, [model]: p }));
      sample(model, p);
    });
    const offComplete = ipc().on.modelPullComplete(async ({ model, success }) => {
      setProgress((prev) => {
        const { [model]: _drop, ...rest } = prev;
        return rest;
      });
      drop(model);
      // Clear the pending selection on ANY outcome for its own pullTarget, not
      // just success -- modelPullComplete is a global event with no per-hook
      // filtering, so a stale selection left behind by a cancelled/failed pull
      // could otherwise be matched later by an unrelated pull of the same tag
      // (e.g. a "switch to faster build" for the same model), silently calling
      // models.set() for a selection change nothing asked for.
      const pending = takeOllamaSelect(model);
      if (pending && success) {
        await saveSummaryModel(pending.name);
        void qc.invalidateQueries({ queryKey: aiKeys.provider() });
      }
      qc.invalidateQueries({ queryKey: modelsKeys.all });
    });
    return () => {
      offProgress();
      offComplete();
    };
  }, [qc, sample, drop]);

  // `pullTarget` defaults to `name` (the pre-existing behavior) for callers
  // that don't need MLX resolution (e.g. off Apple Silicon, or no MLX
  // equivalent exists for this model).
  const pullAndSelect = async ({ name, pullTarget }: { name: string; pullTarget: string }) => {
    // A second request for a tag already being pulled (a double-click before
    // the button disables) is refused by main. Its failure must not drop the
    // selection the first, still-running pull will apply on completion.
    // The selection always follows the latest request, a duplicate included:
    // after A, B, A the running pull of A is what the user chose last.
    const duplicate = inFlightPullsRef.current.has(pullTarget);
    ollamaSelect.pending = { name, pullTarget };
    if (!duplicate) inFlightPullsRef.current.add(pullTarget);
    try {
      unwrap(await ipc().models.pull(pullTarget));
      // Still pending means no mounted hook heard the completion event
      // (Settings is closed), so the request that started the pull applies it.
      const pending = takeOllamaSelect(pullTarget);
      if (pending) {
        await saveSummaryModel(pending.name);
        // The chat model indicator reads the model from this query.
        void qc.invalidateQueries({ queryKey: aiKeys.provider() });
      }
      void qc.invalidateQueries({ queryKey: modelsKeys.all });
    } catch (err) {
      // main's refusal of a duplicate means a pull of this tag is running,
      // started by an earlier mount of this hook (Settings was left and
      // reopened); that pull still completes, so keep the selection for it.
      const refusedAsDuplicate =
        err instanceof Error && /already in progress/i.test(err.message);
      if (!duplicate && !refusedAsDuplicate) takeOllamaSelect(pullTarget);
      throw err;
    } finally {
      if (!duplicate) inFlightPullsRef.current.delete(pullTarget);
    }
  };

  const mutation = useMutation({
    mutationFn: pullAndSelect,
  });

  const cancel = (pullTarget: string) => {
    void ipc().models.cancelPull(pullTarget);
  };

  return { ...mutation, progress, bytesPerSecond, cancel };
}

// ---------------------------------------------------------------------------
// "Switch to faster build" -- pulls a model's NVFP4/MLX sibling, smoke-tests
// it, and (on success) leaves it to the caller to offer deleting the old
// GGUF tag. Deliberately does NOT call models.set() -- config.json already
// points at the canonical GGUF id, and src/summarizer.py resolves it to the
// MLX tag at runtime on Apple Silicon. See docs/superpowers/specs/
// 2026-07-01-ollama-mlx-tag-adoption-design.md.
// ---------------------------------------------------------------------------

export type SwitchToFasterBuildState = 'idle' | 'pulling' | 'verifying' | 'done' | 'error';

export function useSwitchToFasterBuild(onVerified?: (mlxTag: string) => void) {
  const qc = useQueryClient();
  const [state, setState] = React.useState<SwitchToFasterBuildState>('idle');
  const [error, setError] = React.useState<string | null>(null);
  const [activeTag, setActiveTag] = React.useState<string | null>(null);
  const [progress, setProgress] = React.useState<Record<string, string>>({});

  // activeTag is mirrored into a ref so the event listeners below (subscribed
  // exactly once, on mount) always read the CURRENT tag rather than the value
  // captured when the effect last ran. Without this, switchTo() below sets
  // activeTag and immediately fires the pull in the same tick; a completion
  // event racing the effect's re-subscription (before React has committed the
  // new activeTag into this closure) would otherwise be silently dropped by
  // the `model !== activeTag` check.
  const activeTagRef = React.useRef<string | null>(null);
  const onVerifiedRef = React.useRef(onVerified);
  const mountedRef = React.useRef(true);
  React.useLayoutEffect(() => {
    onVerifiedRef.current = onVerified;
  });
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const rate = useByteRateTracker();

  // Shared by the live model-pull-complete listener and the on-mount
  // rehydration effect below -- both need to react identically to a pull's
  // terminal outcome (drop progress tracking, verify on success, surface the
  // error otherwise), the only difference being whether the outcome arrived
  // as a live event or was discovered after the fact via getActivePulls().
  // Only closes over stable setters/refs, so it's safe for the once-run
  // effects to capture the copy from their first render.
  const handlePullOutcome = async (
    model: string,
    success: boolean,
    pullError?: string,
    cancelled?: boolean,
  ) => {
    setProgress((prev) => {
      const { [model]: _drop, ...rest } = prev;
      return rest;
    });
    rate.drop(model);
    if (cancelled) {
      // A user-initiated cancel isn't a failure -- go back to the plain
      // "Switch to faster build" prompt rather than an error state.
      ipc().models.ackPullComplete(model);
      setState('idle');
      setError(null);
      setActiveTag(null);
      activeTagRef.current = null;
      return;
    }
    if (!success) {
      ipc().models.ackPullComplete(model);
      setState('error');
      setError(pullError ?? 'Failed to download the faster build.');
      return;
    }
    setState('verifying');
    const verifyResult = await ipc().models.verify(model);
    if (!mountedRef.current) return;
    // Deferred until after verify (not right after the download) so that
    // navigating away mid-verify and back replays this whole outcome --
    // including a redundant but harmless re-verify -- on the new mount,
    // instead of the completedPulls entry already being consumed and the
    // "offer to delete the old build" (onVerified) never firing for anyone.
    ipc().models.ackPullComplete(model);
    if (verifyResult.success) {
      setState('done');
      qc.invalidateQueries({ queryKey: modelsKeys.all });
      onVerifiedRef.current?.(model);
    } else {
      setState('error');
      setError(verifyResult.error ?? "Couldn't verify the faster build.");
    }
  };

  React.useEffect(() => {
    const offProgress = ipc().on.modelPullProgress(({ model, progress: p }) => {
      setProgress((prev) => ({ ...prev, [model]: p }));
      rate.sample(model, p);
    });
    const offComplete = ipc().on.modelPullComplete(({ model, success, error: pullError, cancelled: wasCancelled }) => {
      if (model !== activeTagRef.current) return;
      void handlePullOutcome(model, success, pullError, wasCancelled);
    });
    return () => {
      offProgress();
      offComplete();
    };
    // Empty deps: subscribe once. activeTagRef (not activeTag state) is what
    // the listeners consult, so they never need to be re-subscribed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // On mount, ask the main process whether a switch-to-faster-build download
  // is already running from before this component (re)mounted -- e.g. the
  // user navigated away from Settings and back. The download itself lives in
  // the main process and keeps going regardless of what the renderer does;
  // without this rehydration, the UI would show "Switch to faster build" as
  // if nothing were happening until the user clicked it again. Filtered to
  // "-nvfp4" tags so a regular (non-faster-build) model download in progress
  // elsewhere in the app isn't mistaken for one of ours.
  React.useEffect(() => {
    let cancelled = false;
    void ipc()
      .models.getActivePulls()
      .then((pulls) => {
        if (cancelled) return;
        const activeEntry = Object.entries(pulls).find(([model]) => model.endsWith('-nvfp4'));
        if (!activeEntry) return;
        const [model, entry] = activeEntry;
        setActiveTag(model);
        activeTagRef.current = model;
        if (entry.done) {
          // The pull finished while this component was unmounted (e.g. the
          // user navigated away from Settings mid-download), so the live
          // model-pull-complete listener never ran for it. Replay the same
          // outcome handling now instead of showing "Switch to faster
          // build" as if nothing had happened.
          void handlePullOutcome(model, Boolean(entry.success), entry.error, entry.cancelled);
          return;
        }
        setState('pulling');
        const progressValue = entry.progress ?? '';
        setProgress((prev) => ({ ...prev, [model]: progressValue }));
        rate.sample(model, progressValue);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const switchTo = (mlxTag: string) => {
    setState('pulling');
    setError(null);
    setActiveTag(mlxTag);
    activeTagRef.current = mlxTag;
    void ipc().models.pull(mlxTag);
  };

  const reset = () => {
    setState('idle');
    setError(null);
    setActiveTag(null);
    activeTagRef.current = null;
  };

  // Only meaningful while state === 'pulling' -- the actual state reset
  // happens when the resulting model-pull-complete(cancelled: true) event
  // arrives via handlePullOutcome, not optimistically here.
  const cancel = () => {
    if (!activeTagRef.current) return;
    void ipc().models.cancelPull(activeTagRef.current);
  };

  return {
    state,
    error,
    activeTag,
    progress: activeTag ? progress[activeTag] : undefined,
    bytesPerSecond: activeTag ? rate.bytesPerSecond[activeTag] : undefined,
    switchTo,
    reset,
    cancel,
  };
}

export function useDeleteModel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (tag: string) => {
      const result = await ipc().models.delete(tag);
      if (!result.success) throw new Error(result.error ?? 'Failed to delete the old build.');
      return result;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: modelsKeys.all }),
  });
}

// ---------------------------------------------------------------------------
// Whisper models (mirrors the Ollama pattern above)
// ---------------------------------------------------------------------------

/** A single-language Whisper fine-tune, used in place of the main model for
 *  recordings in `language` (see LANGUAGE_WHISPER_MODELS in
 *  src/whisper_models.py). */
export interface LanguageModel {
  name: string;
  displayName: string;
  language: string;
  size_gb?: number;
  installed: boolean;
}

export function useWhisperModels() {
  return useQuery({
    queryKey: whisperKeys.list(),
    queryFn: async (): Promise<{
      models: ListedModel[];
      current: string;
      languageModels: LanguageModel[];
      languageModelsEnabled: boolean;
    }> => {
      const raw = unwrap(await ipc().whisperModels.list());
      const models: ListedModel[] = Object.entries(raw.supported_models).map(([id, info]) => ({
        name: id,
        displayName: info.name,
        size_gb: parseSizeGb(info.size),
        installed: info.installed ?? false,
        current: id === raw.current_model,
        deprecated: info.deprecated,
        description: info.description,
        speed: info.speed,
        quality: info.quality,
      }));
      const languageModels: LanguageModel[] = Object.entries(raw.language_models ?? {}).map(
        ([id, info]) => ({
          name: id,
          displayName: info.name,
          language: info.language,
          size_gb: parseSizeGb(info.size),
          installed: info.installed,
        }),
      );
      return {
        models,
        current: raw.current_model,
        languageModels,
        languageModelsEnabled: raw.language_models_enabled ?? true,
      };
    },
  });
}

export function useSetLanguageModelsEnabled() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (enabled: boolean) =>
      unwrap(await ipc().whisperModels.setLanguageModelsEnabled(enabled)),
    onSuccess: () => qc.invalidateQueries({ queryKey: whisperKeys.all }),
  });
}

/**
 * Download a language model and switch language models on. Unlike
 * usePullWhisperModel this never touches the main model or the engine: the
 * language model only stands in for recordings in its own language. Progress
 * arrives on the same whisper-pull-* channels, keyed by model name.
 */
export function usePullLanguageModel() {
  const qc = useQueryClient();
  const whisper = useWhisperModels();
  // A string, so the rehydrate effect below runs once per mount rather than
  // on every refetch.
  const languageModelKey = whisper.data?.languageModels.map((m) => m.name).join('\n') ?? '';
  const [progress, setProgress] = React.useState<Record<string, string>>({});

  React.useEffect(() => {
    const offProgress = ipc().on.whisperPullProgress(({ model, progress: p }) => {
      setProgress((prev) => ({ ...prev, [model]: p }));
    });
    const offComplete = ipc().on.whisperPullComplete(({ model }) => {
      setProgress((prev) => {
        const { [model]: _drop, ...rest } = prev;
        return rest;
      });
    });
    return () => {
      offProgress();
      offComplete();
    };
  }, []);

  const mutation = useMutation({
    mutationFn: async ({ name, rejoined }: { name: string; rejoined: boolean }) => {
      unwrap(await ipc().whisperModels.pull(name));
      // A rejoined pull leaves the re-enable to the call that started the
      // download, so switching the model off in between isn't undone.
      if (rejoined) return;
      // Re-enable in case the user had switched language models off before.
      // Best-effort: the model is installed either way, and the switch shows
      // the persisted state once the list refetches.
      try {
        unwrap(await ipc().whisperModels.setLanguageModelsEnabled(true));
      } catch {
        // Leave the switch to report the saved value.
      }
    },
    onSettled: () => qc.invalidateQueries({ queryKey: whisperKeys.all }),
  });

  // A download started before Settings unmounted is still running in the
  // main process. Rejoin it (pull-whisper-model returns the in-flight
  // promise instead of starting a second download) so the row shows its
  // progress rather than offering Download again.
  const { mutate } = mutation;
  React.useEffect(() => {
    if (!languageModelKey) return;
    const names = new Set(languageModelKey.split('\n'));
    let cancelled = false;
    void ipc()
      .whisperModels.activePulls()
      .then((active) => {
        if (cancelled || !active || typeof active !== 'object') return;
        const name = Object.keys(active).find((model) => names.has(model));
        if (!name) return;
        setProgress((prev) => ({ ...prev, [name]: active[name] ?? '' }));
        mutate({ name, rejoined: true });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mutate, languageModelKey]);

  const download = React.useCallback(
    (name: string) => mutate({ name, rejoined: false }),
    [mutate],
  );
  const { mutateAsync } = mutation;
  const downloadAsync = React.useCallback(
    (name: string) => mutateAsync({ name, rejoined: false }),
    [mutateAsync],
  );

  return { ...mutation, mutate: download, mutateAsync: downloadAsync, progress };
}

export function useSetWhisperModel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => unwrap(await ipc().whisperModels.set(name)),
    onSuccess: () => qc.invalidateQueries({ queryKey: whisperKeys.all }),
  });
}

/**
 * Download a main Whisper model and use it. The main process does both as one
 * operation (pull-whisper-model with `select`), so the selection happens even
 * when Settings unmounts mid-download, and it is skipped when the engine was
 * changed meanwhile, so a later choice is never switched back to Whisper.
 *
 * On mount the hook rejoins a download that is still running
 * (join-whisper-pull, which never starts one), so the row shows its progress
 * and stays disabled until the model is downloaded and selected, instead of
 * offering the choice again.
 */
export function usePullWhisperModel() {
  const qc = useQueryClient();
  const whisper = useWhisperModels();
  // A string, so the rejoin effect below runs once per mount rather than on
  // every refetch.
  const mainModelKey = whisper.data?.models.map((m) => m.name).join('\n') ?? '';
  const [progress, setProgress] = React.useState<Record<string, string>>({});
  // Set synchronously on the first start or rejoin, so a double click, or a
  // click that lands before the rejoin lookup answers, never runs a second
  // operation alongside the first.
  const busy = React.useRef(false);

  React.useEffect(() => {
    const offProgress = ipc().on.whisperPullProgress(({ model, progress: p }) => {
      setProgress((prev) => ({ ...prev, [model]: p }));
    });
    const offComplete = ipc().on.whisperPullComplete(({ model }) => {
      setProgress((prev) => {
        const { [model]: _drop, ...rest } = prev;
        return rest;
      });
    });
    return () => {
      offProgress();
      offComplete();
    };
  }, []);

  const mutation = useMutation({
    mutationFn: async ({ name, mode }: { name: string; mode: 'start' | 'join' }) => {
      if (mode === 'join') {
        const res = await ipc().whisperModels.join(name);
        // Ended between the lookup and the join: nothing to wait for, and
        // the refetch in onSettled shows how it ended.
        if (!res.success && res.error_code === 'not-running') return null;
        return unwrap(res);
      }
      // The engine the user is switching away from; main only switches to
      // Whisper if it is still that one when the download ends.
      let expectEngine =
        qc.getQueryData<TranscriptionEngine>(transcriptionEngineKeys.current()) ?? null;
      if (expectEngine === null) {
        const current = await ipc().transcriptionEngine.get().catch(() => null);
        expectEngine = current?.success === true ? current.engine : null;
      }
      return unwrap(await ipc().whisperModels.pull(name, { select: true, expectEngine }));
    },
    onSettled: (_data, _error, { name }) => {
      busy.current = false;
      setProgress((prev) => {
        const { [name]: _drop, ...rest } = prev;
        return rest;
      });
      void qc.invalidateQueries({ queryKey: whisperKeys.all });
      void qc.invalidateQueries({ queryKey: transcriptionEngineKeys.all });
    },
  });

  const { mutate } = mutation;
  React.useEffect(() => {
    if (!mainModelKey) return;
    const names = new Set(mainModelKey.split('\n'));
    let cancelled = false;
    void ipc()
      .whisperModels.activePulls()
      .then((active) => {
        if (cancelled || busy.current || !active || typeof active !== 'object') return;
        const name = Object.keys(active).find((model) => names.has(model));
        if (!name) return;
        busy.current = true;
        // A live progress event may already have arrived; it is newer.
        setProgress((prev) => (name in prev ? prev : { ...prev, [name]: active[name] ?? '' }));
        mutate({ name, mode: 'join' });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mutate, mainModelKey]);

  const download = React.useCallback(
    (name: string) => {
      if (busy.current) return;
      busy.current = true;
      // Choosing Whisper supersedes the selection a running Parakeet
      // download would apply, as an engine set directly does.
      supersedeParakeetSelect();
      mutate({ name, mode: 'start' });
    },
    [mutate],
  );

  return {
    mutate: download,
    isPending: mutation.isPending,
    isError: mutation.isError,
    error: mutation.error,
    isSuccess: mutation.isSuccess,
    data: mutation.data,
    reset: mutation.reset,
    progress,
  };
}

// ---------------------------------------------------------------------------
// Parakeet models — same shape as the Whisper hooks above so the unified
// TranscriptionModelList can fold both lists with identical card-action wiring.
// ---------------------------------------------------------------------------

export function useParakeetModels() {
  return useQuery({
    queryKey: parakeetKeys.list(),
    queryFn: async (): Promise<{ models: ListedModel[]; current: string }> => {
      const raw = unwrap(await ipc().parakeetModels.list());
      const models: ListedModel[] = Object.entries(raw.supported_models).map(([id, info]) => ({
        name: id,
        displayName: info.name,
        size_gb: parseSizeGb(info.size),
        installed: info.installed ?? false,
        current: id === raw.current_model,
        deprecated: info.deprecated,
        description: info.description,
        speed: info.speed,
        quality: info.quality,
      }));
      return { models, current: raw.current_model };
    },
  });
}

// The running Parakeet download per model, and the model to select when it
// completes. Shared by every mount of usePullParakeetModel: main does not
// refuse a second pull of the same model, so a per-mount record would let a
// remounted Settings page start a second downloader. `choices` counts the
// engine choices that supersede that selection, so a completion still
// coercing the language can tell that one was made meanwhile.
const parakeetPull: {
  inFlight: Map<string, Promise<void>>;
  pendingSelect: string | null;
  choices: number;
} = { inFlight: new Map(), pendingSelect: null, choices: 0 };

function supersedeParakeetSelect() {
  parakeetPull.pendingSelect = null;
  parakeetPull.choices += 1;
}

// Apply, or after a failed download drop, the selection that `model` still owes.
// Both the completion event and the request that started the download call this;
// whichever comes first takes the selection, so it is applied once.
async function settleParakeetSelect(qc: QueryClient, model: string, success: boolean) {
  if (parakeetPull.pendingSelect !== model) return;
  parakeetPull.pendingSelect = null;
  if (!success) return;
  // Same coercion as an explicit switch: auto-selecting Parakeet after a
  // download must not leave a Whisper-only pin (e.g. 'ja') in config.
  // An engine chosen while the language is coerced wins, and keeps
  // its language pin.
  const choices = parakeetPull.choices;
  const stillWanted = () => parakeetPull.choices === choices;
  await coerceLanguageForParakeet(stillWanted);
  // Best-effort: the model is installed either way, and Settings shows the
  // saved engine once it refetches.
  try {
    if (stillWanted()) unwrap(await ipc().transcriptionEngine.set('parakeet'));
  } catch {
    // Leave the engine setting to report the saved value.
  }
  // Coercion may have reset the pin to 'auto'; refresh the language query
  // so the Settings dropdown + live dock toggle don't show the stale
  // pre-coercion code. Mirrors useSetActiveTranscription's invalidation.
  qc.invalidateQueries({ queryKey: ['settings', 'language'] });
}

export function usePullParakeetModel() {
  const qc = useQueryClient();
  // Parakeet only has the one model today, but keyed-by-id state still
  // matches the Whisper hook shape so the UI doesn't fork on engine.
  const [progress, setProgress] = React.useState<Record<string, ParakeetPullProgressEvent>>({});

  React.useEffect(() => {
    const offProgress = ipc().on.parakeetPullProgress((event) => {
      const { model } = event;
      // File/byte progress belongs to this pull; setup events have no model.
      if (!model) return;
      const key = model;
      setProgress((prev) => ({ ...prev, [key]: event }));
    });
    const offComplete = ipc().on.parakeetPullComplete(async ({ model, success }) => {
      const key = model ?? 'mlx-community/parakeet-tdt-0.6b-v3';
      setProgress((prev) => {
        const { [key]: _drop, ...rest } = prev;
        return rest;
      });
      await settleParakeetSelect(qc, key, success);
      qc.invalidateQueries({ queryKey: parakeetKeys.all });
      qc.invalidateQueries({ queryKey: transcriptionEngineKeys.all });
    });
    return () => {
      offProgress();
      offComplete();
    };
  }, [qc]);

  const pullAndSelect = (id: string): Promise<void> => {
    // Main does not reject a second pull of the same model; it would run a
    // second downloader whose completion could clear the selection the first
    // one still owes. Join the running pull instead: a second request shares
    // its outcome, so it neither reports success early nor misses a failure.
    // Module-level, so a request from a remounted hook (Settings left and
    // reopened mid-download) joins too and its selection is still applied.
    parakeetPull.pendingSelect = id;
    const running = parakeetPull.inFlight.get(id);
    if (running) return running;
    const pull = (async () => {
      try {
        unwrap(await ipc().parakeetModels.pull(id));
        // The download is over: a request made while its selection is being
        // applied starts anew instead of joining it.
        parakeetPull.inFlight.delete(id);
        // Does nothing if a mounted hook heard the completion event; with
        // Settings closed there is none.
        await settleParakeetSelect(qc, id, true);
        qc.invalidateQueries({ queryKey: parakeetKeys.all });
        qc.invalidateQueries({ queryKey: transcriptionEngineKeys.all });
      } catch (err) {
        if (parakeetPull.pendingSelect === id) parakeetPull.pendingSelect = null;
        throw err;
      }
    })();
    parakeetPull.inFlight.set(id, pull);
    // Clean up only after registering: a synchronous IPC failure already
    // settles `pull`, and deleting inside it would run before the set above
    // and leave that rejection cached, so every retry would replay it.
    const forget = () => {
      if (parakeetPull.inFlight.get(id) === pull) parakeetPull.inFlight.delete(id);
    };
    void pull.then(forget, forget);
    return pull;
  };

  const mutation = useMutation({
    mutationFn: pullAndSelect,
  });

  return { ...mutation, progress };
}

// ---------------------------------------------------------------------------
// Active ASR engine — the toggle that gates which engine the live VAD pipeline
// and the post-stop batch transcriber load.
// ---------------------------------------------------------------------------

export function useTranscriptionEngine() {
  return useQuery({
    queryKey: transcriptionEngineKeys.current(),
    queryFn: async (): Promise<TranscriptionEngine> => {
      const raw = unwrap(await ipc().transcriptionEngine.get());
      return raw.engine;
    },
  });
}

export function useDiarizationEngine() {
  return useQuery({
    queryKey: diarizationEngineKeys.current(),
    queryFn: async (): Promise<DiarizationEngine> =>
      unwrap(await ipc().diarizationEngine.get()).engine,
  });
}

/**
 * Whether `engine`'s speaker-detection models are on disk: 'unavailable'
 * when this build has no speaker sidecar, 'unknown' when the check itself
 * failed (a download, which re-checks, can still be offered). Read-only: it
 * never downloads anything.
 */
export type DiarizationModelsState = 'ready' | 'missing' | 'unavailable' | 'unknown';

const SPEAKER_SIDECAR_UNAVAILABLE = 'Speaker diarization is unavailable on this system';

export function useDiarizationModelsState(engine: DiarizationEngine | undefined) {
  return useQuery({
    queryKey: diarizationEngineKeys.models(engine ?? 'sortformer'),
    enabled: engine !== undefined,
    queryFn: async (): Promise<DiarizationModelsState> => {
      const status = await ipc().setup.speakerModelsStatus(engine);
      if (status.success) return status.ready ? 'ready' : 'missing';
      return status.error === SPEAKER_SIDECAR_UNAVAILABLE ? 'unavailable' : 'unknown';
    },
    // Each check spawns the backend and the sidecar; the answer only changes
    // when a download finishes, which updates it directly.
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
}

/**
 * Download one engine's speaker-detection models, streaming
 * 'speaker-models-progress' events while it runs. main.js shares one download
 * per engine between onboarding and Settings, so starting it twice is
 * harmless. `progress` also reflects a download useSetDiarizationEngine
 * starts; call `clearProgress` before starting one so a finished run's last
 * event never shows.
 */
export function useDownloadDiarizationModels() {
  const qc = useQueryClient();
  const [progress, setProgress] = React.useState<SpeakerModelsProgressEvent | null>(null);
  React.useEffect(() => ipc().on.speakerModelsProgress(setProgress), []);
  const clearProgress = React.useCallback(() => setProgress(null), []);

  const download = useMutation({
    mutationFn: async (engine: DiarizationEngine) => {
      setProgress(null);
      const res = await ipc().setup.speakerModels(engine);
      if (!res.success || !res.ready) throw new Error(res.success ? 'not ready' : res.error);
      return res;
    },
    // Ready immediately, so the Download button can't flash back while the
    // refetch is in flight.
    onSuccess: (_res, engine) => qc.setQueryData(diarizationEngineKeys.models(engine), 'ready'),
    onSettled: () => {
      setProgress(null);
      void qc.invalidateQueries({ queryKey: speakerModelsStatusKey });
    },
  });

  return { progress, clearProgress, download };
}

/**
 * Switch the macOS speaker-diarization engine, or re-prepare the current one.
 * Meeting processing never downloads models, so whenever the target engine's
 * models are missing they are downloaded first -- for Nemotron 3, and also for
 * Sortformer, whose cache moved to FluidAudio 0.17's `sortformer/v3/fp16/`
 * layout and must be re-downloaded by anyone upgrading from an older build.
 * The choice is only saved once the models are ready; the backend refuses a
 * non-default engine otherwise, so a failed download leaves the previous
 * engine active.
 */
export function useSetDiarizationEngine() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (
      engine: DiarizationEngine,
    ): Promise<{ engine: DiarizationEngine; modelsConfirmed: boolean }> => {
      const status = await ipc().setup.speakerModelsStatus(engine);
      // A failed status check (no sidecar in a dev build) must not block the
      // Sortformer default the backend accepts without models; Nemotron 3
      // still goes through prepare, which fails loudly in that case.
      const missing = status.success ? !status.ready : engine !== 'sortformer';
      let modelsConfirmed = status.success && status.ready;
      if (missing) {
        const prepared = unwrap(await ipc().setup.speakerModels(engine));
        if (!prepared.ready) throw new Error('Speaker detection models are not ready');
        modelsConfirmed = true;
      }
      const saved = unwrap(await ipc().diarizationEngine.set(engine)).engine;
      return { engine: saved, modelsConfirmed };
    },
    onSuccess: ({ engine, modelsConfirmed }) => {
      qc.setQueryData(diarizationEngineKeys.current(), engine);
      // Only cache readiness a status check or download actually confirmed;
      // a Sortformer save past an unavailable sidecar proves nothing.
      if (modelsConfirmed) {
        qc.setQueryData(diarizationEngineKeys.models(engine), 'ready');
      } else {
        void qc.invalidateQueries({ queryKey: diarizationEngineKeys.models(engine) });
      }
      // Onboarding's status follows the saved engine, which just changed.
      void qc.invalidateQueries({ queryKey: speakerModelsStatusKey, exact: true });
    },
  });
}

/**
 * Whether live (during-recording) transcription is available: Parakeet only —
 * Whisper never spawns the transcribe-stream sidecar, so it has no live
 * drawer, no partials, and its recording pill keeps Pause/Resume inline.
 * Defaults to parakeet while the query hydrates so the first paint doesn't
 * briefly hide live-only controls. Single-sourced here because the
 * pause-reachability invariant spans PrimaryDock (panel gate), LiveDock
 * (inline controls), and LiveTranscriptBar (footer controls) — they must all
 * agree.
 */
export function useLiveTranscriptAvailable(): boolean {
  const engineQuery = useTranscriptionEngine();
  return (engineQuery.data ?? 'parakeet') === 'parakeet';
}

// Activating Parakeet must drop a pin Parakeet can't honour as an output
// language (a Whisper-only 'hi'/'ja'/…) back to 'auto' — otherwise the config
// and live-recording metadata keep a language outside PARAKEET_LANGUAGE_CODES.
// Default to 'auto' (not 'en') so the user's "detect / multi-language" intent
// survives. Shared by every Parakeet-activation path: the explicit engine
// switch (useSetActiveTranscription) and the post-download auto-select
// (usePullParakeetModel's complete handler).
// `stillWanted` is asked once the language has been read: an activation that
// was superseded meanwhile leaves the pin alone.
async function coerceLanguageForParakeet(stillWanted: () => boolean = () => true): Promise<void> {
  try {
    const current = unwrap(await ipc().settings.getLanguage()).language;
    if (stillWanted() && !PARAKEET_LANGUAGE_CODES.has(current)) {
      unwrap(await ipc().settings.setLanguage('auto'));
    }
  } catch {
    // Best-effort: activation shouldn't fail because the language read errored.
  }
}

export function useSetActiveTranscription() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      engine,
      whisperModel,
      expectedEngine,
    }: {
      engine: TranscriptionEngine;
      whisperModel?: string;
      expectedEngine?: TranscriptionEngine;
    }) => {
      // An engine chosen by hand supersedes the selection a running Parakeet
      // download would apply when it completes.
      supersedeParakeetSelect();
      if (engine === 'parakeet') {
        await coerceLanguageForParakeet();
      }
      const { transcriptionEngine } = ipc();
      if (engine === 'whisper' && whisperModel !== undefined) {
        const saved = expectedEngine === undefined
          ? await transcriptionEngine.set(engine, whisperModel)
          : await transcriptionEngine.set(engine, whisperModel, expectedEngine);
        unwrap(saved);
      } else if (expectedEngine !== undefined) {
        unwrap(await transcriptionEngine.set(engine, undefined, expectedEngine));
      } else {
        unwrap(await transcriptionEngine.set(engine));
      }
    },
    onSettled: () => {
      // Re-read even on error: the response can fail after a commit, and
      // Parakeet's language coercion runs before its engine is saved.
      void qc.invalidateQueries({ queryKey: whisperKeys.all });
      void qc.invalidateQueries({ queryKey: parakeetKeys.all });
      void qc.invalidateQueries({ queryKey: ['settings', 'language'] });
      return qc.invalidateQueries({ queryKey: transcriptionEngineKeys.all });
    },
  });
}

// ---------------------------------------------------------------------------
// OpenAI-compatible ASR config
//
// The non-secret endpoint config (api_url, model) round-trips through the
// backend config.json. `api_key_set` reflects the encrypted-on-disk key held
// by the main process (safeStorage) - the key value itself is never returned.
// ---------------------------------------------------------------------------

/** Query for the current OpenAI ASR endpoint config (url, api_key_set, model). */
export function useOpenAiAsrConfig(enabled = true) {
  return useQuery({
    enabled,
    queryKey: openaiAsrKeys.config(),
    queryFn: async () => unwrap(await ipc().openaiAsr.getConfig()),
  });
}

/**
 * Mutation to save the non-secret OpenAI ASR config (url and/or model).
 * Pass only the fields you want to change; others are left untouched. The
 * API key is set separately via useSetOpenAiAsrKey (never through here).
 */
export function useSetOpenAiAsrConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (cfg: { api_url?: string; model?: string }) =>
      unwrap(await ipc().openaiAsr.setConfig(cfg)),
    onSuccess: () => qc.invalidateQueries({ queryKey: openaiAsrKeys.all }),
  });
}

/**
 * Mutation to set (or clear, with an empty string) the OpenAI ASR API key.
 * The key is stored encrypted by the main process; only `api_key_set` is
 * ever surfaced back.
 */
export function useSetOpenAiAsrKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (key: string) => unwrap(await ipc().openaiAsr.setKey(key)),
    onSuccess: () => qc.invalidateQueries({ queryKey: openaiAsrKeys.all }),
  });
}
