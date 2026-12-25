"""reprocess ("Regenerate notes") rebuilds the note, so it has to put the
meeting's confirmed speakers back into Participants."""
import json
import sys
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
    return {
        "person_id": name.lower(), "display_name": name,
        "prototypes": [{"meeting_id": meeting_id, "embedding_mean": [0.1, 0.2]}], "hard_negatives": [],
    }


def _write_profiles(tmp, profiles):
    path = Path(tmp) / "config.json"
    data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    data["person_profiles"] = profiles
    path.write_text(json.dumps(data), encoding="utf-8")


class ReprocessParticipantsTests(unittest.TestCase):
    def _reprocess(self, tmp, note, profiles, streamed="## Summary\n\nNew summary\n",
                   during=lambda: None):
        Config(config_path=Path(tmp) / "config.json")
        _write_profiles(tmp, profiles)
        cfg = Config(config_path=Path(tmp) / "config.json")

        def stream(*_args, **_kwargs):
            during()
            yield streamed

        summarizer = mock.MagicMock()
        summarizer.model_name = "llama3.2:3b"
        summarizer.summarize_transcript_streaming.side_effect = stream
        with mock.patch("src.config.get_config", return_value=cfg), \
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
            self._reprocess(tmp, note, [_profile("Dana", "m1"), _profile("Alex", "other")])
            parsed = simple_recorder._parse_meeting_markdown(note)
            self.assertEqual(parsed["participants"], ["Dana"])
            self.assertEqual(parsed["summary"], "New summary")
            self.assertIn("[00:01] [Dana] hello", parsed["transcript"])
            headings = [line for line in note.read_text(encoding="utf-8").splitlines() if line.startswith("## ")]
            self.assertLess(headings.index("## Participants"), headings.index("## Transcript"))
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
            self._reprocess(tmp, note, [_profile("Dana", "m1")])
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
            self._reprocess(tmp, note, [_profile("Dana", "m1")])
            self.assertCountEqual(
                simple_recorder._parse_meeting_markdown(note)["participants"],
                ["Dana", "Erika Mustermann"],
            )

    def test_a_caller_joins_whoever_the_new_note_lists(self):
        from src.call_info import normalize_calls, write_calls
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            write_calls(Path(tmp), "m1", normalize_calls([
                {"name": "Erika Mustermann", "number": "+49301234567",
                 "started_at": "2026-12-01T10:00:00Z"},
            ]))
            for heading in ("## participants", "## Participants"):
                with self.subTest(heading=heading):
                    self._reprocess(tmp, note, [], streamed=(
                        f"## Summary\n\nNew summary\n\n{heading}\n\nSam\n\n## Key points\n\n- One\n"))
                    parsed = simple_recorder._parse_meeting_markdown(note)
                    self.assertEqual(parsed["participants"], ["Erika Mustermann", "Sam"])
                    self.assertEqual(parsed["key_points"], ["One"])
            self._reprocess(tmp, note, [], streamed=" ## Participants\n\nSam\n\n## Summary\n\nNew summary\n")
            self.assertEqual(note.read_text(encoding="utf-8").count("## Participants"), 1)
            parsed = simple_recorder._parse_meeting_markdown(note)
            self.assertEqual(parsed["participants"], ["Erika Mustermann", "Sam"])

    def test_a_name_that_cannot_be_written_does_not_cost_the_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            (Path(tmp) / "m1_call.json").write_text(json.dumps({"calls": [
                {"name": "Erika\ud800", "number": "+49301234567", "started_at": "2026-12-01T10:00:00Z"},
                {"name": "Max", "number": "+49301234568", "started_at": "2026-12-01T10:05:00Z"},
            ]}), encoding="utf-8")
            self._reprocess(tmp, note, [_profile("Alex\ud800", "m1"), _profile("Dana", "m1")])
            parsed = simple_recorder._parse_meeting_markdown(note)
            self.assertEqual((parsed["summary"], parsed["participants"]), ("New summary", ["Max", "Dana"]))
            self._reprocess(tmp, note, [_profile("Alex\ud800", "m1")],
                            streamed="## Summary\n\nNew summary\n\n## Participants\n\nSam\n")
            self.assertEqual(simple_recorder._parse_meeting_markdown(note)["participants"], ["Max", "Sam"])

    def test_without_confirmed_speakers_the_new_notes_participants_stay(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            self._reprocess(tmp, note, [_profile("Alex", "other")],
                            streamed="## Summary\n\nNew summary\n\n## Participants\n\nSam\n")
            self.assertEqual(simple_recorder._parse_meeting_markdown(note)["participants"], ["Sam"])

    def test_a_person_renamed_during_the_run_keeps_the_new_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            self._reprocess(tmp, note, [_profile("Dana", "m1")],
                            during=lambda: _write_profiles(tmp, [_profile("Dana Smith", "m1")]))
            self.assertEqual(simple_recorder._parse_meeting_markdown(note)["participants"], ["Dana Smith"])

    def test_a_read_refused_once_is_tried_again(self):
        with tempfile.TemporaryDirectory() as tmp:
            _write_profiles(tmp, [_profile("Dana", "m1")])
            cfg = Config(config_path=Path(tmp) / "config.json")
            text = cfg.config_path.read_text(encoding="utf-8")
            with mock.patch("src.config.time.sleep") as sleep, \
                 mock.patch.object(Path, "read_text", side_effect=[PermissionError("busy"), text]):
                self.assertEqual([p["display_name"] for p in cfg.read_person_profiles()], ["Dana"])
            sleep.assert_called_once_with(0.2)

    def test_a_missing_or_wrong_config_is_an_error_at_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Config(config_path=Path(tmp) / "config.json")
            cfg.config_path.write_text("[]", encoding="utf-8")
            with mock.patch("src.config.time.sleep") as sleep:
                with self.assertRaises(ValueError):
                    cfg.read_person_profiles()
                cfg.config_path.unlink()
                with self.assertRaises(FileNotFoundError):
                    cfg.read_person_profiles()
            sleep.assert_not_called()  # waiting would not change either

    def test_unreadable_profiles_keep_the_callers_and_the_saved_note(self):
        from src.call_info import normalize_calls, write_calls
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            write_calls(Path(tmp), "m1", normalize_calls([
                {"name": "Erika Mustermann", "number": "+49301234567",
                 "started_at": "2026-12-01T10:00:00Z"},
            ]))
            config = Path(tmp) / "config.json"
            backup = Path(tmp) / "config.json.corrupt"
            backup.write_text("last good backup", encoding="utf-8")
            self._reprocess(tmp, note, [_profile("Dana", "m1")],
                            during=lambda: config.write_text("{broken", encoding="utf-8"))
            self.assertEqual(config.read_text(encoding="utf-8"), "{broken")
            self.assertEqual(backup.read_text(encoding="utf-8"), "last good backup")
            parsed = simple_recorder._parse_meeting_markdown(note)
            self.assertEqual(parsed["participants"], ["Erika Mustermann"])
            self.assertEqual(parsed["summary"], "New summary")

    def test_a_missing_config_is_not_created(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            config = Path(tmp) / "config.json"
            self._reprocess(tmp, note, [_profile("Dana", "m1")], during=config.unlink)
            self.assertFalse(config.exists())
            self.assertEqual(simple_recorder._parse_meeting_markdown(note)["summary"], "New summary")

    def test_a_reply_without_a_summary_heading_leaves_my_notes_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            note.write_text(_NOTE + "\n## User Notes\n\nmine\n", encoding="utf-8")
            self._reprocess(tmp, note, [_profile("Dana", "m1")], streamed="## Key Points\n\n- One\n")
            parsed = simple_recorder._parse_meeting_markdown(note)
            self.assertEqual(parsed["participants"], ["Dana"])
            self.assertEqual(simple_recorder._read_existing_user_notes(note), "mine")

    def test_the_note_is_written_once(self):
        # A second write would undo My notes saved by the app in between.
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            real, written = simple_recorder._atomic_write_text, []

            def write(path, text, *args, **kwargs):
                real(path, text, *args, **kwargs)
                if Path(path) == note:
                    written.append(text)
                    note.write_text(text + "\n\n## User Notes\n\ntyped meanwhile\n", encoding="utf-8")

            with mock.patch.object(simple_recorder, "_atomic_write_text", new=write):
                self._reprocess(tmp, note, [_profile("Dana", "m1")])
            self.assertEqual(len(written), 1)
            self.assertIn("## Participants\n\nDana\n\n## Transcript", written[0])
            self.assertEqual(simple_recorder._read_existing_user_notes(note), "typed meanwhile")

    def test_a_json_note_of_the_same_meeting_is_left_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            other = Path(tmp) / "m1_summary.json"
            other.write_text(json.dumps({"participants": ["Old A", "Old B"]}), encoding="utf-8")
            self._reprocess(tmp, note, [_profile("Dana", "m1")])
            self.assertEqual(simple_recorder._parse_meeting_markdown(note)["participants"], ["Dana"])
            self.assertEqual(json.loads(other.read_text(encoding="utf-8"))["participants"], ["Old A", "Old B"])

    def test_participants_in_my_notes_are_the_users(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = self._markdown_note(tmp)
            note.write_text(_NOTE + "\n## User Notes\n\nmine\n\n## Participants\n\nmy list\n", encoding="utf-8")
            self._reprocess(tmp, note, [_profile("Dana", "m1")])
            self.assertTrue(note.read_text(encoding="utf-8").rstrip().endswith("mine\n\n## Participants\n\nmy list"))

    @unittest.skipIf(sys.platform == "win32", "POSIX file modes")
    def test_the_note_keeps_its_file_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            # 0600 is also the temp file's own mode, so check a second one.
            for mode in (0o600, 0o640):
                with self.subTest(mode=oct(mode)):
                    note = self._markdown_note(tmp)
                    note.chmod(mode)
                    self._reprocess(tmp, note, [_profile("Dana", "m1")])
                    self.assertEqual(note.stat().st_mode & 0o777, mode)


if __name__ == "__main__":
    unittest.main()
