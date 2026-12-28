import type { CloudProvider } from '@/lib/ipc';

/** The setup fields a connection test depends on, besides the key. */
export interface ConnectionFields {
  apiUrl: string;
  bedrockRegion: string;
  bedrockProfile: string;
}

/**
 * What a test of `provider` was made against: the server address of a custom
 * endpoint, the region and inference profile of Bedrock, nothing else for the
 * guided services. Setup saves exactly these when it tests, so a test only
 * holds while they are unchanged.
 */
export function connectionTarget(provider: CloudProvider, fields: ConnectionFields): string {
  if (provider === 'custom') return fields.apiUrl.trim();
  if (provider === 'bedrock') return `${fields.bedrockRegion.trim()}\n${fields.bedrockProfile.trim()}`;
  return '';
}

export function isConnectionCurrent(
  tested: { key: string; provider: CloudProvider; target: string },
  key: string,
  provider: CloudProvider,
  fields: ConnectionFields,
): boolean {
  return tested.key === key && tested.provider === provider && tested.target === connectionTarget(provider, fields);
}
