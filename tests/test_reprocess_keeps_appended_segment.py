"""A segment appended while a note is being regenerated must stay in the note.

`reprocess` reads the note, streams a summary for seconds to minutes and then
rewrites the note. A continued recording can be appended in between, and its
audio is usually deleted right after, so the note is the only place left with
those words. These run the real command and the real append.
"""

import json
import tempfile
import unittest
from unittest import mock

import simple_recorder
from tests.test_reprocess_keeps_meeting_on_failure import FakeTranscriber, _Meeting


def _summarizer(while_streaming):
    fake = mock.MagicMock()
    fake.model_name = "synthetic-model"

    def stream(*_args, **_kwargs):
        yield "## Summary\n\n"
        while_streaming()
        yield "A fresh summary.\n"

    fake.summarize_transcript_streaming.side_effect = stream
    fake.generate_title.return_value = "Synthetic title"
    return fake


class ReprocessKeepsAppendedSegmentTests(unittest.TestCase):
    def _reprocess(self, meeting, note, while_streaming, *flags):
        result = meeting.run(simple_recorder.reprocess, [str(note), *flags],
                             FakeTranscriber(), _summarizer(while_streaming))
        self.assertEqual(result.exit_code, 0, result.output)
        return result

    def _append(self, note, words="Words from the new part.", stem="mtg009"):
        return lambda: simple_recorder._append_segment_to_note(
            note, words, 30, recording_stem=stem, notes_text="Typed meanwhile.")

    def test_generate_notes_keeps_the_segment_and_marks_the_note_stale(self):
        for continued in (False, True):
            with self.subTest(continued=continued), tempfile.TemporaryDirectory() as tmp:
                meeting = _Meeting(tmp, continued=continued)
                note = meeting.output / "mtg001_summary.md"
                self._reprocess(meeting, note, self._append(note))
                data = simple_recorder._parse_meeting_markdown(note)
                self.assertIn("A fresh summary.", note.read_text())
                self.assertIn("scheduled for Friday.", data["transcript"])
                self.assertEqual(data["transcript"].count("Words from the new part."), 1)
                self.assertEqual(data["continued_recordings"],
                                 (["mtg002"] if continued else []) + ["mtg009"])
                self.assertEqual(data["session_info"]["duration_seconds"], 90)
                self.assertTrue(data["session_info"]["notes_stale"])
                self.assertIn("Keep the synthetic agenda.", data["user_notes"])
                self.assertIn("Typed meanwhile.", data["user_notes"])

    def test_a_segment_saved_after_the_edits_were_read_keeps_its_typed_notes(self):
        read = simple_recorder._read_note_edits
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = meeting.output / "mtg001_summary.md"

            def read_then_append(path):
                edits = read(path)
                self._append(note)()
                return edits

            with mock.patch.object(simple_recorder, "_read_note_edits", read_then_append):
                self._reprocess(meeting, note, lambda: None)
            data = simple_recorder._parse_meeting_markdown(note)
            self.assertIn("Words from the new part.", data["transcript"])
            self.assertIn("Keep the synthetic agenda.", data["user_notes"])
            self.assertIn("Typed meanwhile.", data["user_notes"])

    def test_retranscribe_puts_the_segment_after_the_fresh_transcript(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp, continued=True)
            note = meeting.output / "mtg001_summary.md"
            self._reprocess(meeting, note, self._append(note), "--retranscribe")
            data = simple_recorder._parse_meeting_markdown(note)
            transcript = data["transcript"]
            order = [transcript.index(words) for words in (
                "fresh words from mtg001", "--- Resumed 10:30 ---", "fresh words from mtg002",
                "Words from the new part.")]
            self.assertEqual(order, sorted(order))
            self.assertNotIn("Second part.", transcript)
            self.assertEqual(len(simple_recorder._RESUMED_SEPARATOR_RE.findall(transcript)), 2)
            self.assertEqual(data["continued_recordings"], ["mtg002", "mtg009"])
            self.assertTrue(data["session_info"]["notes_stale"])

    def test_json_note_keeps_the_segment(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = meeting.output / "imported_summary.json"
            note.write_text(json.dumps({
                "session_info": {"name": "Imported", "duration_seconds": 60},
                "transcript": "Old words.", "user_notes": "Mine.",
            }))
            self._reprocess(meeting, note, self._append(note))
            data = json.loads(note.read_text())
            self.assertTrue(data["transcript"].startswith("Old words."))
            self.assertIn("Words from the new part.", data["transcript"])
            self.assertEqual(data["continued_recordings"], ["mtg009"])
            self.assertEqual(data["session_info"]["duration_seconds"], 90)
            self.assertTrue(data["session_info"]["notes_stale"])
            self.assertIn("Typed meanwhile.", data["user_notes"])

    def test_a_speaker_renamed_meanwhile_stays_renamed(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = meeting.output / "mtg001_summary.md"

            def rename():
                note.write_text(note.read_text().replace("The release", "[Anna] The release"))

            self._reprocess(meeting, note, rename)
            data = simple_recorder._parse_meeting_markdown(note)
            self.assertIn("[Anna] The release", data["transcript"])
            self.assertFalse(data["session_info"].get("notes_stale"))

    def _json_note(self, meeting, **extra):
        note = meeting.output / "imported_summary.json"
        note.write_text(json.dumps({
            "session_info": {"name": "Imported", "duration_seconds": 60},
            "transcript": "Old words.", "user_notes": "Mine.", **extra,
        }))
        return note

    def test_json_note_keeps_its_speakers(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = self._json_note(
                meeting, is_diarised=True, diarised_text="[00:01] [Speaker 2] Old words.")

            def rename_and_append():
                note.write_text(note.read_text().replace("[Speaker 2]", "[Anna]"))
                self._append(note)()

            self._reprocess(meeting, note, rename_and_append)
            data = json.loads(note.read_text())
            self.assertTrue(data["diarised_text"].startswith("[00:01] [Anna] Old words."))
            self.assertIn("Words from the new part.", data["diarised_text"])
            self.assertTrue(data["transcript"].startswith("Old words."))
            self.assertTrue(data["is_diarised"])

    def test_json_note_keeps_what_the_user_changed_meanwhile(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = self._json_note(
                meeting, is_diarised=True, diarised_text="[00:01] [Speaker 2] Old words.")

            def edit():
                note.write_text(note.read_text().replace("[Speaker 2]", "[Anna]"))
                # A continuation nobody spoke in only adds its typed notes.
                simple_recorder._append_typed_notes(note, "Typed meanwhile.")

            self._reprocess(meeting, note, edit)
            data = json.loads(note.read_text())
            self.assertIn("[Anna]", data["diarised_text"])
            self.assertIn("Mine.", data["user_notes"])
            self.assertIn("Typed meanwhile.", data["user_notes"])
            self.assertFalse(data["session_info"].get("notes_stale"))

    def test_a_segment_joins_a_note_whose_transcription_failed(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = meeting.output / "mtg001_summary.md"
            note.write_text(
                "---\ntitle: \"Failed\"\nduration_seconds: 60\ntranscription_failed: true\n---\n\n"
                "## Summary\n\nTranscription failed.\n\n## User Notes\n\nMine.\n")
            self._reprocess(meeting, note, self._append(note), "--retranscribe")
            data = simple_recorder._parse_meeting_markdown(note)
            self.assertIn("fresh words from mtg001", data["transcript"])
            self.assertIn("Words from the new part.", data["transcript"])
            self.assertIn("Mine.", data["user_notes"])
            self.assertTrue(data["session_info"]["notes_stale"])

    def test_only_the_labels_of_a_line_do_not_count_as_words(self):
        words = simple_recorder._without_labels
        self.assertEqual(words("[00:01] [Speaker 2] Done [by Monday]."), words("[00:01] [Anna] Done [by Monday]."))
        self.assertNotEqual(words("[00:01] [Anna] Done [by Monday]."), words("[00:01] [Anna] Done [by Friday]."))

    def test_a_transcript_replaced_meanwhile_leaves_the_note_stale(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = meeting.output / "mtg001_summary.md"

            def replace():
                note.write_text(note.read_text().replace("The release", "Our big release"))

            self._reprocess(meeting, note, replace)
            data = simple_recorder._parse_meeting_markdown(note)
            self.assertIn("Our big release", data["transcript"])
            self.assertTrue(data["session_info"]["notes_stale"])

    def test_a_gap_found_or_filled_meanwhile_is_taken_over(self):
        gap = "transcript_gaps: true\n"
        for found in (True, False):
            with self.subTest(found=found), tempfile.TemporaryDirectory() as tmp:
                meeting = _Meeting(tmp)
                note = meeting.output / "mtg001_summary.md"
                without = note.read_text()
                marked = without.replace("---\n", "---\n" + gap, 1)
                note.write_text(without if found else marked)
                self._reprocess(meeting, note, lambda: note.write_text(marked if found else without))
                self.assertEqual(gap in note.read_text(), found)

    def test_nothing_appended_clears_the_stale_flag_as_before(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = meeting.output / "mtg001_summary.md"
            self._append(note)()
            self._reprocess(meeting, note, lambda: None)
            data = simple_recorder._parse_meeting_markdown(note)
            self.assertFalse(data["session_info"].get("notes_stale"))
            self.assertIn("Words from the new part.", data["transcript"])


if __name__ == "__main__":
    unittest.main()
