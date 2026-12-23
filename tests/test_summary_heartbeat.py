"""Tests for the summarisation-phase heartbeat ticker (simple_recorder).

It keeps the Electron inactivity watchdog alive through the silent model
load + prompt-eval window before the first streamed summary token, and must
stop promptly once real output begins (or when capped) so a genuinely hung
Ollama still gets reaped.
"""

import contextlib
import io
import time
import unittest
from unittest import mock

import simple_recorder
from simple_recorder import _PartHeartbeat, _start_summary_heartbeat


class SummaryHeartbeatTests(unittest.TestCase):
    def test_emits_beats_until_stopped(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            stop = _start_summary_heartbeat(interval_s=0.01, max_beats=3)
            time.sleep(0.2)
            stop.set()
            time.sleep(0.05)  # let the thread observe the event
        out = buf.getvalue()
        self.assertIn("HEARTBEAT:summarize:1\n", out)
        # max_beats caps the ticker so a hung model can't stay alive forever.
        self.assertNotIn("HEARTBEAT:summarize:4", out)

    def test_stop_before_first_interval_emits_nothing(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            stop = _start_summary_heartbeat(interval_s=5)
            stop.set()
            time.sleep(0.05)
        self.assertEqual(buf.getvalue(), "")

    def test_custom_label(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            stop = _start_summary_heartbeat(label="reprocess", interval_s=0.01, max_beats=1)
            time.sleep(0.1)
            stop.set()
            time.sleep(0.05)
        self.assertIn("HEARTBEAT:reprocess:1\n", buf.getvalue())

    def test_each_part_gets_a_fresh_cap(self):
        real = simple_recorder._start_summary_heartbeat
        started = []

        def fast(label):
            started.append(real(label=label, interval_s=0.01, max_beats=1))
            return started[-1]

        buf = io.StringIO()
        parts = []
        with contextlib.redirect_stdout(buf), \
                mock.patch.object(simple_recorder, "_start_summary_heartbeat", side_effect=fast):
            def wait_for_beats(n):
                deadline = time.monotonic() + 10
                while buf.getvalue().count("\n") < n and time.monotonic() < deadline:
                    time.sleep(0.005)

            heartbeat = _PartHeartbeat("report", lambda step, total: parts.append((step, total)))
            wait_for_beats(1)
            heartbeat.next_part(1, 1)
            wait_for_beats(2)
            heartbeat.set()
        self.assertEqual(buf.getvalue(), "HEARTBEAT:report:1\n" * 2)
        self.assertEqual(parts, [(1, 1)])
        self.assertTrue(all(stop.is_set() for stop in started))
