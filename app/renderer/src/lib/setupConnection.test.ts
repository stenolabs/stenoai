import { describe, expect, it } from 'vitest';
import { connectionTarget, isConnectionCurrent, latestOnlyRunner } from './setupConnection';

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

describe('connection tests started while one runs', () => {
  it('run one after another, skip a replaced one, and only the newest reports', async () => {
    const run = latestOnlyRunner();
    const log: string[] = [];
    let releaseFirst!: () => void;
    const first = run(async (isLatest) => {
      log.push('first starts');
      await new Promise<void>((r) => { releaseFirst = r; });
      log.push(`first ends, reports: ${isLatest()}`);
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toEqual(['first starts']);
    const second = run(async () => { log.push('second runs'); });
    const third = run(async (isLatest) => { log.push(`third runs, reports: ${isLatest()}`); });
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toEqual(['first starts']);
    releaseFirst();
    await Promise.all([first, second, third]);
    expect(log).toEqual(['first starts', 'first ends, reports: false', 'third runs, reports: true']);
  });

  it('a failed test does not stop the next one', async () => {
    const run = latestOnlyRunner();
    await expect(run(async () => { throw new Error('refused'); })).rejects.toThrow('refused');
    let ran = false;
    await run(async () => { ran = true; });
    expect(ran).toBe(true);
  });
});
