import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ipc, type QueueStatus } from '@/lib/ipc';
import { appendDebugLog } from '@/lib/debugLogs';
import { isLinux, isMac, isWindows } from '@/lib/utils';
import {
  acquireLoopback,
  keepLoopbackAlive,
  describeError,
  isPermissionDenied,
  LOOPBACK_RETRY_DELAYS_MS,
  LOOPBACK_START_GRACE_MS,
  type LoopbackResult,
} from '@/lib/displayLoopback';
import { startLinuxLoopbackStream, type LinuxLoopbackStream } from '@/lib/linuxLoopbackStream';
import { deviceIdOf, findMicrophone, followedMicrophone, isNoInputDevice, keepMicrophoneAlive, openMicrophone, SYSTEM_DEFAULT_MICROPHONE } from '@/lib/microphone';
import { flushNotesThenProcess } from '@/lib/notesFlush';
import { unwrap } from '@/lib/result';
import { draftNotesFor } from './liveDraftStore';
import { useRecordingShellState } from './useRecording';
import { useTranscriptionEngine } from './useModels';
import {
  settingsKeys,
  useMicrophoneSetting,
  useSystemAudioSetting,
  useSystemAudioSupport,
  useSilenceAutoStopSetting,
} from './useSettings';

// Thrown when system audio is not wanted, which is not a failure.
const LOOPBACK_OFF = new Error('loopback off');

/** Hardcoded RMS floor (0..1, computed on the time-domain samples from an
 *  AnalyserNode). Above this on either mic OR system audio counts as
 *  "active." Tuned empirically to ignore desk-fan / room-tone noise but
 *  catch any actual speech or media playback. Not user-configurable —
 *  exposing this just creates a knob no one tunes correctly. */
const SILENCE_RMS_THRESHOLD = 0.01;
const SILENCE_SAMPLE_INTERVAL_MS = 1_000;

/** What counts as a sound. What nothing plays on should be exact zeros. */
const HEARD_LEVEL = 16 / 32_767;
const HEARD_INTERVAL_MS = 500;

/** Longer than lib/microphone.ts takes to open a microphone again. */
const MIC_REOPEN_GRACE_MS = 10_000;

/**
 * Mounts ONCE at App level. This is the ONLY recording path — whenever the
 * user starts recording it captures the mic (getUserMedia) and, when loopback
 * is enabled (macOS toggle on; Windows always; OS must support it), also the
 * system loopback: on mac/Windows via getDisplayMedia routed through CoreAudio
 * Process Taps / WASAPI loopback (`electron-audio-loopback` with
 * forceCoreAudioTap); on Linux via a MediaStreamTrackGenerator fed from a
 * main-process pw-record subprocess instead (see lib/linuxLoopbackStream.ts —
 * getDisplayMedia's video capture would route through a Wayland portal picker
 * on Linux just for a throwaway video track). Either way it emits a single STEREO
 * WebM/Opus blob with **mic in channel 0 (L), system in channel 1 (R)**,
 * streamed incrementally to disk. The backend's `transcribe_diarised`
 * (src/transcriber.py) detects the stereo layout, splits the channels,
 * transcribes each separately with per-segment timestamps, and emits a
 * chronologically interleaved `[You]` / `[Others]` transcript.
 *
 * When loopback is off/unsupported the recording is MIC-ONLY: the R channel is
 * silent and the transcript is You-only. There is no longer a Python `record`
 * subprocess fallback — capture always happens here, on every platform.
 */
export function useSystemAudioCapture() {
  const { status, sessionName, recordingId } = useRecordingShellState();
  // Mounted to warm the query cache; startCapture reads the value.
  useSystemAudioSetting();
  const systemAudioSupport = useSystemAudioSupport();
  const engineQuery = useTranscriptionEngine();
  // Whisper recordings have no live transcript: the transcribe-stream
  // sidecar isn't spawned by main.js, so any chunks we'd push would be
  // silently dropped. Skip the tap setup entirely on whisper.
  const liveTapEnabled = (engineQuery.data ?? 'parakeet') === 'parakeet';
  // Read into a ref so the tap callback (closed over once at startCapture)
  // can be a no-op if the engine flips mid-recording without rebuilding
  // the AudioContext graph.
  const liveTapEnabledRef = React.useRef(liveTapEnabled);
  React.useEffect(() => {
    liveTapEnabledRef.current = liveTapEnabled;
  }, [liveTapEnabled]);
  // Renderer-driven capture is the ONLY recording path now, so capture ALWAYS
  // runs while status === 'recording' (the mic is captured regardless). The
  // "Record system audio" setting no longer gates whether we record — it only
  // decides whether system LOOPBACK is mixed in:
  //  - Windows and Linux: always on when the OS supports it (the toggle is
  //    hidden on both; the product decision is always mic+system). Whether
  //    that should stay true now it covers a third platform is an open
  //    question, raised on #502 and not settled.
  //  - macOS: follows the user's setting (default on; off = mic-only).
  // When the support query is still loading we assume supported so a fast user
  // who records before the IPC resolves still gets loopback.
  const loopbackSupported = systemAudioSupport.data?.supported ?? true;
  // main.js replaces electron-audio-loopback's display-media handler with one
  // that supplies the requesting frame as the required video track and catches
  // callback failures. That keeps the CoreAudio Process Tap independent of
  // Screen Recording permission; this renderer gate only needs the user's
  // setting (read in startCapture) and the OS support check.
  // In a ref so startCapture (closed over once) sees the current value without
  // the capture effect depending on it.
  const loopbackSupportedRef = React.useRef(loopbackSupported);
  React.useEffect(() => {
    loopbackSupportedRef.current = loopbackSupported;
  }, [loopbackSupported]);

  // The pinned microphone device (Settings > Microphone). Kept mounted here
  // (App-level, per this hook's own docstring) purely to warm react-query's
  // cache from launch, so the ensureQueryData call in startCapture below is
  // normally an instant cache hit. Deliberately NOT read into a ref the way
  // loopbackSupportedRef is: a ref populated by an effect can still be stale
  // (null/unset) if a recording starts before that effect has run even once
  // — e.g. a fast user right after a cold launch — silently capturing the
  // system default instead of the pin. startCapture instead reads the query
  // cache directly (via the queryClient below) at the moment it actually
  // needs the value, which resolves that race: an instant hit in the common
  // case, and a real (if rare) short wait for the in-flight fetch otherwise.
  useMicrophoneSetting();
  const qc = useQueryClient();

  const recorderRef = React.useRef<MediaRecorder | null>(null);
  const micStreamRef = React.useRef<MediaStream | null>(null);
  const stopMicWatchRef = React.useRef<(() => void) | null>(null);
  const sysStreamsRef = React.useRef<MediaStream[]>([]);
  // Linux: what the running recording does when a call uses another microphone
  // (see app/linux-call-microphone.js).
  const onCallMicrophoneRef = React.useRef<((label: string | null) => void) | null>(null);
  React.useEffect(
    () => (isLinux ? ipc().on.callMicrophone((label) => onCallMicrophoneRef.current?.(label)) : undefined),
    [],
  );
  const audioCtxRef = React.useRef<AudioContext | null>(null);
  const mixedStreamRef = React.useRef<MediaStream | null>(null);
  // Only set on Linux (see lib/linuxLoopbackStream.ts) — holds the handle
  // that stops the main-side pw-record subprocess and IPC subscription.
  // sysStreamsRef holds the resulting MediaStream either way, same as mac/
  // Windows; this ref exists only for the extra teardown step Linux needs.
  const linuxLoopbackRef = React.useRef<LinuxLoopbackStream | null>(null);
  const stopLinuxLoopback = () => {
    if (!linuxLoopbackRef.current) return;
    const handle = linuxLoopbackRef.current;
    linuxLoopbackRef.current = null;
    void handle.stop();
  };
  // Serialises the incremental writes: each MediaRecorder timeslice is
  // appended to the open on-disk file through this chain so chunks land in
  // arrival order regardless of how their arrayBuffer() promises resolve.
  // Disk is the buffer now — there is no in-memory chunk array.
  const appendChainRef = React.useRef<Promise<void>>(Promise.resolve());
  // Latches on the first failed chunk append so we surface the failure once
  // (not once per second) and don't claim a clean recording when the on-disk
  // file is actually truncated.
  const appendFailedRef = React.useRef(false);
  const sessionNameRef = React.useRef<string | null>(null);
  const activeRef = React.useRef(false);
  const activeRecordingIdRef = React.useRef<string | null>(null);
  const openInFlightRef = React.useRef<Promise<unknown> | null>(null);
  const stopInFlightRef = React.useRef<Promise<void> | null>(null);
  const mountedRef = React.useRef(true);
  const desiredCaptureRef = React.useRef({ status, recordingId });
  React.useEffect(() => {
    desiredCaptureRef.current = { status, recordingId };
  }, [status, recordingId]);
  // Bumped by stopCapture so any in-flight startCapture awaiting
  // getUserMedia/getDisplayMedia knows it's been cancelled and aborts
  // before installing the streams it just acquired.
  const startTokenRef = React.useRef(0);
  // Silence-auto-stop detector lives alongside the MediaRecorder. The
  // setting and pause state are read via refs so the polling loop sees
  // current values without re-creating the interval.
  const silenceIntervalRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  const heardIntervalRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  const silenceConfigRef = React.useRef<{ enabled: boolean; minutes: number }>({
    enabled: true,
    minutes: 15,
  });
  const isPausedRef = React.useRef(false);
  const silenceAutoStop = useSilenceAutoStopSetting();
  React.useEffect(() => {
    if (silenceAutoStop.data) {
      silenceConfigRef.current = {
        enabled: silenceAutoStop.data.enabled,
        minutes: silenceAutoStop.data.minutes,
      };
    }
  }, [silenceAutoStop.data]);
  React.useEffect(() => {
    isPausedRef.current = status === 'paused';
  }, [status]);

  React.useEffect(() => {
    sessionNameRef.current = sessionName;
  }, [sessionName]);

  React.useEffect(() => {
    const bridge = ipc();

    const teardownSilenceDetector = () => {
      if (silenceIntervalRef.current !== null) {
        clearInterval(silenceIntervalRef.current);
        silenceIntervalRef.current = null;
      }
    };

    const teardownStreams = () => {
      teardownSilenceDetector();
      if (heardIntervalRef.current !== null) clearInterval(heardIntervalRef.current);
      heardIntervalRef.current = null;
      stopMicWatchRef.current?.();
      stopMicWatchRef.current = null;
      micStreamRef.current?.getTracks().forEach((t) => t.stop());
      sysStreamsRef.current.forEach((s) => s.getTracks().forEach((t) => t.stop()));
      mixedStreamRef.current?.getTracks().forEach((t) => t.stop());
      stopLinuxLoopback();
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        audioCtxRef.current.close().catch(() => { /* already closed */ });
      }
      micStreamRef.current = null;
      sysStreamsRef.current = [];
      mixedStreamRef.current = null;
      audioCtxRef.current = null;
      recorderRef.current = null;
    };

    const startCapture = async (captureId: string) => {
      if (activeRef.current || stopInFlightRef.current) return;
      activeRef.current = true;
      activeRecordingIdRef.current = captureId;
      // Capture the start-token so async aborts can detect cancellation:
      // stopCapture (or the unmount cleanup) bumps startTokenRef and we
      // bail at the next checkpoint after stopping any tracks we already
      // acquired.
      const token = ++startTokenRef.current;
      const cancelled = () => token !== startTokenRef.current;

      let micStream: MediaStream | null = null;
      let sysStream: MediaStream | null = null;
      // System audio still being acquired when the recording starts without it
      // (macOS/Windows). Joins the running graph once it settles.
      let lateLoopback: Promise<LoopbackResult> | null = null;
      // Set when this start fails without being cancelled, so a loopback
      // request still in flight does not outlive it.
      let startFailed = false;
      // Why this recording goes on without system audio; reported once the
      // recorder runs, since until then the start can still fail.
      let micOnlyReason: unknown = null;
      const stopAcquired = () => {
        micStream?.getTracks().forEach((t) => t.stop());
        sysStream?.getTracks().forEach((t) => t.stop());
      };

      try {
        // Claim ownership before any media/file API. If main already stopped
        // this generation, do not acquire a mic from a stale queue render.
        const claim = await bridge.recording.claimSystemAudioCapture(captureId);
        if (cancelled()) return;
        if (!claim.success) {
          activeRef.current = false;
          activeRecordingIdRef.current = null;
          return;
        }
        // 1. Mic stream. Echo cancellation ON so speaker bleed (when not
        //    using headphones) doesn't double-up the remote audio in the
        //    mix. Noise suppression and AGC OFF — whisper handles ambient
        //    noise, and AGC squashes quiet system audio when ducking.
        //    When a specific device is pinned (Settings > Microphone), request
        //    it via deviceId — this is what stops the OS silently switching to
        //    e.g. an AirPods mic from changing what gets recorded. Reads the
        //    query cache directly (usually an instant hit — see the comment
        //    by useMicrophoneSetting() above) rather than a ref, so a fast
        //    user right after a cold launch still gets the real pin instead
        //    of silently falling through to the system default. This lookup
        //    is best-effort: it's an OPTIONAL preference, so a transient
        //    failure (subprocess spawn hiccup, IPC timeout) must not abort
        //    the whole recording — treat it the same as "no pin" and let
        //    getUserMedia fall through to the system default below.
        let pinnedDeviceId: string | null = null;
        // Whether THIS recording wants system audio, fixed here: a change in
        // Settings applies to the next one. On macOS system audio is requested
        // only once the saved value is known to be "on"; a value that cannot be
        // read counts as unavailable, never as "on". The microphone does not
        // wait for any of this. Null means go ahead.
        const readSetting = () =>
          qc.ensureQueryData({
            queryKey: settingsKeys.systemAudio(),
            queryFn: async () =>
              unwrap(await bridge.settings.getSystemAudio()).system_audio_enabled,
            retry: false,
          });
        const settingVeto: Promise<LoopbackResult | null> = isMac && loopbackSupportedRef.current
          // Asked once more here rather than by the query: the first call may
          // have joined a read that was already failing.
          ? readSetting().catch((error: unknown) => {
              if (cancelled() || startFailed) throw error;
              return readSetting();
            }).then(
              (on) => (on ? null : { kind: 'off' }),
              (error: unknown) => ({ kind: 'failed', error }),
            )
          : Promise.resolve(null);
        try {
          pinnedDeviceId = (
            await qc.ensureQueryData({
              queryKey: settingsKeys.microphone(),
              queryFn: async () => unwrap(await bridge.settings.getMicrophone()),
            })
          ).device_id;
        } catch (micPrefErr) {
          console.warn('[systemAudioCapture] failed to read microphone preference, using system default', micPrefErr);
          pinnedDeviceId = SYSTEM_DEFAULT_MICROPHONE;
        }
        if (cancelled()) { stopAcquired(); return; }
        // Set when the machine has no audio input device at all (#517).
        // Routine on a Windows desktop. Rather than failing outright, the
        // recording continues SYSTEM-AUDIO-ONLY if loopback comes up below;
        // if it doesn't, this error is rethrown so the user still learns no
        // microphone was found. Only NotFoundError qualifies: a busy mic or a
        // denied permission is something the user can fix, and silently
        // recording without their voice would hide it.
        let noInputDeviceErr: DOMException | null = null;
        // Linux: what to do when pw-record ends. Set once the recorder runs (step
        // 7); until then the start can still fail.
        let onLinuxLoopbackEnded: ((error: Error) => void) | null = null;
        let onlySourceEndedEarly = false;
        // Linux: with Auto detect, the microphone of the call that is on. It is no
        // choice of the user's: the recording starts with the default one if it
        // does not open.
        const followsCall = isLinux && !pinnedDeviceId;
        let callLabel: string | null = null;
        const callMicrophone = async () => (callLabel ? findMicrophone(callLabel).catch(() => null) : null);
        let micDeviceId = pinnedDeviceId;
        if (followsCall) {
          onCallMicrophoneRef.current = (label) => { callLabel = label; };
          try {
            const { label } = unwrap(await bridge.recording.getCallMicrophone());
            callLabel ??= label;
            micDeviceId = await callMicrophone();
            if (callLabel) appendDebugLog(`[microphone] a call uses ${micDeviceId ? 'one' : 'one that was not found'}`);
          } catch (e) {
            console.warn('[systemAudioCapture] failed to look for the call\'s microphone, using system default', e);
          }
          if (cancelled()) { stopAcquired(); return; }
        }
        try {
          micStream = await openMicrophone(micDeviceId, { replacing: followsCall, isWanted: () => !cancelled() });
        } catch (micErr) {
          if (!isNoInputDevice(micErr)) throw micErr;
          noInputDeviceErr = micErr;
        }
        if (cancelled()) { stopAcquired(); return; }
        micStreamRef.current = micStream;
        if (noInputDeviceErr) {
          appendDebugLog('[sysaudio] no audio input device found; trying system audio only');
        }

        // System audio was the only source, so from here on the recording would
        // be pure silence, indefinitely if silence auto-stop is off. Stop it the
        // normal way instead, which keeps and processes what was captured so far.
        const stopWithoutSource = async (reason: string) => {
          bridge.recording.reportLoopbackStatus(`only audio source lost, stopping the recording (${reason})`);
          const stopped = await bridge.recording.stop().then((r) => r.success, () => false);
          bridge.recording.reportCaptureError(reason, undefined, stopped ? 'sources-lost' : 'stop');
          return stopped;
        };

        // The recording goes on without system audio although it was wanted:
        // always say so, because the user otherwise finds out from the
        // transcript, when nothing can be recovered (#694).
        const warnMicOnly = (error: unknown) => {
          console.warn('[systemAudioCapture] loopback unavailable, continuing mic-only', error);
          bridge.recording.reportLoopbackStatus(
            `system audio unavailable, recording the microphone only (${describeError(error)})`,
          );
          // Only a denied permission may point at System Settings; for anything
          // else that would send the user to a setting that is not the cause.
          void bridge.settings.showSystemAudioMicOnlyNotification({
            permissionDenied: isMac && isPermissionDenied(error),
          });
        };

        const requestLoopback = (
          { onWillRetry, ...options }: {
            onWillRetry?: () => void; retryDelaysMs?: readonly number[]; permissionGranted?: boolean;
          },
        ) => acquireLoopback({
          enableLoopback: () => bridge.recording.enableLoopbackAudio(),
          isCancelled: () => cancelled() || startFailed,
          onAttemptFailed: (error, attempt, willRetry) => {
            bridge.recording.reportLoopbackStatus(
              `system audio attempt ${attempt} failed (${describeError(error)})${willRetry ? ', retrying' : ''}`,
            );
            if (willRetry) onWillRetry?.();
          },
          ...options,
        });

        // 2. System audio loopback — OPTIONAL + BEST-EFFORT. Skipped entirely
        //    when loopback is disabled (macOS toggle off) or the OS doesn't
        //    support it; otherwise attempted via getDisplayMedia (intercepted by
        //    main.js's setDisplayMediaRequestHandler and served via CoreAudio
        //    Process Taps when `forceCoreAudioTap` is set). video:true is
        //    required by the API; we drop the requesting-frame track immediately.
        //    That request can hang for 10 s before it fails, so the recording
        //    waits for it only briefly and lets it join later (step 7).
        //
        //    If loopback is disabled OR unavailable (permission denied, no tap,
        //    no audio track) we record MIC-ONLY rather than failing: sysStream
        //    stays null and the stereo graph below wires mic → L with a silent R
        //    channel (the backend tolerates an empty Others side). A genuine mic
        //    failure above still aborts. With NO input device (noInputDeviceErr)
        //    the roles swap: loopback becomes the only source, and its failure
        //    aborts the start instead.
        try {
          if (isLinux) {
            if (!loopbackSupportedRef.current) throw LOOPBACK_OFF;
            // Bypasses getDisplayMedia — see lib/linuxLoopbackStream.ts.
            const linuxLoopback = await startLinuxLoopbackStream({
              followsCall,
              // pw-record died: the track is already closed.
              onEnded: ({ code, signal }) => {
                appendDebugLog(`[linux-loopback] capture ended (code=${code}, signal=${signal})`);
                if (cancelled()) return;
                const error = new Error('pw-record ended');
                if (onLinuxLoopbackEnded) {
                  onLinuxLoopbackEnded(error);
                } else if (noInputDeviceErr) {
                  // Nothing to keep yet: let the start fail below.
                  onlySourceEndedEarly = true;
                } else {
                  // Reported once the recorder runs.
                  micOnlyReason = error;
                }
              },
            });
            if (cancelled()) { void linuxLoopback.stop(); stopAcquired(); return; }
            sysStream = linuxLoopback.stream;
            if (sysStream.getAudioTracks().length === 0) {
              throw new Error('No audio track in Linux loopback stream');
            }
            linuxLoopbackRef.current = linuxLoopback;
          } else {
            let firstAttemptFailed = () => {};
            const firstFailure = new Promise<null>((resolve) => {
              firstAttemptFailed = () => resolve(null);
            });
            const acquire = () => requestLoopback({
              onWillRetry: firstAttemptFailed,
              // Without a microphone there is nothing to record meanwhile and
              // the start has to wait, so it asks only once more.
              ...(noInputDeviceErr ? { retryDelaysMs: LOOPBACK_RETRY_DELAYS_MS.slice(0, 1) } : {}),
            });
            const pending = settingVeto.then((veto): LoopbackResult | Promise<LoopbackResult> => {
              // Read this late because the answer may still be loading at first.
              if (!loopbackSupportedRef.current) return { kind: 'off' };
              return veto ?? acquire();
            }).then((result) => {
              // Own the stream from the moment it exists: whoever ends this
              // capture tears down what the refs hold.
              if (result.kind !== 'stream') return result;
              if (cancelled() || startFailed) {
                result.stream.getTracks().forEach((t) => t.stop());
                return { kind: 'cancelled' } as const;
              }
              sysStreamsRef.current = [result.stream];
              return result;
            });
            const early = noInputDeviceErr
              ? await pending
              : await Promise.race([
                  pending,
                  firstFailure,
                  new Promise<null>((resolve) => {
                    setTimeout(() => resolve(null), LOOPBACK_START_GRACE_MS);
                  }),
                ]);
            if (cancelled()) { stopAcquired(); return; }
            if (early === null) {
              lateLoopback = pending;
            } else if (early.kind === 'stream') {
              sysStream = early.stream;
            } else {
              throw early.kind === 'failed' ? early.error : LOOPBACK_OFF;
            }
          }
          if (!lateLoopback) sysStreamsRef.current = sysStream ? [sysStream] : [];
        } catch (loopbackErr) {
          // Stopped meanwhile: the refs and main's pw-record may already belong
          // to the next recording, so only this attempt's own streams go.
          if (cancelled()) { stopAcquired(); return; }
          // Intentionally-disabled loopback (toggle off, no OS support) is the
          // expected mic-only case — don't log it as a failure; only a genuine
          // unavailability warrants a warning.
          if (loopbackErr !== LOOPBACK_OFF && !noInputDeviceErr) {
            micOnlyReason = loopbackErr;
          }
          sysStream?.getTracks().forEach((t) => t.stop());
          sysStream = null;
          sysStreamsRef.current = [];
          // Branch on PLATFORM, not on whether the ref got assigned: main may
          // have a live pw-record even when the failure landed before the ref
          // was set, and disableLoopbackAudio() is a no-op on Linux.
          if (isLinux) {
            stopLinuxLoopback();
            try { await bridge.recording.stopLinuxLoopback(); } catch { /* */ }
          } else {
            try { await bridge.recording.disableLoopbackAudio(); } catch { /* */ }
          }
          // The same after the cleanup's await.
          if (cancelled()) { stopAcquired(); return; }
          // No microphone AND no system audio: there is nothing to record.
          // Fail with the original NotFoundError so main's notification names
          // the real cause (no microphone found) rather than the loopback one.
          if (noInputDeviceErr) {
            // eslint-disable-next-line no-console
            console.warn('[systemAudioCapture] no microphone and no system audio', loopbackErr);
            throw noInputDeviceErr;
          }
        }

        // 3. Build the stereo graph. AudioContext at 48 kHz matches the
        //    native loopback rate so no resampling. We route mic to
        //    channel 0 (L) and the system audio (downmixed to mono if it
        //    came in stereo) to channel 1 (R) via a ChannelMergerNode.
        //    The backend's _split_stereo_to_channels uses ffmpeg's pan
        //    filter to pull each side out for independent transcription.
        //
        //    Per-source gain at 0.7 leaves ~3 dB of headroom so a loud
        //    user + loud remote at the same instant doesn't clip.
        const ctx = new AudioContext({ sampleRate: 48000 });
        audioCtxRef.current = ctx;

        // No mic source on a system-audio-only recording: micGain then has no
        // input and feeds silence into L, the mirror image of the mic-only
        // case's silent R. The backend's per-channel energy gate skips it.
        let micSource = micStream ? ctx.createMediaStreamSource(micStream) : null;
        const micGain = ctx.createGain();
        micGain.channelCount = 1;
        micGain.channelCountMode = 'explicit';
        micGain.gain.value = 0.7;
        micSource?.connect(micGain);

        // The system gain always exists, so loopback that arrives after the
        // start can join the running graph. Without an input it is silent.
        // channelCount=1 with channelInterpretation='speakers' triggers
        // Web Audio's automatic stereo→mono downmix (L/2 + R/2) for any
        // multi-channel system loopback (ScreenCaptureKit can return
        // stereo on some macOS versions; CoreAudio Process Tap is mono).
        const sysGain = ctx.createGain();
        sysGain.channelCount = 1;
        sysGain.channelCountMode = 'explicit';
        sysGain.channelInterpretation = 'speakers';
        sysGain.gain.value = 0.7;
        const sysSources = new Map<MediaStream, MediaStreamAudioSourceNode>();
        if (sysStream) sysSources.set(sysStream, ctx.createMediaStreamSource(sysStream));
        sysSources.forEach((source) => source.connect(sysGain));

        const merger = ctx.createChannelMerger(2);
        micGain.connect(merger, 0, 0);  // mic → L
        sysGain.connect(merger, 0, 1);  // sys → R (silent when mic-only)

        const dest = ctx.createMediaStreamDestination();
        merger.connect(dest);

        mixedStreamRef.current = dest.stream;

        // 4a. Live transcription tap — Parakeet only. Keeps mic and system
        //     on SEPARATE channels (mic=L, system=R) all the way to the
        //     sidecar — unlike the mono recording mix above, this tap is
        //     never summed. Each side is decimated 48 kHz → 16 kHz (exact
        //     3:1 — speech energy lives well below the 8 kHz Nyquist limit
        //     at 16 kHz, so plain decimation is adequate without an
        //     anti-alias filter), interleaved L/R, and pushed as 4096-frame
        //     (8192-sample) chunks (≈256 ms) to main's transcribe-stream
        //     sidecar via IPC. Main pipes those bytes into the Python
        //     subprocess's stdin, which de-interleaves and runs two
        //     independent Silero VAD + Parakeet pipelines — one per
        //     channel — so each LIVE_SEG's speaker label is a structural
        //     fact (which channel it came from), not a guess.
        //
        //     Whisper recordings skip this section entirely — main.js
        //     doesn't spawn the sidecar so any chunks we'd push would be
        //     silently dropped. The decision is read off liveTapEnabledRef
        //     so a mid-session engine flip is honoured without rebuilding
        //     the AudioContext graph.
        //
        //     ScriptProcessorNode is deprecated but works without a
        //     separate worklet file. The output is silenced (gain 0) and
        //     connected to ctx.destination only because the node needs a
        //     downstream consumer to fire — no audio plays.
        if (liveTapEnabledRef.current) {
          const tapMerger = ctx.createChannelMerger(2);
          micGain.connect(tapMerger, 0, 0);  // mic → L
          sysGain.connect(tapMerger, 0, 1);  // sys → R (silent when mic-only)

          const TAP_BUFFER = 4096;       // 48 kHz frames per callback (~85 ms)
          const DECIMATION = 3;           // 48 kHz / 16 kHz
          const SEND_FRAMES = 4096;       // 16 kHz stereo frames per IPC push (~256 ms)
          const tapNode = ctx.createScriptProcessor(TAP_BUFFER, 2, 2);
          const micTapBuffer: number[] = [];
          const sysTapBuffer: number[] = [];
          tapNode.onaudioprocess = (ev) => {
            // Re-check each callback so a flip to whisper mid-recording
            // stops pushing (chunks would otherwise stack up in main).
            if (!liveTapEnabledRef.current) return;
            // MediaRecorder.pause() halts the WebM file growth but the
            // underlying MediaStream keeps flowing — without this guard
            // we'd keep feeding the live consumer audio during a pause
            // and the transcript would keep growing after the user
            // explicitly told us to stop. Drop the chunk buffers too so
            // the half-collected samples don't leak across the pause.
            if (isPausedRef.current) {
              micTapBuffer.length = 0;
              sysTapBuffer.length = 0;
              return;
            }
            const micInput = ev.inputBuffer.getChannelData(0);
            const sysInput = ev.inputBuffer.getChannelData(1);
            for (let i = 0; i < micInput.length; i += DECIMATION) {
              micTapBuffer.push(micInput[i]);
              sysTapBuffer.push(sysInput[i]);
            }
            while (micTapBuffer.length >= SEND_FRAMES) {
              const micSlice = micTapBuffer.splice(0, SEND_FRAMES);
              const sysSlice = sysTapBuffer.splice(0, SEND_FRAMES);
              // Interleave L/R into a single stereo buffer — the sidecar's
              // stdin protocol is a raw, undelimited byte stream, so this
              // is the only framing-free way to keep both channels
              // distinguishable on the other end (Python de-interleaves
              // via a plain reshape(-1, 2)).
              const interleaved = new Float32Array(SEND_FRAMES * 2);
              for (let i = 0; i < SEND_FRAMES; i++) {
                interleaved[i * 2] = micSlice[i];
                interleaved[i * 2 + 1] = sysSlice[i];
              }
              // Send the underlying ArrayBuffer — Electron's structured-
              // clone path encodes typed arrays as Buffers on the main side.
              ipc().liveTranscript.pushChunk(interleaved.buffer);
            }
          };
          const tapSilencer = ctx.createGain();
          tapSilencer.gain.value = 0;
          tapMerger.connect(tapNode);
          tapNode.connect(tapSilencer);
          tapSilencer.connect(ctx.destination);
        }

        // 4. Record the mix. The WebM blob is streamed to disk a timeslice at
        //    a time (see ondataavailable → appendSystemAudioChunk) rather than
        //    buffered in memory until stop, so a crash leaves a processable
        //    file. Open the on-disk file first; if that fails there's nowhere
        //    to write, so abort (caught below → mic-only would also have no
        //    file, so this is a hard failure).
        if (cancelled()) { stopAcquired(); return; }
        const name = sessionNameRef.current ?? 'Note';
        const opening = (async () => {
          const result = await bridge.recording.openSystemAudioFile(name, captureId);
          if (cancelled() && result.success) {
            try { await bridge.recording.closeSystemAudioFile(captureId); } catch { /* best-effort */ }
          }
          return result;
        })();
        openInFlightRef.current = opening;
        let opened;
        try {
          opened = await opening;
        } finally {
          if (openInFlightRef.current === opening) openInFlightRef.current = null;
        }
        if (cancelled()) {
          // Cancelled after the file opened — close it so the main-side write
          // stream isn't leaked (it'd otherwise linger until the next open).
          stopAcquired();
          return;
        }
        if (!opened.success) {
          throw new Error(opened.error || 'Could not open recording file');
        }
        // The only source (Linux pw-record, system-audio-only) died while we
        // were still starting: nothing left to record, so this is the no-mic,
        // no-system-audio case after all. The catch below closes the file.
        if (onlySourceEndedEarly && noInputDeviceErr) throw noInputDeviceErr;

        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : 'audio/webm';
        const recorder = new MediaRecorder(dest.stream, {
          mimeType,
          audioBitsPerSecond: 128_000,
        });
        appendChainRef.current = Promise.resolve();
        appendFailedRef.current = false;
        recorder.ondataavailable = (e) => {
          if (!e.data || e.data.size === 0) return;
          const blob = e.data;
          // Chain appends so they serialise in arrival order — the handler
          // fires in order, and chaining synchronously here preserves that
          // even though each blob.arrayBuffer() resolves asynchronously.
          appendChainRef.current = appendChainRef.current
            .then(async () => {
              const buf = new Uint8Array(await blob.arrayBuffer());
              const res = await bridge.recording.appendSystemAudioChunk(buf, captureId);
              // A resolved {success:false} (disk error, stream gone) isn't a
              // throw — check it explicitly so a write failure isn't silently
              // dropped. Surface it once; the file is now truncated.
              if (!res.success && !appendFailedRef.current) {
                appendFailedRef.current = true;
                // eslint-disable-next-line no-console
                console.error('[systemAudioCapture] chunk append failed:', res.error);
                // 'ongoing': the recording is still running and only the write
                // failed. Without the phase this reached the user as "the
                // recording didn't start" — false twice over.
                bridge.recording.reportCaptureError(
                  `Recording may be incomplete: ${res.error || 'failed to write audio'}`,
                  undefined,
                  'ongoing',
                );
              }
            })
            .catch((err) => {
              // eslint-disable-next-line no-console
              console.error('[systemAudioCapture] chunk append failed', err);
            });
        };
        // 1s timeslice so a crash mid-recording loses at most ~1s of audio.
        recorder.start(1_000);
        recorderRef.current = recorder;
        if (desiredCaptureRef.current.recordingId === captureId && desiredCaptureRef.current.status === 'paused') {
          recorder.pause();
        }

        // 5. Silence-auto-stop detector. Taps each pre-merge source with its
        //    own AnalyserNode so we can distinguish "mic active" from
        //    "system audio playing" — auto-stop only fires when BOTH have
        //    been below SILENCE_RMS_THRESHOLD for the configured duration.
        //    Mic-only would auto-stop real meetings where the user is
        //    listening but not talking; system-only would auto-stop when
        //    the user is talking on a phone (headphones, no playback).
        const micAnalyser = ctx.createAnalyser();
        micAnalyser.fftSize = 512;
        micAnalyser.smoothingTimeConstant = 0;
        // Unconnected on a system-audio-only recording, so micRms reads 0 and
        // auto-stop falls back to system-audio silence alone.
        micSource?.connect(micAnalyser);
        // Unconnected while there is no system audio, so sysRms reads 0 and
        // auto-stop falls back to mic-only silence.
        const sysAnalyser = ctx.createAnalyser();
        sysAnalyser.fftSize = 512;
        sysAnalyser.smoothingTimeConstant = 0;
        sysSources.forEach((source) => source.connect(sysAnalyser));

        const computeRms = (analyser: AnalyserNode, buf: Uint8Array<ArrayBuffer>): number => {
          analyser.getByteTimeDomainData(buf);
          let sumSq = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = (buf[i] - 128) / 128;
            sumSq += v * v;
          }
          return Math.sqrt(sumSq / buf.length);
        };

        const micBuf = new Uint8Array(new ArrayBuffer(micAnalyser.fftSize));
        const sysBuf = new Uint8Array(new ArrayBuffer(sysAnalyser.fftSize));
        let lastActiveAtMs = Date.now();
        // Latch the in-flight stop attempt instead of tearing the
        // interval down: a stop failure (Python crash, queue lock, race
        // with manual stop) used to permanently disarm auto-stop for the
        // rest of the recording. Now the detector keeps running; the
        // latch just prevents re-firing while one attempt is still in
        // flight, and clears on failure so a subsequent sustained silent
        // stretch can retry.
        let stopAttemptInFlight = false;
        // Observation-only state for the [auto-stop] debug logs below. These
        // do NOT affect the stop decision - they only track transitions so we
        // log state changes (not every 1 Hz tick, which would flood the
        // 1000-line buffer). `idleReason` is the last guard reason we logged,
        // `wasSilent` the last silence/activity verdict, `lastHeartbeatAtMs`
        // paces the "still silent" heartbeat.
        let idleReason = '';
        let wasSilent = false;
        let lastHeartbeatAtMs = Date.now();

        // The `[auto-stop]` lines below feed the Settings > Developer debug
        // console (the renderer ring buffer in @/lib/debugLogs) so #271-class
        // "silence auto-stop never fired" reports are remotely diagnosable:
        // the user copies the Developer log and it shows the detector's
        // decisions, which are otherwise invisible (DevTools-only console).
        const logAutoStop = (msg: string) => {
          // Observation-only: logging must never throw into the detector tick,
          // so a misbehaving debug-log subscriber can't abort the stop
          // decision. The empty catch is intentional.
          try {
            appendDebugLog(`[auto-stop] ${msg}`);
          } catch {
            /* logging must not affect the detector */
          }
        };
        {
          const armedCfg = silenceConfigRef.current;
          logAutoStop(
            `armed: enabled=${armedCfg.enabled} minutes=${armedCfg.minutes} systemAudio=${sysSources.size ? 'true' : lateLoopback ? 'pending' : 'false'}`,
          );
        }

        silenceIntervalRef.current = setInterval(() => {
          const cfg = silenceConfigRef.current;
          // Treat manual-pause as activity — user paused on purpose; don't
          // auto-stop their recording out from under them. Resetting the
          // timestamp also avoids racing the resume: any silence after a
          // long pause has to re-accumulate from scratch.
          if (!cfg.enabled || isPausedRef.current || !activeRef.current) {
            lastActiveAtMs = Date.now();
            // Log the idle transition once (not every tick) so the Developer
            // log shows WHY the timer keeps resetting.
            const reason = !cfg.enabled
              ? 'disabled'
              : isPausedRef.current
                ? 'paused'
                : 'inactive';
            if (reason !== idleReason) {
              idleReason = reason;
              logAutoStop(`idle (${reason}) - timer reset`);
            }
            // Reset silence-tracking so a resume re-accumulates from scratch
            // (mirrors the lastActiveAtMs reset above).
            wasSilent = false;
            return;
          }
          if (idleReason) {
            logAutoStop('re-armed');
            idleReason = '';
          }
          if (stopAttemptInFlight) return;
          const micRms = computeRms(micAnalyser, micBuf);
          const sysRms = computeRms(sysAnalyser, sysBuf);
          const silent = !(micRms > SILENCE_RMS_THRESHOLD || sysRms > SILENCE_RMS_THRESHOLD);
          if (!silent) {
            if (wasSilent) {
              wasSilent = false;
              logAutoStop(
                `activity (mic=${micRms.toFixed(4)} sys=${sysRms.toFixed(4)}) - timer reset`,
              );
            }
            lastActiveAtMs = Date.now();
            return;
          }
          if (!wasSilent) {
            wasSilent = true;
            lastHeartbeatAtMs = Date.now();
            logAutoStop(
              `silence started (mic=${micRms.toFixed(4)} sys=${sysRms.toFixed(4)})`,
            );
          }
          const silenceMs = Date.now() - lastActiveAtMs;
          const limitMs = cfg.minutes * 60 * 1000;
          // Heartbeat while silence accumulates toward the limit - shows the
          // detector is running and the window is growing (the missing signal
          // in #271, where silence never seemed to add up).
          if (Date.now() - lastHeartbeatAtMs >= 30_000) {
            lastHeartbeatAtMs = Date.now();
            const elapsedSec = Math.round((Date.now() - lastActiveAtMs) / 1000);
            const limitSec = Math.round(limitMs / 1000);
            logAutoStop(
              `still silent ${elapsedSec}s / ${limitSec}s (mic=${micRms.toFixed(4)} sys=${sysRms.toFixed(4)})`,
            );
          }
          if (silenceMs < limitMs) return;

          logAutoStop(`threshold reached (${Math.round(silenceMs / 1000)}s silent) - stopping`);
          stopAttemptInFlight = true;
          const minutes = cfg.minutes;
          void (async () => {
            try {
              // Check the IPC result envelope before claiming success —
              // if the stop failed (no active recording, Python error,
              // queue lock, etc.) we don't want to fire a "Recording
              // stopped" notification while the recording is actually
              // still running.
              const stopResult = await bridge.recording.stop();
              if (!stopResult.success) {
                // eslint-disable-next-line no-console
                console.error('[silenceAutoStop] stop failed:', stopResult.error);
                logAutoStop('stop failed: ' + stopResult.error);
                // Reset the silence window so the user gets a fresh
                // duration of silence before we retry the stop — avoids
                // hammering a failing IPC every second.
                lastActiveAtMs = Date.now();
                // Keep the logging-transition state in sync with the reset
                // window so the next silent stretch logs a clean "silence
                // started" + fresh heartbeat rather than a stale one.
                wasSilent = false;
                lastHeartbeatAtMs = Date.now();
                stopAttemptInFlight = false;
                return;
              }
              // Success — the recording is gone, so the detector has no
              // recording to watch anymore. Tear it down here (instead
              // of pre-emptively before the stop call) so a failed stop
              // doesn't permanently disarm auto-stop for the session.
              teardownSilenceDetector();
              logAutoStop('recording stopped after ' + minutes + 'min of silence');
              const notifResult = await bridge.settings.showSilenceAutoStopNotification({
                minutes,
                // Pre-processing name — calendar event title for
                // auto-detect recordings, "Note" for the default
                // placeholder, user-typed otherwise. Matches what's
                // visible in the sidebar at the moment of stop.
                sessionName: sessionNameRef.current ?? null,
              });
              if (!notifResult.success) {
                // Notification failure isn't fatal — the recording has
                // already been finalised — but worth logging for support.
                // eslint-disable-next-line no-console
                console.warn('[silenceAutoStop] notification failed:', notifResult.error);
              }
            } catch (e) {
              // eslint-disable-next-line no-console
              console.error('[silenceAutoStop] failed to stop:', e);
              logAutoStop('stop error: ' + String(e));
              lastActiveAtMs = Date.now();
              // Keep the logging-transition state in sync with the reset
              // window (see the !success branch above).
              wasSilent = false;
              lastHeartbeatAtMs = Date.now();
              stopAttemptInFlight = false;
            }
          })();
        }, SILENCE_SAMPLE_INTERVAL_MS);

        // 6. Confirm to main that the renderer-driven recording is live.
        //    Idempotent — main.js already flipped systemAudioRecordingActive
        //    when start-recording-ui ran, but this re-affirms it.
        bridge.recording.reportSystemAudioState(true, captureId);
        // Only now, with the recorder running: the user's own voice is not in
        // this recording, and they should hear that from us, not from the note.
        if (noInputDeviceErr) {
          void bridge.settings.showSystemAudioOnlyNotification();
        }

        if (micOnlyReason) warnMicOnly(micOnlyReason);

        let loopbackLost: { error: unknown; atMs: number } | null = micOnlyReason ? { error: micOnlyReason, atMs: 0 } : null;
        let micLostAtMs = 0;
        const isRunning = () => !cancelled() && !startFailed && activeRef.current;
        // System audio is lost. True if there is a microphone, or one comes in
        // time: it may just be changing to another one. Else the recording is
        // stopped. Whichever of the two was lost last asks.
        let waitingFor: typeof loopbackLost = null;
        const sourceReturns = async () => {
          const lost = loopbackLost;
          // One wait is enough: it sees by itself that a microphone came and went.
          if (!lost || waitingFor === lost) return false;
          waitingFor = lost;
          while (!micSource) {
            const waitMs = Math.max(lost.atMs, micLostAtMs) + MIC_REOPEN_GRACE_MS - performance.now();
            if (waitMs <= 0) {
              const stopped = await stopWithoutSource(describeError(lost.error));
              if (!stopped && waitingFor === lost) waitingFor = null;
              return false;
            }
            await new Promise((resolve) => { setTimeout(resolve, waitMs); });
            // System audio can have been back too. Its next loss is another ask.
            if (!isRunning() || loopbackLost !== lost) return false;
          }
          waitingFor = null;
          return true;
        };

        // A microphone that is unplugged or switched off ends its track and
        // would leave the user's side silent to the end of the recording. Go
        // on with the next one, and say so. Without one at the start, take the
        // first that appears.
        const microphone = keepMicrophoneAlive({
          stream: micStream,
          open: (callDeviceId) => openMicrophone(pinnedDeviceId ?? callDeviceId, {
            replacing: true,
            isWanted: () => !cancelled() && activeRef.current,
          }),
          isActive: () => !cancelled() && activeRef.current,
          attach: (stream) => {
            const isLost = !stream && Boolean(micSource);
            if (isLost) micLostAtMs = performance.now();
            micSource?.disconnect();
            micSource = stream ? ctx.createMediaStreamSource(stream) : null;
            micSource?.connect(micGain);
            micSource?.connect(micAnalyser);
            micStreamRef.current = stream;
            if (followsCall && stream) followedMicrophone.set(deviceIdOf(stream));
            if (isLost) void sourceReturns();
          },
          onChange: (change) => {
            if (change.kind === 'preferred') {
              appendDebugLog('[microphone] changed to the one the call uses');
              return;
            }
            if (change.kind === 'preferredFailed') {
              appendDebugLog(`[microphone] could not change to the one the call uses (${describeError(change.error)})`);
              return;
            }
            const switched = change.kind === 'switched';
            appendDebugLog(
              switched
                ? '[microphone] disconnected; recording continues with another one'
                : `[microphone] disconnected and none available (${describeError(change.error)})`,
            );
            void bridge.settings.showMicrophoneChangedNotification({
              label: switched ? change.label : null,
              systemAudio: Boolean(
                sysStreamsRef.current.some((s) => s.getAudioTracks().some((t) => t.readyState !== 'ended')),
              ),
            });
          },
          ...(followsCall && { preferredDevice: callMicrophone }),
        });
        if (followsCall) {
          if (micStream) followedMicrophone.set(deviceIdOf(micStream));
          onCallMicrophoneRef.current = (label) => {
            callLabel = label;
            microphone.checkPreferred();
          };
        }
        stopMicWatchRef.current = () => {
          microphone.stop();
          onCallMicrophoneRef.current = null;
          followedMicrophone.set(null);
        };

        // 7. System audio that was not ready at the start joins the running
        //    recording here: same clock, silence on R until now. One whose
        //    capture ends is asked for again (Linux reports that by itself).
        const attachLoopback = (stream: MediaStream) => {
          loopbackLost = null;
          const source = ctx.createMediaStreamSource(stream);
          source.connect(sysGain);
          source.connect(sysAnalyser);
          sysSources.set(stream, source);
          sysStreamsRef.current = [...sysSources.keys()];
          bridge.recording.reportLoopbackStatus('system audio joined the running recording');
        };
        const detachLoopback = (stream: MediaStream) => {
          sysSources.get(stream)?.disconnect();
          sysSources.delete(stream);
          sysStreamsRef.current = [...sysSources.keys()];
        };
        const onLoopbackLost = async (error: unknown) => {
          loopbackLost = { error, atMs: performance.now() };
          void bridge.recording.disableLoopbackAudio().catch(() => { /* */ });
          if (await sourceReturns()) warnMicOnly(error);
        };
        const keepLoopback = (stream: MediaStream) => keepLoopbackAlive({
          stream,
          acquire: () => requestLoopback({ permissionGranted: true }),
          isActive: isRunning,
          attach: attachLoopback,
          detach: detachLoopback,
          followsOutput: !isWindows,
          onAcquire: (reason) => bridge.recording.reportLoopbackStatus(
            reason === 'ended'
              ? 'system audio ended during the recording'
              : 'the default output changed during the recording',
          ),
          onLost: (error) => { void onLoopbackLost(error); },
        });
        if (sysStream && !isLinux) keepLoopback(sysStream);
        onLinuxLoopbackEnded = (error) => {
          if (!isRunning()) return;
          if (sysStream) detachLoopback(sysStream);
          void onLoopbackLost(error);
        };
        if (lateLoopback) {
          bridge.recording.reportLoopbackStatus('recording started before system audio was ready');
          void lateLoopback.then((result) => {
            if (cancelled() || startFailed) return;
            if (result.kind === 'failed') {
              void onLoopbackLost(result.error);
            } else if (result.kind === 'stream') {
              attachLoopback(result.stream);
              keepLoopback(result.stream);
            }
          });
        }

        // 8. Tell main whether system audio carries any sound, so that it can
        //    notice a call nothing is heard of (silent-call.js). macOS only:
        //    main does not know of calls on Windows, and hears for itself on
        //    Linux. The window is longer than the interval, so nothing is missed.
        if (isMac) {
          const heardAnalyser = ctx.createAnalyser();
          heardAnalyser.fftSize = 32_768;
          sysGain.connect(heardAnalyser);
          const heardBuf = new Float32Array(new ArrayBuffer(heardAnalyser.fftSize * 4));
          heardIntervalRef.current = setInterval(() => {
            if (!activeRef.current || sysSources.size === 0) return;
            heardAnalyser.getFloatTimeDomainData(heardBuf);
            bridge.recording.reportSystemAudioHeard(
              captureId, HEARD_INTERVAL_MS, heardBuf.some((v) => Math.abs(v) > HEARD_LEVEL),
            );
          }, HEARD_INTERVAL_MS);
        }
      } catch (err) {
        // A stop or unmount can invalidate this attempt while a media promise
        // is still pending. At that point the refs and IPC globals may already
        // belong to a successor, so the stale attempt may only stop the streams
        // it acquired itself. In particular, teardownStreams() is NOT safe here:
        // it follows shared refs and would tear down the successor too.
        if (cancelled()) {
          stopAcquired();
          return;
        }
        // eslint-disable-next-line no-console
        console.error('[systemAudioCapture] start failed', err);
        startFailed = true;
        teardownStreams();
        activeRef.current = false;
        activeRecordingIdRef.current = null;
        // Close any file opened before the failure so we don't leak the
        // main-side write stream (no-op if open never ran).
        try {
          await bridge.recording.closeSystemAudioFile(captureId);
        } catch {
          /* */
        }
        if (cancelled()) {
          stopAcquired();
          return;
        }
        // Finish the current attempt's global cleanup before reporting it
        // inactive. That final state report is what lets main accept a new
        // recording, so nothing after it may still target global capture state.
        try {
          await bridge.recording.disableLoopbackAudio();
        } catch {
          /* */
        }
        if (cancelled()) {
          stopAcquired();
          return;
        }
        bridge.liveTranscript.stop();
        // Surface the failure to the user (native notification) — otherwise a
        // denied mic permission looks like a silent no-op. Pass the DOMException
        // NAME as well as the message: main maps the name to prose, and a name
        // is a stable identifier where the message text is not.
        bridge.recording.reportCaptureError(
          err instanceof Error ? err.message : 'Recording could not start',
          err instanceof Error ? err.name : undefined,
          'start',
        );
        // Tell main to drop the stuck "recording" pill — its optimistic
        // systemAudioRecordingActive flag was set on start-recording-ui. Keep
        // this LAST: after it, a successor may start immediately.
        bridge.recording.reportSystemAudioState(false, captureId);
      }
    };

    const beginCapture = (captureId: string) => { void startCapture(captureId); };

    const stopCapture = async () => {
      // Invalidate any in-flight startCapture awaiting media APIs — its
      // next cancelled() check will see the token has moved and it'll
      // tear down the streams it acquired without installing them.
      startTokenRef.current++;
      if (!activeRef.current) return;
      const captureId = activeRecordingIdRef.current;
      const recorder = recorderRef.current;
      if (!recorder || recorder.state === 'inactive') {
        try { await bridge.recording.disableLoopbackAudio(); } catch { /* */ }
        // A pending openSystemAudioFile may resolve after the stop. Let that
        // cancelled start close its own file before B can open a successor.
        if (openInFlightRef.current) {
          try { await openInFlightRef.current; } catch { /* startCapture handles the error */ }
        }
        teardownStreams();
        bridge.recording.reportSystemAudioState(false, captureId ?? undefined);
        return;
      }
      // Match useRecording.startRecording's 'Note' placeholder so the
      // Python post-processor's AI-rename regex
      //   ^(Meeting|Note)(-[A-Z0-9]{6})?$
      // catches both code paths the same way. Previously this fell back
      // to 'Meeting', so a system-audio recording whose sessionName
      // never landed would persist as "Meeting" while a mic-only
      // recording from the same UI flow persisted as "Note" — visible
      // inconsistency in the user's notes list.
      const name = sessionNameRef.current ?? 'Note';
      // Take the notes now, not after the handoff below: a new recording
      // started meanwhile clears the draft under the shared default name and
      // opens an empty one, which would otherwise be flushed over these.
      const notesAtStop = draftNotesFor(name, captureId ?? null);
      await new Promise<void>((resolve) => {
        recorder.onstop = async () => {
          try {
            // Flush any in-flight appends, then close the on-disk file and
            // hand the finished WebM to the processing queue.
            await appendChainRef.current;
            const closed = await bridge.recording.closeSystemAudioFile(captureId ?? undefined);
            if (!closed.success) {
              // eslint-disable-next-line no-console
              console.error('[systemAudioCapture] close failed', closed.error);
            } else if (closed.filePath) {
              // Flush last-second notes before handoff — main reads the sidecar.
              await flushNotesThenProcess({
                name,
                filePath: closed.filePath,
                getDraftNotes: () => notesAtStop,
                // unwrap turns a { success:false } Result into a throw so onFlushError sees it.
                saveNotes: async (n, notes) => unwrap(await bridge.meetings.saveNotes(n, notes)),
                processRecording: (fp, n) => bridge.recording.processSystemAudio(fp, n),
                // eslint-disable-next-line no-console
                onFlushError: (err) => console.error('[systemAudioCapture] notes flush failed', err),
              });
            }
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error('[systemAudioCapture] handoff failed', err);
          } finally {
            teardownStreams();
            try { await bridge.recording.disableLoopbackAudio(); } catch { /* */ }
            bridge.recording.reportSystemAudioState(false, captureId ?? undefined);
            resolve();
          }
        };
        recorder.stop();
      });
    };

    const stopThenMaybeRestart = () => {
      if (stopInFlightRef.current) return;
      const stoppedId = activeRecordingIdRef.current;
      const pending = stopCapture();
      stopInFlightRef.current = pending;
      void pending.finally(() => {
        activeRef.current = false;
        activeRecordingIdRef.current = null;
        stopInFlightRef.current = null;
        const desired = desiredCaptureRef.current;
        if (mountedRef.current && (desired.status === 'recording' || desired.status === 'paused') && desired.recordingId && desired.recordingId !== stoppedId) {
          beginCapture(desired.recordingId);
        }
      });
    };

    // Main sends this for every Stop, including hidden-window and direct IPC
    // callers that do not optimistically change the React Query cache.
    const offStopRequest = bridge.on.recordingStopRequested(({ recordingId: stoppedId }) => {
      qc.setQueryData<QueueStatus>(['recording', 'queue'], (current) =>
        current?.recordingId === stoppedId
          ? { ...current, hasRecording: false, recordingId: null, isPaused: false }
          : current
      );
      if (activeRecordingIdRef.current === stoppedId) stopThenMaybeRestart();
    });

    // Capture is driven purely by the recording status now — it is the only
    // recording path, so it always runs while recording (mic-only when loopback
    // is off/unsupported). The system-audio toggle no longer starts or stops
    // capture; it only affects whether loopback is mixed in on the NEXT start
    // (read once, inside startCapture).
    if (activeRef.current && recordingId && activeRecordingIdRef.current !== recordingId) {
      stopThenMaybeRestart();
    } else if ((status === 'recording' || status === 'paused') && recordingId && !activeRef.current && !stopInFlightRef.current) {
      beginCapture(recordingId);
    } else if (
      status === 'paused' &&
      recorderRef.current?.state === 'recording'
    ) {
      recorderRef.current.pause();
    } else if (
      status === 'recording' &&
      recorderRef.current?.state === 'paused'
    ) {
      recorderRef.current.resume();
    } else if (
      (status === 'idle' || status === 'processing') &&
      activeRef.current
    ) {
      stopThenMaybeRestart();
    }
    // qc (useQueryClient()) is referentially stable for the app's lifetime
    // (the same QueryClient instance from the root Provider) — listing it
    // here doesn't cause extra effect re-runs, it just satisfies the rule.
    return offStopRequest;
  }, [status, recordingId, qc]);

  // Unmount-only safety net (empty deps = no cleanup on dep changes). Runs
  // when the App tree unmounts (e.g. window close, page reload, StrictMode
  // simulated unmount) and tears down anything the status state machine
  // didn't get to. Crucially this does NOT fire on status changes — the
  // status-driven effect above owns the normal stop flow so the blob isn't
  // lost mid-stop.
  React.useEffect(() => {
    const bridge = ipc();
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Invalidate a media request that resolves or rejects after unmount. The
      // cleanup below owns this hook instance's resources; its abandoned async
      // start must not later touch global IPC state owned by a remount.
      // eslint-disable-next-line react-hooks/exhaustive-deps -- cleanup must invalidate the latest token
      startTokenRef.current++;
      // Clear any live intervals first — the per-recording teardown helper
      // lives in the other useEffect's scope so it isn't reachable here,
      // and without an explicit clear the silence-auto-stop poll would
      // survive across unmount/remount cycles (visible in dev hot-reload,
      // and a slow leak in any setup that conditionally mounts the app
      // shell).
      if (silenceIntervalRef.current !== null) {
        clearInterval(silenceIntervalRef.current);
        silenceIntervalRef.current = null;
      }
      if (heardIntervalRef.current !== null) clearInterval(heardIntervalRef.current);
      heardIntervalRef.current = null;
      // Close the incremental-write file so the partial recording is flushed
      // and the main-side stream isn't leaked across unmount. Reading
      // appendChainRef.current must be DEFERRED until after recorder.stop()'s
      // final ondataavailable has enqueued its append — otherwise we'd chain
      // the close onto a stale snapshot taken before that last chunk and drop
      // it. So close from the recorder's onstop (fires after the final
      // ondataavailable); fall back to an immediate chain when there's no live
      // recorder. Best-effort either way — unmount cleanup can't await.
      const unmountRecordingId = activeRecordingIdRef.current ?? undefined;
      const closeFile = () => {
        void appendChainRef.current.finally(() =>
          bridge.recording.closeSystemAudioFile(unmountRecordingId),
        );
      };
      const recorder = recorderRef.current;
      // activeRef.current is still true only when THIS unmount owns the live
      // capture; if stopCapture already took over it has flipped it false (and
      // its own onstop will flush+close), so we must not clobber that handoff.
      const hadOpenFile = activeRef.current && !stopInFlightRef.current;
      if (hadOpenFile && recorder && recorder.state !== 'inactive') {
        recorder.onstop = closeFile;
        try { recorder.stop(); } catch { closeFile(); }
      } else if (hadOpenFile) {
        // Open file but no live recorder (failed mid-start) — close directly.
        closeFile();
      } else if (recorder && recorder.state !== 'inactive') {
        // stopCapture is handling the stop; just ensure the recorder stops
        // without overwriting its onstop flush+close handoff.
        try { recorder.stop(); } catch { /* already stopping */ }
      }
      stopMicWatchRef.current?.();
      stopMicWatchRef.current = null;
      micStreamRef.current?.getTracks().forEach((t) => t.stop());
      sysStreamsRef.current.forEach((s) => s.getTracks().forEach((t) => t.stop()));
      mixedStreamRef.current?.getTracks().forEach((t) => t.stop());
      stopLinuxLoopback();
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        audioCtxRef.current.close().catch(() => { /* already closed */ });
      }
      micStreamRef.current = null;
      sysStreamsRef.current = [];
      mixedStreamRef.current = null;
      audioCtxRef.current = null;
      recorderRef.current = null;
      if (hadOpenFile) {
        activeRef.current = false;
        void bridge.recording.disableLoopbackAudio();
        // End the live-transcribe sidecar main spawned for this recording
        // (#568). Nothing else will: a start still awaiting media sees
        // cancelled() and skips its failure path (which does send this), and
        // main does not stop the sidecar on an inactive state report, so it
        // would otherwise run on, blocking Parakeet re-warm and idle update
        // installs, until the next recording replaces it.
        bridge.liveTranscript.stop();
        bridge.recording.reportSystemAudioState(false, activeRecordingIdRef.current ?? undefined);
      }
    };
  }, []);
}
