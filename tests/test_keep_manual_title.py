"""A title the user gives the instant-stop placeholder survives processing.

At Stop, main writes a placeholder note with ``title: "<session name>"``
(writeInstantPlaceholderNote in app/main.js) and process-streaming rewrites it
in place minutes later. A rename made on the placeholder in between lands in
its frontmatter ``title`` (update-meeting); the rewrite must keep it, and not
spend an LLM call on a title nobody will see.
"""

import tempfile
import unittest
from pathlib import Path
from unittest import mock

SUMMARY = "## Summary\nFINAL summary.\n\n## Key Points\n- final\n"
BATCH = {
    "transcript_text": "Let's review the budget. Q3 came in under plan.",
    "diarised_text": None,
    "is_diarised": False,
    "duration_seconds": 10,
    "detected_language": "en",
}


def _placeholder(title):
    # The shape writeInstantPlaceholderNote writes.
    return (
        "---\n"
        f'title: "{title}"\n'
        'date: "2026-12-23T10:00:00.000Z"\n'
        "is_diarised: false\n"
        "is_live_transcript: true\n"
        "processing: true\n"
        "notes_generated: false\n"
        "---\n\n## Transcript\n\nLet's review the budget.\n"
    )


class KeepManualTitleTests(unittest.TestCase):
    def _run(self, *, rename_at_stop=None, rename_during=None, auto_summarize=True,
             early=False, batch=BATCH, live_transcript=True):
        from click.testing import CliRunner
        import simple_recorder
        from simple_recorder import MeetingPipeline

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        audio = root / "meeting.wav"
        audio.write_bytes(b"synthetic audio fixture")
        live = root / "live.txt"
        live.write_text("Let's review the budget.", encoding="utf-8")
        note = root / "meeting_summary.md"
        note.write_text(_placeholder(rename_at_stop or "Note"), encoding="utf-8")

        recorder = MeetingPipeline.__new__(MeetingPipeline)
        recorder.output_dir = root
        recorder.transcripts_dir = root / "transcripts"
        recorder.transcripts_dir.mkdir()
        recorder.summarizer = mock.Mock()
        recorder.summarizer.summarize_transcript_streaming.side_effect = (
            lambda *_a, **_k: iter([SUMMARY])
        )
        recorder.summarizer.generate_title.return_value = "Budget sync"

        async def _transcribe(_audio, _name):
            if rename_during:
                text = note.read_text(encoding="utf-8")
                start = text.index("title: ")
                end = text.index("\n", start)
                note.write_text(f'{text[:start]}title: "{rename_during}"{text[end:]}', encoding="utf-8")
            return dict(batch)

        recorder.transcribe_audio = _transcribe
        config = mock.Mock()
        config.get_language.return_value = "en"
        config.get_auto_summarize_enabled.return_value = auto_summarize
        config.get_keep_recordings.return_value = True
        args = [str(audio), "--name", "Note"]
        if live_transcript:
            args += ["--live-transcript", str(live)]
        if early:
            args.append("--early-summary")
        with (
            mock.patch.dict("os.environ", {"STENOAI_USER_DATA_DIR": tmp.name}),
            mock.patch("simple_recorder.MeetingPipeline", return_value=recorder),
            mock.patch("src.config.get_config", return_value=config),
            mock.patch("simple_recorder.generate_default_template_report"),
        ):
            result = CliRunner().invoke(simple_recorder.process_streaming, args)
        self.assertEqual(result.exit_code, 0, result.output + repr(result.exception))
        title = simple_recorder._parse_meeting_markdown(note)["session_info"]["name"]
        return result, title, recorder.summarizer.generate_title

    def test_rename_during_processing_survives_the_summary_write(self):
        result, title, generate_title = self._run(rename_during="Q3 budget review")
        self.assertEqual(title, "Q3 budget review")
        generate_title.assert_not_called()
        self.assertNotIn("TITLE:", result.output)

    def test_rename_survives_with_auto_summarize_off(self):
        result, title, _ = self._run(rename_during="Q3 budget review", auto_summarize=False)
        self.assertIn("SUMMARY_SKIPPED", result.output)
        self.assertEqual(title, "Q3 budget review")

    def test_rename_before_the_early_note_survives_it_and_the_refine(self):
        result, title, generate_title = self._run(rename_at_stop="Q3 budget review", early=True)
        self.assertIn("EARLY_SAVED:", result.output)
        self.assertEqual(title, "Q3 budget review")
        generate_title.assert_not_called()

    def test_rename_survives_a_transcription_failure(self):
        failed = {"transcript_text": "", "transcription_failed": True, "error": "boom"}
        # No live transcript to fall back on: the marked failed note is written.
        result, title, _ = self._run(
            rename_during="Q3 budget review", batch=failed, live_transcript=False,
        )
        self.assertIn("TRANSCRIPTION_FAILED:", result.output)
        self.assertEqual(title, "Q3 budget review")

    def test_an_untouched_placeholder_still_gets_the_ai_title(self):
        result, title, generate_title = self._run()
        self.assertEqual(title, "Budget sync")
        generate_title.assert_called_once()
        self.assertIn("TITLE:Budget sync", result.output)

    def test_an_untouched_placeholder_keeps_its_name_with_auto_summarize_off(self):
        _result, title, _ = self._run(auto_summarize=False)
        self.assertEqual(title, "Note")


if __name__ == "__main__":
    unittest.main()
