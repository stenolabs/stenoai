import { describe, expect, it } from 'vitest';
import type {
  GetTranscriptionEngineResponse,
  ListWhisperModelsResponse,
  ParakeetStatusResponse,
  TranscriptionEngine,
} from '@/lib/ipc';
import { transcriptionReadiness } from './transcriptionReadiness';

const engine = (e: TranscriptionEngine): GetTranscriptionEngineResponse => ({
  success: true,
  engine: e,
  valid_engines: ['parakeet', 'whisper', 'openai-asr'],
});
const parakeet = (installed: boolean): ParakeetStatusResponse => ({
  success: true,
  model: 'parakeet-tdt-0.6b-v3',
  installed,
});
const whisper = (
  current: string,
  installed: Record<string, boolean>,
): ListWhisperModelsResponse => ({
  success: true,
  current_model: current,
  provider: 'local',
  supported_models: Object.fromEntries(
    Object.entries(installed).map(([name, ok]) => [name, { name, installed: ok }]),
  ),
});
const failed = { success: false as const, error: 'boom' };

describe('transcriptionReadiness', () => {
  it('is not ready on Whisper with only Parakeet installed, and names the Whisper model', () => {
    expect(
      transcriptionReadiness({
        engine: engine('whisper'),
        parakeet: parakeet(true),
        whisper: whisper('large-v3-turbo', { 'large-v3-turbo': false, small: false }),
      }),
    ).toEqual({ ready: false, install: 'whisper', model: 'large-v3-turbo' });
  });

  it('counts only the selected Whisper model, not another one on disk', () => {
    expect(
      transcriptionReadiness({
        engine: engine('whisper'),
        parakeet: parakeet(false),
        whisper: whisper('large-v3-turbo', { 'large-v3-turbo': false, small: true }),
      }),
    ).toEqual({ ready: false, install: 'whisper', model: 'large-v3-turbo' });
  });

  it('is ready on Whisper when the selected model is installed', () => {
    expect(
      transcriptionReadiness({
        engine: engine('whisper'),
        parakeet: parakeet(false),
        whisper: whisper('large-v3-turbo', { 'large-v3-turbo': true }),
      }),
    ).toEqual({ ready: true });
  });

  it('is not ready on Parakeet with only a Whisper model installed', () => {
    expect(
      transcriptionReadiness({
        engine: engine('parakeet'),
        parakeet: parakeet(false),
        whisper: whisper('large-v3-turbo', { 'large-v3-turbo': true }),
      }),
    ).toEqual({ ready: false, install: 'parakeet' });
  });

  it('is ready on Parakeet when Parakeet is installed', () => {
    expect(
      transcriptionReadiness({
        engine: engine('parakeet'),
        parakeet: parakeet(true),
        whisper: whisper('large-v3-turbo', { 'large-v3-turbo': false }),
      }),
    ).toEqual({ ready: true });
  });

  it('keeps the any-model rule for the cloud engine', () => {
    expect(
      transcriptionReadiness({
        engine: engine('openai-asr'),
        parakeet: parakeet(false),
        whisper: whisper('large-v3-turbo', { small: true }),
      }),
    ).toEqual({ ready: true });
    expect(
      transcriptionReadiness({
        engine: engine('openai-asr'),
        parakeet: parakeet(false),
        whisper: whisper('large-v3-turbo', {}),
      }),
    ).toEqual({ ready: false, install: 'parakeet' });
  });

  it('falls back to the any-model rule when the engine cannot be read', () => {
    for (const unknown of [null, failed]) {
      expect(
        transcriptionReadiness({
          engine: unknown,
          parakeet: parakeet(true),
          whisper: whisper('large-v3-turbo', { 'large-v3-turbo': false }),
        }),
      ).toEqual({ ready: true });
    }
  });

  it('falls back when the selected engine has no readable model status', () => {
    expect(
      transcriptionReadiness({
        engine: engine('whisper'),
        parakeet: parakeet(true),
        whisper: failed,
      }),
    ).toEqual({ ready: true });
    expect(
      transcriptionReadiness({
        engine: engine('parakeet'),
        parakeet: null,
        whisper: whisper('large-v3-turbo', { 'large-v3-turbo': true }),
      }),
    ).toEqual({ ready: true });
  });
});
