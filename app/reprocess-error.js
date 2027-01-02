'use strict';

// Backend diagnostics may contain server addresses, paths or model output.
// Only these fixed codes cross the reprocess IPC boundary; diagnostics remain
// in the existing debug log. Unknown failures must never become UI copy.
function classifyReprocessError(error) {
  const message = String(error?.message || error || '').trim();
  // Re-transcribe refusals (simple_recorder reprocess --retranscribe). Exact
  // markers: nothing else may map to them.
  if (message === 'RETRANSCRIBE_NO_AUDIO') return 'retranscribe_no_audio';
  if (message === 'RETRANSCRIBE_WORSE') return 'retranscribe_worse';
  if (message === 'RETRANSCRIBE_UNLINKED_SEGMENTS') return 'retranscribe_unlinked_segments';
  // Speech recognition failed while transcribing again (simple_recorder
  // reprocess --retranscribe): not the AI service, so none of the causes
  // below, even where its text names a network error (a speech model that
  // could not be downloaded).
  if (message.startsWith('Transcription failed: ')) return 'generation_failed';
  // Ollama words a model that does not fit in two ways: "model requires more
  // system memory (…) than is available (…)", and, when the GPU memory is
  // short, "model requires 6.9 GiB but only 4.8 GiB are available (after
  // 512.0 MiB overhead)". Checked before the other causes: its figures can
  // read like a status code ("401.5 MiB"). A bare "B" needs its space, so
  // "70B" (parameters) is no size.
  if (/requires more system memory|\bmodel requires (?:[\d.]+ ?[KMGT]i?B|[\d.]+ B),? but only (?:[\d.]+ ?[KMGT]i?B|[\d.]+ B) (?:is |are )?available\b/i.test(message)) {
    return 'generation_out_of_memory';
  }
  // A connect attempt that timed out never reached the service: a wrong
  // address, a firewall or a host that is off, not a slow model. It reads as
  // a connection failure, whichever way it is worded, so it is checked
  // before the timeouts below. 10060 is Windows' "Connection timed out", in
  // the system language; ETIMEDOUT is 110 on Linux and 60 on macOS; httpx
  // says ConnectTimeout, urllib3 ConnectTimeoutError ("Connection to <host>
  // timed out"). A read that timed out stays a timeout (below), also when the
  // socket gave ETIMEDOUT while reading.
  if (
    /\[(?:WinError|Errno) (?:10060|110|60)\]|\bConnection timed out\b|\bConnection to \S+ timed out\b|\bConnect(?:ion)?Timeout(?:Error)?\b/i.test(message) &&
    !/\b(?:Read|Write|Pool)Timeout\b/i.test(message)
  ) {
    return 'generation_connection_failed';
  }
  // Windows words these in the system language ("[WinError 10061] Es konnte
  // keine Verbindung hergestellt werden, ..."), so its error number counts:
  // 10061 refused, 10065/10064 host and 10051/10050 network unreachable or
  // down, 11001 to 11004 a name that does not resolve (Python says
  // "getaddrinfo failed" there). httpx's async client reports a refused
  // localhost on every address as "All connection attempts failed".
  if (/^Connection error\.$|No route to host|Network is unreachable|Connection refused|ConnectError|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|Failed to connect to Ollama|Failed to start Ollama service|\bHost is down\b|\bNetwork is down\b|EHOSTDOWN|ENETDOWN|All connection attempts failed|Name or service not known|nodename nor servname|failure in name resolution|No address associated with (?:host|node)name|getaddrinfo failed|\[(?:WinError|Errno) (?:10061|10065|10064|10051|10050|1100[1-4])\]/i.test(message)) {
    return 'generation_connection_failed';
  }
  if (/Failed to ensure model .* is available|could not find model|model\b[^\r\n]*\bnot found/i.test(message)) {
    return 'generation_model_unavailable';
  }
  if (/rejected the (request|api key)|\b(401|403)\b|unauthorized|authenticationerror/i.test(message)) {
    return 'generation_auth_failed';
  }
  if (/timed? out|timeout|watchdog/i.test(message)) return 'generation_timeout';
  if (/out of memory|\bENOMEM\b/i.test(message)) return 'generation_out_of_memory';
  if (/reached its output length limit/i.test(message)) return 'generation_truncated';
  if (/is not configured/i.test(message)) return 'generation_not_configured';
  return 'generation_failed';
}

module.exports = { classifyReprocessError };
