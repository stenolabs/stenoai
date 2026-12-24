import { expect } from '@playwright/test';
import { readFileSync } from 'fs';

/** What the mock Ollama answers in the @pipeline specs, to find it in the note. */
export const PIPELINE_SUMMARY_REPLY = '## Summary\n\nE2E pipeline summary.';

/**
 * Assert the note came from a transcription that worked. A failed one is saved
 * to the same path (`transcription_failed: true`, no transcript, no summary
 * call), so the file existing proves nothing. The transcript text is not
 * checked: the sine-tone fixture is not speech.
 */
export function expectSuccessfulNote(summaryPath: string): void {
  // The backend writes in text mode, so the note has CRLF endings on Windows.
  const note = readFileSync(summaryPath, 'utf8').replace(/\r\n/g, '\n');
  expect(note, 'transcription failed').not.toMatch(/^transcription_failed:\s*true/m);
  // A broken or empty input is not flagged; its transcript is this message.
  expect(note, 'the audio was not read').not.toContain('Audio file too small or empty');
  expect(note, 'the note should hold the generated summary').toContain(PIPELINE_SUMMARY_REPLY);
  expect(note, 'the note should hold a transcript').toMatch(/^## Transcript\n+\S/m);
}
