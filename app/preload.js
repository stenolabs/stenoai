/**
 * Preload — contextBridge boundary for the React renderer.
 *
 * This is the only surface the renderer gets. Every function here is a thin
 * wrapper over ipcRenderer.invoke / .send / .on. The channel contract across
 * this file, main.js, the renderer's ipc.ts and the e2e mock is enforced by
 * app/ipc-contract.test.js — a rename/removal that drifts them fails there.
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const VERSION = 1;
const rendererPlatformOverride =
  process.env.STENOAI_E2E === '1'
  && ['darwin', 'linux', 'win32'].includes(process.env.STENOAI_E2E_RENDERER_PLATFORM)
    ? process.env.STENOAI_E2E_RENDERER_PLATFORM
    : null;

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const send = (channel, ...args) => ipcRenderer.send(channel, ...args);

// Every M→R event uses the same pattern: subscribe and return an unsubscribe
// fn. The wrapper strips the IpcRendererEvent so the renderer only sees the
// payload — that's an intentional part of the contract (renderer code must
// stay unaware of Electron internals).
const subscribe = (channel, cb) => {
  const handler = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

// Streaming helper. query-chunk + query-done are both multiplexed across
// every in-flight query; the helper filters by queryId so the caller only
// gets events for the stream they asked for. Returns an unsubscribe fn
// that also sends query-cancel to the main process.
const subscribeQueryStream = (queryId, { onChunk, onDone, onError, onToolStep, onActionCard } = {}) => {
  let settled = false;
  const chunkHandler = (_event, payload) => {
    if (payload && payload.queryId === queryId && onChunk) onChunk(payload.chunk);
  };
  // Chat-agent turns (chat-agent.js): a read tool ran ("Searched Linear…"),
  // or an action card waits for Approve / changed state.
  const stepHandler = (_event, payload) => {
    if (payload && payload.queryId === queryId && onToolStep) onToolStep(payload.step);
  };
  const cardHandler = (_event, payload) => {
    if (payload && payload.queryId === queryId && onActionCard) onActionCard(payload.card);
  };
  const doneHandler = (_event, payload) => {
    if (!payload || payload.queryId !== queryId) return;
    settled = true;
    cleanup();
    if (payload.success) {
      if (onDone) onDone();
    } else {
      // errorCode: a stable chat failure code (chat-query.js AI_ERROR_CODES),
      // passed as its own argument: an Error crosses contextBridge as message only.
      if (onError) onError(new Error(payload.error || 'query failed'), typeof payload.errorCode === 'string' ? payload.errorCode : undefined);
    }
  };
  const cleanup = () => {
    ipcRenderer.removeListener('query-chunk', chunkHandler);
    ipcRenderer.removeListener('query-tool-step', stepHandler);
    ipcRenderer.removeListener('query-action-card', cardHandler);
    ipcRenderer.removeListener('query-done', doneHandler);
  };
  ipcRenderer.on('query-chunk', chunkHandler);
  ipcRenderer.on('query-tool-step', stepHandler);
  ipcRenderer.on('query-action-card', cardHandler);
  ipcRenderer.on('query-done', doneHandler);
  return () => {
    cleanup();
    if (!settled) {
      settled = true;
      ipcRenderer.send('query-cancel', queryId);
    }
  };
};

const stenoai = {
  version: VERSION,

  app: {
    platform: rendererPlatformOverride || process.platform,
    // First-run tips (renderer FirstRunTips). Off under e2e so tips never
    // cover what other specs click; a tips spec opts in with STENOAI_E2E_TIPS=1.
    firstRunTips: process.env.STENOAI_E2E !== '1' || process.env.STENOAI_E2E_TIPS === '1',
    getVersion: () => invoke('get-app-version'),
  },

  window: {
    focus: () => send('focus-window'),
    readyToShow: () => send('renderer-ready-to-show'),
    // Windows only: recolours the caption buttons drawn over the toolbar.
    setTitleBarTheme: (theme) => send('set-title-bar-theme', theme),
  },

  shell: {
    openExternal: (url, eventId) => invoke('open-external', url, eventId),
  },

  analytics: {
    // Fire-and-forget: the renderer has no direct access to trackEvent
    // (contextIsolation), so notification/chat events fire through here.
    // Main whitelists event names and sanitizes properties before capture.
    track: (name, props) => send('track', name, props),
  },

  system: {
    getStatus: () => invoke('get-status'),
    test: () => invoke('test-system'),
    clearState: () => invoke('clear-state'),
  },

  setup: {
    check: () => invoke('startup-setup-check'),
    ollamaAndModel: () => invoke('setup-ollama-and-model'),
    parakeet: () => invoke('setup-parakeet'),
    speakerModelsStatus: (engine) => invoke('speaker-model-status', engine ?? null),
    speakerModels: (engine) => invoke('setup-speaker-models', engine ?? null),
    test: () => invoke('setup-test'),
    triggerWizard: () => invoke('trigger-setup-wizard'),
  },

  privacy: {
    getNoticeSeen: () => invoke('get-privacy-notice-seen'),
    markNoticeSeen: () => invoke('set-privacy-notice-seen'),
  },

  perm: {
    checkMicrophone: () => invoke('check-microphone-permission'),
    requestMicrophone: () => invoke('request-microphone-permission'),
  },

  recording: {
    start: (name, trigger, appendTo, meetingId) =>
      meetingId === undefined
        ? invoke('start-recording-ui', name, trigger, appendTo)
        : invoke('start-recording-ui', name, trigger, appendTo, meetingId),
    stop: (options) => invoke('stop-recording-ui', options),
    pause: () => invoke('pause-recording-ui'),
    resume: () => invoke('resume-recording-ui'),
    reportSystemAudioState: (active, recordingId) => send('system-audio-recording-state', active, recordingId),
    claimSystemAudioCapture: (recordingId) => invoke('claim-system-audio-capture', recordingId),
    enableLoopbackAudio: () => invoke('enable-loopback-audio'),
    disableLoopbackAudio: () => invoke('disable-loopback-audio'),
    getSystemAudioSupport: () => invoke('get-system-audio-support'),
    openSystemAudioFile: (name, recordingId) => invoke('open-system-audio-file', name, recordingId),
    appendSystemAudioChunk: (bytes, recordingId) => invoke('append-system-audio-chunk', bytes, recordingId),
    closeSystemAudioFile: (recordingId) => invoke('close-system-audio-file', recordingId),
    // Linux-only loopback path (see app/linux-loopback.js) — starts a
    // pw-record subprocess in main and streams PCM back via
    // on.linuxLoopbackChunk instead of going through getDisplayMedia.
    startLinuxLoopback: (options) => invoke('start-linux-loopback', options),
    stopLinuxLoopback: (id) => invoke('stop-linux-loopback', id),
    getCallMicrophone: () => invoke('get-call-microphone'),
    reportCaptureError: (message, name, phase) => send('recording-capture-error', message, name, phase),
    reportLoopbackStatus: (message) => send('recording-loopback-status', message),
    reportSystemAudioHeard: (recordingId, ms, heard) => send('system-audio-heard', recordingId, ms, heard),
    processSystemAudio: (filePath, name) => invoke('process-system-audio-recording', filePath, name),
    processFile: (filePath, name) => invoke('process-recording', filePath, name),
    pickAudioFile: () => invoke('select-audio-file'),
    // Electron 32+ removed File.path; webUtils.getPathForFile resolves the
    // absolute path of a dropped File so drag-and-drop import can reuse the
    // same processFile pipeline as the picker.
    getPathForFile: (file) => webUtils.getPathForFile(file),
    getQueue: () => invoke('get-queue-status'),
    getDir: () => invoke('get-recordings-dir'),
    // Hint that a recording may be imminent (e.g. user landed on Home) so
    // main can re-warm the Parakeet model into the OS page cache. Throttled
    // main-side; safe to call freely. Fire-and-forget.
    hintWarmup: () => send('warmup-parakeet-hint'),
  },

  liveTranscript: {
    // Snapshot of segments + model-load status for the in-flight recording.
    // Renderer calls this once on mount, then subscribes to
    // on.liveTranscriptChunk for the tail.
    getState: () => invoke('get-live-transcript-state'),
    // System-audio path: push a downsampled 16 kHz mono float32 chunk to
    // main's live transcribe sidecar. Bytes pass through to the Python
    // subprocess's stdin; no IPC ack to keep the hot path cheap.
    pushChunk: (bytes) => send('live-transcribe-chunk', bytes),
    // Optional explicit shutdown for the sidecar — stop-recording-ui
    // already calls it, but renderer may want to tear it down independently.
    stop: () => send('live-transcribe-stop'),
  },

  meetings: {
    list: () => invoke('list-meetings'),
    get: (summaryFile) => invoke('get-meeting', summaryFile),
    update: (summaryFile, patch) => invoke('update-meeting', summaryFile, patch),
    revealFolder: (filePath) => invoke('reveal-meeting-folder', filePath),
    delete: (meeting) => invoke('delete-meeting', meeting),
    undoDelete: (id) => invoke('undo-delete-meeting', id),
    commitDelete: (id) => invoke('commit-delete-meeting', id),
    listPendingDeletes: () => invoke('list-pending-deletes'),
    reprocess: (summaryFile, regenTitle, name) => invoke('reprocess-meeting', summaryFile, regenTitle, name),
    // Re-transcribe (#266): re-run ASR on the source recording then re-summarise
    // (regenTitle false; the retranscribe flag is the trailing arg).
    retranscribe: (summaryFile, name) => invoke('reprocess-meeting', summaryFile, false, name, true),
    recordingAvailable: (summaryFile) => invoke('recording-available', summaryFile),
    regenTitle: (summaryFile, name) => invoke('regen-meeting-title', summaryFile, name),
    saveNotes: (name, notes) => invoke('save-meeting-notes', name, notes),
    generateReport: (summaryFile, templateId) => invoke('generate-report-meeting', summaryFile, templateId),
    setActiveReport: (summaryFile, reportId) => invoke('set-active-report', summaryFile, reportId),
    deleteReport: (summaryFile, reportId) => invoke('delete-report', summaryFile, reportId),
    updateReport: (summaryFile, reportId, frontmatter, body) =>
      invoke('update-report', summaryFile, reportId, frontmatter, body),
    exportTranscript: (defaultFilename, content) =>
      invoke('export-transcript', defaultFilename, content),
    exportNotePdf: (defaultFilename, html) =>
      invoke('export-note-pdf', defaultFilename, html),
  },

  meetingTransfer: {
    importPackage: (filePath) => invoke('import-meeting-package', filePath),
    exportPackage: (summaryFile) => invoke('export-meeting-package', summaryFile),
    ready: () => invoke('meeting-transfer-ready'),
  },

  query: {
    ask: (file, q) => invoke('query-transcript', file, q),
    chatContext: (id, request) => send('chat-context-stream', id, request),
    askStream: (id, file, q) => send('query-transcript-stream', id, file, q),
    chatGlobalStream: (id, q, folderId) => send('chat-global-stream', id, q, folderId ?? null),
    cancel: (id) => send('query-cancel', id),
    /** Approve / dismiss an action card a chat-agent turn is paused on. */
    approveAction: (id, cardId, args, options) => invoke('chat-action-approve', id, cardId, args, options),
    dismissAction: (id, cardId) => invoke('chat-action-dismiss', id, cardId),
  },

  chat: {
    save: (data) => invoke('save-chat-sessions', data),
    load: () => invoke('load-chat-sessions'),
    // Documents attached to a chat (chat-attachments.js). pickAttachments opens
    // the native file picker; attachFiles takes dropped / pasted File objects
    // (webUtils resolves their paths here, in the preload, as for audio import),
    // so the page can only attach files the user handed over. attachPaths takes
    // any path and exists for the e2e suite alone (main.js passes the switch).
    pickAttachments: (room) => invoke('chat-attachment-pick', room),
    attachFiles: (files) => invoke('chat-attachment-add', Array.from(files).map((f) => webUtils.getPathForFile(f))),
    ...(process.argv.includes('--steno-e2e-paths') ? { attachPaths: (paths) => invoke('chat-attachment-add', paths) } : {}),
    removeAttachment: (id) => invoke('chat-attachment-remove', id),
    readAttachment: (id) => invoke('chat-attachment-read', id),
  },

  folders: {
    list: () => invoke('list-folders'),
    create: (name, color) => invoke('create-folder', name, color),
    rename: (id, name) => invoke('rename-folder', id, name),
    updateIcon: (id, icon) => invoke('update-folder-icon', id, icon),
    delete: (id) => invoke('delete-folder', id),
    reorder: (ids) => invoke('reorder-folders', ids),
    addMeeting: (summaryFile, folderId) => invoke('add-meeting-to-folder', summaryFile, folderId),
    removeMeeting: (summaryFile, folderId) => invoke('remove-meeting-from-folder', summaryFile, folderId),
  },

  templates: {
    list: () => invoke('list-templates'),
    save: (template) => invoke('save-template', template),
    remove: (id) => invoke('delete-template', id),
    setDefault: (id) => invoke('set-default-template', id),
    reset: (id) => invoke('reset-template', id),
  },

  speakers: {
    listProfiles: () => invoke('list-person-profiles'),
    suggestForMeeting: (meetingStem) => invoke('suggest-speakers', meetingStem),
    confirm: (params) => invoke('confirm-speaker', params),
    createProfile: (displayName) => invoke('create-person-profile', displayName),
    renameProfile: (id, displayName) => invoke('rename-person-profile', id, displayName),
    deleteProfile: (id) => invoke('delete-person-profile', id),
    getSampleAudio: (meetingStem, channel, diarizationSpeakerId, expectedRunId, segmentIndex) =>
      invoke(
        'get-speaker-sample-audio',
        meetingStem,
        channel,
        diarizationSpeakerId,
        expectedRunId,
        segmentIndex,
      ),
    getPersonSampleAudio: (id) => invoke('get-person-sample-audio', id),
    markCluster: (params) => invoke('mark-speaker-cluster', params),
    setClusterReviewState: (params) => invoke('set-cluster-review-state', params),
    namingStatus: (meetingStem) => invoke('speaker-naming-status', meetingStem),
  },

  models: {
    checkOllama: () => invoke('check-ollama-installed'),
    list: () => invoke('list-models'),
    getCurrent: () => invoke('get-current-model'),
    set: (name) => invoke('set-model', name),
    checkInstalled: (name) => invoke('check-model-installed', name),
    pull: (name) => invoke('pull-model', name),
    cancelPull: (name) => invoke('cancel-pull', name),
    verify: (name) => invoke('verify-model', name),
    delete: (name) => invoke('delete-model', name),
    getActivePulls: () => invoke('get-active-pulls'),
    ackPullComplete: (name) => send('ack-pull-complete', name),
  },

  whisperModels: {
    list: () => invoke('list-whisper-models'),
    set: (name) => invoke('set-whisper-model', name),
    pull: (name, options) => invoke('pull-whisper-model', name, options),
    join: (name) => invoke('join-whisper-pull', name),
    setLanguageModelsEnabled: (enabled) => invoke('set-language-models-enabled', enabled),
    activePulls: () => invoke('get-active-whisper-pulls'),
  },

  parakeetModels: {
    list: () => invoke('list-parakeet-models'),
    pull: (id) => invoke('pull-parakeet-model', id ?? null),
    status: () => invoke('parakeet-status'),
  },

  transcriptionEngine: {
    get: () => invoke('get-transcription-engine'),
    set: (engine, whisperModel, expectedEngine) =>
      invoke('set-transcription-engine', engine, whisperModel, expectedEngine),
  },

  diarizationEngine: {
    get: () => invoke('get-diarization-engine'),
    set: (engine) => invoke('set-diarization-engine', engine),
  },

  openaiAsr: {
    getConfig: () => invoke('get-openai-asr-config'),
    // cfg may include any subset of { api_url, model } - the key is NOT set
    // here; use setKey (safeStorage-backed) for the credential.
    setConfig: (cfg, expected) => invoke('set-openai-asr-config', cfg, expected),
    // Pass an empty string to clear the stored key. An expected URL binds a
    // replacement to the origin the caller presented to the user.
    setKey: (key, expectedUrl) => invoke('set-openai-asr-key', key, expectedUrl),
  },

  settings: {
    getNotifications: () => invoke('get-notifications'),
    setNotifications: (v) => invoke('set-notifications', v),
    getRecordHotkey: () => invoke('get-record-hotkey'),
    setRecordHotkey: (v) => invoke('set-record-hotkey', v),
    setRecordHotkeyAccelerator: (accel) => invoke('set-record-hotkey-accelerator', accel),
    getTelemetry: () => invoke('get-telemetry'),
    setTelemetry: (v, source) => invoke('set-telemetry', v, source),
    getDockIcon: () => invoke('get-dock-icon'),
    setDockIcon: (v) => invoke('set-dock-icon', v),
    getMenuBarIcon: () => invoke('get-menu-bar-icon'),
    setMenuBarIcon: (v) => invoke('set-menu-bar-icon', v),
    getKeepRunning: () => invoke('get-keep-running'),
    setKeepRunning: (v) => invoke('set-keep-running', v),
    getSpellcheck: () => invoke('get-spellcheck'),
    setSpellcheck: (v) => invoke('set-spellcheck', v),
    getSystemAudio: () => invoke('get-system-audio'),
    setSystemAudio: (v) => invoke('set-system-audio', v),
    getAutoDetectMeetings: () => invoke('get-auto-detect-meetings'),
    setAutoDetectMeetings: (v) => invoke('set-auto-detect-meetings', v),
    getCallerId: () => invoke('get-caller-id'),
    setCallerId: (v) => invoke('set-caller-id', v),
    openImcpDownload: () => invoke('open-imcp-download'),
    getPremeetingNotifications: () => invoke('get-premeeting-notifications'),
    setPremeetingNotifications: (v) => invoke('set-premeeting-notifications', v),
    getAutoRecordMeetings: () => invoke('get-auto-record-meetings'),
    setAutoRecordMeetings: (v) => invoke('set-auto-record-meetings', v),
    getAutoOpenMeetings: () => invoke('get-auto-open-meetings'),
    setAutoOpenMeetings: (patch) => invoke('set-auto-open-meetings', patch),
    getLaunchOnLogin: () => invoke('get-launch-on-login'),
    setLaunchOnLogin: (v) => invoke('set-launch-on-login', v),
    getWhisperModel: () => invoke('get-whisper-model'),
    setWhisperModel: (model) => invoke('set-whisper-model', model),
    getKeepRecordings: () => invoke('get-keep-recordings'),
    setKeepRecordings: (v) => invoke('set-keep-recordings', v),
    getAutoSummarize: () => invoke('get-auto-summarize'),
    getSystemMemory: () => invoke('get-system-memory'),
    getSummariesDeferred: () => invoke('get-summaries-deferred'),
    deferSummaries: () => invoke('defer-summaries'),
    setAutoSummarize: (v) => invoke('set-auto-summarize', v),
    getAutoInstallWhenIdle: () => invoke('get-auto-install-when-idle'),
    setAutoInstallWhenIdle: (v) => invoke('set-auto-install-when-idle', v),
    getIdentityMatchingEnabled: () => invoke('get-identity-matching-enabled'),
    setIdentityMatchingEnabled: (v) => invoke('set-identity-matching-enabled', v),
    getSilenceAutoStop: () => invoke('get-silence-auto-stop'),
    setSilenceAutoStopEnabled: (v) => invoke('set-silence-auto-stop-enabled', v),
    setSilenceAutoStopMinutes: (v) => invoke('set-silence-auto-stop-minutes', v),
    showSilenceAutoStopNotification: (payload) => invoke('show-silence-auto-stop-notification', payload),
    showNoteReadyNotification: (payload) => invoke('show-note-ready-notification', payload),
    showTranscriptReadyNotification: (payload) => invoke('show-transcript-ready-notification', payload),
    showSystemAudioMicOnlyNotification: (payload) => invoke('show-system-audio-mic-only-notification', payload),
    showSystemAudioOnlyNotification: () => invoke('show-system-audio-only-notification'),
    showMicrophoneChangedNotification: (payload) => invoke('show-microphone-changed-notification', payload),
    // Design-for-test seam: the production fire path is the main-side scheduler
    // timer; this lets e2e drive the gate + suppression deterministically.
    showPremeetingNotification: (payload) => invoke('show-premeeting-notification', payload),
    getLanguage: () => invoke('get-language'),
    setLanguage: (code) => invoke('set-language', code),
    getMicrophone: () => invoke('get-microphone'),
    setMicrophone: (deviceId, label) => invoke('set-microphone', deviceId, label),
    getUserName: () => invoke('get-user-name'),
    setUserName: (name) => invoke('set-user-name', name),
    getStoragePath: () => invoke('get-storage-path'),
    getStorageStatus: () => invoke('get-storage-status'),
    setStoragePath: (p) => invoke('set-storage-path', p),
    pickStorageFolder: () => invoke('select-storage-folder'),
    getObsidianSync: () => invoke('get-obsidian-sync'),
    setObsidianSync: (v) => invoke('set-obsidian-sync', v),
    getObsidianVaultPath: () => invoke('get-obsidian-vault-path'),
    setObsidianVaultPath: (p) => invoke('set-obsidian-vault-path', p),
    pickObsidianVaultFolder: () => invoke('select-obsidian-vault-folder'),
    getObsidianConflicts: () => invoke('get-obsidian-conflicts'),
    getObsidianNoteState: (summaryFile) => invoke('get-obsidian-note-state', summaryFile),
    replaceObsidianCopy: (stem, confirmedPath) =>
      invoke('replace-obsidian-copy', stem, confirmedPath),
    getObsidianFailures: () => invoke('get-obsidian-failures'),
    getAiPrompts: () => invoke('get-ai-prompts'),
    saveDiagnostics: (defaultFilename, content) =>
      invoke('save-diagnostics', defaultFilename, content),
  },

  // Recipes: the user's saved chat prompts (built-ins live in the renderer).
  recipes: {
    list: () => invoke('recipes-list'),
    save: (recipe) => invoke('recipes-save', recipe),
    remove: (id) => invoke('recipes-delete', id),
  },

  // Connect page: the Steno MCP server's install surfaces + scope settings.
  connect: {
    getInfo: () => invoke('connect-get-info'),
    getSettings: () => invoke('connect-get-settings'),
    setSettings: (patch) => invoke('connect-set-settings', patch),
    openClaudeDesktop: () => invoke('connect-open-claude-desktop'),
    openCursor: () => invoke('connect-open-cursor'),
  },

  // Suggested actions: remote MCP endpoints + the action cards under a note.
  // Nothing runs without approve(); see app/mcp-actions.js.
  actions: {
    list: () => invoke('actions-list'),
    addCustom: (input) => invoke('actions-add-custom', input),
    addLocal: (input) => invoke('actions-add-local', input),
    connectConnector: (connectorId) => invoke('actions-connect-connector', connectorId),
    authorize: (id) => invoke('actions-authorize', id),
    cancelAuthorize: () => invoke('actions-cancel-authorize'),
    refreshTools: (id) => invoke('actions-refresh-tools', id),
    setEnabled: (id, enabled) => invoke('actions-set-enabled', id, enabled),
    remove: (id) => invoke('actions-remove', id),
    setAutoSuggest: (value) => invoke('actions-set-auto-suggest', value),
    // "Always allow for <app>": actions on that connection run without a card.
    setAutoApprove: (id, value) => invoke('actions-set-auto-approve', id, value),
    getCards: (summaryFile) => invoke('actions-get-cards', summaryFile),
    suggest: (summaryFile, options) => invoke('actions-suggest', summaryFile, options),
    approve: (summaryFile, cardId, args, options) => invoke('actions-approve', summaryFile, cardId, args, options),
    dismiss: (summaryFile, cardId) => invoke('actions-dismiss', summaryFile, cardId),
    // "Send to" in the Share menu: a Notion page or an email draft from the note.
    proposeShare: (summaryFile, input) => invoke('actions-propose-share', summaryFile, input),
    recent: (limit) => invoke('actions-recent', limit),
  },

  ai: {
    getProvider: () => invoke('get-ai-provider'),
    setProvider: (p) => invoke('set-ai-provider', p),
    setRemoteOllamaUrl: (url) => invoke('set-remote-ollama-url', url),
    testRemoteOllama: (url) => invoke('test-remote-ollama', url),
    setCloudApiUrl: (url, provider) => invoke('set-cloud-api-url', url, provider),
    setCloudApiKey: (key, service) => invoke('set-cloud-api-key', key, service),
    setCloudProvider: (p) => invoke('set-cloud-provider', p),
    setCloudModel: (m, provider) => invoke('set-cloud-model', m, provider),
    setBedrockRegion: (region) => invoke('set-bedrock-region', region),
    setBedrockInferenceProfile: (profile) => invoke('set-bedrock-inference-profile', profile),
    testCloudApi: () => invoke('test-cloud-api'),
    listCloudModels: () => invoke('list-cloud-models'),
  },

  calendar: {
    google: {
      connect: () => invoke('google-auth-start'),
      cancel: () => invoke('google-auth-cancel'),
      status: () => invoke('google-auth-status'),
      disconnect: () => invoke('google-auth-disconnect'),
    },
    outlook: {
      connect: () => invoke('outlook-auth-start'),
      cancel: () => invoke('outlook-auth-cancel'),
      status: () => invoke('outlook-auth-status'),
      disconnect: () => invoke('outlook-auth-disconnect'),
    },
    getEvents: () => invoke('get-calendar-events'),
  },

  updates: {
    check: () => invoke('check-for-updates'),
    getStatus: () => invoke('get-update-status'),
    openReleasePage: (url) => invoke('open-release-page', url),
    install: () => send('install-update'),
  },

  shortcuts: {
    rendererReady: () => send('shortcut-renderer-ready'),
  },

  org: {
    status: () => invoke('org-status'),
    login: (adapterUrl, email, password) => invoke('org-login', { adapterUrl, email, password }),
    logout: () => invoke('org-logout'),
    ssoGoogleStart: (adapterUrl) => invoke('org-sso-google-start', { adapterUrl }),
    listMeetings: () => invoke('org-list-meetings'),
    getMeeting: (id) => invoke('org-get-meeting', id),
    createMeeting: (payload) => invoke('org-create-meeting', payload),
    deleteMeeting: (id) => invoke('org-delete-meeting', id),
    shareMeeting: (payload) => invoke('org-share-meeting', payload),
    getBackupState: (summaryFile) => invoke('org-get-backup-state', summaryFile),
    unshareBySummary: (summaryFile) => invoke('org-unshare-by-summary', summaryFile),
    getAutoBackup: () => invoke('org-get-auto-backup'),
    setAutoBackup: (enabled) => invoke('org-set-auto-backup', enabled),
    getPolicy: () => invoke('org-get-policy'),
    tryAutoBackup: (payload) => invoke('org-try-auto-backup', payload),
    aiChat: (payload) => invoke('org-ai-chat', payload),
    /** Fire-and-forget streaming start. Chunks arrive via query-chunk +
     *  query-done events on the existing channel — same wire as
     *  chatGlobalStream, so useStreamingQuery's subscribeQueryStream
     *  works unchanged. */
    chatStream: (streamId, payload) => send('org-chat-stream', streamId, payload),
  },

  // Native macOS share sheet. canShare answers "does a share sheet exist here",
  // NOT "does the user agent look like a Mac" - the renderer's isMac is a
  // module-level navigator.platform constant frozen at import, so it can neither
  // be flipped at runtime nor exercised in both directions by a test.
  share: {
    canShare: () => invoke('share-capability'),
    shareFile: (kind, defaultFilename, payload, anchor, fallbackText) =>
      invoke('share-note-file', kind, defaultFilename, payload, anchor, fallbackText),
    // The OS locale with its region, for the PDF's paper size (Letter vs A4).
    systemLocale: () => invoke('share-system-locale'),
  },

  dialog: {
    quitShown: (id) => send('quit-dialog-shown', { id }),
    respondQuit: (id, confirmed) => send('quit-dialog-response', { id, confirmed }),
  },

  notification: {
    close: () => invoke('close-notification-window'),
    actionClicked: (actionId, notifId) => send('notification-action-clicked', { actionId, notifId }),
    bodyClicked: (notifId) => send('notification-body-clicked', { notifId }),
  },

  // All main-driven events. Every subscribe returns an unsubscribe fn.
  on: {
    debugLog: (cb) => subscribe('debug-log', cb),
    setupFlowTriggered: (cb) => subscribe('trigger-setup-flow', cb),
    toggleRecordingHotkey: (cb) => subscribe('toggle-recording-hotkey', cb),
    summaryChunk: (cb) => subscribe('summary-chunk', cb),
    summaryDiscarded: (cb) => subscribe('summary-discarded', cb),
    summaryTitle: (cb) => subscribe('summary-title', cb),
    summaryComplete: (cb) => subscribe('summary-complete', cb),
    processingComplete: (cb) => subscribe('processing-complete', cb),
    noteUpdated: (cb) => subscribe('note-updated', cb),
    processingProgress: (cb) => subscribe('processing-progress', cb),
    queryChunk: (cb) => subscribe('query-chunk', cb),
    queryDone: (cb) => subscribe('query-done', cb),
    modelPullProgress: (cb) => subscribe('model-pull-progress', cb),
    modelPullComplete: (cb) => subscribe('model-pull-complete', cb),
    whisperPullProgress: (cb) => subscribe('whisper-pull-progress', cb),
    whisperPullComplete: (cb) => subscribe('whisper-pull-complete', cb),
    parakeetPullProgress: (cb) => subscribe('parakeet-pull-progress', cb),
    parakeetPullComplete: (cb) => subscribe('parakeet-pull-complete', cb),
    setupOllamaProgress: (cb) => subscribe('setup-ollama-progress', cb),
    speakerModelsProgress: (cb) => subscribe('speaker-models-progress', cb),
    liveTranscriptReady: (cb) => subscribe('live-transcript-ready', cb),
    liveTranscriptChunk: (cb) => subscribe('live-transcript-chunk', cb),
    liveTranscriptError: (cb) => subscribe('live-transcript-error', cb),
    linuxLoopbackChunk: (cb) => subscribe('linux-loopback-chunk', cb),
    linuxLoopbackEnded: (cb) => subscribe('linux-loopback-ended', cb),
    callMicrophone: (cb) => subscribe('call-microphone', cb),
    updateAvailable: (cb) => subscribe('update-available', cb),
    updateDownloadProgress: (cb) => subscribe('update-download-progress', cb),
    updateDownloaded: (cb) => subscribe('update-downloaded', cb),
    updateError: (cb) => subscribe('update-error', cb),
    // Main cleared a failure the About tab may still be showing (a cycle that
    // came back clean). Without this the banner would linger on a mounted tab
    // until the user navigated away and back.
    updateErrorCleared: (cb) => subscribe('update-error-cleared', cb),
    googleAuthChanged: (cb) => subscribe('google-auth-changed', cb),
    callerIdStatus: (cb) => subscribe('caller-id-status', cb),
    outlookAuthChanged: (cb) => subscribe('outlook-auth-changed', cb),
    shortcutStartRecording: (cb) => subscribe('shortcut-start-recording', cb),
    shortcutStopRecording: (cb) => subscribe('shortcut-stop-recording', cb),
    trayStartRecording: (cb) => subscribe('tray-start-recording', cb),
    trayStopRecording: (cb) => subscribe('tray-stop-recording', cb),
    autoRecordRequested: (cb) => subscribe('auto-record-requested', cb),
    openLiveNote: (cb) => subscribe('open-live-note', cb),
    autoPaused: (cb) => subscribe('auto-paused', cb),
    autoResumed: (cb) => subscribe('auto-resumed', cb),
    recordingStopRequested: (cb) => subscribe('recording-stop-requested', cb),
    autoSummariseRequested: (cb) => subscribe('auto-summarise-requested', cb),
    generateNotesRequested: (cb) => subscribe('generate-notes-requested', cb),
    navigateToMeeting: (cb) => subscribe('navigate-to-meeting', cb),
    trayOpenSettings: (cb) => subscribe('tray-open-settings', cb),
    meetingTransferImported: (cb) => subscribe('meeting-transfer-imported', cb),
    showQuitDialog: (cb) => subscribe('show-quit-dialog', cb),
    hideQuitDialog: (cb) => subscribe('hide-quit-dialog', cb),
    showNotification: (cb) => subscribe('show-notification', cb),
  },

  subscribeQueryStream,
};

contextBridge.exposeInMainWorld('stenoai', stenoai);
