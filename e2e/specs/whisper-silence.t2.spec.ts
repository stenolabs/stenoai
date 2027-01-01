import { test, expect } from '../fixtures/electron';
import { startMockOllama } from '../fixtures/mock-ollama';
import { selectEngine, isEngineModelReady, E2E_ENGINE, ENGINE_TIME_FACTOR } from '../fixtures/engine';
import { killOllama } from '../fixtures/kill-ollama';
import { PIPELINE_SUMMARY_REPLY } from '../fixtures/pipeline-note';
import { writeUserConfig } from '../fixtures/user-config';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';

/**
 * T2: speech after a long silence reaches the note (@pipeline, real model).
 *
 * Whisper used to lose what followed half a minute of silence, and to take the
 * silence for English. Only the Whisper lane (macOS in CI) showed this; the
 * others run it with Parakeet, which has to keep the speech as well. The speech
 * is the German sentence that the backend bundles for the live transcript.
 */

const SPEECH = path.join(__dirname, '..', '..', 'src', 'data', 'lead_in_de.wav');
const BYTES_PER_SECOND = 16_000 * 2;

/** Silence, the sentence, a second of silence; 16 kHz mono like the sentence. */
function writeSpeechAfterSilence(target: string, silenceSeconds: number): void {
  const wav = readFileSync(SPEECH);
  const data = wav.indexOf('data', 12, 'latin1') + 8;
  const header = Buffer.from(wav.subarray(0, data));
  const pcm = Buffer.concat([
    Buffer.alloc(silenceSeconds * BYTES_PER_SECOND),
    wav.subarray(data, data + wav.readUInt32LE(data - 4)),
    Buffer.alloc(BYTES_PER_SECOND),
  ]);
  header.writeUInt32LE(data - 8 + pcm.length, 4);
  header.writeUInt32LE(pcm.length, data - 4);
  writeFileSync(target, Buffer.concat([header, pcm]));
}

type StenoWindow = Window & {
  stenoai: {
    recording: { processSystemAudio: (p: string, name: string) => Promise<{ success?: boolean }> };
  };
};

test('@pipeline speech after a long silence is transcribed in its own language', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(180_000 * ENGINE_TIME_FACTOR);
  killOllama();
  const ollama = await startMockOllama({ chatReply: PIPELINE_SUMMARY_REPLY });
  writeUserConfig(userDataDir, {
    auto_summarize_enabled: true,
    transcription_engine: E2E_ENGINE,
    language: 'auto',
    privacy_notice_seen: true,
  });

  try {
    const { page } = await launchApp();
    await selectEngine(page);
    const modelReady = await isEngineModelReady(page);
    if (!modelReady) {
      test.info().annotations.push({ type: 'skip-reason', description: `${E2E_ENGINE} model not installed` });
    }
    test.skip(!modelReady, `${E2E_ENGINE} model not installed`);

    const recordingsDir = path.join(userDataDir, 'recordings');
    mkdirSync(recordingsDir, { recursive: true });
    const wavPath = path.join(recordingsDir, 'silence.wav');
    writeSpeechAfterSilence(wavPath, 40);

    const queued = await page.evaluate(
      (p) => (window as StenoWindow).stenoai.recording.processSystemAudio(p, 'E2E Silence'),
      wavPath,
    );
    expect(queued?.success).toBe(true);

    const note = (): string => {
      try {
        return readFileSync(path.join(userDataDir, 'output', 'silence_summary.md'), 'utf8');
      } catch {
        return '';
      }
    };
    await expect
      .poll(note, { timeout: 120_000 * ENGINE_TIME_FACTOR, intervals: [1000] })
      .toContain(PIPELINE_SUMMARY_REPLY.split('\n').pop()!);
    // Parts of "Laut Polizei wird der Fahrer des Fahrzeugs ...".
    expect(note()).toMatch(/Polizei[\s\S]*Fahrzeug/i);
  } finally {
    await ollama.close();
    killOllama();
  }
});
