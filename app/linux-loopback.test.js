'use strict';

/**
 * Frame alignment for the Linux loopback PCM stream. pw-record's stdout splits
 * on pipe boundaries, not frame ones; the renderer floors away any partial
 * frame it receives, which shifts every later sample by a channel and swaps
 * L/R for the rest of the recording. Pure — no PipeWire, no Electron.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const { createSerialQueue, loopbackArgs } = require('./linux-loopback');
const { createFrameAligner } = require('./linux-loopback-mixer');

const FRAME = 4; // stereo s16 = 2 channels * 2 bytes

test('passes through a chunk that is already frame-aligned', () => {
  const align = createFrameAligner(FRAME);
  const out = align(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
  assert.deepStrictEqual([...out], [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('holds back a partial frame and completes it from the next chunk', () => {
  const align = createFrameAligner(FRAME);
  // one whole frame + half of the next
  const first = align(Buffer.from([1, 2, 3, 4, 5, 6]));
  assert.deepStrictEqual([...first], [1, 2, 3, 4], 'only the whole frame is emitted');
  const second = align(Buffer.from([7, 8, 9, 10]));
  assert.deepStrictEqual([...second], [5, 6, 7, 8], 'remainder is carried, not lost');
});

test('emits nothing until a whole frame is available', () => {
  const align = createFrameAligner(FRAME);
  assert.strictEqual(align(Buffer.from([1])), null);
  assert.strictEqual(align(Buffer.from([2])), null);
  assert.strictEqual(align(Buffer.from([3])), null);
  assert.deepStrictEqual([...align(Buffer.from([4]))], [1, 2, 3, 4]);
});

test('no byte is lost or duplicated across a ragged stream', () => {
  const align = createFrameAligner(FRAME);
  const source = Buffer.from(Array.from({ length: 64 }, (_, i) => i));
  const emitted = [];
  let offset = 0;
  for (const size of [3, 7, 1, 11, 5, 9, 2, 13, 6, 7]) {
    const slice = source.subarray(offset, offset + size);
    if (slice.length === 0) break;
    offset += slice.length;
    const out = align(slice);
    if (out) emitted.push(...out);
  }
  assert.strictEqual(emitted.length % FRAME, 0, 'only whole frames are emitted');
  assert.deepStrictEqual(emitted, [...source.subarray(0, emitted.length)], 'bytes stay in order');
  assert.ok(offset - emitted.length < FRAME, 'at most a partial frame is withheld');
});

test('a zero-length chunk is a no-op, not a spurious emission', () => {
  const align = createFrameAligner(FRAME);
  assert.strictEqual(align(Buffer.alloc(0)), null);
  assert.deepStrictEqual([...align(Buffer.from([1, 2, 3, 4]))], [1, 2, 3, 4]);
});

test('aligners are independent (a restart does not inherit a stale remainder)', () => {
  const first = createFrameAligner(FRAME);
  first(Buffer.from([1, 2, 3])); // leaves 3 bytes pending
  const second = createFrameAligner(FRAME);
  assert.deepStrictEqual(
    [...second(Buffer.from([9, 9, 9, 9]))],
    [9, 9, 9, 9],
    'a fresh capture starts with an empty buffer',
  );
});

// createSerialQueue is the real function main.js serialises loopback start/stop
// on — imported, not re-implemented, so deleting or breaking it fails here.
test('serialises overlapping operations', async () => {
  const run = createSerialQueue();
  const events = [];
  const op = (id) => async () => {
    events.push(`enter:${id}`);
    await new Promise((r) => setTimeout(r, 5)); // the await window the race needs
    events.push(`exit:${id}`);
  };

  await Promise.all([run(op('a')), run(op('b')), run(op('c'))]);

  assert.deepStrictEqual(events, [
    'enter:a', 'exit:a', 'enter:b', 'exit:b', 'enter:c', 'exit:c',
  ]);
});

test('a rejected operation does not stall the queue', async () => {
  const run = createSerialQueue();
  await assert.rejects(run(async () => { throw new Error('start failed'); }), /start failed/);
  // A later start must still run — one failure can't wedge every later recording.
  assert.strictEqual(await run(async () => 'ok'), 'ok');
});

test('queues are independent', async () => {
  const a = createSerialQueue();
  const b = createSerialQueue();
  let released;
  const blocked = a(() => new Promise((r) => { released = r; }));
  // b must not be held up by a's in-flight operation.
  assert.strictEqual(await b(async () => 'b ran'), 'b ran');
  released();
  await blocked;
});

// The real relinking is checked against PipeWire by
// scripts/linux-loopback-switch-check.js; this guards the arguments it rests on.
test('the capture follows the default output instead of pinning one device', () => {
  const args = loopbackArgs({ sampleRate: 48000, channels: 2 });
  assert.ok(!args.some((a) => a.startsWith('--target')), 'a target would pin the capture');
  assert.ok(
    args.includes('--properties={ stream.capture.sink = true, state.restore-props = false, state.restore-target = false, target.object = -1 }'),
    'captures the output, not the mic, and ignores a remembered device',
  );
  assert.ok(args.includes('--media-role=StenoSystemAudio'), 'shares no remembered settings with other recordings');
  assert.ok(args.includes('--rate=48000') && args.includes('--channels=2'));
  assert.strictEqual(args.at(-1), '-', 'PCM goes to stdout');
});

test('a capture of one device does not move to another when that goes away', () => {
  const [properties] = loopbackArgs({ sampleRate: 48000, channels: 2, output: 'my "headset"' });
  assert.match(properties, /target\.object = "my \\"headset\\"", node\.dont-reconnect = true, node\.dont-fallback = true \}$/);
});

// A real capture is checked by the linux-loopback-pipewire job in e2e.yml.
test('pw-record is told to write raw samples when it knows the option', async (t) => {
  const childProcess = require('node:child_process');
  const { EventEmitter } = require('node:events');
  const { startLoopbackCapture } = require('./linux-loopback');
  const dump = JSON.stringify([{
    type: 'PipeWire:Interface:Metadata',
    props: { 'metadata.name': 'default' },
    metadata: [{ key: 'default.audio.sink', value: { name: 'sink' } }],
  }]);
  let help;
  let recordArgs;
  t.mock.method(childProcess, 'spawnSync', (bin, args) => {
    if (bin === 'pw-dump') return { status: 0, stdout: Buffer.from(dump) };
    assert.deepStrictEqual([bin, ...args], ['pw-record', '--help']);
    return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), ...help };
  });
  t.mock.method(childProcess, 'spawn', (bin, args) => {
    if (bin === 'pw-record') recordArgs = args;
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdout = new PassThrough();
    queueMicrotask(() => proc.emit('spawn'));
    return proc;
  });
  const usesRaw = async (output) => {
    help = output;
    await startLoopbackCapture();
    return recordArgs.includes('--raw');
  };
  const newer = Buffer.from('  -a, --raw                             RAW mode\n');
  assert.strictEqual(await usesRaw({ stdout: newer }), true);
  assert.strictEqual(await usesRaw({ stderr: newer }), true);
  assert.strictEqual(await usesRaw({ stdout: Buffer.from('  -h, --help   Show this help\n') }), false);
  // Not knowing must not pass for "no such option": that would record noise.
  await assert.rejects(async () => usesRaw({ error: new Error('ETIMEDOUT'), status: null }), /ETIMEDOUT/);
  await assert.rejects(async () => usesRaw({ status: 1 }), /exit 1/);
});

test('PipeWire helpers run without the backend credentials', async (t) => {
  const childProcess = require('node:child_process');
  const { EventEmitter } = require('node:events');
  const loopback = require('./linux-loopback');
  // Every name withoutBackendCredentials() drops (backend-cli.js).
  const credentials = [
    'STENOAI_OAI_API_KEY',
    'STENOAI_OAI_API_ORIGIN',
    'STENOAI_OAI_API_URL',
    'STENOAI_CLOUD_API_KEY',
    'STENOAI_ADAPTER_TOKEN',
  ];
  const names = [...credentials, 'STENOAI_TEST_KEEP'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of credentials) process.env[name] = 'secret';
  process.env.STENOAI_TEST_KEEP = '1'; // an ordinary name passes through
  t.after(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const envs = [];
  const dump = JSON.stringify([{
    type: 'PipeWire:Interface:Metadata',
    props: { 'metadata.name': 'default' },
    metadata: [{ key: 'default.audio.sink', value: { name: 'sink' } }],
  }]);
  t.mock.method(childProcess, 'spawnSync', (bin, args, opts) => {
    envs.push(opts?.env);
    return { status: 0, stdout: Buffer.from(bin === 'pw-dump' && !args.length ? dump : '') };
  });
  t.mock.method(childProcess, 'spawn', (bin, args, opts) => {
    envs.push(opts?.env);
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdout = new PassThrough();
    queueMicrotask(() => proc.emit('spawn'));
    return proc;
  });
  assert.strictEqual(loopback.isLinuxLoopbackSupported(), true);
  await loopback.startLoopbackCapture();
  // two --version probes, pw-dump, pw-record --help, pw-record, pw-dump --monitor
  assert.strictEqual(envs.length, 6);
  for (const env of envs) {
    assert.ok(env);
    for (const name of credentials) assert.ok(!(name in env), `${name} must not reach a helper`);
    assert.strictEqual(env.STENOAI_TEST_KEEP, '1');
  }
});
