"""Re-transcribe removes its recordings once the note is saved.

With keep_recordings off a processed recording is deleted after its note is
written. A recording that stayed (a failed or interrupted run, a live-transcript
fallback, a transcript with gaps) is re-transcribed later; the same rule then
holds once that run is saved. Every failure before the save keeps the audio:
it may be the only copy of the meeting's words.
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

_MD = """\
---
title: "Sync"
duration_seconds: 600
language: "en"
configured_language: "en"
detected_language: "en"
is_diarised: false
folders: []
---

## Summary

Old summary

## Transcript

first part
"""


def _fake_transcribe(results, during=None):
    async def fake(self, audio_file, session_name="Recording"):
        if during is not None:
            during(Path(audio_file))
        result = {
            "is_diarised": False,
            "configured_language": "en",
            "detected_language": "en",
            "output_language": "en",
        }
        result.update(results[Path(audio_file).stem])
        return result
    return fake


class RetranscribeRemovesAudioTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        env = mock.patch.dict(os.environ, {"STENOAI_USER_DATA_DIR": str(self.tmp)})
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(self._tmp.cleanup)
        self.recordings = self.tmp / "recordings"
        self.recordings.mkdir()
        self.config = Config(config_path=self.tmp / "config.json")
        self.config.set_keep_recordings(False)
        self.note = self.tmp / "first_summary.md"
        self.note.write_text(_MD)

    def _recordings(self, *names):
        paths = []
        for name in names:
            path = self.recordings / name
            path.write_bytes(b"audio")
            paths.append(path)
        return paths

    def _continued(self):
        simple_recorder._append_segment_to_note(self.note, "old second", 60, recording_stem="second")

    def _invoke(self, results, *, summary=None, save_error=None, during=None, sidecar_error=None,
                sidecar_saved=False):
        summarizer = mock.Mock(model_name="test-model")
        if summary is None:
            summarizer.summarize_transcript_streaming.return_value = iter(["## Summary\n\nNew summary\n"])
        else:
            summarizer.summarize_transcript_streaming.side_effect = summary
        patches = [
            mock.patch.object(simple_recorder.MeetingPipeline, "transcribe_audio",
                              _fake_transcribe(results, during)),
            mock.patch("src.summarizer.OllamaSummarizer", return_value=summarizer),
            mock.patch.object(simple_recorder, "_persist_speaker_sidecar",
                              side_effect=sidecar_error, return_value=sidecar_saved),
            mock.patch("src.config.get_config", return_value=self.config),
        ]
        if save_error is not None:
            patches.append(mock.patch.object(
                simple_recorder.MeetingPipeline, "save_note_with_transcripts", side_effect=save_error))
        for p in patches:
            p.start()
        try:
            return CliRunner().invoke(simple_recorder.reprocess, [str(self.note), "--retranscribe"])
        finally:
            for p in reversed(patches):
                p.stop()

    def _invoke_unpatched_sidecar(self, results):
        summarizer = mock.Mock(model_name="test-model")
        summarizer.summarize_transcript_streaming.return_value = iter(["## Summary\n\nNew summary\n"])
        with mock.patch.object(simple_recorder.MeetingPipeline, "transcribe_audio", _fake_transcribe(results)), \
             mock.patch("src.summarizer.OllamaSummarizer", return_value=summarizer), \
             mock.patch("src.config.get_config", return_value=self.config):
            return CliRunner().invoke(simple_recorder.reprocess, [str(self.note), "--retranscribe"])

    def test_saved_with_keep_recordings_off_removes_every_segment(self):
        first, second, later = self._recordings("first.webm", "second.webm", "third.webm")
        self._continued()

        res = self._invoke({"first": {"transcript_text": "new first"},
                            "second": {"transcript_text": "new second"}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertIn("new second", self.note.read_text())
        self.assertFalse(first.exists())
        self.assertFalse(second.exists())
        # Not one of the note's recordings (appended later, or another note's).
        self.assertTrue(later.exists())

    def test_keep_recordings_on_keeps_them(self):
        self.config.set_keep_recordings(True)
        first, second = self._recordings("first.webm", "second.webm")
        self._continued()

        res = self._invoke({"first": {"transcript_text": "new first"},
                            "second": {"transcript_text": "new second"}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())

    def test_a_gap_in_one_segment_keeps_them_all(self):
        first, second = self._recordings("first.webm", "second.webm")
        self._continued()

        res = self._invoke({"first": {"transcript_text": "new first"},
                            "second": {"transcript_text": "new second", "unheard_audio": True}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertIn("new second", self.note.read_text())
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())

    def test_a_transcript_with_less_text_keeps_them(self):
        (first,) = self._recordings("first.webm")
        before = self.note.read_text()

        res = self._invoke({"first": {"transcript_text": ""}})

        self.assertNotEqual(res.exit_code, 0, res.output)
        self.assertIn("RETRANSCRIBE_WORSE", res.output)
        self.assertEqual(self.note.read_text(), before)
        self.assertTrue(first.exists())

    def test_a_failed_summary_keeps_them(self):
        (first,) = self._recordings("first.webm")
        before = self.note.read_text()

        res = self._invoke({"first": {"transcript_text": "new first"}},
                           summary=RuntimeError("model gone"))

        self.assertNotEqual(res.exit_code, 0, res.output)
        self.assertEqual(self.note.read_text(), before)
        self.assertTrue(first.exists())

    def test_a_failed_save_keeps_them(self):
        (first,) = self._recordings("first.webm")

        res = self._invoke({"first": {"transcript_text": "new first"}},
                           save_error=OSError("disk full"))

        self.assertNotEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())

    def test_a_silent_part_keeps_them(self):
        # Silent before and silent again passes the check before saving.
        first, second = self._recordings("first.webm", "second.webm")
        simple_recorder._append_segment_to_note(
            self.note, "No speech detected in audio", 60, recording_stem="second")

        res = self._invoke({"first": {"transcript_text": "new first and more"},
                            "second": {"transcript_text": "No speech detected in audio"}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())

    def test_silence_again_after_an_empty_transcript_keeps_them(self):
        # A note that was never transcribed passes the check before saving.
        self.note.write_text(_MD.replace("first part\n", ""))
        (first,) = self._recordings("first.webm")

        res = self._invoke({"first": {"transcript_text": "No speech detected in audio"}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())

    def test_a_shorter_transcript_that_is_saved_keeps_them(self):
        # Full coverage lets one word replace the note's transcript.
        (first,) = self._recordings("first.webm")

        res = self._invoke({"first": {"transcript_text": "hi", "window_coverage": 1.0}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertIn("hi", self.note.read_text())
        self.assertTrue(first.exists())

    def test_a_segment_appended_during_the_run_keeps_them(self):
        first, second = self._recordings("first.webm", "second.webm")

        def append(audio_file):
            if audio_file.stem == "first":
                simple_recorder._append_segment_to_note(
                    self.note, "appended meanwhile", 60, recording_stem="second")

        res = self._invoke({"first": {"transcript_text": "new first and more"}}, during=append)

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertIn("appended meanwhile", self.note.read_text())
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())

    def test_a_failed_speaker_sidecar_keeps_them(self):
        (first,) = self._recordings("first.webm")

        res = self._invoke({"first": {"transcript_text": "new first and more"}},
                           sidecar_error=OSError("disk full"))

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())

    def test_a_speaker_sidecar_it_could_not_write_keeps_them(self):
        # _persist_speaker_sidecar catches its own write errors and says False.
        (first,) = self._recordings("first.webm")

        res = self._invoke({"first": {"transcript_text": "new first and more",
                                      "speaker_clusters": {"SPEAKER_0": {}}}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())

    def test_a_written_speaker_sidecar_lets_them_go(self):
        (first,) = self._recordings("first.webm")

        res = self._invoke({"first": {"transcript_text": "new first and more",
                                      "speaker_clusters": {"SPEAKER_0": {}}}}, sidecar_saved=True)

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertFalse(first.exists())

    def test_a_segment_appended_after_the_note_was_written_keeps_them(self):
        (first,) = self._recordings("first.webm")

        def append_late(*_args):
            simple_recorder._append_segment_to_note(self.note, "appended late", 60)
            return False

        with mock.patch.object(simple_recorder, "_persist_speaker_sidecar", side_effect=append_late):
            summarizer = mock.Mock(model_name="test-model")
            summarizer.summarize_transcript_streaming.return_value = iter(["## Summary\n\nNew summary\n"])
            with mock.patch.object(simple_recorder.MeetingPipeline, "transcribe_audio",
                                   _fake_transcribe({"first": {"transcript_text": "new first and more"}})), \
                 mock.patch("src.summarizer.OllamaSummarizer", return_value=summarizer), \
                 mock.patch("src.config.get_config", return_value=self.config):
                res = CliRunner().invoke(simple_recorder.reprocess, [str(self.note), "--retranscribe"])

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertIn("appended late", self.note.read_text())
        self.assertTrue(first.exists())

    def test_a_note_replaced_after_the_save_keeps_them(self):
        (first,) = self._recordings("first.webm")

        def restore_older_copy(*_args):
            self.note.write_text(_MD.replace("first part\n", ""))
            return False

        with mock.patch.object(simple_recorder, "_persist_speaker_sidecar", side_effect=restore_older_copy):
            res = self._invoke_unpatched_sidecar({"first": {"transcript_text": "new first and more"}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())

    def test_an_old_json_note_with_only_speaker_text_is_compared_against_it(self):
        (first,) = self._recordings("first.webm")
        self.note = self.tmp / "first_summary.json"
        self.note.write_text(json.dumps({
            "session_info": {"name": "Sync", "duration_seconds": 600},
            "transcript": "",
            "diarised_text": "[00:00] Speaker 1: a long conversation about the plan",
            "is_diarised": True,
        }))

        res = self._invoke({"first": {"transcript_text": "hi", "window_coverage": 1.0}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())

    def test_a_part_is_held_against_the_transcript_and_the_speaker_text(self):
        first, second = self._recordings("first.webm", "second.webm")
        self.note = self.tmp / "first_summary.json"
        self.note.write_text(json.dumps({
            "session_info": {"name": "Sync", "duration_seconds": 600},
            "transcript": "short first part\n\n--- Resumed 10:30 ---\n\nthe second part had words",
            "diarised_text": ("[00:00] Speaker 1: a much longer first part with many more words in it"
                              "\n\n--- Resumed 10:30 ---\n\nhi"),
            "is_diarised": True,
            "continued_recordings": ["second"],
        }))

        res = self._invoke({"first": {"transcript_text": "a much longer first part with many more words in it"},
                            "second": {"transcript_text": "hi", "window_coverage": 1.0}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())

    def test_segments_without_their_separators_keep_them(self):
        first, second = self._recordings("first.webm", "second.webm")
        self.note.write_text(_MD.replace(
            "folders: []\n", 'folders: []\ncontinued_recordings: ["second"]\n'))

        res = self._invoke({"first": {"transcript_text": "first part again"},
                            "second": {"transcript_text": "hi"}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())

    def test_unreadable_settings_keep_them(self):
        (first,) = self._recordings("first.webm")
        self.config._load_failed = True

        res = self._invoke({"first": {"transcript_text": "new first and more"}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())

    def test_a_recording_replaced_during_the_run_stays(self):
        (first,) = self._recordings("first.webm")

        def replace(audio_file):
            audio_file.write_bytes(b"another, longer recording")

        res = self._invoke({"first": {"transcript_text": "new first and more"}}, during=replace)

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertEqual(first.read_bytes(), b"another, longer recording")

    def test_a_segment_that_cannot_be_deleted_leaves_the_first_recording(self):
        first, second = self._recordings("first.webm", "second.webm")
        self._continued()
        real_unlink = Path.unlink

        def unlink(path, *args, **kwargs):
            if path.name == "second.webm":
                raise PermissionError("in use")
            return real_unlink(path, *args, **kwargs)

        with mock.patch.object(Path, "unlink", unlink):
            res = self._invoke({"first": {"transcript_text": "new first"},
                                "second": {"transcript_text": "new second"}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(second.exists())
        # Deleted last, so it stays while a segment does.
        self.assertTrue(first.exists())

    def test_a_segment_that_lost_its_words_keeps_them_behind_a_long_one(self):
        first, second = self._recordings("first.webm", "second.webm")
        self.note.write_text(_MD.replace("first part", "first part " * 40))
        simple_recorder._append_segment_to_note(
            self.note, "the second part had a lot to say", 60, recording_stem="second")

        res = self._invoke({"first": {"transcript_text": "first part " * 40},
                            "second": {"transcript_text": "hi", "window_coverage": 1.0}})

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())

    def test_a_segment_appended_without_a_recording_keeps_them(self):
        (first,) = self._recordings("first.webm")

        def append(audio_file):
            simple_recorder._append_segment_to_note(self.note, "typed meanwhile", 60)

        res = self._invoke({"first": {"transcript_text": "new first and more"}}, during=append)

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())

    def test_a_replaced_first_recording_keeps_the_segments_too(self):
        first, second = self._recordings("first.webm", "second.webm")
        self._continued()

        def replace(audio_file):
            if audio_file.stem == "first":
                audio_file.write_bytes(b"another, longer recording")

        res = self._invoke({"first": {"transcript_text": "new first"},
                            "second": {"transcript_text": "new second"}}, during=replace)

        self.assertEqual(res.exit_code, 0, res.output)
        self.assertTrue(first.exists())
        self.assertTrue(second.exists())



class SpeechLettersTests(unittest.TestCase):
    def test_counts_letters_and_digits_only(self):
        self.assertEqual(simple_recorder._speech_letters("Goodbye."), 7)
        self.assertEqual(simple_recorder._speech_letters("[00:01] [Speaker 1] hi, 42!"), 4)

    def test_ignores_separators_and_the_silence_sentinel(self):
        text = "one\n\n--- Resumed 10:30 ---\n\nNo speech detected in audio"
        self.assertEqual(simple_recorder._speech_letters(text), 3)


if __name__ == "__main__":
    unittest.main()
