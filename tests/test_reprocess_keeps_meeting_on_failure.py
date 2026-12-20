"""A failed re-run must leave the meeting it re-runs exactly as it was.

`full-reprocess` and `reprocess --retranscribe` rebuild an existing meeting
from its recording. When the transcription or the summary fails, the note,
its transcript file and its speakers sidecar must stay byte-identical, the
command must report failure, and no new file may be left next to the old
note. These run the real commands (process-streaming included) with a fake
transcriber and summariser.
"""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from click.testing import CliRunner

import simple_recorder
from src.config import Config

NOTE = (
    "---\ntitle: \"Synthetic planning\"\ndate: \"2026-07-17T10:00:00\"\n"
    "language: en\nduration_seconds: 60\n---\n\n"
    "## Summary\n\nOriginal summary must survive.\n\n"
    "## Transcript\n\nThe release is scheduled for Friday.\n\n"
    "## User Notes\n\nKeep the synthetic agenda.\n"
)
TRANSCRIPT = "Session: mtg001\n\noriginal transcript text\n"
SIDECAR = json.dumps({"channels": {}, "transcript_lines": [{"text": "original"}]})


class FakeTranscriber:
    """Stands in for WhisperTranscriber: fails for the stems in `failing`."""

    def __init__(self, failing=()):
        self.failing = set(failing)

    def __call__(self, *args, **kwargs):
        return self

    def transcribe_diarised(self, audio_path, language="en"):
        if Path(audio_path).stem in self.failing:
            return {"text": None, "segments": [], "transcription_failed": True,
                    "error": "synthetic engine crash"}
        return {"text": f"fresh words from {Path(audio_path).stem}", "segments": [],
                "duration_seconds": 60, "is_diarised": False}


def _failing_summarizer():
    fake = mock.MagicMock()
    fake.model_name = "synthetic-model"

    def failing_stream(*args, **kwargs):
        raise ConnectionError("No route to host")
        yield  # pragma: no cover - makes this a generator

    fake.summarize_transcript_streaming.side_effect = failing_stream
    fake.generate_title.return_value = "Synthetic title"
    return fake


def _working_summarizer():
    fake = mock.MagicMock()
    fake.model_name = "synthetic-model"
    fake.summarize_transcript_streaming.side_effect = (
        lambda *a, **k: iter(["## Summary\n\nA fresh summary.\n"])
    )
    fake.generate_title.return_value = "Synthetic title"
    return fake


class _Meeting:
    def __init__(self, tmp, continued=False):
        self.tmp = Path(tmp)
        self.output = self.tmp / "output"
        self.transcripts = self.tmp / "transcripts"
        self.recordings = self.tmp / "recordings"
        for d in (self.output, self.transcripts, self.recordings):
            d.mkdir(parents=True, exist_ok=True)
        note = NOTE
        if continued:
            note = note.replace(
                "duration_seconds: 60\n",
                "duration_seconds: 60\ncontinued_recordings: [\"mtg002\"]\n",
            ).replace(
                "scheduled for Friday.\n",
                "scheduled for Friday.\n\n--- Resumed 10:30 ---\n\nSecond part.\n",
            )
        self.files = {
            self.output / "mtg001_summary.md": note,
            self.transcripts / "mtg001_transcript.txt": TRANSCRIPT,
            self.output / "mtg001_speakers.json": SIDECAR,
        }
        (self.recordings / "mtg001.wav").write_bytes(b"\x00" * 4096)
        if continued:
            self.files[self.transcripts / "mtg002_transcript.txt"] = "Session: mtg002\n\nsecond part\n"
            (self.recordings / "mtg002.wav").write_bytes(b"\x00" * 4096)
        for path, text in self.files.items():
            path.write_text(text, encoding="utf-8")
        self.config = Config(config_path=self.tmp / "config.json")
        self.config.set_keep_recordings(True)
        # Off by default: full-reprocess would then stop at a transcript-only
        # note and never reach the summariser this suite makes fail.
        self.config.set_auto_summarize_enabled(True)

    def assert_untouched(self, test):
        for path, text in self.files.items():
            test.assertEqual(path.read_text(encoding="utf-8"), text, f"{path.name} changed")
        leftovers = sorted(
            p.name for d in (self.output, self.transcripts) for p in d.iterdir()
            if p not in self.files
        )
        test.assertEqual(leftovers, [], "the failed run left files behind")

    def run(self, command, args, transcriber, summarizer=None):
        patches = [
            mock.patch.dict(os.environ, {"STENOAI_USER_DATA_DIR": str(self.tmp)}),
            mock.patch("src.config.get_config", return_value=self.config),
            mock.patch.object(simple_recorder, "get_config", return_value=self.config, create=True),
            mock.patch.object(simple_recorder, "WhisperTranscriber", transcriber),
            mock.patch("src.summarizer.OllamaSummarizer",
                       return_value=summarizer or _failing_summarizer()),
            mock.patch.object(simple_recorder, "OllamaSummarizer",
                              return_value=summarizer or _failing_summarizer()),
        ]
        for p in patches:
            p.start()
        try:
            return CliRunner().invoke(command, args)
        finally:
            for p in reversed(patches):
                p.stop()


class FullReprocessFailureTests(unittest.TestCase):
    def _json(self, output):
        lines = [ln for ln in output.splitlines() if ln.strip().startswith("{")]
        return json.loads(lines[-1]) if lines else None

    def test_failed_transcription_keeps_the_meeting_and_reports_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            result = meeting.run(simple_recorder.full_reprocess, ["mtg001"],
                                 FakeTranscriber(failing={"mtg001"}))
            self.assertNotEqual(result.exit_code, 0, result.output)
            data = self._json(result.output)
            self.assertIsNotNone(data, result.output)
            self.assertFalse(data["success"])
            self.assertIn("synthetic engine crash", data["error"])
            meeting.assert_untouched(self)

    def test_failed_summary_keeps_the_meeting_and_reports_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            result = meeting.run(simple_recorder.full_reprocess, ["mtg001"], FakeTranscriber())
            self.assertNotEqual(result.exit_code, 0, result.output)
            data = self._json(result.output)
            self.assertIsNotNone(data, result.output)
            self.assertFalse(data["success"])
            meeting.assert_untouched(self)


class SuccessStillWritesEverythingTests(unittest.TestCase):
    """The held-back writes still happen once the new note is saved."""

    def test_full_reprocess_writes_note_and_transcript(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            result = meeting.run(simple_recorder.full_reprocess, ["mtg001"],
                                 FakeTranscriber(), _working_summarizer())
            self.assertEqual(result.exit_code, 0, result.output)
            self.assertIn("A fresh summary.", (meeting.output / "mtg001_summary.md").read_text())
            self.assertIn("fresh words from mtg001",
                          (meeting.transcripts / "mtg001_transcript.txt").read_text())

    def test_retranscribe_writes_note_transcripts_and_sidecar(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp, continued=True)
            with mock.patch.object(simple_recorder, "_persist_speaker_sidecar") as persist:
                result = meeting.run(
                    simple_recorder.reprocess,
                    [str(meeting.output / "mtg001_summary.md"), "--retranscribe"],
                    FakeTranscriber(), _working_summarizer(),
                )
            self.assertEqual(result.exit_code, 0, result.output)
            note = (meeting.output / "mtg001_summary.md").read_text()
            self.assertIn("A fresh summary.", note)
            self.assertIn("fresh words from mtg002", note)
            for stem in ("mtg001", "mtg002"):
                self.assertIn(f"fresh words from {stem}",
                              (meeting.transcripts / f"{stem}_transcript.txt").read_text())
            persist.assert_called_once()
            # Each transcript file was copied before it was replaced (#599).
            backups = sorted(p.name.split(".bak-")[0] for p in meeting.transcripts.iterdir()
                             if ".bak-" in p.name)
            self.assertEqual(backups, ["mtg001_transcript.txt", "mtg002_transcript.txt"])


class RetranscribeFailureTests(unittest.TestCase):
    def test_failed_second_segment_keeps_every_transcript(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp, continued=True)
            result = meeting.run(
                simple_recorder.reprocess,
                [str(meeting.output / "mtg001_summary.md"), "--retranscribe"],
                FakeTranscriber(failing={"mtg002"}),
            )
            self.assertEqual(result.exit_code, 1, result.output)
            self.assertIn("STREAM_ERROR:synthetic engine crash", result.output)
            meeting.assert_untouched(self)

    def test_failed_summary_keeps_the_transcript_and_sidecar(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            result = meeting.run(
                simple_recorder.reprocess,
                [str(meeting.output / "mtg001_summary.md"), "--retranscribe"],
                FakeTranscriber(),
            )
            self.assertEqual(result.exit_code, 1, result.output)
            # The note and its sidecar keep their content; the run's safety
            # copies are the only new files a failed summary may leave.
            for path, text in meeting.files.items():
                self.assertEqual(path.read_text(encoding="utf-8"), text, f"{path.name} changed")


if __name__ == "__main__":
    unittest.main()
