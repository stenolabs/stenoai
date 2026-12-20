"""FluidAsrClient against a fake ``asr-serve`` sidecar.

The fake speaks the real wire protocol (see
diarize-sidecar/Sources/DiarizationCore/AsrProtocol.swift) and answers with
the sample count, so these tests cover framing, id matching, stdout noise,
and every failure mode without CoreML or a model.
"""

import os
import stat
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

import numpy as np

from src._parakeet_fluid import (
    FluidAsrClient,
    FluidAsrModelsMissing,
    FluidAsrUnavailable,
)

FAKE_SIDECAR = textwrap.dedent('''\
    import json, os, sys, time
    mode = os.environ.get("FAKE_ASR_MODE", "normal")
    log = os.environ.get("FAKE_ASR_LOG")
    if log:
        with open(log, "a") as f:
            f.write("start\\n")
    if mode == "missing":
        sys.exit(3)
    if mode == "never_ready":
        time.sleep(30)
    out = sys.stdout
    out.write("ASR_READY:" + json.dumps({"model": sys.argv[3]}) + "\\n"); out.flush()
    handled = 0
    stdin = sys.stdin.buffer
    while True:
        line = stdin.readline()
        if not line:
            sys.exit(0)
        header = json.loads(line)
        payload = stdin.read(header["samples"] * 4)
        handled += 1
        if mode == "hang":
            time.sleep(30)
        if mode == "crash_after_first" and handled > 1:
            sys.exit(1)
        if mode == "decode_error":
            out.write("ASR_ERROR:" + json.dumps({"id": header["id"], "error": "boom"}) + "\\n")
        else:
            text = "n=%d lang=%s first=%.2f" % (
                header["samples"], header.get("language"),
                __import__("struct").unpack("<f", payload[:4])[0] if payload else 0.0)
            if mode == "noise":
                # CoreML-style diagnostics with no trailing newline, then a
                # stale answer for an id nobody is waiting on.
                out.write("E5RT: something happened ")
                out.write("ASR_RESULT:" + json.dumps({"id": -5, "text": "stale", "ms": 1}) + "\\n")
                out.write("E5RT: more noise ")
            out.write("ASR_RESULT:" + json.dumps({"id": header["id"], "text": text, "ms": 1}) + "\\n")
        out.flush()
''')


class FluidAsrClientTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        tmp = Path(self._tmp.name)
        self.binary = tmp / "fake-asr"
        self.binary.write_text(f"#!{sys.executable}\n" + FAKE_SIDECAR)
        self.binary.chmod(self.binary.stat().st_mode | stat.S_IXUSR)
        self.log = tmp / "starts.log"
        self._env = dict(os.environ)
        self.addCleanup(self._restore_env)
        os.environ["FAKE_ASR_LOG"] = str(self.log)

    def _restore_env(self):
        os.environ.clear()
        os.environ.update(self._env)

    def _client(self, mode="normal", **kwargs):
        os.environ["FAKE_ASR_MODE"] = mode
        client = FluidAsrClient(str(self.binary), **kwargs)
        self.addCleanup(client.close)
        return client

    def _starts(self):
        return self.log.read_text().count("start") if self.log.exists() else 0

    def test_round_trips_samples_and_language(self):
        client = self._client()
        client.start()
        self.assertEqual(client.ready_info, {"model": "parakeet-v3"})
        audio = np.array([0.25, -1.0, 0.5], dtype=np.float32)
        self.assertEqual(client.transcribe(audio, language="de"), "n=3 lang=de first=0.25")
        # "auto" is not a hint; the header omits it.
        self.assertEqual(client.transcribe(audio, language="auto"), "n=3 lang=None first=0.25")
        # One process serves every request.
        self.assertEqual(self._starts(), 1)

    def test_accepts_float64_and_2d_input(self):
        client = self._client()
        audio = np.array([[0.5], [0.25]], dtype=np.float64)
        self.assertEqual(client.transcribe(audio), "n=2 lang=None first=0.50")

    def test_skips_stdout_noise_and_stale_ids(self):
        client = self._client("noise")
        self.assertEqual(client.transcribe(np.zeros(5, dtype=np.float32)), "n=5 lang=None first=0.00")
        self.assertEqual(client.transcribe(np.zeros(7, dtype=np.float32)), "n=7 lang=None first=0.00")

    def test_missing_models_raise_distinct_error(self):
        client = self._client("missing")
        with self.assertRaises(FluidAsrModelsMissing):
            client.start()

    def test_startup_timeout_raises_unavailable(self):
        client = self._client("never_ready", ready_timeout=0.5)
        with self.assertRaises(FluidAsrUnavailable):
            client.start()

    def test_decode_error_is_raised_but_process_survives(self):
        client = self._client("decode_error")
        with self.assertRaises(RuntimeError):
            client.transcribe(np.zeros(3, dtype=np.float32))
        with self.assertRaises(RuntimeError):
            client.transcribe(np.zeros(3, dtype=np.float32))
        self.assertEqual(self._starts(), 1)

    def test_request_timeout_kills_and_next_request_restarts(self):
        client = self._client("hang", request_timeout=0.5)
        with self.assertRaises(TimeoutError):
            client.transcribe(np.zeros(3, dtype=np.float32))
        os.environ["FAKE_ASR_MODE"] = "normal"
        self.assertEqual(client.transcribe(np.zeros(4, dtype=np.float32)), "n=4 lang=None first=0.00")
        self.assertEqual(self._starts(), 2)

    def test_crash_mid_request_raises_then_recovers(self):
        client = self._client("crash_after_first")
        client.transcribe(np.zeros(2, dtype=np.float32))
        with self.assertRaises(FluidAsrUnavailable):
            client.transcribe(np.zeros(2, dtype=np.float32))
        # Restarted with a fresh process on the next request.
        self.assertEqual(client.transcribe(np.zeros(3, dtype=np.float32)), "n=3 lang=None first=0.00")

    def test_gives_up_after_max_restarts(self):
        client = self._client("crash_after_first", max_restarts=1)
        client.transcribe(np.zeros(1, dtype=np.float32))
        with self.assertRaises(FluidAsrUnavailable):
            client.transcribe(np.zeros(1, dtype=np.float32))
        client.transcribe(np.zeros(1, dtype=np.float32))  # restart 1 of 1
        with self.assertRaises(FluidAsrUnavailable):
            client.transcribe(np.zeros(1, dtype=np.float32))
        with self.assertRaises(FluidAsrUnavailable):
            client.transcribe(np.zeros(1, dtype=np.float32))  # no further restarts
        self.assertEqual(self._starts(), 2)

    def test_close_ends_process_and_blocks_further_use(self):
        client = self._client()
        client.start()
        proc = client._proc
        client.close()
        self.assertIsNotNone(proc.poll())  # exited on stdin EOF
        with self.assertRaises(FluidAsrUnavailable):
            client.transcribe(np.zeros(1, dtype=np.float32))


if __name__ == "__main__":
    unittest.main()
