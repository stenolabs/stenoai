import { ipc } from './ipc';

/**
 * Every AudioData gets this many frames. Chromium sets the track's format up
 * again whenever the frame count differs from the previous one, and Web Audio
 * then replaces its buffer and loses what was waiting in it: an audible gap.
 * pw-record's chunks do vary, between 1024 and 2048 frames on some systems and
 * after any short stall. 1024 is PipeWire's usual block, so mostly nothing has
 * to wait for the next chunk, and what does is less than 22 ms of audio.
 */
const BLOCK_FRAMES = 1024;

/** ~2s of audio at 48 kHz. */
const MAX_IN_FLIGHT_BLOCKS = 96;

export interface LinuxLoopbackStream {
  /** A live MediaStream wrapping a MediaStreamTrackGenerator — drops into
   *  ctx.createMediaStreamSource() exactly like the mac/Windows loopback
   *  stream from getDisplayMedia. */
  stream: MediaStream;
  /** Unsubscribes from IPC, closes the generator, and tells main to kill the
   *  pw-record subprocess. Safe to call more than once. */
  stop: () => Promise<void>;
}

export interface LinuxLoopbackOptions {
  /** No microphone is picked in Settings: the recording uses the one of a call. */
  followsCall?: boolean;
  /** Called when pw-record dies on its own, after the track has been closed.
   *  Not called on a normal stop(). */
  onEnded?: (detail: { code: number | null; signal: string | null }) => void;
}

/**
 * Wraps the PCM main streams over on.linuxLoopbackChunk into an ordinary
 * MediaStream, so the rest of useSystemAudioCapture.ts can't tell it apart from
 * the mic or the mac/Windows loopback. See app/linux-loopback.js for why this
 * doesn't use getDisplayMedia.
 */
export async function startLinuxLoopbackStream(
  { followsCall = false, onEnded }: LinuxLoopbackOptions = {},
): Promise<LinuxLoopbackStream> {
  const bridge = ipc();
  const result = await bridge.recording.startLinuxLoopback({ followsCall });
  if (!result.success) {
    throw new Error(result.error || 'Linux loopback capture failed to start');
  }
  const { id, sampleRate, channels } = result;
  const bytesPerFrame = 2 * channels; // s16 = 2 bytes/sample

  // main now has a live pw-record; anything throwing before we return a stop
  // handle would orphan it.
  let generator: MediaStreamTrackGenerator;
  let writer: WritableStreamDefaultWriter<AudioData>;
  try {
    generator = new MediaStreamTrackGenerator({ kind: 'audio' });
    writer = generator.writable.getWriter();
  } catch (err) {
    try {
      await bridge.recording.stopLinuxLoopback(id);
    } catch {
      /* best-effort — the throw below is the real failure */
    }
    throw err;
  }
  let stopped = false;
  let inFlight = 0;
  let framesWritten = 0;
  // Collects bytes, so a chunk may end anywhere, even inside a sample.
  const block = new Uint8Array(new ArrayBuffer(BLOCK_FRAMES * bytesPerFrame));
  let filled = 0;

  const writeBlock = () => {
    filled = 0;
    // Drop rather than queue without bound if the consumer falls behind: stale
    // audio is worth less than unbounded renderer memory.
    if (inFlight >= MAX_IN_FLIGHT_BLOCKS) return;
    let audioData: AudioData;
    try {
      // Copies the block, which is filled again right away.
      audioData = new AudioData({
        format: 's16',
        sampleRate,
        numberOfFrames: BLOCK_FRAMES,
        numberOfChannels: channels,
        timestamp: Math.round((framesWritten / sampleRate) * 1_000_000),
        data: block,
      });
    } catch (err) {
      // One bad block shouldn't end the recording.
      console.error('[linuxLoopbackStream] failed to build AudioData', err);
      return;
    }
    framesWritten += BLOCK_FRAMES;
    // Fire-and-forget: write() rejects once the writable is closed (a stop()
    // racing an in-flight block), which is expected.
    inFlight++;
    writer.write(audioData).catch(() => audioData.close()).finally(() => { inFlight--; });
  };

  // For a capture that ends while the recording goes on. Padded with silence: a
  // shorter block would be another format change. An incomplete frame at the very
  // end is no audio.
  const writeRest = () => {
    const whole = filled - (filled % bytesPerFrame);
    if (whole === 0) return;
    block.fill(0, whole);
    writeBlock();
  };

  const unsubscribe = bridge.on.linuxLoopbackChunk((bytes) => {
    if (stopped) return;
    for (let read = 0; read < bytes.length; ) {
      const part = bytes.subarray(read, read + block.length - filled);
      block.set(part, filled);
      filled += part.length;
      read += part.length;
      if (filled === block.length) writeBlock();
    }
  });

  const unsubscribeEnded = bridge.on.linuxLoopbackEnded(async (detail) => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    writeRest();
    // Await the close before notifying: onEnded's contract is that the track is
    // already closed, so a caller must not observe pending frames.
    await writer.close().catch(() => {});
    onEnded?.(detail);
  });

  const stop = async () => {
    unsubscribeEnded();
    if (stopped) {
      // Already ended on its own — main's process is gone, nothing to kill.
      return;
    }
    stopped = true;
    // What is left of a block is dropped: the recorder has stopped by now.
    unsubscribe();
    try {
      await writer.close();
    } catch {
      /* already closed/errored */
    }
    try {
      await bridge.recording.stopLinuxLoopback(id);
    } catch {
      /* best-effort — main-side process cleanup, not user-visible */
    }
  };

  return { stream: new MediaStream([generator]), stop };
}
