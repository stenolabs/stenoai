'use strict';
const { randomUUID } = require('node:crypto');
const { APPS, WindowsMeetingDetector } = require('./windows-meeting-detect');
const monitorProtocol = require('./windows-meeting-monitor');

// Windows-only recording ownership and observer policy. The shared main process
// keeps notification/recording effects; all methods are inert on other platforms.
class WindowsMeetingSession {
  constructor({ platform = () => process.platform, enabled = true, onEvent = () => {},
    getSession = () => null, getRecordingId = () => null, activeApps = new Set(),
    clearRecording = () => {}, log = () => {}, now = () => performance.now(),
    timers = { setTimeout, clearTimeout, setInterval, clearInterval }, detector, timing } = {}) {
    Object.assign(this, { platform, enabled, getSession, getRecordingId, activeApps, clearRecording, log, now, timers });
    this.deferred = new Map(); // meetingKey -> app_id
    this.detector = detector || new WindowsMeetingDetector({
      onEvent, now, timing, isOwned: (key) => this.getSession()?.meetingKey === key,
    });
  }
  get isWindows() { return this.platform() === 'win32'; }
  watchConfig(fs, file, readEnabled, changed) {
    if (!this.isWindows || this.stopWatching) return;
    const listener = () => {
      const enabled = readEnabled();
      if (enabled === this.enabled) return;
      this.setEnabled(enabled); changed(enabled);
    };
    // watchFile survives the backend's atomic config replacement. Reads happen
    // on file changes, never on audio snapshots; rare start checks cover the gap.
    fs.watchFile(file, { persistent: false, interval: 1000 }, listener);
    this.stopWatching = () => { fs.unwatchFile(file, listener); this.stopWatching = null; };
  }
  close() { this.stopWatching?.(); }
  setEnabled(enabled) {
    this.enabled = enabled;
    // Turning detection off ends what a stop by hand held and what waited.
    if (!enabled) { this.detector.unhold?.(); this.deferred.clear(); }
    // Retain established evidence while its owned recording ends. Disabling
    // new detections must not erase the very occurrence that can stop it.
    if (!enabled) {
      if (!this.getSession()?.windowsMeeting) this.detector.reset();
      else {
        // Only peers already established before consent was disabled may
        // continue the owned meeting. Unconfirmed starts need fresh consent.
        for (const [key, group] of this.detector.groups || []) {
          if (!group.detected) this.detector.groups.delete(key);
        }
      }
    }
  }
  get observing() { return this.enabled || Boolean(this.getSession()?.windowsMeeting); }
  // True when the detector took the message as a snapshot.
  accept(evt) {
    return this.isWindows && this.observing && this.detector.accept(evt, { allowNewGroups: this.enabled }) !== false;
  }
  active(evt) { return !this.isWindows || (this.enabled && this.activeApps.has(evt.app_id)); }
  isHeld(evt) { return this.isWindows && Boolean(this.detector.isHeld?.(evt?.meetingKey)); }
  requestActive(token) {
    return !this.isWindows || token === undefined ||
      (typeof token === 'string' && this.getSession()?.meetingToken === token && this.active(this.getSession()));
  }
  clear() { if (this.isWindows && this.getSession()?.windowsMeeting) this.clearRecording(); }
  starting(token) { if (token === undefined) this.clear(); }
  bind(token) {
    if (this.isWindows && token !== undefined && this.getSession()?.meetingToken === token) {
      this.getSession().recordingId = String(this.getRecordingId());
    }
  }
  failed(token) { if (this.isWindows && this.getSession()?.meetingToken === token) this.clear(); }
  binding(evt) {
    return this.isWindows && evt?.windowsMeeting
      ? { meetingToken: randomUUID(), windowsMeeting: true, meetingKey: evt.meetingKey } : {};
  }
  resume(evt) {
    const session = this.getSession();
    if (!this.isWindows || !session?.windowsMeeting) return false;
    // A new browser-family occurrence can belong to another tab. Only native
    // and optimized VDI meetings may transfer consent to a new occurrence.
    const kind = APPS[session.meetingKey?.split(':')[0]]?.[1];
    if (evt.app_id !== session.app_id && !['native', 'vdi'].includes(kind)) return false;
    const grace = (session.paused || session.pauseTimer) &&
      this.detector.replacementFor(session.meetingKey, session.app_id)?.app_id === evt.app_id;
    if (evt.app_id !== session.app_id && evt.meetingKey !== session.meetingKey && !grace) return false;
    Object.assign(session, { app_id: evt.app_id, pid: evt.pid, meetingKey: evt.meetingKey });
    return true;
  }
  ignoreEnd(evt) {
    const session = this.getSession();
    if (!this.isWindows || !session?.windowsMeeting) return false;
    if (evt.app_id !== session.app_id) return true;
    if (session.recordingId !== String(this.getRecordingId())) { this.clear(); return true; }
    return false;
  }
  replace(evt) {
    if (!this.isWindows || !evt.windowsMeeting) return false;
    const replacement = this.detector.replacementFor(evt.meetingKey, evt.app_id);
    if (!replacement) return false;
    Object.assign(this.getSession(), replacement);
    this.log('[auto-detect] continuing meeting after audio process change');
    return true;
  }
  monitorOptions(parent) { return this.isWindows ? monitorProtocol.spawnOptions(parent) : null; }
  // The helper's output, framed and bounded by the protocol module. An outage
  // suspends the detector, which this session owns.
  watch(proc, current, abandon = () => {}, onLine = () => {}) {
    if (!this.isWindows) return null;
    return monitorProtocol.attach(proc, {
      current, abandon, onLine, onOutage: () => this.detector.suspend(),
      log: this.log, now: this.now, timers: this.timers,
    });
  }
  stopProcess(proc) {
    if (!this.isWindows) return false;
    monitorProtocol.stop(proc, this.timers);
    return true;
  }
  // A stop by hand: the calls that are on start nothing more (main.js ignores a
  // held start, as for Linux).
  hold() {
    if (!this.isWindows) return;
    this.detector.hold();
    this.deferred.clear();
  }
  // A meeting confirmed while another recording ran or was about to start.
  // Windows reports a meeting once, when it is confirmed, so main.js looks at
  // it again once nothing is recorded (nextDeferred).
  defer(evt) {
    if (this.isWindows && evt?.windowsMeeting && typeof evt.meetingKey === 'string') this.deferred.set(evt.meetingKey, evt.app_id);
  }
  // The start of one deferred meeting that is on now. One that is out of
  // sight keeps waiting; one that is over is dropped.
  nextDeferred() {
    if (!this.isWindows) return null;
    for (const [key, appId] of this.deferred) {
      const { state, evt } = this.detector.ongoing?.(key, appId) || { state: 'gone' };
      if (state === 'waiting') continue;
      this.deferred.delete(key);
      if (state === 'on' && this.enabled && this.activeApps.has(evt.app_id)) return evt;
    }
    return null;
  }
  stop() { if (this.isWindows) { this.enabled = false; this.detector.reset(); this.deferred.clear(); } }
}
module.exports = { WindowsMeetingSession };
