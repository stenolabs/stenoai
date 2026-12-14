'use strict';
// Actual elapsed-time Windows observer soak. No audio buffers are read; the
// synthetic exerciser writes silence. Never masquerades as a conferencing app.
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { captureTrace, helperPath, writeNew } = require('../dev/windows-meeting/windows-meeting-diagnostics');
const { replayTrace } = require('../dev/windows-meeting/windows-meeting-trace');

async function run({ seconds = 1200, output, helper = helperPath() }) {
  if (!output || !Number.isInteger(seconds) || seconds < 60 || seconds > 7200) throw new Error('invalid-soak-options');
  const started = performance.now(), stats = [], phases = [], children = new Set();
  let observer, generation = 0;
  const step = Math.floor(seconds / 5);
  function exercise(mode) {
    const child = spawn(helper, ['--simulate-audio', '--mode', mode, '--seconds', String(Math.max(1, step - 2))], { windowsHide: true });
    children.add(child); child.once('close', code => { children.delete(child); phases.push({ mode, exitCode: code }); });
    child.once('error', () => { phases.push({ mode, exitCode: -1 }); });
  }
  const timers = [setTimeout(() => exercise('render'), step * 1000), setTimeout(() => exercise('capture'), step * 2000),
    setTimeout(() => exercise('duplex'), step * 3000), setTimeout(() => { generation++; observer.crash(); }, step * 4000)];
  let result;
  try {
    result = await captureTrace({ seconds, helper,
      onObserver: value => { observer = value; },
      onSnapshot: snapshot => {
        if (snapshot.statistics) stats.push({ atMs: Math.floor(performance.now() - started), generation, ...snapshot.statistics });
      } });
  } finally { timers.forEach(clearTimeout); for (const child of children) child.kill(); }
  const replay = replayTrace(result.trace);
  const generations = [...new Set(stats.map(s => s.generation))].map(id => {
    const rows = stats.filter(s => s.generation === id), warm = rows.filter(s => s.atMs >= rows[0].atMs + 30000);
    const samples = warm.length ? warm : rows;
    const first = samples[0], last = samples.at(-1);
    const elapsed = last.atMs - first.atMs;
    return { generation: id, samples: samples.length, spanMs: elapsed,
      privateGrowthBytes: last.privateBytes - first.privateBytes, handleGrowth: last.handles - first.handles,
      maxPrivateBytes: Math.max(...samples.map(s => s.privateBytes)),
      cpuPercentOneCore: elapsed > 0 ? (last.cpuMs - first.cpuMs) / elapsed * 100 : null };
  });
  const passed = !result.trace.truncated && stats.length >= Math.floor(seconds / 4)
    && phases.length === 3 && phases.every(p => p.exitCode === 0) && result.monitor.restarts === 1
    && result.monitor.invalidMessages === 0 && replay.matchesRecordedDecisions
    && generations.every(g => g.privateGrowthBytes < 8 * 1024 * 1024 && g.handleGrowth <= 16);
  const summary = { schemaVersion: 1, realElapsedSeconds: (performance.now() - started) / 1000,
    samples: stats.length, passed, phases, monitor: result.monitor, generations,
    replayMatches: replay.matchesRecordedDecisions, meetingDecisions: replay.decisions.length,
    note: 'A bounded soak can detect growth; it cannot prove absence of all leaks.' };
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  writeNew(output, summary); writeNew(output + '.trace.json', result.trace);
  return summary;
}
if (require.main === module) {
  const args = process.argv.slice(2), seconds = Number(args[0] || 1200), output = args[1];
  run({ seconds, output }).then(summary => { process.stdout.write(JSON.stringify(summary, null, 2) + '\n'); process.exitCode = summary.passed ? 0 : 1; })
    .catch(() => { process.stderr.write('Windows soak failed; inspect the environment and rerun with a new output path.\n'); process.exitCode = 1; });
}
module.exports = { run };
