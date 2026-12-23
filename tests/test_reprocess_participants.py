"""reprocess ("Regenerate notes") rebuilds the note, so it has to put the
meeting's confirmed speakers back into Participants."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from click.testing import CliRunner

import simple_recorder
from src.config import Config

_NOTE = """\
---
title: "My Meeting"
language: "en"
duration_seconds: 600
---

## Summary

Old summary

## Participants

Dana

## Transcript

[00:01] [Dana] hello
"""


def _profile(name, meeting_id):
    return {"person_id": name.lower(), "display_name": name, "prototypes": [{"meeting_id": meeting_id}]}


class ReprocessParticipantsTests(unittest.TestCase):
    def _reprocess(self, tmp, note, profiles, streamed="## Summary\n\nNew summary\n"):
        cfg = Config(config_path=Path(tmp) / "config.json")
        summarizer = mock.MagicMock()
        summarizer.model_name = "llama3.2:3b"
        summarizer.summarize_transcript_streaming.return_value = iter([streamed])
        with mock.patch("src.config.get_config", return_value=cfg), \
             mock.patch.object(cfg, "get_person_profiles", **profiles), \
             mock.patch("src.summarizer.OllamaSummarizer", return_value=summarizer):
            res = CliRunner().invoke(simple_recorder.reprocess, [str(note)])
        self.assertEqual(res.exit_code, 0, res.output)
        self.assertIn("STREAM_COMPLETE", res.output)

    def _markdown_note(self, tmp):
        note = Path(tmp) / "m1_summary.md"
        note.write_text(_NOTE, encoding="utf-8")
        return note

    def test_confirmed_speakers_stay_in_a_markdown_note(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            self._reprocess(tmp, note, {"return_value": [_profile("Dana", "m1"), _profile("Alex", "other")]})
            parsed = simple_recorder._parse_meeting_markdown(note)
            self.assertEqual(parsed["participants"], ["Dana"])
            self.assertEqual(parsed["summary"], "New summary")
            self.assertIn("[00:01] [Dana] hello", parsed["transcript"])
            # The snapshot is the note as written, so this is not a user edit.
            snapshot = json.loads((Path(tmp) / "m1_original.json").read_text(encoding="utf-8"))
            self.assertEqual(snapshot["original"]["participants"], ["Dana"])

    def test_confirmed_speakers_stay_in_a_json_note(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = Path(tmp) / "m1_summary.json"
            note.write_text(json.dumps({
                "session_info": {"name": "My Meeting", "duration_seconds": 600},
                "summary": "Old summary", "participants": ["Dana"], "transcript": "hello",
            }), encoding="utf-8")
            self._reprocess(tmp, note, {"return_value": [_profile("Dana", "m1")]})
            data = json.loads(note.read_text(encoding="utf-8"))
            self.assertEqual(data["participants"], ["Dana"])
            self.assertEqual(data["summary"], "New summary")

    def test_confirmed_speakers_and_callers_are_both_kept(self):
        from src.call_info import normalize_calls, write_calls
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            write_calls(Path(tmp), "m1", normalize_calls([
                {"name": "Erika Mustermann", "number": "+49301234567",
                 "started_at": "2026-12-01T10:00:00Z"},
            ]))
            self._reprocess(tmp, note, {"return_value": [_profile("Dana", "m1")]})
            self.assertCountEqual(
                simple_recorder._parse_meeting_markdown(note)["participants"],
                ["Dana", "Erika Mustermann"],
            )

    def test_without_confirmed_speakers_the_new_notes_participants_stay(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            self._reprocess(tmp, note, {"return_value": [_profile("Alex", "other")]},
                            streamed="## Summary\n\nNew summary\n\n## Participants\n\nSam\n")
            self.assertEqual(simple_recorder._parse_meeting_markdown(note)["participants"], ["Sam"])

    def test_unreadable_profiles_do_not_fail_the_saved_note(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            self._reprocess(tmp, note, {"side_effect": ValueError("bad profile")})
            self.assertEqual(simple_recorder._parse_meeting_markdown(note)["summary"], "New summary")


if __name__ == "__main__":
    unittest.main()
