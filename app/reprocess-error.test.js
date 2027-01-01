'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const { makeLineReader } = require('./backend-stream');
const { classifyReprocessError } = require('./reprocess-error');
const { createStorageGate } = require('./storage-gate');

const cases = [
  ['Connection error.', 'generation_connection_failed'],
  ['[Errno 65] No route to host', 'generation_connection_failed'],
  ['Failed to connect to Ollama', 'generation_connection_failed'],
  ['ConnectError: Connection refused', 'generation_connection_failed'],
  ['model "synthetic-model" not found, try pulling it first (status code: 404)', 'generation_model_unavailable'],
  ['Failed to ensure model synthetic is available', 'generation_model_unavailable'],
  ['API rejected the request (401)', 'generation_auth_failed'],
  ['ReadTimeout: timed out', 'generation_timeout'],
  // Windows, in German as the system words it: only the number is stable.
  ['[WinError 10061] Es konnte keine Verbindung hergestellt werden, da der Zielcomputer die Verbindung verweigerte', 'generation_connection_failed'],
  ['ConnectError: [WinError 10061] No connection could be made because the target machine actively refused it', 'generation_connection_failed'],
  ['[WinError 10065] Ein Socketvorgang bezog sich auf einen nicht verfügbaren Host', 'generation_connection_failed'],
  ['[WinError 10051] Ein Socketvorgang bezog sich auf ein nicht verfügbares Netzwerk', 'generation_connection_failed'],
  ['[Errno 11001] getaddrinfo failed', 'generation_connection_failed'],
  ['[WinError 10060] Ein Verbindungsversuch ist fehlgeschlagen, da die Gegenstelle nach einer bestimmten Zeitspanne nicht richtig reagiert hat', 'generation_connection_failed'],
  ['ConnectError: [WinError 10060] A connection attempt failed because the connected party did not properly respond after a period of time', 'generation_connection_failed'],
  ['ConnectError: [Errno 110] Connection timed out', 'generation_connection_failed'],
  ['ConnectError: [Errno 60] Operation timed out', 'generation_connection_failed'],
  ['Failed to connect to Ollama: [WinError 10060] Ein Verbindungsversuch ist fehlgeschlagen', 'generation_connection_failed'],
  ['ConnectTimeout: timed out', 'generation_connection_failed'],
  // A response that took too long still is a timeout.
  ['ReadTimeout: The read operation timed out', 'generation_timeout'],
  ['The handshake operation timed out', 'generation_timeout'],
  ['ReadTimeout: [Errno 110] Connection timed out', 'generation_timeout'],
  ["HTTPConnectionPool(host='192.0.2.10', port=11434): Max retries exceeded (Caused by ConnectTimeoutError(<conn>, 'Connection to 192.0.2.10 timed out. (connect timeout=10)'))", 'generation_connection_failed'],
  // A refused connection still is one, whatever else the text says.
  ['ConnectError: [Errno 111] Connection refused (after the read timed out)', 'generation_connection_failed'],
  ['[Errno 101] Network is unreachable', 'generation_connection_failed'],
  ['[Errno 111] Connection refused', 'generation_connection_failed'],
  ['[Errno -3] Temporary failure in name resolution', 'generation_connection_failed'],
  ['[Errno -5] No address associated with hostname', 'generation_connection_failed'],
  ['[Errno 7] No address associated with nodename', 'generation_connection_failed'],
  ['[Errno 64] Host is down', 'generation_connection_failed'],
  ['[Errno 100] Network is down', 'generation_connection_failed'],
  ['[WinError 10064] Ein Socketvorgang ist fehlgeschlagen, da der Zielhost nicht aktiv war', 'generation_connection_failed'],
  ['[Errno 11002] getaddrinfo failed', 'generation_connection_failed'],
  ['[WinError 11002] Der angeforderte Name ist gültig, aber es wurden keine Daten gefunden', 'generation_connection_failed'],
  ['All connection attempts failed', 'generation_connection_failed'],
  ['Model not found. The host is downloading the weights.', 'generation_model_unavailable'],
  // A number that merely contains one of these is no Windows error.
  ['model requires 10061 tokens', 'generation_failed'],
  ['model requires more system memory than is available', 'generation_out_of_memory'],
  ['model requires 6.9 GiB but only 4.8 GiB are available (after 512.0 MiB overhead)', 'generation_out_of_memory'],
  ['Ollama streaming failed: model requires 6.9 GiB but only 4.8 GiB are available (after 512.0 MiB overhead) (status code: 500)', 'generation_out_of_memory'],
  ['only 4.8 GiB are available', 'generation_failed'],
  ['model requires 6.9 GiB but only 401.5 MiB are available (after 403.0 MiB overhead)', 'generation_out_of_memory'],
  ['model requires more system memory (10.5 GiB) than is available (401.0 MiB)', 'generation_out_of_memory'],
  ['model requires 6.9 GiB but only 0 B are available (after 512.0 MiB overhead)', 'generation_out_of_memory'],
  ['model requires 4 GPUs but only 2 are available', 'generation_failed'],
  ['model requires 70B parameters but only 7B are available', 'generation_failed'],
  ['model requires 6.9 GiB of disk space but only 4.8 GiB are available', 'generation_failed'],
  ['model requires 4.7 GiB, but only 2.1 GiB transferred; no fallback available', 'generation_failed'],
  ['Failed to ensure model enomem:latest is available', 'generation_model_unavailable'],
  ['CUDA error: out of memory', 'generation_out_of_memory'],
  ['The model reached its output length limit before the text was finished', 'generation_truncated'],
  ['Remote Ollama URL is not configured.', 'generation_not_configured'],
  // A re-transcription whose speech recognition failed: no advice about the
  // AI service, whatever network error the speech model's download met.
  ['Transcription failed: [Errno -3] Temporary failure in name resolution', 'generation_failed'],
  ['Transcription failed: [WinError 10061] Es konnte keine Verbindung hergestellt werden', 'generation_failed'],
  ['Transcription failed: Connection refused', 'generation_failed'],
  ['Transcription failed: model requires 6.9 GiB but only 4.8 GiB are available', 'generation_failed'],
  ['RETRANSCRIBE_NO_AUDIO', 'retranscribe_no_audio'],
  ['RETRANSCRIBE_WORSE', 'retranscribe_worse'],
  ['RETRANSCRIBE_UNLINKED_SEGMENTS', 'retranscribe_unlinked_segments'],
  ['Failed: RETRANSCRIBE_NO_AUDIO in a longer diagnostic', 'generation_failed'],
  ['unrecognized failure with synthetic private content', 'generation_failed'],
];
for (const [input, code] of cases) {
  test(`classifies ${code}: ${input}`, () => assert.equal(classifyReprocessError(input), code));
}

// Exercise the actual registration, including protocol parsing and all emitted
// payloads. Parsing statement boundaries avoids coupling to brace indentation.
const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const registration = file.statements.find(statement => {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression;
  return ts.isPropertyAccessExpression(call.expression)
    && call.expression.expression.getText(file) === 'ipcMain'
    && call.expression.name.text === 'handle'
    && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === 'reprocess-meeting';
});
assert.ok(registration, 'reprocess IPC registration must exist');
const watchdogDeclaration = file.statements.find(statement =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === 'makeInactivityWatchdog');
assert.ok(watchdogDeclaration, 'real inactivity watchdog must exist');
const beginNoteJob = file.statements.find(statement =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === 'beginNoteJob');

async function start(validationError, running = [], retranscribe = false) {
  let handler;
  const events = [];
  const jobs = new Set(running);
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  let syncs = 0;
  let nextTimer = 0;
  const timers = new Map();
  proc.kill = () => { proc.emit('close', null, 'SIGTERM'); return true; };
  vm.runInNewContext(watchdogDeclaration.getText(file) + '\n' + beginNoteJob.getText(file) + '\n' + registration.getText(file), {
    ipcMain: { handle: (_channel, fn) => { handler = fn; } },
    classifyReprocessError, makeLineReader, Buffer,
    storageGate: createStorageGate(),
    validateMeetingFilePath: async () => validationError ? { error: validationError } : { realPath: '/synthetic/meeting.md' },
    activeReprocessJobs: jobs, getAiEnv: () => ({}),
    getBackendEnv: () => ({}), getTranscriptionEnv: async () => ({}),
    spawn: () => proc, getBackendPath: () => '/synthetic/backend', getBackendCwd: () => '/synthetic',
    backendJobs: { track: (child) => child },
    TRANSCRIBE_INACTIVITY_MS: 1000,
    activeInactivityWatchdogs: new Set(), systemSuspendedForWatchdogs: false,
    setTimeout: callback => { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
    sendDebugLog() {}, forwardDiagnosticStdout() {}, console: { log() {}, error() {} },
    mainWindow: { isDestroyed: () => false, webContents: { send: (name, data) => events.push({ name, ...data }) } },
    obsidianSync: { syncNoteBySummaryPath: () => { syncs++; } },
    runPythonScript: async () => '[]',
  });
  const promise = handler({}, '/synthetic/meeting.md', false, 'Synthetic meeting', retranscribe);
  // validateMeetingFilePath is async; let it register the process listeners.
  await new Promise(resolve => setImmediate(resolve));
  return { proc, events, jobs, promise, syncs: () => syncs, expireWatchdog: () => {
    assert.equal(timers.size, 1);
    const callback = timers.values().next().value;
    timers.clear();
    callback();
  } };
}

test('split stream failure survives generic exit and no raw diagnostics reach the renderer', async () => {
  const { proc, events, jobs, promise, syncs } = await start();
  proc.stdout.emit('data', Buffer.from('STREAM_ER'));
  proc.stdout.emit('data', Buffer.from('ROR:[Errno 65] No route to host https://synthetic.invalid/private\r\n'));
  proc.stderr.emit('data', Buffer.from('synthetic private diagnostic tail'));
  proc.emit('close', 1);
  const result = await promise;
  assert.equal(result.success, false);
  assert.equal(result.error_code, 'generation_connection_failed');
  assert.deepEqual(events.map(e => [e.name, e.error_code]), [
    ['summary-complete', 'generation_connection_failed'],
    ['processing-complete', 'generation_connection_failed'],
  ]);
  assert.doesNotMatch(JSON.stringify({ result, events }), /private|synthetic\.invalid/);
  assert.equal(jobs.size, 0);
  assert.equal(syncs(), 0);
});

for (const channel of ['stdout', 'stderr']) {
  test(`failure before streaming is classified from ${channel}`, async () => {
    const { proc, promise, events } = await start();
    proc[channel].emit('data', Buffer.from('ERROR: Failed to reprocess summary: model "synthetic" not found\n'));
    proc.emit('close', 1);
    assert.equal((await promise).error_code, 'generation_model_unavailable');
    assert.equal(events[0].error_code, 'generation_model_unavailable');
  });
}

test('a failed re-transcription keeps the general text, whatever its log says', async () => {
  const { proc, promise, events } = await start(undefined, [], true);
  proc.stdout.emit('data', Buffer.from('STREAM_ERROR:Transcription failed: [Errno -3] Temporary failure in name resolution\n'));
  // The backend logs the same error on stderr, without the prefix.
  proc.stderr.emit('data', Buffer.from('ERROR - Transcription failed: [Errno -3] Temporary failure in name resolution\n[Errno -3] Temporary failure in name resolution\n'));
  proc.emit('close', 1);
  assert.equal((await promise).error_code, 'generation_failed');
  assert.ok(events.every(e => e.error_code === 'generation_failed'));
});

test('a re-transcription that dies while recognising speech is not the AI service', async () => {
  const { proc, promise, events } = await start(undefined, [], true);
  proc.stdout.emit('data', Buffer.from('Re-transcribing recording: synthetic.wav\nHEARTBEAT:transcribe:start\n'));
  proc.stderr.emit('data', Buffer.from('httpx.ConnectError: [Errno 111] Connection refused\n'));
  proc.emit('close', null, 'SIGKILL');
  assert.equal((await promise).error_code, 'generation_failed');
  assert.ok(events.every(e => e.error_code === 'generation_failed'));
});

test('a re-transcription that hangs while recognising speech is no AI timeout', async () => {
  const { proc, promise, expireWatchdog } = await start(undefined, [], true);
  proc.stdout.emit('data', Buffer.from('HEARTBEAT:transcribe:start\n'));
  expireWatchdog();
  assert.equal((await promise).error_code, 'generation_failed');
});

test('what recognition logged does not name a later failure of the notes', async () => {
  const { proc, promise, events } = await start(undefined, [], true);
  // Parakeet could not be fetched and Whisper took over.
  proc.stderr.emit('data', Buffer.from('httpx.ConnectError: [Errno 111] Connection refused\n'));
  // The pipes are read in no fixed order: stdout's marker first here.
  proc.stdout.emit('data', Buffer.from('TRANSCRIPTION_COMPLETE:42\nGenerating summary...\n'));
  proc.stderr.emit('data', Buffer.from('WARNING - retrying the download\nSTENOAI_RECOGNITION_DONE\nERROR - Model returned an empty summary\n'));
  proc.emit('close', 1);
  assert.equal((await promise).error_code, 'generation_failed');
  assert.ok(events.every(e => e.error_code === 'generation_failed'));
});

test('a failure of the notes logged before stdout says so keeps its cause', async () => {
  const { proc, promise } = await start(undefined, [], true);
  proc.stderr.emit('data', Buffer.from('STENOAI_RECOGNITION_DONE\n'));
  proc.stderr.emit('data', Buffer.from('httpx.ConnectError: [Errno 111] Connection refused\n'));
  proc.stdout.emit('data', Buffer.from('TRANSCRIPTION_COMPLETE:42\n'));
  proc.emit('close', 1);
  assert.equal((await promise).error_code, 'generation_connection_failed');
});

test('a marker split between two chunks still ends what recognition logged', async () => {
  const text = 'httpx.ConnectError: [Errno 111] Connection refused\nSTENOAI_RECOGNITION_DONE\nERROR - Model returned an empty summary\n';
  const start_ = text.indexOf('STENOAI_RECOGNITION_DONE');
  for (let cut = start_; cut <= start_ + 'STENOAI_RECOGNITION_DONE'.length; cut++) {
    const { proc, promise } = await start(undefined, [], true);
    proc.stdout.emit('data', Buffer.from('TRANSCRIPTION_COMPLETE:42\n'));
    proc.stderr.emit('data', Buffer.from(text.slice(0, cut)));
    proc.stderr.emit('data', Buffer.from(text.slice(cut)));
    proc.emit('close', 1);
    assert.equal((await promise).error_code, 'generation_failed', `cut at ${cut}`);
  }
});

test('a re-transcription whose summary hangs is still an AI timeout', async () => {
  const { proc, promise, expireWatchdog } = await start(undefined, [], true);
  proc.stdout.emit('data', Buffer.from('TRANSCRIPTION_COMPLETE:42\nGenerating summary...\n'));
  expireWatchdog();
  assert.equal((await promise).error_code, 'generation_timeout');
});

test('plain reprocess keeps what was logged around the marker text', async () => {
  const { proc, promise } = await start();
  proc.stderr.emit('data', Buffer.from('httpx.ConnectError: [Errno 111] Connection refused\nSTENOAI_RECOGNITION_DONE\n'));
  proc.emit('close', 1);
  assert.equal((await promise).error_code, 'generation_connection_failed');
});

test('a re-transcription refusal is still named', async () => {
  const { proc, promise } = await start(undefined, [], true);
  proc.stdout.emit('data', Buffer.from('STREAM_ERROR:RETRANSCRIBE_WORSE\n'));
  proc.emit('close', 1);
  assert.equal((await promise).error_code, 'retranscribe_worse');
});

test('after speech recognition a re-transcription names the AI service again', async () => {
  const { proc, promise } = await start(undefined, [], true);
  proc.stdout.emit('data', Buffer.from('TRANSCRIPTION_COMPLETE:42\nGenerating summary...\nSTREAM_ERROR:Connection refused\n'));
  proc.emit('close', 1);
  assert.equal((await promise).error_code, 'generation_connection_failed');
});

test('OpenAI and Anthropic connection diagnostics survive the stream protocol', async () => {
  const { proc, promise, events } = await start();
  proc.stdout.emit('data', Buffer.from('STREAM_ERROR:Connection error.\n'));
  proc.emit('close', 1);
  assert.equal((await promise).error_code, 'generation_connection_failed');
  assert.ok(events.every(e => e.error_code === 'generation_connection_failed'));
});

test('spawn failure returns safe generic error and removes the active job', async () => {
  const { proc, promise, jobs } = await start();
  proc.emit('error', new Error('spawn /synthetic/private/backend ENOENT'));
  const result = await promise;
  assert.equal(result.success, false);
  assert.equal(result.error_code, 'generation_failed');
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(jobs.size, 0);
});

test('path validation failure does not expose local paths', async () => {
  const { promise } = await start('File not found: /synthetic/private/meeting.md');
  const result = await promise;
  assert.equal(result.success, false);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('STREAM_ERROR is a failure even when the process exits zero', async () => {
  const { proc, promise, events, syncs } = await start();
  proc.stdout.emit('data', Buffer.from('STREAM_ERROR:unknown synthetic failure\n'));
  proc.emit('close', 0);
  assert.equal((await promise).success, false);
  assert.ok(events.every(e => !e.success));
  assert.equal(syncs(), 0);
});

test('successful generation still completes and syncs the saved note', async () => {
  const { proc, promise, events, jobs, syncs } = await start();
  proc.stdout.emit('data', Buffer.from('STREAM_COMPLETE\n'));
  proc.emit('close', 0);
  assert.equal((await promise).success, true);
  assert.ok(events.every(e => e.success));
  assert.equal(events[1].notesGenerated, true);
  assert.equal(jobs.size, 0);
  assert.equal(syncs(), 1);
});

for (const partial of [false, true]) {
  test(`real watchdog reports timeout after ${partial ? 'partial stream' : 'silent startup'}`, async () => {
    const { proc, events, jobs, promise, syncs, expireWatchdog } = await start();
    if (partial) proc.stdout.emit('data', Buffer.from('CHUNK:cGFydGlhbA==\n'));
    expireWatchdog();
    const result = await promise;
    assert.equal(result.success, false);
    assert.equal(result.error_code, 'generation_timeout');
    const completion = events.find(e => e.name === 'processing-complete');
    assert.equal(completion.success, false);
    assert.equal(completion.error_code, 'generation_timeout');
    assert.equal(jobs.size, 0);
    assert.equal(syncs(), 0);
  });
}

test('watchdog termination preserves a specific preceding stream failure', async () => {
  const { proc, promise, expireWatchdog } = await start();
  proc.stdout.emit('data', Buffer.from('STREAM_ERROR:model "synthetic" not found\n'));
  expireWatchdog();
  assert.equal((await promise).error_code, 'generation_model_unavailable');
});

test('the first of two jobs to end leaves the other registered', async () => {
  const first = await start();
  const other = { summaryFile: '/synthetic/meeting.md', sessionName: null };
  first.jobs.add(other);
  assert.equal(first.jobs.size, 2);
  first.proc.emit('close', 0);
  await first.promise;
  assert.deepEqual([...first.jobs], [other]);
});

test('a refused job ends no other job', async () => {
  const other = { summaryFile: '/synthetic/meeting.md', sessionName: null };
  const refused = await start('outside the notes folder', [other]);
  assert.equal((await refused.promise).success, false);
  assert.deepEqual([...refused.jobs], [other]);
});
