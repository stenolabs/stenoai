'use strict';

// Windows evidence is deliberately separate from the stable macOS mic contract.
// Full snapshots make lost/duplicate lines harmless. Never use remote timestamps.
const APPS = Object.freeze({
  'ms-teams.exe': ['Microsoft Teams', 'native'],
  'teams.exe': ['Microsoft Teams', 'native'],
  'zoom.exe': ['Zoom', 'native'],
  'webex.exe': ['Webex', 'native'],
  'webexmta.exe': ['Webex', 'native'],
  'ciscocollabhost.exe': ['Webex', 'native'],
  'slack.exe': ['Slack', 'native'],
  // Detected only if one Discord process both captures and plays audio;
  // otherwise the same-PID rule below never starts a meeting for it.
  'discord.exe': ['Discord', 'native'],
  'discordptb.exe': ['Discord', 'native'],
  'discordcanary.exe': ['Discord', 'native'],
  'msteamsvdi.exe': ['Teams VDI', 'vdi'],
  'hdxrtcengine.exe': ['Citrix conferencing', 'vdi'],
  'hdxrtcmediaengine.exe': ['Citrix conferencing', 'vdi'],
  'hdxteams.exe': ['Citrix conferencing', 'vdi'],
  'wfica32.exe': ['Possible Citrix meeting', 'citrix'],
  'chrome.exe': ['Possible browser meeting (Chrome)', 'browser'],
  'msedge.exe': ['Possible browser meeting (Edge)', 'browser'],
  'firefox.exe': ['Possible browser meeting (Firefox)', 'browser'],
  'brave.exe': ['Possible browser meeting (Brave)', 'browser'],
  'vivaldi.exe': ['Possible browser meeting (Vivaldi)', 'browser'],
  // Opera GX uses the same executable name.
  'opera.exe': ['Possible browser meeting (Opera)', 'browser'],
});
const TIMING = Object.freeze({ start: 4000, end: 60000, gap: 10000 });

function validateSnapshot(e) {
  return e && e.schemaVersion === 1 && e.type === 'snapshot'
    && typeof e.healthy === 'boolean' && Number.isInteger(e.endpoints) && e.endpoints >= 0 && e.endpoints <= 256
    && Array.isArray(e.sessions) && e.sessions.length <= 512
    && e.sessions.every(s => s && Number.isInteger(s.pid) && s.pid > 0 && s.pid <= 0xffffffff
      && typeof s.process === 'string' && s.process.length <= 64
      && ['capture', 'render'].includes(s.direction) && typeof s.active === 'boolean');
}

class WindowsMeetingDetector {
  constructor({ now = () => performance.now(), onEvent = () => {}, timing = TIMING } = {}) {
    this.now = now; this.onEvent = onEvent; this.timing = timing;
    this.groups = new Map(); this.lastAt = null; this.sequence = 0;
  }
  reset() { this.groups.clear(); this.lastAt = null; }
  suspend() {
    // An outage is not evidence of meeting end. Restart confirmation on recovery.
    for (const g of this.groups.values()) { g.since = null; g.missing = null; }
    this.lastAt = null;
  }
  accept(e, { allowNewGroups = true } = {}) {
    if (!validateSnapshot(e)) return false;
    const at = this.now();
    if (!e.healthy || e.endpoints === 0) { this.suspend(); return true; }
    if (this.lastAt !== null && at - this.lastAt > this.timing.gap) this.suspend();
    this.lastAt = at;
    const evidence = new Map();
    for (const s of e.sessions) {
      const process = s.process.toLowerCase();
      const app = Object.hasOwn(APPS, process) ? APPS[process] : null;
      if (!app || !s.active) continue;
      // Browser audio services may split capture/render over different PIDs.
      // That correlation is ambiguous and can NEVER authorize automatic recording.
      const key = `${process}:${app[1] === 'browser' ? 'family' : s.pid}`;
      const g = evidence.get(key) || { name: app[0], kind: app[1], pid: s.pid, capture: false, render: false };
      g[s.direction] = true; evidence.set(key, g);
    }
    for (const [key, signal] of evidence) {
      if (allowNewGroups && !this.groups.has(key) && this.groups.size < 512 && signal.capture && signal.render) {
        this.groups.set(key, { ...signal, sequence: ++this.sequence, since: at, missing: null, detected: false });
      }
    }
    const changes = [];
    for (const [key, g] of this.groups) {
      const signal = evidence.get(key);
      g.capture = signal?.capture === true; g.render = signal?.render === true;
      const present = g.detected ? signal && (signal.capture || signal.render) : signal?.capture && signal?.render;
      if (present) {
        g.missing = null;
        if (g.since === null) g.since = at;
        if (!g.detected && at - g.since >= this.timing.start) {
          g.detected = true;
          changes.push([key, g, 'start']);
        }
      } else if (!g.detected) this.groups.delete(key);
      else {
        if (g.missing === null) g.missing = at;
        if (at - g.missing >= this.timing.end) {
          changes.push([key, g, 'stop']); this.groups.delete(key);
        }
      }
    }
    // Callbacks must observe the entire current snapshot, including peers whose
    // state changes later in insertion order.
    for (const [key, g, event] of changes) this.emit(key, g, event);
    return true;
  }
  replacementFor(meetingKey, appId) {
    const process = meetingKey?.split(':')[0];
    if (!Object.hasOwn(APPS, process) || !['native', 'vdi'].includes(APPS[process][1])) return null;
    const sequence = Number(appId?.split(':').at(-1));
    if (!Number.isSafeInteger(sequence) || sequence <= 0) return null;
    // A replacement must already have established its own duplex evidence.
    // Never combine capture/render across native PIDs to authorize a start.
    let replacement = null;
    for (const [key, g] of this.groups) {
      if (key !== meetingKey && key.startsWith(`${process}:`) && g.detected &&
          g.sequence > sequence && g.missing === null && (g.capture || g.render)) {
        if (replacement) return null; // Multiple eligible processes are ambiguous.
        replacement = { app_id: `windows:${key}:${g.sequence}`, meetingKey: key, pid: g.pid };
      }
    }
    return replacement;
  }
  emit(key, g, event) {
    const confidence = ['native', 'vdi'].includes(g.kind) ? 'high' : 'medium';
    const evt = { event, app_id: `windows:${key}:${g.sequence}`, app_name: g.name, pid: g.pid,
      windowsMeeting: true, meetingKey: key, confidence, detectionKind: g.kind,
      reason: confidence === 'high' ? 'sustained-conferencing-duplex' : 'ambiguous-duplex-confirmation-required' };
    this.onEvent(evt);
  }
}
module.exports = { APPS, TIMING, validateSnapshot, WindowsMeetingDetector };
