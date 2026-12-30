import type { Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { test, expect } from '../fixtures/electron';
import { settleSetupGate } from '../fixtures/setup-gate';
import {
  enableSpeakerIdentification,
  writeMeetingMarkdown,
  writeSpeakersSidecar,
  writeUserConfig,
} from '../fixtures/user-config';

/**
 * T2 -- #632. When the kept recording is a video, the play buttons of the
 * Speakers section open it in a player at the excerpt. T1 drives the dialog
 * without a protocol behind it; this runs the real steno-media:// protocol, the
 * page's CSP and Chromium's decoder on a real file, on every platform.
 *
 * The app's own Chromium records the few seconds of test picture and tone: the
 * repository takes no media files, and the bundled ffmpeg has no video encoder.
 */

const SECONDS = 5;

/** An mp4 of a counting canvas and a tone, or of the tone alone. */
async function recordMp4(page: Page, picture: boolean): Promise<Buffer> {
  const base64 = await page.evaluate(async ({ picture, seconds }) => {
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const sink = audio.createMediaStreamDestination();
    tone.connect(sink);
    tone.start();
    const tracks = [...sink.stream.getAudioTracks()];
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const pen = canvas.getContext('2d')!;
    let frame = 0;
    const draw = () => {
      pen.fillStyle = `hsl(${(frame += 10) % 360} 80% 50%)`;
      pen.fillRect(0, 0, 160, 90);
    };
    draw();
    const timer = setInterval(draw, 100);
    if (picture) tracks.push(...canvas.captureStream(10).getVideoTracks());
    const recorder = new MediaRecorder(new MediaStream(tracks), {
      mimeType: picture ? 'video/mp4;codecs=vp9,opus' : 'audio/mp4;codecs=opus',
    });
    const parts: Blob[] = [];
    recorder.ondataavailable = (event) => parts.push(event.data);
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
    recorder.start();
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    recorder.stop();
    await stopped;
    clearInterval(timer);
    await audio.close();
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }, { picture, seconds: SECONDS });
  return Buffer.from(base64, 'base64');
}

async function openMeeting(
  launchApp: (opts: { releaseHighlightsSeen: boolean }) => Promise<{ page: Page }>,
  userDataDir: string,
  stem: string,
  picture: boolean,
): Promise<Page> {
  enableSpeakerIdentification(userDataDir);
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
  const summaryFile = writeMeetingMarkdown(userDataDir, stem, {
    name: 'Imported video',
    summaryMarkdown: '## Summary\n\nAn imported video call.',
    transcript: '[00:02] [Speaker 2] first turn\n\n[00:04] [Speaker 3] second turn',
    frontmatter: { is_diarised: true },
  });
  writeSpeakersSidecar(userDataDir, stem, {
    mic: {
      recording_type: 'in_person',
      clusters: {
        SPEAKER_0: {
          embedding: [1, 0], speech_duration_seconds: 30, segment_count: 1,
          segments: [{ start: 2, end: 3 }],
        },
        SPEAKER_1: {
          embedding: [0, 1], speech_duration_seconds: 30, segment_count: 1,
          segments: [{ start: 4, end: 4.5 }],
        },
      },
    },
  });
  const { page } = await launchApp({ releaseHighlightsSeen: true });
  await settleSetupGate(page);
  const recordings = path.join(userDataDir, 'recordings');
  mkdirSync(recordings, { recursive: true });
  writeFileSync(path.join(recordings, `${stem}.mp4`), await recordMp4(page, picture));
  await page.evaluate((file) => {
    window.location.hash = `#/meetings/${encodeURIComponent(file)}`;
  }, summaryFile);
  await expect(page.getByTestId('speaker-review-panel')).toBeVisible();
  // Such short turns are filtered at first.
  await page.getByTestId('speaker-toggle-filtered').click();
  return page;
}

test('a kept video opens at the excerpt, pauses at its end and can be searched', async ({
  launchApp, userDataDir,
}) => {
  test.setTimeout(60_000);
  // A name from a real import: spaces, a percent sign and an umlaut.
  const page = await openMeeting(launchApp, userDataDir, 'Kick-off 100% für alle', true);

  await page.getByTestId('speaker-play-mic:SPEAKER_0').click();
  const video = page.getByTestId('speaker-video');
  const state = () => video.evaluate((el: HTMLVideoElement) => ({
    time: el.currentTime, paused: el.paused, width: el.videoWidth, duration: el.duration,
  }));
  await expect.poll(async () => (await state()).width).toBe(160);
  expect((await state()).time).toBeGreaterThanOrEqual(2);
  await expect.poll(async () => (await state()).duration).toBeGreaterThan(SECONDS - 1.5);

  // Runs to the end of the excerpt (3 s) and stops there by itself.
  await expect.poll(async () => (await state()).paused, { timeout: 15_000 }).toBe(true);
  const stopped = (await state()).time;
  expect(stopped).toBeGreaterThanOrEqual(3);
  expect(stopped).toBeLessThan(4.5);

  await page.getByTestId('speaker-video-scrub').fill('1.2');
  await expect.poll(async () => {
    const now = await video.evaluate((el: HTMLVideoElement) => ({ t: el.currentTime, seeking: el.seeking, ready: el.readyState }));
    return !now.seeking && now.ready >= 2 && now.t >= 1.1 && now.t < 1.5;
  }).toBe(true);

  await page.getByTestId('speaker-video-stop').click();
  await expect(page.getByTestId('speaker-video-dialog')).toHaveCount(0);
});

test('an mp4 without a picture plays the audio clip instead', async ({ launchApp, userDataDir }) => {
  test.setTimeout(60_000);
  const page = await openMeeting(launchApp, userDataDir, 'sound-only', false);

  const play = page.getByTestId('speaker-play-mic:SPEAKER_0');
  await play.click();
  await expect(play).toHaveAttribute('aria-label', 'Stop sample', { timeout: 15_000 });
  await expect(page.getByTestId('speaker-video-dialog')).toHaveCount(0);
});
