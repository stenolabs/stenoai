import { TitleBarSpacer } from '@/components/TitleBarSpacer';
import {
  parakeetProgressLabel,
  parakeetProgressPercent,
  speakerModelsProgressLabel,
  speakerModelsProgressPercent,
} from '@/lib/parakeetProgress';
import type { ParakeetPullProgressEvent, SpeakerModelsProgressEvent } from '@/lib/ipc';
import { DownloadProgressBar } from '@/components/DownloadProgressBar';
import { CookbookCover } from '@/components/cookbooks/CookbookCover';
import { OpenAiIcon } from '@/components/ui/openai-icon';
import { AnthropicIcon } from '@/components/ui/anthropic-icon';
import { speakerModelsStatusKey, useSpeakerModelsStatus } from '@/hooks/useSpeakerModels';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { t } from '@/i18n';
import * as React from 'react';
import {
  ArrowLeft,
  AudioLines,
  Check,
  ChevronDown,
  Clock,
  Cloud,
  ExternalLink,
  HardDrive,
  Loader2,
  Mic,
  MessageSquare,
  Network,
  Waypoints,
  Zap,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Display, Lead, Muted } from '@/components/ui/typography';
import { useNavigate } from '@/lib/router';
import {
  setupKeys,
  useCheckMicPermission,
  useRequestMicPermission,
  useSetupStep,
  useSetupTranscriptionBusy,
} from '@/hooks/useSetup';
import { useRecording } from '@/hooks/useRecording';
import {
  useLaunchOnLoginSetting,
  useLaunchOnLoginSupported,
  useMarkPrivacyNoticeSeen,
  useSetLaunchOnLogin,
  useSetTelemetry,
  useSetUserName,
  useSystemMemory,
  useTelemetrySetting,
  useUserName,
} from '@/hooks/useSettings';
import { LOW_MEMORY_SUMMARY_MODEL_SIZE, lowMemoryMac, memoryLabelGb } from '@/lib/systemMemory';
import {
  aiKeys,
  useSetupAiProvider,
  useSetAiProvider,
  useSetCloudApiKey,
  useSetCloudModel,
  useSetCloudProvider,
  useTestCloudApi,
  useSetBedrockInferenceProfile,
  useSetBedrockRegion,
  useSetCloudApiUrl,
} from '@/hooks/useAi';
import { useOrgSession } from '@/hooks/useOrg';
import { ipc, type CloudProvider } from '@/lib/ipc';
import { connectionTarget, isConnectionCurrent, latestOnlyRunner } from '@/lib/setupConnection';
import { unwrap } from '@/lib/result';
import {
  cloudErrorKind,
  detectCloudProvider,
  isGuidedProvider,
  KEY_PAGE_URL,
  type CloudErrorKind,
  type GuidedProvider,
} from '@/lib/cloudKeys';
import { describeModel } from '@/lib/modelNames';
import { LiteLlmFields } from '@/routes/settings/ai/LiteLlmFields';
import { TranscriptionStatusError } from '@/lib/transcriptionReadiness';
import {
  checkSetupTranscription,
  SetupCloudAsrError,
  type SetupTranscriptionChoice,
} from '@/lib/setupTranscription';
import {
  formatModelSize,
  PARAKEET_DOWNLOAD_SIZE,
  SetupSpeechFields,
  useSetupSpeech,
} from '@/routes/setup/SetupSpeech';
import { CloudAsrConsentDialog } from '@/routes/settings/ai/OpenAiAsrConfig';
import { modelsKeys, whisperKeys } from '@/hooks/useModels';
import { parsePullPercent } from '@/routes/settings/model-card';
import { canSeparateSpeakers, cn, isMac, SPEAKER_MODELS_SIZE, SUMMARY_MODEL_SIZE } from '@/lib/utils';

// One queue for every mount of the setup page: left and opened again while a
// test runs, the next test still waits for it.
const runConnectionTest = latestOnlyRunner();

type StepStatus = 'waiting' | 'running' | 'done' | 'failed';
type StepId = 'microphone' | 'transcription' | 'speakers' | 'ollama';

interface Step {
  id: StepId;
  title: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  status: StepStatus;
  detail?: string;
  /** Optional download-progress affordance rendered under the detail line
   *  while the step is running (see the transcription/summarization steps). */
  progressNode?: React.ReactNode;
}

/** The three screens of onboarding. The background downloads keep running
 *  whichever one is showing. */
type Stage = 'you' | 'engine' | 'ready';
const STAGES: readonly Stage[] = ['you', 'engine', 'ready'];

const PROVIDER_NAME: Record<CloudProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  litellm: 'LiteLLM',
  bedrock: 'AWS Bedrock',
  custom: 'Custom endpoint',
};

/** The three provider cards, side by side: OpenRouter, a shared card for an
 *  Anthropic or OpenAI key (a toggle picks which, and the saved provider id
 *  is that provider's own), and an organisation's LiteLLM gateway. */
type SetupCard = 'openrouter' | 'keyed' | 'litellm';
const SETUP_CARDS: readonly SetupCard[] = ['openrouter', 'keyed', 'litellm'];
type KeyedProvider = 'anthropic' | 'openai';
const KEYED_PROVIDERS: readonly KeyedProvider[] = ['anthropic', 'openai'];
const isKeyedProvider = (p: CloudProvider): p is KeyedProvider => p === 'anthropic' || p === 'openai';

function cardFor(p: CloudProvider): SetupCard | null {
  if (p === 'openrouter') return 'openrouter';
  if (isKeyedProvider(p)) return 'keyed';
  if (p === 'litellm') return 'litellm';
  return null;
}

function CardIcon({ card }: { card: SetupCard }) {
  // The shared card's logos sit on its Anthropic | OpenAI toggle instead.
  if (card === 'keyed') return null;
  if (card === 'litellm') return <Network style={{ width: 16, height: 16 }} aria-hidden="true" />;
  return <Waypoints style={{ width: 16, height: 16 }} aria-hidden="true" />;
}

// The middle card's line follows its toggle: the selected provider's tagline.
const CARD_TEXT: Record<SetupCard, { title: () => string; subtitle: (side: KeyedProvider) => string }> = {
  openrouter: { title: () => 'OpenRouter', subtitle: () => t('setup.cloud.openrouter.tagline') },
  keyed: {
    title: () => t('setup.cloud.keyed.title'),
    subtitle: (side) => (side === 'anthropic' ? t('setup.cloud.anthropic.tagline') : t('setup.cloud.openai.tagline')),
  },
  litellm: { title: () => 'LiteLLM', subtitle: () => t('setup.cloud.litellm.tagline') },
};

/** How to get a key from each key-based provider, shown under the cards. */
const KEY_GUIDE: Record<GuidedProvider, { steps: () => string[]; open: () => string; openAria?: () => string }> = {
  openrouter: {
    steps: () => [t('setup.cloud.openrouter.step1'), t('setup.cloud.openrouter.step2'), t('setup.cloud.openrouter.step3')],
    open: () => t('setup.cloud.getKey'),
    openAria: () => t('setup.cloud.getKeyAria', { provider: 'OpenRouter' }),
  },
  anthropic: {
    steps: () => [t('setup.cloud.anthropic.step1'), t('setup.cloud.anthropic.step2'), t('setup.cloud.anthropic.step3')],
    open: () => t('setup.cloud.openAnthropic'),
  },
  openai: {
    steps: () => [t('setup.cloud.openai.step1'), t('setup.cloud.openai.step2'), t('setup.cloud.openai.step3')],
    open: () => t('setup.cloud.openOpenAi'),
  },
};

/** Bedrock and custom endpoints live under "Other providers". */
const isOtherProvider = (p: CloudProvider) => p === 'bedrock' || p === 'custom';

function cloudErrorMessage(kind: CloudErrorKind, provider: string, message: string): string {
  if (kind === 'invalid_key') return t('setup.cloud.error.invalidKey', { provider });
  if (kind === 'no_credit') return t('setup.cloud.error.noCredit', { provider });
  if (kind === 'network') return t('setup.cloud.error.network', { provider });
  return t('setup.cloud.error.unknown', { provider, message });
}

/** Result of the live key test on the "How Steno thinks" screen. A success is
 *  only valid for the exact key, provider and target (see connectionTarget)
 *  it was made with. */
type Tested = { key: string; provider: CloudProvider; url: string; target: string };
type Connection =
  | { state: 'idle' }
  | ({ state: 'testing' } & Tested)
  | ({ state: 'ok'; model: string; warning?: 'no_credit' } & Tested)
  | ({ state: 'error'; message: string } & Tested);

/** Real byte-progress bar for the local summarization-model download. Ollama
 *  streams per-blob progress, so `pct` can step back toward 0 as each new layer
 *  begins - the status label carries the current phase so the bar never reads
 *  as a single misleading aggregate. */
function OllamaProgressBar({ status, pct }: { status: string; pct: number }) {
  return (
    <DownloadProgressBar
      data-setup-ollama-progress
      label={status || t('setup.ollama.downloadingFallback')}
      percent={pct}
      aria-label={t('downloads.ollama.ariaLabel')}
    />
  );
}

/** Activity indicator with measured details in the label; no estimated percentage. */
function IndeterminateBar({ label, kind = 'transcription' }: { label: string; kind?: 'transcription' | 'speakers' }) {
  return (
    <div
      className="mt-2"
      data-setup-transcription-progress={kind === 'transcription' ? '' : undefined}
      data-setup-speaker-progress={kind === 'speakers' ? '' : undefined}
    >
      <div className="mb-1 text-[11px] text-muted-foreground">{label}</div>
      <div
        className="setup-indeterminate-bar relative h-1.5 overflow-hidden rounded-full"
        style={{ background: 'var(--surface-sunken)' }}
        role="progressbar"
        aria-label={label}
      />
    </div>
  );
}

function Badge({ status }: { status: StepStatus }) {
  const label =
    status === 'waiting'
      ? t('setup.status.waiting')
      : status === 'running'
        ? t('setup.status.running')
        : status === 'done'
          ? t('setup.status.done')
          : t('setup.status.failed');
  const cls =
    status === 'done'
      ? 'bg-muted text-foreground'
      : status === 'running'
        ? 'bg-foreground text-background'
        : status === 'failed'
          ? 'bg-destructive text-destructive-foreground'
          : 'bg-transparent text-muted-foreground border border-border';
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${cls}`}>
      {label}
    </span>
  );
}

function StepCard({ step }: { step: Step }) {
  const Icon = step.icon;
  return (
    <div
      className="flex items-center gap-4 px-5 py-4"
      data-setup-step={step.id}
      data-setup-status={step.status}
    >
      <div
        className={cn(
          'flex size-10 shrink-0 items-center justify-center rounded-full',
          step.status === 'done'
            ? 'bg-foreground text-background'
            : step.status === 'failed'
              ? 'bg-destructive text-destructive-foreground'
              : 'bg-muted text-foreground',
        )}
      >
        {step.status === 'done' ? (
          <Check className="size-5" />
        ) : step.status === 'failed' ? (
          <X className="size-5" />
        ) : step.status === 'running' ? (
          <Loader2 className="size-5 motion-safe:animate-spin" />
        ) : (
          <Icon className="size-5" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <div className="text-sm font-medium text-foreground">{step.title}</div>
          <Badge status={step.status} />
        </div>
        <Muted className="mt-0.5">{step.detail ?? step.description}</Muted>
        {step.progressNode}
      </div>
    </div>
  );
}

/** A soft, raised card in the app's paper style. */
function Panel({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('overflow-hidden rounded-[16px] border', className)}
      style={{
        borderColor: 'var(--border-subtle)',
        background: 'var(--surface-raised)',
        boxShadow: 'var(--shadow-sm)',
      }}
      {...props}
    />
  );
}

/** One preference row inside a Panel (label + hint on the left, control right). */
function PrefRow({
  title,
  hint,
  htmlFor,
  children,
  className,
  ...rest
}: {
  title: string;
  hint: string;
  htmlFor?: string;
  children: React.ReactNode;
} & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('flex items-center gap-3 px-4 py-3', className)} {...rest}>
      <div className="min-w-0 flex-1">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-sm font-medium text-foreground">
            {title}
          </label>
        ) : (
          <div className="text-sm font-medium text-foreground">{title}</div>
        )}
        <Muted className="mt-0.5 text-[12.5px]">{hint}</Muted>
      </div>
      {children}
    </div>
  );
}

function Divider() {
  return <div className="mx-5 h-px" style={{ background: 'var(--border-subtle)' }} />;
}

function Stepper({
  stage,
  onSelect,
  canSelect,
}: {
  stage: Stage;
  onSelect: (s: Stage) => void;
  canSelect: (s: Stage) => boolean;
}) {
  const labels: Record<Stage, string> = {
    you: t('setup.stage.you'),
    engine: t('setup.stage.engine'),
    ready: t('setup.stage.ready'),
  };
  const current = STAGES.indexOf(stage);
  return (
    <ol
      className={cn('flex items-center justify-center gap-2 text-[12.5px]', stage === 'you' ? 'mb-4' : 'mb-8')}
      aria-label={t('setup.stage.ariaLabel')}
      data-setup-stepper
    >
      {STAGES.map((s, i) => {
        const state = i < current ? 'complete' : i === current ? 'current' : 'upcoming';
        const selectable = s !== stage && canSelect(s);
        return (
          <li key={s} className="flex items-center gap-2">
            {i > 0 && (
              <span
                aria-hidden="true"
                className="h-px w-6 sm:w-10"
                style={{ background: i <= current ? 'var(--fg-1)' : 'var(--border-strong, var(--border))' }}
              />
            )}
            <button
              type="button"
              disabled={!selectable}
              onClick={() => onSelect(s)}
              aria-current={state === 'current' ? 'step' : undefined}
              className={cn(
                'flex items-center gap-2 rounded-full px-1.5 py-1 transition-colors',
                selectable ? 'cursor-pointer hover:bg-muted' : 'cursor-default',
                state === 'upcoming' ? 'text-muted-foreground' : 'text-foreground',
              )}
            >
              <span
                className={cn(
                  'flex size-6 items-center justify-center rounded-full border text-[11px] font-medium tabular-nums',
                  state === 'complete' && 'border-foreground bg-foreground text-background',
                  state === 'current' && 'border-foreground',
                  state === 'upcoming' && 'border-border',
                )}
              >
                {state === 'complete' ? <Check className="size-3.5" /> : i + 1}
              </span>
              <span className={state === 'current' ? 'font-medium' : undefined}>{labels[s]}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** The "How Steno thinks" choice: a big card with a strip of cover art. */
function EngineCard({
  selected,
  onSelect,
  icon: Icon,
  title,
  line,
  meta,
  seed,
  tone,
  className,
  hidden,
  compact = false,
  ...rest
}: {
  // A lesser choice: no cover and less padding, so a third card still lets
  // the step fit the default window.
  compact?: boolean;
  selected: boolean;
  onSelect: () => void;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  line: string;
  meta: string;
  seed: string;
  tone: 'sage' | 'sky';
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onSelect'>) {
  if (hidden) return null;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        'group flex flex-col overflow-hidden rounded-[16px] border text-left',
        'motion-safe:transition-[box-shadow,border-color,transform] motion-safe:duration-200',
        // An outline, not a ring: the inline shadow below would hide a ring.
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        selected ? 'border-foreground' : 'border-[color:var(--border-subtle)] hover:border-[color:var(--border-strong)]',
        className,
      )}
      style={{
        background: 'var(--surface-raised)',
        boxShadow: selected ? 'var(--shadow-md)' : 'var(--shadow-sm)',
      }}
      {...rest}
    >
      {!compact && <CookbookCover seedId={seed} category="everyday" tone={tone} shape="wide" className="h-16 w-full" />}
      <div className={cn('flex flex-1 flex-col gap-1', compact ? 'px-4 py-3' : 'p-4')}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-[15px] font-medium text-foreground">
            <Icon className="size-4" />
            {title}
          </div>
          <span
            aria-hidden="true"
            className={cn(
              'flex size-5 items-center justify-center rounded-full border',
              selected ? 'border-foreground bg-foreground text-background' : 'border-border',
            )}
          >
            {selected && <Check className="size-3" />}
          </span>
        </div>
        <div className="text-[13px] text-foreground">{line}</div>
        <Muted className="text-[12px]">{meta}</Muted>
      </div>
    </button>
  );
}

export function Setup() {
  const navigate = useNavigate();
  const recording = useRecording();
  const recordingActive = recording.status === 'recording' || recording.status === 'paused';
  const [stage, setStage] = React.useState<Stage>('you');
  const [statuses, setStatuses] = React.useState<Record<StepId, StepStatus>>({
    microphone: 'waiting',
    transcription: 'waiting',
    speakers: 'waiting',
    ollama: 'waiting',
  });
  // Mirror of `statuses` for the background tasks, which outlive the render
  // that started them and must not branch on a stale snapshot.
  const statusRef = React.useRef(statuses);
  const [details, setDetails] = React.useState<Record<StepId, string | undefined>>({
    microphone: undefined,
    transcription: undefined,
    speakers: undefined,
    ollama: undefined,
  });
  const [running, setRunning] = React.useState(false);
  const setupRunning = React.useRef(false);
  const speech = useSetupSpeech();
  const setupSpeechBusy = useSetupTranscriptionBusy();
  const [savedSpeech, setSavedSpeech] = React.useState<SetupTranscriptionChoice | null>(null);
  const savingSpeech = React.useRef(false);
  const [speechPending, setSpeechPending] = React.useState(false);
  const [confirmCloudAsr, setConfirmCloudAsr] = React.useState(false);
  const mounted = React.useRef(false);
  React.useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [done, setDone] = React.useState(false);
  const [debugOpen, setDebugOpen] = React.useState(false);
  const [logs, setLogs] = React.useState<string[]>([]);
  // Live download progress surfaced on the step cards. Parakeet only exposes a
  // measured file progress (indeterminate bar); Ollama streams byte-level percent.
  const [parakeetStage, setParakeetStage] = React.useState<ParakeetPullProgressEvent | null>(null);
  // Whisper model download started by setup when Whisper is the selected
  // engine and its model is missing. Percent comes from the pull's progress
  // lines, keyed by model so an unrelated Settings download can't move it.
  const [whisperPull, setWhisperPull] = React.useState<{
    model: string;
    percent: number | null;
  } | null>(null);
  const [ollamaProgress, setOllamaProgress] = React.useState<{
    status: string;
    pct: number;
  } | null>(null);
  const [speakerProgress, setSpeakerProgress] = React.useState<SpeakerModelsProgressEvent | null>(null);
  // Speaker separation is opt-in: its models are an extra download most people
  // can skip, and Settings -> AI offers the same download later.
  const [includeSpeakers, setIncludeSpeakers] = React.useState(false);
  // Models already on disk (e.g. downloaded from Settings): show it on --
  // unless the user has already flipped the switch themselves, since the
  // status check can take a few seconds to answer.
  const speakerStatus = useSpeakerModelsStatus();
  const speakersInstalled = canSeparateSpeakers && speakerStatus.data?.success === true && speakerStatus.data.ready;
  const speakerSwitchTouched = React.useRef(false);
  React.useEffect(() => {
    if (speakersInstalled && !speakerSwitchTouched.current) setIncludeSpeakers(true);
  }, [speakersInstalled]);
  const queryClient = useQueryClient();

  React.useEffect(() => {
    if (typeof window === 'undefined' || !window.stenoai) return;
    return ipc().on.debugLog((line) => {
      setLogs((prev) => {
        const next = [...prev, line];
        return next.length > 500 ? next.slice(-500) : next;
      });
    });
  }, []);

  // Subscribe once to the onboarding download-progress events. These are the
  // setup-specific channels (distinct from the Settings model-management pull
  // events) emitted by main.js 'setup-parakeet' / 'setup-ollama-and-model'.
  React.useEffect(() => {
    if (typeof window === 'undefined' || !window.stenoai) return;
    const offParakeet = ipc().on.parakeetPullProgress((progress) => {
      const { model } = progress;
      // Both the setup-parakeet flow and the Settings model-management pull
      // emit on the shared 'parakeet-pull-progress' channel. Settings pulls
      // carry a `model` id; the setup handler emits only { stage }. Ignore
      // model-bearing events so the wizard bar can't reflect an unrelated
      // Settings pull.
      if (model != null) return;
      setParakeetStage(progress);
    });
    const offOllama = ipc().on.setupOllamaProgress(({ status, pct }) => {
      setOllamaProgress({ status, pct });
    });
    const offSpeakers = ipc().on.speakerModelsProgress((progress) => {
      setSpeakerProgress(progress);
    });
    const offWhisper = ipc().on.whisperPullProgress(({ model, progress }) => {
      const percent = parsePullPercent(progress);
      if (percent === null) return;
      setWhisperPull((prev) => (prev && prev.model === model ? { model, percent } : prev));
    });
    return () => {
      offParakeet();
      offOllama();
      offSpeakers();
      offWhisper();
    };
  }, []);

  const checkMic = useCheckMicPermission();
  const requestMic = useRequestMicPermission();
  const parakeetStep = useSetupStep('parakeet');
  const speakerModelsStep = useSetupStep('speakerModels');
  const ollamaStep = useSetupStep('ollamaAndModel');

  // Telemetry choice surfaced here so users opt in/out during onboarding
  // instead of having to find Settings → Advanced afterwards. Persists
  // immediately via the same backend used by the Settings page.
  const telemetry = useTelemetrySetting();
  const setTelemetry = useSetTelemetry();
  const telemetryEnabled = telemetry.data?.telemetry_enabled ?? true;

  // Launch-on-login disclosed here too (defaults ON) so onboarding fully
  // discloses the two default-on behaviours; both persist immediately via the
  // same backend the Settings page uses.
  const launchOnLogin = useLaunchOnLoginSetting();
  const setLaunchOnLogin = useSetLaunchOnLogin();
  const launchOnLoginEnabled = launchOnLogin.data ?? true;
  // Not offered in a Flatpak (yet), so no row there. The switch shows what is
  // registered (on Linux nothing until the user turns it on), so leaving with it
  // untouched has nothing to write; only a toggle writes.
  const launchSupported = useLaunchOnLoginSupported() !== false;

  // Onboarding discloses telemetry + launch-on-login, so mark the one-time
  // privacy notice seen on the way out. Without this, an upgrader who had a
  // config but no model (so they were routed here) would land on Home and get
  // the consent modal a second time for the same toggles. Idempotent — a fresh
  // install is already seen. Navigate regardless so a persist hiccup never
  // traps the user in Setup. The shared hook flips the gate query synchronously
  // on success so the consent modal can't flash on the way home.
  const { mutateAsync: markPrivacyNoticeSeen } = useMarkPrivacyNoticeSeen();
  const finishOnboarding = React.useCallback(async () => {
    try {
      await markPrivacyNoticeSeen();
    } catch {
      // best-effort; the consent modal is a soft disclosure, not a gate
    } finally {
      navigate('/');
    }
  }, [markPrivacyNoticeSeen, navigate]);

  const { startRecording } = recording;
  const startFirstNote = React.useCallback(async () => {
    await finishOnboarding();
    void startRecording();
  }, [finishOnboarding, startRecording]);

  // First name powers the in-app greeting ("Hi <name>, ask anything"). Stored
  // locally only — never sent anywhere. Persisted on blur to avoid a write
  // per keystroke.
  const userName = useUserName();
  const setUserName = useSetUserName();
  const [name, setName] = React.useState('');
  // Sync once when the initial fetch resolves so we don't clobber user input.
  // Wait for the real query to settle — placeholderData (sessionStorage cache)
  // could be stale or empty, and we don't want to seed from it and then ignore
  // the canonical value when it arrives from disk.
  const [seeded, setSeeded] = React.useState(false);
  if (
    !seeded &&
    !userName.isPending &&
    !userName.isPlaceholderData &&
    userName.data !== undefined
  ) {
    setName(userName.data);
    setSeeded(true);
  }
  const persistName = () => {
    const trimmed = name.trim();
    if (trimmed === (userName.data ?? '')) return;
    setUserName.mutate(trimmed);
  };

  // Summarization-engine choice. 'local' downloads the bundled model
  // (privacy + free, slower); 'cloud' wires up an API key (no download)
  // and the third install step only saves the choice.
  // 'later' (a Mac with little memory only) records and transcribes now and
  // leaves notes to Settings > AI: nothing is downloaded.
  type SummaryMode = 'local' | 'cloud' | 'later';
  // Setup also opens for an existing install whose transcription is not ready.
  // Its cloud, remote or organisation provider is kept ('keep') and can be
  // switched in Settings. Otherwise the user chooses here. Null until the saved
  // provider has been read (anew, not from the cache): nothing is selected then.
  const savedAi = useSetupAiProvider();
  const saved = savedAi.isSuccess && savedAi.isFetchedAfterMount ? savedAi.data : undefined;
  const [engineStep, setEngineStep] = React.useState<'keep' | 'choose' | null>(null);
  const [chosenMode, setChosenMode] = React.useState<SummaryMode | null>('local');
  // A Mac with too little memory for a local model: nothing is preselected,
  // cloud is suggested and "Set up notes later" is offered. The choices wait
  // for the memory to be read, so local cannot be begun before that.
  const systemMemory = useSystemMemory();
  const lowMemory = lowMemoryMac(systemMemory.data);
  const memoryPending = isMac && systemMemory.isPending;
  const [memoryChecked, setMemoryChecked] = React.useState(false);
  if (!memoryChecked && !memoryPending) {
    setMemoryChecked(true);
    if (lowMemory && chosenMode === 'local') setChosenMode(null);
  }
  const localModelSize = lowMemory ? LOW_MEMORY_SUMMARY_MODEL_SIZE : SUMMARY_MODEL_SIZE;
  const signedIn = useOrgSession().data?.signedIn === true;
  const unreadable = savedAi.isError && savedAi.isFetchedAfterMount;
  const [sawOrg, setSawOrg] = React.useState(false);
  if (signedIn && !sawOrg) setSawOrg(true);
  if (saved?.ai_provider === 'local' && engineStep !== 'choose') {
    setEngineStep('choose');
    // After an organisation signed out, local is not preselected, so that
    // nothing is downloaded unasked.
    if (engineStep === 'keep' || sawOrg || signedIn) setChosenMode(null);
  } else if (saved && engineStep !== 'keep' && (engineStep === null || saved.ai_provider === 'adapter')) {
    setEngineStep('keep');
  } else if (unreadable && signedIn && engineStep !== 'keep') {
    // The organisation sets the provider, so any other choice would be refused.
    setEngineStep('keep');
  }
  // Nothing shows as chosen until the memory is known: on a Mac with too
  // little, local is not preselected.
  const summaryMode = engineStep === 'choose' ? (memoryPending ? null : chosenMode) : engineStep;
  const setSummaryMode = (mode: SummaryMode) => {
    setEngineStep('choose');
    setChosenMode(mode);
  };
  const readFailed = engineStep === null && unreadable;
  const choicesPending = (engineStep === null && (!unreadable || savedAi.isFetching)) || memoryPending;
  const keptProviderName =
    signedIn || savedAi.data?.ai_provider === 'adapter'
      ? t('settings.ai.provider.organisation.label')
      : savedAi.data?.ai_provider === 'remote'
        ? t('settings.ai.provider.privateServer.label')
        : savedAi.data
          ? PROVIDER_NAME[savedAi.data.cloud_provider]
          : '';
  const [cloudProvider, setCloudProviderState] = React.useState<CloudProvider>('openrouter');
  // Which side of the "Anthropic or OpenAI" toggle the shared card opens on.
  const [lastKeyed, setLastKeyed] = React.useState<KeyedProvider>('anthropic');
  const setCloudProviderChoice = (p: CloudProvider) => {
    if (isKeyedProvider(p)) setLastKeyed(p);
    setCloudProviderState(p);
  };
  const [cloudApiKey, setCloudApiKey] = React.useState('');
  const [otherProvidersOpen, setOtherProvidersOpen] = React.useState(false);

  const [bedrockRegion, setBedrockRegionState] = React.useState('');
  const [bedrockProfile, setBedrockProfileState] = React.useState('');
  const [apiUrl, setApiUrl] = React.useState('');
  const [connection, setConnection] = React.useState<Connection>({ state: 'idle' });
  // The LiteLLM card runs its own list + test (LiteLlmFields) and reports the
  // model that answered, or null.
  const [litellmModel, setLitellmModel] = React.useState<string | null>(null);

  const setAiProvider = useSetAiProvider();
  const setCloudProviderMut = useSetCloudProvider();
  const setCloudKeyMut = useSetCloudApiKey();
  const setCloudModelMut = useSetCloudModel();
  const testCloudApi = useTestCloudApi();
  const setBedrockRegion = useSetBedrockRegion();
  const setBedrockProfile = useSetBedrockInferenceProfile();
  const setCloudUrl = useSetCloudApiUrl();

  const trimmedKey = cloudApiKey.trim();
  const connectionCurrent =
    connection.state !== 'idle' &&
    isConnectionCurrent(connection, trimmedKey, cloudProvider, { apiUrl, bedrockRegion, bedrockProfile });
  const keyConnected = connection.state === 'ok' && connectionCurrent;
  const connected = cloudProvider === 'litellm' ? litellmModel !== null : keyConnected;
  const setCloudProviderAsync = setCloudProviderMut.mutateAsync;
  const ensureLitellmProvider = React.useCallback(async (isOpen: () => boolean) => {
    // From here on the gateway is the configured service, so a key connected
    // on another card has to be tested again before setup can begin with it.
    // In the queue of the tests: one still under way there ends first, and no
    // longer counts. The card may be closed by then: nothing is chosen.
    setConnection({ state: 'idle' });
    await runConnectionTest(async () => {
      if (isOpen()) await setCloudProviderAsync('litellm');
    });
  }, [setCloudProviderAsync]);
  const cloudFieldsReady = (() => {
    if (!trimmedKey) return false;
    if (cloudProvider === 'bedrock') return bedrockRegion.trim().length > 0;
    if (cloudProvider === 'custom') return apiUrl.trim().length > 0;
    return true;
  })();
  const canBegin = !memoryPending && (summaryMode === 'cloud' ? connected : summaryMode !== null);

  const setStatus = (id: StepId, s: StepStatus, detail?: string) => {
    statusRef.current = { ...statusRef.current, [id]: s };
    setStatuses((prev) => ({ ...prev, [id]: s }));
    if (detail !== undefined) setDetails((prev) => ({ ...prev, [id]: detail }));
  };

  // ---- background work ---------------------------------------------------
  // The speech model (and, when opted in, the speaker models) start as soon as
  // the person leaves the first screen, so they download while the AI engine
  // is being chosen. A task already in flight is shared rather than restarted.
  const transcriptionTask = React.useRef<Promise<boolean> | null>(null);
  const speakersTask = React.useRef<Promise<void> | null>(null);

  const runTranscription = async (choice: SetupTranscriptionChoice): Promise<boolean> => {
    setStatus('transcription', 'running', t('setup.transcription.checking'));
    try {
      const readiness = await checkSetupTranscription(choice);
      if (readiness.ready) {
        setStatus(
          'transcription',
          'done',
          choice.engine === 'openai-asr' ? t('setup.transcription.cloudReady') : t('setup.transcription.ready'),
        );
        return true;
      }
      if (readiness.install === 'whisper') {
        setStatus(
          'transcription',
          'running',
          readiness.size
            ? t('setup.transcription.downloadingWhisper', {
                name: readiness.name ?? readiness.model,
                size: formatModelSize(readiness.size),
              })
            : t('setup.transcription.downloadingWhisperNoSize', {
                name: readiness.name ?? readiness.model,
              }),
        );
        setWhisperPull({ model: readiness.model, percent: null });
        const result = await ipc().whisperModels.pull(readiness.model);
        if (!result.success) throw new Error(result.error);
        setWhisperPull(null);
        void queryClient.invalidateQueries({ queryKey: whisperKeys.all });
        speech.refreshLocalStatus('whisper');
        setStatus('transcription', 'done', t('setup.transcription.ready'));
        return true;
      }
      setStatus(
        'transcription',
        'running',
        t('setup.transcription.downloading', { size: PARAKEET_DOWNLOAD_SIZE }),
      );
      setParakeetStage({ stage: 'preparing' });
      await parakeetStep.mutateAsync();
      speech.refreshLocalStatus('parakeet');
      setParakeetStage(null);
      setStatus('transcription', 'done', t('setup.transcription.ready'));
      return true;
    } catch (err) {
      setParakeetStage(null);
      setWhisperPull(null);
      setStatus(
        'transcription',
        'failed',
        err instanceof TranscriptionStatusError
          ? t('setup.transcription.statusUnavailable')
          : err instanceof SetupCloudAsrError
            ? t('setup.transcription.cloudKeyMissing')
            : err instanceof Error
              ? err.message
              : t('setup.stepFailed'),
      );
      return false;
    }
  };

  // A mutation key makes the install visible to Settings and to a fresh
  // Setup mount while the original screen's task is still running.
  const prepareSpeech = useMutation({
    mutationKey: setupKeys.prepareTranscription(),
    mutationFn: runTranscription,
  });
  const ensureTranscription = (choice: SetupTranscriptionChoice): Promise<boolean> => {
    if (statusRef.current.transcription === 'done') return Promise.resolve(true);
    if (!transcriptionTask.current) {
      transcriptionTask.current = prepareSpeech.mutateAsync(choice).finally(() => {
        transcriptionTask.current = null;
      });
    }
    return transcriptionTask.current;
  };

  const runSpeakers = async (): Promise<void> => {
    setStatus('speakers', 'running', t('setup.speakers.checking'));
    try {
      const status = await ipc().setup.speakerModelsStatus();
      if (!status.success) throw new Error(status.error);
      if (status.ready) {
        setStatus('speakers', 'done', t('setup.speakers.ready'));
        return;
      }
      setStatus('speakers', 'running', t('setup.speakers.downloading'));
      await speakerModelsStep.mutateAsync();
      setSpeakerProgress(null);
      // Settings reads the same cached status; don't let it show
      // Download for models that are now installed.
      void queryClient.invalidateQueries({ queryKey: speakerModelsStatusKey });
      setStatus('speakers', 'done', t('setup.speakers.ready'));
    } catch {
      // Optional: a failure here never blocks the rest of onboarding.
      setSpeakerProgress(null);
      setStatus('speakers', 'failed', t('setup.speakers.failed'));
    }
  };

  const ensureSpeakers = (): Promise<void> => {
    if (!canSeparateSpeakers || !includeSpeakers || statusRef.current.speakers === 'done') return Promise.resolve();
    if (!speakersTask.current) {
      speakersTask.current = runSpeakers().finally(() => {
        speakersTask.current = null;
      });
    }
    return speakersTask.current;
  };

  const startBackgroundWork = (choice: SetupTranscriptionChoice) => {
    void ensureTranscription(choice);
    void ensureSpeakers();
  };

  // ---- cloud key ---------------------------------------------------------
  // Choosing another provider by hand drops a key already typed: it was meant
  // for the one before. (A key that names its provider moves the choice along,
  // see onKeyChange.)
  const chooseProvider = (next: CloudProvider) => {
    if (next !== cloudProvider) setCloudApiKey('');
    setCloudProviderChoice(next);
  };

  const chooseCard = (card: SetupCard) => {
    chooseProvider(card === 'keyed' ? (isKeyedProvider(cloudProvider) ? cloudProvider : lastKeyed) : card);
    setOtherProvidersOpen(false);
  };

  const onKeyChange = (value: string) => {
    setCloudApiKey(value);
    // The key format names its provider; follow it, but only between the
    // guided providers - a Bedrock or custom endpoint key can look like
    // anything, including sk-.
    if (isGuidedProvider(cloudProvider)) {
      const detected = detectCloudProvider(value);
      if (detected && detected !== cloudProvider) setCloudProviderChoice(detected);
    }
  };

  const onApiUrlChange = (value: string) => {
    // A key already sent to one address is not carried over to another.
    if (connection.state !== 'idle' && connection.url && connection.url !== value.trim() && connectionCurrent) {
      setCloudApiKey('');
    }
    setApiUrl(value);
  };

  // One test at a time: each saves the provider settings it tests, and only
  // the newest may report.
  const connect = async (keyOverride?: string) => {
    const key = (keyOverride ?? cloudApiKey).trim();
    if (!key) return;
    let provider = cloudProvider;
    if (isGuidedProvider(provider)) provider = detectCloudProvider(key) ?? provider;
    if (provider === 'bedrock' && !bedrockRegion.trim()) return;
    if (provider === 'custom' && !apiUrl.trim()) return;
    const url = provider === 'custom' ? apiUrl.trim() : '';
    const target = connectionTarget(provider, { apiUrl, bedrockRegion, bedrockProfile });
    setConnection({ state: 'testing', key, provider, url, target });
    await runConnectionTest(async (isLatest) => {
      try {
        await setCloudProviderMut.mutateAsync(provider);
        if (provider === 'bedrock') {
          await setBedrockRegion.mutateAsync(bedrockRegion.trim());
          await setBedrockProfile.mutateAsync(bedrockProfile.trim());
        } else if (provider === 'custom') {
          await setCloudUrl.mutateAsync({ url, provider: 'custom' });
        }
        await setCloudKeyMut.mutateAsync({ key, service: { provider, url } });
        // unwrap throws on { success: false }, so reaching the next line means
        // the provider accepted the key.
        const result = await testCloudApi.mutateAsync();
        const snapshot = unwrap(await ipc().ai.getProvider());
        let model = snapshot.cloud_model;
        const offered = result.models ?? [];
        // OpenRouter's picks are filtered to what it still serves; move off a
        // remembered model it no longer lists.
        if (provider === 'openrouter' && offered.length > 0 && !offered.includes(model)) {
          model = offered[0];
          await setCloudModelMut.mutateAsync({ model, provider });
        }
        void queryClient.invalidateQueries({ queryKey: aiKeys.provider() });
        if (!isLatest()) return;
        setConnection({ state: 'ok', key, provider, url, target, model, warning: result.warning });
      } catch (err) {
        if (!isLatest()) return;
        const message = err instanceof Error ? err.message : String(err);
        setConnection({
          state: 'error',
          key,
          provider,
          url,
          target,
          message: cloudErrorMessage(cloudErrorKind(err), PROVIDER_NAME[provider], message),
        });
      }
    });
  };

  // ---- the "Begin setup" run ---------------------------------------------
  const runSummarization = async (): Promise<boolean> => {
    // Always re-run on retry (the choice or key may have changed).
    setStatus('ollama', 'running', '');
    try {
      if (summaryMode === 'keep') {
        setStatus('ollama', 'done', keptProviderName);
      } else if (summaryMode === 'cloud') {
        setStatus('ollama', 'running', t('setup.ollama.savingCloud'));
        await setAiProvider.mutateAsync('cloud');
        ipc().analytics.track('ai_provider_selected', { provider: 'cloud' });
        // Defensive: Begin setup is gated on a live test, but a key edited
        // after the test must not slip through untested.
        if (!connected) throw new Error(t('setup.ollama.connectFirst'));
        setStatus('ollama', 'done', t('setup.ollama.connectedTo', { provider: PROVIDER_NAME[cloudProvider] }));
      } else if (summaryMode === 'later') {
        // Local, so no note is written and nothing is downloaded until a
        // model or provider is chosen. A cloud key connected on the Cloud
        // card, or a provider that could not be read, must not keep sending
        // transcripts out.
        await setAiProvider.mutateAsync('local');
        const res = await ipc().settings.deferSummaries();
        // At once, so that chat opened next does not still take a question.
        if (res.success) queryClient.setQueryData(modelsKeys.summariesDeferred(), true);
        void queryClient.invalidateQueries({ queryKey: modelsKeys.summariesDeferred() });
        if (!res.success) throw new Error(t('setup.stepFailed'));
        setStatus('ollama', 'done', t('setup.ollama.later'));
      } else {
        // Make sure provider is local in case the user previously had cloud
        // configured and is re-running the wizard to switch back.
        await setAiProvider.mutateAsync('local');
        ipc().analytics.track('ai_provider_selected', { provider: 'local' });
        setStatus('ollama', 'running', t('setup.ollama.downloading', { size: localModelSize }));
        await ollamaStep.mutateAsync();
        // It chose the model, which also ends an earlier "Set up notes later".
        queryClient.setQueryData(modelsKeys.summariesDeferred(), false);
        void queryClient.invalidateQueries({ queryKey: modelsKeys.all });
        void queryClient.invalidateQueries({ queryKey: aiKeys.provider() });
        setOllamaProgress(null);
        setStatus('ollama', 'done', t('setup.ollama.installed'));
      }
      return true;
    } catch (err) {
      setOllamaProgress(null);
      setStatus('ollama', 'failed', err instanceof Error ? err.message : t('setup.stepFailed'));
      return false;
    }
  };

  const runSetup = async () => {
    const choice = savedSpeech;
    if (summaryMode === null) setStage('engine'); // a retry after the sign-out above
    if (!choice || !canBegin || setupRunning.current) return;
    setupRunning.current = true;
    setStage('ready');
    setRunning(true);
    setDone(false);
    // Reset summarization progress left over from a previous (failed) run so
    // a retry starts from a clean bar rather than resuming a stale one. The
    // transcription/speaker bars belong to tasks that may still be running.
    setOllamaProgress(null);
    try {
      // Skipping completed steps keeps retries fast (no re-prompting for mic
      // permission, no re-initialising the model) when the user is just
      // fixing a bad API key.
      if (statusRef.current.microphone !== 'done') {
        setStatus('microphone', 'running', t('setup.mic.checking'));
        const existing = await checkMic.mutateAsync();
        if (existing === 'granted') {
          setStatus('microphone', 'done', t('setup.mic.granted'));
        } else {
          setStatus('microphone', 'running', t('setup.mic.requesting'));
          const granted = await requestMic.mutateAsync();
          if (granted) setStatus('microphone', 'done', t('setup.mic.granted'));
          else {
            setStatus(
              'microphone',
              'failed',
              isMac ? t('setup.mic.deniedMac') : t('setup.mic.deniedOther'),
            );
            return;
          }
        }
      }

      // The downloads run side by side: the speech model has usually been
      // going since the first screen, and the AI engine starts now.
      const [transcriptionOk, summarizationOk] = await Promise.all([
        ensureTranscription(choice),
        runSummarization(),
        ensureSpeakers(),
      ]);
      if (!transcriptionOk || !summarizationOk) return;

      // Fire unconditionally regardless of which path was taken above -- this
      // is the fix for the multi-month blind spot where the old setup
      // tracking only covered one of several wizard steps (see the July
      // product-analytics review, ACT·4). Calendar connection isn't part of
      // this wizard, but the status reads are cheap local file checks, so we
      // fold it in here rather than firing a separate event later.
      const [googleStatus, outlookStatus] = await Promise.all([
        ipc().calendar.google.status(),
        ipc().calendar.outlook.status(),
      ]);
      const calendarConnected =
        (googleStatus.success && googleStatus.connected) ||
        (outlookStatus.success && outlookStatus.connected);
      ipc().analytics.track('onboarding_completed', {
        // Notes set up later have no provider to report.
        ...(summaryMode === 'later'
          ? {}
          : { ai_provider: summaryMode === 'keep' ? (savedAi.data?.ai_provider ?? 'adapter') : (summaryMode ?? 'local') }),
        calendar_connected: Boolean(calendarConnected),
      });

      setDone(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : t('setup.stepFailed');
      const failId = (Object.keys(statusRef.current) as StepId[]).find(
        (k) => statusRef.current[k] === 'running',
      );
      if (failId) setStatus(failId, 'failed', message);
    } finally {
      setupRunning.current = false;
      setRunning(false);
    }
  };

  const steps: Step[] = [
    {
      id: 'microphone',
      title: t('setup.mic.title'),
      description: t('setup.mic.description'),
      icon: Mic,
      status: statuses.microphone,
      detail: details.microphone,
    },
    {
      id: 'transcription',
      title: t('setup.transcription.title'),
      description: savedSpeech?.engine === 'openai-asr'
        ? t('setup.transcription.cloudDescription') : t('setup.transcription.description'),
      icon: MessageSquare,
      status: statuses.transcription,
      detail: details.transcription,
      progressNode:
        statuses.transcription === 'running' && whisperPull !== null ? (
          <DownloadProgressBar
            data-setup-transcription-progress
            label=""
            percent={whisperPull.percent}
            aria-label={t('downloads.transcription.ariaLabel')}
          />
        ) : statuses.transcription === 'running' && parakeetStage !== null ? (
          parakeetProgressPercent(parakeetStage) !== null ? (
            <DownloadProgressBar
              data-setup-transcription-progress
              label={parakeetProgressLabel(parakeetStage)}
              percent={parakeetProgressPercent(parakeetStage)!}
              aria-label={t('downloads.parakeet.ariaLabel')}
            />
          ) : (
            <IndeterminateBar label={parakeetProgressLabel(parakeetStage)} />
          )
        ) : undefined,
    },
    {
      id: 'ollama',
      title: t('setup.ollama.title'),
      description:
        summaryMode === 'cloud'
          ? t('setup.ollama.descriptionCloud')
          : summaryMode === 'later'
            ? t('setup.ollama.descriptionLater')
            : t('setup.ollama.descriptionLocal', { size: localModelSize }),
      icon: summaryMode === 'cloud' ? Cloud : summaryMode === 'later' ? Clock : Zap,
      status: statuses.ollama,
      detail: details.ollama,
      progressNode:
        statuses.ollama === 'running' && ollamaProgress !== null ? (
          <OllamaProgressBar status={ollamaProgress.status} pct={ollamaProgress.pct} />
        ) : undefined,
    },
  ];

  if (summaryMode === 'keep') {
    Object.assign(steps[2], { description: t('setup.engine.keep.meta'), icon: Check });
  }

  if (canSeparateSpeakers && includeSpeakers) {
    steps.splice(2, 0, {
      id: 'speakers',
      title: t('settings.ai.speakers.label'),
      description: t('setup.speakers.description'),
      icon: AudioLines,
      status: statuses.speakers,
      detail: details.speakers,
      progressNode:
        statuses.speakers === 'running' && speakerProgress !== null ? (
          <DownloadProgressBar
            data-setup-speaker-progress
            label={speakerModelsProgressLabel(speakerProgress)}
            percent={speakerModelsProgressPercent(speakerProgress)}
            aria-label={t('downloads.speakers.ariaLabel')}
          />
        ) : statuses.speakers === 'running' && details.speakers === t('setup.speakers.downloading') ? (
          <IndeterminateBar label={t('setup.speakers.preparing')} kind="speakers" />
        ) : undefined,
    });
  }

  const anyFailed = (Object.keys(statuses) as StepId[]).some((k) => statuses[k] === 'failed');
  // Getting ready is entered through Begin setup or Retry, after saving
  // transcription. The stepper can return to either editable screen.
  const canSelectStage = (s: Stage) => s !== 'ready' && !running && !done && !speechPending &&
    (stage !== 'you' || canLeaveWelcome);

  const transcriptionBusy = statuses.transcription === 'running';
  const speechLocked = speechPending || transcriptionBusy || setupSpeechBusy || statuses.speakers === 'running';
  const canReuseChoice =
    savedSpeech !== null && savedSpeech.engine === speech.selected &&
    statuses.transcription !== 'failed' &&
    (speech.selected !== 'openai-asr' || !speech.cloudDirty);
  const canLeaveWelcome = canReuseChoice || (!speechLocked && speech.canSave);
  const advanceWelcome = (choice: SetupTranscriptionChoice) => {
    persistName();
    startBackgroundWork(choice);
    setStage('engine');
  };

  const saveSpeechAndAdvance = async () => {
    if (savingSpeech.current || setupSpeechBusy || transcriptionTask.current || speakersTask.current) return;
    savingSpeech.current = true;
    setSpeechPending(true);
    try {
      const choice = await speech.save();
      if (!choice || !mounted.current) return;
      setSavedSpeech(choice);
      setStatus('transcription', 'waiting', '');
      advanceWelcome(choice);
    } finally {
      savingSpeech.current = false;
      setSpeechPending(false);
    }
  };

  const leaveWelcome = () => {
    if (!canLeaveWelcome || savingSpeech.current) return;
    if (canReuseChoice && savedSpeech) {
      advanceWelcome(savedSpeech);
    } else if (speech.selected === 'openai-asr') {
      setConfirmCloudAsr(true);
    } else {
      void saveSpeechAndAdvance();
    }
  };

  // Keyboard for the Local / Cloud radio group: arrows move the choice.
  const onEngineKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    if (engineStep === 'keep' || choicesPending) return;
    e.preventDefault();
    const modes: SummaryMode[] = lowMemory ? ['local', 'cloud', 'later'] : ['local', 'cloud'];
    // From the chosen card, or with none chosen from the focused one (Tab
    // lands on Local), as radio buttons move.
    const focused = (document.activeElement as HTMLElement | null)?.dataset.engine as SummaryMode | undefined;
    const from = summaryMode !== null && summaryMode !== 'keep' ? summaryMode : focused;
    const at = from ? modes.indexOf(from) : -1;
    const step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
    const next = modes[at === -1 ? 0 : (at + step + modes.length) % modes.length];
    setSummaryMode(next);
    const target = e.currentTarget.querySelector<HTMLButtonElement>(`[data-engine="${next}"]`);
    target?.focus();
  };

  const cloudSpeech = speech.selected === 'openai-asr';
  const connectedModel = connection.state === 'ok' ? describeModel(connection.model).name : '';

  return (
    // The whole setup fits the default window: the steps sit centred above a
    // footer (debug console, report link) that rests on the bottom edge. The
    // page scrolls only as a fallback, for a window shrunk towards its minimum
    // size or an open debug console; my-auto (not justify-center) centres, so
    // an overflowing step scrolls from its top instead of being clipped.
    // On macOS (hiddenInset) the traffic lights sit inside the page, so a
    // draggable band like the sidebar's (sb-top) comes first and the scrolling
    // area starts below it.
    <div className="flex h-screen flex-col bg-background text-foreground">
      {isMac && (
        <div className="sb-top" data-setup-titlebar>
          <div style={{ height: 26 }} aria-hidden />
        </div>
      )}
      {/* Windows: the same band, for the caption buttons drawn over the page. */}
      <TitleBarSpacer />
      <div
        className="scrollbar-clean flex min-h-0 flex-1 flex-col overflow-y-auto"
        data-setup-stage={stage}
      >
        <div className={cn(
          'mx-auto my-auto w-full px-4 sm:px-8',
          stage === 'you'
            ? 'max-w-[760px] py-3'
            : // The third choice on a Mac with little memory needs the room.
              cn('max-w-[640px]', stage === 'engine' && lowMemory ? 'py-3' : 'py-6'),
        )}>
          <header className={cn('text-center', stage === 'you' ? 'mb-3' : 'mb-6')}>
            {stage === 'you' ? (
              <>
                <Display className="mb-1">{t('setup.hero.title')}</Display>
                {!cloudSpeech && <Lead className="mx-auto max-w-[460px]">{t('setup.hero.subtitle')}</Lead>}
              </>
            ) : stage === 'engine' ? (
              <>
                <Display className="mb-3 text-[28px]">{t('setup.engine.title')}</Display>
                <Lead className="mx-auto max-w-[460px]">{t('setup.engine.subtitle')}</Lead>
              </>
            ) : done ? (
              <>
                <Display className="mb-3 text-[28px]">{t('setup.done.title')}</Display>
                <Lead className="mx-auto max-w-[460px]">{t('setup.done.subtitle')}</Lead>
              </>
            ) : (
              <>
                <Display className="mb-3 text-[28px]">{t('setup.ready.title')}</Display>
                <Lead className="mx-auto max-w-[460px]">{t('setup.ready.subtitle')}</Lead>
              </>
            )}
          </header>

          <Stepper
            stage={stage}
            onSelect={(next) => (stage === 'you' ? leaveWelcome() : setStage(next))}
            canSelect={canSelectStage}
          />

          <div key={stage} className="setup-stage-in">
            {stage === 'you' && (
              <>
                <SetupSpeechFields speech={speech} disabled={speechLocked} preparing={setupSpeechBusy} />
                <Panel className={cn('divide-y divide-border', cloudSpeech && '[&>div]:py-1.5')}>
                  <PrefRow
                    title={t('setup.name.label')}
                    hint={t('setup.name.hint')}
                    htmlFor="setup-name-input"
                    data-setup-name
                  >
                    <Input
                      id="setup-name-input"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      onBlur={persistName}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          persistName();
                          (e.target as HTMLInputElement).blur();
                        }
                      }}
                      placeholder={t('setup.name.placeholder')}
                      autoComplete="given-name"
                      className="w-[160px]"
                    />
                  </PrefRow>
                  {canSeparateSpeakers && (
                    <>
                      <PrefRow
                        title={t('setup.speakers.optInTitle')}
                        hint={t('setup.speakers.optInDescription', { size: SPEAKER_MODELS_SIZE })}
                        data-setup-speakers-opt-in
                      >
                        <Switch
                          checked={includeSpeakers}
                          onCheckedChange={(on) => {
                            speakerSwitchTouched.current = true;
                            setIncludeSpeakers(on);
                          }}
                          // Fixed once the download has started: Settings -> AI
                          // handles it from there.
                          disabled={
                            running || done || statuses.speakers === 'done' || statuses.speakers === 'running'
                          }
                          aria-label={t('setup.speakers.optInTitle')}
                        />
                      </PrefRow>
                    </>
                  )}
                  <PrefRow
                    title={t('setup.telemetry.title')}
                    hint={t('setup.telemetry.hint')}
                    data-setup-telemetry
                  >
                    <Switch
                      checked={telemetryEnabled}
                      onCheckedChange={(v) => setTelemetry.mutate({ enabled: v, source: 'setup' })}
                      disabled={telemetry.data === undefined}
                      aria-label={t('setup.telemetry.title')}
                    />
                  </PrefRow>
                  {launchSupported && (
                    <>
                      <PrefRow
                        title={t('setup.launch.title')}
                        hint={isMac ? t('setup.launch.hint') : t('setup.launch.hintTray')}
                        data-setup-launch
                      >
                        <Switch
                          checked={launchOnLoginEnabled}
                          onCheckedChange={(v) => setLaunchOnLogin.mutate(v)}
                          disabled={launchOnLogin.data === undefined || setLaunchOnLogin.isPending}
                          aria-label={t('setup.launch.title')}
                        />
                      </PrefRow>
                    </>
                  )}
                </Panel>

                <div className="mt-4 flex flex-col items-center gap-2">
                  <Button size="lg" onClick={leaveWelcome} disabled={!canLeaveWelcome || speechPending} data-setup-continue>
                    {speechPending ? t('setup.speech.saving') : t('setup.you.continue')}
                  </Button>
                </div>
                <CloudAsrConsentDialog
                  open={confirmCloudAsr}
                  onOpenChange={setConfirmCloudAsr}
                  onConfirm={() => {
                    setConfirmCloudAsr(false);
                    return saveSpeechAndAdvance();
                  }}
                />
              </>
            )}

            {stage === 'engine' && (
              <>
                <div data-setup-summary-chooser>
                  {readFailed && (
                    <div role="alert" className="mb-4 flex items-center justify-between gap-3 text-[13px]">
                      {t('setup.engine.readFailed')}
                      <Button variant="outline" disabled={savedAi.isFetching} onClick={() => void savedAi.refetch()}>
                        {t('setup.retry')}
                      </Button>
                    </div>
                  )}
                  {lowMemory && engineStep !== 'keep' && systemMemory.data != null && (
                    <p
                      role="note"
                      data-setup-low-memory
                      className="mb-4 rounded-[12px] border px-4 py-3 text-[13px] leading-[1.5] text-foreground"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-sunken)' }}
                    >
                      {t('setup.engine.lowMemory', { gb: memoryLabelGb(systemMemory.data) })}
                    </p>
                  )}
                  <div
                    role="radiogroup"
                    aria-label={t('setup.engine.groupLabel')}
                    className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                    onKeyDown={onEngineKeyDown}
                  >
                    {engineStep === 'keep' && (
                      <EngineCard
                        data-engine="keep"
                        className="sm:col-span-2"
                        selected
                        onSelect={() => {}}
                        icon={Check}
                        title={t('setup.engine.keep.title')}
                        line={keptProviderName}
                        meta={t('setup.engine.keep.meta')}
                        seed="setup-keep"
                        tone="sky"
                      />
                    )}
                    <EngineCard
                      data-engine="local"
                      hidden={engineStep === 'keep'}
                      disabled={choicesPending}
                      tabIndex={summaryMode === 'local' || summaryMode === null ? 0 : -1}
                      selected={summaryMode === 'local'}
                      onSelect={() => setSummaryMode('local')}
                      icon={HardDrive}
                      title={t('setup.engine.local.title')}
                      line={t('setup.engine.local.line')}
                      meta={
                        lowMemory
                          ? t('setup.engine.local.metaLowMemory', { size: localModelSize })
                          : t('setup.engine.local.meta', { size: localModelSize })
                      }
                      seed="setup-local"
                      tone="sage"
                    />
                    <EngineCard
                      data-engine="cloud"
                      hidden={engineStep === 'keep'}
                      disabled={choicesPending}
                      tabIndex={summaryMode === 'cloud' ? 0 : -1}
                      selected={summaryMode === 'cloud'}
                      onSelect={() => setSummaryMode('cloud')}
                      icon={Cloud}
                      title={t('setup.engine.cloud.title')}
                      line={t('setup.engine.cloud.line')}
                      meta={lowMemory ? t('setup.engine.cloud.metaSuggested') : t('setup.engine.cloud.meta')}
                      seed="setup-cloud"
                      tone="sky"
                    />
                    <EngineCard
                      data-engine="later"
                      className="sm:col-span-2"
                      hidden={engineStep === 'keep' || !lowMemory}
                      disabled={choicesPending}
                      tabIndex={summaryMode === 'later' ? 0 : -1}
                      selected={summaryMode === 'later'}
                      onSelect={() => setSummaryMode('later')}
                      icon={Clock}
                      title={t('setup.engine.later.title')}
                      line={t('setup.engine.later.line')}
                      meta={t('setup.engine.later.meta')}
                      seed="setup-later"
                      tone="sage"
                      compact
                    />
                  </div>

                  {summaryMode === 'cloud' && (
                    <div className="setup-stage-in mt-6" data-setup-cloud>
                      <div className="mb-3 text-sm font-medium text-foreground">
                        {t('setup.cloud.pickProvider')}
                      </div>
                      <div className="grid grid-cols-3 gap-3" data-setup-provider-cards>
                        {SETUP_CARDS.map((card) => {
                          const selected = cardFor(cloudProvider) === card && !otherProvidersOpen;
                          const text = CARD_TEXT[card];
                          // The half the Anthropic | OpenAI toggle shows: the
                          // chosen provider, or the one the card will open on.
                          const keyedSide = isKeyedProvider(cloudProvider) ? cloudProvider : lastKeyed;
                          return (
                            <div
                              key={card}
                              data-setup-provider={card}
                              data-selected={selected ? '' : undefined}
                              // The whole card selects the provider (the header
                              // button stays the keyboard/screen-reader control).
                              onClick={() => chooseCard(card)}
                              className={cn(
                                'flex min-w-0 cursor-pointer select-none flex-col rounded-[14px] border p-4',
                                !selected && 'hover:border-[color:var(--border-strong,var(--fg-muted))]',
                                'motion-safe:transition-[box-shadow,border-color] motion-safe:duration-200',
                                selected ? 'border-foreground' : 'border-[color:var(--border-subtle)]',
                              )}
                              style={{
                                background: 'var(--surface-raised)',
                                boxShadow: selected ? 'var(--shadow-md)' : 'var(--shadow-sm)',
                              }}
                            >
                              <button
                                type="button"
                                aria-pressed={selected}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  chooseCard(card);
                                }}
                                className="-m-1 rounded-md p-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <span className="flex items-center gap-2 text-[14px] font-medium text-foreground">
                                  <CardIcon card={card} />
                                  <span className="min-w-0">{text.title()}</span>
                                </span>
                                {card === 'openrouter' && (
                                  <span className="mt-1.5 inline-flex rounded-full bg-muted px-2 py-0.5 text-[10.5px] font-medium text-foreground">
                                    {t('setup.cloud.openrouter.badge')}
                                  </span>
                                )}
                                <span className="mt-1.5 block text-[12.5px] leading-snug text-muted-foreground">
                                  {text.subtitle(keyedSide)}
                                </span>
                              </button>
                              {card === 'keyed' && (
                                <div
                                  role="radiogroup"
                                  aria-label={t('setup.cloud.keyed.toggleLabel')}
                                  className="mt-auto grid grid-cols-1 gap-0.5 rounded-[10px] border border-[color:var(--border-subtle)] p-0.5"
                                  style={{ marginTop: 12 }}
                                  data-setup-keyed-toggle
                                  onKeyDown={(e) => {
                                    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const next: KeyedProvider = keyedSide === 'anthropic' ? 'openai' : 'anthropic';
                                    chooseProvider(next);
                                    setOtherProvidersOpen(false);
                                    e.currentTarget
                                      .querySelector<HTMLButtonElement>(`[data-keyed="${next}"]`)
                                      ?.focus();
                                }}
                              >
                                  {KEYED_PROVIDERS.map((kp) => {
                                    const on = keyedSide === kp;
                                    return (
                                      <button
                                        key={kp}
                                        type="button"
                                        role="radio"
                                        aria-checked={on}
                                        tabIndex={on ? 0 : -1}
                                        data-keyed={kp}
                                        onClick={(e) => {
                                          // One click selects the card and this
                                          // provider; the card's own handler
                                          // must not run as well.
                                          e.stopPropagation();
                                          chooseProvider(kp);
                                          setOtherProvidersOpen(false);
                                        }}
                                        className={cn(
                                          'inline-flex min-w-0 items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-left text-[12px] font-medium',
                                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                                          'border',
                                          on && selected
                                            ? 'border-foreground bg-foreground text-background'
                                            : on
                                              ? 'border-[color:var(--border-strong,var(--fg-muted))] text-foreground'
                                              : 'border-transparent text-muted-foreground hover:text-foreground',
                                        )}
                                      >
                                        {kp === 'anthropic' ? <AnthropicIcon size={12} /> : <OpenAiIcon size={12} />}
                                        <span className="truncate">{PROVIDER_NAME[kp]}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          const opening = !otherProvidersOpen;
                          setOtherProvidersOpen(opening);
                          if (opening && !isOtherProvider(cloudProvider)) chooseProvider('bedrock');
                          if (!opening && isOtherProvider(cloudProvider)) chooseProvider('openrouter');
                        }}
                        aria-expanded={otherProvidersOpen}
                        className="mt-3 inline-flex items-center gap-1 text-[12px] text-muted-foreground hover:text-foreground"
                      >
                        <ChevronDown
                          className={cn('size-3.5 motion-safe:transition-transform', otherProvidersOpen && 'rotate-180')}
                          aria-hidden="true"
                        />
                        {t('setup.cloud.otherProviders')}
                      </button>

                      {otherProvidersOpen && (
                        <Panel className="mt-3 space-y-3 p-4">
                          <div>
                            <label
                              className="mb-1 block text-[12px] font-medium text-foreground"
                              htmlFor="setup-cloud-provider"
                            >
                              {t('setup.cloud.providerLabel')}
                            </label>
                            <Select
                              value={isOtherProvider(cloudProvider) ? cloudProvider : undefined}
                              onValueChange={(v) => chooseProvider(v as CloudProvider)}
                            >
                              <SelectTrigger id="setup-cloud-provider" className="h-8 text-[13px]">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="bedrock">{t('settings.ai.cloud.serviceBedrock')}</SelectItem>
                                <SelectItem value="custom">{t('settings.ai.cloud.customService')}</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          {cloudProvider === 'bedrock' && (
                            <>
                              <div>
                                <label
                                  className="mb-1 block text-[12px] font-medium text-foreground"
                                  htmlFor="setup-bedrock-region"
                                >
                                  {t('settings.ai.cloud.awsRegion')}
                                </label>
                                <Input
                                  id="setup-bedrock-region"
                                  value={bedrockRegion}
                                  onChange={(e) => setBedrockRegionState(e.target.value)}
                                  placeholder={t('settings.ai.cloud.awsRegionPlaceholder')}
                                  autoComplete="off"
                                  spellCheck={false}
                                />
                              </div>
                              <div>
                                <label
                                  className="mb-1 block text-[12px] font-medium text-foreground"
                                  htmlFor="setup-bedrock-profile"
                                >
                                  {t('settings.ai.cloud.inferenceProfile')}
                                </label>
                                <Input
                                  id="setup-bedrock-profile"
                                  value={bedrockProfile}
                                  onChange={(e) => setBedrockProfileState(e.target.value)}
                                  placeholder={t('settings.ai.cloud.inferenceProfilePlaceholder')}
                                  autoComplete="off"
                                  spellCheck={false}
                                />
                              </div>
                            </>
                          )}
                          {cloudProvider === 'custom' && (
                            <div>
                              <label
                                className="mb-1 block text-[12px] font-medium text-foreground"
                                htmlFor="setup-custom-api"
                              >
                                {t('settings.ai.cloud.baseUrl')}
                              </label>
                              <Input
                                id="setup-custom-api"
                                aria-describedby="setup-custom-api-hint"
                                value={apiUrl}
                                onChange={(e) => onApiUrlChange(e.target.value)}
                                placeholder={t('settings.ai.cloud.baseUrlPlaceholder')}
                                autoComplete="off"
                                spellCheck={false}
                              />
                              <p id="setup-custom-api-hint" className="mt-1 text-[11.5px] text-muted-foreground">
                                {t('settings.ai.cloud.baseUrlHint')}
                              </p>
                            </div>
                          )}
                        </Panel>
                      )}

                      {cloudProvider === 'litellm' ? (
                        <Panel className="mt-4 p-4" data-setup-litellm>
                          <LiteLlmFields
                            variant="setup"
                            ensureProvider={ensureLitellmProvider}
                            onConnectedChange={setLitellmModel}
                          />
                        </Panel>
                      ) : (
                      <Panel className="mt-4 p-4">
                        {isGuidedProvider(cloudProvider) && (
                          <div className="mb-4" data-setup-key-guide={cloudProvider}>
                            <ol className="mb-3 list-decimal space-y-0.5 pl-4 text-[12.5px] leading-snug text-muted-foreground">
                              {KEY_GUIDE[cloudProvider].steps().map((stepText) => (
                                <li key={stepText}>{stepText}</li>
                              ))}
                            </ol>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => void ipc().shell.openExternal(KEY_PAGE_URL[cloudProvider])}
                              aria-label={KEY_GUIDE[cloudProvider].openAria?.()}
                            >
                              {KEY_GUIDE[cloudProvider].open()}
                              <ExternalLink aria-hidden="true" />
                            </Button>
                          </div>
                        )}
                        <label
                          className="mb-1.5 block text-[13px] font-medium text-foreground"
                          htmlFor="setup-cloud-key"
                        >
                          {t('setup.cloud.keyLabel')}
                        </label>
                        <div className="flex gap-2">
                          <Input
                            id="setup-cloud-key"
                            type="password"
                            value={cloudApiKey}
                            onChange={(e) => onKeyChange(e.target.value)}
                            onPaste={(e) => {
                              // Test straight away on paste: the usual path is
                              // copy from the provider page, paste, done.
                              const pasted = e.clipboardData.getData('text').trim();
                              if (!pasted || cloudApiKey.trim()) return;
                              e.preventDefault();
                              onKeyChange(pasted);
                              if (isGuidedProvider(cloudProvider)) void connect(pasted);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void connect();
                              }
                            }}
                            placeholder={
                              cloudProvider === 'anthropic'
                                ? t('settings.ai.cloud.anthropicKeyPlaceholder')
                                : cloudProvider === 'openrouter'
                                  ? t('settings.ai.cloud.openrouterKeyPlaceholder')
                                  : cloudProvider === 'bedrock'
                                    ? t('settings.ai.cloud.bedrockKeyPlaceholder')
                                    : t('settings.ai.cloud.openaiKeyPlaceholder')
                            }
                            autoComplete="off"
                            spellCheck={false}
                            aria-describedby="setup-cloud-key-status"
                          />
                          <Button
                            variant="secondary"
                            onClick={() => void connect()}
                            disabled={!cloudFieldsReady || (connection.state === 'testing' && connectionCurrent)}
                          >
                            {connection.state === 'testing' && connectionCurrent
                              ? t('setup.cloud.testing')
                              : t('setup.cloud.connect')}
                          </Button>
                        </div>
                        <div id="setup-cloud-key-status" role="status" className="mt-2 min-h-[18px] text-[12px]">
                          {connected ? (
                            <span className="inline-flex items-center gap-1.5 text-foreground" data-setup-cloud-ok>
                              <Check className="size-3.5" aria-hidden="true" />
                              {t('setup.cloud.connected', { model: connectedModel })}
                            </span>
                          ) : connection.state === 'error' && connectionCurrent ? (
                            <span className="text-destructive" data-setup-cloud-error>
                              {connection.message}
                            </span>
                          ) : connection.state === 'testing' && connectionCurrent ? (
                            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                              <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                              {t('setup.cloud.testingWith', { provider: PROVIDER_NAME[cloudProvider] })}
                            </span>
                          ) : trimmedKey && isGuidedProvider(cloudProvider) && detectCloudProvider(trimmedKey) ? (
                            <span className="text-muted-foreground" data-setup-cloud-detected>
                              {t('setup.cloud.detected', { provider: PROVIDER_NAME[cloudProvider] })}
                            </span>
                          ) : null}
                        </div>
                        {connected && connection.state === 'ok' && connection.warning === 'no_credit' && (
                          <Muted className="mt-1 text-[12px]">{t('setup.cloud.warningNoCredit')}</Muted>
                        )}
                        <Muted className="mt-2 text-[11.5px]">{t('setup.cloud.keyStorage')}</Muted>
                      </Panel>
                      )}
                    </div>
                  )}
                </div>

                <div className="mt-8 flex items-center justify-between gap-3">
                  <Button variant="ghost" onClick={() => setStage('you')}>
                    <ArrowLeft aria-hidden="true" />
                    {t('setup.back')}
                  </Button>
                  <div className="flex flex-col items-end gap-1">
                    <Button
                      size="lg"
                      onClick={runSetup}
                      disabled={running || !canBegin}
                      title={summaryMode === 'cloud' && !canBegin ? t('setup.cloud.connectFirstTitle') : undefined}
                    >
                      {t('setup.begin')}
                    </Button>
                    {summaryMode === 'cloud' && !canBegin && (
                      <Muted className="text-[12px]">
                        {cloudProvider === 'litellm'
                          ? t('setup.cloud.litellm.testToContinue')
                          : t('setup.cloud.connectToContinue')}
                      </Muted>
                    )}
                  </div>
                </div>
                {(parakeetStage !== null || whisperPull !== null) && (
                  <Muted className="mt-4 text-center text-[12px]" data-setup-background-hint>
                    {t('setup.engine.backgroundHint')}
                  </Muted>
                )}
              </>
            )}

            {stage === 'ready' && (
              <>
                {done && (
                  <Panel className="mb-4 p-6 text-center" data-setup-done>
                    <div className="mb-1 font-serif text-[20px] text-foreground">{t('setup.done.cardTitle')}</div>
                    <Muted className="mx-auto mb-5 max-w-[420px] text-[13px]">
                      {summaryMode === 'later' ? t('setup.done.cardBodyLater') : t('setup.done.cardBody')}
                    </Muted>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button size="lg" onClick={() => void startFirstNote()}>
                        <Mic aria-hidden="true" />
                        {t('setup.done.startNote')}
                      </Button>
                      <Button size="lg" variant="outline" onClick={() => void finishOnboarding()}>
                        {t('setup.continueToApp')}
                      </Button>
                    </div>
                  </Panel>
                )}
                <Panel data-setup-steps>
                  {steps.map((step, i) => (
                    <React.Fragment key={step.id}>
                      {i > 0 && <Divider />}
                      <StepCard step={step} />
                    </React.Fragment>
                  ))}
                </Panel>
                {!done && (
                  <div className="mt-6 flex flex-col items-center gap-2">
                    {running ? (
                      <Muted className="text-center text-[12px]">{t('setup.ready.runningHint')}</Muted>
                    ) : anyFailed ? (
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <Button size="lg" onClick={runSetup}>
                          {t('setup.retry')}
                        </Button>
                        {statuses.transcription === 'failed' && (
                          <Button size="lg" variant="outline" onClick={() => setStage('you')}>
                            {t('setup.speech.change')}
                          </Button>
                        )}
                        {statuses.ollama === 'failed' && (
                          <Button size="lg" variant="outline" onClick={() => setStage('engine')}>
                            {t('setup.changeEngine')}
                          </Button>
                        )}
                      </div>
                    ) : null}
                  </div>
                )}
              </>
            )}
          </div>

        </div>

        {/* During a recording the bottom dock (pill on an opaque band, fade above)
            is back on this route, so the footer keeps clear of it as the page
            used to; otherwise it rests on the bottom edge. */}
        <footer
          className={cn(
            'mx-auto w-full max-w-[640px] shrink-0 px-4 sm:px-8',
            recordingActive ? 'pb-32' : 'pb-3',
          )}
        >
          <div className="border-t border-border pt-3">
            <button
              type="button"
              onClick={() => setDebugOpen((o) => !o)}
              aria-expanded={debugOpen}
              className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span>{t('setup.debugConsole')}</span>
              <span aria-hidden="true">{debugOpen ? '−' : '+'}</span>
            </button>
            {debugOpen && (
              <pre className="mt-3 h-64 max-h-[35vh] overflow-auto rounded border border-border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed text-foreground">
                {logs.length === 0 ? t('setup.debugEmpty') : logs.join('\n')}
              </pre>
            )}
          </div>

          <div className="mt-2 text-center text-xs text-muted-foreground">
            <a
              href="https://github.com/stenolabs/stenoai/issues"
              target="_blank"
              rel="noreferrer"
              className="hover:text-foreground"
            >
              {t('setup.reportIssue')}
            </a>
          </div>
        </footer>
      </div>
    </div>
  );
}
