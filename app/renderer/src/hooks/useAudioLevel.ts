import * as React from 'react';
import { followedMicrophone, keepMicrophoneAlive, openMicrophone } from '@/lib/microphone';
import { useMicrophoneSetting } from './useSettings';

interface UseAudioLevelOptions {
  /** When false, the hook tears down the audio graph and returns zeros. */
  enabled: boolean;
  /** Number of bars to produce. */
  bars: number;
  /** Smoothing 0..1 (higher = more inertia). Default 0.55. */
  smoothing?: number;
  /** Min visible amplitude (0..1) so silent bars don't fully collapse. */
  floor?: number;
}

/**
 * Reads the renderer's microphone via getUserMedia and returns N normalized
 * frequency levels (0..1) sampled at ~20 Hz. Works alongside the Python
 * recording subprocess — macOS allows multiple readers on the same input
 * device.
 *
 * Permission errors are swallowed silently; the returned array stays at the
 * floor value so the UI degrades to a flat shimmer.
 */
export function useAudioLevel({
  enabled,
  bars,
  smoothing = 0.55,
  floor = 0.05,
}: UseAudioLevelOptions): number[] {
  const [levels, setLevels] = React.useState<number[]>(() =>
    new Array(bars).fill(floor),
  );
  // Mirrors the same pinned-device setting the actual recording capture uses
  // (useSystemAudioCapture.ts), so this level meter visualizes the mic that's
  // actually being recorded rather than always the OS default. Tracked live
  // here, but the capture effect below only reads it at the moment a session
  // STARTS (enabled flips false -> true) and freezes it for that session's
  // duration — matching useSystemAudioCapture.ts's own semantics, where the
  // pin is read once at recording start, not live. Without that freeze,
  // changing the Settings > Microphone pin mid-recording would make this
  // meter visualize a DIFFERENT device than what's actually being captured.
  const microphone = useMicrophoneSetting();
  const pinnedDeviceIdRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    pinnedDeviceIdRef.current = microphone.data?.device_id ?? null;
  }, [microphone.data?.device_id]);
  const sessionPinRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (enabled) sessionPinRef.current = pinnedDeviceIdRef.current;
  }, [enabled]);
  // Unlike the pin, this one can change during a recording.
  const followedDeviceId = React.useSyncExternalStore(followedMicrophone.subscribe, followedMicrophone.get);

  React.useEffect(() => {
    if (!enabled) {
      setLevels(new Array(bars).fill(floor));
      return;
    }
    const pinnedDeviceId = sessionPinRef.current;
    const deviceId = pinnedDeviceId ?? followedDeviceId;

    let cancelled = false;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let raf: number | null = null;
    let lastUpdate = 0;
    const smoothed = new Array(bars).fill(floor);

    void (async () => {
      try {
        // The same rules as the recording, so the meter shows the microphone
        // that is being recorded, but with the browser's default gain: that
        // keeps a quiet voice visible.
        stream = await openMicrophone(deviceId, { replacing: !pinnedDeviceId, processing: {}, isWanted: () => !cancelled });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        ctx = new AudioContext();
        const audio = ctx;
        let src: MediaStreamAudioSourceNode | null = audio.createMediaStreamSource(stream);
        analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.4;
        const meter = analyser;
        src.connect(meter);
        keepMicrophoneAlive({
          stream,
          open: () => openMicrophone(deviceId, { replacing: true, processing: {}, isWanted: () => !cancelled }),
          isActive: () => !cancelled,
          attach: (next) => {
            src?.disconnect();
            stream = next;
            src = next ? audio.createMediaStreamSource(next) : null;
            src?.connect(meter);
          },
          onChange: () => {},
        });

        const data = new Uint8Array(analyser.frequencyBinCount);

        const tick = (now: number) => {
          if (cancelled || !analyser) return;
          // Throttle React updates to ~20 Hz.
          if (now - lastUpdate >= 50) {
            lastUpdate = now;
            analyser.getByteFrequencyData(data);
            // Sample evenly across the lower-mid range (skip top bins —
            // mostly noise above ~6 kHz for speech).
            const usable = Math.floor(data.length * 0.7);
            const next = new Array(bars);
            for (let i = 0; i < bars; i++) {
              const idx = Math.floor((i * usable) / bars);
              const v = data[idx] / 255;
              const prev = smoothed[i];
              const blended = prev * smoothing + v * (1 - smoothing);
              smoothed[i] = blended;
              next[i] = Math.max(floor, blended);
            }
            setLevels(next);
          }
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      } catch {
        // Permission denied / no device — leave levels at floor.
      }
    })();

    return () => {
      cancelled = true;
      if (raf !== null) cancelAnimationFrame(raf);
      if (analyser) analyser.disconnect();
      if (ctx) ctx.close().catch(() => {});
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  }, [enabled, bars, smoothing, floor, followedDeviceId]);

  return levels;
}
