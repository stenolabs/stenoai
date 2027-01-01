import { test, expect } from '../fixtures/electron';
import { startMockAdapter } from '../fixtures/mock-adapter';

/**
 * T2 - organisation chat failures reach the chat as a fixed message plus an
 * error code, never as the adapter's own text. Signs in through the real
 * org-login IPC against the mock adapter, then streams through org-chat-stream
 * with the mock answering an HTTP error or an error line. Skips where
 * safeStorage cannot hold the org session (as org-crud.t2).
 */

// The fixed text every chat failure carries (ERROR in app/chat-query.js).
const FIXED_ERROR = 'Unable to answer. Check your AI provider and try again.';

type Done = { queryId: string; success: boolean; error: string | null; errorCode?: string };
type StenoWindow = Window & {
  stenoai: {
    org: {
      login: (url: string, email: string, password: string) => Promise<{ success: boolean }>;
      status: () => Promise<{ signedIn: boolean }>;
      chatStream: (streamId: string, payload: unknown) => void;
    };
    on: { queryDone: (cb: (d: Done) => void) => () => void };
  };
};

test('organisation chat failures carry a code, not the adapter text', async ({ launchApp }) => {
  const adapter = await startMockAdapter();
  try {
    const { app, page } = await launchApp();
    const encryptionAvailable = await app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable());
    test.skip(!encryptionAvailable, 'safeStorage unavailable on this runner');

    const login = await page.evaluate(
      (url) => (window as StenoWindow).stenoai.org.login(url, 'e2e@example.com', 'hunter2'),
      adapter.url,
    );
    expect(login.success).toBe(true);
    await expect.poll(async () => (await page.evaluate(() => (window as StenoWindow).stenoai.org.status())).signedIn).toBe(true);

    const ask = (streamId: string) =>
      page.evaluate(
        (id) =>
          new Promise<Done>((resolve) => {
            const w = window as StenoWindow;
            const off = w.stenoai.on.queryDone((d) => {
              if (d.queryId !== id) return;
              off();
              resolve(d);
            });
            w.stenoai.org.chatStream(id, { question: 'ping' });
          }),
        streamId,
      );

    adapter.setChatStreamFailure({ status: 429 });
    const limited = await ask('org-err-1');
    expect(limited.success).toBe(false);
    expect(limited.errorCode).toBe('rate-limit');
    expect(limited.error).toBe(FIXED_ERROR);

    // The organisation hosts the model, so a missing model is not the local one.
    adapter.setChatStreamFailure({ errorLine: 'model-missing' });
    const missing = await ask('org-err-2');
    expect(missing.success).toBe(false);
    expect(missing.errorCode).toBe('unknown');
    expect(missing.error).toBe(FIXED_ERROR);

    // Still signed in: none of this was a 401.
    expect((await page.evaluate(() => (window as StenoWindow).stenoai.org.status())).signedIn).toBe(true);
  } finally {
    await adapter.close();
  }
});
