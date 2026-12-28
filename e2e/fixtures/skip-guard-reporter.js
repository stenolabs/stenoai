// CI-only Playwright reporter for the @pipeline lanes: fail a run in which
// every selected test skipped.
//
// The model-bearing specs skip loudly when their model is missing, which is
// right on a dev machine. In a pipeline lane a run where everything skipped
// has tested nothing, yet Playwright exits 0 and the check reads green. The
// t2-pipeline-macos lane did exactly that for months (its whisper model name
// had drifted), so the required "T2 pipeline" check proved nothing on macOS.
//
// It acts only when the lane sets STENOAI_E2E_FAIL_ON_ALL_SKIPPED=1, which
// the three t2-pipeline-* jobs in .github/workflows/e2e.yml do. Other lanes
// can legitimately skip everything in one run (a Windows shard of
// platform-gated specs, org-lock on a headless DPAPI runner), so they are
// left alone.
//
// Only a run where every test skipped fails. A lane that runs some tests and
// skips the rest on purpose (live-transcript-speaker is Parakeet-only, the
// diarization spec is macOS-only) still passes. A run that executed nothing
// at all (`--list`, or a --grep that matched no test) is left alone: the
// "Guard — @pipeline test is selected" steps cover an empty selection.
//
// Wired in e2e/playwright.config.ts only when process.env.CI is set, so a
// local run keeps its loud skip. Plain CommonJS so app/*.test.js can require
// it under `node --test` without a TypeScript loader.

'use strict';

/**
 * Decide whether a finished run skipped everything it ran. A test counts by
 * its last attempt: a runtime test.skip() on the retry sets the test's
 * expectedStatus to 'skipped', so Playwright 1.59 calls "failed, then skipped"
 * flaky and passes the run, although no attempt tested anything.
 * @param {Array<{ results: Array<{ status: string }> }>} tests
 * @returns {{ allSkipped: boolean, ran: number, skipped: number }}
 */
function summarizeSkips(tests) {
  const ran = tests.filter((t) => t.results.length > 0);
  const skipped = ran.filter((t) => t.results[t.results.length - 1].status === 'skipped');
  return {
    allSkipped: ran.length > 0 && skipped.length === ran.length,
    ran: ran.length,
    skipped: skipped.length,
  };
}

const ENV_FLAG = 'STENOAI_E2E_FAIL_ON_ALL_SKIPPED';

class SkipGuardReporter {
  /** @param {{ env?: Record<string, string | undefined> }} [options] tests pass `env`. */
  constructor(options = {}) {
    this.env = options.env ?? process.env;
  }

  onBegin(_config, suite) {
    this.suite = suite;
  }

  onEnd(result) {
    if (this.env[ENV_FLAG] !== '1') return undefined;
    if (result.status !== 'passed' || !this.suite) return undefined;
    const { allSkipped, skipped } = summarizeSkips(this.suite.allTests());
    if (!allSkipped) return undefined;
    process.stderr.write(
      `[e2e:skip-guard] all ${skipped} selected test(s) skipped; failing the CI run ` +
        'because a lane that skipped everything has tested nothing. See the SKIPPED lines above.\n',
    );
    return { status: 'failed' };
  }

  printsToStdio() {
    return false;
  }
}

module.exports = SkipGuardReporter;
module.exports.summarizeSkips = summarizeSkips;
