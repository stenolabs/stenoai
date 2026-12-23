import { ipc } from './ipc';
import { unwrap } from './result';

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

/** How long a recording waits for system audio before it starts without it.
 *  A healthy request settles in well under a second. */
export const LOOPBACK_START_GRACE_MS = 1_500;

/** Pauses between attempts; one more attempt than there are entries. */
export const LOOPBACK_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000];

/** How long a recording waits for the saved "Record system audio" value.
 *  Generous, since a cold backend start takes seconds and the microphone
 *  records meanwhile. */
export const SYSTEM_AUDIO_SETTING_TIMEOUT_MS = 15_000;

/** Limit for a single read, so that one that hangs ends and is asked again
 *  instead of holding up every later recording. */
const SYSTEM_AUDIO_READ_TIMEOUT_MS = 7_000;

export type LoopbackResult =
  | { kind: 'stream'; stream: MediaStream }
  | { kind: 'failed'; error: unknown }
  | { kind: 'cancelled' }
  /** Not wanted: turned off in Settings, or the OS has no support. */
  | { kind: 'off' };

/** Rejects with `message` when `promise` has not settled after `ms`. */
export function withTimeLimit<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** The saved "Record system audio" value; rejects when it cannot be read. */
export async function readSystemAudioSetting(): Promise<boolean> {
  const response = await withTimeLimit(
    ipc().settings.getSystemAudio(),
    SYSTEM_AUDIO_READ_TIMEOUT_MS,
    'system audio setting could not be read in time',
  );
  return unwrap(response).system_audio_enabled;
}

export const isPermissionDenied = (e: unknown): boolean =>
  e instanceof DOMException && e.name === 'NotAllowedError';

export const describeError = (e: unknown): string =>
  e instanceof Error || e instanceof DOMException ? `${e.name}: ${e.message}` : String(e);

const stopTracks = (stream: MediaStream) => stream.getTracks().forEach((t) => t.stop());

/** One attempt: an audio-only stream, or a throw. */
async function requestLoopback(
  enableLoopback: () => Promise<unknown>,
  isCancelled: () => boolean,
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
}): Promise<LoopbackResult> {
  const { enableLoopback, isCancelled, onAttemptFailed } = opts;
  const delays = opts.retryDelaysMs ?? LOOPBACK_RETRY_DELAYS_MS;
  for (let attempt = 1; ; attempt++) {
    if (isCancelled()) return { kind: 'cancelled' };
    try {
      const stream = await requestLoopback(enableLoopback, isCancelled);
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
