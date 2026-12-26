const { test } = require('node:test');
const assert = require('node:assert');

const { isBrowserApp, isMeetingApp, allowsDeviceLevelFallback, isMacos14Plus } = require('./meeting-detect');

test('isMeetingApp accepts a known meeting app bundle id', () => {
  assert.strictEqual(isMeetingApp({ app_id: 'us.zoom.xos' }), true);
  assert.strictEqual(isMeetingApp({ app_id: 'com.microsoft.teams2' }), true);
});

test('isMeetingApp accepts the Apple avconferenced daemon bundle id', () => {
  // FaceTime, Phone.app and Continuity calls open the mic via avconferenced
  assert.strictEqual(isMeetingApp({ app_id: 'com.apple.avconferenced' }), true);
});

test('isMeetingApp accepts browser helper-process bundle ids', () => {
  // Chromium browsers capture the mic in a helper process, whose bundle id
  // may differ in case from the main app (Arc: company.thebrowser.Browser
  // vs company.thebrowser.browser.helper).
  assert.strictEqual(isMeetingApp({ app_id: 'company.thebrowser.browser.helper' }), true);
  assert.strictEqual(isMeetingApp({ app_id: 'company.thebrowser.Browser' }), true);
  assert.strictEqual(isMeetingApp({ app_id: 'com.google.Chrome.helper' }), true);
});

test('isMeetingApp rejects a non-allowlisted app bundle id', () => {
  assert.strictEqual(isMeetingApp({ app_id: 'com.example.Conductor' }), false);
});

test('isMeetingApp ignores an app_id-less (device-level) event by default', () => {
  // The macOS 14+ regression: AEC/notification-ping events arrive with no
  // app_id and must NOT be treated as a meeting.
  assert.strictEqual(isMeetingApp({ event: 'start' }), false);
  assert.strictEqual(isMeetingApp({ app_id: '' }), false);
});

test('isMeetingApp rejects a null/undefined event even with the fallback allowed', () => {
  // A missing event is not a meeting, regardless of the device-level fallback —
  // the fallback only applies to an event that exists but carries no app_id.
  assert.strictEqual(isMeetingApp(null, { allowDeviceLevelFallback: true }), false);
  assert.strictEqual(isMeetingApp(undefined, { allowDeviceLevelFallback: true }), false);
  assert.strictEqual(isMeetingApp(null), false);
});

test('isMeetingApp honors the device-level fallback when explicitly allowed', () => {
  // Legacy macOS 12/13 path: device-level events have no app_id and we still
  // want to notify there.
  assert.strictEqual(
    isMeetingApp({ event: 'start' }, { allowDeviceLevelFallback: true }),
    true,
  );
});

test('allowsDeviceLevelFallback is false on macOS 14+ (app_id always present)', () => {
  assert.strictEqual(allowsDeviceLevelFallback('darwin', '14.5'), false);
  assert.strictEqual(allowsDeviceLevelFallback('darwin', '15.0'), false);
});

test('allowsDeviceLevelFallback is true on legacy macOS 12/13', () => {
  assert.strictEqual(allowsDeviceLevelFallback('darwin', '13.6.1'), true);
  assert.strictEqual(allowsDeviceLevelFallback('darwin', '12.0'), true);
});

test('allowsDeviceLevelFallback is false off macOS', () => {
  assert.strictEqual(allowsDeviceLevelFallback('win32', '10.0.22631'), false);
  assert.strictEqual(allowsDeviceLevelFallback('linux', '6.1'), false);
});

test('allowsDeviceLevelFallback is false for an unparseable version (fail safe)', () => {
  assert.strictEqual(allowsDeviceLevelFallback('darwin', ''), false);
  assert.strictEqual(allowsDeviceLevelFallback('darwin', undefined), false);
});

test('isMacos14Plus is true on macOS 14+', () => {
  assert.strictEqual(isMacos14Plus('darwin', '14.0'), true);
  assert.strictEqual(isMacos14Plus('darwin', '14.5'), true);
  assert.strictEqual(isMacos14Plus('darwin', '15.0'), true);
  assert.strictEqual(isMacos14Plus('darwin', '26.1'), true);
});

test('isMacos14Plus is false on legacy macOS 12/13', () => {
  assert.strictEqual(isMacos14Plus('darwin', '13.6.1'), false);
  assert.strictEqual(isMacos14Plus('darwin', '12.0'), false);
});

test('isMacos14Plus is false off macOS (macOS-only feature)', () => {
  assert.strictEqual(isMacos14Plus('win32', '10.0.22631'), false);
  assert.strictEqual(isMacos14Plus('linux', '6.1'), false);
});

test('isMacos14Plus is permissive (true) for an unparseable version on darwin', () => {
  // Auto-detect is opt-in and the <14 path is what we're removing, so a parse
  // hiccup must NOT silently disable a working 14+ user's feature — see #116.
  assert.strictEqual(isMacos14Plus('darwin', ''), true);
  assert.strictEqual(isMacos14Plus('darwin', undefined), true);
  assert.strictEqual(isMacos14Plus('darwin', 'garbage'), true);
});

test('isBrowserApp marks browsers, whose mic use needs a calendar event (#262)', () => {
  for (const id of [
    'com.google.Chrome.helper',
    'com.apple.WebKit.GPU',
    'com.apple.Safari',
    'company.thebrowser.browser.helper',
    'org.mozilla.firefox',
    'com.microsoft.edgemac',
  ]) {
    assert.strictEqual(isBrowserApp({ app_id: id }), true, id);
  }
  for (const id of ['us.zoom.xos', 'com.apple.FaceTime', 'com.microsoft.teams2', 'com.example.Conductor']) {
    assert.strictEqual(isBrowserApp({ app_id: id }), false, id);
  }
  assert.strictEqual(isBrowserApp({ event: 'start' }), false);
  assert.strictEqual(isBrowserApp(null), false);
});

test('isMeetingApp accepts Linux meeting apps by executable name or Flatpak app ID', () => {
  for (const app_id of ['zoom', 'teams-for-linux', 'firefox', 'chrome', 'chromium', 'brave', 'msedge',
    'us.zoom.Zoom', 'com.slack.Slack', 'com.discordapp.Discord', 'org.mozilla.firefox',
    'com.google.Chrome', 'org.chromium.Chromium', 'com.brave.Browser', 'com.microsoft.Edge',
    'com.github.IsmaelMartinez.teams_for_linux', 'webex', 'CiscoCollabHost', 'skypeforlinux']) {
    assert.strictEqual(isMeetingApp({ source: 'pipewire', app_id }), true, app_id);
  }
});

test('on Linux only browsers wait for a calendar event', () => {
  for (const app_id of ['firefox', 'chrome', 'chromium', 'brave', 'msedge', 'org.mozilla.firefox',
    'com.google.Chrome', 'com.microsoft.Edge', 'com.vivaldi.Vivaldi', 'io.gitlab.librewolf-community']) {
    assert.strictEqual(isBrowserApp({ source: 'pipewire', app_id }), true, app_id);
  }
  for (const app_id of ['zoom', 'slack', 'Discord', 'teams-for-linux', 'us.zoom.Zoom', 'com.slack.Slack']) {
    assert.strictEqual(isBrowserApp({ source: 'pipewire', app_id }), false, app_id);
  }
});

test('isMeetingApp rejects Linux dictation, recorders and look-alike names', () => {
  for (const app_id of ['gnome-sound-recorder', 'org.gnome.SoundRecorder', 'pw-record', 'audacity',
    'zoomer', 'my-chrome-tool', 'firefox-sync-helper', 'stenoai', 'io.github.stenolabs.StenoAI']) {
    assert.strictEqual(isMeetingApp({ source: 'pipewire', app_id }), false, app_id);
  }
});

test('Linux app IDs mean nothing on macOS', () => {
  for (const app_id of ['com.vivaldi.Vivaldi', 'us.zoom.Zoom', 'zoom', 'chrome']) {
    assert.strictEqual(isMeetingApp({ app_id }), false, app_id);
  }
});
