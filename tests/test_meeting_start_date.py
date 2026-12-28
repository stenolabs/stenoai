"""A note's ``date:`` is when its meeting started, not when processing ended (#596)."""
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

import simple_recorder
from simple_recorder import _meeting_start_iso


class MeetingStartDateTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.out = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_recording_start_comes_from_the_capture_stem(self):
        started = datetime(2026, 12, 14, 9, 30, 15)
        ms = int(started.timestamp() * 1000)
        path = self.out / f"sysaudio-{ms}-Weekly sync_summary.md"
        self.assertEqual(_meeting_start_iso(path), started.isoformat())

    def test_stem_wins_over_a_placeholder_written_at_stop(self):
        started = datetime(2026, 12, 14, 9, 30, 15)
        ms = int(started.timestamp() * 1000)
        path = self.out / f"sysaudio-{ms}-Note_summary.md"
        path.write_text('---\ntitle: "Note"\ndate: "2026-12-14T11:02:00.000Z"\nprocessing: true\n---\n', encoding="utf-8")
        self.assertEqual(_meeting_start_iso(path), started.isoformat())

    def test_existing_note_keeps_its_date_without_a_capture_stem(self):
        path = self.out / "Imported call_summary.md"
        path.write_text('---\ntitle: "Imported call"\ndate: "2026-11-02T08:00:00"\n---\n', encoding="utf-8")
        self.assertEqual(_meeting_start_iso(path), "2026-11-02T08:00:00")

    def test_falls_back_to_now_for_a_new_import(self):
        fixed = datetime(2026, 12, 14, 12, 0, 0)
        with mock.patch.object(simple_recorder, "datetime", wraps=datetime) as dt:
            dt.now.return_value = fixed
            self.assertEqual(_meeting_start_iso(self.out / "Imported call_summary.md"), fixed.isoformat())

    def test_implausible_stem_timestamps_are_ignored(self):
        future_ms = int((datetime.now() + timedelta(days=2)).timestamp() * 1000)
        for stem in ("sysaudio-1000000000000-Note", f"sysaudio-{future_ms}-Note"):
            with self.subTest(stem=stem):
                result = datetime.fromisoformat(_meeting_start_iso(self.out / f"{stem}_summary.md"))
                self.assertLess(abs((result - datetime.now()).total_seconds()), 60)

    def test_unreadable_existing_note_falls_back_without_raising(self):
        path = self.out / "Broken_summary.md"
        path.write_text("---\ntitle: x\n", encoding="utf-8")
        with mock.patch.object(simple_recorder, "_parse_meeting_markdown", side_effect=OSError("locked")):
            result = datetime.fromisoformat(_meeting_start_iso(path))
        self.assertLess(abs((result - datetime.now()).total_seconds()), 60)


if __name__ == "__main__":
    unittest.main()
