"""whisper.cpp gets no long silence, and its times are those of the recording."""

import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from src.transcriber import WhisperTranscriber
from src.whisper_silence import Part, misses_speech, most_speech, read_first_sounds, read_from, read_part, split_at_silence

SPEECH = Path(__file__).resolve().parents[1] / "src" / "data" / "lead_in_de.wav"
RATE = 16000


def silence(seconds):
    return np.zeros(int(seconds * RATE), dtype="<i2")


def speech():
    with wave.open(str(SPEECH), "rb") as wf:
        assert (wf.getframerate(), wf.getnchannels()) == (RATE, 1)
        return np.frombuffer(wf.readframes(wf.getnframes()), dtype="<i2")


SECONDS = len(speech()) / RATE


def write(folder, *parts):
    path = Path(folder) / "recording.wav"
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(RATE)
        wf.writeframes(np.concatenate(parts).tobytes())
    return path


class FakeWhisper:
    """Hears one segment from ``t0`` to ``t1`` in all that it gets."""

    def __init__(self, t0=0.0, t1=1.0):
        self.segment = SimpleNamespace(text="Guten Tag", t0=t0 * 100, t1=t1 * 100)
        self.told_from = None  # seconds of audio for the language
        self.heard = []  # the same for the text, per call
        self.whole_files = 0

    def _seconds(self, media):
        if isinstance(media, np.ndarray):
            assert media.dtype == np.float32 and np.abs(media).max() <= 1
            return len(media) / RATE
        self.whole_files += 1
        with wave.open(media, "rb") as wf:
            return wf.getnframes() / RATE

    def auto_detect_language(self, media=None):
        self.told_from = self._seconds(media)
        return ("de", 0.9), {}

    def transcribe(self, media=None, language=None, new_segment_callback=None):
        self.heard.append(self._seconds(media))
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
            self.assertEqual(list(Path(tmp).iterdir()), [path])
        return result

    def test_long_silence_is_left_out_for_the_language_and_the_text(self):
        model = FakeWhisper(t0=0, t1=5 + SECONDS)
        result = self.run_on(model, silence(40), speech(), silence(30))
        self.assertAlmostEqual(model.told_from, SECONDS, delta=0.5)
        self.assertAlmostEqual(model.heard[0], 5 + SECONDS + 5, delta=0.5)
        self.assertEqual(len(model.heard), 1)
        self.assertAlmostEqual(result["segments"][0]["start"], 40, delta=0.5)
        self.assertAlmostEqual(result["segments"][0]["end"], 40 + SECONDS, delta=0.5)
        self.assertEqual(result["duration_seconds"], 70 + SECONDS)

    def test_what_a_long_silence_separates_is_transcribed_one_by_one(self):
        loudest = float(np.abs(speech().astype(float)).max())
        quiet = (speech() * (40 / loudest)).astype("<i2")  # mostly below -70 dBFS
        model = FakeWhisper(t0=6, t1=7)
        with patch("src.transcriber._emit_heartbeat") as beat:
            result = self.run_on(model, speech(), silence(40), quiet, silence(25), speech())
        self.assertEqual(beat.call_count, 3)
        self.assertAlmostEqual(model.told_from, 3 * SECONDS, delta=2)
        self.assertEqual(len(model.heard), 3)
        for seconds, expected in zip(model.heard, (SECONDS + 5, SECONDS + 10, SECONDS + 5)):
            self.assertAlmostEqual(seconds, expected, delta=1.5)
        starts = [segment["start"] for segment in result["segments"]]
        self.assertAlmostEqual(starts[1], SECONDS + 41, delta=1.5)
        self.assertAlmostEqual(starts[2], 2 * SECONDS + 66, delta=1.5)
        self.assertEqual(result["text"], "Guten Tag Guten Tag Guten Tag")

    def test_whisper_hears_the_recording_unchanged(self):
        sound = np.arange(-20000, 20000, dtype="<i2")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "audio.wav"
            with wave.open(str(path), "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(RATE)
                wf.writeframes(np.concatenate((silence(40), *[sound] * 40, silence(40))).tobytes())
            (part,) = split_at_silence(path)
            heard = read_part(path, part)
            told = read_first_sounds(path, [part])
        self.assertEqual((heard.dtype, len(told)), (np.float32, 30 * RATE))
        expected = np.concatenate((silence(5), *[sound] * 40, silence(5)))
        np.testing.assert_array_equal(heard * 32768, expected)
        np.testing.assert_array_equal(told * 32768, expected[5 * RATE:35 * RATE])

    def test_other_pauses_are_left_alone(self):
        model = FakeWhisper()
        self.run_on(model, silence(15), speech(), silence(19), speech(), silence(15), language="de")
        self.assertEqual(model.heard, [49 + 2 * SECONDS])
        self.assertEqual(model.whole_files, 1)

    def test_a_pause_of_exactly_the_limit_is_left_alone_wherever_it_is(self):
        sound = np.full(RATE // 10, 1000, dtype="<i2")
        for lead in (0, 7, 121):  # in seconds, the last would not add up
            model = FakeWhisper()
            self.run_on(model, *[sound] * lead, sound, silence(20), sound, language="de")
            self.assertEqual(model.whole_files, 1)

    def test_nothing_is_made_up_for_a_silent_recording(self):
        dither = np.random.default_rng(1).integers(-1, 2, 40 * RATE).astype("<i2")
        for silent in (silence(40), dither):
            model = FakeWhisper()
            result = self.run_on(model, silent)
            self.assertEqual((result["text"], result["segments"], model.heard), (None, [], []))

    def test_a_recording_that_is_very_quiet_throughout_is_transcribed(self):
        loudest = float(np.abs(speech().astype(float)).max())
        model = FakeWhisper()
        result = self.run_on(model, (speech() * (20 / loudest)).astype("<i2"), language="de")
        self.assertEqual(model.heard, [SECONDS])
        self.assertEqual(result["text"], "Guten Tag")

    def test_a_file_without_audio_is_broken_rather_than_silent(self):
        model = FakeWhisper()
        self.run_on(model, silence(0), language="de")
        self.assertEqual(model.heard, [0])

    def test_a_file_that_was_cut_off_is_transcribed_up_to_there(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "audio.wav"
            with wave.open(str(path), "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(RATE)
                wf.writeframes(np.concatenate((silence(40), speech(), silence(10))).tobytes())
            whole = path.read_bytes()
            path.write_bytes(whole[:-9 * 2 * RATE])
            (part,) = split_at_silence(path)
            self.assertAlmostEqual(len(read_part(path, part)) / RATE, 5 + SECONDS + 1, delta=0.5)

    def test_the_language_is_told_from_a_second_at_least(self):
        model = FakeWhisper()
        self.run_on(model, silence(40), np.full(10, 1000, dtype="<i2"))
        self.assertEqual(model.told_from, 1)

    def unsure(self, *answers):
        """The language and its probability when whisper.cpp answers this, and what it was asked about."""
        model = FakeWhisper()
        noise = (np.random.default_rng(1).normal(size=60 * RATE) * 10).astype("<i2")
        with patch.object(model, "auto_detect_language", side_effect=answers) as asked:
            result = self.run_on(model, noise, speech(), noise, *[speech()] * 3, noise[:35 * RATE + 7])
        return (result["detected_language"], result["detected_language_probability"]), asked.call_args_list

    def test_an_unsure_language_is_told_from_where_most_is_said(self):
        language, (_, asked) = self.unsure((("ja", .44), {}), (("en", .98), {}))
        self.assertEqual(language, ("en", .98))
        heard = asked.kwargs["media"]
        self.assertEqual(len(heard), 30 * RATE)
        # The three sentences in a row are in it, not the single one before.
        said = 3 * np.sum((speech() / 32768) ** 2)
        self.assertAlmostEqual(np.sum(heard ** 2) / said, 1, delta=.01)

    def test_the_surer_language_counts(self):
        self.assertEqual(self.unsure((("en", .6), {}), (("nl", .5), {}))[0], ("en", .6))
        language, asked = self.unsure((("en", .9), {}))
        self.assertEqual((language, len(asked)), (("en", .9), 1))

    def test_the_first_language_stays_if_the_second_check_fails(self):
        with self.assertLogs("src.transcriber", "WARNING"):
            self.assertEqual(self.unsure((("en", .6), {}), RuntimeError("gone"))[0], ("en", .6))

    def test_most_is_said_in_a_short_or_silent_file(self):
        for seconds in (0, .5, 12.34):
            with tempfile.TemporaryDirectory() as tmp:
                path = write(tmp, silence(seconds))
                self.assertIsNone(most_speech(path))
                self.assertEqual(len(read_from(path, 0)), max(RATE, int(seconds * RATE)))
                self.assertEqual(len(read_from(path, 60 * RATE)), RATE)

    def test_the_first_language_stays_if_nothing_is_loud(self):
        quiet = (speech() * .003).astype("<i2")
        model = FakeWhisper()
        with patch.object(model, "auto_detect_language", return_value=(("de", .3), {})) as asked:
            result = self.run_on(model, silence(40), quiet)
        self.assertEqual((result["detected_language"], asked.call_count), ("de", 1))

    def test_the_recording_is_passed_on(self):
        for crash in (False, True):
            transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
            transcriber.backend = "parakeet-tdt-v3" if crash else "whisper.cpp"
            with tempfile.TemporaryDirectory() as tmp:
                path = write(tmp, speech())
                raised = Path(tmp) / "raised.wav"
                with patch.object(transcriber, "_preprocess_audio", return_value=(raised, False)), \
                    patch.object(transcriber, "_run_parakeet", side_effect=RuntimeError("gone")), \
                    patch.object(transcriber, "_build_whisper_fallback", return_value=True), \
                    patch.object(transcriber, "_run_whisper_cpp", return_value={"text": "a"}) as run:
                    transcriber.transcribe_audio(path, "auto")
                self.assertEqual(run.call_args.args, (raised, "auto", path))

    def test_whisper_gets_the_surer_language(self):
        model = FakeWhisper()
        noise = (np.random.default_rng(1).normal(size=60 * RATE) * 10).astype("<i2")
        with patch.object(model, "auto_detect_language", side_effect=[(("en", .4), {}), (("he", .97), {})]), \
            patch.object(model, "transcribe", return_value=[]) as transcribe, \
            patch.object(WhisperTranscriber, "_whisper_decoder_for", return_value=model), \
            tempfile.TemporaryDirectory() as tmp:
            transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
            transcriber.model = model
            transcriber._run_whisper_cpp(write(tmp, noise, speech()), "auto")
            transcriber._whisper_decoder_for.assert_called_once_with("he")
        self.assertEqual(transcribe.call_args.kwargs["language"], "he")

    def test_where_most_is_said_is_looked_up_in_the_recording(self):
        transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
        transcriber.model = model = FakeWhisper()
        noise = (np.random.default_rng(1).normal(size=60 * RATE) * 50).astype("<i2")
        with tempfile.TemporaryDirectory() as tmp, \
            patch.object(model, "auto_detect_language", return_value=(("en", .98), {})) as asked:
            raised = Path(tmp) / "raised.wav"
            write(tmp, noise * 20, *[speech()] * 5).rename(raised)
            path = write(tmp, noise, *[speech()] * 5)
            self.assertEqual(transcriber._surer_language(raised, path, "ja", .44), ("en", .98))
            self.assertEqual(sorted(Path(tmp).iterdir()), [raised, path])
            self.assertGreater(most_speech(path), 55 * RATE)
            self.assertEqual(most_speech(raised), 0)
            expected = read_from(raised, most_speech(path))
        np.testing.assert_array_equal(asked.call_args.kwargs["media"], expected)

    def test_a_file_that_cannot_be_read_goes_to_whisper_as_it_is(self):
        model = FakeWhisper()
        with patch("src.whisper_silence._sounds", side_effect=OSError("gone")), \
            self.assertLogs("src.whisper_silence", "WARNING"):
            self.run_on(model, silence(40), speech(), language="de")
        self.assertEqual(model.heard, [40 + SECONDS])


class MissesSpeechTests(unittest.TestCase):
    SENTENCE = "Laut Polizei wird der Fahrer des Fahrzeugs gesucht."

    def unheard(self, text, *parts, start=40, end=None):
        """With this text from ``start`` to ``end``."""
        end = end or sum(map(len, parts)) / RATE
        with tempfile.TemporaryDirectory() as tmp:
            path = write(tmp, *parts)
            return misses_speech(path, [{"text": text, "start": start, "end": end}])

    def noise(self, seconds, level=10):  # -70 dBFS
        return (np.random.default_rng(1).normal(size=int(seconds * RATE)) * level).astype("<i2")

    def test_hardly_any_text_after_a_noisy_start(self):
        for level in (4, 10, 18, 60):  # -78 to -55 dBFS
            parts = (self.noise(40, level), speech())
            self.assertTrue(self.unheard("Vielen Dank.", *parts))
            self.assertFalse(self.unheard(self.SENTENCE, *parts))

    def test_a_click_does_not_hide_the_noisy_start(self):
        for length, before, after in ((.1, 15, 15), (.1, 19.5, 1.5), (.5, 15, 15), (.5, 25, 65)):
            click = np.full(int(length * RATE), 5000, dtype="<i2")
            parts = (self.noise(before), click, self.noise(after), speech())
            self.assertTrue(self.unheard("Vielen Dank.", *parts, start=before + after))
            self.assertFalse(self.unheard(self.SENTENCE, *parts, start=before + after))

    def test_the_noise_may_follow_silence(self):
        self.assertTrue(self.unheard("Vielen Dank.", silence(30), self.noise(25), speech(), start=55))

    def test_text_that_comes_late_or_for_the_noise_does_not_count(self):
        parts = (self.noise(40), *[speech()] * 8)
        self.assertTrue(self.unheard(self.SENTENCE * 8, *parts, start=70))
        self.assertTrue(self.unheard(self.SENTENCE * 8, *parts, start=56))
        self.assertTrue(self.unheard(self.SENTENCE * 8, *parts, start=0, end=40.3))
        self.assertFalse(self.unheard(self.SENTENCE * 8, *parts))

    def test_a_repeated_phrase_counts_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = write(tmp, self.noise(40), *[speech()] * 3)
            thanks = [{"text": "Untertitelung des ZDF, 2020", "start": at, "end": at + 4} for at in range(40, 60, 4)]
            self.assertTrue(misses_speech(path, thanks))

    def test_a_chinese_sentence_is_shorter(self):
        self.assertFalse(self.unheard("警方正在寻找这辆汽车的司机请联系我们", self.noise(40), speech()))

    def after_talking(self, *texts):
        """With these texts, for ten sentences, a noisy pause and ten more sentences."""
        talk = [speech()] * 10
        length = sum(map(len, talk)) / RATE
        with tempfile.TemporaryDirectory() as tmp:
            path = write(tmp, *talk, self.noise(40), *talk)
            spoken = {"text": self.SENTENCE * 10, "start": 0, "end": length}
            return misses_speech(path, [
                spoken, *({"text": text, "start": length + 40, "end": 2 * length + 40} for text in texts)
            ])

    def test_a_noisy_pause_in_the_middle(self):
        self.assertTrue(self.after_talking())
        self.assertTrue(self.after_talking("Vielen Dank."))
        self.assertFalse(self.after_talking("Der Rat stimmt morgen über den neuen Haushalt ab. " * 10))

    def test_what_was_written_before_the_pause_does_not_count(self):
        self.assertTrue(self.after_talking(f" {self.SENTENCE * 10}".upper()))

    def test_every_noisy_pause_is_looked_at(self):
        talk = [speech()] * 10
        length = sum(map(len, talk)) / RATE
        with tempfile.TemporaryDirectory() as tmp:
            path = write(tmp, *talk, self.noise(40), *talk, self.noise(40), *talk)
            heard = [
                {"text": f"{number} {self.SENTENCE * 10}", "start": at, "end": at + length}
                for number, at in enumerate((0, length + 40, 2 * length + 80))
            ]
            self.assertFalse(misses_speech(path, heard))
            self.assertTrue(misses_speech(path, heard[:2]))

    def test_louder_noise_or_quiet_speech_before_does_not_hide_a_pause(self):
        quiet = (speech() * .05).astype("<i2")
        for before in (self.noise(60, level=150), np.concatenate([quiet] * 8)):
            start = len(before) / RATE + 60
            parts = (before, self.noise(60), *[quiet] * 3)
            self.assertTrue(self.unheard("Vielen Dank.", *parts, start=start))
            self.assertFalse(self.unheard(self.SENTENCE * 3, *parts, start=start))

    def test_noise_that_drops_shortly_before_the_speech(self):
        parts = (self.noise(100, level=60), self.noise(15), *[speech()] * 3)
        self.assertTrue(self.unheard("", *parts, start=115))
        self.assertFalse(self.unheard(self.SENTENCE * 3, *parts, start=115))

    def test_speech_that_starts_quietly_is_one_start(self):
        quiet = (np.concatenate([speech()] * 3) * .05).astype("<i2")
        louder = [speech()] * 3
        start, middle = 40, 40 + len(quiet) / RATE
        with tempfile.TemporaryDirectory() as tmp:
            path = write(tmp, self.noise(40), quiet, *louder)
            self.assertFalse(misses_speech(path, [
                {"text": self.SENTENCE * 3, "start": start, "end": middle},
                {"text": self.SENTENCE * 3, "start": middle, "end": middle + len(quiet) / RATE},
            ]))
            self.assertTrue(misses_speech(path, []))

    def test_a_quiet_first_sound_does_not_hide_a_pause(self):
        for shift in range(10):
            sound = (np.random.default_rng(2).normal(size=RATE // 2) * 40).astype("<i2")
            parts = (self.noise(40 + shift / 10), sound, *[speech()] * 3)
            self.assertTrue(self.unheard("", *parts), shift)

    def test_noise_that_drops_at_the_start_does_not_use_up_the_pause(self):
        parts = (self.noise(25.4, level=100), self.noise(20, level=210), self.noise(10.2), speech())
        self.assertTrue(self.unheard("Vielen Dank.", *parts, start=55.6))
        self.assertFalse(self.unheard(self.SENTENCE, *parts, start=55.6))

    def test_quiet_speech_after_noise_that_rises_at_the_start(self):
        quiet = (np.concatenate([speech()] * 3) * .03).astype("<i2")
        parts = (self.noise(25), self.noise(15, level=30), quiet, *[speech()] * 3)
        loud = 40 + len(quiet) / RATE
        self.assertTrue(self.unheard(self.SENTENCE * 3, *parts, start=loud))  # the quiet part is missing
        self.assertFalse(self.unheard(self.SENTENCE * 6, *parts, start=40))

    def test_talking_at_a_medium_level_is_no_pause(self):
        medium = (np.concatenate([speech()] * 5) * .15).astype("<i2")
        start = len(medium) / RATE + 5
        self.assertFalse(self.unheard("Ja.", medium, self.noise(5), *[speech()] * 3, start=start))

    def test_a_sentence_may_come_again_later(self):
        talk = [speech()] * 12
        length = sum(map(len, talk)) / RATE
        again = {"text": self.SENTENCE, "start": length + 40, "end": length + 40 + SECONDS}
        for first, missed in ((1, False), (length - 8, True)):
            with tempfile.TemporaryDirectory() as tmp:
                path = write(tmp, *talk, self.noise(40), speech())
                said = {"text": self.SENTENCE, "start": first, "end": first + 7}
                self.assertEqual(misses_speech(path, [said, again]), missed)

    def test_a_pause_of_up_to_twenty_seconds_is_not_checked(self):
        for seconds, checked in ((18, False), (22, True)):
            self.assertEqual(self.unheard("", speech(), self.noise(seconds), *[speech()] * 3), checked)

    def test_other_recordings_are_not_kept(self):
        for parts in (
            (speech(),),
            (self.noise(15), speech()),
            (self.noise(60),),
            (speech(), self.noise(15), speech()),
            (silence(40), speech()),
            (self.noise(40, level=400), speech()),  # not faint
        ):
            self.assertFalse(self.unheard("Vielen Dank.", *parts))

    def test_one_sentence_again_and_again_instead_of_what_was_said(self):
        with wave.open(str(SPEECH.with_name("lead_in_en.wav")), "rb") as wf:
            fluent = np.frombuffer(wf.readframes(wf.getnframes()), dtype="<i2")
        talk = np.concatenate([speech()] * 3)
        fan = self.noise(60, level=300)
        keys = np.concatenate([np.append(np.full(800, 3000, dtype="<i2"), self.noise(.95))] * 60)
        whole = (0, 60)
        loud = np.full(4 * RATE, 3000, dtype="<i2")
        short = [loud[:int(1.9 * RATE)], self.noise(12)] * 20
        yes = [loud[:int(.6 * RATE)], self.noise(3)] * 10
        for parts, dropped, missed in (
            ((talk, silence(60)), [whole], True),
            ((talk // 10, silence(60)), [whole], True),
            ([fluent] * 4, [(0, 4 * len(fluent) / RATE)], True),
            ([fluent // 10] * 4, [(0, 4 * len(fluent) / RATE)], True),
            ((talk // 10, fan), [(0, len(talk) / RATE), (len(talk) / RATE, len(talk) / RATE + 60)], True),
            ((silence(15), fan), [(0, 15), (15, 75)], False),
            ((talk,), [(0, 5)], False),  # "Yes" five times
            ((self.noise(60),), [whole], False),
            ((silence(60),), [whole], False),
            ((fan,), [whole], False),
            ((keys,), [whole], False),
            ([loud[:3 * RATE], self.noise(5)] * 8, [(0, 64)], True),
            (short, [(0, 278)], True),
            (yes, [(0, 36)], False),
            ((talk,), [], False),
            ((talk,), [(500, 600)], False),
        ):
            with tempfile.TemporaryDirectory() as tmp:
                self.assertEqual(misses_speech(write(tmp, *parts), [{
                    "text": self.SENTENCE * 9, "start": 0, "end": 75,
                }], dropped), missed)

    def test_dropped_text_is_told_to_the_check(self):
        transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
        transcriber.backend = "whisper.cpp"
        model = FakeWhisper()
        # The gaps between the repeated segments belong to them.
        said = [("Guten Tag", 0, 2), *[("Noch einmal", at, at + .5) for at in range(2, 24, 2)]]
        segments = [SimpleNamespace(text=text, t0=start * 100, t1=end * 100) for text, start, end in said]
        with tempfile.TemporaryDirectory() as tmp, \
            patch.object(model, "transcribe", side_effect=lambda **_: segments), \
            patch.object(transcriber, "_whisper_decoder_for", return_value=model), \
            patch.object(transcriber, "_preprocess_audio", side_effect=lambda path, *_a, **_k: (path, False)), \
            self.assertLogs("src.transcriber", "WARNING"):
            result = transcriber.transcribe_audio(write(tmp, *[speech()] * 3), "de")
        self.assertEqual(result["text"], "Guten Tag")
        self.assertTrue(result["unheard_audio"])
        self.assertNotIn("dropped", result)

    def test_left_out_silence_is_no_part_of_the_dropped_text(self):
        model = FakeWhisper(t0=5, t1=5 + SECONDS)
        transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
        with tempfile.TemporaryDirectory() as tmp, \
            patch.object(transcriber, "_whisper_decoder_for", return_value=model), \
            self.assertLogs("src.transcriber", "WARNING"):
            result = transcriber._run_whisper_cpp(write(tmp, *[silence(40), speech()] * 5), "de")
        self.assertIsNone(result["text"])
        self.assertEqual(len(result["dropped"]), 5)
        for number, (start, end) in enumerate(result["dropped"]):
            self.assertAlmostEqual(start, 40 + number * (40 + SECONDS), delta=1)
            self.assertAlmostEqual(end, start + SECONDS, delta=1)

    def test_a_failed_check_costs_no_transcript(self):
        transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
        for failing in ("_convert_to_16khz", "misses_speech"):
            target = f"src.transcriber.{'WhisperTranscriber.' * failing.startswith('_')}{failing}"
            with patch(target, side_effect=MemoryError("full")), \
                self.assertLogs("src.transcriber", "WARNING"), tempfile.TemporaryDirectory() as tmp:
                self.assertFalse(transcriber._whisper_missed_speech(write(tmp, speech()), {}))

    def test_it_looks_at_the_recording_and_not_at_the_raised_noise(self):
        transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
        transcriber.backend = "whisper.cpp"
        with tempfile.TemporaryDirectory() as tmp:
            raised = Path(tmp) / "raised.wav"
            write(tmp, self.noise(40)).rename(raised)
            path = write(tmp, self.noise(40), speech())
            thanks = {"text": "Vielen Dank.", "segments": [{"text": "Vielen Dank.", "start": 30, "end": 47}]}
            with patch.object(transcriber, "_preprocess_audio", return_value=(raised, False)), \
                patch.object(transcriber, "_run_backend", side_effect=lambda *_: dict(thanks)) as run:
                self.assertTrue(transcriber.transcribe_audio(path)["unheard_audio"])
                self.assertEqual(run.call_args.args[0], raised)
                transcriber.backend = "parakeet-tdt-v3"
                self.assertNotIn("unheard_audio", transcriber.transcribe_audio(path))


class OriginalTimesTests(unittest.TestCase):
    PART = Part(95 * RATE, 109 * RATE, 100 * RATE, 104 * RATE)

    def test_times_are_shifted(self):
        self.assertEqual(self.PART.original_times(6, 8), (101, 103))
        # 8.04 * 16000 is not a whole number.
        self.assertEqual(self.PART.original_times(8.04, 9), (103.04, 104))

    def test_a_segment_does_not_reach_into_the_silence(self):
        self.assertEqual(self.PART.original_times(0, 14), (100, 104))
        self.assertEqual(self.PART.original_times(11, 12), (104, 104))


if __name__ == "__main__":
    unittest.main()
