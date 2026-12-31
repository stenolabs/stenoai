'use strict';
const { validateSnapshot } = require('./windows-meeting-detect');

// The Windows mic-monitor's process protocol: how it is started, how its
// output is framed and bounded, its heartbeat and how it is stopped. The
// shared supervisor in main.js keeps restarts and backoff; the detector and
// consent stay in WindowsMeetingSession. This is the Windows counterpart of
// the Linux tracker's beginSnapshot: main.js hands it the helper's stdout.

const MAX_MESSAGE = 128 * 1024;
const HEARTBEAT_MS = 15000;
const WATCHDOG_MS = 5000;
const STOP_GRACE_MS = 3000;

function spawnOptions(parent) {
  return { args: ['--parent', String(parent)], options: { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true } };
}

// current: whether this helper is still the one main.js listens to.
// abandon: let a helper go that could not be killed (main.js restarts).
// onLine: a complete, trimmed, non-empty line. onOutage: the helper stopped
// speaking for the audio state (detector.suspend).
function attach(proc, { current, abandon, onLine, onOutage, log, now, timers }) {
  let lastLine = now();
  let protocolFailed = false;
  let buf = '';
  proc.stdin.on('error', () => {});
  // kill() returns false (or throws) when the signal could not be sent. The
  // process may then live on without ever closing, so it is let go.
  const kill = () => {
    let sent = false;
    try { sent = proc.kill(); } catch (_) { /* treated as not sent */ }
    if (!sent && proc.exitCode === null) {
      log('[auto-detect] Windows audio monitor could not be stopped; starting a new one');
      abandon();
    }
  };
  const overflow = length => {
    if (protocolFailed) return true;
    if (length <= MAX_MESSAGE) return false;
    protocolFailed = true;
    onOutage();
    kill();
    return true;
  };
  const heartbeat = line => {
    try { if (validateSnapshot(JSON.parse(line))) lastLine = now(); } catch (_) { /* malformed protocol is not a heartbeat */ }
  };
  // A helper that was stopped or replaced may never close (kill() failed), so
  // the watchdog ends itself once main.js no longer listens to it.
  const timer = timers.setInterval(() => {
    if (!current()) {
      timers.clearInterval(timer);
      return;
    }
    if (now() - lastLine > HEARTBEAT_MS) {
      onOutage();
      kill();
    }
  }, WATCHDOG_MS);
  timer.unref?.();
  return {
    data(chunk) {
      if (!current() || protocolFailed) return;
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        // The limit is per message, measured before trimming: a backlog of
        // valid snapshots that arrives in one chunk is not an overflow.
        if (overflow(nl)) { buf = ''; return; }
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line && current()) {
          heartbeat(line);
          onLine(line);
        }
      }
      if (overflow(buf.length)) buf = '';
    },
    // A last line without its newline, e.g. one written just before exiting.
    end() {
      const line = buf.trim();
      buf = '';
      if (line && current()) onLine(line);
    },
    close() {
      timers.clearInterval(timer);
      if (current()) onOutage();
    },
  };
}

// Asks the helper to stop; kills it if it is still running after a grace.
function stop(proc, timers) {
  try { proc.stdin.end('stop\n'); } catch (_) { /* fallback below */ }
  const timer = timers.setTimeout(() => {
    if (proc.exitCode === null) { try { proc.kill(); } catch (_) { /* already gone */ } }
  }, STOP_GRACE_MS);
  timer.unref();
}

module.exports = { attach, spawnOptions, stop, MAX_MESSAGE };
