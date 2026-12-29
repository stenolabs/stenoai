/**
 * System-audio loopback through getDisplayMedia (macOS and Windows; Linux uses
 * lib/linuxLoopbackStream.ts).
 *
 * getDisplayMedia cannot be asked for audio alone, so every request also starts
 * a video capture that is dropped right away. Chromium fails the WHOLE request
 * with `AbortError: Timeout starting video source` when that video delivers
 * nothing within 10 seconds, and the audio is lost with it (#694). So a request
 * can hang for 10 s and fail although system audio itself is fine: callers must
 * not hold the microphone back for it, and it is worth asking again.
 */

import { isMac } from './utils';

/** How long a recording waits for system audio before it starts without it.
 *  A healthy request settles in well under a second. */
export const LOOPBACK_START_GRACE_MS = 1_500;

/** Pauses between attempts; one more attempt than there are entries. */
export const LOOPBACK_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000];

export type LoopbackResult =
  | { kind: 'stream'; stream: MediaStream }
  | { kind: 'failed'; error: unknown }
  | { kind: 'cancelled' }
  /** Not wanted: turned off in Settings, or the OS has no support. */
  | { kind: 'off' };

export const isPermissionDenied = (e: unknown): boolean =>
  e instanceof DOMException && e.name === 'NotAllowedError';

export const describeError = (e: unknown): string =>
  e instanceof Error || e instanceof DOMException ? `${e.name}: ${e.message}` : String(e);

const stopTracks = (stream: MediaStream) => stream.getTracks().forEach((t) => t.stop());

/** One attempt: an audio-only stream, or a throw. */
async function requestLoopback(
  enableLoopback: () => Promise<unknown>,
  isCancelled: () => boolean,
  permissionGranted: boolean,
): Promise<MediaStream | null> {
  await enableLoopback();
  if (isCancelled()) return null;
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  if (isCancelled()) {
    stopTracks(stream);
    return null;
  }
  stream.getVideoTracks().forEach((t) => {
    t.stop();
    stream.removeTrack(t);
  });
  if (stream.getAudioTracks().length === 0) {
    throw new Error('No audio track in loopback stream');
  }
  // Since Electron 45 macOS answers with a track that has already ended when the
  // system-audio permission is missing. It would only ever record silence.
  if (stream.getAudioTracks().every((t) => t.readyState === 'ended')) {
    stopTracks(stream);
    const message = 'Loopback audio track had already ended';
    throw isMac && !permissionGranted ? new DOMException(message, 'NotAllowedError') : new Error(message);
  }
  return stream;
}

/**
 * Ask for system audio, retrying every failure except a denied permission
 * (asking again cannot fix that). Never rejects. Once `isCancelled` returns
 * true nothing more is requested, and a stream that still arrives is stopped.
 */
export async function acquireLoopback(opts: {
  enableLoopback: () => Promise<unknown>;
  isCancelled: () => boolean;
  /** Called after each failed attempt. */
  onAttemptFailed?: (error: unknown, attempt: number, willRetry: boolean) => void;
  retryDelaysMs?: readonly number[];
  /** System audio was already captured before, so an ended track is a failing
   *  device and worth another attempt. */
  permissionGranted?: boolean;
}): Promise<LoopbackResult> {
  const { enableLoopback, isCancelled, onAttemptFailed } = opts;
  const delays = opts.retryDelaysMs ?? LOOPBACK_RETRY_DELAYS_MS;
  for (let attempt = 1; ; attempt++) {
    if (isCancelled()) return { kind: 'cancelled' };
    try {
      const stream = await requestLoopback(enableLoopback, isCancelled, opts.permissionGranted ?? false);
      return stream ? { kind: 'stream', stream } : { kind: 'cancelled' };
    } catch (error) {
      if (isCancelled()) return { kind: 'cancelled' };
      const willRetry = attempt <= delays.length && !isPermissionDenied(error);
      try {
        onAttemptFailed?.(error, attempt, willRetry);
      } catch {
        // Reporting must not change the outcome.
      }
      if (!willRetry) return { kind: 'failed', error };
      await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]));
    }
  }
}

/** A stream that ends sooner than this did not really come back. Chromium ends
 *  one that delivers nothing only after 12 to 17 s. */
const SHORT_LIVED_MS = 30_000;
const MAX_SHORT_LIVED = 3;

/** Names the device behind the system's default output, if it can be told. */
async function defaultOutput(): Promise<string | undefined> {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const found = devices.find((d) => d.kind === 'audiooutput' && d.deviceId === 'default');
  return found && `${found.label}\n${found.groupId}`;
}

/** Calls `onMove` when the default output becomes another device, while `isActive`. */
function watchDefaultOutput(isActive: () => boolean, onMove: (from: string, to: string) => void): void {
  const { mediaDevices } = navigator;
  let last = defaultOutput();
  const onDeviceChange = async () => {
    if (!isActive()) {
      mediaDevices.removeEventListener('devicechange', onDeviceChange);
      return;
    }
    const before = last;
    const now = defaultOutput();
    last = now;
    const [from, to] = await Promise.all([before, now]);
    if (from && to && from !== to) onMove(from, to);
  };
  mediaDevices.addEventListener('devicechange', onDeviceChange);
}

/**
 * Replace the system audio of a running recording whenever its track ends: the
 * capture broke, and the other side would be silent to the end of the recording.
 * The end of the track is the sign for it, because silence is not: the others may
 * just be listening.
 *
 * `followsOutput` is false where a capture stays with the output it began on
 * (Windows). When the default output becomes another device, such a capture hears
 * nothing more of the apps that move along, so that device is captured too. The
 * earlier one goes on, for an app that is set to its device.
 *
 * `attach` adds a stream to the recording and `detach` takes it out. `onLost` is
 * called once, when system audio could not be had again.
 */
export function keepLoopbackAlive(opts: {
  stream: MediaStream;
  acquire: () => Promise<LoopbackResult>;
  /** False once the recording this stream belongs to is over. */
  isActive: () => boolean;
  followsOutput: boolean;
  attach: (stream: MediaStream) => void;
  detach: (stream: MediaStream) => void;
  onAcquire: (reason: 'ended' | 'output changed') => void;
  onLost: (error: unknown) => void;
}): void {
  const { acquire, isActive, attach, detach, onAcquire, onLost } = opts;
  let shortLived = 0;
  let current: MediaStream | null = null; // null while a new one is asked for
  let since = 0;
  let movedTo: string | null = null; // the output changed while a new one was asked for
  const earlier = new Map<string, MediaStream>(); // by output

  const watch = (stream: MediaStream) => {
    const [track] = stream.getAudioTracks();
    if (!track) return;
    current = stream;
    since = Date.now();
    const onEnded = () => {
      if (!isActive()) return;
      detach(stream);
      if (current === stream) {
        current = null;
        shortLived = Date.now() - since < SHORT_LIVED_MS ? shortLived + 1 : 0;
        void request('ended');
      } else {
        earlier.forEach((s, output) => { if (s === stream) earlier.delete(output); });
      }
    };
    // Not fired for our own track.stop(), only when the capture ends by itself.
    track.onended = onEnded;
    if (track.readyState === 'ended') onEnded();
  };

  const request = async (reason: 'ended' | 'output changed') => {
    onAcquire(reason);
    if (shortLived >= MAX_SHORT_LIVED) {
      onLost(new Error('System audio keeps ending'));
      return;
    }
    movedTo = null;
    const result = await acquire();
    if (!isActive() || movedTo !== null) {
      if (result.kind === 'stream') stopTracks(result.stream);
      if (isActive()) capture(movedTo!);
    } else if (result.kind === 'stream') {
      attach(result.stream);
      watch(result.stream);
    } else if (result.kind === 'failed') {
      onLost(result.error);
    }
  };

  const capture = (output: string) => {
    shortLived = 0;
    current = earlier.get(output) ?? null;
    if (current) earlier.delete(output);
    else void request('output changed');
  };

  watch(opts.stream);
  if (!opts.followsOutput) {
    watchDefaultOutput(isActive, (from, to) => {
      if (current) {
        earlier.set(from, current);
        capture(to);
      } else {
        movedTo = to;
      }
    });
  }
}
