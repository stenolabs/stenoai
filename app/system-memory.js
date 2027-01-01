'use strict';

/**
 * This computer's memory in GiB, for the low-memory Mac notices in setup and
 * Settings > AI. Under e2e (STENOAI_E2E=1), STENOAI_E2E_TOTAL_MEMORY_GB stands
 * in for it; the backend reads the same variable (src/config.py
 * total_memory_gib), so both sides agree in a test.
 */

const os = require('os');

function totalMemoryGb(env = process.env, totalmem = os.totalmem) {
  if (env.STENOAI_E2E === '1' && env.STENOAI_E2E_TOTAL_MEMORY_GB) {
    const value = Number(env.STENOAI_E2E_TOTAL_MEMORY_GB);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  return totalmem() / 1024 ** 3;
}

// The notices are about Apple Silicon Macs only, as on the backend
// (src/config.py is_low_memory_mac): an Intel Mac keeps its setup.
function isAppleSilicon(platform = process.platform, arch = process.arch) {
  return platform === 'darwin' && arch === 'arm64';
}

module.exports = { totalMemoryGb, isAppleSilicon };
