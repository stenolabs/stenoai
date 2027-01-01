"""Re-transcribing keeps the new transcript when the notes cannot be written.

`reprocess --retranscribe` transcribes the recording again, then writes new
notes. When the notes fail (the AI service is not set up or cannot be reached,
the model runs out of memory), the fresh transcript is saved anyway, as
process-streaming does: a note whose processing never finished has no other
way to get one, and transcribing again may have taken many minutes. The run
still reports failure with the cause. A summary the note had stays, marked
stale; a note without one stays without notes. My notes are kept.
"""

import json
import os
import tempfile
import unittest
from unittest import mock

from click.testing import CliRunner

import simple_recorder
from src import report_store
from tests.test_reprocess_keeps_meeting_on_failure import (
    FakeTranscriber,
    _failing_summarizer,
    _Meeting,
)

UNTRANSCRIBED = (
    "---\ntitle: \"Note\"\ndate: \"2026-07-17T10:00:00\"\n"
    "is_diarised: false\nis_live_transcript: false\nnotes_generated: false\n---\n\n"
    "## Transcript\n\n\n\n## User Notes\n\nTyped during the synthetic call.\n"
)


def _run(meeting, summarizer=None, construct_error=None, retranscribe=True, note="mtg001_summary.md",
         transcriber=FakeTranscriber()):
    """meeting.run, but creating the summarizer may itself fail."""
    factory = (mock.Mock(side_effect=construct_error) if construct_error
               else mock.Mock(return_value=summarizer or _failing_summarizer()))
    patches = [
        mock.patch.dict(os.environ, {"STENOAI_USER_DATA_DIR": str(meeting.tmp)}),
        mock.patch("src.config.get_config", return_value=meeting.config),
        mock.patch.object(simple_recorder, "get_config", return_value=meeting.config, create=True),
    ] + ([mock.patch.object(simple_recorder, "WhisperTranscriber", transcriber)] if transcriber else []) + [
        mock.patch("src.summarizer.OllamaSummarizer", factory),
        mock.patch.object(simple_recorder, "OllamaSummarizer", factory),
    ]
    for p in patches:
        p.start()
    try:
        args = [str(meeting.output / note)] + (["--retranscribe"] if retranscribe else [])
        return CliRunner().invoke(simple_recorder.reprocess, args)
    finally:
        for p in reversed(patches):
            p.stop()


class RetranscribeWithoutNotesTests(unittest.TestCase):
    def _assert_saved_transcript(self, meeting, result):
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertRegex(result.output, r"(?m)^STREAM_ERROR:\S")
        self.assertNotIn("STREAM_COMPLETE", result.output)
        self.assertIn("fresh words from mtg001",
                      (meeting.transcripts / "mtg001_transcript.txt").read_text())
        sidecar = json.loads((meeting.output / "mtg001_speakers.json").read_text())
        self.assertIn("SPEAKER_0", sidecar["channels"]["system"]["clusters"])

    def test_a_note_with_a_summary_keeps_it_marked_stale(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            result = _run(meeting)
            self.assertIn("STREAM_ERROR:No route to host", result.output)
            self._assert_saved_transcript(meeting, result)
            note_path = meeting.output / "mtg001_summary.md"
            note = note_path.read_text(encoding="utf-8")
            self.assertIn("Original summary must survive.", note)
            self.assertIn("fresh words from mtg001", note)
            self.assertNotIn("scheduled for Friday", note)
            self.assertIn("Keep the synthetic agenda.", note)
            self.assertIn("notes_stale: true", note)
            self.assertNotIn("notes_generated", note)
            self.assertIn('title: "Synthetic planning"', note)
            # No backup of a summary that was not replaced.
            self.assertEqual(report_store.load_sidecar(note_path).get("reports", []), [])

    def test_a_note_that_was_never_transcribed_gets_its_transcript(self):
        for construct_error in (None, ValueError("Anthropic API key is not configured")):
            with self.subTest(construct_error=construct_error), tempfile.TemporaryDirectory() as tmp:
                meeting = _Meeting(tmp)
                (meeting.output / "mtg001_summary.md").write_text(UNTRANSCRIBED, encoding="utf-8")
                result = _run(meeting, construct_error=construct_error)
                self._assert_saved_transcript(meeting, result)
                if construct_error:
                    self.assertIn("STREAM_ERROR:Anthropic API key is not configured", result.output)
                note = (meeting.output / "mtg001_summary.md").read_text(encoding="utf-8")
                self.assertIn("fresh words from mtg001", note)
                self.assertIn("notes_generated: false", note)
                self.assertNotIn("notes_stale", note)
                self.assertIn("Typed during the synthetic call.", note)
                self.assertNotIn("## Summary", note)

    def test_a_failed_transcription_note_loses_its_failure_message(self):
        failed = (
            "---\ntitle: \"Note\"\ndate: \"2026-07-17T10:00:00\"\ntranscription_failed: true\n"
            "reprocessable: true\nerror: \"synthetic engine crash\"\n---\n\n## Summary\n\n"
            "Transcription failed, so no notes were generated for this recording. "
            "Your audio was preserved (not deleted), so nothing was lost.\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            (meeting.output / "mtg001_summary.md").write_text(failed, encoding="utf-8")
            result = _run(meeting)
            self._assert_saved_transcript(meeting, result)
            note = (meeting.output / "mtg001_summary.md").read_text(encoding="utf-8")
            self.assertIn("fresh words from mtg001", note)
            self.assertIn("notes_generated: false", note)
            self.assertNotIn("Transcription failed", note)
            self.assertNotIn("transcription_failed", note)
            self.assertNotIn("notes_stale", note)

    def test_a_failed_transcription_note_keeps_a_caller_added_later(self):
        failed = (
            "---\ntitle: \"Note\"\ntranscription_failed: true\n---\n\n## Summary\n\n"
            "Transcription failed, so no notes were generated for this recording.\n\n"
            "## Participants\n\n- Synthetic Caller\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            (meeting.output / "mtg001_summary.md").write_text(failed, encoding="utf-8")
            result = _run(meeting)
            self._assert_saved_transcript(meeting, result)
            note = (meeting.output / "mtg001_summary.md").read_text(encoding="utf-8")
            self.assertIn("Synthetic Caller", note)
            self.assertNotIn("Transcription failed", note)
            self.assertIn("notes_generated: false", note)

    def test_a_note_with_an_empty_summary_and_no_flag_has_no_notes(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            (meeting.output / "mtg001_summary.md").write_text(
                "---\ntitle: \"Note\"\n---\n\n## Participants\n\n- Speaker Alpha\n\n"
                "## Transcript\n\nold words\n", encoding="utf-8")
            result = _run(meeting)
            self._assert_saved_transcript(meeting, result)
            note = (meeting.output / "mtg001_summary.md").read_text(encoding="utf-8")
            self.assertIn("notes_generated: false", note)
            self.assertNotIn("notes_stale", note)
            self.assertIn("Speaker Alpha", note)

    def test_a_json_field_removed_during_the_run_stays_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            (meeting.output / "mtg001_summary.md").unlink()
            path = meeting.output / "mtg001_summary.json"
            path.write_text(json.dumps({
                "session_info": {"name": "Synthetic planning"},
                "summary": "Original summary must survive.", "participants": [],
                "discussion_areas": [], "key_points": [],
                "action_items": ["A synthetic task"], "transcript": "old words",
            }), encoding="utf-8")
            real = FakeTranscriber()

            class EditingTranscriber(FakeTranscriber):
                def transcribe_diarised(self, audio_path, language="en"):
                    data = json.loads(path.read_text(encoding="utf-8"))
                    del data["action_items"]
                    path.write_text(json.dumps(data), encoding="utf-8")
                    return real.transcribe_diarised(audio_path, language)

            result = _run(meeting, note="mtg001_summary.json", transcriber=EditingTranscriber())
            self._assert_saved_transcript(meeting, result)
            saved = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(saved["action_items"], [])
            self.assertEqual(saved["summary"], "Original summary must survive.")

    def test_a_note_without_notes_keeps_its_participants_and_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note_text = UNTRANSCRIBED.replace(
                "## Transcript\n\n\n\n", "## Participants\n\n- Speaker Alpha\n\n## Transcript\n\nold words\n\n")
            (meeting.output / "mtg001_summary.md").write_text(note_text, encoding="utf-8")
            result = _run(meeting)
            self._assert_saved_transcript(meeting, result)
            note = (meeting.output / "mtg001_summary.md").read_text(encoding="utf-8")
            self.assertIn("Speaker Alpha", note)
            self.assertIn("notes_generated: false", note)
            self.assertNotIn("notes_stale", note)

    def test_a_summary_edited_during_the_run_is_kept(self):
        for suffix in (".md", ".json"):
            with self.subTest(suffix=suffix), tempfile.TemporaryDirectory() as tmp:
                meeting = _Meeting(tmp)
                name = "mtg001_summary" + suffix
                path = meeting.output / name
                if suffix == ".json":
                    (meeting.output / "mtg001_summary.md").unlink()
                    path.write_text(json.dumps({
                        "session_info": {"name": "Synthetic planning"},
                        "summary": "Original summary must survive.",
                        "participants": [], "discussion_areas": [], "key_points": [],
                        "action_items": [], "transcript": "The release is scheduled for Friday.",
                    }), encoding="utf-8")
                real = FakeTranscriber()

                class EditingTranscriber(FakeTranscriber):
                    def transcribe_diarised(self, audio_path, language="en"):
                        # The user corrects the summary while the recording transcribes.
                        text = path.read_text(encoding="utf-8")
                        path.write_text(text.replace("Original summary must survive.",
                                                     "Summary corrected by hand."), encoding="utf-8")
                        return real.transcribe_diarised(audio_path, language)

                with mock.patch.object(simple_recorder, "WhisperTranscriber", EditingTranscriber()):
                    result = _run(meeting, note=name, transcriber=None)
                self._assert_saved_transcript(meeting, result)
                text = path.read_text(encoding="utf-8")
                self.assertIn("Summary corrected by hand.", text)
                self.assertNotIn("Original summary must survive.", text)

    def test_a_json_note_keeps_its_fields_marked_stale(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            (meeting.output / "mtg001_summary.md").unlink()
            data = {
                "session_info": {"name": "Synthetic planning", "duration_seconds": 60},
                "summary": "Original summary must survive.",
                "participants": [], "discussion_areas": [],
                "key_points": ["A synthetic point"], "action_items": [],
                "transcript": "The release is scheduled for Friday.",
                "user_notes": "Keep the synthetic agenda.",
            }
            path = meeting.output / "mtg001_summary.json"
            path.write_text(json.dumps(data), encoding="utf-8")
            result = _run(meeting, note="mtg001_summary.json")
            self._assert_saved_transcript(meeting, result)
            saved = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(saved["summary"], "Original summary must survive.")
            self.assertEqual(saved["key_points"], ["A synthetic point"])
            self.assertIn("fresh words from mtg001", saved["transcript"])
            self.assertTrue(saved["session_info"]["notes_stale"])
            self.assertNotIn("notes_generated", saved["session_info"])
            self.assertEqual(saved["user_notes"], "Keep the synthetic agenda.")

    def test_generate_notes_without_a_summarizer_still_changes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            result = _run(meeting, construct_error=ValueError("not configured"), retranscribe=False)
            self.assertEqual(result.exit_code, 1, result.output)
            meeting.assert_untouched(self)


if __name__ == "__main__":
    unittest.main()
