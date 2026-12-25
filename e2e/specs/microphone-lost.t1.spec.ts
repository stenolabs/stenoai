import { test, expect } from '../fixtures/electron';

/**
 * T1 — renderer-only, mock IPC. The microphone disappears during a recording.
 *
 * Its track ends, and without a replacement the user's side stays silent to
 * the end of the note. The recording has to go on with the next microphone,
 * and the user has to be told. getUserMedia is stubbed with synthetic tones;
 * the audio graph and the MediaRecorder are Chromium's real ones, so this also
 * proves that the replacement's sound reaches the recording.
 */

type Win = Window &
  typeof globalThis & {
    __mics: { stream: MediaStream; osc: OscillatorNode }[];
    __micAvailable: boolean;
    __levels: AnalyserNode;
  };

const ipcCalls = (app: import('@playwright/test').ElectronApplication) =>
  app.evaluate(() => (global as unknown as { __mockIpcCalls: string[] }).__mockIpcCalls);

test('a lost microphone is replaced and reported, and its successor is recorded', async ({
  launchApp,
}) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1', STENOAI_E2E_RENDERER_PLATFORM: 'win32' },
  });
  await page.evaluate(() => {
    const w = window as unknown as Win;
    w.__mics = [];
    w.__micAvailable = true;
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const audio = constraints?.audio;
      const isCapture = typeof audio === 'object' && audio.noiseSuppression === false;
      if (!isCapture || !w.__micAvailable) {
        throw new DOMException('Requested device not found', 'NotFoundError');
      }
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const dest = ctx.createMediaStreamDestination();
      osc.connect(dest);
      osc.start();
      Object.defineProperty(dest.stream.getAudioTracks()[0], 'label', {
        value: `Microphone ${w.__mics.length + 1}`,
      });
      w.__mics.push({ stream: dest.stream, osc });
      return dest.stream;
    };
    navigator.mediaDevices.getDisplayMedia = async () => {
      throw new DOMException('Permission denied', 'NotAllowedError');
    };
    // Listen in on what the recorder is given.
    const Real = window.MediaRecorder;
    window.MediaRecorder = class extends Real {
      constructor(stream: MediaStream, options?: MediaRecorderOptions) {
        super(stream, options);
        const ctx = new AudioContext();
        w.__levels = ctx.createAnalyser();
        ctx.createMediaStreamSource(stream).connect(w.__levels);
      }
    };
  });
  const loudness = () =>
    page.evaluate(() => {
      const { __levels } = window as unknown as Win;
      const data = new Float32Array(__levels.fftSize);
      __levels.getFloatTimeDomainData(data);
      return Math.max(...data.map(Math.abs));
    });
  /** What a browser does when the device goes away. */
  const unplug = () =>
    page.evaluate(() => {
      const [track] = (window as unknown as Win).__mics.at(-1)!.stream.getAudioTracks();
      track.stop();
      track.dispatchEvent(new Event('ended'));
    });
  const micCount = () => page.evaluate(() => (window as unknown as Win).__mics.length);

  await page.evaluate(() => window.stenoai.recording.start('Unplugged note'));
  await expect.poll(async () => ipcCalls(app)).toContain('open-system-audio-file');
  await expect.poll(loudness).toBeGreaterThan(0.1);
  expect(await ipcCalls(app)).not.toContain('show-microphone-changed-notification');

  await unplug();
  await expect.poll(micCount).toBe(2);
  await expect.poll(async () => ipcCalls(app)).toContain('show-microphone-changed-notification');
  await expect.poll(loudness).toBeGreaterThan(0.1);

  // Now none is left. The recording runs on in silence until one is connected.
  await page.evaluate(() => { (window as unknown as Win).__micAvailable = false; });
  await unplug();
  await expect
    .poll(async () => (await ipcCalls(app)).filter((c) => c === 'show-microphone-changed-notification').length, { timeout: 15_000 })
    .toBe(2);
  expect(await loudness()).toBeLessThan(0.01);
  await page.evaluate(() => {
    (window as unknown as Win).__micAvailable = true;
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
  });
  await expect.poll(micCount).toBe(3);
  await expect.poll(loudness).toBeGreaterThan(0.1);
  expect(await ipcCalls(app)).not.toContain('stop-recording-ui');
});
