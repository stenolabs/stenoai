import { test, expect } from '../fixtures/electron';
import { startMockAdapter } from '../fixtures/mock-adapter';
import { realUserDataDir, fileSig } from '../fixtures/real-user-data';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { settleSetupGate } from '../fixtures/setup-gate';

/**
 * T2 — real bundled backend (no mock IPC), real org-login through a mock
 * adapter. This is the keystone proof: a real sign-in persists `.org-session`
 * (via safeStorage, in getUserDataDir()) and triggers the Python config write,
 * and BOTH must land in the per-test temp dir — never the real user-data dir.
 * A test that fails to isolate but passes is worse than no test, so the real
 * dir is asserted byte-for-byte untouched.
 */
test('real org sign-in persists session + config into the temp dir, real dir untouched', async ({
  launchApp,
  userDataDir,
}) => {
  // Above the 30 s default: the sign-in and the provider switch below each get
  // up to 30 s, and a slow runner can need most of both (#570).
  test.setTimeout(90_000);
  const realOrgSession = path.join(realUserDataDir(), '.org-session');
  const realConfig = path.join(realUserDataDir(), 'config.json');
  const realOrgSessionBefore = fileSig(realOrgSession);
  const realConfigBefore = fileSig(realConfig);

  const adapter = await startMockAdapter();
  try {
    // Start past the release announcement: its modal otherwise covers the
    // Settings sign-in form and swallows the click on a slow runner.
    const { app, page } = await launchApp({ releaseHighlightsSeen: true });

    // safeStorage is required to persist the session. On a headless runner with
    // no usable keyring it is unavailable — skip rather than emit a misleading
    // red. A silent skip would make this keystone-proving test "green but never
    // run", so make it LOUD: warn + annotate so it shows in the CI summary.
    // TODO(PR4): `security unlock-keychain` on the macOS runner so this always
    // executes in CI rather than relying on the runner's default keychain state.
    const encryptionAvailable = await app.evaluate(({ safeStorage }) =>
      safeStorage.isEncryptionAvailable(),
    );
    if (!encryptionAvailable) {
      // eslint-disable-next-line no-console
      console.warn(
        '[t2] SKIPPED keystone proof: safeStorage unavailable — org session cannot persist on this runner.',
      );
      test.info().annotations.push({
        type: 'skip-reason',
        description: 'safeStorage unavailable; keystone not proven on this runner',
      });
    }
    test.skip(!encryptionAvailable, 'safeStorage unavailable on this runner');

    // Settle the setup redirect before leaving '#/', or it can replace Settings.
    await settleSetupGate(page);
    await page.evaluate(() => {
      window.location.hash = '#/settings?tab=organisation';
    });

    await expect(page.getByTestId('org-sign-in-card')).toBeVisible();
    await page.getByPlaceholder('https://steno-adapter.yourcompany.com').fill(adapter.url);
    await page.getByPlaceholder('you@yourcompany.com').fill('e2e@example.com');
    await page.getByPlaceholder('••••••').fill('hunter2');
    await page.getByRole('button', { name: /sign in with password/i }).click();

    // Real login round-trips the mock adapter, writes the session, and kicks
    // the Python config write — allow generous time for the backend subprocess.
    await expect(page.getByTestId('org-signed-in-card')).toBeVisible({ timeout: 30_000 });

    // Keystone, Electron side: the encrypted session landed in the temp dir.
    const tempOrgSession = path.join(userDataDir, '.org-session');
    await expect
      .poll(() => existsSync(tempOrgSession), { timeout: 10_000 })
      .toBe(true);

    // Keystone, Python side: autoSwitchToAdapterOnSignIn() ran the backend,
    // which wrote config.json into the same temp dir. Asserting the provider is
    // 'adapter' ties the write to the keystone path — it's the backend honoring
    // STENOAI_USER_DATA_DIR that produced this file, not a coincidental temp.
    //
    // The two waits are NOT sequential stages of one write. config.json is
    // usually created first by an unrelated backend call (any CLI invocation's
    // migrations lay down defaults, ai_provider 'local'), while the switch to
    // 'adapter' is fire-and-forget and queued behind its own chain of backend
    // cold starts (read provider, then set-ai-provider). On a slow CI runner
    // (~2 s per PyInstaller cold start) it lands several seconds after the
    // file appears, so it gets the same budget as the sign-in itself (#570).
    const tempConfig = path.join(userDataDir, 'config.json');
    await expect.poll(() => existsSync(tempConfig), { timeout: 15_000 }).toBe(true);
    await expect
      .poll(() => {
        try {
          return JSON.parse(readFileSync(tempConfig, 'utf8')).ai_provider;
        } catch {
          return undefined;
        }
      }, { timeout: 30_000 })
      .toBe('adapter');

    // The real user-data dir's keystone files are byte-for-byte untouched.
    expect(fileSig(realOrgSession)).toBe(realOrgSessionBefore);
    expect(fileSig(realConfig)).toBe(realConfigBefore);
  } finally {
    await adapter.close();
  }
});
