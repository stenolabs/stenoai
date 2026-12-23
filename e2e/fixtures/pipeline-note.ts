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
  const note = readFileSync(summaryPath, 'utf8');
  expect(note, 'transcription failed').not.toMatch(/^transcription_failed:\s*true/m);
  expect(note, 'the note should hold the generated summary').toContain(PIPELINE_SUMMARY_REPLY);
  expect(note, 'the note should hold a transcript').toMatch(/^## Transcript\n+\S/m);
}
