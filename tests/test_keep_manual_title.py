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
             early=False, batch=BATCH, live_transcript=True,
             rename_in_title_gen=None, name="Note", keep_existing_note=False,
             note_text=None):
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
        note.write_text(
            note_text if note_text is not None else _placeholder(rename_at_stop or "Note"),
            encoding="utf-8",
        )

        recorder = MeetingPipeline.__new__(MeetingPipeline)
        recorder.output_dir = root
        recorder.transcripts_dir = root / "transcripts"
        recorder.transcripts_dir.mkdir()
        recorder.summarizer = mock.Mock()
        recorder.summarizer.summarize_transcript_streaming.side_effect = (
            lambda *_a, **_k: iter([SUMMARY])
        )
        def _rename(title):
            text = note.read_text(encoding="utf-8")
            start = text.index("title: ")
            end = text.index("\n", start)
            note.write_text(f'{text[:start]}title: "{title}"{text[end:]}', encoding="utf-8")

        def _generate_title(*_a, **_k):
            if rename_in_title_gen:
                # The user renames while the AI title is being generated.
                _rename(rename_in_title_gen)
            return "Budget sync"

        recorder.summarizer.generate_title.side_effect = _generate_title

        async def _transcribe(_audio, _name):
            if rename_during:
                _rename(rename_during)
            return dict(batch)

        recorder.transcribe_audio = _transcribe
        config = mock.Mock()
        config.get_language.return_value = "en"
        config.get_auto_summarize_enabled.return_value = auto_summarize
        config.get_keep_recordings.return_value = True
        args = [str(audio), "--name", name]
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
            if keep_existing_note:
                simple_recorder.process_streaming.callback(
                    str(audio), name, None, None, None, keep_existing_note=True,
                )
                result = None
            else:
                result = CliRunner().invoke(simple_recorder.process_streaming, args)
        if result is not None:
            self.assertEqual(result.exit_code, 0, result.output + repr(result.exception))
        title = simple_recorder._parse_meeting_markdown(note)["session_info"]["name"]
        return result, title, recorder.summarizer.generate_title

    def test_rename_during_processing_survives_the_summary_write(self):
        result, title, generate_title = self._run(rename_during="Q3 budget review")
        self.assertEqual(title, "Q3 budget review")
        generate_title.assert_not_called()
        self.assertNotIn("TITLE:", result.output)

    def test_rename_during_title_generation_wins_and_is_not_announced(self):
        result, title, _ = self._run(rename_in_title_gen="Q3 budget review")
        self.assertEqual(title, "Q3 budget review")
        self.assertNotIn("TITLE:", result.output)

    def test_rename_during_early_title_generation_wins_and_is_not_announced(self):
        result, title, _ = self._run(rename_in_title_gen="Q3 budget review", early=True)
        self.assertIn("EARLY_SAVED:", result.output)
        self.assertEqual(title, "Q3 budget review")
        self.assertNotIn("TITLE:", result.output)

    def test_full_reprocess_writes_the_title_it_was_given(self):
        # full-reprocess passes the meeting's title (a .json note wins over an
        # older .md at the same path), so a different .md title is no rename.
        _result, title, _ = self._run(
            rename_at_stop="Outdated MD", name="Actual JSON", keep_existing_note=True,
        )
        self.assertEqual(title, "Actual JSON")

    def test_rename_to_another_auto_name_is_kept(self):
        # "Meeting" matches the auto-name pattern too, but it is the user's.
        result, title, generate_title = self._run(rename_during="Meeting")
        self.assertEqual(title, "Meeting")
        generate_title.assert_not_called()

    def test_rename_survives_with_auto_summarize_off(self):
        result, title, generate_title = self._run(rename_during="Q3 budget review", auto_summarize=False)
        self.assertIn("SUMMARY_SKIPPED", result.output)
        self.assertEqual(title, "Q3 budget review")
        generate_title.assert_not_called()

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

    def test_a_rerun_over_a_finished_note_takes_the_given_name(self):
        finished = _placeholder("Old").replace("processing: true\n", "")
        _result, title, _ = self._run(note_text=finished, name="New")
        self.assertEqual(title, "New")

    def test_a_note_without_frontmatter_does_not_give_its_file_stem_as_title(self):
        result, title, generate_title = self._run(note_text="## Summary\nOld.\n")
        self.assertEqual(title, "Budget sync")
        generate_title.assert_called_once()
        self.assertIn("TITLE:Budget sync", result.output)

    def test_a_placeholder_without_a_title_does_not_give_its_file_stem(self):
        untitled = _placeholder("Note").replace('title: "Note"\n', "")
        _result, title, _ = self._run(note_text=untitled)
        self.assertEqual(title, "Budget sync")

    def test_a_title_line_without_a_colon_is_no_title(self):
        broken = _placeholder("Note").replace('title: "Note"\n', "title\n")
        _result, title, _ = self._run(note_text=broken)
        self.assertEqual(title, "Budget sync")


if __name__ == "__main__":
    unittest.main()
