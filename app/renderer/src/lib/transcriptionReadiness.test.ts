import { describe, expect, it } from 'vitest';
import type {
  GetTranscriptionEngineResponse,
  ListWhisperModelsResponse,
  ParakeetStatusResponse,
  TranscriptionEngine,
} from '@/lib/ipc';
import { TranscriptionStatusError, transcriptionReadiness } from './transcriptionReadiness';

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
    Object.entries(installed).map(([id, ok]) => [
      id,
      { name: `Whisper ${id}`, size: '1.6GB', installed: ok },
    ]),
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
    ).toEqual({
      ready: false,
      install: 'whisper',
      model: 'large-v3-turbo',
      name: 'Whisper large-v3-turbo',
      size: '1.6GB',
    });
  });

  it('counts only the selected Whisper model, not another one on disk', () => {
    expect(
      transcriptionReadiness({
        engine: engine('whisper'),
        parakeet: parakeet(false),
        whisper: whisper('large-v3-turbo', { 'large-v3-turbo': false, small: true }),
      }),
    ).toMatchObject({ ready: false, install: 'whisper', model: 'large-v3-turbo' });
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

  it('is ready on the cloud engine without any local model', () => {
    expect(
      transcriptionReadiness({
        engine: engine('openai-asr'),
        parakeet: parakeet(false),
        whisper: whisper('large-v3-turbo', {}),
      }),
    ).toEqual({ ready: true });
  });

  it('flags cloud transcription without an API key, without blocking', () => {
    const cloud = (api_key_set: boolean) => ({
      success: true as const,
      api_url: 'https://api.openai.com/v1',
      api_key_set,
      model: 'whisper-1',
    });
    expect(
      transcriptionReadiness({
        engine: engine('openai-asr'),
        parakeet: parakeet(false),
        whisper: whisper('large-v3-turbo', {}),
        cloud: cloud(false),
      }),
    ).toEqual({ ready: true, cloudKeyMissing: true });
    expect(
      transcriptionReadiness({
        engine: engine('openai-asr'),
        parakeet: parakeet(false),
        whisper: whisper('large-v3-turbo', {}),
        cloud: cloud(true),
      }),
    ).toEqual({ ready: true });
  });

  it('refuses to guess when neither the engine nor a model list can be read', () => {
    for (const lists of [
      { parakeet: null, whisper: null },
      { parakeet: failed, whisper: whisper('large-v3-turbo', {}) },
      { parakeet: parakeet(false), whisper: failed },
    ]) {
      expect(() => transcriptionReadiness({ engine: failed, ...lists })).toThrow(
        TranscriptionStatusError,
      );
    }
    expect(
      transcriptionReadiness({
        engine: null,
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

  it('refuses to guess when the selected engine has no readable model status', () => {
    expect(() =>
      transcriptionReadiness({
        engine: engine('whisper'),
        parakeet: parakeet(true),
        whisper: failed,
      }),
    ).toThrow(TranscriptionStatusError);
    expect(() =>
      transcriptionReadiness({
        engine: engine('whisper'),
        parakeet: parakeet(false),
        whisper: whisper('', { 'large-v3-turbo': true }),
      }),
    ).toThrow(TranscriptionStatusError);
    expect(() =>
      transcriptionReadiness({
        engine: engine('parakeet'),
        parakeet: null,
        whisper: whisper('large-v3-turbo', { 'large-v3-turbo': true }),
      }),
    ).toThrow(TranscriptionStatusError);
  });
});
