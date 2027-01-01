'use strict';

// Windows evidence is deliberately separate from the stable macOS mic contract.
// Full snapshots make lost/duplicate lines harmless. Never use remote timestamps.
// The one list of executables lives in windows-meeting-apps.json, which also
// feeds the native helper. Only classified kinds become APPS; a 'reported'
// name is passed on by the helper but never starts or ends a meeting.
// Native apps need one process that both captures and plays audio (see
// below), so an app that splits the two over processes is simply not detected.
const APPS = Object.freeze(Object.fromEntries(require('./windows-meeting-apps.json').apps
  .filter(app => app.kind !== 'reported')
  .map(app => [app.process, [app.name, app.kind]])));
const TIMING = Object.freeze({ start: 4000, end: 60000, gap: 10000 });
// How long a held call app must keep the microphone closed before it is let go
// (hold()). Longer than Linux's 3 s, as Windows sees it only through
// snapshots; short enough that the next call is not held.
const HOLD_RELEASE_MS = 10000;

function validateSnapshot(e) {
  return e && e.schemaVersion === 1 && e.type === 'snapshot'
    && typeof e.healthy === 'boolean' && Number.isInteger(e.endpoints) && e.endpoints >= 0 && e.endpoints <= 256
    && Array.isArray(e.sessions) && e.sessions.length <= 512
    && e.sessions.every(s => s && Number.isInteger(s.pid) && s.pid > 0 && s.pid <= 0xffffffff
      && typeof s.process === 'string' && s.process.length <= 64
      && ['capture', 'render'].includes(s.direction) && typeof s.active === 'boolean');
}

class WindowsMeetingDetector {
  constructor({ now = () => performance.now(), onEvent = () => {}, timing = TIMING, isOwned = () => false } = {}) {
    this.now = now; this.onEvent = onEvent; this.timing = timing; this.isOwned = isOwned;
    this.groups = new Map(); this.lastAt = null; this.sequence = 0;
    // Call apps (not browsers) with an active capture session in the last snapshot.
    this.capturing = new Set();
    // process -> since when it has had the microphone closed (null: open or
    // unknown). A held process starts no meeting; see hold().
    this.held = new Map();
  }
  reset() { this.groups.clear(); this.lastAt = null; this.capturing.clear(); this.held.clear(); }
  suspend() {
    // An outage is not evidence of meeting end. Restart confirmation on recovery.
    for (const g of this.groups.values()) { g.since = null; g.missing = null; }
    for (const process of this.held.keys()) this.held.set(process, null);
    this.lastAt = null;
  }
  // The person stopped a recording. The calls that go on must not start
  // another one, also when their app moves the call to a new audio process
  // (a new PID is a new group). As on Linux, the apps that have the
  // microphone open are held until they have closed it for HOLD_RELEASE_MS.
  // Browsers are left out: one browser is one group whatever its PIDs, so its
  // call already starts nothing new.
  // A call that was on then ends for good once it has been gone that long
  // (endAfter), so that the next one in the same process, or the same browser,
  // is a new meeting.
  hold() {
    for (const process of this.capturing) this.held.set(process, null);
    for (const g of this.groups.values()) g.stopped = true;
  }
  unhold() { this.held.clear(); }
  // How long a meeting must be gone before it is over. The full time protects a
  // recording from being cut off, which a call whose recording was stopped by
  // hand no longer needs, unless it has been given a recording again.
  endAfter(key, g) {
    return g.stopped && !this.isOwned(key)
      ? Math.min(this.timing.end, this.timing.release ?? HOLD_RELEASE_MS) : this.timing.end;
  }
  isHeld(meetingKey) { return typeof meetingKey === 'string' && this.held.has(meetingKey.split(':')[0]); }
  // A meeting that was not acted on when it began: 'on' with its start event
  // while the last snapshot shows it, 'waiting' while it is out of sight but
  // not over (an outage, or absent for less than a meeting end), else 'gone'
  // (ended, replaced by a new occurrence, or held). A browser with its
  // microphone closed is gone: its other tabs play audio of every kind.
  ongoing(meetingKey, appId) {
    const g = this.groups.get(meetingKey);
    if (!g?.detected || `windows:${meetingKey}:${g.sequence}` !== appId || this.isHeld(meetingKey)) return { state: 'gone' };
    if (this.lastAt === null || g.missing !== null) return { state: 'waiting' };
    if (g.kind === 'browser' && !g.capture) return { state: 'gone' };
    return { state: 'on', evt: this.event(meetingKey, g, 'start') };
  }
  accept(e, { allowNewGroups = true } = {}) {
    if (!validateSnapshot(e)) return false;
    const at = this.now();
    if (!e.healthy || e.endpoints === 0) { this.suspend(); return true; }
    if (this.lastAt !== null && at - this.lastAt > this.timing.gap) this.suspend();
    this.lastAt = at;
    const evidence = new Map();
    this.capturing.clear();
    for (const s of e.sessions) {
      const process = s.process.toLowerCase();
      const app = Object.hasOwn(APPS, process) ? APPS[process] : null;
      if (!app || !s.active) continue;
      if (s.direction === 'capture' && app[1] !== 'browser') this.capturing.add(process);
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
    for (const [process, missing] of this.held) {
      if (this.capturing.has(process)) this.held.set(process, null);
      else if (missing === null) this.held.set(process, at);
      else if (at - missing >= (this.timing.release ?? HOLD_RELEASE_MS)) this.held.delete(process);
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
          if (this.isHeld(key)) g.stopped = true;
          changes.push([key, g, 'start']);
        }
      } else if (!g.detected) this.groups.delete(key);
      else {
        if (g.missing === null) g.missing = at;
        if (at - g.missing >= this.endAfter(key, g)) {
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
  event(key, g, event) {
    const confidence = ['native', 'vdi'].includes(g.kind) ? 'high' : 'medium';
    return { event, app_id: `windows:${key}:${g.sequence}`, app_name: g.name, pid: g.pid,
      windowsMeeting: true, meetingKey: key, confidence, detectionKind: g.kind,
      reason: confidence === 'high' ? 'sustained-conferencing-duplex' : 'ambiguous-duplex-confirmation-required',
      ...(event === 'start' && this.isHeld(key) && { held: true }) };
  }
  emit(key, g, event) { this.onEvent(this.event(key, g, event)); }
}
module.exports = { APPS, TIMING, validateSnapshot, WindowsMeetingDetector };
