'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { withoutBackendCredentials } = require('./backend-cli');

const IDENTITY_FIELDS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
function sameFileIdentity(expected, actual) {
  return !!expected && !!actual && IDENTITY_FIELDS.every(key =>
    typeof expected[key] === 'bigint' && expected[key] === actual[key]);
}
function sameAudioSource(expected, actual) {
  return !!expected && !!actual && expected.sourcePath === actual.sourcePath
    && sameFileIdentity(expected.identity, actual.identity);
}

async function findAudioSource(summaryFile, baseDirs, extensions) {
  const base = path.dirname(path.dirname(summaryFile));
  const allowed = await Promise.all(baseDirs.map(dir => fs.realpath(dir).catch(() => null)));
  if (!allowed.includes(base) || path.dirname(summaryFile) !== path.join(base, 'output')) throw { code: 'unsafe_storage' };
  const dir = path.join(base, 'recordings');
  let before;
  try { before = await fs.lstat(dir); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!before.isDirectory() || before.isSymbolicLink() || await fs.realpath(dir) !== dir) throw { code: 'unsafe_storage' };
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const after = await fs.lstat(dir);
  if (!after.isDirectory() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino) throw { code: 'source_changed' };
  const stem = path.basename(summaryFile).replace(/_summary\.(md|json)$/, '');
  const matches = entries.filter(entry => entry.isFile() && !entry.isSymbolicLink()
    && path.parse(entry.name).name === stem && extensions.includes(path.extname(entry.name).slice(1).toLowerCase()));
  if (matches.length !== 1) return null;
  const sourcePath = path.join(dir, matches[0].name);
  let status;
  try { status = await fs.lstat(sourcePath, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') throw { code: 'source_changed' }; throw error; }
  if (!status.isFile()) throw { code: 'source_changed' };
  return { sourcePath, identity: Object.fromEntries(IDENTITY_FIELDS.map(key => [key, status[key]])) };
}

// ffmpeg exits 0 even when its input ended early (a truncated WebM yields a
// shorter track). With strict set it runs at -v error, where anything on
// stderr is an error, and fails the conversion instead of shipping a silently
// shortened track. The macOS path only feeds the native encoder and keeps its
// previous tolerance (ffmpeg also prints for recoverable MP3 header damage).
function runAudioConverter(binary, args, { spawnProcess = spawn, timeoutMs = 120000, graceMs = 1000, stderrLimit = 65536, strict = false } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawnProcess(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], env: withoutBackendCredentials(process.env) });
    let failed = false;
    let reported = false;
    let escalation;
    let received = 0;
    const timeout = setTimeout(() => {
      failed = true;
      proc.kill('SIGTERM');
      escalation = setTimeout(() => proc.kill('SIGKILL'), graceMs);
    }, timeoutMs);
    proc.stderr?.on('data', bytes => {
      received += bytes.length;
      if (bytes.toString('utf8').trim()) reported = true;
      // A flood of messages is drained, not stored; it already means failure.
      if (received > stderrLimit) reported = true;
    });
    // With -progress, the last out_time_us is where the recording's own
    // timestamps end. Only the tail is kept.
    let progress = '';
    proc.stdout?.on('data', bytes => { progress = (progress + bytes.toString('utf8')).slice(-4096); });
    proc.stdout?.on('error', () => { failed = true; });
    proc.stderr?.on('error', () => { failed = true; });
    // Even spawn errors are followed by close. Never release the scratch
    // directory until the process and its stdio have actually closed.
    proc.once('error', () => { failed = true; });
    proc.once('close', code => {
      clearTimeout(timeout);
      clearTimeout(escalation);
      if (failed) reject({ code: 'transfer_failed' });
      else if (code !== 0 || (strict && reported)) reject({ code: 'unsupported_audio' });
      else resolve({ endSeconds: Number([...progress.matchAll(/^out_time_us=(\d+)$/gm)].pop()?.[1] ?? 0) / 1e6 });
    });
  });
}
module.exports = { findAudioSource, runAudioConverter, sameAudioSource, sameFileIdentity };

const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const MAX_AUDIO_BYTES = 16 * 1024 * 1024 * 1024;

async function hashAudioHandle(handle, size) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(65536);
  for (let position = 0; position < size;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (!bytesRead) throw { code: 'source_changed' };
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

function runNativeAudioConverter(binary, inputFD, outputFD, {
  spawnProcess = spawn, timeoutMs = 120000, graceMs = 1000, outputLimit = 65536,
} = {}) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawnProcess(binary, ['--input-fd', '3', '--output-fd', '4'], {
        shell: false, stdio: ['ignore', 'pipe', 'pipe', inputFD, outputFD],
        env: withoutBackendCredentials(process.env),
      });
    } catch { reject({ code: 'unsupported_audio' }); return; }
    let failed = false;
    let escalation;
    let stdout = Buffer.alloc(0);
    let received = 0;
    const stop = () => {
      if (failed) return;
      failed = true;
      proc.kill('SIGTERM');
      escalation = setTimeout(() => proc.kill('SIGKILL'), graceMs);
    };
    const timeout = setTimeout(stop, timeoutMs);
    for (const stream of [proc.stdout, proc.stderr]) {
      stream.on('data', bytes => {
        received += bytes.length;
        if (received > outputLimit) { stop(); return; }
        if (!failed && stream === proc.stdout) stdout = Buffer.concat([stdout, bytes]);
      });
      stream.on('error', stop);
    }
    proc.once('error', () => { failed = true; });
    // close, not exit: inherited descriptors and output streams must be released
    // before the caller closes its FDs or removes the private scratch directory.
    proc.once('close', code => {
      clearTimeout(timeout);
      clearTimeout(escalation);
      if (failed) { reject({ code: 'transfer_failed' }); return; }
      if (code !== 0) { reject({ code: 'unsupported_audio' }); return; }
      try { resolve(JSON.parse(stdout.toString('utf8'))); }
      catch { reject({ code: 'transfer_failed' }); }
    });
  });
}

async function encodeNativeAudio(input, target, binary, {
  spawnProcess = spawn, run = (...args) => runNativeAudioConverter(...args, { spawnProcess }),
} = {}) {
  const source = await fs.open(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let output;
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || before.size <= 0n || before.size > BigInt(MAX_AUDIO_BYTES)) throw { code: 'unsupported_audio' };
    const sourceHash = await hashAudioHandle(source, Number(before.size));
    output = await fs.open(target, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const created = await output.stat({ bigint: true });
    const result = await run(binary, source.fd, output.fd);
    if (!sameFileIdentity(before, await source.stat({ bigint: true }))
      || sourceHash !== await hashAudioHandle(source, Number(before.size))
      || !sameFileIdentity(before, await source.stat({ bigint: true }))) throw { code: 'source_changed' };
    const written = await output.stat({ bigint: true });
    const named = await fs.lstat(target, { bigint: true });
    if (written.dev !== created.dev || written.ino !== created.ino || !sameFileIdentity(written, named)) throw { code: 'source_changed' };
    const metadata = await require('./meeting-transfer-codec').inspectCAF(target, { includeFormat: true });
    const valid = result && typeof result === 'object' && !Array.isArray(result)
      && ((result.codec === 'aac' && result.operation === 'encoded-aac' && metadata.format === 'aac '
        && Number.isInteger(result.bitRate) && result.bitRate > 0 && result.bitRate <= 0xffffffff)
        || (result.codec === 'opus' && result.operation === 'repackaged-opus' && metadata.format === 'opus' && result.bitRate === undefined))
      && result.sourceSHA256 === sourceHash && result.outputSHA256 === metadata.sha256
      && result.byteCount === metadata.byteCount && result.sampleRate === metadata.sampleRate
      && result.channelCount === metadata.channelCount
      && Number.isSafeInteger(result.frameCount) && result.frameCount > 0
      && result.frameCount === Math.round(metadata.duration * metadata.sampleRate);
    if (!valid) throw { code: 'transfer_failed' };
    if (!sameFileIdentity(written, await output.stat({ bigint: true }))
      || !sameFileIdentity(written, await fs.lstat(target, { bigint: true }))) throw { code: 'source_changed' };
    const { format: _format, ...audioMetadata } = metadata;
    return audioMetadata;
  } finally {
    if (output) await output.close();
    await source.close();
  }
}

// The fmt and data chunks of a RIFF/WAVE file, or null when it is not one.
async function waveLayout(input) {
  const handle = await fs.open(input, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const size = Number((await handle.stat()).size);
    const header = Buffer.alloc(12);
    await handle.read(header, 0, 12, 0);
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') return null;
    const chunk = Buffer.alloc(8);
    let format = null;
    for (let offset = 12, count = 0; offset + 8 <= size && count < 1024; count++) {
      if ((await handle.read(chunk, 0, 8, offset)).bytesRead !== 8) return null;
      const length = chunk.readUInt32LE(4);
      const id = chunk.toString('ascii', 0, 4);
      if (id === 'data') {
        // The data chunk may run to the end of the file, so its declared
        // length is reported as is rather than checked here.
        return format && { ...format, dataBytes: length, availableBytes: size - offset - 8 };
      }
      if (length > size - offset - 8) return null;
      if (id === 'fmt ' && length >= 16) {
        const fmt = Buffer.alloc(26);
        const wanted = Math.min(26, length);
        if ((await handle.read(fmt, 0, wanted, offset + 8)).bytesRead !== wanted) return null;
        // An extensible header names the real format in its SubFormat GUID.
        const extensible = fmt.readUInt16LE(0) === 0xfffe && wanted === 26;
        format = { tag: fmt.readUInt16LE(extensible ? 24 : 0), channels: fmt.readUInt16LE(2), sampleRate: fmt.readUInt32LE(4), blockAlign: fmt.readUInt16LE(12) };
      }
      offset += 8 + length + (length & 1);
    }
    return null;
  } finally { await handle.close(); }
}

async function waveChannelCount(input) {
  return (await waveLayout(input))?.channels ?? 0;
}

// A WAV header records how much audio it holds. Refuse a file cut short
// (a partial copy) instead of exporting less than the header promises, and
// return the declared duration to check the converted track against.
// 0 and 0xFFFFFFFF are the placeholders of a recording that was never
// finalised; ffmpeg then reads to the end of the file, which is all there is.
async function declaredWaveSeconds(input) {
  const layout = await waveLayout(input);
  // Cut short in any format. The duration only follows from the length for PCM
  // and float WAV, which store one frame per block; for
  // compressed WAV (ADPCM, GSM) the length cannot be derived this way.
  if (!layout || layout.dataBytes === 0 || layout.dataBytes === 0xffffffff) return null;
  if (layout.dataBytes > layout.availableBytes) throw { code: 'unsupported_audio' };
  if (![1, 3].includes(layout.tag) || !layout.blockAlign || !layout.sampleRate) return null;
  return Math.floor(layout.dataBytes / layout.blockAlign) / layout.sampleRate;
}

// Input is already an exclusively created, identity-checked private copy.
async function convertTransferAudio(input, target, {
  nativeHelper, ffmpeg, maxBytes, platform = process.platform, arch = process.arch, spawnProcess = spawn,
} = {}) {
  const extension = path.extname(input).toLowerCase();
  const native = platform === 'darwin' && arch === 'arm64';
  const { inspectCAF } = require('./meeting-transfer-codec');
  let pcm = input;
  let original;
  let normalizedBytes = 0;
  // maxBytes is what the caller can spare for everything written here.
  const copyTrack = async (source, spent = 0) => {
    if (maxBytes !== undefined && (await fs.stat(source)).size + spent > maxBytes) throw { code: 'insufficient_space' };
    await fs.copyFile(source, target, constants.COPYFILE_EXCL);
    return inspectCAF(target);
  };
  if (extension === '.caf') {
    original = await inspectCAF(input, { includeFormat: true });
    if (!native || original.format !== 'lpcm' || original.channelCount > 2 || original.byteCount <= 32768) {
      return copyTrack(input);
    }
  }
  if (native && !nativeHelper) throw { code: 'unsupported_audio' };
  const multichannelWave = native && extension === '.wav' && await waveChannelCount(input) > 2;
  if (!native || multichannelWave || !['.wav', '.caf', '.webm'].includes(extension)) {
    if (!ffmpeg) throw { code: 'unsupported_audio' };
    pcm = native ? path.join(path.dirname(target), 'normalized.caf') : target;
    // The native encoder takes float input. Without it the CAF is the shipped
    // track itself: 16-bit PCM halves its size and loses nothing audible from
    // a recording that was already lossy (Opus/WebM) or 16-bit (WAV).
    const codec = native ? 'pcm_f32le' : 'pcm_s16le';
    const declared = !native && extension === '.wav' ? await declaredWaveSeconds(input) : null;
    // Tags of the recording (artist, comment) are not part of what the user
    // chose to share. -fs stops at the free space the caller allows; it exits 0,
    // so a file that reached the limit is refused instead of shipped short.
    const limit = maxBytes === undefined ? [] : ['-fs', String(maxBytes)];
    const convert = async (...extra) => {
      const result = await runAudioConverter(ffmpeg, ['-nostdin', '-v', 'error', '-n', '-i', input, '-vn', '-map_metadata', '-1', ...extra, '-c:a', codec, ...limit, '-f', 'caf', pcm], { strict: !native, spawnProcess });
      if (maxBytes !== undefined && (await fs.stat(pcm)).size > maxBytes - 1024 * 1024) throw { code: 'insufficient_space' };
      return result;
    };
    const { endSeconds } = await convert(...(native ? [] : ['-progress', 'pipe:1']));
    if (!native) {
      let converted = await inspectCAF(target);
      // A CAF has no timestamps, so a gap in the recording shortens the track
      // and shifts everything after it. Convert again with silence in the gap.
      // Not done always: the filter also drops audio where timestamps overlap.
      if (endSeconds - converted.duration > 0.1) {
        await fs.unlink(target);
        await convert('-af', 'aresample=async=1');
        const filled = await inspectCAF(target);
        if (filled.duration < converted.duration) throw { code: 'unsupported_audio' };
        converted = filled;
      }
      if (declared !== null && Math.abs(converted.duration - declared) > 0.05) throw { code: 'unsupported_audio' };
      return converted;
    }
    const normalized = await inspectCAF(pcm);
    normalizedBytes = normalized.byteCount;
    if (normalized.channelCount > 2) {
      return copyTrack(pcm, normalizedBytes);
    }
  }
  const metadata = await encodeNativeAudio(pcm, target, nativeHelper, { spawnProcess });
  if (original && metadata.byteCount >= original.byteCount) {
    await fs.unlink(target);
    return copyTrack(input);
  }
  if (maxBytes !== undefined && normalizedBytes + metadata.byteCount > maxBytes) throw { code: 'insufficient_space' };
  return metadata;
}
module.exports.runNativeAudioConverter = runNativeAudioConverter;
module.exports.encodeNativeAudio = encodeNativeAudio;
module.exports.convertTransferAudio = convertTransferAudio;
