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
from pathlib import Path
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



LONG_TRANSCRIPT = " ".join(f"word{i}" for i in range(100))


def _backups(meeting):
    return sorted(Path(meeting.tmp).rglob("*.bak-*"))


class _Saying(FakeTranscriber):
    """Hears ``texts[stem]`` instead of the usual fresh words."""

    def __init__(self, texts):
        super().__init__()
        self.texts = texts

    def transcribe_diarised(self, audio_path, language="en"):
        result = super().transcribe_diarised(audio_path, language)
        result["text"] = self.texts.get(Path(audio_path).stem, result["text"])
        return result


class MuchShorterRetranscriptionTests(unittest.TestCase):
    """A fragment with a failed summary does not replace a real transcript."""

    def _meeting(self, tmp, old_transcript):
        meeting = _Meeting(tmp)
        note = meeting.output / "mtg001_summary.md"
        note.write_text(
            note.read_text(encoding="utf-8").replace(
                "The release is scheduled for Friday.", old_transcript),
            encoding="utf-8")
        return meeting, note

    def _snapshot(self, meeting):
        return {p: p.read_text(encoding="utf-8") for p in (
            meeting.output / "mtg001_summary.md",
            meeting.transcripts / "mtg001_transcript.txt",
            meeting.output / "mtg001_speakers.json")}

    def test_a_fragment_keeps_the_note_as_it_was(self):
        for heard in ("Yes, okay.", "Thank you."):
            with self.subTest(heard=heard), tempfile.TemporaryDirectory() as tmp:
                meeting, _ = self._meeting(tmp, LONG_TRANSCRIPT)
                before = self._snapshot(meeting)
                result = _run(meeting, transcriber=_Saying({"mtg001": heard}))
                self.assertEqual(result.exit_code, 1, result.output)
                self.assertIn("STREAM_ERROR:No route to host", result.output)
                self.assertEqual(self._snapshot(meeting), before)
                # Nothing was replaced, so no safety copy is left either.
                self.assertEqual(_backups(meeting), [])

    def test_a_copy_of_a_file_changed_meanwhile_stays(self):
        from tests.test_reprocess_keeps_meeting_on_failure import _failing_summarizer
        with tempfile.TemporaryDirectory() as tmp:
            meeting, note = self._meeting(tmp, LONG_TRANSCRIPT)
            unedited = note.read_text(encoding="utf-8")
            summarizer = _failing_summarizer()
            failing = summarizer.summarize_transcript_streaming.side_effect

            def edited_then_failing(*args, **kwargs):
                # The user edits the note while its summary is written.
                note.write_text(note.read_text(encoding="utf-8") + "\nEdited.\n", encoding="utf-8")
                yield from failing(*args, **kwargs)

            summarizer.summarize_transcript_streaming.side_effect = edited_then_failing
            result = _run(meeting, summarizer=summarizer, transcriber=_Saying({"mtg001": "Yes, okay."}))
            self.assertEqual(result.exit_code, 1, result.output)
            kept = _backups(meeting)
            self.assertEqual([p.name.split(".bak-")[0] for p in kept], ["mtg001_summary.md"])
            self.assertEqual(kept[0].read_text(encoding="utf-8"), unedited)

    # 21 letters and digits. "[00:00] [Speaker 1] Yes, okay." has 19 with its
    # labels, which is more than half, and 7 without them, which is not.
    SHORT_OLD = "Yes okay that works for me"

    def test_a_fragment_with_labels_is_compared_without_them(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting, _ = self._meeting(tmp, self.SHORT_OLD)
            before = self._snapshot(meeting)
            result = _run(meeting, transcriber=_Saying({"mtg001": "[00:00] [Speaker 1] Yes, okay."}))
            self.assertEqual(result.exit_code, 1, result.output)
            self.assertEqual(self._snapshot(meeting), before)

    def test_labelled_words_of_at_least_half_the_length_are_saved(self):
        # 16 letters and digits without the labels: not much shorter than 21.
        heard = "[00:00] [Speaker 1] Yes okay that works"
        with tempfile.TemporaryDirectory() as tmp:
            meeting, note = self._meeting(tmp, self.SHORT_OLD)
            result = _run(meeting, transcriber=_Saying({"mtg001": heard}))
            self.assertEqual(result.exit_code, 1, result.output)
            text = note.read_text(encoding="utf-8")
            self.assertIn("Yes okay that works", text)
            self.assertNotIn("works for me", text)
            self.assertIn("notes_stale: true", text)

    def test_separators_and_silent_parts_are_not_speech(self):
        old = (f"{simple_recorder._SILENCE_SENTINEL}\n\n--- Resumed 10:30 ---\n\nYes.")
        self.assertFalse(simple_recorder._much_shorter_than("Yes, okay.", old))
        # Without a separator between them too.
        self.assertFalse(simple_recorder._much_shorter_than(
            "Yes, okay.", f"{simple_recorder._SILENCE_SENTINEL}\n\nYes."))
        self.assertTrue(simple_recorder._much_shorter_than(
            f"{simple_recorder._SILENCE_SENTINEL}\nYes.", LONG_TRANSCRIPT))

    def test_a_transcript_of_about_the_same_length_is_saved(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting, note = self._meeting(tmp, LONG_TRANSCRIPT)
            heard = " ".join(f"term{i}" for i in range(100))
            result = _run(meeting, transcriber=_Saying({"mtg001": heard}))
            self.assertEqual(result.exit_code, 1, result.output)
            text = note.read_text(encoding="utf-8")
            self.assertIn("term99", text)
            self.assertIn("notes_stale: true", text)
            # A saved re-transcription keeps its safety copies, one per file.
            self.assertEqual(sorted(p.name.split(".bak-")[0] for p in _backups(meeting)),
                             sorted(p.name for p in self._snapshot(meeting)))

    def test_a_fragment_replaces_an_empty_transcript(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = meeting.output / "mtg001_summary.md"
            note.write_text(UNTRANSCRIBED, encoding="utf-8")
            result = _run(meeting, transcriber=_Saying({"mtg001": "Yes, okay."}))
            self.assertEqual(result.exit_code, 1, result.output)
            self.assertIn("Yes, okay.", note.read_text(encoding="utf-8"))

    # A note whose transcription failed, as _handle_transcription_failure
    # writes it: the message under Summary, the live text (if any) under
    # Transcript.
    FAILED = (
        "---\ntitle: \"Note\"\ndate: \"2026-07-17T10:00:00\"\ntranscription_failed: true\n"
        "reprocessable: true\nerror: \"synthetic engine crash\"\n---\n\n## Summary\n\n"
        "Transcription failed, so no notes were generated for this recording. "
        "Your audio was preserved (not deleted), so nothing was lost.\n"
    )

    def test_a_fragment_keeps_the_live_text_of_a_failed_transcription(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = meeting.output / "mtg001_summary.md"
            note.write_text(self.FAILED + f"\n## Transcript\n\n{LONG_TRANSCRIPT}\n", encoding="utf-8")
            before = self._snapshot(meeting)
            result = _run(meeting, transcriber=_Saying({"mtg001": "Yes, okay."}))
            self.assertEqual(result.exit_code, 1, result.output)
            self.assertEqual(self._snapshot(meeting), before)

    def test_a_fragment_replaces_a_failed_transcription_without_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            note = meeting.output / "mtg001_summary.md"
            note.write_text(self.FAILED, encoding="utf-8")
            result = _run(meeting, transcriber=_Saying({"mtg001": "Yes, okay."}))
            self.assertEqual(result.exit_code, 1, result.output)
            text = note.read_text(encoding="utf-8")
            self.assertIn("Yes, okay.", text)
            self.assertNotIn("Transcription failed", text)
            self.assertNotIn("transcription_failed", text)

    def test_a_fragment_with_working_notes_is_saved_as_before(self):
        from tests.test_reprocess_keeps_meeting_on_failure import _working_summarizer
        with tempfile.TemporaryDirectory() as tmp:
            meeting, note = self._meeting(tmp, LONG_TRANSCRIPT)
            result = _run(meeting, summarizer=_working_summarizer(),
                          transcriber=_Saying({"mtg001": "Yes, okay."}))
            self.assertEqual(result.exit_code, 0, result.output)
            self.assertIn("Yes, okay.", note.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
