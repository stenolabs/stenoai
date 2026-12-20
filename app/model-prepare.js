'use strict';

function isProgress(value) {
  return Boolean(value) && typeof value === 'object'
    && Number.isInteger(value.percent) && value.percent >= 0 && value.percent <= 100
    && ['listing', 'downloading', 'compiling'].includes(value.phase);
}

/**
 * Runs a backend model-download command (`command`, plus `keyFlag <key>` when
 * a key is given) and relays its `progressPrefix` stdout lines through
 * `onProgress` ({ percent, phase }); `parse` turns the remaining stdout into
 * the final status, and `failed` stands in when it can't. With `unavailable`,
 * non-macOS platforms resolve to it without spawning.
 *
 * Only one download runs at a time: a second call for the same key while one
 * is in flight (e.g. onboarding and Settings) shares its promise, and a call
 * for a different key waits for it to finish. The returned promise never
 * rejects, so callers can fire and forget it.
 */
function createModelPreparer({
  command, keyFlag, progressPrefix, parse, failed, unavailable = null,
  spawn, getBackendPath, getBackendCwd, makeLineReader, onProgress, onLog = () => {}, platform,
}) {
  const inFlight = new Map();
  let queue = null;

  function run(key) {
    if (unavailable && platform !== 'darwin') return Promise.resolve(unavailable);
    return new Promise((resolve) => {
      let proc;
      try {
        const args = key ? [command, keyFlag, key] : [command];
        proc = spawn(getBackendPath(), args, { stdio: 'pipe', cwd: getBackendCwd() });
      } catch (_) {
        resolve(failed);
        return;
      }
      const reader = makeLineReader();
      let stdout = '';
      proc.stdout.on('data', (data) => {
        for (const line of reader.feed(data)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith(progressPrefix)) {
            stdout += `${line}\n`;
            continue;
          }
          let progress;
          try { progress = JSON.parse(trimmed.slice(progressPrefix.length)); } catch (_) { continue; }
          if (isProgress(progress)) onProgress({ percent: progress.percent, phase: progress.phase });
        }
      });
      // The backend's own log lines (the Python wrapper never forwards the
      // sidecar's stderr) go to the local debug console, like setup-parakeet.
      proc.stderr?.on('data', (data) => {
        const text = data.toString().trim();
        if (text) onLog(`STDERR: ${text}`);
      });
      proc.on('close', () => {
        try {
          resolve(parse(stdout));
        } catch (_) {
          resolve(failed);
        }
      });
      proc.on('error', () => resolve(failed));
    });
  }

  return function prepare(key) {
    const id = key || '';
    if (!inFlight.has(id)) {
      // Start right away when idle. run() never rejects, so a queued
      // download can't stall behind a failed one.
      const started = inFlight.size === 0 ? run(key) : queue.then(() => run(key));
      const pending = started.finally(() => inFlight.delete(id));
      inFlight.set(id, pending);
      queue = pending;
    }
    return inFlight.get(id);
  };
}

module.exports = { createModelPreparer };
