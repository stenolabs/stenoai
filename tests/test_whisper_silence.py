"""whisper.cpp decodes speech only: silence is cut out, and not listened to for the language."""

import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from src.transcriber import WhisperTranscriber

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
    def run_on(self, model, *parts, language="auto"):
        transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
        transcriber.model = model
        transcriber.model_size = "large-v3-turbo"
        transcriber.backend = "whisper.cpp"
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

    def test_whisper_gets_the_bundled_voice_detection_model(self):
        model = FakeWhisper()
        self.run_on(model, self.speech(), language="de")
        self.assertIs(model.calls[0]["vad"], True)
        self.assertTrue(Path(model.calls[0]["vad_model_path"]).is_file())

    def test_speech_is_not_lost_when_voice_detection_fails(self):
        model = FakeWhisper(heard=["", "Guten Tag"])
        result = self.run_on(model, self.speech(), self.silence(1), language="de")
        self.assertEqual(result["text"], "Guten Tag")
        self.assertEqual([call["vad"] for call in model.calls], [True, False])

    def test_a_missing_voice_detection_model_does_not_stop_the_transcription(self):
        model = FakeWhisper()
        with patch("src.silero_vad._resolve_model_path", side_effect=FileNotFoundError("gone")):
            result = self.run_on(model, self.speech(), language="de")
        self.assertEqual(result["text"], "Guten Tag")
        self.assertIs(model.calls[0]["vad"], False)


if __name__ == "__main__":
    unittest.main()
