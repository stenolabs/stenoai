"""Every Python reader and writer agrees on where My notes starts."""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

import simple_recorder
from src.note_sections import my_notes_text
from src.report_store import read_meeting

_STENO = Path(__file__).parent.parent / "skills" / "steno" / "scripts" / "steno.py"

# The model wrote its own "## User Notes"; the user has headings in My notes.
_MINE = "mine\n\n## Transcript\n\nnot the transcript\n\n## Participants\n\nMe"
_NOTE = (
    "---\ntitle: T\nduration_seconds: 60\n---\n\n## Summary\n\nBody\n\n## User Notes\n\nmade up\n\n"
    "## Transcript\n\nHello\n\n## User Notes\n\n" + _MINE + "\n"
)


class MyNotesTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.note = Path(tmp.name) / "m1_summary.md"
        self.note.write_text(_NOTE, encoding="utf-8")

    def test_readers(self):
        self.assertEqual(simple_recorder._read_existing_user_notes(self.note), _MINE)
        meeting = read_meeting(self.note)
        self.assertEqual((meeting["transcript"], meeting["notes"]), ("Hello", _MINE))

    def test_continue_recording_appends_to_the_transcript(self):
        simple_recorder._append_segment_to_note(self.note, "More words", 30, "rec2")
        parsed = simple_recorder._parse_meeting_markdown(self.note)
        self.assertTrue(parsed["transcript"].startswith("Hello"))
        self.assertTrue(parsed["transcript"].endswith("More words"))
        self.assertEqual(parsed["user_notes"], _MINE)

    def test_headings_in_the_frontmatter_do_not_count(self):
        comments = "# hand-written\n## Transcript\n## User Notes\n"
        self.note.write_text(
            f"---\ntitle: T\n{comments}duration_seconds: 60\n---\n\n## Transcript\n\nHello\n", encoding="utf-8")
        self.assertIsNone(simple_recorder._read_existing_user_notes(self.note))
        simple_recorder._append_segment_to_note(self.note, "More words", 30, "rec2")
        raw = self.note.read_text(encoding="utf-8")
        self.assertIn(comments, raw)
        self.assertTrue(raw.rstrip().endswith("More words"))
        for names in (["Sam"], ["Dana"]):
            simple_recorder._update_summary_participants(self.note.parent, "m1", names)
            self.assertIn(comments, self.note.read_text(encoding="utf-8"))
            self.assertEqual(simple_recorder._parse_meeting_markdown(self.note)["participants"], names)

    def test_a_transcript_heading_in_another_spelling(self):
        self.note.write_text(_NOTE.replace("## Transcript", "## transcript", 1), encoding="utf-8")
        self.assertEqual(read_meeting(self.note)["transcript"], "Hello")
        simple_recorder._append_segment_to_note(self.note, "More words", 30, "rec2")
        meeting = read_meeting(self.note)
        self.assertTrue(meeting["transcript"].endswith("More words"))
        self.assertEqual(meeting["notes"], _MINE)

    def test_both_sections_written_by_the_model_too(self):
        made_up = "## Transcript\n\nmade up\n\n## User Notes\n\nmade up\n\n"
        self.note.write_text(_NOTE.replace("## Transcript", made_up + "## Transcript", 1), encoding="utf-8")
        self.test_readers()
        self.test_continue_recording_appends_to_the_transcript()

    def test_section_names_in_my_notes_are_stored_one_level_down(self):
        cases = json.loads((Path(__file__).parent / "fixtures" / "my-notes-text.json").read_text(encoding="utf-8"))
        for typed, stored in cases:
            with self.subTest(typed=typed):
                self.assertEqual(my_notes_text(typed), stored)

    def test_other_white_space_after_the_hashes_starts_no_section(self):
        # The section edits need the space too: a rule of its own here would
        # let a new Participants section replace the transcript.
        self.note.write_text(
            "## User Notes\n\nmade up\n\n## Participants\n\nSam\n\n##\tTranscript\n\nHello\n\n"
            "## User Notes\n\nmine\n", encoding="utf-8")
        simple_recorder._update_summary_participants(self.note.parent, "m1", ["Dana"])
        self.assertIn("##\tTranscript\n\nHello", self.note.read_text(encoding="utf-8"))

    def test_a_heading_glued_to_the_fence_gets_its_own_line(self):
        self.note.write_text(
            '---\nfolders: ["a"]\n---## Participants\nSam\n\n## Transcript\n[00:05] [Speaker 2] Hello\n',
            encoding="utf-8")
        simple_recorder._update_summary_participants(self.note.parent, "m1", [])
        self.assertEqual(self.note.read_text(encoding="utf-8"),
                         '---\nfolders: ["a"]\n---\n## Transcript\n[00:05] [Speaker 2] Hello\n')

    def test_confirmed_speakers_go_into_a_note_without_a_summary(self):
        for transcript, mine in (("## Transcript\n\nHello\n\n", _MINE), ("", "mine\n\n## Participants\n\nMe")):
            self.note.write_text(
                f"---\ntitle: T\n---\n\n{transcript}## User Notes\n\n{mine}\n", encoding="utf-8")
            for names in (["Dana"], ["Dana", "Alex"]):
                simple_recorder._update_summary_participants(self.note.parent, "m1", names)
                parsed = simple_recorder._parse_meeting_markdown(self.note)
                self.assertEqual(parsed["participants"], names)
                self.assertEqual(parsed["user_notes"], mine)

    def test_agent_skill_reader(self):
        spec = importlib.util.spec_from_file_location("steno_skill", _STENO)
        steno = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(steno)
        sections = steno.parse_sections(_NOTE.split("---\n", 2)[2])
        self.assertEqual((sections["Transcript"], sections["User Notes"]), ("Hello", _MINE))
        lower = _NOTE.split("---\n", 2)[2].replace("## Transcript", "## transcript", 1)
        meeting = steno.Meeting.__new__(steno.Meeting)
        meeting.sections = steno.parse_sections(lower)
        meeting._notes_base, meeting.stem = self.note.parent, "m1"
        self.assertEqual(meeting.transcript(), "Hello")
        meeting.sections = {"transcript": "made up", "Transcript": ""}
        self.assertEqual(meeting.transcript(), "")
        one_line = "a\u2028## User Notes"
        self.assertEqual(steno.parse_sections("## Transcript\n" + one_line), {"Transcript": one_line})


if __name__ == "__main__":
    unittest.main()
