"""whisper.cpp decodes speech only: silence is cut out, and not listened to for the language."""

import importlib.util
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from src.transcriber import WhisperTranscriber
from src.whisper_vad import vad_arguments

SPEECH = Path(__file__).resolve().parents[1] / "src" / "data" / "lead_in_de.wav"
RATE = 16000


class FakeWhisper:
    def __init__(self, heard=("Guten Tag",)):
        self.heard = list(heard)
        self.calls = []
        self.offset_ms = None

    def auto_detect_language(self, media=None, offset_ms=None):
        self.offset_ms = offset_ms
        return ("de", 0.9), {}

    def transcribe(self, media=None, new_segment_callback=None, **params):
        self.calls.append(params)
        text = self.heard.pop(0)
        return [SimpleNamespace(text=text, t0=0, t1=100)] if text else []


class WhisperSilenceTests(unittest.TestCase):
    @staticmethod
    def transcriber(model):
        transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
        transcriber.model = model
        transcriber.model_size = "large-v3-turbo"
        transcriber.backend = "whisper.cpp"
        return transcriber

    def run_on(self, model, *parts, language="auto", transcriber=None):
        transcriber = transcriber or self.transcriber(model)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "audio.wav"
            with wave.open(str(path), "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(RATE)
                for part in parts:
                    wf.writeframes(part.astype("<i2").tobytes())
            with patch.object(transcriber, "_whisper_decoder_for", return_value=model):
                return transcriber._run_whisper_cpp(path, language)

    @staticmethod
    def silence(seconds):
        return np.zeros(int(seconds * RATE))

    @staticmethod
    def speech():
        with wave.open(str(SPEECH), "rb") as wf:
            assert (wf.getframerate(), wf.getnchannels()) == (RATE, 1)
            return np.frombuffer(wf.readframes(wf.getnframes()), dtype="<i2")

    @classmethod
    def short_word(cls):
        """160 ms of speech, too short for the detector's default of 250."""
        return cls.speech()[int(0.8 * RATE):RATE]

    def test_the_language_is_detected_where_speech_starts(self):
        click = np.zeros(RATE)
        click[:400] = 20000
        model = FakeWhisper()
        self.run_on(model, self.silence(5), click, self.silence(34), self.speech(), self.silence(1))
        self.assertAlmostEqual(model.offset_ms, 40_000, delta=700)

    def test_a_silent_recording_is_looked_at_from_the_start(self):
        model = FakeWhisper(heard=[""])
        result = self.run_on(model, self.silence(40))
        self.assertEqual(model.offset_ms, 0)
        self.assertIsNone(result["text"])
        self.assertEqual(len(model.calls), 1)

    def test_silence_is_cut_out_with_the_arguments_for_it(self):
        arguments = {"vad": True, "vad_model_path": "model.bin"}
        model = FakeWhisper()
        with patch("src.transcriber.vad_arguments", return_value=arguments):
            self.run_on(model, self.speech(), language="de")
        self.assertEqual(model.calls, [{"language": "de", **arguments}])

    def test_the_bundled_model_is_used_and_short_words_count(self):
        bindings = SimpleNamespace(
            whisper_vad_default_params=lambda: SimpleNamespace(min_speech_duration_ms=250)
        )
        with patch.dict("sys.modules", {"_pywhispercpp": bindings}):
            arguments = vad_arguments()
        self.assertTrue(arguments["vad"])
        self.assertTrue(Path(arguments["vad_model_path"]).is_file())
        self.assertEqual(arguments["vad_params"].min_speech_duration_ms, 100)

    @unittest.skipUnless(importlib.util.find_spec("_pywhispercpp"), "pywhispercpp is not installed")
    def test_the_installed_bindings_take_the_arguments(self):
        self.assertEqual(vad_arguments()["vad_params"].min_speech_duration_ms, 100)

    def test_a_short_word_counts_as_speech(self):
        model, fresh = FakeWhisper(heard=[""]), FakeWhisper()
        with patch("src.transcriber.vad_arguments", return_value={"vad": True}), \
            patch.object(WhisperTranscriber, "_fresh_whisper_decoder", return_value=fresh), \
            patch.object(WhisperTranscriber, "_free_whisper_decoder"):
            result = self.run_on(model, self.silence(40), self.short_word(), self.silence(1))
        self.assertEqual(result["text"], "Guten Tag")
        self.assertAlmostEqual(model.offset_ms, 40_000, delta=200)

    def test_longer_speech_says_more_about_the_language_than_a_short_sound(self):
        model = FakeWhisper()
        self.run_on(model, self.silence(5), self.short_word(), self.silence(35), self.speech(), self.silence(1))
        self.assertAlmostEqual(model.offset_ms, 40_200, delta=700)

    def test_a_decoder_that_cannot_be_freed_costs_no_transcript(self):
        bindings = SimpleNamespace()
        with patch.dict("sys.modules", {"_pywhispercpp": bindings}), \
            self.assertLogs("src.transcriber", "WARNING"):
            WhisperTranscriber._free_whisper_decoder(SimpleNamespace(_params=None))

    def test_speech_is_not_lost_when_voice_detection_does_not_load(self):
        model, fresh = FakeWhisper(heard=[""]), FakeWhisper()
        with patch("src.transcriber.vad_arguments", return_value={"vad": True}), \
            patch.object(WhisperTranscriber, "_fresh_whisper_decoder", return_value=fresh), \
            patch.object(WhisperTranscriber, "_free_whisper_decoder") as free:
            result = self.run_on(model, self.speech(), self.silence(1), language="de")
        self.assertEqual(result["text"], "Guten Tag")
        self.assertEqual((model.calls, fresh.calls), ([{"language": "de", "vad": True}], [{"language": "de"}]))
        free.assert_called_once_with(fresh)

    def test_voice_detection_that_has_worked_is_believed(self):
        model = FakeWhisper(heard=["Guten Tag", ""])
        with patch("src.transcriber.vad_arguments", return_value={"vad": True}):
            transcriber = self.transcriber(model)
            self.run_on(model, self.speech(), self.silence(1), language="de", transcriber=transcriber)
            result = self.run_on(model, self.speech(), self.silence(1), language="de", transcriber=transcriber)
        self.assertIsNone(result["text"])
        self.assertEqual(len(model.calls), 2)

    def test_a_missing_model_does_not_stop_the_transcription(self):
        model = FakeWhisper()
        with patch("src.whisper_vad._resolve_model_path", side_effect=FileNotFoundError("gone")):
            result = self.run_on(model, self.speech(), language="de")
        self.assertEqual(result["text"], "Guten Tag")
        self.assertEqual(model.calls, [{"language": "de", "vad": False}])


if __name__ == "__main__":
    unittest.main()
