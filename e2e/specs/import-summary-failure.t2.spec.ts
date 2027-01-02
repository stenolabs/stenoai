import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from '../fixtures/electron';
import { startMockOllama } from '../fixtures/mock-ollama';
import { makeWav } from '../fixtures/make-wav';
import { skipWithoutSecureStorage } from '../fixtures/secure-storage';
import { settleSetupGate } from '../fixtures/setup-gate';
import { writeUserConfig } from '../fixtures/user-config';

/**
 * T2 - an import whose automatic summary fails keeps its full transcript and
 * its audio, says why in the notification and on the note (also when it is
 * opened again), and "Generate notes" then works. Drives the real queue,
 * backend and notification.
 *
 * Model-free: a local server plays the OpenAI-compatible transcription service,
 * and the summary fails because the cloud provider has no API key. The dummy
 * transcription key needs secure storage, so this skips loudly without it.
 */

const TRANSCRIPT = 'The synthetic release ships on Friday and the budget review is on Monday.';
const SUMMARY = 'The release ships on Friday.';

const toasts = (app: ElectronApplication): Page[] =>
  app.windows().filter((w) => !w.isClosed() && w.url().includes('#/notification'));
const toastText = async (app: ElectronApplication) =>
  (await Promise.all(toasts(app).map((w) => w.locator('body').innerText().catch(() => '')))).join('\n');

test('a failed automatic summary keeps the transcript, names the cause and can be retried', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);

  // Answers only once the app shows the Processing screen, from where the note
  // opens by itself after the failure.
  let transcribe = () => {};
  const waiting = new Promise<void>((resolve) => { transcribe = resolve; });
  const asr = createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      await waiting;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: TRANSCRIPT, segments: [{ start: 0, end: 4, text: TRANSCRIPT }] }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    asr.once('error', reject);
    asr.listen(0, '127.0.0.1', resolve);
  });
  const ollama = await startMockOllama({ port: 0, chatReply: `## Summary\n\n${SUMMARY}` });

  try {
    writeUserConfig(userDataDir, {
      transcription_engine: 'openai-asr',
      openai_asr_api_url: `http://127.0.0.1:${(asr.address() as AddressInfo).port}/v1`,
      auto_summarize_enabled: true,
      ai_provider: 'cloud',
      cloud_provider: 'openai',
      remote_ollama_url: ollama.url,
      privacy_notice_seen: true,
    });
    const { app, page } = await launchApp({ releaseHighlightsSeen: true });
    await skipWithoutSecureStorage(app);
    await settleSetupGate(page);
    const key = await page.evaluate(() => window.stenoai.openaiAsr.setKey('synthetic-test-key'));
    expect(key.success).toBe(true);

    const source = makeWav(path.join(userDataDir, 'planning.wav'), { seconds: 5 });
    const queued = await page.evaluate((file) => window.stenoai.recording.processFile(file, 'Planning'), source);
    expect(queued.success).toBe(true);
    await page.evaluate(() => { window.location.hash = '#/meetings/processing'; });
    await expect(page).toHaveURL(/#\/meetings\/processing$/);
    // As when another app is in front: no notification to someone who is watching.
    await page.evaluate(() => { document.hasFocus = () => false; });
    transcribe();

    // The note opens by itself and names the cause.
    const failure = page.getByTestId('reprocess-retry');
    await expect(failure).toContainText('The AI service is not configured.', { timeout: 60_000 });
    await expect.poll(() => toastText(app)).toContain('Notes weren’t generated');
    const note = path.join(userDataDir, 'output', 'planning_summary.md');
    expect(readFileSync(note, 'utf8')).toContain(TRANSCRIPT);
    expect(existsSync(path.join(userDataDir, 'recordings', 'planning.wav'))).toBe(true);

    // Still there when the note is opened again.
    await page.evaluate(() => { window.location.hash = '#/meetings'; });
    await expect(failure).toHaveCount(0);
    await page.getByText('Planning', { exact: true }).first().click();
    await expect(failure).toContainText('The AI service is not configured.');

    const provider = await page.evaluate(() => window.stenoai.ai.setProvider('remote'));
    expect(provider.success).toBe(true);
    await failure.getByRole('button', { name: 'Generate notes' }).click();
    // The streamed text shows before the note is written, so wait for the saved one.
    // toPass also retries a read that Windows refuses while the file is replaced.
    await expect(() => expect(readFileSync(note, 'utf8')).toContain(SUMMARY)).toPass({ timeout: 30_000 });
    await expect(page.getByTestId('inline-note')).toContainText(SUMMARY);
    await expect(failure).toHaveCount(0);
    expect(readFileSync(note, 'utf8')).toContain(TRANSCRIPT);
  } finally {
    transcribe();
    await ollama.close();
    asr.closeAllConnections();
    await new Promise((resolve) => asr.close(resolve));
  }
});
