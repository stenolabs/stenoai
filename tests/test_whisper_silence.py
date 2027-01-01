"""whisper.cpp gets no long silence, and its times are those of the recording."""

import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from src import whisper_silence
from src.transcriber import WhisperTranscriber
from src.whisper_silence import Part, original_times

SPEECH = Path(__file__).resolve().parents[1] / "src" / "data" / "lead_in_de.wav"
RATE = 16000


def silence(seconds):
    return np.zeros(int(seconds * RATE), dtype="<i2")


def speech():
    with wave.open(str(SPEECH), "rb") as wf:
        assert (wf.getframerate(), wf.getnchannels()) == (RATE, 1)
        return np.frombuffer(wf.readframes(wf.getnframes()), dtype="<i2")


SECONDS = len(speech()) / RATE


class FakeWhisper:
    """Hears one segment from ``t0`` to ``t1``."""

    def __init__(self, t0=0.0, t1=1.0):
        self.segment = SimpleNamespace(text="Guten Tag", t0=t0 * 100, t1=t1 * 100)
        self.heard = []  # seconds of audio, per call
        self.files = []

    def _listen(self, media):
        self.files.append(Path(media))
        with wave.open(media, "rb") as wf:
            self.heard.append(wf.getnframes() / RATE)

    def auto_detect_language(self, media=None):
        self._listen(media)
        return ("de", 0.9), {}

    def transcribe(self, media=None, language=None, new_segment_callback=None):
        self._listen(media)
        return [self.segment]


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
                wf.writeframes(np.concatenate(parts).tobytes())
            with patch.object(transcriber, "_whisper_decoder_for", return_value=model):
                result = transcriber._run_whisper_cpp(path, language)
            self.assertTrue(path.exists())
        self.assertFalse([file for file in model.files if file.exists()])
        return result

    def test_long_silence_is_shortened_for_the_language_and_the_text(self):
        model = FakeWhisper(t0=0, t1=5 + SECONDS)
        result = self.run_on(model, silence(40), speech(), silence(30))
        self.assertEqual(len(model.heard), 2)
        for seconds in model.heard:
            self.assertAlmostEqual(seconds, 5 + SECONDS + 5, delta=0.5)
        self.assertAlmostEqual(result["segments"][0]["start"], 40, delta=0.5)
        self.assertAlmostEqual(result["segments"][0]["end"], 40 + SECONDS, delta=0.5)
        self.assertEqual(result["duration_seconds"], 70 + SECONDS)

    def test_other_pauses_are_left_alone(self):
        model = FakeWhisper()
        self.run_on(model, silence(15), speech(), silence(19), speech(), silence(15), language="de")
        self.assertEqual(model.heard, [49 + 2 * SECONDS])
        self.assertEqual(model.files[0].name, "audio.wav")

    def test_quiet_speech_and_noise_are_no_silence(self):
        noise = np.random.default_rng(1).normal(size=40 * RATE)
        loudest = float(np.sqrt(np.mean(speech().astype(float) ** 2)))
        for quiet in (speech() * (33 / loudest), noise * 33):  # -60 dBFS
            quiet = quiet.astype("<i2")
            model = FakeWhisper(t0=11, t1=12)
            result = self.run_on(model, silence(40), quiet, silence(40), language="de")
            self.assertAlmostEqual(model.heard[0], 10 + len(quiet) / RATE, delta=1.5)
            self.assertAlmostEqual(result["segments"][0]["start"], 46, delta=1.5)

    def test_a_pause_of_exactly_the_limit_is_left_alone_wherever_it_is(self):
        sound = np.full(RATE // 10, 1000, dtype="<i2")
        for lead in (0, 7, 121):  # in seconds, the last would not add up
            model = FakeWhisper()
            self.run_on(model, *[sound] * lead, sound, silence(20), sound, language="de")
            self.assertEqual(model.files[0].name, "audio.wav")

    def test_nothing_is_made_up_for_a_silent_recording(self):
        model = FakeWhisper()
        result = self.run_on(model, silence(40))
        self.assertEqual((result["text"], result["segments"], model.heard), (None, [], []))

    def test_a_file_without_audio_is_broken_rather_than_silent(self):
        model = FakeWhisper()
        self.run_on(model, silence(0), language="de")
        self.assertEqual(model.heard, [0])

    def test_a_full_disk_costs_no_transcript(self):
        model = FakeWhisper()
        targets = []

        def full(_wav, _parts, target):
            targets.append(Path(target))
            raise OSError("No space left on device")

        with patch.object(whisper_silence, "_copy", side_effect=full), \
            self.assertLogs("src.whisper_silence", "WARNING"):
            result = self.run_on(model, silence(40), speech(), language="de")
        self.assertEqual(model.heard, [40 + SECONDS])
        self.assertEqual(result["text"], "Guten Tag")
        self.assertEqual([target.exists() for target in targets], [False])


class OriginalTimesTests(unittest.TestCase):
    # Sound from 40 to 50 and from 100 to 104, with five seconds kept around each.
    PARTS = [
        Part(*(seconds * RATE for seconds in part))
        for part in ((35, 55, 40, 50, 0), (95, 109, 100, 104, 20))
    ]

    def check(self, start, end, expected):
        self.assertEqual(original_times(self.PARTS, start, end), expected)

    def test_each_part_has_its_own_shift(self):
        self.check(6, 14, (41, 49))
        self.check(26, 28, (101, 103))

    def test_a_segment_does_not_reach_across_the_silence(self):
        self.check(14, 29, (100, 104))  # starts where the one before ended
        self.check(5, 26, (40, 50))  # ends where the next one starts

    def test_a_segment_in_the_silence_counts_for_the_sound_next_to_it(self):
        self.check(16, 18, (50, 50))
        self.check(22, 24, (100, 100))


if __name__ == "__main__":
    unittest.main()
