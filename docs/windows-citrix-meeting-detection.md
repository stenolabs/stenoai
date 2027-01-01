# Windows meeting detection

On Windows 10/11 x64, Settings → Preferences uses the existing **Automatically
detect meetings** and **Automatically record meetings** controls. Recording stays
opt-in. No separate Citrix settings or credentials are needed.

The native helper observes local Windows Core Audio session metadata. Sustained
capture and render activity from a recognized Teams, Zoom, Webex, Slack, HDX or
Teams VDI process establishes a meeting candidate after four seconds. Generic
Citrix (`wfica32.exe`) activity always asks for confirmation, even with
automatic recording enabled. Browser audio (Chrome, Edge, Firefox, Brave,
Vivaldi, Opera) asks too, but only while a calendar event is running, as on
macOS; outside one it is ignored. Idle processes, playback alone and
Steno's own capture process cannot establish a meeting.

Once established, either capture or render keeps the meeting active, allowing
microphone mute. Both must be absent for an uninterrupted minute of healthy
observations before the existing recording lifecycle finalizes it. Helper
outages, endpoint loss and observation gaps suspend this timer. The helper is
restarted with bounded backoff and exits when its parent exits.
After a recording is stopped by hand, its call is over once both have been absent
for ten seconds, so that the next call in the same app is offered again. A shorter
gap, or audio the app plays in between, such as the ringtone of the next call,
counts as the same call.
Steno opens the microphone itself, not through the meeting app, so muting
yourself in the meeting does not mute Steno's recording of your microphone.
Muting it in Windows or on the device does.
If the audio process changes, one newer, independently established session from
the same native/VDI executable can continue the recording. This is a metadata
heuristic; older or multiple eligible processes do not qualify for handoff.

Citrix compatibility depends on conferencing audio being exposed locally through
Windows audio sessions. HDX and SlimCore process names are heuristics, not proof
of optimization status or application authenticity. Remote-only audio and
deployments with different media processes may be undetectable. A meeting joined
with capture absent may need manual recording. A process changing identity can
require a fresh confirmation. Bluetooth and physical device transitions remain
hardware-dependent; protocol tests cover monitoring loss and recovery.
Session metadata cannot distinguish a muted browser call from unrelated playback
in the same browser family, or separate activities within a generic Citrix
process. Such audio can delay automatic end detection; stop recording manually
when needed. Ambiguous signals never start an unattended recording.

Detection reads no audio buffers, window titles, command lines or meeting content.
It sends no detection metadata off device. Only fixed application labels and
local session identities cross the helper pipe. Existing recording consent and
notification behavior apply.

## Where the code lives

- `app/windows-meeting-apps.json`: the one list of executables and their kind.
  The detector, the browser check in `app/meeting-detect.js`, the trace tool and
  the helper all read it. The helper gets it as
  `mic-monitor/windows/allowed_apps.generated.h`; after changing the list, run
  `node scripts/generate-windows-meeting-apps.js` (a test fails while the header
  is stale). The Teams WebView rule in `mic_monitor.cpp` stays written by hand.
- `mic-monitor/windows/mic_monitor.cpp`: the native helper, which prints snapshots.
- `app/windows-meeting-monitor.js`: the helper's process protocol (spawn options,
  framing with a 128 KB limit per message, heartbeat, stop). `startMicMonitor` in
  `app/main.js` hands it the helper's output, as it hands pw-dump's to the Linux
  tracker, and keeps restarts and backoff for all platforms.
- `app/windows-meeting-detect.js`: turns snapshots into meeting start and stop events.
- `app/windows-meeting-session.js`: owns the detector, consent and the tie
  between a detected meeting and its recording.

## Build and test

Install Visual Studio 2022 C++ Build Tools with the Windows SDK and Desktop C++
workload. From the repository root in PowerShell:

```powershell
./scripts/build-mic-monitor-windows.ps1
./scripts/build-mic-monitor-windows.ps1 -TestTools
node --test app/windows-meeting-detect.test.js app/windows-meeting-monitor.test.js app/windows-meeting-recording.test.js dev/windows-meeting/windows-meeting-trace.test.js mic-monitor/windows/integration.test.js mic-monitor/windows/attribution.test.js mic-monitor/windows/diagnostics.test.js
node --expose-gc scripts/test-windows-meeting-engine-soak.js
```

The release build puts only `bin/mic-monitor.exe` into Electron's resources.
`-TestTools` builds a separate helper under `build/`, with silent WASAPI session
exercisers and metadata diagnostics. Production binaries reject those switches.
No extra native runtime or Node dependency is required. The build script accepts
an explicit ARM64 target, but shipping Windows packaging remains x64.

After the normal backend and renderer builds, run the model-free T2 spec:

```powershell
cd app
npx playwright test -c ../e2e/playwright.config.ts --project=t2 windows-meeting-detection
```

This tests existing preferences, confirmation, opt-in recording, mute tolerance
and end handling through the real backend, with isolated profiles. The existing
E2E injection seam is disabled in packaged applications. The spec enables
capture-only mode and short detector/grace timings only for unpackaged Windows
E2E runs; stopping never starts model processing. Unit tests use fake time to
verify the production four-second start and sixty-second end thresholds;
native tests use real Core Audio and synthetic silence, PowerShell playback and
an installed Edge or Chrome browser when available. Browser tests skip if neither
is installed; tests report missing audio endpoints explicitly.
The `-TestTools` build also runs a production-mode native contract test for the
allowlist and rediscovery rate limit without requiring an audio device.

## Developer metadata replay

Developer tools are outside the packaged app. They never connect to recording
callbacks. To capture a short local observation and replay it without a meeting:

```powershell
node dev/windows-meeting/windows-meeting-diagnostics.js capture --seconds 180 --out trace.json
node dev/windows-meeting/windows-meeting-diagnostics.js replay --input trace.json --out replay.json
node scripts/test-windows-meeting-soak.js 1200 soak.json
```

Exports use timestamped, bounded snapshots, fixed process labels, trace-local IDs,
classification decisions and rejected candidates. Unknown process names and raw
Windows PIDs are removed. Optimization indicators report process presence only.
Treat traces as local diagnostics; review them before sharing. Checked-in HDX and
SlimCore fixtures are entirely synthetic. Replay rejects incomplete traces and
regenerates decisions through the production detector with virtual time.

One end-user Citrix deployment has confirmed detection and automatic recording
from a packaged build. This does not verify real-world meeting end, mute behavior,
recording quality or compatibility across other deployments. Automated lifecycle
coverage is independent of that manual observation.
