import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { UpdateErrorEvent } from '@/lib/ipc';
import { UpdateToast } from './UpdateToast';

const mocks = vi.hoisted(() => ({
  downloaded: (_: { version: string }) => {},
  error: (_: UpdateErrorEvent) => {},
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    on: {
      updateDownloaded: (cb: typeof mocks.downloaded) => { mocks.downloaded = cb; return () => {}; },
      updateError: (cb: typeof mocks.error) => { mocks.error = cb; return () => {}; },
    },
  }),
}));

beforeEach(() => {
  render(<UpdateToast />);
  act(() => mocks.downloaded({ version: '9.9.9' }));
});

it('takes the restart back when it failed, and offers it again with the next download', () => {
  act(() => mocks.error({ message: 'failed', installFailed: true, canRetry: false }));
  expect(screen.getByRole('status').textContent).toContain("Update v9.9.9 wasn't installed");
  expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
  act(() => mocks.downloaded({ version: '9.9.9' }));
  expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy();
});

it('keeps the restart when only a later check failed', () => {
  act(() => mocks.error({ message: 'offline', installFailed: false, canRetry: false }));
  expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy();
});

it('says so when an update that can be tried again was not installed', () => {
  act(() => mocks.error({ message: 'cancelled', installFailed: true, canRetry: true }));
  expect(screen.getByRole('status').textContent).toContain("Update v9.9.9 wasn't installed");
  expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy();
});
