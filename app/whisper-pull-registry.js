'use strict';

// In-flight Whisper model downloads, keyed by model name, kept by the main
// process so they outlive the renderer page that started them.
//
// - A second pull of the same model joins the running one instead of spawning
//   another multi-GB download.
// - join() only ever waits: a renderer that remounted mid-download (left
//   Settings and came back) rejoins without any chance of starting a new
//   download when the old one ended in between.
// - "Download and use this model" is one operation here: the selection runs
//   after a successful download, inside the promise every caller waits on, so
//   it happens even when the page that asked for it is gone, and a rejoined
//   page stays busy until the model is selected rather than only downloaded.
//   It is skipped when the transcription engine changed since the request, so
//   a later choice of another engine is never switched back to Whisper.
//
// Electron-free so it can be unit tested; main.js wires in the CLI calls.

/**
 * @param {object} deps
 * @param {(model: string, onProgress: (text: string) => void) => Promise<{success: boolean, error?: string}>} deps.runPull
 * @param {() => Promise<string | null>} deps.readEngine  current transcription engine, null if unreadable
 * @param {(model: string) => Promise<void>} deps.selectModel  throws on failure
 * @param {() => Promise<void>} deps.useWhisperEngine  throws on failure
 */
function createWhisperPullRegistry({
  runPull,
  readEngine,
  selectModel,
  useWhisperEngine,
  now = () => Date.now(),
  recentResultMs = 60_000,
}) {
  const active = new Map();
  // How the last download of each model ended, for a page that looked it up
  // as running and joins just after it finished (a failure must not read as
  // "nothing to wait for").
  const recent = new Map();

  async function applySelection(model, request) {
    const before = await readEngine();
    // Unreadable, or no baseline to compare with: never switch blindly.
    if (before === null || (before !== 'whisper' && request.expectEngine === null)) {
      return { selected: false, skipped: 'engine-unknown' };
    }
    if (before !== 'whisper' && before !== request.expectEngine) {
      return { selected: false, skipped: 'engine-changed' };
    }
    await selectModel(model);
    if (before === 'whisper') return { selected: true };
    // Read again right before switching: the engine may have been changed
    // while the model was being saved.
    if ((await readEngine()) !== before) return { selected: false, skipped: 'engine-changed' };
    await useWhisperEngine();
    return { selected: true };
  }

  async function runSafely(model, entry) {
    try {
      return await runPull(model, (text) => { entry.progress = text; });
    } catch (e) {
      return { success: false, error: e && e.message ? e.message : String(e) };
    }
  }

  function pull(model, options = {}) {
    const select = options && options.select === true;
    const request = select
      ? { expectEngine: typeof options.expectEngine === 'string' ? options.expectEngine : null }
      : null;
    const running = active.get(model);
    if (running) {
      // The first caller that asked for a selection decides what the engine
      // was "before"; a later one joining does not move that baseline.
      if (request && !running.select) running.select = request;
      return running.promise;
    }
    const entry = { progress: '', select: request, promise: null };
    entry.promise = (async () => {
      const result = await runSafely(model, entry);
      if (!result || result.success !== true || !entry.select) return result;
      try {
        return { ...result, ...(await applySelection(model, entry.select)) };
      } catch (e) {
        return {
          success: false,
          downloaded: true,
          error: `Downloaded, but could not switch to this model: ${e && e.message ? e.message : e}`,
        };
      }
    })().then((result) => {
      active.delete(model);
      recent.set(model, { result, at: now() });
      return result;
    });
    active.set(model, entry);
    return entry.promise;
  }

  function join(model) {
    const running = active.get(model);
    if (running) return running.promise;
    const last = recent.get(model);
    if (last && now() - last.at <= recentResultMs) return Promise.resolve(last.result);
    return Promise.resolve({ success: false, error_code: 'not-running', error: 'No download is running for this model' });
  }

  function snapshot() {
    const result = {};
    for (const [model, { progress }] of active) result[model] = progress;
    return result;
  }

  return { pull, join, snapshot };
}

module.exports = { createWhisperPullRegistry };
