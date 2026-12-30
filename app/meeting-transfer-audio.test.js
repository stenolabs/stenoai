'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { findAudioSource, runAudioConverter } = require('./meeting-transfer-audio');

test('audio discovery rejects symlinked recordings even with a matching outside filename', async t => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'steno-audio-path-'));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const root = await fs.realpath(scratch);
  const base = path.join(root, 'library');
  const outside = path.join(root, 'outside');
  await fs.mkdir(path.join(base, 'output'), { recursive: true });
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'meeting.wav'), 'synthetic');
  const summary = path.join(base, 'output', 'meeting_summary.json');
  await fs.symlink(outside, path.join(base, 'recordings'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(findAudioSource(summary, [base], ['wav']), { code: 'unsafe_storage' });
  await fs.unlink(path.join(base, 'recordings'));
  await fs.mkdir(path.join(base, 'recordings'));
  const wav = path.join(base, 'recordings', 'meeting.wav');
  await fs.writeFile(wav, 'synthetic');
  assert.equal((await findAudioSource(summary, [base], ['wav'])).sourcePath, wav);
});

test('converter timeout escalates and waits for close before allowing cleanup', async () => {
  const child = new EventEmitter();
  const signals = [];
  let notifyKill;
  const killed = new Promise(resolve => { notifyKill = resolve; });
  child.kill = signal => { signals.push(signal); if (signal === 'SIGKILL') notifyKill(); };
  let settled = false;
  const conversion = runAudioConverter('synthetic', [], { spawnProcess: () => child, timeoutMs: 5, graceMs: 5 });
  conversion.then(() => { settled = true; }, () => { settled = true; });
  await killed;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(settled, false);
  child.emit('close', null);
  await assert.rejects(conversion, { code: 'transfer_failed' });
});

test('converter spawn error waits for close and successful close clears timers', async () => {
  for (const fail of [false, true]) {
    const child = new EventEmitter();
    child.kill = () => assert.fail('unexpected timeout');
    const conversion = runAudioConverter('synthetic', [], { spawnProcess: () => child });
    if (fail) child.emit('error', new Error('synthetic spawn failure'));
    child.emit('close', fail ? -1 : 0);
    if (fail) await assert.rejects(conversion, { code: 'transfer_failed' });
    else await conversion;
  }
});

test('a source disappearing between discovery and stat reports source_changed', async t => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'steno-disappearing-audio-'));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const base = await fs.realpath(scratch);
  const dir = path.join(base, 'recordings');
  await fs.mkdir(dir);
  const source = path.join(dir, 'meeting.wav');
  await fs.writeFile(source, 'synthetic');
  const lstat = fs.lstat;
  fs.lstat = async (file, ...args) => {
    if (file === source) await fs.unlink(source);
    return lstat(file, ...args);
  };
  try {
    await assert.rejects(findAudioSource(path.join(base, 'output', 'meeting_summary.json'), [base], ['wav']), { code: 'source_changed' });
  } finally { fs.lstat = lstat; }
});

test('a source replaced by a directory between discovery and stat reports source_changed', async t => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'steno-replaced-audio-'));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const base = await fs.realpath(scratch);
  const dir = path.join(base, 'recordings');
  await fs.mkdir(dir);
  const source = path.join(dir, 'meeting.wav');
  await fs.writeFile(source, 'synthetic');
  const lstat = fs.lstat;
  fs.lstat = async (file, ...args) => {
    if (file === source) {
      await fs.unlink(source);
      await fs.mkdir(source);
    }
    return lstat(file, ...args);
  };
  try {
    await assert.rejects(findAudioSource(path.join(base, 'output', 'meeting_summary.json'), [base], ['wav']), { code: 'source_changed' });
  } finally { fs.lstat = lstat; }
});

const { PassThrough } = require('node:stream');
const { runNativeAudioConverter, encodeNativeAudio, convertTransferAudio } = require('./meeting-transfer-audio');
const { inspectCAF, readPackage } = require('./meeting-transfer-codec');
const { makeWav } = require('../e2e/fixtures/make-wav');
const { makeWebMOpus } = require('../e2e/fixtures/make-webm-opus');
const helper = path.resolve(__dirname, '../bin/steno-audio-encode');
const nativeOnly = { skip: process.platform !== 'darwin' || process.arch !== 'arm64' };

function nativeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => {};
  return child;
}

test('native converter passes only inherited FDs and parses success after close', async t => {
  const saved = process.env.STENOAI_ADAPTER_TOKEN;
  process.env.STENOAI_ADAPTER_TOKEN = 'secret';
  const savedKeep = process.env.STENOAI_TEST_KEEP;
  process.env.STENOAI_TEST_KEEP = '1'; // an ordinary name passes through
  t.after(() => {
    if (savedKeep === undefined) delete process.env.STENOAI_TEST_KEEP;
    else process.env.STENOAI_TEST_KEEP = savedKeep;
    if (saved === undefined) delete process.env.STENOAI_ADAPTER_TOKEN;
    else process.env.STENOAI_ADAPTER_TOKEN = saved;
  });
  const child = nativeChild();
  const promise = runNativeAudioConverter('helper', 12, 13, { spawnProcess: (binary, args, options) => {
    assert.equal(binary, 'helper');
    assert.deepEqual(args, ['--input-fd', '3', '--output-fd', '4']);
    const { env, ...rest } = options;
    assert.deepEqual(rest, { shell: false, stdio: ['ignore', 'pipe', 'pipe', 12, 13] });
    assert.ok(env && !('STENOAI_ADAPTER_TOKEN' in env));
    assert.equal(env.STENOAI_TEST_KEEP, '1');
    return child;
  } });
  child.stdout.write('{"codec":"aac"}\n');
  child.emit('close', 0);
  assert.deepEqual(await promise, { codec: 'aac' });
});

test('native converter output flood terminates then waits for close before cleanup', async () => {
  const child = nativeChild(); const signals = [];
  let killed;
  const escalated = new Promise(resolve => { killed = resolve; });
  child.kill = signal => { signals.push(signal); if (signal === 'SIGKILL') killed(); };
  let settled = false;
  const promise = runNativeAudioConverter('helper', 3, 4, { spawnProcess: () => child, outputLimit: 8, graceMs: 2 });
  promise.catch(() => { settled = true; });
  child.stderr.write('too much output');
  await escalated;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false); assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  child.emit('close', null);
  await assert.rejects(promise, { code: 'transfer_failed' });
});

test('native converter rejects malformed JSON and failed exit', async () => {
  for (const code of [0, 1]) {
    const child = nativeChild();
    const promise = runNativeAudioConverter('helper', 3, 4, { spawnProcess: () => child });
    child.stdout.write('not JSON'); child.emit('close', code);
    await assert.rejects(promise, { code: code ? 'unsupported_audio' : 'transfer_failed' });
  }
});

async function nativeScratch(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-transfer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.access(helper); // A native CI run must build the helper, never silently skip it.
  return root;
}

test('native WAV export compresses both channels, preserves originals and retains AAC bytes', nativeOnly, async t => {
  const root = await nativeScratch(t);
  for (const channels of [1, 2]) {
    const input = path.join(root, `tone-${channels}.wav`), target = path.join(root, `tone-${channels}.caf`);
    makeWav(input, { seconds: 2.0001, sampleRate: 48000, channels });
    const original = await fs.readFile(input);
    const result = await convertTransferAudio(input, target, { nativeHelper: helper });
    assert.equal(result.channelCount, channels);
    assert.equal(Math.round(result.duration * 48000), Math.floor(2.0001 * 48000));
    assert.ok(result.byteCount < original.length);
    assert.deepEqual(await fs.readFile(input), original);
    assert.equal((await inspectCAF(target, { includeFormat: true })).format, 'aac ');
    const copy = path.join(root, `copy-${channels}.caf`);
    await convertTransferAudio(target, copy, {}); // AAC passthrough needs no helper.
    assert.deepEqual(await fs.readFile(copy), await fs.readFile(target));
  }
});

test('native WebM export preserves Opus valid timing and fails closed on gaps', nativeOnly, async t => {
  const root = await nativeScratch(t);
  const input = path.join(root, 'silence.webm'), output = path.join(root, 'silence.caf');
  const bytes = makeWebMOpus(); await fs.writeFile(input, bytes);
  const result = await convertTransferAudio(input, output, { nativeHelper: helper });
  assert.equal(Math.round(result.duration * 48000), 95208);
  assert.equal(result.channelCount, 2);
  assert.equal((await inspectCAF(output, { includeFormat: true })).format, 'opus');
  assert.deepEqual(await fs.readFile(input), bytes);
  const copy = path.join(root, 'copy.caf');
  await convertTransferAudio(output, copy, {});
  assert.deepEqual(await fs.readFile(copy), await fs.readFile(output));
  await fs.writeFile(input, makeWebMOpus({ gap: 1000 }));
  await assert.rejects(convertTransferAudio(input, path.join(root, 'failed.caf'), { nativeHelper: helper, ffmpeg: 'must-not-run' }), { code: 'unsupported_audio' });
});

test('helper output claims and concurrent source mutation are rejected', nativeOnly, async t => {
  const root = await nativeScratch(t), input = path.join(root, 'tone.wav');
  makeWav(input);
  await assert.rejects(encodeNativeAudio(input, path.join(root, 'false.caf'), helper, { run: async (...args) => {
    const result = await runNativeAudioConverter(...args); result.sourceSHA256 = '0'.repeat(64); return result;
  } }), { code: 'transfer_failed' });
  await assert.rejects(encodeNativeAudio(input, path.join(root, 'changed.caf'), helper, { run: async (...args) => {
    const result = await runNativeAudioConverter(...args);
    const bytes = await fs.readFile(input); bytes[bytes.length - 1] ^= 1; await fs.writeFile(input, bytes);
    return result;
  } }), { code: 'source_changed' });
});

test('Opus CAF rejects contradictory cookies, packet timing and truncated tables', nativeOnly, async t => {
  const root = await nativeScratch(t), source = path.join(root, 'input.webm'), target = path.join(root, 'output.caf');
  await fs.writeFile(source, makeWebMOpus());
  await convertTransferAudio(source, target, { nativeHelper: helper });
  const original = await fs.readFile(target);
  const chunks = {};
  for (let position = 8; position < original.length;) {
    const type = original.toString('ascii', position, position + 4);
    const size = Number(original.readBigInt64BE(position + 4));
    chunks[type] = { start: position + 12, size, header: position };
    position += 12 + size;
  }
  const cases = [
    b => { b[chunks.kuki.start + 9] = 1; },
    b => { b[chunks.kuki.start + 10] ^= 1; },
    b => { b[chunks.kuki.start + 16] = 1; },
    b => { b.writeBigInt64BE(1000001n, chunks.pakt.start); },
    b => { b[chunks.pakt.start + 15] ^= 1; },
    b => { b[chunks.pakt.start + 26] ^= 1; },
    b => { b[chunks.data.start + 4] = 0; },
    b => { b.writeBigInt64BE(BigInt(chunks.pakt.size - 1), chunks.pakt.header + 4); },
  ];
  for (const [index, change] of cases.entries()) {
    const bytes = Buffer.from(original); change(bytes);
    const file = path.join(root, `invalid-${index}.caf`); await fs.writeFile(file, bytes);
    await assert.rejects(inspectCAF(file), { code: 'unsupported_audio' });
  }
});

test('native converter timeout waits for termination and does not accept late success', async () => {
  const child = nativeChild();
  let killed;
  const escalated = new Promise(resolve => { killed = resolve; });
  child.kill = signal => { if (signal === 'SIGKILL') killed(); };
  let settled = false;
  const promise = runNativeAudioConverter('helper', 3, 4, { spawnProcess: () => child, timeoutMs: 2, graceMs: 2 });
  promise.then(() => { settled = true; }, () => { settled = true; });
  await escalated;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  child.stdout.write('{}'); child.emit('close', 0);
  await assert.rejects(promise, { code: 'transfer_failed' });
});

test('multichannel WAV retains the existing PCM export path', nativeOnly, async t => {
  const root = await nativeScratch(t), input = path.join(root, 'surround.wav'), target = path.join(root, 'surround.caf');
  const ffmpeg = path.resolve(__dirname, '../dist/stenoai/_internal/ffmpeg');
  await fs.access(ffmpeg);
  makeWav(input, { seconds: 0.1, sampleRate: 48000, channels: 4 });
  const original = await fs.readFile(input);
  await convertTransferAudio(input, target, { nativeHelper: 'must-not-run', ffmpeg });
  const metadata = await inspectCAF(target, { includeFormat: true });
  assert.equal(metadata.format, 'lpcm'); assert.equal(metadata.channelCount, 4);
  assert.equal(Math.round(metadata.duration * 48000), 4800);
  assert.deepEqual(await fs.readFile(input), original);
});

// Synthetic 20 ms Opus silence, just beyond the old packet-count limit.
test('Opus CAF accepts long recordings and still rejects inconsistent packet counts', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'steno-long-opus-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const count = 1000001;
  const chunk = (name, bytes) => {
    const header = Buffer.alloc(12);
    header.write(name); header.writeBigInt64BE(BigInt(bytes.length), 4);
    return Buffer.concat([header, bytes]);
  };
  const desc = Buffer.alloc(32);
  desc.writeDoubleBE(48000); desc.write('opus', 8); desc.writeUInt32BE(2, 24);
  const cookie = Buffer.from('4f707573486561640102380180bb0000000000', 'hex');
  let table = Buffer.alloc(24 + count * 3), data = Buffer.alloc(4 + count * 3);
  table.writeBigInt64BE(BigInt(count)); table.writeBigInt64BE(BigInt(count * 960 - 312), 8);
  table.writeInt32BE(312, 16);
  for (let i = 0; i < count; i++) {
    table.set([3, 0x87, 0x40], 24 + i * 3);
    data.set([0xf8, 0xff, 0xfe], 4 + i * 3);
  }
  const bytes = () => Buffer.concat([Buffer.from('6361666600010000', 'hex'),
    chunk('desc', desc), chunk('kuki', cookie), chunk('pakt', table), chunk('data', data)]);
  const target = path.join(root, 'long.caf');
  await fs.writeFile(target, bytes());
  const result = await inspectCAF(target, { includeFormat: true });
  assert.equal(result.format, 'opus');
  assert.equal(Math.round(result.duration * 48000), count * 960 - 312);
  // Count mismatches need only three packets; parse the boundary-scale fixture once.
  const smallCount = 3;
  table = table.subarray(0, 24 + smallCount * 3);
  data = data.subarray(0, 4 + smallCount * 3);
  table.writeBigInt64BE(BigInt(smallCount));
  table.writeBigInt64BE(BigInt(smallCount * 960 - 312), 8);
  await fs.writeFile(target, bytes());
  assert.equal(Math.round((await inspectCAF(target)).duration * 48000), smallCount * 960 - 312);
  for (const declared of [smallCount - 1, smallCount + 1]) {
    table.writeBigInt64BE(BigInt(declared));
    await fs.writeFile(target, bytes());
    await assert.rejects(inspectCAF(target), { code: 'unsupported_audio' });
  }
});

// Windows and Linux have no native helper: ffmpeg writes the shipped track as
// 16-bit PCM CAF. Use the bundled ffmpeg when built, else one on PATH.
function portableFFmpeg() {
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  for (const dir of ['../dist/stenoai', '../dist/stenoai/_internal']) {
    const bundled = path.resolve(__dirname, dir, name);
    if (require('node:fs').existsSync(bundled)) return bundled;
  }
  const found = require('node:child_process').spawnSync(name, ['-version'], { stdio: 'ignore' });
  return found.status === 0 ? name : null;
}
const ffmpegPath = portableFFmpeg();
// The platform argument only decides native vs portable, so one run covers
// Windows and Linux; the Windows T2 lane exercises the real ffmpeg.exe.
for (const platform of [process.platform === 'win32' ? 'win32' : 'linux']) {
  test(`${platform} exports WAV and WebM recordings as 16-bit PCM CAF without the native helper`, { skip: !ffmpegPath && 'ffmpeg unavailable' }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'portable-transfer-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const wav = path.join(root, 'stereo.wav');
    makeWav(wav, { seconds: 0.5, sampleRate: 48000, channels: 2 });
    const webm = path.join(root, 'silence.webm');
    await fs.writeFile(webm, makeWebMOpus());
    for (const input of [wav, webm]) {
      const target = path.join(root, `${path.basename(input)}.caf`);
      const original = await fs.readFile(input);
      const result = await convertTransferAudio(input, target, { nativeHelper: 'must-not-run', ffmpeg: ffmpegPath, platform, arch: 'x64' });
      const caf = await fs.readFile(target);
      const desc = caf.indexOf('desc', 8, 'latin1') + 12;
      assert.equal(caf.toString('latin1', desc + 8, desc + 12), 'lpcm');
      assert.equal(caf.readUInt32BE(desc + 28), 16);
      assert.equal(result.sampleRate, 48000);
      assert.equal(result.sha256, (await inspectCAF(target)).sha256);
      assert.deepEqual(await fs.readFile(input), original);
    }
  });
}

test('strict converter output on stderr fails the conversion even with exit code 0', async () => {
  const { PassThrough } = require('node:stream');
  for (const message of ['', 'File ended prematurely\n']) {
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    child.kill = () => assert.fail('unexpected timeout');
    const conversion = runAudioConverter('synthetic', [], { spawnProcess: () => child, strict: true });
    if (message) child.stderr.write(message);
    await new Promise(resolve => setImmediate(resolve));
    child.emit('close', 0);
    if (message) await assert.rejects(conversion, { code: 'unsupported_audio' });
    else await conversion;
  }
});

test('a truncated WAV or WebM recording is refused rather than exported shorter', { skip: !ffmpegPath && 'ffmpeg unavailable' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'portable-truncated-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const wav = path.join(root, 'full.wav');
  makeWav(wav, { seconds: 2, sampleRate: 48000, channels: 2 });
  const webm = path.join(root, 'full.webm');
  await fs.writeFile(webm, makeWebMOpus());
  const sources = [wav, webm];
  for (const source of sources) {
    const bytes = await fs.readFile(source);
    const cut = path.join(root, 'cut' + path.extname(source));
    await fs.writeFile(cut, bytes.subarray(0, Math.floor(bytes.length * 0.55)));
    await assert.rejects(convertTransferAudio(cut, path.join(root, `cut-${path.extname(source).slice(1)}.caf`), {
      ffmpeg: ffmpegPath, platform: 'linux', arch: 'x64',
    }), { code: 'unsupported_audio' }, source);
    await fs.rm(cut);
    // The complete recording still converts, to its full length.
    const full = await convertTransferAudio(source, path.join(root, `full-${path.extname(source).slice(1)}.caf`), {
      ffmpeg: ffmpegPath, platform: 'linux', arch: 'x64',
    });
    assert.ok(Math.abs(full.duration - 2) < 0.05, `${source}: ${full.duration}`);
  }
});

test('a gap in a recording becomes silence instead of shortening the export', { skip: !ffmpegPath && 'ffmpeg unavailable' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'portable-gap-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const input = path.join(root, 'gap.webm');
  await fs.writeFile(input, makeWebMOpus({ gap: 1000 }));
  const result = await convertTransferAudio(input, path.join(root, 'gap.caf'), {
    ffmpeg: ffmpegPath, platform: 'linux', arch: 'x64',
  });
  assert.ok(Math.abs(result.duration - 3) < 0.05, `${result.duration}`);
  // Overlapping timestamps lose nothing: all two seconds stay.
  const overlap = path.join(root, 'overlap.webm');
  await fs.writeFile(overlap, makeWebMOpus({ gap: -500 }));
  const kept = await convertTransferAudio(overlap, path.join(root, 'overlap.caf'), {
    ffmpeg: ffmpegPath, platform: 'linux', arch: 'x64',
  });
  assert.ok(Math.abs(kept.duration - 2) < 0.05, `${kept.duration}`);
});

test('tags of the recording stay out of the exported track', { skip: !ffmpegPath && 'ffmpeg unavailable' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'portable-tags-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const input = path.join(root, 'tagged.wav');
  makeWav(input, { seconds: 0.5, sampleRate: 48000, channels: 1 });
  const wav = await fs.readFile(input);
  const note = Buffer.from('PrivateNote\0');
  const list = Buffer.alloc(20);
  list.write('LIST'); list.writeUInt32LE(12 + note.length, 4); list.write('INFOICMT', 8); list.writeUInt32LE(note.length, 16);
  const tagged = Buffer.concat([wav, list, note]);
  tagged.writeUInt32LE(tagged.length - 8, 4);
  await fs.writeFile(input, tagged);
  const target = path.join(root, 'tagged.caf');
  await convertTransferAudio(input, target, { ffmpeg: ffmpegPath, platform: 'linux', arch: 'x64' });
  assert.equal((await fs.readFile(target)).includes('PrivateNote'), false);
});

test('a conversion that would eat the free-space reserve is refused, not cut short', { skip: !ffmpegPath && 'ffmpeg unavailable' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'portable-space-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const input = path.join(root, 'long.wav');
  makeWav(input, { seconds: 20, sampleRate: 48000, channels: 2 });
  const options = { ffmpeg: ffmpegPath, platform: 'linux', arch: 'x64' };
  await assert.rejects(convertTransferAudio(input, path.join(root, 'cut.caf'), { ...options, maxBytes: 2 * 1024 * 1024 }), { code: 'insufficient_space' });
  const full = await convertTransferAudio(input, path.join(root, 'full.caf'), { ...options, maxBytes: 100 * 1024 * 1024 });
  assert.ok(Math.abs(full.duration - 20) < 0.05, `${full.duration}`);
});

test('a CAF recording is copied only into the space the caller can spare', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'portable-caf-space-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pkg = await readPackage(path.join(__dirname, '..', 'tests', 'fixtures', 'swift-meeting-v1.stenomeeting'));
  t.after(pkg.cleanup);
  const input = pkg.audio[0].sourcePath;
  const options = { platform: 'linux', arch: 'x64' };
  await assert.rejects(convertTransferAudio(input, path.join(root, 'no.caf'), { ...options, maxBytes: 100 }), { code: 'insufficient_space' });
  const { size } = await fs.stat(input);
  assert.equal((await convertTransferAudio(input, path.join(root, 'yes.caf'), { ...options, maxBytes: size })).byteCount, size);
});

test('an extensible WAV is judged by its real format, and refused when cut short', { skip: !ffmpegPath && 'ffmpeg unavailable' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'portable-extensible-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // One second of silent G.711 mu-law (tag 7) behind an extensible header.
  const header = Buffer.alloc(68);
  header.write('RIFF'); header.write('WAVEfmt ', 8); header.writeUInt32LE(40, 16);
  header.writeUInt16LE(0xfffe, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000, 28); header.writeUInt16LE(1, 32); header.writeUInt16LE(8, 34);
  header.writeUInt16LE(22, 36); header.writeUInt16LE(8, 38); header.writeUInt32LE(4, 40);
  Buffer.from('0700000000001000800000aa00389b71', 'hex').copy(header, 44);
  header.write('data', 60); header.writeUInt32LE(8000, 64);
  const bytes = Buffer.concat([header, Buffer.alloc(8000, 0xff)]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  const input = path.join(root, 'mulaw.wav');
  const options = { ffmpeg: ffmpegPath, platform: 'linux', arch: 'x64' };
  await fs.writeFile(input, bytes);
  const full = await convertTransferAudio(input, path.join(root, 'full.caf'), options);
  assert.ok(Math.abs(full.duration - 1) < 0.05, `${full.duration}`);
  await fs.writeFile(input, bytes.subarray(0, 4000));
  await assert.rejects(convertTransferAudio(input, path.join(root, 'cut.caf'), options), { code: 'unsupported_audio' });
});

test('the macOS path keeps tolerating recoverable ffmpeg messages', async () => {
  const { PassThrough } = require('node:stream');
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  child.kill = () => assert.fail('unexpected timeout');
  const conversion = runAudioConverter('synthetic', [], { spawnProcess: () => child });
  child.stderr.write('[mp3] Header missing\n');
  await new Promise(resolve => setImmediate(resolve));
  child.emit('close', 0);
  await conversion;
});

test('the native encoder is started through the given spawn, so quitting can stop it', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stenoai-native-spawn-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const input = path.join(root, 'tone.wav');
  makeWav(input);
  const started = [];
  await assert.rejects(convertTransferAudio(input, path.join(root, 'tone.caf'), {
    nativeHelper: 'encoder', platform: 'darwin', arch: 'arm64',
    spawnProcess: binary => { started.push(binary); throw new Error('not started in this test'); },
  }), { code: 'unsupported_audio' });
  assert.deepEqual(started, ['encoder']);
});

test('audio converter runs without the backend credentials', async t => {
  const saved = process.env.STENOAI_OAI_API_KEY;
  process.env.STENOAI_OAI_API_KEY = 'secret';
  const savedKeep = process.env.STENOAI_TEST_KEEP;
  process.env.STENOAI_TEST_KEEP = '1'; // an ordinary name passes through
  t.after(() => {
    if (savedKeep === undefined) delete process.env.STENOAI_TEST_KEEP;
    else process.env.STENOAI_TEST_KEEP = savedKeep;
    if (saved === undefined) delete process.env.STENOAI_OAI_API_KEY;
    else process.env.STENOAI_OAI_API_KEY = saved;
  });
  const child = new EventEmitter();
  child.kill = () => {};
  let seen;
  const conversion = runAudioConverter('ffmpeg', [], { spawnProcess: (binary, args, options) => { seen = options; return child; } });
  child.emit('close', 0);
  await conversion;
  assert.ok(seen.env && !('STENOAI_OAI_API_KEY' in seen.env));
  assert.equal(seen.env.STENOAI_TEST_KEEP, '1');
});
