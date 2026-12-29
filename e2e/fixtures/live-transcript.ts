import type { ElectronApplication } from '@playwright/test';
import { mainWindow } from './main-window';

/**
 * Drive the live transcript from a test.
 *
 * Segments are pushed on `live-transcript-chunk` straight from the main
 * process - the same channel main.js's `handleLiveTranscribeLine` emits on when
 * the Python sidecar prints a LIVE_SEG. That keeps the renderer path under test
 * the real one (preload subscribe → useLiveTranscript → LiveTranscriptBar) and
 * means no test-only seam has to exist in production code.
 */
export type LiveSegmentInput = {
  text: string;
  start: number;
  end: number;
  isFinal: boolean;
  speaker: 'You' | 'Others';
  unclear?: boolean;
};

export async function emitLiveSegments(
  app: ElectronApplication,
  sessionName: string,
  segments: LiveSegmentInput[],
): Promise<void> {
  await (await mainWindow(app)).evaluate(
    (win, payload: { sessionName: string; segments: LiveSegmentInput[] }) => {
      for (const segment of payload.segments) {
        win.webContents.send('live-transcript-chunk', {
          sessionName: payload.sessionName,
          segment,
        });
      }
    },
    { sessionName, segments },
  );
}
