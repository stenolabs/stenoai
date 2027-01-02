// Steno 0.9.1 starts the AppImage it has just installed on its way out, which is to
// exit again at once: it waits for that.
if (process.platform === 'linux' && process.env.APPIMAGE_EXIT_AFTER_INSTALL === 'true') process.exit(0);

const { app, BrowserWindow, ipcMain, dialog, shell, systemPreferences, globalShortcut, Tray, Menu, nativeImage, powerMonitor, net, session, clipboard, nativeTheme } = require('electron');

// safeStorage is accessed lazily via getSafeStorage(), NOT destructured from the
// require above. On macOS, merely retrieving the safeStorage binding at load
// time used to register an app-ready observer that eagerly initialized OSCrypt
// and touched the login Keychain — popping the "<app> Safe Storage" permission
// dialog on every launch even for users who had no stored secret at all
// (Electron 42.0.0 regression, made lazy again in 42.4.1). Keeping the binding
// out of the top-level destructure means loading main.js can never trigger that
// access; the first Keychain touch happens only when a credential helper below
// actually runs (saving a cloud key, org sign-in, calendar connect). require()
// is cached, so getSafeStorage() is cheap.
function getSafeStorage() {
  return require('electron').safeStorage;
}

// Prevent EPIPE crashes when stdout/stderr pipe is broken (e.g. launching terminal closed)
process.stdout?.on('error', () => {});
process.stderr?.on('error', () => {});

// --- Early crash logger ---------------------------------------------------
// Packaged Electron apps on Windows surface no stderr/console, so a main-process
// exception during startup just looks like "nothing happens" (silent exit 1).
// Persist any uncaught error to a file we can read afterwards. Registered before
// the first heavy require so it also catches module-load failures. We log then
// exit(1) to preserve the original crash behaviour.
function _logStartupCrash(kind, err) {
  try {
    const _fs = require('fs');
    const _os = require('os');
    const _path = require('path');
    const stamp = new Date().toISOString();
    const detail = (err && (err.stack || err.message)) || String(err);
    const line = `[${stamp}] ${kind}: ${detail}\n`;
    for (const dir of [_os.tmpdir(), process.env.APPDATA, _os.homedir()]) {
      if (!dir) continue;
      try { _fs.appendFileSync(_path.join(dir, 'steno-crash.log'), line); break; } catch (_) {}
    }
  } catch (_) {}
}
// Windows/Linux only: packaged Electron apps surface no stderr there, so this
// file-based crash log is the only way to see a main-process startup failure.
// macOS keeps its default behaviour (Electron's error dialog + console) — we
// don't want to change the signed/notarised mac build's error handling.
if (process.platform !== 'darwin') {
  process.on('uncaughtException', (err) => { _logStartupCrash('uncaughtException', err); process.exit(1); });
  // The app outlives an unhandled rejection (see the handler further down), so
  // a repeating one must not grow this file without bound.
  let _loggedRejections = 0;
  process.on('unhandledRejection', (reason) => {
    if (_loggedRejections++ < 20) _logStartupCrash('unhandledRejection', reason);
  });
}

const path = require('path');
// Backend CLI seam (spawn wrapper, process-tree kill, bundled-backend paths,
// runPythonScript), the debug-log sink, and the quit teardown registry are
// carved out of this file (RFC #327, Phase 0); wired once below via factories.
const { spawn, killProcessTree, createBackendCli, withoutBackendCredentials } = require('./backend-cli');
const { takeOwnedOllamaPid, writeOllamaPid } = require('./ollama-pid');
const { protectFromOllamaMemory } = require('./linux-ollama-scope');
const {
  isEncryptedKeyCleared,
  legacyKeyMigrationAction,
  loadEncryptedKeyForOrigin,
  markEncryptedKeyClearedAtomically,
  normalizeOpenAiAsrApiUrl,
  readOpenAiAsrConfigSnapshot,
  readOpenAiAsrEndpointSnapshot,
  saveEncryptedKeyAtomically,
} = require('./openai-asr-key-store');
// Keep an unreadable config distinct from a readable config without a legacy
// key. Migration may treat only the latter as complete.
const OPENAI_ASR_CONFIG_SNAPSHOT_UNREADABLE = Symbol('openai-asr-config-snapshot-unreadable');
const { registerOpenAiAsrIpc } = require('./openai-asr-ipc');
const { createDebugLog } = require('./debug-log');
const { createTeardownRegistry } = require('./teardown');
const { createChildTracker } = require('./child-tracker');
const { killProcessTreeNow } = require('./backend-cli');
const { quitConfirmation, coversWork } = require('./quit-confirmation');
const { viewMenuItem, reloadBlockedMessage } = require('./view-menu');
const { createWindowsMenuKey } = require('./windows-menu-key');
const { registerQuitDialog } = require('./quit-dialog-ipc');
const pendingRecordings = require('./pending-recordings');
const { syncInstantNoteNotes } = require('./instant-note-notes');
const { registerFoldersIpc } = require('./folders-ipc');
const { parseMeetingMarkdown } = require('./meeting-markdown');
const { compareVersions } = require('./version-compare');
const { registerSettingsIpc } = require('./settings-ipc');
const { registerMeetingTransferIpc, copyRegularFile } = require('./meeting-transfer-ipc');
const { STORE_DOCUMENT_LIMIT, sweepTransferScratch, sweepAbandonedImports } = require('./meeting-transfer-store');
const { registerPersonSampleIpc } = require('./person-sample-ipc');
const { registerSpeakerIpc } = require('./speaker-ipc');
const { registerObsidianSync } = require('./obsidian-sync');
const { registerObsidianIpc } = require('./obsidian-ipc');
const { registerStenoMcpIpc } = require('./steno-mcp-ipc');
const { registerMcpActionsIpc } = require('./mcp-actions-ipc');
const { registerRecipesIpc } = require('./recipes-ipc');
const chatAttachments = require('./chat-attachments');
const { registerChatAttachmentsIpc } = require('./chat-attachments-ipc');
const { createActionsService, removeNoteCards } = require('./mcp-actions');
const { getLaunchSpec: getStenoMcpLaunchSpec } = require('./steno-mcp-install');
const { ensureLauncher: ensureStenoMcpLauncherFile } = require('./steno-mcp-launcher');
const { isSafeToAutoInstall } = require('./update-idle-gate');
const { describeUpdateError, updateErrorPhase, isMissingUpdateFeedError } = require('./update-error-copy');
const { isOSUpdateEligible, updateNeedsPassword, isFlatpakManagedInstall, MIN_MACOS_FOR_AUTOUPDATE } = require('./update-os-gate');
const linuxAutostart = require('./linux-autostart');
const { isUpdatedByDnf, setUpLinuxUpdater } = require('./linux-updater');
const processingLog = require('./processing-log');
const { createSilentCallWatch, createBrowserCall } = require('./silent-call');
const { isBrowserApp, isMeetingApp, allowsDeviceLevelFallback, isMacos14Plus } = require('./meeting-detect');
const { WindowsMeetingSession } = require('./windows-meeting-session');
const { PW_DUMP_MONITOR_ARGS, createLinuxMicTracker } = require('./linux-mic-monitor');
const { recordingStartFromStem } = require('./meeting-start');
const {
  createCalendarEventsSource,
  isCalendarEventInProgress,
  msUntilEventStart,
  strictCalendarFailure,
} = require('./calendar-now');
const { createMicActivity, micSourceKey } = require('./mic-activity');

const { setUpSpellcheck } = require('./spellcheck');
const { readConfigFile, readConfigFileAtLaunch, readConfigFlag, flagFromConfig } = require('./config-flags');
const {
  loadAutoRecordMeetingsEnabled,
  buildAutoRecordStartedOptions,
  createAutoStarts,
} = require('./auto-record');
const { buildTrayRecordingTitle, buildTrayTooltip } = require('./tray-indicator');
const { normalizeAutoOpenSettings, decideMeetingOpen, planPremeetingTimers, isOverlapping, isMicGuardAvailable, isMonitorListening, openReservationEndMs, MAX_LEAD_MINUTES } = require('./meeting-open');
const { isLinuxLoopbackSupported, startLoopbackCapture, createSerialQueue } = require('./linux-loopback');
const { getCallMicrophone } = require('./linux-call-microphone');
const { sweepOrphanedLiveSnapshots } = require('./live-snapshot-sweep');
const { callbackErrorHtml, safeAuthorizeUrl } = require('./sso-callback');
const { withPdfRenderCsp } = require('./pdf-render-csp');
const { finalLiveSegments, formatLiveTranscript, hasLiveSpeech, buildLiveSnapshot } = require('./live-transcript-format');
const { shareTempDir, sweepShareTemp, SHARE_TEMP_MAX_AGE_MS } = require('./share-temp');
const { safeSessionStem, userNotesFilePath, setDraftAside, takeDraft } = require('./notes-file');
const { splitFrontmatter, joinFrontmatter } = require('./frontmatter');
const {
  setSummary,
  setKeyPoints,
  setActionItems,
  setDiscussionAreas,
  containsStructuralLine,
  normalizeMarkdownForParsing,
  userNotesLine,
  myNotesText,
  withAddedNotes,
} = require('./note-sections');
const { writeFileAtomicSync } = require('./atomic-write');
const { createChatSessionsStore } = require('./chat-sessions-store');
const { createNoteWriteDrain } = require('./note-write-drain');
const { createQuitHold } = require('./quit-hold');
const { createStorageGate, STORAGE_CHANGING_ERROR } = require('./storage-gate');
const { createCloudKeyStore, createEarlierKeyRecord, readCloudTarget } = require('./cloud-key-store');
const { createSecretStore } = require('./mcp-secret-store');
const { createNoteRemover } = require('./note-remover');
const { createDeleteCommit } = require('./note-delete-commit');
const { createToastScheduler, toastLayering } = require('./toast-scheduler');
const { createWindowBuilds } = require('./window-builds');
const { readSnapshot, captureSnapshot, markEdited, editedFieldNames } = require('./note-snapshot');
const { updateReportInSidecar } = require('./report-body');
const {
  buildNoteReadyNotificationOptions,
  buildTranscriptReadyBody,
  buildCaptureErrorBody,
  buildMicOnlyBody,
  buildMicrophoneChangedNotificationOptions,
} = require('./notification-copy');
const { makeLineReader, lastJsonResultLine } = require('./backend-stream');
const { createWhisperPullRegistry } = require('./whisper-pull-registry');
const { classifyReprocessError } = require('./reprocess-error');
// Pure deep-link (stenoai://) parsing/sanitizing lives in ./shortcut-url
// (unit-tested). The stateful side — window creation, IPC dispatch,
// notifications — stays here and calls parseShortcutUrl().
const {
  SHORTCUT_PROTOCOL,
  extractShortcutUrlFromArgv,
  sanitizeShortcutUrlForLogs,
  parseShortcutUrl,
} = require('./shortcut-url');
const { parseSetupCheckOutput } = require('./setup-check-parse');
const { parseSpeakerModelStatusOutput } = require('./speaker-model-status');
const { createSpeakerModelPreparer } = require('./speaker-model-prepare');
const { reprepareSpeakerModelsAfterUpgrade } = require('./speaker-model-upgrade');
const { isDiagnosticStdoutLine, sanitizeArgsForLog, withoutRecordingName } = require('./diagnostics-filter');
const { ImcpClient, IMCP_DOWNLOAD_URL, IMCP_HOMEBREW } = require('./imcp-client');
const { CallerId } = require('./caller-id');
// Pure analytics bucketing/classification/sanitization lives in
// ./analytics-helpers (unit-tested). trackEvent() itself and every IPC
// handler that calls it stay here, alongside the PostHog client.
const {
  textLengthBucket,
  durationBucket,
  RENDERER_TRACK_EVENTS,
  sanitizeTrackProperties,
  calendarMeetingProvider,
  classifyErrorReason,
  classifySummarizationStreamError,
  captureSanitizedException,
  sanitizeModelForAnalytics,
  summarizeCalendarSnapshot,
  withTimeout,
} = require('./analytics-helpers');

// `spawn` (windowsHide wrapper) and `killProcessTree` now live in ./backend-cli
// (imported above), with unit coverage in backend-cli.test.js.
const fs = require('fs');
const { createMainHttp, declineClientCertificate } = require('./main-http');
const http = require('http');
const os = require('os');
const { URL, URLSearchParams } = require('url');
const crypto = require('crypto');
const { EXPORT_CANCELED } = require('./ipc-sentinels');
const { mayExposeMainWindow } = require('./e2e-window-visibility');
const { PostHog } = require('posthog-node');
const { initMain } = require('electron-audio-loopback');
const { autoUpdater } = require('electron-updater');
// Electron's own updater underneath: Squirrel on macOS. Elsewhere electron-updater
// only announces the quit on it.
const nativeUpdater = require('electron').autoUpdater;

// E2E test-harness hooks. Set via env vars; production sees none of these.
//   STENOAI_USER_DATA_DIR — per-test temp userData dir (must be set before app.whenReady)
//   STENOAI_E2E=1         — skip tray, auto-updater, PostHog telemetry, and
//                           the post-upgrade speaker-model re-download unless
//                           STENOAI_E2E_SPEAKER_UPGRADE=1 opts a spec into it
//   STENOAI_E2E_MOCK_IPC=1 — install deterministic mock IPC handlers
//                           (unpackaged only)
//   STENOAI_E2E_HEADLESS=1 - keep the main window rendered but never visible/focused
//   STENOAI_E2E_MIC_EVENTS=1 - expose globalThis.__stenoE2EMicEvent(evt), which
//                           feeds one mic-monitor line to handleMicEvent, so a
//                           spec can play a detected meeting, and
//                           __stenoE2EWindowsDetectionEnabled() (unpackaged
//                           only; see ALLOW_E2E_PATH_SEAMS for why)
//   STENOAI_E2E_CALENDAR_EVENTS=<path> - read the calendar for meeting detection
//                           from a JSON file of normalised events (or null for
//                           no calendar) instead of Google/Outlook (unpackaged only)
//   STENOAI_E2E_TRAY=1     - give the menu bar recording indicator a stand-in
//                           tray and expose globalThis.__stenoE2ETray() to read
//                           its title, tooltip and whether the timer ticks
//                           (unpackaged only)
if (process.env.STENOAI_USER_DATA_DIR) {
  app.setPath('userData', process.env.STENOAI_USER_DATA_DIR);
}
const IS_E2E = process.env.STENOAI_E2E === '1';
// The subset of the harness that redirects WHERE BYTES GO: the STENOAI_E2E_*_PATH
// seams in export-transcript / export-note-pdf / save-diagnostics, and the
// path-returning seam in share-note-file. Those need a second condition beyond
// IS_E2E, because IS_E2E is nothing but an environment variable: a signed build
// started with STENOAI_E2E=1 plus one of those paths would silently write a
// user's export to an attacker-chosen location instead of the file they picked
// in the save dialog, and never show the dialog at all.
//
// `!app.isPackaged` is the right second condition rather than a stricter one:
// every e2e lane launches the DEV binary from source (`electron.launch({ args:
// ['.'] })` in e2e/fixtures/electron.ts, and the release gate's T1 smoke runs
// the same way), so no legitimate test run is packaged. A packaged build now
// ignores these seams entirely, whatever it is started with.
//
// Deliberately NOT folded into IS_E2E itself: its other ~30 uses gate the tray,
// the dock, the scheduler and telemetry, and re-gating those on packaging would
// be a far wider behavioural change than closing this hole.
const ALLOW_E2E_PATH_SEAMS = IS_E2E && !app.isPackaged;
const WINDOWS_MEETING_E2E_FAST = ALLOW_E2E_PATH_SEAMS && process.platform === 'win32' &&
  process.env.STENOAI_E2E_WINDOWS_MEETING_FAST === '1';
// Makes the real note write handlers as slow as a storage folder that takes its
// time (note-save-on-quit.t2); no delay outside the suite.
async function e2eNoteSaveDelay() {
  const ms = ALLOW_E2E_PATH_SEAMS ? Number(process.env.STENOAI_E2E_NOTE_SAVE_DELAY_MS) || 0 : 0;
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}
const IS_E2E_MOCK_IPC = !app.isPackaged && process.env.STENOAI_E2E_MOCK_IPC === '1';
const IS_E2E_HEADLESS = IS_E2E && process.env.STENOAI_E2E_HEADLESS === '1';

// Carry chat history over from v0.8.0, the one release named "StenoAI".
if (app.isPackaged && !process.env.STENOAI_USER_DATA_DIR) {
  require('./legacy-user-data').migrateLegacyUserData({
    fs, path, appDataDir: app.getPath('appData'), userDataDir: app.getPath('userData'),
  });
}

// Global (system-wide) accelerator to toggle recording. The default is
// Control+Alt+R (⌃⌥R on macOS, Ctrl+Alt+R on Windows/Linux) and the user can
// pick their own in Settings (config.json record_hotkey_accelerator, null =
// default); see record-hotkey.js. The env override lets the e2e T2 spec
// register a low-collision accelerator that can't clash with whatever the
// real host already occupies (see e2e/specs/record-hotkey.t2.spec.ts).
const recordHotkey = require('./record-hotkey');
function recordHotkeyAccelFromDisk() {
  const custom = recordHotkey.customAcceleratorFromConfig(readConfigFile(configJsonPath()));
  return recordHotkey.effectiveAccelerator(custom, process.env.STENOAI_E2E_RECORD_ACCEL);
}
// The accelerator this process registered (null when none), so a change in
// Settings unregisters exactly the old one and nothing else.
let registeredRecordAccel = null;

// Shared toggle-recording handler for the global shortcut — reused by the
// startup registration and the live-apply set-record-hotkey IPC handler so
// both bind the exact same behaviour.
function handleRecordHotkey() {
  // An Alt+<key> shortcut never reaches the window, so releasing Alt after it
  // must not count as Alt pressed on its own (windows-menu-key.js).
  windowsMenuKey.cancel();
  console.log('Global hotkey triggered: toggle recording');
  if (mainWindow) {
    mainWindow.webContents.send('toggle-recording-hotkey');
  }
}

// Direct config.json read (no Python subprocess) for the startup registration
// gate — mirrors the launch-on-login / notifications snapshot reads. The
// startup backend call is skipped under IS_E2E, so a subprocess gate would be
// untestable in T2. Absence of the key = ON (back-compat: the shortcut was
// unconditionally registered before this setting existed).
function recordHotkeyEnabledFromDisk() {
  return readConfigFlag(configJsonPath(), 'record_hotkey_enabled');
}

// Idempotently drive the global record hotkey to `enabled` and report the
// resulting registration. globalShortcut.register() returns false when the
// accelerator is ALREADY registered (including by us), so a bare register on a
// repeat-enable — or an enable that races the startup registration — would
// report a spurious failure while isRegistered() is actually true. Guarding on
// isRegistered() keeps both call sites idempotent and the return value honest.
function applyRecordHotkey(enabled, accel = recordHotkeyAccelFromDisk()) {
  if (registeredRecordAccel && (!enabled || registeredRecordAccel !== accel)) {
    if (globalShortcut.isRegistered(registeredRecordAccel)) globalShortcut.unregister(registeredRecordAccel);
    registeredRecordAccel = null;
  }
  if (enabled) {
    if (!globalShortcut.isRegistered(accel)) {
      try {
        globalShortcut.register(accel, handleRecordHotkey);
      } catch (e) {
        console.error(`Invalid global hotkey ${accel}: ${e.message}`);
      }
    }
    if (globalShortcut.isRegistered(accel)) registeredRecordAccel = accel;
    return registeredRecordAccel === accel;
  }
  return false;
}
// Work that must be on disk before the app goes: will-quit holds the exit for it
// (see quit-hold.js).
const quitHold = createQuitHold({
  quit: () => app.quit(),
  log: (message) => processingLog.logLine('app', message),
});
// Keeps new work out while the storage location changes, and a change out while
// such work begins (see storage-gate.js).
const storageGate = createStorageGate();
// Note writes still running when the app is asked to go.
const noteWrites = createNoteWriteDrain();
quitHold.register('note writes', { hasWork: () => noteWrites.pending() > 0, finish: () => noteWrites.whenIdle() });
if (IS_E2E_MOCK_IPC) {
  require('./e2e-mock-ipc').install({ ipcMain, BrowserWindow, noteWrites });
}

// Give development runs a distinct dock, About menu, and Cmd+Tab name.
if (!app.isPackaged) {
  app.setName('Steno Dev');
}

// Initialize electron-audio-loopback before app is ready.
// forceCoreAudioTap drives Chromium to use macOS 14.4+ CoreAudio Process Taps
// (NSAudioCaptureUsageDescription) rather than ScreenCaptureKit. SCK was
// returning silent right channels in our tests on macOS 26; CoreAudio Tap
// matches Meetily's default and is the path our Info.plist + entitlements
// are prepared for. Older macOS (< 14.4) is gated out at the UI layer.
// Only force the macOS CoreAudio tap on darwin. forceCoreAudioTap appends a
// macOS-only Chromium feature flag (MacCatapSystemAudioLoopbackCapture) — on
// Windows that's irrelevant (Chromium uses WASAPI loopback) and passing it is
// at best a no-op, so we don't.
initMain({ forceCoreAudioTap: process.platform === 'darwin' });

/*
 * electron-audio-loopback's enable handler obtains a real screen source for
 * the video track, which unnecessarily couples system-audio recording to the
 * macOS Screen Recording permission. The renderer still requests video:true,
 * so the callback must include request.frame: an audio-only response throws
 * after consuming the one-shot callback. Electron also invokes the display
 * media handler without awaiting it, so callback failures must be caught here
 * to avoid an unhandled rejection crashing the main process.
 *
 * Keep this override platform-neutral: audio:'loopback' retains the package's
 * semantics on Windows while avoiding the same callback crash landmine.
 */
ipcMain.removeHandler('enable-loopback-audio');
ipcMain.handle('enable-loopback-audio', () => {
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    try {
      callback({ video: request.frame, audio: 'loopback' });
    } catch (err) {
      console.error('[loopback] display media callback failed:', err);
    }
  });
});

// Windows taskbar identity. Without an explicit AppUserModelID matching the
// installer's, the taskbar shows a default/Electron icon (and groups the window
// separately) even when the window icon is correct — it keys off the AUMID, not
// the window icon. Must match the NSIS shortcut's id (build.appId).
if (process.platform === 'win32') {
  try { app.setAppUserModelId('com.stenoai.recorder'); } catch (_) {}
}

// CoreAudio Process Taps require macOS 14.4+. Returns false on non-macOS or
// older versions so the renderer can disable the system-audio toggle rather
// than silently producing dead-channel recordings.
function isCoreAudioTapSupported() {
  if (process.platform !== 'darwin') return false;
  try {
    const v = process.getSystemVersion();
    const [maj, min = 0] = v.split('.').map((n) => parseInt(n, 10) || 0);
    return maj > 14 || (maj === 14 && min >= 4);
  } catch (_) {
    return false;
  }
}

// Windows uses Core Audio session evidence. Preserve macOS's 14+ gate (#116).
function isAutoDetectSupported() {
  if (process.platform === 'win32') return true;
  // Linux watches PipeWire (linux-mic-monitor.js) with pw-dump, which system
  // audio already needs.
  if (process.platform === 'linux') return isLinuxLoopbackSupported();
  try {
    return isMacos14Plus(process.platform, process.getSystemVersion());
  } catch (_) {
    // A getSystemVersion() throw is treated like an unparseable version, but
    // only PERMISSIVELY on darwin (a real 14+ Mac must never lose the feature
    // over a probe hiccup). On non-darwin the feature is unsupported regardless,
    // so a throw there stays false — consistent with isMacos14Plus.
    return process.platform === 'darwin';
  }
}

// Whether system-audio (loopback) capture is available on this OS at all.
// macOS: CoreAudio Process Tap (14.4+). Windows: electron-audio-loopback uses
// Chromium's WASAPI loopback on Windows 10+ (both Win10 and Win11 report major
// version 10). Linux: a PipeWire monitor-port capture (see ./linux-loopback.js)
// bypassing Chromium's getDisplayMedia path entirely — that path would route
// through xdg-desktop-portal's ScreenCast picker on Wayland just to get a
// throwaway video track, a real UX regression versus mac/Windows showing no
// dialog at all. Drives the Settings/MainToolbar toggle.
function isSystemAudioSupported() {
  if (process.platform === 'darwin') return isCoreAudioTapSupported();
  if (process.platform === 'win32') {
    try {
      const maj = parseInt(process.getSystemVersion().split('.')[0], 10) || 0;
      return maj >= 10;
    } catch (_) {
      return true; // assume a modern Windows if the version probe fails
    }
  }
  if (process.platform === 'linux') return isLinuxLoopbackSupported();
  return false;
}

// Per-OS user data dir, mirroring src/config.get_user_data_dir(). Used by the
// few synchronous config reads on the Electron side so they resolve the right
// path on Windows/Linux instead of the macOS literal.
function getUserDataDir() {
  // E2E isolation: a per-test temp dir set via STENOAI_USER_DATA_DIR must win
  // for every path this resolves (.org-session, markers, config reads) — the
  // same dir Electron's app.setPath('userData', …) already honors above. Inert
  // in production (the var is never set). Mirrors src/config.get_user_data_dir.
  if (process.env.STENOAI_USER_DATA_DIR) {
    return process.env.STENOAI_USER_DATA_DIR;
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'stenoai');
  }
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'stenoai');
  }
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'stenoai');
}

// The Python-owned config.json. Sync reads of it go through config-flags.js,
// which holds the flag defaults (mirrored from src/config.py) in one place.
function configJsonPath() {
  return path.join(getUserDataDir(), 'config.json');
}

// Output dir the Python pipeline reads/writes (custom storage, else user-data).
function getOutputDir() {
  return path.join(_cachedCustomStoragePath || getUserDataDir(), 'output');
}

let mainWindow;
let notificationWindow;
// Every BrowserWindow is constructed through this, so a quit can wait for it.
const windowBuilds = createWindowBuilds();

// ── Custom notification toast ────────────────────────────────────────────────
// Drop-in replacement for Electron's `Notification` that renders our OWN
// frameless BrowserWindow toast (renderer route `/notification` →
// NotificationToast.tsx) instead of an OS banner, so every notification is
// visually consistent and theme-aware on macOS AND Windows. It mirrors the
// slice of Electron's Notification API the app relies on:
//   new Notification({ title, body, actions, iconType })
//   .show() / .close() / .on('click'|'action'|'close') / static isSupported()
// Being API-compatible means every existing call site — and
// trackNotificationLifecycle — keeps working unchanged; they just render a
// custom UI. See app/renderer/src/components/NotificationToast.tsx for the view.
//
// Events (kept identical to Electron's Notification so trackNotificationLifecycle
// still tells an interaction from a passive dismiss):
//   'click'  — the toast body was tapped        (renderer → notification-body-clicked)
//   'action' — an action button was tapped      (renderer → notification-action-clicked, index arg)
//   'close'  — the toast went away by ANY means (body/action click-through, the
//              X button, the 15s auto-close, or being superseded)
//
// Single-toast semantics: only one toast window exists at a time; showing a new
// one supersedes (closes) the current one — matching the pre-existing
// pre-meeting toast.
//
// Cross-platform: the window options (transparent, alwaysOnTop, skipTaskbar,
// focusable:false, hasShadow:false, positioned top-right via workArea) and the
// setVisibleOnAllWorkspaces/setAlwaysOnTop calls are all valid on macOS AND
// Windows — the `visibleOnFullScreen` option and the `'screen-saver'` level are
// macOS-only but are harmlessly ignored on Windows. This is the exact window
// config the pre-meeting toast already shipped with on both platforms, so
// there's no new platform-specific surface to gate.
//
// Keyboard: the toast is deliberately never focusable, like the OS's own
// banners, so it cannot steal focus from whatever the user is typing in. Every
// toast action has a keyboard path elsewhere: Resume in the main window and the
// tray menu, Take Notes via the record shortcut or tray, Summarise in the note
// (#412).
const { EventEmitter } = require('events');
const { checkNotificationServer, closeNativeNotifications, showNativeNotification } = require('./linux-notifications');

class Notification extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.payload = {
      id: `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      title: options.title || '',
      body: options.body || options.subtitle || '',
      actions: (options.actions || []).map((a) => ({
        // Electron actions have no id; key by text (the app's actions are all
        // single-button with a unique label, so this is stable).
        id: a.text,
        text: a.text,
        type: a.type,
      })),
    };
    if (options.iconType) this.payload.iconType = options.iconType;
    if (options.detail) this.payload.detail = options.detail;
    // A persistent toast has no auto-close; it stays until acted on or closed
    // from code, and comes back after a toast that interrupted it (#412).
    this.persistent = Boolean(options.persistent);
    // Toasts sharing a tag replace each other instead of queueing (#412).
    this.tag = options.tag || null;
  }

  show() {
    // Linux: the desktop's own notifications; see linux-notifications.js.
    if (useLinuxNativeNotifications() && this._showNative()) return;
    // One toast on screen at a time; later ones wait their turn (#412).
    toastScheduler.show(this);
  }

  // False when the desktop shows no notifications, so the toast is used.
  _showNative() {
    // As in toastScheduler's present(): nothing new on the way out.
    if (isQuitting) {
      this.emit('close');
      return true;
    }
    const release = () => {
      this._native = null;
      if (this.tag && nativeNotificationsByTag.get(this.tag) === this) nativeNotificationsByTag.delete(this.tag);
    };
    const native = showNativeNotification(require('electron').Notification, this.payload, {
      persistent: this.persistent,
      onShow: () => this.emit('show'),
      onAction: (key) => this._onNativeAction(key),
      onClosed: () => {
        release();
        this.emit('close');
      },
      onFailed: () => {
        release();
        this._nativeFailed = true;
        toastScheduler.show(this);
      },
    });
    if (!native) return false;
    if (this._nativeFailed) return true;
    this._native = native;
    // Notifications sharing a tag replace each other (#412).
    if (this.tag) {
      const previous = nativeNotificationsByTag.get(this.tag);
      nativeNotificationsByTag.set(this.tag, this);
      if (previous && previous !== this) previous.close();
    }
    return true;
  }

  _onNativeAction(key) {
    if (isQuitting) return;
    this._nativeInteracted = true;
    const { premeeting, autoOpen, meeting_url: url, event_id: eventId, title } = this.payload;
    if (premeeting) {
      trackEvent('notification_clicked', { type: autoOpen === 'ask' ? 'meeting_open_ask' : 'premeeting' });
    }
    if (key === 'default') {
      if (premeeting) exposeMainWindow();
      else this.emit('click');
    } else if (key === 'join') {
      // The toast's "Join & take notes": open the meeting, then record.
      if (url) void openExternalUrl(url, eventId);
      void startRecordingFromUi({ sender: null }, title || null, 'notification_click');
    } else if (key === 'open') {
      void openExternalUrl(url, eventId);
    } else {
      this.emit('action', { actionIndex: Number(key.slice('action:'.length)) });
    }
  }

  // Called by toastScheduler when it is this toast's turn.
  _present() {
    const { screen } = require('electron');
    // The display the user is looking at, not always the primary one: someone
    // presenting on an external monitor would otherwise never see it (#412).
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const { width } = display.workAreaSize;
    const { x, y } = display.workArea;

    // Capture the window in a local `win` so the ready-to-show / closed
    // closures below always reference THIS toast's window — never a later one
    // that superseded it via the module-level `notificationWindow`. Reading the
    // module-level var inside those closures was the original closure bug: a
    // fast-following toast reassigned it, and the earlier toast's timers/handlers
    // then acted on the wrong window (closing the new toast, leaking the old).
    const win = windowBuilds.build(() => new BrowserWindow({
      width: 400,
      height: 70,
      x: x + width - 425,
      y: y + 1,
      // Create HIDDEN and only ever show via showInactive() in ready-to-show
      // below. Without this, `show` defaults to true, so the constructor shows
      // the window with the *activating* show() — which brings the whole app to
      // the foreground (firing app.on('activate') → mainWindow.show()/focus()),
      // so a passive toast appearing wrongly refocuses Steno. focusable:false
      // stops the toast taking key focus but does NOT stop app activation; only
      // show:false + showInactive() keeps the app in the background.
      show: false,
      // Because the toast now stays in a backgrounded app, a click on its
      // buttons would otherwise be swallowed as the app-activating click (so the
      // user has to click twice — once to activate, once to act). acceptFirstMouse
      // makes that first click register as a real click on the button.
      acceptFirstMouse: true,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        preload: path.join(__dirname, 'preload.js'),
      },
    }));
    notificationWindow = win;
    // Deny window.open + block foreign navigation on the toast window too, so the
    // security guards cover EVERY BrowserWindow (#377). allowExternalLinks lets a
    // Join/meeting link route out via shell.openExternal.
    hardenWindow(win, { allowExternalLinks: true });
    win._activeCustomNotification = this;
    // Also pin the window to the notification instance so a handler bound to
    // THIS notif (e.g. the pre-meeting 'close' dismissal-telemetry handler) can
    // read its OWN window's flags rather than the module-level `notificationWindow`,
    // which a superseding toast reassigns out from under a not-yet-fired 'close'.
    this._window = win;
    // Set true by close-notification-window / the action+body IPC handlers.
    // Scoped to this window instance (not a module-level flag) so a superseding
    // toast can't leak interaction state across windows. Only the pre-meeting
    // path reads it (to avoid double-counting a renderer-tracked dismiss against
    // the main-side auto-close dismiss); the other notifications rely on
    // trackNotificationLifecycle's own click/dismiss bookkeeping.
    win._analyticsInteracted = false;

    let autoCloseTimer;
    let readyTimer;
    // Registered immediately (not inside ready-to-show) so a toast closed
    // BEFORE it finishes loading still reaches the scheduler and clears the
    // module-level ref; the auto-close timer simply hasn't been armed yet.
    win.on('closed', () => {
      if (autoCloseTimer) clearTimeout(autoCloseTimer);
      if (readyTimer) clearTimeout(readyTimer);
      if (notificationWindow === win) notificationWindow = null;
      // False when the window only closed to let another toast through; this
      // toast is queued again and has not been dismissed.
      const closedForGood = toastScheduler.windowClosed(this);
      if (closedForGood) this.emit('close');
    });

    // A window that never loads, or whose renderer dies before first paint,
    // never fires ready-to-show. Close it, or every later toast would wait
    // behind it.
    const closeUnloaded = () => {
      if (!win.isDestroyed()) win.close();
    };
    win.webContents.once('did-fail-load', closeUnloaded);
    win.webContents.once('render-process-gone', closeUnloaded);
    readyTimer = setTimeout(closeUnloaded, 10000);
    const rendererDist = path.join(__dirname, 'renderer', 'dist', 'index.html');
    win.loadFile(rendererDist, { hash: '/notification' }).catch(closeUnloaded);

    win.once('ready-to-show', () => {
      clearTimeout(readyTimer);
      win.showInactive();
      // Only a persistent toast may cover a fullscreen app; see toastLayering.
      // A persistent toast is still there after the user leaves fullscreen.
      const layering = toastLayering(this);
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: layering.visibleOnFullScreen,
        skipTransformProcessType: layering.skipTransformProcessType,
      });
      win.setAlwaysOnTop(true, layering.level, 1);

      // Keep the 15s auto-close (matches the pre-existing pre-meeting toast),
      // except for a persistent toast.
      if (!this.persistent) {
        autoCloseTimer = setTimeout(() => {
          if (!win.isDestroyed()) win.close();
        }, 15000);
      }

      win.webContents.send('show-notification', this.payload);
      // Only now is the toast actually on screen; analytics count it here.
      this.emit('show');
    });
  }

  close() {
    if (this._native) {
      this._native.close();
      return;
    }
    // A toast still waiting its turn is dropped without ever showing; the one
    // on screen has its window closed, which emits 'close' via 'closed'.
    if (toastScheduler.cancel(this) === 'removed') this.emit('close');
  }

  static isSupported() {
    return true;
  }
}

// Linux uses the desktop's notification server instead of the toast window,
// which Wayland cannot place, keep on top or hide from the window switcher.
// E2E keeps the toast, which the specs read.
function useLinuxNativeNotifications() {
  return process.platform === 'linux' && !IS_E2E;
}
const nativeNotificationsByTag = new Map();

const toastScheduler = createToastScheduler({
  present: (notif) => {
    // The app is closing its windows. One opened now is not among them and
    // would keep the app from quitting, so this toast is dropped unseen.
    if (isQuitting) {
      if (toastScheduler.windowClosed(notif)) notif.emit('close');
      return;
    }
    notif._present();
  },
  dismissWindow: (notif) => {
    if (notif._window && !notif._window.isDestroyed()) notif._window.close();
  },
  // Pushed out of a full queue without ever showing.
  onDropped: (notif) => notif.emit('close'),
});

let pythonProcess;
let tray = null;
let isQuitting = false;
// true once the window has been shown for the first time (React mounted).
// Prevents activate/focus handlers from showing the window before it's ready.
let windowReadyToShow = false;
// Whether any main window of this run ever loaded the interface. Until then a
// failed load is a failed start (see createWindow).
let interfaceLoadedOnce = false;
let shortcutQueue = [];
let pendingShortcutUrls = [];
let rendererShortcutReady = false;
let launchedByShortcut = false;
// Whether the window being created stays hidden at first because a Shortcuts
// deep link started Steno: set with launchedByShortcut, which the dispatched
// action clears, possibly before the window is ready. A Dock click clears it.
let shortcutHidesFirstShow = false;
// true when this launch was triggered by the OS login item (auto-launch).
// Set once at startup (before the app_opened event). On a login launch we
// suppress the first window show so Steno starts hidden in the tray/menu bar,
// and we tag telemetry so background opens don't inflate DAU/funnels.
let launchedHidden = false;

/**
 * The only route through which the main window may be exposed.
 * Playwright can fully drive a hidden BrowserWindow, so E2E runs use the same
 * renderer without repeatedly stealing focus from the host desktop.
 */
function exposeMainWindow({ focus = true } = {}) {
  if (!mayExposeMainWindow({ isE2EHeadless: IS_E2E_HEADLESS })) return false;
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  if (focus) mainWindow.focus();
  return true;
}

// SHORTCUT_PROTOCOL and the pure deep-link parsing/sanitizing helpers
// (extractShortcutUrlFromArgv, sanitizeShortcutUrlForLogs, parseShortcutUrl,
// and the parse-internal sanitizeShortcutSessionName) live in ./shortcut-url,
// imported at the top of this file.
// --- Phase 0 infra seams (RFC #327), wired once here ---
// Placed after the module state declarations above and before every call site
// (sendDebugLog, getBackendPath, runPythonScript are all used far below). The
// debug-log sink reads the live `mainWindow` through an accessor; backend-cli's
// runPythonScript gets the logging + diagnostics seams injected. These are
// `const`s (not hoisted like the old function declarations), so they must be
// defined before first use — hence their position here.
const sendDebugLog = createDebugLog({ getMainWindow: () => mainWindow });
const { getBackendPath, getBackendCwd, runPythonScript } = createBackendCli({
  app,
  sendDebugLog,
  sanitizeArgsForLog,
  attachProcessingStderr,
  forwardDiagnosticStdout,
});
// Quit teardown registry (RFC #327 ground rule 4). No consumers yet — domains
// that own a child process/timer (Ollama, mic monitor, recording runtime, …)
// register an idempotent dispose() as they move out of main.js. Drained in
// will-quit below.
const teardown = createTeardownRegistry();
// The processing pipeline and the note rewrites started from a note
// (Re-summarize, Re-transcribe, report, title). Their result is lost when the
// app goes; before-quit asks first for each kind (quit-confirmation.js), and
// quit then stops them instead of leaving them to run on unseen
// (child-tracker.js).
const backendJobs = createChildTracker();
teardown.register(() => backendJobs.stopAll(killProcessTreeNow));
// A main-process crash ends the app through process.exit(1) (the
// uncaughtException handler below), which skips will-quit
// and with it the teardown above. 'exit' still runs, synchronously, so stop
// the backend jobs there as well. A no-op after a normal quit (already
// stopped and closed).
process.on('exit', () => backendJobs.stopAll(killProcessTreeNow));

// The audio converter of a package export. Kept apart from backendJobs, whose
// count the quit dialog reports as notes still being updated.
const transferJobs = createChildTracker();
teardown.register(() => transferJobs.stopAll(killProcessTreeNow));
process.on('exit', () => transferJobs.stopAll(killProcessTreeNow));

const gotSingleInstanceLock = app.requestSingleInstanceLock();

function registerShortcutProtocolClient() {
  if (process.platform !== 'darwin') {
    return false;
  }

  // In development (electron .), macOS protocol registration needs executable + app args.
  if (!app.isPackaged) {
    return app.setAsDefaultProtocolClient(
      SHORTCUT_PROTOCOL,
      process.execPath,
      [path.resolve(process.argv[1])]
    );
  }

  return app.setAsDefaultProtocolClient(SHORTCUT_PROTOCOL);
}

// getBackendPath / getBackendCwd / runPythonScript now come from ./backend-cli
// via createBackendCli(...) wired near the top of this file.

// Both helpers ship beside the backend resources; the Windows protocol is
// validated separately before entering the existing recording lifecycle.
function getMicMonitorPath() {
  const binName = process.platform === 'win32' ? 'mic-monitor.exe' : 'mic-monitor';
  if (app.isPackaged) {
    return path.join(process.resourcesPath, binName);
  } else {
    return path.join(__dirname, '..', 'bin', binName);
  }
}

function ensureMainWindow() {
  if (!app.isReady()) {
    sendDebugLog('Shortcut action received before app ready; deferring window creation');
    return false;
  }
  // The app is on its way out and only waits for its last writes.
  if (quitHold.isWaiting()) return false;

  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  }

  return true;
}

function dispatchShortcutAction(action) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return false;
  }

  if (action.type === 'start') {
    mainWindow.webContents.send('shortcut-start-recording', {
      sessionName: action.sessionName || null
    });
    launchedByShortcut = false;
    return true;
  }

  if (action.type === 'stop') {
    mainWindow.webContents.send('shortcut-stop-recording');
    launchedByShortcut = false;
    return true;
  }

  return false;
}

function flushShortcutQueue() {
  if (!rendererShortcutReady || !mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  while (shortcutQueue.length > 0) {
    const nextAction = shortcutQueue.shift();
    const dispatched = dispatchShortcutAction(nextAction);
    if (!dispatched) {
      shortcutQueue.unshift(nextAction);
      break;
    }
  }
}

function enqueueShortcutAction(action) {
  if (shortcutQueue.length >= 5) {
    sendDebugLog('Shortcut queue overflow, dropping oldest action');
    shortcutQueue.shift();
  }
  shortcutQueue.push(action);
  flushShortcutQueue();
}

async function shouldShowShortcutNotifications() {
  return notificationsEnabled();
}

// Single source of truth for "is the user's Desktop notifications toggle
// on?". Reads the persisted Python config via handleGetNotifications.
// Falls back to `true` on any read error so a transient config issue
// never silently swallows notifications the user expects. Used by every
// notification handler (shortcut, silence auto-stop, note ready) — keeps
// the gate consistent rather than re-implementing it per call site.
async function notificationsEnabled() {
  try {
    const settings = await handleGetNotifications();
    if (!settings.success) return true;
    return settings.notifications_enabled !== false;
  } catch (_) {
    return true;
  }
}

// Same shape as notificationsEnabled(), but for the calendar-based
// pre-meeting heads-up specifically — independent of the "post meeting"
// notifications_enabled toggle (note-ready / silence-auto-stop). Used by
// firePreMeetingNotification and schedulePreMeetingNotifications instead of
// notificationsEnabled(), so the two gates never share state.
async function premeetingNotificationsEnabled() {
  try {
    const settings = await handleGetPremeetingNotifications();
    if (!settings.success) return true;
    return settings.premeeting_notifications_enabled !== false;
  } catch (_) {
    return true;
  }
}

async function showShortcutNotification(body) {
  if (process.platform !== 'darwin') {
    return;
  }

  try {
    const enabled = await shouldShowShortcutNotifications();
    if (!enabled || !Notification.isSupported()) {
      return;
    }

    const notif = new Notification({
      title: 'Steno Shortcuts',
      body
    });
    trackNotificationLifecycle(notif, 'shortcut');
    notif.show();
  } catch (error) {
    console.error('Failed to show shortcut notification:', error.message);
  }
}

const BACKEND_STATUS_RETRY_ATTEMPTS = 3;
const BACKEND_STATUS_RETRY_DELAY_MS = 250;

// Default local AI (summarisation) model the first-run setup pulls. The setup
// pull here is NOT backend-driven, so this must be kept in sync with
// src.config.Config.DEFAULT_MODEL (the Python single source of truth).
const DEFAULT_AI_MODEL = 'gemma4:e2b-it-qat';

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function isBackendRecording() {
  for (let attempt = 1; attempt <= BACKEND_STATUS_RETRY_ATTEMPTS; attempt += 1) {
    try {
      const status = await handleGetStatus();
      if (status.success) {
        return status.status.includes('STATUS: RECORDING');
      }
    } catch (error) {
      if (attempt === BACKEND_STATUS_RETRY_ATTEMPTS) {
        console.error('Error checking recording status for shortcut action:', error.message);
      }
    }

    if (attempt < BACKEND_STATUS_RETRY_ATTEMPTS) {
      await wait(BACKEND_STATUS_RETRY_DELAY_MS);
    }
  }

  console.warn('Backend status unavailable after retries; assuming not recording for shortcut action');
  return false;
}

async function handleShortcutUrl(incomingUrl) {
  const parsedAction = parseShortcutUrl(incomingUrl);
  const safeShortcutUrl = sanitizeShortcutUrlForLogs(incomingUrl);

  if (parsedAction.type === 'invalid') {
    sendDebugLog(`Ignored invalid shortcut URL (${parsedAction.reason}): ${safeShortcutUrl}`);
    await showShortcutNotification('Invalid shortcut URL');
    launchedByShortcut = false;
    return;
  }

  const backendRecording = await isBackendRecording();
  const recording = backendRecording || systemAudioRecordingActive;

  if (parsedAction.type === 'start') {
    if (recording) {
      await showShortcutNotification('Recording already in progress');
      launchedByShortcut = false;
      return;
    }

    if (!ensureMainWindow()) {
      launchedByShortcut = true;
      shortcutHidesFirstShow = true;
      pendingShortcutUrls.push(incomingUrl);
      return;
    }
    enqueueShortcutAction(parsedAction);
    await showShortcutNotification('Start recording requested');
    return;
  }

  // A start that is not through yet is stopped too: stopRecordingUi cancels it.
  if (!recording && pendingRecordingStarts === 0 && !waitingMeeting()) {
    await showShortcutNotification('Recording already stopped');
    launchedByShortcut = false;
    return;
  }

  if (!ensureMainWindow()) {
    launchedByShortcut = true;
    shortcutHidesFirstShow = true;
    pendingShortcutUrls.push(incomingUrl);
    return;
  }
  enqueueShortcutAction(parsedAction);
  await showShortcutNotification('Stop recording requested');
}

// Telemetry state
let posthogClient = null;
let telemetryEnabled = false;
let anonymousId = null;

const POSTHOG_API_KEY = 'phc_U2cnTyIyKGNSVaK18FyBMltd8nmN7uHxhhm21fAHwqb';
const POSTHOG_HOST = 'https://us.i.posthog.com';

// Google Calendar OAuth2 configuration
const GOOGLE_CLIENT_ID = '281073275073-20da4u5t9luk2366vd5ai0a2r55d5pf5.apps.googleusercontent.com';
const GOOGLE_CLIENT_SECRET = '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';
// `openid` + the email scope get an `id_token` back in the token exchange
// response, which we decode locally to read the connected account's email —
// no extra userinfo API call needed.
const GOOGLE_SCOPES = 'openid https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/userinfo.email';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

// Outlook Calendar OAuth2 configuration (PKCE public client — no client secret)
const OUTLOOK_CLIENT_ID = '53a8ba1f-3a2e-4fc9-afb1-b9b8ff13de19';
// See GOOGLE_SCOPES comment — openid/email here for the same id_token decode.
// `profile` is required for the `preferred_username` claim to be populated
// (Microsoft's id_token claims reference) — the fallback we use when a
// work/school account has no `email` claim.
const OUTLOOK_SCOPES = 'Calendars.Read offline_access openid email profile';
const OUTLOOK_AUTH_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
const OUTLOOK_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';

// Calendar OAuth/events and the update check go through net.fetch so they follow
// the OS system proxy and trust store (#243). Created on first use: net.fetch
// needs the app to be ready.
let mainHttpInstance = null;
function mainHttp() {
  if (!mainHttpInstance) {
    mainHttpInstance = createMainHttp({
      fetch: (url, init) => net.fetch(url, init),
      googleClientId: GOOGLE_CLIENT_ID,
      googleClientSecret: GOOGLE_CLIENT_SECRET,
      outlookClientId: OUTLOOK_CLIENT_ID,
      outlookTokenUrl: OUTLOOK_TOKEN_URL,
      normalizeOutlookEvent,
    });
  }
  return mainHttpInstance;
}

/**
 * Register or remove the OS "launch on login" item.
 *
 * Cross-platform: Electron's setLoginItemSettings covers macOS and Windows
 * (Windows writes HKCU\...\Run under the hood). Hidden launch differs per OS:
 * on Windows we register with `--hidden` and detect it via argv at startup; on
 * macOS there is no such argument, so the window suppression is driven by
 * getLoginItemSettings().wasOpenedAtLogin instead.
 *
 * No-op under E2E and in dev (unpackaged), so tests and `npm start` never
 * register a login item on the developer's machine. Silent-fail — a login-item
 * error must never break app startup.
 */
function applyLoginItemSetting(enabled) {
  if (IS_E2E || !app.isPackaged) return;
  if (process.platform === 'linux') {
    applyLinuxLoginItem(enabled);
    return;
  }
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      args: process.platform === 'win32' && enabled ? ['--hidden'] : [],
    });
  } catch (e) {
    console.warn('setLoginItemSettings failed (non-fatal):', e?.message);
  }
}

/**
 * Linux half of applyLoginItemSetting: setLoginItemSettings is a no-op there.
 * An AppImage or .deb writes an XDG autostart entry; a Flatpak is not offered
 * launch on login (launchOnLoginState), so it writes nothing. Runs only on an
 * explicit toggle, never at startup; see linux-autostart.js for why. Returns
 * linuxAutostart.applyLinuxLoginItem's result ('unsupported' for a Flatpak).
 */
function applyLinuxLoginItem(enabled) {
  if (!currentLaunchOnLoginState(enabled).supported) return 'unsupported';
  const result = linuxAutostart.applyLinuxLoginItem({
    enabled,
    env: process.env,
    homedir: os.homedir(),
    execPath: process.execPath,
    fs,
    log: (m) => sendDebugLog(`[linux-autostart] ${m}`),
  });
  sendDebugLog(`[linux-autostart] ${enabled ? 'enable' : 'disable'}: ${result}`);
  return result;
}

/**
 * What the launch-on-login switch shows for the saved setting `configured`,
 * and whether it is offered at all here. See linux-autostart.js.
 */
function currentLaunchOnLoginState(configured) {
  const isLinux = process.platform === 'linux';
  return linuxAutostart.launchOnLoginState({
    platform: process.platform,
    isFlatpak: isLinux && isFlatpakInstall(),
    configured: Boolean(configured),
    registeredOnLinux: isLinux && linuxLaunchRegistered(),
  });
}

// Whether this process really registers Linux login launches: not under E2E
// or in dev, where applyLoginItemSetting is a no-op (see there).
function linuxRegistersForReal() {
  return !IS_E2E && app.isPackaged;
}

// Under E2E and in dev nothing is registered, so a marker in the user-data dir
// stands in for the autostart entry and the switch still round-trips.
function linuxLaunchStandInPath() {
  return path.join(getUserDataDir(), 'linux-launch-on-login');
}

/** Whether Steno's login launch is registered on Linux: the entry is there and on. */
function linuxLaunchRegistered() {
  if (!linuxRegistersForReal()) return fs.existsSync(linuxLaunchStandInPath());
  let text = null;
  try {
    text = fs.readFileSync(linuxAutostart.autostartFile({ env: process.env, homedir: os.homedir() }), 'utf8');
  } catch (_) {
    // No entry.
  }
  return linuxAutostart.autostartEntryEnabled(text);
}

/**
 * Register or remove the Linux login launch for an explicit choice. Returns
 * an error message when it could not, else null.
 */
function setLinuxLoginItem(enabled) {
  if (!linuxRegistersForReal()) {
    try {
      if (enabled) fs.writeFileSync(linuxLaunchStandInPath(), '');
      else fs.rmSync(linuxLaunchStandInPath(), { force: true });
      return null;
    } catch (e) {
      return e?.message || String(e);
    }
  }
  const result = applyLinuxLoginItem(enabled);
  return result === 'wrote' || result === 'removed' ? null : `Autostart entry not updated (${result})`;
}

/**
 * Whether a Linux desktop can show Steno's tray icon right now: the icon is
 * switched on and a StatusNotifier host is registered. Stock GNOME
 * has none without an extension, and a login launch hidden there would leave
 * Steno running with no way to open it. Any doubt (no gdbus, timeout) is a no.
 */
function linuxTrayCanShowSteno() {
  if (!loadShowMenuBarIconEnabled()) return false;
  try {
    const probe = require('child_process').spawnSync('gdbus', linuxAutostart.STATUS_NOTIFIER_PROBE_ARGS, {
      encoding: 'utf8',
      env: withoutBackendCredentials(process.env),
      timeout: 1500,
    });
    return linuxAutostart.parseHostRegistered(probe.stdout);
  } catch (_) {
    return false;
  }
}

/**
 * Initialize PostHog telemetry by reading config from Python backend.
 */
// One config.json read (no extra subprocess) + a token-file existence check
// for the identify() super-properties below. `launch_on_login` defaults ON
// (feature ships enabled-for-everyone; users opt out in Settings), so a legacy
// config missing the key reports true, except where launchOnLoginState says
// nothing is registered (Linux before an explicit choice, Flatpak).
function loadIdentitySuperProperties() {
  const cfg = readConfigFile(configJsonPath()) || {};
  let calendarConnected = false;
  try {
    calendarConnected = Boolean(loadGoogleTokens()) || Boolean(loadOutlookTokens());
  } catch (_) {}
  return {
    ai_provider: cfg.ai_provider || 'local',
    notifications_enabled: flagFromConfig(cfg, 'notifications_enabled'),
    calendar_connected: calendarConnected,
    launch_on_login: currentLaunchOnLoginState(flagFromConfig(cfg, 'launch_on_login')).enabled,
  };
}

// Re-identify so segmentation reflects the LATEST calendar/provider/
// notifications state, not just what was true at app launch. Called from the
// handlers that change any of these (calendar connect/disconnect, AI
// provider, notifications toggle) in addition to the initial identify() in
// initTelemetry.
function refreshIdentitySuperProperties() {
  if (!telemetryEnabled || !posthogClient || !anonymousId) return;
  try {
    posthogClient.identify({
      distinctId: anonymousId,
      properties: loadIdentitySuperProperties(),
    });
  } catch (_) {
    // Silent fail -- telemetry must never break the app
  }
}

async function initTelemetry() {
  if (IS_E2E) {
    telemetryEnabled = false;
    return;
  }
  try {
    const result = await new Promise((resolve, reject) => {
      const proc = spawn(getBackendPath(), ['get-telemetry'], {
        cwd: getBackendCwd()
      });
      let stdout = '';
      proc.stdout.on('data', (data) => { stdout += data.toString(); });
      proc.on('close', (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`get-telemetry exited with code ${code}`));
      });
      proc.on('error', reject);
    });

    const config = JSON.parse(result.trim());
    telemetryEnabled = config.telemetry_enabled;
    anonymousId = config.anonymous_id;

    if (telemetryEnabled) {
      posthogClient = new PostHog(POSTHOG_API_KEY, { host: POSTHOG_HOST, disableGeoip: true });
      // Identify user for DAU tracking
      posthogClient.identify({
        distinctId: anonymousId,
        properties: {
          platform: process.platform,
          arch: process.arch,
          ...loadIdentitySuperProperties(),
        }
      });
      console.log('Telemetry initialized (anonymous analytics enabled)');
    } else {
      console.log('Telemetry disabled by user preference');
    }
  } catch (error) {
    console.error('Failed to initialize telemetry:', error.message);
    telemetryEnabled = false;
  }
}

// Cache the app version at module load. trackEvent fires from ~35 call sites
// across the recording lifecycle; re-reading + JSON.parsing package.json each
// time burns 0.5 ms of main-thread time per call for a value that's immutable
// for the lifetime of the process. `require` already caches transitively, so
// we get the parsed object once.
const APP_VERSION = (() => {
  try {
    return require('./package.json').version || '';
  } catch (_) {
    return '';
  }
})();

/**
 * Track an analytics event. Silent fail -- never throws.
 */
function trackEvent(eventName, properties = {}) {
  try {
    if (!telemetryEnabled || !posthogClient || !anonymousId) return;

    posthogClient.capture({
      distinctId: anonymousId,
      event: eventName,
      properties: {
        app_version: APP_VERSION,
        platform: process.platform,
        arch: process.arch,
        ...properties
      }
    });
  } catch {
    // Silent fail -- telemetry must never break the app
  }
}

// Renderer-originated analytics. contextIsolation means the renderer can't
// call trackEvent directly, so it fire-and-forgets through this bridge.
// RENDERER_TRACK_EVENTS/sanitizeTrackProperties (./analytics-helpers) are the
// name whitelist + PER-EVENT property-key allowlist so a buggy/compromised
// renderer can't smuggle an arbitrary event name, or PII (a meeting title,
// attendee name, transcript snippet) under an unexpected key, into PostHog.
ipcMain.on('track', (_event, eventName, properties) => {
  if (typeof eventName !== 'string' || !RENDERER_TRACK_EVENTS.has(eventName)) return;
  trackEvent(eventName, sanitizeTrackProperties(eventName, properties));
});

// Fires notification_shown/_clicked/_dismissed for a native Notification
// instance, added as EXTRA listeners alongside each notification's own
// click/action handler (Electron's EventEmitter supports multiple listeners
// per event) so this never changes existing behavior. `close` fires whenever
// the notification goes away by any means; `clicked` distinguishes an actual
// click/action from an unclicked auto-dismiss/timeout.
function trackNotificationLifecycle(notif, type, extraProps = {}) {
  let clicked = false;
  let shown = false;
  const props = { type, ...extraProps };
  // Counted when the toast is actually on screen, once even if an interrupted
  // persistent toast is presented again; a toast dropped from the queue was
  // never shown and is neither shown nor dismissed (#412).
  notif.once('show', () => {
    shown = true;
    trackEvent('notification_shown', props);
  });
  notif.on('click', () => { clicked = true; trackEvent('notification_clicked', props); });
  notif.on('action', () => { clicked = true; trackEvent('notification_clicked', props); });
  notif.on('close', () => {
    if (shown && !clicked) trackEvent('notification_dismissed', props);
  });
}

/**
 * Flush and shut down the PostHog client.
 */
async function shutdownTelemetry() {
  try {
    if (posthogClient) {
      await posthogClient.shutdown();
      posthogClient = null;
      console.log('Telemetry shut down');
    }
  } catch {
    // Silent fail
  }
}

// Minimal crash capture -- gated on the same telemetryEnabled/posthogClient
// state as trackEvent. Captured via sanitizeErrorForCrashReport, never the
// raw error: an uncaught fs/child_process error's .message can embed a local
// path or a calendar-titled session name, so it must never ride along
// verbatim -- only classifyErrorReason's fixed enum + the (PII-free) stack
// frames survive.
//
// A registered 'uncaughtException' listener suppresses Node's default
// fatal-exception behavior (print + exit) ENTIRELY. Before this handler
// existed, macOS registered no listener for it (see _logStartupCrash above,
// non-darwin only), so Node's default applied: print and terminate. Without
// an explicit exit here, a fatal main-process exception would instead leave
// Electron running in an undefined state --
// continuing after an uncaught exception is unsafe regardless of whether
// telemetry succeeded, so the process MUST still exit either way. The
// bounded flush is a best-effort attempt to let the capture above actually
// reach PostHog before that exit, not a guarantee.
//
// Caveat: on Windows/Linux, `_logStartupCrash` (top of file) is a SEPARATE,
// pre-existing uncaughtException listener that calls process.exit(1) first
// (registered before this module even requires `path`), so a fatal crash
// there can still exit before this handler's flush completes. That's an
// accepted best-effort gap on the alpha platform -- the file-based crash log
// remains authoritative there. macOS has no competing exit(1) handler, so
// capture is reliable on the primary, signed build.
//
// posthog-node's instance captureException() is fire-and-forget: internally
// it does `await propertiesFromUnknownInput(...)` (async stack parsing) and
// only calls its own client.capture() -- the thing that actually enqueues
// the event -- AFTER that resolves, but the public method doesn't expose or
// await that promise. So flushing immediately after calling captureException
// can run against a still-empty queue, sending nothing. This short delay
// gives that internal parsing a chance to finish and enqueue the event
// before we attempt to flush -- best-effort (there's no public API to know
// for certain it's done), not a guarantee, but without it the flush below is
// close to a no-op.
const CAPTURE_EXCEPTION_ENQUEUE_DELAY_MS = 50;

async function captureExceptionAndFlush(err) {
  if (!telemetryEnabled || !posthogClient || !anonymousId) return;
  captureSanitizedException(posthogClient, err, anonymousId);
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_EXCEPTION_ENQUEUE_DELAY_MS));
  await withTimeout(posthogClient.flush(), 1000);
}

// A promise can reject with anything, and String() throws for some values (an
// object whose toString throws, Object.create(null)). Never throws itself.
function toError(reason, fallbackMessage) {
  try {
    return reason instanceof Error ? reason : new Error(String(reason));
  } catch (_) {
    return new Error(fallbackMessage);
  }
}

// Startup itself failed. An unhandled rejection no longer ends the app (see
// the unhandledRejection handler below), and here that would leave a process
// with no window that still holds the single-instance lock, so every later
// launch would quit at once. End it, as the rejection used to.
let exitingAfterFailedStart = false;
function exitAfterFailedStart(kind, reason) {
  if (exitingAfterFailedStart) return;
  exitingAfterFailedStart = true;
  const err = toError(reason, `${kind} failed`);
  try { console.error(`[main] ${kind} failed:`, err); } catch (_) { /* closed stderr */ }
  // The crash log file is for Windows and Linux only (see the top of the file).
  if (process.platform !== 'darwin') _logStartupCrash(kind, err);
  captureExceptionAndFlush(err)
    .catch(() => {})
    .finally(() => process.exit(1));
}

process.on('uncaughtException', async (err) => {
  try {
    await captureExceptionAndFlush(err);
  } catch (_) {
    // Silent fail -- telemetry must never mask the original crash
  } finally {
    process.exit(1);
  }
});

// A rejected promise nobody handled is NOT treated like an uncaught exception.
// The exception leaves a call stack half-run, so the process state is unknown
// and the app must go. A rejection is an async operation that failed and whose
// caller did not look: the rest of the process is intact, which is also how
// Electron's main process treats it by default (a warning, no exit). Exiting
// here ended a running recording and every note being processed over, say, one
// failed fire-and-forget IPC helper. So: report it, log it, keep running.
//
// The app now outlives the rejection, so one failing timer could report
// forever: only the first few of a session go to crash reporting.
const MAX_REPORTED_UNHANDLED_REJECTIONS = 5;
let reportedUnhandledRejections = 0;
process.on('unhandledRejection', async (reason) => {
  // Must not throw: this listener's own rejection would come back here, and the
  // original one would go unreported.
  const err = toError(reason, 'unhandled rejection');
  try {
    console.error('[main] unhandled promise rejection:', err);
  } catch (_) { /* a closed stderr must not turn this into a second failure */ }
  if (reportedUnhandledRejections >= MAX_REPORTED_UNHANDLED_REJECTIONS) return;
  reportedUnhandledRejections++;
  try {
    await captureExceptionAndFlush(err);
  } catch (_) {
    // Silent fail -- telemetry must never turn a survivable error into a crash
  }
});

/**
 * Get the list of allowed base directories, including any custom storage path.
 */
let _cachedCustomStoragePath = null;
function getAllowedBaseDirs() {
  const projectRoot = path.join(__dirname, '..');
  const dirs = [
    projectRoot,
    // getUserDataDir() rather than a macOS literal: cross-platform (the old
    // hardcoded ~/Library path is wrong on Windows/Linux) and it honors
    // STENOAI_USER_DATA_DIR. In production this resolves to the same per-OS
    // data dir as before; under e2e it's the isolated temp dir, so a test can
    // hand the app a WAV from its temp recordings folder.
    getUserDataDir()
  ];
  if (_cachedCustomStoragePath) {
    dirs.push(_cachedCustomStoragePath);
  }
  return dirs;
}

// Obsidian vault sync engine (#413). Closures capture the (hoisted) path
// helpers; the mirror stays inert until initObsidianSync() loads the cached
// config at startup. folders.json sits beside the output dir.
const obsidianSync = registerObsidianSync({
  getUserDataDir,
  getAllowedBaseDirs,
  validateSafeFilePath,
  resolveFoldersJsonPath: () => path.join(path.dirname(getOutputDir()), 'folders.json'),
  trashItem: (file) => shell.trashItem(file),
  sendDebugLog,
});

// Sync resolver for the audio recordings folder. Mirrors the path order used
// by the async `get-recordings-dir` handler (custom storage > packaged data
// dir > dev scratch). Use this anywhere we need the path inside an IPC
// handler that can't `await runPythonScript`.
// A chosen storage folder that is missing, or has none of the recordings/,
// transcripts/ and output/ folders choosing it created, is a drive or share
// that is not there right now, or the empty mount point it leaves behind.
// Creating folders there would put notes and recordings on another disk,
// where they vanish from Steno once the drive is back. Mirrors
// storage_location_reachable() in src/config.py. Returns that folder, or null
// when the default location is in use or the chosen one is there.
function unreachableStorageLocation(base = _cachedCustomStoragePath) {
  if (!base || process.env.STENOAI_USER_DATA_DIR) return null;
  const isDir = (p) => {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  };
  if (isDir(base) && ['recordings', 'transcripts', 'output'].some((sub) => isDir(path.join(base, sub)))) {
    return null;
  }
  return base;
}

class StorageUnreachableError extends Error {
  constructor(dir) {
    super(`Storage location not reachable: ${dir}`);
    this.code = 'STORAGE_UNREACHABLE';
    this.path = dir;
  }
}

function resolveRecordingsDir() {
  let dir;
  if (_cachedCustomStoragePath && !process.env.STENOAI_USER_DATA_DIR) {
    const gone = unreachableStorageLocation();
    if (gone) throw new StorageUnreachableError(gone);
    dir = path.join(_cachedCustomStoragePath, 'recordings');
  } else {
    // getUserDataDir() resolves the per-OS data dir when packaged (Windows
    // %APPDATA%/stenoai; identical on macOS) AND honors STENOAI_USER_DATA_DIR
    // (the e2e temp dir) — so JS agrees with the backend's get_data_dirs() in
    // every mode. The old hardcoded REPO/recordings dev branch ignored both,
    // so the dev app (and e2e) disagreed with the frozen backend, which writes
    // notes under ~/Library even in dev — that mismatch broke import-collision
    // dedup in `npm start` (#233). The STENOAI_USER_DATA_DIR guard above mirrors
    // get_data_dirs()'s precedence (config.py): the e2e isolation override beats
    // a configured custom storage path, so a test can never escape the temp dir.
    dir = path.join(getUserDataDir(), 'recordings');
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Copy an externally-imported audio file into Steno's own recordings/ dir
// before it enters the processing pipeline. process-streaming deletes the
// source after a successful transcribe whenever keep_recordings is off (the
// default), so transcribing an import in place would silently delete the
// user's original (e.g. ~/Desktop/interview.m4a). Copying first means the
// unlink only ever touches our own copy. The collision-safe filename also
// stops two imports that share a basename from overwriting each other's
// {stem}_summary.md. The displayed title comes from the caller's sessionName,
// not this (possibly de-duplicated) filename, so the user still sees "interview".
async function copyImportIntoRecordings(srcPath) {
  const dir = resolveRecordingsDir();
  // The durable note lives in output/<stem>_summary.{md,json}, named from the
  // audio stem — and it OUTLIVES the audio: process-streaming unlinks the
  // recording after a successful transcribe (keep_recordings off, the default).
  // So a stem that's free in recordings/ can still collide with a note from an
  // earlier same-basename import whose audio was already removed. Skip any stem
  // whose note already exists so re-importing e.g. interview.m4a becomes
  // interview-1 rather than silently overwriting the first interview's summary.
  // output/ is the sibling of recordings/ under the same data root (matching
  // the Python pipeline's get_data_dirs layout).
  const outputDir = path.join(path.dirname(dir), 'output');
  const ext = path.extname(srcPath);
  const stem = path.basename(srcPath, ext);
  // A note inside its Undo window is hidden, not gone: Undo puts it back under
  // its name, and so does the commit on the way to the trash. An import taking
  // that name meanwhile would lose its own note to the delete. Compared without
  // case, as the file systems of macOS and Windows do, and without regard to how
  // an accent is encoded or to `ß` and `ss`, as macOS does (see foldName in
  // obsidian-sync.js). Too strict elsewhere, which costs a number in the name.
  const sameFile = (f) => f.normalize('NFKD').toLowerCase().toUpperCase().normalize('NFKD');
  const beingDeleted = (name) => {
    const taken = [`${name}_summary.md`, `${name}_summary.json`].map(sameFile);
    return [...pendingDeletes.values()].some((entry) =>
      taken.includes(sameFile(path.basename(entry.originalSummaryPath))));
  };
  const noteExists = (name) =>
    beingDeleted(name) ||
    fs.existsSync(path.join(outputDir, `${name}_summary.md`)) ||
    fs.existsSync(path.join(outputDir, `${name}_summary.json`));
  // Is the STEM already taken in recordings/, regardless of extension? The note
  // is keyed on the stem alone (output/<stem>_summary.md), so meeting.wav and
  // meeting.m4a collide on it even though their filenames differ. A bare
  // COPYFILE_EXCL on <stem><ext> wouldn't catch that — the two dest names don't
  // clash — so we must also reject a stem any sibling file already uses. Dotfiles
  // (our .stem.import reservation markers below) are skipped.
  const audioStemTaken = (name) => {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return false;
    }
    return entries.some(
      (f) => !f.startsWith('.') && path.basename(f, path.extname(f)) === name,
    );
  };
  // Reserve the OUTPUT STEM atomically and independently of the extension. The
  // noteExists / audioStemTaken checks are non-atomic on their own: two
  // concurrent imports of the same stem but different extensions (meeting.wav +
  // meeting.m4a) could both pass them, both copy successfully (different dest
  // filenames → no EEXIST), and both later write meeting_summary.md, one
  // clobbering the other. A per-stem marker created with 'wx' (O_EXCL) is the
  // atomic claim that closes that window: only one import wins .<name>.import,
  // the other gets EEXIST and bumps to <stem>-1. Once a copy lands, the audio
  // file itself holds the stem (audioStemTaken sees it), so the marker is
  // transient and removed in finally; the durable post-deletion record stays the
  // note. COPYFILE_EXCL is kept as belt-and-suspenders. On APFS the copy is a
  // near-instant copy-on-write clone.
  for (let n = 0; ; n += 1) {
    const name = n === 0 ? stem : `${stem}-${n}`;
    // A pre-existing note or sibling audio with this stem means it's already
    // owned; skip ahead so the pipeline writes <stem>-N_summary.* beside it.
    if (noteExists(name) || audioStemTaken(name)) continue;
    const reservation = path.join(dir, `.${name}.import`);
    let handle;
    try {
      handle = await fs.promises.open(reservation, 'wx');
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    try {
      const dest = path.join(dir, `${name}${ext}`);
      await fs.promises.copyFile(srcPath, dest, fs.constants.COPYFILE_EXCL);
      return dest;
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    } finally {
      await handle.close();
      await fs.promises.rm(reservation, { force: true });
    }
  }
}

// Sweep orphaned .<stem>.import reservation markers. copyImportIntoRecordings
// removes its marker in a finally, but a crash (or hard kill) between the 'wx'
// open and that finally leaves the marker on disk. Because audioStemTaken skips
// dotfiles, the orphan never trips the early skip — it silently forces every
// later import of that stem to bump to <stem>-1 via EEXIST, even with no real
// collision. No import is ever in flight at app startup, so any marker present
// then is unambiguously stale and safe to delete. Best-effort: a failure here
// must never block launch.
async function sweepStaleImportMarkers() {
  try {
    const dir = resolveRecordingsDir();
    const entries = await fs.promises.readdir(dir);
    await Promise.all(
      entries
        .filter((f) => f.startsWith('.') && f.endsWith('.import'))
        .map((f) => fs.promises.rm(path.join(dir, f), { force: true })),
    );
  } catch (err) {
    console.warn('Failed to sweep stale import markers:', err?.message ?? err);
  }
}

/**
 * Validate that a file path is within allowed directories (security)
 * Prevents path traversal attacks by ensuring files are only accessed
 * within the app's designated data directories
 */
function validateSafeFilePath(filepath, allowedBaseDirs) {
  if (!filepath) return false;

  try {
    // Resolve to absolute path and normalize
    const resolvedPath = path.resolve(filepath);

    // The renderer is untrusted, so a lexical prefix check alone is
    // symlink-vulnerable: a symlink placed inside an allowed dir but pointing
    // outside it would slip through. Canonicalize BOTH the target and each base
    // dir with realpath before the containment check, so an escaping symlink
    // resolves to its real (out-of-bounds) target and is rejected. realpath also
    // normalizes platform quirks that must match on both sides — on macOS
    // /tmp -> /private/tmp, which the e2e temp data dir relies on — which is
    // exactly why we canonicalize both sides.
    //
    // realpath throws if the path doesn't exist yet (e.g. a file being created),
    // so fall back to canonicalizing the parent directory and re-appending the
    // basename; if even the parent can't be resolved, use the lexical path so we
    // don't break create-new-file flows.
    let canonicalPath;
    try {
      canonicalPath = fs.realpathSync(resolvedPath);
    } catch (_) {
      try {
        canonicalPath = path.join(fs.realpathSync(path.dirname(resolvedPath)), path.basename(resolvedPath));
      } catch (_) {
        canonicalPath = resolvedPath;
      }
    }

    // Ensure it's within one of the allowed base directories
    for (const baseDir of allowedBaseDirs) {
      let resolvedBase;
      try {
        resolvedBase = fs.realpathSync(path.resolve(baseDir));
      } catch (_) {
        resolvedBase = path.resolve(baseDir);
      }
      if (canonicalPath.startsWith(resolvedBase + path.sep) || canonicalPath === resolvedBase) {
        return true;
      }
    }

    return false;
  } catch (error) {
    console.error('Error validating file path:', error);
    return false;
  }
}

// --- Soft-delete: single-summary tombstone deferred delete (#234) ----------
// Deleting a note HIDES only its summary file, by renaming it into a hidden
// sibling dir (`output/.pending-delete/<id>/`). Every backend scan identifies a
// note SOLELY by its summary glob (`list_meetings` / global chat glob
// `output/<stem>_summary.{json,md}`, non-recursive), so hiding the summary makes the
// note invisible to all of them via a SINGLE atomic same-filesystem rename — no
// multi-file moves, no cross-volume copy, no manifest, no restore/purge/sweep.
//
// The transcript, recording and sidecars are NOT moved: they stay in place and
// are unlinked only when the delete COMMITS (window elapsed / explicit dismiss /
// clean quit). Undo renames the summary back. A crash mid-window leaves the
// hidden summary on disk; startup recovery renames it back so the note REAPPEARS
// (fail-safe: a lost undo window must never vanish a note, only ever un-delete).
//
// State is owned by MAIN (the renderer only shows a display-only countdown).
// pendingDeletes maps an id -> its record; pendingDeleteBySummary indexes the
// canonical original summary path -> id for dedup.
const PENDING_DELETE_DIRNAME = '.pending-delete';
const DELETE_WINDOW_MS = 8000;
// id -> { id, meeting, summaryFileKey, hiddenDir, originalSummaryPath,
//         hiddenSummaryPath, canonicalSummary, ancillaryPaths, markerPaths,
//         deadline, state, timer, commit, movedBack, retries,
//         versions }
// A note names EXACTLY ONE summary_file; we hide that single file (one atomic
// rename). No multi-variant/twin bookkeeping — see the delete handler's note on
// the anomalous, fail-safe .json+.md twin edge.
const pendingDeletes = new Map();
// canonical(the note's original summary path) -> id, so a second delete of the
// same summary is rejected.
const pendingDeleteBySummary = new Map();

// Canonicalize a path via realpath, falling back to a parent-realpath + basename
// (for a path whose leaf no longer exists, e.g. an already-hidden summary) and
// finally the lexical resolve. Used for identity comparisons only.
function canonicalPathForCompare(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch (_) {
    try {
      return path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
    } catch (_) {
      return resolved;
    }
  }
}

// Whether two paths name the same note. A continued note is saved under its
// resolved path (validateMeetingFilePath), while list-meetings names the storage
// folder as it was chosen: through a symbolic link, a mapped drive, a short
// Windows name or in another case. Asks the system for both, as the resolved
// path came from it; names that differ in more than case are told apart first,
// so a long list costs no file access.
function isSameNoteFile(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a === b) return true;
  if (path.basename(a).toLowerCase() !== path.basename(b).toLowerCase()) return false;
  try {
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch (_) {
    return false;
  }
}

// An id is generated by us (`<ts>-<hex>`) but comes back from the untrusted
// renderer on undo/commit. We only ever use it as a Map key (undo/commit read
// the hidden path from OUR record, never build a path from the renderer id), but
// reject any separator/parent token as defense-in-depth.
function isSafePendingId(id) {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    !id.includes('/') &&
    !id.includes('\\') &&
    !id.includes('..') &&
    id !== '.' &&
    id !== '..'
  );
}

// Canonical STEM identity for a summary path: strip the `_summary.{md,json}`
// suffix and keep the containing dir, so the two format variants of one note
// (<stem>_summary.json / <stem>_summary.md) collapse to the SAME key. Used by
// isSummaryBusy so deleting the .json while a job rewrites the .md (or vice
// versa) is still seen as busy. Falls back to the full canonical path when the
// basename isn't a summary variant (never matches an unrelated file).
function summaryStemKey(summaryAbs) {
  const canon = canonicalPathForCompare(summaryAbs);
  const dir = path.dirname(canon);
  const base = path.basename(canon);
  for (const suf of ['_summary.md', '_summary.json']) {
    if (base.endsWith(suf)) {
      return path.join(dir, base.slice(0, -suf.length));
    }
  }
  return canon;
}

// Is a note (by its summary path) currently in an active pipeline — recording
// into, queued/processing, or reprocessing? A delete must be refused for such a
// note, or a finishing job would rewrite (resurrect) or re-upload the summary we
// just hid = the note reappears / leaks after the user deleted it. Compares by
// canonical STEM (not exact path) so deleting one format variant while a job is
// rewriting the other variant of the SAME note is still caught — otherwise the
// job could resurrect the summary while commit unlinks the audio.
function isSummaryBusy(summaryAbs) {
  const target = summaryStemKey(summaryAbs);
  const candidates = [];
  for (const job of activeReprocessJobs) candidates.push(job.summaryFile);
  if (currentRecordingAppendTarget) candidates.push(currentRecordingAppendTarget);
  if (currentProcessingJob) {
    if (currentProcessingJob.appendTo) candidates.push(currentProcessingJob.appendTo);
    if (currentProcessingJob.summaryFile) candidates.push(currentProcessingJob.summaryFile);
  }
  for (const job of processingQueue) {
    if (job && job.appendTo) candidates.push(job.appendTo);
    if (job && job.summaryFile) candidates.push(job.summaryFile);
  }
  return candidates.some((c) => summaryStemKey(c) === target);
}

// Is a queued or running job about to write (or still working on) this note?
// isSummaryBusy only knows jobs whose note exists from Stop on; Whisper
// recordings and imports have no `summaryFile`, but their note is on disk while
// the job still writes a template report beside it. For deletes only: an edit
// of such a note is safe, since the job no longer rewrites the note itself.
function isJobNote(summaryAbs) {
  const target = summaryStemKey(summaryAbs);
  return [currentProcessingJob, ...processingQueue]
    .filter(Boolean)
    .some((job) => summaryStemKey(job.noteFile || summaryFileForAudio(job.audioFile)) === target);
}

// A trashable meeting file must live directly in an allowed base's output/,
// recordings/, or transcripts/ folder — NOT just anywhere under the broad
// allowed roots. This rejects a crafted meeting whose audio_file points at,
// say, <userData>/config.json (Codex C2): config.json is under an allowed base,
// but its parent dir is not one of the meeting-file folders. realpath-resolving
// both the candidate's parent and each leaf dir closes the symlink gap.
function isAllowedMeetingSource(src, allowedBaseDirs) {
  const leafDirs = [];
  for (const base of allowedBaseDirs) {
    for (const sub of ['output', 'recordings', 'transcripts']) {
      const p = path.join(base, sub);
      let real;
      try {
        real = fs.realpathSync(p);
      } catch (_) {
        real = path.resolve(p);
      }
      leafDirs.push(real);
    }
  }
  const parent = path.dirname(src);
  let realParent;
  try {
    realParent = fs.realpathSync(parent);
  } catch (_) {
    realParent = path.resolve(parent);
  }
  return leafDirs.includes(realParent);
}

// Transfer tracks belong only to the validated summary's immutable stem.
// Neither a receipt nor the renderer can supply a different media directory.
function transferMediaDirectory(outputDir, stem) {
  if (!/^transfer_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(stem ?? '')) return null;
  try {
    const root = path.join(fs.realpathSync(outputDir), '.meeting-transfer');
    const media = path.join(root, stem);
    for (const directory of [root, media]) {
      if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) return null;
    }
    return media;
  } catch (_) { return null; }
}

// No-clobber occupancy test. Uses lstat (NOT existsSync) so a DANGLING symlink
// at the path counts as occupied: existsSync follows the link and returns false
// for a broken target, which would let a renameSync silently REPLACE the symlink
// (and, if it weren't dangling, write THROUGH it out of the sandbox). Any lstat
// success — regular file, dir, symlink, broken symlink — means "occupied".
function pathIsOccupied(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    // Only a genuine "not found" proves the path is free. A transient lstat
    // error (EIO / EACCES / ...) must fail SAFE — treat the path as occupied so
    // we never renameSync over something we couldn't inspect.
    if (err && err.code === 'ENOENT') return false;
    return true;
  }
}

// Remove a hidden summary's `.pending-delete/<id>/` scaffold, then best-effort
// remove the now-empty `.pending-delete/` parent (rmdir fails, harmlessly, if
// another pending delete still occupies it). Keeps output/ tidy between windows.
function removeHiddenScaffold(idDir) {
  try {
    fs.rmSync(idDir, { recursive: true, force: true });
  } catch (_) {}
  try {
    fs.rmdirSync(path.dirname(idDir));
  } catch (_) {}
}

// Where a deleted note's files go once Undo is over: the system trash. Under
// E2E nothing may reach the real trash of the machine running the suite, so
// STENOAI_E2E_TRASH_DIR names a folder that stands in for it (and lists in
// from.txt where each file came from, which is where a restore puts it;
// STENOAI_E2E_TRASH_DELAY_MS makes it slow), and without it the files are
// removed outright.
function trashForDeletedNotes() {
  const standIn = ALLOW_E2E_PATH_SEAMS ? process.env.STENOAI_E2E_TRASH_DIR : undefined;
  if (standIn) {
    return async (file) => {
      const delayMs = Number(process.env.STENOAI_E2E_TRASH_DELAY_MS) || 0;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      fs.mkdirSync(standIn, { recursive: true });
      fs.renameSync(file, path.join(standIn, path.basename(file)));
      fs.appendFileSync(path.join(standIn, 'from.txt'), `${file}\n`);
    };
  }
  if (IS_E2E) return null;
  return (file) => shell.trashItem(file);
}

// To the log file as well: at quit there is no window left for the debug log.
function logDelete(message) {
  processingLog.logLine('app', message);
  sendDebugLog(message);
}

// The media folder of an imported meeting, checked again after the undo window.
function transferMediaStillOwned(entry) {
  return transferMediaDirectory(path.dirname(entry.originalSummaryPath), path.basename(entry.transferMediaDir))
    === entry.transferMediaDir;
}

const noteRemover = createNoteRemover({ fs, trashItem: trashForDeletedNotes(), log: logDelete });
// A deleted note's action cards hold text from it, so a delete that failed
// (a lock, a scanner holding the file) is tried again a few times.
function removeCardsOfDeletedNote(summaryPath, attempt = 1) {
  // A note at that path owns the cards: a newer one the delete left in place,
  // or one made meanwhile. A path that cannot be checked just now is asked
  // again on the next try.
  let done;
  try {
    if (fs.lstatSync(summaryPath, { throwIfNoEntry: false })) return;
    done = removeNoteCards(getUserDataDir(), summaryPath);
  } catch (_) {
    done = false;
  }
  if (done) return;
  if (attempt >= 4) {
    logDelete('delete: action cards of the note stayed behind');
    return;
  }
  setTimeout(() => removeCardsOfDeletedNote(summaryPath, attempt + 1), 10_000 * attempt).unref?.();
}

const deleteCommit = createDeleteCommit({
  fs,
  remover: noteRemover,
  pathIsOccupied,
  log: logDelete,
  // Mirror the deletion into the Obsidian vault (#413) if sync is on. Runs at
  // the single commit choke point so the timer, explicit-dismiss and quit paths
  // all mirror; preserves an externally-edited vault copy (skip + flag) rather
  // than clobbering it.
  onNoteGone: (entry) => {
    try { obsidianSync.removeNoteBySummaryPath(entry.originalSummaryPath); } catch (_) {}
    // Its action cards too, which quote it (the audit log of sent actions stays).
    removeCardsOfDeletedNote(entry.originalSummaryPath);
  },
  mayRemove: (entry, p) => {
    if (!entry.transferMediaDir || path.dirname(p) !== entry.transferMediaDir) return true;
    if (transferMediaStillOwned(entry)) return true;
    console.warn('Commit: retained transfer media after storage revalidation failed:', path.basename(entry.transferMediaDir));
    return false;
  },
  onDone: (entry) => {
    if (entry.transferMediaDir && transferMediaStillOwned(entry)) {
      // Only an empty directory may go; a file that stayed preserves its contents.
      try { fs.rmdirSync(entry.transferMediaDir); } catch (_) {}
    }
    removeHiddenScaffold(entry.hiddenDir);
    pendingDeletes.delete(entry.id);
    if (pendingDeleteBySummary.get(entry.canonicalSummary) === entry.id) {
      pendingDeleteBySummary.delete(entry.canonicalSummary);
    }
    // A later try can end this way, long after the renderer asked last.
    if (entry.state === 'visible' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('note-updated', {
        sessionName: entry.meeting?.session_info?.name,
        summaryFile: entry.summaryFileKey,
        refining: false,
      });
    }
  },
});

// Commit a pending delete: move the note and everything that belongs to it to
// the trash (note-delete-commit.js has the order and why). Steno has no
// rollback after this; the person can still take the files out of the trash.
// Called when the undo window elapses, on an explicit dismiss
// (commit-delete-meeting), and for every entry at a clean quit; each of them
// tries again where an earlier one had to leave the note file. An unknown id is
// done already, unless it is one that failed.
function commitPendingDelete(id) {
  const entry = pendingDeletes.get(id);
  return entry ? deleteCommit.commit(entry) : Promise.resolve(deleteCommit.finishedAs(id));
}

// The undo window ends at quit, so a still-pending delete is committed then. One
// that is not through in time, or on the way into an update (where the exit is
// not held), leaves its note file: the next launch shows that note again rather
// than lose it.
quitHold.register('deleted notes', {
  hasWork: () => pendingDeletes.size > 0,
  finish: () => Promise.all([...pendingDeletes.keys()].map((id) => commitPendingDelete(id))),
});

// What a reload of the window would interrupt now (view-menu.js): the capture
// of a running recording, or the processing view, which also covers a stopped
// recording still handed over to processing and a reprocess run. Null when a
// reload is fine.
function reloadBusyReason() {
  if (systemAudioRecordingActive) return 'recording';
  if (pendingCaptureStop || sysAudioHandoff || isProcessing || processingQueue.length > 0
    || activeReprocessJobs.size > 0) return 'processing';
  return null;
}

// Whether this launch works on a recording (records, hands over, queues or
// processes it), or the delete of its note waits for Undo.
function isRecordingInUse(audioFile) {
  return audioFile === activeSysAudioFilePath
    || Boolean(pendingCaptureStop || sysAudioHandoff)
    || audioFile === currentProcessingJob?.audioFile
    || processingQueue.some((job) => job.audioFile === audioFile)
    || pendingDeleteBySummary.has(canonicalPathForCompare(summaryFileForAudio(audioFile)));
}

// Bring back what the last run left behind: soft-deleted notes and recordings
// that were never processed. Synchronous and run before the window is created:
// a recording start clears the notes draft of its name, which can be the only
// copy of what was typed before a crash, and a delete of this launch must not
// be taken for an interrupted one. Never throws.
function recoverLastRun() {
  // The chosen storage folder, for file validation and for the passes below.
  // Read like the other startup settings, without a backend process. Skipped
  // under E2E, where get_data_dirs() ignores it as well.
  if (!IS_E2E) {
    const storagePath = readConfigFileAtLaunch(configJsonPath())?.storage_path;
    if (typeof storagePath === 'string' && storagePath) {
      _cachedCustomStoragePath = storagePath;
      console.log('Custom storage path loaded:', _cachedCustomStoragePath);
    }
  }

  // Recover any soft-deleted notes whose undo window was cut short by a crash
  // (#234): a hidden summary still under output/.pending-delete/ is renamed back
  // so the note REAPPEARS (fail-safe — a lost window never vanishes a note).
  // Best-effort — a failure here must never block launch. Cross-platform;
  // getUserDataDir() honors STENOAI_USER_DATA_DIR so tests/e2e stay isolated.
  // MUST run AFTER the custom storage path load above: recovery scans every
  // getAllowedBaseDirs() output/ dir, and that list only includes the custom
  // storage path once _cachedCustomStoragePath is set — sweeping earlier would
  // miss a custom-storage user's hidden summaries, leaving a crash-orphaned
  // note invisible (effectively lost) instead of restoring it.
  try {
    recoverPendingDeletesOnLaunch();
  } catch (e) {
    console.warn('pending-delete recovery on launch failed (non-fatal):', e?.message);
  }

  // A recording the app went away from before processing it (quit while
  // recording, quit or crash while it was queued or processed) is still on
  // disk; give each one a note so it is visible and can be processed with
  // Re-transcribe. Nothing is processed automatically: the quit dialog says
  // quitting cancels processing. Same ordering reason as above (custom
  // storage path); synchronous and small (only marker files).
  try {
    pendingRecordings.surfaceUnprocessed({
      recordingsDir: resolveRecordingsDir(),
      summaryFileFor: summaryFileForAudio,
      writeNote: (summaryFile, name, notesText) => {
        fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
        writeInstantPlaceholderNote({
          summaryFile,
          name,
          transcriptText: '',
          isDiarised: false,
          notesText,
          processing: false,
          isLiveTranscript: false,
        });
      },
      // Defensive: nothing can record or process this early, but a
      // recording of this launch (also one between Stop and its hand-over)
      // must never get a note of its own here, nor a note whose delete waits
      // for Undo get one back.
      inUse: (audioFile) => isRecordingInUse(audioFile),
      // The debug panel needs the window, which does not exist yet.
      log: (message) => console.warn(message),
      // A recording that never reached Stop left its typed notes here. Not
      // once a recording of this launch started under that draft's name: the
      // draft may be its own.
      draft: {
        read: (name) => {
          if (isStartedDraft(name)) return null;
          const file = userNotesFilePath(getOutputDir(), name);
          return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null;
        },
        drop: (name) => fs.rmSync(userNotesFilePath(getOutputDir(), name), { force: true }),
      },
    });
  } catch (e) {
    console.warn(`[recovery] unprocessed-recording pass failed: ${e.message}`);
  }
}

// Startup RECOVERY (NON-destructive — replaces the old purge-on-launch). A hidden
// summary still under `output/.pending-delete/<id>/` at launch is from a prior
// session whose undo window was cut short by a crash / force-kill. RENAME it back
// to output/ so the note REAPPEARS — a crash mid-window must never vanish a note,
// only ever un-delete it. Then remove the empty scaffold. Best-effort; never
// blocks launch. If the original path is occupied, LEAVE the hidden copy + log
// (never clobber). Scans every allowed base's output/ (custom storage included).
function recoverPendingDeletesOnLaunch() {
  const outputDirs = new Set();
  for (const base of getAllowedBaseDirs()) {
    outputDirs.add(path.join(base, 'output'));
  }
  for (const outputDir of outputDirs) {
    const pendingRoot = path.join(outputDir, PENDING_DELETE_DIRNAME);
    let rootStat;
    try {
      rootStat = fs.lstatSync(pendingRoot);
    } catch (_) {
      continue; // No `.pending-delete` dir here — nothing to recover.
    }
    if (!rootStat.isDirectory()) {
      console.warn('.pending-delete is not a real directory — skipping recovery:', pendingRoot);
      continue;
    }
    let idDirs;
    try {
      idDirs = fs.readdirSync(pendingRoot);
    } catch (_) {
      continue;
    }
    for (const idDir of idDirs) {
      const idPath = path.join(pendingRoot, idDir);
      try {
        if (!fs.lstatSync(idPath).isDirectory()) continue;
        for (const name of fs.readdirSync(idPath)) {
          const hidden = path.join(idPath, name);
          // Only recover regular files (the only thing we ever hide is a summary).
          if (!fs.lstatSync(hidden).isFile()) continue;
          const original = path.join(outputDir, name);
          // No-clobber (lstat, not existsSync, so a dangling symlink at the
          // destination counts as occupied and is never replaced). The residual
          // TOCTOU between this check and the renameSync is accepted: single-user
          // desktop, synchronous handler, sub-ms window; Node has no atomic
          // rename-no-replace.
          if (pathIsOccupied(original)) {
            console.warn(`Recovery: original occupied, leaving hidden copy: ${hidden}`);
            continue;
          }
          fs.renameSync(hidden, original);
          console.log(`Recovery: restored hidden summary -> ${original}`);
        }
      } catch (e) {
        console.warn(`Recovery: failed for ${idPath} (non-fatal):`, e?.message);
      }
      // Remove the (now hopefully empty) `.pending-delete/<id>` scaffold. rmdir
      // fails loudly-but-caught if a hidden copy was intentionally left behind.
      try {
        fs.rmdirSync(idPath);
      } catch (_) {}
    }
    // Remove the empty `.pending-delete` root.
    try {
      fs.rmdirSync(pendingRoot);
    } catch (_) {}
  }
}

// #377 — harden every BrowserWindow against untrusted navigation. The renderer
// routes all real external links through the `open-external` IPC (shell.openExternal),
// so nothing legitimately relies on window.open or on navigating the window away
// from the bundled renderer. Deny window.open outright, and cancel any full-page
// navigation — the SPA uses in-app routing, so a will-navigate here is a
// foreign/injected navigation, never a real route change. Interactive windows still
// let a genuine http(s) link (a target=_blank "Report an issue", or a link
// inside a note) open in the user's browser instead of silently dying.
function hardenWindow(win, { allowExternalLinks = false } = {}) {
  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    // HTTP(S) only — matches the will-navigate branch below and the established
    // `open-external` IPC policy (no mailto/other schemes; nothing legitimate in
    // the renderer opens a non-http(s) popup). #377 review.
    if (allowExternalLinks && /^https?:/i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event) => {
    // Electron 42: read the target off the event (the positional `url` arg is
    // deprecated). will-navigate only fires on a real document navigation — the
    // SPA's hash routing never reaches here, so anything that does is foreign.
    const url = event.url;
    if (url === wc.getURL()) return; // reload of the exact trusted document is fine
    event.preventDefault();
    if (allowExternalLinks && /^https?:/i.test(url)) {
      shell.openExternal(url);
    }
  });
}

// Windows caption-button overlay (see createWindow). Height matches the
// renderer's 40px MainToolbar; colours are the paper/ink page tokens of each
// theme (globals.css --page / --fg-1), so the buttons sit on the page itself.
const TITLE_BAR_OVERLAY_HEIGHT = 40;
const TITLE_BAR_OVERLAY_COLORS = {
  light: { color: '#FAF9F5', symbolColor: '#1B1B19' },
  dark: { color: '#1A1A18', symbolColor: '#EDEAE0' },
};

// The renderer's theme (stored in its localStorage) is remembered here too, so
// the next launch draws the caption buttons in it from the first frame
// instead of flashing light before the renderer reports a dark theme.
function titleBarThemeFile() {
  return path.join(getUserDataDir(), 'window-theme.json');
}

// A Windows contrast theme overrides the app's colours, as it did with the
// native title bar.
function titleBarOverlay(theme) {
  const colors = nativeTheme.inForcedColorsMode
    ? { color: systemPreferences.getColor('window'), symbolColor: systemPreferences.getColor('window-text') }
    : TITLE_BAR_OVERLAY_COLORS[theme];
  return { ...colors, height: TITLE_BAR_OVERLAY_HEIGHT };
}

let titleBarTheme = null;
function applyTitleBarOverlay() {
  if (process.platform !== 'win32' || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setTitleBarOverlay(titleBarOverlay(titleBarTheme || initialTitleBarTheme()));
  } catch (e) {
    sendDebugLog(`setTitleBarOverlay failed: ${e.message}`);
  }
}
if (process.platform === 'win32') nativeTheme.on('updated', applyTitleBarOverlay);

function initialTitleBarTheme() {
  try {
    const saved = JSON.parse(fs.readFileSync(titleBarThemeFile(), 'utf8')).theme;
    if (saved === 'light' || saved === 'dark') return saved;
  } catch (_) { /* first launch or unreadable: fall back to the OS */ }
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

ipcMain.on('set-title-bar-theme', (event, theme) => {
  if (process.platform !== 'win32') return;
  if (theme !== 'light' && theme !== 'dark') return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || win !== mainWindow) return;
  titleBarTheme = theme;
  applyTitleBarOverlay();
  try {
    fs.writeFileSync(titleBarThemeFile(), JSON.stringify({ theme }));
  } catch (_) { /* cosmetic only */ }
});

// Alt or F10 opens the application menu (Help included) as a popup at the
// window's top-left, where the menu bar used to be.
const windowsMenuKey = createWindowsMenuKey(popupApplicationMenu);

function popupApplicationMenu(win) {
  const menu = Menu.getApplicationMenu();
  if (!menu || win.isDestroyed()) return;
  menu.popup({ window: win, x: 8, y: TITLE_BAR_OVERLAY_HEIGHT });
}

function createWindow(options = {}) {
  rendererShortcutReady = false;

  const windowOpts = {
    width: 1188,
    height: 844,
    minWidth: 1000,
    minHeight: 600,
    // Explicit window/taskbar icon on Windows. Relying on the exe-embedded icon
    // is unreliable (Windows icon cache shows a stale/default icon), so we point
    // at the bundled .ico directly. macOS uses its .icns via the app bundle.
    ...(process.platform === 'win32'
      ? {
          icon: app.isPackaged
            ? path.join(process.resourcesPath, 'icon.ico')
            : path.join(__dirname, 'build', 'icon.ico'),
        }
      : {}),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      // Lets preload.js offer attaching by path; never in a packaged app.
      ...(ALLOW_E2E_PATH_SEAMS ? { additionalArguments: ['--steno-e2e-paths'] } : {}),
      scrollBounce: true,
      // backgroundThrottling is left at its default (true) and toggled at
      // runtime instead — see applyRecordingBackgroundThrottling(). We only
      // disable throttling WHILE recording (renderer-owned capture timers must
      // run full-rate even when the window is hidden), and let a
      // backgrounded-idle app throttle normally so it doesn't burn CPU.
    },
    // Windows/Linux render the Electron application menu as an in-window menu
    // bar (File/Edit/View/…); macOS puts it in the global bar. Hide it off-mac
    // so the app keeps its clean custom-toolbar look (Alt reveals it on
    // Linux; on Windows see windows-menu-key.js).
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#FAF9F5',
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          // React UI renders the macOS traffic lights inside the sidebar's
          // top band rather than floating above a fixed titlebar.
          trafficLightPosition: { x: 18, y: 18 },
        }
      : process.platform === 'win32'
        ? {
            // Frameless like macOS: no native title bar above the app's own
            // toolbar, only the caption buttons drawn over its top-right
            // corner (Window Controls Overlay). The renderer reserves their
            // space via the titlebar-area-* CSS env() values and recolours
            // them on theme changes (set-title-bar-theme).
            titleBarStyle: 'hidden',
            titleBarOverlay: titleBarOverlay(titleBarTheme || initialTitleBarTheme()),
          }
        : {}),
  };
  if (options.bounds && typeof options.bounds.x === 'number') {
    Object.assign(windowOpts, options.bounds);
  }

  mainWindow = windowBuilds.build(() => new BrowserWindow(windowOpts));
  hardenWindow(mainWindow, { allowExternalLinks: true });
  if (process.platform === 'win32') windowsMenuKey.attach(mainWindow);
  const recordingWebContents = mainWindow.webContents;
  recordingWebContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) abandonCaptureForRenderer(recordingWebContents);
  });

  const rendererDist = path.join(__dirname, 'renderer', 'dist', 'index.html');
  const hash = process.env.STENOAI_RENDERER_HASH;
  // loadFile also rejects when nothing is wrong: another navigation superseded
  // the load (ERR_ABORTED), or the window was closed during it (ERR_FAILED).
  // An interface that cannot be loaded at all is a failed start and ends the
  // app, which is what the unhandled rejection did before. Not once a window
  // has loaded: a reopened one that fails must not take running work with it.
  const win = mainWindow;
  let closing = false;
  const onLoadFailure = async (err) => {
    // The rejection arrives while a closing window is still being torn down.
    await new Promise((resolve) => setImmediate(resolve));
    if (isQuitting || closing || win.isDestroyed()) return;
    if (err && (err.code === 'ERR_ABORTED' || err.errno === -3)) return;
    if (!interfaceLoadedOnce) {
      exitAfterFailedStart('renderer load', err);
      return;
    }
    try { console.error('[main] renderer load failed:', err); } catch (_) { /* closed stderr */ }
    sendDebugLog(`Renderer load failed: ${err?.message || err}`);
  };
  win.loadFile(rendererDist, hash ? { hash } : undefined)
    .then(() => { interfaceLoadedOnce = true; }, onLoadFailure)
    .catch(() => { /* reporting the failure failed */ });

  windowReadyToShow = false;
  shortcutHidesFirstShow = launchedByShortcut;

  const showWhenReady = () => {
    // Always mark readiness so activate/focus handlers (which gate on
    // windowReadyToShow) can reveal the window later — even on a login or
    // Shortcuts launch where we skip the initial show. Only the show() itself
    // is suppressed then, so Steno starts in the tray/menu bar; a tray/Dock
    // click then brings it up normally.
    windowReadyToShow = true;
    if (launchedHidden || shortcutHidesFirstShow) {
      return;
    }
    exposeMainWindow({ focus: false });
  };

  mainWindow.once('ready-to-show', () => {
    // A Shortcuts deep link records without showing the window
    // (shortcutHidesFirstShow, read once the interface is ready).
    // Wait until React signals it has mounted. Fall back to showing after
    // 4s in case the signal never arrives.
    const onRendererReady = () => {
      clearTimeout(fallback);
      showWhenReady();
    };
    const fallback = setTimeout(() => {
      ipcMain.removeListener('renderer-ready-to-show', onRendererReady);
      showWhenReady();
    }, 4000);
    ipcMain.once('renderer-ready-to-show', onRendererReady);
    mainWindow.once('closed', () => {
      clearTimeout(fallback);
      ipcMain.removeListener('renderer-ready-to-show', onRendererReady);
    });
  });



  // On macOS, hide to tray instead of destroying (like Slack, Spotify).
  // Elsewhere that is a setting, and only for a window somebody can see: a close
  // that reaches a hidden one comes from the system (an installer, for example)
  // and means Steno itself.
  let hiddenAt = -Infinity;
  mainWindow.on('close', (event) => {
    // The second half of a double click on the close button is the same person.
    const present = mainWindow.isVisible() || mainWindow.isMinimized();
    const shown = present || performance.now() - hiddenAt < 1500;
    if (!isQuitting && (process.platform === 'darwin' || (shown && !quitFlowRunning && keepsRunning()))) {
      event.preventDefault();
      if (present) hiddenAt = performance.now();
      mainWindow.hide();
      return;
    }
    if (process.platform !== 'darwin') askBeforeClosing(event);
    if (!event.defaultPrevented) closing = true;
  });

  // Returning to the window is the strongest "about to record" signal — keep
  // the Parakeet model hot. Throttled + recording-guarded inside rewarmParakeet.
  mainWindow.on('focus', () => rewarmParakeet('window-focus'));

  mainWindow.on('closed', () => {
    abandonCaptureForRenderer(recordingWebContents);
    mainWindow = null;
    rendererShortcutReady = false;
    // Abort any in-flight org SSE streams so they don't keep consuming
    // network/CPU after the renderer is gone.
    if (typeof orgStreamAborters !== 'undefined') {
      for (const ctrl of orgStreamAborters.values()) {
        try { ctrl.abort(); } catch (_) {}
      }
      orgStreamAborters.clear();
    }
    if (pythonProcess) {
      pythonProcess.kill();
    }
  });
}

function getTrayIconPath(recording) {
  // macOS recolours the black template icon for the menu bar; Linux panels show
  // it as is, and most are dark (GNOME's top bar), so Linux gets a light copy
  // with a dark outline for the light ones. Windows keeps the template icon.
  const variant = process.platform === 'linux' ? 'Linux' : 'Template';
  const iconName = recording ? `trayIconRecording${variant}` : `trayIcon${variant}`;
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'assets', `${iconName}.png`);
  }
  return path.join(__dirname, 'assets', `${iconName}.png`);
}

// Which icon the tray shows. Setting it again is not harmless on Linux:
// Electron writes a new file each time and deletes the one before, and GNOME's
// indicator extension, still loading that one, then keeps the old icon.
let trayShowsRecordingIcon = false;

// macOS shows the recording state as a small red dot + timer in the tray title
// (see syncTrayRecordingIndicator), so the icon stays the plain dragonfly
// there. Windows and Linux have no tray title and use the dotted icon.
function wantsRecordingIcon(recording) {
  return recording && process.platform !== 'darwin';
}

function createTray() {
  trayShowsRecordingIcon = wantsRecordingIcon(currentRecordingProcess !== null || systemAudioRecordingActive);
  const icon = nativeImage.createFromPath(getTrayIconPath(trayShowsRecordingIcon));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('Steno');
  // Windows and KDE only pass a left click on, so without this nothing would
  // happen there. Other Linux desktops decide for themselves.
  if (process.platform !== 'darwin') tray.on('click', showAndFocusWindow);

  updateTrayMenu();
}

function updateTrayIcon(recording) {
  if (!tray) {
    syncTrayRecordingIndicator();
    return;
  }
  const showRecordingIcon = wantsRecordingIcon(recording);
  if (showRecordingIcon !== trayShowsRecordingIcon) {
    trayShowsRecordingIcon = showRecordingIcon;
    const icon = nativeImage.createFromPath(getTrayIconPath(showRecordingIcon));
    icon.setTemplateImage(true);
    tray.setImage(icon);
  }
  updateTrayMenu();
}

// Ticks the menu bar timer once a second while recording. Only runs while a
// recording is live, and only on macOS where the tray has a title.
let trayIndicatorTimer = null;

// E2E: the real tray is skipped (no menu bar on CI runners), so a spec opts in
// to this stand-in and reads what the menu bar would show (tray-indicator.t2).
// Gated like the other main-process seams, so a packaged build never has it.
const e2eTrayStandIn = ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_TRAY === '1'
  ? {
      title: '',
      tooltip: '',
      setTitle(title) { this.title = title; },
      setToolTip(tooltip) { this.tooltip = tooltip; },
      isDestroyed: () => false,
    }
  : null;
if (e2eTrayStandIn) {
  globalThis.__stenoE2ETray = () => ({
    title: e2eTrayStandIn.title,
    tooltip: e2eTrayStandIn.tooltip,
    ticking: trayIndicatorTimer !== null,
  });
}

function trayIndicatorTarget() {
  return tray || e2eTrayStandIn;
}

function stopTrayIndicatorTimer() {
  if (trayIndicatorTimer) {
    clearInterval(trayIndicatorTimer);
    trayIndicatorTimer = null;
  }
}

function renderTrayRecordingTitle() {
  const target = trayIndicatorTarget();
  if (!target || target.isDestroyed()) {
    stopTrayIndicatorTimer();
    return;
  }
  const recording = (currentRecordingProcess !== null || systemAudioRecordingActive)
    && Boolean(recordingRuntimeState.startedAtMs);
  target.setTitle(
    buildTrayRecordingTitle({
      recording,
      paused: recordingRuntimeState.isPaused,
      elapsedSeconds: getRecordingElapsedSeconds(),
    }),
    // Fixed-width digits so the menu bar item doesn't jitter every second.
    { fontType: 'monospacedDigit' }
  );
}

function syncTrayRecordingIndicator() {
  const target = trayIndicatorTarget();
  if (!target) {
    stopTrayIndicatorTimer();
    return;
  }
  const recording = currentRecordingProcess !== null || systemAudioRecordingActive;
  target.setToolTip(buildTrayTooltip({ recording, paused: recording && recordingRuntimeState.isPaused }));
  if (process.platform !== 'darwin') return;

  renderTrayRecordingTitle();
  // A paused timer doesn't move, so the tick only runs while actively recording.
  const ticking = recording && Boolean(recordingRuntimeState.startedAtMs) && !recordingRuntimeState.isPaused;
  if (ticking && !trayIndicatorTimer) {
    trayIndicatorTimer = setInterval(renderTrayRecordingTitle, 1000);
  } else if (!ticking) {
    stopTrayIndicatorTimer();
  }
}

function destroyTray() {
  stopTrayIndicatorTimer();
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

function showAndFocusWindow() {
  exposeMainWindow();
}

function updateTrayMenu() {
  // Every recording state change (start, stop, pause, resume) passes through
  // here, so the menu bar indicator follows it without extra call sites.
  syncTrayRecordingIndicator();
  if (!tray) return;
  const isRecording = currentRecordingProcess !== null || systemAudioRecordingActive;

  const appVersion = require('./package.json').version;

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open Steno',
      click: showAndFocusWindow
    },
    // A keyboard-reachable Resume for a paused recording: the "Recording
    // paused" toast is never focusable (#412). Does the same as its button.
    ...(isRecording && recordingRuntimeState.isPaused
      ? [{
          label: 'Resume Recording',
          click: resumeRecordingByHand,
        }]
      : []),
    {
      label: isRecording ? 'Stop Recording' : 'Start Recording',
      click: () => {
        if (mainWindow) {
          mainWindow.webContents.send(isRecording ? 'tray-stop-recording' : 'tray-start-recording');
        }
      }
    },
    {
      label: 'Settings',
      click: () => {
        showAndFocusWindow();
        if (mainWindow) {
          mainWindow.webContents.send('tray-open-settings');
        }
      }
    },
    {
      label: 'Hide Steno',
      click: () => {
        if (mainWindow) mainWindow.hide();
      }
    },
    { type: 'separator' },
    {
      label: `Steno v${appVersion}`,
      enabled: false
    },
    {
      label: 'Report a Bug',
      click: () => {
        shell.openExternal('https://discord.gg/DZ6vcQnxxu');
      }
    },
    { type: 'separator' },
    {
      label: 'Quit Steno',
      click: () => {
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
}

// ── Parakeet warm-up ────────────────────────────────────────────────────
// The backend is stateless, so the model is reloaded once per recording
// subprocess. We pre-load it into the OS page cache at launch and again at
// recording-intent moments — the page cache can be evicted hours after
// launch, which is a big part of "first record is sometimes slow." Re-warming
// on window focus / activate / a renderer hint keeps it hot right before the
// user records. Module-scoped so createWindow's focus handler can reach it.
let lastParakeetWarmupAt = 0;
const PARAKEET_REWARM_THROTTLE_MS = 5 * 60 * 1000;
// Stamped when a live transcription subprocess spawns; logged against
// LIVE_READY to measure real model-load latency in the field.
let parakeetLoadStartedAt = 0;

function spawnParakeetWarmup() {
  try {
    const warmupProc = spawn(getBackendPath(), ['warmup-parakeet'], {
      cwd: getBackendCwd(),
      stdio: 'ignore',
      windowsHide: true,
    });
    warmupProc.unref();
    warmupProc.on('error', (err) => {
      sendDebugLog(`[parakeet-warmup] spawn failed (non-fatal): ${err.message}`);
    });
  } catch (e) {
    sendDebugLog(`[parakeet-warmup] startup error (non-fatal): ${e.message}`);
  }
}

function rewarmParakeet(reason) {
  // No backend subprocesses under E2E — focus/activate/renderer-hint must not
  // spawn a warmup against the temp data dir (keeps the test tiers hermetic).
  if (IS_E2E) return;
  // Cheap in-memory guards first, so a throttled or mid-recording focus event
  // doesn't pay the loadTranscriptionEngine() file read. Don't compete with an
  // active recording — the model is already resident in the recording
  // subprocess, so a re-warm would only duplicate the mmap.
  if (currentRecordingProcess !== null || systemAudioRecordingActive || liveTranscribeProcess) return;
  const now = Date.now();
  if (now - lastParakeetWarmupAt < PARAKEET_REWARM_THROTTLE_MS) return;
  if (loadTranscriptionEngine() !== 'parakeet') return;
  lastParakeetWarmupAt = now;
  sendDebugLog(`[parakeet-warmup] re-warm (${reason})`);
  spawnParakeetWarmup();
}

// Quit stops every backend job, so ask before throwing any of them away
// (quit-confirmation.js). systemAudioRecordingActive is a synchronous flag,
// updated via IPC on each state change; capture is renderer-driven everywhere.
function workQuitWouldStop() {
  return quitConfirmation({
    // A Stop that has not handed its recording over yet is not done either.
    recording: systemAudioRecordingActive || Boolean(pendingCaptureStop),
    isProcessing,
    queueLength: processingQueue.length,
    noteJobs: activeReprocessJobs.size,
    backendJobs: backendJobs.size,
  });
}

const quitDialog = registerQuitDialog({ ipcMain, dialog, getMainWindow: () => mainWindow, exposeMainWindow });
let quitFlowRunning = false;
let meetingTransfer = null; // see meeting-transfer-ipc.js

// Every way out of the app a person can take goes through here first: quitting
// (before-quit) and restarting into an update (install-update, `restart`). Asks
// about work that would be thrown away, and stops and saves a recording.
// Resolves true once the app may go.
async function confirmQuit({ restart = false } = {}) {
  // One quit flow at a time, from the wait for a Stop's handoff and the
  // question to the stop after Stop & quit: a second quit in that span must
  // neither ask again nor skip or cut short that stop.
  if (quitFlowRunning) {
    quitDialog.remind();
    return false;
  }
  quitFlowRunning = true;
  // Whether this flow stopped new runs from starting, and whether it ends with
  // the app going: a flow that ends any other way (Cancel, an error) gives the
  // queue back.
  let held = false;
  let going = false;
  try {
    let agreed = null;
    let waitedFor = null;
    for (;;) {
      // Stop, then quit straight away: the recording is not running any more
      // but not handed over yet either. Wait for that the way Stop & quit
      // does, then ask about the work it queued. A page that hangs never hands
      // over: after the wait that Stop is asked about like a recording.
      while (pendingCaptureStop && pendingCaptureStop !== waitedFor) {
        waitedFor = pendingCaptureStop;
        await Promise.race([
          waitedFor.promise,
          new Promise((resolve) => setTimeout(resolve, QUIT_RECORDING_STOP_TIMEOUT_MS)),
        ]);
      }
      // The question may have been open for long. Work that began since then (a
      // detected meeting, the hotkey, a shortcut) was not part of it.
      const work = workQuitWouldStop();
      if (work && !coversWork(agreed, work)) {
        // Not quitting after all: what a Stop handed over while the question
        // was open runs now (finally below).
        if (!(await quitDialog.ask({ ...work, restart }))) return false;
        agreed = work;
        // Agreed to quit: a Stop that hands a recording over from here on (the
        // wait above included) marks it for the next launch, but no run of it
        // may start.
        if (!backendJobs.quitting) held = true;
        backendJobs.quitting = true;
        continue;
      }
      if (!backendJobs.quitting) held = true;
      backendJobs.quitting = true;
      if (systemAudioRecordingActive) {
        // Stop the way the Stop button does, so the renderer finalises its WebM,
        // flushes the typed notes and hands the recording over (and a Parakeet
        // recording gets its instant note) before the app goes. Bounded: a
        // wedged renderer must not keep the app from quitting; the file is on
        // disk either way (written as it was recorded) and the next launch
        // shows a recording that was never processed (pending-recordings.js).
        try {
          await Promise.race([
            // A Stop pressed while the dialog was open is still handing over.
            stopRecordingUi(mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null)
              .then(() => pendingCaptureStop?.promise),
            new Promise((resolve) => setTimeout(resolve, QUIT_RECORDING_STOP_TIMEOUT_MS)),
          ]);
        } catch (err) {
          sendDebugLog(`[quit] stopping the recording failed: ${err?.message || err}`);
        }
        systemAudioRecordingActive = false;
        updateTrayIcon(false);
        // The yes was for this recording, not for one started from here on.
        agreed = { ...agreed, type: 'processing', jobCount: (agreed.jobCount || 0) + 1 };
      }
      // A package being imported or exported needs no question, only a moment; none starts
      // from here on. Then look again: more work may have begun meanwhile.
      const transfer = meetingTransfer?.whenWritten();
      if (!transfer) break;
      await transfer;
    }
    going = true;
    return true;
  } finally {
    quitFlowRunning = false;
    if (held && !going) {
      backendJobs.quitting = false;
      processNextInQueue();
    }
  }
}

// One function, so quits that arrive during one window's construction ask once.
function quitAgain() {
  app.quit();
}

let spellcheck = null; // see spellcheck.js

// Linux and Windows: whether closing the window leaves Steno running.
function keepsRunning() {
  return readConfigFlag(configJsonPath(), 'keep_running_enabled');
}

// Linux and Windows: closing the window quits the app (window-all-closed), and
// once the window is gone there is nowhere left to ask. So while there is
// something to ask about, or a recording is still being saved, turn the close
// into a quit with the window still open; the quit closes it once it may go.
function askBeforeClosing(event) {
  if (isQuitting) return;
  if (!quitFlowRunning && !workQuitWouldStop() && !meetingTransfer?.isWriting()) return;
  event.preventDefault();
  app.quit();
}

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  meetingTransfer = registerMeetingTransferIpc({
    app, ipcMain, dialog, getMainWindow: () => mainWindow, exposeMainWindow,
    getOutputDir, getUserDataDir, enterStorage: storageGate.enter,
    isStorageReachable: () => !unreachableStorageLocation(),
    isQuitting: () => isQuitting || installingUpdate || backendJobs.quitting,
    isDeletePending: summaryFile => pendingDeleteBySummary.has(canonicalPathForCompare(summaryFile)),
    isBusy: () => currentRecordingProcess !== null || systemAudioRecordingActive || isProcessing || activeReprocessJobs.size > 0,
    readMeeting: readMeetingForTransfer,
    findAudioSource: findMeetingTransferAudio,
    prepareAudio: prepareMeetingTransferAudio,
    makeShareMenu: items => new (require('electron').ShareMenu)(items),
  });
  // A package opened from Finder, Explorer or a Linux file manager arrives as
  // a command-line argument on a cold start (macOS uses open-file once running).
  for (const arg of process.argv.slice(1)) meetingTransfer.openFile(arg, process.cwd());

  ipcMain.on('warmup-parakeet-hint', () => rewarmParakeet('renderer-hint'));
  app.on('select-client-certificate', declineClientCertificate);
  spellcheck = setUpSpellcheck({
    app, isEnabled: () => readConfigFlag(configJsonPath(), 'spellcheck_enabled'),
  });
  app.on('second-instance', (event, argv, workingDirectory) => {
    for (const arg of argv.slice(1)) meetingTransfer.openFile(arg, workingDirectory);
    const shortcutUrl = extractShortcutUrlFromArgv(argv);
    if (shortcutUrl) {
      if (app.isReady()) {
        handleShortcutUrl(shortcutUrl).catch(err => {
          sendDebugLog(`Error handling shortcut URL: ${err.message}`);
        });
      } else {
        launchedByShortcut = true;
        shortcutHidesFirstShow = true;
        pendingShortcutUrls.push(shortcutUrl);
      }
    }

    exposeMainWindow();
  });

  app.on('before-quit', async (event) => {
    // Also for a quit that was already confirmed: see window-builds.js.
    if (windowBuilds.busy) {
      event.preventDefault();
      windowBuilds.whenIdle(quitAgain);
      return;
    }
    // An update's own quit goes through, as in will-quit.
    if (!installingUpdate && quitHold.holdRepeatedQuit(event)) return;
    if (isQuitting) return;
    if (!quitFlowRunning && !workQuitWouldStop() && !meetingTransfer?.isWriting()) {
      isQuitting = true;
      return;
    }
    event.preventDefault();
    if (await confirmQuit()) {
      isQuitting = true;
      app.quit();
    }
  });

  app.on('open-url', (event, incomingUrl) => {
    if (process.platform !== 'darwin') {
      return;
    }

    event.preventDefault();
    sendDebugLog(`Received shortcut URL via open-url: ${sanitizeShortcutUrlForLogs(incomingUrl)}`);

    if (!app.isReady()) {
      launchedByShortcut = true;
      shortcutHidesFirstShow = true;
      pendingShortcutUrls.push(incomingUrl);
      return;
    }

    handleShortcutUrl(incomingUrl).catch(err => {
      sendDebugLog(`Error handling shortcut URL: ${err.message}`);
    });
  });

  app.whenReady().then(async () => {
    // Before any backend call can change config.json or replace a broken one
    // with defaults: whose is the single cloud key of earlier versions? Reads
    // and writes small files only, no keychain.
    try {
      getCloudKeyStore().decideEarlierKeyOwner();
    } catch (e) {
      console.warn('The earlier cloud API key has no owner yet (non-fatal):', e?.message);
    }

    // Resolve whether this launch was an OS login-item auto-launch BEFORE the
    // app_opened event and the first window show below. macOS reports it via
    // wasOpenedAtLogin; Windows carries the `--hidden` arg we registered the
    // login item with.
    // Only treat it as hidden if the setting isn't explicitly off, so a stale
    // OS login item (setting since disabled) doesn't wrongly hide the window.
    try {
      const launchOnLoginEnabled = readConfigFlag(configJsonPath(), 'launch_on_login');
      const openedAtLogin =
        process.platform === 'darwin'
          ? Boolean(app.getLoginItemSettings().wasOpenedAtLogin)
          : process.argv.includes('--hidden');
      launchedHidden = openedAtLogin && launchOnLoginEnabled;
      // Linux only stays hidden where a tray can bring the window back.
      if (launchedHidden && process.platform === 'linux' && !linuxTrayCanShowSteno()) {
        launchedHidden = false;
      }
    } catch (e) {
      console.warn('Failed to resolve login-launch state (non-fatal):', e?.message);
    }

    // Follow the OS system proxy for all main-process HTTP (net.fetch uses the
    // default session). net.fetch alone honours the *session* proxy, but the
    // default session does NOT auto-adopt the Windows system proxy — without
    // this, the org adapter + S3 calls still went direct and failed behind a
    // corporate proxy (verified on a Windows VM: net::ERR_NETWORK_ACCESS_DENIED
    // until the session was pointed at the system proxy). mode:'system' is a
    // no-op on a machine with no proxy configured, so the no-proxy happy path
    // (and the signed macOS build) is unchanged. Best-effort.
    try {
      session.defaultSession.setProxy({ mode: 'system' }).catch((e) => {
        console.warn('setProxy(system) failed (non-fatal):', e?.message);
      });
    } catch (e) {
      console.warn('setProxy(system) threw (non-fatal):', e?.message);
    }

    // Persistent diagnostic log under <userData>/logs (honors
    // STENOAI_USER_DATA_DIR via getUserDataDir, so e2e/tests stay isolated).
    // The startup marker is a stable anchor that separates sessions.
    try {
      processingLog.init({ dir: path.join(getUserDataDir(), 'logs') });
      processingLog.logLine('app', `startup v${app.getVersion()} platform=${process.platform}`);
    } catch (e) {
      console.warn('processing-log init failed (non-fatal):', e?.message);
    }

    // Stable MCP launcher (<userData>/bin/steno-mcp): rewritten only when this
    // app's executable or server path changed, e.g. after a move or update.
    try {
      const launcher = ensureStenoMcpLauncher();
      if (launcher.written) processingLog.logLine('app', 'steno-mcp launcher updated');
    } catch (e) {
      console.warn('steno-mcp launcher write failed (non-fatal):', e?.message);
    }

    // Migrate the pre-safeStorage plaintext ASR credential on every launch,
    // independent of the active engine or whether Settings is opened. The
    // helper encrypts, verifies a decrypt/readback, then asks the backend to
    // remove plaintext only after that succeeds.
    void migrateLegacyOpenAiAsrApiKey();

    // Speaker models cached before the FluidAudio 0.17 upgrade no longer
    // load, and meeting processing never downloads; fetch them again in the
    // background for users who had opted in (see speaker-model-upgrade.js).
    // The shared preparer reports progress to Settings like any download.
    // Off in e2e like the other network-bound startup work: a spec that seeds
    // an old cache against the real sidecar must not start a real download.
    if (!IS_E2E_MOCK_IPC && (!IS_E2E || process.env.STENOAI_E2E_SPEAKER_UPGRADE === '1')) {
      void reprepareSpeakerModelsAfterUpgrade({
        platform: process.platform,
        userDataDir: getUserDataDir(),
        env: process.env,
        checkStatus: () => runSpeakerModelCommand('speaker-model-status'),
        prepare: () => prepareSpeakerModels(),
        onLog: sendDebugLog,
      });
    }

    // Application menu. macOS uses the global menu bar with mac-only roles
    // (services/hide/unhide). Windows/Linux get a slimmer, platform-correct
    // menu — kept (editing accelerators, Settings, Help) but hidden by default
    // via autoHideMenuBar so it doesn't clash with the app's custom toolbar;
    // Alt reveals it (on Windows as a popup, see windows-menu-key.js).
    const settingsItem = {
      label: 'Settings…',
      accelerator: 'CmdOrCtrl+,',
      click: () => {
        showAndFocusWindow();
        if (mainWindow) {
          mainWindow.webContents.send('tray-open-settings');
        }
      }
    };
    const helpSubmenu = {
      role: 'help',
      submenu: [
        { label: 'Learn More', click: () => shell.openExternal('https://github.com/stenolabs/stenoai') },
        { label: 'Report a Bug', click: () => shell.openExternal('https://discord.gg/DZ6vcQnxxu') }
      ]
    };
    // Reload waits while a recording or its processing runs (view-menu.js).
    const viewItem = viewMenuItem({
      label: process.platform === 'darwin' ? 'View' : '&View',
      busy: reloadBusyReason,
      blocked: (reason, win) => {
        dialog.showMessageBox(win, { type: 'info', buttons: ['OK'], ...reloadBlockedMessage(reason) })
          .catch(() => {});
      },
    });
    const appMenu = Menu.buildFromTemplate(
      process.platform === 'darwin'
        ? [
            {
              // Custom appMenu to add Settings… with the conventional ⌘,
              // shortcut (the default `{ role: 'appMenu' }` omits Settings).
              label: app.name,
              submenu: [
                { role: 'about' },
                { type: 'separator' },
                settingsItem,
                { type: 'separator' },
                { role: 'services' },
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit' }
              ]
            },
            { role: 'fileMenu' },
            { role: 'editMenu' },
            viewItem,
            { role: 'windowMenu' },
            helpSubmenu
          ]
        : [
            // Electron gives this role a shortcut on Linux only.
            { label: '&File', submenu: [settingsItem, { type: 'separator' }, { role: 'quit', accelerator: 'CommandOrControl+Q' }] },
            { role: 'editMenu' },
            viewItem,
            { role: 'windowMenu' },
            helpSubmenu
          ]
    );
    Menu.setApplicationMenu(appMenu);

    if (process.platform === 'darwin') {
      try {
        const osVer = process.getSystemVersion();
        const tapOk = isCoreAudioTapSupported();
        sendDebugLog(`[sysaudio] macOS ${osVer} — CoreAudio Tap supported=${tapOk}`);
      } catch (e) {
        sendDebugLog(`[sysaudio] startup probe failed: ${e.message}`);
      }
    }


    // Dev runs otherwise show the default Electron dock icon. Packaged builds
    // already get this icon via electron-builder's `mac.icon` setting.
    if (!app.isPackaged && process.platform === 'darwin' && app.dock) {
      try {
        app.dock.setIcon(path.join(__dirname, 'build', 'icon-dragonfly.icns'));
      } catch (e) {
        console.error('Failed to set dev dock icon:', e.message);
      }
    }

    // Pre-load Parakeet weights in a background subprocess so the first
    // recording's `record --live` / `transcribe-stream` spawn sees the
    // model file already in the OS page cache. Saves ~1 s off the
    // visible "first record after launch" latency. Fire-and-forget —
    // never block window creation on it. Skipped for Whisper users
    // (Parakeet model would be downloading or absent) and gated on
    // model presence by the CLI command itself (no-ops when missing).
    // Skipped under E2E so the mock-IPC (T1) and real-backend (T2) tiers stay
    // hermetic — no stray backend subprocess touching the temp data dir.
    if (!IS_E2E && loadTranscriptionEngine() === 'parakeet') {
      lastParakeetWarmupAt = Date.now();
      spawnParakeetWarmup();
    }

    // Register the global hotkey for toggle recording, unless the user turned
    // it off in Settings. CommandOrControl resolves per-platform (Cmd on
    // macOS, Ctrl on Windows/Linux). Gate on the persisted preference read
    // directly from config.json — absence of the key = ON (back-compat).
    // MUST run before createWindow(): the renderer queries get-record-hotkey
    // on mount and caches { registered }, so registering only after the
    // slow awaits below would report a transient registered:false as a
    // registration failure ("couldn't register" hint, hidden shortcut copy).
    if (recordHotkeyEnabledFromDisk()) {
      const accel = recordHotkeyAccelFromDisk();
      if (applyRecordHotkey(true, accel)) {
        console.log(`Global hotkey registered: ${accel}`);
      } else {
        console.error(`Failed to register global hotkey: ${accel}`);
      }
    } else {
      console.log('Global record hotkey disabled by preference — not registering');
    }

    recoverLastRun();
    // Before the window exists, so no export can be running yet.
    sweepTransferScratch(path.join(getUserDataDir(), 'meeting-transfer'));
    createWindow();
    // Not waited for: the library may be on a network share that hangs.
    void sweepAbandonedImports(getOutputDir());
    if (useLinuxNativeNotifications()) checkNotificationServer({ env: withoutBackendCredentials(process.env) });
    if (!IS_E2E && loadShowMenuBarIconEnabled()) createTray();
    setupAutoUpdater();
    setupAutoMeetingDetector();
    setupCallerId();
    setupDevNotificationTriggers();
    // Pre-meeting heads-up scheduler (calendar-time based). Skipped under E2E —
    // tests drive the show-premeeting-notification IPC seam directly; this would
    // otherwise start a background calendar poll.
    if (!IS_E2E) startPreMeetingScheduler();

    // Hard lock: reconcile ai_provider with the org session once at startup
    // (belt-and-braces for tray-only starts; the sidebar's org-status call
    // triggers the same coalesced reconcile). Fire-and-forget. Skipped under
    // E2E — it spawns the backend, and the test tiers drive provider state via
    // mock IPC (T1) or on-demand IPC handlers (T2), keeping startup hermetic.
    if (!IS_E2E) reconcileAiProviderWithOrgSession().catch(() => {});

    // Auto-pause active recordings when the machine sleeps (lid close etc.)
    // and offer a Resume prompt on wake — see autoPauseForSleep. Processing
    // watchdogs are frozen across the sleep so their deadline can't elapse
    // while the subprocess is suspended — see makeInactivityWatchdog.
    powerMonitor.on('suspend', autoPauseForSleep);
    powerMonitor.on('suspend', freezeInactivityWatchdogsForSleep);
    powerMonitor.on('resume', promptResumeAfterWake);
    powerMonitor.on('resume', thawInactivityWatchdogsAfterWake);
    // Re-evaluate the idle auto-install gate when the machine wakes or the
    // screen unlocks — a downloaded update can then install the moment the
    // user has stepped away, without waiting for the next 60s tick. Cheap and
    // self-guarding (no-ops unless an update is staged). E2E-gated so the test
    // suite never even wires it (belt-and-braces with the gate's own guards).
    if (!IS_E2E) {
      powerMonitor.on('lock-screen', () => { maybeAutoInstallWhenIdle().catch(() => {}); });
      powerMonitor.on('resume', () => { maybeAutoInstallWhenIdle().catch(() => {}); });
    }
    const protocolRegistered = registerShortcutProtocolClient();
    sendDebugLog(`Protocol handler registration (${SHORTCUT_PROTOCOL}): ${protocolRegistered}`);

    // Load hide-dock-icon preference and apply. Skipped under E2E (spawns the
    // backend; the test tiers don't exercise the dock-icon preference).
    if (!IS_E2E && process.platform === 'darwin' && app.dock) {
      try {
        const dockResult = await new Promise((resolve, reject) => {
          const proc = spawn(getBackendPath(), ['get-dock-icon'], {
            cwd: getBackendCwd()
          });
          let stdout = '';
          proc.stdout.on('data', (data) => { stdout += data.toString(); });
          proc.on('close', (code) => {
            if (code === 0) resolve(stdout);
            else reject(new Error(`get-dock-icon exited with code ${code}`));
          });
          proc.on('error', reject);
        });

        const dockConfig = JSON.parse(dockResult.trim());
        if (dockConfig.hide_dock_icon) {
          app.dock.hide();
          console.log('Dock icon hidden (menu bar only mode)');
        }
      } catch (e) {
        console.error('Failed to load dock icon preference:', e.message);
      }
    }

    // Re-apply the OS "launch on login" item on every startup from the
    // persisted preference (config.json read directly — no subprocess). This is
    // what makes the feature default-ON for everyone: new installs default true
    // and existing configs missing the key fall back to true (registering the
    // login item on this launch), while a user who turned it off persists false
    // and stays unregistered. Idempotent; no-op under E2E / dev (see helper).
    //
    // Not on Linux: there the item is registered only when the user chooses it
    // (Setup or Settings), so an upgrade never opts existing users in and a
    // Flatpak does not call the Background portal on every launch.
    try {
      if (process.platform !== 'linux') {
        applyLoginItemSetting(readConfigFlag(configJsonPath(), 'launch_on_login'));
      }
    } catch (e) {
      console.warn('Failed to apply launch-on-login setting at startup:', e?.message);
    }

    // Initialize telemetry and track app open. Tag the launch context so
    // hidden background auto-launches (which fire on every login/reboot) are
    // filterable and don't inflate DAU/funnels — filter hidden=false (or
    // launch_source='user') for a true "engaged open" metric.
    await initTelemetry();
    trackEvent('app_opened', {
      launch_source: launchedHidden ? 'login-item' : 'user',
      hidden: launchedHidden,
    });
    checkForOrphanedRecording();

    // Sweep orphaned live-transcript snapshot temp files (#259). The primary
    // cleanup is the finally-unlink in processNextInQueue, but a quit/crash
    // while a job is still QUEUED never runs it, leaking stenoai-live-*.txt in
    // the temp dir. The processing queue is purely in-memory (`processingQueue`
    // / `currentProcessingJob` are `let` state, and the on-disk
    // `.recording-active` marker holds only a timestamp), so at startup NO job
    // can reference a snapshot — the keep-set is built defensively from live
    // queue state (empty here) to stay correct if requeue-on-restart is ever
    // added. The age guard is what prevents racing a snapshot a concurrent
    // startup path is still enqueuing. Best-effort: never blocks launch.
    try {
      const keepPaths = new Set(
        processingQueue
          .flatMap((job) => [job?.liveTranscriptFile, job?.notesFile])
          .concat(currentProcessingJob?.liveTranscriptFile, currentProcessingJob?.notesFile)
          .filter(Boolean),
      );
      const { deleted } = sweepOrphanedLiveSnapshots({
        tmpDir: os.tmpdir(),
        keepPaths,
      });
      if (deleted.length > 0) {
        sendDebugLog(`Swept ${deleted.length} orphaned live-transcript snapshot(s)`);
      }
    } catch (e) {
      console.warn('Live-snapshot sweep failed (non-fatal):', e?.message);
    }

    // Sweep share-sheet temp files older than a day. This is the ONLY cleanup
    // for that directory: a file handed to ShareMenu must survive as long as the
    // destination holds it (an open Mail draft, an AirDrop transfer waiting to be
    // accepted), and popup() never reports when that ends - so nothing is deleted
    // during a session. See share-temp.js for the full reasoning. Best-effort: an
    // undeletable temp directory must not interrupt a launch.
    try {
      const { deleted } = sweepShareTemp(
        shareTempDir(app.getPath('temp')),
        Date.now(),
        SHARE_TEMP_MAX_AGE_MS,
      );
      if (deleted.length > 0) {
        sendDebugLog(`Swept ${deleted.length} stale share temp file(s)`);
      }
    } catch (e) {
      console.warn('Share temp sweep failed (non-fatal):', e?.message);
    }

    // Load the Obsidian sync config into the engine's cache (so per-note hooks
    // never shell Python) and reconcile any index drift from changes made while
    // the app was closed (#413). After the storage-path + pending-delete steps
    // so getAllowedBaseDirs() is complete. Best-effort — never blocks launch.
    try {
      const [osEnabled, osVault] = await Promise.all([
        runPythonScript('simple_recorder.py', ['get-obsidian-sync'], true),
        runPythonScript('simple_recorder.py', ['get-obsidian-vault-path'], true),
      ]);
      obsidianSync.setCachedConfig({
        enabled: !!JSON.parse(osEnabled.trim()).obsidian_sync_enabled,
        vaultPath: JSON.parse(osVault.trim()).obsidian_vault_path || '',
      });
      // Fire-and-forget: reconcile yields internally, so it must not block the
      // awaited launch sequence.
      obsidianSync.reconcileOnLaunch().catch(() => {});
    } catch (e) {
      console.warn('Obsidian sync init failed (non-fatal):', e?.message);
    }

    // Clear any .import reservation markers orphaned by a crash mid-import. No
    // import is in flight at startup, so a leftover marker is always stale and
    // would otherwise force every future import of that stem to bump to -N.
    // MUST run after the custom storage path is loaded above: resolveRecordingsDir()
    // keys off _cachedCustomStoragePath, so sweeping earlier would scan the
    // default dir and miss a custom-storage user's recordings/ entirely.
    await sweepStaleImportMarkers();

    // Instant-stop recovery: clear any `processing: true` left on a note by an
    // app quit mid-pipeline (the child died with it). No queue is active at
    // startup, so any such flag is stale — leaving it would strand the note
    // "finishing up" forever. MUST run after the custom storage path load above
    // for the same reason as the import sweep: getOutputDir() keys off
    // _cachedCustomStoragePath, so sweeping earlier scans the default output
    // dir and misses a custom-storage user's notes entirely. Deferred off the
    // critical path so the per-note frontmatter scan never delays first paint.
    setImmediate(sweepStuckProcessingFlags);

    if (pendingShortcutUrls.length > 0) {
      const urlsToProcess = [...pendingShortcutUrls];
      pendingShortcutUrls = [];

      for (const shortcutUrl of urlsToProcess) {
        // The app is up by now, possibly recording: a link that cannot be
        // handled is not a failed start.
        try {
          await handleShortcutUrl(shortcutUrl);
        } catch (err) {
          try { console.error('[main] deep link failed:', err); } catch (_) { /* closed stderr */ }
          sendDebugLog(`Deep link failed: ${err?.message || err}`);
        }
      }
    }
  }).catch((err) => exitAfterFailedStart('startup', err));

  // Fallback for launch contexts where deep-link may arrive via argv instead of open-url.
  if (process.platform === 'darwin') {
    const argvShortcutUrl = extractShortcutUrlFromArgv(process.argv);
    if (argvShortcutUrl) {
      pendingShortcutUrls.push(argvShortcutUrl);
      launchedByShortcut = true;
      shortcutHidesFirstShow = true;
    }
  }

  app.on('will-quit', async (event) => {
    // Before the hold below: "Join & take notes" could still be clicked during it.
    closeNativeNotifications();
    // The note editor saves what was typed last as its window closes, and that
    // write may still be running; deleted notes whose undo window ends now (#234)
    // still have to go to the trash. Hold this exit for both, before any teardown:
    // the app quits again once the work has settled, and only that pass runs
    // the rest of this handler. Not on the way into an update, where a
    // cancelled quit could lose the install.
    if (!installingUpdate && quitHold.holdExit(event)) return;
    globalShortcut.unregisterAll();
    destroyTray();
    try { stopMeetingDetection(); } catch (_) {}
    // Local MCP servers (Connect -> Custom MCP server -> Command on this
    // computer): kill each process tree so none outlives the app.
    try { if (mcpActionsService) mcpActionsService.shutdown(); } catch (_) {}
    // Kill Ollama on quit. The process may have been started by Electron or
    // the Python backend — both write ollama.pid in the user-data directory
    // (#658), and only a PID that is still an `ollama serve` of the recorded
    // binary is stopped. killProcessTree tears down ollama's child runner
    // subprocesses too, so they don't orphan on Windows.
    let stoppedOllamaPid = null;
    try {
      const pid = takeOwnedOllamaPid({
        fs: require('fs'),
        path,
        userDataDir: getUserDataDir(),
        platform: process.platform,
        execFileSync: require('child_process').execFileSync,
      });
      if (pid) {
        killProcessTree(pid);
        stoppedOllamaPid = pid;
      }
    } catch (_) {}
    // Also kill if Electron spawned it directly
    if (ollamaPid) {
      if (ollamaPid !== stoppedOllamaPid) killProcessTree(ollamaPid);
      ollamaPid = null;
    }
    // Drain the teardown registry (RFC #327 ground rule 4) BEFORE the async
    // telemetry shutdown — Electron does not await quit handlers, so work after
    // the first await is not a reliable barrier. Synchronous + idempotent;
    // no-op until domains register disposers.
    teardown.drain();
    await shutdownTelemetry();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('activate', () => {
    // macOS can deliver 'activate' before Electron's own 'ready' event fires
    // (e.g. cold launch via Dock). The whenReady().then() path below already
    // creates the initial window once ready, so just no-op here until then -
    // mirrors the same guard already used in the second-instance/open-url
    // handlers above.
    if (!app.isReady()) return;
    // On the way out, waiting for the last writes: no new window for that.
    if (quitHold.isWaiting()) return;
    rewarmParakeet('activate');
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      // Only show if the window has finished its initial load.
      // On first launch, windowReadyToShow is false until React mounts.
      if (windowReadyToShow) {
        exposeMainWindow();
      }
      // Still loading: the window then shows once it is ready.
      shortcutHidesFirstShow = false;
      launchedByShortcut = false;
    } else {
      launchedByShortcut = false;
      createWindow();
    }
  });

  // Renderer/child-process crashes aren't caught by the main-process
  // uncaughtException handler above -- Electron surfaces them here instead.
  // Same telemetry gate, same "code not content" reasoning; see the
  // uncaughtException handler's comment for the capture-reliability caveat.
  app.on('render-process-gone', (_event, _webContents, details) => {
    abandonCaptureForRenderer(_webContents);
    try {
      if (telemetryEnabled && posthogClient && anonymousId) {
        captureSanitizedException(
          posthogClient,
          new Error(`render-process-gone: ${details?.reason || 'unknown'}`),
          anonymousId
        );
      }
    } catch (_) {}
  });

  app.on('child-process-gone', (_event, details) => {
    try {
      if (telemetryEnabled && posthogClient && anonymousId) {
        captureSanitizedException(
          posthogClient,
          new Error(`child-process-gone: ${details?.type || 'unknown'} (${details?.reason || 'unknown'})`),
          anonymousId
        );
      }
    } catch (_) {}
  });
}

// Focus window handler (used by notification click to bring app to foreground)
ipcMain.on('focus-window', () => {
    exposeMainWindow();
});

ipcMain.on('shortcut-renderer-ready', () => {
  // Also covers a first load that a reload superseded (see createWindow).
  interfaceLoadedOnce = true;
  rendererShortcutReady = true;
  flushShortcutQueue();
  if (micMonitorAwaitsRenderer) {
    micMonitorAwaitsRenderer = false;
    startMicMonitor();
  }
});

// Microphone permission handlers.
// systemPreferences.getMediaAccessStatus / askForMediaAccess are macOS-only.
// On Windows and Linux the OS handles mic permission at the WASAPI/ALSA layer
// and there is no programmatic prompt — report 'granted' so the renderer
// stops gating recording on a permission that doesn't exist.
ipcMain.handle('check-microphone-permission', async () => {
  try {
    if (process.platform !== 'darwin') {
      return { success: true, status: 'granted' };
    }
    const status = systemPreferences.getMediaAccessStatus('microphone');
    console.log('Microphone permission status:', status);
    return { success: true, status };
  } catch (error) {
    console.error('Error checking microphone permission:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('request-microphone-permission', async () => {
  try {
    if (process.platform !== 'darwin') {
      return { success: true, granted: true };
    }
    console.log('Requesting microphone permission...');
    const granted = await systemPreferences.askForMediaAccess('microphone');
    console.log('Microphone permission granted:', granted);
    return { success: true, granted };
  } catch (error) {
    console.error('Error requesting microphone permission:', error);
    return { success: false, error: error.message };
  }
});

// Reports whether system-audio capture is available on this OS. Used by
// Settings to disable the toggle on unsupported macOS / non-mac platforms.
ipcMain.handle('get-system-audio-support', async () => {
  try {
    const supported = isSystemAudioSupported();
    // Windows loopback works but is pending hardware verification, so the UI
    // labels it experimental and ships it opt-in (default off).
    const experimental = process.platform === 'win32';
    let osVersion = '';
    if (process.platform === 'darwin') {
      try { osVersion = process.getSystemVersion(); } catch (_) {}
    } else {
      try { osVersion = process.getSystemVersion(); } catch (_) {}
    }
    return {
      success: true,
      supported,
      experimental,
      platform: process.platform,
      osVersion,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Debug functionality handled by side panel now

// Backend communication - always uses bundled stenoai executable
// runPythonScript is provided by createBackendCli(...) wired near the top of
// this file (verbatim body moved to ./backend-cli).

// Recovers a graceful {"success": false, "error": ...} a CLI command printed
// to stdout right before exiting non-zero (see runPythonScript's err.stdout
// above) -- without this, a real "already exists"/"not found" message gets
// discarded in favor of a generic "Python script failed with code 1: <stderr>"
// wrapper that's useless to a human. Falls back to that generic message when
// stdout wasn't valid JSON (an actual crash, not a graceful failure).
function parsePythonFailureJson(error) {
  try {
    const parsed = JSON.parse(error.stdout || '');
    if (parsed && typeof parsed === 'object' && parsed.success === false) return parsed;
  } catch (_) {
    // stdout wasn't JSON -- fall through to the generic error below.
  }
  return { success: false, error: error.message };
}

async function getBackendStatusInternal(silent = true) {
  const result = await runPythonScript('simple_recorder.py', ['status'], silent);
  return { success: true, status: result };
}

async function handleGetStatus() {
  try {
    return await getBackendStatusInternal(true); // Silent mode
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function handleGetNotifications() {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-notifications']);
    const jsonData = JSON.parse(result);

    return {
      success: true,
      ...jsonData
    };
  } catch (error) {
    sendDebugLog(`Error getting notification settings: ${error.message}`);
    return { success: false, error: error.message };
  }
}

async function handleGetPremeetingNotifications() {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-premeeting-notifications']);
    const jsonData = JSON.parse(result);

    return {
      success: true,
      ...jsonData
    };
  } catch (error) {
    sendDebugLog(`Error getting pre-meeting notification settings: ${error.message}`);
    return { success: false, error: error.message };
  }
}

ipcMain.handle('get-status', handleGetStatus);

ipcMain.handle('process-recording', storageGate.work(async (event, audioFile, sessionName) => {
  try {
    // Route imported files through the same processing queue a stopped
    // recording uses, instead of a blocking synchronous run. The import then
    // surfaces as a processing row (badge + auto-refresh on completion) in
    // the meeting list and survives the trigger popover closing, rather than
    // showing no progress until it finishes. addToProcessingQueue spawns
    // process-streaming (already captured by the #224 processing-log via its
    // 'process-streaming' label), serialises behind any in-flight job, and
    // emits 'processing-complete' when done.
    //
    // Security: this handler imports a USER-PICKED file (native dialog OR
    // drag-drop → webUtils.getPathForFile), so — unlike the meeting-file
    // handlers — we deliberately can't require containment in
    // getAllowedBaseDirs: importing an external ~/Desktop/interview.m4a is the
    // whole point. The path is still renderer-supplied, though, so harden the
    // trust boundary: resolve symlinks, then require a REGULAR FILE with a
    // supported audio extension. This rejects directories, device/FIFO/socket
    // special files (copyFile on which could hang or exhaust disk) and non-audio
    // arbitrary-read targets like /etc/passwd — the same constraints the picker
    // dialog filter and drag-drop isAudioFile() already apply upstream, now also
    // enforced where the renderer's trust actually crosses into main.
    if (!audioFile || typeof audioFile !== 'string') {
      return { success: false, error: 'Invalid file path' };
    }
    let realAudioFile;
    try {
      // realpath (not just resolve) follows symlinks to the true target, so the
      // isFile()/extension checks and the copy all act on the same real file.
      realAudioFile = await fs.promises.realpath(path.resolve(audioFile));
      const stat = await fs.promises.stat(realAudioFile);
      if (!stat.isFile()) {
        return { success: false, error: 'Invalid file path' };
      }
    } catch {
      return { success: false, error: 'Audio file not found' };
    }
    const ext = path.extname(realAudioFile).slice(1).toLowerCase();
    if (!IMPORT_AUDIO_EXTENSIONS.includes(ext)) {
      return { success: false, error: 'Unsupported file type' };
    }

    // Taken before the copy: a file put under the original's name while a
    // long copy runs is newer than the retry and stays.
    const retriedAt = Date.now();
    // "Try again" on a failed recording re-imports it from recordings/: the
    // copy carries the work from here on, the typed notes its marker kept
    // included (the failed run's notes snapshot is gone), so once the copy is
    // marked, the original must not also come back as unprocessed at the next
    // launch.
    const recordingsDir = resolveRecordingsDir();
    const inRecordings = path.dirname(realAudioFile)
      === await fs.promises.realpath(recordingsDir).catch(() => path.resolve(recordingsDir));
    // Only a recording that still waits (its marker is there: it failed, or
    // was never processed) is retried. A recording kept in recordings/ and
    // imported again stays where it is whatever happens to its copy.
    const retried = inRecordings && fs.existsSync(pendingRecordings.markerPath(realAudioFile));
    // Each with the time it was retried: a file put under its name later is
    // another recording and stays.
    let retryOf = retried
      ? pendingRecordings.retriedOriginals(realAudioFile)
      : [];
    // Its marker is there but cannot be read just now: which recordings
    // it stands for is not known, so nothing is copied or queued yet.
    if (retryOf === null) {
      return { success: false, error: 'The recording cannot be read just now. Try again in a moment.' };
    }
    if (retried) {
      retryOf = [{ path: realAudioFile, at: retriedAt }, ...retryOf
        .filter((o) => path.dirname(o.path) === path.dirname(realAudioFile) && o.path !== realAudioFile)];
    }
    // Copy the import into our recordings/ dir first: process-streaming
    // unlinks the source after a successful transcribe (keep_recordings
    // defaults off), so queueing the user's original path would delete it.
    const queuedFile = await copyImportIntoRecordings(realAudioFile);
    // Not the ones the user has cleared on the recording's note since.
    const notesText = inRecordings && !pendingRecordings.notesCleared(realAudioFile, summaryFileForAudio(realAudioFile))
      ? pendingRecordings.pendingNotes(realAudioFile) : null;
    let notesFile = null;
    if (typeof notesText === 'string') {
      try {
        notesFile = path.join(os.tmpdir(), `stenoai-notes-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.txt`);
        if (!writePrivateTemp(notesFile, notesText)) throw new Error('could not write the copy');
      } catch (e) {
        notesFile = null;
        sendDebugLog(`[notes] failed to snapshot the notes for Try again: ${e.message}`);
      }
    }
    const copyMarked = addToProcessingQueue(queuedFile, sessionName, notesFile,
      undefined, undefined, undefined, undefined, { retryOf });
    // The original keeps its marker unless the copy's marker holds its notes
    // (none, or the same text): a marker or snapshot that could not be read or
    // written keeps them with the original.
    if (copyMarked && inRecordings && notesText !== undefined
      && pendingRecordings.pendingNotes(queuedFile) === notesText) {
      pendingRecordings.clearPending(realAudioFile);
    }
    return { success: true };
  } catch (error) {
    trackEvent('error_occurred', { error_type: 'process_recording', reason: classifyErrorReason(error) });
    return { success: false, error: error.message };
  }
}));

ipcMain.handle('test-system', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['test']);
    return { success: true, result: result };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Audio/video container formats the backend (librosa/ffmpeg) can decode.
// MUST stay in sync with AUDIO_EXTENSIONS in
// app/renderer/src/hooks/useImportAudio.ts — the picker (here) and drag-drop
// (there) live in different processes, so the list is mirrored rather than
// shared. Keep both edits together.
const IMPORT_AUDIO_EXTENSIONS = [
  'wav', 'mp3', 'm4a', 'aac', 'webm', 'aiff', 'aif', 'flac', 'ogg', 'caf',
  'mp4', 'mov',
];

ipcMain.handle('select-audio-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [
      { name: 'Audio Files', extensions: IMPORT_AUDIO_EXTENSIONS }
    ]
  });

  if (!result.canceled && result.filePaths.length > 0) {
    return { success: true, filePath: result.filePaths[0] };
  }

  return { success: false, error: 'No file selected' };
});

ipcMain.handle('list-meetings', async () => {
  try {
    // A delete that is being finished puts its note file back in place for the
    // moment before it goes to the trash; a scan in that moment still finds it.
    const deletes = new Set(pendingDeletes.values());
    const result = await runPythonScript('simple_recorder.py', ['list-meetings'], true); // Silent mode
    for (const entry of pendingDeletes.values()) deletes.add(entry);
    const leaving = [...deletes].filter((entry) => entry.movedBack
      && (entry.state === 'committing' || entry.state === 'done'));
    const meetings = JSON.parse(result).filter((meeting) => {
      const file = meeting.session_info?.summary_file;
      return !file || !leaving.some((entry) => path.basename(file) === path.basename(entry.originalSummaryPath)
        && canonicalPathForCompare(file) === entry.canonicalSummary);
    });
    return { success: true, meetings };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Parse a legacy .md meeting file into the standard meeting dict. Mirrors
// simple_recorder._parse_meeting_markdown so the detail page can render .md
// meetings without a Python round-trip. Returns the FULL data (transcript
// included) — the size-stripping that list-meetings does is intentionally
// not applied here because the detail page needs the transcript.
async function readReportsSidecar(meetingPath, allowedOutputDirs) {
  // Derive sidecar path: <stem>_summary.(md|json) → <stem>_reports.json
  const ext = path.extname(meetingPath); // '.md' or '.json'
  const base = path.basename(meetingPath, ext); // e.g. '20240101_120000_summary'
  const dir = path.dirname(meetingPath);
  // Strip trailing '_summary' if present (handles both naming conventions)
  const stem = base.endsWith('_summary') ? base.slice(0, -'_summary'.length) : base;
  const sidecarPath = path.join(dir, `${stem}_reports.json`);
  try {
    // Path containment (mirrors get-meeting): the derived '_reports.json' is
    // read directly, so a symlinked sidecar could otherwise escape the allowed
    // output tree. Resolve its REAL path and require it to live under one of the
    // same allowed output dirs the meeting passed. realpath needs the file to
    // exist; a missing sidecar -> caught below -> empty result.
    const realSidecar = await fs.promises.realpath(path.resolve(sidecarPath));
    const allowed = Array.isArray(allowedOutputDirs)
      && allowedOutputDirs.some(b => b && realSidecar.startsWith(b));
    if (!allowed) {
      return { reports: [], active_report: null };
    }
    const raw = await fs.promises.readFile(realSidecar, 'utf-8');
    const data = JSON.parse(raw);
    return {
      reports: Array.isArray(data.reports) ? data.reports : [],
      active_report: data.active_report ?? null,
    };
  } catch {
    return { reports: [], active_report: null };
  }
}

/**
 * Validate a renderer-supplied meeting summary path (symlink-safe containment).
 *
 * Returns { realPath, allowedOutputDirs } when `summaryFile` is a .md/.json that
 * resolves — with symlinks followed — into one of the app's known output/
 * directories, or { error } describing why it was rejected. Extracted from
 * get-meeting so every handler taking a summaryFile applies the SAME check:
 * realpath BOTH the target and each <baseDir>/output before the prefix test, so
 * a symlink planted inside an allowed dir can't escape the allowlist into an
 * arbitrary-file read/write (path.resolve only collapses '..', it does not
 * follow symlinks), while a legitimately symlinked base dir (macOS
 * /tmp -> /private/tmp, which the e2e temp data dir uses) still matches. The
 * output/ scoping + extension gate also stop a renderer-controlled path to some
 * other JSON inside an allowed root from being treated as a meeting file.
 * Callers MUST use the returned realPath downstream (backend CLI args, file
 * reads) rather than the original string, so the thing validated is the thing
 * used. realpath needs the path to exist; a missing target -> denied.
 */
async function validateMeetingFilePath(summaryFile) {
  // Reject non-strings up front: the renderer is untrusted and could pass an
  // object/number, on which `.endsWith` would THROW a TypeError — turning this
  // async function into a rejected promise that an un-try-wrapped `await` (e.g.
  // the query-transcript-stream listener) would surface as an unhandled
  // rejection. Fail closed with the same error shape as any other bad path.
  if (typeof summaryFile !== 'string' || (!summaryFile.endsWith('.json') && !summaryFile.endsWith('.md'))) {
    return { error: 'Invalid file path' };
  }
  let realPath;
  try {
    realPath = await fs.promises.realpath(path.resolve(summaryFile));
  } catch {
    return { error: 'Access denied' };
  }
  const allowedOutputDirs = await Promise.all(
    getAllowedBaseDirs().map(async d => {
      try {
        return (await fs.promises.realpath(path.resolve(d, 'output'))) + path.sep;
      } catch {
        return null; // output dir may not exist yet
      }
    }),
  );
  const allowed = allowedOutputDirs.some(base => base && realPath.startsWith(base));
  if (!allowed) {
    return { error: 'Access denied' };
  }
  return { realPath, allowedOutputDirs };
}

// The transfer exporter reads a stable saved snapshot rather than trusting
// renderer-supplied meeting content or an arbitrary audio path.
async function readMeetingForTransfer(summaryFile) {
  const validated = await validateMeetingFilePath(summaryFile);
  if (validated.error) throw { code: 'unsafe_storage' };
  const handle = await fs.promises.open(validated.realPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(STORE_DOCUMENT_LIMIT)) throw { code: 'unsafe_storage' };
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw { code: 'source_changed' };
    const content = bytes.toString('utf8');
    const meeting = validated.realPath.endsWith('.md')
      ? parseMeetingMarkdown(content, validated.realPath) : JSON.parse(content);
    if (!meeting.session_info) throw { code: 'unsafe_storage' };
    return { realPath: validated.realPath, meeting, fingerprint: require('crypto').createHash('sha256').update(bytes).digest('hex') };
  } finally { await handle.close(); }
}

async function findMeetingTransferAudio(summaryFile) {
  return require('./meeting-transfer-audio').findAudioSource(summaryFile, getAllowedBaseDirs(), IMPORT_AUDIO_EXTENSIONS);
}

async function prepareMeetingTransferAudio(source) {
  const { sourcePath, identity } = source;
  const { privateDirectory } = require('./meeting-transfer-store');
  const { LIMITS } = require('./meeting-transfer-codec');
  const root = await privateDirectory(getUserDataDir(), 'meeting-transfer');
  const scratch = await fs.promises.mkdtemp(path.join(root, 'export-audio-'));
  const cleanup = () => fs.promises.rm(scratch, { recursive: true, force: true });
  try {
    const input = path.join(scratch, 'source' + path.extname(sourcePath));
    // Copy and conversion both land on the user data volume, whatever the
    // destination of the package: keep the free-space reserve there too.
    const spare = async () => {
      const stat = await fs.promises.statfs(scratch, { bigint: true });
      return Number(stat.bavail * stat.bsize) - LIMITS.reserve;
    };
    if (await spare() < Number(identity.size)) throw { code: 'insufficient_space' };
    await copyRegularFile(sourcePath, input, identity);
    const maxBytes = await spare();
    if (maxBytes <= 0) throw { code: 'insufficient_space' };
    const target = path.join(scratch, 'track.caf');
    const backendDir = path.dirname(getBackendPath());
    const candidates = name => [path.join(backendDir, '_internal', name), path.join(backendDir, name)];
    const helperCandidates = candidates('steno-audio-encode');
    if (!app.isPackaged) helperCandidates.push(path.join(__dirname, '..', 'bin', 'steno-audio-encode'));
    const ffmpegName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const ffmpegCandidates = candidates(ffmpegName);
    if (!app.isPackaged) ffmpegCandidates.push(path.join(__dirname, '..', 'bin', ffmpegName));
    const values = await require('./meeting-transfer-audio').convertTransferAudio(input, target, {
      nativeHelper: helperCandidates.find(candidate => fs.existsSync(candidate)),
      ffmpeg: ffmpegCandidates.find(candidate => fs.existsSync(candidate)),
      maxBytes,
      spawnProcess: (...args) => transferJobs.track(spawn(...args)),
    });
    await fs.promises.chmod(target, 0o600);
    const metadata = { ...values, logicalTrackID: 'track-1', kind: 'imported' };
    return { audio: [{ metadata, sourcePath: target }], cleanup };
  } catch (error) { await cleanup(); throw error; }
}

ipcMain.handle('get-meeting', async (_event, summaryFile) => {
  try {
    const validated = await validateMeetingFilePath(summaryFile);
    if (validated.error) {
      return { success: false, error: validated.error };
    }
    const { realPath: realResolved, allowedOutputDirs } = validated;
    const content = await fs.promises.readFile(realResolved, 'utf-8');
    const summaryBase = path.basename(realResolved);
    const summarySuffix = summaryBase.endsWith('_summary.md')
      ? '_summary.md'
      : summaryBase.endsWith('_summary.json')
        ? '_summary.json'
        : null;
    let hasSpeakerSidecar = false;
    if (summarySuffix) {
      const meetingStem = summaryBase.slice(0, -summarySuffix.length);
      const speakerSidecarPath = path.join(path.dirname(realResolved), `${meetingStem}_speakers.json`);
      try {
        hasSpeakerSidecar = (await fs.promises.lstat(speakerSidecarPath)).isFile();
      } catch {
        hasSpeakerSidecar = false;
      }
    }
    if (summaryFile.endsWith('.md')) {
      // Legacy .md meetings are still listed by list-meetings, so their detail
      // pages route through here. Unlike the list payload, the detail page
      // needs the full data INCLUDING the transcript (for the AskBar /
      // TranscriptPanel), so we return everything parseMeetingMarkdown yields.
      const mdMeeting = parseMeetingMarkdown(content, realResolved);
      const mdSidecar = await readReportsSidecar(realResolved, allowedOutputDirs);
      // edited_fields comes LAST in every spread so it is always main's own
      // reading of the sidecar, never a value that happened to be parsed out of
      // the note file. It drives the regenerate guard, so a note that cannot
      // supply one has to arrive as an empty list rather than as undefined -
      // editedFieldNames guarantees that for a missing, corrupt or
      // wrong-versioned sidecar alike.
      return { success: true, meeting: { ...mdMeeting, has_speaker_sidecar: hasSpeakerSidecar, reports: mdSidecar.reports, active_report: mdSidecar.active_report, edited_fields: editedFieldNames(realResolved) } };
    }
    const jsonMeeting = JSON.parse(content);
    const jsonSidecar = await readReportsSidecar(realResolved, allowedOutputDirs);
    return { success: true, meeting: { ...jsonMeeting, has_speaker_sidecar: hasSpeakerSidecar, reports: jsonSidecar.reports, active_report: jsonSidecar.active_report, edited_fields: editedFieldNames(realResolved) } };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('clear-state', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['clear-state']);
    return { success: true, message: result };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('reprocess-meeting', storageGate.work(async (event, summaryFile, regenerateTitle, sessionName, retranscribe) => {
  let errorCode = 'generation_failed';
  let endNoteJob = null;
  // While a re-transcription runs speech recognition and saves the
  // meeting's files (until the backend prints TRANSCRIPTION_COMPLETE, right
  // before the summary), and once recognition failed, nothing that goes
  // wrong is the AI service's: a network error there is the speech model's
  // download or the disk's, a crash or a hang is theirs too. Only the fixed
  // re-transcribe refusals are classified then; anything else keeps the
  // general code.
  let inTranscription = Boolean(retranscribe);
  const RECOGNITION_DONE = 'STENOAI_RECOGNITION_DONE';
  let transcriptionFailed = false;
  const rememberError = (error) => {
    const classified = classifyReprocessError(error);
    if ((inTranscription || transcriptionFailed) && !classified.startsWith('retranscribe_')) return;
    if (classified !== 'generation_failed') errorCode = classified;
  };
  try {
    // Security: symlink-safe containment-check the renderer-supplied summary path
    // before it reaches the backend CLI, and pass the canonical realPath (not the
    // original string) downstream. Event/map keys stay keyed on the original
    // summaryFile — that's UI correlation the renderer matches on, not file access.
    const validated = await validateMeetingFilePath(summaryFile);
    if (validated.error) {
      sendDebugLog(`Reprocess path validation failed: ${validated.error}`);
      return { success: false, error: 'Note generation failed', error_code: errorCode };
    }
    const { realPath } = validated;

    const args = ['reprocess', realPath];
    if (regenerateTitle) args.push('--regenerate-title');
    // Re-transcribe (#266): re-run ASR on the source recording with the current
    // settings before re-summarising. The backend emits HEARTBEAT:transcribe:*
    // during ASR, which the same inactivity watchdog below already resets on.
    if (retranscribe) args.push('--retranscribe');

    sendDebugLog(`🔄 Reprocessing meeting: ${summaryFile}`);
    sendDebugLog(`$ stenoai ${args.join(' ')}`);

    // Surface this reprocess as in-flight on the queue payload so the
    // renderer can show the existing meeting row with a processing badge
    // even when the user navigates away from MeetingDetail mid-reprocess.
    // One entry per job in activeReprocessJobs, so overlapping
    // reprocess calls (e.g. user reprocesses A then navigates and
    // reprocesses B before A finishes) coexist. Removed in the finally
    // block below so a Python crash or spawn error doesn't leave it
    // stuck.
    endNoteJob = beginNoteJob(summaryFile, sessionName);

    const reprocessSecrets = retranscribe
      ? { ...getAiEnv(), ...getTranscriptionEnv() }
      : getAiEnv();
    const reprocessEnv = getBackendEnv(reprocessSecrets);

    await new Promise((resolve, reject) => {
      const proc = backendJobs.track(spawn(getBackendPath(), args, {
        cwd: getBackendCwd(),
        env: reprocessEnv
      }));

      let stderrBuf = '';
      let stderrTail = '';
      // Mirrors the main pipeline: true only if summarization actually ran
      // (STREAM_COMPLETE). "Generate notes" reprocess always summarises; a
      // retranscribe with auto_summarize off wouldn't, so track it rather than
      // assume. Threaded into processing-complete so the renderer fires
      // "Note ready" only when notes exist (#bug2).
      let summarizationCompleted = false;
      let streamFailed = false;

      // Liveness watchdog — see makeInactivityWatchdog. Summary CHUNK:
      // lines (and HEARTBEAT: lines if a retranscribe is ever added here)
      // keep resetting it, so only a genuinely hung process gets killed.
      const watchdog = makeInactivityWatchdog(proc, TRANSCRIBE_INACTIVITY_MS, 'reprocess');

      proc.on('error', (err) => {
        watchdog.clear();
        reject(new Error(`reprocess spawn error: ${err.message}`));
      });

      const stdoutReader = makeLineReader();
      proc.stdout.on('data', (data) => {
        watchdog.reset();
        for (const line of stdoutReader.feed(data)) {
          if (line.startsWith('TRANSCRIPTION_COMPLETE:')) {
            inTranscription = false;
          } else if (line.startsWith('CHUNK:')) {
            try {
              const encoded = line.slice(6);
              const chunk = Buffer.from(encoded, 'base64').toString('utf-8');
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('summary-chunk', { chunk, sessionName, summaryFile });
              }
            } catch (e) { console.log('CHUNK decode error:', e.message); }
          } else if (line.startsWith('TITLE:')) {
            const title = line.slice(6);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-title', { title, sessionName });
            }
          } else if (line === 'STREAM_COMPLETE') {
            summarizationCompleted = true;
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-complete', { success: true, sessionName, summaryFile });
            }
          } else if (line.startsWith('PROGRESS:')) {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('processing-progress', { line, summaryFile });
            }
          } else if (line.startsWith('STREAM_ERROR:')) {
            const errMsg = line.slice('STREAM_ERROR:'.length);
            streamFailed = true;
            rememberError(errMsg);
            if (errMsg.startsWith('Transcription failed: ')) transcriptionFailed = true;
            sendDebugLog(`❌ Reprocess stream error: ${errMsg}`);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-complete', { success: false, sessionName, summaryFile, error_code: errorCode });
            }
          } else if (line.startsWith('ERROR:')) {
            rememberError(line.slice('ERROR:'.length));
            forwardDiagnosticStdout(line, 'reprocess');
          } else {
            // Unclassified stdout: forward only diagnostic markers, drop content.
            forwardDiagnosticStdout(line, 'reprocess');
          }
        }
      });

      proc.stderr.on('data', (data) => {
        watchdog.reset();
        const raw = data.toString();
        const msg = raw.trim();
        if (msg) {
          stderrBuf += msg + '\n';
          sendDebugLog(`STDERR: ${msg}`);
        }
        // What recognition logged (a retried download, a fallback to
        // Whisper) says nothing about a later failure of the notes. The
        // backend marks the end of recognition on stderr itself
        // (simple_recorder.py), since the two pipes are read in no fixed
        // order. Searched in the raw text with the previous chunk's tail, so
        // a marker split between two chunks is found too.
        if (retranscribe) {
          const seen = stderrTail + raw;
          const mark = seen.lastIndexOf(RECOGNITION_DONE);
          if (mark !== -1) {
            const after = seen.slice(mark + RECOGNITION_DONE.length).trim();
            stderrBuf = after ? after + '\n' : '';
          }
          stderrTail = seen.slice(-(RECOGNITION_DONE.length - 1));
        }
      });

      proc.on('close', (code) => {
        watchdog.clear();
        if (code === 0 && !streamFailed && !watchdog.timedOut) {
          console.log(`✅ Completed reprocessing: ${sessionName}`);
          // Reprocess / generate-notes / re-transcribe rewrote the note — mirror
          // it into the vault (#413) if sync is on. Use the canonical realPath
          // (not the renderer alias) so it indexes under the true summary stem.
          try { if (realPath) obsidianSync.syncNoteBySummaryPath(realPath, { regenerated: summarizationCompleted }); } catch (_) {}
          // Look up the saved meeting so the completion event carries meetingData
          // with the note's CURRENT title — reprocess may have generated an LLM
          // title, so `sessionName` here can still be the 'Note' placeholder. The
          // renderer's note-ready notification reads meetingData.session_info.name
          // for its body; without this it falls back to the generic string and
          // the note title never shows. Mirrors the recording-complete path.
          runPythonScript('simple_recorder.py', ['list-meetings'], true)
            .then((meetingsResult) => {
              const allMeetings = JSON.parse(meetingsResult);
              const processedMeeting =
                allMeetings.find((m) => m.session_info?.summary_file === summaryFile) || null;
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('processing-complete', {
                  success: true,
                  sessionName,
                  summaryFile,
                  meetingData: processedMeeting,
                  notesGenerated: summarizationCompleted,
                  message: 'Reprocessing completed successfully'
                });
              }
            })
            .catch((error) => {
              console.error('Error fetching reprocessed meeting:', error);
              // Fall back to firing without meetingData — the note-ready title
              // may be generic, but the note is still in the list + sidebar.
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('processing-complete', {
                  success: true,
                  sessionName,
                  summaryFile,
                  notesGenerated: summarizationCompleted,
                  message: 'Reprocessing completed successfully'
                });
              }
            })
            .finally(() => resolve());
        } else {
          // A STREAM_ERROR is more specific than a generic exit or trailing
          // diagnostic. Keep it through both terminal events and the result.
          if (errorCode === 'generation_failed' && watchdog.timedOut && !inTranscription && !transcriptionFailed) {
            errorCode = 'generation_timeout';
          }
          if (errorCode === 'generation_failed') rememberError(stderrBuf);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('processing-complete', {
              success: false,
              sessionName,
              summaryFile,
              message: `Reprocessing failed (exit ${code})`,
              error_code: errorCode,
            });
          }
          reject(new Error(`reprocess exited with code ${code}: ${stderrBuf.slice(-500)}`));
        }
      });
    });

    sendDebugLog('✅ Meeting reprocessed successfully');
    return { success: true };
  } catch (error) {
    sendDebugLog(`❌ Reprocessing failed: ${error.message}`);
    if (errorCode === 'generation_failed') rememberError(error);
    return { success: false, error: 'Note generation failed', error_code: errorCode };
  } finally {
    endNoteJob?.();
  }
}));

// Re-transcribe availability (#266): report whether the source recording for a
// note still exists on disk, so the renderer can offer "Re-transcribe" only when
// re-running ASR is actually possible (keep-recordings was on). Read-only.
ipcMain.handle('recording-available', async (event, summaryFile) => {
  try {
    // Same containment check the reprocess path uses — the renderer is untrusted.
    const validated = await validateMeetingFilePath(summaryFile);
    if (validated.error) {
      return { success: false, error: validated.error };
    }
    // Derive the recording stem from the note filename: <stem>_summary.{md,json}.
    const base = path.basename(validated.realPath).replace(/\.(md|json)$/, '');
    const stem = base.endsWith('_summary') ? base.slice(0, -'_summary'.length) : base;
    // The recording keeps the note's stem with an arbitrary extension (native
    // .wav, system-audio .webm, imported .m4a/.mp3), so match on stem, not glob.
    const recordingsDir = resolveRecordingsDir();
    let available = false;
    try {
      for (const dirent of fs.readdirSync(recordingsDir, { withFileTypes: true })) {
        // Require a regular file — matches the Python _find_recording_for_stem
        // is_file() check, so a directory named e.g. `<stem>.wav` doesn't offer
        // a re-transcribe that then fails with RETRANSCRIBE_NO_AUDIO (#266).
        if (!dirent.isFile()) continue;
        const name = dirent.name;
        const dot = name.lastIndexOf('.');
        const nameStem = dot > 0 ? name.slice(0, dot) : name;
        if (nameStem === stem) {
          available = true;
          break;
        }
      }
    } catch {
      available = false; // recordings dir may not exist yet
    }
    return { success: true, available };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('generate-report-meeting', storageGate.work(async (event, summaryFile, templateId) => {
  let endNoteJob = null;
  // Security: symlink-safe containment-check the renderer-supplied summary path
  // before ANY use of it — including the sessionName read below, which opens the
  // file directly — and use the canonical realPath downstream. Event/map keys
  // stay keyed on the original summaryFile (UI correlation the renderer matches).
  const validated = await validateMeetingFilePath(summaryFile);
  if (validated.error) {
    return { success: false, error: validated.error };
  }
  const { realPath } = validated;

  // Resolve the sessionName from the meeting JSON so streaming events carry the
  // same key as the reprocess flow (keyed by sessionName, disambiguated by summaryFile).
  let sessionName = null;
  try {
    const fs = require('fs');
    const data = JSON.parse(fs.readFileSync(realPath, 'utf-8'));
    sessionName = data?.session_info?.name || null;
  } catch (_) { /* non-fatal — sessionName stays null */ }

  try {
    const args = ['generate-report', realPath, templateId];

    sendDebugLog(`📄 Generating report for: ${summaryFile} (template: ${templateId})`);
    sendDebugLog(`$ stenoai ${args.join(' ')}`);

    endNoteJob = beginNoteJob(summaryFile, sessionName);

    const aiEnv = getAiEnv();
    const reportEnv = getBackendEnv(aiEnv);

    await new Promise((resolve, reject) => {
      const proc = backendJobs.track(spawn(getBackendPath(), args, {
        cwd: getBackendCwd(),
        env: reportEnv
      }));

      let stderrBuf = '';

      const watchdog = makeInactivityWatchdog(proc, TRANSCRIBE_INACTIVITY_MS, 'generate-report');

      proc.on('error', (err) => {
        watchdog.clear();
        reject(new Error(`generate-report spawn error: ${err.message}`));
      });

      // Buffer across chunk boundaries (matching reprocess/process-streaming),
      // so a CHUNK:<base64 summary> line straddling two data events can't lose
      // its prefix and fall into the diagnostic fallback below.
      const stdoutReader = makeLineReader();
      proc.stdout.on('data', (data) => {
        watchdog.reset();
        for (const line of stdoutReader.feed(data)) {
          if (line.startsWith('CHUNK:')) {
            try {
              const encoded = line.slice(6);
              const chunk = Buffer.from(encoded, 'base64').toString('utf-8');
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('summary-chunk', { chunk, sessionName, summaryFile });
              }
            } catch (e) { console.log('CHUNK decode error:', e.message); }
          } else if (line.startsWith('TITLE:')) {
            const title = line.slice(6);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-title', { title, sessionName });
            }
          } else if (line === 'STREAM_COMPLETE') {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-complete', { success: true, sessionName, summaryFile, report: true });
            }
          } else if (line.startsWith('PROGRESS:')) {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('processing-progress', { line, summaryFile });
            }
          } else if (line.startsWith('STREAM_ERROR:')) {
            const errMsg = line.slice('STREAM_ERROR:'.length);
            sendDebugLog(`❌ Report generation stream error: ${errMsg}`);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-complete', { success: false, sessionName, summaryFile, report: true });
            }
          } else if (line.startsWith('SAVED:')) {
            sendDebugLog(`Report saved: ${line.slice(6).trim()}`);
          } else {
            // Unclassified stdout: forward only diagnostic markers, drop content.
            forwardDiagnosticStdout(line, 'generate-report');
          }
        }
      });

      proc.stderr.on('data', (data) => {
        watchdog.reset();
        const msg = data.toString().trim();
        if (msg) {
          stderrBuf += msg + '\n';
          sendDebugLog(`STDERR: ${msg}`);
        }
      });

      proc.on('close', (code) => {
        watchdog.clear();
        if (code === 0) {
          console.log(`✅ Completed report generation: ${sessionName}`);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('processing-complete', {
              success: true,
              sessionName,
              summaryFile,
              report: true,
              // A report is only ever generated for a note that already has
              // notes, so "notes exist" is true — preserves the pre-existing
              // note-ready behavior and keeps this off the transcript-only
              // "generate notes?" branch (#bug2).
              notesGenerated: true,
              message: 'Report generation completed successfully'
            });
          }
          resolve();
        } else {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('processing-complete', {
              success: false,
              sessionName,
              summaryFile,
              report: true,
              message: `Report generation failed (exit ${code})`,
            });
          }
          reject(new Error(`generate-report exited with code ${code}: ${stderrBuf.slice(-500)}`));
        }
      });
    });

    sendDebugLog('✅ Report generated successfully');
    return { success: true };
  } catch (error) {
    sendDebugLog(`❌ Report generation failed: ${error.message}`);
    return { success: false, error: error.message };
  } finally {
    endNoteJob?.();
  }
}));

ipcMain.handle('set-active-report', async (_e, summaryFile, reportId) => {
  try {
    // Security: symlink-safe containment-check + canonical realPath. The backend's
    // report_store derives a <stem>_reports.json sidecar NEXT TO this path, so the
    // realpath'd, output-scoped path is what must be passed — not the raw string.
    const validated = await validateMeetingFilePath(summaryFile);
    if (validated.error) {
      return { success: false, error: validated.error };
    }
    const out = await runPythonScript('simple_recorder.py', ['set-active-report', validated.realPath, reportId]);
    return JSON.parse(out);
  } catch (error) { return { success: false, error: error.message }; }
});

ipcMain.handle('delete-report', async (_e, summaryFile, reportId) => {
  try {
    // Security: symlink-safe containment-check + canonical realPath. The backend's
    // report_store derives a <stem>_reports.json sidecar NEXT TO this path, so the
    // realpath'd, output-scoped path is what must be passed — not the raw string.
    const validated = await validateMeetingFilePath(summaryFile);
    if (validated.error) {
      return { success: false, error: validated.error };
    }
    const out = await runPythonScript('simple_recorder.py', ['delete-report', validated.realPath, reportId]);
    return JSON.parse(out);
  } catch (error) { return { success: false, error: error.message }; }
});

// Inline report editing: rewrite the BODY of one generated report in the
// <stem>_reports.json sidecar. Done here rather than through a Python CLI
// command because it is an autosave (one spawn per pause in typing would be
// slow) and the edit is a pure string transform (app/report-body.js) that
// keeps the report's frontmatter byte-for-byte and refuses a body that would
// grow a new one. Only this report's `content` (+ `edited_at`) changes.
ipcMain.handle('update-report', noteWrites.track(async (_e, summaryFile, reportId, frontmatter, body) => {
  try {
    const validated = await validateMeetingFilePath(summaryFile);
    if (validated.error) return { success: false, error: validated.error };
    const { realPath, allowedOutputDirs } = validated;
    await e2eNoteSaveDelay();
    // Python appends to this same sidecar when a report generation or a
    // regenerate (#249 backup) finishes; a write here meanwhile would race it.
    if (isSummaryBusy(realPath)) {
      return { success: false, error: 'Steno is still updating this note. Try again when it finishes.' };
    }
    const ext = path.extname(realPath);
    const base = path.basename(realPath, ext);
    const stem = base.endsWith('_summary') ? base.slice(0, -'_summary'.length) : base;
    const sidecarPath = path.join(path.dirname(realPath), `${stem}_reports.json`);
    let realSidecar;
    try {
      realSidecar = await fs.promises.realpath(sidecarPath);
    } catch {
      return { success: false, error: 'This note has no reports.' };
    }
    // Same containment rule as readReportsSidecar: a symlinked sidecar must
    // not let a write escape the output tree.
    if (!allowedOutputDirs.some((b) => b && realSidecar.startsWith(b))) {
      return { success: false, error: 'Access denied' };
    }
    let sidecar;
    try {
      sidecar = JSON.parse(await fs.promises.readFile(realSidecar, 'utf8'));
    } catch {
      return { success: false, error: 'The reports file could not be read.' };
    }
    const result = updateReportInSidecar(sidecar, reportId, frontmatter, body);
    if (!result.ok) return { success: false, error: result.error };
    writeFileAtomicSync(realSidecar, JSON.stringify(result.sidecar, null, 2));
    return { success: true, content: result.content };
  } catch (error) {
    return { success: false, error: error.message };
  }
}));

ipcMain.handle('regen-meeting-title', storageGate.work(async (event, summaryFile, sessionName) => {
  let endNoteJob = null;
  try {
    // Security: symlink-safe containment-check the renderer-supplied summary path
    // and pass the canonical realPath to the backend CLI, not the raw string.
    const validated = await validateMeetingFilePath(summaryFile);
    if (validated.error) {
      return { success: false, error: validated.error };
    }
    const { realPath } = validated;

    // Register this job so isSummaryBusy() sees it: regen-title rewrites the
    // ORIGINAL summary path after a model wait, so a delete during that wait would
    // let the regen resurrect the summary while commit unlinks the hidden copy +
    // ancillaries = a resurrected note with lost audio. Ended in the finally.
    endNoteJob = beginNoteJob(summaryFile, sessionName);

    const aiEnv = getAiEnv();
    const regenEnv = getBackendEnv(aiEnv);

    await new Promise((resolve, reject) => {
      const proc = backendJobs.track(spawn(getBackendPath(), ['regen-title', realPath], {
        cwd: getBackendCwd(),
        env: regenEnv,
      }));

      let stderrBuf = '';
      const procTimeout = setTimeout(() => { proc.kill(); }, 2 * 60 * 1000);

      proc.on('error', (err) => { clearTimeout(procTimeout); reject(new Error(err.message)); });

      proc.stdout.on('data', (data) => {
        data.toString().split('\n').forEach((line) => {
          if (line.startsWith('TITLE:')) {
            const title = line.slice(6);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-title', { title, sessionName });
            }
          }
        });
      });

      proc.stderr.on('data', (data) => { stderrBuf += data.toString(); });

      proc.on('close', (code) => {
        clearTimeout(procTimeout);
        if (code === 0) resolve();
        else reject(new Error(`regen-title exited with code ${code}: ${stderrBuf.slice(-300)}`));
      });
    });

    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    endNoteJob?.();
  }
}));

ipcMain.handle('query-transcript', async (event, summaryFile, question) => {
  try {
    sendDebugLog(`🤖 Querying transcript (${String(question || '').length} chars)`);

    // Security: the renderer is untrusted, so containment-check the summary path
    // (symlink-safe, output/ only) before it reaches the backend, and pass the
    // canonical realPath — not the original string — as the file arg.
    const validated = await validateMeetingFilePath(summaryFile);
    if (validated.error) {
      return { success: false, error: validated.error };
    }

    // Run the query command — getAiEnv supplies the right env for whichever
    // provider is active (cloud key for cloud, adapter url+token for org).
    const env = getAiEnv();
    const result = await runPythonScript('simple_recorder.py', ['query', validated.realPath, '-q', question], false, env);

    // Parse the JSON response
    try {
      const jsonResponse = JSON.parse(result.trim());
      if (jsonResponse.success) {
        sendDebugLog('✅ Query answered successfully');
        trackEvent('ai_query_used', {
          success: true,
          query_length: textLengthBucket(question),
          has_response: Boolean(jsonResponse.answer),
        });
        return { success: true, answer: jsonResponse.answer };
      } else {
        sendDebugLog(`❌ Query failed: ${jsonResponse.error}`);
        trackEvent('ai_query_used', { success: false, query_length: textLengthBucket(question), has_response: false });
        return { success: false, error: jsonResponse.error };
      }
    } catch (parseError) {
      // If parsing fails, check if the result contains any JSON
      const jsonMatch = result.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const jsonResponse = JSON.parse(jsonMatch[0]);
        if (jsonResponse.success) {
          trackEvent('ai_query_used', {
            success: true,
            query_length: textLengthBucket(question),
            has_response: Boolean(jsonResponse.answer),
          });
          return { success: true, answer: jsonResponse.answer };
        } else {
          trackEvent('ai_query_used', { success: false, query_length: textLengthBucket(question), has_response: false });
          return { success: false, error: jsonResponse.error };
        }
      }
      sendDebugLog(`❌ Failed to parse query response: ${parseError.message}`);
      trackEvent('ai_query_used', { success: false, query_length: textLengthBucket(question), has_response: false });
      return { success: false, error: 'Failed to parse AI response' };
    }
  } catch (error) {
    sendDebugLog(`❌ Query failed: ${error.message}`);
    trackEvent('error_occurred', { error_type: 'query_transcript', reason: classifyErrorReason(error) });
    return { success: false, error: error.message };
  }
});

const activeQueryProcs = new Map();
const contextQueries = new Map();
const {
  validateRequest: validateChatRequest, liveSnapshot, runQuery: runChatQuery, chatProviderEnv, aiErrorCode,
  refusal: chatRefusal, queryFailure, httpErrorCode, chatFailure, adapterErrorCode,
} = require('./chat-query');

ipcMain.on('chat-context-stream', async (event, queryId, request) => {
  const sender = event.sender;
  let chunkCount = 0;
  let tracked = false;
  const send = (channel, data) => {
    if (channel === 'query-chunk') chunkCount++;
    if (channel === 'query-done' && !tracked && data.error !== 'Answer stopped.') {
      tracked = true;
      trackEvent('chat_message_sent', {
        success: data.success,
        scope: request?.scope === 'live' || request?.scope === 'meeting' ? 'single_meeting' : 'global',
        query_length: textLengthBucket(typeof request?.question === 'string' ? request.question : ''),
        has_response: chunkCount > 0,
      });
    }
    if (!sender.isDestroyed()) sender.send(channel, { queryId, ...data });
  };
  if (!mainWindow || sender !== mainWindow.webContents || event.senderFrame !== sender.mainFrame) return;
  if (typeof queryId !== 'string' || !queryId || queryId.length > 256 || contextQueries.has(queryId)) return;
  // A new question in a conversation supersedes the action cards an earlier
  // turn of that conversation is still waiting on: they are declined and the
  // turn ends, so a card nobody answers never holds a query slot. Checked
  // before the cap so the slot it held is free for this question.
  const sessionId = typeof request?.sessionId === 'string' && request.sessionId.length <= 128 ? request.sessionId : null;
  if (sessionId) {
    for (const other of contextQueries.values()) {
      if (other.sender === sender && other.sessionId === sessionId && other.agent?.pending.size) other.agent.supersede();
    }
  }
  if (contextQueries.size >= 4) {
    send('query-done', { success: false, error: 'Wait for another answer to finish.' });
    return;
  }
  let cancelled = false;
  const entry = { sender, sessionId, cancel: () => { cancelled = true; } };
  contextQueries.set(queryId, entry);
  const onDestroyed = () => entry.cancel();
  sender.once('destroyed', onDestroyed);
  const cleanup = () => {
    contextQueries.delete(queryId);
    if (!sender.isDestroyed()) sender.removeListener('destroyed', onDestroyed);
  };
  try {
    const payload = validateChatRequest(request);
    // One environment for the whole answer, its plain-chat fallback included:
    // it names the AI service the question was asked for.
    const env = getChatEnv();
    if (payload.scope === 'live') {
      if (!systemAudioRecordingActive || request.recordingId !== String(recordingRuntimeState.startedAtMs)
          || !recordingRuntimeState.startedAtMs) throw chatRefusal('This recording is no longer active.');
      payload.transcript = liveSnapshot(liveTranscriptState);
      // A continued recording can start after a cold launch, with no in-memory
      // prior segments. Read its saved transcript via the validated note path.
      if (currentRecordingAppendTarget) {
        payload.file = currentRecordingAppendTarget;
        payload.transcript = liveSnapshot({ segments: liveTranscriptState.segments });
      }
    } else if (payload.scope === 'meeting') {
      const validated = await validateMeetingFilePath(request.file);
      if (validated.error) throw chatRefusal('This meeting is unavailable.');
      payload.file = validated.realPath;
    }
    // Documents attached to the conversation: the renderer sends ids, main
    // resolves them to the stored text files (chat-attachments.js), and the
    // backend fits them into the prompt.
    if (payload.attachments) {
      payload.attachments = chatAttachments.resolveAttachments(chatAttachmentsDir(), payload.attachments);
      if (!payload.attachments.length) delete payload.attachments;
    }
    if (cancelled || sender.isDestroyed()) { cleanup(); return; }
    const runPlain = () => {
      const query = runChatQuery({
        spawn,
        backend: getBackendPath(), env, cwd: getBackendCwd(),
        payload, send, onFinish: cleanup,
      });
      entry.cancel = query.cancel;
    };
    // With an enabled actions connection and a tool-capable model, chat runs
    // as an agent (chat-agent.js); otherwise exactly as before.
    const agentTools = await prepareChatAgentTools(payload, send);
    if (cancelled || sender.isDestroyed()) { cleanup(); return; }
    if (agentTools) runChatAgent({ queryId, payload, tools: agentTools, env, entry, send, cleanup, runPlain });
    else runPlain();
  } catch (error) {
    if (!cancelled) send('query-done', queryFailure(error));
    cleanup();
  }
});

// ── Chat as an agent (chat-agent.js) ────────────────────────────────────
const chatAgent = require('./chat-agent');
const CHAT_AGENT_ERROR = 'Unable to answer. Check your AI provider and try again.';

/** The tools for this chat turn, or null to keep plain chat. */
async function prepareChatAgentTools(payload, send = () => {}) {
  try {
    const cfg = readConfigFile(configJsonPath());
    if (!chatAgent.toolCallingSupport(cfg)) {
      // Plain chat, but say so when the user evidently wanted an app action.
      const tools = await getMcpActionsService().chatToolset({ simpleOnly: true }).catch(() => []);
      const step = chatAgent.toolsUnavailableStep({
        question: payload.question,
        connectionNames: tools.map((t) => t.connectionName),
        model: typeof cfg.model === 'string' ? cfg.model : '',
      });
      if (step) send('query-tool-step', { step });
      return null;
    }
    const connectionTools = await getMcpActionsService().chatToolset({ simpleOnly: chatAgent.prefersSimpleActions(cfg) });
    if (!connectionTools.length) return null;
    return chatAgent.buildAgentTools({ connectionTools, steno: payload.scope !== 'general' });
  } catch (e) {
    sendDebugLog(`[chat-agent] tools unavailable: ${e?.code || e?.name || 'error'}`);
    return null;
  }
}

function runChatAgent({ queryId, payload, tools, env, entry, send, cleanup, runPlain }) {
  const spawn = require('child_process').spawn;
  const service = getMcpActionsService();
  const chatKey = `chat-${crypto.createHash('sha256').update(String(queryId)).digest('hex').slice(0, 24)}`;
  const procs = new Set();
  let cancelled = false;
  let finished = false;
  let answered = false;
  // The cards this turn is waiting on. One left unanswered is declined after
  // PENDING_CARD_TIMEOUT_MS (and closed in the chat), so the turn ends instead
  // of holding a query slot for good.
  const pending = chatAgent.createPendingCards({
    onDecline: (cardId, reason) => {
      if (reason === 'finished') return;
      service.dismiss(chatKey, cardId).then((cards) => {
        const after = cards.find((c) => c.id === cardId);
        if (after && !entry.sender.isDestroyed()) send('query-action-card', { card: after });
      }).catch(() => {});
    },
  });
  const finish = (success, error, errorCode) => {
    if (finished) return;
    finished = true;
    pending.declineAll('finished');
    send('query-done', { success, ...(error ? { error } : {}), ...(error && errorCode ? { errorCode } : {}) });
    cleanup();
  };
  const stop = (reason) => {
    cancelled = true;
    for (const p of procs) { try { p.kill(); } catch (_) {} }
    if (reason === 'superseded') pending.declineAll('superseded');
    // Superseded with an answer already on screen: that answer stands.
    if (reason === 'superseded' && answered) finish(true);
    else finish(false, 'Answer stopped.');
  };
  entry.agent = {
    chatKey,
    pending,
    service,
    // A newer question in the same conversation while this turn waits on a card.
    supersede: () => { if (!finished && pending.size) stop('superseded'); },
  };
  entry.cancel = () => stop('cancelled');
  const backend = (command, body, prefix, errorPrefix, stream = {}) => chatAgent.runBackendJson({
    spawn, backend: getBackendPath(), command, env, cwd: getBackendCwd(), payload: body, prefix, errorPrefix, ...stream,
    onProc: (p) => { procs.add(p); p.on('close', () => procs.delete(p)); },
  });
  let firstStep = true;
  const step = async (body, onText) => {
    try {
      return await backend('chat-agent-step', body, 'CHAT_AGENT:', 'CHAT_AGENT_ERROR:', {
        deltaPrefix: 'CHAT_AGENT_DELTA:', onDelta: onText,
        stepPrefix: 'CHAT_STEP:',
        onStep: (step) => { if (step && step.source === 'context') send('query-tool-step', { step }); },
      });
    } catch (e) {
      // The first call failing before any text (a custom endpoint or model
      // that rejects tools, a provider hiccup) falls back to plain chat:
      // behave exactly as today.
      if (firstStep && !answered) e.fallback = true;
      throw e;
    } finally {
      firstStep = false;
    }
  };
  const runRead = async (tool, args) => {
    if (tool.kind === 'steno') {
      const folder = payload.scope === 'notes' && typeof payload.folder === 'string' ? payload.folder : null;
      const result = await backend('chat-tool', { name: tool.tool, arguments: args, folder }, 'CHAT_TOOL:', 'CHAT_TOOL_ERROR:');
      return { text: JSON.stringify(result) };
    }
    return service.callReadTool(tool.connectionId, tool.tool, args);
  };
  const proposeWrite = async (tool, args) => {
    const proposed = await service.proposeChatAction(chatKey, { connectionId: tool.connectionId, tool: tool.tool, arguments: args, simple: tool.simple });
    if (proposed.rejected) return { status: 'rejected', missing: proposed.missing };
    if (cancelled) return { status: 'declined' };
    send('query-action-card', { card: proposed.card });
    // "Always allow" for this app: the service already ran it. Done feeds the
    // model straight away; a failure keeps the card open to retry or dismiss,
    // exactly as a failed Approve does.
    if (proposed.auto && proposed.card.status === 'done') {
      const card = proposed.card;
      return { status: 'done', auto: true, text: [card.result?.text, card.result?.link].filter(Boolean).join('\n') };
    }
    return pending.wait(proposed.card.id);
  };
  const emit = (kind, data) => {
    if (kind === 'text') {
      answered = true;
      send('query-chunk', { chunk: data });
    } else if (kind === 'step') {
      send('query-tool-step', { step: data });
    }
  };
  chatAgent.runAgentTurn({
    request: payload, tools, step, runRead, proposeWrite, emit, isCancelled: () => cancelled,
  }).then(() => {
    if (answered) finish(true);
    else finish(false, CHAT_AGENT_ERROR, 'unknown');
  }).catch((e) => {
    if (cancelled || finished) return;
    if (e?.fallback) {
      sendDebugLog(`[chat-agent] falling back to plain chat (${e.code || 'error'})`);
      entry.agent = null;
      runPlain();
      return;
    }
    sendDebugLog(`[chat-agent] turn failed (${e?.code || e?.name || 'error'})`);
    // CHAT_AGENT_ERROR:<code> carries a stable src/ai_errors.py code (or the
    // historical 'failed' / 'tools-unsupported', which map to 'unknown').
    finish(false, CHAT_AGENT_ERROR, aiErrorCode(e?.code));
  });
}

/** The pending in-chat action card `cardId` of a live agent turn, for its own window. */
function chatAgentFor(event, queryId, cardId) {
  const entry = contextQueries.get(queryId);
  if (!entry || !entry.agent || entry.sender !== event.sender) return null;
  if (typeof cardId !== 'string' || !entry.agent.pending.has(cardId)) return null;
  return { entry, agent: entry.agent };
}

function chatActionFailure(e) {
  if (e && e.name === 'ActionError') {
    return { success: false, error_code: e.code, error: e.message, ...(e.validationErrors ? { validationErrors: e.validationErrors } : {}) };
  }
  return { success: false, error_code: 'error', error: 'Something went wrong' };
}

// Approve an action card the chat agent paused on: the same approve() as a
// note's cards (schema validation, org policy, audit). A failure keeps the
// card open so the user can retry or dismiss; success feeds the result back.
// options.alwaysAllow marks the connection "Always allow" as well.
ipcMain.handle('chat-action-approve', async (event, queryId, cardId, args, options) => {
  const found = chatAgentFor(event, queryId, cardId);
  if (!found) return { success: false, error_code: 'not-found', error: 'This action is no longer waiting for approval' };
  if (!args || typeof args !== 'object' || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args)) > 256 * 1024) {
    return { success: false, error_code: 'invalid-arguments', error: 'Arguments must be an object' };
  }
  const alwaysAllow = Boolean(options && typeof options === 'object' && options.alwaysAllow === true);
  const { entry, agent } = found;
  try {
    const card = await agent.service.approve(agent.chatKey, cardId, args, { alwaysAllow });
    if (!entry.sender.isDestroyed()) entry.sender.send('query-action-card', { queryId, card });
    if (card.status === 'done') {
      agent.pending.settle(cardId, { status: 'done', text: [card.result?.text, card.result?.link].filter(Boolean).join('\n') });
    }
    return { success: true, card };
  } catch (e) {
    return chatActionFailure(e);
  }
});

ipcMain.handle('chat-action-dismiss', async (event, queryId, cardId) => {
  const found = chatAgentFor(event, queryId, cardId);
  if (!found) return { success: false, error_code: 'not-found', error: 'This action is no longer waiting for approval' };
  const { entry, agent } = found;
  try {
    const cards = await agent.service.getCards(agent.chatKey);
    const before = cards.find((c) => c.id === cardId);
    const after = (await agent.service.dismiss(agent.chatKey, cardId)).find((c) => c.id === cardId);
    if (after && !entry.sender.isDestroyed()) entry.sender.send('query-action-card', { queryId, card: after });
    // Dismissing after a failed attempt tells the model it failed, not that
    // the user said no.
    agent.pending.settle(cardId, before?.status === 'failed'
      ? { status: 'failed', text: before.result?.detail || before.result?.text || '' }
      : { status: 'declined' });
    return { success: true, card: after };
  } catch (e) {
    return chatActionFailure(e);
  }
});

// Cancellation intent for streaming queries that are still in their pre-spawn
// async window. query-transcript-stream now `await`s validateMeetingFilePath
// BEFORE it registers a killable proc in activeQueryProcs, so a query-cancel
// (or sender-destroy) arriving during that await would otherwise be LOST — the
// cancel finds nothing to kill, then the backend spawns uncancellable. Each
// in-flight validation registers a setter here keyed by queryId; query-cancel
// invokes it to flip the handler's `cancelled` flag, and the handler checks
// that flag on every exit path so it never spawns-then-orphans a proc.
const pendingQueryCancels = new Map();

ipcMain.on('query-cancel', (_event, queryId) => {
  const contextQuery = contextQueries.get(queryId);
  if (contextQuery) {
    if (contextQuery.sender === _event.sender) contextQuery.cancel();
    return;
  }
  const proc = activeQueryProcs.get(queryId);
  if (proc) {
    console.log(`[QUERY] Cancelling queryId=${queryId}`);
    proc.kill();
    activeQueryProcs.delete(queryId);
  }
  // Cancel a stream that's still validating (pre-spawn): flip its flag so the
  // handler bails out instead of spawning after the await resolves.
  const pending = pendingQueryCancels.get(queryId);
  if (pending) {
    console.log(`[QUERY] Cancelling pre-spawn queryId=${queryId}`);
    pending();
    pendingQueryCancels.delete(queryId);
  }
  // Org-chat streams use AbortController instead of a child process; share
  // the same query-cancel channel so the renderer doesn't have to know which
  // backend a given streamId belongs to.
  const ctrl = orgStreamAborters.get(queryId);
  if (ctrl) {
    console.log(`[ORG] Cancelling streamId=${queryId}`);
    try { ctrl.abort(); } catch (_) {}
    orgStreamAborters.delete(queryId);
  }
});

ipcMain.on('query-transcript-stream', async (event, queryId, summaryFile, question) => {
  if (typeof question !== 'string') {
    if (!event.sender.isDestroyed()) {
      event.sender.send('query-done', { queryId, success: false, error: 'Invalid question' });
    }
    return;
  }
  console.log(`[QUERY] IPC received: question_len=${question.length} file="${summaryFile}"`);
  sendDebugLog(`🤖 Streaming query (${question.length} chars)`);
  const env = getBackendEnv(getAiEnv());

  // chat_message_sent restores visibility into single-meeting chat (dormant
  // since the old bare-ping ai_query_used stopped being reachable once chat
  // moved to this streaming IPC). Guarded by `tracked` because this handler
  // has multiple exit paths (line-based STREAM_COMPLETE/ERROR, the close
  // handler's buf-remainder fallback, and non-zero exit code) that can each
  // fire for the same logical query -- fire the analytics event exactly once.
  let tracked = false;
  let chunkCount = 0;
  const trackChatOnce = (success) => {
    if (tracked) return;
    tracked = true;
    trackEvent('chat_message_sent', {
      success,
      scope: 'single_meeting',
      query_length: textLengthBucket(question),
      has_response: chunkCount > 0,
    });
  };

  // Security: the renderer is untrusted, so containment-check the summary path
  // (symlink-safe, output/ only) BEFORE spawning the backend, and spawn with the
  // canonical realPath. The handler is async only to await this check — the spawn
  // still happens synchronously afterwards. The console.log/debug lines above may
  // keep logging the original string (a label); the spawn arg must be the realPath.
  //
  // Cancel-race guard: because we now `await` BEFORE registering a killable proc
  // in activeQueryProcs, a query-cancel during the await would be lost. Register
  // cancellation intent via pendingQueryCancels (see the query-cancel handler)
  // and honour the flag on every exit path so a cancel that lands mid-validation
  // aborts the query instead of spawning an uncancellable backend.
  let cancelled = false;
  pendingQueryCancels.set(queryId, () => { cancelled = true; });

  // Send query-done only if the renderer is still alive — event.sender.send
  // throws "Object has been destroyed" once the sender is gone. The try/catch is
  // belt-and-suspenders: isDestroyed() + send() run in the same synchronous tick
  // (no yield between them), but send can still throw for other reasons (e.g. the
  // frame went away), and a failure to notify must never crash the main process.
  const sendDone = (payload) => {
    try {
      if (!event.sender.isDestroyed()) event.sender.send('query-done', { queryId, ...payload });
    } catch (_) { /* renderer gone — nothing to notify */ }
  };
  // The renderer can also be destroyed DURING the pre-spawn await (window closed
  // or navigated away). The `destroyed` listener below is only wired up AFTER
  // spawn, and `.once('destroyed')` never fires for an event that already
  // happened — so a destroy mid-validation would spawn an orphaned, unobserved
  // backend. Treat "sender gone while validating" the same as a cancel: bail on
  // every pre-spawn exit path, and re-check immediately after spawn.
  const aborted = () => cancelled || event.sender.isDestroyed();

  let validated;
  try {
    validated = await validateMeetingFilePath(summaryFile);
  } catch {
    // Defense-in-depth: validateMeetingFilePath is fail-closed and shouldn't
    // throw, but if it ever does (e.g. a future refactor), don't let it become
    // an unhandled rejection.
    pendingQueryCancels.delete(queryId);
    sendDone({ success: false, error: 'Invalid file path' });
    trackChatOnce(false);
    return;
  }
  pendingQueryCancels.delete(queryId);

  if (validated.error) {
    sendDone({ success: false, error: validated.error });
    trackChatOnce(false);
    return;
  }
  if (aborted()) {
    // A cancel landed, or the renderer went away, while we were validating —
    // bail out before spawning an uncancellable / orphaned backend. A cancelled
    // query is not a completed "message sent", so (like the killed-proc close
    // path, code === null) it is deliberately left untracked.
    sendDone({ success: false, error: 'Cancelled' });
    return;
  }

  let proc;
  try {
    const backendPath = getBackendPath();
    proc = spawn(backendPath, ['query-streaming', validated.realPath, '-q', question], {
      env,
      cwd: getBackendCwd(),
    });
  } catch (err) {
    sendDone({ success: false, error: err.message });
    trackChatOnce(false);
    return;
  }

  activeQueryProcs.set(queryId, proc);
  // Belt-and-suspenders: a cancel or a sender-destroy could have flipped the
  // abort condition between the pre-spawn check and here. If the query is no
  // longer wanted, kill the freshly-spawned proc immediately so it can't be
  // orphaned (the pendingQueryCancels entry is already gone, and a destroy that
  // already fired won't reach the `destroyed` listener wired up below).
  if (aborted()) {
    proc.kill();
    activeQueryProcs.delete(queryId);
    sendDone({ success: false, error: 'Cancelled' });
    return;
  }
  // Kill the spawned proc if the renderer sender goes away before the query
  // finishes. Keep a reference so we can remove the listener on normal close
  // (otherwise repeated queries on a long-lived sender leak one-time listeners).
  const onSenderDestroyed = () => {
    if (activeQueryProcs.has(queryId)) {
      proc.kill();
      activeQueryProcs.delete(queryId);
    }
  };
  event.sender.once('destroyed', onSenderDestroyed);
  let buf = '';
  proc.stdout.on('data', (data) => {
    buf += data.toString();
    // Split on CRLF or LF: the backend's stdout is \r\n on Windows, and an exact
    // match below (=== 'STREAM_COMPLETE') would otherwise miss the trailing \r.
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      if (line.startsWith('CHAT_CHUNK:') || line.startsWith('CHUNK:')) {
        const prefixLen = line.startsWith('CHAT_CHUNK:') ? 11 : 6;
        try {
          const chunk = Buffer.from(line.slice(prefixLen), 'base64').toString('utf-8');
          chunkCount++;
          if (chunkCount === 1) console.log(`[QUERY] First chunk received (queryId=${queryId})`);
          if (!event.sender.isDestroyed()) event.sender.send('query-chunk', { queryId, chunk });
          else {
            console.log(`[QUERY] Sender destroyed, killing process queryId=${queryId}`);
            proc.kill();
            activeQueryProcs.delete(queryId);
          }
        } catch (e) { console.log(`[QUERY] Chunk decode error: ${e.message}`); }
      } else if (line === 'CHAT_STREAM_COMPLETE' || line === 'STREAM_COMPLETE') {
        console.log(`[QUERY] STREAM_COMPLETE received, ${chunkCount} chunks sent`);
        if (!event.sender.isDestroyed()) event.sender.send('query-done', { queryId, success: true });
        else console.log(`[QUERY] Sender destroyed at STREAM_COMPLETE`);
        trackChatOnce(true);
      } else if (line.startsWith('CHAT_STREAM_ERROR:') || line.startsWith('STREAM_ERROR:')) {
        const errMsg = line.startsWith('CHAT_STREAM_ERROR:') ? line.slice(18) : line.slice(13);
        console.log(`[QUERY] STREAM_ERROR: ${errMsg}`);
        if (!event.sender.isDestroyed()) event.sender.send('query-done', { queryId, success: false, error: errMsg });
        trackChatOnce(false);
      }
    }
  });

  proc.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) console.log(`[QUERY stderr] ${msg.substring(0, 200)}`);
  });

  proc.on('close', (code) => {
    activeQueryProcs.delete(queryId);
    if (!event.sender.isDestroyed()) {
      event.sender.removeListener('destroyed', onSenderDestroyed);
    }
    console.log(`[QUERY] Process closed, code=${code}, chunks=${chunkCount}, bufRemainder=${buf.length > 0 ? JSON.stringify(buf.substring(0, 100)) : 'empty'}`);
    if (buf.trim() === 'CHAT_STREAM_COMPLETE' || buf.trim() === 'STREAM_COMPLETE') {
      console.log(`[QUERY] STREAM_COMPLETE was in buf remainder — sending done now`);
      if (!event.sender.isDestroyed()) event.sender.send('query-done', { queryId, success: true });
      trackChatOnce(true);
    } else if (code !== 0 && code !== null && !event.sender.isDestroyed()) {
      // code === null means killed (cancelled) — renderer already handles that case
      event.sender.send('query-done', { queryId, success: false, error: `Process exited with code ${code}` });
      trackChatOnce(false);
    }
  });

  proc.on('error', (err) => {
    activeQueryProcs.delete(queryId);
    if (!event.sender.isDestroyed()) event.sender.send('query-done', { queryId, success: false, error: err.message });
    trackChatOnce(false);
  });
});

// Cross-note chat (Chat tab). Same wire protocol as query-transcript-stream
// (CHAT_CHUNK / CHAT_STREAM_COMPLETE / CHAT_STREAM_ERROR -> query-chunk /
// query-done) so the renderer can reuse useStreamingQuery. Works with every
// provider — the Python CLI sizes the assembled corpus to the active model's
// context window (smaller for local/remote), so a local model answers over
// fewer recent notes instead of overflowing. No retrieval (RAG) yet.
ipcMain.on('chat-global-stream', (event, queryId, question, folderId) => {
  sendDebugLog(`💬 Global chat query (${String(question || '').length} chars, folder: ${folderId || 'all'})`);
  const env = getBackendEnv(getAiEnv());

  const args = ['chat-global-streaming', '-q', question];
  if (folderId && typeof folderId === 'string' && folderId !== 'all') {
    args.push('-f', folderId);
  }

  // See query-transcript-stream's trackChatOnce comment -- same multi-exit-
  // path guard, scope: 'global' distinguishes cross-note chat from a
  // single-meeting query.
  let tracked = false;
  let chunkCount = 0;
  const trackChatOnce = (success) => {
    if (tracked) return;
    tracked = true;
    trackEvent('chat_message_sent', {
      success,
      scope: 'global',
      query_length: textLengthBucket(question),
      has_response: chunkCount > 0,
    });
  };

  let proc;
  try {
    proc = spawn(
      getBackendPath(),
      args,
      { env, cwd: getBackendCwd() },
    );
  } catch (err) {
    event.sender.send('query-done', { queryId, success: false, error: err.message });
    trackChatOnce(false);
    return;
  }

  activeQueryProcs.set(queryId, proc);
  const onSenderDestroyed = () => {
    if (activeQueryProcs.has(queryId)) {
      proc.kill();
      activeQueryProcs.delete(queryId);
    }
  };
  event.sender.once('destroyed', onSenderDestroyed);

  let buf = '';
  proc.stdout.on('data', (data) => {
    buf += data.toString();
    const rawLines = buf.split('\n');
    buf = rawLines.pop();
    // Strip a trailing CR: on Windows the backend's stdout is \r\n, so splitting
    // on \n leaves "CHAT_STREAM_COMPLETE\r" which the exact-match below would
    // miss — the stream would then never signal done. (The CHUNK/ERROR prefixes
    // tolerate it, but the completion sentinel must be matched exactly.)
    for (const line of rawLines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))) {
      if (line.startsWith('CHAT_CHUNK:')) {
        try {
          const chunk = Buffer.from(line.slice(11), 'base64').toString('utf-8');
          chunkCount++;
          if (!event.sender.isDestroyed()) {
            event.sender.send('query-chunk', { queryId, chunk });
          } else {
            proc.kill();
            activeQueryProcs.delete(queryId);
          }
        } catch { /* ignore decode errors */ }
      } else if (line === 'CHAT_STREAM_COMPLETE') {
        if (!event.sender.isDestroyed()) {
          event.sender.send('query-done', { queryId, success: true });
        }
        trackChatOnce(true);
      } else if (line.startsWith('CHAT_STREAM_ERROR:')) {
        const errMsg = line.slice(18);
        if (!event.sender.isDestroyed()) {
          event.sender.send('query-done', { queryId, success: false, error: errMsg });
        }
        trackChatOnce(false);
      }
    }
  });

  proc.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) sendDebugLog(`[chat-global stderr] ${msg.slice(0, 200)}`);
  });

  proc.on('close', (code) => {
    activeQueryProcs.delete(queryId);
    if (!event.sender.isDestroyed()) {
      event.sender.removeListener('destroyed', onSenderDestroyed);
    }
    if (buf.trim() === 'CHAT_STREAM_COMPLETE') {
      if (!event.sender.isDestroyed()) event.sender.send('query-done', { queryId, success: true });
      trackChatOnce(true);
    } else if (code !== 0 && code !== null && !event.sender.isDestroyed()) {
      event.sender.send('query-done', { queryId, success: false, error: `Process exited with code ${code}` });
      trackChatOnce(false);
    }
  });

  proc.on('error', (err) => {
    activeQueryProcs.delete(queryId);
    if (!event.sender.isDestroyed()) {
      event.sender.send('query-done', { queryId, success: false, error: err.message });
    }
    trackChatOnce(false);
  });
});

// Chat sessions persistence.
//
// The legacy renderer reads/writes `chat_sessions.json` as a flat array.
// The new renderer uses an enriched `{ sessions: [...] }` shape. To avoid
// silently breaking the legacy UI when a user toggles between renderers, we
// store the new shape in a separate file (`chat_sessions_v2.json`) and never
// modify the legacy file. On first load, if v2 is absent we read the legacy
// file once for migration; subsequent saves only touch v2.
//
// Writes use tmp+rename to keep the file atomic across crashes / power loss
// (a truncated chat_sessions file is hard to recover and would lose all
// chat history on next launch).
const CHAT_SESSIONS_V2_FILENAME = 'chat_sessions_v2.json';
const CHAT_SESSIONS_LEGACY_FILENAME = 'chat_sessions.json';

function chatSessionsV2Path() {
  return path.join(app.getPath('userData'), CHAT_SESSIONS_V2_FILENAME);
}

function chatSessionsLegacyPath() {
  return path.join(app.getPath('userData'), CHAT_SESSIONS_LEGACY_FILENAME);
}

// Load and save live in chat-sessions-store.js: a history that cannot be read
// is reported as a failure and never replaced by the next save.
let chatSessionsStore = null;
function getChatSessionsStore() {
  if (!chatSessionsStore) {
    chatSessionsStore = createChatSessionsStore({
      v2Path: chatSessionsV2Path(),
      legacyPath: chatSessionsLegacyPath(),
    });
  }
  return chatSessionsStore;
}

function chatAttachmentsDir() {
  // Beside the chat history that refers to them. The shared data folder
  // (getUserDataDir) also serves the dev app and other profiles, whose own
  // history does not know these files and would sweep them as leftovers.
  return path.join(app.getPath('userData'), chatAttachments.ATTACHMENTS_DIRNAME);
}

/**
 * The attachment ids the saved chat sessions refer to, or null when the file
 * is missing or unreadable. null means "unknown": the save-time prune and the
 * launch sweep then delete nothing, so a history that cannot be read never
 * takes the attachments down with it.
 */
function savedChatAttachmentIds() {
  return chatAttachments.readSavedAttachmentIds(chatSessionsV2Path());
}

ipcMain.handle('save-chat-sessions', async (event, data) => {
  // Attachments belong to messages: one referenced before this save and not
  // after (a deleted chat) has its stored text deleted too, but only once the
  // new history is on disk. A refused or failed save prunes nothing.
  const before = savedChatAttachmentIds();
  const result = getChatSessionsStore().save(data);
  if (result.success) {
    chatAttachments.pruneUnreferenced(chatAttachmentsDir(), before, chatAttachments.referencedAttachmentIds(data), {
      protectedUntil: chatAttachments.damagedHistoryTime(chatSessionsV2Path()),
    });
  }
  return result;
});

ipcMain.handle('load-chat-sessions', async () => getChatSessionsStore().load());

ipcMain.handle('save-meeting-notes', async (event, sessionName, notes) => {
  try {
    // Write into the user-data output dir — the SAME dir Python's get_data_dirs()
    // uses (custom storage if set, else getUserDataDir(), which honors
    // STENOAI_USER_DATA_DIR). The old getBackendCwd()/_internal/output target was
    // INSIDE the app bundle: read-only in a packaged/signed app (so saving notes
    // failed for real users on macOS + Windows), and a dir the Python pipeline
    // never reads notes from, so reprocess's _load_user_notes couldn't find them.
    // Not on a chosen storage folder that is gone (unreachableStorageLocation):
    // the folder made here would put the draft on the empty mount point.
    const gone = unreachableStorageLocation();
    if (gone) return { success: false, error: new StorageUnreachableError(gone).message, unreachable: true };
    const outputDir = getOutputDir();
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
    const notesFile = userNotesFilePath(outputDir, sessionName);
    fs.writeFileSync(notesFile, notes, 'utf-8');
    return { success: true, path: notesFile };
  } catch (error) {
    console.error('Failed to save meeting notes:', error);
    return { success: false, error: error.message };
  }
});

// Transcript export bridge. The renderer builds the Markdown bundle and hands us
// the finished string; we own only the file write. STENOAI_E2E_EXPORT_PATH bypasses
// the native dialog so the Playwright T2 spec can drive this hermetically (same
// isolation philosophy as STENOAI_USER_DATA_DIR).
ipcMain.handle('export-transcript', async (event, defaultFilename, content) => {
  try {
    if (typeof content !== 'string' || content.length === 0) {
      return { success: false, error: 'No transcript content to export.' };
    }

    // Test-only seam: honored only in an UNPACKAGED e2e run, so a stray env var
    // in a real launch can't silently redirect a user's export to an arbitrary
    // path. See ALLOW_E2E_PATH_SEAMS - IS_E2E alone is just an env var.
    const seamPath = ALLOW_E2E_PATH_SEAMS ? process.env.STENOAI_E2E_EXPORT_PATH : undefined;
    let targetPath = seamPath;

    if (!targetPath) {
      // The renderer supplies a suggested name only; reduce it to a bare
      // filename so a malformed value can't steer defaultPath with an absolute
      // path or traversal components. The user still confirms via the dialog.
      const suggested =
        typeof defaultFilename === 'string' && defaultFilename.trim()
          ? path.basename(defaultFilename).slice(0, 200)
          : 'transcript.md';
      const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: suggested,
        filters: [
          { name: 'Markdown', extensions: ['md'] },
          { name: 'Text', extensions: ['txt'] },
        ],
      });
      if (result.canceled || !result.filePath) {
        return { success: false, error: EXPORT_CANCELED };
      }
      targetPath = result.filePath;
    }

    // Atomic write: write to a temp file in the SAME directory, then rename it
    // into place. A direct writeFile() that fails mid-way (disk full, I/O error)
    // truncates and corrupts a pre-existing file at targetPath; tmp+rename leaves
    // the original untouched on failure. Mirrors the chat-sessions persistence
    // pattern (~line 2056). Async so a large transcript can't block the UI thread.
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    const tmpPath = path.join(dir, `.${base}.${require('crypto').randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.promises.writeFile(tmpPath, content, 'utf-8');
      // Node's fs.rename maps to MoveFileExW(MOVEFILE_REPLACE_EXISTING) on
      // Windows and rename(2) on Unix — both atomically replace an existing
      // destination on the same volume, so no separate unlink is needed.
      await fs.promises.rename(tmpPath, targetPath);
    } catch (writeErr) {
      // Best-effort cleanup so a failed export doesn't leave a stray temp file.
      try { await fs.promises.unlink(tmpPath); } catch (_) {}
      throw writeErr;
    }
    return { success: true, path: targetPath };
  } catch (err) {
    return { success: false, error: String(err && err.message ? err.message : err) };
  }
});

// Render a self-contained HTML string to a PDF Buffer in an offscreen window.
// The renderer builds the branded HTML (app/renderer/src/lib/notesPdf.ts); here
// we only rasterise it. The window is hardened (no node integration, no
// preload) and torn down in a finally so a render failure can't leak a hidden
// window. printBackground keeps the paper fill/ink; preferCSSPageSize honors the
// document's own `@page { size: A4; margin: … }` so page geometry lives with the
// template, not here. Cross-platform: printToPDF is Chromium, identical on both.
const PDF_RENDER_TIMEOUT_MS = 15000;
const PDF_RENDER_PARTITION = 'pdf-render';
let pdfRenderSessionHardened = false;

function getHardenedPdfSession() {
  const pdfSession = session.fromPartition(PDF_RENDER_PARTITION, { cache: false });
  if (!pdfRenderSessionHardened) {
    pdfRenderSessionHardened = true;
    // Only data: loads get through. The content policy itself is injected
    // into the document (withPdfRenderCsp), since header hooks never see a
    // data: URL.
    pdfSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !details.url.startsWith('data:') });
    });
  }
  return pdfSession;
}

async function renderHtmlToPdf(html) {
  const win = windowBuilds.build(() => new BrowserWindow({
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      session: getHardenedPdfSession(),
      // No preload / IPC surface: this window only ever renders a static,
      // renderer-supplied document to PDF.
    },
  }));
  // Background render of renderer-supplied HTML: deny any popup and block any
  // navigation the document might attempt (no openExternal — this is not an
  // interactive window and must never spawn a browser tab on its own).
  hardenWindow(win);
  try {
    const render = (async () => {
      // Load the HTML directly as a data URL (self-contained: CSS, font, and
      // logo are inlined), so there is no temp .html file to manage or clean up.
      await win.loadURL('data:text/html;charset=UTF-8,' + encodeURIComponent(withPdfRenderCsp(html)));
      // loadURL resolves on did-finish-load, but @font-face decoding (the
      // embedded Ovo woff2) is async and may not be done yet — printing now can
      // rasterise with the Georgia fallback, defeating the branded look. Wait
      // for the fonts to settle first. executeJavaScript runs in the render
      // window out-of-band (not subject to the document CSP), so this is safe
      // even with scripts disabled by the injected CSP (withPdfRenderCsp).
      await win.webContents.executeJavaScript('document.fonts.ready.then(() => true)');
      return win.webContents.printToPDF({
        printBackground: true,
        preferCSSPageSize: true,
      });
    })();

    // Bound the whole render. If Chromium stalls (a known intermittent
    // printToPDF failure mode under GPU/compositor trouble), the awaited promise
    // would never settle — hanging the IPC call and stranding the hidden window.
    // On timeout we reject; the caller converts that to a clean {success:false}
    // and the outer finally still tears the window down (which also unblocks the
    // orphaned render promise).
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('PDF render timed out')), PDF_RENDER_TIMEOUT_MS);
    });
    try {
      return await Promise.race([render, timeout]);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

// Notes export as a branded PDF. Mirrors export-transcript's file-write contract
// (basename-only defaultPath, atomic tmp+rename, IS_E2E-gated env seam,
// EXPORT_CANCELED on dialog dismiss) but rasterises the renderer-built HTML to a
// PDF first. The renderer owns the document (styling, section selection, HTML
// escaping); this handler owns the render + the write.
ipcMain.handle('export-note-pdf', async (event, defaultFilename, html) => {
  try {
    if (typeof html !== 'string' || html.length === 0) {
      return { success: false, error: 'No notes content to export.' };
    }

    // Test-only seam: honored only in an UNPACKAGED e2e run (see
    // ALLOW_E2E_PATH_SEAMS), so a stray env var in a real launch can't silently
    // redirect a user's export to an arbitrary path.
    const seamPath = ALLOW_E2E_PATH_SEAMS ? process.env.STENOAI_E2E_EXPORT_PATH : undefined;
    let targetPath = seamPath;

    if (!targetPath) {
      // Suggested name only; reduce to a bare filename so a malformed value
      // can't steer defaultPath with an absolute path or traversal components.
      const suggested =
        typeof defaultFilename === 'string' && defaultFilename.trim()
          ? path.basename(defaultFilename).slice(0, 200)
          : 'notes.pdf';
      const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: suggested,
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
      });
      if (result.canceled || !result.filePath) {
        return { success: false, error: EXPORT_CANCELED };
      }
      targetPath = result.filePath;
    }

    // Rasterise BEFORE touching the destination, so a render failure surfaces
    // without having created or truncated any file.
    const pdf = await renderHtmlToPdf(html);

    // Atomic write: tmp file in the SAME directory, then rename into place, so a
    // failed write can't truncate a pre-existing file. Mirrors export-transcript.
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    const tmpPath = path.join(dir, `.${base}.${require('crypto').randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.promises.writeFile(tmpPath, pdf);
      await fs.promises.rename(tmpPath, targetPath);
    } catch (writeErr) {
      try { await fs.promises.unlink(tmpPath); } catch (_) {}
      throw writeErr;
    }
    return { success: true, path: targetPath };
  } catch (err) {
    return { success: false, error: String(err && err.message ? err.message : err) };
  }
});

// Save the (already redacted, renderer-built) diagnostics bundle to a file the
// user picks. Mirrors export-transcript: basename-only defaultPath, atomic
// tmp+rename, and the e2e save-path seam. The renderer owns redaction + the env
// header (redactDiagnostics + header build); this handler only writes bytes.
ipcMain.handle('save-diagnostics', async (event, defaultFilename, content) => {
  try {
    if (typeof content !== 'string' || content.length === 0) {
      return { success: false, error: 'No diagnostics content to save.' };
    }

    // Test-only seam: honored only in an UNPACKAGED e2e run (see
    // ALLOW_E2E_PATH_SEAMS), so a stray env var in a real launch can't silently
    // redirect a user's save to an arbitrary path.
    const seamPath = ALLOW_E2E_PATH_SEAMS ? process.env.STENOAI_E2E_DIAGNOSTICS_PATH : undefined;
    let targetPath = seamPath;

    if (!targetPath) {
      // The renderer supplies a suggested name only; reduce it to a bare
      // filename so a malformed value can't steer defaultPath with an absolute
      // path or traversal components. The user still confirms via the dialog.
      const suggested =
        typeof defaultFilename === 'string' && defaultFilename.trim()
          ? path.basename(defaultFilename).slice(0, 200)
          : 'stenoai-diagnostics.txt';
      const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: suggested,
        filters: [{ name: 'Text', extensions: ['txt'] }],
      });
      if (result.canceled || !result.filePath) {
        return { success: false, error: EXPORT_CANCELED };
      }
      targetPath = result.filePath;
    }

    // Atomic write: tmp file in the SAME directory, then rename into place, so a
    // failed write can't truncate a pre-existing file. Mirrors export-transcript.
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    const tmpPath = path.join(dir, `.${base}.${require('crypto').randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.promises.writeFile(tmpPath, content, 'utf-8');
      await fs.promises.rename(tmpPath, targetPath);
    } catch (writeErr) {
      try { await fs.promises.unlink(tmpPath); } catch (_) {}
      throw writeErr;
    }
    return { success: true, path: targetPath };
  } catch (err) {
    return { success: false, error: String(err && err.message ? err.message : err) };
  }
});

// Whether a native share sheet actually exists on this machine. macOS-only:
// Electron exposes ShareMenu on darwin and nothing anywhere else. The second
// half of the check is not paranoia - if a future Electron drops or renames the
// export, this degrades to a hidden menu group instead of a main-process crash
// on `new undefined(...)`.
function shareSheetAvailable() {
  if (process.platform !== 'darwin') return false;
  try {
    return typeof require('electron').ShareMenu === 'function';
  } catch (_) {
    return false;
  }
}

// The renderer asks once and hides the three share entries when this is false.
// That flag is only a hint for what to draw; the handler below re-checks, which
// is what actually keeps a stray call from crashing the process.
ipcMain.handle('share-capability', () => shareSheetAvailable());

// The OS locale with its region (en-GB, en-US), for the PDF's paper size:
// Letter in the US and a few neighbours, A4 elsewhere. navigator.language in
// the renderer is the UI language, which often has no region or the wrong one.
ipcMain.handle('share-system-locale', () => {
  try {
    return app.getSystemLocale() || app.getLocale() || 'en-US';
  } catch (_) {
    return 'en-US';
  }
});

// Hand a note to the native macOS share sheet (AirDrop, Mail, Messages, Notes).
// Follows the same split as the three export handlers above: the renderer builds
// the content, we own the bytes. Differences from them, all deliberate:
//   - No save dialog. The destination is our own managed temp directory, because
//     the sheet needs a real file and the user never picks a location.
//   - The filename is user-visible: it becomes the attachment name the recipient
//     reads, so defaultExportFilename()'s dated slug is used as-is.
//   - Files are never deleted during the session (see share-temp.js).
// Returns { success } only; success means the sheet opened, since popup() has no
// completion callback and the app never learns the destination.
// Upper bounds on what the renderer may hand the share handler. A designed
// PDF's HTML is ~150 KB of fonts plus the note; a fallback text is the note
// alone. Anything far past these is a bug or abuse, not a note.
const SHARE_PAYLOAD_MAX_BYTES = 20 * 1024 * 1024;
const SHARE_FALLBACK_TEXT_MAX_BYTES = 5 * 1024 * 1024;

ipcMain.handle('share-note-file', async (event, kind, defaultFilename, payload, anchor, fallbackText) => {
  try {
    if (kind !== 'pdf' && kind !== 'text') {
      return { success: false, error: 'Unsupported share type.' };
    }
    if (typeof payload !== 'string' || payload.length === 0) {
      return { success: false, error: 'No content to share.' };
    }
    if (Buffer.byteLength(payload, 'utf8') > SHARE_PAYLOAD_MAX_BYTES) {
      return { success: false, error: 'The note is too large to share.' };
    }
    // An oversized fallback is dropped rather than refused: it only matters
    // if the PDF render fails, and the PDF itself may be fine.
    const usableFallback =
      kind === 'pdf' &&
      typeof fallbackText === 'string' &&
      fallbackText.trim() !== '' &&
      Buffer.byteLength(fallbackText, 'utf8') <= SHARE_FALLBACK_TEXT_MAX_BYTES
        ? fallbackText
        : null;

    // Fail before rendering: a stray call off darwin must not pay for a 15
    // second PDF render just to be refused. In an unpackaged e2e run we
    // deliberately continue on every platform, because the file write is what
    // those specs assert and T2 runs on Windows too.
    if (!ALLOW_E2E_PATH_SEAMS && !shareSheetAvailable()) {
      return { success: false, error: 'Sharing is not available on this platform.' };
    }

    // The renderer supplies a suggested name only. Unlike the export handlers,
    // where the reduced name merely seeds a dialog the user confirms, here it is
    // joined onto a directory we write into - so `.` and `..` have to be rejected
    // as well, not just directory components.
    const fallback = kind === 'pdf' ? 'notes.pdf' : 'notes.md';
    let base = fallback;
    if (typeof defaultFilename === 'string' && defaultFilename.trim()) {
      const reduced = path.basename(defaultFilename).slice(0, 200);
      if (reduced && reduced !== '.' && reduced !== '..') base = reduced;
    }

    const dir = shareTempDir(app.getPath('temp'));
    let targetPath = path.join(dir, base);

    // Rasterise BEFORE touching the destination, so a render failure leaves no
    // file behind. Mirrors export-note-pdf. When the render fails and the
    // renderer sent the note as plain text too, share that instead: the user
    // asked to send the note, and a text file still gets it there.
    let bytes;
    let textual = kind !== 'pdf';
    if (kind === 'pdf') {
      try {
        // Test-only seam (unpackaged e2e): make the render fail so the
        // fallback below is reachable without breaking Chromium.
        if (ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_FORCE_PDF_RENDER_FAIL === '1') {
          throw new Error('PDF render failed (forced by e2e seam)');
        }
        bytes = await renderHtmlToPdf(payload);
      } catch (renderErr) {
        if (usableFallback === null) throw renderErr;
        console.warn('[share] PDF render failed, sharing the note as text instead:', renderErr?.message);
        bytes = usableFallback;
        textual = true;
        targetPath = path.join(dir, `${path.basename(base, path.extname(base)) || 'notes'}.txt`);
        base = path.basename(targetPath);
      }
    } else {
      bytes = payload;
    }

    // Atomic write: tmp file in the SAME directory, then rename into place.
    // Sharing the same note twice overwrites the first file, which is fine: the
    // content is identical and Mail copies an attachment into the draft. The
    // exception, since the name is deliberately not randomised: another process
    // running as the same user could have planted a file of that name in this
    // directory first, and the rename would replace it. Accepted - the filename
    // has to stay the readable one the recipient sees, and anyone who can write
    // here can already read the notes we put here.
    const tmpPath = path.join(dir, `.${base}.${require('crypto').randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.promises.writeFile(tmpPath, bytes, textual ? 'utf-8' : undefined);
      await fs.promises.rename(tmpPath, targetPath);
    } catch (writeErr) {
      try { await fs.promises.unlink(tmpPath); } catch (_) {}
      throw writeErr;
    }

    // Test-only seam, mirroring STENOAI_E2E_EXPORT_PATH: a native sheet cannot be
    // automated (Playwright can neither see nor dismiss it, and an open sheet
    // blocks the run), so under e2e we stop after the write and return where the
    // file went. The path is returned ONLY here - outside the seam the renderer
    // has no business knowing, and a leaked absolute path is exactly what the
    // basename reduction exists to prevent.
    // `fallback: 'text'` tells the renderer the PDF did not happen, so it can
    // say so instead of leaving the user to find a .txt in the share sheet.
    const sharedAs = textual && kind === 'pdf' ? { fallback: 'text' } : {};
    if (ALLOW_E2E_PATH_SEAMS) return { success: true, path: targetPath, ...sharedAs };

    // Re-check rather than trust the entry gate above: this is the line that
    // stops `new undefined(...)` from taking the main process down.
    if (!shareSheetAvailable()) {
      return { success: false, error: 'Sharing is not available on this platform.' };
    }
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { success: false, error: 'No window to share from.' };
    }
    const { ShareMenu } = require('electron');
    const menu = new ShareMenu({ filePaths: [targetPath] });
    // Anchor on the clicked entry so the sheet pops from the button rather than
    // the window corner. The rectangle was read up to 15 seconds ago, before the
    // PDF render, so a scroll, a window move or a resize can have moved it, and
    // after a shrink it can sit outside the window entirely. An out-of-range
    // anchor is worse than none: dropping it lets Electron place the sheet with
    // coordinates that are at least current. A malformed anchor is dropped for
    // the same reason rather than defaulted to 0,0.
    const popupOptions = { window: mainWindow };
    if (anchor && Number.isFinite(anchor.x) && Number.isFinite(anchor.y)) {
      const { width, height } = mainWindow.getContentBounds();
      const x = Math.round(anchor.x);
      const y = Math.round(anchor.y);
      if (x >= 0 && y >= 0 && x <= width && y <= height) {
        popupOptions.x = x;
        popupOptions.y = y;
      }
    }
    menu.popup(popupOptions);
    return { success: true, ...sharedAs };
  } catch (err) {
    return { success: false, error: String(err && err.message ? err.message : err) };
  }
});

// Replace (or remove, when empty) the "## User Notes" section at the tail of a
// meeting markdown body. Kept a pure string transform so it's unit-testable and
// never touches the summary/transcript sections above it. `body` is everything
// after the closing frontmatter `---`.
function upsertUserNotesSection(body, notes) {
  const lines = body.split('\n');
  const notesAt = userNotesLine(lines);
  // Trim trailing whitespace from the kept head so re-appends don't accrete
  // blank lines across repeated autosaves.
  const head = (notesAt === -1 ? body : lines.slice(0, notesAt).join('\n')).replace(/\s+$/, '');
  const trimmed = String(notes ?? '').replace(/\s+$/, '');
  if (!trimmed) {
    // Notes cleared → drop the section entirely.
    return head + '\n';
  }
  return `${head}\n\n## User Notes\n\n${myNotesText(trimmed)}\n`;
}

ipcMain.handle('update-meeting', noteWrites.track(async (event, summaryFilePath, updates) => {
  // Which note content fields this call rewrote. Declared at handler scope, not
  // inside the markdown branch, so the single write site further down can record
  // the edit without guessing whether the variable exists. Only the markdown
  // branch fills it: the legacy .json format has no snapshot sidecar and keeps
  // its previous behaviour, so it always reports an empty list.
  const changed = [];
  // My notes as stored, when the caller said what it had last seen of them.
  let storedNotes;
  try {
    // Security: the renderer is untrusted, so containment-check the summary path
    // (symlink-safe, output/ only) and operate exclusively on the canonical
    // realPath for every read/write below — never the original renderer string.
    const validated = await validateMeetingFilePath(summaryFilePath);
    if (validated.error) {
      return { success: false, error: validated.error };
    }
    const { realPath } = validated;
    await e2eNoteSaveDelay();

    if (!updates || typeof updates !== 'object') {
      return { success: false, error: 'Invalid update payload' };
    }
    const isMarkdown = realPath.endsWith('.md');

    // Type-check the note content fields before anything is read or written.
    // The section writers coerce with String(), so a wrong-typed value would
    // not fail loudly - it would land in the note as "[object Object]", and a
    // nested one would slip a forged heading past the structural scan below,
    // which can only inspect strings: key_points: [['## Transcript']] holds no
    // string to scan yet stringifies straight back into a heading. Rejecting
    // the whole payload is both safer and kinder than writing a mangled note.
    const isStringArray = (value) =>
      Array.isArray(value) && value.every((item) => typeof item === 'string');
    // `analysis` may be absent (or null, which is how an empty analysis can
    // come back through a JSON round trip); a title is what makes a topic.
    const isDiscussionAreaList = (value) =>
      Array.isArray(value) &&
      value.every(
        (area) =>
          area !== null &&
          typeof area === 'object' &&
          !Array.isArray(area) &&
          typeof area.title === 'string' &&
          (area.analysis === undefined || area.analysis === null || typeof area.analysis === 'string'),
      );

    // A bullet-list entry is ONE line by construction: renderBulletList writes
    // "- <entry>", and both parsers keep only lines that start with "- "
    // (app/main.js:2639/2647, and the Python mirror). A second line in an entry
    // is therefore dropped on the next read, and the save after that rewrites
    // the section from the parsed array and deletes it from the file too. The
    // renderer is where such a string first becomes reachable, so refuse it
    // here rather than joining or truncating it behind the user's back.
    const LINE_BREAK = /[\r\n]/;

    if (updates.summary !== undefined && typeof updates.summary !== 'string') {
      return { success: false, error: 'summary must be a string.' };
    }
    if (updates.user_notes !== undefined && updates.user_notes !== null && typeof updates.user_notes !== 'string') {
      return { success: false, error: 'user_notes must be a string or null.' };
    }
    if (updates.key_points !== undefined) {
      if (!isStringArray(updates.key_points)) {
        return { success: false, error: 'key_points must be an array of strings.' };
      }
      if (updates.key_points.some((item) => LINE_BREAK.test(item))) {
        return { success: false, error: 'A key point may not contain a line break.' };
      }
    }
    if (updates.action_items !== undefined) {
      if (!isStringArray(updates.action_items)) {
        return { success: false, error: 'action_items must be an array of strings.' };
      }
      if (updates.action_items.some((item) => LINE_BREAK.test(item))) {
        return { success: false, error: 'An action item may not contain a line break.' };
      }
    }
    if (updates.discussion_areas !== undefined) {
      if (!isDiscussionAreaList(updates.discussion_areas)) {
        return {
          success: false,
          error: 'discussion_areas must be an array of { title, analysis } objects.',
        };
      }
      if (updates.discussion_areas.some((area) => LINE_BREAK.test(area.title))) {
        return { success: false, error: 'A discussion title may not contain a line break.' };
      }
    }

    // The renderer is untrusted: a field containing a '## ' line would forge a
    // section boundary and silently rewrite the note's structure for every
    // consumer (both parsers, the clipboard export, the PDF export, org share).
    //
    // Scan the NORMALIZED text, because that is the grammar the parsers
    // actually split on: both of them run normalizeMarkdownForParsing (and its
    // Python mirror) BEFORE the '## ' split, which breaks a reasoning close-tag
    // away from a heading glued to it - so "b</think>## Summary" is a legal
    // mid-line string at write time and a real heading at read time. Anchoring
    // on '^' alone would let that through, and the forged heading would then
    // win the parser's last-occurrence rule and blank the real section. This is
    // not only an attack: the normalizer exists precisely because models emit
    // that shape, so a user pasting model output hits it by accident. Tying the
    // gate to the parser's own normalizer keeps the two from drifting apart.
    // Reject, never strip: silently rewriting the user's text is worse.
    const textCandidates = [
      updates.summary,
      ...(Array.isArray(updates.key_points) ? updates.key_points : []),
      ...(Array.isArray(updates.action_items) ? updates.action_items : []),
      ...(Array.isArray(updates.discussion_areas)
        ? updates.discussion_areas.flatMap((area) => [area && area.title, area && area.analysis])
        : []),
    ].filter((value) => typeof value === 'string');
    // My notes may hold any heading: the section is the last one and the
    // readers take it to the end of the note (userNotesLine).
    if (textCandidates.some((value) => containsStructuralLine(normalizeMarkdownForParsing(value)))) {
      return { success: false, error: 'A note field may not contain a markdown heading.' };
    }

    // The generated sections are rewritten wholesale by a reprocess, the
    // post-Stop pipeline and a continuing recording. An edit landing while one
    // of those owns the note is either overwritten or overwrites fresher text,
    // so refuse it; the renderer keeps the draft and retries once the note is
    // free (noteEditability.ts is the renderer half of this rule). My notes is
    // deliberately not included: it has always autosaved during a recording.
    const touchesGenerated = ['summary', 'key_points', 'action_items', 'discussion_areas']
      .some((key) => updates[key] !== undefined);
    if (touchesGenerated && isSummaryBusy(realPath)) {
      return { success: false, error: 'Steno is still updating this note. Try again when it finishes.' };
    }

    // Read existing data
    if (!fs.existsSync(realPath)) {
      return {
        success: false,
        error: 'Meeting file not found'
      };
    }

    let data;

    if (isMarkdown) {
      const raw = fs.readFileSync(realPath, 'utf8');
      // Escape a string for a YAML double-quoted scalar. Backslash MUST be
      // escaped before the quote, and embedded newlines must become literal
      // \n so they don't end the scalar mid-line.
      const yamlQuote = (s) =>
        '"' + String(s)
          .replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"')
          .replace(/\n/g, '\\n')
          .replace(/\r/g, '')
        + '"';

      // Strip the outer quotes only — the simple frontmatter we read here is
      // for the response shape (data.session_info.name) and doesn't need to
      // reverse YAML escapes for its sole consumer (the renderer).
      const readTitle = (rawValue) => rawValue.trim().replace(/^"|"$/g, '');

      // Line-based rewrite: only mutate the keys we're updating, leave every
      // other line (including non-string values like arrays/booleans) byte-
      // identical so we don't corrupt structured fields like `folders: [...]`.
      let title = '';
      let updatedAt = new Date().toISOString();
      let body = raw;
      let updatedRaw = raw;

      // Does this call touch the note's generated content (as opposed to only
      // its title or the user's own notes)? Drives the snapshot capture below.
      const structural =
        updates.summary !== undefined ||
        updates.key_points !== undefined ||
        updates.action_items !== undefined ||
        updates.discussion_areas !== undefined;

      // Does it touch the note BODY at all? Every body writer - the generated
      // sections AND the user's own notes - lives inside the frontmatter branch
      // below, so this is what the missing-frontmatter guard has to key off.
      // `structural` alone would leave the My-notes autosave (which records no
      // edited field) reporting success over a file it never changed.
      const bodyEdit = structural || updates.user_notes !== undefined;
      // Set only where the body is actually reachable. A note whose frontmatter
      // is missing or never closed leaves this false, and the guard fires.
      let frontmatterParsed = false;

      // The reader's own boundaries (app/frontmatter.js): '---' lines in the
      // body (thematic breaks, the '--- Resumed HH:MM ---' separators of
      // continued notes) and in quoted values (a title "A---B") are content.
      // A split on every '---' cut such a title in half and wrote the tail
      // into the body, and a note the reader saw no frontmatter in could
      // still be edited here. The whole body after the fence is kept as is.
      const split = splitFrontmatter(raw);
      if (split.frontmatter !== null) {
        frontmatterParsed = true;
        const fmText = split.frontmatter;
        body = split.body;
        // An empty block has no lines (''.split would give one blank line).
        const lines = fmText ? fmText.split('\n') : [];
        let titleSeen = false;
        let updatedAtSeen = false;
        const newLines = lines.map((line) => {
          const colon = line.indexOf(':');
          if (colon === -1) return line;
          const key = line.slice(0, colon).trim();
          if (key === 'title') {
            titleSeen = true;
            const original = line.slice(colon + 1);
            if (updates.name !== undefined) {
              return `title: ${yamlQuote(updates.name)}`;
            }
            title = readTitle(original);
            return line;
          }
          if (key === 'updated_at') {
            updatedAtSeen = true;
            return `updated_at: ${yamlQuote(updatedAt)}`;
          }
          return line;
        });
        if (!titleSeen && updates.name !== undefined) {
          // Insert before the trailing blank line (if any) for readability.
          const insertIdx = newLines[newLines.length - 1] === '' ? newLines.length - 1 : newLines.length;
          newLines.splice(insertIdx, 0, `title: ${yamlQuote(updates.name)}`);
          title = updates.name;
        } else if (updates.name !== undefined) {
          title = updates.name;
        }
        if (!updatedAtSeen) {
          const insertIdx = newLines[newLines.length - 1] === '' ? newLines.length - 1 : newLines.length;
          newLines.splice(insertIdx, 0, `updated_at: ${yamlQuote(updatedAt)}`);
        }
        // Upsert the "## User Notes" body section (My notes tab). It is
        // always the LAST section (summary → ## Transcript → ## User Notes,
        // matching simple_recorder.py's write order), so replacing from the
        // header to EOF preserves the summary + transcript verbatim.
        if (updates.user_notes !== undefined) {
          if (typeof updates.base_user_notes === 'string') {
            const bodyLines = body.split('\n');
            const notesAt = userNotesLine(bodyLines);
            // All three as they are stored: an older note can hold the names as typed.
            storedNotes = withAddedNotes(
              myNotesText(updates.user_notes ?? ''),
              myNotesText(updates.base_user_notes.trim()),
              myNotesText((notesAt === -1 ? '' : bodyLines.slice(notesAt + 1).join('\n')).trim()),
            );
          }
          body = upsertUserNotesSection(body, storedNotes ?? updates.user_notes);
        }

        // Snapshot BEFORE the first structural edit. For a note that predates
        // this feature the current content is the model's own output, because
        // the note has never been editable - so a lazy capture here is still
        // an accurate original.
        if (structural && !readSnapshot(realPath)) {
          try {
            const before = parseMeetingMarkdown(raw, realPath);
            captureSnapshot(
              realPath,
              {
                summary: before.summary,
                key_points: before.key_points,
                action_items: before.action_items,
                discussion_areas: before.discussion_areas,
                participants: before.participants,
              },
              'first_edit',
            );
          } catch (snapshotError) {
            // note-snapshot's writes throw by design (a path it cannot derive
            // a sidecar from must not be written to). That contract protects
            // the note, and it must not also cost the user their edit: the
            // sidecar is a diff base for later learning, the edit is the
            // product. Log it and save anyway. The cost is that this note has
            // no original to compare against, so a later regenerate cannot
            // warn that it is about to discard edits (see the regenerate
            // guard) - worth surfacing in the log, not worth refusing a save
            // that would otherwise succeed.
            console.error('Note snapshot capture failed (saving anyway):', snapshotError);
          }
        }

        if (updates.summary !== undefined) {
          body = setSummary(body, updates.summary);
          changed.push('summary');
        }
        if (updates.discussion_areas !== undefined) {
          body = setDiscussionAreas(body, updates.discussion_areas);
          changed.push('discussion_areas');
        }
        if (updates.key_points !== undefined) {
          body = setKeyPoints(body, updates.key_points);
          changed.push('key_points');
        }
        if (updates.action_items !== undefined) {
          body = setActionItems(body, updates.action_items);
          changed.push('action_items');
        }

        updatedRaw = joinFrontmatter(newLines.join('\n'), body);
      }

      // A content edit only reaches `body` inside the frontmatter block above.
      // If we get here having been asked for one while that block was skipped,
      // the note had no parsable frontmatter and the edit was silently dropped
      // - report that instead of returning success over a file we did not
      // change. This covers My notes as well as the generated sections: it is
      // the autosaving editor, so it is the one that loses text unprompted.
      // A rename is stored in the frontmatter too: on a note without readable
      // frontmatter it was skipped the same way, and the renderer showed a
      // title that was never written and is gone on the next load.
      if ((bodyEdit || updates.name !== undefined) && !frontmatterParsed) {
        return { success: false, error: 'Note has no readable frontmatter; refusing to edit it.' };
      }

      // Atomic: a crash or a full disk mid-write must not leave a truncated
      // note behind, and this write can now carry the summary itself.
      writeFileAtomicSync(realPath, updatedRaw);
      if (changed.length) {
        try {
          markEdited(realPath, changed);
        } catch (snapshotError) {
          // Same trade as the capture above: the note is already saved, so a
          // sidecar bookkeeping failure must not turn a successful save into a
          // reported failure.
          console.error('Note snapshot update failed (note was saved):', snapshotError);
        }
      }

      // Title/notes edits fire no processing-complete, so mirror explicitly
      // (#413). A title change here drives the vault-file rename via the index.
      try { obsidianSync.syncNoteBySummaryPath(realPath); } catch (_) {}

      data = {
        session_info: {
          name: updates.name !== undefined ? updates.name : title,
          summary_file: realPath,
          updated_at: updatedAt,
        },
      };
    } else {
      data = JSON.parse(fs.readFileSync(realPath, 'utf8'));

      if (updates.name !== undefined) {
        data.session_info.name = updates.name;
      }
      if (updates.summary !== undefined) {
        data.summary = updates.summary;
      }
      if (updates.participants !== undefined) {
        data.participants = updates.participants;
      }
      if (updates.key_points !== undefined) {
        data.key_points = updates.key_points;
      }
      if (updates.action_items !== undefined) {
        data.action_items = updates.action_items;
      }
      if (updates.user_notes !== undefined) {
        if (typeof updates.base_user_notes === 'string') {
          storedNotes = withAddedNotes(updates.user_notes ?? '', updates.base_user_notes, data.user_notes || '');
        }
        data.user_notes = storedNotes ?? updates.user_notes;
      }

      data.session_info.updated_at = new Date().toISOString();
      // Atomic like the markdown branch above: a crash or a full disk in the
      // middle of a plain write leaves a truncated file, and list-meetings
      // then skips the note as unreadable.
      writeFileAtomicSync(realPath, JSON.stringify(data, null, 2));
    }

    console.log(`Updated meeting: ${realPath}`);

    return {
      success: true,
      message: 'Meeting updated successfully',
      // Markdown notes only: which generated sections this call rewrote. Empty
      // for a title/notes-only save and for the legacy .json format.
      edited_fields: changed,
      ...(storedNotes !== undefined && { user_notes: storedNotes }),
    };
  } catch (error) {
    console.error('Update meeting error:', error);
    return { success: false, error: error.message };
  }
}));

ipcMain.handle('reveal-meeting-folder', async (event, filePath) => {
  try {
    const projectRoot = path.join(__dirname, '..');
    const allowedBaseDirs = getAllowedBaseDirs();
    const absolutePath = path.isAbsolute(filePath) ? filePath : path.join(projectRoot, filePath);
    if (!validateSafeFilePath(absolutePath, allowedBaseDirs)) {
      return { success: false, error: 'Invalid file path: outside allowed directories' };
    }
    shell.showItemInFolder(absolutePath);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Soft-delete a note (#234): atomically HIDE only its summary file (rename into
// `output/.pending-delete/<id>/`) so every backend scan stops seeing it, while
// its transcript / recording / sidecars stay in place. Returns an id so the
// renderer can offer Undo; MAIN owns an 8 s timer that COMMITS (moves
// everything to the trash) when it fires. Nothing is destroyed here.
ipcMain.handle('delete-meeting', storageGate.work(async (event, meetingData) => {
  try {
    const meeting = meetingData;
    const projectRoot = path.join(__dirname, '..');
    const allowedBaseDirs = getAllowedBaseDirs();

    const summaryFile = meeting?.session_info?.summary_file;
    // (#234) We deliberately IGNORE meeting.session_info.transcript_file /
    // audio_file: those are renderer-supplied and arbitrary, so trusting them
    // would let a crafted delete of note A name note B's files as ancillaries and
    // permanently unlink them at commit. ALL ancillaries are derived from the
    // validated summary's own STEM below — the real transcript/recording of a note
    // ARE the stem-derived paths, so nothing legitimate is lost and the
    // cross-note-destruction surface is closed.
    //
    // SCOPE (#234): gating/unsharing an org upload on delete is a separate
    // follow-up, out of scope here — org upload sends renderer-supplied content
    // strings (not live file reads), and the busy-guard already refuses a delete
    // while the note is locally recording/processing/reprocessing.

    if (!summaryFile) {
      // Without a summary there's nothing for a backend scan to key off — no note
      // to hide. Treat as a no-op success (mirrors "nothing to delete").
      return { success: true, message: 'No summary file to delete' };
    }

    const toAbs = (p) => (path.isAbsolute(p) ? p : path.join(projectRoot, p));
    const summaryPath = toAbs(summaryFile);
    const outputDir = path.dirname(summaryPath);

    // Derive the note's stem from its summary basename (<stem>_summary.{json,md}).
    // Every ancillary is bound to this stem (never taken raw from the meeting obj).
    const summaryBase = path.basename(summaryPath);
    let stem = null;
    for (const suf of ['_summary.md', '_summary.json']) {
      if (summaryBase.endsWith(suf)) {
        stem = summaryBase.slice(0, -suf.length);
        break;
      }
    }

    // Refuse a delete for a note that's currently active (recording into /
    // queued / processing / reprocessing): a finishing job would rewrite
    // (resurrect) or re-upload the summary we're about to hide.
    if (isSummaryBusy(summaryPath) || isJobNote(summaryPath)) {
      return { success: false, error: 'note is busy (recording/processing)' };
    }

    // Dedup: one pending delete per summary. Reject rather than replace (a stale
    // caller view must not silently supersede an in-flight window).
    const canonicalSummary = canonicalPathForCompare(summaryPath);
    if (pendingDeleteBySummary.has(canonicalSummary)) {
      return { success: false, error: 'delete already pending' };
    }

    // --- Enumerate the ANCILLARY file set (unlinked only at commit), bound to
    // this note's STEM ONLY (never the renderer-supplied transcript_file /
    // audio_file): the <stem>_reports.json and <stem>_original.json sidecars and
    // the stem-derived transcript + recording(s). Only the SUMMARY file itself
    // is hidden.
    //
    // Deliberately EXCLUDED: `<safeName>_notes.txt`. That draft-notes file is
    // named from the renderer-controlled session title, NOT the stem, so two
    // notes sharing a title share the file — committing this delete could
    // permanently unlink another note's draft. It isn't safely bindable to this
    // note's identity, so we leave it orphaned (the fail-safe direction).
    const ancillaryCandidates = [];
    const markerCandidates = new Set();
    // Stem-derived sidecars: <stem>_summary.{md,json} -> <stem>_<suffix>.
    //   _reports.json  - generated template reports (#249 backups included).
    //   _original.json - the model's own output for this note (app/note-snapshot.js
    //     and simple_recorder.py's _write_original_snapshot). It holds summary,
    //     key_points, action_items, discussion_areas AND participants, i.e. the
    //     substance of the meeting and who was in it. Leaving it behind would
    //     mean a committed delete still leaves a readable copy of the meeting on
    //     disk, with no UI that ever shows it - a privacy regression against the
    //     local-first promise, not just untidiness. Same "unlinked only at
    //     commit" semantics as the rest: an undo must restore a COMPLETE note.
    //   _call.json     - the phone or FaceTime call the recording captured
    //     (src/call_info.py): the caller's name and number. Left behind, a
    //     deleted call would still say whom it was with.
    for (const sidecarSuffix of ['_reports.json', '_original.json', '_call.json']) {
      let sidecarBase = null;
      for (const suf of ['_summary.md', '_summary.json']) {
        if (summaryBase.endsWith(suf)) {
          sidecarBase = summaryBase.slice(0, -suf.length) + sidecarSuffix;
          break;
        }
      }
      if (!sidecarBase) {
        const ext = path.extname(summaryBase);
        sidecarBase = summaryBase.slice(0, summaryBase.length - ext.length) + sidecarSuffix;
      }
      ancillaryCandidates.push(path.join(outputDir, sidecarBase));
    }
    // Speakers sidecar: <stem>_speakers.json. Same class of miss as the
    // reports sidecar was -- a per-meeting file added later that the delete
    // enumeration never learned about. Reproduced end to end: the note,
    // transcript and audio went, and an 84 KB file of VOICE EMBEDDINGS
    // stayed behind, which is the worst thing in the set to leave on disk
    // after someone deletes a meeting. It is stem-bound like the others, so
    // it inherits the same containment checks and the same undo window.
    //
    // Note this removes only the meeting's per-cluster embeddings. A person
    // CONFIRMED from this meeting keeps their voice profile in config.json,
    // deliberately: those are bound to the person, not the meeting, and are
    // what makes recognition work across recordings (verified against a real
    // library, where working prototypes came from meetings deleted long ago).
    // Deleting a person is its own explicit action in the Speakers panel.
    if (stem) {
      ancillaryCandidates.push(path.join(outputDir, `${stem}_speakers.json`));
    }
    // Safety copies: `reprocess --retranscribe` and `full-reprocess` copy the
    // note, the speakers sidecar and the transcript to `<file>.bak-<stamp>`
    // before they overwrite them (#599). Each copy holds what its original
    // holds - the whole meeting, or its voice embeddings - and nothing lists
    // them, so a delete that left them behind would keep the meeting readable
    // on disk. Matched by exact prefix, timestamp and optional unique id, so only this
    // note's own copies qualify.
    if (stem) {
      const backupSources = [
        // Both summary suffixes: full-reprocess can back up a legacy .json
        // note and then write the .md that this delete is called for.
        path.join(outputDir, `${stem}_summary.md`),
        path.join(outputDir, `${stem}_summary.json`),
        path.join(outputDir, `${stem}_speakers.json`),
        path.join(path.dirname(outputDir), 'transcripts', `${stem}_transcript.txt`),
      ];
      const copies = backupSources.map((source) => ({
        source, tag: '.bak-', stamp: /^\d{14}(?:-[0-9a-f]{32})?$/,
      }));
      // A reports sidecar that would not parse is kept by src/report_store.py
      // as `<file>.corrupt-<stamp>`, with the reports and earlier summaries in it.
      copies.push({
        source: path.join(outputDir, `${stem}_reports.json`), tag: '.corrupt-', stamp: /^\d{14}(?:-\d+)?$/,
      });
      for (const { source, tag, stamp } of copies) {
        const dir = path.dirname(source);
        const prefix = `${path.basename(source)}${tag}`;
        try {
          for (const name of fs.readdirSync(dir)) {
            if (name.startsWith(prefix) && stamp.test(name.slice(prefix.length))) {
              ancillaryCandidates.push(path.join(dir, name));
            }
          }
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }
    }
    // Imported transfer audio is bound to the same immutable summary stem.
    // Enumerate only canonical track files, never paths from meeting JSON.
    const transferMediaDir = transferMediaDirectory(outputDir, stem);
    if (transferMediaDir) {
      try {
        for (const name of fs.readdirSync(transferMediaDir)) {
          if (/^track-[1-9][0-9]*\.caf$/.test(name)) ancillaryCandidates.push(path.join(transferMediaDir, name));
        }
      } catch (_) { /* text-only package */ }
    }
    // Derive the transcript + recording from the summary stem (FACT A). A normal
    // .md note carries ONLY summary_file, so without this the transcript and the
    // RECORDING would be orphaned, defeating the whole point of #234 (protect the
    // audio). Naming mirrors the backend: <base>/transcripts/<stem>_transcript.txt
    // and <base>/recordings/<stem>.<ext> (any extension — imports stay .m4a/.mp3,
    // system-audio is .webm, native captures are .wav; Codex C5).
    if (stem) {
      const dataRoot = path.dirname(outputDir); // summary is in <base>/output/
      ancillaryCandidates.push(path.join(dataRoot, 'transcripts', `${stem}_transcript.txt`));
      const recordingsDir = path.join(dataRoot, 'recordings');
      try {
        for (const name of fs.readdirSync(recordingsDir)) {
          if (path.parse(name).name === stem) {
            ancillaryCandidates.push(path.join(recordingsDir, name));
            // Its "waits for processing" marker goes with it at commit, so a
            // deleted note does not come back at the next launch (an undone
            // one keeps it).
            const marker = pendingRecordings.markerPath(path.join(recordingsDir, name));
            markerCandidates.add(marker);
            ancillaryCandidates.push(marker);
          }
        }
      } catch (_) {
        // recordings/ may not exist (summary-only note) — nothing to add.
      }
    }

    // --- Security pre-pass on the SUMMARY (the only file we move). Must pass the
    // broad containment check, live in an allowed meeting folder, and be a real
    // regular file (reject a dir/symlink so a crafted meeting can't redirect the
    // rename). Any failure blocks the whole delete before anything is touched.
    if (!validateSafeFilePath(summaryPath, allowedBaseDirs)) {
      console.error(`Security: Blocked delete of summary outside allowed dirs: ${summaryPath}`);
      return { success: false, error: 'Blocked delete due to security validation' };
    }
    if (!isAllowedMeetingSource(summaryPath, allowedBaseDirs)) {
      console.error(`Security: summary is not in an allowed meeting folder: ${summaryPath}`);
      return { success: false, error: 'Blocked delete due to security validation' };
    }
    let summaryStat;
    try {
      summaryStat = fs.lstatSync(summaryPath);
    } catch (_) {
      // Already gone from disk — nothing for a scan to see. No-op success.
      return { success: true, message: 'No files to delete' };
    }
    if (!summaryStat.isFile()) {
      return { success: false, error: 'Summary is not a regular file' };
    }

    // --- Twin edge (ANOMALOUS, FAIL-SAFE): a note names EXACTLY ONE
    // summary_file, and we hide only that one. If a stem somehow has BOTH
    // <stem>_summary.json AND <stem>_summary.md, hiding the named one leaves the
    // other, and the `output/<stem>_summary.{json,md}` scan keeps the note VISIBLE —
    // so the delete under-hides (note REAPPEARS), never over-deletes: nothing is
    // lost. This is accepted deliberately: the app's own writers only ever
    // produce <stem>_summary.md (JSON summaries are legacy, read-only; reprocess
    // rewrites in place without changing suffix), so a real twin can only arise
    // from external/legacy state. Hiding all variants would be nicer, but NOT at
    // the cost of the multi-file rename + rollback path (a failed rollback there
    // can strand/destroy a summary) — for user AUDIO the single-file tombstone is
    // the safer trade. A follow-up could hide every variant if it stays
    // rollback-free.

    // Filter ancillaries to the ones that EXIST, are regular files, and live in
    // an allowed meeting folder — the only paths we'll unlink at commit. A bad
    // one (missing, symlink, dir, out-of-folder) is skipped, never fatal. Exclude
    // the summary itself (it's hidden, not unlinked as an ancillary).
    const uniqueAncillary = [...new Set(ancillaryCandidates)].filter((p) => p !== summaryPath);
    const ancillaryPaths = [];
    for (const p of uniqueAncillary) {
      if (!validateSafeFilePath(p, allowedBaseDirs)) {
        console.warn(`Skipping ancillary outside allowed dirs (not tracked): ${p}`);
        continue;
      }
      let st;
      try {
        st = fs.lstatSync(p);
      } catch (_) {
        continue; // Missing — nothing to unlink at commit.
      }
      if (!st.isFile()) {
        console.warn(`Skipping non-regular-file ancillary (not tracked): ${p}`);
        continue;
      }
      const isTransferTrack = transferMediaDir && path.dirname(p) === transferMediaDir
        && /^track-[1-9][0-9]*\.caf$/.test(path.basename(p));
      if (!isTransferTrack && !isAllowedMeetingSource(p, allowedBaseDirs)) {
        console.warn(`Skipping ancillary outside allowed meeting folders (not tracked): ${p}`);
        continue;
      }
      ancillaryPaths.push(p);
    }

    // --- Atomically HIDE the single summary. `.pending-delete/<id>/` is a
    // sibling of the summary under output/, so renameSync is atomic on the same
    // filesystem (no EXDEV).
    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const pendingRoot = path.join(outputDir, PENDING_DELETE_DIRNAME);

    // Fail-closed if the `.pending-delete` root exists but is NOT a real directory
    // (a symlink/file). mkdirSync would follow a symlinked root and move the
    // summary OUT of the sandbox, and startup recovery skips a non-dir root — the
    // note would be stranded/lost. This matches the guard in
    // recoverPendingDeletesOnLaunch().
    try {
      const rootStat = fs.lstatSync(pendingRoot);
      if (!rootStat.isDirectory()) {
        return { success: false, error: 'invalid pending-delete root' };
      }
    } catch (err) {
      // ONLY a genuinely-missing root is fine (mkdir creates it below). Any other
      // lstat error (EACCES, EIO, ...) must fail-closed: we can't prove the root
      // is a safe directory, so refuse rather than mkdir into an unknown state.
      if (!err || err.code !== 'ENOENT') {
        return { success: false, error: 'cannot access pending-delete root' };
      }
    }

    const hiddenDir = path.join(pendingRoot, id);
    try {
      fs.mkdirSync(hiddenDir, { recursive: true });
    } catch (err) {
      // e.g. output/ is read-only (fail-closed): nothing moved, originals intact.
      return { success: false, error: `Failed to prepare pending-delete: ${err.message}` };
    }

    // Hide the summary with ONE same-filesystem rename. On failure remove the
    // scaffold; the original is untouched (rename either fully succeeds or leaves
    // the source in place) so there is no partial state to roll back.
    const hiddenSummaryPath = path.join(hiddenDir, path.basename(summaryPath));
    if (!validateSafeFilePath(hiddenSummaryPath, allowedBaseDirs)) {
      try {
        fs.rmSync(hiddenDir, { recursive: true, force: true });
      } catch (_) {}
      return { success: false, error: 'Blocked delete due to security validation' };
    }
    try {
      fs.renameSync(summaryPath, hiddenSummaryPath);
    } catch (err) {
      try {
        fs.rmSync(hiddenDir, { recursive: true, force: true });
      } catch (_) {}
      return { success: false, error: `Failed to hide summary: ${err.message}` };
    }

    // Record the pending delete + start MAIN's deadline timer.
    const deadline = Date.now() + DELETE_WINDOW_MS;
    const entry = {
      id,
      meeting,
      // The exact `summary_file` string the renderer's list is keyed on, so a
      // rehydrating renderer can match this note.
      summaryFileKey: summaryFile,
      hiddenDir,
      originalSummaryPath: summaryPath,
      hiddenSummaryPath,
      canonicalSummary,
      ancillaryPaths: ancillaryPaths.filter((p) => !markerCandidates.has(p)),
      markerPaths: ancillaryPaths.filter((p) => markerCandidates.has(p)),
      transferMediaDir,
      deadline,
      state: 'pending',
      timer: null,
    };
    entry.timer = setTimeout(() => {
      void commitPendingDelete(id);
    }, DELETE_WINDOW_MS);
    pendingDeletes.set(id, entry);
    pendingDeleteBySummary.set(canonicalSummary, id);

    return { success: true, id, deadline };
  } catch (error) {
    console.error('Delete meeting error:', error);
    return { success: false, error: error.message };
  }
}));

// Undo a soft-delete (#234): rename the hidden summary back to its original path
// so the note reappears in every backend scan. Near-infallible (one same-
// filesystem rename). Loses only once the window has started committing.
ipcMain.handle('undo-delete-meeting', async (event, id) => {
  try {
    if (!isSafePendingId(id)) {
      return { success: false, error: 'Invalid delete id' };
    }
    const entry = pendingDeletes.get(id);
    if (!entry || entry.state !== 'pending') {
      // Missing or already committing — Undo loses once the commit starts.
      return { success: false, error: 'nothing to undo' };
    }
    // No-clobber: if the original path is now occupied (e.g. the user re-recorded
    // the same-stem note during the window), refuse — keep the tombstone intact.
    // lstat (not existsSync) so a DANGLING symlink there also counts as occupied.
    // The residual TOCTOU between this check and the renameSync below is accepted:
    // single-user desktop, synchronous handler, sub-ms window; Node has no atomic
    // rename-no-replace.
    if (pathIsOccupied(entry.originalSummaryPath)) {
      console.error(`Undo: original path occupied, refusing to clobber: ${entry.originalSummaryPath}`);
      return { success: false, error: 'restore target already exists' };
    }
    // Restore the single summary with one same-filesystem rename.
    try {
      fs.renameSync(entry.hiddenSummaryPath, entry.originalSummaryPath);
    } catch (err) {
      return { success: false, error: `Undo failed: ${err.message}` };
    }
    // Success — clear the timer, drop the entry + its scaffold dir.
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    removeHiddenScaffold(entry.hiddenDir);
    pendingDeletes.delete(id);
    if (pendingDeleteBySummary.get(entry.canonicalSummary) === id) {
      pendingDeleteBySummary.delete(entry.canonicalSummary);
    }
    return { success: true, meeting: entry.meeting };
  } catch (error) {
    console.error('Undo delete meeting error:', error);
    return { success: false, error: error.message };
  }
});

// Explicit COMMIT (#234): the user dismissed the toast (or its window elapsed and
// the renderer wants to finalize now). Moves the note's files to the trash.
// Idempotent: an unknown / already-committed id is a success (nothing to do).
ipcMain.handle('commit-delete-meeting', async (event, id) => {
  try {
    if (!isSafePendingId(id)) {
      return { success: false, error: 'Invalid delete id' };
    }
    const outcome = await commitPendingDelete(id);
    if (outcome !== 'done') {
      return { success: false, error: 'The note could not be deleted.' };
    }
    return { success: true };
  } catch (error) {
    console.error('Commit delete meeting error:', error);
    return { success: false, error: error.message };
  }
});

// List the notes with an in-flight soft-delete, so a freshly-loaded renderer can
// rehydrate its Undo toasts (MAIN owns the deadline — the renderer must not
// invent its own). Returns the exact `summary_file` string each note is listed
// under, plus the id + deadline + meeting for the toast.
ipcMain.handle('list-pending-deletes', async () => {
  const pending = [];
  for (const entry of pendingDeletes.values()) {
    if (entry.state !== 'pending') continue;
    pending.push({
      id: entry.id,
      summaryFile: entry.summaryFileKey,
      deadline: entry.deadline,
      meeting: entry.meeting,
    });
  }
  return { success: true, pending };
});

// Queue status handler
ipcMain.handle('get-queue-status', async () => {
  return {
    success: true,
    isProcessing,
    queueSize: processingQueue.length,
    currentJob: currentProcessingJob?.sessionName || null,
    currentReprocesses: Array.from(activeReprocessJobs),
    hasRecording: currentRecordingProcess !== null || systemAudioRecordingActive,
    isPaused: recordingRuntimeState.isPaused,
    elapsedSeconds: (currentRecordingProcess !== null || systemAudioRecordingActive)
      ? getRecordingElapsedSeconds()
      : (isProcessing && currentProcessingStartedAtMs
          ? Math.floor((Date.now() - currentProcessingStartedAtMs) / 1000)
          : 0),
    sessionName: currentRecordingSessionName,
    recordingId: systemAudioRecordingActive && recordingRuntimeState.startedAtMs
      ? String(recordingRuntimeState.startedAtMs) : null,
    ...(ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_HOLD_CAPTURE_ACK === '1'
      ? { pendingRecordingStarts } : {}),
    chatSummaryFile: systemAudioRecordingActive
      ? (currentRecordingAppendTarget || activeSysAudioSummaryFile) : null,
    // The note (summary-file realpath) an active continue/resume is recording
    // INTO, so the renderer can tell "recording this note" from "recording a
    // different one" by identity rather than by the (collidable) display name.
    // Null for a fresh new-note recording (no existing target) or when idle.
    recordingSummaryFile:
      (currentRecordingProcess !== null || systemAudioRecordingActive)
        ? (currentRecordingAppendTarget || null)
        : null,
    // The real note file the CURRENT recording/processing session produces (the
    // instant-stop placeholder written at stop, then rewritten in place by the
    // pipeline). Lets useMeetings dedupe the synthetic "__live__/…" row against
    // the real note once it exists, so one recording is never shown twice
    // (#bug4). Deterministic from the audio stem, so it's the same key across
    // this session's recording → processing phases.
    //
    // Precedence matters: prefer the ACTIVE recording's key over a PROCESSING
    // job's. In the supported back-to-back flow (stop meeting A → immediately
    // start meeting B while A is still processing), `sessionName` reports B (the
    // recording), so liveSummaryFile must also be B's — otherwise it'd be A's,
    // A's note is already in the list, and B's live row would be wrongly dropped
    // (B shows no row at all). At B's own stop, teardown nulls
    // activeSysAudioSummaryFile before currentProcessingJob is set to B, so the
    // fallback still yields B and the intended dedup against B's placeholder
    // fires. Only the Parakeet instant-stop path writes a placeholder, so this
    // only actually bites there; Whisper/import have no placeholder (dedup is a
    // no-op) and it's null when idle.
    liveSummaryFile: activeSysAudioSummaryFile || currentProcessingJob?.summaryFile || null,
  };
});

// Push a chunk of raw 16 kHz INTERLEAVED STEREO float32 audio (mic=L,
// system=R) to the live transcribe sidecar's stdin. Renderer decimates its
// two pre-merge Web Audio taps and calls this every ~256 ms. We expect
// either a Node Buffer or a TypedArray; both stringify safely to bytes via
// the same write() call. No-op if the sidecar isn't running (e.g. spawn
// failed, or recording ended).
// Back-pressure-aware write to the live-transcribe sidecar's stdin (#357).
// stdin.write() returns false when the OS pipe buffer is full; ignoring that
// signal lets a stalled sidecar force main to buffer live audio unboundedly on
// the JS heap. We honor it: once back-pressured, queue chunks and flush them on
// the stream's 'drain' event (listener installed in spawnLiveTranscribe). The
// queue is bounded — under a genuine stall (which Fix #1's Python keep-pace
// guard makes very unlikely) we drop the OLDEST (stalest) audio rather than grow
// the heap without limit. Reaching the cap needs ~64 s of *continuous*
// back-pressure, i.e. a sidecar that has effectively hung: at that point the
// live transcript is already compromised and dropping (which can splice a gap
// into the live FINAL) is the least-bad option — the post-stop batch
// transcription reads the on-disk recording and is unaffected. All state is
// per-process (bound on `proc` in spawnLiveTranscribe) so a quick stop→start
// can't bleed a stale queue into the new sidecar.
const LIVE_STDIN_MAX_QUEUE_BYTES = 8 * 1024 * 1024; // ≈ 64 s of 16 kHz stereo float32

function writeLiveChunk(proc, buf) {
  if (proc._stdinBackpressured) {
    proc._stdinQueue.push(buf);
    proc._stdinQueueBytes += buf.length;
    // Bound the queue: drop the oldest chunk(s) once we exceed the cap. Keep at
    // least the chunk we just pushed so a single oversized buffer still flows.
    while (proc._stdinQueueBytes > LIVE_STDIN_MAX_QUEUE_BYTES
           && proc._stdinQueue.length > 1) {
      const dropped = proc._stdinQueue.shift();
      proc._stdinQueueBytes -= dropped.length;
      proc._stdinDroppedBytes += dropped.length;
    }
    return;
  }
  if (!proc.stdin.write(buf)) proc._stdinBackpressured = true;
}

ipcMain.on('live-transcribe-chunk', (event, payload) => {
  const proc = liveTranscribeProcess;
  if (!proc || proc.killed) return;
  if (!payload) return;
  // Teardown race: on stop we end/kill the sidecar, but the renderer may push
  // one more in-flight chunk → an async "write after end" error. Skip the write
  // once stdin is no longer writable so we don't log a spurious error on every
  // recording stop.
  const stdin = proc.stdin;
  if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) return;
  // Renderer side sends an ArrayBuffer; Electron's IPC layer hands us a
  // Buffer here. If a TypedArray slipped through, normalise.
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  try {
    writeLiveChunk(proc, buf);
  } catch (e) {
    // EPIPE means Python exited (e.g. crashed). Drop silently; the exit
    // handler will null out the process ref.
    sendDebugLog(`live-transcribe-chunk write failed: ${e.message}`);
  }
});

// Optional explicit stop signal (mirrors live-transcribe-chunk on the
// send channel). stop-recording-ui already calls stopLiveTranscribe, so
// this is mostly defensive — e.g. if the renderer wants to tear down the
// sidecar without ending the recording (it doesn't today, but a future
// "pause live transcription" toggle could).
ipcMain.on('live-transcribe-stop', () => {
  stopLiveTranscribe();
});

// Returns the current live transcript buffer for the in-flight recording.
// Used by LiveTranscriptPanel after a late mount (e.g. user navigated away
// and back during recording) to backfill segments before subscribing to
// `live-transcript-chunk` for the tail. Returns an empty array when no
// recording is active.
ipcMain.handle('get-live-transcript-state', async () => {
  return {
    success: true,
    sessionName: liveTranscriptState.sessionName,
    segments: liveTranscriptState.segments.slice(),
    priorSegments: (liveTranscriptState.priorSegments || []).slice(),
    ready: liveTranscriptState.ready,
    error: liveTranscriptState.error,
  };
});

// Spawn the Python transcribe-stream sidecar that produces live partials for
// the renderer-driven capture (Parakeet engine only). Wires its stdout NDJSON
// to the live-transcript-{ready,chunk,error} IPC events the renderer consumes.
function spawnLiveTranscribe(sessionName) {
  if (liveTranscribeProcess) {
    // Race-safe restart: a quick stop→start can land here while the
    // previous subprocess is still draining its stdin. Skipping the
    // spawn would silently leave the new session with no live
    // transcription. Force-stop the old one and reset state so we
    // always end up with a fresh sidecar.
    sendDebugLog('Live transcribe sidecar still present at new start; forcing restart');
    stopLiveTranscribe();
    liveTranscribeProcess = null;
    liveTranscribeSessionName = null;
    liveTranscribeStdoutBuf = '';
  }
  // Local Parakeet + VAD only (spawned for the parakeet engine alone), so it
  // needs neither the cloud key, the adapter token nor cloud ASR credentials.
  const env = getBackendEnv();
  parakeetLoadStartedAt = Date.now();
  liveTranscribeProcess = spawn(getBackendPath(), ['transcribe-stream'], {
    cwd: getBackendCwd(),
    env,
    // Default {pipe, pipe, pipe} — we need stdin to push audio in and
    // stdout to parse the LIVE_* protocol.
  });
  liveTranscribeSessionName = sessionName;
  liveTranscribeStdoutBuf = '';

  // Per-instance drain promise: resolves when THIS process has fully closed
  // its stdio (all stdout `data` events processed), not merely exited. We bind
  // the resolver to `proc` so a quick stop→start can't have the old process's
  // teardown resolve/null the NEW process's state (#207 review-2, Finding 2).
  const proc = liveTranscribeProcess;
  proc._drainResolve = null;
  proc._drainPromise = new Promise((resolve) => {
    proc._drainResolve = resolve;
  });

  // stdin back-pressure state (#357): honored by writeLiveChunk(). Flushed on
  // 'drain' below. Per-process so a quick stop→start starts with an empty queue.
  proc._stdinBackpressured = false;
  proc._stdinQueue = [];
  proc._stdinQueueBytes = 0;
  proc._stdinDroppedBytes = 0;
  proc.stdin.on('drain', () => {
    proc._stdinBackpressured = false;
    while (proc._stdinQueue.length > 0
           && proc.stdin.writable && !proc.stdin.writableEnded) {
      const chunk = proc._stdinQueue.shift();
      proc._stdinQueueBytes -= chunk.length;
      if (!proc.stdin.write(chunk)) { proc._stdinBackpressured = true; break; }
    }
    if (proc._stdinDroppedBytes > 0) {
      sendDebugLog(
        `live-transcribe stdin back-pressure: dropped ${proc._stdinDroppedBytes} `
        + 'bytes of stale audio while the sidecar was behind',
      );
      proc._stdinDroppedBytes = 0;
    }
  });

  proc.stdout.on('data', (data) => {
    // Drop output from a superseded process. On a quick stop→start the OLD
    // sidecar may still be draining; without this guard its stdout would write
    // into the global buffer / liveTranscriptState and contaminate the NEW
    // recording with stale segments (#207 review, Blocker 1).
    if (liveTranscribeProcess !== proc) return;
    // Stdout arrives in arbitrary-sized chunks; concatenate then split on
    // newlines so a multi-line frame straddling reads is handled.
    liveTranscribeStdoutBuf += data.toString();
    let nl;
    while ((nl = liveTranscribeStdoutBuf.indexOf('\n')) !== -1) {
      const line = liveTranscribeStdoutBuf.slice(0, nl);
      liveTranscribeStdoutBuf = liveTranscribeStdoutBuf.slice(nl + 1);
      handleLiveTranscribeLine(line);
    }
  });

  proc.stderr.on('data', (data) => {
    // Python logger output goes to stderr — bubble through debug log
    // without spamming the renderer.
    sendDebugLog(`[live-transcribe] ${data.toString().trim()}`);
  });

  attachProcessingStderr(proc, 'live-transcribe');

  // Wait on `close`, not `exit`: `exit` fires when the child terminates but
  // does NOT guarantee stdout is fully drained and every `data` event has been
  // processed — so the FINAL segment may not yet be in liveTranscriptState.
  // `close` fires only after all stdio streams have closed, which is the
  // correct barrier for the #207 fallback snapshot (review-2, Finding 1).
  proc.on('close', (code, signal) => {
    sendDebugLog(`Live transcribe sidecar closed code=${code} signal=${signal}`);
    // Only clear globals if THIS process is still the active one. A quick
    // stop→start may have already installed a fresh sidecar; nulling here
    // would destroy the new process's state (review-2, Finding 2).
    if (liveTranscribeProcess === proc) {
      liveTranscribeProcess = null;
      liveTranscribeSessionName = null;
      liveTranscribeStdoutBuf = '';
      // Clear the load clock if the sidecar died before LIVE_READY, so a later
      // path can't log a duration against this stale stamp.
      parakeetLoadStartedAt = 0;
    }
    // Unblock this instance's drain waiter (#207, Fix 2) now that all stdout
    // has been flushed and parsed by the stdout handler above. Resolver is
    // bound to `proc`, so it only ever resolves for the right process.
    if (proc._drainResolve) {
      const resolve = proc._drainResolve;
      proc._drainResolve = null;
      resolve();
    }
  });

  proc.on('error', (err) => {
    sendDebugLog(`Live transcribe sidecar error: ${err.message}`);
    // A spawn-time error means `close` may never fire — unblock the drain
    // waiter so the fallback snapshot doesn't hang on a process that died.
    if (proc._drainResolve) {
      const resolve = proc._drainResolve;
      proc._drainResolve = null;
      resolve();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('live-transcript-error', {
        sessionName,
        stage: 'spawn',
        message: err.message,
      });
    }
  });

  // stdin emits 'error' asynchronously when a write completes against a
  // closed pipe (the sync try/catch around stdin.write only catches
  // immediate errors). Without a listener, EPIPE bubbles to uncaught and
  // crashes the main process. Race window: chunks queued in the IPC
  // pipeline land here after the sidecar exited (stop, crash, kill).
  proc.stdin.on('error', (err) => {
    if (err && err.code === 'EPIPE') {
      // Expected when Python exited mid-write. The exit handler will
      // null the ref so subsequent chunks short-circuit at the guard.
      return;
    }
    sendDebugLog(`Live transcribe stdin error: ${err.message}`);
  });
}

// Shared LIVE_* line handler used by the transcribe-stream stdout parser.
// Keeps the per-line semantics (buffer mutation + IPC emit) in one place
// so the legacy `record --live` path and this sidecar path stay in lock
// step if we ever extend the protocol.
function handleLiveTranscribeLine(line) {
  const sessionName = liveTranscribeSessionName;
  if (line.startsWith('LIVE_READY:')) {
    if (parakeetLoadStartedAt) {
      sendDebugLog(`[parakeet-load] model ready in ${Date.now() - parakeetLoadStartedAt}ms (transcribe-stream)`);
      parakeetLoadStartedAt = 0;
    }
    liveTranscriptState.ready = true;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('live-transcript-ready', { sessionName });
    }
    return;
  }
  if (line.startsWith('LIVE_SEG:')) {
    try {
      const seg = JSON.parse(line.slice('LIVE_SEG:'.length));
      const segment = {
        text: seg.text,
        start: seg.start,
        end: seg.end,
        isFinal: !!seg.is_final,
        // 'You' | 'Others', set directly by the Python sidecar from which
        // channel (mic vs system) produced this segment — a structural
        // fact, not a client-side RMS guess.
        speaker: seg.speaker,
        // Speech the model could not make out; text is empty.
        ...(seg.unclear ? { unclear: true } : {}),
      };
      // Invariant maintained on liveTranscriptState.segments: chronologically
      // sorted finals first, followed by at most one in-progress partial per
      // speaker trailing at the end. With two independent channels now
      // emitting interleaved streams, "replace whatever the last array entry
      // is" (the old single-stream logic) would clobber one channel's
      // in-progress partial with the other's, and a final released late by
      // the bleed-dedup hold could land out of chronological order relative
      // to a still-ongoing utterance on the other channel. Splitting finals
      // from trailing partials and inserting each in its own lane fixes both.
      const speakerKey = segment.speaker === 'Others' ? 'Others' : 'You';
      let splitIdx = liveTranscriptState.segments.length;
      while (splitIdx > 0 && !liveTranscriptState.segments[splitIdx - 1].isFinal) splitIdx--;
      const finals = liveTranscriptState.segments.slice(0, splitIdx);
      const partials = liveTranscriptState.segments.slice(splitIdx);
      if (segment.isFinal) {
        let insertAt = finals.length;
        while (insertAt > 0 && finals[insertAt - 1].start > segment.start) insertAt--;
        finals.splice(insertAt, 0, segment);
        // Only drop a same-speaker partial if it could plausibly BE the
        // utterance this final supersedes (started before this final's
        // utterance ended). A bleed-delayed final can arrive well after
        // the SAME speaker has already started a newer, unrelated
        // utterance — dropping every same-speaker partial indiscriminately
        // would clobber that unrelated one until its next partial tick.
        const remainingPartials = partials.filter(
          (s) => (s.speaker === 'Others' ? 'Others' : 'You') !== speakerKey
            || s.start > segment.end,
        );
        liveTranscriptState.segments = [...finals, ...remainingPartials];
      } else {
        const otherPartials = partials.filter(
          (s) => (s.speaker === 'Others' ? 'Others' : 'You') !== speakerKey,
        );
        liveTranscriptState.segments = [...finals, ...otherPartials, segment];
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('live-transcript-chunk', { sessionName, segment });
      }
    } catch (e) {
      sendDebugLog(`LIVE_SEG parse error (sidecar): ${e.message}`);
    }
    return;
  }
  if (line.startsWith('LIVE_ERROR:')) {
    try {
      const payload = JSON.parse(line.slice('LIVE_ERROR:'.length));
      liveTranscriptState.error = payload;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('live-transcript-error', {
          sessionName, ...payload,
        });
      }
    } catch (e) {
      sendDebugLog(`LIVE_ERROR parse error (sidecar): ${e.message}`);
    }
  }
}

// Tear down the live transcribe sidecar. Closing stdin is the clean
// shutdown signal — Python's read loop hits EOF, drains the VAD, exits.
// Falls back to SIGTERM after a short wait if it doesn't exit on its own.
//
// Returns a promise that resolves once the sidecar has fully exited (or
// immediately if there was none). The #207 fallback snapshot awaits this so
// it captures the FINAL segment of the last utterance, which Python only emits
// after stdin EOF (Fix 2). Callers that don't care can ignore the return value.
function stopLiveTranscribe() {
  const proc = liveTranscribeProcess;
  if (!proc) return Promise.resolve();
  // The per-instance drain promise (installed in spawnLiveTranscribe) resolves
  // on this process's `close` — bound to `proc`, so a double-stop or a
  // quick restart can't cross resolvers between processes (review-2, Finding 2).
  const exited = proc._drainPromise || Promise.resolve();
  try {
    // Flush any back-pressure queue (#357) into stdin before ending it.
    // Chunks held in proc._stdinQueue haven't reached Node's write buffer yet,
    // so a stop while back-pressured would otherwise discard the tail of the
    // last utterance and truncate Python's live FINAL. Handing them to write()
    // now lets end() flush them to the sidecar; Node buffers past the OS pipe
    // limit here, which is fine for a one-shot drain at teardown.
    if (proc._stdinQueue && proc._stdinQueue.length > 0
        && proc.stdin.writable && !proc.stdin.writableEnded) {
      for (const chunk of proc._stdinQueue) proc.stdin.write(chunk);
    }
    if (proc._stdinQueue) { proc._stdinQueue = []; proc._stdinQueueBytes = 0; }
    proc.stdin.end();
  } catch (_) { /* already closed */ }
  // Watchdog: if THIS Python process hasn't exited in SIDECAR_KILL_WATCHDOG_MS,
  // force kill. Bind to `proc`, not the global liveTranscribeProcess: after a
  // quick stop→start the global already points at the NEW sidecar, so the old
  // hung process would never be recognized and killed (#207 review, Blocker 1).
  setTimeout(() => {
    if (!proc.killed) {
      try { proc.kill('SIGTERM'); } catch (_) {}
    }
  }, SIDECAR_KILL_WATCHDOG_MS);
  return exited;
}

// Sync read of the active ASR engine. Reads the JSON directly so we don't
// spawn a Python subprocess on
// every recording start just to ask. Default 'parakeet' matches the
// Python migration (fresh installs default to Parakeet); existing users
// will have had transcription_engine written on their first launch by
// Config._migrate_transcription_engine.
function loadTranscriptionEngine() {
  const engine = readConfigFile(configJsonPath())?.transcription_engine;
  if (engine === 'whisper' || engine === 'openai-asr') return engine;
  return 'parakeet';
}

// Sync read of the transcription engine + model + language for
// transcription_completed's analytics properties. One config.json read
// (mirrors loadTranscriptionEngine's no-subprocess approach) rather than
// three separate ones on this hot path.
function loadTranscriptionContext() {
  try {
    const cfg = readConfigFile(configJsonPath());
    if (!cfg) {
      return { engine: 'parakeet', model: 'parakeet', language: 'auto' };
    }
    const rawEngine = cfg.transcription_engine;
    const engine = (rawEngine === 'whisper' || rawEngine === 'openai-asr') ? rawEngine : 'parakeet';
    let model;
    if (engine === 'whisper') {
      model = sanitizeModelForAnalytics(cfg.whisper_model);
    } else if (engine === 'openai-asr') {
      model = sanitizeModelForAnalytics(cfg.openai_asr_model) || 'whisper-1';
    } else {
      // Parakeet has no separate user-selectable model today (single bundled
      // default) -- report the engine name rather than guess a variant id.
      model = 'parakeet';
    }
    return {
      engine,
      model,
      language: cfg.language || 'auto',
    };
  } catch (_) {
    return { engine: 'parakeet', model: 'parakeet', language: 'auto' };
  }
}

// Sync read of the summarization provider + model for
// summarization_completed's analytics properties.
function loadSummarizationContext() {
  try {
    const cfg = readConfigFile(configJsonPath());
    if (!cfg) {
      return { provider: 'local', model: 'unknown' };
    }
    const provider = cfg.ai_provider || 'local';
    return {
      provider,
      model: provider === 'cloud'
        ? sanitizeModelForAnalytics(cfg.cloud_model)
        : sanitizeModelForAnalytics(cfg.model),
    };
  } catch (_) {
    return { provider: 'local', model: 'unknown' };
  }
}

// Sync config.json flag reads (no Python subprocess just to read a boolean).
// Defaults live in config-flags.js, mirrored from src/config.py.
function loadAutoDetectMeetingsEnabled() {
  return readConfigFlag(configJsonPath(), 'auto_detect_meetings_enabled');
}

function loadAutoOpenSettings() {
  return normalizeAutoOpenSettings(readConfigFile(configJsonPath()));
}

// Caller recognition (iMCP) is opt-in: only a literal true turns it on,
// matching Config.get_caller_id_enabled.
function loadCallerIdEnabled() {
  return readConfigFlag(configJsonPath(), 'caller_id_enabled');
}

// Decides whether createTray() should run at all without spawning Python.
function loadShowMenuBarIconEnabled() {
  return readConfigFlag(configJsonPath(), 'show_menu_bar_icon');
}

// Read fresh on every update-gate tick so flipping the toggle in Settings takes
// effect without a relaunch.
function loadAutoInstallWhenIdleEnabled() {
  return readConfigFlag(configJsonPath(), 'auto_install_when_idle');
}

// Global recording state management
let systemAudioRecordingActive = false;  // Track system audio recording for tray/quit
// Toggle renderer background-throttling to match recording state (#442 review).
// While recording we must NOT throttle — capture is renderer-owned (MediaRecorder
// timeslice + silence-auto-stop interval + the live-tap) and can run with the
// window hidden (auto-detect starts without showing it), where Chromium would
// otherwise clamp timers. When not recording we allow throttling so a
// backgrounded-idle app doesn't waste CPU. Reads the flag, so it's correct
// regardless of which start/stop path called it. Idempotent + fail-safe.
function applyRecordingBackgroundThrottling() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    // setBackgroundThrottling(allowed): true = throttle when hidden (default),
    // false = never throttle. We disallow throttling while recording.
    mainWindow.webContents.setBackgroundThrottling(!systemAudioRecordingActive);
  } catch (_) { /* older Electron / no webContents — harmless */ }
}
let currentRecordingProcess = null;
let currentRecordingSessionName = null;  // Surfaced in get-queue-status so renderer knows which meeting is live
// Counts recordings started, so a deferred auto-stop can tell that the
// recording it was meant for has been replaced (#262).
let recordingStartCount = 0;
/** Write `text` to a new file only the user can read. False when it could not
 *  be written whole; a part this call wrote is removed again. */
function writePrivateTemp(filePath, text) {
  try {
    fs.writeFileSync(filePath, text, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') { try { fs.rmSync(filePath, { force: true }); } catch (_) { /* best effort */ } }
    sendDebugLog(`could not write temp file ${path.basename(filePath)}: ${e.message}`);
    return false;
  }
}

// Draft stems recorded under in this launch.
const startedDraftStems = new Set();
/** Whether `name`'s draft file is one a recording of this launch used. Names
 *  that differ only in case are the same file only on a disk that ignores
 *  case, so the disk decides, not the platform. */
function isStartedDraft(name) {
  const stem = safeSessionStem(name);
  const file = userNotesFilePath(getOutputDir(), name);
  for (const started of startedDraftStems) {
    if (started === stem) return true;
    if (started.toLowerCase() !== stem.toLowerCase()) continue;
    try {
      const a = fs.statSync(file);
      const b = fs.statSync(userNotesFilePath(getOutputDir(), started));
      if (a.dev === b.dev && a.ino === b.ino) return true;
    } catch (_) { /* one of them is missing: two names, two files */ }
  }
  return false;
}
let processingQueue = [];

// ── End orphan-recording cleanup ────────────────────────────────────────
// Live-transcript ring buffer for the in-flight recording. Populated by the
// Python `record --live` subprocess's LIVE_SEG: stdout lines. The renderer
// subscribes to `live-transcript-chunk` for new entries and calls
// `liveTranscript.getState()` after a late mount to backfill. Reset on every
// fresh recording start so a previous session's segments don't leak into
// the next note. ``ready`` flips true once the Python side has loaded the
// Parakeet model; ``error`` carries the last failure reason (model failed
// to load, MLX missing, etc.) for the UI to surface.
let liveTranscriptState = {
  sessionName: null,
  // The note (summary-file realpath) this buffer belongs to, used to decide
  // whether a resume/continue is continuing THIS note (carry its prior
  // segments) or a different one (start fresh). Set at start for appends and
  // stamped at stop for a fresh recording once its landing note is known — so
  // matching on it is unambiguous even when two notes share the default "Note"
  // name (session name alone would collide).
  summaryFile: null,
  segments: [],
  // Display-only carry-over: the finalised segments from the PREVIOUS
  // recording into this same note, preserved across a resume/continue so the
  // live bar shows earlier speech instead of starting blank. Kept SEPARATE
  // from `segments` on purpose — the resumed sidecar restarts its clock at 0,
  // so folding these into the chronologically-sorted `segments` would misorder
  // them, and including them in the stop-time snapshot/append would duplicate
  // text the note already holds on disk. Rendered before the live tail; never
  // fed to the snapshot/placeholder/append pipeline.
  priorSegments: [],
  ready: false,
  error: null,
};

// Sidecar Python `transcribe-stream` subprocess used by the system-audio
// path. The renderer captures mic + system audio on separate Web Audio
// taps, downsamples each to 16 kHz, interleaves them into stereo (mic=L,
// system=R — NOT mixed to mono), and pushes chunks here via
// `live-transcribe-chunk`; we pipe them into this process's stdin. The
// sidecar de-interleaves and transcribes each channel independently so
// LIVE_SEG's `speaker` field is a structural fact, not a guess. Its
// stdout is parsed the same way
// the in-process `record --live` stdout is — same LIVE_READY / LIVE_SEG /
// LIVE_ERROR protocol, same liveTranscriptState mutations, same IPC
// events emitted to the renderer.
// How long stopLiveTranscribe() lets Python drain + emit its FINAL segment
// before force-killing the sidecar. The fallback snapshot's drain wait is
// aligned to the same value so the snapshot never times out ahead of the kill.
const SIDECAR_KILL_WATCHDOG_MS = 5000;
let liveTranscribeProcess = null;
let liveTranscribeSessionName = null;
let liveTranscribeStdoutBuf = '';
// The drain barrier (#207, Fix 2) now lives per process instance on
// `proc._drainPromise` / `proc._drainResolve` (installed in
// spawnLiveTranscribe). stopLiveTranscribe() only closes stdin and returns
// immediately, but Python still needs a moment to drain its VAD and emit the
// FINAL segment of the last utterance; the fallback snapshot awaits that
// instance's promise so it captures the final segment instead of racing ahead
// of it — and a quick restart can't cross resolvers between processes.
let isProcessing = false;
let currentProcessingJob = null;
// Wall-clock start of the in-flight queue job, so the processing timer advances
// for jobs with no recording elapsed (e.g. an imported file). Recordings keep
// using their draft start time on the renderer side.
let currentProcessingStartedAtMs = null;
// Reprocess runs as a side-channel from the main processing queue (different
// Python command, started directly from the reprocess-meeting IPC). Tracked
// here so the renderer can show "this note is being regenerated" on Home
// without confusing it with a queued recording. One entry per job, not per
// note: two jobs can run on the same note (a title and a report), and the first
// to finish must not take the other's protection away. Entries are removed in
// each IPC's finally so a Python crash or spawn error doesn't leave them stuck.
const activeReprocessJobs = new Set();

// Registers a rewrite of a note; the returned function ends exactly this one.
function beginNoteJob(summaryFile, sessionName) {
  const job = { summaryFile, sessionName: sessionName || null };
  activeReprocessJobs.add(job);
  return () => activeReprocessJobs.delete(job);
}

let recordingRuntimeState = {
  startedAtMs: null,
  pausedAtMs: null,
  pausedTotalMs: 0,
  isPaused: false
};
let ollamaProcess = null;  // Track spawned Ollama process for cleanup on quit
let ollamaPid = null;      // Store PID separately since unref() disconnects the process

// Content-free crash/force-quit detection (report Appendix: ~8% of macOS
// recordings never fire recording_stopped at all -- a silent gap in the
// activation funnel). Written when a recording starts, deleted on a clean
// stop; if it's still there at the NEXT launch, the previous run never
// reached stop-recording-ui's cleanup.
function getRecordingActiveMarkerPath() {
  return path.join(getUserDataDir(), '.recording-active');
}

function markRecordingActiveOnDisk() {
  try {
    fs.writeFileSync(getRecordingActiveMarkerPath(), String(Date.now()));
  } catch (_) {
    // Best-effort -- a failed write just means this diagnostic is unavailable
  }
}

function clearRecordingActiveMarker() {
  try {
    fs.unlinkSync(getRecordingActiveMarkerPath());
  } catch (_) {
    // Already gone / never written -- fine
  }
}

// Called once at startup, after initTelemetry. Emits a synthetic
// recording_stopped for the previous run's recording if it never cleanly
// stopped, then clears the marker so it can't re-fire on a later launch.
function checkForOrphanedRecording() {
  try {
    if (fs.existsSync(getRecordingActiveMarkerPath())) {
      trackEvent('recording_stopped', { reason: 'unclean_shutdown' });
    }
  } catch (_) {
    // Silent fail
  } finally {
    clearRecordingActiveMarker();
  }
}

function resetRecordingRuntimeState() {
  recordingRuntimeState = {
    startedAtMs: null,
    pausedAtMs: null,
    pausedTotalMs: 0,
    isPaused: false
  };
  // Instant stop: drop the recording's predicted summary path on teardown so it
  // can't be read for a later session (open sets a fresh one). Not nulled in
  // close-system-audio-file, which races stop-recording-ui — this runs at the
  // end of stop, after the placeholder is written.
  activeSysAudioSummaryFile = null;
  // Folded in here (rather than at each of this function's call sites) so
  // every teardown path -- clean stop, a failed start, or the quit-time
  // cleanup -- consistently clears the crash/force-quit marker.
  clearRecordingActiveMarker();
}

function startRecordingRuntimeState() {
  recordingRuntimeState = {
    // This timestamp is also the recording ID exposed to the renderer. Keep
    // it unique even when two starts land in the same millisecond.
    startedAtMs: Math.max(Date.now(), (startRecordingRuntimeState.lastId || 0) + 1),
    pausedAtMs: null,
    pausedTotalMs: 0,
    isPaused: false
  };
  startRecordingRuntimeState.lastId = recordingRuntimeState.startedAtMs;
  markRecordingActiveOnDisk();
}

function markRecordingPaused() {
  if (!recordingRuntimeState.startedAtMs || recordingRuntimeState.isPaused) {
    return;
  }
  recordingRuntimeState.isPaused = true;
  recordingRuntimeState.pausedAtMs = Date.now();
  updateTrayMenu(); // offers Resume Recording
}

function markRecordingResumed() {
  if (!recordingRuntimeState.isPaused) {
    return;
  }
  if (recordingRuntimeState.pausedAtMs) {
    recordingRuntimeState.pausedTotalMs += Date.now() - recordingRuntimeState.pausedAtMs;
  }
  recordingRuntimeState.isPaused = false;
  recordingRuntimeState.pausedByHand = false;
  recordingRuntimeState.pausedAtMs = null;
  updateTrayMenu();
}

function getRecordingElapsedSeconds() {
  if (!recordingRuntimeState.startedAtMs) {
    return 0;
  }

  let pausedMs = recordingRuntimeState.pausedTotalMs;
  if (recordingRuntimeState.isPaused && recordingRuntimeState.pausedAtMs) {
    pausedMs += Date.now() - recordingRuntimeState.pausedAtMs;
  }

  return Math.max(
    0,
    Math.floor((Date.now() - recordingRuntimeState.startedAtMs - pausedMs) / 1000)
  );
}

// Inactivity watchdog for long-running backend subprocesses (transcribe +
// summarise). A fixed kill-timeout punishes slow-but-alive work — a 3-hour
// meeting transcribing on a cold or CPU-only machine can legitimately run
// past 30 minutes — while no timeout at all wedges the processing queue
// forever behind a hung process. Instead we kill only after a window with
// zero stdout/stderr activity. The Python pipeline emits HEARTBEAT: lines
// per transcription chunk precisely so this timer keeps resetting while
// real work is happening. 8 minutes covers a cold model load plus a stalled
// chunk with margin, and still reaps a truly hung process ~4x faster than
// the old fixed 30-minute timer.
const TRANSCRIBE_INACTIVITY_MS = 8 * 60 * 1000;

// Live watchdogs, frozen across system sleep. Node's timer clock advances
// during sleep on Apple Silicon and Windows, so a lid-close while processing
// would otherwise fire the inactivity deadline the moment the machine wakes —
// killing a suspended-but-healthy subprocess before it gets a chance to emit
// its next heartbeat. Freezing on 'suspend' (before sleep, so there's no race
// with an already-expired timer on wake) and re-arming on 'resume' gives the
// resumed process a full fresh window.
const activeInactivityWatchdogs = new Set();
// True between powerMonitor 'suspend' and 'resume'. A watchdog created in
// the suspend→sleep gap (the queue can start its next job there) must not
// arm — its deadline would include the slept wall-clock and fire on wake.
let systemSuspendedForWatchdogs = false;

function makeInactivityWatchdog(proc, ms, label) {
  let timer = null;
  let timedOut = false;
  const arm = () => {
    timer = setTimeout(() => {
      timer = null;
      timedOut = true;
      activeInactivityWatchdogs.delete(watchdog);
      console.error(`${label} produced no output for ${Math.round(ms / 60000)} minutes, killing`);
      sendDebugLog(`${label} inactive for ${Math.round(ms / 60000)} minutes — killing process`);
      try { proc.kill(); } catch { /* process already gone */ }
    }, ms);
  };
  const watchdog = {
    // Retain the cause after clear(): close handlers need it after cleanup.
    get timedOut() { return timedOut; },
    // Any stdout/stderr activity proves liveness — push the deadline out.
    reset() {
      if (timer === null) return; // fired, cleared, or frozen — don't re-arm
      clearTimeout(timer);
      arm();
    },
    // System sleep: stop the clock entirely (keeps membership in the set).
    freeze() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
    // System wake: restart with a full window. Unconditional re-arm for set
    // members (an already-armed timer just gets a fresh, generous window);
    // a cleared/fired watchdog left the set and stays dead.
    thaw() {
      if (!activeInactivityWatchdogs.has(watchdog)) return;
      if (timer !== null) clearTimeout(timer);
      arm();
    },
    clear() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      activeInactivityWatchdogs.delete(watchdog);
    }
  };
  if (!systemSuspendedForWatchdogs) arm(); // else thaw() arms on wake
  activeInactivityWatchdogs.add(watchdog);
  return watchdog;
}

function freezeInactivityWatchdogsForSleep() {
  systemSuspendedForWatchdogs = true;
  if (activeInactivityWatchdogs.size === 0) return;
  sendDebugLog(`[power] system suspending — freezing ${activeInactivityWatchdogs.size} inactivity watchdog(s)`);
  for (const wd of activeInactivityWatchdogs) wd.freeze();
}

function thawInactivityWatchdogsAfterWake() {
  systemSuspendedForWatchdogs = false;
  if (activeInactivityWatchdogs.size === 0) return;
  sendDebugLog(`[power] system resumed — re-arming ${activeInactivityWatchdogs.size} inactivity watchdog(s)`);
  for (const wd of activeInactivityWatchdogs) wd.thaw();
}

// Processing queue management
async function processNextInQueue() {
  if (isProcessing || processingQueue.length === 0) {
    return;
  }
  // The app is quitting (will-quit stopped the backend jobs): start nothing.
  // The recording stays in recordings/, untouched; nothing requeues it on
  // the next launch, so it is not processed automatically. A job started now
  // would only be stopped.
  if (backendJobs.closed || backendJobs.quitting) {
    return;
  }

  isProcessing = true;
  currentProcessingJob = processingQueue.shift();
  // The backend resolves the output folder when it starts, so a storage folder
  // changed during the run must not move the note the delete guard looks for.
  // Its EARLY_SAVED: and SAVED: lines then name the note it really wrote.
  currentProcessingJob.noteFile = summaryFileForAudio(currentProcessingJob.audioFile);
  currentProcessingStartedAtMs = Date.now();

  console.log(`🔄 Processing queued job: ${currentProcessingJob.sessionName}`);

  // Coarse pipeline-stage tracker for error_occurred's `stage` property
  // (processing_queue is ~96% of all logged errors with no detail today —
  // this is the cheapest signal to distinguish a transcription crash from a
  // summarization crash without parsing stderr). Declared in the outer scope
  // so the catch block below can still read it after the inner Promise
  // executor's scope has closed.
  let processingStage = 'transcription';
  // Captured from a STREAM_ERROR: line during the summarization stage, so the
  // catch block below can classify the real failure reason for error_occurred
  // instead of only seeing "exited with code N" (see classifySummarizationStreamError).
  let summarizationStreamError = null;
  // Read once per job (not per marker) -- engine/model/language/provider
  // don't change mid-job, and this avoids a repeated config.json read on
  // every stdout line.
  const transcriptionCtx = loadTranscriptionContext();
  const summarizationCtx = loadSummarizationContext();
  // Set when TRANSCRIPTION_COMPLETE arrives, so summarization_completed's
  // processing_bucket measures summarization time alone, not the whole job.
  let transcriptionEndedAtMs = null;
  // Set true only when STREAM_COMPLETE arrives (summarization actually ran).
  // Stays false on the transcript-only path (auto_summarize off → the backend
  // prints SUMMARY_SKIPPED, never STREAM_COMPLETE), so the renderer can fire
  // "Note ready" only when notes really exist, and a "Transcript ready —
  // generate notes?" prompt otherwise (#bug2/#bug3).
  let summarizationCompleted = false;

  try {
    // process-streaming does BOTH transcription (needs the ASR key) and
    // summarization (needs the AI env), so merge both.
    const queueAiEnv = { ...getAiEnv(), ...getTranscriptionEnv() };
    const queueEnv = getBackendEnv(queueAiEnv);
    const processArgs = ['process-streaming', currentProcessingJob.audioFile, '--name', currentProcessingJob.sessionName];
    // A continuation without its file has to fail, so that the marker, which has
    // a copy of the notes, stays.
    if (currentProcessingJob.notesFile
      && (currentProcessingJob.appendTo || fs.existsSync(currentProcessingJob.notesFile))) {
      processArgs.push('--notes', currentProcessingJob.notesFile);
      if (currentProcessingJob.notesOnNote) processArgs.push('--notes-on-note');
    }
    // Live-transcript fallback (#207): hand Python the live transcript snapshot
    // so it can rescue the meeting if the batch transcription comes back empty.
    if (currentProcessingJob.liveTranscriptFile && fs.existsSync(currentProcessingJob.liveTranscriptFile)) {
      processArgs.push('--live-transcript', currentProcessingJob.liveTranscriptFile);
      // Instant transcript: a new recording with a live transcript gets its
      // notes from that transcript first (seconds after Stop), then the batch
      // re-transcription refines the transcript and notes in the background.
      // The backend prints EARLY_SAVED:<note> once the early note is on disk.
      if (currentProcessingJob.summaryFile && !currentProcessingJob.appendTo) {
        processArgs.push('--early-summary');
      }
    }
    // Continue-recording: fold this segment into an existing note instead of
    // creating a new one. The backend appends the transcript, marks the note
    // notes_stale, and emits SAVED:<target> so the completion event points at
    // the continued note.
    if (currentProcessingJob.appendTo && fs.existsSync(currentProcessingJob.appendTo)) {
      processArgs.push('--append-to', currentProcessingJob.appendTo);
    }

    await new Promise((resolve, reject) => {
      const proc = backendJobs.track(spawn(getBackendPath(), processArgs, {
        cwd: getBackendCwd(),
        env: queueEnv
      }));

      let stderrBuf = '';
      // Captured from `SAVED:<path>` so processing-complete can include
      // meetingData and the renderer can auto-navigate to the new note.
      // Without this the renderer-driven (system audio) flow leaves the
      // user stranded on /meetings/processing after the summary streams in.
      let savedSummaryFile = null;
      // Captured from `TRANSCRIPTION_FAILED:<msg>` — the Python pipeline
      // gracefully marks a transcription crash (e.g. an OOM on a long file),
      // preserves the audio, and still emits SAVED: for a reprocessable
      // meeting. We thread the flag into processing-complete so the renderer
      // surfaces the failure honestly instead of as a normal saved note.
      let transcriptionFailedMsg = null;
      // Last time a HEARTBEAT: line was forwarded to the debug log (the
      // watchdog reset itself is unconditional). 0 → log the first one.
      let lastHeartbeatLogAt = 0;

      // Liveness watchdog: kills the process only after a window of zero
      // output. HEARTBEAT:/CHUNK: lines from the backend keep it alive, so
      // a long transcription on a slow machine is never killed mid-work.
      const watchdog = makeInactivityWatchdog(proc, TRANSCRIBE_INACTIVITY_MS, 'process-streaming');

      proc.on('error', (err) => {
        watchdog.clear();
        reject(new Error(`process-streaming spawn error: ${err.message}`));
      });

      const stdoutReader = makeLineReader();
      proc.stdout.on('data', (data) => {
        watchdog.reset();
        // Parse protocol lines (CRLF-tolerant: Windows stdout is \r\n, and the
        // STREAM_COMPLETE exact-match below must not carry a trailing \r).
        // Buffered across chunk boundaries via makeLineReader — a sentinel
        // like SAVED: or STREAM_COMPLETE can straddle two 'data' events.
        for (const line of stdoutReader.feed(data)) {
          logPipelineStdoutLine(line, 'process-streaming');
          if (line.startsWith('CHUNK:')) {
            try {
              const encoded = line.slice(6);
              const chunk = Buffer.from(encoded, 'base64').toString('utf-8');
              if (mainWindow && !mainWindow.isDestroyed()) {
                // Stamp the summaryFile (instant-stop) so MeetingDetail's
                // filtered StreamingView listener renders a new note's first
                // summary inline; undefined for Whisper/import → Processing dock.
                mainWindow.webContents.send('summary-chunk', { chunk, sessionName: currentProcessingJob.sessionName, summaryFile: currentProcessingJob.summaryFile });
              }
            } catch (e) { console.log('CHUNK decode error:', e.message); }
          } else if (line.startsWith('TRANSCRIPTION_COMPLETE:')) {
            sendDebugLog(`Transcription complete (${line.split(':')[1]} chars)`);
            processingStage = 'summarization';
            transcriptionEndedAtMs = Date.now();
            trackEvent('transcription_completed', {
              success: true,
              engine: transcriptionCtx.engine,
              model: transcriptionCtx.model,
              language: transcriptionCtx.language,
              processing_bucket: durationBucket((transcriptionEndedAtMs - currentProcessingStartedAtMs) / 1000),
            });
          } else if (line.startsWith('TITLE:')) {
            const title = line.slice(6);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-title', { title, sessionName: currentProcessingJob.sessionName });
            }
          } else if (line === 'STREAM_COMPLETE') {
            summarizationCompleted = true;
            const summarizationStartMs = transcriptionEndedAtMs || currentProcessingStartedAtMs;
            trackEvent('summarization_completed', {
              success: true,
              model: summarizationCtx.model,
              provider: summarizationCtx.provider,
              processing_bucket: durationBucket((Date.now() - summarizationStartMs) / 1000),
            });
          } else if (line.startsWith('EARLY_SAVED:') || line === 'EARLY_SUMMARY_FAILED') {
            // The early (live-transcript) note was written, or its summary
            // failed and the full pass will stream one instead. Either way the
            // note's StreamingView must drop the early stream and re-read the
            // note from disk; the job itself keeps running (refine pass).
            const early = line.startsWith('EARLY_SAVED:');
            if (early) currentProcessingJob.noteFile = line.slice('EARLY_SAVED:'.length).trim();
            sendDebugLog(early ? 'Early note saved from the live transcript; refining in the background' : 'Early summary failed; continuing with the full pass');
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('note-updated', {
                sessionName: currentProcessingJob.sessionName,
                summaryFile: currentProcessingJob.summaryFile,
                refining: early,
              });
            }
          } else if (line === 'SUMMARY_DISCARDED') {
            // The summary failed or stopped at the model's length limit, so the
            // streamed text is not kept. Not 'note-updated': the job still owns
            // the note (it may write a template report), so the view has to stay
            // busy.
            sendDebugLog('Summary failed or cut off at the length limit; discarding the streamed text');
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-discarded', {
                sessionName: currentProcessingJob.sessionName,
                summaryFile: currentProcessingJob.summaryFile,
              });
            }
          } else if (line === 'CONTINUATION_SILENT') {
            // Nobody spoke in this continued recording: the run is done with
            // it, so the next launch must not show it as a note of its own.
            // Only a continuation can be told so.
            if (currentProcessingJob.appendTo) {
              pendingRecordings.clearPending(currentProcessingJob.audioFile);
              // Notes typed meanwhile are in the note now (#413).
              try { obsidianSync.syncNoteBySummaryPath(currentProcessingJob.appendTo); } catch (_) {}
            }
          } else if (line.startsWith('SAVED:')) {
            savedSummaryFile = line.slice(6).trim();
            currentProcessingJob.noteFile = savedSummaryFile;
            sendDebugLog(`Summary saved: ${savedSummaryFile}`);
          } else if (line.startsWith('TRANSCRIPTION_FAILED:')) {
            transcriptionFailedMsg = line.slice('TRANSCRIPTION_FAILED:'.length).trim();
            sendDebugLog(`Transcription failed (audio preserved): ${transcriptionFailedMsg}`);
            trackEvent('transcription_completed', {
              success: false,
              engine: transcriptionCtx.engine,
              model: transcriptionCtx.model,
              language: transcriptionCtx.language,
            });
          } else if (line.startsWith('STREAM_ERROR:')) {
            // Guarded on the WRITE (not just read at trackEvent time): today
            // process_streaming only ever prints STREAM_ERROR during the
            // summarization stage, but if that ever changed, an unguarded
            // capture here would let a transcription-stage STREAM_ERROR
            // masquerade as (or be overwritten by) a later summarization
            // failure that dies without its own message.
            if (processingStage === 'summarization') {
              summarizationStreamError = line.slice('STREAM_ERROR:'.length).trim();
            }
            forwardDiagnosticStdout(line, 'process-streaming');
          } else if (line.startsWith('PROGRESS:')) {
            if (mainWindow && !mainWindow.isDestroyed()) {
              // Instant stop stamps the (deterministic) summaryFile so the
              // note's own map-reduce progress bar tracks it; undefined for
              // Whisper/import, which the single-job Processing view consumes.
              mainWindow.webContents.send('processing-progress', { line, summaryFile: currentProcessingJob.summaryFile });
            }
          } else if (line.startsWith('HEARTBEAT:')) {
            // Liveness signal — its real job (resetting the watchdog) already
            // happened at the top of this handler. Throttle debug-log output
            // by TIME, not beat value: the MLX backend reports sample counts
            // and whisper.cpp reports segment counts, so any value-based
            // filter floods on at least one backend. One line per ~30 s keeps
            // a 3-hour meeting to a handful of entries.
            const now = Date.now();
            if (now - lastHeartbeatLogAt >= 30_000) {
              lastHeartbeatLogAt = now;
              sendDebugLog(line.trim());
            }
          } else {
            // Unclassified stdout: forward only diagnostic markers (e.g.
            // STREAM_ERROR:), drop content. HEARTBEAT is handled above with its
            // own 30s throttle, so it never double-logs here.
            forwardDiagnosticStdout(line, 'process-streaming');
          }
        }
      });

      proc.stderr.on('data', (data) => {
        watchdog.reset();
        const msg = data.toString().trim();
        if (msg) {
          stderrBuf += msg + '\n';
          sendDebugLog(`STDERR: ${msg}`);
        }
      });

      attachProcessingStderr(proc, 'process-streaming');

      proc.on('close', (code) => {
        watchdog.clear();
        if (code === 0) {
          console.log(`✅ Completed streaming processing: ${currentProcessingJob.sessionName}`);
          // Its note is written: the recording no longer waits.
          pendingRecordings.clearPending(currentProcessingJob.audioFile);
          removeRetriedOriginal(currentProcessingJob);
          // The summary failed, but the note is saved with its transcript.
          if (summarizationStreamError) {
            trackEvent('error_occurred', {
              error_type: 'processing_queue',
              stage: 'summarization',
              reason: 'summary_failed',
              summarization_reason: classifySummarizationStreamError(summarizationStreamError),
            });
          }
          const sessionNameAtClose = currentProcessingJob.sessionName;
          const recordingIdAtClose = currentProcessingJob.recordingId;
          // Mirror the finished note into an Obsidian vault when sync is on
          // (#413). Best-effort — a vault write must never affect processing.
          try {
            const finishedSummary = savedSummaryFile
              || (currentProcessingJob && currentProcessingJob.summaryFile);
            if (finishedSummary) {
              obsidianSync.syncNoteBySummaryPath(finishedSummary, { regenerated: summarizationCompleted });
            }
          } catch (_) {}
          // Notify frontend that streaming is done and meeting is saved
          const streamedNoteAtClose = currentProcessingJob.summaryFile;
          const summaryErrorCode = summarizationStreamError
            ? classifyReprocessError(summarizationStreamError)
            : undefined;
          const sendSummaryComplete = (failure = {}) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('summary-complete', {
                success: true,
                sessionName: sessionNameAtClose,
                summaryFile: streamedNoteAtClose,
                ...failure,
              });
            }
          };
          if (!summarizationStreamError) sendSummaryComplete();
          // A failed summary is named on its note, if that is open, as for a
          // failed "Generate notes". Together with processing-complete: the
          // "Generate notes" offered there does nothing while the note still
          // counts as being processed.
          const sendSummaryFailure = () => {
            if (!summarizationStreamError) return;
            // By the saved file: an import or a Whisper job starts without one.
            sendSummaryComplete({
              success: false,
              summaryFile: savedSummaryFile || streamedNoteAtClose,
              error_code: summaryErrorCode,
            });
          };
          // Look up the saved meeting so we can include meetingData in the
          // processing-complete event. The renderer's processing-complete
          // handler navigates to /meetings/<file> only when meetingData is
          // present — without this the user gets stuck on the processing
          // page after the summary streams in.
          runPythonScript('simple_recorder.py', ['list-meetings'], true)
            .then(meetingsResult => {
              const allMeetings = JSON.parse(meetingsResult);
              // Only the file this job saved, never another note of the same
              // name: the renderer backs meetingData up to the organisation.
              // Without a match it opens the note by summaryFile instead.
              const processedMeeting = savedSummaryFile
                ? allMeetings.find(m => isSameNoteFile(m.session_info?.summary_file, savedSummaryFile))
                : undefined;
              sendSummaryFailure();
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('processing-complete', {
                  success: true,
                  sessionName: sessionNameAtClose,
                  recordingId: recordingIdAtClose,
                  summaryFile: savedSummaryFile || undefined,
                  message: transcriptionFailedMsg
                    ? 'Transcription failed; recording preserved (not deleted)'
                    : 'Processing completed successfully',
                  meetingData: processedMeeting,
                  notesGenerated: summarizationCompleted,
                  error_code: summaryErrorCode,
                  transcriptionFailed: Boolean(transcriptionFailedMsg),
                  transcriptionError: transcriptionFailedMsg || undefined
                });
              }
            })
            .catch(error => {
              console.error('Error fetching processed meeting:', error);
              // Fall back to firing without meetingData — frontend will
              // refresh the list but skip the auto-navigation.
              sendSummaryFailure();
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('processing-complete', {
                  success: true,
                  sessionName: sessionNameAtClose,
                  recordingId: recordingIdAtClose,
                  summaryFile: savedSummaryFile || undefined,
                  message: transcriptionFailedMsg
                    ? 'Transcription failed; recording preserved (not deleted)'
                    : 'Processing completed successfully',
                  notesGenerated: summarizationCompleted,
                  error_code: summaryErrorCode,
                  transcriptionFailed: Boolean(transcriptionFailedMsg),
                  transcriptionError: transcriptionFailedMsg || undefined
                });
              }
            });
          resolve();
        } else {
          reject(new Error(`process-streaming exited with code ${code}: ${stderrBuf.slice(-500)}`));
        }
      });
    });

  } catch (error) {
    console.error(`❌ Processing failed for ${currentProcessingJob.sessionName}:`, error);
    trackEvent('error_occurred', {
      error_type: 'processing_queue',
      stage: processingStage,
      reason: classifyErrorReason(error),
      // A STREAM_ERROR: line during the summarization stage carries the real
      // failure reason (Ollama down, model missing, empty reduce result, ...)
      // that classifyErrorReason can't see -- it only looked at stderr, which
      // otherwise collapses every summarization crash into subprocess_exit_1.
      ...(processingStage === 'summarization' && summarizationStreamError
        ? { summarization_reason: classifySummarizationStreamError(summarizationStreamError) }
        : {}),
    });

    // A processing crash (e.g. a metal::malloc OOM that SIGABRTs the
    // subprocess with a non-zero exit before Python can mark the failure)
    // means the transcript was never produced. DO NOT delete the source
    // audio here — it's the only copy and the user's retry material.
    // Preserving it regardless of keep_recordings mirrors the Python
    // failure path, which also keeps the audio.
    if (currentProcessingJob.audioFile && fs.existsSync(currentProcessingJob.audioFile)) {
      sendDebugLog(`Preserved audio after processing failure: ${currentProcessingJob.audioFile}`);
    }

    // Instant stop: the batch pass died before rewriting the note, so clear the
    // placeholder's stuck `processing: true` — it stays a valid, reprocessable
    // transcript-only note instead of spinning forever. No-op for the append
    // case (its note has no processing flag).
    clearNoteProcessingFlag(currentProcessingJob.summaryFile);

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('processing-complete', {
        success: false,
        sessionName: currentProcessingJob.sessionName,
        recordingId: currentProcessingJob.recordingId,
        error: error.message,
        // The source audio is preserved above; hand its path to the renderer
        // so the Processing screen's "Try again" can re-queue it via
        // process-recording instead of dead-ending on an infinite spinner.
        audioFile: currentProcessingJob.audioFile || undefined
      });
    }
  } finally {
    // Remove the live-transcript snapshot temp file (#207) — it's consumed by
    // the Python process and not needed once the job is done.
    if (currentProcessingJob && currentProcessingJob.liveTranscriptFile) {
      try {
        if (fs.existsSync(currentProcessingJob.liveTranscriptFile)) {
          fs.unlinkSync(currentProcessingJob.liveTranscriptFile);
        }
      } catch (_) { /* best-effort cleanup */ }
    }
    // Remove the per-job notes snapshot temp. A draft that was set aside because
    // it could not be copied is not in the temp folder, and stays.
    if (
      currentProcessingJob &&
      currentProcessingJob.notesFile &&
      path.dirname(currentProcessingJob.notesFile) === path.resolve(os.tmpdir())
    ) {
      try {
        if (fs.existsSync(currentProcessingJob.notesFile)) {
          fs.unlinkSync(currentProcessingJob.notesFile);
        }
      } catch (_) { /* best-effort cleanup */ }
    }
    callerId?.processingFinished(processingJobStems(currentProcessingJob));
    isProcessing = false;
    currentProcessingJob = null;
    currentProcessingStartedAtMs = null;
    // Process next job in queue
    setTimeout(processNextInQueue, 1000);
  }
}

// Live-transcript fallback for #207. The user watched the live transcript
// stream in during the recording, so if the post-stop batch transcription
// comes back empty (a quiet ASR failure), that live transcript should rescue
// the meeting instead of being silently discarded as "No speech detected".
//
// We snapshot the accumulated live segments to a temp file at stop time and
// hand the path to process-streaming via --live-transcript. Python owns the
// decision of whether to USE it (only when the batch result is empty/trivial),
// because that's where the batch length and failure markers are known.
//
// Returns the temp file path, or null when there's no usable live transcript
// (different session, nobody heard, or write failed — never blocks processing).
const LIVE_TRANSCRIPT_FALLBACK_MIN_CHARS = 100;
// Bound the fallback snapshot's wait for the sidecar to flush its FINAL
// utterance. The drain primarily awaits the per-process `_drainPromise` (which
// resolves on `close`); this timeout is only a safety-net for a zombie that
// never closes. It MUST exceed SIDECAR_KILL_WATCHDOG_MS: the watchdog lets the
// process run that long before SIGTERM, and after the kill Python still needs a
// moment to finalize() and let `close` fire. If the timeout equalled the
// watchdog it could win the race against `close` and lose the last segment
// (#207 review, Blocker 2). Watchdog (5 s) + grace (3 s) for finalize + close.
const LIVE_TRANSCRIPT_SNAPSHOT_DRAIN_GRACE_MS = 3000;
const LIVE_TRANSCRIPT_SNAPSHOT_DRAIN_MS =
  SIDECAR_KILL_WATCHDOG_MS + LIVE_TRANSCRIPT_SNAPSHOT_DRAIN_GRACE_MS;

// Wait (bounded) for the live sidecar to finish exiting so its FINAL segments
// are in liveTranscriptState before we snapshot (#207, Fix 2). stop-recording-ui
// already closed stdin via stopLiveTranscribe(); here we just give Python up to
// LIVE_TRANSCRIPT_SNAPSHOT_DRAIN_MS to drain its VAD and emit that last
// utterance. Resolves early the moment the process is gone.
function waitForLiveTranscribeDrain() {
  const proc = liveTranscribeProcess;
  if (!proc) return Promise.resolve();
  // Bind to THIS process's drain promise (resolves on its `close`). A quick
  // stop→start can't have us awaiting the wrong process (review-2, Finding 2).
  const drain = proc._drainPromise || Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(() => {
      sendDebugLog('Live transcript drain timed out before snapshot; using segments collected so far');
      done();
    }, LIVE_TRANSCRIPT_SNAPSHOT_DRAIN_MS);
    drain.then(() => {
      clearTimeout(timer);
      done();
    });
  });
}

async function snapshotLiveTranscriptForFallback(sessionName) {
  try {
    if (!liveTranscriptState || liveTranscriptState.sessionName !== sessionName) {
      return null;
    }
    // Let the sidecar flush its final utterance before we read segments.
    await waitForLiveTranscribeDrain();
    if (!liveTranscriptState || liveTranscriptState.sessionName !== sessionName) {
      return null;
    }
    // Only FINAL segments go into the snapshot (#207, Fix 3). Finalised
    // segments don't replace the partial tails they supersede — a final is
    // pushed and the next partial is pushed after it — so including partials
    // would duplicate sentences in the fallback transcript. The non-final
    // tail is a preview of speech that a final segment will (or already did)
    // cover, so dropping it loses nothing but the duplication.
    // The snapshot keeps each final segment's speaker + timestamps (JSON, see
    // live-transcript-format.js) so Python can summarise it early and, on the
    // fallback path, save it with the same You/Others labels as the batch note.
    const finals = finalLiveSegments(liveTranscriptState.segments);
    const { plainText } = formatLiveTranscript(finals);
    if (!hasLiveSpeech(liveTranscriptState.segments)) {
      return null;
    }
    // Too little text cannot stand in for the transcript. That somebody spoke
    // is still passed on: Python must not take the recording for silent and
    // delete it.
    const usable = plainText.length >= LIVE_TRANSCRIPT_FALLBACK_MIN_CHARS;
    // Write to the OS temp dir (cross-platform) with a unique name so
    // overlapping recordings can't clobber each other's snapshot. The .txt
    // name is kept so the orphan sweep (live-snapshot-sweep.js) still matches.
    const fileName = `stenoai-live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`;
    const filePath = path.join(os.tmpdir(), fileName);
    // A write cut off half way leaves no partial snapshot behind.
    if (!writePrivateTemp(filePath, buildLiveSnapshot(usable ? finals : [], true))) return null;
    sendDebugLog(`Captured live transcript ${usable ? 'fallback' : 'too short for a fallback'} (${plainText.length} chars, ${finals.length} segments): ${filePath}`);
    return filePath;
  } catch (e) {
    sendDebugLog(`Failed to snapshot live transcript fallback: ${e.message}`);
    return null;
  }
}

// ── Instant stop (transcript-first at stop) ──────────────────────────────
// The summary-file path is deterministic from the audio stem, so on stop we
// write a placeholder note from the already-captured live transcript and land
// the user on it immediately; the batch pipeline then upgrades it in place.
// Parakeet recordings only (Whisper has no live transcript → processing dock).

function summaryFileForAudio(audioFilePath) {
  const stem = path.basename(audioFilePath, path.extname(audioFilePath));
  return path.join(getOutputDir(), `${stem}_summary.md`);
}

// Finalised live transcript for the current session, formatted like the
// batch note's transcript (speaker labels + timestamps when both channels
// spoke; see live-transcript-format.js). text is '' when there's nothing usable.
function liveTranscriptForPlaceholder(sessionName) {
  if (!liveTranscriptState || liveTranscriptState.sessionName !== sessionName) {
    return { text: '', isDiarised: false };
  }
  const { plainText, diarisedText, isDiarised } =
    formatLiveTranscript(finalLiveSegments(liveTranscriptState.segments));
  return { text: (isDiarised ? diarisedText : plainText) || '', isDiarised };
}

// The notes each instant note got from Stop, by its summary file, until its
// recording is handed to the queue (see instant-note-notes.js).
const instantNoteNotes = new Map();

// Write the instant-stop placeholder note atomically. `processing: true` marks
// it as still upgrading; process-streaming rewrites it fresh on success (which
// drops the flag), and a failure/startup sweep clears it otherwise. Always
// `notes_generated: false` — a valid transcript-only note is the correct
// fallback if the batch pass never completes (the user can Generate notes).
function writeInstantPlaceholderNote({
  summaryFile, name, transcriptText, isDiarised, notesText, processing = true, isLiveTranscript = true,
}) {
  const yamlQuote = (s) =>
    '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '') + '"';
  const lines = [
    '---',
    `title: ${yamlQuote(name)}`,
    `date: ${yamlQuote((recordingStartFromStem(summaryFile) || new Date()).toISOString())}`,
    `is_diarised: ${isDiarised ? 'true' : 'false'}`,
    `is_live_transcript: ${isLiveTranscript ? 'true' : 'false'}`,
    ...(processing ? ['processing: true'] : []),
    'notes_generated: false',
    '---',
    '',
    '## Transcript',
    '',
    transcriptText || '',
  ];
  if (notesText && notesText.trim()) {
    lines.push('', '## User Notes', '', myNotesText(notesText.trim()));
  }
  const content = lines.join('\n') + '\n';
  const tmp = `${summaryFile}.tmp-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf-8');
  fs.renameSync(tmp, summaryFile);
}

// Clear a stuck `processing: true` flag (pipeline crash / app-quit sweep),
// leaving a valid transcript-only note. Line-based frontmatter surgery — the
// body (transcript, notes) is untouched. No-op unless a processing line is
// actually present, so it never mutates a normal note.
function clearNoteProcessingFlag(summaryFile) {
  try {
    if (!summaryFile || !summaryFile.endsWith('.md') || !fs.existsSync(summaryFile)) return;
    const raw = fs.readFileSync(summaryFile, 'utf8');
    // The reader's own boundaries (app/frontmatter.js), so '---' lines in the
    // body and in quoted values stay where they are.
    const split = splitFrontmatter(raw);
    if (split.frontmatter === null) return;
    const frontmatter = split.frontmatter;
    const body = split.body;
    // `refining` is the early-note state (summary written from the live
    // transcript, batch refine still running): clearing it leaves a valid
    // note WITH notes, so only a cleared `processing` placeholder (which has
    // no summary) gets notes_generated: false.
    let removed = false;
    let removedProcessing = false;
    let sawNotesGenerated = false;
    const kept = [];
    for (const line of frontmatter ? frontmatter.split('\n') : []) {
      const colon = line.indexOf(':');
      // A line without a colon is no key (slice(0, -1) would read `processingX`
      // as `processing`).
      const key = colon === -1 ? '' : line.slice(0, colon).trim();
      if (key === 'processing') { removed = true; removedProcessing = true; continue; }
      if (key === 'refining') { removed = true; continue; }
      if (key === 'notes_generated') sawNotesGenerated = true;
      kept.push(line);
    }
    if (!removed) return;
    if (removedProcessing && !sawNotesGenerated) {
      const at = kept[kept.length - 1] === '' ? kept.length - 1 : kept.length;
      kept.splice(at, 0, 'notes_generated: false');
    }
    const out = joinFrontmatter(kept.join('\n'), body);
    const tmp = `${summaryFile}.tmp-${Date.now()}`;
    fs.writeFileSync(tmp, out, 'utf8');
    fs.renameSync(tmp, summaryFile);
    sendDebugLog(`[instant-stop] cleared stuck processing flag: ${withoutRecordingName(summaryFile)}`);
  } catch (e) {
    sendDebugLog(`[instant-stop] failed to clear processing flag: ${e.message}`);
  }
}

// Startup sweep: clear `processing: true` on any note left mid-process by an
// app quit (its pipeline child died with it). Runs once at startup — there is
// no active queue then, so any such flag is stale. Reads only the frontmatter
// head (not whole transcripts) to decide, so a large library isn't fully
// re-read on every launch — only notes that actually carry the flag are opened
// in full by clearNoteProcessingFlag.
function noteFrontmatterHasProcessing(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(2048);
    const n = fs.readSync(fd, buf, 0, 2048, 0);
    const head = buf.toString('utf8', 0, n);
    if (!head.startsWith('---')) return false;
    const end = head.indexOf('\n---', 3);
    const frontmatter = end === -1 ? head : head.slice(0, end);
    return /(^|\n)(processing|refining):\s*true\s*(\n|$)/.test(frontmatter);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* */ } }
  }
}

function sweepStuckProcessingFlags() {
  try {
    const dir = getOutputDir();
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('_summary.md')) continue;
      const p = path.join(dir, f);
      if (noteFrontmatterHasProcessing(p)) clearNoteProcessingFlag(p);
    }
  } catch (e) {
    sendDebugLog(`[instant-stop] startup sweep failed: ${e.message}`);
  }
}

// "Try again" runs on a copy of the failed recording, so process-streaming's
// rule for the audio (gone after a successful transcribe unless
// keep_recordings is on, kept with a live transcript or a gap) only reached the
// copy, and the original stayed in recordings/ for good. Whatever the run did
// with the copy now holds for the originals as well: the failed recording, and
// the earlier ones when it was itself a Try again copy whose run failed. An
// original whose marker is still there keeps notes the copy did not take, so
// it stays too. Returns how many were removed.
function removeRetriedOriginal(job) {
  const originals = Array.isArray(job?.retryOf) ? job.retryOf : [];
  if (!originals.length || fs.existsSync(job.audioFile)) return 0;
  let removed = 0;
  for (const { path: original, at } of originals) {
    if (fs.existsSync(pendingRecordings.markerPath(original))) continue;
    try {
      // Written, moved or renamed there after it was retried (mtime or the
      // inode's change time is later): another recording under its name. On a
      // file system with coarse times (FAT: 2 s) a move right after the retry
      // can still look older.
      // The entry itself, not what a link there points to.
      const stat = fs.lstatSync(original, { throwIfNoEntry: false });
      if (stat && stat.isFile() && Math.max(stat.mtimeMs, stat.ctimeMs) <= at) {
        fs.rmSync(original, { force: true });
        removed += 1;
      }
    } catch (e) {
      sendDebugLog(`[retry] could not remove the original of a retried recording: ${e.message}`);
    }
  }
  return removed;
}

function addToProcessingQueue(audioFile, sessionName, notesFile, liveTranscriptFile, appendTo, summaryFile, recordingId, { retryOf = [], notesOnNote = false } = {}) {
  // Until a run writes its note, the recording waits (pending-recordings.js),
  // and its marker keeps the job's typed notes (else the ones it has).
  let notesText;
  try {
    if (notesFile) notesText = fs.readFileSync(notesFile, 'utf-8');
  } catch (_) { /* keep what the marker has */ }
  const marked = pendingRecordings.markPending(audioFile, {
    sessionName, appendTo: appendTo || null, notesText, queued: true, notesOnNote,
    ...(retryOf.length ? { retryOf } : {}),
  });
  processingQueue.push({ audioFile, sessionName, notesFile, liveTranscriptFile, appendTo, summaryFile, recordingId: recordingId || null, retryOf, notesOnNote });
  updateOrgBackupDue(appendTo, summaryFile || summaryFileForAudio(audioFile));
  console.log(`📋 Added to processing queue: ${sessionName} (Queue size: ${processingQueue.length})`);
  processNextInQueue();
  return marked;
}

// Caller recognition (macOS, opt-in): finds who a phone or FaceTime recording
// was with through iMCP. See caller-id.js. Null off macOS, so every hook below
// is a no-op there.
let callerId = null;

// The note stem of an audio file (`<stem>.webm`) or a note (`<stem>_summary.md`).
function noteStem(filePath) {
  const base = path.basename(filePath || '');
  return /_summary\.(md|json)$/.test(base)
    ? base.replace(/_summary\.(md|json)$/, '')
    : base.replace(/\.[^.]+$/, '');
}

function processingJobStems(job) {
  if (!job) return [];
  return [job.audioFile, job.appendTo, job.summaryFile].filter(Boolean).map(noteStem);
}

function setupCallerId() {
  if (process.platform !== 'darwin' || callerId) return;
  callerId = new CallerId({
    imcp: new ImcpClient({ clientInfo: { name: 'Steno', version: app.getVersion() }, log: sendDebugLog }),
    applyCallInfo: async (stem, calls, { sidecarOnly }) => {
      await runPythonScript('simple_recorder.py', [
        'apply-call-info', stem, '--calls', JSON.stringify(calls), ...(sidecarOnly ? ['--sidecar-only'] : []),
      ], true);
      // A caller added to a finished note fires no processing-complete, so
      // mirror it to the vault here, as update-meeting does for an edit.
      if (!sidecarOnly) {
        try { obsidianSync.syncNoteBySummaryPath(path.join(getOutputDir(), `${stem}_summary.md`)); } catch (_) {}
      }
    },
    isProcessing: (stem) => [currentProcessingJob, ...processingQueue]
      .some((job) => processingJobStems(job).includes(stem)),
    log: sendDebugLog,
  });
  callerId.imcp.on('status', (status) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('caller-id-status', status);
  });
  callerId.setEnabled(loadCallerIdEnabled());
}

// Continue-recording (append) target: set at start-recording-ui when the
// renderer asked to record INTO an existing note, consumed (and cleared) when
// the finished WebM is queued — the pipeline then runs with --append-to so
// the segment's transcript is folded into that note instead of creating a
// new one.
let currentRecordingAppendTarget = null;
let recordingRequestVersion = 0;
let pendingRecordingStarts = 0;
let captureClaimedRecordingId = null;
let captureOwnerWebContents = null;
// stop-recording-ui clears the visible state immediately, but the renderer
// still has to flush and close the WebM. A succeeding start must wait for that
// handoff so A's final chunk/append target cannot be attributed to B.
let pendingCaptureStop = null;
// The renderer's processing handoff for the stopped recording. It reads the
// global append target and live transcript after an await, so a crash in the
// middle must not release the next start before it finishes.
let sysAudioHandoff = null;

// A renderer reload/crash cannot deliver its final inactive report. It also
// cannot write more audio: abandon only the file owned by that renderer, then
// release its stop waiter. Keep the partial WebM on disk for recovery.
function abandonCaptureForRenderer(webContents) {
  const ownsCapture = captureOwnerWebContents === webContents;
  const ownsStop = pendingCaptureStop?.owner === webContents;
  if (!ownsCapture && !ownsStop) return;
  const abandonedId = pendingCaptureStop?.recordingId || captureClaimedRecordingId;
  if (activeSysAudioWriteStream) {
    const stream = activeSysAudioWriteStream;
    activeSysAudioWriteStream = null;
    activeSysAudioFilePath = null;
    activeSysAudioFileRecordingId = null;
    activeSysAudioBytesWritten = 0;
    try { stream.end(); } catch (_) { /* preserve the partial file */ }
  }
  // Nothing restarts a Linux loopback once the session is abandoned, so stop
  // pw-record here rather than leave it capturing system audio. Queue it even
  // with no capture referenced: a start still in the queue sets one later.
  if (process.platform === 'linux') void stopActiveLinuxLoopback();
  closeSilentCallNotice();
  if (ownsStop) {
    const stop = pendingCaptureStop;
    if (sysAudioHandoff) sysAudioHandoff.finally(() => stop.settle());
    else stop.settle();
  }
  captureClaimedRecordingId = null;
  captureOwnerWebContents = null;
  if (autoStartedSession?.recording) clearAutoStartedSession();
  if (systemAudioRecordingActive && String(recordingRuntimeState.startedAtMs) === abandonedId) {
    systemAudioRecordingActive = false;
    currentRecordingSessionName = null;
    currentRecordingAppendTarget = null;
    stopLiveTranscribe();
    resetRecordingRuntimeState();
    closeSleepPausedNotification();
    applyRecordingBackgroundThrottling();
    updateTrayIcon(false);
  }
}

// Valid recording_started `trigger` values. Whitelisted so a stale/forged
// renderer arg can't smuggle an arbitrary string into PostHog.
const RECORDING_TRIGGERS = new Set(['manual', 'notification_click', 'auto_record', 'hotkey', 'tray', 'url_scheme']);

// Kept for "Join & take notes" in a native notification, which has no window to call it from.
let startRecordingFromUi;
ipcMain.handle('start-recording-ui', startRecordingFromUi = async (event, sessionName, trigger, appendTo, meetingId) => {
  // Numeric meeting IDs belong to the shared lifecycle; Windows also requires
  // its opaque occurrence token so an expired browser occurrence cannot start.
  const meetingToken = typeof meetingId === 'string' ? meetingId : undefined;
  if (meetingToken !== undefined) meetingId = autoStartedSession?.meetingToken === meetingToken ? autoStartedSession.id : undefined;
  const requestVersion = recordingRequestVersion;
  const isCancelled = () => requestVersion !== recordingRequestVersion
    || Boolean(meetingId && meetingId <= stoppedMeetingCount);
  if (isCancelled()) {
    return { success: false, cancelled: true, error: 'Recording start cancelled' };
  }
  let leaveStorage = null;
  // The detected meeting this start was requested for (requestAutoRecord),
  // unless another one has taken its place since.
  const meeting = meetingId && autoStartedSession?.id === meetingId && !autoStartedSession.recording
    ? autoStartedSession : null;
  const autoStartId = trigger === 'auto_record' && (meetingToken === undefined || meeting)
    ? autoStarts.pendingId() : null;
  // A start that is turned down takes its own detection with it, so that
  // neither the next detection is held back nor a later recording stopped when
  // that meeting ends. Whatever is recording keeps its own.
  const refuse = (answer) => {
    // Refusing a duplicate start must not detach the running meeting.
    if (!autoStartedSession?.recording) windowsMeetings.failed(meetingToken);
    autoStarts.startRefused(autoStartId);
    if (meeting && meeting === autoStartedSession && !meeting.recording) clearAutoStartedSession();
    return { success: false, ...answer };
  };
  // Until this start is answered, so that a Stop by deep link does not take it
  // for "nothing is recording".
  pendingRecordingStarts++;
  try {
    if (pendingCaptureStop) {
      await pendingCaptureStop.promise;
      if (isCancelled()) {
        return refuse({ cancelled: true, error: 'Recording start cancelled' });
      }
      if (pendingCaptureStop) {
        return refuse({ error: 'Previous recording is still closing' });
      }
    }
    if (currentRecordingProcess) {
      return refuse({ error: 'Recording already in progress' });
    }
    if (systemAudioRecordingActive) {
      return refuse({ error: 'Recording already in progress' });
    }
    // An auto-record request or a notification tap (Take Notes, Join) that
    // arrives after the person agreed to quit.
    if ((trigger === 'auto_record' || trigger === 'notification_click') && (isQuitting || backendJobs.quitting)) {
      return refuse({ cancelled: true, error: 'The app is quitting' });
    }
    // Not while the storage location changes: the recording would be split
    // between the old one and the new one. Refused instead of kept waiting, so
    // that a Stop or the end of a detected meeting has no waiting start to deal
    // with. From here on no change can begin until this start is through.
    leaveStorage = storageGate.tryEnter();
    if (!leaveStorage) {
      if (event.sender !== mainWindow?.webContents) {
        // The calendar toast, which closes without waiting for the answer. The
        // main window reports a refusal itself (recording-capture-error).
        showRecordingFailedNotification(...STORAGE_CHANGING_NOTICE);
      }
      return refuse({ error: STORAGE_CHANGING_ERROR });
    }

    // Validate the append target up front: it must be an existing, canonical
    // meeting file (`*_summary.md`/`.json`) scoped to an `output/` dir — the
    // SAME check every summaryFile-taking handler uses (validateMeetingFilePath),
    // NOT the broad getAllowedBaseDirs() check. The broad roots include the whole
    // userData dir + project root, so a renderer-supplied `config.json` (or any
    // JSON under them) would otherwise pass and get rewritten into a "note" by
    // _append_segment_to_note. A bad target degrades to a normal new-note
    // recording rather than failing the start.
    let validatedAppendTarget = null;
    if (appendTo && typeof appendTo === 'string') {
      const validatedAppend = await validateMeetingFilePath(appendTo);
      if (!validatedAppend.error) {
        validatedAppendTarget = validatedAppend.realPath;
      } else {
        sendDebugLog('[append] invalid or missing append target; recording as a new note');
      }
    }
    if (isCancelled()) {
      return refuse({ cancelled: true, error: 'Recording start cancelled' });
    }
    // A second start can pass the first guard while the append-path check is
    // awaiting I/O. Recheck ownership before mutating the live session.
    if (currentRecordingProcess || systemAudioRecordingActive) {
      return refuse({ error: 'Recording already in progress' });
    }
    // A Windows detection may have ended while capture handoff or validation
    // awaited I/O. Only that occurrence can authorize its queued start.
    if (!windowsRecordingRequestActive(meetingToken, trigger)) {
      return refuse({ cancelled: true, error: 'Meeting recording request expired' });
    }
    windowsMeetings.starting(meetingToken);
    currentRecordingAppendTarget = validatedAppendTarget;

    const actualSessionName = sessionName || 'Note';
    // Clear any stale name-keyed draft notes before this recording starts, so a
    // PREVIOUS recording that was abandoned (never processed → never
    // consumed-and-cleared) can't leak its notes into this same-named one. The
    // normal path clears it at processing; this covers the abandoned case. It
    // can be the only copy of what was typed: it goes to the recording it was
    // typed in, and is set aside when there is none to give it to.
    try {
      const staleDraft = userNotesFilePath(getOutputDir(), actualSessionName);
      const hasDraft = fs.existsSync(staleDraft);
      const kept = pendingRecordings.settleDraft({
        recordingsDir: resolveRecordingsDir(),
        sessionName: actualSessionName,
        text: hasDraft ? fs.readFileSync(staleDraft, 'utf-8') : '',
        summaryFileFor: summaryFileForAudio,
        inUse: isRecordingInUse,
      });
      if (hasDraft && kept) fs.unlinkSync(staleDraft);
      else if (hasDraft) setDraftAside(staleDraft);
    } catch (e) {
      sendDebugLog(`[notes] could not clear an earlier draft: ${e.message}`);
    }
    // Whisper recordings use the post-stop pipeline (no live drawer, no
    // sidecar). Parakeet recordings spawn the VAD-gated live consumer
    // so the renderer can show real-time text. Cached read — avoids a
    // Python subprocess on every recording start.
    const engine = loadTranscriptionEngine();
    const liveEnabled = engine === 'parakeet';

    // Renderer-driven capture (useSystemAudioCapture) is the ONLY recording
    // path: it captures the mic (+ system loopback when the Settings toggle is
    // on) and streams its WebM to disk, queued through the
    // process-system-audio-recording IPC. The legacy Python `record`
    // subprocess — signal-controlled and thus unworkable on Windows — is
    // retired, so there is no longer a mic-XOR-system fork here.
    sendDebugLog(`Starting renderer-driven recording (name ${String(actualSessionName || '').length} chars)`);
    currentRecordingSessionName = actualSessionName;
    recordingStartCount += 1;
    startedDraftStems.add(safeSessionStem(actualSessionName));
    autoStarts.recordingStarted(trigger);
    // The meeting belongs to the recording started for it. Any other start,
    // say by hand while the meeting's own was waiting, must not end with it.
    if (meeting && meeting === autoStartedSession) meeting.recording = true;
    else clearAutoStartedSession();
    activeSysAudioSummaryFile = null;
    startRecordingRuntimeState();
    windowsMeetings.bind(meetingToken);
    captureClaimedRecordingId = null;
    captureOwnerWebContents = null;
    // Flip the active flag immediately so the queue handler reports
    // hasRecording=true on the very next poll, which is what cues the renderer
    // hook to fire startCapture. reportSystemAudioState then re-affirms it on
    // success / clears it on failure.
    systemAudioRecordingActive = true;
    if (meeting?.endedBy && meeting === autoStartedSession) handleMicStop(meeting.endedBy);
    applyRecordingBackgroundThrottling();
    // Reset the live transcript buffer before the sidecar starts emitting.
    // On a resume/continue into the SAME note, preserve the previous session's
    // finalised segments as display-only `priorSegments` so the live bar shows
    // the earlier speech instead of starting blank. Guarded on the append
    // target matching the note the previous buffer belonged to (summary-file
    // identity, not the display name — two "Note"-named notes would collide);
    // falls back to empty on a fresh launch or a different note. Prepends any
    // existing priorSegments so a SECOND continue keeps the first recording's
    // carried-over text as well, not just the latest tail.
    const carryPrior =
      currentRecordingAppendTarget &&
      liveTranscriptState.summaryFile === currentRecordingAppendTarget
        ? [
            ...(liveTranscriptState.priorSegments || []),
            ...(liveTranscriptState.segments || []).filter((s) => s && s.isFinal && (s.text || s.unclear)),
          ]
        : [];
    liveTranscriptState = {
      sessionName: actualSessionName,
      summaryFile: currentRecordingAppendTarget || null,
      segments: [],
      priorSegments: carryPrior,
      ready: false,
      error: null,
    };
    // Spawn the Parakeet+Silero transcribe-stream sidecar for live partials.
    // Whisper recordings skip it — the renderer gates its live-tap IPC on the
    // same engine, so no chunks are produced when the sidecar isn't running.
    if (liveEnabled) {
      try {
        spawnLiveTranscribe(actualSessionName);
      } catch (e) {
        sendDebugLog(`Failed to spawn live transcribe sidecar: ${e.message}`);
      }
    } else {
      sendDebugLog(`Live transcription off — engine=${engine}`);
    }
    updateTrayIcon(true);
    // Fire-and-forget: the calendar lookup (network call) must never delay
    // the actual recording start or the response below. Once it resolves we
    // fire the single recording_started event with full context -- PostHog
    // events are immutable, so this is one deferred call rather than an
    // initial fire + a later "patch". Wrapped in withTimeout because
    // getCalendarEventForNow's own 1.5s AbortController only bounds the
    // calendar event fetch -- a stuck OAuth token-refresh request upstream of
    // that (no timeout of its own) could otherwise hang this indefinitely
    // and silently drop recording_started for the recording entirely.
    const recordingTrigger = RECORDING_TRIGGERS.has(trigger) ? trigger : 'manual';
    withTimeout(getCalendarEventForNow(), 2500)
      .then((calEvent) => {
        trackEvent('recording_started', {
          trigger: recordingTrigger,
          matched_calendar_event: Boolean(calEvent),
          provider: calendarMeetingProvider(calEvent?.meeting_url),
        });
      })
      // withTimeout itself never rejects, but the fulfillment handler above
      // could in principle throw (e.g. a future change to it). A missed
      // telemetry event is not worth an unhandled-rejection report.
      .catch(() => {});
    return {
      success: true,
      sessionName: actualSessionName,
      recordingId: String(recordingRuntimeState.startedAtMs),
      message: 'Renderer-driven recording started',
    };
  } catch (error) {
    windowsMeetings.failed(meetingToken);
    console.error('Start recording UI error:', error.message);
    systemAudioRecordingActive = false;
    currentRecordingSessionName = null;
    autoStarts.startFailed();
    if (meeting && meeting === autoStartedSession) clearAutoStartedSession();
    currentRecordingAppendTarget = null;
    resetRecordingRuntimeState();
    updateTrayIcon(false);
    trackEvent('error_occurred', { error_type: 'start_recording_ui', reason: classifyErrorReason(error) });
    return { success: false, error: error.message };
  } finally {
    pendingRecordingStarts--;
    leaveStorage?.();
  }
});

// ── Auto-pause on system sleep ──
// Closing the laptop lid (or any suspend) used to leave an active recording
// "running" with a broken audio stream. We pause on suspend and deliberately
// do NOT auto-resume on wake — waking the machine doesn't mean the meeting
// is still going. Instead a notification offers Resume.
//
// Capture is renderer-driven (MediaRecorder) on every platform now, so this is
// uniform: markRecordingPaused + auto-paused to the renderer, which
// pauses its MediaRecorder (possibly only after wake — the renderer is
// suspended too — but nothing records during sleep either way).
let pausedBySleep = false;
// Live "Recording paused / Resume" notification, so a manual resume/stop can
// dismiss it — a stale banner clicked later would resume a recording in a
// different state.
let sleepPausedNotif = null;

function closeSleepPausedNotification() {
  if (sleepPausedNotif) {
    try { sleepPausedNotif.close(); } catch (_) {}
    sleepPausedNotif = null;
  }
}

function autoPauseForSleep() {
  try {
    if (recordingRuntimeState.isPaused) return;
    if (!systemAudioRecordingActive) return;
    // Capture is renderer-driven (MediaRecorder). Mark paused and ask the
    // renderer to pause — possibly only honoured after wake, since the renderer
    // is suspended too, but nothing records during sleep either way.
    sendDebugLog('[power] system suspend — pausing recording');
    markRecordingPaused();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('auto-paused');
    }
    pausedBySleep = true;
  } catch (e) {
    sendDebugLog(`[power] auto-pause on suspend failed: ${e.message}`);
  }
}

function promptResumeAfterWake() {
  if (!pausedBySleep) return;
  pausedBySleep = false;
  if (!recordingRuntimeState.isPaused) return;
  sendDebugLog('[power] system resumed — recording stays paused, offering Resume');
  showSleepPausedNotification();
}

function showSleepPausedNotification() {
  closeSleepPausedNotification();
  // Deliberately NOT gated on notificationsEnabled(): unlike the
  // convenience notifications (meeting detected, note ready), this one is
  // state-critical — the user believes they're capturing and they are not.
  const notif = new Notification({
    title: 'Recording paused',
    body: 'Paused while your computer was asleep. Resume to keep capturing.',
    iconType: 'alert',
    // The Resume action button is always rendered by the custom toast (both
    // platforms); the click handler below covers a body tap as well.
    actions: [{ type: 'button', text: 'Resume' }],
    // The user is usually away when this fires, so it must still be there when
    // they come back; closeSleepPausedNotification() removes it (#412).
    persistent: true,
  });
  const resume = () => {
    if (sleepPausedNotif !== notif) return; // closed or acted on since
    sleepPausedNotif = null;
    sendDebugLog('[power] user chose to resume after wake');
    resumeRecordingByHand();
  };
  notif.on('action', () => resume());
  notif.on('click', resume);
  trackNotificationLifecycle(notif, 'sleep_paused');
  notif.show();
  sleepPausedNotif = notif;
}

// Any resume, by hand or because the meeting came back, ends the sleep pause.
function resumePausedRecording() {
  pausedBySleep = false;
  closeSleepPausedNotification();
  markRecordingResumed();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('auto-resumed');
  }
}

// Resume in Steno, in the tray or on the "Recording paused" toast. After the
// detected meeting ended the recording goes on for the user, so neither the
// pause that is due nor the auto-stop may end it.
function resumeRecordingByHand() {
  if (!systemAudioRecordingActive) return false;
  if (!recordingRuntimeState.isPaused) return true; // a second click
  if (autoStartedSession?.pauseTimer || autoStartedSession?.paused) clearAutoStartedSession();
  sendDebugLog('Resume: marking resumed, renderer will resume MediaRecorder');
  resumePausedRecording();
  return true;
}

ipcMain.handle('pause-recording-ui', async () => {
  try {
    // Capture is renderer-driven (MediaRecorder via useSystemAudioCapture).
    // Flip the runtime-state flag — the queue endpoint reports isPaused=true,
    // status becomes 'paused', and the renderer effect pauses the MediaRecorder.
    if (systemAudioRecordingActive) {
      sendDebugLog('Pause: marking paused, renderer will pause MediaRecorder');
      markRecordingPaused();
      // Only a resume by hand ends this pause, not a meeting that comes back.
      recordingRuntimeState.pausedByHand = true;
      return { success: true, message: 'Recording paused' };
    }
    sendDebugLog('Pause failed: No recording in progress');
    return { success: false, error: 'No recording in progress' };
  } catch (error) {
    console.error('Pause recording UI error:', error.message);
    sendDebugLog(`Pause error: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('resume-recording-ui', async () => {
  try {
    if (resumeRecordingByHand()) return { success: true, message: 'Recording resumed' };
    sendDebugLog('Resume failed: No recording in progress');
    return { success: false, error: 'No recording in progress' };
  } catch (error) {
    console.error('Resume recording UI error:', error.message);
    sendDebugLog(`Resume error: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// How long quit while recording waits for that stop: the capture-stop waiter
// in stopRecordingUi gives up after 8 s, plus room for the placeholder note.
const QUIT_RECORDING_STOP_TIMEOUT_MS = 10_000;

// The Stop button's path, also taken by quit while recording (before-quit):
// the renderer finalises its WebM, flushes the typed notes and hands the file
// to the queue, and this resolves once it reported that (bounded at 8 s by the
// capture-stop waiter below). `sender` is the fallback owner of that waiter.
// `meetingEnded` marks the automatic stop of a meeting that ended.
async function stopRecordingUi(sender, { meetingEnded = false } = {}) {
  // Every stop ends the detected meeting it belonged to, so its pause and
  // auto-stop timers cannot act on a recording that no longer exists.
  clearAutoStartedSession();
  closeSilentCallNotice();
  // Not once the meeting has ended: another call may have begun since.
  if (!meetingEnded) {
    for (const appId of linuxMicTracker?.hold() || []) voidWaitingMicStart(appId);
    windowsMeetings.hold();
    // An automatic start that has not become a recording yet ends here. The
    // renderer may drop it without a word, and it would hold back the next one.
    autoStarts.startRefused(autoStarts.pendingId());
    stoppedMeetingCount = detectedMeetingCount;
  }
  // Also cancels a start waiting for the previous capture or append validation.
  recordingRequestVersion++;
  clearWindowsMeetingRecording();
  try {
    if (!systemAudioRecordingActive && !currentRecordingProcess) {
      // Capture may already have reported inactive (e.g. it failed to start).
      // The session name is only cleared on stop, and a stale one would keep
      // suppressing that meeting's reminder and auto-open.
      currentRecordingSessionName = null;
      return { success: true, message: 'Recording stopped', summaryFile: null };
    }
    const stoppingId = recordingRuntimeState.startedAtMs
      ? String(recordingRuntimeState.startedAtMs) : null;
    if (stoppingId && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('recording-stop-requested', { recordingId: stoppingId });
    }
    // Install the waiter before exposing hasRecording=false. The renderer's
    // final inactive report comes only after the file and processing handoff.
    if (systemAudioRecordingActive && stoppingId &&
        (captureClaimedRecordingId === stoppingId || activeSysAudioWriteStream) &&
        !pendingCaptureStop) {
      let releaseStopCall;
      const done = new Promise((resolve) => { releaseStopCall = resolve; });
      const timeout = setTimeout(() => {
        sendDebugLog('[sysaudio] capture close timed out; a new recording remains blocked until cleanup');
        releaseStopCall();
      }, 8000);
      const stop = {
        recordingId: stoppingId,
        owner: captureOwnerWebContents || sender,
        promise: done,
        // A crashed renderer's settle can be deferred behind its processing
        // handoff; it must never clear a later waiter.
        settle: () => {
          clearTimeout(timeout);
          if (pendingCaptureStop === stop) pendingCaptureStop = null;
          releaseStopCall();
        },
      };
      pendingCaptureStop = stop;
    }
    // Stopping ends any sleep-pause state — don't prompt Resume on a
    // recording that no longer exists.
    pausedBySleep = false;
    closeSleepPausedNotification();

    // ── Instant stop ──────────────────────────────────────────────────────
    // Decide (and write) the note to land the user on immediately, BEFORE we
    // tear down recording state below. The live sidecar hasn't been stopped
    // yet, so liveTranscriptState still holds this session's segments.
    //   - continue-recording (append): the note already exists → navigate there.
    //   - new Parakeet recording with live content: write a placeholder note
    //     from the live transcript + draft notes → navigate there.
    //   - Whisper / no live content / import: null → renderer uses the dock.
    let instantSummaryFile = null;
    try {
      const sessionName = currentRecordingSessionName || 'Note';
      if (currentRecordingAppendTarget) {
        instantSummaryFile = currentRecordingAppendTarget;
      } else if (loadTranscriptionEngine() === 'parakeet' && activeSysAudioSummaryFile) {
        const { text: transcriptText, isDiarised } = liveTranscriptForPlaceholder(sessionName);
        const notesFile = userNotesFilePath(getOutputDir(), sessionName);
        let notesText = '';
        try {
          if (fs.existsSync(notesFile)) notesText = fs.readFileSync(notesFile, 'utf-8');
        } catch (_) { /* notes are best-effort */ }
        if (transcriptText.trim() || notesText.trim()) {
          writeInstantPlaceholderNote({
            summaryFile: activeSysAudioSummaryFile,
            name: sessionName,
            transcriptText,
            isDiarised,
            notesText,
          });
          instantNoteNotes.set(activeSysAudioSummaryFile, notesText.trim());
          instantSummaryFile = activeSysAudioSummaryFile;
          sendDebugLog(`[instant-stop] wrote placeholder note: ${withoutRecordingName(activeSysAudioSummaryFile)}`);
        }
      }
    } catch (e) {
      // A placeholder-write failure must never block the stop — fall back to
      // the processing dock (instantSummaryFile stays null).
      sendDebugLog(`[instant-stop] placeholder skipped: ${e.message}`);
      instantSummaryFile = null;
    }

    // Capture is renderer-driven; the renderer's stopCapture flow finalises the
    // WebM and reports systemAudioRecordingActive=false. Clear it here too in
    // case a race (renderer torn down / recorder errored before reporting) left
    // it stuck true. Closing the live sidecar lets Python drain its final
    // utterance; a watchdog SIGTERM in stopLiveTranscribe covers stuck cases.
    // Stamp the buffer with the note it landed on (fresh recordings only learn
    // their summary file here). A later resume/continue matches on this to
    // decide whether to carry the prior segments over — see the carry guard in
    // start-recording-ui. Skipped when there's no landing note (Whisper/import
    // → no live buffer to carry anyway).
    if (instantSummaryFile) {
      liveTranscriptState.summaryFile = instantSummaryFile;
    }
    callerId?.recordingStopped();
    systemAudioRecordingActive = false;
    applyRecordingBackgroundThrottling();
    stopLiveTranscribe();
    currentRecordingSessionName = null;
    autoStarts.recordingStopped();
    // Captured before resetRecordingRuntimeState() clears startedAtMs.
    const recordingDurationBucket = durationBucket(getRecordingElapsedSeconds());
    resetRecordingRuntimeState();
    updateTrayIcon(false);
    trackEvent('recording_stopped', { duration_bucket: recordingDurationBucket, reason: 'normal' });
    if (pendingCaptureStop?.recordingId === stoppingId) {
      await pendingCaptureStop.promise;
    }
    return { success: true, message: 'Recording stopped', summaryFile: instantSummaryFile };
  } catch (error) {
    console.error('Stop recording UI error:', error.message);
    systemAudioRecordingActive = false;
    currentRecordingSessionName = null;
    autoStarts.recordingStopped();
    resetRecordingRuntimeState();
    updateTrayIcon(false);
    trackEvent('error_occurred', { error_type: 'stop_recording_ui', reason: classifyErrorReason(error) });
    return { success: false, error: error.message };
  }
}

ipcMain.handle('stop-recording-ui', (event, options) =>
  stopRecordingUi(event.sender, { meetingEnded: options?.meetingEnded === true }));

// Setup IPC handlers

ipcMain.handle('startup-setup-check', async () => {
  try {
    console.log('Running startup setup check...');

    // Ask the backend for machine-readable JSON rather than scraping emoji out
    // of the human-readable report. The `--json` path emits a single object:
    //   { allGood: boolean, checks: [{ name, ok, status, detail }, ...] }
    const result = await runPythonScript('simple_recorder.py', ['setup-check', '--json']);
    console.log('Setup check result:', result);

    // Extract + validate the JSON payload from stdout. We don't JSON.parse the
    // whole buffer because the checks import third-party libs that can print to
    // stdout; parseSetupCheckOutput scans for the JSON line and validates the
    // schema, throwing (→ caught below as an error) if the backend is broken so a
    // malformed payload isn't masked as a clean "setup incomplete".
    const { allGood, checks } = parseSetupCheckOutput(result);

    console.log('Parsed checks:', checks);
    console.log('All good:', allGood);

    return {
      success: true,
      allGood,
      checks
    };
  } catch (error) {
    console.error('Setup check error:', error);
    return { success: false, error: error.message };
  }
});

// Speaker-diarization engines the steno-diarize sidecar accepts. Mirrors
// Config.VALID_DIARIZATION_ENGINES; checked here so a renderer-supplied value
// can never reach the CLI argv as anything but a known engine name.
const DIARIZATION_ENGINES = ['sortformer', 'nemotron3'];

function isDiarizationEngine(value) {
  return typeof value === 'string' && DIARIZATION_ENGINES.includes(value);
}

// `engine` (optional) targets that engine's models instead of the saved
// setting -- Settings prepares a choice before persisting it.
async function runSpeakerModelCommand(command, engine) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    return {
      success: false,
      ready: false,
      error: 'Speaker diarization is unavailable on this system',
    };
  }
  const args = [command];
  if (engine !== undefined && engine !== null) {
    if (!isDiarizationEngine(engine)) {
      return { success: false, ready: false, error: 'Unknown speaker detection engine' };
    }
    args.push('--engine', engine);
  }
  const output = await runPythonScript('simple_recorder.py', args);
  return parseSpeakerModelStatusOutput(output);
}

ipcMain.handle('speaker-model-status', async (event, engine) => {
  try {
    return await runSpeakerModelCommand('speaker-model-status', engine);
  } catch {
    sendDebugLog('Speaker diarization model status check failed');
    return {
      success: false,
      ready: false,
      error: 'Could not check the speaker diarization models',
    };
  }
});

// One shared download for onboarding and Settings; progress goes to the
// renderer as 'speaker-models-progress' ({ percent, phase }).
const prepareSpeakerModels = createSpeakerModelPreparer({
  spawn,
  getBackendPath,
  getBackendCwd,
  makeLineReader,
  onLog: sendDebugLog,
  platform: process.platform,
  onProgress: (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('speaker-models-progress', progress);
    }
  },
});

// `engine` (optional) downloads that engine's models instead of the saved
// setting's -- Settings prepares a choice before persisting it.
ipcMain.handle('setup-speaker-models', async (event, engine) => {
  if (engine !== undefined && engine !== null && !isDiarizationEngine(engine)) {
    return { success: false, ready: false, error: 'Unknown speaker detection engine' };
  }
  sendDebugLog('Preparing local speaker diarization models...');
  const result = await prepareSpeakerModels(engine ?? undefined);
  sendDebugLog(result.success && result.ready
    ? 'Speaker diarization models ready'
    : 'Speaker diarization model setup failed');
  return result;
});

// ── Auto-updater ──
// Mirrors the autoUpdater event sequence (available -> progress* ->
// downloaded) so AboutTab can recover its state on every mount instead of
// only reacting to whichever one-shot IPC event fires while it happens to be
// mounted — Settings tabs unmount on switch, so a download in progress (or
// already finished) when the user is on a different tab would otherwise be
// invisible until they'd already missed it. pendingDownloadPercent is
// non-null only while a download is actively in flight (cleared once it
// lands in pendingUpdateVersion); get-update-status exposes both.
let pendingUpdateVersion = null;
let pendingDownloadPercent = null;
// The last surfaced auto-updater error, persisted the same way as the two
// above so a freshly-mounted About tab can rehydrate it via get-update-status.
// The one-shot 'update-error' event only reaches a listener mounted at the
// instant it fires — without this, navigating away from About and back after
// a failed background update would show nothing. Cleared when a new cycle
// starts (check / available / progress) or a download completes.
let pendingUpdateError = null;
// Whether that error survives a later successful check. A dropped connection
// is disproved by one; a full disk, a missing update feed or a permission
// problem is not, and clearing those on an unrelated success would hide a
// condition that is still true. See update-error-copy.js.
let pendingUpdateErrorSticky = false;
// True between calling quitAndInstall and the app actually going away, so an
// error that fires in that window is reported as a failed install rather than
// as a failed check.
let installingUpdate = false;
// The app closes now to install an update: its windows may close, and before-quit
// has nothing left to ask. Not marked any earlier, because an install can fail
// before it gets this far, and then the app stays open.
nativeUpdater.on('before-quit-for-update', () => { isQuitting = true; });
// The restart into an update stopped new runs from starting (backendJobs.quitting).
let updateHoldsQueue = false;

// quitAndInstall can also throw (Squirrel on macOS: no update to install). That
// is a failed install too, and goes the way of the updater's 'error' event, which
// keeps the app open and gives the queue back.
// On macOS it closes the windows without a before-quit, so it waits here for a
// window that is still being constructed.
function installUpdateNow(isSilent, isForceRunAfter) {
  windowBuilds.whenIdle(() => {
    try {
      autoUpdater.quitAndInstall(isSilent, isForceRunAfter);
    } catch (err) {
      autoUpdater.emit('error', err);
    }
  });
}

// ── Idle auto-install ──
// True once an update has finished downloading and is staged for install.
// The safety gate (update-idle-gate.js) requires this before it will relaunch.
let updateDownloadedReady = false;
// macOS only: the update that is downloaded while Squirrel, which installs it,
// still unpacks and checks it.
let updateAtSquirrel = null;
let updaterCheckRunning = false;
// The periodic idle checker's timer, and a one-shot latch so we call
// quitAndInstall at most once even if a tick races the relaunch.
let idleAutoInstallInterval = null;
let autoInstallFired = false;
// Idle threshold: the machine must have had no user input for this long before
// we relaunch, so an auto-install never interrupts someone mid-task. 10 min.
const IDLE_AUTO_INSTALL_THRESHOLD_SECONDS = 600;
// How often to re-evaluate the gate. Cheap (a config read + a few booleans).
const IDLE_AUTO_INSTALL_CHECK_MS = 60 * 1000;

// Snapshot every input the safety gate needs, read fresh at call time. Kept in
// one place so the initial check and the post-settle re-check (below) can't
// drift — they must gather identical state or the re-check is meaningless.
//   - streaming: in-flight AI query/summary/chat streams register a killable
//     proc in activeQueryProcs.
//   - otherJobsActive: reprocess (re-summarize), report generation, and title
//     regeneration all run OUTSIDE isProcessing/processingQueue; each handler
//     registers its job in activeReprocessJobs for the duration, so a non-empty
//     map means one of those is in flight and a relaunch would kill it. The
//     same goes for the import and the export of a package.
function gatherIdleInstallState() {
  return {
    enabled: loadAutoInstallWhenIdleEnabled() && !installAsksForPassword(),
    updateReady: updateDownloadedReady,
    // Between Stop and its hand-over to the queue, a recording is still in flight.
    isRecording: currentRecordingProcess !== null || Boolean(pendingCaptureStop || sysAudioHandoff)
      || systemAudioRecordingActive,
    isProcessing,
    queueLength: processingQueue.length,
    liveActive: liveTranscribeProcess != null,
    streaming: activeQueryProcs.size > 0 || contextQueries.size > 0,
    otherJobsActive: activeReprocessJobs.size > 0 || Boolean(meetingTransfer?.isWriting()),
    idleSeconds: powerMonitor.getSystemIdleTime(),
    idleThresholdSeconds: IDLE_AUTO_INSTALL_THRESHOLD_SECONDS,
  };
}

// Gather the live in-flight state and, when the pure gate says it's safe,
// relaunch into the downloaded update. Latches autoInstallFired to guarantee a
// single quitAndInstall, clears the interval, and — critically — re-checks the
// gate AFTER the autosave settle so a recording/job that started during that
// window aborts the install (and re-arms the checker) instead of being killed.
// No-op under E2E (never scheduled) and before an update is staged.
async function maybeAutoInstallWhenIdle() {
  if (autoInstallFired) return;
  if (!isSafeToAutoInstall(gatherIdleInstallState())) return;

  // Latch immediately (synchronously, before any await) so a second invocation
  // — e.g. a powerMonitor resume firing during the settle — bails at the guard
  // above and can't race us to a double quitAndInstall.
  autoInstallFired = true;
  if (idleAutoInstallInterval) {
    clearInterval(idleAutoInstallInterval);
    idleAutoInstallInterval = null;
  }

  sendDebugLog('Auto-updater: idle + nothing in flight — installing update and relaunching.');

  // Best-effort: notes autosave in the renderer on every edit (there's no
  // explicit flush IPC to await), so give any in-flight debounced autosave a
  // short settle window before we relaunch. Never blocks the relaunch.
  try {
    await new Promise((resolve) => setTimeout(resolve, 500));
  } catch (_) { /* best-effort only */ }

  // Re-check after the await: work may have started during the 500ms settle
  // (a recording, a queued/reprocess job, a chat stream). If it's no longer
  // safe, ABORT rather than kill live work — reset the one-shot latch and
  // re-arm the checker so a later idle window can retry.
  // A window under construction would put the install off, past this check.
  if (windowBuilds.busy || !isSafeToAutoInstall(gatherIdleInstallState())) {
    sendDebugLog('Auto-updater: work started during settle — aborting auto-install, will retry later.');
    autoInstallFired = false;
    startIdleAutoInstallChecker();
    return;
  }

  trackEvent('update_auto_installed', {
    version: pendingUpdateVersion || 'unknown',
    idle_seconds: Math.round(powerMonitor.getSystemIdleTime()),
  });

  // From here on, an updater error is an INSTALL failure, not a failed check.
  installingUpdate = true;
  // isSilent=true, isForceRunAfter=true — install without the wizard and
  // relaunch the app afterwards.
  installUpdateNow(true, true);
}

// Start the periodic idle checker once an update is staged. Idempotent, and
// inert under E2E (mirrors setupAutoUpdater's e2e no-op) so the suite never
// schedules a timer or risks a quitAndInstall.
function startIdleAutoInstallChecker() {
  if (IS_E2E) return;
  if (idleAutoInstallInterval || autoInstallFired) return;
  idleAutoInstallInterval = setInterval(() => {
    maybeAutoInstallWhenIdle().catch((e) => sendDebugLog(`Idle auto-install check failed: ${e.message}`));
  }, IDLE_AUTO_INSTALL_CHECK_MS);
  // Don't let this timer keep the event loop alive on its own.
  if (idleAutoInstallInterval.unref) idleAutoInstallInterval.unref();
}

// Current OS version for the update gate, '' if it can't be read (→ fail open).
function currentSystemVersionSafe() {
  try { return process.getSystemVersion(); } catch (_) { return ''; }
}

// Whether electron-updater may run on this OS. See update-os-gate.js — darwin
// below the 14.4 floor (MIN_MACOS_FOR_AUTOUPDATE) is blocked (so nothing
// downloads and the idle installer has nothing to apply); non-darwin and
// unparseable versions are eligible, with the manifest `minimumSystemVersion`
// in latest-mac.yml as the authoritative backstop.
function autoUpdateOSEligible() {
  return isOSUpdateEligible({
    platform: process.platform,
    osVersion: currentSystemVersionSafe(),
    minVersion: MIN_MACOS_FOR_AUTOUPDATE,
  });
}

// Flatpak installs update through `flatpak update`; see update-os-gate.js.
function isFlatpakInstall() {
  return isFlatpakManagedInstall({
    platform: process.platform,
    env: process.env,
    hasFlatpakInfo: process.platform === 'linux' && fs.existsSync('/.flatpak-info'),
  });
}

// 'deb', 'rpm', or null for anything else: an AppImage has no such file. Read
// once, as removing the package takes the file from the running app.
let packageType;
function linuxPackageType() {
  if (packageType !== undefined) return packageType;
  packageType = null;
  if (process.platform === 'linux' && app.isPackaged) {
    try {
      packageType = fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim();
    } catch (_) { /* an AppImage */ }
  }
  return packageType;
}

// See update-os-gate.js. Such an update is downloaded, but only installed when
// the user asks for it: nobody may be there to answer a password prompt.
function installAsksForPassword() {
  return updateNeedsPassword({ platform: process.platform, packageType: linuxPackageType() });
}

// Looks for an update and lets a download of it run to its end. The check settles
// while that download is still running (`downloadPromise`), and a connection that
// drops then rejects it. Nothing else handles that, and an unhandled rejection
// ends the app, also in the middle of a recording. The 'error' event below says
// what went wrong.
async function runUpdaterCheck() {
  // One at a time, so that an error or an update belongs to the check that is
  // running. And none while an update is ready: the updater drops the one it has
  // before it has the next, and a restart in between would install nothing.
  if (updaterCheckRunning || updateAtSquirrel || updateDownloadedReady) return;
  updaterCheckRunning = true;
  try {
    const check = await autoUpdater.checkForUpdates();
    await check?.downloadPromise;
  } catch (_) { /* reported by the 'error' event */ } finally { updaterCheckRunning = false; }
}

function setupAutoUpdater() {
  if (IS_E2E) {
    sendDebugLog('Auto-updater: skipped (E2E mode)');
    return;
  }
  if (isFlatpakInstall()) {
    sendDebugLog('Auto-updater: skipped (Flatpak install, updates come from flatpak update)');
    return;
  }
  // Don't check for updates in dev mode
  if (!app.isPackaged) {
    sendDebugLog('Auto-updater: skipped (dev mode)');
    return;
  }
  // Never auto-download/install onto a Mac below the launch floor — the build
  // wouldn't start, and with idle auto-install (#425) it would replace a
  // working install unattended. Skipping the whole setup means no download
  // ever fires, so `update-downloaded` never fires and the idle checker never
  // arms. (latest-mac.yml's minimumSystemVersion is the second layer.)
  if (!autoUpdateOSEligible()) {
    sendDebugLog(`Auto-updater: skipped — macOS ${currentSystemVersionSafe()} is below the ${MIN_MACOS_FOR_AUTOUPDATE} floor; this build won't launch here (#432).`);
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = !installAsksForPassword();
  if (process.platform === 'linux') setUpLinuxUpdater(autoUpdater, { packageType: linuxPackageType(), app });

  // Drop a stale non-sticky failure AND tell a mounted About tab, so the banner
  // never outlives the state it describes. Sticky ones are left alone: a full
  // disk, a permission problem or a missing feed is not disproved by starting or
  // finding an update, only by bytes actually arriving (download-progress).
  // Both callers need exactly this, and having it in one place is what stops the
  // two from drifting apart — the earlier version cleared here but only emitted
  // there, so the event never fired and About kept showing a settled failure
  // next to a running download.
  const clearNonStickyUpdateError = () => {
    if (!pendingUpdateError || pendingUpdateErrorSticky) return;
    pendingUpdateError = null;
    if (mainWindow) mainWindow.webContents.send('update-error-cleared');
  };

  autoUpdater.on('checking-for-update', () => {
    sendDebugLog('Auto-updater: checking for updates...');
    // Fresh cycle — clear any stale error from a previous failed check so a
    // rehydrating About tab doesn't show an error that's now being retried.
    // Sticky ones stay: starting a check does not free disk space, grant write
    // permission, or give this build an update feed, and those conditions are
    // still true until something actually succeeds. They are cleared where that
    // happens: a version found and fetched (update-available / download-progress
    // / update-downloaded below), or a poll that comes back clean in the
    // check-for-updates handler.
    clearNonStickyUpdateError();
  });

  autoUpdater.on('update-available', (info) => {
    sendDebugLog(`Auto-updater: update available (v${info.version})`);
    // Matches the renderer's own `setDownloadPercent((p) => p ?? 0)` — marks
    // a download as started before the first real progress tick arrives.
    if (pendingDownloadPercent === null) pendingDownloadPercent = 0;
    // Only the non-sticky ones. This event says a version was FOUND, i.e. the
    // feed was readable — it does not say a single byte was written, so it
    // cannot disprove a full disk or a permission problem. Those clear one
    // event later, on the first download-progress tick, which does prove it.
    // (Clearing them here made the banner vanish and come straight back when
    // the unchanged condition failed the download again.)
    //
    // Usually a no-op, since checking-for-update already ran for this cycle —
    // it covers a failure that arrived between the two events.
    clearNonStickyUpdateError();
    if (mainWindow) {
      mainWindow.webContents.send('update-available', { version: info.version });
    }
  });

  autoUpdater.on('update-not-available', () => {
    sendDebugLog('Auto-updater: up to date');
    // A completed cycle with nothing pending — clear even a sticky failure.
    // This is the updater itself reporting success, unlike the GitHub poll in
    // the check-for-updates handler (our own request, which proves nothing
    // about whether the updater can read its feed or write to disk). Nothing is
    // waiting to download or install any more, so a banner about a past attempt
    // is describing a state that no longer exists — and a condition that really
    // is still broken (no update feed) errors before ever reaching this event.
    pendingUpdateError = null;
    pendingUpdateErrorSticky = false;
    // Tell a mounted About tab too — it keeps its own copy, and the events it
    // already listens to (available/progress/downloaded) don't fire on a clean
    // cycle, so without this the banner would sit there until a remount.
    if (mainWindow) mainWindow.webContents.send('update-error-cleared');
  });

  autoUpdater.on('download-progress', (progress) => {
    sendDebugLog(`Auto-updater: downloading ${Math.round(progress.percent)}%`);
    pendingDownloadPercent = Math.round(progress.percent);
    pendingUpdateError = null;
    pendingUpdateErrorSticky = false;
    if (mainWindow) {
      mainWindow.webContents.send('update-download-progress', { percent: Math.round(progress.percent) });
    }
  });

  const offerUpdate = (info) => {
    sendDebugLog(`Auto-updater: v${info.version} ready to install`);
    pendingDownloadPercent = null;
    pendingUpdateError = null;
    pendingUpdateErrorSticky = false;
    pendingUpdateVersion = info.version;
    if (mainWindow) {
      mainWindow.webContents.send('update-downloaded', { version: info.version });
    }
    // The notification above is unchanged. Additionally, mark the update as
    // staged and start the idle checker so it can install + relaunch on its
    // own when the machine is idle and nothing is in flight. Try once right
    // away in case the app is already idle (e.g. downloaded overnight).
    updateDownloadedReady = true;
    startIdleAutoInstallChecker();
    maybeAutoInstallWhenIdle().catch(() => {});
  };
  if (process.platform === 'darwin') {
    // electron-updater has the file, but Squirrel still has to unpack and check it.
    // Restarting before that does nothing at first, and then ends the app whenever
    // Squirrel is done, or never if it fails. Until then, the download still runs.
    autoUpdater.on('update-downloaded', (info) => { updateAtSquirrel = info; });
    nativeUpdater.on('update-downloaded', () => {
      const info = updateAtSquirrel;
      if (!info) return; // reported as failed, so the next check fetches it again
      updateAtSquirrel = null;
      offerUpdate(info);
    });
  } else {
    autoUpdater.on('update-downloaded', offerUpdate);
  }

  let lastError = null;
  autoUpdater.on('error', (err) => {
    // A failure of Squirrel arrives twice, the second time through the download
    // it ended. That one would be taken for a failed check.
    if (err && err === lastError) return;
    lastError = err;
    updateAtSquirrel = null;
    const msg = (err && err.message) || String(err);
    // Which phase failed, captured BEFORE the state is cleared below. Note it
    // does NOT consider a staged update: a periodic check can fail long after a
    // download succeeded, and calling that a failed download is the lie this
    // whole path exists to stop telling.
    //
    // Known limit: electron-updater's error event does not say which attempt it
    // belongs to, so a periodic check that fails WHILE a download is genuinely
    // running is attributed to the download. That case was already reported as
    // a download failure before this module existed, so the heuristic is not a
    // regression — closing it needs per-attempt correlation the library does
    // not expose.
    const phase = updateErrorPhase({
      downloadInFlight: pendingDownloadPercent !== null,
      installing: installingUpdate,
    });
    // Clear any in-flight download state regardless of which branch below
    // fires — otherwise a failure after 'update-available' (which seeds
    // pendingDownloadPercent to 0) leaves get-update-status reporting a
    // download is still running forever, and About would show a stuck
    // progress bar with no way to tell it failed.
    pendingDownloadPercent = null;
    // Until a release carrying this platform's update feed is published
    // (latest.yml on Windows, latest-linux.yml on Linux), the updater 404s on
    // the feed file. That's an expected state, not a real failure — log it
    // quietly so it doesn't read as a scary stack trace for alpha testers, and
    // don't surface it to the renderer as an error. See isMissingUpdateFeedError for why the match
    // is not spelled out inline any more.
    if (isMissingUpdateFeedError(msg)) {
      sendDebugLog('Auto-updater: no update feed published for this release yet — skipping.');
      return;
    }
    // The raw text stays here, where it's useful for diagnosis. What reaches
    // the About tab is one sentence naming the phase that failed and whether
    // the user has to do anything — see update-error-copy.js.
    sendDebugLog(`Auto-updater error: ${msg}`);
    const installFailed = installingUpdate;
    const canRetry = installFailed && installAsksForPassword()
      && fs.existsSync(autoUpdater.downloadedUpdateHelper?.file ?? '');
    const { message: userMessage, sticky } = describeUpdateError(msg, { phase, canRetry });
    // The install attempt (if any) is over — a later error is a fresh cycle.
    // The app stays open then, so quitting has to ask about running work again
    // and closing the window on macOS has to hide it again. The restart is no
    // longer offered, until the next check has found the update once more. Except
    // where the usual reason is a password prompt that was cancelled.
    if (installFailed) {
      isQuitting = false;
      if (!canRetry) {
        updateDownloadedReady = false;
        pendingUpdateVersion = null;
      }
    }
    installingUpdate = false;
    if (updateHoldsQueue) {
      // The app stays: work queued while it was on its way out runs now.
      updateHoldsQueue = false;
      backendJobs.quitting = false;
      processNextInQueue();
    }
    // Persist so a later About-tab mount can rehydrate it (the event below is
    // one-shot and only reaches an already-mounted listener).
    pendingUpdateError = userMessage;
    pendingUpdateErrorSticky = sticky;
    if (mainWindow) {
      mainWindow.webContents.send('update-error', { message: userMessage, installFailed, canRetry });
    }
  });

  // Check on launch (after a short delay to not block startup)
  setTimeout(() => {
    runUpdaterCheck();
  }, 10000);

  // Re-check every 30 minutes
  setInterval(() => {
    runUpdaterCheck();
  }, 30 * 60 * 1000);
}

ipcMain.on('install-update', async () => {
  // Defense in depth for #432: today the renderer only shows "Restart to
  // Update" once a real 'update-downloaded' fired (impossible under the floor,
  // since setupAutoUpdater is skipped), so this is unreachable on an under-floor
  // Mac. Gate it here too so a future renderer change can't reintroduce an
  // ungated quitAndInstall onto a build this OS can't launch.
  if (!autoUpdateOSEligible()) {
    sendDebugLog('install-update: ignored — OS below the auto-update floor (#432).');
    return;
  }
  // A second click while the first one is installing. A failed install ends that.
  if (installingUpdate) return;
  // An install skips the question that before-quit asks, so ask it here:
  // "Restart" must not drop a recording or running work without a word.
  if (!(await confirmQuit({ restart: true }))) return;
  // The window was closed instead of answering: that leaves the app, so do not
  // bring it back. The update is installed on the way out, as with any quit; a
  // .deb or .rpm, which would ask for a password, is offered again next time.
  if (!mainWindow || mainWindow.isDestroyed()) {
    isQuitting = true;
    app.quit();
    return;
  }
  // From here on, an updater error is an INSTALL failure, not a failed check.
  installingUpdate = true;
  // confirmQuit held the queue for the way out; a failed install gives it back.
  updateHoldsQueue = true;
  installUpdateNow(false, true);
});

// ── Auto-detect meetings (mic-monitor) ──
// Spawns the bundled mic-monitor helper and reacts to its JSON-line events.
// When any non-Steno app starts capturing the microphone, we surface a native
// macOS notification ("Meeting detected — App") with a Take Notes action.
// The actual recording start is delegated back to the renderer's existing
// startRecording flow via the auto-record-requested event, so we don't have
// to duplicate any of the recording lifecycle code.
const STENO_BUNDLE_ID = 'com.stenoai.recorder';
const AUTO_DETECT_ENV = 'STENOAI_AUTO_DETECT';
const MIC_NOTIFICATION_DEBOUNCE_MS = 60_000;
const MIC_MONITOR_BACKOFF_BASE_MS = 1000;
const MIC_MONITOR_BACKOFF_MAX_MS = 30_000;
const MIC_MONITOR_HEALTHY_RESET_MS = 30_000;

// Browsers route media capture through helper sub-processes (Safari →
// com.apple.WebKit.GPU, Chrome → com.google.Chrome.helper, etc.), so the raw
// app_name reads as "Safari Graphics and Media" / "Google Chrome Helper".
// FaceTime, Phone.app and Continuity calls use the daemon "avconferenced".
// Translate both back to the user-recognisable parent app name.
const APP_NAME_OVERRIDES = [
  { match: /^com\.apple\.avconferenced/, name: 'Call' },
  { match: /^com\.apple\.WebKit/, name: 'Safari' },
  { match: /^com\.google\.Chrome/, name: 'Google Chrome' },
  { match: /^org\.chromium\./, name: 'Chromium' },
  { match: /^com\.microsoft\.edgemac/, name: 'Microsoft Edge' },
  { match: /^company\.thebrowser\.Browser/, name: 'Arc' },
  { match: /^com\.brave\.Browser/, name: 'Brave' },
  { match: /^org\.mozilla\./, name: 'Firefox' },
  // Linux: PipeWire reports the audio engine ("ZOOM VoiceEngine", "WEBRTC
  // VoiceEngine", "Chromium"), not the app.
  { match: /^(zoom|ZoomWebviewHost|us\.zoom\.Zoom)$/, name: 'Zoom' },
  { match: /^(discord|Discord|com\.discordapp\.Discord)$/, name: 'Discord' },
  { match: /^(slack|com\.slack\.Slack)$/, name: 'Slack' },
  { match: /^(teams-for-linux|com\.github\.IsmaelMartinez\.teams_for_linux)$/, name: 'Microsoft Teams' },
  { match: /^(webex|CiscoCollabHost)$/, name: 'Webex' },
  { match: /^skypeforlinux$/, name: 'Skype' },
];

// Allowlist of bundle-id patterns we treat as "meeting apps". Anything not
// matching is ignored — without this filter, dictation tools (Wispr Flow,
// Superwhisper, MacWhisper, Apple Dictation, VoiceInk) and music apps that
// open the mic would all trigger "Meeting detected".
// Browsers are included as a class because most web meetings (Meet, Teams
// web, Whereby, Around, etc.) route mic capture through the browser bundle
// id or a helper sub-process (see APP_NAME_OVERRIDES). Dictation, voice search
// and other WebRTC sites use the same path, so a browser only notifies while
// a calendar event is running (handleMicEvent, #262).
// The allowlist + isMeetingApp live in ./meeting-detect (unit-tested). Whether
// an app_id-less device-level event is treated as a meeting is decided once at
// startup from the OS version: macOS 12/13 emit such events legitimately;
// macOS 14+ always carries an app_id, so an app_id-less event there is an
// AEC / system-audio artifact, not a meeting (see #262).
const ALLOW_DEVICE_LEVEL_FALLBACK = allowsDeviceLevelFallback(
  process.platform,
  (() => { try { return process.getSystemVersion(); } catch (_) { return ''; } })(),
);

// Wait this long after the meeting app releases the mic before auto-pausing.
// Verified empirically that Zoom/Meet/Teams use software-mute (keep the
// OS-level stream open while muted), so muting in-meeting does NOT emit a stop
// event and won't trip this debounce — the only remaining false-positive source
// is a brief device switch. 3s feels near-instant after a real meeting end;
// auto-resume handles any rare device-switch case if the mic comes back within
// the window.
const MEETING_END_DEBOUNCE_MS = 3_000;

// After auto-pausing on mic-release, hold the recording paused this long before
// auto-stopping (finalizing). The grace absorbs the one real false positive — a
// brief device switch — since auto-resume cancels the auto-stop if the mic
// returns within it. Because a released mic reliably means the call ended (not
// mute), we finalize automatically after this rather than prompting the user.
const MEETING_END_AUTOSTOP_GRACE_MS = WINDOWS_MEETING_E2E_FAST ? 200 : 10_000;

// After the monitor exits, how long its stdout may take to close.
const MIC_MONITOR_CLOSE_WAIT_MS = 3000;
let micMonitorProc = null;
// Linux: what pw-dump reported so far. Kept while pw-dump restarts, dropped when
// detection stops.
let linuxMicTracker = null;
// Linux: set until the renderer listens. A call that is already on when Steno
// starts is reported at once, and its recording request would be lost before that.
let micMonitorAwaitsRenderer = false;
let detectionOffTimer = null; // set-auto-detect-meetings: waits for a recording on its way
// Detection was turned off while a detected meeting is recorded or about to be:
// nothing new is detected, but the monitor still has to tell when it ends.
let micMonitorEndsWithMeeting = false;
let offeredDetection = null; // the latest "Meeting detected" notification
let micMonitorRespawnTimer = null;
let micMonitorRespawnDelay = MIC_MONITOR_BACKOFF_BASE_MS;
const lastNotifiedAt = new Map();
// Meeting apps currently holding the mic; auto-open downgrades to Ask while non-empty.
const micActiveApps = new Set();
// Mic starts still waiting on the calendar lookup, per process (#262).
// E2E plays mic events with made-up pids (STENOAI_E2E_MIC_EVENTS), which
// would read as dead processes; pruning itself is covered by its unit test.
const pendingMicStarts = createMicActivity(
  ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_MIC_EVENTS === '1' ? { isAlive: () => true } : {}
);
// A browser that opened the mic in the minutes before its calendar event is
// looked at again when the event starts: the mic is already open by then, so
// no further start arrives for that meeting. Per process, like the starts.
const BROWSER_RECHECK_MARGIN_MS = 1000;
const browserRechecks = new Map();
// A browser meeting that runs past its scheduled end may still resume after a
// brief mic drop (a device switch) for this long.
const BROWSER_RESUME_OVERRUN_MS = 15 * 60 * 1000;
let detectedMeetingCount = 0;
// The meetings detected up to this one were stopped by hand: a start still on its
// way for one of them no longer counts.
let stoppedMeetingCount = 0;
// When the user accepts a "Meeting detected" notification we remember the
// originating app so we can pair its subsequent mic-stop with the recording and
// auto-stop when the meeting ends.
let autoStartedSession = null; // { id, pid, app_id, appName, calendarEndMs, requestedAt, recording, paused, pauseTimer, autoStopTimer }
// Auto-record's unattended starts, each with an id, so a "Recording started"
// toast belongs to exactly one recording and its Stop to that recording only.
const autoStarts = createAutoStarts();
const windowsMeetings = new WindowsMeetingSession({
  timing: WINDOWS_MEETING_E2E_FAST ? { start: 100, end: 300, gap: 10000 } : undefined,
  enabled: process.platform === 'win32' ? loadAutoDetectMeetingsEnabled() : false,
  getSession: () => autoStartedSession,
  getRecordingId: () => recordingRuntimeState.startedAtMs,
  activeApps: micActiveApps,
  clearRecording: () => { clearAutoStartedSession(); autoStarts.startFailed(); },
  log: sendDebugLog,
  onEvent: evt => { void handleMicEvent(JSON.stringify(evt), true); },
});
function windowsMeetingStillActive(evt) {
  return windowsMeetings.active(evt) && (!windowsMeetings.isWindows || loadAutoDetectMeetingsEnabled());
}
// An unattended start also needs auto-record still on: it may have been
// turned off while the start waited for the previous capture or for I/O.
function windowsRecordingRequestActive(token, trigger) {
  if (!windowsMeetings.requestActive(token)) return false;
  if (!windowsMeetings.isWindows || token === undefined) return true;
  return loadAutoDetectMeetingsEnabled() &&
    (trigger !== 'auto_record' || loadAutoRecordMeetingsEnabled(configJsonPath()));
}
function clearWindowsMeetingRecording() { windowsMeetings.clear(); }


function humanizeAppName(evt) {
  for (const o of APP_NAME_OVERRIDES) {
    if (evt.app_id && o.match.test(evt.app_id)) return o.name;
  }
  return evt.app_name || 'an app';
}

function startMicMonitor() {
  if (micMonitorProc) return;
  if (micMonitorRespawnTimer) {
    clearTimeout(micMonitorRespawnTimer);
    micMonitorRespawnTimer = null;
  }
  // Linux: pw-dump --monitor, turned into the same JSON events by
  // linux-mic-monitor.js. Elsewhere: the bundled mic-monitor helper.
  const linux = process.platform === 'linux';
  const binPath = linux ? 'pw-dump' : getMicMonitorPath();
  if (!linux && !fs.existsSync(binPath)) {
    // The Windows log leaves out the user's install path; elsewhere it stays.
    sendDebugLog(process.platform === 'win32' ? '[auto-detect] mic-monitor missing; auto-detect disabled'
      : `[auto-detect] mic-monitor missing at ${binPath}; auto-detect disabled`);
    return;
  }
  sendDebugLog(process.platform === 'win32' ? '[auto-detect] spawning mic-monitor' : `[auto-detect] spawning ${binPath}`);
  const native = windowsMeetings.monitorOptions(process.pid);
  const proc = spawn(binPath, native?.args || (linux ? PW_DUMP_MONITOR_ARGS : []), native?.options || {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(linux && { env: withoutBackendCredentials(process.env) }),
  });
  windowsMeetings.setEnabled(!micMonitorEndsWithMeeting);
  micMonitorProc = proc;
  if (linux && !linuxMicTracker) {
    linuxMicTracker = createLinuxMicTracker({
      onEvent: (evt) => handleMicEvent(JSON.stringify(evt)),
      isOwn: isOwnLinuxAudioStream,
    });
  }
  const feedLinuxTracker = linux ? linuxMicTracker.beginSnapshot() : null;

  // Reset backoff once the process has stayed alive for a while.
  const healthyTimer = setTimeout(() => {
    if (micMonitorProc === proc) micMonitorRespawnDelay = MIC_MONITOR_BACKOFF_BASE_MS;
  }, MIC_MONITOR_HEALTHY_RESET_MS);

  // A helper that cannot be killed is let go: its output is ignored from then
  // on, and the usual restart starts a new one (it exits with Steno anyway).
  const monitor = windowsMeetings.watch(proc, () => micMonitorProc === proc, () => finish(null, null),
    (line) => { void handleMicEvent(line); });

  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    // Windows: framed, bounded and checked by windows-meeting-monitor.js.
    if (monitor) {
      monitor.data(chunk);
      return;
    }
    if (feedLinuxTracker) {
      // A monitor that was stopped or replaced no longer speaks for the mic.
      if (micMonitorProc === proc) feedLinuxTracker(chunk);
      return;
    }
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      // A monitor that was stopped or replaced no longer speaks for the mic.
      if (line && micMonitorProc === proc) handleMicEvent(line);
    }
  });
  // A last line without its newline, e.g. a stop written just before exiting.
  proc.stdout.on('end', () => {
    if (monitor) {
      monitor.end();
      return;
    }
    const line = buf.trim();
    buf = '';
    if (line && micMonitorProc === proc) handleMicEvent(line);
  });
  proc.stderr.on('data', (chunk) => {
    if (windowsMeetings.isWindows) sendDebugLog('[auto-detect] Windows audio monitor reported an error');
    else sendDebugLog(`[auto-detect] stderr: ${String(chunk).trim()}`);
  });
  // 'close', not 'exit': it comes after stdout has been read to the end, so
  // a stop line the monitor wrote before an unexpected exit is still handled
  // before its state is reset.
  // If a grandchild keeps stdout open, 'close' may never come: after the exit
  // it is waited for a few seconds at most.
  let finished = false;
  let closeWait = null;
  const finish = (code, signal) => {
    if (finished) return;
    finished = true;
    clearTimeout(closeWait);
    clearTimeout(healthyTimer);
    monitor?.close();
    sendDebugLog(`[auto-detect] mic-monitor exited (code=${code}, signal=${signal})`);
    // An old monitor exiting must not touch its successor's state;
    // stopMicMonitor already reset it when it let this one go.
    if (micMonitorProc === proc) {
      // Its open mics are unknown now: a waiting start is void.
      if (linux) {
        // The next pw-dump tells what closed in the meantime, and reports the
        // apps with a waiting start again if they are still active. The app of
        // a recording under way keeps its state: its stop still arrives.
        const ownAppId = ownMeeting()?.app_id;
        if (ownAppId) clearBrowserRecheck(micSourceKey({ app_id: ownAppId }));
        const undecided = [...pendingMicStarts.pendingAppIds(), ...[...browserRechecks.keys()]
          .map((key) => key.slice(0, key.lastIndexOf('|')))]
          .filter((appId) => appId !== ownAppId);
        for (const appId of undecided) {
          micActiveApps.delete(appId);
          voidWaitingMicStart(appId);
        }
        linuxMicTracker.interrupted(undecided);
      } else {
        if (!windowsMeetings.isWindows) micActiveApps.clear();
        pendingMicStarts.reset();
        if (!windowsMeetings.isWindows) clearBrowserRechecks();
      }
      micMonitorProc = null;
      micMonitorRespawnTimer = setTimeout(() => {
        micMonitorRespawnTimer = null;
        startMicMonitor();
      }, micMonitorRespawnDelay);
      micMonitorRespawnDelay = Math.min(micMonitorRespawnDelay * 2, MIC_MONITOR_BACKOFF_MAX_MS);
    }
  };
  proc.on('close', finish);
  proc.on('exit', (code, signal) => {
    closeWait = setTimeout(() => finish(code, signal), MIC_MONITOR_CLOSE_WAIT_MS);
  });
  proc.on('error', (err) => {
    sendDebugLog(windowsMeetings.isWindows ? '[auto-detect] Windows audio monitor could not start' : `[auto-detect] spawn error: ${err.message}`);
    if (process.platform === 'win32') finish(null, null);
  });
}

// Steno's own capture streams on Linux: its microphone (Chromium's audio
// service runs as the Steno executable) and its system-audio pw-record. In a
// Flatpak, every client of this sandbox carries our app ID.
function isOwnLinuxAudioStream(stream) {
  if (isFlatpakInstall()) return stream.portalAppId === process.env.FLATPAK_ID;
  // Another app's sandbox can hold an executable of the same name.
  if (stream.portalAppId) return false;
  if (stream.binary && stream.binary === path.basename(process.execPath)) return true;
  if (stream.pid === null) return false;
  if (stream.pid === activeLinuxLoopback?.proc?.pid) return true;
  try {
    return stream.pid === process.pid || app.getAppMetrics().some((m) => m.pid === stream.pid);
  } catch (_) {
    return false;
  }
}

function stopMicMonitor() {
  clearTimeout(detectionOffTimer);
  micMonitorEndsWithMeeting = false;
  micMonitorAwaitsRenderer = false;
  if (micMonitorRespawnTimer) {
    clearTimeout(micMonitorRespawnTimer);
    micMonitorRespawnTimer = null;
  }
  if (micMonitorProc) {
    sendDebugLog('[auto-detect] stopping mic-monitor');
    const proc = micMonitorProc;
    micMonitorProc = null;
    if (!windowsMeetings.stopProcess(proc)) { try { proc.kill(); } catch (_) {} }
  }
  linuxMicTracker?.dispose();
  linuxMicTracker = null;
  pendingMicStarts.reset();
  clearBrowserRechecks();
  lastNotifiedAt.clear();
  windowsMeetings.stop();
  micActiveApps.clear();
  // A detected recording that starts only now would not end by itself.
  autoStarts.startRefused(autoStarts.pendingId());
  stoppedMeetingCount = detectedMeetingCount;
  clearAutoStartedSession();
}

function clearBrowserRecheck(key) {
  const timer = browserRechecks.get(key);
  if (timer) clearTimeout(timer);
  browserRechecks.delete(key);
}

// Linux, where an app is one source (no pid).
function voidWaitingMicStart(appId) {
  pendingMicStarts.stop({ app_id: appId });
  clearBrowserRecheck(micSourceKey({ app_id: appId }));
}

function clearBrowserRechecks() {
  for (const timer of browserRechecks.values()) clearTimeout(timer);
  browserRechecks.clear();
}

// Look at a browser's mic start again once its upcoming calendar event has
// started, if that process still holds the mic then.
function scheduleBrowserRecheck(evt, waitMs) {
  const key = micSourceKey(evt);
  clearBrowserRecheck(key);
  const timer = setTimeout(() => {
    browserRechecks.delete(key);
    pendingMicStarts.prune();
    if (evt.windowsMeeting ? !windowsMeetingStillActive(evt) : !pendingMicStarts.isOpen(key)) return;
    sendDebugLog(`[auto-detect] calendar event started; checking the open browser mic again: ${humanizeAppName(evt)}`);
    // Its own recording's app is a resume (the next meeting in the same
    // browser while the recording is still paused), not a new meeting.
    if (ownMeeting() && evt.app_id === autoStartedSession.app_id) {
      resumeAutoStartedSession(evt);
      return;
    }
    evaluateMicStart(evt);
  }, waitMs + BROWSER_RECHECK_MARGIN_MS);
  browserRechecks.set(key, timer);
}

// Meeting briefly went silent then came back — same app resuming. Cancel any
// pending pause AND any pending auto-stop, and auto-resume the recording so
// the user doesn't have to do anything. Cancelling the auto-stop is the whole
// point of the grace window: a brief mic drop (device switch) must not
// finalize a still-live meeting.
async function resumeAutoStartedSession(evt) {
  // The same browser opening the mic well after its meeting ended (dictation
  // in the grace window) must not resume the recording (#262). Resuming starts
  // capture again without asking, so outside the event it was started in (and
  // the overrun allowed below) it needs a calendar list fetched now.
  // Nothing to resume or cancel while the recording runs on.
  if (!autoStartedSession.pauseTimer && !autoStartedSession.paused) return;
  // The event this recording was started in is known: while it runs, and for
  // a while after its scheduled end, the browser coming back is the same
  // meeting (a device switch, a meeting running over) and needs no lookup,
  // which could fail or no longer list an event that has just ended.
  const knownEndMs = autoStartedSession.calendarEndMs;
  const inKnownEvent = Number.isFinite(knownEndMs) && Date.now() < knownEndMs + BROWSER_RESUME_OVERRUN_MS;
  if (isBrowserApp(evt) && !inKnownEvent) {
    const session = autoStartedSession;
    const resumeToken = pendingMicStarts.begin(evt);
    // The auto-stop waits for this lookup instead of finalizing under it.
    session.resumeLookups = (session.resumeLookups || 0) + 1;
    let resumeEvent = null;
    let inEvent = false;
    try {
      resumeEvent = await getCalendarEventForNow({ fresh: true });
      inEvent = isCalendarEventInProgress(resumeEvent);
    } finally {
      session.resumeLookups -= 1;
    }
    pendingMicStarts.prune();
    const current = pendingMicStarts.isCurrent(resumeToken);
    pendingMicStarts.done(resumeToken);
    const resumes = current && autoStartedSession === session && inEvent;
    if (!resumes) {
      if (!current || autoStartedSession !== session) {
        sendDebugLog(`[auto-detect] browser mic start superseded during the calendar lookup: ${humanizeAppName(evt)}`);
      } else {
        sendDebugLog(`[auto-detect] not resuming for browser mic outside a calendar event: ${humanizeAppName(evt)}`);
        // It may be the next meeting, joined just before it starts.
        const untilStart = msUntilEventStart(resumeEvent);
        if (untilStart !== null) scheduleBrowserRecheck(evt, untilStart);
      }
      // An auto-stop that came due during the lookup goes ahead now.
      if (autoStartedSession === session && session.autoStopDeferred && session.resumeLookups === 0) {
        session.autoStopDeferred = false;
        // Only the recording it was deferred for: a manual stop and a new
        // recording during the lookup must not be stopped by it.
        if (session.recordingAtPause === recordingStartCount
          && (currentRecordingProcess || systemAudioRecordingActive)) {
          sendDebugLog(`[auto-detect] auto-stopping ended meeting: ${session.appName}`);
          autoStopEndedMeeting();
        } else {
          clearAutoStartedSession();
        }
      }
      return;
    }
    session.autoStopDeferred = false;
    // The meeting goes on in this event (an extended or a following one).
    session.calendarEndMs = new Date(resumeEvent.end).getTime();
  }
  if (autoStartedSession.pauseTimer) {
    clearTimeout(autoStartedSession.pauseTimer);
    autoStartedSession.pauseTimer = null;
    sendDebugLog(`[auto-detect] meeting resumed before pause fired: ${autoStartedSession.appName}`);
  }
  if (autoStartedSession.paused) {
    // Only the recording this session paused, not one started by hand since.
    if (autoStartedSession.recordingAtPause !== recordingStartCount) {
      clearAutoStartedSession();
      return;
    }
    autoStartedSession.paused = false;
    if (autoStartedSession.autoStopTimer) {
      clearTimeout(autoStartedSession.autoStopTimer);
      autoStartedSession.autoStopTimer = null;
    }
    // Meeting came back before the grace window elapsed — cancel the auto-stop
    // and keep capturing, unless the user had paused the recording.
    if (recordingRuntimeState.pausedByHand) {
      sendDebugLog(`[auto-detect] meeting came back, recording stays paused by hand: ${autoStartedSession.appName}`);
      return;
    }
    resumePausedRecording();
    sendDebugLog(`[auto-detect] auto-resumed: ${autoStartedSession.appName}`);
  }
}

// Windows: a meeting that was confirmed while another recording ran is looked
// at again with the first snapshot after nothing is recorded, one at a time.
let windowsReplay = null;
function replayDeferredWindowsStart() {
  if (windowsReplay || currentRecordingProcess || systemAudioRecordingActive || ownMeeting() ||
      autoStarts.pendingId() !== null) return;
  const evt = windowsMeetings.nextDeferred();
  if (!evt) return;
  sendDebugLog(`[auto-detect] looking again at a meeting that began during the last recording: ${humanizeAppName(evt)}`);
  windowsReplay = evaluateMicStart(evt).finally(() => { windowsReplay = null; });
}

async function handleMicEvent(line, classifiedWindows = false) {
  let evt;
  try {
    evt = JSON.parse(line);
  } catch (_) {
    sendDebugLog(windowsMeetings.isWindows ? '[auto-detect] invalid helper message' : `[auto-detect] bad json: ${line.slice(0, 200)}`);
    return;
  }
  if (!evt || typeof evt !== 'object') return;
  if (windowsMeetings.isWindows) {
    if (!windowsMeetings.observing) return;
    if (!classifiedWindows) {
      // Only a snapshot says what is on now; another message leaves the
      // detector as it was and is no reason to look again.
      if (windowsMeetings.accept(evt)) replayDeferredWindowsStart();
      return;
    }
    // Disabled detection may observe the owned meeting's end, but cannot
    // announce or authorize another start.
    if (!windowsMeetings.enabled && evt.event !== 'stop') return;
  }
  const meetingApp = classifiedWindows || isMeetingApp(evt, { allowDeviceLevelFallback: ALLOW_DEVICE_LEVEL_FALLBACK });
  if (evt.app_id === STENO_BUNDLE_ID) return; // never react to our own recording
  callerId?.micEvent(evt);

  const micKey = evt.app_id || `pid:${evt.pid || 'unknown'}`;
  if (evt.event === 'start' && meetingApp) {
    micActiveApps.add(micKey);
  } else if (evt.event === 'stop') {
    micActiveApps.delete(micKey);
  }
  // A start still waiting for the calendar is void once its process is gone.
  pendingMicStarts.prune();

  if (evt.event === 'stop') {
    if (classifiedWindows) lastNotifiedAt.delete(micKey);
    // A start of this process still waiting for the calendar is void (#262).
    pendingMicStarts.stop(evt);
    clearBrowserRecheck(micSourceKey(evt));
    handleMicStop(evt);
    return;
  }
  if (evt.event !== 'start') return;
  // Recheck persisted Windows consent at the start/resume decision boundary.
  if (classifiedWindows && !windowsMeetingStillActive(evt)) return;
  pendingMicStarts.start(evt);
  const meeting = ownMeeting();
  const windowsResumed = classifiedWindows && meeting && windowsMeetings.resume(evt);
  if (meeting && (evt.app_id === meeting.app_id || windowsResumed)) {
    autoStartedSession.endedBy = null;
    await resumeAutoStartedSession(evt);
    return;
  }
  if (micMonitorEndsWithMeeting) return;

  if (evt.held) {
    sendDebugLog(`[auto-detect] ignoring start (${humanizeAppName(evt)}): its recording was stopped by hand`);
    return;
  }

  if (!meetingApp) {
    sendDebugLog(`[auto-detect] ignoring non-meeting app: ${evt.app_name || evt.app_id || 'device-level (no app_id)'}`);
    return;
  }

  await evaluateMicStart(evt);
}

// Decides whether a meeting app's mic start is reported (or recorded): called
// for the start itself and again for a browser whose event has now started.
async function evaluateMicStart(evt) {
  const classifiedWindows = windowsMeetings.isWindows && evt.windowsMeeting === true;
  if (currentRecordingProcess || systemAudioRecordingActive) {
    sendDebugLog(`[auto-detect] ignoring start (${evt.app_name || evt.app_id || 'unknown'}) — already recording`);
    windowsMeetings.defer(evt);
    return;
  }

  const debounceKey = evt.app_id || `pid:${evt.pid || 'unknown'}`;
  if (Date.now() - (lastNotifiedAt.get(debounceKey) || 0) < MIC_NOTIFICATION_DEBOUNCE_MS) return;

  // The calendar lookup is awaited, so the start takes a token per process
  // (app id + pid): a stop of that process, its process going away or the
  // monitor stopping voids it. The debounce is claimed only once a meeting is
  // reported, so a voided start or a browser mic outside an event blocks
  // nothing (#262).
  const startToken = pendingMicStarts.begin(evt);
  const browser = isBrowserApp(evt);
  const appName = humanizeAppName(evt);
  // An unattended start from a browser rests on the calendar alone, so it
  // needs a list fetched for this start, not one kept from a failed lookup.
  const freshLookup = browser && loadAutoRecordMeetingsEnabled(configJsonPath());
  const calEvent = await getCalendarEventForNow({ fresh: freshLookup });
  if (classifiedWindows && !windowsMeetingStillActive(evt)) return;
  // Its call was stopped by hand during the lookup.
  if (classifiedWindows && windowsMeetings.isHeld(evt)) return;
  pendingMicStarts.prune();
  // Windows occurrences are validated above by detector identity, rather than
  // a raw PID that can disappear during a media-process handoff or outage.
  const current = classifiedWindows || pendingMicStarts.isCurrent(startToken);
  pendingMicStarts.done(startToken);
  if (!current || micMonitorEndsWithMeeting) {
    sendDebugLog(`[auto-detect] mic start superseded during the calendar lookup: ${appName}`);
    return;
  }
  if (currentRecordingProcess || systemAudioRecordingActive) {
    sendDebugLog(`[auto-detect] ignoring start (${appName}): a recording began during the calendar lookup`);
    windowsMeetings.defer(evt);
    return;
  }
  // A browser opens the mic for dictation, voice search, Loom and any WebRTC
  // site too, so it counts as a meeting only while a calendar event is
  // actually running, without the early grace used to name recordings (#262).
  if (browser && !isCalendarEventInProgress(calEvent)) {
    // calEvent may be an event about to start (the early grace): joining a
    // minute or two early is the usual case, so come back when it starts.
    const untilStart = msUntilEventStart(calEvent);
    if (untilStart !== null) {
      scheduleBrowserRecheck(evt, untilStart);
      sendDebugLog(`[auto-detect] browser mic before its calendar event starts; checking again then: ${appName}`);
    } else {
      sendDebugLog(`[auto-detect] ignoring browser mic without a calendar event: ${appName}`);
    }
    return;
  }
  // Checked again: another process of the same app may have been reported
  // during the lookup.
  if (Date.now() - (lastNotifiedAt.get(debounceKey) || 0) < MIC_NOTIFICATION_DEBOUNCE_MS) {
    sendDebugLog(`[auto-detect] meeting already reported: ${appName}`);
    return;
  }
  lastNotifiedAt.set(debounceKey, Date.now());
  sendDebugLog(classifiedWindows ? `[auto-detect] meeting detected: ${appName}` : `[auto-detect] meeting detected: ${appName} (${evt.app_id || 'no-bundle-id'})`);
  if (calEvent) {
    sendDebugLog(`[auto-detect] matched a calendar event`);
  }
  // Auto-record (#463, opt-in): start at once instead of asking. Focus stays
  // where it is, so an unattended start doesn't pull the user out of the call
  // they are joining; the toast after capture starts says what happened.
  // Read again: the setting may have changed during the lookup, and a browser
  // whose lookup was not fresh is then only reported, never recorded unasked.
  if ((!classifiedWindows || evt.confidence === 'high') && loadAutoRecordMeetingsEnabled(configJsonPath()) && (!browser || freshLookup)) {
    // One unattended start at a time: a second detection before the first
    // recording has started would otherwise re-point auto-stop and the toast.
    const autoStartId = autoStarts.begin({ appName, calendarTitle: calEvent?.title });
    if (autoStartId === null) {
      sendDebugLog('[auto-detect] auto-record start already pending; ignoring this detection');
      // Not reported after all: looked at again later (Windows), so the
      // debounce must not hold it back then.
      if (classifiedWindows) {
        lastNotifiedAt.delete(debounceKey);
        windowsMeetings.defer(evt);
      }
      return;
    }
    sendDebugLog('[auto-detect] auto-record on; starting without asking');
    if (!requestAutoRecord(appName, evt, calEvent, { focus: false })) autoStarts.startRefused(autoStartId);
    return;
  }
  showMeetingDetectedNotification(appName, evt, calEvent);
}

// E2E: a spec plays a meeting detection by handing in the JSON object
// mic-monitor would print (auto-record.t2). Gated like the path seams: it can
// start a recording, so a packaged build never has it.
if (ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_MIC_EVENTS === '1') {
  globalThis.__stenoE2EMicEvent = (evt) => handleMicEvent(JSON.stringify(evt));
  // Whether Windows takes new detections, so a spec can wait for the config
  // watcher instead of a fixed time.
  globalThis.__stenoE2EWindowsDetectionEnabled = () => windowsMeetings.enabled;
}

function handleMicStop(evt) {
  if (!autoStartedSession) return;
  if (windowsMeetings.ignoreEnd(evt)) return;
  // Linux reports no pid (linux-mic-monitor.js).
  const matches = (evt.pid && evt.pid === autoStartedSession.pid) || evt.app_id === autoStartedSession.app_id;
  // Its recording has not begun yet (it waits for the previous one to close):
  // only its own app can end it.
  if (!autoStartedSession.recording && !matches) return;
  // It is over before its recording begins: the start handler ends that one then.
  if (waitingMeeting()) {
    autoStartedSession.endedBy = evt;
    return;
  }
  // A stop by hand (Stop button, tray, hotkey, Shortcuts) goes through
  // stop-recording-ui, which already cleared the session (#652). This guard
  // covers a recording that ended any other way (say, its recorder exited):
  // without it the mic-stop event would schedule a phantom pause +
  // auto-stop for a recording that's already gone. Drop the session here so
  // the next start is clean.
  if (!currentRecordingProcess && !systemAudioRecordingActive) {
    clearAutoStartedSession();
    return;
  }
  if (!matches) return;

  if (windowsMeetings.replace(evt)) return;

  if (autoStartedSession.pauseTimer) clearTimeout(autoStartedSession.pauseTimer);
  // A new pause starts its own grace: an auto-stop pending or deferred for an
  // earlier one no longer applies.
  if (autoStartedSession.autoStopTimer) clearTimeout(autoStartedSession.autoStopTimer);
  autoStartedSession.autoStopTimer = null;
  autoStartedSession.autoStopDeferred = false;
  // The recording this pause belongs to; an auto-stop stops only that one.
  autoStartedSession.recordingAtPause = recordingStartCount;
  autoStartedSession.pauseTimer = setTimeout(() => {
    autoStartedSession.pauseTimer = null;
    // The recording was stopped by hand and another one started since.
    if (autoStartedSession.recordingAtPause !== recordingStartCount) {
      clearAutoStartedSession();
      return;
    }
    autoStartedSession.paused = true;
    // Paused here and not by the renderer's request, which could arrive after
    // the user resumed.
    markRecordingPaused();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('auto-paused');
    }
    sendDebugLog(`[auto-detect] meeting ended (paused): ${autoStartedSession.appName}`);
    // Meeting ended: auto-stop silently after a short grace, then let the shared
    // post-stop pipeline run. The summarise decision happens AFTER transcription
    // via the same transcript-ready → "Summarise?" → note-ready notifications as
    // a manual stop — no separate meeting-end prompt (it was redundant and made
    // summarise a two-step flow). If the mic comes back within the grace,
    // handleMicEvent above cancels this timer and auto-resumes. Otherwise the
    // meeting has genuinely ended (a released mic ≠ mute — Zoom/Meet/Teams keep
    // the stream open while muted, see MEETING_END_DEBOUNCE_MS), so we auto-stop
    // — a meeting is never left stranded paused.
    if (autoStartedSession.autoStopTimer) clearTimeout(autoStartedSession.autoStopTimer);
    autoStartedSession.autoStopTimer = setTimeout(() => {
      autoStartedSession.autoStopTimer = null;
      // A browser start is being checked against the calendar right now:
      // that lookup decides between resuming and this auto-stop.
      if (autoStartedSession.resumeLookups > 0) {
        autoStartedSession.autoStopDeferred = true;
        sendDebugLog(`[auto-detect] auto-stop waits for a resume check: ${autoStartedSession.appName}`);
        return;
      }
      // The recording was stopped by hand and another one started since.
      if (autoStartedSession.recordingAtPause !== recordingStartCount) {
        clearAutoStartedSession();
        return;
      }
      sendDebugLog(`[auto-detect] auto-stopping ended meeting: ${autoStartedSession.appName}`);
      autoStopEndedMeeting();
    }, MEETING_END_AUTOSTOP_GRACE_MS);
  }, evt.windowsMeeting ? 0 : MEETING_END_DEBOUNCE_MS);
}

function showMeetingDetectedNotification(appName, originatingEvt, calEvent) {
  // Notification rendering quirk: setting `closeButtonText` alongside a single
  // `actions` entry causes macOS to collapse everything into an "Options"
  // dropdown instead of showing the action inline. Leaving closeButtonText
  // unset gives us Granola's layout — single inline button to the right.
  const notif = new Notification({
    title: 'Meeting detected',
    body: originatingEvt?.confidence === 'medium' ? appName : calEvent?.title || appName,
    actions: [{ type: 'button', text: 'Take Notes' }],
    // Only the latest detection is worth a tap; an older one waiting in the
    // toast queue would offer to record a meeting that is already over.
    tag: 'meeting-detected',
  });
  // Both the "Take Notes" button and the notification body start recording — one
  // action, so a single tap anywhere works. Not on one that was withdrawn: a
  // toast's window takes a moment to close.
  const trigger = () => {
    if (originatingEvt?.windowsMeeting && !windowsMeetingStillActive(originatingEvt)) return;
    if (notif === offeredDetection) requestAutoRecord(appName, originatingEvt, calEvent);
  };
  notif.on('action', () => trigger()); // shown when banner style = Alerts
  notif.on('click', () => trigger());              // body tap (always available)
  trackNotificationLifecycle(notif, 'meeting_detected');
  offeredDetection?.close(); // also when one is a toast and the other is not
  offeredDetection = notif;
  notif.show();
}

// Starts a recording for a detected meeting and pairs it with the meeting's app
// for auto-stop. `focus` is false for auto-record's unattended start, which must
// not bring Steno to the front; a Take Notes tap is an explicit request and
// does. Returns whether a recording was requested.
function requestAutoRecord(appName, originatingEvt, calEvent, { focus = true } = {}) {
  // Prefer the calendar event title when we matched one — it's user-authored
  // and recognisable weeks later. Otherwise fall back to the neutral
  // 'Note' placeholder that simple_recorder.py recognises in
  // _AUTO_NAMED_PATTERN and lets the post-summary LLM-title step rewrite.
  // The previous "<App> — YYYY-MM-DD HH:MM" format leaked the internal
  // app-detection string (e.g. "an app — 2026-06-01 17:00") to the user
  // whenever title regeneration produced nothing.
  const sessionName = calEvent?.title || 'Note';
  // A tap on a detection toast that is still on screen after a recording has
  // started must not re-point auto-stop at another app's meeting.
  // currentRecordingSessionName also covers a brief capture flap, during which
  // systemAudioRecordingActive reads false while the recording is still live.
  // A start still on its way counts as well: replacing its meeting would let
  // the wrong one end the recording.
  if (currentRecordingProcess || systemAudioRecordingActive || currentRecordingSessionName || waitingMeeting()) {
    sendDebugLog('[auto-detect] record request ignored: a recording is already running or starting');
    if (focus) exposeMainWindow();
    return false;
  }
  // Detection runs until will-quit. Once the person has agreed to quit, a
  // start (unattended, or a tap on a toast left on screen) would begin a
  // recording the quit then cuts off.
  if (isQuitting || backendJobs.quitting) {
    sendDebugLog('[auto-detect] auto-record not started: the app is quitting');
    return false;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  sendDebugLog(
    `[auto-detect] ${focus ? 'user requested record' : 'auto-record starting'} ` +
    `(calendar-titled: ${calEvent?.title ? 'yes' : 'no'})`
  );

  // Track the originating app so we can pair its mic-stop with this recording
  // and auto-stop when the meeting ends.
  const binding = windowsMeetings.binding(originatingEvt);
  const meetingToken = binding.meetingToken;
  autoStartedSession = {
    ...binding,
    // Comes back with the start, so that a late one cannot take over a newer
    // meeting.
    id: ++detectedMeetingCount,
    pid: originatingEvt?.pid ?? null,
    app_id: originatingEvt?.app_id ?? null,
    appName,
    // End of the calendar event it was detected in, when there was one.
    calendarEndMs: calEvent && typeof calEvent.end === 'string' ? new Date(calEvent.end).getTime() : NaN,
    requestedAt: Date.now(),
    // Set once main has accepted the recording started for this meeting.
    recording: false,
    paused: false,
    pauseTimer: null,
    autoStopTimer: null,
  };

  // Tapping "Take Notes" is an explicit "I'm going to take notes" — so bring
  // Steno to the front and open the live note so the user can start typing.
  // (The notification itself is passive and never steals focus; only this
  // explicit tap does.) The renderer's auto-record handler then starts the
  // recording and opens the live-note editor.
  if (focus) exposeMainWindow();
  // `unattended` makes the renderer start it as trigger 'auto_record', which
  // is what binds it to its pending start (see createAutoStarts).
  mainWindow.webContents.send('auto-record-requested', {
    sessionName, appName, unattended: !focus, meetingId: autoStartedSession.id, ...(meetingToken ? { meetingToken } : {}),
  });
  return true;
}

// Auto-record's toast, once capture has confirmed the unattended start: passive
// (it never takes focus), the body opens Steno on the live note, Stop ends the
// recording the same way the tray's Stop Recording does, but only while that
// start's recording is still the one running.
function showAutoRecordStartedNotification({ id, ...details }) {
  const notif = new Notification(buildAutoRecordStartedOptions(details));
  notif.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    exposeMainWindow();
    // The unattended start left the user's view alone; the tap is the request
    // to see the live note. Only while that recording is still running.
    if (autoStarts.isCurrent(id)) mainWindow.webContents.send('open-live-note');
  });
  notif.on('action', () => {
    if (!autoStarts.isCurrent(id)) {
      sendDebugLog('[auto-detect] Stop from an auto-record toast ignored: its recording is no longer running');
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tray-stop-recording');
  });
  trackNotificationLifecycle(notif, 'auto_record_started');
  notif.show();
}

// Auto-stop an ended auto-detected meeting once the mic has stayed released
// through the grace window (see handleMicStop). STOPS the paused recording,
// which drives the shared post-stop pipeline; the *summarise* decision then
// happens after transcription (transcript-ready / note-ready notifications),
// not here — identical to a manual stop. Sent on the `auto-summarise-requested`
// channel (whose renderer handler just stops the recording); the channel name
// predates the auto-stop rework and is kept to avoid 4-file churn.
function autoStopEndedMeeting() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('auto-summarise-requested', {});
  }
  clearAutoStartedSession();
}

// The detected meeting whose recording was requested but not accepted yet. The
// renderer asks at once, and main answers after at most 8 s (a previous
// recording closing), so an older request was lost on the way.
const MEETING_START_WAIT_MS = 10_000;
function waitingMeeting() {
  return autoStartedSession && !autoStartedSession.recording
    && Date.now() - autoStartedSession.requestedAt < MEETING_START_WAIT_MS ? autoStartedSession : null;
}

// The detected meeting that is being recorded or about to be.
function ownMeeting() {
  return autoStartedSession?.recording ? autoStartedSession : waitingMeeting();
}

function clearAutoStartedSession() {
  if (!autoStartedSession) return;
  if (autoStartedSession.pauseTimer) clearTimeout(autoStartedSession.pauseTimer);
  if (autoStartedSession.autoStopTimer) clearTimeout(autoStartedSession.autoStopTimer);
  autoStartedSession = null;
  // Not at once: this can run inside the tracker's own report of what ended.
  if (micMonitorEndsWithMeeting) {
    setImmediate(() => {
      if (micMonitorEndsWithMeeting && !autoStartedSession) stopMicMonitor();
    });
  }
}

// Opt-in dev tool: global shortcuts to fire each completion notification on
// demand, so their native macOS click/action behavior is verifiable in
// `npm start` without a real meeting or a DMG rebuild. Enabled only in a dev
// build with STENOAI_DEV_NOTIF_TRIGGERS=1 (never packaged, never E2E) so it
// doesn't grab shortcuts from other contributors by default. These fire the SAME
// functions the real flow uses (showMeetingDetected/TranscriptReady/NoteReady),
// so what you see here matches a real meeting.
//   Ctrl+Alt+1 → "Meeting detected" (Take Notes)
//   Ctrl+Alt+2 → "Transcript ready" (Summarise) for the most recent note
//   Ctrl+Alt+3 → "Note ready" for the most recent note
const DEV_NOTIF_TRIGGERS_ENV = 'STENOAI_DEV_NOTIF_TRIGGERS';
function setupDevNotificationTriggers() {
  if (IS_E2E || app.isPackaged || !process.env[DEV_NOTIF_TRIGGERS_ENV]) return;
  const latestNote = async () => {
    try {
      const meetings = JSON.parse(await runPythonScript('simple_recorder.py', ['list-meetings'], true));
      const withNotes = meetings.filter((m) => m.session_info?.summary_file);
      const m = withNotes[0];
      return m
        ? { summaryFile: m.session_info.summary_file, title: m.session_info.name || 'Untitled note' }
        : null;
    } catch (e) {
      sendDebugLog(`[dev-notify] list-meetings failed: ${e.message}`);
      return null;
    }
  };
  const register = (accel, label, fn) => {
    try {
      if (!globalShortcut.register(accel, fn)) {
        console.warn(`[dev-notify] failed to register ${accel} (${label})`);
      }
    } catch (e) {
      console.warn(`[dev-notify] register threw for ${accel}: ${e.message}`);
    }
  };
  register('Control+Alt+1', 'meeting-detected', () => {
    showMeetingDetectedNotification('DevMeeting', { pid: 0, app_id: 'dev.meeting' }, null);
  });
  register('Control+Alt+2', 'transcript-ready', async () => {
    const note = await latestNote();
    if (!note) { sendDebugLog('[dev-notify] no note for transcript-ready'); return; }
    void showTranscriptReadyNotification({ title: note.title, summaryFile: note.summaryFile, name: note.title });
  });
  register('Control+Alt+3', 'note-ready', async () => {
    const note = await latestNote();
    if (!note) { sendDebugLog('[dev-notify] no note for note-ready'); return; }
    void showNoteReadyNotification({ title: note.title, summaryFile: note.summaryFile });
  });
  sendDebugLog('[dev-notify] triggers registered (Ctrl+Alt+1/2/3)');
}

function setupAutoMeetingDetector() {
  windowsMeetings.watchConfig(fs, configJsonPath(), loadAutoDetectMeetingsEnabled, enabled => {
    if (enabled) {
      micMonitorEndsWithMeeting = false;
      setupAutoMeetingDetector();
    } else disableNewMeetingDetection();
  });
  if (IS_E2E) return;
  // Dev mode still requires the env var so a developer running `npm start`
  // doesn't get notification spam — they have to opt in. Packaged builds
  // honour the persisted user setting.
  if (!app.isPackaged && !process.env[AUTO_DETECT_ENV]) {
    sendDebugLog(`[auto-detect] dev mode without ${AUTO_DETECT_ENV}=1; not starting`);
    return;
  }
  if (!loadAutoDetectMeetingsEnabled()) {
    sendDebugLog('[auto-detect] disabled in settings; not starting');
    return;
  }
  if (!isAutoDetectSupported()) {
    sendDebugLog(`[auto-detect] unsupported here (${process.platform === 'linux' ? 'needs PipeWire pw-dump' : 'requires macOS 14 (Sonoma) or later'}); not starting`);
    return;
  }
  if (process.platform !== 'linux' || rendererShortcutReady) startMicMonitor();
  else micMonitorAwaitsRenderer = true;
}

// The mic monitor and the pre-meeting timers stop in will-quit, not in
// before-quit: before-quit also runs for a quit the person then cancels in the
// quit dialog, and nothing would start them again (stopMicMonitor also forgets
// the auto-started session that auto-stop follows).
function stopMeetingDetection() {
  stopMicMonitor();
  windowsMeetings.close();
  if (premeetingRescheduleTimer) {
    clearInterval(premeetingRescheduleTimer);
    premeetingRescheduleTimer = null;
  }
  clearPreMeetingTimers();
}

// sendDebugLog now comes from ./debug-log via createDebugLog(...) wired near the
// top of this file (the main-window sink is injected as an accessor).

// Feed a child process's stderr into the persistent processing log, one record
// per complete line. Node 'data' events deliver arbitrary chunks (not lines),
// so we keep a residual buffer and flush the remainder on close. Additive: this
// does NOT replace the existing per-pipeline sendDebugLog calls (renderer panel)
// — it persists the same low-PII backend logger output to disk alongside them.
const STDERR_BUF_CAP = 64 * 1024; // flush a newline-less stream so buf can't grow unbounded
function attachProcessingStderr(proc, label) {
  if (!proc || !proc.stderr) return;
  let buf = '';
  proc.stderr.on('data', (data) => {
    buf += data.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) processingLog.logLine(label, line);
    }
    // Flood guard: a backend that emits stderr without newlines (e.g. \r-based
    // progress) would grow buf unboundedly. Flush the residual as one record
    // (processing-log truncates it to its own per-line cap) and reset.
    if (buf.length > STDERR_BUF_CAP) {
      if (buf.trim()) processingLog.logLine(label, buf);
      buf = '';
    }
  });
  proc.on('close', () => {
    if (buf.trim()) processingLog.logLine(label, buf);
    buf = '';
  });
}

// Persist only an allowlist of pipeline stdout protocol events. Excludes
// CHUNK/CHAT_CHUNK/TITLE/LIVE_SEG and any free-text/query answer (privacy).
// HEARTBEAT is throttled to once per 10s, keyed per source so concurrent
// pipelines (e.g. a queued process-streaming run during a live record) don't
// mask each other's heartbeats. Records are logged under the source label.
const lastHeartbeatLoggedAt = new Map();
const lastProgressLoggedAt = new Map();
function logPipelineStdoutLine(line, source) {
  const l = line.trim();
  if (!l) return;
  if (l.startsWith('HEARTBEAT')) {
    const now = Date.now();
    if (now - (lastHeartbeatLoggedAt.get(source) || 0) < 10_000) return;
    lastHeartbeatLoggedAt.set(source, now);
    processingLog.logLine(source, l);
    return;
  }
  if (l.startsWith('PROGRESS:')) {
    // Stage-transition markers (diarize start/done, summarize
    // step/reducing) are rare and always worth a line. Per-chunk
    // sub-progress (transcribe chunks, diarize embedding chunks) can tick
    // roughly once a second for many minutes on a long recording --
    // throttle those the same way HEARTBEAT already is, or they'd flood
    // the on-disk log.
    const isHighFrequency = l.startsWith('PROGRESS:transcribe:') || l.includes(':embedding:');
    if (isHighFrequency) {
      const now = Date.now();
      if (now - (lastProgressLoggedAt.get(source) || 0) < 10_000) return;
      lastProgressLoggedAt.set(source, now);
    }
    processingLog.logLine(source, l);
    return;
  }
  if (
    l.startsWith('TRANSCRIPTION_COMPLETE') ||
    l.startsWith('TRANSCRIPTION_FAILED') ||
    l.startsWith('SAVED:') ||
    l === 'STREAM_COMPLETE'
  ) {
    processingLog.logLine(source, l);
  }
}

// Forward a backend stdout line to the shareable debug buffer ONLY if it is a
// structural diagnostic marker (see isDiagnosticStdoutLine). Content — query
// answers, summary CHUNK:/TITLE:, settings-command JSON replies — is dropped so
// it never enters the buffer. This is the sendDebugLog counterpart to the
// on-disk logPipelineStdoutLine allowlist above; `source` is accepted for
// call-site symmetry with that function (heartbeat throttling stays at the
// per-handler call site, not here).
function forwardDiagnosticStdout(line, source) { // eslint-disable-line no-unused-vars
  if (isDiagnosticStdoutLine(line)) sendDebugLog(line.trim());
}

ipcMain.handle('setup-ollama-and-model', async () => {
  try {
    // Check AI provider -- skip local Ollama setup for remote/cloud
    try {
      const providerResult = await runPythonScript('simple_recorder.py', ['get-ai-provider'], true);
      const providerConfig = JSON.parse(providerResult.trim());
      if (providerConfig.ai_provider === 'remote' || providerConfig.ai_provider === 'cloud') {
        sendDebugLog(`AI provider is "${providerConfig.ai_provider}" -- skipping local Ollama setup`);
        return { success: true, skipped: true };
      }
    } catch (e) {
      sendDebugLog(`Could not read AI provider, proceeding with local setup: ${e.message}`);
    }

    // Check macOS version — bundled Ollama requires macOS 14 (Sonoma) or later.
    // os.release() reports the kernel version, which is Darwin on mac but the
    // Windows NT build on Windows; gate the version check to darwin so a non-mac
    // OS doesn't get rejected by the < 23 comparison.
    if (process.platform === 'darwin') {
      const macosRelease = os.release(); // e.g. "23.1.0" for macOS 14.1
      const darwinMajor = parseInt(macosRelease.split('.')[0], 10);
      // Darwin 23 = macOS 14 (Sonoma), Darwin 22 = macOS 13 (Ventura), etc.
      if (darwinMajor < 23) {
        const macosVersion = darwinMajor >= 22 ? '13 (Ventura)' : darwinMajor >= 21 ? '12 (Monterey)' : `(Darwin ${darwinMajor})`;
        sendDebugLog(`macOS ${macosVersion} detected — Ollama requires macOS 14 (Sonoma) or later`);
        return { success: false, error: 'Steno requires macOS 14 (Sonoma) or later for local AI summarization. Please update your macOS or use a remote Ollama server in Settings.' };
      }
    }

    sendDebugLog('Locating bundled Ollama...');
    const finalOllamaPath = await findOllamaExecutable();
    if (!finalOllamaPath) {
      sendDebugLog('Error: Bundled Ollama not found');
      return { success: false, error: 'Bundled Ollama not found. Please reinstall Steno.' };
    }
    sendDebugLog(`Found bundled Ollama at: ${finalOllamaPath}`);

    // Reuse already-running Ollama if its API is reachable on 11434.
    // Avoids "address already in use" when the user (or a previous launch)
    // already has Ollama up.
    const httpProbe = require('http');
    const ollamaAlreadyRunning = await new Promise((resolve) => {
      const req = httpProbe.get('http://127.0.0.1:11434/api/tags', { timeout: 1500 }, (res) => {
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
    if (ollamaAlreadyRunning) {
      sendDebugLog('Ollama already running on 127.0.0.1:11434 — reusing existing instance');
    }

    let ollamaExited = false;
    let ollamaExitCode = null;
    let ollamaDyldError = false;
    if (!ollamaAlreadyRunning) {
      sendDebugLog('Starting Ollama service...');
      sendDebugLog(`$ ${finalOllamaPath} serve`);
      ollamaProcess = spawn(finalOllamaPath, ['serve'], { detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: getOllamaEnv() });
      ollamaPid = ollamaProcess.pid;
      protectFromOllamaMemory(ollamaPid, {
        platform: process.platform,
        fs: require('fs'),
        execFile: require('child_process').execFile,
        log: sendDebugLog,
      });
      // Write PID file so quit handler can find the process
      writeOllamaPid({
        fs: require('fs'),
        path,
        userDataDir: getUserDataDir(),
        pid: ollamaPid,
        binaryPath: finalOllamaPath,
        platform: process.platform,
        execFileSync: require('child_process').execFileSync,
      });
      ollamaProcess.stderr.on('data', (data) => {
        const msg = data.toString().trim();
        if (msg) sendDebugLog(`Ollama: ${msg}`);
        if (msg.includes('Symbol not found') || msg.includes('dyld')) ollamaDyldError = true;
      });
      ollamaProcess.on('exit', (code) => {
        ollamaExited = true;
        ollamaExitCode = code;
        ollamaPid = null;
        if (code !== 0 && code !== null) {
          sendDebugLog(`Ollama process exited with code ${code}`);
        }
      });
      ollamaProcess.unref();
    }

    // Wait for Ollama to be ready (poll with early exit detection).
    // When we reused an existing instance, skip the wait — it's already up.
    sendDebugLog('Waiting for Ollama service to be ready...');
    const maxAttempts = ollamaAlreadyRunning ? 1 : 30;
    let ready = ollamaAlreadyRunning;
    for (let i = 0; i < maxAttempts && !ready; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (ollamaExited) {
        sendDebugLog(`Ollama process died during startup (exit code: ${ollamaExitCode})`);
        break;
      }
      try {
        const http = require('http');
        ready = await new Promise((resolve) => {
          const req = http.get('http://127.0.0.1:11434/api/tags', { timeout: 2000 }, (res) => {
            resolve(res.statusCode === 200);
          });
          req.on('error', () => resolve(false));
          req.on('timeout', () => { req.destroy(); resolve(false); });
        });
        if (ready) {
          sendDebugLog(`Ollama ready after ${i + 1} seconds`);
          break;
        }
      } catch {
        // Continue polling
      }
    }

    if (!ready) {
      if (ollamaExited) {
        if (ollamaDyldError) {
          return { success: false, error: 'Ollama crashed due to incompatible macOS version. Steno requires macOS 14 (Sonoma) or later for local AI. Please update macOS or use a remote Ollama server in Settings.' };
        }
        return { success: false, error: `Ollama failed to start (exit code: ${ollamaExitCode}). Check debug logs for details.` };
      }
      sendDebugLog('Warning: Ollama may not be fully ready, attempting pull anyway...');
    }

    // #123: don't re-download the default if the connected Ollama already has a
    // supported model. The backend matches installed models against the supported
    // registry (single source of truth in config.py); on a hit we set it active
    // and skip the pull entirely, so the default Local path needs no network for
    // anyone with a usable Ollama already set up. Best-effort: any failure here
    // falls through to the normal download below.
    let pullTarget = DEFAULT_AI_MODEL;
    try {
      const resolvedRaw = await runPythonScript('simple_recorder.py', ['resolve-setup-model'], true);
      const resolved = JSON.parse(resolvedRaw.trim());
      if (resolved && resolved.pull_target) {
        pullTarget = resolved.pull_target;
      }
      if (resolved && resolved.installed) {
        sendDebugLog(`Found already-installed model "${resolved.installed}" — skipping download`);
        // Persist it as the active model, and only report success once that
        // write actually succeeded. set-model now exits non-zero on a
        // config-write failure (runPythonScript rejects) AND prints
        // success:false, so we check both: swallowing the failure here would
        // have setup claim success with no active model saved.
        try {
          const setRaw = await runPythonScript('simple_recorder.py', ['set-model', resolved.installed], true);
          // set-model prints a human line before the JSON, so grab the last
          // JSON-looking line rather than parsing the whole stdout.
          const jsonLine = setRaw.trim().split('\n').reverse().find((l) => l.trim().startsWith('{'));
          const setRes = jsonLine ? JSON.parse(jsonLine) : null;
          if (!setRes || setRes.success !== true) {
            return { success: false, error: (setRes && setRes.error) || 'Failed to save the selected model.' };
          }
        } catch (e) {
          return { success: false, error: `Failed to save the selected model: ${e.message}` };
        }
        trackEvent('setup_completed', { step: 'ollama_existing_model' });
        return { success: true, message: `Using already-installed model ${resolved.installed}` };
      }
    } catch (e) {
      sendDebugLog(`Could not check for installed models, proceeding to download: ${e.message}`);
    }

    sendDebugLog('Downloading AI model (this may take several minutes)...');
    sendDebugLog(`POST http://127.0.0.1:11434/api/pull {name: "${pullTarget}"}`);

    const http = require('http');
    return new Promise((resolve) => {
      const postData = JSON.stringify({ name: pullTarget });
      // Resolve exactly once. A streamed error must be terminal, so guard the
      // 'end' handler from resolving success after we've already reported a
      // failure line.
      let settled = false;
      const settle = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      // Emit progress to the renderer's setup wizard. Dedicated channel (not
      // the Settings 'model-pull-progress') because that one's listeners expect
      // a { model, progress: string } shape and would throw on this payload.
      const sendOllamaProgress = (payload) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('setup-ollama-progress', payload);
        }
      };
      const req = http.request({
        hostname: '127.0.0.1',
        port: 11434,
        path: '/api/pull',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeout: 600000
      }, (res) => {
        let lastStatus = '';
        // Ollama closes a finished pull with { status: 'success' }.
        let sawSuccess = false;
        // Ollama streams newline-delimited JSON. A single socket chunk can end
        // mid-record, so buffer across chunks and only parse complete lines -
        // splitting each chunk in isolation would corrupt a split record.
        let buffer = '';
        // Ollama reports byte progress PER LAYER/blob, so completed/total reset
        // for each new layer. Track every layer's { completed, total } keyed by
        // digest, then report progress from the SINGLE largest layer (the model
        // blob dominates the pull at ~2GB of ~2.05GB total). That approximates
        // overall progress and stays near-monotonic, without the aggregate's
        // premature-100%-then-drop when a small layer finishes before the blob
        // even appears.
        const layers = new Map();
        // Last emitted pct, so status-only lines (e.g. "verifying sha256",
        // "success") keep the bar where it was instead of dropping it back to 0.
        let lastPct = 0;
        // Dedupe the IPC emit the same way the debug log dedupes via lastStatus:
        // Ollama emits many records/sec and the renderer flickers if every one
        // is forwarded. Skip the emit when both status and pct are unchanged.
        let lastEmittedStatus = null;
        let lastEmittedPct = -1;

        // Fold one parsed NDJSON record into the largest-layer tracker and emit
        // progress. Returns true when the record is a terminal error so callers
        // stop.
        const handleRecord = (json) => {
          if (json.error) {
            sendDebugLog(`Pull error: ${json.error}`);
            trackEvent('setup_failed', { step: 'ollama_and_model' });
            req.destroy();
            settle({ success: false, error: 'Failed to download AI model', details: json.error });
            return true;
          }
          const status = json.status || '';
          if (status === 'success') sawSuccess = true;
          if (json.total) {
            // Key by digest so each blob is tracked independently; fall back to
            // the status label when a record carries no digest.
            const key = json.digest || status || 'unkeyed';
            layers.set(key, { completed: json.completed || 0, total: json.total });
          }
          // Drive the bar from the single layer with the largest total seen so
          // far - the model blob. Computed from the map so status-only records
          // (no total) still report that layer's bytes instead of dropping to 0.
          let largest = null;
          for (const layer of layers.values()) {
            if (!largest || layer.total > largest.total) {
              largest = layer;
            }
          }
          const largestCompleted = largest ? largest.completed : 0;
          const largestTotal = largest ? largest.total : 0;
          if (json.total) {
            // Guard divide-by-zero: leave the bar at its last position.
            if (largestTotal > 0) {
              lastPct = Math.round((100 * largestCompleted) / largestTotal);
            }
            const msg = `${status} ${lastPct}%`;
            if (msg !== lastStatus) {
              sendDebugLog(msg);
              lastStatus = msg;
            }
          } else if (status !== lastStatus) {
            // No byte counts on this line - retain the last bar position so
            // phase changes update the label without a misleading reset.
            sendDebugLog(status);
            lastStatus = status;
          }
          // Emit only when status or pct actually changed, to avoid flicker.
          if (status !== lastEmittedStatus || lastPct !== lastEmittedPct) {
            lastEmittedStatus = status;
            lastEmittedPct = lastPct;
            sendOllamaProgress({ status, pct: lastPct, completed: largestCompleted, total: largestTotal });
          }
          return false;
        };

        res.on('data', (chunk) => {
          buffer += chunk.toString();
          let nl;
          while ((nl = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            let json;
            try {
              json = JSON.parse(line);
            } catch {
              // Non-JSON line, log as-is
              sendDebugLog(line);
              continue;
            }
            if (handleRecord(json)) return;
          }
        });

        res.on('end', async () => {
          // The in-stream { error } path calls settle() synchronously (via
          // handleRecord) before 'end' fires, so `settled` already covers it —
          // no separate streamError check is needed here.
          if (settled) return;
          // A final NDJSON record without a trailing newline stays in the buffer.
          // If that trailing line is an { error } record, an HTTP-200 end would
          // otherwise resolve success even though the pull failed - so parse it
          // and treat a trailing error exactly like the in-stream error path.
          const trailing = buffer.trim();
          if (trailing) {
            let json = null;
            try { json = JSON.parse(trailing); } catch (_) { /* not JSON */ }
            if (json && json.error) {
              sendDebugLog(`Pull error: ${json.error}`);
              trackEvent('setup_failed', { step: 'ollama_and_model' });
              settle({ success: false, error: 'Failed to download AI model', details: json.error });
              return;
            }
            if (json && json.status === 'success') sawSuccess = true;
          }
          if (res.statusCode === 200 && sawSuccess) {
            sendDebugLog('AI model download completed successfully');
            try {
              await runPythonScript('simple_recorder.py', ['set-model', DEFAULT_AI_MODEL], true);
            } catch {
              // Non-fatal -- config reset is best-effort
            }
            trackEvent('setup_completed', { step: 'ollama_and_model' });
            settle({ success: true, message: 'Ollama and AI model ready' });
          } else {
            const details = res.statusCode === 200 ? 'The download ended before it was complete' : `HTTP ${res.statusCode}`;
            sendDebugLog(`AI model download failed: ${details}`);
            trackEvent('setup_failed', { step: 'ollama_and_model' });
            settle({ success: false, error: 'Failed to download AI model', details });
          }
        });

        // If Ollama dies mid-download, the response gets no 'end' and the
        // request no 'error', only 'close'. `complete` tells that apart from the
        // 'close' after a whole answer, whose 'end' handler may still be busy.
        res.on('close', () => {
          if (res.complete || settled) return;
          const details = 'The connection closed before the download finished';
          sendDebugLog(`Pull error: ${details}`);
          trackEvent('setup_failed', { step: 'ollama_and_model' });
          settle({ success: false, error: 'Failed to download AI model', details });
        });
      });

      req.on('error', (error) => {
        sendDebugLog(`Pull request error: ${error.message}`);
        settle({ success: false, error: 'Failed to download AI model', details: error.message });
      });

      req.on('timeout', () => {
        req.destroy();
        sendDebugLog('Model pull timed out after 10 minutes');
        settle({ success: false, error: 'Model download timed out' });
      });

      req.write(postData);
      req.end();
    });
  } catch (error) {
    return { success: false, error: error.message };
  }
});

function describeParakeetDownloadError(raw) {
  // How to give Steno a managed network's CA, per platform. The steps don't fit
  // in an error string, and on macOS a shell export never reaches a Finder launch.
  const docsUrl = 'https://docs.stenoai.co/models/transcription-models#downloading-models-on-a-managed-network';
  const text = String(raw || '');
  if (/CERTIFICATE_VERIFY_FAILED|unable to get local issuer certificate|TLS certificate verification failed/i.test(text)) {
    const reason = text.includes('(certificate is not yet valid)') ? ' The certificate is not yet valid. Check this computer’s date and time.'
      : text.includes('(certificate expired)') ? ' The certificate has expired.'
      : text.includes('(certificate hostname mismatch)') ? ' The certificate does not match the server name.'
        : text.includes('(certificate issuer is not trusted)') ? ' The certificate issuer is not trusted.' : '';
    return 'Parakeet model download failed because this computer could not verify Hugging Face’s certificate.'
      + reason
      + ' If a corporate VPN, proxy, or antivirus inspects HTTPS, Steno needs that network’s root certificate:'
      + ` see ${docsUrl}`;
  }
  return text || 'Download failed';
}

ipcMain.handle('setup-parakeet', async () => {
  try {
    // Download Parakeet TDT v3 via the bundled backend. Used by
    // the Setup wizard. Structured progress distinguishes cache download
    // from model initialisation.
    const backendPath = getBackendPath();
    sendDebugLog('Downloading Parakeet TDT v3...');
    sendDebugLog(`$ ${backendPath} download-parakeet-model`);

    return new Promise((resolve) => {
      const proc = spawn(backendPath, ['download-parakeet-model'], { stdio: 'pipe' });
      let lastStdoutLine = '';
      const stdoutReader = makeLineReader();

      proc.stdout.on('data', (data) => {
        const text = data.toString();
        for (const line of stdoutReader.feed(text)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          sendDebugLog(trimmed);
          if (trimmed.startsWith('PARAKEET_PULL_PROGRESS:')) {
            let progress;
            try { progress = JSON.parse(trimmed.slice('PARAKEET_PULL_PROGRESS:'.length)); } catch (_) { continue; }
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('parakeet-pull-progress', progress);
            }
          } else {
            lastStdoutLine = trimmed;
          }
        }
      });

      proc.stderr.on('data', (data) => {
        const text = data.toString().trim();
        if (text) sendDebugLog('STDERR: ' + text);
      });

      proc.on('close', (code) => {
        let parsed = null;
        try { parsed = JSON.parse(lastStdoutLine); } catch (_) { /* not JSON */ }
        const ok = code === 0 && parsed?.success === true;
        if (ok) {
          sendDebugLog('Parakeet model ready');
          resolve({ success: true, message: 'Parakeet model ready' });
        } else {
          const err = describeParakeetDownloadError(
            (parsed && parsed.error) || `Parakeet download exited with code ${code}`,
          );
          sendDebugLog(err);
          resolve({ success: false, error: err });
        }
      });

      proc.on('error', (error) => {
        const err = describeParakeetDownloadError(error.message);
        sendDebugLog(`Process error: ${err}`);
        resolve({ success: false, error: err });
      });
    });
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('setup-test', async () => {
  try {
    sendDebugLog('Running system test...');
    sendDebugLog('$ python simple_recorder.py test');

    // Test the complete system
    const result = await runPythonScript('simple_recorder.py', ['test']);

    // Log the full result to debug console
    result.split('\n').forEach(line => {
      if (line.trim()) sendDebugLog(line.trim());
    });

    if (result.includes('System check passed') || result.includes('SUCCESS')) {
      sendDebugLog('System test completed successfully');
      trackEvent('setup_completed', { step: 'system_test' });
      return { success: true, message: 'System test passed' };
    } else {
      // Extract specific error details from the output
      const errorLines = result.split('\n').filter(line => line.includes('ERROR:'));
      const specificError = errorLines.length > 0 ? errorLines[errorLines.length - 1].replace('ERROR: ', '') : 'Unknown error';
      sendDebugLog(`System test failed: ${specificError}`);
      trackEvent('setup_failed', { step: 'system_test' });
      return { success: false, error: `System test failed: ${specificError}`, details: result };
    }
  } catch (error) {
    sendDebugLog(`System test error: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Settings window IPC handlers
ipcMain.handle('trigger-setup-wizard', async () => {
  try {
    console.log('🔧 Starting setup wizard from settings...');

    // Trigger the main window's setup flow
    if (mainWindow) {
      mainWindow.webContents.send('trigger-setup-flow');
    }

    return { success: true, message: 'Setup wizard triggered in main window' };
  } catch (error) {
    console.error('Setup wizard failed:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-app-version', async () => {
  try {
    const packagePath = path.join(__dirname, 'package.json');
    const packageContent = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    return {
      success: true,
      version: packageContent.version,
      name: packageContent.productName || packageContent.name
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Folders + storage-layout IPC handlers (RFC #327 Folders pilot) — extracted to
// ./folders-ipc and registered here in place, so registration timing + behavior
// are identical to the inline handlers this replaces. The storage-path cache
// stays a main.js `let`; the module updates it through the injected setter, and
// the readers (getOutputDir / getAllowedBaseDirs / resolveRecordingsDir /
// validateMeetingFilePath) keep reading the live binding.
registerFoldersIpc({
  ipcMain,
  runPythonScript,
  dialog,
  getMainWindow: () => mainWindow,
  getUserDataDir,
  validateMeetingFilePath,
  setCachedCustomStoragePath: (v) => { _cachedCustomStoragePath = v; },
  readStoredStoragePath: () => readConfigFileAtLaunch(configJsonPath())?.storage_path,
  changeStorage: storageGate.change,
  // A deleted note whose files could not be removed for minutes no longer
  // counts: nothing works on it until the app quits.
  storageInUse: () => Boolean(
    storageGate.busy() || workQuitWouldStop() || pendingCaptureStop || sysAudioHandoff
    || [...pendingDeletes.values()].some((entry) => !entry.gaveUp),
  ),
  // A folder add/remove rewrites the note's `folders:` frontmatter but fires no
  // processing-complete — mirror it so the vault subfolder tracks (#413).
  onNoteFoldersChanged: (summaryPath) => {
    try { obsidianSync.syncNoteBySummaryPath(summaryPath); } catch (_) {}
  },
});

// Obsidian vault sync IPC (#413): config toggle + vault picker + conflicts read.
registerRecipesIpc({ ipcMain, recipesPath: () => path.join(getUserDataDir(), 'recipes.json') });

// Documents attached to a chat: picker / drop / paste → backend extraction →
// stored text under <userData>/chat-attachments (chat-attachments.js).
registerChatAttachmentsIpc({
  ipcMain,
  dialog,
  getMainWindow: () => mainWindow,
  // Its own subprocess with a 60 s kill timeout: a hostile or huge document
  // is refused ("took too long to read") instead of holding a backend process.
  runExtract: chatAttachments.makeRunExtract({
    spawn: require('child_process').spawn,
    backend: () => getBackendPath(),
    cwd: () => getBackendCwd(),
    env: () => getBackendEnv(),
  }),
  attachmentsDir: chatAttachmentsDir,
});
// Text files no saved chat refers to, older than a week (a crash between
// attaching and sending), are swept once per launch. With no readable sessions
// file the references are unknown and the sweep does nothing.
// Only by the instance that keeps running: a second one quits right away.
if (gotSingleInstanceLock) try { chatAttachments.sweepOrphans(chatAttachmentsDir(), savedChatAttachmentIds(), { protectedUntil: chatAttachments.damagedHistoryTime(chatSessionsV2Path()) }); } catch (_) {}

registerObsidianIpc({
  ipcMain,
  runPythonScript,
  dialog,
  getMainWindow: () => mainWindow,
  obsidianSync,
  sendDebugLog,
});

// Connect page: install surfaces + scope settings for the Steno MCP server.
const stenoMcpLaunchSpec = () => getStenoMcpLaunchSpec({
  isPackaged: app.isPackaged,
  execPath: process.execPath,
  resourcesPath: process.resourcesPath,
  appDir: __dirname,
  userDataDir: getUserDataDir(),
});
// The stable launcher MCP clients run (<userData>/bin/steno-mcp[.cmd]); it
// records this app's executable + server script, so it is (re)written whenever
// those change. Content-compared, so an unchanged launcher is not rewritten.
function ensureStenoMcpLauncher() {
  const spec = stenoMcpLaunchSpec();
  return ensureStenoMcpLauncherFile({
    userDataDir: getUserDataDir(),
    command: spec.command,
    script: spec.args[0],
    defaultUserDataDir: process.env.STENOAI_USER_DATA_DIR || null,
  });
}
registerStenoMcpIpc({
  ipcMain,
  runPythonScript,
  shell,
  launchSpec: stenoMcpLaunchSpec,
  ensureLauncher: ensureStenoMcpLauncher,
  getUserDataDir,
});

// Suggested actions (Connect page -> Turn meetings into actions, and the
// action cards under a note): remote MCP endpoints the user connects, called
// only after an explicit Approve. See mcp-actions.js. Created lazily: it
// needs the user-data dir and safeStorage, which are only safe after ready.
//
// Org control hook: a signed-in org's adapter /policy may carry
//   mcp_actions_enabled: false          -> the feature is off for everyone
//   mcp_endpoint_allowlist: [url, ...]  -> only these origins / URL prefixes
//   mcp_local_commands_enabled: bool    -> local stdio servers (default: on, off with an allowlist)
//   mcp_email_drafts_enabled: false     -> no built-in Email drafts
// All are re-checked before every call. With a session but no
// reachable policy, the last good policy (24 h) applies, else actions are
// off: an org that may have disabled them is never assumed to allow them.
const ACTIONS_POLICY_TTL_MS = 60 * 1000;
const ACTIONS_POLICY_STALE_MS = 24 * 60 * 60 * 1000;
let actionsPolicyCache = null; // { at, value }
async function getActionsPolicy() {
  if (!loadOrgSession()) {
    actionsPolicyCache = null;
    return { actionsEnabled: true, endpointAllowlist: null, managed: false };
  }
  const nowMs = Date.now();
  if (actionsPolicyCache && nowMs - actionsPolicyCache.at < ACTIONS_POLICY_TTL_MS) return actionsPolicyCache.value;
  try {
    const p = await fetchOrgPolicy();
    const value = {
      actionsEnabled: p?.mcp_actions_enabled !== false,
      endpointAllowlist: Array.isArray(p?.mcp_endpoint_allowlist) ? p.mcp_endpoint_allowlist.filter((e) => typeof e === 'string') : null,
      // Local command servers: allowed unless the org says no; with an
      // endpoint allowlist they are off unless it says yes (mcp-actions.js).
      ...(typeof p?.mcp_local_commands_enabled === 'boolean' ? { localCommandsAllowed: p.mcp_local_commands_enabled } : {}),
      emailDraftsAllowed: p?.mcp_email_drafts_enabled !== false,
      // "Always allow for <app>" (actions without a card): on unless the org says no.
      autoApproveAllowed: p?.mcp_auto_approve_allowed !== false,
      managed: true,
    };
    actionsPolicyCache = { at: nowMs, value };
    return value;
  } catch (_) {
    if (actionsPolicyCache && nowMs - actionsPolicyCache.at < ACTIONS_POLICY_STALE_MS) return actionsPolicyCache.value;
    return { actionsEnabled: false, endpointAllowlist: [], localCommandsAllowed: false, emailDraftsAllowed: false, autoApproveAllowed: false, managed: true, reason: 'policy-unavailable' };
  }
}

// The browser half of an OAuth sign-in. Under e2e (STENOAI_E2E_MCP_OAUTH_AUTOFOLLOW)
// the mock authorization server redirects straight back, so follow that
// redirect here instead of opening a browser.
async function openMcpAuthorizeUrl(authorizeUrl) {
  if (process.env.STENOAI_E2E === '1' && process.env.STENOAI_E2E_MCP_OAUTH_AUTOFOLLOW === '1') {
    // Node's fetch, not net.fetch: Chromium hides Location on a manual redirect.
    const res = await fetch(authorizeUrl, { redirect: 'manual' });
    const location = res.headers.get('location');
    if (!location || !location.startsWith('http://127.0.0.1:')) throw new Error('authorize did not redirect to loopback');
    await fetch(location);
    return;
  }
  await shell.openExternal(authorizeUrl);
}

function parseLastJsonLine(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch (_) { /* keep looking */ }
  }
  return null;
}

let mcpActionsService = null;
function getMcpActionsService() {
  if (mcpActionsService) return mcpActionsService;
  mcpActionsService = createActionsService({
    userDataDir: getUserDataDir(),
    safeStorage: () => getSafeStorage(),
    // net.fetch honours the system proxy and trust store, like the adapter calls.
    fetch: (url, init = {}) => net.fetch(url, { ...init, credentials: 'omit' }),
    openAuthorizeUrl: openMcpAuthorizeUrl,
    runSuggest: async (summaryPath, toolsFile) => {
      // getAiEnv: the configured provider's credentials (cloud key / org
      // adapter), passed by env exactly like chat and title generation.
      const out = await runPythonScript('simple_recorder.py', ['suggest-actions', summaryPath, '--tools-file', toolsFile], true, getAiEnv());
      return parseLastJsonLine(out);
    },
    getPolicy: getActionsPolicy,
    log: (message) => {
      console.log(message);
      sendDebugLog(message);
    },
    clientInfo: { name: 'Steno', version: app.getVersion() },
    // Email drafts: only a mailto: URL built by mcp-email.js ever reaches the
    // OS from here; the renderer never supplies it.
    openMailto: async (url) => {
      const parsed = new URL(url);
      if (parsed.protocol !== 'mailto:' || /[\r\n]/.test(url)) throw new Error('not a mail link');
      await shell.openExternal(url);
    },
    writeClipboard: async (text) => clipboard.writeText(String(text)),
    confirmLocalCommand,
  });
  return mcpActionsService;
}

// A local MCP server runs a program with the user's permissions, so adding
// one is confirmed in a native dialog the renderer cannot draw or click: a
// compromised page cannot turn "add server" into running a program.
async function confirmLocalCommand({ name, command, args, env }) {
  // An e2e seam only: a packaged build ignores it whatever it is started with
  // (ALLOW_E2E_PATH_SEAMS), so an env var can never skip this confirmation.
  if (ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_CONFIRM_LOCAL_COMMAND === '1') return true;
  // Every argument and each variable's value, nothing truncated away silently
  // (local-command-confirm.js): what the user confirms is what will run.
  const { message, detail } = require('./local-command-confirm').describeLocalCommand({ name, command, args, env });
  const options = {
    type: 'warning',
    buttons: ['Cancel', 'Run on this computer'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    message,
    detail,
  };
  const { response } = mainWindow && !mainWindow.isDestroyed()
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  return response === 1;
}

registerMcpActionsIpc({
  ipcMain,
  getService: getMcpActionsService,
  validateMeetingFilePath,
  log: sendDebugLog,
});

ipcMain.handle('get-ai-prompts', async () => {
  try {
    // Read the summarization prompt from the Python backend
    const summarizerPath = path.join(__dirname, '..', 'src', 'summarizer.py');

    if (fs.existsSync(summarizerPath)) {
      const content = fs.readFileSync(summarizerPath, 'utf8');

      // Extract the full prompt from the _create_permissive_prompt method
      const promptMatch = content.match(/def _create_permissive_prompt[\s\S]*?return f"""([\s\S]*?)"""/);

      if (promptMatch) {
        return {
          success: true,
          summarization: promptMatch[1].trim()
        };
      }
    }

    return {
      success: true,
      summarization: 'Prompt not found in summarizer.py'
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Check if Ollama is installed (for setup wizard)
ipcMain.handle('check-ollama-installed', async () => {
  try {
    const ollamaPath = await findOllamaExecutable();
    if (!ollamaPath) {
      return { success: true, installed: false };
    }
    return { success: true, installed: true, path: ollamaPath };
  } catch (error) {
    return { success: false, installed: false, error: error.message };
  }
});

// Model management handlers
ipcMain.handle('check-model-installed', async (event, modelName) => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['check-model', modelName]);
    // Parse the last JSON line from output (skip any log lines)
    const lines = result.trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const data = JSON.parse(lines[i]);
        return { success: true, installed: data.installed };
      } catch {
        continue;
      }
    }
    return { success: false, installed: false, error: 'Could not parse backend response' };
  } catch (error) {
    return { success: false, installed: false, error: error.message };
  }
});

ipcMain.handle('list-models', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['list-models']);
    const jsonData = JSON.parse(result);

    // Machine RAM (GB), used by the renderer to flag local models that may
    // exceed available memory. macOS-only: the heuristic + the "your Mac" copy
    // are calibrated for Apple Silicon unified memory; on Windows the field is
    // omitted so no badge shows (Windows VRAM/DirectML detection is out of
    // scope — #248). Computed once per Settings-open list() call.
    if (process.platform === 'darwin') {
      const totalGb = require('./system-memory').totalMemoryGb();
      if (totalGb !== null) jsonData.total_ram_gb = totalGb;
    }

    return {
      success: true,
      ...jsonData
    };
  } catch (error) {
    sendDebugLog(`Error listing models: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-current-model', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-model']);
    const jsonData = JSON.parse(result);

    return {
      success: true,
      ...jsonData
    };
  } catch (error) {
    sendDebugLog(`Error getting current model: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-model', async (event, modelName) => {
  try {
    sendDebugLog(`Setting model to: ${modelName}`);
    const result = await runPythonScript('simple_recorder.py', ['set-model', modelName]);

    // Extract JSON from output (might have other text before it)
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) {
      const jsonData = JSON.parse(jsonMatch[0]);
      trackEvent('model_changed', { model: sanitizeModelForAnalytics(modelName), kind: 'summarization' });
      return jsonData;
    }

    trackEvent('model_changed', { model: sanitizeModelForAnalytics(modelName), kind: 'summarization' });
    return { success: true, model: modelName };
  } catch (error) {
    sendDebugLog(`Error setting model: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('verify-model', async (event, modelName) => {
  try {
    sendDebugLog(`Verifying model: ${modelName}`);
    const result = await runPythonScript('simple_recorder.py', ['verify-model', modelName]);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
    return { success: true };
  } catch (error) {
    sendDebugLog(`Error verifying model: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('delete-model', async (event, modelName) => {
  try {
    sendDebugLog(`Deleting model: ${modelName}`);
    const result = await runPythonScript('simple_recorder.py', ['delete-model', modelName]);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
    return { success: true };
  } catch (error) {
    sendDebugLog(`Error deleting model: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('list-templates', async () => {
  try {
    const out = await runPythonScript('simple_recorder.py', ['list-templates']);
    return { success: true, ...JSON.parse(out) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('save-template', async (_e, template) => {
  try {
    const out = await runPythonScript('simple_recorder.py', ['save-template', JSON.stringify(template)]);
    return JSON.parse(out);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('delete-template', async (_e, id) => {
  try {
    const out = await runPythonScript('simple_recorder.py', ['delete-template', id]);
    return JSON.parse(out);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-default-template', async (_e, id) => {
  try {
    const out = await runPythonScript('simple_recorder.py', ['set-default-template', id]);
    return JSON.parse(out);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('reset-template', async (_e, id) => {
  try {
    const out = await runPythonScript('simple_recorder.py', ['reset-template', id]);
    return JSON.parse(out);
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-transcription-engine', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-transcription-engine'], true);
    const jsonData = JSON.parse(result.trim());
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

const ALLOWED_TRANSCRIPTION_ENGINES = new Set(['parakeet', 'whisper', 'openai-asr']);

ipcMain.handle('set-transcription-engine', async (_event, engine, whisperModel, expectedEngine) => {
  if (typeof engine !== 'string' || !ALLOWED_TRANSCRIPTION_ENGINES.has(engine)) {
    return { success: false, error: 'Unknown transcription engine' };
  }
  const args = ['set-transcription-engine', engine];
  if (whisperModel !== undefined) {
    if (engine !== 'whisper' || typeof whisperModel !== 'string' || !whisperModel.trim()) {
      return { success: false, error: 'Invalid Whisper model selection' };
    }
    args.push('--whisper-model', whisperModel);
  }
  if (expectedEngine !== undefined) {
    if (!ALLOWED_TRANSCRIPTION_ENGINES.has(expectedEngine)) {
      return { success: false, error: 'Unknown expected transcription engine' };
    }
    args.push('--expected-engine', expectedEngine);
  }
  try {
    const result = await runPythonScript('simple_recorder.py', args);
    const jsonData = JSON.parse(result.trim());
    if (jsonData.success) {
      trackEvent('model_changed', { model: engine, kind: 'transcription_engine' });
      if (whisperModel !== undefined) {
        trackEvent('model_changed', { model: sanitizeModelForAnalytics(whisperModel), kind: 'transcription' });
      }
    }
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('get-diarization-engine', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-diarization-engine'], true);
    const jsonData = JSON.parse(result.trim());
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

// The CLI refuses to save a non-default engine whose models are not ready
// (success: false, models_ready: false); the renderer prepares them first
// via setup-speaker-models.
ipcMain.handle('set-diarization-engine', async (event, engine) => {
  if (!isDiarizationEngine(engine)) {
    return { success: false, error: 'Unknown speaker detection engine' };
  }
  try {
    const result = await runPythonScript('simple_recorder.py', ['set-diarization-engine', engine]);
    const jsonData = JSON.parse(result.trim());
    if (jsonData.success) {
      trackEvent('model_changed', { model: engine, kind: 'diarization_engine' });
    }
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

// OpenAI-compatible ASR: the NON-SECRET config (url/model) shells to the CLI
// like set-cloud-api-url does. api_key_set is always overridden with the
// safeStorage truth (hasOpenAiAsrKey) - the CLI only sees the env-var key,
// which isn't injected on these calls, so its own api_key_set is unreliable.
ipcMain.handle('get-openai-asr-config', async () => {
  try {
    await migrateLegacyOpenAiAsrApiKey();
    const result = await runPythonScript('simple_recorder.py', ['get-openai-asr-config'], true);
    const jsonData = JSON.parse(result.trim());
    jsonData.api_key_set = hasOpenAiAsrKey();
    return jsonData;
  } catch (e) { return { success: false, error: e.message }; }
});

registerOpenAiAsrIpc({
  ipcMain,
  runPythonScript,
  migrateLegacyOpenAiAsrApiKey,
  hasOpenAiAsrKey,
});

// The SECRET key: stored encrypted via safeStorage (never argv, never
// config.json), mirroring set-cloud-api-key. Passing an empty string clears it
// (deletes the file).
ipcMain.handle('set-openai-asr-key', async (_event, key, expectedUrl) => {
  try {
    if (typeof key !== 'string') {
      return { success: false, error: 'OpenAI ASR API key must be a string' };
    }
    if (!key) {
      markOpenAiAsrKeyCleared();
      // The durable marker already makes every encrypted/legacy copy
      // ineffective. Retry plaintext removal now, while retaining the marker
      // if the locked config write is temporarily unavailable.
      await migrateLegacyOpenAiAsrApiKey();
      return { success: true, api_key_set: false };
    }
    const expectedEndpoint = expectedUrl === undefined ? undefined : normalizeOpenAiAsrApiUrl(expectedUrl);
    if (expectedEndpoint === null) throw new Error('OpenAI ASR endpoint is invalid');
    // Finish compare-and-delete cleanup before rotation, so a failed cleanup
    // cannot report success with plaintext left behind or overwrite the new key.
    if (!await migrateLegacyOpenAiAsrApiKey()) {
      return { success: false, error: 'OpenAI ASR credential migration is incomplete' };
    }
    const origin = getOpenAiAsrEndpointOrigin();
    if (!origin) throw new Error('OpenAI ASR endpoint is invalid');
    // Migration can yield while another request edits the endpoint. Compare
    // the origin before synchronously writing the encrypted envelope.
    if (expectedEndpoint && new URL(expectedEndpoint).origin !== origin) {
      return { success: false, error: 'OpenAI ASR endpoint changed before saving the API key' };
    }
    const saved = saveOpenAiAsrKey(key, origin);
    // The atomic writer verifies the replacement before returning success.
    return { success: saved, api_key_set: saved };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('list-parakeet-models', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['list-parakeet-models'], true);
    const jsonData = JSON.parse(result.trim());
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('parakeet-status', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['parakeet-status'], true);
    const jsonData = JSON.parse(result.trim());
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('get-whisper-model', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-whisper-model'], true);
    const jsonData = JSON.parse(result.trim());
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('set-whisper-model', async (event, modelSize) => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['set-whisper-model', modelSize]);
    const jsonData = JSON.parse(result.trim());
    trackEvent('model_changed', { model: sanitizeModelForAnalytics(modelSize), kind: 'transcription' });
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('set-language-models-enabled', async (event, enabled) => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['set-language-models-enabled', (enabled === true).toString()]);
    const jsonData = JSON.parse(result.trim());
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('list-whisper-models', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['list-whisper-models'], true);
    const jsonData = JSON.parse(result.trim());
    return { success: true, ...jsonData };
  } catch (e) { return { success: false, error: e.message }; }
});

// In-flight pull-whisper-model downloads, joining, and the select-after-
// download step: see whisper-pull-registry.js.
const whisperPulls = createWhisperPullRegistry({
  runPull: (model, onProgress) => runWhisperPull(model, onProgress),
  readEngine: async () => {
    try {
      const out = await runPythonScript('simple_recorder.py', ['get-transcription-engine'], true);
      const engine = JSON.parse(out.trim()).engine;
      return typeof engine === 'string' ? engine : null;
    } catch (_) {
      return null;
    }
  },
  selectModel: async (model) => {
    const out = JSON.parse((await runPythonScript('simple_recorder.py', ['set-whisper-model', model])).trim());
    if (out && out.success === false) throw new Error(out.error || 'set-whisper-model failed');
    trackEvent('model_changed', { model: sanitizeModelForAnalytics(model), kind: 'transcription' });
  },
  useWhisperEngine: async () => {
    const out = JSON.parse((await runPythonScript('simple_recorder.py', ['set-transcription-engine', 'whisper'])).trim());
    if (out && out.success === false) throw new Error(out.error || 'set-transcription-engine failed');
    trackEvent('model_changed', { model: 'whisper', kind: 'transcription_engine' });
  },
});

ipcMain.handle('get-active-whisper-pulls', () => whisperPulls.snapshot());

// options: { select: true, expectEngine } downloads and then uses the model
// (see the registry). Without options it only downloads, as language models do.
ipcMain.handle('pull-whisper-model', (event, modelName, options) => {
  if (typeof modelName !== 'string' || !modelName) {
    return { success: false, error: 'Invalid model name' };
  }
  const opts = options && typeof options === 'object' ? options : {};
  return whisperPulls.pull(modelName, {
    select: opts.select === true,
    expectEngine: typeof opts.expectEngine === 'string' ? opts.expectEngine : null,
  });
});

// Waits for a running download of modelName; never starts one.
ipcMain.handle('join-whisper-pull', (event, modelName) => {
  if (typeof modelName !== 'string' || !modelName.trim()) {
    return { success: false, error: 'Invalid model name' };
  }
  return whisperPulls.join(modelName);
});

async function runWhisperPull(modelName, onProgress) {
  try {
    sendDebugLog(`Pulling whisper model: ${modelName}`);
    return await new Promise((resolve) => {
      const proc = spawn(getBackendPath(), ['pull-whisper-model', modelName], {
        cwd: getBackendCwd(),
      });
      // The CLI ends with one JSON result line, but a pipe chunk can carry
      // it together with progress lines, or split it in two. Keep the tail of
      // stdout and read the last complete JSON line from it on close.
      let stdoutTail = '';
      let timedOut = false;
      // Single settle-gate so SIGKILL-escalation / 'close' / 'error' /
      // force-settle can all race without double-resolving or double-sending
      // whisper-pull-complete. Critical for the timeout path: if the child
      // ignores SIGTERM we must still resolve the Promise eventually,
      // otherwise the renderer spinner hangs forever.
      let settled = false;
      let sigkillTimer = null;
      let forceSettleTimer = null;
      const finishOnce = (result, completeEvent) => {
        if (settled) return;
        settled = true;
        clearTimeout(procTimeout);
        if (sigkillTimer) clearTimeout(sigkillTimer);
        if (forceSettleTimer) clearTimeout(forceSettleTimer);
        if (mainWindow && !mainWindow.isDestroyed() && completeEvent) {
          mainWindow.webContents.send('whisper-pull-complete', completeEvent);
        }
        resolve(result);
      };

      // The 3.1 GB large-v3 weights take 5-10 min on a typical home
      // connection. 30 min covers everything short of a stalled socket,
      // matching the process-streaming timeout. Without this, a hung HF
      // download leaves the spinner spinning indefinitely with no recovery.
      const procTimeout = setTimeout(() => {
        timedOut = true;
        sendDebugLog('pull-whisper-model timed out after 30 minutes, killing');
        try { proc.kill('SIGTERM'); } catch (_) { /* already exited */ }
        // SIGTERM can be ignored (signal handler, uninterruptible syscall).
        // Escalate to SIGKILL which the kernel cannot block.
        sigkillTimer = setTimeout(() => {
          sendDebugLog('SIGTERM unresponsive, escalating to SIGKILL');
          try { proc.kill('SIGKILL'); } catch (_) { /* already exited */ }
        }, 5000);
        // Final guarantee: even if 'close' never fires (zombie / uninterruptible
        // wait), settle the Promise so the renderer's whisper-pull-complete
        // listener flushes the progress map and the spinner clears.
        forceSettleTimer = setTimeout(() => {
          sendDebugLog('Force-settling pull-whisper-model Promise after kill grace');
          finishOnce(
            { success: false, error: 'Download timed out after 30 minutes' },
            { model: modelName, success: false, error: 'Download timed out after 30 minutes' },
          );
        }, 15000);
      }, 30 * 60 * 1000);
      const relayProgress = (output) => {
        if (!output) return;
        onProgress(output);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('whisper-pull-progress', {
            model: modelName,
            progress: output,
          });
        }
      };
      proc.stdout.on('data', (data) => {
        const text = data.toString();
        stdoutTail = (stdoutTail + text).slice(-65536);
        const output = text.trim();
        sendDebugLog(output);
        relayProgress(output);
      });
      proc.stderr.on('data', (data) => {
        const output = data.toString().trim();
        if (output) sendDebugLog(`STDERR: ${output}`);
        relayProgress(output);
      });
      proc.on('close', (code) => {
        const pullResult = lastJsonResultLine(stdoutTail);
        // Success needs the CLI to say so: it exits 0 after a failed download
        // too, and only its result line tells the two apart.
        const succeeded = !timedOut && code === 0 && !!pullResult && pullResult.success === true;
        if (succeeded) {
          finishOnce(
            { success: true, model: modelName },
            { model: modelName, success: true },
          );
        } else {
          const errorMsg = timedOut
            ? 'Download timed out after 30 minutes'
            : (pullResult && pullResult.error)
              || (code === 0 ? 'The download ended without a result' : `Process exited with code ${code}`);
          finishOnce(
            { success: false, error: errorMsg },
            { model: modelName, success: false, error: errorMsg },
          );
        }
      });
      proc.on('error', (error) => {
        finishOnce(
          { success: false, error: error.message },
          { model: modelName, success: false, error: error.message },
        );
      });
    });
  } catch (e) {
    return { success: false, error: e.message };
  }
}

ipcMain.handle('pull-parakeet-model', async (event, modelId) => {
  // Mirrors pull-whisper-model: settle-gate + SIGTERM-then-SIGKILL escalation
  // so a stalled HF download can never leave the renderer spinner hanging.
  // Relay structured progress from the Python downloader.
  try {
    sendDebugLog(`Pulling Parakeet model: ${modelId || '<default>'}`);
    return new Promise((resolve) => {
      const args = ['download-parakeet-model'];
      if (modelId) args.push(modelId);
      const proc = spawn(getBackendPath(), args, { cwd: getBackendCwd() });
      let lastStdoutLine = '';
      const stdoutReader = makeLineReader();
      let timedOut = false;
      let settled = false;
      let sigkillTimer = null;
      let forceSettleTimer = null;
      const finishOnce = (result, completeEvent) => {
        if (settled) return;
        settled = true;
        clearTimeout(procTimeout);
        if (sigkillTimer) clearTimeout(sigkillTimer);
        if (forceSettleTimer) clearTimeout(forceSettleTimer);
        if (mainWindow && !mainWindow.isDestroyed() && completeEvent) {
          mainWindow.webContents.send('parakeet-pull-complete', completeEvent);
        }
        resolve(result);
      };
      const procTimeout = setTimeout(() => {
        timedOut = true;
        sendDebugLog('pull-parakeet-model timed out after 30 minutes, killing');
        try { proc.kill('SIGTERM'); } catch (_) { /* already exited */ }
        sigkillTimer = setTimeout(() => {
          sendDebugLog('SIGTERM unresponsive, escalating to SIGKILL');
          try { proc.kill('SIGKILL'); } catch (_) { /* already exited */ }
        }, 5000);
        forceSettleTimer = setTimeout(() => {
          sendDebugLog('Force-settling pull-parakeet-model Promise after kill grace');
          finishOnce(
            { success: false, error: 'Download timed out after 30 minutes' },
            { model: modelId, success: false, error: 'Download timed out after 30 minutes' },
          );
        }, 15000);
      }, 30 * 60 * 1000);
      proc.stdout.on('data', (data) => {
        const text = data.toString();
        for (const line of stdoutReader.feed(text)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          sendDebugLog(trimmed);
          if (trimmed.startsWith('PARAKEET_PULL_PROGRESS:')) {
            let progress;
            try { progress = JSON.parse(trimmed.slice('PARAKEET_PULL_PROGRESS:'.length)); } catch (_) { continue; }
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('parakeet-pull-progress', { ...progress, model: modelId });
            }
          } else {
            lastStdoutLine = trimmed;
          }
        }
      });
      proc.stderr.on('data', (data) => {
        const text = data.toString().trim();
        if (text) sendDebugLog(`STDERR: ${text}`);
      });
      proc.on('close', (code) => {
        let pullResult = null;
        try { pullResult = JSON.parse(lastStdoutLine); } catch (_) { /* not JSON */ }
        const succeeded = !timedOut && code === 0 && pullResult?.success === true;
        if (succeeded) {
          finishOnce(
            { success: true, model: modelId },
            { model: modelId, success: true },
          );
        } else {
          const errorMsg = timedOut
            ? 'Download timed out after 30 minutes'
            : describeParakeetDownloadError((pullResult && pullResult.error) || `Process exited with code ${code}`);
          finishOnce(
            { success: false, error: errorMsg },
            { model: modelId, success: false, error: errorMsg },
          );
        }
      });
      proc.on('error', (error) => {
        const errorMsg = describeParakeetDownloadError(error.message);
        finishOnce(
          { success: false, error: errorMsg },
          { model: modelId, success: false, error: errorMsg },
        );
      });
    });
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Settings-toggle IPC handlers (RFC #327 Phase 2.2) — the self-contained config
// get/set toggles (keep-recordings, auto-summarize, silence-auto-stop,
// system-audio, language, microphone, user-name, privacy-notice-seen) extracted
// to ./settings-ipc and registered here in place, so registration timing +
// behavior are identical to the inline handlers this replaces. Settings-shaped
// handlers coupled to another domain (telemetry, models, mic-monitor, calendar,
// tray) deliberately stay in main.js until that domain's own extraction.
registerSettingsIpc({ ipcMain, runPythonScript, sendDebugLog, canInstallUnattended: () => !installAsksForPassword(), updatesComeFromSystem: () => isFlatpakInstall() || isUpdatedByDnf(linuxPackageType()) });
registerPersonSampleIpc({ ipcMain, runPythonScript });
registerSpeakerIpc({ ipcMain, runPythonScript, parsePythonFailureJson });

// Fired by the renderer's silence detector. The renderer has already
// asked main to stop the recording via pause/stop; this just surfaces
// the reason to the user via a system-tray notification so they know
// what happened when they come back to the laptop. sessionName matches
// what they'll see in the sidebar — calendar event title for
// auto-detect recordings, "Note" for the default placeholder.
ipcMain.handle('show-silence-auto-stop-notification', async (_event, payload) => {
  try {
    // `shown` reflects whether the notifications_enabled toggle let it through —
    // the observable signal e2e uses to confirm gating, since a native banner
    // isn't otherwise inspectable. Additive (renderer only reads `success`); not
    // in the typed renderer Result<> — intentional, don't drop it as dead code.
    if (!(await notificationsEnabled())) return { success: true, shown: false };
    // Back-compat: earlier callers passed `minutes` as a number directly.
    // Accept both shapes so older renderer bundles don't crash this handler
    // until they're rebuilt.
    const minutes = typeof payload === 'number' ? payload : payload?.minutes;
    const sessionName = typeof payload === 'object' ? payload?.sessionName : null;
    const body = sessionName
      ? `${sessionName} — ${minutes} minutes of silence`
      : `${minutes} minutes of silence — your note is being processed.`;
    const notif = new Notification({
      title: 'Recording stopped',
      body,
      iconType: 'recording',
    });
    notif.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        exposeMainWindow();
      }
    });
    trackNotificationLifecycle(notif, 'silence_auto_stop');
    notif.show();
    return { success: true, shown: true };
  } catch (e) {
    sendDebugLog(`Failed to show silence auto-stop notification: ${e.message}`);
    return { success: false, error: e.message };
  }
});

// Fired by useSystemAudioCapture.ts when an enabled loopback acquisition
// fails for good (every retry included, see lib/displayLoopback.ts),
// or when a live Linux capture dies mid-recording. It is not fired when the
// user turns system audio off or the OS is unsupported. Clicking it opens
// Settings via the same tray-open-settings event the tray menu uses.
ipcMain.handle('show-system-audio-mic-only-notification', async (_event, payload) => {
  try {
    if (!(await notificationsEnabled())) return { success: true, shown: false };
    const notif = new Notification({
      title: 'Recording mic-only',
      body: buildMicOnlyBody({ permissionDenied: payload?.permissionDenied === true }),
      iconType: 'alert',
    });
    notif.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        exposeMainWindow();
        mainWindow.webContents.send('tray-open-settings');
      }
    });
    trackNotificationLifecycle(notif, 'system_audio_mic_only');
    notif.show();
    return { success: true, shown: true };
  } catch (e) {
    sendDebugLog(`Failed to show system-audio mic-only notification: ${e.message}`);
    return { success: false, error: e.message };
  }
});

// A call is on, but nothing of it has been heard (see silent-call.js).
let silentCallNotice = null;

// It may still be waiting behind another one when its recording ends.
function closeSilentCallNotice() {
  if (silentCallNotice) {
    try { silentCallNotice.close(); } catch (_) {}
    silentCallNotice = null;
  }
}

function showSilentCallNotice(isRecording) {
  sendDebugLog('[sysaudio] nothing heard of the call yet');
  processingLog.logLine('sysaudio', 'nothing heard of the call yet');
  void (async () => {
    try {
      if (!(await notificationsEnabled()) || !isRecording()) return;
      const notif = new Notification({
        title: 'No sound from the call yet',
        // On macOS too, only what plays on the default output is recorded.
        body: "Check your call app's speaker.",
        iconType: 'alert',
      });
      notif.on('click', () => exposeMainWindow());
      trackNotificationLifecycle(notif, 'silent_call');
      silentCallNotice = notif;
      notif.show();
    } catch (e) {
      sendDebugLog(`Failed to show the silent-call notification: ${e.message}`);
    }
  })();
}

// The mirror image (#517): no audio input device at all, so the recording runs
// on system audio alone. Fired by useSystemAudioCapture.ts only once the
// recorder is actually running; with no system audio either, the start fails
// through recording-capture-error instead. Same notifications_enabled gate and
// Settings click-through as the mic-only notice above.
ipcMain.handle('show-system-audio-only-notification', async () => {
  try {
    if (!(await notificationsEnabled())) return { success: true, shown: false };
    const notif = new Notification({
      title: 'Recording system audio only',
      body: "Steno couldn't find a microphone, so your own voice isn't being recorded.",
      iconType: 'alert',
    });
    notif.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        exposeMainWindow();
        mainWindow.webContents.send('tray-open-settings');
      }
    });
    trackNotificationLifecycle(notif, 'system_audio_only');
    notif.show();
    return { success: true, shown: true };
  } catch (e) {
    sendDebugLog(`Failed to show system-audio-only notification: ${e.message}`);
    return { success: false, error: e.message };
  }
});

// The microphone was unplugged or switched off during a recording. Same
// notifications_enabled gate and Settings click-through as the two above.
ipcMain.handle('show-microphone-changed-notification', async (_event, payload) => {
  try {
    if (!(await notificationsEnabled())) return { success: true, shown: false };
    const notif = new Notification({
      ...buildMicrophoneChangedNotificationOptions(payload || {}),
      iconType: 'alert',
      // Only the latest state counts.
      tag: 'microphone-changed',
    });
    notif.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        exposeMainWindow();
        mainWindow.webContents.send('tray-open-settings');
      }
    });
    trackNotificationLifecycle(notif, 'microphone_changed');
    notif.show();
    return { success: true, shown: true };
  } catch (e) {
    sendDebugLog(`Failed to show microphone notification: ${e.message}`);
    return { success: false, error: e.message };
  }
});

// Fired by the renderer's processing-complete handler when we skipped
// auto-navigate (user was on a route other than /meetings/processing).
// Clicking the banner is an explicit "take me there" from the user (unlike
// the idle auto-navigate case this mirrors in spirit), so it navigates
// straight to the finished note when one was written — via the
// navigate-to-meeting event — and only falls back to focus-only when
// `summaryFile` is absent (the hardFailure case: nothing was ever written,
// so there's nothing to open).
async function showNoteReadyNotification(payload) {
  // `shown` = passed the notifications_enabled gate (see show-silence-auto-stop).
  if (!(await notificationsEnabled())) return { success: true, shown: false };
  const { summaryFile } = payload || {};
  const { title, detail, body, iconType, outcome } = buildNoteReadyNotificationOptions(payload);
  const notif = new Notification({ title, detail, body, iconType });
  notif.on('click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      exposeMainWindow();
      if (summaryFile) mainWindow.webContents.send('navigate-to-meeting', { summaryFile });
    }
  });
  trackNotificationLifecycle(notif, 'note_ready', { outcome });
  notif.show();
  return { success: true, shown: true };
}

ipcMain.handle('show-note-ready-notification', async (_event, payload) => {
  try {
    return await showNoteReadyNotification(payload);
  } catch (e) {
    sendDebugLog(`Failed to show note-ready notification: ${e.message}`);
    return { success: false, error: e.message };
  }
});

// Fired by the renderer's processing-complete handler when a recording finished
// transcription but NO notes were generated (auto_summarize off → transcript-
// only note). Unlike note-ready, this prompts the user to summarise, and is the
// correctly-timed replacement for the old premature meeting-end "Summarise?"
// prompt (#bug2/#bug3). One-click, matching "Take Notes": tapping "Summarise" —
// the button OR the notification body — brings the window forward, opens the
// note, and starts generation there, so the user watches it stream in-place;
// "Note ready" still fires on completion.
async function showTranscriptReadyNotification(payload) {
  // `shown` = passed the notifications_enabled gate (see show-note-ready).
  if (!(await notificationsEnabled())) return { success: true, shown: false };
  const { title, summaryFile, name } = payload || {};
  const notif = new Notification({
    title: 'Transcript ready',
    body: buildTranscriptReadyBody(title),
    actions: [{ type: 'button', text: 'Summarise' }],
    iconType: 'success',
  });
  // The whole notification means "yes, summarise": a body tap AND the "Summarise"
  // button both open the note and start generation there, so the user watches it
  // stream in-place ("Note ready" still fires on completion). Wiring both to the
  // same action is what makes it one-click (like "Take Notes") — a body tap that
  // only navigated was the source of the two-click ("first click opens, second
  // click summarises"). Bring the window forward, navigate to the note, THEN
  // kick off generation.
  const startSummarise = () => {
    if (mainWindow && !mainWindow.isDestroyed() && summaryFile) {
      exposeMainWindow();
      mainWindow.webContents.send('navigate-to-meeting', { summaryFile });
      mainWindow.webContents.send('generate-notes-requested', { summaryFile, name });
    }
  };
  notif.on('action', () => startSummarise());
  notif.on('click', () => startSummarise());
  trackNotificationLifecycle(notif, 'transcript_ready');
  notif.show();
  return { success: true, shown: true };
}

ipcMain.handle('show-transcript-ready-notification', async (_event, payload) => {
  try {
    return await showTranscriptReadyNotification(payload);
  } catch (e) {
    sendDebugLog(`Failed to show transcript-ready notification: ${e.message}`);
    return { success: false, error: e.message };
  }
});

ipcMain.handle('get-notifications', handleGetNotifications);

// Caller recognition (iMCP). Off macOS it reports itself unsupported.
function callerIdSettings() {
  return {
    success: true,
    supported: process.platform === 'darwin',
    caller_id_enabled: loadCallerIdEnabled(),
    meeting_detection: loadAutoDetectMeetingsEnabled(),
    status: callerId ? callerId.imcp.status : { state: 'unsupported', contacts: false },
    download_url: IMCP_DOWNLOAD_URL,
    homebrew: IMCP_HOMEBREW,
  };
}

ipcMain.handle('get-caller-id', () => callerIdSettings());

ipcMain.handle('set-caller-id', async (_event, enabled) => {
  // The setting means nothing off macOS, so it is not saved there either.
  if (process.platform !== 'darwin') return { success: false, error: 'Caller recognition is macOS only' };
  try {
    const result = await runPythonScript('simple_recorder.py', ['set-caller-id', enabled ? 'True' : 'False'], true);
    const saved = JSON.parse(result.match(/\{.*\}/s)?.[0] || '{}');
    if (!saved.success) return { success: false, error: saved.error || 'Failed to save the setting' };
    callerId?.setEnabled(enabled === true);
    return callerIdSettings();
  } catch (error) {
    sendDebugLog(`Error setting caller recognition: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('open-imcp-download', async () => {
  await shell.openExternal(IMCP_DOWNLOAD_URL);
  return { success: true };
});

ipcMain.handle('set-notifications', async (event, enabled) => {
  try {
    sendDebugLog(`Setting notifications to: ${enabled}`);
    const result = await runPythonScript('simple_recorder.py', ['set-notifications', enabled ? 'True' : 'False']);

    // Extract JSON from output
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) {
      const jsonData = JSON.parse(jsonMatch[0]);
      refreshIdentitySuperProperties();
      return jsonData;
    }

    refreshIdentitySuperProperties();
    return { success: true, notifications_enabled: enabled };
  } catch (error) {
    sendDebugLog(`Error setting notifications: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Both the persisted preference AND the live registration state — the UI needs
// to know if the shortcut is enabled but failed to register (another app owns
// the accelerator) so it can surface a hint.
function recordHotkeyState() {
  const custom = recordHotkey.customAcceleratorFromConfig(readConfigFile(configJsonPath()));
  const accelerator = recordHotkey.effectiveAccelerator(custom, process.env.STENOAI_E2E_RECORD_ACCEL);
  return {
    enabled: recordHotkeyEnabledFromDisk(),
    registered: registeredRecordAccel === accelerator && globalShortcut.isRegistered(accelerator),
    accelerator,
    customAccelerator: custom,
    defaultAccelerator: recordHotkey.effectiveAccelerator(null, process.env.STENOAI_E2E_RECORD_ACCEL),
  };
}

ipcMain.handle('get-record-hotkey', () => ({ success: true, ...recordHotkeyState() }));

ipcMain.handle('set-record-hotkey', async (event, enabled) => {
  try {
    sendDebugLog(`Setting record hotkey to: ${enabled}`);
    const result = await runPythonScript('simple_recorder.py', ['set-record-hotkey', enabled ? 'True' : 'False']);

    // Surface a persist failure rather than silently applying the shortcut.
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) {
      const persisted = JSON.parse(jsonMatch[0]);
      if (persisted.success === false) {
        return {
          success: false,
          error: persisted.error || 'Failed to save record shortcut preference',
        };
      }
    }

    // Live-apply so the change takes effect without a relaunch. Idempotent and
    // never unregisterAll() — see applyRecordHotkey (guards on isRegistered() so
    // a repeat-enable can't report a spurious failure, and only ever touches
    // this app's own accelerator).
    const registered = applyRecordHotkey(enabled);
    if (enabled && !registered) {
      console.error(`Failed to register global hotkey: ${recordHotkeyAccelFromDisk()}`);
    }
    return { success: true, ...recordHotkeyState(), enabled, registered };
  } catch (error) {
    sendDebugLog(`Error setting record hotkey: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Change the record shortcut (null = the platform default). The new
// accelerator is validated here, then registered BEFORE it is saved: when
// another app already owns it, the old shortcut stays registered and saved and
// the renderer shows "already in use". With the shortcut turned off it is only
// saved, since nothing is registered to test it against.
ipcMain.handle('set-record-hotkey-accelerator', async (event, value) => {
  try {
    let accel = null;
    if (value !== null) {
      accel = recordHotkey.normalizeAccelerator(value);
      if (!accel) return { success: false, error_code: 'invalid', error: 'Use at least one modifier key, like Control or Alt, plus one other key.' };
    }
    const target = recordHotkey.effectiveAccelerator(accel, process.env.STENOAI_E2E_RECORD_ACCEL);
    const enabled = recordHotkeyEnabledFromDisk();
    const previous = recordHotkeyAccelFromDisk();
    if (enabled && !applyRecordHotkey(true, target)) {
      applyRecordHotkey(true, previous);
      return { success: false, error_code: 'in-use', error: 'That shortcut is already in use by another app.', ...recordHotkeyState() };
    }
    const result = await runPythonScript('simple_recorder.py', ['set-record-hotkey-accelerator', accel || 'default']);
    const jsonMatch = result.match(/\{.*\}/s);
    const persisted = jsonMatch ? JSON.parse(jsonMatch[0]) : null;
    if (!persisted || persisted.success !== true) {
      if (enabled) applyRecordHotkey(true, previous);
      return { success: false, error_code: 'save-failed', error: 'Could not save the record shortcut.' };
    }
    return { success: true, ...recordHotkeyState() };
  } catch (error) {
    sendDebugLog(`Error setting record shortcut: ${error.message}`);
    return { success: false, error_code: 'save-failed', error: 'Could not save the record shortcut.' };
  }
});

ipcMain.handle('get-telemetry', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-telemetry']);
    const jsonData = JSON.parse(result);

    return {
      success: true,
      ...jsonData
    };
  } catch (error) {
    sendDebugLog(`Error getting telemetry settings: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Where the telemetry toggle was flipped -- 'setup' names the Setup.tsx
// screen and 'consent' names the one-time privacy notice modal. 'setup' is
// also reachable later via "run setup wizard" from Settings (see
// trigger-setup-wizard), so this deliberately does NOT claim to mean "first
// run". Whitelisted so a stale/forged renderer arg can't smuggle an arbitrary
// string into PostHog.
const TELEMETRY_TOGGLE_SOURCES = new Set(['setup', 'settings', 'consent']);

ipcMain.handle('set-telemetry', async (event, enabled, source) => {
  try {
    sendDebugLog(`Setting telemetry to: ${enabled}`);
    const toggleSource = TELEMETRY_TOGGLE_SOURCES.has(source) ? source : 'settings';
    const result = await runPythonScript('simple_recorder.py', ['set-telemetry', enabled ? 'True' : 'False']);

    // telemetry_toggled is the one event that MUST fire around the opposite
    // side of its own gate -- otherwise disabling telemetry makes the
    // disable itself invisible (trackEvent no-ops once telemetryEnabled is
    // false and posthogClient is torn down), and re-enabling would identify
    // stale/absent super-properties until the next app launch.
    if (enabled && !posthogClient) {
      // Bring the client up and identify FIRST so both the super-properties
      // and this event land fresh, rather than waiting for next launch.
      posthogClient = new PostHog(POSTHOG_API_KEY, { host: POSTHOG_HOST, disableGeoip: true });
      telemetryEnabled = true;
      refreshIdentitySuperProperties();
      trackEvent('telemetry_toggled', { enabled: true, source: toggleSource });
      console.log('Telemetry re-enabled');
    } else if (!enabled && posthogClient) {
      // Capture the opt-out BEFORE closing the gate -- flipping the flag or
      // shutting down first would make this trackEvent call a silent no-op.
      trackEvent('telemetry_toggled', { enabled: false, source: toggleSource });
      telemetryEnabled = false;
      await shutdownTelemetry(); // flushes the event above, then closes
      console.log('Telemetry disabled');
    } else {
      telemetryEnabled = enabled;
    }

    // Extract JSON from output
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) {
      const jsonData = JSON.parse(jsonMatch[0]);
      return jsonData;
    }

    return { success: true, telemetry_enabled: enabled };
  } catch (error) {
    sendDebugLog(`Error setting telemetry: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Hide dock icon IPC handlers
ipcMain.handle('get-dock-icon', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-dock-icon']);
    const jsonData = JSON.parse(result);

    return {
      success: true,
      ...jsonData
    };
  } catch (error) {
    sendDebugLog(`Error getting dock icon settings: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-dock-icon', async (event, hidden) => {
  try {
    sendDebugLog(`Setting hide dock icon to: ${hidden}`);
    const result = await runPythonScript('simple_recorder.py', ['set-dock-icon', hidden ? 'True' : 'False']);

    // Apply immediately
    if (process.platform === 'darwin' && app.dock) {
      if (hidden) {
        app.dock.hide();
      } else {
        app.dock.show();
      }
    }

    // Extract JSON from output
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) {
      const jsonData = JSON.parse(jsonMatch[0]);
      return jsonData;
    }

    return { success: true, hide_dock_icon: hidden };
  } catch (error) {
    sendDebugLog(`Error setting dock icon: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Two settings of Linux and Windows. main reads both from config.json itself.
// Saved one after the other: of two quick clicks the second has to win.
let savingFlags = Promise.resolve();
function saveFlag(command, enabled) {
  savingFlags = savingFlags.then(async () => {
    try {
      return JSON.parse(await runPythonScript(
        'simple_recorder.py', [command, String(Boolean(enabled))], false, {}, null, 30000 /* or a hung one would hold up the next */));
    } catch (error) {
      sendDebugLog(`Error in ${command}: ${error.message}`);
      return { success: false, error: error.message };
    }
  });
  return savingFlags;
}
ipcMain.handle('get-keep-running', () => ({ success: true, keep_running_enabled: keepsRunning() }));
ipcMain.handle('set-keep-running', (_event, enabled) => saveFlag('set-keep-running', enabled));
ipcMain.handle('get-spellcheck', () => (
  { success: true, spellcheck_enabled: readConfigFlag(configJsonPath(), 'spellcheck_enabled') }
));
ipcMain.handle('set-spellcheck', async (_event, enabled) => {
  const saved = await saveFlag('set-spellcheck', enabled);
  if (saved.success) spellcheck?.apply();
  return saved;
});

ipcMain.handle('get-menu-bar-icon', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-menu-bar-icon']);
    const jsonData = JSON.parse(result);

    return {
      success: true,
      ...jsonData
    };
  } catch (error) {
    sendDebugLog(`Error getting menu bar icon settings: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-menu-bar-icon', async (event, enabled) => {
  try {
    sendDebugLog(`Setting show menu bar icon to: ${enabled}`);
    const result = await runPythonScript('simple_recorder.py', ['set-menu-bar-icon', enabled ? 'True' : 'False']);

    // Extract JSON from output
    const jsonMatch = result.match(/\{.*\}/s);
    const jsonData = jsonMatch
      ? JSON.parse(jsonMatch[0])
      : { success: true, show_menu_bar_icon: enabled };

    // Apply immediately — create or destroy the live Tray instance — but
    // only once the preference actually persisted. Otherwise a failed save
    // (e.g. a disk/permission error) would still flip the live tray, leaving
    // it out of sync with both the on-disk config and the {success:false}
    // this handler returns to the UI. No process.platform gate here (unlike
    // dock icon): Electron's Tray API is cross-platform (macOS menu bar /
    // Windows system tray) and createTray() itself has no platform branch.
    if (jsonData.success && !IS_E2E) {
      if (enabled) {
        if (!tray) {
          createTray();
          // createTray() always builds the idle icon — sync it to the
          // actual recording state immediately, since this can now run
          // mid-recording (unlike the startup-only call), not just when
          // the app launches with nothing recording yet.
          updateTrayIcon(currentRecordingProcess !== null || systemAudioRecordingActive);
        }
      } else if (tray) {
        destroyTray();
      }
    }

    return jsonData;
  } catch (error) {
    sendDebugLog(`Error setting menu bar icon: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// System audio capture IPC handlers
ipcMain.handle('get-auto-detect-meetings', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-auto-detect-meetings'], true);
    const jsonData = JSON.parse(result);
    return { success: true, ...jsonData };
  } catch (error) {
    sendDebugLog(`Error getting auto-detect setting: ${error.message}`);
    return { success: false, error: error.message };
  }
});

function disableNewMeetingDetection() {
  // Keep the observer only for the recording already owned by a meeting.
  offeredDetection?.close();
  offeredDetection = null;
  if (ownMeeting()) {
    micMonitorEndsWithMeeting = true;
    clearBrowserRechecks();
    clearTimeout(detectionOffTimer);
    detectionOffTimer = setTimeout(() => {
      if (micMonitorEndsWithMeeting && !autoStartedSession?.recording) stopMicMonitor();
    }, MEETING_START_WAIT_MS);
  } else stopMicMonitor();
}

ipcMain.handle('set-auto-detect-meetings', async (_event, enabled) => {
  try {
    sendDebugLog(`Setting auto-detect to: ${enabled}`);
    const result = await runPythonScript('simple_recorder.py', ['set-auto-detect-meetings', enabled ? 'True' : 'False']);
    const jsonMatch = result.match(/\{.*\}/s);
    const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true, auto_detect_meetings_enabled: enabled };
    // Apply the change live — spin the mic-monitor up or kill it without
    // making the user restart. Mirror all the same gates as
    // setupAutoMeetingDetector(): E2E mode and dev-without-env-var both
    // skip the spawn so toggling the setting during tests / dev work
    // doesn't accidentally start the watcher.
    if (parsed.success) {
      windowsMeetings.setEnabled(enabled);
      if (enabled) {
        micMonitorEndsWithMeeting = false;
        if (IS_E2E) {
          sendDebugLog('[auto-detect] E2E mode; setting saved but watcher not started');
        } else if (!app.isPackaged && !process.env[AUTO_DETECT_ENV]) {
          sendDebugLog(`[auto-detect] dev mode without ${AUTO_DETECT_ENV}=1; setting saved but watcher not started`);
        } else if (!isAutoDetectSupported()) {
          sendDebugLog(`[auto-detect] unsupported here (${process.platform === 'linux' ? 'needs PipeWire pw-dump' : 'requires macOS 14 (Sonoma) or later'}); setting saved but watcher not started`);
        } else {
          startMicMonitor();
        }
      } else {
        disableNewMeetingDetection();
      }
    }
    return parsed;
  } catch (error) {
    sendDebugLog(`Error setting auto-detect: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Auto-record (#463). No live state to apply: handleMicEvent reads the setting
// at each detection, so a change takes effect with the next meeting.
ipcMain.handle('get-auto-record-meetings', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-auto-record-meetings'], true);
    return { success: true, ...JSON.parse(result) };
  } catch (error) {
    sendDebugLog(`Error getting auto-record setting: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-auto-record-meetings', async (_event, enabled) => {
  try {
    sendDebugLog(`Setting auto-record to: ${enabled}`);
    const result = await runPythonScript('simple_recorder.py', ['set-auto-record-meetings', enabled === true ? 'True' : 'False']);
    const jsonMatch = result.match(/\{.*\}/s);
    return jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true, auto_record_meetings_enabled: enabled === true };
  } catch (error) {
    sendDebugLog(`Error setting auto-record: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-premeeting-notifications', handleGetPremeetingNotifications);

ipcMain.handle('get-auto-open-meetings', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-auto-open-meetings']);
    return { success: true, ...JSON.parse(result) };
  } catch (error) {
    sendDebugLog(`Error getting auto-open meetings settings: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-auto-open-meetings', async (_event, patch) => {
  try {
    const p = patch && typeof patch === 'object' ? patch : {};
    const args = ['set-auto-open-meetings'];
    if (p.mode !== undefined) {
      if (typeof p.mode !== 'string') return { success: false, error: 'invalid mode' };
      args.push('--mode', p.mode);
    }
    if (p.lead_minutes !== undefined) {
      if (!Number.isInteger(p.lead_minutes) || p.lead_minutes < 0 || p.lead_minutes > MAX_LEAD_MINUTES) return { success: false, error: 'invalid lead_minutes' };
      args.push('--lead-minutes', String(p.lead_minutes));
    }
    if (p.providers !== undefined) {
      if (!Array.isArray(p.providers) || !p.providers.every((x) => typeof x === 'string')) {
        return { success: false, error: 'invalid providers' };
      }
      args.push('--providers', p.providers.join(','));
    }
    if (p.accepted_only !== undefined) {
      if (typeof p.accepted_only !== 'boolean') return { success: false, error: 'invalid accepted_only' };
      args.push('--accepted-only', p.accepted_only ? 'true' : 'false');
    }
    const result = await runPythonScript('simple_recorder.py', args);
    const jsonMatch = result.match(/\{.*\}/s);
    const jsonData = jsonMatch ? JSON.parse(jsonMatch[0]) : { success: false, error: 'no response' };
    if (jsonData.success && !IS_E2E) {
      void schedulePreMeetingNotifications();
    }
    return jsonData;
  } catch (error) {
    sendDebugLog(`Error setting auto-open meetings: ${error.message}`);
    return parsePythonFailureJson(error);
  }
});

ipcMain.handle('set-premeeting-notifications', async (_event, enabled) => {
  try {
    sendDebugLog(`Setting pre-meeting notifications to: ${enabled}`);
    const result = await runPythonScript('simple_recorder.py', ['set-premeeting-notifications', enabled ? 'True' : 'False']);
    const jsonMatch = result.match(/\{.*\}/s);
    const jsonData = jsonMatch
      ? JSON.parse(jsonMatch[0])
      : { success: true, premeeting_notifications_enabled: enabled };

    // Re-arm live instead of waiting for the next periodic re-poll
    // (PREMEETING_RESCHEDULE_MS, 10 minutes): schedulePreMeetingNotifications
    // skips events already inside the lead window ("don't backfire"), so a
    // meeting that starts soon after the user re-enables this toggle could
    // otherwise silently miss its reminder for up to 10 minutes. Same E2E
    // gate as startPreMeetingScheduler() — a spec drives the fire path
    // directly via the show-premeeting-notification test seam, not this
    // live scheduler.
    if (jsonData.success && !IS_E2E) {
      void schedulePreMeetingNotifications();
    }

    return jsonData;
  } catch (error) {
    sendDebugLog(`Error setting pre-meeting notifications: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-launch-on-login', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-launch-on-login'], true);
    const jsonData = JSON.parse(result);
    const state = currentLaunchOnLoginState(jsonData.launch_on_login);
    return { success: true, launch_on_login: state.enabled, supported: state.supported };
  } catch (error) {
    sendDebugLog(`Error getting launch-on-login setting: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Writes run one at a time, so a quick on/off cannot finish out of order and
// leave the entry and the saved setting disagreeing with the last choice.
let launchOnLoginWrites = Promise.resolve();
ipcMain.handle('set-launch-on-login', (_event, enabled) => {
  const run = launchOnLoginWrites.then(() => setLaunchOnLogin(Boolean(enabled)));
  launchOnLoginWrites = run.catch(() => {});
  return run;
});

async function setLaunchOnLogin(enabled) {
  let linuxChanged = false;
  // The setting was not saved after Linux registration changed: undo it, so
  // the entry, the saved setting and the switch keep agreeing.
  const undoLinux = () => {
    if (!linuxChanged) return;
    const error = setLinuxLoginItem(!enabled);
    if (error) sendDebugLog(`[linux-autostart] could not undo: ${error}`);
  };
  try {
    if (!currentLaunchOnLoginState(enabled).supported) {
      return { success: false, error: 'Launch on login is not available in this install' };
    }
    sendDebugLog(`Setting launch-on-login to: ${enabled}`);
    // Linux registers first: a failed write must not leave the saved setting
    // (and the switch) claiming otherwise.
    if (process.platform === 'linux') {
      const error = setLinuxLoginItem(enabled);
      if (error) {
        sendDebugLog(`[linux-autostart] ${error}`);
        return { success: false, error };
      }
      linuxChanged = true;
    }
    const result = await runPythonScript('simple_recorder.py', ['set-launch-on-login', enabled ? 'True' : 'False']);
    const jsonMatch = result.match(/\{.*\}/s);
    const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true, launch_on_login: enabled };
    if (parsed.success) {
      // Apply the OS login item live so the user doesn't need to restart, and
      // re-identify so the launch_on_login super-property reflects the change.
      if (process.platform !== 'linux') applyLoginItemSetting(enabled);
      refreshIdentitySuperProperties();
    } else {
      undoLinux();
    }
    return parsed;
  } catch (error) {
    undoLinux();
    sendDebugLog(`Error setting launch-on-login: ${error.message}`);
    return { success: false, error: error.message };
  }
}

// Language IPC handlers
// AI Provider IPC handlers

// One-time forward-migration of an app-managed credential from its pre-fix
// hardcoded location. Before the getUserDataDir() path fix, the cloud key and
// calendar tokens were written to a hardcoded ~/Library/Application Support
// literal — correct on macOS (so this is a NO-OP there: legacy === current), but
// a bogus dir on Windows. If a user configured cloud/calendar on an older Windows
// build, copy that file forward to the current path so they don't have to
// re-enter. safeStorage/DPAPI is user-scoped (not path-scoped), so the copied
// ciphertext still decrypts. Best-effort + non-destructive (copy, leave legacy).
//
// HARD GUARD: never run under the STENOAI_USER_DATA_DIR e2e override — otherwise
// a test would pull the dev's REAL ~/Library credential into the temp dir.
function migrateLegacyCredentialFile(currentPath, filename) {
  if (process.env.STENOAI_USER_DATA_DIR) return;
  if (fs.existsSync(currentPath)) return;
  const legacy = path.join(os.homedir(), 'Library', 'Application Support', 'stenoai', filename);
  if (legacy === currentPath || !fs.existsSync(legacy)) return;
  try {
    fs.mkdirSync(path.dirname(currentPath), { recursive: true });
    fs.copyFileSync(legacy, currentPath);
    console.log(`Migrated ${filename} forward from the legacy path`);
  } catch (e) {
    console.error(`Legacy ${filename} migration failed (best-effort):`, e.message);
  }
}

function getCloudKeyPath() {
  // Use getUserDataDir() like every other app-managed file (.org-session,
  // .pre-adapter-provider, config.json). The old hardcoded
  // ~/Library/Application Support literal was macOS-only (wrong dir on Windows)
  // and ignored the STENOAI_USER_DATA_DIR e2e override, so the encrypted cloud
  // key escaped test isolation into the real user dir. On real macOS this
  // resolves to the identical path, so existing keys are unaffected.
  return path.join(getUserDataDir(), '.cloud-api-key');
}

// The key of earlier versions: one for every service. cloud-key-store.js moves
// it once to the service selected at the time and removes this file. The copy
// migrateLegacyCredentialFile takes it from stays where it is; the record in
// getCloudKeyStore keeps it from being brought in again.
const legacyCloudKey = {
  exists: () => {
    try {
      migrateLegacyCredentialFile(getCloudKeyPath(), '.cloud-api-key');
      return fs.existsSync(getCloudKeyPath());
    } catch (_) {
      return false;
    }
  },
  read: () => {
    try {
      return getSafeStorage().decryptString(fs.readFileSync(getCloudKeyPath()));
    } catch (error) {
      console.error('Failed to load cloud API key:', error.message);
      return null;
    }
  },
  remove: () => {
    try {
      fs.rmSync(getCloudKeyPath(), { force: true });
    } catch (error) {
      console.error('Failed to remove the earlier cloud API key:', error.message);
    }
  },
};

// One key per cloud service (see cloud-key-store.js), so a change of provider
// or of the custom address never sends a key to a party it was not entered for.
let cloudKeyStore = null;
function getCloudKeyStore() {
  if (!cloudKeyStore) {
    cloudKeyStore = createCloudKeyStore({
      secretStore: createSecretStore({
        dir: path.join(getUserDataDir(), 'cloud-api-keys'),
        safeStorage: getSafeStorage,
      }),
      readTarget: () => readCloudTarget({ fs, configPath: configJsonPath() }),
      legacy: legacyCloudKey,
      record: createEarlierKeyRecord({
        fs,
        path,
        writeFileAtomicSync,
        file: path.join(getUserDataDir(), 'cloud-api-keys', 'earlier-key.json'),
      }),
      // src/config.py leaves this copy when it could not read config.json.
      brokenConfig: () => {
        const copy = `${configJsonPath()}.corrupt`;
        return fs.existsSync(copy) ? fs.readFileSync(copy, 'utf8') : null;
      },
    });
  }
  return cloudKeyStore;
}

// Environment for a backend job that may call the cloud service: its key, and
// which service that key belongs to. The backend reads the provider and the
// address from config.json itself and drops the key when they are no longer
// the ones named here (src/config.py get_cloud_api_key).
function cloudKeyEnv() {
  return getCloudKeyStore().env();
}

function hasCloudApiKey() {
  return getCloudKeyStore().has();
}

// --- OpenAI-compatible ASR (transcription) API key -------------------------
// Mirrors the cloud summariser key exactly: encrypted-at-rest via safeStorage,
// stored under getUserDataDir() (honours STENOAI_USER_DATA_DIR test isolation),
// never written to config.json, and injected into the TRANSCRIPTION subprocess
// env as STENOAI_OAI_API_KEY. This is the security-critical difference from the
// upstream PR, which persisted the key in plaintext config.json.
function getOpenAiAsrKeyPath() {
  return path.join(getUserDataDir(), '.openai-asr-api-key');
}

// Credentials belong to a network origin, not a configurable URL path. URL's
// origin canonicalises scheme, hostname, and the effective port (including
// default-port elision), so equivalent endpoints compare equal while a host,
// scheme, or port change cannot reuse the old bearer token.
function getOpenAiAsrEndpointOrigin() {
  return readOpenAiAsrEndpointSnapshot({
    fs,
    configPath: path.join(getUserDataDir(), 'config.json'),
  })?.origin || null;
}

function isOpenAiAsrKeyCleared() {
  return isEncryptedKeyCleared({ fs, keyPath: getOpenAiAsrKeyPath() });
}

function markOpenAiAsrKeyCleared() {
  return markEncryptedKeyClearedAtomically({
    fs,
    path,
    processId: process.pid,
    now: Date.now(),
    keyPath: getOpenAiAsrKeyPath(),
  });
}

function saveOpenAiAsrKey(key, origin) {
  try {
    if (!origin) throw new Error('OpenAI ASR endpoint is invalid');
    return saveEncryptedKeyAtomically({
      fs,
      path,
      processId: process.pid,
      now: Date.now(),
      keyPath: getOpenAiAsrKeyPath(),
      key,
      origin,
      safeStorage: getSafeStorage(),
    });
  } catch (error) {
    console.error(error.message);
    throw error;
  }
}

function loadOpenAiAsrCredential(origin) {
  try {
    if (isOpenAiAsrKeyCleared()) return null;
    if (!origin) return null;
    const keyPath = getOpenAiAsrKeyPath();
    migrateLegacyCredentialFile(keyPath, '.openai-asr-api-key');
    const key = loadEncryptedKeyForOrigin({ fs, keyPath, origin, safeStorage: getSafeStorage() });
    return key ? { key, origin } : null;
  } catch (error) {
    console.error('Failed to load OpenAI ASR API key:', error.message);
    return null;
  }
}

function loadOpenAiAsrKey(origin) {
  return loadOpenAiAsrCredential(origin)?.key || null;
}

function hasOpenAiAsrKey() {
  const origin = getOpenAiAsrEndpointOrigin();
  return Boolean(origin && loadOpenAiAsrKey(origin));
}

function readLegacyOpenAiAsrCredential() {
  const snapshot = readOpenAiAsrConfigSnapshot({
    fs,
    configPath: path.join(getUserDataDir(), 'config.json'),
  });
  return snapshot === null ? OPENAI_ASR_CONFIG_SNAPSHOT_UNREADABLE : snapshot.legacy;
}

function secureLegacyOpenAiAsrApiKey(legacy = readLegacyOpenAiAsrCredential()) {
  if (legacy === OPENAI_ASR_CONFIG_SNAPSHOT_UNREADABLE) return false;
  if (!legacy || !legacy.key || !legacy.origin) return false;
  const stored = loadOpenAiAsrKey(legacy.origin);
  const action = legacyKeyMigrationAction({
    cleared: isOpenAiAsrKeyCleared(),
    legacyKey: legacy.key,
    storedKey: stored,
  });
  if (action !== 'secure') return action === 'remove-legacy' && Boolean(stored);
  try {
    // Do not remove config.json's value unless encrypt + decrypt both work.
    return saveOpenAiAsrKey(legacy.key, legacy.origin)
      && Boolean(loadOpenAiAsrKey(legacy.origin));
  } catch (_) {
    return false;
  }
}

async function migrateLegacyOpenAiAsrApiKey(legacy = readLegacyOpenAiAsrCredential()) {
  if (legacy === OPENAI_ASR_CONFIG_SNAPSHOT_UNREADABLE) return false;
  if (!legacy) return true;
  const removeLegacyKey = async () => {
    try {
      const raw = await runPythonScript(
        'simple_recorder.py', ['remove-legacy-openai-asr-api-key'], true,
        { STENOAI_OAI_LEGACY_SNAPSHOT_DIGEST: legacy.snapshotDigest },
      );
      return JSON.parse(raw.trim()).success === true;
    } catch (_) {
      // A clear marker remains authoritative, or the encrypted copy is safe;
      // either way the plaintext can be removed on a future retry.
      return false;
    }
  };
  // Invalid raw legacy values must never become encrypted credentials. They
  // still have a raw-digest CAS snapshot, so remove only that exact stale
  // plaintext instead of leaving it in config.json indefinitely.
  if (!legacy.key || !legacy.origin) return removeLegacyKey();

  let stored = loadOpenAiAsrKey(legacy.origin);
  const action = legacyKeyMigrationAction({
    cleared: isOpenAiAsrKeyCleared(),
    legacyKey: legacy.key,
    storedKey: stored,
  });
  if (action === 'none') return false;
  if (action === 'remove-legacy') return removeLegacyKey();
  if (action === 'secure') {
    try {
      if (!saveOpenAiAsrKey(legacy.key, legacy.origin)) return false;
      stored = loadOpenAiAsrKey(legacy.origin);
      if (stored !== legacy.key) return false;
    } catch (_) {
      return false;
    }
  }
  return removeLegacyKey();
}

// Build the env additions a Python AI-driven subprocess needs. Merges
// the encrypted-on-disk cloud key (decrypted only here, never written
// to the env if absent) AND the org adapter URL+JWT when a session
// exists. Either or both may be empty — the Python summariser picks
// the right path based on the configured ai_provider, and we just
// surface whatever's available.
function getAiEnv() {
  const env = { ...cloudKeyEnv() };
  const session = loadOrgSession();
  if (session && session.adapterUrl && session.token && !isJwtExpired(session.token)) {
    env.STENOAI_ADAPTER_URL = session.adapterUrl;
    env.STENOAI_ADAPTER_TOKEN = session.token;
  }
  return env;
}

// A chat answer can take several backend calls and wait for an approval in
// between. The backend refuses the next call when another AI provider (or
// remote Ollama server) is configured by then (src/chat_query.py
// require_same_provider), so a question asked of a local model, with the notes
// and files in it, does not go to a cloud service chosen meanwhile.
function getChatEnv() {
  // With a second try, like the backend's own read: taking a file that is busy
  // for a moment for "local" would get the question refused.
  const cfg = readConfigFileAtLaunch(configJsonPath()) || {};
  const aiEnv = getAiEnv();
  return getBackendEnv({ ...aiEnv, ...chatProviderEnv(cfg, aiEnv) });
}

function getBackendEnv(extra = {}) {
  return { ...withoutBackendCredentials(require('process').env), ...extra };
}

// Env additions a transcription subprocess needs. Only when openai-asr is the
// configured engine, decrypt its key from safeStorage and surface its
// endpoint-bound credential snapshot to Python atomically.
function getTranscriptionEnv() {
  const env = {};
  if (loadTranscriptionEngine() !== 'openai-asr') return env;
  // A legacy plaintext key must be secured before this first cloud job. The
  // deletion itself is async (via the locked Python config writer), but this
  // sync path can safely use the encrypted copy immediately.
  const configSnapshot = readOpenAiAsrConfigSnapshot({
    fs,
    configPath: path.join(getUserDataDir(), 'config.json'),
  });
  // Endpoint, origin, and any legacy credential come from one direct config
  // read. Do not let the asynchronous cleanup read a replacement endpoint.
  const legacy = configSnapshot === null
    ? OPENAI_ASR_CONFIG_SNAPSHOT_UNREADABLE
    : configSnapshot.legacy;
  secureLegacyOpenAiAsrApiKey(legacy);
  void migrateLegacyOpenAiAsrApiKey(legacy);
  const endpoint = configSnapshot?.endpoint || null;
  const credential = endpoint ? loadOpenAiAsrCredential(endpoint.origin) : null;
  if (credential) {
    env.STENOAI_OAI_API_KEY = credential.key;
    env.STENOAI_OAI_API_ORIGIN = credential.origin;
    // This WHATWG-canonical ASCII URL and the origin above come from one
    // config snapshot. Python validates it again without re-reading a mutable
    // endpoint while the bearer credential is in scope.
    env.STENOAI_OAI_API_URL = endpoint.apiUrl;
  }
  return env;
}

// Read the Python-side ai_provider config so we can react to it on sign-in
// / sign-out events. Returns 'local' on any error so an unreadable config
// can't accidentally keep us in 'adapter' mode after logout.
async function readAiProvider() {
  try {
    const raw = await runPythonScript('simple_recorder.py', ['get-ai-provider'], true);
    const data = JSON.parse(raw.trim());
    return typeof data.ai_provider === 'string' ? data.ai_provider : 'local';
  } catch (e) {
    sendDebugLog(`readAiProvider failed, treating as 'local': ${e.message}`);
    return 'local';
  }
}

// Tiny on-disk marker so the auto-switch can remember which provider
// the user was on before we flipped them to 'adapter'. Restored on
// sign-out so a user previously on 'cloud' goes back to 'cloud' rather
// than getting silently downgraded to 'local'. Cleared whenever the
// user manually picks a non-adapter provider — at that point there's
// no longer a stale value to restore to.
function getPreAdapterProviderPath() {
  return path.join(getUserDataDir(), '.pre-adapter-provider');
}

function loadPreAdapterProvider() {
  try {
    const p = getPreAdapterProviderPath();
    if (!fs.existsSync(p)) return null;
    const value = fs.readFileSync(p, 'utf8').trim();
    return value || null;
  } catch (_) {
    return null;
  }
}

function savePreAdapterProvider(provider) {
  try {
    const p = getPreAdapterProviderPath();
    if (!fs.existsSync(path.dirname(p))) fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, String(provider || ''));
  } catch (e) {
    sendDebugLog(`savePreAdapterProvider failed: ${e.message}`);
  }
}

function clearPreAdapterProvider() {
  try {
    const p = getPreAdapterProviderPath();
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {}
}

// Bidirectional reconciliation between the org session and the Python-side
// ai_provider. Hard-lock policy: while a valid org session exists the
// provider must be 'adapter' — the adapter brokers AI for org users
// (zero-config was the customer ask), and any drift (a wiped config.json,
// a hand edit, a CLI call) self-heals on the next check. The reverse
// direction keeps the old stale-adapter recovery: config says 'adapter'
// but the session file is genuinely gone → restore the remembered
// pre-adapter provider so the next AI call doesn't die with "adapter not
// configured".
//
// A safeStorage decrypt failure (locked keychain right after wake, denied
// prompt) is transient and changes NOTHING — acting on it is how signed-in
// users used to end up silently summarising on local llama. Expired-but-
// present sessions are also left alone here: expiry is owned by org-status
// and adapterFetch's 401 path (clear session + restore provider), and
// acting on it from two places would race.
//
// Serialized, not merely coalesced: every provider-state mutation (this
// reconcile AND the sign-out restore) runs through one queue, so a sign-out's
// restore can never interleave with an in-flight reconcile's write — the
// race that could strand ai_provider='adapter' with no session, or clobber
// the restore marker. Late callers get a FRESH run that starts after the
// previous one finishes, so a sign-in that lands while a pre-sign-in run is
// in flight still gets post-sign-in truth.
let providerStateQueue = Promise.resolve();
function enqueueProviderStateOp(op) {
  const run = providerStateQueue.then(op);
  // Keep the chain alive whether the op resolves or rejects.
  providerStateQueue = run.then(() => undefined, () => undefined);
  return run;
}

// Bumped whenever the org session file changes (save or clear) so a queued
// reconcile can detect that the session it read mid-run is no longer
// current and abort its write instead of acting on stale state.
let orgSessionGeneration = 0;

// Start of the current decrypt-failure streak (null while reads succeed or
// no session file exists). Distinguishes a transiently locked keychain
// (seconds-to-minutes after boot/wake) from a session that will never
// decrypt again (corrupt file, lost keychain entry after an OS reinstall) —
// the org-lock gate fails closed only inside this grace window, so a
// permanently unreadable session can't lock the user out of provider
// changes forever.
let orgSessionDecryptFailingSince = null;
const DECRYPT_FAILURE_GRACE_MS = 10 * 60 * 1000;

// Memo of the last reconcile that confirmed session/provider consistency.
// org-status is refetched on focus/mount by the sidebar; without this every
// refetch would spawn a Python subprocess (~100-300ms PyInstaller startup)
// for a no-op check. The memoed fast path returns null ("nothing to
// change") so callers never patch their response from a possibly-stale memo.
let lastConsistentCheck = { generation: -1, at: 0 };
const RECONCILE_CONSISTENT_TTL_MS = 30_000;

function reconcileAiProviderWithOrgSession(opts = {}) {
  const { knownProvider } = opts;
  const memoFresh = () =>
    lastConsistentCheck.generation === orgSessionGeneration &&
    Date.now() - lastConsistentCheck.at < RECONCILE_CONSISTENT_TTL_MS;
  let bypassMemo = false;
  if (memoFresh()) {
    if (knownProvider === undefined) return Promise.resolve(null);
    // The caller just read the provider from disk (get-ai-provider passes
    // its own response in). Cross-check it against the session file — a
    // sync read, no subprocess — so external drift inside the memo's TTL
    // (terminal CLI call, hand-edited config) is caught immediately
    // instead of after the memo expires.
    const { exists, decryptFailed } = loadOrgSessionEx();
    const consistent = decryptFailed
      ? true // transient — never act on it
      : exists
        ? knownProvider === 'adapter'
        : knownProvider !== 'adapter';
    if (consistent) return Promise.resolve(null);
    bypassMemo = true;
  }
  return enqueueProviderStateOp(async () => {
    // Re-check the memo now that we actually run: a burst of callers with a
    // cold memo enqueues several runs, and by the time the later ones
    // execute, the first has already confirmed consistency — skip their
    // subprocess spawns instead of repeating the full check serially.
    // Skipped when this run was enqueued BECAUSE of a memo-contradicting
    // drift observation — that drift still needs repairing.
    if (!bypassMemo && memoFresh()) {
      return null;
    }
    const genAtRead = orgSessionGeneration;
    const { session, exists, decryptFailed } = loadOrgSessionEx();
    if (decryptFailed) return null; // transient — never act on it
    const current = await readAiProvider();
    const sessionValid = Boolean(
      session && session.adapterUrl && session.token && !isJwtExpired(session.token)
    );
    if (sessionValid && current !== 'adapter') {
      if (orgSessionGeneration !== genAtRead) {
        sendDebugLog('Org lock: session changed mid-reconcile; aborting relock');
        return null;
      }
      // Seed the restore marker only when none exists: in a drift repair
      // `current` may be a wiped-to-default 'local' while the marker still
      // holds the user's true pre-sign-in choice (e.g. 'cloud').
      const hadMarker = loadPreAdapterProvider() !== null;
      if (!hadMarker) savePreAdapterProvider(current);
      sendDebugLog(`Org lock: switching ai_provider from ${current} to adapter (org session active)`);
      try {
        const out = await runPythonScript('simple_recorder.py', ['set-ai-provider', 'adapter']);
        // The CLI prints {"success": false} with exit 0 on a failed config
        // save — surface that as a failure too, not just spawn errors.
        const jsonMatch = out.match(/\{.*\}/s);
        if (jsonMatch && JSON.parse(jsonMatch[0]).success === false) {
          throw new Error('set-ai-provider reported a failed config save');
        }
      } catch (e) {
        sendDebugLog(`Org lock: switch to adapter failed: ${e.message}`);
        // Don't leave a marker WE created if the switch never landed; a
        // pre-existing marker stays — it still describes the user's choice.
        if (!hadMarker) clearPreAdapterProvider();
        return await readAiProvider();
      }
      const settled = await readAiProvider();
      if (orgSessionGeneration === genAtRead && settled === 'adapter') {
        lastConsistentCheck = { generation: orgSessionGeneration, at: Date.now() };
      }
      return settled;
    }
    if (!exists && current === 'adapter') {
      if (orgSessionGeneration !== genAtRead) return null;
      sendDebugLog('Org lock: ai_provider=adapter but no org session backing it; restoring pre-adapter provider');
      // Direct call, not the queued wrapper — we already hold the queue.
      await doRestorePreAdapterProvider();
      return await readAiProvider();
    }
    if (orgSessionGeneration === genAtRead) {
      lastConsistentCheck = { generation: orgSessionGeneration, at: Date.now() };
    }
    return current;
  });
}

// Wired into the org sign-in flows (password + Google SSO). Kept as a named
// wrapper so the call sites read as intent; the reconcile does the work.
async function autoSwitchToAdapterOnSignIn() {
  await reconcileAiProviderWithOrgSession();
}

// On sign-out (or stale-session clear), restore the pre-adapter provider
// if we still have it. Falls back to 'local' if the marker is missing
// (e.g. user manually switched to adapter without coming via auto-switch).
// Serialized on the same queue as the reconcile so the two state machines
// can't interleave; doRestorePreAdapterProvider is the unqueued body, used
// by the reconcile when it already holds the queue.
function restorePreAdapterProvider() {
  return enqueueProviderStateOp(doRestorePreAdapterProvider);
}

async function doRestorePreAdapterProvider() {
  lastConsistentCheck = { generation: -1, at: 0 }; // state is changing
  const current = await readAiProvider();
  if (current !== 'adapter') {
    clearPreAdapterProvider(); // tidy: if not on adapter, the marker is stale
    return;
  }
  const restored = loadPreAdapterProvider() || 'local';
  sendDebugLog(`Org sign-out: restoring ai_provider from adapter to ${restored}`);
  let restoreLanded = true;
  try {
    const out = await runPythonScript('simple_recorder.py', ['set-ai-provider', restored]);
    // The CLI prints {"success": false} with exit 0 on a failed config
    // save — treat that as a failure, same as the relock path does.
    const jsonMatch = out.match(/\{.*\}/s);
    if (jsonMatch && JSON.parse(jsonMatch[0]).success === false) {
      throw new Error('set-ai-provider reported a failed config save');
    }
  } catch (e) {
    restoreLanded = false;
    sendDebugLog(`restore to ${restored} failed: ${e.message}`);
  }
  // Keep the marker when the restore didn't land — it's the only record
  // of the user's pre-adapter choice, and a later retry needs it.
  if (restoreLanded) clearPreAdapterProvider();
}

ipcMain.handle('get-ai-provider', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-ai-provider'], true);
    const jsonData = JSON.parse(result.trim());
    // Override cloud_api_key_set with safeStorage check
    jsonData.cloud_api_key_set = hasCloudApiKey();

    // Reconcile the provider with org-session reality before answering, so
    // the renderer's first paint already reflects a working provider:
    //  - valid session but provider drifted (wiped config, hand edit, CLI
    //    call) → relock to 'adapter' (hard-lock policy)
    //  - provider says 'adapter' but the session file is gone (manually
    //    deleted, crashed mid-sign-out) → restore the pre-adapter provider
    // Decrypt failures (locked keychain) deliberately change nothing. The
    // reconcile re-reads the provider from disk after any write, so the
    // patched response never diverges from what Python persisted.
    try {
      // knownProvider lets the reconcile detect drift even inside its
      // consistency-memo window — this handler already paid for a fresh
      // disk read, so the cross-check costs nothing.
      const reconciled = await reconcileAiProviderWithOrgSession({
        knownProvider: jsonData.ai_provider,
      });
      if (reconciled && reconciled !== jsonData.ai_provider) {
        jsonData.ai_provider = reconciled;
      }
    } catch (e) {
      sendDebugLog(`AI provider reconcile failed: ${e.message}`);
      // Return the unreconciled value — pre-fix behaviour, not a regression.
    }

    return { success: true, ...jsonData };
  } catch (error) {
    sendDebugLog(`Error getting AI provider: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-ai-provider', async (event, provider) => {
  try {
    sendDebugLog(`Setting AI provider to: ${provider}`);
    // Queued so a manual write can't interleave with an in-flight
    // reconcile or sign-out restore (last-writer-wins races on the same
    // config value); the org-lock gate is evaluated inside the op so it
    // sees post-queue session state.
    const result = await enqueueProviderStateOp(async () => {
      if (provider !== 'adapter') {
        // Hard lock: while a valid org session exists the provider is
        // managed by the organisation. The Settings picker is disabled
        // too — this backstops any other IPC caller and future UI paths,
        // and it leaves the restore marker untouched. Fail closed on a
        // decrypt failure (locked keychain): the user IS signed in, the
        // session is just transiently unreadable, and letting the switch
        // through would have the next reconcile fight them.
        const { session, decryptFailed } = loadOrgSessionEx();
        const sessionValid = Boolean(
          session && session.adapterUrl && session.token && !isJwtExpired(session.token)
        );
        // Fail closed on decrypt failure only inside the grace window — a
        // streak that has lasted longer than a keychain-unlock plausibly
        // can means the session will never decrypt again, and rejecting
        // forever would dead-end the user.
        const decryptRecentlyFailed =
          decryptFailed &&
          orgSessionDecryptFailingSince !== null &&
          Date.now() - orgSessionDecryptFailingSince < DECRYPT_FAILURE_GRACE_MS;
        if (decryptFailed && !decryptRecentlyFailed) {
          sendDebugLog(`Org lock: allowing set-ai-provider ${provider} — session unreadable for >${DECRYPT_FAILURE_GRACE_MS / 60000}min, treating as dead`);
        }
        if (sessionValid || decryptRecentlyFailed) {
          sendDebugLog(`Org lock: rejecting set-ai-provider ${provider} (${decryptFailed ? 'session unreadable' : 'org session active'})`);
          return {
            success: false,
            managedByOrg: true,
            error: 'AI provider is managed by your organisation while you are signed in.',
          };
        }
        // A manual switch away from 'adapter' invalidates the pre-adapter
        // marker — without this, a user who auto-switched on sign-in and
        // then manually moved to a different provider would still be
        // restored to the stale "before adapter" value on sign-out.
        clearPreAdapterProvider();
      }
      // Provider state is changing under the memo's feet.
      lastConsistentCheck = { generation: -1, at: 0 };
      const result = await runPythonScript('simple_recorder.py', ['set-ai-provider', provider]);
      const jsonMatch = result.match(/\{.*\}/s);
      if (jsonMatch) return JSON.parse(jsonMatch[0]);
      return { success: true, ai_provider: provider };
    });
    if (result && result.success !== false) refreshIdentitySuperProperties();
    return result;
  } catch (error) {
    sendDebugLog(`Error setting AI provider: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-remote-ollama-url', async (event, url) => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['set-remote-ollama-url', url]);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// `provider` is the service the address was typed for ('custom' or 'litellm'):
// each keeps its own, whatever is selected by the time this runs.
ipcMain.handle('set-cloud-api-url', async (event, url, provider) => {
  try {
    // While config.json still names the service the earlier single key is for.
    getCloudKeyStore().decideEarlierKeyOwner();
    const result = await runPythonScript('simple_recorder.py', [
      'set-cloud-api-url',
      ...(provider === 'custom' || provider === 'litellm' ? ['--provider', provider] : []),
      '--',
      url,
    ]);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// `service` is the provider and custom address the window showed while the key
// was typed; the store refuses the key when another one is configured by now.
ipcMain.handle('set-cloud-api-key', async (event, key, service) => {
  try {
    const result = getCloudKeyStore().save(key, service);
    if (!result.success) return { ...result, cloud_api_key_set: hasCloudApiKey() };
    trackEvent(key ? 'ai_key_added' : 'ai_key_removed');
    return { success: true, cloud_api_key_set: Boolean(key) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-cloud-provider', async (event, provider) => {
  try {
    getCloudKeyStore().decideEarlierKeyOwner();
    const result = await runPythonScript('simple_recorder.py', ['set-cloud-provider', provider]);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-cloud-model', async (event, model, provider) => {
  try {
    const result = await runPythonScript('simple_recorder.py', [
      'set-cloud-model',
      ...(provider === 'litellm' || provider === 'openrouter' ? ['--provider', provider] : []),
      '--',
      model,
    ]);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-bedrock-region', async (event, region) => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['set-bedrock-region', region]);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('set-bedrock-inference-profile', async (event, profile) => {
  try {
    // Click's required=False + default='' lets us clear the field by passing
    // the empty string; pass through as a single positional arg.
    const result = await runPythonScript(
      'simple_recorder.py',
      ['set-bedrock-inference-profile', profile || ''],
    );
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Setup runs its connection tests one after another, so one that never answers
// (an endpoint that takes the connection and says nothing, an address whose
// packets go nowhere) would hold up every later one. The provider clients wait
// far longer on their own (minutes, with retries).
const CONNECTION_TEST_TIMEOUT_MS = 45_000;

function connectionTestFailure(error) {
  if (error?.timedOut) return { success: false, error: 'The connection test timed out.', error_code: 'network' };
  return { success: false, error: error.message };
}

ipcMain.handle('test-remote-ollama', async (event, url) => {
  try {
    sendDebugLog(`Testing remote Ollama at: ${url}`);
    const result = await runPythonScript('simple_recorder.py', ['test-remote-ollama', url], false, {}, null, CONNECTION_TEST_TIMEOUT_MS);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: false, error: 'No response' };
  } catch (error) {
    sendDebugLog(`Remote Ollama test failed: ${error.message}`);
    return connectionTestFailure(error);
  }
});

ipcMain.handle('test-cloud-api', async () => {
  try {
    sendDebugLog('Testing cloud API connection...');
    const env = cloudKeyEnv();
    const result = await runPythonScript('simple_recorder.py', ['test-cloud-api'], false, env, null, CONNECTION_TEST_TIMEOUT_MS);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: false, error: 'No response' };
  } catch (error) {
    sendDebugLog(`Cloud API test failed: ${error.message}`);
    return connectionTestFailure(error);
  }
});

// LiteLLM model picker: GET <gateway>/v1/models, sent to the configured
// gateway only, with the virtual key (when one is stored) as the bearer.
ipcMain.handle('list-cloud-models', async () => {
  try {
    const env = cloudKeyEnv();
    const result = await runPythonScript('simple_recorder.py', ['list-cloud-models'], false, env);
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: false, error: 'No response' };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Whether the chosen storage folder is there (StorageUnreachableNotice in the
// renderer asks on launch and whenever the window comes back to the front).
// Asked on every focus, so it does not block the main process on a share
// that does not answer (fs.promises, not statSync).
// A share that does not answer holds its stat calls in libuv's small thread
// pool (four threads), so one probe runs at a time and asks the folder itself
// first: a share that hangs holds one thread, not all four. One that takes
// too long counts as not reachable; the next focus asks again once that call
// is back.
const STORAGE_PROBE_TIMEOUT_MS = 5000;
let storageProbe = null;
function probeStorageLocation(base) {
  if (storageProbe?.base === base) return storageProbe.result;
  const isDir = (p) => fs.promises.stat(p).then((st) => st.isDirectory(), () => false);
  const probe = isDir(base).then((there) => there
    && Promise.all(['recordings', 'transcripts', 'output'].map((sub) => isDir(path.join(base, sub))))
      .then((subs) => subs.some(Boolean)));
  const entry = { base, result: null };
  let timer;
  entry.result = Promise.race([probe, new Promise((resolve) => { timer = setTimeout(() => resolve(false), STORAGE_PROBE_TIMEOUT_MS); })])
    .finally(() => clearTimeout(timer));
  storageProbe = entry;
  // Kept until the stat calls themselves are back, not just the timeout.
  probe.finally(() => { if (storageProbe === entry) storageProbe = null; });
  return entry.result;
}

ipcMain.handle('get-storage-status', async () => {
  const base = _cachedCustomStoragePath;
  if (!base || process.env.STENOAI_USER_DATA_DIR) return { success: true, reachable: true, path: base || null };
  return { success: true, reachable: await probeStorageLocation(base), path: base };
});

ipcMain.handle('get-recordings-dir', async () => {
  try {
    // Get recordings directory from Python config
    const result = await runPythonScript('simple_recorder.py', ['get-storage-path'], true);
    const jsonData = JSON.parse(result.trim());

    let recordingsDir;
    if (jsonData.storage_path && !process.env.STENOAI_USER_DATA_DIR) {
      recordingsDir = path.join(jsonData.storage_path, 'recordings');
    } else {
      // getUserDataDir() resolves the per-OS data dir when packaged (Windows
      // %APPDATA%; identical on macOS) AND honors STENOAI_USER_DATA_DIR (the
      // e2e temp dir). The old hardcoded REPO/recordings dev branch disagreed
      // with the frozen backend (which writes under ~/Library even in dev),
      // breaking import-collision dedup in `npm start` (#233). The override
      // guard mirrors get_data_dirs() precedence (config.py): e2e isolation
      // beats custom storage. Mirrors resolveRecordingsDir().
      recordingsDir = path.join(getUserDataDir(), 'recordings');
    }

    // Ensure directory exists, unless it is on a chosen storage folder that
    // is not there (see unreachableStorageLocation).
    if (jsonData.storage_path && !process.env.STENOAI_USER_DATA_DIR) {
      const gone = unreachableStorageLocation(jsonData.storage_path);
      if (gone) return { success: false, error: new StorageUnreachableError(gone).message, unreachable: true };
    }
    if (!fs.existsSync(recordingsDir)) {
      fs.mkdirSync(recordingsDir, { recursive: true });
    }

    return { success: true, path: recordingsDir };
  } catch (error) {
    sendDebugLog(`Error getting recordings dir: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Renderer-driven system audio capture streams its WebM/Opus blob into the
// same recordings/ folder the mic path uses, written INCREMENTALLY as each
// MediaRecorder timeslice arrives rather than buffered in renderer memory
// until stop. A crash / force-quit then leaves a valid WebM prefix on disk
// (the container is streamable, so ffmpeg decodes a truncated file) instead
// of losing the whole recording. Keeping both capture paths in one folder
// means `keep_recordings` semantics + cleanup are symmetric, and users have
// a single canonical place to find saved audio.
//
// Only one recording is active at a time (the renderer serialises starts via
// activeRef/startTokenRef), so the open file is keyed on a single module-level
// WriteStream rather than threading a handle through every IPC. open() also
// reclaims a stream left over from an abnormal prior teardown (renderer reload
// mid-capture) so a stale fd can't outlive its recording.
let activeSysAudioWriteStream = null;
let activeSysAudioFilePath = null;
let activeSysAudioFileRecordingId = null;
// The last file close-system-audio-file finished, and its recording.
let lastClosedSysAudio = null;
let activeSysAudioBytesWritten = 0;
// Deterministic summary-file path for the current recording, derived from the
// audio filename at open. Kept separate from activeSysAudioFilePath (which the
// renderer's close nulls) so stop-recording-ui can still write the instant-stop
// placeholder even if close raced ahead. Reset at the next open.
let activeSysAudioSummaryFile = null;

ipcMain.handle('open-system-audio-file', async (_event, sessionName, recordingId) => {
  try {
    const currentId = recordingRuntimeState.startedAtMs
      ? String(recordingRuntimeState.startedAtMs) : null;
    if (recordingId && (!systemAudioRecordingActive || recordingId !== currentId)) {
      return { success: false, error: 'Recording is no longer active' };
    }
    // Reclaim a stream left open by a prior recording that never cleanly
    // stopped (e.g. a renderer reload mid-capture). End (flush) it and leave
    // its partial file on disk under recordings/ — abandoned rather than
    // processed, since no clean stop handed it to the queue.
    if (activeSysAudioWriteStream) {
      sendDebugLog(`[sysaudio] abandoning unclosed prior recording ${withoutRecordingName(activeSysAudioFilePath)}`);
      try { activeSysAudioWriteStream.end(); } catch (_) { /* already ended */ }
      activeSysAudioWriteStream = null;
      activeSysAudioFilePath = null;
      activeSysAudioFileRecordingId = null;
      activeSysAudioSummaryFile = null;
    }
    const dir = resolveRecordingsDir();
    const safeName = String(sessionName || 'Note').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    const filename = `sysaudio-${Date.now()}-${safeName}.webm`;
    const filePath = path.join(dir, filename);
    const stream = fs.createWriteStream(filePath);
    // Attach an 'error' listener at creation time. A WriteStream that emits
    // 'error' with no listener re-throws as an uncaught exception and would
    // crash the main process (and the in-progress recording) — e.g. on ENOSPC
    // mid-write. Instead, log and drop the stream so subsequent append/close
    // report a clean failure rather than taking the app down.
    stream.on('error', (err) => {
      sendDebugLog(`[sysaudio] write stream error: ${err.message}`);
      if (activeSysAudioWriteStream === stream) {
        activeSysAudioWriteStream = null;
        activeSysAudioFilePath = null;
        activeSysAudioFileRecordingId = null;
        activeSysAudioBytesWritten = 0;
      }
    });
    activeSysAudioWriteStream = stream;
    activeSysAudioFilePath = filePath;
    activeSysAudioFileRecordingId = recordingId || null;
    activeSysAudioSummaryFile = summaryFileForAudio(filePath);
    // Until a run writes its note, this recording waits for processing; the
    // next launch shows it if the app goes first (pending-recordings.js).
    pendingRecordings.markPending(filePath, {
      sessionName: sessionName || 'Note',
      appendTo: currentRecordingAppendTarget || null,
    });
    callerId?.recordingStarted(noteStem(currentRecordingAppendTarget || filePath));
    activeSysAudioBytesWritten = 0;
    sendDebugLog(`[sysaudio] opened ${withoutRecordingName(filename)} for incremental write`);
    return { success: true, filePath };
  } catch (error) {
    sendDebugLog(`Error opening system audio file: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('append-system-audio-chunk', async (_event, payload, recordingId) => {
  try {
    if (recordingId && recordingId !== activeSysAudioFileRecordingId) {
      return { success: false, error: 'Recording file belongs to another session' };
    }
    if (!activeSysAudioWriteStream) {
      return { success: false, error: 'No open system audio file' };
    }
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    // Await the write callback so a disk-write failure (ENOSPC, EIO) is
    // reported as a failed append rather than acked as success — the renderer
    // checks this envelope to know the on-disk file is truncated. Ordering is
    // preserved because the renderer chains its appends (each awaits the prior
    // round-trip) and the WriteStream is FIFO.
    const stream = activeSysAudioWriteStream;
    await new Promise((resolve, reject) => {
      stream.write(buf, (err) => (err ? reject(err) : resolve()));
    });
    // Only credit the byte count if this is still the active stream — a
    // concurrent open() could have rotated it during the await, and crediting
    // a rotated-in recording with this chunk's size would corrupt its
    // empty-file accounting. If rotated, the write landed on an abandoned
    // stream, so report failure rather than a false success.
    if (activeSysAudioWriteStream !== stream) {
      return { success: false, error: 'Recording rotated during write' };
    }
    activeSysAudioBytesWritten += buf.length;
    return { success: true };
  } catch (error) {
    sendDebugLog(`Error appending system audio chunk: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('close-system-audio-file', async (_event, recordingId) => {
  if (recordingId && recordingId !== activeSysAudioFileRecordingId) {
    return { success: false, error: 'Recording file belongs to another session' };
  }
  const stream = activeSysAudioWriteStream;
  const filePath = activeSysAudioFilePath;
  const bytesWritten = activeSysAudioBytesWritten;
  lastClosedSysAudio = filePath ? { filePath, recordingId: activeSysAudioFileRecordingId } : null;
  activeSysAudioWriteStream = null;
  activeSysAudioFilePath = null;
  activeSysAudioFileRecordingId = null;
  activeSysAudioBytesWritten = 0;
  callerId?.recordingStopped(); // no-op if stop-recording-ui already said so
  if (!stream) {
    return { success: false, error: 'No open system audio file' };
  }
  try {
    await new Promise((resolve, reject) => {
      stream.on('error', reject);
      stream.end(resolve);
    });
    // A zero-byte file means no audio was captured (immediate stop, or a
    // failed start that still opened the file). Remove it rather than queue an
    // empty recording or leave a stray .webm, and report no usable file.
    if (bytesWritten === 0) {
      try { fs.unlinkSync(filePath); } catch (_) { /* */ }
      pendingRecordings.clearPending(filePath);
      sendDebugLog(`[sysaudio] closed empty recording, removed ${withoutRecordingName(filePath)}`);
      return { success: false, error: 'Empty recording (no audio captured)' };
    }
    sendDebugLog(`[sysaudio] closed ${withoutRecordingName(filePath)} (${bytesWritten} bytes)`);
    return { success: true, filePath };
  } catch (error) {
    sendDebugLog(`Error closing system audio file: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// Linux system-audio loopback — spawns pw-record and streams raw PCM to the
// renderer instead of going through Chromium's capture path (see
// ./linux-loopback.js for why). Module-level, like activeSysAudioWriteStream.
let activeLinuxLoopback = null;
let lastLinuxLoopbackId = 0;

// Serialises start/stop — see createSerialQueue in ./linux-loopback.js for why.
const queueLinuxLoopback = createSerialQueue();

ipcMain.handle('start-linux-loopback', (_event, { followsCall = false } = {}) => queueLinuxLoopback(async () => {
  try {
    // Reclaim an unstopped prior capture, same as open-system-audio-file above
    // — and not a rare race: a renderer reload remounts useSystemAudioCapture
    // with a fresh activeRef, which restarts capture off main's still-
    // 'recording' status. Leaving the old process running would feed the
    // renderer's new subscription both streams interleaved, and stop-linux-
    // loopback only knows the newer one.
    if (activeLinuxLoopback) {
      const prior = activeLinuxLoopback;
      activeLinuxLoopback = null;
      sendDebugLog('[linux-loopback] abandoning unstopped prior capture');
      prior.stdout.removeAllListeners('data');
      closeSilentCallNotice();
      await prior.stop();
    }
    const recordingId = recordingRuntimeState.startedAtMs;
    const isRecording = () => systemAudioRecordingActive && recordingRuntimeState.startedAtMs === recordingId;
    const capture = await startLoopbackCapture({
      onError: (err) => sendDebugLog(`[linux-loopback] capture error: ${err.message}`),
      onLog: (text) => sendDebugLog(`[linux-loopback] ${text}`),
      onCallMicrophone: (label) => mainWindow?.webContents.send('call-microphone', label),
      onSilentCall: () => showSilentCallNotice(isRecording),
      isPaused: () => !isRecording() || recordingRuntimeState.isPaused,
      isOwn: isOwnLinuxAudioStream,
      followsCall: followsCall === true,
    });
    // Chunks of any size: the renderer cuts them into equal blocks.
    capture.stdout.on('data', (chunk) => mainWindow?.webContents.send('linux-loopback-chunk', chunk));
    capture.proc.on('exit', (code, signal) => {
      // stop() clears the ref before killing, so reaching here still-referenced
      // means pw-record died on its own. Tell the renderer — otherwise the
      // recording continues with a dead system channel and no warning.
      if (activeLinuxLoopback?.proc === capture.proc) {
        sendDebugLog(`[linux-loopback] pw-record exited unexpectedly (code=${code}, signal=${signal})`);
        activeLinuxLoopback = null;
        closeSilentCallNotice();
        mainWindow?.webContents.send('linux-loopback-ended', { code, signal });
      }
    });
    capture.id = ++lastLinuxLoopbackId;
    activeLinuxLoopback = capture;
    sendDebugLog(`[linux-loopback] capturing from ${capture.target}`);
    return { success: true, id: capture.id, sampleRate: capture.sampleRate, channels: capture.channels };
  } catch (error) {
    sendDebugLog(`[linux-loopback] start failed: ${error.message}`);
    return { success: false, error: error.message };
  }
}));

// With an id, stops only that capture: a recording stopped while its own start
// was still running asks late, when the next recording's capture may be active.
// The start above has already reclaimed the older one by then.
function stopActiveLinuxLoopback(id) {
  return queueLinuxLoopback(async () => {
    if (id != null && activeLinuxLoopback?.id !== id) return { success: true };
    const capture = activeLinuxLoopback;
    activeLinuxLoopback = null;
    if (!capture) return { success: true };
    capture.stdout.removeAllListeners('data');
    closeSilentCallNotice();
    await capture.stop();
    sendDebugLog('[linux-loopback] stopped');
    return { success: true };
  });
}

ipcMain.handle('stop-linux-loopback', (_event, id) => stopActiveLinuxLoopback(id));

ipcMain.handle('get-call-microphone', async () => {
  try {
    return { success: true, label: await getCallMicrophone(isOwnLinuxAudioStream) };
  } catch (error) {
    sendDebugLog(`[microphone] could not look for the call's microphone: ${error.message}`);
    return { success: false, error: error.message };
  }
});

// A failed renderer-side capture (mic permission denied, no audio device)
// would otherwise be silent — the optimistic "recording" pill is dropped via
// system-audio-recording-state, but the user gets no reason. Surface a native
// notification so a failed start is visible. Not gated on the notifications
// toggle: that governs routine note-ready/silence notices, whereas this is an
// error the user needs to see to know their recording didn't start.
// The one refusal whose cause the person can act on. The toast cuts a line off
// after about 35 characters.
const STORAGE_CHANGING_NOTICE = ['Try recording again in a moment', 'Storage location is changing'];
const SOURCES_LOST_NOTICE = ['System audio lost, no microphone', 'Recording stopped'];

function showRecordingFailedNotification(body, title = 'Steno') {
  try {
    if (!Notification.isSupported()) return;
    const notif = new Notification({
      title,
      body: body || "Recording couldn't start.",
      iconType: 'alert',
    });
    notif.on('click', () => exposeMainWindow());
    notif.show();
  } catch (error) {
    console.error('Failed to show recording-failed notification:', error.message);
  }
}

ipcMain.on('recording-capture-error', (_event, message, name, phase) => {
  // The raw text stays in the debug log, where it is what a diagnosis needs —
  // and ONLY there. What reaches the notification is prose built from the
  // error's name and the caller's phase; see buildCaptureErrorBody for why the
  // message itself is never consulted.
  sendDebugLog(`[sysaudio] capture error (${phase || 'start'}): ${name ? `${name}: ` : ''}${message}`);
  if ((phase || 'start') === 'start') {
    clearWindowsMeetingRecording();
    // Capture failed to start a recording main had accepted; never a capture
    // flap ('ongoing' covers those). Drop its pending auto-record announcement,
    // and the session name the start set: it names no recording now, and
    // requestAutoRecord's guard (#566) would otherwise refuse every later
    // detection until the next recording replaced it.
    //
    // 'request' is different: start-recording-ui itself refused the start (a
    // recording was already running) or failed and cleaned up after itself.
    // Either way main's state is already right, and after a refusal it belongs
    // to the recording that is still running, so it is left alone.
    autoStarts.startFailed();
    if (!currentRecordingProcess) currentRecordingSessionName = null;
    if (autoStartedSession?.recording) clearAutoStartedSession();
  }
  if (phase === 'request' && message === STORAGE_CHANGING_ERROR) {
    showRecordingFailedNotification(...STORAGE_CHANGING_NOTICE);
    return;
  }
  if (phase === 'sources-lost') {
    showRecordingFailedNotification(...SOURCES_LOST_NOTICE);
    return;
  }
  showRecordingFailedNotification(buildCaptureErrorBody({ name, phase }));
});

// Persisted, unlike sendDebugLog's lines: a recording that lost system audio is
// usually noticed long after the app was closed (#694).
ipcMain.on('recording-loopback-status', (_event, message) => {
  sendDebugLog(`[sysaudio] ${message}`);
  processingLog.logLine('sysaudio', message);
});

// Voice Memos holds the microphone like a call, but nobody speaks through it.
const isCallApp = (appId) => isMeetingApp({ app_id: appId }) && !appId.startsWith('com.apple.VoiceMemos');

let silentCallWatch = null; // { recordingId, call, browserCall }
ipcMain.on('system-audio-heard', (_event, recordingId, ms, heard) => {
  const isRecording = () => systemAudioRecordingActive
    && String(recordingRuntimeState.startedAtMs) === recordingId;
  if (!isRecording()) return;
  if (silentCallWatch?.recordingId !== recordingId) {
    silentCallWatch = {
      recordingId,
      call: createSilentCallWatch({ onSilent: () => showSilentCallNotice(isRecording) }),
      // As for detection: a browser by itself is a call only while a calendar
      // event is running (#262).
      browserCall: createBrowserCall({
        getEvents: () => detectionCalendar.getEvents(),
        isInEvent: (events) => isCalendarEventInProgress(pickCurrentCalendarEvent(events)),
      }),
    };
  }
  const { call, browserCall } = silentCallWatch;
  if (call.settled) return;
  pendingMicStarts.prune();
  const apps = pendingMicStarts.openAppIds().filter(isCallApp);
  const onlyBrowsers = apps.length > 0 && apps.every((appId) => isBrowserApp({ app_id: appId }));
  const inCall = onlyBrowsers ? browserCall.isOn(ms) : apps.length > 0;
  if (!onlyBrowsers) browserCall.reset();
  call.hear({ ms, heard, inCall, paused: recordingRuntimeState.isPaused, over: onlyBrowsers && !inCall });
});

ipcMain.handle('process-system-audio-recording', (_event, audioFilePath, sessionName) => {
  const handoff = queueSystemAudioRecording(audioFilePath, sessionName);
  sysAudioHandoff = handoff;
  handoff.finally(() => {
    if (sysAudioHandoff === handoff) sysAudioHandoff = null;
  });
  return handoff;
});

async function queueSystemAudioRecording(audioFilePath, sessionName) {
  try {
    sendDebugLog(`Queuing system audio recording for processing: ${audioFilePath}`);

    // Validate file path
    const allowedBaseDirs = getAllowedBaseDirs();
    if (!validateSafeFilePath(audioFilePath, allowedBaseDirs)) {
      return { success: false, error: 'Invalid file path' };
    }

    if (!fs.existsSync(audioFilePath)) {
      return { success: false, error: 'Audio file not found' };
    }

    // Capture-only T2: keep the real recorder/file IPC and stop handoff, but
    // avoid starting the model pipeline for a synthetic-audio regression.
    if (ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_CAPTURE_ONLY === '1') {
      return { success: true, message: 'Capture-only test handoff complete' };
    }

    const actualSessionName = sessionName || 'Note';

    // Draft notes are keyed by session NAME (`{name}_notes.txt`), so back-to-
    // back recordings with the default name 'Note' all share one file. If it
    // isn't consumed-and-cleared, the NEXT same-named recording (that typed no
    // notes) inherits the previous meeting's notes — a real, persisted leak
    // (surfaced by the My notes tab). Snapshot it to a per-job temp (mirrors
    // the live-transcript snapshot) and DELETE the shared draft, so each job
    // owns its notes and the draft can't leak forward. The temp is cleaned up
    // in the queue's finally.
    const notesFile = userNotesFilePath(getOutputDir(), actualSessionName);
    let notesPath;
    let draftNotes;
    if (fs.existsSync(notesFile)) {
      try {
        const draft = fs.readFileSync(notesFile, 'utf-8');
        // An empty draft reaches the instant note too: the user cleared the
        // notes, or never typed any and Stop saved none either.
        draftNotes = draft;
        if (draft.trim()) {
          // Kept with the recording before the draft goes: a quit stops the job
          // below, and the next launch puts them in the note it shows for it.
          pendingRecordings.markPending(audioFilePath, {
            sessionName: actualSessionName, appendTo: currentRecordingAppendTarget || null, notesText: draft,
          });
          notesPath = path.join(
            os.tmpdir(),
            `stenoai-notes-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`,
          );
          notesPath = takeDraft(notesFile, notesPath);
        } else {
          fs.unlinkSync(notesFile);
        }
      } catch (e) {
        sendDebugLog(`[notes] failed to snapshot draft notes: ${e.message}`);
      }
    }

    // Stop wrote the instant note before the renderer flushed the notes typed
    // last: they go into it now, before anything below can wait and before the
    // job (which prefers its notes) starts. An empty flush goes in too (see
    // the snapshot above).
    const instantNote = currentRecordingAppendTarget ? undefined : summaryFileForAudio(audioFilePath);
    const stopNotes = instantNoteNotes.get(instantNote);
    instantNoteNotes.delete(instantNote);
    // The note has had all of the draft. Only then does a note without notes
    // say that the user cleared them, whenever that happens from here on.
    let notesOnNote = false;
    if (stopNotes !== undefined && draftNotes !== undefined) {
      try {
        const done = syncInstantNoteNotes(instantNote, stopNotes, draftNotes);
        notesOnNote = done === 'same' || done === 'updated';
        if (done !== 'same') sendDebugLog(`[instant-stop] notes at handoff: ${done}`);
      } catch (e) {
        sendDebugLog(`[instant-stop] could not update the instant note's notes: ${e.message}`);
      }
    }

    // Snapshot the live transcript captured during this recording (#207) so the
    // backend can fall back to it if the batch transcription comes back empty.
    // Done here at stop time, before liveTranscriptState gets reset by the next
    // recording.
    const liveTranscriptFile = await snapshotLiveTranscriptForFallback(actualSessionName);

    // Consume the continue-recording target (set at start-recording-ui) so
    // this segment is appended to its note; cleared so the next recording
    // starts clean.
    const appendTo = currentRecordingAppendTarget;
    currentRecordingAppendTarget = null;

    // Instant stop: the note the pipeline will write to. For an append it's the
    // existing note; for a new Parakeet recording it's the deterministic
    // placeholder path (stop-recording-ui already wrote the placeholder there).
    // Whisper/import leave it undefined → the summary stream stays anonymous and
    // is consumed by the Processing dock, not routed to a note's StreamingView.
    const engine = loadTranscriptionEngine();
    const jobSummaryFile = appendTo
      ? appendTo
      : engine === 'parakeet'
        ? summaryFileForAudio(audioFilePath)
        : undefined;

    // Use the existing processing queue to avoid concurrent Ollama/Whisper runs
    // The recording this file was captured for, so its processing-complete
    // can be told apart from a later recording with the same name.
    const recordingId = lastClosedSysAudio && lastClosedSysAudio.filePath === audioFilePath
      ? lastClosedSysAudio.recordingId : null;
    addToProcessingQueue(audioFilePath, actualSessionName, notesPath, liveTranscriptFile, appendTo, jobSummaryFile, recordingId, { notesOnNote });

    // recording_stopped is NOT tracked here -- stop-recording-ui already
    // fires it (with the real duration_bucket) for every stop. This handler
    // fires moments later, once the renderer's MediaRecorder finishes
    // flushing to disk and useSystemAudioCapture's own effect reacts to the
    // status change and calls processSystemAudio -- for every normal
    // recording that would double the count. `recording_mode: 'system_audio'`
    // was also vestigial: this renderer-driven path is the only recording
    // path today, so it no longer distinguishes anything.
    return { success: true, message: 'Added to processing queue' };
  } catch (error) {
    sendDebugLog(`Error queuing system audio: ${error.message}`);
    trackEvent('error_occurred', { error_type: 'process_system_audio', reason: classifyErrorReason(error) });
    return { success: false, error: error.message };
  }
}

// Track system audio recording state for tray icon. Also resets the elapsed
// counter when the renderer reports inactive without a Python process —
// covers the case where startCapture failed (permission denied) and we'd
// otherwise leak recordingRuntimeState.startedAtMs.
ipcMain.handle('claim-system-audio-capture', (event, recordingId) => {
  if (ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_REJECT_CAPTURE_CLAIM === '1') {
    return { success: false, cancelled: true };
  }
  const currentId = recordingRuntimeState.startedAtMs
    ? String(recordingRuntimeState.startedAtMs) : null;
  if (!systemAudioRecordingActive || !recordingId || recordingId !== currentId) {
    return { success: false, cancelled: true };
  }
  captureClaimedRecordingId = recordingId;
  captureOwnerWebContents = event.sender;
  return { success: true };
});

ipcMain.on('system-audio-recording-state', (event, isRecording, recordingId) => {
  if (!isRecording && pendingCaptureStop &&
      (recordingId == null || pendingCaptureStop.recordingId === recordingId)) {
    // Deterministic T2 seam for Stop while the next Start waits. Packaged
    // builds cannot hold a capture acknowledgement through environment flags.
    if (!(ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_HOLD_CAPTURE_ACK === '1')) {
      pendingCaptureStop.settle();
    }
  }
  const currentId = recordingRuntimeState.startedAtMs
    ? String(recordingRuntimeState.startedAtMs) : null;
  // A previous MediaRecorder can finish closing after a new start has already
  // been accepted. Its final inactive report must not clear the new session.
  // Keep the old boolean-only bridge contract for callers without an ID.
  if (recordingId != null && recordingId !== currentId) {
    sendDebugLog(`[sysaudio] ignored stale state for recording ${recordingId}`);
    return;
  }
  if (isRecording && currentId) {
    // Compatibility with callers that report active without an explicit claim.
    captureClaimedRecordingId = currentId;
    captureOwnerWebContents = event.sender;
  }
  sendDebugLog(`[sysaudio] state -> ${isRecording ? 'true' : 'false'} (was ${systemAudioRecordingActive})`);
  systemAudioRecordingActive = isRecording;
  applyRecordingBackgroundThrottling();
  if (isRecording) {
    const autoRecordStart = autoStarts.captureConfirmed();
    if (autoRecordStart) showAutoRecordStartedNotification(autoRecordStart);
  }
  if (!isRecording && !currentRecordingProcess) {
    // Reset the elapsed counter (avoids leaking startedAtMs when startCapture
    // fails), but DON'T blank currentRecordingSessionName here: this is a
    // transient capture-state report, and a brief renderer-capture flap
    // (fail→recover) would otherwise drop the "which meeting is live" label
    // mid-recording. The name is authoritatively cleared on real stop
    // (stop-recording-ui); a stale name while hasRecording is false is inert.
    resetRecordingRuntimeState();
  }
  updateTrayIcon(isRecording);
  updateTrayMenu();
});

// Tracks in-flight pull-model downloads (model -> last progress string) so a
// renderer that remounts (e.g. navigating away from Settings and back) can
// ask "is anything still downloading?" instead of only finding out via
// events it wasn't subscribed to receive while unmounted. The download
// itself lives in this main process regardless of what the renderer is
// doing, so this map is the source of truth for "is it still going".
const activePulls = new Map();

// Tracks a pull's terminal outcome (model -> {success, error}) after it
// leaves activePulls, so a renderer that was unmounted for the whole
// download (missed the live model-pull-progress/model-pull-complete events
// entirely) can still discover on remount that it finished, rather than
// silently going back to "not started". A client clears its own entry via
// 'ack-pull-complete' once it has acted on it (see useSwitchToFasterBuild).
const completedPulls = new Map();

// The live ChildProcess per in-flight pull, so 'cancel-pull' can kill the
// right one. Deliberately NOT exposed via get-active-pulls -- a ChildProcess
// handle isn't IPC-serializable, and nothing outside this handler needs it.
const activeProcs = new Map();

// Models whose pull was explicitly cancelled, so the close handler below
// can report "Cancelled" instead of a confusing "exited with code null".
const cancelledPulls = new Set();

ipcMain.handle('pull-model', async (event, modelName) => {
  // Guards against a duplicate pull of the SAME model racing in (e.g. a
  // double-click before React re-renders the button as disabled) -- without
  // this, two subprocesses would run concurrently and the first one's close
  // handler would delete activePulls' entry out from under the second.
  if (activePulls.has(modelName)) {
    return { success: false, error: `A pull for ${modelName} is already in progress.` };
  }
  try {
    sendDebugLog(`Pulling model: ${modelName}`);
    sendDebugLog('This may take several minutes...');
    activePulls.set(modelName, '');

    return new Promise((resolve) => {
      const proc = spawn(getBackendPath(), ['pull-model', modelName], {
        cwd: getBackendCwd()
      });
      activeProcs.set(modelName, proc);

      let stdoutTail = '';

      // Ollama's own pull-progress stream can emit dozens of updates per
      // second on a large download (multi-GB models like the NVFP4/MLX
      // builds) — forwarding every single one drove the renderer's model
      // list to re-render faster than the compositor could keep up,
      // visible as window flicker/tearing. Throttling to 5/sec keeps the
      // UI smooth without making the progress text feel laggy.
      let lastProgressSentAt = 0;
      const PROGRESS_THROTTLE_MS = 200;
      const sendProgress = (output) => {
        activePulls.set(modelName, output);
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const now = Date.now();
        if (now - lastProgressSentAt < PROGRESS_THROTTLE_MS) return;
        lastProgressSentAt = now;
        mainWindow.webContents.send('model-pull-progress', {
          model: modelName,
          progress: output
        });
      };

      proc.stdout.on('data', (data) => {
        const text = data.toString();
        stdoutTail = (stdoutTail + text).slice(-65536);
        const output = text.trim();
        sendDebugLog(output);
        sendProgress(output);
      });

      proc.stderr.on('data', (data) => {
        const output = data.toString().trim();
        sendDebugLog(output);
        sendProgress(output);
      });

      proc.on('close', (code, signal) => {
        activePulls.delete(modelName);
        activeProcs.delete(modelName);

        // Only trust this as a real cancellation if the process was
        // actually signal-killed. If cancel-pull's kill() arrived after the
        // process had already finished on its own (a narrow but real race:
        // proc.kill() is a no-op on an already-exited process, but the
        // 'close' event for that natural exit hasn't been delivered yet),
        // `signal` is null here -- treat it as its real outcome below
        // instead of reporting a successful pull as cancelled.
        if (cancelledPulls.delete(modelName) && signal) {
          sendDebugLog(`Cancelled pull: ${modelName}`);
          completedPulls.set(modelName, { success: false, error: 'Cancelled', cancelled: true });

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('model-pull-complete', {
              model: modelName,
              success: false,
              error: 'Cancelled',
              cancelled: true
            });
          }

          resolve({ success: false, error: 'Cancelled', cancelled: true });
          return;
        }

        // Success needs the CLI to say so: it exits 0 after a failed download
        // too, and only its result line tells the two apart.
        const pullResult = lastJsonResultLine(stdoutTail);
        const succeeded = code === 0 && pullResult?.success === true;

        if (succeeded) {
          sendDebugLog(`Successfully pulled model: ${modelName}`);
          completedPulls.set(modelName, { success: true });

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('model-pull-complete', {
              model: modelName,
              success: true
            });
          }

          resolve({ success: true, model: modelName });
        } else {
          const errorMsg = (pullResult && pullResult.error)
            || (code === 0 ? 'The download ended without a result' : `Process exited with code ${code}`);
          sendDebugLog(`Failed to pull model: ${modelName} - ${errorMsg}`);
          completedPulls.set(modelName, { success: false, error: errorMsg });

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('model-pull-complete', {
              model: modelName,
              success: false,
              error: errorMsg
            });
          }

          resolve({ success: false, error: errorMsg });
        }
      });

      proc.on('error', (error) => {
        activePulls.delete(modelName);
        activeProcs.delete(modelName);
        cancelledPulls.delete(modelName);
        sendDebugLog(`Error pulling model: ${error.message}`);
        completedPulls.set(modelName, { success: false, error: error.message });

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('model-pull-complete', {
            model: modelName,
            success: false,
            error: error.message
          });
        }

        resolve({ success: false, error: error.message });
      });
    });
  } catch (error) {
    activePulls.delete(modelName);
    activeProcs.delete(modelName);
    cancelledPulls.delete(modelName);
    sendDebugLog(`Error in pull-model handler: ${error.message}`);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('cancel-pull', (event, modelName) => {
  const proc = activeProcs.get(modelName);
  if (!proc) {
    return { success: false, error: 'No active pull for this model.' };
  }
  cancelledPulls.add(modelName);
  proc.kill();
  return { success: true, error: null };
});

ipcMain.handle('get-active-pulls', () => {
  const result = {};
  for (const [model, progress] of activePulls) {
    result[model] = { progress, done: false };
  }
  for (const [model, outcome] of completedPulls) {
    result[model] = { done: true, ...outcome };
  }
  return result;
});

// Lets a renderer that consumed a completedPulls entry (via getActivePulls
// on remount, or the live model-pull-complete listener) tell main it's been
// handled, so a later remount doesn't replay an already-resolved outcome.
ipcMain.on('ack-pull-complete', (event, modelName) => {
  completedPulls.delete(modelName);
});

// Helper to build env vars for running the bundled Ollama binary directly.
// Mirrors src/ollama_manager.get_ollama_env() so the dylib/DLL search path
// is set correctly per-OS.
function getOllamaEnv() {
  let ollamaDir;
  if (app.isPackaged) {
    ollamaDir = path.join(process.resourcesPath, 'stenoai', '_internal', 'ollama');
  } else {
    ollamaDir = path.join(__dirname, '..', 'bin');
  }
  const env = getBackendEnv();
  // The server Steno probes and talks to is 127.0.0.1:11434: an OLLAMA_HOST
  // left by another Ollama install must not move it (src/local_ollama.py does
  // the same for the backend's own clients).
  // Windows names are case-insensitive, so a differently spelled one
  // (ollama_host) would stay beside ours in the plain object.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'OLLAMA_HOST') delete env[key];
  }
  env.OLLAMA_HOST = '127.0.0.1:11434';
  // Ollama asks ollama.com for its cloud models and recommendations on its own.
  // Steno uses neither (as on the backend). What the user set stays.
  const noCloudSet = Object.keys(env).some((key) =>
    (process.platform === 'win32' ? key.toUpperCase() : key) === 'OLLAMA_NO_CLOUD');
  if (!noCloudSet) env.OLLAMA_NO_CLOUD = '1';
  if (process.platform === 'darwin') {
    const existing = env.DYLD_LIBRARY_PATH || '';
    env.DYLD_LIBRARY_PATH = existing ? `${ollamaDir}:${existing}` : ollamaDir;
    // Do NOT set MLX_METAL_PATH: Ollama (v0.31.1+) ships its Metal library
    // under versioned subdirectories (mlx_metal_v3/, mlx_metal_v4/) selected
    // by its own internal GPU-family detection, not a flat
    // <ollamaDir>/mlx.metallib file. Pointing this at the old flat path
    // (stale since Ollama moved to the versioned layout) makes it point at
    // a file that no longer exists. Leaving it unset matches how a
    // standalone (non-bundled) Ollama install behaves.
  } else if (process.platform === 'win32') {
    const existing = env.PATH || '';
    env.PATH = existing ? `${ollamaDir};${existing}` : ollamaDir;
  } else {
    const existing = env.LD_LIBRARY_PATH || '';
    env.LD_LIBRARY_PATH = existing ? `${ollamaDir}:${existing}` : ollamaDir;
  }
  return env;
}

// Helper function to find Ollama executable (bundled only)
async function findOllamaExecutable() {
  const exe = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  let bundledOllamaPath;
  if (app.isPackaged) {
    // Production: bundled inside PyInstaller _internal directory
    bundledOllamaPath = path.join(process.resourcesPath, 'stenoai', '_internal', 'ollama', exe);
  } else {
    // Development: in project bin/ directory
    bundledOllamaPath = path.join(__dirname, '..', 'bin', exe);
  }

  if (fs.existsSync(bundledOllamaPath)) {
    console.log(`Using bundled Ollama: ${bundledOllamaPath}`);
    return bundledOllamaPath;
  }

  console.error(`Bundled Ollama not found at: ${bundledOllamaPath}`);
  return null;
}

// Where the manual "Check for updates" reads the latest release from. Kept as a
// named constant so the repo path has a single source of truth (and is the one
// line to change if the repo is renamed/transferred — though the redirect
// following below means an old build keeps working through GitHub's 301 too).
const UPDATE_CHECK_URL = 'https://api.github.com/repos/stenolabs/stenoai/releases/latest';

// Update checking functionality. Follows HTTP redirects: GitHub's REST API
// returns a 301 to the new owner/repo path when a repo is renamed or
// transferred, so a transfer must not break the check for installed apps.
// net.fetch (see ./main-http) follows redirects and the system proxy.
async function checkForUpdates() {
  const result = await mainHttp().fetchLatestRelease(UPDATE_CHECK_URL);
  if (!result.success) {
    console.error('Error checking for updates:', result.error);
    return result;
  }
  try {
    const release = result.release;
    const latestVersion = release.tag_name.replace(/^v/, ''); // Remove 'v' prefix if present

    // Get current version from package.json
    const packagePath = path.join(__dirname, 'package.json');
    const packageContent = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    const currentVersion = packageContent.version;

    console.log(`Current version: ${currentVersion}, Latest version: ${latestVersion}`);

    // Simple version comparison (works for semantic versioning)
    const isUpdateAvailable = compareVersions(currentVersion, latestVersion) < 0;

    return {
      success: true,
      updateAvailable: isUpdateAvailable,
      currentVersion: currentVersion,
      latestVersion: latestVersion,
      releaseUrl: release.html_url,
      releaseName: release.name || `Version ${latestVersion}`,
      downloadUrl: getDownloadUrl(release.assets)
    };
  } catch (error) {
    console.error('Error parsing GitHub API response:', error);
    return { success: false, error: 'Failed to parse update data' };
  }
}

function getDownloadUrl(assets) {
  // Find the appropriate download URL based on platform/architecture
  const platform = process.platform;
  const arch = process.arch;

  if (platform === 'darwin') {
    // Look for macOS DMG files
    const armAsset = assets.find(asset =>
      asset.name.includes('arm64') && asset.name.includes('dmg')
    );
    const intelAsset = assets.find(asset =>
      asset.name.includes('x64') && asset.name.includes('dmg')
    );

    // Prefer ARM64 for Apple Silicon, fallback to Intel
    if (arch === 'arm64' && armAsset) return armAsset.browser_download_url;
    if (intelAsset) return intelAsset.browser_download_url;
    if (armAsset) return armAsset.browser_download_url;
  }

  // Fallback to first asset or releases page
  return assets.length > 0 ? assets[0].browser_download_url : null;
}

ipcMain.handle('check-for-updates', async () => {
  const result = await checkForUpdates();
  const osEligible = autoUpdateOSEligible();
  // The GitHub comparison above is a read-only display poll — it never
  // itself starts a download. Kick the real autoUpdater check alongside it
  // so a manual "Check for Updates" click actually starts a background
  // download when one's available, instead of only reporting the latest
  // tag and waiting for the next scheduled interval. Same guards as
  // setupAutoUpdater(): no-op (and network-free) in e2e/dev, and never on a
  // Mac below the launch floor, which must not download a build it can't run (#432).
  if (!IS_E2E && app.isPackaged && osEligible && !isFlatpakInstall()) {
    runUpdaterCheck();
  }
  // A check that just succeeded and found nothing settles an earlier FAILED
  // check — otherwise a stale banner sits under a fresh "You're on the latest
  // version", two contradictory answers to one question. Cleared here, in the
  // state the About tab rehydrates from, so it stays cleared across a remount
  // rather than only until the user switches tabs.
  //
  // Only non-sticky errors: this poll is our own GitHub request, so it says
  // nothing about whether the updater can write to /Applications or whether
  // this build has an update feed at all. Those conditions are still true and
  // stay on screen (see update-error-copy.js).
  if (result.success && !result.updateAvailable && !pendingUpdateErrorSticky) {
    pendingUpdateError = null;
  }
  // Surface eligibility so the About tab can explain why an "update available"
  // won't auto-install on an under-floor Mac, rather than offering a broken
  // Restart. (Display-only; the safety is the gated kick above.)
  return { ...result, osUpdateEligible: osEligible };
});

// Lets a freshly-(re)mounted About tab recover "an update already
// downloaded" state — the 'update-downloaded' IPC event only reaches a
// listener that's mounted at the exact moment it fires; this is the seam
// for everyone else.
ipcMain.handle('get-update-status', async () => {
  return {
    success: true,
    downloadedVersion: pendingUpdateVersion,
    downloadPercent: pendingDownloadPercent,
    downloadError: pendingUpdateError,
  };
});

ipcMain.handle('open-release-page', async (event, url) => {
  try {
    if (typeof url !== 'string' || !url) {
      return { success: false, error: 'invalid url' };
    }
    let parsed;
    try { parsed = new URL(url); } catch {
      return { success: false, error: 'invalid url' };
    }
    // Release pages live on github.com -- restrict to that origin so a
    // compromised renderer cannot launch arbitrary external URLs through
    // this channel.
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') {
      return { success: false, error: 'unsupported url' };
    }
    await shell.openExternal(url);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Generic external-URL opener for renderer-triggered links (e.g. meeting
// join URLs on Home). Http/https only — rejects custom schemes so a
// compromised renderer cannot launch arbitrary protocol handlers.
ipcMain.handle('open-external', (event, url, eventId) => openExternalUrl(url, eventId));

// Opens an http(s) URL in the browser. With an eventId it is a meeting being
// joined: the auto-open/pre-meeting scheduler is told, so it does not open or
// announce the same meeting again. Shared by the renderer's open-external and
// the native pre-meeting notification's buttons on Linux.
async function openExternalUrl(url, eventId) {
  try {
    if (typeof url !== 'string' || !url) {
      return { success: false, error: 'invalid url' };
    }
    let parsed;
    try { parsed = new URL(url); } catch {
      return { success: false, error: 'invalid url' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { success: false, error: 'unsupported scheme' };
    }
    const joiningMeeting = typeof eventId === 'string' && eventId;
    const nowMs = Date.now();
    const known = joiningMeeting ? knownEventTimes.get(eventId) : null;
    const previousOpen = lastMeetingOpen;
    const reserved = joiningMeeting
      ? { at: nowMs, endMs: Math.max(previousOpen?.endMs ?? nowMs, known ? openReservationEndMs(known, nowMs) : nowMs) }
      : null;
    if (reserved) lastMeetingOpen = reserved;
    try {
      await shell.openExternal(parsed.href);
    } catch (error) {
      if (reserved && lastMeetingOpen === reserved) lastMeetingOpen = previousOpen;
      throw error;
    }
    if (typeof eventId === 'string' && eventId) {
      openedMeetingIds.set(eventId, known?.startMs ?? null);
      if (!IS_E2E) void schedulePreMeetingNotifications();
    }
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}
// Decodes the payload of a JWT (e.g. an OAuth id_token) without verifying
// its signature — safe here because the token came straight from the
// provider's own token endpoint over TLS, not from an untrusted party.
// Used only to read the `email`/`preferred_username` claim; best-effort,
// callers must not let a decode failure block the OAuth flow.
function decodeJwtPayload(jwt) {
  const payload = jwt.split('.')[1];
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

// ── Google Calendar: Token Storage ──────────────────────────────────────

// A refresh may finish after disconnect or a new OAuth connection. Only the
// token generation that started it may write or clear credentials.
let googleTokenGeneration = 0;

function getTokenFilePath() {
  // getUserDataDir() like every other app-managed file — the old hardcoded
  // ~/Library/Application Support literal was macOS-only (wrong dir on Windows)
  // and ignored the STENOAI_USER_DATA_DIR e2e override. Resolves identically on
  // real macOS, so existing tokens are unaffected.
  return path.join(getUserDataDir(), '.google-tokens');
}

function saveGoogleTokens(tokens, { refresh = false } = {}) {
  try {
    const tokenDir = path.dirname(getTokenFilePath());
    if (!fs.existsSync(tokenDir)) {
      fs.mkdirSync(tokenDir, { recursive: true });
    }
    const encrypted = getSafeStorage().encryptString(JSON.stringify(tokens));
    fs.writeFileSync(getTokenFilePath(), encrypted);
    if (!refresh) googleTokenGeneration += 1;
    console.log('Google tokens saved');
  } catch (error) {
    console.error('Failed to save Google tokens:', error.message);
  }
}

function loadGoogleTokens() {
  try {
    const tokenPath = getTokenFilePath();
    migrateLegacyCredentialFile(tokenPath, '.google-tokens');
    if (!fs.existsSync(tokenPath)) return null;
    const encrypted = fs.readFileSync(tokenPath);
    const decrypted = getSafeStorage().decryptString(encrypted);
    return JSON.parse(decrypted);
  } catch (error) {
    console.error('Failed to load Google tokens:', error.message);
    return null;
  }
}

function deleteGoogleTokens() {
  googleTokenGeneration += 1;
  try {
    const tokenPath = getTokenFilePath();
    if (fs.existsSync(tokenPath)) {
      fs.unlinkSync(tokenPath);
      console.log('Google tokens deleted');
    }
  } catch (error) {
    console.error('Failed to delete Google tokens:', error.message);
  }
}

// ── Outlook Calendar: Token Storage ─────────────────────────────────────

function getOutlookTokenFilePath() {
  // See getTokenFilePath — route through getUserDataDir() for cross-platform +
  // e2e isolation; identical path on real macOS.
  return path.join(getUserDataDir(), '.outlook-tokens');
}

// Bumped on connect and disconnect, like googleTokenGeneration: a refresh
// that started before must not write the old account's tokens back.
let outlookTokenGeneration = 0;

function saveOutlookTokens(tokens, { refresh = false } = {}) {
  if (!refresh) outlookTokenGeneration += 1;
  try {
    const tokenDir = path.dirname(getOutlookTokenFilePath());
    if (!fs.existsSync(tokenDir)) {
      fs.mkdirSync(tokenDir, { recursive: true });
    }
    const encrypted = getSafeStorage().encryptString(JSON.stringify(tokens));
    fs.writeFileSync(getOutlookTokenFilePath(), encrypted);
    console.log('Outlook tokens saved');
  } catch (error) {
    console.error('Failed to save Outlook tokens:', error.message);
  }
}

function loadOutlookTokens() {
  try {
    const tokenPath = getOutlookTokenFilePath();
    migrateLegacyCredentialFile(tokenPath, '.outlook-tokens');
    if (!fs.existsSync(tokenPath)) return null;
    const encrypted = fs.readFileSync(tokenPath);
    const decrypted = getSafeStorage().decryptString(encrypted);
    return JSON.parse(decrypted);
  } catch (error) {
    console.error('Failed to load Outlook tokens:', error.message);
    return null;
  }
}

function deleteOutlookTokens() {
  outlookTokenGeneration += 1;
  try {
    const tokenPath = getOutlookTokenFilePath();
    if (fs.existsSync(tokenPath)) {
      fs.unlinkSync(tokenPath);
      console.log('Outlook tokens deleted');
    }
  } catch (error) {
    console.error('Failed to delete Outlook tokens:', error.message);
  }
}

// ── Google Calendar: OAuth2 Flow with PKCE ──────────────────────────────

// Tracks an in-flight OAuth handshake so `google-auth-cancel` can close
// the loopback server and reject the pending promise — otherwise the
// user is stuck on "Connecting…" until the timeout fires.
let activeGoogleAuth = null;

function cancelActiveGoogleAuth() {
  if (!activeGoogleAuth) return false;
  const handle = activeGoogleAuth;
  activeGoogleAuth = null;
  if (handle.timeoutId) clearTimeout(handle.timeoutId);
  // Flip the closure flag first so an in-flight token exchange knows to
  // throw away its result instead of saving tokens.
  if (handle.markCancelled) handle.markCancelled();
  try { handle.server.close(); } catch (_) {}
  handle.reject(new Error('Cancelled'));
  return true;
}

function startGoogleAuth() {
  return new Promise((resolve, reject) => {
    // If a previous click is still pending, abort it before starting a
    // new flow — keeps state from desyncing if the user double-clicks.
    cancelActiveGoogleAuth();

    // Generate PKCE code verifier and challenge
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('hex');
    let timeoutId = null;
    let isCancelled = false;
    const clearActive = () => {
      if (activeGoogleAuth && activeGoogleAuth.server === server) {
        activeGoogleAuth = null;
      }
    };

    // Start temporary HTTP server on loopback for OAuth redirect
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url, `http://127.0.0.1`);
        if (!reqUrl.pathname.startsWith('/callback')) {
          res.writeHead(404);
          res.end();
          return;
        }

        const code = reqUrl.searchParams.get('code');
        const error = reqUrl.searchParams.get('error');
        const returnedState = reqUrl.searchParams.get('state');

        if (returnedState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end('<html><body><h2>Invalid state parameter</h2><p>Possible CSRF attack. Please try again.</p></body></html>');
          return;
        }

        if (error) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body><h2>Authorization denied</h2><p>You can close this tab.</p></body></html>');
          server.close();
          if (timeoutId) clearTimeout(timeoutId);
          clearActive();
          reject(new Error(`Auth denied: ${error}`));
          return;
        }

        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end('<html><body><h2>Missing authorization code</h2></body></html>');
          return;
        }

        // Exchange code for tokens
        const port = server.address().port;
        const tokens = await exchangeCodeForTokens(code, codeVerifier, port);
        // The user may have cancelled while we were waiting on Google's
        // /token endpoint. Discard the tokens rather than silently
        // persist them — otherwise the next calendar poll would surface
        // a "ghost" connection seconds after the user said "Cancel".
        // Still respond to the open browser tab so it doesn't spin
        // forever — the request only ends when we write a body.
        if (isCancelled) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body style="font-family: -apple-system, sans-serif; text-align: center; padding: 60px;"><h2>Cancelled</h2><p>You can close this tab.</p></body></html>');
          return;
        }
        if (tokens.id_token) {
          try {
            const claims = decodeJwtPayload(tokens.id_token);
            if (claims && claims.email) tokens.email = claims.email;
          } catch (e) {
            console.error('Failed to decode Google id_token:', e.message);
          }
        }
        saveGoogleTokens(tokens);

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body style="font-family: -apple-system, sans-serif; text-align: center; padding: 60px;"><h2>Connected to Google Calendar</h2><p>You can close this tab and return to Steno.</p></body></html>');

        server.close();
        if (timeoutId) clearTimeout(timeoutId);
        clearActive();

        // Notify renderer and bring app to foreground
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('google-auth-changed');
          exposeMainWindow();
        }

        resolve({ success: true });
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end('<html><body><h2>Authentication failed</h2><p>Please try again.</p></body></html>');
        server.close();
        if (timeoutId) clearTimeout(timeoutId);
        clearActive();
        reject(err);
      }
    });

    // Listen on loopback only (security: not 0.0.0.0)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const redirectUri = `http://127.0.0.1:${port}/callback`;

      const authParams = new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: GOOGLE_SCOPES,
        access_type: 'offline',
        prompt: 'consent',
        state: state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256'
      });

      const authUrl = `${GOOGLE_AUTH_URL}?${authParams.toString()}`;
      shell.openExternal(authUrl);
    });

    // 60s, not 5min. A real Google OAuth flow (consent + maybe MFA)
    // completes in seconds. The old 5-minute ceiling left users staring
    // at "Connecting…" for 5 full minutes if they closed the browser tab
    // — the inline Cancel button in the nudge mitigates this, but the
    // tighter ceiling is the safety net for users who walk away. The
    // org-SSO flow elsewhere in this file is a different beast and keeps
    // its own (longer) timeout.
    timeoutId = setTimeout(() => {
      if (server.listening) {
        // Set the closure flag BEFORE close+clear+reject so an in-flight
        // request handler (mid-await on exchangeCodeForTokens) sees the
        // cancellation when it resumes and discards the tokens instead
        // of writing them to disk. Without this, a race between Google's
        // /token response and our 60 s timeout produces a "ghost"
        // connection seconds after the user was told it timed out.
        isCancelled = true;
        server.close();
        clearActive();
        reject(new Error('Timed out — no response from Google.'));
      }
    }, 60 * 1000);
    activeGoogleAuth = {
      server,
      reject,
      timeoutId,
      markCancelled: () => { isCancelled = true; },
    };
  });
}

function exchangeCodeForTokens(code, codeVerifier, port) {
  return mainHttp().exchangeGoogleCode(code, codeVerifier, port);
}

// ── Google Calendar: Token Refresh ──────────────────────────────────────

async function getValidAccessToken() {
  const tokens = loadGoogleTokens();
  if (!tokens) return null;
  const tokenGeneration = googleTokenGeneration;

  // Check if token is expired or about to expire (5-min buffer)
  const bufferMs = 5 * 60 * 1000;
  if (tokens.expires_at && Date.now() < tokens.expires_at - bufferMs) {
    return tokens.access_token;
  }

  // Token expired, try to refresh
  if (!tokens.refresh_token) {
    deleteGoogleTokens();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('google-auth-changed');
    }
    return null;
  }

  try {
    const newTokens = await refreshAccessToken(tokens.refresh_token);
    if (googleTokenGeneration !== tokenGeneration) return null;
    // Preserve the refresh token (Google may not return it again)
    newTokens.refresh_token = newTokens.refresh_token || tokens.refresh_token;
    newTokens.expires_at = Date.now() + (newTokens.expires_in * 1000);
    // Preserve the email captured at connect time — a refresh response
    // doesn't reliably carry a fresh id_token, and even if it did, a
    // refresh grant can't upgrade a pre-existing connection to scopes it
    // wasn't originally consented to.
    newTokens.email = newTokens.email || tokens.email;
    saveGoogleTokens(newTokens, { refresh: true });
    return newTokens.access_token;
  } catch (error) {
    if (googleTokenGeneration !== tokenGeneration) return null;
    console.error('Token refresh failed:', error.message);
    if (error.oauthError === 'invalid_grant'
      || (error.message && (error.message.includes('invalid_grant') || error.message.includes('Token has been expired or revoked')))) {
      deleteGoogleTokens();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('google-auth-changed');
      }
    }
    return null;
  }
}

function refreshAccessToken(refreshToken) {
  return mainHttp().refreshGoogleToken(refreshToken);
}

// ── Google Calendar: Fetch Events ───────────────────────────────────────

// 50 covers a busy week (~7/day) without bloating the response. The previous
// cap of 7 was set when the carousel showed top-3 today only — but a single
// all-day block + a few morning meetings would burn through the cap before
// noon, hiding everything past lunch. Renderer-side pagination + the "today
// only" filter handle the visual slicing; the fetch just needs to return
// enough raw events to draw from.
async function fetchGoogleCalendarList(accessToken, signal) {
  return mainHttp().fetchGoogleCalendarList(accessToken, signal);
}

// strict (meeting detection): a failed request rejects instead of reading as
// an empty calendar, so it cannot overwrite a good cached list. An abort
// always rejects.
function fetchGoogleEventsForCalendar(accessToken, calendarId, params, signal, { strict = false } = {}) {
  return mainHttp().fetchGoogleEventsForCalendar(accessToken, calendarId, params, signal, { strict });
}

async function fetchCalendarEvents(accessToken, maxResults = 50, signal, { strict = false } = {}) {
  const now = new Date();
  const weekAhead = new Date(now);
  weekAhead.setDate(weekAhead.getDate() + 7);
  const params = new URLSearchParams({
    timeMin: now.toISOString(),
    timeMax: weekAhead.toISOString(),
    maxResults: String(maxResults),
    singleEvents: 'true',
    orderBy: 'startTime',
    fields: 'items(id,status,summary,description,start,end,attendees,organizer,htmlLink,hangoutLink,conferenceData,colorId)'
  });

  const calendars = await fetchGoogleCalendarList(accessToken, signal);
  const selectedCalendars = calendars.filter(c => c.selected);
  if (selectedCalendars.length === 0) return [];

  const results = [];
  const failures = [];
  const calendarCount = selectedCalendars.length;
  const concurrency = 3;
  for (let i = 0; i < selectedCalendars.length; i += concurrency) {
    if (strict && signal?.aborted) break;
    const chunk = selectedCalendars.slice(i, i + concurrency);
    const chunkPromises = chunk.map(async (cal) => {
      let items;
      try {
        items = await fetchGoogleEventsForCalendar(accessToken, cal.id, params, signal, { strict });
      } catch (error) {
        if (!strict) throw error; // an abort, as before
        failures.push({ error, primary: cal.primary === true });
        return [];
      }
      items.forEach(item => {
        item.calendarBackgroundColor = cal.backgroundColor;
        item._sourceCalendarId = cal.id;
        // attendee/organizer `self` is relative to the calendar copy, so only the
        // account's own primary calendar can vouch for "I accepted/organize this".
        item._ownCalendar = cal.primary === true;
      });
      return items;
    });
    const chunkResults = await Promise.all(chunkPromises);
    results.push(...chunkResults);
  }
  if (strict) {
    const error = strictCalendarFailure(failures, calendarCount, signal);
    if (error) throw error;
  }
  const allEvents = results.flat();

  allEvents.sort((a, b) => {
    const startA = new Date(a.start?.dateTime || a.start?.date || 0);
    const startB = new Date(b.start?.dateTime || b.start?.date || 0);
    return startA.getTime() - startB.getTime();
  });

  return allEvents.slice(0, maxResults);
}

// ── Outlook Calendar: OAuth2 Flow with PKCE ─────────────────────────────

// Mirror of activeGoogleAuth — see comment there.
let activeOutlookAuth = null;

function cancelActiveOutlookAuth() {
  if (!activeOutlookAuth) return false;
  const handle = activeOutlookAuth;
  activeOutlookAuth = null;
  if (handle.timeoutId) clearTimeout(handle.timeoutId);
  if (handle.markCancelled) handle.markCancelled();
  try { handle.server.close(); } catch (_) {}
  handle.reject(new Error('Cancelled'));
  return true;
}

function startOutlookAuth() {
  return new Promise((resolve, reject) => {
    cancelActiveOutlookAuth();

    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('hex');
    let timeoutId = null;
    let isCancelled = false;
    const clearActive = () => {
      if (activeOutlookAuth && activeOutlookAuth.server === server) {
        activeOutlookAuth = null;
      }
    };

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url, `http://localhost`);
        // Ignore favicon and other noise — only handle the root path
        if (reqUrl.pathname !== '/') {
          res.writeHead(404);
          res.end();
          return;
        }

        const code = reqUrl.searchParams.get('code');
        const error = reqUrl.searchParams.get('error');
        const returnedState = reqUrl.searchParams.get('state');

        if (returnedState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end('<html><body><h2>Invalid state parameter</h2><p>Possible CSRF attack. Please try again.</p></body></html>');
          return;
        }

        if (error) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body><h2>Authorization denied</h2><p>You can close this tab.</p></body></html>');
          server.close();
          if (timeoutId) clearTimeout(timeoutId);
          clearActive();
          reject(new Error(`Auth denied: ${error}`));
          return;
        }

        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end('<html><body><h2>Missing authorization code</h2></body></html>');
          return;
        }

        const port = server.address().port;
        const tokens = await exchangeOutlookCodeForTokens(code, codeVerifier, port);
        // See the Google counterpart — discard tokens if the user
        // cancelled while we awaited Microsoft's /token endpoint, and
        // still send a response so the open browser tab doesn't hang.
        if (isCancelled) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body style="font-family: -apple-system, sans-serif; text-align: center; padding: 60px;"><h2>Cancelled</h2><p>You can close this tab.</p></body></html>');
          return;
        }
        if (tokens.id_token) {
          try {
            const claims = decodeJwtPayload(tokens.id_token);
            // Work/school accounts often have a null `email` claim but a
            // usable `preferred_username` (the UPN, which is email-shaped).
            const email = claims && (claims.email || claims.preferred_username);
            if (email) tokens.email = email;
          } catch (e) {
            console.error('Failed to decode Outlook id_token:', e.message);
          }
        }
        saveOutlookTokens(tokens);

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body style="font-family: -apple-system, sans-serif; text-align: center; padding: 60px;"><h2>Connected to Outlook Calendar</h2><p>You can close this tab and return to Steno.</p></body></html>');

        server.close();
        if (timeoutId) clearTimeout(timeoutId);
        clearActive();

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('outlook-auth-changed');
          exposeMainWindow();
        }

        resolve({ success: true });
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end('<html><body><h2>Authentication failed</h2><p>Please try again.</p></body></html>');
        server.close();
        if (timeoutId) clearTimeout(timeoutId);
        clearActive();
        reject(err);
      }
    });

    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      // Use the literal IP we listen on. `localhost` resolves via the host
      // resolver, which a tampered /etc/hosts or local DNS could point
      // elsewhere — a low-but-not-zero risk for OAuth callback hijack on
      // shared dev machines. 127.0.0.1 bypasses name resolution entirely.
      const redirectUri = `http://127.0.0.1:${port}`;

      const authParams = new URLSearchParams({
        client_id: OUTLOOK_CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: OUTLOOK_SCOPES,
        response_mode: 'query',
        state: state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256'
      });

      const authUrl = `${OUTLOOK_AUTH_URL}?${authParams.toString()}`;
      shell.openExternal(authUrl);
    });

    // See the Google counterpart for the 60s-vs-5min rationale AND the
    // isCancelled-before-clearActive race fix.
    timeoutId = setTimeout(() => {
      if (server.listening) {
        isCancelled = true;
        server.close();
        clearActive();
        reject(new Error('Timed out — no response from Outlook.'));
      }
    }, 60 * 1000);
    activeOutlookAuth = {
      server,
      reject,
      timeoutId,
      markCancelled: () => { isCancelled = true; },
    };
  });
}

function exchangeOutlookCodeForTokens(code, codeVerifier, port) {
  return mainHttp().exchangeOutlookCode(code, codeVerifier, port);
}

// ── Outlook Calendar: Token Refresh ─────────────────────────────────────

async function getValidOutlookAccessToken() {
  const tokens = loadOutlookTokens();
  if (!tokens) return null;
  const tokenGeneration = outlookTokenGeneration;

  const bufferMs = 5 * 60 * 1000;
  if (tokens.expires_at && Date.now() < tokens.expires_at - bufferMs) {
    return tokens.access_token;
  }

  if (!tokens.refresh_token) {
    deleteOutlookTokens();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('outlook-auth-changed');
    }
    return null;
  }

  try {
    const newTokens = await refreshOutlookAccessToken(tokens.refresh_token);
    // Disconnected or reconnected while refreshing: drop the old account's tokens.
    if (outlookTokenGeneration !== tokenGeneration) return null;
    newTokens.refresh_token = newTokens.refresh_token || tokens.refresh_token;
    newTokens.expires_at = Date.now() + (newTokens.expires_in * 1000);
    // See the Google counterpart — preserve the email captured at connect
    // time rather than relying on the refresh response to carry it again.
    newTokens.email = newTokens.email || tokens.email;
    saveOutlookTokens(newTokens, { refresh: true });
    return newTokens.access_token;
  } catch (error) {
    if (outlookTokenGeneration !== tokenGeneration) return null;
    console.error('Outlook token refresh failed:', error.message);
    // Only delete tokens for irrecoverable errors (revoked/expired grant)
    // Transient network errors should not force re-authentication. Microsoft
    // puts AADSTS text in the description, so the code is checked on its own.
    if (['invalid_grant', 'interaction_required'].includes(error.oauthError)
      || (error.message && (error.message.includes('invalid_grant') || error.message.includes('interaction_required')))) {
      deleteOutlookTokens();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('outlook-auth-changed');
      }
    }
    return null;
  }
}

function refreshOutlookAccessToken(refreshToken) {
  return mainHttp().refreshOutlookToken(refreshToken);
}

// ── Outlook Calendar: Fetch Events ──────────────────────────────────────

async function fetchOutlookCalendarList(accessToken, signal) {
  return mainHttp().fetchOutlookCalendarList(accessToken, signal);
}

// strict (meeting detection): a failed request rejects instead of reading as
// an empty calendar, so it cannot overwrite a good cached list. An abort
// always rejects.
function fetchOutlookEventsForCalendar(accessToken, calendarId, params, signal, { strict = false } = {}) {
  return mainHttp().fetchOutlookEventsForCalendar(accessToken, calendarId, params, signal, { strict });
}

async function fetchOutlookCalendarEvents(accessToken, maxResults = 50, signal, { strict = false } = {}) {
  const now = new Date();
  const weekAhead = new Date(now);
  weekAhead.setDate(weekAhead.getDate() + 7);

  const params = new URLSearchParams({
    startDateTime: now.toISOString(),
    endDateTime: weekAhead.toISOString(),
    $top: String(maxResults),
    $orderby: 'start/dateTime',
    $select: 'id,subject,body,start,end,attendees,webLink,onlineMeeting,isOnlineMeeting,isAllDay,isCancelled,responseStatus,categories'
  });

  const calendars = await fetchOutlookCalendarList(accessToken, signal);
  if (calendars.length === 0) return [];
  const accountEmail = String(loadOutlookTokens()?.email || '').toLowerCase();

  const results = [];
  const failures = [];
  const calendarCount = calendars.length;
  const concurrency = 3;
  for (let i = 0; i < calendars.length; i += concurrency) {
    if (strict && signal?.aborted) break;
    const chunk = calendars.slice(i, i + concurrency);
    const chunkPromises = chunk.map(async (cal) => {
      let items;
      try {
        items = await fetchOutlookEventsForCalendar(accessToken, cal.id, params, signal, { strict });
      } catch (error) {
        if (!strict) throw error; // an abort, as before
        failures.push({ error, primary: cal.isDefaultCalendar === true });
        return [];
      }

      let hexColor;
      switch (cal.color) {
        case 'lightBlue': hexColor = '#3B82F6'; break;
        case 'lightGreen': hexColor = '#10B981'; break;
        case 'lightOrange': hexColor = '#F97316'; break;
        case 'lightGray': hexColor = '#6B7280'; break;
        case 'lightYellow': hexColor = '#EAB308'; break;
        case 'lightTeal': hexColor = '#14B8A6'; break;
        case 'lightPink': hexColor = '#EC4899'; break;
        case 'lightBrown': hexColor = '#92400E'; break;
        case 'lightRed': hexColor = '#EF4444'; break;
        default: hexColor = '#3B82F6';
      }

      items.forEach(item => {
        item.calendarBackgroundColor = hexColor;
        item.id = `${cal.id}_${item.id}`;
        item._ownCalendar = cal.isDefaultCalendar === true
          || Boolean(accountEmail && String(cal.owner?.address || '').toLowerCase() === accountEmail);
      });
      return items;
    });
    const chunkResults = await Promise.all(chunkPromises);
    results.push(...chunkResults);
  }
  if (strict) {
    const error = strictCalendarFailure(failures, calendarCount, signal);
    if (error) throw error;
  }
  const allEvents = results.flat();

  allEvents.sort((a, b) => {
    const startA = new Date(a.start?.dateTime || a.start?.date || 0);
    const startB = new Date(b.start?.dateTime || b.start?.date || 0);
    return startA.getTime() - startB.getTime();
  });

  return allEvents.slice(0, maxResults);
}

function normalizeOutlookEvent(event) {
  // Map Microsoft Graph event shape to Google Calendar shape for renderer compatibility
  const stripHtml = (html) => {
    if (!html) return '';
    return html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:div|p|tr|li|h[1-6])>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/(\s*\n){3,}/g, '\n\n')
      .trim();
  };

  const ensureUtcSuffix = (dt) => {
    if (!dt) return undefined;
    return dt.endsWith('Z') ? dt : dt + 'Z';
  };

  // Map Outlook responseStatus.response → the common enum used downstream.
  // 'tentativelyAccepted' is the Outlook wire name for what Google calls 'tentative';
  // 'notResponded' maps to Google's 'needsAction'. 'none' / missing → 'unknown'
  // so the downstream filter defaults to "show" rather than guessing.
  const mapOutlookResponse = (r) => {
    switch (r) {
      case 'accepted': return 'accepted';
      case 'declined': return 'declined';
      case 'tentativelyAccepted': return 'tentative';
      case 'notResponded': return 'needsAction';
      case 'organizer': return 'organizer';
      default: return 'unknown';
    }
  };

  return {
    id: event.id,
    summary: event.subject || 'No title',
    description: stripHtml(event.body?.content),
    start: {
      dateTime: ensureUtcSuffix(event.start?.dateTime),
      timeZone: 'UTC'
    },
    end: {
      dateTime: ensureUtcSuffix(event.end?.dateTime),
      timeZone: 'UTC'
    },
    attendees: (event.attendees || []).map(a => ({
      email: a.emailAddress?.address || '',
      displayName: a.emailAddress?.name || '',
      responseStatus: a.status?.response || ''
    })),
    htmlLink: event.webLink,
    conferenceData: event.isOnlineMeeting && event.onlineMeeting ? {
      entryPoints: [{ uri: event.onlineMeeting.joinUrl, entryPointType: 'video' }]
    } : undefined,
    // Carried forward for normalizeCalendarEvent — Outlook reports these at the
    // top level so we don't need to inspect attendees to find "self".
    isAllDay: event.isAllDay === true,
    isCancelled: event.isCancelled === true,
    selfResponseStatus: mapOutlookResponse(event.responseStatus?.response)
  };
}

// ── Google Calendar: IPC Handlers ───────────────────────────────────────

ipcMain.handle('google-auth-start', async () => {
  try {
    await startGoogleAuth();
    // Only disconnect Outlook after Google auth succeeds
    invalidatePreMeetingCalendar();
    deleteOutlookTokens();
    if (!IS_E2E) void schedulePreMeetingNotifications();
    trackEvent('calendar_connected', { provider: 'google' });
    refreshIdentitySuperProperties();
    return { success: true };
  } catch (error) {
    console.error('Google auth failed:', error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('google-auth-status', async () => {
  try {
    const tokens = loadGoogleTokens();
    return { success: true, connected: !!tokens, email: tokens?.email ?? null };
  } catch {
    return { success: false, connected: false };
  }
});

ipcMain.handle('google-auth-cancel', async () => {
  const cancelled = cancelActiveGoogleAuth();
  return { success: true, cancelled };
});

ipcMain.handle('google-auth-disconnect', async () => {
  try {
    invalidatePreMeetingCalendar();
    // Best-effort token revocation
    const tokens = loadGoogleTokens();
    // Disconnect locally before awaiting the remote revocation. A scheduler
    // fetch started during that await must not rediscover this connection.
    deleteGoogleTokens();
    if (tokens && tokens.access_token) {
      try {
        await mainHttp().revokeGoogleToken(tokens.access_token);
      } catch {
        // Best-effort revocation -- ignore errors
      }
    }

    if (!IS_E2E) void schedulePreMeetingNotifications();

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('google-auth-changed');
    }

    trackEvent('calendar_disconnected', { provider: 'google' });
    refreshIdentitySuperProperties();
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Map Google attendee.responseStatus → the common enum. Google uses the same
// strings as our enum for the four "real" states, so this is mostly identity.
function mapGoogleResponse(r) {
  switch (r) {
    case 'accepted': return 'accepted';
    case 'declined': return 'declined';
    case 'tentative': return 'tentative';
    case 'needsAction': return 'needsAction';
    default: return 'unknown';
  }
}

// Returns null for cancelled events so the caller can drop them. Google marks
// them with status === 'cancelled'; Outlook with isCancelled === true (carried
// through from normalizeOutlookEvent). Declined events are also dropped here —
// the renderer used to filter them client-side, but that left any new surface
// (notifications, auto-detection, future features) one bug away from showing
// a meeting the user explicitly said "no" to. Dropping at the IPC boundary
// makes "events" the authoritative "things the user is attending" list.
function normalizeCalendarEvent(event) {
  if (event.status === 'cancelled' || event.isCancelled === true) return null;

  const start =
    event.start?.dateTime ||
    event.start?.date ||
    (typeof event.start === 'string' ? event.start : '');
  const end =
    event.end?.dateTime ||
    event.end?.date ||
    (typeof event.end === 'string' ? event.end : '');

  // All-day events have date-only start/end ("YYYY-MM-DD") on Google. Outlook
  // carries an explicit flag through normalizeOutlookEvent.
  const isAllDay =
    event.isAllDay === true ||
    (!event.start?.dateTime && !!event.start?.date);

  // Self response. Outlook hands us the answer directly (top-level
  // responseStatus → carried through as selfResponseStatus). Google requires
  // finding the attendee with self === true; if there's no attendees list at
  // all the event is calendar-only (e.g. a self-blocked focus block) so treat
  // it as 'organizer' — show it, never label it as declined.
  let responseStatus = event.selfResponseStatus;
  if (!responseStatus) {
    if (Array.isArray(event.attendees) && event.attendees.length > 0) {
      const self = event.attendees.find((a) => a && a.self === true);
      if (self) {
        // A declined response wins over the organizer flag — if the user
        // organised a meeting and then later declined their own attendance
        // (Google lets you do this), we want the event dropped just like
        // any other declined invite. The previous short-circuit
        // (`self.organizer ? 'organizer' : …`) silently kept declined-by-
        // organizer events in the carousel.
        const raw = mapGoogleResponse(self.responseStatus);
        if (raw === 'declined') {
          responseStatus = 'declined';
        } else {
          responseStatus = self.organizer ? 'organizer' : raw;
        }
      } else {
        responseStatus = 'unknown';
      }
    } else {
      // Attendee-less on a calendar the user doesn't own (shared/subscribed) is
      // someone else's event: not 'organizer', or accepted-only would auto-open it.
      responseStatus = !event.organizer || event.organizer.self === true ? 'organizer' : 'unknown';
    }
  }

  // Drop events the user explicitly declined — see function header comment.
  if (responseStatus === 'declined') return null;

  const GOOGLE_COLORS = {
    '1': '#7986cb', // Lavender
    '2': '#33b679', // Sage
    '3': '#8e24aa', // Grape
    '4': '#e67c73', // Flamingo
    '5': '#f6bf26', // Banana
    '6': '#f4511e', // Tangerine
    '7': '#039be5', // Peacock
    '8': '#616161', // Graphite
    '9': '#3f51b5', // Blueberry
    '10': '#0b8043', // Basil
    '11': '#d50000'  // Tomato
  };

  let eventColor = undefined;
  if (event.colorId && GOOGLE_COLORS[event.colorId]) {
    eventColor = GOOGLE_COLORS[event.colorId];
  } else if (Array.isArray(event.categories)) {
    const OUTLOOK_CATEGORY_COLORS = {
      'red category': '#F43F5E',
      'orange category': '#F97316',
      'yellow category': '#EAB308',
      'green category': '#10B981',
      'blue category': '#3B82F6',
      'purple category': '#A855F7',
    };
    for (const cat of event.categories) {
       const lowerCat = cat.toLowerCase();
       if (OUTLOOK_CATEGORY_COLORS[lowerCat]) {
         eventColor = OUTLOOK_CATEGORY_COLORS[lowerCat];
         break;
       }
    }
  }

  if (!eventColor && event.calendarBackgroundColor) {
    eventColor = event.calendarBackgroundColor;
  }

  return {
    id: event._sourceCalendarId ? `${event._sourceCalendarId}_${event.id}` : event.id,
    title: event.summary || event.title || 'No title',
    start,
    end,
    meeting_url:
      event.hangoutLink ||
      event.onlineMeeting?.joinUrl ||
      event.meeting_url ||
      event.conferenceData?.entryPoints?.find((p) => p.entryPointType === 'video')?.uri ||
      undefined,
    is_all_day: isAllDay,
    response_status: responseStatus,
    own_calendar: event._ownCalendar === true,
    color: eventColor,
  };
}

ipcMain.handle('get-calendar-events', async () => {
  try {
    // Check which provider is connected (only one at a time)
    const googleToken = await getValidAccessToken();
    if (googleToken) {
      const raw = await fetchCalendarEvents(googleToken);
      return { success: true, events: raw.map(normalizeCalendarEvent).filter(Boolean) };
    }

    const outlookToken = await getValidOutlookAccessToken();
    if (outlookToken) {
      const raw = await fetchOutlookCalendarEvents(outlookToken);
      return { success: true, events: raw.map(normalizeCalendarEvent).filter(Boolean) };
    }

    return { success: false, needsAuth: true };
  } catch (error) {
    console.error('Failed to fetch calendar events:', error.message);
    return { success: false, error: error.message };
  }
});

// Pick the calendar event most likely to be the one the user is joining now.
// INTENTIONAL DUPLICATION: this algorithm is kept in lockstep with
// `app/renderer/src/lib/calendar.ts` → `pickInProgressEvent` (same
// constants, filters, and tie-break order). The two
// surfaces (auto-detect-meeting notification here + hero copy in the
// renderer) keep their own copy because main and renderer can't share
// ESM modules. If you change the constants or matching rules, update
// BOTH or the notification and the hero will disagree about what counts
// as "in a meeting now".
// Match window:
//   - opens 5 min before the scheduled start (early-join grace)
//   - closes at the scheduled end, OR 10 min after start, whichever is later
// The 10-min floor only matters for meetings shorter than 10 min: a 5-min
// standup that overruns by a couple of minutes still matches when the user
// joins late. Long meetings are unaffected (their end is past start+10).
// Priority:
//   1. Genuinely in-progress (now within real [start, end))
//   2. Upcoming (start is still in the future) — soonest first
//   3. Recently ended but still within the late-floor — most recently ended
// (2) beats (3) so a short event that overran the floor cannot block the next
// real upcoming meeting.
// All-day events are skipped — their start is a date-only string ("YYYY-MM-DD")
// with no 'T' separator, spans midnight to midnight, and would mistag every
// meeting that day (e.g. "On vacation" appearing in every recording's title).
function pickCurrentCalendarEvent(events, now = new Date()) {
  const EARLY_GRACE_MS = 5 * 60 * 1000;
  const LATE_FLOOR_MS = 10 * 60 * 1000;
  const nowMs = now.getTime();
  const candidates = [];
  for (const e of events) {
    if (!e || typeof e.start !== 'string' || typeof e.end !== 'string') continue;
    if (!e.start.includes('T') || !e.end.includes('T')) continue;
    if (e.is_all_day === true) continue;
    if (e.response_status === 'declined') continue;
    const startMs = new Date(e.start).getTime();
    const endMs = new Date(e.end).getTime();
    if (!isFinite(startMs) || !isFinite(endMs)) continue;
    const closesAt = Math.max(endMs, startMs + LATE_FLOOR_MS);
    if (nowMs >= startMs - EARLY_GRACE_MS && nowMs < closesAt) {
      candidates.push({ event: e, startMs, endMs });
    }
  }
  if (candidates.length === 0) return null;

  const inProgress = candidates.filter((c) => c.startMs <= nowMs && nowMs < c.endMs);
  if (inProgress.length > 0) {
    inProgress.sort((a, b) => b.startMs - a.startMs);
    return inProgress[0].event;
  }
  const upcoming = candidates.filter((c) => c.startMs > nowMs);
  if (upcoming.length > 0) {
    upcoming.sort((a, b) => a.startMs - b.startMs);
    return upcoming[0].event;
  }
  candidates.sort((a, b) => b.endMs - a.endMs);
  return candidates[0].event;
}

// Fetches from whichever provider is connected, applies a hard timeout so a
// slow API never blocks the "Meeting detected" notification. The timeout
// aborts the in-flight request (via AbortController) so we don't leak the
// HTTPS request after fallback. The list is cached briefly and a recent one
// covers a failed lookup (calendar-now.js). Returns the matched event or null.
async function fetchCalendarEventsForDetection(timeoutMs) {
  // E2E: a spec supplies the calendar as a JSON file of normalised events
  // (auto-record.t2). Unpackaged only, like the other seams.
  if (ALLOW_E2E_PATH_SEAMS && process.env.STENOAI_E2E_CALENDAR_EVENTS) {
    return JSON.parse(fs.readFileSync(process.env.STENOAI_E2E_CALENDAR_EVENTS, 'utf8'));
  }
  const controller = new AbortController();
  const signal = controller.signal;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  // The token refresh takes no signal; the whole lookup still ends at the
  // timeout (a refresh that finishes later is simply saved for next time).
  const bounded = (promise) => new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error(`timed out after ${timeoutMs}ms`));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
  try {
    if (loadGoogleTokens()) {
      const token = await bounded(getValidAccessToken());
      // Still connected but no token: a failed refresh, not "no calendar"
      // (a revoked grant deletes the tokens, which is).
      if (!token) {
        if (loadGoogleTokens()) throw new Error('Google token refresh failed');
        return null;
      }
      const raw = await bounded(fetchCalendarEvents(token, 50, signal, { strict: true }));
      return raw.map(normalizeCalendarEvent).filter(Boolean);
    }
    if (loadOutlookTokens()) {
      const token = await bounded(getValidOutlookAccessToken());
      if (!token) {
        if (loadOutlookTokens()) throw new Error('Outlook token refresh failed');
        return null;
      }
      const raw = await bounded(fetchOutlookCalendarEvents(token, 50, signal, { strict: true }));
      return raw.map(normalizeCalendarEvent).filter(Boolean);
    }
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

const detectionCalendar = createCalendarEventsSource({
  fetchEvents: () => fetchCalendarEventsForDetection(1500),
  log: (message) => sendDebugLog(`[auto-detect] ${message}`),
});

// fresh: a list fetched now (or by a lookup already running), never the
// cached or stale one. For decisions that start or resume a recording without
// asking (#262).
async function getCalendarEventForNow({ fresh = false } = {}) {
  try {
    const events = await detectionCalendar.getEvents({ fresh });
    if (!events) return null;
    return pickCurrentCalendarEvent(events);
  } catch (err) {
    sendDebugLog(`[auto-detect] calendar lookup failed: ${err.message}`);
    return null;
  }
}

// ── Pre-meeting notification ────────────────────────────────────────────
// ~2 min before a scheduled calendar meeting, fire a heads-up notification;
// clicking it focuses Steno. INDEPENDENT of auto-detect (which is mic-based and
// prompts to record): this is calendar-time based and only focuses — never
// records — so there's no recording conflict. Suppressed for a meeting we're
// already recording (matched by calendar event id).
const PREMEETING_RESCHEDULE_MS = 10 * 60 * 1000;   // re-poll the calendar this often
const premeetingTimers = new Map();                // eventId -> setTimeout handle
const premeetingFiredIds = new Map();              // eventId -> start (ms) when it fired
const openedMeetingIds = new Map();                // eventId -> start (ms) of the occurrence whose link was opened (click or auto)
let knownEventTimes = new Map();                   // eventId -> { startMs, start, end } from the last scheduler fetch
let lastMeetingOpen = null;                        // { at, endMs } of the latest successful link open
let calendarConnectionGeneration = 0;             // invalidate in-flight fetches on disconnect
let premeetingRescheduleTimer = null;

// Fetch upcoming events from whichever provider is connected (mirrors
// getCalendarEventForNow's fetch). Returns the normalized event array, or null
// when no calendar is connected / the fetch fails.
// Sentinel: a calendar IS connected but this fetch failed transiently (network
// blip / timeout). Distinct from "no calendar connected" so the scheduler can
// KEEP existing timers on a blip (don't drop a reminder for a meeting starting
// in the re-poll gap) but CLEAR them on a real disconnect (no stale reminders).
const SCHEDULER_FETCH_FAILED = Symbol('scheduler-fetch-failed');

async function fetchCalendarEventsForScheduler(timeoutMs = 4000) {
  const generation = calendarConnectionGeneration;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // A token getter returns null both when nothing is connected and when a
    // refresh failed for a moment; only in the second case are tokens still
    // stored. That is a fetch blip, not a disconnect, so the reminders stay,
    // unless the other calendar gives a token.
    const googleToken = await getValidAccessToken();
    if (generation !== calendarConnectionGeneration) return null;
    const googleBlip = !googleToken && Boolean(loadGoogleTokens());
    if (googleToken) {
      const raw = await fetchCalendarEvents(googleToken, 50, controller.signal);
      if (generation !== calendarConnectionGeneration) return null;
      return raw.map(normalizeCalendarEvent).filter(Boolean);
    }
    const outlookToken = await getValidOutlookAccessToken();
    if (generation !== calendarConnectionGeneration) return null;
    if (!outlookToken && loadOutlookTokens()) return SCHEDULER_FETCH_FAILED;
    if (outlookToken) {
      const raw = await fetchOutlookCalendarEvents(outlookToken, 50, controller.signal);
      if (generation !== calendarConnectionGeneration) return null;
      return raw.map(normalizeCalendarEvent).filter(Boolean);
    }
    return googleBlip ? SCHEDULER_FETCH_FAILED : null; // null: no calendar connected
  } catch (err) {
    if (generation !== calendarConnectionGeneration) return null;
    sendDebugLog(`[premeeting] calendar fetch failed: ${err.message}`);
    return SCHEDULER_FETCH_FAILED; // transient — caller keeps existing timers
  } finally {
    clearTimeout(timeoutId);
  }
}

function invalidatePreMeetingCalendar() {
  calendarConnectionGeneration += 1;
  // Meeting detection must not keep matching the previous account's events.
  detectionCalendar.clear();
  clearPreMeetingTimers();
  knownEventTimes.clear();
}

// Content-free periodic snapshot of the connected calendar -- the usage
// denominator for "% of calendar meetings recorded" (joined against
// recording_started's matched_calendar_event/provider). Only counts,
// enums and provider breakdowns are ever sent; titles/attendees/URLs are
// discarded after the enum lookup. Throttled to <=1/day per window so the
// 10-min premeeting re-poll doesn't spam PostHog.
//
// The throttle timestamp is persisted to disk (not just an in-memory
// variable) so restarting the app doesn't reset it -- an in-memory-only
// throttle would re-fire on every single launch, since a fresh process
// always starts with "never sent", defeating the <=1/day intent for anyone
// who quits and reopens the app more than once a day.
function getCalendarSnapshotMarkerPath() {
  return path.join(getUserDataDir(), '.last-calendar-snapshot');
}

function readLastCalendarSnapshotAtMs() {
  try {
    const parsed = parseInt(fs.readFileSync(getCalendarSnapshotMarkerPath(), 'utf-8').trim(), 10);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch (_) {
    return 0;
  }
}

function writeLastCalendarSnapshotAtMs(ms) {
  try {
    fs.writeFileSync(getCalendarSnapshotMarkerPath(), String(ms));
  } catch (_) {
    // Best-effort -- a failed write just means the throttle resets on next launch
  }
}

// null = not yet loaded from disk this process. Loaded lazily on first call
// (rather than at module load) since this only matters once the premeeting
// scheduler actually starts ticking.
let lastCalendarSnapshotAtMs = null;
const CALENDAR_SNAPSHOT_INTERVAL_MS = 24 * 60 * 60 * 1000;

function maybeTrackCalendarSnapshot(events, now = new Date()) {
  // Skip entirely -- including the marker read/write -- when telemetry is
  // off. trackEvent() would no-op below regardless, but writing the marker
  // anyway would advance the <=1/day throttle for a snapshot that was never
  // actually sent, silently suppressing the first REAL snapshot for up to
  // 24h after the user later re-enables telemetry.
  if (!telemetryEnabled || !posthogClient || !anonymousId) return;
  if (lastCalendarSnapshotAtMs === null) {
    lastCalendarSnapshotAtMs = readLastCalendarSnapshotAtMs();
  }
  const nowMs = now.getTime();
  if (nowMs - lastCalendarSnapshotAtMs < CALENDAR_SNAPSHOT_INTERVAL_MS) return;
  lastCalendarSnapshotAtMs = nowMs;
  writeLastCalendarSnapshotAtMs(nowMs);

  const { today, week } = summarizeCalendarSnapshot(events, now);
  trackEvent('calendar_snapshot', { window: 'today', ...today });
  trackEvent('calendar_snapshot', { window: 'week', ...week });
}

// The single fire path, shared by the armed timer and the
// show-premeeting-notification test seam. Returns {shown, action} with action
// 'auto' | 'ask' | 'heads-up' | null. No internal firedIds dedupe (the scheduler
// owns that, skipping already-fired ids on re-poll) so the seam can drive it
// repeatedly in tests. `allowAuto` is false for renderer-supplied events so a
// production renderer can never trigger a no-click open.
async function firePreMeetingNotification(event, { allowAuto = true, verifyFresh = false, fetchFresh = fetchCalendarEventsForScheduler, testMicGuardAvailable } = {}) {
  premeetingTimers.delete(event.id);
  const decide = (ev) => {
    const nowMs = Date.now();
    // Already recording this meeting: never open or ask, whatever the mode.
    if (currentRecordingSessionName && currentRecordingSessionName === ev.title) return null;
    return decideMeetingOpen(ev, loadAutoOpenSettings(), {
      alreadyOpened: openedMeetingIds.has(ev.id),
      micActive: micActiveApps.size > 0 || !(
        testMicGuardAvailable !== undefined && ALLOW_E2E_PATH_SEAMS
          ? testMicGuardAvailable === true
          : isMicGuardAvailable({
            platform: process.platform,
            supported: isAutoDetectSupported(),
            enabled: loadAutoDetectMeetingsEnabled(),
            monitorRunning: isMonitorListening(micMonitorProc, linuxMicTracker),
          })
      ),
      recordingOther: Boolean(currentRecordingSessionName),
      overlapping: isOverlapping(lastMeetingOpen, ev, nowMs),
      allowAuto,
    }, nowMs);
  };
  let action = decide(event);

  // The armed event can be up to PREMEETING_RESCHEDULE_MS stale. Both automatic
  // opens and Ask prompts must use the current calendar state.
  if ((action === 'auto' || action === 'ask') && verifyFresh) {
    const fresh = await fetchFresh();
    if (Array.isArray(fresh)) {
      const current = fresh.find((e) => e.id === event.id);
      if (!current || current.response_status === 'declined') return { shown: false, action: null };
      if (current.start !== event.start) {
        void schedulePreMeetingNotifications();
        return { shown: false, action: null };
      }
      event = current;
      action = decide(event);
    } else if (fresh === SCHEDULER_FETCH_FAILED) {
      if (action === 'auto') action = 'ask';
    } else {
      return { shown: false, action: null };
    }
  }
  const startMs = new Date(event.start).getTime();
  if (action) {
    premeetingFiredIds.set(event.id, startMs);
  }

  if (action === 'auto') {
    // Reserve the slot before the await so a concurrent fire sees this open and
    // downgrades to ask; restored below if the open fails.
    const openedAt = Date.now();
    const reserved = { at: openedAt, endMs: openReservationEndMs(event, openedAt) };
    const prevOpen = lastMeetingOpen;
    lastMeetingOpen = reserved;
    openedMeetingIds.set(event.id, startMs);
    try {
      await shell.openExternal(new URL(event.meeting_url).href);
      showMeetingOpenToast(event, 'auto');
      return { shown: true, action: 'auto' };
    } catch (e) {
      sendDebugLog(`[premeeting] auto-open failed, asking instead: ${e.message}`);
      if (lastMeetingOpen === reserved) lastMeetingOpen = prevOpen;
      openedMeetingIds.delete(event.id);
      showMeetingOpenToast(event, 'ask');
      return { shown: true, action: 'ask' };
    }
  }
  if (action === 'ask') {
    showMeetingOpenToast(event, 'ask');
    return { shown: true, action: 'ask' };
  }

  // Gate: the dedicated "Scheduled meetings" toggle — independent of the
  // "Post meeting notifications" master switch (see premeetingNotificationsEnabled).
  if (!(await premeetingNotificationsEnabled())) return { shown: false, action: null };
  // Suppress only while we're recording THIS meeting — matched by name. A
  // recording started from a calendar event is named after its title (auto-detect
  // accept + Home upcoming-card both pass event.title), so the live session name
  // equals the reminder's event title. Key off currentRecordingSessionName — the
  // AUTHORITATIVE "which meeting is live" signal: set on start, cleared only on a
  // real stop (NOT on a transient capture flap, see system-audio-recording-state),
  // and null whenever there's no active session. Deliberately NOT gated on the
  // volatile systemAudioRecordingActive, which flips false on every capture blip
  // and would let a reminder through mid-recording during a flap. A name can't be
  // stale here (stop clears it), so there's no risk of suppressing a later
  // meeting. Title collisions (two same-named meetings) are an accepted edge for a
  // heads-up notification.
  if (currentRecordingSessionName && currentRecordingSessionName === event.title) {
    sendDebugLog('[premeeting] suppressed — already recording this event');
    return { shown: false, action: null };
  }

  const notif = new Notification({ title: event.title || 'Meeting starting' });
  // The pre-meeting toast carries a richer payload (time / meeting URL /
  // attendees) and keeps its legacy renderer-side handlers (Join & take notes,
  // focus-on-body-tap) plus its own click/dismiss analytics. `premeeting: true`
  // tells NotificationToast to use that path instead of the generic
  // action/body-click bridge the other notifications use.
  notif.payload.premeeting = true;
  notif.payload.time = event.start
    ? new Date(event.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';
  notif.payload.meeting_url = event.meeting_url;
  notif.payload.event_id = event.id;
  // The calendar's own colour for the accent bar; the toast stays neutral
  // without one (#412).
  if (event.color) notif.payload.color = event.color;
  notif.payload.attendees = event.attendees
    ? event.attendees.map((a) => a.name || a.email).join(', ')
    : '';
  // Only count a PASSIVE dismiss here (15s auto-close or being superseded). An
  // active click/X-dismiss is tracked by the renderer, which also flags
  // _analyticsInteracted via close-notification-window — so skip it here to
  // avoid double-counting. This is the same split the old createNotificationWindow
  // used, preserved verbatim.
  //
  // Read THIS notif's own window (notif._window), never the module-level
  // `notificationWindow`: when this toast is superseded, the successor reassigns
  // `notificationWindow` (and resets its `_analyticsInteracted` to false) before
  // this 'close' fires, so reading the module-level var would attribute this
  // toast's dismissal to the NEXT toast's interaction flag — dropping or
  // duplicating the dismiss. The per-instance window keeps the flag correct.
  let premeetingShown = false;
  notif.once('show', () => {
    premeetingShown = true;
    trackEvent('notification_shown', { type: 'premeeting' });
  });
  notif.on('close', () => {
    if (premeetingShown && !notif._nativeInteracted && (!notif._window || !notif._window._analyticsInteracted)) {
      trackEvent('notification_dismissed', { type: 'premeeting' });
    }
  });
  notif.show();

  // Mark fired only after we've actually shown it, so an unshowable notif
  // (no OS support) isn't permanently skipped by the scheduler's dedupe.
  premeetingFiredIds.set(event.id, new Date(event.start).getTime());
  return { shown: true, action: 'heads-up' };
}

// Toast for the auto-open flow. 'auto' is informational (explains the window that
// just appeared, so no Join); 'ask' carries autoOpen so the toast renders "Open".
function showMeetingOpenToast(event, kind) {
  const title = String(event.title || 'meeting').replace(/\p{Cc}+/gu, ' ');
  const notif = new Notification({ title: kind === 'auto' ? `Opening ${title}` : `Open ${title}?` });
  if (kind === 'ask') {
    notif.payload.premeeting = true;
    notif.payload.autoOpen = 'ask';
    notif.payload.meeting_url = event.meeting_url;
    notif.payload.event_id = event.id;
    // Shown under the title so a misleading title can't hide where the link goes.
    try { notif.payload.body = new URL(event.meeting_url).hostname; } catch (_) { /* decide already vetted the URL */ }
    notif.payload.time = event.start
      ? new Date(event.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';
    if (event.color) notif.payload.color = event.color;
  }
  notif.once('show', () => trackEvent('notification_shown', { type: kind === 'auto' ? 'meeting_open_auto' : 'meeting_open_ask' }));
  notif.show();
}

// Renderer → main: the active toast was closed by an explicit user action (a
// Join/body tap, an action button, or the X). Flags _analyticsInteracted so the
// pre-meeting path doesn't ALSO count a passive dismiss for the same toast, then
// closes the window (which fires the notification's 'close' event).
// Only the toast window itself may drive these; the sender check keeps another
// renderer (the main window, a future one) from closing or clicking a toast.
const fromToastWindow = (event) =>
  notificationWindow && !notificationWindow.isDestroyed() &&
  event.sender === notificationWindow.webContents;

ipcMain.handle('close-notification-window', (event) => {
  if (fromToastWindow(event)) {
    notificationWindow._analyticsInteracted = true;
    notificationWindow.close();
  }
});

// Renderer → main: an action button was tapped on the generic (non-pre-meeting)
// toast. Re-emit as the notification's 'action' event (the button index on
// details.actionIndex, matching Electron's Notification 'action' event) so the call site's
// existing `.on('action', ...)` handler + trackNotificationLifecycle both fire.
ipcMain.on('notification-action-clicked', (event, { actionId, notifId } = {}) => {
  if (fromToastWindow(event)) {
    const notif = notificationWindow._activeCustomNotification;
    if (notif && notif.payload.id === notifId) {
      const index = notif.payload.actions.findIndex((a) => a.id === actionId);
      if (index === -1) return;
      notificationWindow._analyticsInteracted = true;
      // Electron 42 shape: the index lives on details.actionIndex; the old
      // positional index argument is deprecated (#412).
      notif.emit('action', { actionIndex: index });
    }
  }
});

// Renderer → main: the body of the generic toast was tapped. Re-emit as the
// notification's 'click' event so the call site's `.on('click', ...)` handler +
// trackNotificationLifecycle both fire.
ipcMain.on('notification-body-clicked', (event, { notifId } = {}) => {
  if (fromToastWindow(event)) {
    const notif = notificationWindow._activeCustomNotification;
    if (notif && notif.payload.id === notifId) {
      notificationWindow._analyticsInteracted = true;
      notif.emit('click');
    }
  }
});

function clearPreMeetingTimers() {
  for (const t of premeetingTimers.values()) clearTimeout(t);
  premeetingTimers.clear();
}

// (Re)arm timers from the latest calendar fetch. Idempotent: clears prior timers
// and re-arms, so moved/cancelled events drop out and new ones get picked up.
// Skips ids already fired this session and events already inside the lead window
// (don't backfire). Gated on the master notifications toggle + a connected
// calendar: a disconnect clears armed timers; a transient fetch blip keeps them.
// Three uncoalesced callers can invoke this (the periodic re-poll timer, the
// premeeting-notifications toggle, and app-ready startup) — without this
// guard, two overlapping runs both clear + rebuild premeetingTimers, and
// whichever finishes last wins the re-arm. In practice the two calendar
// snapshots involved are seconds apart and the next re-poll self-heals, but
// coalescing overlapping calls onto the same in-flight run closes it outright.
let premeetingScheduleInFlight = null;
let premeetingRearmRequested = false;

function schedulePreMeetingNotifications() {
  if (premeetingScheduleInFlight) {
    // The in-flight run may have read settings before this change; rerun once after it.
    premeetingRearmRequested = true;
    return premeetingScheduleInFlight;
  }
  premeetingScheduleInFlight = schedulePreMeetingNotificationsImpl().finally(() => {
    premeetingScheduleInFlight = null;
    if (premeetingRearmRequested) {
      premeetingRearmRequested = false;
      void schedulePreMeetingNotifications();
    }
  });
  return premeetingScheduleInFlight;
}

async function schedulePreMeetingNotificationsImpl() {
  const generation = calendarConnectionGeneration;
  // Fetched once, shared by the calendar_snapshot metric (below) and the
  // premeeting-arming logic (further down) -- avoids a second calendar API
  // call every 10-min re-poll. The snapshot is intentionally NOT gated on
  // the notifications toggle -- it's a usage metric, not a notification, and
  // gating it would bias the "% of meetings recorded" metric toward users
  // who have notifications on.
  const events = await fetchCalendarEventsForScheduler();
  if (generation !== calendarConnectionGeneration) return;
  if (events && events !== SCHEDULER_FETCH_FAILED) {
    maybeTrackCalendarSnapshot(events);
  }

  const settings = loadAutoOpenSettings();
  const premeetingEnabled = await premeetingNotificationsEnabled();
  if (generation !== calendarConnectionGeneration) return;
  if (!premeetingEnabled && settings.mode === 'off') {
    clearPreMeetingTimers();
    return;
  }
  if (events === SCHEDULER_FETCH_FAILED) return; // transient blip — keep existing timers
  if (!events) {
    // No calendar connected — drop any reminders armed while it was. (A transient
    // fetch error returns the sentinel above and is handled differently.)
    clearPreMeetingTimers();
    return;
  }
  const nowMs = Date.now();
  // Forget fired ids once the event left the fetch (cancelled / past the window)
  // or was rescheduled (start differs from when it fired), so it can fire again.
  // Keeps both sets bounded across a long-running session.
  const startById = new Map(events.map((e) => [e.id, new Date(e.start).getTime()]));
  for (const [id, firedStart] of premeetingFiredIds) {
    const startMs = startById.get(id);
    if (startMs === undefined || startMs !== firedStart) {
      premeetingFiredIds.delete(id);
    }
  }
  knownEventTimes = new Map(events.map((e) => [e.id, { startMs: new Date(e.start).getTime(), start: e.start, end: e.end }]));
  // null = opened before the scheduler knew the event; adopt the current start.
  for (const [id, openedStart] of openedMeetingIds) {
    const startMs = startById.get(id);
    if (startMs === undefined || (openedStart !== null && openedStart !== startMs)) openedMeetingIds.delete(id);
    else if (openedStart === null) openedMeetingIds.set(id, startMs);
  }
  clearPreMeetingTimers();
  const plan = planPremeetingTimers(events, settings, { premeetingEnabled, firedIds: premeetingFiredIds, openedIds: openedMeetingIds }, nowMs);
  for (const { event: e, delayMs } of plan) {
    premeetingTimers.set(e.id, setTimeout(() => { void firePreMeetingNotification(e, { verifyFresh: true }); }, delayMs));
  }
  sendDebugLog(`[premeeting] armed ${premeetingTimers.size} notification(s)`);
}

// Run once at app ready + on a periodic re-poll so newly-added/moved events get
// armed and cancelled ones drop. Safe to call repeatedly.
function startPreMeetingScheduler() {
  void schedulePreMeetingNotifications();
  if (premeetingRescheduleTimer) clearInterval(premeetingRescheduleTimer);
  premeetingRescheduleTimer = setInterval(() => {
    void schedulePreMeetingNotifications();
  }, PREMEETING_RESCHEDULE_MS);
}

// Test seam + the production render path's IPC mirror. The armed timer calls
// firePreMeetingNotification directly; this lets e2e drive the gate + suppression
// deterministically (returns `shown` like the other notification handlers). The
// renderer never calls this in production.
ipcMain.handle('show-premeeting-notification', async (_event, payload) => {
  try {
    const event = payload && payload.event;
    if (!event || !event.id) return { success: false, error: 'event with id required' };
    // Synthetic scheduler inputs are available only in unpackaged E2E runs.
    // In production the renderer cannot claim a live mic guard or fresh event.
    const testState = ALLOW_E2E_PATH_SEAMS ? payload.testState : null;
    if (testState && Array.isArray(testState.knownEvents)) {
      knownEventTimes = new Map(testState.knownEvents.map((e) =>
        [e.id, { startMs: new Date(e.start).getTime(), start: e.start, end: e.end }]));
    }
    if (testState && Number.isFinite(testState.ageLastOpenMs) && lastMeetingOpen) {
      lastMeetingOpen.at = Date.now() - testState.ageLastOpenMs;
    }
    if (testState && testState.skipFire === true) return { success: true, shown: false, action: null };
    const options = { allowAuto: ALLOW_E2E_PATH_SEAMS };
    if (testState) {
      options.testMicGuardAvailable = testState.micGuardAvailable;
      if (testState.freshEvents !== undefined) {
        options.verifyFresh = true;
        options.fetchFresh = async () => testState.freshEvents === 'failed'
          ? SCHEDULER_FETCH_FAILED : testState.freshEvents;
      }
    }
    const { shown, action } = await firePreMeetingNotification(event, options);
    return { success: true, shown, action };
  } catch (e) {
    sendDebugLog(`Failed to show pre-meeting notification: ${e.message}`);
    return { success: false, error: e.message };
  }
});

// ── Outlook Calendar: IPC Handlers ──────────────────────────────────────

ipcMain.handle('outlook-auth-start', async () => {
  try {
    await startOutlookAuth();
    // Only disconnect Google after Outlook auth succeeds
    invalidatePreMeetingCalendar();
    deleteGoogleTokens();
    if (!IS_E2E) void schedulePreMeetingNotifications();
    trackEvent('calendar_connected', { provider: 'outlook' });
    refreshIdentitySuperProperties();
    return { success: true };
  } catch (error) {
    console.error('Outlook auth failed:', error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('outlook-auth-status', async () => {
  try {
    const tokens = loadOutlookTokens();
    return { success: true, connected: !!tokens, email: tokens?.email ?? null };
  } catch {
    return { success: false, connected: false };
  }
});

ipcMain.handle('outlook-auth-cancel', async () => {
  const cancelled = cancelActiveOutlookAuth();
  return { success: true, cancelled };
});

ipcMain.handle('outlook-auth-disconnect', async () => {
  try {
    invalidatePreMeetingCalendar();
    deleteOutlookTokens();
    if (!IS_E2E) void schedulePreMeetingNotifications();

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('outlook-auth-changed');
    }

    trackEvent('calendar_disconnected', { provider: 'outlook' });
    refreshIdentitySuperProperties();
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── Organisation adapter (enterprise mode) ──────────────────────────────────
// Talks to the customer's self-hosted Steno adapter for shared notes, AI
// proxying, and S3-backed artifacts. Session token + adapter URL are
// persisted with safeStorage; the renderer never sees the JWT directly,
// it goes through these IPC handlers.

function getOrgSessionPath() {
  return path.join(getUserDataDir(), '.org-session');
}

// Decode the JWT's payload segment and check whether it's already past its
// `exp` claim. The adapter signs with HS256 so we *cannot* verify the
// signature client-side, but the `exp` timestamp is the part the adapter
// itself enforces — if it's in the past, the next authenticated request
// will get a 401 anyway. Checking here lets org-status and the sidebar
// reflect reality without first having to make a request and watch it fail.
//
// We treat malformed/unparseable tokens as expired (defensive) so a corrupt
// session file kicks the user back to sign-in instead of leaving them in a
// "signed in but every request fails" limbo.
function decodeJwtExp(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(
      Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
    );
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch (_) {
    return null;
  }
}

function isJwtExpired(token) {
  const exp = decodeJwtExp(token);
  if (exp === null) return true;
  // 30-second skew buffer so a request fired right at the boundary doesn't
  // race the adapter to "valid → expired" mid-flight.
  return exp <= Math.floor(Date.now() / 1000) + 30;
}

function saveOrgSession(session) {
  try {
    const dir = path.dirname(getOrgSessionPath());
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const encrypted = getSafeStorage().encryptString(JSON.stringify(session));
    fs.writeFileSync(getOrgSessionPath(), encrypted);
    orgSessionGeneration++;
    return true;
  } catch (e) {
    console.error('Failed to save org session:', e.message);
    return false;
  }
}

// Read the org session distinguishing the three states callers care about:
//   file missing        → { session: null, exists: false, decryptFailed: false }
//   present, unreadable → { session: null, exists: true,  decryptFailed: true  }
//   present, readable   → { session,      exists: true,  decryptFailed: false }
// The middle state matters: getSafeStorage().decryptString throws while the
// keychain is locked (right after wake / login, or a denied prompt after an
// app re-sign) — treating that like "signed out" is exactly what used to
// downgrade signed-in users to local AI via the stale-adapter recovery.
function loadOrgSessionEx() {
  const p = getOrgSessionPath();
  if (!fs.existsSync(p)) {
    orgSessionDecryptFailingSince = null;
    return { session: null, exists: false, decryptFailed: false };
  }
  try {
    const encrypted = fs.readFileSync(p);
    // Decrypt + parse BEFORE clearing the streak — clearing first would
    // reset it moments before the decrypt throws, and the catch below
    // would restamp it to now on every call, so the grace window could
    // never elapse and the org lock would stay fail-closed forever.
    const session = JSON.parse(getSafeStorage().decryptString(encrypted));
    orgSessionDecryptFailingSince = null;
    return { session, exists: true, decryptFailed: false };
  } catch (e) {
    if (orgSessionDecryptFailingSince === null) orgSessionDecryptFailingSince = Date.now();
    console.error('Failed to load org session:', e.message);
    sendDebugLog(`org session present but unreadable (keychain locked?): ${e.message}`);
    return { session: null, exists: true, decryptFailed: true };
  }
}

function loadOrgSession() {
  return loadOrgSessionEx().session;
}

function clearOrgSession() {
  try {
    const p = getOrgSessionPath();
    if (fs.existsSync(p)) fs.unlinkSync(p);
    orgSessionGeneration++;
    return true;
  } catch {
    return false;
  }
}

// Persistent marker — survives sign-out, gets written on the FIRST successful
// org sign-in (password OR Google SSO). Used by the sidebar to decide whether
// to surface the "Sign in to org" CTA: personal users who never sign in see
// nothing; enterprise users get a one-click recovery path after their first
// connection. Empty file content; existence is the only signal.
function getOrgKnownMarkerPath() {
  return path.join(getUserDataDir(), '.org-known');
}

function markOrgKnown() {
  try {
    const p = getOrgKnownMarkerPath();
    if (!fs.existsSync(path.dirname(p))) fs.mkdirSync(path.dirname(p), { recursive: true });
    if (!fs.existsSync(p)) fs.writeFileSync(p, '');
    return true;
  } catch (e) {
    console.error('Failed to write org-known marker:', e.message);
    return false;
  }
}

function hasOrgEverBeenSignedIn() {
  try {
    return fs.existsSync(getOrgKnownMarkerPath());
  } catch (_) {
    return false;
  }
}

// What the org backup knows about each summary file:
//   attempts  the note is shared; auto-backup never uploads a second copy
//   failures  the last upload failed (shown on the note, with a retry)
//   pending   a new recording that is due for auto-backup, and to which org
// Auto-backup only takes pending notes. Unsharing removes a note from all
// three, so it stays unshared until the user shares it again. The state lives
// outside the meeting JSON so the meeting files stay byte-stable and the
// share/unshare cycle leaves no residue in the user's notes.
function getOrgBackupStatePath() {
  return path.join(getUserDataDir(), '.org-backup-state.json');
}

function loadOrgBackupState() {
  try {
    const p = getOrgBackupStatePath();
    if (!fs.existsSync(p)) return { attempts: {} };
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return raw && typeof raw === 'object' && raw.attempts ? raw : { attempts: {} };
  } catch (e) {
    console.error('Failed to load org backup state:', e.message);
    return { attempts: {} };
  }
}

function saveOrgBackupState(state) {
  try {
    const p = getOrgBackupStatePath();
    const dir = path.dirname(p);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(p, JSON.stringify(state, null, 2));
    return true;
  } catch (e) {
    console.error('Failed to save org backup state:', e.message);
    return false;
  }
}

function isOrgBackupAttempted(summaryFile) {
  const state = loadOrgBackupState();
  return Boolean(state.attempts[summaryFile]);
}

function recordOrgBackupAttempt(summaryFile, meetingId) {
  const state = loadOrgBackupState();
  state.attempts[summaryFile] = {
    attempted_at: new Date().toISOString(),
    meeting_id: meetingId || null,
  };
  // A successful share clears any prior recorded failure for this note, so
  // the "Backup failed · Retry" affordance disappears once it actually lands.
  if (state.failures && state.failures[summaryFile]) {
    delete state.failures[summaryFile];
  }
  deletePending(state, summaryFile);
  return saveOrgBackupState(state);
}

function recordPendingOrgBackup(summaryFile, session) {
  const state = loadOrgBackupState();
  if (!state.pending) state.pending = {};
  state.pending[summaryFile] = { since: new Date().toISOString(), ...orgOf(session) };
  return saveOrgBackupState(state);
}

const orgOf = (session) => ({ adapter_url: session.adapterUrl, org_id: session.orgId || null });

// Whether the user is signed in to the org a note became due for.
function isDueForOrg(pending, session) {
  const org = session && orgOf(session);
  return Boolean(pending && org && pending.adapter_url === org.adapter_url && pending.org_id === org.org_id);
}

// The mark carries the path the processing job used, which can be spelled
// differently from the one the notes list has (a storage folder behind a link).
const pendingKey = (state, summaryFile) =>
  Object.keys(state.pending || {}).find((file) => isSameNoteFile(file, summaryFile));

function deletePending(state, summaryFile) {
  const key = pendingKey(state, summaryFile);
  if (key) delete state.pending[key];
  return Boolean(key);
}

function getPendingOrgBackup(summaryFile) {
  const state = loadOrgBackupState();
  return state.pending?.[pendingKey(state, summaryFile)] || null;
}

function dropPendingOrgBackup(summaryFile) {
  const state = loadOrgBackupState();
  if (deletePending(state, summaryFile)) saveOrgBackupState(state);
}

function dropAllPendingOrgBackups() {
  const state = loadOrgBackupState();
  if (!state.pending) return;
  delete state.pending;
  saveOrgBackupState(state);
}

// Record an upload failure WITHOUT marking the note as attempted — kept in a
// separate map so isOrgBackupAttempted() stays driven by successes only. A note
// auto-backup was uploading stays pending, so the next run that writes its
// notes tries again. Surfaced per-note via getOrgBackupEntry (the note-detail "Not
// backed up" status chip) AND written to the persistent diagnostic log so a
// failure is discoverable by support/IT even though the user-facing signal is
// deliberately quiet (an end user can't fix e.g. a corporate-proxy failure).
function recordOrgBackupFailure(summaryFile, errorMessage) {
  const state = loadOrgBackupState();
  if (!state.failures) state.failures = {};
  state.failures[summaryFile] = {
    failed_at: new Date().toISOString(),
    error: errorMessage ? String(errorMessage).slice(0, 500) : null,
  };
  // Best-effort diagnostic logging (never throws): the persistent processing
  // log on disk for support, plus the in-app debug panel.
  try {
    // Drop the meeting-title basename (content); keep the failure + the
    // non-content error so both the on-disk log and the debug panel stay useful.
    const msg = `org backup failed: ${errorMessage || 'unknown error'}`;
    processingLog.logLine('org-backup', msg);
    sendDebugLog(`[org-backup] ${msg}`);
  } catch (_) { /* logging is best-effort */ }
  return saveOrgBackupState(state);
}

function clearOrgBackupAttempt(summaryFile) {
  const state = loadOrgBackupState();
  const hadAttempt = Boolean(state.attempts[summaryFile]);
  const hadFailure = Boolean(state.failures && state.failures[summaryFile]);
  const wasPending = deletePending(state, summaryFile);
  if (!hadAttempt && !hadFailure && !wasPending) return true;
  delete state.attempts[summaryFile];
  if (state.failures) delete state.failures[summaryFile];
  return saveOrgBackupState(state);
}

function getOrgBackupEntry(summaryFile) {
  const state = loadOrgBackupState();
  const entry = state.attempts[summaryFile];
  const failure = state.failures ? state.failures[summaryFile] : null;
  if (!entry) {
    return {
      shared: false,
      meeting_id: null,
      attempted_at: null,
      failed_at: failure?.failed_at || null,
      error: failure?.error || null,
    };
  }
  return {
    shared: true,
    meeting_id: entry.meeting_id || null,
    attempted_at: entry.attempted_at || null,
    // A successful attempt always clears its failure (see
    // recordOrgBackupAttempt), so a shared note reports no failure.
    failed_at: null,
    error: null,
  };
}

// Matches anything that looks like a loopback authority — covers
// `localhost`, `127.0.0.1`, IPv6 `::1` (bare or bracketed), with or
// without a port and/or path. Used to pick the right default scheme
// when the user types a hostname without one.
const _LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d+)?(?:\/|$)/i;

function normaliseAdapterUrl(url) {
  let u = String(url || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) {
    // No scheme provided. Default to https — the adapter is the holder of
    // org JWTs, AWS credentials, and the AI provider key; sending its
    // bearer tokens over plain http would expose them on the wire to any
    // network observer. Loopback addresses are the one documented dev
    // exception where http is fine because the traffic never leaves the
    // machine.
    const isLoopback = _LOOPBACK_HOST_RE.test(u);
    u = (isLoopback ? 'http://' : 'https://') + u;
  }
  return u.replace(/\/+$/, '');
}

async function adapterFetch(pathname, opts = {}) {
  const session = loadOrgSession();
  if (!session) throw new Error('not signed in to org adapter');
  const headers = {
    'content-type': 'application/json',
    authorization: 'Bearer ' + session.token,
    ...(opts.headers || {}),
  };
  // net.fetch (Chromium's network stack) rather than Node's global fetch
  // (undici): undici ignores the OS system proxy + certificate store, so on a
  // corporate-proxied machine every adapter call — and the S3 PUT below — would
  // fail. net.fetch honours the system proxy (incl. PAC) and the OS trust store
  // on both Windows and macOS. Same for every other org/S3 call in this file.
  // credentials:'omit' — the adapter authenticates via the Bearer header above,
  // not session cookies; net.fetch defaults to 'include', so be explicit.
  const res = await net.fetch(session.adapterUrl + pathname, { ...opts, headers, credentials: 'omit' });
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { detail: text };
  }
  if (!res.ok) {
    // Only for the session this request went out with (same adapter,
    // organisation and token): a late 401 from an organisation the user has
    // left must not sign them out of the new one.
    if (res.status === 401 && sameOrgSession(loadOrgSession(), session) && loadOrgSession()?.token === session.token) {
      // Server-side session revocation / token reuse / org removed our
      // user. Same response surface as a sign-out: clear the local
      // session AND restore the pre-adapter provider. Without the
      // restore, ai_provider stays on 'adapter' with no session, and
      // the next summarisation call errors out with "adapter not
      // configured". Fire-and-forget — the awaiting caller already
      // has an HTTP error to handle and shouldn't block on a Python
      // subprocess.
      clearOrgSession();
      restorePreAdapterProvider().catch(() => {});
    }
    const err = new Error(body.detail || ('HTTP ' + res.status));
    err.status = res.status;
    throw err;
  }
  return body;
}

ipcMain.handle('org-status', async () => {
  const session = loadOrgSession();
  // Backfill the marker on first org-status hit when a session already
  // exists from before the marker code shipped — without this, anyone
  // who signed in on a previous build would lose the sidebar CTA on
  // their next sign-out / expiry because their session predates the
  // marker file. `everSignedIn` therefore treats "has live session OR
  // marker file" as equivalent past-sign-in proof.
  const knownBefore = hasOrgEverBeenSignedIn();
  if (session && !knownBefore) markOrgKnown();
  const everSignedIn = knownBefore || Boolean(session);
  if (!session) {
    // The session file may have vanished without a sign-out/expiry trigger
    // (crashed mid-sign-out, manual delete) while Python still says
    // 'adapter' — heal that here too, not just in get-ai-provider. The
    // reconcile no-ops on decrypt failures, so a locked keychain landing
    // in this branch changes nothing.
    reconcileAiProviderWithOrgSession().catch(() => {});
    return { signedIn: false, everSignedIn };
  }
  // Previously this returned signedIn:true as long as the session file
  // existed, even if the JWT had long since expired. The renderer would
  // happily show a "signed in" sticker until the user actually triggered
  // an authenticated request and got booted by a 401. Validate the JWT's
  // exp claim here so the UI reflects truth at startup.
  if (isJwtExpired(session.token)) {
    clearOrgSession();
    // If the user was on 'adapter', drop them back to 'local' so the next
    // summary attempt doesn't error out with "adapter not configured".
    // Same reasoning as the explicit-logout path; both end the session.
    restorePreAdapterProvider().catch(() => {});
    return { signedIn: false, everSignedIn };
  }
  // Hard lock: heal any provider drift while the session is valid.
  // Fire-and-forget — this handler is hot (the sidebar refetches it on
  // focus/mount) and must not block on a Python subprocess; the memoed
  // fast path makes repeated consistent checks free.
  reconcileAiProviderWithOrgSession().catch(() => {});
  return {
    signedIn: true,
    everSignedIn,
    // Surfaced so the renderer can schedule a precise setTimeout to
    // invalidate this query the instant the JWT expires — no polling,
    // no stale UI in the "app left open all day" case.
    exp: decodeJwtExp(session.token) ?? undefined,
    adapterUrl: session.adapterUrl,
    email: session.email,
    name: session.name,
    orgId: session.orgId,
  };
});

ipcMain.handle('org-login', async (_event, payload) => {
  try {
    const { adapterUrl, email, password } = payload || {};
    const url = normaliseAdapterUrl(adapterUrl);
    if (!url) return { success: false, error: 'adapter URL is required' };
    if (!email || !password) return { success: false, error: 'email and password are required' };
    const res = await net.fetch(url + '/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
      credentials: 'omit',
    });
    const text = await res.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { detail: text };
    }
    if (!res.ok) return { success: false, error: body.detail || ('HTTP ' + res.status) };
    const session = {
      adapterUrl: url,
      token: body.token,
      email: body.email,
      name: body.name,
      orgId: body.org_id,
    };
    if (!saveOrgSession(session)) return { success: false, error: 'failed to persist session' };
    markOrgKnown();
    // Fire-and-forget — sign-in shouldn't wait on a config write.
    autoSwitchToAdapterOnSignIn().catch(() => {});
    // Seed the auto-backup toggle from the org's auto_share_default (only
    // if the user hasn't set it). Fire-and-forget for the same reason.
    seedOrgAutoBackupDefault().catch(() => {});
    return {
      success: true,
      signedIn: true,
      adapterUrl: url,
      email: body.email,
      name: body.name,
      orgId: body.org_id,
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('org-logout', async () => {
  clearOrgSession();
  // Signing out ends it for the notes still waiting. An expired session does
  // not: they go on once the user is signed in to the same org again.
  dropAllPendingOrgBackups();
  // Await the restore — the user just clicked sign-out and expects the
  // app to settle into the signed-out state before returning. If we
  // fire-and-forget here there's a race window where Python config
  // still says 'adapter' but the env vars are already gone, and any
  // AI op triggered in that window fails with "adapter not configured".
  // org-status's stale-session path stays fire-and-forget because that
  // handler is called frequently and any blocking would slow the UI.
  try {
    await restorePreAdapterProvider();
  } catch (_) {}
  return { success: true };
});

// ─── Google OIDC sign-in ─────────────────────────────────────────────────────
// Loopback-redirect OAuth flow for installed apps (RFC 8252):
//   1. Generate state + PKCE code_verifier locally.
//   2. Start a one-shot HTTP server on a random localhost port.
//   3. Ask the adapter to mint the Google authorize_url (it knows the
//      client_id; the client_secret never leaves the adapter).
//   4. Open the user's system browser. They sign in with Google; Google
//      redirects back to http://127.0.0.1:<port>/callback?code=...&state=...
//   5. Capture code + state, verify state, send (code, code_verifier,
//      redirect_uri) to the adapter's /callback. The adapter exchanges +
//      verifies the ID token + mints a session JWT in the same shape as
//      /auth/login.
//   6. Persist the session via the existing saveOrgSession path.
//
// Times out after 5 minutes of inactivity to avoid stranded servers.

function _ssoRandUrlSafe(bytes) {
  return crypto.randomBytes(bytes).toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function _ssoCodeChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function _ssoOpenLoopback() {
  // Returns { server, port, waitForCallback(state, timeoutMs) }. The callback
  // promise resolves with the validated `code`, or rejects on state mismatch /
  // user denial / timeout. Always closes the server on resolution.
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      let resolved = false;
      const waitForCallback = (state, timeoutMs = 5 * 60 * 1000) =>
        new Promise((res, rej) => {
          const timer = setTimeout(() => {
            cleanup();
            rej(new Error('SSO timed out waiting for browser callback'));
          }, timeoutMs);
          const cleanup = () => {
            clearTimeout(timer);
            if (!resolved) {
              resolved = true;
              try { server.close(); } catch (_) {}
            }
          };
          server.on('request', (req, sres) => {
            // We only care about the /callback path; ignore favicon etc.
            const u = new URL(req.url, `http://127.0.0.1:${port}`);
            if (u.pathname !== '/callback') {
              sres.writeHead(404).end('not found');
              return;
            }
            const code = u.searchParams.get('code');
            const cbState = u.searchParams.get('state');
            const error = u.searchParams.get('error');
            sres.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            if (error) {
              const safeError = callbackErrorHtml(error);
              sres.end(
                `<html><body style="font:14px -apple-system;padding:40px">` +
                `Sign-in failed: <code>${safeError}</code>. ` +
                `You can close this window.</body></html>`,
              );
              cleanup();
              rej(new Error(`Google returned error: ${error}`));
              return;
            }
            if (!code || cbState !== state) {
              sres.end(
                `<html><body style="font:14px -apple-system;padding:40px">` +
                `Sign-in failed: bad state or missing code. Close this window and retry.` +
                `</body></html>`,
              );
              cleanup();
              rej(new Error('Bad state or missing code on callback'));
              return;
            }
            sres.end(
              `<html><body style="font:14px -apple-system;padding:40px;color:#1B1B19;background:#FAF9F5">` +
              `<h2 style="font-family:Georgia,serif;font-weight:400;margin:0 0 8px">Signed in.</h2>` +
              `You can close this window and return to Steno.</body></html>`,
            );
            cleanup();
            res(code);
          });
        });
      resolve({ server, port, waitForCallback });
    });
  });
}

ipcMain.handle('org-sso-google-start', async (_event, payload) => {
  let loopback = null;
  try {
    const adapterUrl = normaliseAdapterUrl(payload && payload.adapterUrl);
    if (!adapterUrl) return { success: false, error: 'adapter URL is required' };

    // 1. PKCE + state.
    const codeVerifier = _ssoRandUrlSafe(64);
    const codeChallenge = _ssoCodeChallenge(codeVerifier);
    const state = _ssoRandUrlSafe(16);

    // 2. Open the loopback server. Keep the handle so any pre-callback
    //    failure (adapter /start 4xx, openExternal throws) can close it
    //    immediately instead of waiting for the 5-minute timeout to fire.
    loopback = await _ssoOpenLoopback();
    const { port, waitForCallback } = loopback;
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    // 3. Ask the adapter to mint the authorize URL.
    const startRes = await net.fetch(adapterUrl + '/auth/sso/google/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        state,
      }),
      credentials: 'omit',
    });
    const startBody = await startRes.json().catch(() => ({}));
    if (!startRes.ok) {
      try { loopback.server.close(); } catch (_) {}
      return { success: false, error: startBody.detail || `HTTP ${startRes.status}` };
    }

    // 4. Validate and open browser.
    const authorizeUrl = safeAuthorizeUrl(startBody.authorize_url);
    if (!authorizeUrl) {
      try { loopback.server.close(); } catch (_) {}
      return { success: false, error: 'Adapter returned an invalid sign-in URL' };
    }
    await shell.openExternal(authorizeUrl);

    // 5. Wait for the callback (5-minute hard cap). waitForCallback closes
    //    the server itself on resolve/reject.
    const code = await waitForCallback(state, 5 * 60 * 1000);

    // 6. Exchange via the adapter.
    const cbRes = await net.fetch(adapterUrl + '/auth/sso/google/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }),
      credentials: 'omit',
    });
    const cbBody = await cbRes.json().catch(() => ({}));
    if (!cbRes.ok) {
      return { success: false, error: cbBody.detail || `HTTP ${cbRes.status}` };
    }

    // 7. Persist + return same envelope as /org-login.
    const session = {
      adapterUrl,
      token: cbBody.token,
      email: cbBody.email,
      name: cbBody.name,
      orgId: cbBody.org_id,
    };
    if (!saveOrgSession(session)) return { success: false, error: 'failed to persist session' };
    markOrgKnown();
    // Fire-and-forget — sign-in shouldn't wait on a config write.
    autoSwitchToAdapterOnSignIn().catch(() => {});
    // Seed the auto-backup toggle from the org's auto_share_default (only
    // if the user hasn't set it). Fire-and-forget for the same reason.
    seedOrgAutoBackupDefault().catch(() => {});
    return {
      success: true,
      signedIn: true,
      adapterUrl,
      email: cbBody.email,
      name: cbBody.name,
      orgId: cbBody.org_id,
    };
  } catch (e) {
    // Any other throw (openExternal failed, etc.) — make sure the loopback
    // server isn't orphaned.
    if (loopback && loopback.server && loopback.server.listening) {
      try { loopback.server.close(); } catch (_) {}
    }
    return { success: false, error: e.message };
  }
});

ipcMain.handle('org-list-meetings', async () => {
  try {
    const body = await adapterFetch('/meetings');
    return { success: true, meetings: body.meetings || [] };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('org-get-meeting', async (_event, id) => {
  try {
    const meeting = await adapterFetch('/meetings/' + encodeURIComponent(String(id)));
    return { success: true, meeting };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('org-create-meeting', async (_event, payload) => {
  try {
    const meeting = await adapterFetch('/meetings', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
    return { success: true, meeting };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('org-delete-meeting', async (_event, id) => {
  try {
    const body = await adapterFetch('/meetings/' + encodeURIComponent(String(id)), {
      method: 'DELETE',
    });
    return { success: true, id: body.id };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Per-note share state lookup for the meeting detail page's Share/Unshare
// toggle. Reads the persistent `.org-backup-state.json` flag rather than
// transient UI state — so a note that was auto-backed-up at processing
// time, or shared from a different window, still reads as `shared: true`.
ipcMain.handle('org-get-backup-state', async (_event, summaryFile) => {
  try {
    if (!summaryFile) return { success: false, error: 'summaryFile is required' };
    return { success: true, ...getOrgBackupEntry(summaryFile) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Unshare by summary file. Reads the local backup-state for `summaryFile`,
// deletes the org-side meeting via the adapter (best-effort — 404 means
// it's already gone), then clears the local attempt flag so a subsequent
// Share / auto-share re-uploads instead of being skipped as already-attempted.
// Any non-404 adapter error aborts before we touch the local flag so the
// two stores can't desync (local says "not shared", org still has the
// meeting). If the local clear fails (disk full / permissions), we surface
// the failure rather than reporting success — otherwise the toggle would
// keep showing "Unshare" against an org that's already empty and the user
// would have no signal that they need to retry.
ipcMain.handle('org-unshare-by-summary', async (_event, summaryFile) => {
  try {
    if (!summaryFile) return { success: false, error: 'summaryFile is required' };
    const entry = getOrgBackupEntry(summaryFile);
    let adapterStatus = 'no-meeting-id';
    if (entry.meeting_id) {
      try {
        await adapterFetch('/meetings/' + encodeURIComponent(String(entry.meeting_id)), {
          method: 'DELETE',
        });
        adapterStatus = 'deleted';
      } catch (e) {
        if (e && e.status === 404) {
          adapterStatus = 'already-gone';
        } else {
          return { success: false, error: e.message };
        }
      }
    }
    if (!clearOrgBackupAttempt(summaryFile)) {
      return {
        success: false,
        error: 'unshared on the org but could not clear the local share flag — retry',
      };
    }
    return { success: true, meeting_id: entry.meeting_id, adapter_status: adapterStatus };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Three-step upload reused by both org-share-meeting and org-try-auto-backup:
// presign → PUT bytes to S3 → register meeting metadata with the s3_key.
// Throws on any failure; callers shape the IPC return value and persist
// attempt state. Centralised in main so the renderer doesn't have to do
// raw PUT (and so we can keep the bytes off the renderer when the bucket
// has stricter CORS).
// The upload of one note is several requests. Signed in to another
// organisation between them, the rest are not sent: they would carry this
// note there (#803 stops the same before the first request).
function sameOrgSession(a, b) {
  return Boolean(a && b && a.adapterUrl === b.adapterUrl && (a.orgId || null) === (b.orgId || null));
}

async function uploadMeetingToOrg({ title, body, transcript = '', visibility = 'org' }) {
  const startedIn = loadOrgSession();
  const stillThere = () => {
    const now = loadOrgSession();
    // Signed out (or the adapter revoked the session): a failure, as before.
    if (!now) throw new Error('not signed in to org adapter');
    if (!sameOrgSession(startedIn, now)) {
      throw Object.assign(
        new Error('You switched organisation while this note was being shared. Share it again to send it there.'),
        { notAFailure: true },
      );
    }
  };
  const safeTitle = String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'note';
  const filename = `${safeTitle}.md`;

  // Step 1: presign — adapter returns a 15-minute PUT URL + s3_key
  stillThere();
  const presign = await adapterFetch('/uploads/presign', {
    method: 'POST',
    body: JSON.stringify({ filename, content_type: 'text/markdown' }),
  });

  // Step 2: PUT the markdown bytes straight to S3. Bucket has SSE-AES256
  // by default; the upload inherits that.
  stillThere();
  const putRes = await net.fetch(presign.upload_url, {
    method: 'PUT',
    headers: { 'content-type': 'text/markdown' },
    body,
    // Presigned URL carries its own auth in the query string — don't let the
    // session attach cookies/credentials to the S3 request.
    credentials: 'omit',
  });
  if (!putRes.ok) {
    const detail = await putRes.text().catch(() => '');
    throw new Error(`s3 upload failed (${putRes.status}): ${detail.slice(0, 200)}`);
  }

  // Step 2b (optional): second presign+PUT for the transcript when one was
  // supplied. Kept as a separate S3 object (rather than appended to the
  // markdown body) so the desktop can lazily render it in the floating
  // transcript panel instead of inline below the summary — matches the
  // local-note UX. Failure here is non-fatal: the body upload already
  // succeeded, so we POST /meetings without a transcript_s3_key rather
  // than orphan an S3 object after rolling everything back.
  let transcriptKey = null;
  const transcriptText = String(transcript || '').trim();
  if (transcriptText) {
    try {
      stillThere();
      const tPresign = await adapterFetch('/uploads/presign', {
        method: 'POST',
        body: JSON.stringify({
          filename: `${safeTitle}.transcript.txt`,
          content_type: 'text/plain',
        }),
      });
      stillThere();
      const tPut = await net.fetch(tPresign.upload_url, {
        method: 'PUT',
        headers: { 'content-type': 'text/plain' },
        body: transcriptText,
        credentials: 'omit',
      });
      if (tPut.ok) {
        transcriptKey = tPresign.s3_key;
      } else {
        const detail = await tPut.text().catch(() => '');
        console.warn(`transcript upload failed (${tPut.status}): ${detail.slice(0, 200)}`);
      }
    } catch (err) {
      if (err?.notAFailure) throw err;
      console.warn(
        'transcript upload skipped:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // Step 3: register metadata in the adapter. The body field is empty —
  // the adapter holds only the s3_key (+ optional transcript_s3_key) and
  // serves a presigned GET / inlined body when someone in the org opens
  // the note.
  stillThere();
  const meeting = await adapterFetch('/meetings', {
    method: 'POST',
    body: JSON.stringify({
      title,
      body: '',
      visibility,
      s3_key: presign.s3_key,
      ...(transcriptKey ? { transcript_s3_key: transcriptKey } : {}),
    }),
  });

  return { meeting, s3_key: presign.s3_key, transcript_s3_key: transcriptKey };
}

// The uploads of one note, one after another. An upload of a note waits for
// the one already running for it and is handed the last upload that landed
// (null if none did), so Share pressed during the auto-backup of the same
// note does not put a second copy into the org. An upload that skips or fails
// passes the earlier one on. The entry goes once nothing waits.
const orgNoteUploads = new Map();

// One key per note, however its path is spelled (a storage folder behind a
// link, as with isSameNoteFile).
function orgNoteUploadKey(summaryFile) {
  try {
    return fs.realpathSync.native(summaryFile);
  } catch (_) {
    return path.resolve(summaryFile);
  }
}

function runOrgNoteUpload(summaryFile, upload) {
  if (!summaryFile) return upload(null);
  const key = orgNoteUploadKey(summaryFile);
  const before = orgNoteUploads.get(key) || Promise.resolve(null);
  const run = before.then((previous) => upload(previous));
  const settled = run.then((result) => result || before, () => before);
  orgNoteUploads.set(key, settled);
  settled.then(() => {
    if (orgNoteUploads.get(key) === settled) orgNoteUploads.delete(key);
  });
  return run;
}

// What an upload put where, to tell whether a later one is the same: the
// organisation it went to (signed in elsewhere since is another share) and
// the note as it was sent.
function orgUploadContent({ title, body, transcript, visibility = 'org' }) {
  const session = loadOrgSession();
  return JSON.stringify([
    session?.adapterUrl || null, session?.orgId || null,
    String(title), String(body), String(transcript || '').trim(), visibility,
  ]);
}

async function shareMeetingToOrg(payload) {
  try {
    const { title, body, transcript, visibility = 'org', summaryFile } = payload || {};
    if (!title) return { success: false, error: 'title is required' };
    if (typeof body !== 'string') return { success: false, error: 'body is required' };

    // The organisation the user shared into. Signed in to another one while
    // this waited for a backup of the note, nothing is sent there unasked.
    const clickedIn = orgUploadContent({ title, body, transcript, visibility });
    const { meeting, s3_key } = await runOrgNoteUpload(summaryFile, async (previous) => {
      const content = orgUploadContent({ title, body, transcript, visibility });
      if (content !== clickedIn) {
        throw Object.assign(
          new Error('You switched organisation while this note was being shared. Share it again to send it there.'),
          { notAFailure: true },
        );
      }
      // The upload this one waited for already put this very note into the
      // org: that copy is the share. Edited since, it is shared again.
      // Marked under the path this Share came with as well: the notes list
      // may reach the note through another spelling than the backup did.
      if (previous?.meeting && previous.content === content) {
        if (summaryFile) recordOrgBackupAttempt(summaryFile, previous.meeting.id);
        return previous;
      }
      const uploaded = { ...await uploadMeetingToOrg({ title, body, transcript, visibility }), content };
      // Mark this note as shared so a later auto-backup trigger doesn't push a
      // second copy into the org.
      if (summaryFile) recordOrgBackupAttempt(summaryFile, uploaded.meeting?.id);
      return uploaded;
    });
    return { success: true, meeting, s3_key };
  } catch (e) {
    // Record the failure so a manual Share that fails also leaves a
    // persistent, retryable indicator on the note (mirrors auto-backup).
    // Stopped because the user switched organisation: nothing failed.
    const sf = payload?.summaryFile;
    if (sf && !e.notAFailure) recordOrgBackupFailure(sf, e.message);
    return { success: false, error: e.message };
  }
}

ipcMain.handle('org-share-meeting', (_event, payload) => shareMeetingToOrg(payload));

ipcMain.handle('org-get-auto-backup', async () => {
  try {
    const result = await runPythonScript('simple_recorder.py', ['get-org-auto-backup']);
    const jsonData = JSON.parse(result.trim());
    return { success: true, ...jsonData };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('org-set-auto-backup', async (_event, enabled) => {
  try {
    const result = await runPythonScript(
      'simple_recorder.py',
      ['set-org-auto-backup', enabled ? 'True' : 'False'],
    );
    const jsonMatch = result.match(/\{.*\}/s);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
    return { success: true, org_auto_backup_enabled: enabled };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Enterprise policy published by the adapter (GET /policy, authenticated).
// Shape: { auto_share_default, shared_notes_enabled }. The desktop honors
// these in the UI; the adapter also enforces the security-relevant half
// (shared_notes_enabled) server-side.
async function fetchOrgPolicy() {
  return adapterFetch('/policy');
}

ipcMain.handle('org-get-policy', async () => {
  try {
    const policy = await fetchOrgPolicy();
    return { success: true, policy };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Seed the local auto-backup toggle from the adapter's auto_share_default
// on sign-in. "Default only" contract: Python only writes the value when
// the user has no stored preference, so an explicit user choice is never
// clobbered on a later sign-in. Fire-and-forget — on any failure the
// historical default (true) stays in place.
async function seedOrgAutoBackupDefault() {
  try {
    const policy = await fetchOrgPolicy();
    const def = policy?.auto_share_default !== false; // default true
    await runPythonScript('simple_recorder.py', ['seed-org-auto-backup', def ? 'True' : 'False']);
  } catch (e) {
    sendDebugLog('seed-org-auto-backup-default: ' + (e?.message || e));
  }
}

// The auto-backup toggle: true or false as stored, null when it could not be
// read or was never materialised. Callers treat null as off.
async function readOrgAutoBackupEnabled() {
  // Read the stored preference first. get-org-auto-backup reports whether a
  // preference actually exists (org_auto_backup_preference_set), which lets
  // us skip the /policy fetch + seed subprocess entirely once one does —
  // steady-state backups only need the stored value (issue #192).
  //
  // Fail closed: any error / unparseable output treats the toggle as
  // disabled. A privacy + sharing setting should never default ON via a
  // transient read failure — if the user enabled it, they can do so again
  // explicitly. The regex match guards against stray Python stderr/stdout
  // noise around the JSON payload.
  const readAutoBackup = async () => {
    const cfg = await runPythonScript('simple_recorder.py', ['get-org-auto-backup']);
    const jsonMatch = cfg.match(/\{.*\}/s);
    const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : null;
    return {
      enabled: parsed ? parsed.org_auto_backup_enabled !== false : false,
      isSet: parsed ? parsed.org_auto_backup_preference_set === true : false,
    };
  };

  let enabled = false;
  let isSet = false;
  try {
    ({ enabled, isSet } = await readAutoBackup());
  } catch (_) {
    sendDebugLog('org-auto-backup: failed to read auto-backup pref, treating as disabled');
    return null;
  }

  // Only when the preference is genuinely unset do we close the sign-in
  // seeding race (cubic P1): the sign-in handler seeds the auto-backup
  // default fire-and-forget, so a recording that finishes right after
  // sign-in could reach this gate before the org's auto_share_default has
  // been written — and an unset pref reads as enabled (!== false), which
  // would auto-share against an org policy of auto_share_default=false.
  // seedOrgAutoBackupDefault is idempotent (writes only when no pref exists,
  // swallows its own errors), so awaiting it here deterministically
  // materialises the policy default before we re-read and decide. The
  // adapter is necessarily reachable on the path that actually uploads, so
  // this fetch is the same reachability the share itself needs. Once a
  // preference exists we skip this entirely.
  if (!isSet) {
    await seedOrgAutoBackupDefault();
    try {
      ({ enabled, isSet } = await readAutoBackup());
    } catch (_) {
      sendDebugLog('org-auto-backup: failed to read auto-backup pref, treating as disabled');
      return null;
    }
    // If the seed didn't actually materialise a preference — adapter
    // unreachable, seed subprocess failure, or a failed config write —
    // the pref is still unset and `enabled` is only the historical default
    // (true). Fail closed rather than auto-share against an org policy of
    // auto_share_default=false that we couldn't read/persist. The user can
    // re-enable explicitly, and the next recording re-attempts the seed.
    if (!isSet) return null;
  }
  return enabled;
}

// A new recording is due for backup from the moment it is queued, if the user is
// signed in and auto-backup is not off. The mark outlives the job: when that ends
// without notes (summary failed, "Automatically generate notes" off, the app
// quit), the run that writes them later uploads the note. Everything is read and
// written at once, so a quit, another sign-in or the toggle cannot come between.
// A toggle not stored yet is settled by the upload (readOrgAutoBackupEnabled).
//
// A continued note is an existing one and does not become due. It stops being
// due when the part added to it was recorded while auto-backup is off.
function updateOrgBackupDue(appendTo, summaryFile) {
  if (appendTo) {
    if (isOrgAutoBackupOff()) dropPendingOrgBackup(appendTo);
    return;
  }
  const session = loadOrgSession();
  if (!session || isOrgAutoBackupOff() || isOrgBackupAttempted(summaryFile)) return;
  recordPendingOrgBackup(summaryFile, session);
}

// The toggle as stored right now. Off as well when the config cannot be read.
function isOrgAutoBackupOff() {
  const config = readConfigFile(configJsonPath());
  return !config || config.org_auto_backup_enabled === false;
}

// Single-shot auto-backup gateway. The renderer fires this once per
// processing-complete event; main does all the gating (due + signed in + toggle
// on + not already shared) so the renderer doesn't have to chain several IPC
// calls.
//
// Only new recordings are due (updateOrgBackupDue). processing-complete also
// fires when an existing note is regenerated, retranscribed or continued; it
// may predate the sign-in or have been unshared, and is left alone. A due note
// stays due until it is uploaded, unshared, or no longer wanted: the user has
// turned auto-backup off or signed out, or signed in to another organisation.
async function tryOrgAutoBackup(payload) {
  try {
    const { summaryFile, title, body, transcript, visibility = 'org' } = payload || {};
    if (!summaryFile) return { attempted: false, reason: 'missing-summary-file' };
    if (!title) return { attempted: false, reason: 'missing-title' };
    if (typeof body !== 'string') return { attempted: false, reason: 'missing-body' };

    const session = loadOrgSession();
    if (!session) {
      // Turned off ends it for this note, also while the session is expired.
      if (readConfigFile(configJsonPath())?.org_auto_backup_enabled === false) {
        dropPendingOrgBackup(summaryFile);
      }
      return { attempted: false, reason: 'not-signed-in' };
    }

    const pending = getPendingOrgBackup(summaryFile);
    if (pending && !isDueForOrg(pending, session)) {
      dropPendingOrgBackup(summaryFile);
      return { attempted: false, reason: 'not-due' };
    }
    if (!pending) {
      return { attempted: false, reason: isOrgBackupAttempted(summaryFile) ? 'already-attempted' : 'not-due' };
    }

    const enabled = await readOrgAutoBackupEnabled();
    if (!enabled) {
      // Turned off by the user, not just unreadable: no longer due either.
      if (enabled === false) dropPendingOrgBackup(summaryFile);
      return { attempted: false, reason: 'disabled' };
    }

    // Reuse the proven manual-share path verbatim. On failure the note stays
    // due, so the next run that writes its notes tries again.
    let skipped = null;
    try {
      const uploaded = await runOrgNoteUpload(summaryFile, async (previous) => {
        // Checked once the upload of this note that ran before is done.
        // Shared by hand meanwhile:
        if (isOrgBackupAttempted(summaryFile)) {
          skipped = 'already-attempted';
          return null;
        }
        // Switched off, unshared, or signed in elsewhere, while the toggle
        // was read or that upload ran. A config or session that cannot be
        // read right now decides nothing.
        const config = readConfigFile(configJsonPath());
        if (!config || config.org_auto_backup_enabled === false) {
          if (config) dropPendingOrgBackup(summaryFile);
          skipped = 'disabled';
          return null;
        }
        const sessionNow = loadOrgSession();
        if (!isDueForOrg(getPendingOrgBackup(summaryFile), sessionNow)) {
          if (sessionNow) dropPendingOrgBackup(summaryFile);
          skipped = sessionNow ? 'not-due' : 'not-signed-in';
          return null;
        }
        const content = orgUploadContent({ title, body, transcript, visibility });
        // Shared by hand just before, through another spelling of the path:
        // that copy is the backup, marked under this path too.
        if (previous?.meeting && previous.content === content) {
          recordOrgBackupAttempt(summaryFile, previous.meeting.id);
          skipped = 'already-attempted';
          return previous;
        }
        const result = { ...await uploadMeetingToOrg({ title, body, transcript, visibility }), content };
        recordOrgBackupAttempt(summaryFile, result.meeting?.id);
        return result;
      });
      if (skipped) return { attempted: false, reason: skipped };
      return { attempted: true, meeting: uploaded.meeting, s3_key: uploaded.s3_key };
    } catch (e) {
      // Signed in to another organisation mid-upload: nothing failed, and the
      // note stays due for the one it was written in.
      if (e.notAFailure) return { attempted: false, reason: 'not-due' };
      // Persist the failure (without marking the note attempted) so the
      // renderer can surface a "Backup failed · Retry" affordance instead
      // of the failure being silently console.warn'd. Scoped to the actual
      // upload attempt — pre-upload faults (session read, policy seed) fall
      // through to the outer catch and are NOT recorded as a backup failure,
      // so a transient setup hiccup doesn't surface a misleading
      // "Not backed up" chip.
      recordOrgBackupFailure(summaryFile, e.message);
      return { attempted: false, reason: 'upload-failed', error: e.message };
    }
  } catch (e) {
    return { attempted: false, reason: 'error', error: e.message };
  }
}

ipcMain.handle('org-try-auto-backup', (_event, payload) => tryOrgAutoBackup(payload));

ipcMain.handle('org-ai-chat', async (_event, payload) => {
  try {
    const body = await adapterFetch('/ai/chat', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
    return { success: true, ...body };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Streaming variant of /ai/chat. Renderer hands us a streamId; we forward
// chunks via the same query-chunk / query-done events the local Python
// stream uses, so the existing useStreamingQuery infra works unchanged.
const orgStreamAborters = new Map();

ipcMain.on('org-chat-stream', async (event, streamId, payload) => {
  const sender = event.sender;
  // Wrap every send through this guard — the renderer can be destroyed
  // (window close, hard reload) mid-stream, after which sender.send() will
  // throw "Object has been destroyed". We also abort the upstream HTTP
  // stream when the sender goes away so we stop pulling bytes from the
  // adapter for a renderer that no longer exists.
  const safeSend = (channel, payload) => {
    if (sender.isDestroyed()) return;
    try { sender.send(channel, payload); } catch (_) { /* destroyed mid-send */ }
  };

  const session = loadOrgSession();
  if (!session) {
    safeSend('query-done', { queryId: streamId, ...chatFailure('auth') });
    return;
  }
  const controller = new AbortController();
  orgStreamAborters.set(streamId, controller);
  const onDestroyed = () => {
    try { controller.abort(); } catch (_) {}
  };
  sender.once('destroyed', onDestroyed);

  let buffer = '';
  let success = true;
  let errorCode = null;
  // The adapter ends every answer with a "done" line. A stream that stops
  // before it was cut off (connection lost, adapter restarted).
  let sawDone = false;
  try {
    const res = await net.fetch(session.adapterUrl + '/ai/chat/stream', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + session.token,
      },
      body: JSON.stringify(payload || {}),
      signal: controller.signal,
      credentials: 'omit',
    });
    if (!res.ok) {
      // Its text is not shown, so it is not read either.
      try { await res.body?.cancel?.(); } catch (_) {}
      if (res.status === 401 && sameOrgSession(loadOrgSession(), session) && loadOrgSession()?.token === session.token) {
        // Same reasoning as the orgFetch 401 path above — clear the
        // session AND restore pre-adapter provider so future processing
        // doesn't hit "adapter not configured".
        clearOrgSession();
        restorePreAdapterProvider().catch(() => {});
      }
      // A code for the chat's notice; the adapter's own text stays out of the answer.
      safeSend('query-done', { queryId: streamId, ...chatFailure(httpErrorCode(res.status)) });
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      if (sender.isDestroyed()) {
        try { controller.abort(); } catch (_) {}
        return;
      }
      const { done, value } = await reader.read();
      // At the end, the last line may come without its newline.
      if (done) buffer += decoder.decode() + '\n';
      else buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const trimmed = line.trim();
        if (!trimmed) continue;
        let obj;
        try { obj = JSON.parse(trimmed); } catch (_) { continue; }
        if (obj.type === 'chunk' && obj.text) {
          safeSend('query-chunk', { queryId: streamId, chunk: obj.text });
        } else if (obj.type === 'error') {
          success = false;
          errorCode = adapterErrorCode(obj.code);
        } else if (obj.type === 'done') {
          // Carries usage info; we don't surface it for now.
          sawDone = true;
        }
      }
      if (done) break;
      // The answer is complete: whatever the connection does next is not a failure.
      if (sawDone) {
        reader.cancel().catch(() => {});
        break;
      }
    }
    if (success && !sawDone) {
      safeSend('query-done', { queryId: streamId, success: false, error: 'The answer was cut off. Please try again.', errorCode: 'network' });
      return;
    }
    safeSend('query-done', success ? { queryId: streamId, success, error: null } : { queryId: streamId, ...chatFailure(errorCode) });
  } catch (e) {
    if (e.name === 'AbortError') {
      safeSend('query-done', { queryId: streamId, success: false, error: 'cancelled' });
    } else {
      // A last "done" line that came without its newline before the
      // connection broke: the answer was complete.
      let last = null;
      try { last = JSON.parse(buffer.trim()); } catch (_) {}
      if (last?.type === 'error') {
        success = false;
        errorCode = adapterErrorCode(last.code);
      }
      // The adapter said why the answer failed: that stays the reason.
      if (!success) {
        safeSend('query-done', { queryId: streamId, ...chatFailure(errorCode) });
        return;
      }
      if (last?.type === 'done') {
        safeSend('query-done', success ? { queryId: streamId, success, error: null } : { queryId: streamId, ...chatFailure(errorCode) });
        return;
      }
      // The connection failed or broke off mid-answer: a network failure the
      // chat offers to retry, not the raw error text under the answer.
      safeSend('query-done', { queryId: streamId, success: false, error: 'The answer was cut off. Please try again.', errorCode: 'network' });
    }
  } finally {
    orgStreamAborters.delete(streamId);
    try { sender.removeListener('destroyed', onDestroyed); } catch (_) {}
  }
});
