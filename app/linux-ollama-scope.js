'use strict';

// Linux: when memory runs out, lose the AI model rather than the whole app.
//
// The desktop starts Steno in a systemd unit, and everything Steno spawns
// lands in it. If the kernel kills one process of a unit for lack of memory,
// systemd stops all the others with it (OOMPolicy=stop, the default), so a
// model that did not fit ended a running recording. Ollama therefore gets a
// unit of its own, and its processes are marked as the first to go.
//
// Best effort: without systemd or a session bus Ollama stays where it is.
// src/ollama_manager.py does the same for the servers the backend starts.

const { withoutBackendCredentials } = require('./backend-cli');

const OOM_SCORE_ADJ = '500';

function scopeArguments(pid) {
  return [
    '--user', '--quiet', 'call',
    'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager',
    'StartTransientUnit', 'ssa(sv)a(sa(sv))',
    `steno-ollama-${pid}.scope`, 'fail', '2', 'PIDs', 'au', '1', String(pid),
    // Otherwise a scope that ran out of memory stays listed as failed.
    'CollectMode', 's', 'inactive-or-failed', '0',
  ];
}

// Call right after the spawn: model processes started later inherit both.
function protectFromOllamaMemory(pid, { platform, fs, execFile, log = () => {} }) {
  if (platform !== 'linux' || !pid) return;
  try {
    fs.writeFileSync(`/proc/${pid}/oom_score_adj`, OOM_SCORE_ADJ);
  } catch (e) {
    log(`Could not mark Ollama for the OOM killer: ${e.message}`);
  }
  execFile('busctl', scopeArguments(pid), { env: withoutBackendCredentials(process.env), timeout: 2000 }, (error) => {
    if (error) log(`Could not give Ollama its own systemd scope: ${error.message}`);
  });
}

module.exports = { protectFromOllamaMemory, scopeArguments };
