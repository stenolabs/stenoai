import { describe, expect, it } from 'vitest';
import { cloudErrorKind, gatewayHost, normalizeGatewayUrl } from './cloudKeys';
import { chatProviderReady, formatActiveModel, shortActiveModel } from './chat';
import { aiProviderName } from './aiError';
import { DEFAULT_CLOUD_MODEL, RECOMMENDED_CLOUD_MODELS } from './modelNames';

describe('normalizeGatewayUrl (mirrors src/cloud_providers.normalize_gateway_url)', () => {
  it('turns any pasted gateway address into the /v1 base', () => {
    const cases: Record<string, string> = {
      'https://litellm.example.com': 'https://litellm.example.com/v1',
      'https://litellm.example.com/': 'https://litellm.example.com/v1',
      'https://litellm.example.com/v1': 'https://litellm.example.com/v1',
      'https://litellm.example.com/v1/': 'https://litellm.example.com/v1',
      '  HTTPS://litellm.example.com/v1/chat/completions ': 'https://litellm.example.com/v1',
      'http://localhost:4000': 'http://localhost:4000/v1',
      'http://10.0.0.5:4000/models': 'http://10.0.0.5:4000/v1',
      'https://gw.example.com/litellm': 'https://gw.example.com/litellm/v1',
    };
    for (const [raw, expected] of Object.entries(cases)) {
      expect(normalizeGatewayUrl(raw)).toBe(expected);
      expect(normalizeGatewayUrl(expected)).toBe(expected);
    }
  });

  it('refuses anything but a plain http(s) URL', () => {
    for (const raw of [
      '',
      'litellm.example.com',
      'ftp://litellm.example.com',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:sk-secret@litellm.example.com',
      'https://litellm.example.com/v1?x=1',
      'https://litellm.example.com/#frag',
      'https://',
    ]) {
      expect(normalizeGatewayUrl(raw)).toBeNull();
    }
  });

  it('names the host a request goes to', () => {
    expect(gatewayHost('https://litellm.example.com:8443/v1')).toBe('litellm.example.com:8443');
    expect(gatewayHost('not a url')).toBe('');
  });
});

describe('LiteLLM across the provider switches', () => {
  it('is chat-ready with a gateway URL, even without a key', () => {
    expect(chatProviderReady({ ai_provider: 'cloud', cloud_provider: 'litellm', cloud_api_url: 'https://gw/v1' })).toBe(true);
    expect(chatProviderReady({ ai_provider: 'cloud', cloud_provider: 'litellm', cloud_api_url: '' })).toBe(false);
    // Other cloud providers still need their key.
    expect(chatProviderReady({ ai_provider: 'cloud', cloud_provider: 'custom', cloud_api_url: 'https://gw/v1' })).toBe(false);
    expect(chatProviderReady({ ai_provider: 'cloud', cloud_provider: 'openai', cloud_api_key_set: true })).toBe(true);
  });

  it('labels the active model', () => {
    const p = { ai_provider: 'cloud' as const, cloud_provider: 'litellm' as const, cloud_model: 'openai/gpt-4o', model: '' };
    expect(formatActiveModel(p)).toBe('LiteLLM · openai/gpt-4o');
    expect(shortActiveModel(p)).toBe('gpt-4o');
    expect(shortActiveModel({ ...p, cloud_model: 'team-claude' })).toBe('team-claude');
  });

  it('names the provider in AI errors and classifies a spent budget', () => {
    expect(aiProviderName({ ai_provider: 'cloud', cloud_provider: 'litellm' })).toBe('your LiteLLM gateway');
    expect(cloudErrorKind(new Error('Error code: 400 - Budget has been exceeded! Current cost: 10'))).toBe('no_credit');
  });

  it('has a default model and no curated list (the gateway supplies it)', () => {
    expect(DEFAULT_CLOUD_MODEL.litellm).toBe('gpt-4o-mini');
    expect(RECOMMENDED_CLOUD_MODELS.litellm).toEqual([]);
  });
});
