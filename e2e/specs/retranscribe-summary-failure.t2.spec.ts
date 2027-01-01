import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from '../fixtures/electron';
import { startMockOllama } from '../fixtures/mock-ollama';
import { makeWav } from '../fixtures/make-wav';
import { skipWithoutSecureStorage } from '../fixtures/secure-storage';
import { settleSetupGate } from '../fixtures/setup-gate';
import { writeMeetingMarkdown, writeUserConfig } from '../fixtures/user-config';

/**
 * T2 - Re-transcribe on a note that never got a transcript, while notes cannot
 * be written: the new transcript and My notes are saved anyway, the note stays
 * without notes, the run fails with the cause, and "Generate notes" then
 * works. Drives the real preload bridge and backend (reprocess --retranscribe).
 *
 * Model-free, like import-summary-failure.t2: a local server plays the
 * OpenAI-compatible transcription service, and the summary fails because the
 * cloud provider has no API key. The dummy transcription key needs secure
 * storage, so this skips loudly without it.
 */

const TRANSCRIPT = 'The synthetic release ships on Friday and the budget review is on Monday.';
const SUMMARY = 'The release ships on Friday.';
const MY_NOTES = 'Ask about the budget.';

test('a re-transcription keeps its transcript when notes cannot be written', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);

  const asr = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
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
      keep_recordings: true,
      privacy_notice_seen: true,
    });
    // A note whose processing never finished: no transcript, no notes, and
    // its recording kept.
    const note = writeMeetingMarkdown(userDataDir, 'planning', {
      name: 'Planning',
      summaryMarkdown: '',
      transcript: '',
      notes: MY_NOTES,
      frontmatter: { notes_generated: false },
    });
    mkdirSync(path.join(userDataDir, 'recordings'), { recursive: true });
    makeWav(path.join(userDataDir, 'recordings', 'planning.wav'), { seconds: 5 });

    const { app, page } = await launchApp({ releaseHighlightsSeen: true });
    await skipWithoutSecureStorage(app);
    await settleSetupGate(page);
    const key = await page.evaluate(() => window.stenoai.openaiAsr.setKey('synthetic-test-key'));
    expect(key.success).toBe(true);

    const result = await page.evaluate(
      (file) => window.stenoai.meetings.retranscribe(file, 'Planning'),
      note,
    );
    // Still a failure, with the cause the note shows.
    expect(result.success).toBe(false);
    expect(result).toMatchObject({ error_code: 'generation_not_configured' });

    const saved = readFileSync(note, 'utf8');
    expect(saved).toContain(TRANSCRIPT);
    // My notes under their own heading, not folded into the transcript.
    expect(saved).toMatch(/## User Notes\s+Ask about the budget\./);
    expect(saved).toContain('notes_generated: false');
    expect(saved).not.toContain('notes_stale');
    expect(existsSync(path.join(userDataDir, 'recordings', 'planning.wav'))).toBe(true);

    const provider = await page.evaluate(() => window.stenoai.ai.setProvider('remote'));
    expect(provider.success).toBe(true);
    const generated = await page.evaluate(
      (file) => window.stenoai.meetings.reprocess(file, false, 'Planning'),
      note,
    );
    expect(generated.success).toBe(true);
    // toPass also retries a read that Windows refuses while the file is replaced.
    await expect(() => {
      const text = readFileSync(note, 'utf8');
      expect(text).toContain(SUMMARY);
      expect(text).toContain(TRANSCRIPT);
      expect(text).toMatch(/## User Notes\s+Ask about the budget\./);
      // Now a note with notes: Generate notes is no longer offered.
      expect(text).not.toContain('notes_generated: false');
    }).toPass({ timeout: 30_000 });
  } finally {
    await ollama.close();
    asr.closeAllConnections();
    await new Promise((resolve) => asr.close(resolve));
  }
});
