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

/** Names the device behind the system's default output. Undefined when there is
 *  none, as for a moment between two devices, or when it cannot be told. */
async function defaultOutput(): Promise<string | undefined> {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const found = devices.find((d) => d.kind === 'audiooutput' && d.deviceId === 'default');
  return found && (found.label || found.groupId) ? `${found.label}\n${found.groupId}` : undefined;
}

/**
 * Keep system audio in a running recording.
 *
 * A capture whose track ends broke, and the other side would be silent to the end
 * of the recording, so it is asked for again. The end of the track is the sign for
 * it, because silence is not: the others may just be listening.
 *
 * `followsOutput` is false where a capture stays with the output it began on
 * (Windows). When the default output becomes another device, such a capture hears
 * nothing more of the apps that move along, so that device is captured too. The
 * earlier one goes on, for an app that is set to its device.
 *
 * Whatever happens, `check` does the same: it asks for a capture of the default
 * output unless there is one, one request at a time.
 *
 * `attach` adds a stream to the recording and `detach` takes it out. `onLost` is
 * called when no capture is left and none could be had.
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
  const { acquire, isActive, followsOutput, attach, detach, onAcquire, onLost } = opts;
  const captures = new Map<MediaStream, string>(); // and the output of each
  let output = ''; // the default one, as last known
  let moves = 0; // how often it became another
  let shortLived = 0;
  let lost = false;
  let checking = false;
  let due: 'ended' | 'output changed' | null = null;

  const readOutput = async () => {
    const now = followsOutput ? undefined : await defaultOutput();
    if (!now || now === output) return;
    // The first answer is about the output that the capture began on.
    if (!output) captures.forEach((_, stream) => captures.set(stream, now));
    output = now;
    moves += 1;
    shortLived = 0;
  };

  const add = (stream: MediaStream) => {
    const [track] = stream.getAudioTracks();
    if (!track) return;
    const since = Date.now();
    captures.set(stream, output);
    const onEnded = () => {
      if (!isActive()) return;
      const wasCurrent = captures.get(stream) === output;
      captures.delete(stream);
      detach(stream);
      if (wasCurrent) shortLived = Date.now() - since < SHORT_LIVED_MS ? shortLived + 1 : 0;
      void check('ended');
    };
    // Not fired for our own track.stop(), only when the capture ends by itself.
    track.onended = onEnded;
    if (track.readyState === 'ended') onEnded();
  };

  const fail = (error: unknown) => {
    if (captures.size > 0 || lost) return;
    lost = true;
    onLost(error);
  };

  const check = async (reason: 'ended' | 'output changed') => {
    due = reason;
    if (checking) return;
    checking = true;
    while (due && isActive()) {
      const why: 'ended' | 'output changed' = due;
      due = null;
      await readOutput();
      if (!isActive() || [...captures.values()].includes(output)) continue;
      if (shortLived >= MAX_SHORT_LIVED) {
        fail(new Error('System audio keeps ending'));
        continue;
      }
      onAcquire(why);
      const before = moves;
      const result = await acquire();
      await readOutput();
      if (!isActive() || moves !== before) {
        // It may be of either output, even if the default one is back.
        if (result.kind === 'stream') stopTracks(result.stream);
        due = 'output changed';
      } else if (result.kind === 'stream') {
        lost = false;
        attach(result.stream);
        add(result.stream);
      } else if (result.kind === 'failed' && !due) {
        fail(result.error);
      }
    }
    checking = false;
  };

  add(opts.stream);
  if (followsOutput) return;
  void readOutput();
  const onDeviceChange = () => {
    if (!isActive()) {
      navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange);
      return;
    }
    void readOutput(); // now, since `check` may be waiting for a capture
    void check('output changed');
  };
  navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);
}
