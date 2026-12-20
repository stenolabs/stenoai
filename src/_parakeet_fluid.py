"""Parakeet TDT v3 on CoreML (Neural Engine) for live transcription, macOS only.

The model runs inside the Swift ``steno-diarize`` sidecar in its long-running
``asr-serve`` mode (diarize-sidecar/Sources/DiarizationCore/AsrProtocol.swift
documents the wire format). This module is a drop-in for the live-path
surface of ``src.parakeet`` (``ensure_loaded``, ``model_sample_rate``,
``transcribe_samples``) so ``_LiveVadPipeline`` does not branch on backend.

Why a sidecar rather than parakeet-mlx for live: decoding moves off the GPU
that batch transcription uses, and the live process never imports MLX, so the
Metal cache growth that live re-decoding causes on the MLX path does not
apply. Batch transcription is unaffected and stays on ``src.parakeet``.

The sidecar only ever reads models already on disk (offline-only). Models are
prepared ahead of time via ``prepare-live-asr-models``; a missing model raises
``FluidAsrModelsMissing`` instead of downloading during a recording.
"""

from __future__ import annotations

import json
import logging
import os
import queue
import subprocess
import threading
import time
from typing import Optional

logger = logging.getLogger(__name__)

MODEL_ID = "parakeet-v3"
SAMPLE_RATE = 16000

READY_PREFIX = "ASR_READY:"
RESULT_PREFIX = "ASR_RESULT:"
ERROR_PREFIX = "ASR_ERROR:"

# The first load on a machine specialises the CoreML graphs for the Neural
# Engine, which can take well over a minute; later loads hit the OS cache.
READY_TIMEOUT_S = 240.0
# One live request is at most a 30 s utterance; decoding that on the ANE
# takes a fraction of a second. A request this slow means the sidecar is
# wedged, and the caller is better served by a restart than by waiting.
REQUEST_TIMEOUT_S = 30.0
CLOSE_TIMEOUT_S = 5.0
# A sidecar that keeps dying would otherwise pay the full model load on every
# partial. After this many restarts the client stays down for the recording.
MAX_RESTARTS = 3

_MODELS_MISSING_EXIT = 3
_EOF = object()


class FluidAsrUnavailable(RuntimeError):
    """The sidecar could not be started or has stopped for good."""


class FluidAsrModelsMissing(FluidAsrUnavailable):
    """The CoreML models are not in the cache; prepare them in Settings."""


def _find_prefixed(line: str, prefix: str) -> Optional[dict]:
    # CoreML can write native diagnostics to stdout without a trailing
    # newline, so a response may share its line with noise before it.
    index = line.find(prefix)
    if index < 0:
        return None
    try:
        payload = json.loads(line[index + len(prefix):])
    except json.JSONDecodeError:
        return None
    return payload if isinstance(payload, dict) else None


def _close_pipes(proc: subprocess.Popen) -> None:
    # The reader threads see EOF/ValueError and exit on their own.
    for pipe in (proc.stdin, proc.stdout, proc.stderr):
        try:
            if pipe:
                pipe.close()
        except OSError:
            pass


class FluidAsrClient:
    """One ``asr-serve`` process, reused for every request of a recording.

    Requests are serialised by a lock: the live pipeline decodes on a single
    thread today, and the sidecar processes one request at a time anyway.
    """

    def __init__(self, binary: str, model: str = MODEL_ID, *,
                 ready_timeout: float = READY_TIMEOUT_S,
                 request_timeout: float = REQUEST_TIMEOUT_S,
                 max_restarts: int = MAX_RESTARTS):
        self.binary = binary
        self.model = model
        self.ready_timeout = ready_timeout
        self.request_timeout = request_timeout
        self.max_restarts = max_restarts
        self._proc: Optional[subprocess.Popen] = None
        self._messages: "queue.Queue[object]" = queue.Queue()
        self._lock = threading.Lock()
        self._next_id = 0
        self._starts = 0
        self._closed = False
        self.ready_info: dict = {}

    # -- lifecycle -------------------------------------------------------

    def start(self) -> None:
        with self._lock:
            self._ensure_running()

    def _ensure_running(self) -> None:
        if self._closed:
            raise FluidAsrUnavailable("client is closed")
        if self._proc is not None and self._proc.poll() is None:
            return
        if self._starts > self.max_restarts:
            raise FluidAsrUnavailable("asr-serve keeps exiting; giving up for this recording")
        self._starts += 1
        self._spawn()

    def _spawn(self) -> None:
        self._messages = queue.Queue()
        try:
            proc = subprocess.Popen(
                [self.binary, "asr-serve", "--model", self.model],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=os.environ.copy(),
                # Own process group: a Ctrl+C aimed at the Python process
                # must not kill the sidecar mid-request. Shutdown is by stdin
                # EOF, which also happens if the parent dies.
                start_new_session=True,
            )
        except OSError as exc:
            raise FluidAsrUnavailable(f"could not start asr-serve: {exc}") from exc
        self._proc = proc
        threading.Thread(target=self._read_stdout, args=(proc, self._messages),
                         name="fluid-asr-stdout", daemon=True).start()
        threading.Thread(target=self._drain_stderr, args=(proc,),
                         name="fluid-asr-stderr", daemon=True).start()

        deadline = time.monotonic() + self.ready_timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self._kill()
                raise FluidAsrUnavailable("asr-serve did not become ready in time")
            try:
                message = self._messages.get(timeout=remaining)
            except queue.Empty:
                continue
            if message is _EOF:
                code = self._wait_exit_code()
                self._kill()
                if code == _MODELS_MISSING_EXIT:
                    raise FluidAsrModelsMissing("live transcription models are not downloaded")
                raise FluidAsrUnavailable(f"asr-serve exited during startup (code {code})")
            kind, payload = message
            if kind == "ready":
                self.ready_info = payload
                logger.info("asr-serve ready: %s", payload)
                return

    def close(self) -> None:
        """Close stdin (the sidecar exits on EOF), then kill if it lingers."""
        with self._lock:
            self._closed = True
            proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=CLOSE_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            proc.kill()
            try:
                proc.wait(timeout=CLOSE_TIMEOUT_S)
            except subprocess.TimeoutExpired:
                pass
        _close_pipes(proc)

    def _kill(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            proc.kill()
            proc.wait(timeout=CLOSE_TIMEOUT_S)
        except (OSError, subprocess.TimeoutExpired):
            pass
        _close_pipes(proc)

    def _wait_exit_code(self) -> Optional[int]:
        if self._proc is None:
            return None
        try:
            return self._proc.wait(timeout=CLOSE_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            self._kill()
            return None

    # -- I/O threads ------------------------------------------------------

    @staticmethod
    def _read_stdout(proc: subprocess.Popen, messages: "queue.Queue[object]") -> None:
        try:
            for raw in iter(proc.stdout.readline, b""):
                line = raw.decode("utf-8", errors="replace")
                for prefix, kind in ((RESULT_PREFIX, "result"), (ERROR_PREFIX, "error"),
                                     (READY_PREFIX, "ready")):
                    payload = _find_prefixed(line, prefix)
                    if payload is not None:
                        messages.put((kind, payload))
                        break
        except (OSError, ValueError):
            pass
        finally:
            messages.put(_EOF)

    @staticmethod
    def _drain_stderr(proc: subprocess.Popen) -> None:
        # Must be drained or a chatty CoreML load could fill the pipe and
        # block the sidecar. Logged at debug: it can contain file paths but
        # never transcript text.
        try:
            for raw in iter(proc.stderr.readline, b""):
                logger.debug("asr-serve: %s", raw.decode("utf-8", errors="replace").rstrip())
        except (OSError, ValueError):
            pass

    # -- requests -----------------------------------------------------------

    def transcribe(self, samples, language: Optional[str] = None) -> str:
        import numpy as np

        audio = np.ascontiguousarray(np.asarray(samples, dtype="<f4").reshape(-1))
        with self._lock:
            self._ensure_running()
            self._next_id += 1
            request_id = self._next_id
            header = {"id": request_id, "samples": int(audio.shape[0])}
            if language and language != "auto":
                header["language"] = language
            try:
                self._proc.stdin.write(json.dumps(header).encode("utf-8") + b"\n")
                self._proc.stdin.write(audio.tobytes())
                self._proc.stdin.flush()
            except (OSError, ValueError) as exc:
                self._kill()
                raise FluidAsrUnavailable(f"asr-serve stdin closed: {exc}") from exc
            return self._await_result(request_id)

    def _await_result(self, request_id: int) -> str:
        deadline = time.monotonic() + self.request_timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                # Unresponsive: kill it so the next request starts clean
                # rather than reading this request's late answer.
                self._kill()
                raise TimeoutError("asr-serve request timed out")
            try:
                message = self._messages.get(timeout=remaining)
            except queue.Empty:
                continue
            if message is _EOF:
                self._kill()
                raise FluidAsrUnavailable("asr-serve exited mid-request")
            kind, payload = message
            if payload.get("id") != request_id:
                # A framing error reports id null and the sidecar then
                # exits; anything else with a foreign id is stale.
                if kind == "error" and payload.get("id") is None:
                    self._kill()
                    raise FluidAsrUnavailable(f"asr-serve protocol error: {payload.get('error')}")
                continue
            if kind == "error":
                raise RuntimeError(f"asr-serve decode failed: {payload.get('error')}")
            return str(payload.get("text") or "")


# ---------------------------------------------------------------------------
# src.parakeet-compatible live surface
# ---------------------------------------------------------------------------

_client: Optional[FluidAsrClient] = None
_client_lock = threading.Lock()


def _resolve_binary() -> str:
    from src.transcriber import _resolve_steno_diarize

    binary = _resolve_steno_diarize()
    if not binary:
        raise FluidAsrUnavailable("the steno-diarize sidecar is not available on this system")
    return binary


def ensure_loaded() -> None:
    """Start the sidecar and wait until its models are loaded."""
    global _client
    with _client_lock:
        if _client is None:
            _client = FluidAsrClient(_resolve_binary())
        client = _client
    client.start()


def model_sample_rate() -> int:
    return SAMPLE_RATE


def transcribe_samples(samples_16k, language: Optional[str] = None) -> dict:
    """Decode one in-memory 16 kHz mono buffer. Same return shape as
    ``src.parakeet.transcribe_samples`` for the keys the live path reads."""
    if _client is None:
        ensure_loaded()
    text = _client.transcribe(samples_16k, language=language)
    return {
        "text": text or None,
        "segments": [],
        "duration_seconds": None,
        "detected_language": None,
        "detected_language_probability": None,
    }


def close() -> None:
    global _client
    with _client_lock:
        client, _client = _client, None
    if client is not None:
        client.close()
