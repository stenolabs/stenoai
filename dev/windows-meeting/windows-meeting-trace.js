'use strict';
const { report } = require('./report');

// Shareable, bounded metadata traces. Exported IDs are trace-local ordinals;
// neither Windows PIDs nor arbitrary native fields ever reach the trace file.
const { WindowsMeetingDetector, APPS, validateSnapshot } = require('../../app/windows-meeting-detect');
// Every name the helper can report, its test builds included.
const appList = require('../../app/windows-meeting-apps.json');
const PROCESS_NAMES = new Set([...appList.apps.map(app => app.process), ...appList.testOnly, 'unknown']);
const LIMITS = Object.freeze({ bytes: 16 * 1024 * 1024, frames: 10000, identities: 4096 });
const FAILURES = new Set(['helper-exited', 'helper-start-failed', 'helper-heartbeat-timeout', 'invalid-protocol', 'capture-stopped']);

const nameOf = name => typeof name === 'string' && PROCESS_NAMES.has(name.toLowerCase()) ? name.toLowerCase() : 'unknown';
const validPid = pid => Number.isInteger(pid) && pid > 0 && pid <= 0xffffffff;
function processRows(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > 512 || value.some(p => !p || !validPid(p.pid) || typeof p.process !== 'string' || p.process.length > 64)) throw new Error('invalid-trace');
  return value;
}
function indicators(snapshot) {
  const names = new Set([...(snapshot.processes || []), ...snapshot.sessions].map(p => p.process));
  return { workspaceProcessPresent: ['wfica32.exe', 'receiver.exe', 'selfservice.exe'].some(n => names.has(n)),
    hdxEnginePresent: ['hdxrtcengine.exe', 'hdxrtcmediaengine.exe', 'hdxteams.exe'].some(n => names.has(n)),
    slimCoreEnginePresent: names.has('msteamsvdi.exe'), processInventoryAvailable: snapshot.processes !== null,
    optimizationMode: 'not-determined' };
}
function candidates(snapshot, engine) {
  const groups = new Map();
  for (const row of [...(snapshot.processes || []), ...snapshot.sessions]) {
    const name = nameOf(row.process), browser = APPS[name]?.[1] === 'browser';
    const key = `${name}:${browser ? 'family' : row.pid}`;
    const item = groups.get(key) || { pid: row.pid, process: name, capture: false, render: false };
    if (row.active === true) item[row.direction] = true;
    groups.set(key, item);
  }
  return [...groups.entries()].map(([key, g]) => {
    const app = Object.hasOwn(APPS, g.process) ? APPS[g.process] : null;
    const enabled = Boolean(app);
    const established = engine?.groups.get(key)?.detected && (g.capture || g.render);
    const unavailable = !snapshot.healthy || snapshot.endpoints === 0;
    return { ...g, disposition: unavailable ? 'rejected' : established ? 'continuing' : enabled && g.capture && g.render ? 'monitoring' : 'rejected',
      reason: unavailable ? 'monitor-unavailable' : g.process === 'unknown' ? 'unattributed-audio-not-classified' : !app ? 'not-a-meeting-application'
        : !enabled ? 'detection-disabled' : established ? 'established-meeting-session-active' : !g.capture && !g.render ? 'idle-process-no-audio'
          : !g.capture ? 'render-without-capture' : !g.render ? 'capture-without-render' : 'duplex-confirmation' };
  });
}
function decisionOf(event, atMs, timestamp) {
  return { atMs, timestamp, event: event.event, app: event.app_name, confidence: event.confidence, reason: event.reason };
}

class MeetingTrace {
  constructor({ startedAt = new Date().toISOString(), limits = LIMITS } = {}) {
    if (typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt))) throw new Error('invalid-trace');
    this.startedAt = new Date(startedAt).toISOString();
    this.limits = { ...LIMITS, ...limits }; this.frames = []; this.decisions = []; this.ids = new Map();
    this.bytes = 1024; this.truncated = false; this.atMs = 0; this.timestamp = this.startedAt;
    this.engine = new WindowsMeetingDetector({ now: () => this.atMs,
      onEvent: event => this.decisions.push(decisionOf(event, this.atMs, this.timestamp)) });
  }
  identity(pid) {
    if (!this.ids.has(pid)) {
      if (this.ids.size >= this.limits.identities) throw new Error('trace-capacity');
      this.ids.set(pid, this.ids.size + 1);
    }
    return this.ids.get(pid);
  }
  accept(raw, atMs) {
    if (this.truncated) return false;
    if (!validateSnapshot(raw) || !Number.isSafeInteger(atMs) || atMs < this.atMs || atMs > 86400000) throw new Error('invalid-trace');
    const processes = processRows(raw.processes);
    let snapshot;
    try {
      snapshot = { schemaVersion: 1, type: 'snapshot', healthy: raw.healthy, endpoints: raw.endpoints,
        sessions: raw.sessions.map(s => ({ pid: this.identity(s.pid), process: nameOf(s.process), direction: s.direction, active: s.active })),
        processes: processes?.map(p => ({ pid: this.identity(p.pid), process: nameOf(p.process) })) ?? null };
    } catch (e) { if (e.message !== 'trace-capacity') throw e; this.truncated = true; return false; }
    const statistics = {};
    for (const key of ['privateBytes', 'workingSetBytes', 'handles', 'cpuMs', 'processScans']) {
      if (Number.isSafeInteger(raw.statistics?.[key]) && raw.statistics[key] >= 0) statistics[key] = raw.statistics[key];
    }
    return this.add({ type: 'snapshot', atMs, timestamp: this.time(atMs), snapshot, statistics });
  }
  unavailable(reason, atMs) {
    if (!FAILURES.has(reason) || !Number.isSafeInteger(atMs) || atMs < this.atMs || atMs > 86400000) throw new Error('invalid-trace');
    return this.add({ type: 'monitor-state', atMs, timestamp: this.time(atMs), reason });
  }
  time(atMs) { return new Date(Date.parse(this.startedAt) + atMs).toISOString(); }
  add(frame) {
    if (this.truncated) return false;
    if (this.frames.length >= this.limits.frames) { this.truncated = true; return false; }
    const before = this.decisions.length;
    this.atMs = frame.atMs; this.timestamp = frame.timestamp;
    if (frame.type === 'snapshot') {
      this.engine.accept(frame.snapshot);
      frame.candidates = candidates(frame.snapshot, this.engine);
      frame.state = report(this.engine).groups;
      frame.indicators = indicators(frame.snapshot);
    } else this.engine.suspend(frame.reason);
    const bytes = Buffer.byteLength(JSON.stringify(frame)) + Buffer.byteLength(JSON.stringify(this.decisions.slice(before))) + 2;
    if (this.bytes + bytes > this.limits.bytes) { this.decisions.length = before; this.truncated = true; return false; }
    this.bytes += bytes;
    this.frames.push(frame);
    return true;
  }
  export() {
    return { schemaVersion: 1, kind: 'steno-windows-meeting-trace', startedAt: this.startedAt,
      truncated: this.truncated, frames: this.frames, decisions: this.decisions,
      recordingPossible: false };
  }
}

function replayTrace(input) {
  if (!input || input.kind !== 'steno-windows-meeting-trace' || input.schemaVersion !== 1
    || !Array.isArray(input.frames) || input.frames.length > LIMITS.frames
    || Buffer.byteLength(JSON.stringify(input)) > LIMITS.bytes || input.truncated !== false) throw new Error('invalid-or-incomplete-trace');
  const trace = new MeetingTrace({ startedAt: input.startedAt });
  for (const frame of input.frames) {
    if (!frame || frame.timestamp !== trace.time(frame.atMs)) throw new Error('invalid-trace');
    if (frame.type === 'snapshot') trace.accept(frame.snapshot, frame.atMs);
    else if (frame.type === 'monitor-state') trace.unavailable(frame.reason, frame.atMs);
    else throw new Error('invalid-trace');
  }
  const result = trace.export();
  if (result.truncated) throw new Error('invalid-or-incomplete-trace');
  // The expected list is compared but never echoed: imported free text cannot
  // leak into the result. Only regenerated allowlisted output is returned.
  const timeline = []; let previous;
  for (const frame of result.frames) {
    const rejected = frame.type === 'snapshot' ? [...new Set(frame.candidates.filter(c => c.disposition === 'rejected')
      .map(c => JSON.stringify({ process: c.process, reason: c.reason })))].sort().map(s => JSON.parse(s)) : [];
    const state = frame.type === 'snapshot' ? { groups: frame.state, rejected, indicators: frame.indicators } : { unavailable: frame.reason };
    const key = JSON.stringify(state);
    if (key !== previous) { timeline.push({ atMs: frame.atMs, timestamp: frame.timestamp, ...state }); previous = key; }
  }
  return { schemaVersion: 1, replayed: true, recordingPossible: false, frames: result.frames.length, timeline,
    matchesRecordedDecisions: JSON.stringify(input.decisions) === JSON.stringify(result.decisions),
    decisions: result.decisions, final: report(trace.engine) };
}
module.exports = { MeetingTrace, replayTrace, LIMITS, PROCESS_NAMES, indicators, candidates };
