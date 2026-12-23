"""Every Python reader and writer agrees on where My notes starts."""
import importlib.util
import tempfile
import unittest
from pathlib import Path

import simple_recorder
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

    def test_confirmed_speakers_go_into_a_note_without_a_summary(self):
        self.note.write_text(
            "---\ntitle: T\n---\n\n## Transcript\n\nHello\n\n## User Notes\n\n" + _MINE + "\n", encoding="utf-8")
        for names in (["Dana"], ["Dana", "Alex"]):
            simple_recorder._update_summary_participants(self.note.parent, "m1", names)
            parsed = simple_recorder._parse_meeting_markdown(self.note)
            self.assertEqual(parsed["participants"], names)
            self.assertEqual(parsed["user_notes"], _MINE)

    def test_agent_skill_reader(self):
        spec = importlib.util.spec_from_file_location("steno_skill", _STENO)
        steno = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(steno)
        sections = steno.parse_sections(_NOTE.split("---\n", 2)[2])
        self.assertEqual((sections["Transcript"], sections["User Notes"]), ("Hello", _MINE))


if __name__ == "__main__":
    unittest.main()
