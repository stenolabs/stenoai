import { describe, expect, it } from 'vitest';
import { connectionTarget, isConnectionCurrent } from './setupConnection';

const bedrock = { apiUrl: '', bedrockRegion: 'us-east-1', bedrockProfile: '' };

describe('setup connection test', () => {
  it('holds only for the key, service and target it was made with', () => {
    const tested = { key: 'k', provider: 'bedrock' as const, target: connectionTarget('bedrock', bedrock) };
    expect(isConnectionCurrent(tested, 'k', 'bedrock', bedrock)).toBe(true);
    expect(isConnectionCurrent(tested, 'k2', 'bedrock', bedrock)).toBe(false);
    expect(isConnectionCurrent(tested, 'k', 'openai', bedrock)).toBe(false);
  });

  it('no longer holds once the Bedrock region or profile changes', () => {
    const tested = { key: 'k', provider: 'bedrock' as const, target: connectionTarget('bedrock', bedrock) };
    expect(isConnectionCurrent(tested, 'k', 'bedrock', { ...bedrock, bedrockRegion: 'eu-central-1' })).toBe(false);
    expect(isConnectionCurrent(tested, 'k', 'bedrock', { ...bedrock, bedrockProfile: 'eu.anthropic.x' })).toBe(false);
    expect(isConnectionCurrent(tested, 'k', 'bedrock', { ...bedrock, bedrockRegion: ' us-east-1 ' })).toBe(true);
  });

  it('no longer holds once the custom server address changes', () => {
    const fields = { apiUrl: 'https://a.example/v1', bedrockRegion: '', bedrockProfile: '' };
    const tested = { key: 'k', provider: 'custom' as const, target: connectionTarget('custom', fields) };
    expect(isConnectionCurrent(tested, 'k', 'custom', fields)).toBe(true);
    expect(isConnectionCurrent(tested, 'k', 'custom', { ...fields, apiUrl: 'https://b.example/v1' })).toBe(false);
  });

  it('ignores fields the service does not use', () => {
    const fields = { apiUrl: '', bedrockRegion: 'us-east-1', bedrockProfile: '' };
    const tested = { key: 'k', provider: 'openai' as const, target: connectionTarget('openai', fields) };
    expect(isConnectionCurrent(tested, 'k', 'openai', { ...fields, bedrockRegion: 'eu-west-1', apiUrl: 'x' })).toBe(true);
  });
});
