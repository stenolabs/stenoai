"""My notes the user cleared on a waiting recording's note stay cleared.

process-streaming gets the notes typed during the recording with --notes. Once
the placeholder note was written with them (--notes-on-note), a placeholder
without notes means the user cleared them. Without that, or when it cannot be
read, the typed notes are kept.
"""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SUMMARY = "## Summary\nFINAL summary.\n\n## Key Points\n- final\n"
TYPED = "Ask Dana"


def _note(notes=None):
    text = (
        '---\ntitle: "Weekly"\nis_live_transcript: true\nprocessing: true\n'
        "notes_generated: false\n---\n\n## Transcript\n\nLet's review the budget.\n"
    )
    return text + (f"\n## User Notes\n\n{notes}\n" if notes else "")


class ClearedNotesTests(unittest.TestCase):
    def _run(self, placeholder, *, on_note=True, during=None, early=False, batch_text="Let's review the budget."):
        """Returns the notes each summary prompt got, and the saved My notes."""
        from click.testing import CliRunner
        import simple_recorder
        from simple_recorder import MeetingPipeline

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        audio = root / "meeting.wav"
        audio.write_bytes(b"synthetic audio fixture")
        typed = root / "typed.txt"
        typed.write_text(TYPED, encoding="utf-8")
        live = root / "live.json"
        live.write_text(json.dumps("Let's review the budget."), encoding="utf-8")
        note = root / "meeting_summary.md"
        if placeholder is not None:
            note.write_bytes(placeholder if isinstance(placeholder, bytes) else placeholder.encode())

        recorder = MeetingPipeline.__new__(MeetingPipeline)
        recorder.output_dir = root
        recorder.transcripts_dir = root / "transcripts"
        recorder.transcripts_dir.mkdir()
        recorder.summarizer = mock.Mock()
        recorder.summarizer.generate_title.return_value = "Budget sync"

        async def _transcribe(_audio, _name):
            if during:
                note.write_text(during(note.read_text(encoding="utf-8")), encoding="utf-8")
            return {
                "transcript_text": batch_text, "diarised_text": None,
                "is_diarised": False, "duration_seconds": 10, "detected_language": "en",
            }

        recorder.transcribe_audio = _transcribe
        config = mock.Mock()
        config.get_language.return_value = "en"
        config.get_auto_summarize_enabled.return_value = True
        config.get_keep_recordings.return_value = True
        prompts = []

        def _stream(_summarizer, _text, _minutes, _language, notes, **_kwargs):
            prompts.append(notes)
            return SUMMARY, None

        args = [str(audio), "--name", "Weekly", "--notes", str(typed)]
        if on_note:
            args.append("--notes-on-note")
        if early:
            args += ["--live-transcript", str(live), "--early-summary"]
        with (
            mock.patch.dict("os.environ", {"STENOAI_USER_DATA_DIR": tmp.name}),
            mock.patch("simple_recorder.MeetingPipeline", return_value=recorder),
            mock.patch("src.config.get_config", return_value=config),
            mock.patch("simple_recorder.generate_default_template_report"),
            mock.patch("simple_recorder._stream_summary_markdown", side_effect=_stream),
        ):
            result = CliRunner().invoke(simple_recorder.process_streaming, args)
        self.assertEqual(result.exit_code, 0, result.output + repr(result.exception))
        return prompts, simple_recorder._parse_meeting_markdown(note)["user_notes"]

    def test_notes_cleared_before_the_run_stay_cleared(self):
        prompts, saved = self._run(_note())
        self.assertEqual((prompts, saved), ([None], None))

    def test_notes_cleared_during_the_transcription_do_not_reach_the_summary(self):
        prompts, saved = self._run(_note(TYPED), during=lambda _md: _note())
        self.assertEqual((prompts, saved), ([None], None))

    def test_notes_cleared_on_the_early_note_stay_cleared(self):
        prompts, saved = self._run(
            None, on_note=False, early=True,
            during=lambda md: md.split("## User Notes")[0],
        )
        self.assertEqual((prompts, saved), ([TYPED, None], None))

    def test_an_early_summary_made_with_cleared_notes_is_not_kept(self):
        # The batch pass hears nothing, so the live transcript stands in.
        from simple_recorder import _SILENCE_SENTINEL
        for during, prompts_wanted, saved_wanted in (
            (lambda _md: _note(), [TYPED, None], None),
            (lambda md: md, [TYPED], TYPED),
        ):
            with self.subTest(saved=saved_wanted):
                prompts, saved = self._run(_note(TYPED), early=True, during=during, batch_text=_SILENCE_SENTINEL)
                self.assertEqual((prompts, saved), (prompts_wanted, saved_wanted))

    def test_a_placeholder_that_never_had_the_notes_keeps_them(self):
        prompts, saved = self._run(_note(), on_note=False)
        self.assertEqual((prompts, saved), ([TYPED], TYPED))

    def test_a_missing_or_unreadable_placeholder_keeps_the_notes(self):
        for placeholder in (None, b"", b"\xff\xfe broken"):
            with self.subTest(placeholder=placeholder):
                prompts, saved = self._run(placeholder)
                self.assertEqual((prompts, saved), ([TYPED], TYPED))


if __name__ == "__main__":
    unittest.main()
