/**
 * The microphone of a recording: opening it, and keeping the recording going
 * when its device disappears (USB unplugged, Bluetooth headset off).
 */

/** Waits before each attempt to open a microphone again. The system needs a
 *  moment to name a new default device after one was removed. */
const REOPEN_DELAYS_MS = [0, 1_000, 3_000];

/** Saved in place of a device id when System Default is chosen on Linux, where no
 *  choice means Auto detect: the microphone the call uses. */
export const SYSTEM_DEFAULT_MICROPHONE = 'system';

/** A preferred microphone that did not open is left alone for this long. Trying
 *  can itself make devices come and go. */
const PREFERRED_RETRY_MS = 5_000;
/** Device changes this soon after a failed try are taken for its own. */
const PREFERRED_SETTLE_MS = 1_000;

const RECORDING_AUDIO: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: false,
};

const isDomException = (e: unknown, ...names: string[]): e is DOMException =>
  e instanceof DOMException && names.includes(e.name);

/** The machine has no audio input device at all (#517). */
export const isNoInputDevice = (e: unknown): e is DOMException =>
  isDomException(e, 'NotFoundError');

/** Open this microphone, or the system default without one. */
const requestMicrophone = (deviceId: string | null, processing = RECORDING_AUDIO) =>
  navigator.mediaDevices.getUserMedia({
    audio: {
      ...processing,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    },
  });

/**
 * Open the pinned microphone, or the system default without a pin.
 *
 * Only falls back to the system default when the pinned device itself is gone
 * (OverconstrainedError: the exact deviceId could not be satisfied, or
 * NotFoundError). Anything else, such as a microphone that is busy in another
 * app or a revoked permission, propagates rather than silently switching to a
 * different physical microphone the user never chose.
 *
 * `replacing`: the microphone of a running recording just went away. Its
 * device can stay listed and refuse to open for a while, so any error but a
 * denied permission counts as gone. Going on with another microphone, which the
 * user is told about, beats a silent rest of the recording.
 * `isWanted`: false once the recording is over, and nothing else is to be opened.
 */
export async function openMicrophone(
  chosenDeviceId: string | null,
  {
    replacing = false,
    processing = RECORDING_AUDIO,
    isWanted = () => true,
  }: { replacing?: boolean; processing?: MediaTrackConstraints; isWanted?: () => boolean } = {},
): Promise<MediaStream> {
  const pinnedDeviceId = chosenDeviceId === SYSTEM_DEFAULT_MICROPHONE ? null : chosenDeviceId;
  try {
    return await requestMicrophone(pinnedDeviceId, processing);
  } catch (err) {
    const gone = replacing
      ? !isDomException(err, 'NotAllowedError')
      : isDomException(err, 'OverconstrainedError', 'NotFoundError');
    if (!pinnedDeviceId || !gone || !isWanted()) throw err;
    console.warn('[microphone] pinned microphone unavailable, falling back to system default', err);
    return requestMicrophone(null, processing);
  }
}

/** The id of the microphone with this label, unless none or several have it. */
export async function findMicrophone(label: string): Promise<string | null> {
  const found = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === 'audioinput' && d.label === label);
  return found.length === 1 ? found[0].deviceId : null;
}

// The id of the microphone that is recorded while the recording follows a call,
// for the level meter, which opens a microphone of its own. Null for the default.
let followed: string | null = null;
const listeners = new Set<() => void>();
export const followedMicrophone = {
  get: () => followed,
  set(deviceId: string | null) {
    followed = deviceId === 'default' ? null : deviceId;
    listeners.forEach((listener) => listener());
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export const deviceIdOf = (stream: MediaStream) =>
  stream.getAudioTracks()[0]?.getSettings().deviceId ?? null;

/** Two microphones of the same model share a label, but not an id. */
const deviceOf = (track: MediaStreamTrack) =>
  `${track.label}\n${track.getSettings().deviceId ?? ''}`;

export type MicrophoneChange =
  /** Recording goes on with this microphone. */
  | { kind: 'switched'; label: string }
  /** Recording goes on with the preferred microphone, or it did not open. */
  | { kind: 'preferred' }
  | { kind: 'preferredFailed'; error: unknown }
  /** No microphone could be opened; tried again when a device appears. */
  | { kind: 'lost'; error: unknown };

/**
 * Replace the microphone of a running recording whenever its track ends.
 *
 * `attach` puts a new stream into the recording, or takes the dead one out
 * (null). `onChange` is for telling the user; it is not called when the same
 * device comes straight back. A recording that starts without any microphone
 * (`stream` null, the caller has said so) takes the first one that appears.
 *
 * `preferredDevice` gives the id of the microphone to record with if it is there.
 * The recording changes to it when a device appears, and on `checkPreferred`, for
 * when it is another one now. The old microphone records on until the new one is
 * open. `open` gets the id too. `stop` is for when the recording is over.
 */
export function keepMicrophoneAlive(opts: {
  stream: MediaStream | null;
  open: (preferredDeviceId: string | null) => Promise<MediaStream>;
  /** False once the recording this microphone belongs to is over. */
  isActive: () => boolean;
  attach: (stream: MediaStream | null) => void;
  onChange: (change: MicrophoneChange) => void;
  preferredDevice?: () => Promise<string | null>;
}): { stop: () => void; checkPreferred: () => void } {
  const { open, attach, onChange, preferredDevice } = opts;
  const { mediaDevices } = navigator;
  let current: MediaStream | null = null;
  let wishes = 0;
  let checking = false;
  let checkAgain = false;
  let failed: { deviceId: string; retryAt: number } | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let waitingForDevice = false;
  let lastDevice = '';
  let reportedLost = false;
  let stopped = false;
  let stopListening = () => {};
  const isActive = () => !stopped && opts.isActive();

  const onNextDevice = () => {
    waitingForDevice = true;
    const onDeviceChange = () => { stopListening(); void replace(); };
    mediaDevices.addEventListener('devicechange', onDeviceChange);
    stopListening = () => mediaDevices.removeEventListener('devicechange', onDeviceChange);
  };

  const changeToPreferred = async () => {
    const old = current;
    const wish = wishes;
    const deviceId = await preferredDevice?.();
    if (!deviceId || wish !== wishes || current !== old || !isActive()) return;
    if (!old) {
      // Otherwise replace() is at work and looks for it itself.
      if (waitingForDevice) {
        stopListening();
        void replace();
      }
      return;
    }
    if (deviceId === deviceIdOf(old)) return;
    if (failed?.deviceId === deviceId && Date.now() < failed.retryAt) {
      // It may have come back since: try once more when the time is up.
      const wait = failed.retryAt - Date.now();
      if (wait <= PREFERRED_RETRY_MS - PREFERRED_SETTLE_MS) retryIn(wait);
      return;
    }
    try {
      const stream = await requestMicrophone(deviceId);
      if (wish !== wishes || !isActive() || current !== old) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      if (stream.getAudioTracks()[0]?.readyState !== 'live') throw new Error('it ended while opening');
      failed = null;
      attach(stream);
      old.getAudioTracks().forEach((t) => { t.onended = null; });
      old.getTracks().forEach((t) => t.stop());
      watch(stream);
      onChange({ kind: 'preferred' });
    } catch (error) {
      if (!isActive() || wish !== wishes || current !== old) return;
      const isFirst = failed?.deviceId !== deviceId;
      failed = { deviceId, retryAt: Date.now() + PREFERRED_RETRY_MS };
      if (!isFirst) return;
      onChange({ kind: 'preferredFailed', error });
      // It may only need a moment. After that, when a device appears.
      retryIn(PREFERRED_RETRY_MS);
    }
  };
  const retryIn = (ms: number) => {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { void checkPreferred(); }, ms);
  };

  // One at a time, so that the latest wish wins.
  const checkPreferred = async () => {
    checkAgain = true;
    if (checking || !preferredDevice) return;
    checking = true;
    try {
      while (checkAgain) {
        checkAgain = false;
        await changeToPreferred();
      }
    } finally {
      checking = false;
    }
  };
  const onAnyDeviceChange = () => { void checkPreferred(); };
  if (preferredDevice) mediaDevices.addEventListener('devicechange', onAnyDeviceChange);

  const watch = (stream: MediaStream) => {
    current = stream;
    const [track] = stream.getAudioTracks();
    if (!track) return;
    lastDevice = deviceOf(track);
    // Not fired for our own track.stop(), only when the device goes away.
    track.onended = () => { void replace(); };
    if (track.readyState === 'ended') void replace();
  };

  const replace = async (delays = REOPEN_DELAYS_MS) => {
    if (!isActive()) return;
    current = null;
    waitingForDevice = false;
    attach(null);
    // From here on, so a device plugged in during the attempts is not missed.
    let deviceAppeared = false;
    const onDeviceChange = () => { deviceAppeared = true; };
    mediaDevices.addEventListener('devicechange', onDeviceChange);
    stopListening = () => mediaDevices.removeEventListener('devicechange', onDeviceChange);
    let wish = wishes;
    let error: unknown = null;
    for (const delay of delays) {
      // Before the wait: a device that appears during it may not open yet.
      deviceAppeared = false;
      wish = wishes;
      if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
      if (!isActive()) return stopListening();
      let stream: MediaStream;
      try {
        const deviceId = await preferredDevice?.() ?? null;
        if (!isActive()) return stopListening();
        stream = await open(deviceId);
      } catch (e) {
        error = e;
        continue;
      }
      stopListening();
      if (!isActive()) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const [track] = stream.getAudioTracks();
      const changed = reportedLost || !track || deviceOf(track) !== lastDevice;
      attach(stream);
      reportedLost = false;
      watch(stream);
      if (changed) onChange({ kind: 'switched', label: track?.label ?? '' });
      void checkPreferred();
      return;
    }
    stopListening();
    if (!isActive()) return;
    // While the last attempt was failing.
    if (deviceAppeared || wish !== wishes) return void replace();
    onNextDevice();
    if (!reportedLost) {
      reportedLost = true;
      onChange({ kind: 'lost', error });
    }
  };

  if (opts.stream) {
    watch(opts.stream);
    void checkPreferred();
  } else {
    // One try at once: it may have been connected while the recording started.
    reportedLost = true;
    void replace([0]);
  }
  return {
    stop: () => {
      stopped = true;
      stopListening();
      clearTimeout(retryTimer);
      if (preferredDevice) mediaDevices.removeEventListener('devicechange', onAnyDeviceChange);
    },
    checkPreferred: () => { wishes += 1; failed = null; void checkPreferred(); },
  };
}
