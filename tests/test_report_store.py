# tests/test_report_store.py
import json, tempfile, unittest
import os
import stat
import sys
import unittest.mock
from datetime import datetime
from pathlib import Path
from src import report_store as S


MD = '''---
title: "Note"
date: "2026-06-14T08:43:37"
duration_seconds: 120
language: "de"
is_diarised: false
---

## Summary
An overview.

## Key Points
- one

## Transcript

Speaker A: hello.
Speaker B: hi.

## User Notes

remember coffee
'''


class SidecarPathTests(unittest.TestCase):
    def test_md_and_json_map_to_same_sidecar(self):
        self.assertEqual(S.sidecar_path("/x/abc_summary.md").name, "abc_reports.json")
        self.assertEqual(S.sidecar_path("/x/abc_summary.json").name, "abc_reports.json")


class LoadSaveSidecarTests(unittest.TestCase):
    def test_missing_returns_empty(self):
        with tempfile.TemporaryDirectory() as t:
            sc = S.load_sidecar(Path(t) / "m_summary.md")
            self.assertEqual(sc, {"reports": [], "active_report": None})

    def test_save_then_load_roundtrip(self):
        with tempfile.TemporaryDirectory() as t:
            mp = Path(t) / "m_summary.md"
            S.save_sidecar(mp, {"reports": [{"id": "r1"}], "active_report": "r1"})
            self.assertEqual(S.load_sidecar(mp)["active_report"], "r1")
            self.assertTrue((Path(t) / "m_reports.json").exists())

    def test_malformed_types_are_normalized(self):
        # A hand-edited / partially-written sidecar with wrong-typed keys must
        # not propagate: reports coerces to a list, active_report to None,
        # so downstream iteration/append can't blow up.
        with tempfile.TemporaryDirectory() as t:
            mp = Path(t) / "m_summary.md"
            (Path(t) / "m_reports.json").write_text(
                json.dumps({"reports": "oops", "active_report": {"bad": 1}}),
                encoding="utf-8",
            )
            sc = S.load_sidecar(mp)
            self.assertEqual(sc["reports"], [])
            self.assertIsNone(sc["active_report"])


class UnreadableSidecarTests(unittest.TestCase):
    """A sidecar that is there but cannot be used must not be replaced by an
    empty one: every caller writes back what load_sidecar returned."""

    def _sidecar(self, t, content):
        mp = Path(t) / "m_summary.md"
        sp = Path(t) / "m_reports.json"
        sp.write_bytes(content)
        return mp, sp

    def _copies(self, sp):
        return sorted(sp.parent.glob(sp.name + ".corrupt*"))

    def test_truncated_file_is_kept_as_corrupt_copy(self):
        whole = json.dumps({"reports": [{"id": "r1", "markdown": "# kept"}], "active_report": "r1"})
        with tempfile.TemporaryDirectory() as t:
            mp, sp = self._sidecar(t, whole[: len(whole) // 2].encode("utf-8"))
            sc = S.load_sidecar(mp)
            self.assertEqual(sc, {"reports": [], "active_report": None})
            [backup] = self._copies(sp)
            self.assertEqual(backup.read_bytes(), whole[: len(whole) // 2].encode("utf-8"))
            # The write that follows replaces the sidecar; the copy survives it.
            S.save_sidecar(mp, {"reports": [{"id": "new"}], "active_report": None})
            self.assertEqual(backup.read_bytes(), whole[: len(whole) // 2].encode("utf-8"))

    def test_non_object_root_is_kept_as_corrupt_copy(self):
        with tempfile.TemporaryDirectory() as t:
            mp, sp = self._sidecar(t, b"[1, 2]")
            self.assertEqual(S.load_sidecar(mp)["reports"], [])
            self.assertEqual(self._copies(sp)[0].read_bytes(), b"[1, 2]")

    def test_wrong_typed_reports_are_kept_as_corrupt_copy(self):
        with tempfile.TemporaryDirectory() as t:
            mp, sp = self._sidecar(t, b'{"reports": "oops"}')
            self.assertEqual(S.load_sidecar(mp)["reports"], [])
            self.assertEqual(len(self._copies(sp)), 1)

    def test_read_error_refuses_instead_of_returning_empty(self):
        with tempfile.TemporaryDirectory() as t:
            mp, sp = self._sidecar(t, b'{"reports": [{"id": "r1"}]}')
            with unittest.mock.patch.object(Path, "read_bytes", side_effect=PermissionError("locked")):
                with self.assertRaises(S.SidecarUnreadable):
                    S.load_sidecar(mp)
            self.assertEqual(json.loads(sp.read_text())["reports"], [{"id": "r1"}])

    def test_refuses_when_the_corrupt_copy_cannot_be_written(self):
        with tempfile.TemporaryDirectory() as t:
            mp, sp = self._sidecar(t, b"{not json")
            for step in ("open", "fsync"):
                with self.subTest(step=step), \
                        unittest.mock.patch.object(S.os, step, side_effect=OSError("disk full")):
                    with self.assertRaises(S.SidecarUnreadable):
                        S.load_sidecar(mp)
                self.assertEqual(sp.read_bytes(), b"{not json")
                # No half-written copy stays behind.
                self.assertEqual(self._copies(sp), [])

    def test_a_later_copy_leaves_earlier_ones_alone(self):
        with tempfile.TemporaryDirectory() as t, \
                unittest.mock.patch.object(S, "datetime") as clock:
            clock.now.return_value = datetime(2026, 1, 2, 3, 4, 5)
            mp, sp = self._sidecar(t, b"{first")
            S.load_sidecar(mp)
            sp.write_bytes(b"{second")
            S.load_sidecar(mp)
            self.assertEqual(
                {p.name: p.read_bytes() for p in self._copies(sp)},
                {
                    "m_reports.json.corrupt-20260102030405": b"{first",
                    "m_reports.json.corrupt-20260102030405-1": b"{second",
                },
            )

    @unittest.skipIf(sys.platform == "win32", "POSIX modes and links")
    def test_the_copy_is_private_and_never_written_through_a_link(self):
        with tempfile.TemporaryDirectory() as t, \
                unittest.mock.patch.object(S, "datetime") as clock:
            clock.now.return_value = datetime(2026, 1, 2, 3, 4, 5)
            mp, sp = self._sidecar(t, b"{not json")
            other = Path(t) / "other.txt"
            other.write_bytes(b"untouched")
            sp.with_name(sp.name + ".corrupt-20260102030405").symlink_to(other)
            old_umask = os.umask(0)
            try:
                S.load_sidecar(mp)
            finally:
                os.umask(old_umask)
            self.assertEqual(other.read_bytes(), b"untouched")
            copy = sp.with_name(sp.name + ".corrupt-20260102030405-1")
            self.assertEqual(copy.read_bytes(), b"{not json")
            self.assertEqual(stat.S_IMODE(copy.stat().st_mode), 0o600)

    def test_the_check_reports_a_read_error_and_changes_nothing(self):
        with tempfile.TemporaryDirectory() as t:
            mp, sp = self._sidecar(t, b"{not json")
            S.check_sidecar_readable(mp)
            self.assertEqual(self._copies(sp), [])
            with unittest.mock.patch.object(Path, "read_bytes", side_effect=PermissionError("locked")):
                with self.assertRaises(S.SidecarUnreadable):
                    S.check_sidecar_readable(mp)
            sp.unlink()
            S.check_sidecar_readable(mp)


class ReadMeetingTests(unittest.TestCase):
    def test_reads_md_transcript_notes_summary(self):
        with tempfile.TemporaryDirectory() as t:
            mp = Path(t) / "m_summary.md"
            mp.write_text(MD, encoding="utf-8")
            m = S.read_meeting(mp)
            self.assertIn("Speaker A: hello.", m["transcript"])
            self.assertIn("Speaker B: hi.", m["transcript"])
            self.assertNotIn("## Transcript", m["transcript"])
            self.assertEqual(m["notes"].strip(), "remember coffee")
            self.assertIn("## Summary", m["summary_markdown"])
            self.assertIn("An overview.", m["summary_markdown"])
            self.assertNotIn("## Transcript", m["summary_markdown"])
            self.assertEqual(m["language"], "de")
            self.assertEqual(m["duration_minutes"], 2)

    def test_md_null_provenance_reads_as_none_not_string(self):
        # A markdown note written for an auto/Parakeet meeting serialises its
        # provenance as unquoted `null`. read_meeting must surface real None, not
        # the truthy string "null" - otherwise resolve_persisted_output_language
        # would treat the note as engine-backed and wrongly pin its language in
        # the report path (#283).
        md = (
            '---\ntitle: "Note"\nduration_seconds: 60\nlanguage: "en"\n'
            'configured_language: null\ndetected_language: null\n---\n\n'
            '## Summary\nAn overview.\n\n## Transcript\n\nSpeaker A: hello.\n'
        )
        with tempfile.TemporaryDirectory() as t:
            mp = Path(t) / "m_summary.md"
            mp.write_text(md, encoding="utf-8")
            m = S.read_meeting(mp)
            self.assertIsNone(m["configured_language"])
            self.assertIsNone(m["detected_language"])
            self.assertEqual(m["language"], "en")

    def test_reads_json_meeting(self):
        with tempfile.TemporaryDirectory() as t:
            mp = Path(t) / "m_summary.json"
            mp.write_text(json.dumps({
                "transcript": "T: hi", "user_notes": "n",
                "summary": "ov", "key_points": ["kp"], "discussion_areas": [], "action_items": [],
                "session_info": {"duration_seconds": 180, "output_language": "en"},
            }), encoding="utf-8")
            m = S.read_meeting(mp)
            self.assertEqual(m["transcript"], "T: hi")
            self.assertEqual(m["language"], "en")
            self.assertEqual(m["duration_minutes"], 3)
            self.assertIn("ov", m["summary_markdown"])

    def test_md_without_notes_section(self):
        with tempfile.TemporaryDirectory() as t:
            mp = Path(t) / "m_summary.md"
            mp.write_text(MD.split("## User Notes")[0], encoding="utf-8")
            m = S.read_meeting(mp)
            self.assertIn("Speaker A: hello.", m["transcript"])
            self.assertIsNone(m["notes"])

    def test_transcript_text_containing_heading_literal_not_truncated(self):
        # A transcript whose TEXT contains the literal '## Transcript' (e.g. a
        # speaker reading a markdown heading aloud) must not split the section
        # early / misclassify content. Only a real heading line splits.
        md = (
            "---\ntitle: \"N\"\nduration_seconds: 60\nlanguage: \"en\"\n---\n\n"
            "## Summary\nDiscussed the markdown spec.\n\n"
            "## Transcript\n\n"
            "Speaker A: the heading is written ## Transcript on its own line.\n"
            "Speaker B: and notes use ## User Notes inline like this.\n"
        )
        with tempfile.TemporaryDirectory() as t:
            mp = Path(t) / "m_summary.md"
            mp.write_text(md, encoding="utf-8")
            m = S.read_meeting(mp)
            # The whole transcript survives, including the literal heading text.
            self.assertIn("written ## Transcript on its own line.", m["transcript"])
            self.assertIn("## User Notes inline like this.", m["transcript"])
            # Notes were NOT split out from the inline mention.
            self.assertIsNone(m["notes"])
            # Summary stays clean.
            self.assertIn("Discussed the markdown spec.", m["summary_markdown"])
            self.assertNotIn("Speaker A", m["summary_markdown"])

    def test_summary_text_containing_heading_literal_not_split(self):
        # The summary body mentioning '## Transcript' inline must not be treated
        # as the section boundary.
        md = (
            "---\ntitle: \"N\"\nduration_seconds: 60\nlanguage: \"en\"\n---\n\n"
            "## Summary\nWe agreed the note format uses ## Transcript as a header.\n\n"
            "## Transcript\n\n"
            "Speaker A: hello.\n"
        )
        with tempfile.TemporaryDirectory() as t:
            mp = Path(t) / "m_summary.md"
            mp.write_text(md, encoding="utf-8")
            m = S.read_meeting(mp)
            self.assertIn("uses ## Transcript as a header.", m["summary_markdown"])
            self.assertEqual(m["transcript"].strip(), "Speaker A: hello.")


if __name__ == "__main__":
    unittest.main()
