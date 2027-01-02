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
 * works. A fragment much shorter than a transcript the note already has is
 * not saved that way: the note stays as it was. Drives the real preload bridge
 * and backend (reprocess --retranscribe).
 *
 * Model-free, like import-summary-failure.t2: a local server plays the
 * OpenAI-compatible transcription service, and the summary fails because the
 * cloud provider has no API key. The dummy transcription key needs secure
 * storage, so this skips loudly without it.
 */

const TRANSCRIPT = 'The synthetic release ships on Friday and the budget review is on Monday.';
const SUMMARY = 'The release ships on Friday.';
const MY_NOTES = 'Ask about the budget.';

/** A local stand-in for the OpenAI-compatible transcription service. */
async function startAsr(text: string) {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text, segments: [{ start: 0, end: 4, text }] }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function configFor(userDataDir: string, asrUrl: string, ollamaUrl: string) {
  writeUserConfig(userDataDir, {
    transcription_engine: 'openai-asr',
    openai_asr_api_url: asrUrl,
    auto_summarize_enabled: true,
    ai_provider: 'cloud',
    cloud_provider: 'openai',
    remote_ollama_url: ollamaUrl,
    keep_recordings: true,
    privacy_notice_seen: true,
  });
}

test('a re-transcription keeps its transcript when notes cannot be written', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);

  const asr = await startAsr(TRANSCRIPT);
  const ollama = await startMockOllama({ port: 0, chatReply: `## Summary\n\n${SUMMARY}` });

  try {
    configFor(userDataDir, asr.url, ollama.url);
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
    await asr.close();
  }
});

test('a much shorter re-transcription without notes leaves the note as it was', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);

  // Whisper's "Thank you." in silence, or a recognition that heard two words.
  const asr = await startAsr('Yes, okay.');
  const ollama = await startMockOllama({ port: 0, chatReply: `## Summary\n\n${SUMMARY}` });

  try {
    configFor(userDataDir, asr.url, ollama.url);
    const longTranscript = Array.from({ length: 100 }, (_, i) => `word${i}`).join(' ');
    const note = writeMeetingMarkdown(userDataDir, 'planning', {
      name: 'Planning',
      summaryMarkdown: `## Summary\n\n${SUMMARY}`,
      transcript: longTranscript,
      notes: MY_NOTES,
    });
    const before = readFileSync(note, 'utf8');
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
    expect(result.success).toBe(false);
    expect(result).toMatchObject({ error_code: 'generation_not_configured' });
    expect(readFileSync(note, 'utf8')).toBe(before);
  } finally {
    await ollama.close();
    await asr.close();
  }
});
