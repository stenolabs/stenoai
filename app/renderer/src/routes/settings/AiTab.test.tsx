import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

type Models = 'ready' | 'missing' | 'unavailable' | 'unknown' | undefined;
type Progress = { percent: number; phase: string } | null;

function idleMutation() {
  return { mutate: vi.fn(), isPending: false, isError: false, variables: undefined as string | undefined };
}

const diarization = vi.hoisted(() => ({
  engine: { data: 'sortformer' as string | undefined, isError: false, refetch: vi.fn() },
  models: { data: 'ready' as Models },
  mutation: {
    mutate: vi.fn(),
    isPending: false,
    isError: false,
    variables: undefined as string | undefined,
  },
  download: {
    progress: null as Progress,
    clearProgress: vi.fn(),
    download: {
      mutate: vi.fn(),
      isPending: false,
      isError: false,
      variables: undefined as string | undefined,
    },
  },
}));

const transcription = vi.hoisted(() => ({
  engine: {
    data: undefined as 'parakeet' | 'whisper' | 'openai-asr' | undefined,
    isLoading: true,
    isError: false,
  },
}));

// Only macOS has a choice of speaker detection engines.
vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  isMac: true,
  isLinux: false,
  canSeparateSpeakers: true,
  SPEAKER_MODELS_SIZE: '250 MB',
}));

vi.mock('@/hooks/useSettings', () => ({
  useIdentityMatchingEnabledSetting: () => ({ data: false }),
  useSetIdentityMatchingEnabled: () => ({ mutate: vi.fn() }),
  useLanguageSetting: () => ({ data: 'auto' }),
  useSetLanguage: () => idleMutation(),
  useKeepRecordingsSetting: () => ({ data: false }),
  useSetKeepRecordings: () => idleMutation(),
}));

vi.mock('@/hooks/useSetup', () => ({ useSetupTranscriptionBusy: () => false }));

vi.mock('@/hooks/useModels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useModels')>()),
  useDiarizationEngine: () => diarization.engine,
  useDiarizationModelsState: () => diarization.models,
  useDownloadDiarizationModels: () => diarization.download,
  useSetDiarizationEngine: () => diarization.mutation,
  useTranscriptionEngine: () => transcription.engine,
  useParakeetModels: () => ({ data: undefined }),
  useWhisperModels: () => ({ data: undefined }),
  usePullLanguageModel: () => idleMutation(),
  useSetLanguageModelsEnabled: () => idleMutation(),
  useSetActiveTranscription: () => idleMutation(),
  usePullParakeetModel: () => idleMutation(),
  usePullWhisperModel: () => idleMutation(),
}));

import { SpeakerIdentificationSetting, SpeakerSeparationSetting } from './ai/SpeakerSettings';
import { TranscriptionSection } from './ai/TranscriptionSection';

describe('Parakeet language hint', () => {
  beforeEach(() => {
    transcription.engine = { data: undefined, isLoading: true, isError: false };
  });

  test('waits for a resolved Parakeet engine even when the model picker is absent', () => {
    const { rerender } = render(<TranscriptionSection />);
    expect(screen.queryByTestId('language-engine-hint')).toBeNull();

    transcription.engine = { data: 'parakeet', isLoading: false, isError: false };
    rerender(<TranscriptionSection />);
    expect(screen.getByTestId('language-engine-hint').textContent).toContain(
      'Switch to Whisper in the model settings.',
    );
    expect(screen.queryByTestId('transcription-model-select')).toBeNull();
  });

  test.each(['whisper', 'openai-asr'] as const)('hides the hint for %s', (engine) => {
    transcription.engine = { data: engine, isLoading: false, isError: false };
    render(<TranscriptionSection />);
    expect(screen.queryByTestId('language-engine-hint')).toBeNull();
  });

  test('hides the hint when reading the engine fails', () => {
    transcription.engine = { data: undefined, isLoading: false, isError: true };
    render(<TranscriptionSection />);
    expect(screen.queryByTestId('language-engine-hint')).toBeNull();
  });
});

describe('Speaker identification setting', () => {
  test('describes itself to assistive technology', () => {
    render(<SpeakerIdentificationSetting />);

    // The wiring is what this guards: the switch must point at a description
    // element that actually exists and carries text. The wording itself is
    // asserted by the copy inventory, not here, so a copy edit doesn't have to
    // touch this test to stay honest.
    const toggle = screen.getByRole('switch', { name: 'Speaker identification' });
    const descriptionId = toggle.getAttribute('aria-describedby');
    expect(descriptionId).toBe('speaker-identification-description');
    const description = document.getElementById(descriptionId!);
    expect(description).not.toBeNull();
    expect(description!.textContent?.trim()).toBe('Optional and off by default.');
  });
});

describe('Individual speakers row with the engine picker', () => {
  beforeEach(() => {
    diarization.engine = { data: 'sortformer', isError: false, refetch: vi.fn() };
    diarization.models = { data: 'ready' };
    diarization.mutation = idleMutation();
    diarization.download = { progress: null, clearProgress: vi.fn(), download: idleMutation() };
  });

  function picker() {
    const trigger = screen.getByRole('combobox', { name: 'Speaker detection' });
    expect(trigger.getAttribute('aria-describedby')).toBe('speaker-models-description');
    expect(document.getElementById('speaker-models-description')?.textContent).toContain(
      'Runs on your device',
    );
    return trigger as HTMLButtonElement;
  }

  test('installed models show Installed next to the saved engine', () => {
    render(<SpeakerSeparationSetting />);

    expect(picker().textContent).toContain('Standard');
    expect(picker().disabled).toBe(false);
    expect(screen.getByText('Installed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test("Download fetches the saved engine's models without re-saving it", () => {
    diarization.engine = { data: 'nemotron3', isError: false, refetch: vi.fn() };
    diarization.models = { data: 'missing' };
    render(<SpeakerSeparationSetting />);

    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(diarization.download.download.mutate).toHaveBeenCalledWith('nemotron3');
    expect(diarization.mutation.mutate).not.toHaveBeenCalled();
  });

  test('a failed check still offers the download', () => {
    diarization.models = { data: 'unknown' };
    render(<SpeakerSeparationSetting />);
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  });

  test('a build without the speaker sidecar says so instead of offering the picker', () => {
    diarization.models = { data: 'unavailable' };
    render(<SpeakerSeparationSetting />);

    expect(screen.getByText('Not available on this computer.')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  });

  test("shows the download's progress and locks the picker while it runs", () => {
    diarization.models = { data: 'missing' };
    diarization.download = {
      ...diarization.download,
      progress: { percent: 37, phase: 'downloading' },
      download: { ...idleMutation(), isPending: true, variables: 'sortformer' },
    };
    render(<SpeakerSeparationSetting />);

    expect(picker().disabled).toBe(true);
    const bar = screen.getByRole('progressbar', { name: 'Speaker model download progress' });
    expect(bar.getAttribute('aria-valuenow')).toBe('37');
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  });

  test('locks the picker on the pending engine while switching downloads it', () => {
    diarization.models = { data: 'ready' };
    diarization.mutation = { ...idleMutation(), isPending: true, variables: 'nemotron3' };
    render(<SpeakerSeparationSetting />);

    expect(picker().disabled).toBe(true);
    expect(picker().textContent).toContain('Nemotron 3');
  });

  test('a failed switch keeps the previous engine and says so', () => {
    diarization.mutation = { ...idleMutation(), isError: true, variables: 'nemotron3' };
    render(<SpeakerSeparationSetting />);

    expect(picker().textContent).toContain('Standard');
    expect(screen.getByRole('alert').textContent).toContain('previous model is still active');
  });

  test('a failed Download says so and offers a retry', () => {
    diarization.models = { data: 'missing' };
    diarization.download = {
      ...diarization.download,
      download: { ...idleMutation(), isError: true, variables: 'sortformer' },
    };
    render(<SpeakerSeparationSetting />);

    expect(screen.getByRole('alert').textContent).toContain('Download failed');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(diarization.download.download.mutate).toHaveBeenCalledWith('sortformer');
  });

  test('a failed setting read locks the picker and retries the read', () => {
    diarization.engine = { data: undefined, isError: true, refetch: vi.fn() };
    render(<SpeakerSeparationSetting />);

    expect(picker().disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toContain(
      'Could not load the speaker detection setting',
    );
    fireEvent.click(screen.getByTestId('diarization-engine-retry'));
    expect(diarization.engine.refetch).toHaveBeenCalledOnce();
  });

  test('a failed engine read shows the error in danger colour but keeps the retry button in ink', () => {
    diarization.engine = { data: undefined, isError: true, refetch: vi.fn() };
    render(<SpeakerSeparationSetting />);

    const alert = screen.getByRole('alert');
    const retry = screen.getByTestId('diarization-engine-retry');
    // The button inherits colour from its parents, so the danger colour must
    // sit on the message only.
    expect(retry.closest('[style*="--danger"]')).toBeNull();
    expect(alert.querySelector('[style*="--danger"]')?.textContent).toBeTruthy();
  });
});
