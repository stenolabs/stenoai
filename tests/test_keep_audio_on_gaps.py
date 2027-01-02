"""The recording survives when the batch transcript is missing part of it.

The onnx Parakeet backend skips a window whose recognize() raises and reports
how much of the audio the usable windows read (``window_coverage``). Above
the fallback threshold such a transcript stands as the note's transcript, so
the skipped words exist only in the recording. These tests pin that the
recording is then kept even with keep_recordings off, and that a complete or
unreported coverage still cleans up as before.
"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from simple_recorder import _SILENCE_SENTINEL, _batch_has_gaps, _parse_meeting_markdown
from src.live_snapshot import LIVE_SNAPSHOT_FORMAT


def build_snapshot(**extra):
    return json.dumps({"format": LIVE_SNAPSHOT_FORMAT, "segments": [], **extra})


class BatchHasGapsTests(unittest.TestCase):
    def test_partial_coverage_is_a_gap(self):
        self.assertTrue(_batch_has_gaps({"window_coverage": 0.75}))
        self.assertTrue(_batch_has_gaps({"window_coverage": 0.999}))

    def test_audio_the_provider_heard_nothing_in_is_a_gap(self):
        self.assertTrue(_batch_has_gaps({"unheard_audio": True, "window_coverage": None}))
        self.assertFalse(_batch_has_gaps({"unheard_audio": False}))

    def test_full_or_unknown_coverage_is_not(self):
        self.assertFalse(_batch_has_gaps({"window_coverage": 1.0}))
        self.assertFalse(_batch_has_gaps({"window_coverage": None}))
        self.assertFalse(_batch_has_gaps({}))
        self.assertFalse(_batch_has_gaps(None))
        self.assertFalse(_batch_has_gaps({"window_coverage": "n/a"}))


class ProcessStreamingKeepsAudioTests(unittest.TestCase):
    """process-streaming with the ASR and the LLM mocked, keep_recordings off."""

    def _run(self, coverage, *, auto_summarize=True, text=None, live=None):
        from click.testing import CliRunner
        import simple_recorder
        from simple_recorder import MeetingPipeline

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        audio = root / "meeting.wav"
        audio.write_bytes(b"synthetic audio fixture")

        recorder = MeetingPipeline.__new__(MeetingPipeline)
        recorder.output_dir = root
        recorder.transcripts_dir = root / "transcripts"
        recorder.transcripts_dir.mkdir()
        recorder.summarizer = mock.Mock()
        recorder.summarizer.summarize_transcript_streaming.side_effect = (
            lambda *_a, **_k: iter(["## Summary\n\nBudget reviewed."])
        )
        recorder.summarizer.generate_title.return_value = "Budget sync"

        async def _transcribe(_audio, _name):
            return {
                "transcript_text": text or "Let's review the budget. Q3 came in under plan.",
                "diarised_text": None,
                "is_diarised": False,
                "duration_seconds": 80,
                "window_coverage": coverage,
            }

        recorder.transcribe_audio = _transcribe
        config = mock.Mock()
        config.get_language.return_value = "en"
        config.get_auto_summarize_enabled.return_value = auto_summarize
        config.get_keep_recordings.return_value = False
        args = [str(audio), "--name", "Note"]
        if live is not None:
            snapshot = root / "live.txt"
            snapshot.write_text(live, encoding="utf-8")
            args += ["--live-transcript", str(snapshot), "--early-summary"]
        with (
            mock.patch.dict("os.environ", {"STENOAI_USER_DATA_DIR": tmp.name}),
            mock.patch("simple_recorder.MeetingPipeline", return_value=recorder),
            mock.patch("src.config.get_config", return_value=config),
            mock.patch("simple_recorder.generate_default_template_report"),
        ):
            result = CliRunner().invoke(simple_recorder.process_streaming, args)
        self.assertEqual(result.exit_code, 0, result.output + repr(result.exception))
        self.assertIn("SAVED:", result.output)
        self.assertNotIn("EARLY_S", result.output)
        # The note says so, unless it holds the complete live text instead.
        note = _parse_meeting_markdown(root / "meeting_summary.md")
        self.assertEqual(bool(note["session_info"].get("transcript_gaps")), audio.exists())
        return audio.exists()

    def test_recording_is_kept_when_windows_were_skipped(self):
        self.assertTrue(self._run(0.75))

    def test_recording_is_kept_when_the_summary_is_skipped_too(self):
        self.assertTrue(self._run(0.75, auto_summarize=False))

    def test_complete_transcript_still_cleans_up(self):
        self.assertFalse(self._run(1.0))
        self.assertFalse(self._run(1.0, auto_summarize=False))

    def test_recording_is_kept_when_only_the_live_model_heard_somebody(self):
        silent = {"text": _SILENCE_SENTINEL, "live": build_snapshot(heard=True)}
        self.assertTrue(self._run(1.0, **silent))
        self.assertTrue(self._run(1.0, auto_summarize=False, **silent))

    def test_live_speech_does_not_matter_with_a_transcript(self):
        self.assertFalse(self._run(1.0, live=build_snapshot(heard=True)))

    def test_silence_without_live_speech_still_cleans_up(self):
        self.assertFalse(self._run(1.0, text=_SILENCE_SENTINEL, live=build_snapshot()))

    def test_unreported_coverage_still_cleans_up(self):
        self.assertFalse(self._run(None))


if __name__ == "__main__":
    unittest.main()
