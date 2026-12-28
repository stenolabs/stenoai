"""The live transcript stays in the language the user picked."""

import io
import json
import os
import tempfile
import time
import unittest
import wave
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np

import simple_recorder
from src import _parakeet_mlx, _parakeet_onnx, live_language
from src.live_language import is_other_language, transcribe_in_language

SAMPLES = np.full(16000, 0.1, dtype=np.float32)


class IsOtherLanguageTests(unittest.TestCase):
    def test_flags_text_in_another_language(self):
        for text in (
            "Je ne sais pas.",
            "Je sais.",
            "He's in London.",
            "That's completely different.",
            "Hello, please my code road.",
            "This was a direct before.",
            "C'est pas ça d'une femme.",
            "Should not.",
            "Может быть, я не знаю.",
        ):
            self.assertTrue(is_other_language(text, "de"), text)
        self.assertTrue(is_other_language("Ja, das ist nicht so gut.", "en"))
        self.assertTrue(is_other_language("That's good.", "ru"))

    def test_keeps_the_picked_language_and_unclear_text(self):
        for text in (
            "Ja, das kann wohl sein. Dann ist das nämlich komplett zu.",
            "äh, Seven Days to Die gleichzeitig runtergeladen habe.",
            "Okay.",
            "Was war denn das?",
            "Connor.",
            "",
        ):
            self.assertFalse(is_other_language(text, "de"), text)
        self.assertFalse(is_other_language("Может быть.", "ru"))

    def test_never_flags_for_auto_or_a_language_parakeet_does_not_offer(self):
        for language in ("auto", "ja"):
            self.assertFalse(is_other_language("This is what they said.", language))


class TranscribeInLanguageTests(unittest.TestCase):
    def run_with(self, *results, language="de"):
        decode = mock.Mock(side_effect=list(results))
        text = transcribe_in_language(SAMPLES, language, decode)
        return text, decode

    def test_decodes_unsure_foreign_text_again_behind_the_speech_sample(self):
        text, decode = self.run_with(
            {"text": "This was a direct before.", "unsure": True},
            {"text": "Das ist für eine Rechnung."},
        )
        self.assertEqual(text, "Das ist für eine Rechnung.")
        (audio,), kwargs = decode.call_args
        lead_in_s = len(audio) / 16000 - 1
        self.assertGreater(lead_in_s, 4)
        # Cuts inside the silence between the sample and the utterance.
        self.assertAlmostEqual(kwargs["skip_seconds"], lead_in_s - 0.15, places=3)
        np.testing.assert_array_equal(audio[-16000:], SAMPLES)
        self.assertEqual(float(np.max(np.abs(audio[-20000:-16000]))), 0.0)
        # The sample is no louder than the speaker.
        self.assertLessEqual(float(np.max(np.abs(audio))), 0.1001)

    def test_leaves_everything_else_alone(self):
        for result, language in (
            ({"text": "Das ist gut so.", "unsure": True}, "de"),
            ({"text": "This is what they said.", "unsure": False}, "de"),
            ({"text": "This is what they said.", "unsure": True}, "auto"),
            ({"text": None}, "de"),
        ):
            text, decode = self.run_with(result, language=language)
            self.assertEqual(text, result["text"] or "")
            decode.assert_called_once()

    def test_keeps_the_text_when_both_decodes_hear_another_language(self):
        first = {"text": "This is what they said.", "unsure": True}
        text, _ = self.run_with(first, {"text": "This is what they say."})
        self.assertEqual(text, first["text"])

    def test_is_unclear_when_the_second_decode_finds_no_words(self):
        for again in (None, "", "."):
            self.assertIsNone(self.run_with({"text": "Should not.", "unsure": True}, {"text": again})[0])

    def test_keeps_the_text_when_the_second_decode_fails(self):
        text, _ = self.run_with({"text": "Should not.", "unsure": True}, RuntimeError("no memory"))
        self.assertEqual(text, "Should not.")

    def test_german_is_not_taken_for_dutch(self):
        self.assertTrue(live_language.is_other_language("Der Mann kommt jetzt.", "nl"))

    def test_short_everyday_words_are_not_foreign(self):
        for language, text in (
            ("de", "Na klar."), ("de", "Na super."), ("en", "Also."), ("en", "Man."),
            ("de", "Geht's?"), ("de", "Passt's?"), ("de", "Ne, passt."), ("de", "Je nachdem."),
            ("de", "Super, ne?"), ("nl", "Den Haag."), ("fr", "Super !"), ("nl", "Super leuk!"), ("fr", "Okay."), ("nl", "Oké, okay."), ("it", "D'accordo."),
        ):
            self.assertFalse(live_language.is_other_language(text, language), text)

    def test_keeps_the_text_without_a_speech_sample(self):
        with mock.patch.dict(live_language._lead_ins, clear=True), \
                mock.patch.object(live_language, "_resolve_model_path", side_effect=FileNotFoundError):
            text, decode = self.run_with({"text": "Should not.", "unsure": True})
        self.assertEqual(text, "Should not.")
        decode.assert_called_once()

    def test_keeps_the_text_with_a_damaged_speech_sample(self):
        with tempfile.TemporaryDirectory() as folder:
            for name, frames in (("empty", b""), ("silent", bytes(32000)), ("cut off", b"\x01" * 32000)):
                path = Path(folder) / f"{name}.wav"
                with wave.open(str(path), "wb") as wav:
                    wav.setnchannels(1)
                    wav.setsampwidth(2)
                    wav.setframerate(16000)
                    wav.writeframes(frames)
                if name == "cut off":
                    path.write_bytes(path.read_bytes()[:-1000])
                with mock.patch.dict(live_language._lead_ins, clear=True), \
                        mock.patch.object(live_language, "_resolve_model_path", return_value=path):
                    text, decode = self.run_with({"text": "Should not.", "unsure": True})
                self.assertEqual(text, "Should not.")
                decode.assert_called_once()

    def test_every_language_has_a_speech_sample(self):
        for language in live_language._WORDS:
            path = live_language._resolve_model_path(f"lead_in_{language}.wav")
            with wave.open(str(path)) as wav:
                self.assertEqual(
                    (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()), (16000, 1, 2)
                )
                self.assertLess(wav.getnframes() / 16000, 10)
            self.assertIsNotNone(live_language._lead_in(language, 16000))


class UnclearSegmentTests(unittest.TestCase):
    UNCLEAR = ({"text": "Should not.", "unsure": True}, {"text": None})
    SPEECH = "Können Sie mir bitte helfen?"

    def pipeline(self, *results):
        return simple_recorder._LiveVadPipeline(
            np=np, vad=None, sr=16000, SpeechStart=None, SpeechEnd=None,
            transcribe_samples=mock.Mock(side_effect=results), speaker="You",
            pending_finals=simple_recorder._PendingFinalsCoordinator(), language="de",
        )

    def emitted(self, function, *args):
        out = io.StringIO()
        with redirect_stdout(out):
            function(*args)
        return [json.loads(line[len("LIVE_SEG:"):]) for line in out.getvalue().splitlines()]

    def finals(self, *results, partial=""):
        pipe = self.pipeline(*results)
        pipe.speech_samples = SAMPLES
        pipe.last_partial_text = partial
        pipe._finalise()
        return pipe.pending_finals.flush_all()

    def test_an_unclear_utterance_becomes_a_placeholder_without_text(self):
        # Whatever its preview said: that covers a part of it at best.
        for partial in ("", "Ja genau"):
            (entry,) = self.finals(*self.UNCLEAR, partial=partial)
            self.assertEqual((entry["text"], entry["unclear"]), ("", True))
        self.assertEqual(
            self.emitted(simple_recorder._emit_live_seg, "You", "", 0.0, 1.0, True, True),
            [{"text": "", "start": 0.0, "end": 1.0, "is_final": True, "speaker": "You", "unclear": True}],
        )

    def test_silence_still_emits_nothing(self):
        self.assertEqual(self.finals({"text": None}), [])

    def test_a_preview_in_another_language_is_skipped_without_a_second_decode(self):
        pipe = self.pipeline(self.UNCLEAR[0], {"text": "Das ist"})
        pipe.speech_samples = SAMPLES
        self.assertEqual(self.emitted(pipe._maybe_emit_partial), [])
        pipe.speech_samples = np.concatenate([SAMPLES, SAMPLES])
        (segment,) = self.emitted(pipe._maybe_emit_partial)
        self.assertEqual((segment["text"], segment["is_final"]), ("Das ist", False))

    def shown(self, *batches):
        """What is released for batches of (channel, text, start, end[, volume]);
        an empty text is an unclear utterance."""
        pending = simple_recorder._PendingFinalsCoordinator()
        released = []
        for batch in batches:
            for channel, text, start, end, *volume in batch:
                pending.add(channel, text, start, end, SAMPLES * (volume or [1])[0], unclear=not text)
            released += [(e["channel"], e["text"]) for e in pending.flush_all()]
        return released

    def test_an_echo_gives_no_placeholder(self):
        echo, speech = ("You", "", 1.0, 3.0), ("Others", self.SPEECH, 0.8, 3.0)
        self.assertEqual(self.shown([echo, speech]), [("Others", self.SPEECH)])
        self.assertEqual(self.shown([speech], [echo]), [("Others", self.SPEECH)])
        self.assertEqual(self.shown([echo, ("Others", "", 0.8, 3.0)]), [("You", "")])
        self.assertEqual(self.shown([echo, ("Others", "", 0.8, 3.0, 2)]), [("Others", "")])

    def test_a_placeholder_never_replaces_speech(self):
        echo, speech = ("You", "", 1.0, 3.0), ("Others", self.SPEECH, 0.8, 3.0)
        self.assertEqual(self.shown([echo], [speech]), [("You", ""), ("Others", self.SPEECH)])
        louder = ("You", "", 1.0, 3.0, 2)
        self.assertEqual(self.shown([louder, speech]), [("Others", self.SPEECH), ("You", "")])

    def test_a_placeholder_after_the_other_side_spoke_stays(self):
        self.assertEqual(
            self.shown([("Others", self.SPEECH, 0.0, 2.6), ("You", "", 2.2, 3.4)]),
            [("Others", self.SPEECH), ("You", "")],
        )

    def test_a_placeholder_waits_for_the_other_side_to_finish(self):
        pending = simple_recorder._PendingFinalsCoordinator()
        with mock.patch.object(simple_recorder.time, "monotonic") as clock:
            clock.return_value = 0.0
            pending.add("You", "", 1.0, 3.0, SAMPLES, unclear=True)
            clock.return_value = 9.0
            self.assertEqual(pending.flush_ready({"You": True, "Others": False}), [])
            pending.add("Others", self.SPEECH, 0.8, 11.0, SAMPLES)
            released = []
            for clock.return_value in (9.1, 9.6, 30.0):
                released += pending.flush_ready({"You": True, "Others": True})
            self.assertEqual([e["text"] for e in released], [self.SPEECH])

            # What began later cannot be the source of an echo.
            pending.add("You", "", 40.0, 41.0, SAMPLES, unclear=True)
            clock.return_value = 31.0
            busy = {"You": True, "Others": False}
            self.assertEqual(pending.flush_ready(busy, {"Others": 40.2}), [])
            (entry,) = pending.flush_ready(busy, {"Others": 40.8})
            self.assertTrue(entry["unclear"])

    def test_a_late_echo_of_speech_shown_long_ago_gives_no_placeholder(self):
        pending = simple_recorder._PendingFinalsCoordinator()
        idle = {"You": True, "Others": True}
        with mock.patch.object(simple_recorder.time, "monotonic") as clock:
            clock.return_value = 0.0
            pending.add("Others", self.SPEECH, 0.0, 8.0, SAMPLES)
            clock.return_value = 1.0
            self.assertEqual(len(pending.flush_ready(idle)), 1)
            clock.return_value = 9.0
            self.assertEqual(pending.flush_ready(idle), [])
            pending.add("You", "", 0.2, 14.0, SAMPLES, unclear=True)
            clock.return_value = 10.0
            self.assertEqual(pending.flush_ready(idle), [])

    def test_a_dropped_placeholder_takes_no_other_with_it(self):
        self.assertEqual(
            self.shown([("You", "", 0.0, 2.0), ("Others", "", 0.5, 4.0, 2), ("You", "", 1.5, 4.5, 3)]),
            [("You", ""), ("You", "")],
        )

    def test_an_echo_itself_does_not_swallow_a_placeholder(self):
        said = "Wir müssen den Vertrag prüfen."
        self.assertEqual(
            self.shown([("You", said, 0.0, 3.0, 2), ("Others", said, 0.1, 3.1),
                        ("You", "", 0.2, 3.0)]),
            [("You", said), ("You", "")],
        )


class LiveAudioInputTests(unittest.TestCase):
    BLOCK_S = 0.032

    def input_for(self, stream):
        return simple_recorder._LiveAudioInput(stream, 4096, self.BLOCK_S)

    def test_hands_on_everything_in_whole_blocks(self):
        read_end, write_end = os.pipe()
        with open(read_end, "rb") as stream:
            audio = self.input_for(stream)
            for part in (b"a" * 3000, b"b" * 6000, b"c" * 100):
                os.write(write_end, part)
            os.close(write_end)
            blocks = list(iter(lambda: audio.next_block(lambda: False), None))
        self.assertEqual([len(block) for block in blocks], [4096, 4096, 908])
        self.assertEqual(b"".join(blocks), b"a" * 3000 + b"b" * 6000 + b"c" * 100)

    def test_stops_waiting_when_told_to(self):
        read_end, write_end = os.pipe()
        with open(read_end, "rb") as stream:
            audio = self.input_for(stream)
            self.assertIsNone(audio.next_block(lambda: True))
            os.close(write_end)
            self.assertIsNone(audio.next_block(lambda: False))

    def wait_until(self, condition):
        deadline = time.monotonic() + 5
        while not condition() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(condition())

    def test_has_time_only_while_little_audio_waits(self):
        read_end, write_end = os.pipe()
        with open(read_end, "rb") as stream:
            audio = self.input_for(stream)
            self.assertTrue(audio.has_time_for(2.4, pace=1))
            self.assertFalse(audio.has_time_for(2.6, pace=1))
            for _ in range(50):  # 1.6 s, as after loading the model
                os.write(write_end, bytes(4096))
            self.wait_until(lambda: not audio.has_time_for(1.0, pace=1))
            self.assertTrue(audio.has_time_for(0.8, pace=1))
            self.assertTrue(audio.has_time_for(2.0, pace=0.1))  # a fast machine catches up
            for _ in range(50):
                audio.next_block(lambda: False)
            self.assertTrue(audio.has_time_for(2.4, pace=1))  # caught up, also in a pause
            os.close(write_end)
            self.assertIsNone(audio.next_block(lambda: False))

    def test_has_no_time_when_audio_may_wait_in_front_of_it(self):
        read_end, write_end = os.pipe()
        with open(read_end, "rb") as stream:
            audio = self.input_for(stream)
            while not audio._blocks.full():
                os.write(write_end, bytes(4096))
            self.assertFalse(audio.has_time_for(0, pace=0))
            os.close(write_end)
            while audio.next_block(lambda: False):
                pass

    def test_reports_a_read_error(self):
        audio = self.input_for(mock.Mock(raw=mock.Mock(read=mock.Mock(side_effect=OSError("gone")))))
        with self.assertRaisesRegex(OSError, "gone"):
            audio.next_block(lambda: False)

    def test_time_runs_out_after_the_end(self):
        audio = self.input_for(io.BytesIO(b""))
        self.assertIsNone(audio.next_block(lambda: False))
        self.assertTrue(audio.has_time_for(2.0, pace=1))
        later = time.monotonic() + 1
        with mock.patch.object(simple_recorder.time, "monotonic", return_value=later):
            self.assertFalse(audio.has_time_for(2.0, pace=1))

    def test_is_behind_while_audio_waits_and_after_the_end(self):
        read_end, write_end = os.pipe()
        with open(read_end, "rb") as stream:
            audio = self.input_for(stream)
            self.assertFalse(audio.is_behind())
            for _ in range(50):  # 1.6 s
                os.write(write_end, bytes(4096))
            self.wait_until(audio.is_behind)
            for _ in range(50):
                audio.next_block(lambda: False)
            self.assertFalse(audio.is_behind())
            os.close(write_end)
            self.assertIsNone(audio.next_block(lambda: False))
            self.assertTrue(audio.is_behind())

    def test_there_are_no_previews_while_behind(self):
        pipe = simple_recorder._LiveVadPipeline(
            np=np, vad=None, sr=16000, SpeechStart=None, SpeechEnd=None,
            transcribe_samples=mock.Mock(return_value={"text": "Hallo."}),
            speaker="You", pending_finals=simple_recorder._PendingFinalsCoordinator(), language="de",
        )
        pipe.speech_samples = SAMPLES
        with mock.patch.object(pipe, "_emit") as emit:
            pipe.is_behind = lambda: True
            pipe._maybe_emit_partial()
            pipe.transcribe_samples.assert_not_called()
            pipe.is_behind = lambda: False  # the next one comes right after catching up
            pipe._maybe_emit_partial()
            emit.assert_called_once()

    def test_there_is_no_second_decode_without_time(self):
        pipe = simple_recorder._LiveVadPipeline(
            np=np, vad=None, sr=16000, SpeechStart=None, SpeechEnd=None,
            transcribe_samples=mock.Mock(return_value={"text": "Should not.", "unsure": True}),
            speaker="You", pending_finals=simple_recorder._PendingFinalsCoordinator(), language="de",
        )
        pipe.speech_samples = SAMPLES
        pipe.has_time_for = lambda seconds, pace: False
        pipe._finalise()
        pipe.transcribe_samples.assert_called_once()
        (entry,) = pipe.pending_finals.flush_all()
        self.assertTrue(entry["unclear"])


class LiveLanguageSettingTests(unittest.TestCase):
    def test_follows_the_setting_while_recording(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "config.json"
            setting = simple_recorder._LiveLanguageSetting(path, "de")
            self.assertEqual(setting.current(), "de")
            for mtime, content, expected in (
                (1, '{"language": "fr"}', "fr"), (2, '{"langu', "fr"), (3, "{}", "auto"),
                (4, '{"language": ["de"]}', "auto"),
            ):
                path.write_text(content, encoding="utf-8")
                os.utime(path, (mtime, mtime))
                self.assertEqual(setting.current(), expected)


class OnnxTranscribeSamplesTests(unittest.TestCase):
    def transcribe(self, logprob, **kwargs):
        result = SimpleNamespace(
            text="Hallo Welt. Ja gut.",
            tokens=[" Hallo", " Welt", ".", " Ja", " gut", "."],
            timestamps=[0.1, 0.4, 0.6, 1.2, 1.4, 1.6],
            logprobs=[logprob] * 6,
        )
        model = mock.Mock()
        model.recognize.return_value = result
        with mock.patch.object(_parakeet_onnx, "_load_model", return_value=model):
            return _parakeet_onnx.transcribe_samples(np.zeros(32000, np.float32), **kwargs)

    def test_skips_words_before_the_given_time(self):
        self.assertEqual(self.transcribe(-0.1)["text"], "Hallo Welt. Ja gut.")
        self.assertEqual(self.transcribe(-0.1, skip_seconds=1.0)["text"], "Ja gut.")
        self.assertIsNone(self.transcribe(-0.1, skip_seconds=1.9)["text"])

    def test_reports_low_confidence(self):
        self.assertFalse(self.transcribe(-0.1)["unsure"])
        self.assertTrue(self.transcribe(-0.7)["unsure"])


class MlxTranscribeSamplesTests(unittest.TestCase):
    def transcribe(self, confidence, **kwargs):
        def sentence(*words):
            tokens = [
                SimpleNamespace(text=text, start=start, end=start + 0.1, confidence=confidence)
                for text, start in words
            ]
            return SimpleNamespace(
                text="".join(t.text for t in tokens), start=tokens[0].start,
                end=tokens[-1].end, tokens=tokens,
            )

        model = mock.Mock()
        model.preprocessor_config.hop_length = 160
        model.generate.return_value = [SimpleNamespace(
            text=" Hallo Welt. Ja gut.",
            sentences=[
                sentence((" Hallo", 0.1), (" Welt.", 0.4)),
                sentence((" Ja", 1.2), (" gut.", 1.4)),
            ],
        )]
        mx = mock.MagicMock()
        mx.array = np.ndarray
        modules = {
            "mlx": mock.MagicMock(core=mx), "mlx.core": mx,
            "parakeet_mlx": mock.MagicMock(), "parakeet_mlx.audio": mock.MagicMock(),
        }
        with mock.patch.dict("sys.modules", modules), \
                mock.patch.object(_parakeet_mlx, "_load_model", return_value=model):
            return _parakeet_mlx.transcribe_samples(np.zeros(32000, np.float32), **kwargs)

    def test_skips_words_before_the_given_time(self):
        self.assertEqual(self.transcribe(0.99)["text"], "Hallo Welt. Ja gut.")
        self.assertEqual(self.transcribe(0.99, skip_seconds=1.0)["text"], "Ja gut.")
        self.assertIsNone(self.transcribe(0.99, skip_seconds=1.9)["text"])

    def test_reports_low_confidence(self):
        self.assertFalse(self.transcribe(0.99)["unsure"])
        self.assertTrue(self.transcribe(0.8)["unsure"])


if __name__ == "__main__":
    unittest.main()
