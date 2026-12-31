'use strict';
const { randomUUID } = require('node:crypto');
const { APPS, WindowsMeetingDetector, validateSnapshot } = require('./windows-meeting-detect');

// Windows-only recording ownership and observer policy. The shared main process
// keeps notification/recording effects; all methods are inert on other platforms.
class WindowsMeetingSession {
  constructor({ platform = () => process.platform, enabled = true, onEvent = () => {},
    getSession = () => null, getRecordingId = () => null, activeApps = new Set(),
    clearRecording = () => {}, log = () => {}, now = () => performance.now(),
    timers = { setTimeout, clearTimeout, setInterval, clearInterval }, detector, timing } = {}) {
    Object.assign(this, { platform, enabled, getSession, getRecordingId, activeApps, clearRecording, log, now, timers });
    this.detector = detector || new WindowsMeetingDetector({ onEvent, now, timing });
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
  accept(evt) {
    if (this.isWindows && this.observing) this.detector.accept(evt, { allowNewGroups: this.enabled });
  }
  active(evt) { return !this.isWindows || (this.enabled && this.activeApps.has(evt.app_id)); }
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
  monitorOptions(parent) {
    return this.isWindows ? { args: ['--parent', String(parent)], options: { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true } } : null;
  }
  get exitEvent() { return this.isWindows ? 'close' : 'exit'; }
  watch(proc, current, abandon = () => {}) {
    if (!this.isWindows) return null;
    const { setInterval, clearInterval } = this.timers;
    let lastLine = this.now();
    let protocolFailed = false;
    proc.stdin.on('error', () => {});
    // kill() returns false (or throws) when the signal could not be sent. The
    // process may then live on without ever closing, so it is let go.
    const kill = () => {
      let sent = false;
      try { sent = proc.kill(); } catch (_) { /* treated as not sent */ }
      if (!sent && proc.exitCode === null) {
        this.log('[auto-detect] Windows audio monitor could not be stopped; starting a new one');
        abandon();
      }
    };
    const timer = setInterval(() => {
      if (current() && this.now() - lastLine > 15000) {
        this.detector.suspend();
        kill();
      }
    }, 5000);
    return {
      current: () => current() && !protocolFailed,
      overflow: length => {
        if (protocolFailed) return true;
        if (length <= 128 * 1024) return false;
        protocolFailed = true;
        this.detector.suspend();
        kill();
        return true;
      },
      line: line => { try { if (validateSnapshot(JSON.parse(line))) lastLine = this.now(); } catch (_) { /* malformed protocol is not a heartbeat */ } },
      close: () => { clearInterval(timer); if (current()) this.detector.suspend(); },
    };
  }
  stopProcess(proc) {
    if (!this.isWindows) return false;
    try { proc.stdin.end('stop\n'); } catch (_) { /* fallback below */ }
    const timer = this.timers.setTimeout(() => {
      if (proc.exitCode === null) { try { proc.kill(); } catch (_) { /* already gone */ } }
    }, 3000);
    timer.unref();
    return true;
  }
  stop() { if (this.isWindows) { this.enabled = false; this.detector.reset(); } }
}
module.exports = { WindowsMeetingSession };
