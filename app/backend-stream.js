'use strict';

const { StringDecoder } = require('node:string_decoder');

// A child process's stdout 'data' event carries an arbitrary byte slice,
// not necessarily a whole line — under load (e.g. the main process busy
// re-rendering while a summary streams in) a protocol line's boundary can
// land inside a chunk, or a \r\n pair can straddle two chunks entirely.
// makeLineReader() accumulates a remainder across feed() calls so callers
// never see a split line or a sentinel with a stray trailing \r. Relies on
// every protocol line being newline-terminated (true for this codebase's
// print()-based backends) — a final unterminated line stays buffered and
// is never surfaced, so a future non-newline-terminated source would need
// its own flush() on process exit.
function makeLineReader() {
  let buf = '';
  // A chunk can also end inside a multi-byte character (an umlaut in a path).
  const decoder = new StringDecoder('utf8');
  return {
    feed(chunk) {
      buf += decoder.write(chunk);
      // CRLF-tolerant: Windows stdout is \r\n, and an exact-match sentinel
      // like 'STREAM_COMPLETE' would otherwise carry a trailing \r and
      // never match. A \r left dangling at the end of buf (no \n yet)
      // correctly stays in buf until the matching \n arrives in a later
      // feed() call.
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      return lines;
    },
  };
}

// The last line of a finished CLI's stdout that parses as a JSON object, or
// null. CLI commands end with one JSON result line, but the pipe can deliver
// it in the same chunk as progress lines, or split it across two, so callers
// keep (a tail of) the whole stdout and read the result from it on close.
function lastJsonResultLine(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_) { /* a progress line or a cut-off piece */ }
  }
  return null;
}

module.exports = { makeLineReader, lastJsonResultLine };
