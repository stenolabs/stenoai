import { describe, expect, it } from 'vitest';
import { DEFAULT_CLOUD_MODEL, describeModel, modelTier, RECOMMENDED_CLOUD_MODELS } from './modelNames';

describe('describeModel', () => {
  it('names and tiers the common models', () => {
    expect(describeModel('gpt-4o-mini')).toEqual({ name: 'GPT-4o mini', tier: 'fast' });
    expect(describeModel('claude-opus-4-1-20250805')).toEqual({ name: 'Claude Opus 4.1', tier: 'best' });
    expect(describeModel('claude-sonnet-5-6')).toEqual({ name: 'Claude Sonnet 5.6', tier: 'balanced' });
    expect(describeModel('google/gemini-2.5-flash')).toEqual({ name: 'Gemini 2.5 Flash', tier: 'fast' });
    expect(describeModel('gemma4:e4b-it-qat')).toEqual({ name: 'Gemma 4 E4B', tier: 'balanced' });
  });

  it('shortens unknown local tags and leaves unknown cloud ids alone, untiered', () => {
    expect(describeModel('qwen3:8b')).toEqual({ name: 'Qwen 3 8B' });
    expect(describeModel('mistral/some-model')).toEqual({ name: 'mistral/some-model' });
    expect(modelTier('mistral/some-model')).toBeUndefined();
  });

  it('every recommended and default cloud model has a friendly name and tier', () => {
    const ids = [...Object.values(RECOMMENDED_CLOUD_MODELS).flat(), ...Object.values(DEFAULT_CLOUD_MODEL)];
    for (const id of ids) expect(modelTier(id), id).toBeDefined();
  });

  it('suggests current Claude models, not the ones Anthropic has retired', () => {
    expect(RECOMMENDED_CLOUD_MODELS.anthropic).toEqual(
      expect.arrayContaining(['claude-sonnet-5-6', 'claude-opus-5-6']),
    );
    expect(RECOMMENDED_CLOUD_MODELS.anthropic).toContain(DEFAULT_CLOUD_MODEL.anthropic);
    for (const id of ['claude-sonnet-4-5-20250929', 'claude-opus-4-1-20250805']) {
      expect(RECOMMENDED_CLOUD_MODELS.anthropic).not.toContain(id);
    }
  });

  it('suggests current OpenAI models, not the ones OpenAI has shut down', () => {
    expect(RECOMMENDED_CLOUD_MODELS.openai).toEqual(['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol']);
    expect(DEFAULT_CLOUD_MODEL.openai).toBe('gpt-6-luna');
    for (const id of ['gpt-5', 'gpt-5-mini', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini']) {
      expect(RECOMMENDED_CLOUD_MODELS.openai).not.toContain(id);
    }
  });
});
