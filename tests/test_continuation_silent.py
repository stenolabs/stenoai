"""A continued recording in which nobody spoke.

process-streaming --append-to adds nothing to the note it continues but the
notes typed meanwhile and exits
non-zero, and says so on its own line: the run is done with that recording,
so the app drops its "waits for processing" marker
(app/pending-recordings.js) instead of showing it as a note of its own at the
next launch.
"""

import tempfile
import unittest
from pathlib import Path
from unittest import mock


_NOTE = '---\ntitle: "Weekly"\n---\n\n## Transcript\n\nhello\n'


class SilentContinuationTests(unittest.TestCase):
    def _run(self, transcript_data, typed=None, note_text=None, expected=None):
        from click.testing import CliRunner
        import simple_recorder
        from simple_recorder import MeetingPipeline

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        audio = root / "sysaudio-2-Weekly.webm"
        audio.write_bytes(b"synthetic audio fixture")
        note = root / "sysaudio-1-Weekly_summary.md"
        original = note_text or _NOTE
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
            args = [str(audio), "--name", "Weekly", "--append-to", str(note)]
            if typed is not None:
                if typed:
                    (root / "typed.txt").write_text(typed, encoding="utf-8")
                args += ["--notes", str(root / "typed.txt")]
            result = CliRunner().invoke(simple_recorder.process_streaming, args)
        self.assertEqual(note.read_text(encoding="utf-8"), expected or original)
        return result

    def test_silence_says_so_on_its_own_line(self):
        from simple_recorder import _SILENCE_SENTINEL

        for text in ("", "   ", _SILENCE_SENTINEL):
            with self.subTest(text=text):
                result = self._run({"transcript_text": text, "duration_seconds": 3})
                self.assertEqual(result.exit_code, 1, result.output)
                self.assertRegex(result.output, r"(?m)^CONTINUATION_SILENT$")

    def test_a_recording_without_audio_is_not_appended_as_text(self):
        # Stopped at once: the "transcript" is the transcriber's message.
        result = self._run({"transcript_text": "Audio file too small or empty", "audio_too_small": True})
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertRegex(result.output, r"(?m)^CONTINUATION_SILENT$")

    def test_typed_notes_start_my_notes_when_there_is_none(self):
        result = self._run({"transcript_text": ""}, typed="Call Dana\n\n## Transcript\n",
                           expected=_NOTE + "\n## User Notes\n\nCall Dana\n\n### Transcript\n")
        self.assertRegex(result.output, r"(?m)^CONTINUATION_SILENT$")

    def test_typed_notes_that_cannot_be_stored_keep_the_marker(self):
        # The marker holds the notes, so the next launch can still show them.
        result = self._run({"transcript_text": ""}, typed="Call Dana",
                           note_text='---\ntitle: "Weekly"\n\n## Transcript\n\nhello\n')
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertNotIn("CONTINUATION_SILENT", result.output)

    def test_typed_notes_that_cannot_be_read_keep_the_marker(self):
        result = self._run({"transcript_text": ""}, typed="")
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertNotIn("CONTINUATION_SILENT", result.output)

    def test_a_failed_transcription_is_not_silence(self):
        # Its recording is still worth another try, so its marker stays.
        result = self._run({"transcription_failed": True, "error": "boom"})
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertIn("Transcription failed (audio preserved)", result.output)
        self.assertNotIn("CONTINUATION_SILENT", result.output)


if __name__ == "__main__":
    unittest.main()
