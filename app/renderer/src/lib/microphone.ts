/**
 * The microphone of a recording: opening it, and keeping the recording going
 * when its device disappears (USB unplugged, Bluetooth headset off).
 */

/** Waits before each attempt to open a microphone again. The system needs a
 *  moment to name a new default device after one was removed. */
const REOPEN_DELAYS_MS = [0, 1_000, 3_000];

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
 */
export async function openMicrophone(
  pinnedDeviceId: string | null,
  {
    replacing = false,
    processing = RECORDING_AUDIO,
  }: { replacing?: boolean; processing?: MediaTrackConstraints } = {},
): Promise<MediaStream> {
  const request = (deviceId: string | null) =>
    navigator.mediaDevices.getUserMedia({
      audio: {
        ...processing,
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      },
    });
  try {
    return await request(pinnedDeviceId);
  } catch (err) {
    const gone = replacing
      ? !isDomException(err, 'NotAllowedError')
      : isDomException(err, 'OverconstrainedError', 'NotFoundError');
    if (!pinnedDeviceId || !gone) throw err;
    console.warn('[microphone] pinned microphone unavailable, falling back to system default', err);
    return request(null);
  }
}

/** Two microphones of the same model share a label, but not an id. */
const deviceOf = (track: MediaStreamTrack) =>
  `${track.label}\n${track.getSettings().deviceId ?? ''}`;

export type MicrophoneChange =
  /** Recording goes on with this microphone. */
  | { kind: 'switched'; label: string }
  /** No microphone could be opened; tried again when a device appears. */
  | { kind: 'lost'; error: unknown };

/**
 * Replace the microphone of a running recording whenever its track ends.
 *
 * `attach` puts a new stream into the recording, or takes the dead one out
 * (null). `onChange` is for telling the user; it is not called when the same
 * device comes straight back.
 */
export function keepMicrophoneAlive(opts: {
  stream: MediaStream;
  open: () => Promise<MediaStream>;
  /** False once the recording this microphone belongs to is over. */
  isActive: () => boolean;
  attach: (stream: MediaStream | null) => void;
  onChange: (change: MicrophoneChange) => void;
}): void {
  const { open, isActive, attach, onChange } = opts;
  let lastDevice = '';
  let reportedLost = false;

  const watch = (stream: MediaStream) => {
    const [track] = stream.getAudioTracks();
    if (!track) return;
    lastDevice = deviceOf(track);
    // Not fired for our own track.stop(), only when the device goes away.
    track.onended = () => { void replace(); };
    if (track.readyState === 'ended') void replace();
  };

  const replace = async () => {
    if (!isActive()) return;
    attach(null);
    // From here on, so a device plugged in during the attempts is not missed.
    let deviceAppeared = false;
    let waiting = false;
    const { mediaDevices } = navigator;
    const onDeviceChange = () => {
      deviceAppeared = true;
      if (!waiting) return;
      mediaDevices.removeEventListener('devicechange', onDeviceChange);
      void replace();
    };
    mediaDevices.addEventListener('devicechange', onDeviceChange);
    const stopListening = () => mediaDevices.removeEventListener('devicechange', onDeviceChange);
    let error: unknown = null;
    for (const delay of REOPEN_DELAYS_MS) {
      if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
      if (!isActive()) return stopListening();
      deviceAppeared = false;
      let stream: MediaStream;
      try {
        stream = await open();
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
      return;
    }
    if (!isActive()) return stopListening();
    if (deviceAppeared) {
      // While the last attempt was failing.
      stopListening();
      return void replace();
    }
    waiting = true;
    if (!reportedLost) {
      reportedLost = true;
      onChange({ kind: 'lost', error });
    }
  };

  watch(opts.stream);
}
