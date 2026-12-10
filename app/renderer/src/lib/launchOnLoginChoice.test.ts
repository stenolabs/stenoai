import { describe, expect, it } from 'vitest';
import { launchOnLoginToApplyOnLeave } from './launchOnLoginChoice';

describe('launchOnLoginToApplyOnLeave', () => {
  it('applies the shown value on Linux when the switch was never touched', () => {
    expect(launchOnLoginToApplyOnLeave({ isLinux: true, touched: false, persisted: true })).toBe(true);
    expect(launchOnLoginToApplyOnLeave({ isLinux: true, touched: false, persisted: false })).toBe(false);
  });

  it('writes nothing once the switch was touched, so a stale value cannot win', () => {
    // Toggle off, then Continue before the optimistic update lands: the query
    // still says true, but the toggle's own write is the user's choice.
    expect(launchOnLoginToApplyOnLeave({ isLinux: true, touched: true, persisted: true })).toBeNull();
  });

  it('writes nothing before the setting has loaded', () => {
    expect(launchOnLoginToApplyOnLeave({ isLinux: true, touched: false, persisted: undefined })).toBeNull();
  });

  it('never writes on macOS or Windows, which re-apply at startup', () => {
    expect(launchOnLoginToApplyOnLeave({ isLinux: false, touched: false, persisted: true })).toBeNull();
  });
});
