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
        if Path(audio_path).stat().st_size < 1000:
            # The real transcriber's own path for such a file (no engine runs).
            from src.transcriber import WhisperTranscriber
            real = WhisperTranscriber.__new__(WhisperTranscriber)
            real.backend, real.model, real.model_size = "whisper.cpp", None, "large-v3-turbo"
            return real.transcribe_diarised(Path(audio_path), language)
        if Path(audio_path).stem in self.failing:
            return {"text": None, "segments": [], "transcription_failed": True,
                    "error": "synthetic engine crash"}
        return {"text": f"fresh words from {Path(audio_path).stem}", "segments": [],
                "duration_seconds": 60, "is_diarised": False,
                # Real clusters, so the real sidecar writer replaces the file.
                "speaker_clusters": {"system": {"recording_type": "system", "clusters": {
                    "SPEAKER_0": {"embedding": [0.1, 0.2], "speech_duration_seconds": 5.0,
                                  "segment_count": 2}}}}}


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


def _tiny_stereo_wav(path):
    """A real stereo WAV under 1 KB (a recording cut off almost at once)."""
    import wave
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x10\x00\xf0\xff" * 160)


class _Meeting:
    def __init__(self, tmp, continued=False, tiny=()):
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
        if "mtg001" in tiny:
            _tiny_stereo_wav(self.recordings / "mtg001.wav")
        else:
            (self.recordings / "mtg001.wav").write_bytes(b"\x00" * 4096)
        if continued:
            self.files[self.transcripts / "mtg002_transcript.txt"] = "Session: mtg002\n\nsecond part\n"
            if "mtg002" in tiny:
                _tiny_stereo_wav(self.recordings / "mtg002.wav")
            else:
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
            summarizer = _failing_summarizer()
            result = meeting.run(simple_recorder.full_reprocess, ["mtg001"],
                                 FakeTranscriber(), summarizer)
            self.assertNotEqual(result.exit_code, 0, result.output)
            # It failed where meant to: transcription done, then the summary.
            self.assertIn("TRANSCRIPTION_COMPLETE", result.output)
            self.assertIn("No route to host", result.output)
            summarizer.summarize_transcript_streaming.assert_called()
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
            sidecar = json.loads((meeting.output / "mtg001_speakers.json").read_text())
            self.assertIn("SPEAKER_0", sidecar["channels"]["system"]["clusters"])
            # The first recording's transcript was copied before it was
            # replaced (#599), and no rollback copy is left over.
            backups = sorted(p.name.split(".bak-")[0] for p in meeting.transcripts.iterdir()
                             if ".bak-" in p.name)
            self.assertEqual(backups, ["mtg001_transcript.txt"])


class FailedWriteRollsBackTests(unittest.TestCase):
    """A write that fails while the new note is saved leaves the old meeting."""

    def _fail_on(self, failing_name):
        """Fail the write of `failing_name`; self.written lists what landed first."""
        real = simple_recorder._atomic_write_text
        self.written = []

        def flaky(path, text, *args, **kwargs):
            if Path(path).name == failing_name:
                self.written.append(f"FAILED {failing_name}")
                raise OSError("disk full")
            real(path, text, *args, **kwargs)
            self.written.append(Path(path).name)
        return mock.patch.object(simple_recorder, "_atomic_write_text", side_effect=flaky)

    def _retranscribe(self, meeting):
        return meeting.run(
            simple_recorder.reprocess,
            [str(meeting.output / "mtg001_summary.md"), "--retranscribe"],
            FakeTranscriber(), _working_summarizer(),
        )

    def test_note_write_failure_restores_the_transcripts(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp, continued=True)
            with self._fail_on("mtg001_summary.md"):
                result = self._retranscribe(meeting)
            self.assertEqual(result.exit_code, 1, result.output)
            # Both transcripts really were replaced before the note failed.
            self.assertEqual(self.written, ["mtg001_transcript.txt", "mtg002_transcript.txt",
                                            "FAILED mtg001_summary.md"])
            for path, text in meeting.files.items():
                self.assertEqual(path.read_text(encoding="utf-8"), text, f"{path.name} changed")
            # Only the run's #599 safety copies remain, no rollback copies.
            leftovers = sorted(p.name.split(".bak-")[0] for d in (meeting.output, meeting.transcripts)
                               for p in d.iterdir() if ".bak-" in p.name)
            self.assertEqual(leftovers, ["mtg001_speakers.json", "mtg001_summary.md",
                                         "mtg001_transcript.txt"])

    def test_second_transcript_write_failure_restores_the_first(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp, continued=True)
            with self._fail_on("mtg002_transcript.txt"):
                result = self._retranscribe(meeting)
            self.assertEqual(result.exit_code, 1, result.output)
            self.assertEqual(self.written, ["mtg001_transcript.txt", "FAILED mtg002_transcript.txt"])
            for path, text in meeting.files.items():
                self.assertEqual(path.read_text(encoding="utf-8"), text, f"{path.name} changed")

    def test_full_reprocess_note_write_failure_restores_the_transcript(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            with self._fail_on("mtg001_summary.md"):
                result = meeting.run(simple_recorder.full_reprocess, ["mtg001"],
                                     FakeTranscriber(), _working_summarizer())
            self.assertNotEqual(result.exit_code, 0, result.output)
            self.assertEqual(self.written, ["mtg001_transcript.txt", "FAILED mtg001_summary.md"])
            meeting.assert_untouched(self)


class SidecarAfterSaveTests(unittest.TestCase):
    def test_an_unreadable_old_sidecar_does_not_fail_a_saved_retranscribe(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            (meeting.output / "mtg001_speakers.json").write_bytes(b"\xff\xfe not utf-8")
            result = meeting.run(
                simple_recorder.reprocess,
                [str(meeting.output / "mtg001_summary.md"), "--retranscribe"],
                FakeTranscriber(), _working_summarizer(),
            )
            self.assertEqual(result.exit_code, 0, result.output)
            self.assertIn("STREAM_COMPLETE", result.output)
            self.assertIn("A fresh summary.", (meeting.output / "mtg001_summary.md").read_text())


class FullReprocessStagingFailureTests(unittest.TestCase):
    def test_a_failed_safety_copy_reports_failure_and_changes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            with mock.patch.object(simple_recorder, "_backup_meeting_files",
                                   side_effect=OSError("disk full")):
                result = meeting.run(simple_recorder.full_reprocess, ["mtg001"],
                                     FakeTranscriber(), _working_summarizer())
            self.assertEqual(result.exit_code, 1, result.output)
            data = json.loads([ln for ln in result.output.splitlines() if ln.startswith("{")][-1])
            self.assertFalse(data["success"])
            meeting.assert_untouched(self)


class TooSmallRecordingTests(unittest.TestCase):
    """A recording under 1 KB is no transcript: a re-run must not save one."""

    def test_retranscribe_fails_and_keeps_the_meeting(self):
        for tiny in (("mtg001",), ("mtg002",)):
            with self.subTest(tiny=tiny), tempfile.TemporaryDirectory() as tmp:
                meeting = _Meeting(tmp, continued=True, tiny=tiny)
                result = meeting.run(
                    simple_recorder.reprocess,
                    [str(meeting.output / "mtg001_summary.md"), "--retranscribe"],
                    FakeTranscriber(), _working_summarizer(),
                )
                self.assertEqual(result.exit_code, 1, result.output)
                self.assertIn("STREAM_ERROR:", result.output)
                self.assertNotIn("STREAM_COMPLETE", result.output)
                meeting.assert_untouched(self)

    def test_full_reprocess_fails_and_keeps_the_meeting(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp, tiny=("mtg001",))
            result = meeting.run(simple_recorder.full_reprocess, ["mtg001"],
                                 FakeTranscriber(), _working_summarizer())
            self.assertNotEqual(result.exit_code, 0, result.output)
            data = json.loads([ln for ln in result.output.splitlines() if ln.startswith("{")][-1])
            self.assertFalse(data["success"])
            meeting.assert_untouched(self)


class TooSmallStereoTests(unittest.TestCase):
    def _real(self):
        from src.transcriber import WhisperTranscriber
        real = WhisperTranscriber.__new__(WhisperTranscriber)
        real.backend, real.model, real.model_size = "whisper.cpp", None, "large-v3-turbo"
        return real

    def _run(self, mic_has_audio, system_has_audio):
        # Where ffmpeg is installed the file is split into channels; stand in
        # for a working split so the stereo path runs on any machine.
        real = self._real()
        with tempfile.TemporaryDirectory() as tmp:
            wav = Path(tmp) / "tiny.wav"
            _tiny_stereo_wav(wav)
            mic, system = Path(tmp) / "mic.wav", Path(tmp) / "system.wav"
            _tiny_stereo_wav(mic)
            _tiny_stereo_wav(system)
            energy = {str(mic): mic_has_audio, str(system): system_has_audio}
            with mock.patch.object(real, "_split_stereo_to_channels",
                                   return_value=(mic, system, 0.01)), \
                    mock.patch.object(real, "_check_rms_energy",
                                      side_effect=lambda p, *a, **k: energy[str(p)]):
                return real.transcribe_diarised(wav, "en")

    def test_a_tiny_stereo_file_keeps_its_flag(self):
        result = self._run(True, True)
        self.assertTrue(result.get("audio_too_small"), result)

    def test_a_tiny_stereo_file_with_silent_channels_keeps_its_flag(self):
        result = self._run(False, False)
        self.assertTrue(result.get("audio_too_small"), result)


    def test_a_too_small_channel_keeps_its_flag_on_a_larger_file(self):
        # The source is over 1 KB, so only the channel's own flag can say so.
        real = self._real()
        flagged = {"text": "Audio file too small or empty", "audio_too_small": True}
        with tempfile.TemporaryDirectory() as tmp:
            wav = Path(tmp) / "short.wav"
            wav.write_bytes(b"\x00" * 4096)
            mic, system = Path(tmp) / "mic.wav", Path(tmp) / "system.wav"
            _tiny_stereo_wav(mic)
            _tiny_stereo_wav(system)
            with mock.patch.object(real, "_split_stereo_to_channels",
                                   return_value=(mic, system, 0.01)), \
                    mock.patch.object(real, "_check_rms_energy", return_value=True), \
                    mock.patch.object(real, "transcribe_audio", return_value=flagged):
                result = real.transcribe_diarised(wav, "en")
        self.assertTrue(result.get("audio_too_small"), result)


class TooSmallNewRecordingTests(unittest.TestCase):
    """A new recording under 1 KB: today's note, unless a live transcript exists."""

    def _process(self, tmp, live_text=None):
        meeting = _Meeting(tmp, tiny=("mtg001",))
        for path in list(meeting.files):
            path.unlink()
        args = [str(meeting.recordings / "mtg001.wav"), "--name", "New meeting"]
        if live_text is not None:
            live = Path(tmp) / "live.txt"
            live.write_text(live_text, encoding="utf-8")
            args += ["--live-transcript", str(live)]
        result = meeting.run(simple_recorder.process_streaming, args,
                             FakeTranscriber(), _working_summarizer())
        return meeting, result

    def test_live_transcript_is_used_instead_of_the_too_small_message(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting, result = self._process(tmp, live_text="We agreed to ship on Friday.")
            self.assertEqual(result.exit_code, 0, result.output)
            note = (meeting.output / "mtg001_summary.md").read_text()
            self.assertIn("We agreed to ship on Friday.", note)
            self.assertNotIn("Audio file too small", note)
            transcript = (meeting.transcripts / "mtg001_transcript.txt").read_text()
            self.assertIn("We agreed to ship on Friday.", transcript)
            self.assertNotIn("Audio file too small", transcript)

    def test_without_a_live_transcript_the_note_is_still_saved(self):
        # Unchanged: the note is written (the recording held nothing to lose).
        with tempfile.TemporaryDirectory() as tmp:
            meeting, result = self._process(tmp)
            self.assertEqual(result.exit_code, 0, result.output)
            note = (meeting.output / "mtg001_summary.md").read_text()
            # As before this change: a normal note with the message, no failure note.
            self.assertIn("Audio file too small or empty", note)
            self.assertNotIn("transcription_failed", note)
            self.assertNotIn("TRANSCRIPTION_FAILED", result.output)


class PlaceholderEditsTests(unittest.TestCase):
    """The note main writes at Stop can be edited while its recording is
    transcribed: moved into a space, and My notes changed."""

    PLACEHOLDER = (
        "---\ntitle: \"New meeting\"\ndate: \"2026-07-17T10:00:00\"\nis_diarised: false\n"
        "is_live_transcript: true\nprocessing: true\nnotes_generated: false\n---\n\n"
        "## Transcript\n\nshort live words\n\n## User Notes\n\nold\n"
    )

    def _run(self, tmp, transcriber, *args, notes="\nold and new\n"):
        from src.folders import FoldersManager

        meeting = _Meeting(tmp)
        for path in list(meeting.files):
            path.unlink()
        note = meeting.output / "mtg001_summary.md"
        note.write_text(self.PLACEHOLDER, encoding="utf-8")

        def edit():
            FoldersManager(meeting.tmp).add_meeting_to_folder(note, "space1")
            note.write_text(note.read_text().replace("\nold\n", notes))

        result = meeting.run(
            simple_recorder.process_streaming,
            [str(meeting.recordings / "mtg001.wav"), "--name", "New meeting", *args],
            transcriber(edit), _working_summarizer(),
        )
        self.assertEqual(result.exit_code, 0, result.output)
        return result, simple_recorder._parse_meeting_markdown(note)

    def test_a_failed_transcription_keeps_them_and_the_live_text(self):
        class Failing(FakeTranscriber):
            def __init__(self, edit):
                super().__init__(failing={"mtg001"})
                self.edit = edit

            def transcribe_diarised(self, *args, **kwargs):
                self.edit()
                return super().transcribe_diarised(*args, **kwargs)

        with tempfile.TemporaryDirectory() as tmp:
            result, note = self._run(tmp, Failing)
        self.assertIn("TRANSCRIPTION_FAILED:", result.output)
        self.assertTrue(note["session_info"]["transcription_failed"])
        self.assertEqual(note["folders"], ["space1"])
        self.assertEqual(note["user_notes"], "old and new")
        self.assertEqual(note["transcript"], "short live words")

    def test_notes_cleared_meanwhile_stay_cleared(self):
        class Editing(FakeTranscriber):
            def __init__(self, edit):
                super().__init__()
                self.edit = edit

            def transcribe_diarised(self, *args, **kwargs):
                self.edit()
                return super().transcribe_diarised(*args, **kwargs)

        with tempfile.TemporaryDirectory() as tmp:
            _, note = self._run(tmp, Editing, notes="\n")
        self.assertFalse(note["user_notes"])

    def test_a_failed_read_is_not_taken_for_cleared_notes(self):
        read = simple_recorder._read_existing_user_notes
        reads = []

        def flaky(path):
            reads.append(path)
            return read(path) if len(reads) == 1 else None

        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(simple_recorder, "_read_existing_user_notes", flaky):
            _, note = self._run(tmp, lambda edit: FakeTranscriber())
        self.assertGreater(len(reads), 1)
        self.assertEqual(note["user_notes"], "old")

    def test_the_early_note_keeps_the_space(self):
        def moved_before(edit):
            edit()
            return FakeTranscriber()

        with tempfile.TemporaryDirectory() as tmp:
            live = Path(tmp) / "live.txt"
            live.write_text("We agreed to ship on Friday.", encoding="utf-8")
            result, note = self._run(tmp, moved_before, "--live-transcript", str(live), "--early-summary")
        self.assertIn("EARLY_SAVED:", result.output)
        self.assertEqual(note["folders"], ["space1"])


class BackupCleanupTests(unittest.TestCase):
    def test_a_stem_containing_bak_is_matched_to_its_own_original(self):
        with tempfile.TemporaryDirectory() as tmp:
            note = Path(tmp) / "client.bak-v2_summary.md"
            note.write_text("same", encoding="utf-8")
            (Path(tmp) / "client").write_text("same", encoding="utf-8")
            copy = Path(simple_recorder._backup_meeting_files((note,))[0])
            note.write_text("changed since", encoding="utf-8")
            simple_recorder._discard_unneeded_backup(copy)
            self.assertTrue(copy.exists(), "a copy that differs from its note was removed")
            note.write_text("same", encoding="utf-8")
            simple_recorder._discard_unneeded_backup(copy)
            self.assertFalse(copy.exists())


class RetranscribeWorseResultTests(unittest.TestCase):
    """Re-transcribe never trades the note's words for silence or a fragment."""

    def _run(self, tmp, results, note_text=None, continued=False):
        meeting = _Meeting(tmp, continued=continued)
        if note_text:
            path = meeting.output / "mtg001_summary.md"
            path.write_text(note_text, encoding="utf-8")
            meeting.files[path] = note_text

        class Transcriber(FakeTranscriber):
            def transcribe_diarised(self, audio_path, language="en"):
                return {"segments": [], "duration_seconds": 60, "is_diarised": False,
                        **results[Path(audio_path).stem]}

        result = meeting.run(
            simple_recorder.reprocess, [str(meeting.output / "mtg001_summary.md"), "--retranscribe"],
            Transcriber(), _working_summarizer(),
        )
        return meeting, result

    SILENT = {"text": "No speech detected in audio"}

    def test_silence_or_a_shorter_fragment_keeps_the_meeting(self):
        for worse in (self.SILENT, {"text": "The release", "window_coverage": 0.1}):
            with self.subTest(worse=worse), tempfile.TemporaryDirectory() as tmp:
                meeting, result = self._run(tmp, {"mtg001": worse})
                self.assertEqual(result.exit_code, 1, result.output)
                self.assertIn("RETRANSCRIBE_WORSE", result.output)
                meeting.assert_untouched(self)

    def test_a_silent_second_part_keeps_the_meeting(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting, result = self._run(
                tmp, {"mtg001": {"text": "fresh words"}, "mtg002": self.SILENT}, continued=True)
            self.assertEqual(result.exit_code, 1, result.output)
            meeting.assert_untouched(self)

    def test_time_and_speaker_are_not_counted_as_words(self):
        worse = simple_recorder._worse_than_existing
        labelled = "[00:00] [You] Hello\n[00:02] [Others] Hi"
        fragment = {"transcript_text": "Hello there Hi Anna", "window_coverage": 0.4}
        self.assertIsNone(worse(fragment, labelled))
        self.assertIsNotNone(worse({**fragment, "transcript_text": "Hello"}, labelled))

    def test_a_missing_separator_does_not_block_a_silent_part(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp, continued=True)
            path = meeting.output / "mtg001_summary.md"
            text = path.read_text(encoding="utf-8")
        note = simple_recorder._RESUMED_SEPARATOR_RE.sub("", text)
        self.assertNotEqual(note, text)
        with tempfile.TemporaryDirectory() as tmp:
            _, result = self._run(
                tmp, {"mtg001": {"text": "fresh words"}, "mtg002": self.SILENT}, note_text=note, continued=True)
            self.assertNotIn("RETRANSCRIBE_WORSE", result.output)
        with tempfile.TemporaryDirectory() as tmp:
            meeting, result = self._run(
                tmp, {"mtg001": self.SILENT, "mtg002": self.SILENT}, note_text=note, continued=True)
            self.assertIn("RETRANSCRIBE_WORSE", result.output)
            meeting.assert_untouched(self)

    def test_a_part_that_was_silent_before_may_stay_silent(self):
        note = NOTE.replace("The release is scheduled for Friday.", "No speech detected in audio")
        with tempfile.TemporaryDirectory() as tmp:
            _, result = self._run(tmp, {"mtg001": self.SILENT}, note_text=note)
            self.assertNotIn("RETRANSCRIBE_WORSE", result.output)

    def test_a_fragment_with_more_words_than_the_note_is_taken(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting, result = self._run(
                tmp, {"mtg001": {"text": "word " * 20, "window_coverage": 0.4}})
            self.assertEqual(result.exit_code, 0, result.output)
            self.assertIn("word word", (meeting.output / "mtg001_summary.md").read_text())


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
            self.assertIn("STREAM_ERROR:Transcription failed: synthetic engine crash", result.output)
            meeting.assert_untouched(self)

    def test_failed_summary_keeps_the_transcript_and_sidecar(self):
        with tempfile.TemporaryDirectory() as tmp:
            meeting = _Meeting(tmp)
            summarizer = _failing_summarizer()
            result = meeting.run(
                simple_recorder.reprocess,
                [str(meeting.output / "mtg001_summary.md"), "--retranscribe"],
                FakeTranscriber(), summarizer,
            )
            self.assertEqual(result.exit_code, 1, result.output)
            self.assertIn("No route to host", result.output)
            self.assertNotIn("STREAM_COMPLETE", result.output)
            summarizer.summarize_transcript_streaming.assert_called()
            # The note and its sidecar keep their content; the run's safety
            # copies are the only new files a failed summary may leave.
            for path, text in meeting.files.items():
                self.assertEqual(path.read_text(encoding="utf-8"), text, f"{path.name} changed")


if __name__ == "__main__":
    unittest.main()
