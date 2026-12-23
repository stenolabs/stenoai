import { test, expect } from '../fixtures/electron';

/**
 * T1 — renderer-only, mock IPC. System audio that is slow or fails to start
 * (#694). Chromium drops the audio of a getDisplayMedia request when its video
 * part does not start within 10 s, and recordings used to begin 10 s late and
 * go on without system audio, with no warning. The contract now:
 *
 *  - the recording starts with the microphone without waiting for the request;
 *  - a failed request is repeated, and system audio that arrives late lands in
 *    the running recording;
 *  - when it stays unavailable, the user is told while still recording.
 *
 * `STENOAI_E2E_RENDERER_PLATFORM` selects the getDisplayMedia branch on any
 * host; the request itself is stubbed, as in no-microphone.t1.
 */

type App = import('@playwright/test').ElectronApplication;
type Page = import('@playwright/test').Page;
type Send = { channel: string; args: unknown[] };

const ENV = { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1', STENOAI_E2E_RENDERER_PLATFORM: 'darwin' };
const MIC_ONLY = 'show-system-audio-mic-only-notification';

const ipcCalls = (app: App) =>
  app.evaluate(() => (global as unknown as { __mockIpcCalls: string[] }).__mockIpcCalls);
const sendsOn = async (app: App, channel: string) =>
  (await app.evaluate(() => (global as unknown as { __mockIpcSends: Send[] }).__mockIpcSends))
    .filter((s) => s.channel === channel)
    .map((s) => String(s.args[0]));
const requests = (page: Page) =>
  page.evaluate(() => (window as Window & { __displayRequests?: number }).__displayRequests ?? 0);

/** Each request takes the next outcome; the last one repeats. The right channel
 *  of everything recorded is metered through the live-transcript tap. */
async function stubDisplayMedia(page: Page, outcomes: ('timeout' | 'denied' | 'hang' | 'tone')[]) {
  await page.evaluate((list) => {
    const w = window as Window & { __displayRequests?: number; __release?: () => void };
    w.__displayRequests = 0;
    const tone = () => {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const dest = ctx.createMediaStreamDestination();
      osc.connect(dest);
      osc.start();
      const video = document.createElement('canvas').captureStream(1).getVideoTracks();
      return new MediaStream([...dest.stream.getAudioTracks(), ...video]);
    };
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      configurable: true,
      value: async () => {
        const outcome = list[Math.min(w.__displayRequests!, list.length - 1)];
        w.__displayRequests!++;
        if (outcome === 'timeout') throw new DOMException('Timeout starting video source', 'AbortError');
        if (outcome === 'denied') throw new DOMException('Permission denied', 'NotAllowedError');
        if (outcome === 'hang') await new Promise<void>((resolve) => { w.__release = resolve; });
        return tone();
      },
    });
    // Peak of the recorded right channel, read off the node every recording
    // mixes into (the merger's destination).
    const original = AudioContext.prototype.createChannelMerger;
    AudioContext.prototype.createChannelMerger = function (n?: number) {
      const merger = original.call(this, n);
      const splitter = this.createChannelSplitter(2);
      const analyser = this.createAnalyser();
      merger.connect(splitter);
      splitter.connect(analyser, 1);
      (window as Window & { __rightPeak?: () => number }).__rightPeak = () => {
        const buf = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(buf);
        return Math.max(...buf.map(Math.abs));
      };
      return merger;
    };
  }, outcomes);
}

const rightPeak = (page: Page) =>
  page.evaluate(() => (window as Window & { __rightPeak?: () => number }).__rightPeak?.() ?? -1);

const start = (page: Page) => page.evaluate(() => window.stenoai.recording.start('Late audio'));

test('the recording starts without waiting, and late system audio joins it', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true, env: ENV });
  await stubDisplayMedia(page, ['hang']);
  await start(page);

  await expect.poll(() => ipcCalls(app)).toContain('open-system-audio-file');
  await expect.poll(() => sendsOn(app, 'system-audio-recording-state')).toContain('true');
  expect(await rightPeak(page)).toBe(0);

  await page.evaluate(() => (window as Window & { __release?: () => void }).__release!());
  await expect.poll(() => rightPeak(page)).toBeGreaterThan(0.1);
  expect(await ipcCalls(app)).not.toContain(MIC_ONLY);
});

test('a video timeout is retried and logged', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true, env: ENV });
  await stubDisplayMedia(page, ['timeout', 'tone']);
  await start(page);

  await expect.poll(() => rightPeak(page)).toBeGreaterThan(0.1);
  expect(await requests(page)).toBe(2);
  expect((await sendsOn(app, 'recording-loopback-status')).join('\n')).toContain(
    'AbortError: Timeout starting video source'
  );
  expect(await ipcCalls(app)).not.toContain(MIC_ONLY);
});

test('system audio that stays unavailable warns and keeps recording', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true, env: ENV });
  await stubDisplayMedia(page, ['timeout']);
  await start(page);

  await expect.poll(() => ipcCalls(app), { timeout: 20_000 }).toContain(MIC_ONLY);
  expect(await requests(page)).toBe(3);
  const queue = await page.evaluate(() => window.stenoai.recording.getQueue());
  expect(queue.hasRecording).toBe(true);
  expect(await sendsOn(app, 'recording-capture-error')).toEqual([]);
});

test('a denied permission warns at once and is not asked again', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true, env: ENV });
  await stubDisplayMedia(page, ['denied']);
  await start(page);

  await expect.poll(() => ipcCalls(app)).toContain(MIC_ONLY);
  await page.waitForTimeout(1_500);
  expect(await requests(page)).toBe(1);
});

test('stopping while system audio is still pending ends cleanly', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true, env: ENV });
  await stubDisplayMedia(page, ['hang']);
  await start(page);
  await expect.poll(() => sendsOn(app, 'system-audio-recording-state')).toContain('true');

  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => sendsOn(app, 'system-audio-recording-state')).toContain('false');
  await page.evaluate(() => (window as Window & { __release?: () => void }).__release!());
  await page.waitForTimeout(500);
  expect(await ipcCalls(app)).not.toContain(MIC_ONLY);
  expect((await sendsOn(app, 'recording-loopback-status')).join('\n')).not.toContain('joined');
});
