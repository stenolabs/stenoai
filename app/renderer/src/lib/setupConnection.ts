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

/**
 * Runs connection tests one after another, since each one saves the provider
 * settings before it tests them. A test that a newer one has replaced while it
 * waited does not run, and `isLatest` tells a running one whether it may still
 * report its result.
 */
export function latestOnlyRunner() {
  let latest = 0;
  let chain: Promise<void> = Promise.resolve();
  return (run: (isLatest: () => boolean) => Promise<void>): Promise<void> => {
    const mine = ++latest;
    const isLatest = () => mine === latest;
    const next = chain.then(() => (isLatest() ? run(isLatest) : undefined));
    chain = next.catch(() => undefined);
    return next;
  };
}
