"""A continued recording in which nobody spoke.

process-streaming --append-to leaves the note it continues alone and exits
non-zero, and says so on its own line: the run is done with that recording,
so the app drops its "waits for processing" marker
(app/pending-recordings.js) instead of showing it as a note of its own at the
next launch.
"""

import tempfile
import unittest
from pathlib import Path
from unittest import mock


class SilentContinuationTests(unittest.TestCase):
    def _run(self, transcript_data):
        from click.testing import CliRunner
        import simple_recorder
        from simple_recorder import MeetingPipeline

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        audio = root / "sysaudio-2-Weekly.webm"
        audio.write_bytes(b"synthetic audio fixture")
        note = root / "sysaudio-1-Weekly_summary.md"
        original = '---\ntitle: "Weekly"\n---\n\n## Transcript\n\nhello\n'
        note.write_text(original, encoding="utf-8")

        recorder = MeetingPipeline.__new__(MeetingPipeline)
        recorder.output_dir = root
        recorder.transcripts_dir = root / "transcripts"
        recorder.transcripts_dir.mkdir()
        recorder.summarizer = mock.Mock()

        async def _transcribe(_audio, _name):
            return dict(transcript_data)

        recorder.transcribe_audio = _transcribe
        config = mock.Mock()
        config.get_language.return_value = "en"
        config.get_keep_recordings.return_value = False
        with (
            mock.patch.dict("os.environ", {"STENOAI_USER_DATA_DIR": tmp.name}),
            mock.patch("simple_recorder.MeetingPipeline", return_value=recorder),
            mock.patch("src.config.get_config", return_value=config),
        ):
            result = CliRunner().invoke(simple_recorder.process_streaming, [
                str(audio), "--name", "Weekly", "--append-to", str(note),
            ])
        self.assertEqual(note.read_text(encoding="utf-8"), original, "the note is untouched")
        return result

    def test_silence_says_so_on_its_own_line(self):
        from simple_recorder import _SILENCE_SENTINEL

        for text in ("", "   ", _SILENCE_SENTINEL):
            with self.subTest(text=text):
                result = self._run({"transcript_text": text, "duration_seconds": 3})
                self.assertEqual(result.exit_code, 1, result.output)
                self.assertRegex(result.output, r"(?m)^CONTINUATION_SILENT$")

    def test_a_failed_transcription_is_not_silence(self):
        # Its recording is still worth another try, so its marker stays.
        result = self._run({"transcription_failed": True, "error": "boom"})
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertIn("Transcription failed (audio preserved)", result.output)
        self.assertNotIn("CONTINUATION_SILENT", result.output)


if __name__ == "__main__":
    unittest.main()
