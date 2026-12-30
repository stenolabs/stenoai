import { test, expect } from '../fixtures/electron';

/**
 * T1 — renderer-only, mock IPC, as on Linux. A call uses another microphone than
 * the system default: Steno records with that one, from the start and when the
 * call changes it during the recording. That is Auto detect, the default. A
 * microphone chosen in Settings stays, System Default included.
 *
 * Which microphone a call uses is main's part (app/linux-call-microphone.js),
 * checked against a real PipeWire by scripts/linux-call-microphone-check.js.
 */

type Win = Window & typeof globalThis & { __opened: string[]; __metered: string[]; __live: () => string[]; __unplug: () => void; __plugIn: () => void };

const LINUX = { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1', STENOAI_E2E_RENDERER_PLATFORM: 'linux' };

/** Microphones as synthetic tones, in place of the machine's own. */
const stubMicrophones = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const w = window as unknown as Win;
    const tracks: { id: string; track: MediaStreamTrack }[] = [];
    w.__opened = [];
    w.__metered = [];
    let headset = true;
    w.__unplug = () => {
      headset = false;
      for (const { track } of tracks.filter((t) => t.id === 'headset-id' && t.track.readyState === 'live')) {
        track.stop();
        track.dispatchEvent(new Event('ended'));
      }
    };
    w.__plugIn = () => {
      headset = true;
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
    };
    w.__live = () => tracks.filter((t) => t.track.readyState === 'live').map((t) => t.id);
    navigator.mediaDevices.enumerateDevices = async () =>
      [['default', 'Default'], ['webcam-id', 'Webcam'], ['headset-id', 'Headset']].slice(0, headset ? 3 : 2).map(
        ([deviceId, label]) => ({ deviceId, label, kind: 'audioinput', groupId: '' }) as MediaDeviceInfo,
      );
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const audio = constraints?.audio as MediaTrackConstraints;
      const id = (audio.deviceId as ConstrainDOMStringParameters | undefined)?.exact as string ?? 'default';
      // The level meter opens one as well.
      if (audio.noiseSuppression !== false) {
        w.__metered.push(id);
        throw new DOMException('Requested device not found', 'NotAllowedError');
      }
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const dest = ctx.createMediaStreamDestination();
      osc.connect(dest);
      osc.start();
      w.__opened.push(id);
      const track = dest.stream.getAudioTracks()[0];
      track.getSettings = () => ({ deviceId: id });
      tracks.push({ id, track });
      return dest.stream;
    };
  });

test('the recording uses the microphone of the call, also when the call changes it', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, env: LINUX });
  await stubMicrophones(page);
  const ipcCalls = () => app.evaluate(() => (global as unknown as { __mockIpcCalls: string[] }).__mockIpcCalls);
  const callUses = (label: string) =>
    app.evaluate(({ BrowserWindow }, name) => BrowserWindow.getAllWindows()[0].webContents.send('call-microphone', name), label);
  const live = () => page.evaluate(() => (window as unknown as Win).__live());

  await app.evaluate(() => { (global as unknown as { __callMicrophone: string }).__callMicrophone = 'Headset'; });
  await page.evaluate(() => window.stenoai.recording.start('Call'));
  await expect.poll(ipcCalls).toContain('open-system-audio-file');
  expect(await live()).toEqual(['headset-id']);

  await callUses('Webcam');
  await expect.poll(live).toEqual(['webcam-id']);
  await expect.poll(() => page.evaluate(() => (window as unknown as Win).__metered.at(-1))).toBe('webcam-id');
  await callUses('Unknown');
  await callUses('Headset');
  await expect.poll(live).toEqual(['headset-id']);

  // Unplugged and plugged in again, with the call still on it.
  await page.evaluate(() => (window as unknown as Win).__unplug());
  await expect.poll(live).toEqual(['default']);
  await page.evaluate(() => (window as unknown as Win).__plugIn());
  await expect.poll(live).toEqual(['headset-id']);
  expect(await ipcCalls()).not.toContain('stop-recording-ui');
});

test('without a call it is the system default', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true, env: LINUX });
  await stubMicrophones(page);
  await page.evaluate(() => window.stenoai.recording.start('No call'));
  await expect.poll(() => page.evaluate(() => (window as unknown as Win).__opened)).toEqual(['default']);
});

for (const [chosen, device] of [['webcam-id', 'webcam-id'], ['system', 'default']]) {
  test(`a microphone chosen in Settings stays: ${chosen}`, async ({ launchApp }) => {
    const { app, page } = await launchApp({
      mockIpc: true,
      env: { ...LINUX, STENOAI_E2E_PINNED_MIC_ID: chosen },
    });
    await stubMicrophones(page);
    const opened = () => page.evaluate(() => (window as unknown as Win).__opened);
    await app.evaluate(({ BrowserWindow }) => {
      (global as unknown as { __callMicrophone: string }).__callMicrophone = 'Headset';
      BrowserWindow.getAllWindows()[0].webContents.send('call-microphone', 'Headset');
    });
    await page.evaluate(() => window.stenoai.recording.start('Chosen'));
    await expect.poll(opened).toEqual([device]);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('call-microphone', 'Headset'));
    await page.waitForTimeout(500);
    expect(await opened()).toEqual([device]);
  });
}
