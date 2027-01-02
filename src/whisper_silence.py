"""Long silence and whisper.cpp: what Steno does so that speech after it is kept.

whisper.cpp reads 30 seconds at a time. If they are silent, it can lose nearly all
the speech that follows, and writes "Thank you." instead. It also takes silence for
English, and then translates the speech into it. What a long silence separates is
therefore transcribed one by one, without the silence.

Only what holds next to no sound at all is silence here, as on the system channel
while nobody talks: very quiet speech must not be taken for it. Shorter pauses stay,
because they tell whisper.cpp where a sentence ends. Nothing is moved closer together
either: it can lose quiet speech that comes soon after loud speech.

A microphone is never that silent, and a long pause with faint noise can cost the
speech after it as well. That is not solved here, but noticed, so that the recording is kept.
"""

import logging
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator, Optional, Sequence

from src._heartbeat import _emit_heartbeat

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16000
# In frames, like all positions here: seconds would not add up exactly.
MAX_SILENCE = 20 * SAMPLE_RATE
# What stays of a longer one, before and after the sound.
KEPT = 5 * SAMPLE_RATE
# The level of silence that was dithered: two steps of 16 bits, -84 dBFS.
_NOTHING = 2
# In noise, sound is what is three times as loud, and above -60 dBFS. What is above
# -45 dBFS itself is no faint noise.
_SOUND = 33
_MAX_NOISE = 184
# What is hardly any text, in letters for a second of sound. Speech has 10 to 15.
_MIN_TEXT = 5
# In windows, like the levels: a minute.
_JUST_WRITTEN = 600
# Somebody may really say the same word a few times.
_MAX_REPEATED = 10 * SAMPLE_RATE
_WINDOW = SAMPLE_RATE // 10
_READ_FRAMES = 300 * _WINDOW


@dataclass(frozen=True)
class Part:
    """A stretch of the recording with sound in it."""

    start: int
    end: int
    sound_start: int
    sound_end: int

    def original_times(self, start: float, end: float) -> tuple[float, float]:
        """The times in the recording of a segment of this part, in seconds.

        whisper.cpp may have a segment reach into the silence around the sound.
        """
        placed = (round(at * SAMPLE_RATE) + self.start for at in (start, end))
        first, last = (min(max(at, self.sound_start), self.sound_end) for at in placed)
        return first / SAMPLE_RATE, last / SAMPLE_RATE


def _sounds(wav: wave.Wave_read) -> tuple[list[tuple[int, int]], int]:
    """Where there is sound, and the length. Silence up to ``MAX_SILENCE`` counts as well."""
    import numpy as np

    found: list[tuple[int, int]] = []
    at = 0
    while pcm := wav.readframes(_READ_FRAMES):
        samples = np.frombuffer(pcm, dtype='<i2').astype(np.float32)
        for first in range(0, len(samples), _WINDOW):
            window = samples[first:first + _WINDOW]
            if np.sqrt(np.mean(window * window)) < _NOTHING:
                continue
            start = at + first
            end = start + len(window)
            if found and start - found[-1][1] <= MAX_SILENCE:
                start = found.pop()[0]
            found.append((start, end))
        at += len(samples)
        _emit_heartbeat(0, 0)  # total unknown
    return found, at


def split_at_silence(source: Path) -> Optional[list[Part]]:
    """The parts of a 16 kHz mono WAV between its long silences.

    None if there is no long silence or the file cannot be read: it is then
    transcribed in one go. No parts at all if it is silent from start to end.
    """
    try:
        with wave.open(str(source), 'rb') as wav:
            if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (SAMPLE_RATE, 1, 2):
                return None
            # A file that was cut off is shorter than it says.
            sounds, length = _sounds(wav)
            if not length:
                return None  # broken rather than silent
    except Exception as e:
        logger.warning("Transcribing with all the silence: %s", e)
        return None
    parts = []
    for sound_start, sound_end in sounds:
        start = 0 if sound_start <= MAX_SILENCE else sound_start - KEPT
        end = length if length - sound_end <= MAX_SILENCE else sound_end + KEPT
        parts.append(Part(start, end, sound_start, sound_end))
    if len(parts) == 1 and (parts[0].start, parts[0].end) == (0, length):
        return None
    return parts


def _read(source: Path, stretches: list[tuple[int, int]]) -> Any:
    """These stretches in a row, as whisper.cpp takes them."""
    import numpy as np

    # At least a second, whisper.cpp is not made for a few samples.
    length = max(sum(end - start for start, end in stretches), SAMPLE_RATE)
    audio = np.zeros(length, dtype=np.float32)
    at = 0
    with wave.open(str(source), 'rb') as wav:
        for start, end in stretches:
            wav.setpos(start)
            stop = at + end - start
            while at < stop:  # in pieces, a part can be hours long
                samples = np.frombuffer(wav.readframes(min(stop - at, _READ_FRAMES)), dtype='<i2')
                if not len(samples):
                    raise EOFError("The audio ends early")
                audio[at:at + len(samples)] = samples
                at += len(samples)
    audio /= 32768.0
    return audio


def read_part(source: Path, part: Part) -> Any:
    return _read(source, [(part.start, part.end)])


def read_first_sounds(source: Path, parts: list[Part]) -> Any:
    """Up to 30 seconds without the long silence, to tell the language from."""
    left = 30 * SAMPLE_RATE
    stretches = []
    for part in parts:
        end = min(part.sound_end, part.sound_start + left)
        stretches.append((part.sound_start, end))
        left -= end - part.sound_start
        if not left:
            break
    return _read(source, stretches)


def _levels(source: Path) -> Any:
    """The level of each window of a 16 kHz mono WAV, nothing for another file."""
    import numpy as np

    levels: list[float] = []
    with wave.open(str(source), 'rb') as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (SAMPLE_RATE, 1, 2):
            while pcm := wav.readframes(_READ_FRAMES):
                samples = np.frombuffer(pcm, dtype='<i2').astype(np.float32)
                levels += [
                    float(np.sqrt(np.mean(samples[at:at + _WINDOW] ** 2)))
                    for at in range(0, len(samples), _WINDOW)
                ]
    return np.array(levels)


def most_speech(source: Path) -> Optional[int]:
    """Where the 30 seconds start in which most is said, if anything is."""
    import numpy as np

    levels = _levels(source)
    heard = levels[levels >= _NOTHING]
    noise = min(float(np.percentile(heard, 10)), _MAX_NOISE) if len(heard) else 0.0
    count = np.concatenate([[0], np.cumsum(levels >= max(_SOUND, 3 * noise))])
    if not count[-1]:
        return None
    length = min(300, len(levels))
    return int(np.argmax(count[length:] - count[:len(count) - length])) * _WINDOW


def read_from(source: Path, start: int) -> Any:
    """Up to 30 seconds from there."""
    with wave.open(str(source), 'rb') as wav:
        length = wav.getnframes()
    return _read(source, [(min(start, length), min(start + 30 * SAMPLE_RATE, length))])


def _speech_starts(levels: Any, sound: float) -> Any:
    """The windows where speech starts or goes on, which a click or a cough does not."""
    import numpy as np

    loud = levels >= sound
    count = np.concatenate([[0], np.cumsum(loud), np.full(50, loud.sum())])
    at = np.arange(len(loud))
    return np.flatnonzero(loud & (count[at + 10] - count[at] >= 5) & (count[at + 50] - count[at] >= 20))


def _speech_after_noise(levels: Any) -> Iterator[tuple[int, int, float]]:
    """Where a long, faintly noisy pause starts and ends, and the level of sound after it."""
    import numpy as np

    heard = np.flatnonzero(levels >= _NOTHING)
    long = MAX_SILENCE // _WINDOW
    if not len(heard):
        return
    # The start of a recording is judged by its first noise alone.
    noise = float(np.median(levels[heard[:long]]))
    sound = max(_SOUND, 3 * noise)
    starts = _speech_starts(levels, sound)
    if noise <= _MAX_NOISE and len(starts) and np.searchsorted(heard, starts[0]) > long:
        yield 0, int(starts[0]), sound
    talked = 0  # until here, in what is heard
    for at in range(0, len(heard), 10):
        # The noise can change, so it is measured right before each second.
        noise = float(np.median(levels[heard[at - long:at] if at >= long else heard[:long]]))
        sound = max(_SOUND, 3 * noise) if noise <= _MAX_NOISE else _MAX_NOISE
        first, end = int(heard[at]), int(heard[min(at + 10, len(heard)) - 1]) + 1
        starts = first + _speech_starts(levels[first:end + 50], sound)
        starts = starts[starts < end]
        if not len(starts):
            continue
        if np.searchsorted(heard, starts[0]) - talked > long and noise <= _MAX_NOISE:
            yield (int(heard[talked]) if talked else 0), int(starts[0]), sound
        talked = int(np.searchsorted(heard, starts[-1])) + 10


def _repeats_over_speech(levels: Any, dropped: Sequence[tuple[float, float]]) -> bool:
    """Whether whisper.cpp wrote one sentence again and again while somebody spoke.

    It also does that for silence and noise, where no text is missing.
    """
    import numpy as np

    spoken = 0
    for start, end in dropped:
        there = levels[round(start * 10):round(end * 10)]
        if len(there):
            # Even fast speech has short pauses, and steady noise has none.
            noise = min(float(np.percentile(there, 10)), _MAX_NOISE)
            loud = there >= max(_SOUND, 3 * noise)
            # A key stroke is alone, a word is not: half of the second around it is loud.
            count = np.concatenate([np.zeros(5), np.cumsum(loud), np.full(5, loud.sum())])
            spoken += int((loud & (count[10:] - count[:-10] >= 5)).sum())
    return spoken * _WINDOW > _MAX_REPEATED


def misses_speech(source: Path, segments: list[dict], dropped: Sequence[tuple[float, float]] = ()) -> bool:
    """Whether hardly any text came for what follows a long, faintly noisy pause.

    The text can also come late, so this is about the first 15 and the first 30 seconds.
    It may be no speech, such as typing. ``dropped`` is where the text was left out,
    because it was the same again and again.
    """
    texts = [
        (one["start"] * 10, one["end"] * 10, "".join(filter(str.isalnum, one["text"].lower())))
        for one in segments
    ]
    levels = _levels(source)
    if _repeats_over_speech(levels, dropped):
        return True
    for pause, start, sound in _speech_after_noise(levels):
        # whisper.cpp may repeat what it just wrote, and repeats what it makes up.
        before = {
            text for first, last, text in texts
            if last >= pause - _JUST_WRITTEN and (first < pause or last <= start)
        }
        for end in (start + 150, start + 300):
            new = {
                text for first, last, text in texts
                if (inside := min(last, end) - max(first, start)) >= 10 or 2 * inside > last - first
            } - before
            # A Chinese or Japanese character stands for about three letters.
            letters = sum(3 if ord(letter) >= 0x2E80 else 1 for text in new for letter in text)
            if letters < _MIN_TEXT * (levels[start:end] >= sound).sum() / 10:
                return True
    return False
