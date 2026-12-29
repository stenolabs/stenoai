"""Speech that Parakeet skipped is found and read once more.

The model and the voice activity detector are stand-ins: a "recording" is a list
of spoken words with their times, encoded in the samples (speech is loud, silence
is zero), and the model hears the words that lie inside the audio it is given.
"""
import tempfile
import unittest
import wave
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np

from src import _parakeet_onnx as onnx_backend
from src import skipped_speech
from src._heartbeat import set_chunk_heartbeat

RATE = 16000


def _sentence(start, *words, step=0.4):
    """Words of 0.3 s each, one every ``step`` seconds."""
    return [(" " + word, start + i * step, start + i * step + 0.3) for i, word in enumerate(words)]


class _LoudIsSpeech:
    """Detector stand-in: every loud block is speech."""

    def __init__(self):
        self.resets = 0

    def reset(self):
        self.resets += 1

    def predict(self, chunk):
        assert len(chunk) == 512
        return 1.0 if float(np.abs(chunk).max()) > 0.1 else 0.0


class _Model:
    """Knows what is said when. ``skips`` are times whose words it leaves out,
    unless it gets less than ``whole`` seconds of audio."""

    def __init__(self, spoken, skips=(), whole=35.0, logprob=-0.01):
        self.spoken = spoken
        self.skips = skips
        self.whole = whole
        self.logprob = logprob
        self.calls = []
        self.fail_on_piece = False
        self.samples = None

    def recognize(self, window, sample_rate):
        # The window is a view of the recording, so its place in it is known.
        offset = (window.__array_interface__["data"][0]
                  - self.samples.__array_interface__["data"][0]) // 4 / sample_rate
        length = len(window) / sample_rate
        self.calls.append((offset, offset + length))
        is_piece = length < self.whole
        if is_piece and self.fail_on_piece:
            raise RuntimeError("private words in the message")
        heard = [
            (tok, start, end) for tok, start, end in self.spoken
            if start >= offset - 0.01 and end <= offset + length + 0.01
            and (is_piece or not any(a <= start < b for a, b in self.skips))
        ]
        return SimpleNamespace(
            text="".join(tok for tok, _, _ in heard).strip(),
            tokens=[tok for tok, _, _ in heard],
            timestamps=[start - offset for _, start, _ in heard],
            end_timestamps=[end - offset for _, _, end in heard],
            logprobs=[self.logprob if is_piece else -0.01] * len(heard),
        )


def _samples(duration, *speech):
    samples = np.zeros(int(duration * RATE), dtype=np.float32)
    for start, end in speech:
        samples[int(start * RATE):int(end * RATE)] = 0.5
    return samples


class AddSkippedSpeechTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch("src.silero_vad.SileroVAD", _LoudIsSpeech)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(set_chunk_heartbeat, None)

    def _transcribe(self, model, samples, language=None):
        model.samples = samples
        with mock.patch.object(onnx_backend, "_load_model", return_value=model), \
                mock.patch.object(onnx_backend, "_load_wav_16k_mono", return_value=samples), \
                tempfile.NamedTemporaryFile(suffix=".wav") as audio:
            return onnx_backend.transcribe_file(Path(audio.name), language=language)

    def test_sentence_in_the_middle_of_a_short_file(self):
        spoken = (
            _sentence(1, "First", "one.") + _sentence(20, "Skipped", "words", "here.")
            + _sentence(40, "Last", "one.")
        )
        model = _Model(spoken, skips=[(19, 22)])
        result = self._transcribe(model, _samples(45, (1, 1.8), (20, 21.2), (40, 40.8)))
        self.assertEqual(result["text"], "First one. Skipped words here. Last one.")
        self.assertEqual(
            [segment["text"] for segment in result["segments"]],
            ["First one.", "Skipped words here.", "Last one."],
        )
        self.assertAlmostEqual(result["segments"][1]["start"], 20.0, delta=0.05)
        self.assertAlmostEqual(result["segments"][1]["end"], 21.1, delta=0.05)
        self.assertIsNone(result["window_coverage"])
        # One pass over the file, one over the skipped part and its margins.
        self.assertEqual(len(model.calls), 2)
        self.assertLess(model.calls[1][1] - model.calls[1][0], 3.0)

    def test_sentence_across_a_window_boundary_of_a_long_file(self):
        # Windows are 0-60, 45-105 and 90-150 s; both hear the overlap, neither
        # reports the sentence that starts in it.
        spoken = (
            _sentence(1, "First", "one.") + _sentence(59, "Skipped", "over", "the", "edge.")
            + _sentence(120, "Last", "one.")
        )
        model = _Model(spoken, skips=[(58, 62)])
        result = self._transcribe(model, _samples(130, (1, 1.8), (59, 60.6), (120, 120.8)))
        self.assertEqual(result["text"], "First one. Skipped over the edge. Last one.")
        self.assertEqual(result["window_coverage"], 1.0)

    def test_model_stops_before_the_end(self):
        spoken = _sentence(1, "First", "one.") + _sentence(70, "Never", "written", "down.")
        model = _Model(spoken, skips=[(69, 90)])
        # The last window is 45-90 s, too long for the stand-in to hear the end.
        result = self._transcribe(model, _samples(90, (1, 1.8), (70, 71.2)))
        self.assertEqual(len(model.calls), 3)
        self.assertEqual(result["text"], "First one. Never written down.")

    def test_words_at_the_edge_are_not_repeated(self):
        # The speech runs from the word before the gap to the word after it, so
        # the second reading hears both of them again.
        spoken = _sentence(
            10, "we", "take", "the", "blue", "train", "to", "the", "old", "harbor", "today."
        )
        model = _Model(spoken, skips=[(11.1, 12.9)])
        result = self._transcribe(model, _samples(40, (9.9, 14)))
        self.assertEqual(result["text"], "we take the blue train to the old harbor today.")

    def test_early_word_times_do_not_repeat_the_word(self):
        # Before the end of a window, words can come out up to 0.7 s early. The
        # second reading then places the same word inside the gap.
        class EarlyModel(_Model):
            def recognize(self, window, sample_rate):
                result = super().recognize(window, sample_rate)
                if len(window) / sample_rate >= self.whole:
                    result.timestamps = [t - 0.6 for t in result.timestamps]
                    result.end_timestamps = [t - 0.6 for t in result.end_timestamps]
                return result

        spoken = _sentence(10, "the", "old", "harbor.") + _sentence(12, "It", "is", "late.")
        model = EarlyModel(spoken, skips=[(11.9, 14)])
        result = self._transcribe(model, _samples(40, (10, 11.1), (12, 13.1)))
        self.assertEqual(result["text"], "the old harbor. It is late.")

    def test_word_that_was_really_said_twice_is_kept(self):
        spoken = _sentence(10, "Ja,", "ja,", "das", "geht.", step=0.5)
        model = _Model(spoken, skips=[(10.4, 13)])
        result = self._transcribe(model, _samples(40, (10, 11.8)))
        self.assertEqual(result["text"], "Ja, ja, das geht.")

    def test_early_and_misheard_neighbour_is_not_added_again(self):
        class Mishears(_Model):
            def recognize(self, window, sample_rate):
                result = super().recognize(window, sample_rate)
                if len(window) / sample_rate >= self.whole:
                    result.tokens = [" goes" if t == " go" else t for t in result.tokens]
                    result.timestamps = [t - 0.4 for t in result.timestamps]
                    result.end_timestamps = [t - 0.4 for t in result.end_timestamps]
                return result

        spoken = _sentence(10, "we", "go", "straight", "home", "now.")
        model = Mishears(spoken, skips=[(10.7, 13)])
        result = self._transcribe(model, _samples(40, (10, 11.9)))
        self.assertEqual(result["text"], "we goes straight home now.")

    def test_word_after_the_gap_is_not_added_again(self):
        # The first pass places what follows the gap too late.
        class LateModel(_Model):
            def recognize(self, window, sample_rate):
                result = super().recognize(window, sample_rate)
                if len(window) / sample_rate >= self.whole:
                    result.timestamps = [t + 0.5 for t in result.timestamps]
                    result.end_timestamps = [t + 0.5 for t in result.end_timestamps]
                return result

        spoken = _sentence(10, "It", "is", "late.", "Good", "night", "!")
        model = LateModel(spoken, skips=[(9, 11.1)])
        result = self._transcribe(model, _samples(40, (10, 12.4)))
        self.assertEqual(result["text"], "It is late. Good night !")

    def test_punctuation_that_stands_alone_is_kept(self):
        spoken = _sentence(1, "Oui.") + _sentence(
            20, "Tu", "viens", "demain", "?", "Super", "!", "On", "se", "retrouve."
        )
        model = _Model(spoken, skips=[(19, 25)])
        result = self._transcribe(model, _samples(50, (1, 1.3), (20, 23.5)))
        self.assertEqual(result["text"], "Oui. Tu viens demain ? Super ! On se retrouve.")

    def test_punctuation_after_the_gap_is_not_added_again(self):
        # The first pass has the question mark 0.3 s later than the second one.
        class LateMark(_Model):
            def recognize(self, window, sample_rate):
                result = super().recognize(window, sample_rate)
                if len(window) / sample_rate >= self.whole:
                    mark = result.tokens.index(" ?")
                    result.timestamps[mark] += 0.3
                    result.end_timestamps[mark] += 0.3
                return result

        spoken = _sentence(20, "Tu", "viens", "avec", "nous", "demain", "matin") + [
            (" ?", 22.4, 22.5), (" Oui.", 23.0, 23.3)
        ]
        model = LateMark(spoken, skips=[(20.7, 22.35)])
        result = self._transcribe(model, _samples(50, (20, 22.3), (23, 23.3)))
        self.assertEqual(result["text"], "Tu viens avec nous demain matin ? Oui.")

    def test_punctuation_of_an_earlier_piece_is_kept(self):
        spoken = _sentence(1, "Oui.") + _sentence(20, "Et", "toi", "?") + _sentence(
            26, "On", "y", "va"
        ) + [(" ?", 27.4, 27.5), (" Bon.", 28.0, 28.3)]
        model = _Model(spoken, skips=[(19, 27.35)])
        result = self._transcribe(
            model, _samples(50, (1, 1.3), (20, 20.8), (26, 27.3), (28, 28.3))
        )
        self.assertEqual(result["text"], "Oui. Et toi ? On y va ? Bon.")

    def test_result_without_any_word_stays_empty(self):
        # The caller then keeps the recording. Finding only a part would hide that.
        model = _Model(_sentence(20, "Guten", "Morgen."), skips=[(19, 22)])
        result = self._transcribe(model, _samples(50, (20, 20.8)))
        self.assertIsNone(result["text"])
        self.assertEqual(len(model.calls), 1)

    def test_word_at_the_cut_between_two_pieces_is_kept_once(self):
        # The later piece places everything 0.1 s earlier than the one before it.
        class Drifts(_Model):
            def recognize(self, window, sample_rate):
                result = super().recognize(window, sample_rate)
                if len(window) / sample_rate < self.whole and len(self.calls) % 2:
                    result.timestamps = [t - 0.1 for t in result.timestamps]
                    result.end_timestamps = [t - 0.1 for t in result.end_timestamps]
                return result

        for shift in (0.0, 0.1, 0.2, 0.3):
            spoken = _sentence(1, "First.") + _sentence(20 + shift, *[f"w{i}" for i in range(80)])
            model = Drifts(spoken, skips=[(19, 55)], whole=40.0)
            result = self._transcribe(model, _samples(59, (1, 1.3), (20, 52.3)))
            self.assertEqual(
                result["text"].split(), ["First."] + [f"w{i}" for i in range(80)], shift
            )

    def test_silence_is_not_read_again(self):
        model = _Model(_sentence(1, "First", "one."))
        result = self._transcribe(model, _samples(50, (1, 1.8)))
        self.assertEqual(result["text"], "First one.")
        self.assertEqual(len(model.calls), 1)

    def test_sound_without_words_adds_nothing(self):
        # Music that the detector takes for speech: read again in both rounds.
        model = _Model(_sentence(1, "First", "one."))
        result = self._transcribe(model, _samples(50, (1, 1.8), (20, 30)))
        self.assertEqual(result["text"], "First one.")
        self.assertEqual(len(model.calls), 4)

    def test_unsure_reading_is_dropped(self):
        spoken = _sentence(1, "First", "one.") + _sentence(20, "Made", "up", "words.")
        model = _Model(spoken, skips=[(19, 22)], logprob=-0.8)
        with self.assertLogs("src.skipped_speech", "INFO") as logs:
            result = self._transcribe(model, _samples(50, (1, 1.8), (20, 21.2)))
        self.assertEqual(result["text"], "First one.")
        self.assertIn("round 1: 1 pieces (1 unsure), 0 words added", logs.output[0])

    def test_reading_in_another_language_is_dropped(self):
        spoken = _sentence(1, "Guten", "Tag.") + _sentence(
            20, "this", "is", "what", "they", "would", "have", "said."
        )
        samples = _samples(50, (1, 1.8), (20, 22.8))
        model = _Model(spoken, skips=[(19, 24)])
        with self.assertLogs("src.skipped_speech", "INFO") as logs:
            result = self._transcribe(model, samples, language="de")
        self.assertEqual(result["text"], "Guten Tag.")
        self.assertIn("1 in another language", logs.output[0])
        # Three words are too few to tell.
        thanks = _sentence(1, "Guten", "Tag.") + _sentence(20, "Vielen", "Dank.")
        result = self._transcribe(
            _Model(thanks, skips=[(19, 24)]), _samples(50, (1, 1.8), (20, 20.8)), language="de"
        )
        self.assertEqual(result["text"], "Guten Tag. Vielen Dank.")
        # Without a choice of the user, the language is not checked.
        result = self._transcribe(_Model(spoken, skips=[(19, 24)]), samples, language="auto")
        self.assertIn("they would have said.", result["text"])

    def test_piece_the_model_skips_again_is_read_in_another_cut(self):
        class SkipsLongPieces(_Model):
            def recognize(self, window, sample_rate):
                self.whole = 12.0
                return super().recognize(window, sample_rate)

        spoken = _sentence(1, "First.") + _sentence(20, *[f"w{i}" for i in range(40)])
        model = SkipsLongPieces(spoken, skips=[(19, 40)])
        with self.assertLogs("src.skipped_speech", "INFO") as logs:
            result = self._transcribe(model, _samples(50, (1, 1.3), (20, 36)))
        self.assertEqual(result["text"].split(), ["First."] + [f"w{i}" for i in range(40)])
        self.assertIn("1 empty", logs.output[0])
        self.assertIn("filled", logs.output[1])

    def test_time_for_reading_again_is_limited(self):
        # Ten minutes that the detector takes for speech and the model does not.
        model = _Model(_sentence(1, "First", "one."))
        with self.assertLogs("src.skipped_speech", "INFO") as logs:
            self._transcribe(model, _samples(600, (1, 1.8), (5, 599)))
        again = sum(end - start for start, end in model.calls if end - start < 35)
        self.assertLessEqual(again, 300)
        self.assertIn("over the limit", logs.output[0])

    def test_failed_second_reading_keeps_the_result(self):
        spoken = _sentence(1, "First", "one.") + _sentence(20, "Skipped.", "Too.")
        model = _Model(spoken, skips=[(19, 22)])
        model.fail_on_piece = True
        with self.assertLogs("src.skipped_speech", "WARNING") as logs:
            result = self._transcribe(model, _samples(50, (1, 1.8), (20, 20.8)))
        self.assertEqual(result["text"], "First one.")
        self.assertNotIn("private", " ".join(logs.output))

    def test_missing_detector_keeps_the_result(self):
        model = _Model(_sentence(1, "First", "one."), skips=[(19, 22)])
        with mock.patch("src.silero_vad.SileroVAD", side_effect=FileNotFoundError("x")), \
                self.assertLogs(onnx_backend.logger, "WARNING"):
            result = self._transcribe(model, _samples(50, (1, 1.8), (20, 21.2)))
        self.assertEqual(result["text"], "First one.")

    def test_long_gap_keeps_the_heartbeat_alive(self):
        beats = []
        set_chunk_heartbeat(lambda done, total: beats.append((done, total)))
        model = _Model(_sentence(1, "First", "one."))
        self._transcribe(model, _samples(600, (1, 1.8)))
        windows = beats[-1][1]
        self.assertGreaterEqual(beats.count((windows, windows)), 9)
        self.assertEqual(beats, sorted(beats))

    def test_many_short_gaps_keep_the_heartbeat_alive(self):
        beats = []
        set_chunk_heartbeat(lambda done, total: beats.append((done, total)))
        spoken = [word for start in range(5, 595, 30) for word in _sentence(start, "Ja.")]
        self._transcribe(_Model(spoken), _samples(600, *[(s, e) for _, s, e in spoken]))
        self.assertGreaterEqual(beats.count(beats[-1]), 6)

    def test_unbroken_speech_is_read_in_bounded_pieces(self):
        spoken = _sentence(1, "First.") + _sentence(50, *[f"w{i}" for i in range(250)])
        model = _Model(spoken, skips=[(49, 160)])
        result = self._transcribe(model, _samples(290, (1, 1.3), (50, 150)))
        words = result["text"].split()
        self.assertEqual(words, ["First."] + [f"w{i}" for i in range(250)])
        pieces = [end - start for start, end in model.calls if end - start < 35]
        self.assertGreaterEqual(len(pieces), 4)
        self.assertLessEqual(max(pieces), 21.5)

    def test_late_full_stop_does_not_turn_the_times_back(self):
        spoken = [(" One", 1.0, 1.3), (".", 5.0, 5.1)] + _sentence(3, "Skipped", "words.") \
            + _sentence(8, "Last.")
        model = _Model(spoken, skips=[(2.9, 4.5)])
        result = self._transcribe(model, _samples(40, (1, 1.3), (3, 3.8), (8, 8.3)))
        self.assertEqual(result["text"], "One. Skipped words. Last.")
        times = [t for s in result["segments"] for t in (s["start"], s["end"])]
        self.assertEqual(times, sorted(times))


class RepeatedWordsTests(unittest.TestCase):
    """Which words of a second reading are new."""

    @staticmethod
    def _words(*words):
        return [
            onnx_backend._Word([" " + text], [(start, start + 0.3)]) for text, start in words
        ]

    def _new(self, heard, before=(), after=(), read=(0.0, 100.0)):
        words = self._words(*heard)
        words = words[skipped_speech._repeated_words(words, self._words(*before)[::-1], *read):]
        count = skipped_speech._repeated_words(words[::-1], self._words(*after), *read)
        return " ".join(word.text for word in words[:len(words) - count] if word.text)

    def test_repeated_word_that_belongs_to_the_gap_is_kept(self):
        heard = [("ist", 10.4), ("das", 10.96), ("Problem", 11.4)]
        self.assertEqual(self._new(heard, before=[("Das", 10.0)]), "ist das problem")

    def test_same_words_placed_later_are_dropped(self):
        heard = [("the", 10.6), ("old", 11.0), ("harbor", 11.4), ("It", 12.0)]
        before = [("the", 10.0), ("old", 10.4), ("harbor", 10.8)]
        self.assertEqual(self._new(heard, before=before), "it")
        self.assertEqual(self._new(heard, after=[("It", 12.5), ("is", 12.9)], read=(9, 12.4)), "the old harbor")

    def test_word_that_occurs_before_and_after_the_edge_is_kept(self):
        heard = [("I", 10.6), ("saw", 10.8), ("the", 11.2), ("cat", 11.4)]
        self.assertEqual(self._new(heard, after=[("The", 12.15), ("dog", 12.55)]), "i saw the cat")

    def test_punctuation_between_misheard_neighbours(self):
        heard = [("oui", 10.0), ("!", 10.3), ("allons", 10.5), ("vite", 10.9)]
        before = [("oui", 9.6), ("!", 9.9), ("allant", 10.1)]
        self.assertEqual(self._new(heard, before=before), "vite")

    def test_first_word_of_the_reading_can_be_a_real_repetition(self):
        heard = [("Nicht", 10.93), ("alle", 11.3)]
        before = [("Das", 9.2), ("geht", 9.55), ("nicht", 9.95)]
        self.assertEqual(self._new(heard, before=before, read=(10.29, 13)), "nicht alle")
        # Most of the word before it would have been audible.
        long_word = onnx_backend._Word([" funktioniert"], [(9.15, 9.85)])
        before = [*self._words(("nicht", 9.95)), long_word]
        readings = self._words(("Nicht", 10.8), ("alle", 11.15))
        self.assertEqual(skipped_speech._repeated_words(readings, before, 10.1, 14), 0)

    def test_word_placed_beyond_the_cut_is_not_lost(self):
        # The first piece places "nicht" behind the cut, the second one before the
        # middle of the word before it.
        first = self._words(("Wir", 19.4), ("sind", 19.93), ("nicht", 20.09))
        second = self._words(("sind", 19.78), ("nicht", 19.92), ("bereit", 20.4))
        readings = iter([first, second])
        with mock.patch.object(skipped_speech, "_speech_runs", return_value=[(0.128, 28.0)]):
            words, _ = skipped_speech._one_round(
                [], np.zeros(30 * RATE, dtype=np.float32),
                lambda start, end: [(word, []) for word in next(readings)],
                _LoudIsSpeech(), lambda new, logprobs: None, lambda: None,
                20.0, 0.7, 100.0, Counter(),
            )
        self.assertEqual([word.text for word in words], ["wir", "sind", "nicht", "bereit"])


class SpeechPiecesTests(unittest.TestCase):
    def test_short_noises_do_not_make_a_piece(self):
        self.assertEqual(skipped_speech._speech_pieces([(1.0, 1.3), (10.0, 10.3)], 20), [])

    def test_neighbouring_runs_are_read_together(self):
        self.assertEqual(
            skipped_speech._speech_pieces([(1.0, 2.0), (3.5, 4.0), (9.0, 10.0)], 20),
            [(1.0, 4.0), (9.0, 10.0)],
        )

    def test_short_word_next_to_long_speech_is_read(self):
        self.assertEqual(
            skipped_speech._speech_pieces([(0.0, 0.4), (1.5, 20.5)], 20), [(0.0, 0.4), (1.5, 20.5)]
        )

    def test_long_speech_is_cut_at_its_longest_late_pause(self):
        runs = [(0.0, 5.0), (6.5, 12.0), (12.8, 15.0), (15.2, 19.0), (19.2, 30.0)]
        self.assertEqual(
            skipped_speech._speech_pieces(runs, 20), [(0.0, 12.0), (12.8, 30.0)]
        )


class BundledDetectorTests(unittest.TestCase):
    """The real Silero model on a real WAV file; only the ASR model is a stand-in."""

    def _calls(self, pcm):
        try:
            import onnxruntime  # noqa: F401
        except ImportError:
            self.skipTest("onnxruntime is not installed")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "audio.wav"
            with wave.open(str(path), "wb") as audio:
                audio.setnchannels(1)
                audio.setsampwidth(2)
                audio.setframerate(RATE)
                audio.writeframes(pcm.astype("<i2").tobytes())
            model = mock.Mock()
            model.recognize.side_effect = [
                SimpleNamespace(text="Yes.", tokens=[" Yes."], timestamps=[0.5], logprobs=[-0.1])
            ] + [SimpleNamespace(text="", tokens=[], timestamps=[], logprobs=[])] * 9
            with mock.patch.object(onnx_backend, "_load_model", return_value=model), \
                    mock.patch.object(onnx_backend.logger, "warning") as warning:
                self.assertEqual(onnx_backend.transcribe_file(path)["text"], "Yes.")
            warning.assert_not_called()
        return model.recognize.call_args_list

    def test_speech_is_read_again_and_noise_is_not(self):
        noise = np.random.default_rng(1).standard_normal(20 * RATE) * 30
        self.assertEqual(len(self._calls(noise)), 1)

        lead_in = Path(onnx_backend.__file__).parent / "data" / "lead_in_en.wav"
        with wave.open(str(lead_in)) as audio:
            speech = np.frombuffer(audio.readframes(audio.getnframes()), dtype="<i2")
        noise[10 * RATE:10 * RATE + len(speech)] += speech
        first, *again = self._calls(noise)
        self.assertEqual(len(first.args[0]), len(noise))
        self.assertTrue(again)
        for call in again:
            self.assertLess(len(call.args[0]), len(speech) + 4 * RATE)


if __name__ == "__main__":
    unittest.main()
