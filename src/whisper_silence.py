"""Long silence and whisper.cpp: what Steno does so that speech after it is kept.

whisper.cpp reads 30 seconds at a time. If they are silent, it can lose nearly all
the speech that follows, and writes "Thank you." instead. It also takes silence for
English, and then translates the speech into it. Long silence is therefore shortened
before it gets the audio, and the times are mapped back to the recording.

Only what holds next to no sound at all is silence here, as on the system channel
while nobody talks. whisper.cpp copes with a noisy pause, and quiet speech must not
be taken for one. Shorter pauses stay as well: they tell it where a sentence ends,
and quiet speech can get lost next to loud speech.
"""

import logging
import os
import tempfile
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from src._heartbeat import _emit_heartbeat

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16000
# In frames, like all positions here: seconds would not add up exactly.
MAX_SILENCE = 20 * SAMPLE_RATE
# What stays of a longer one, before and after the sound.
KEPT = 5 * SAMPLE_RATE
_WINDOW = SAMPLE_RATE // 10
_READ_FRAMES = 300 * _WINDOW


@dataclass(frozen=True)
class Part:
    """A stretch of the recording that was kept."""

    start: int
    end: int
    sound_start: int
    sound_end: int
    offset: int  # where it starts in the shortened audio


def _sounds(wav: wave.Wave_read, min_rms: float) -> list[tuple[int, int]]:
    """Where there is sound. Silence up to ``MAX_SILENCE`` counts as well."""
    import numpy as np

    found: list[tuple[int, int]] = []
    at = 0
    while pcm := wav.readframes(_READ_FRAMES):
        samples = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768.0
        for first in range(0, len(samples), _WINDOW):
            window = samples[first:first + _WINDOW]
            if np.sqrt(np.mean(window * window)) < min_rms:
                continue
            start = at + first
            end = start + len(window)
            if found and start - found[-1][1] <= MAX_SILENCE:
                start = found.pop()[0]
            found.append((start, end))
        at += len(samples)
        _emit_heartbeat(0, 0)  # total unknown
    return found


def _parts(sounds: list[tuple[int, int]], length: int) -> list[Part]:
    parts: list[Part] = []
    offset = 0
    for number, (sound_start, sound_end) in enumerate(sounds):
        start, end = sound_start - KEPT, sound_end + KEPT
        if number == 0 and sound_start <= MAX_SILENCE:
            start = 0
        if number == len(sounds) - 1 and length - sound_end <= MAX_SILENCE:
            end = length
        parts.append(Part(start, end, sound_start, sound_end, offset))
        offset += end - start
    return parts


def _copy(wav: wave.Wave_read, parts: list[Part], target: str) -> None:
    with wave.open(target, 'wb') as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(SAMPLE_RATE)
        for part in parts:
            wav.setpos(part.start)
            left = part.end - part.start
            while left > 0 and (pcm := wav.readframes(min(left, _READ_FRAMES))):
                out.writeframes(pcm)
                left -= len(pcm) // 2


def shorten_silence(source: Path, min_rms: float) -> tuple[Path, Optional[list[Part]]]:
    """Copy a 16 kHz mono WAV without its long silence, to a temp file.

    Returns the file to transcribe and what it holds: nothing if the recording is
    silent. Without a copy it returns the source and None, because nothing was cut
    or that failed.
    """
    target = None
    try:
        with wave.open(str(source), 'rb') as wav:
            if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (SAMPLE_RATE, 1, 2):
                return source, None
            length = wav.getnframes()
            if not length:
                return source, None  # broken rather than silent
            sounds = _sounds(wav, min_rms)
            if not sounds:
                return source, []
            parts = _parts(sounds, length)
            if len(parts) == 1 and (parts[0].start, parts[0].end) == (0, length):
                return source, None
            fd, target = tempfile.mkstemp(prefix="stenoai_silence_", suffix=".wav")
            os.close(fd)
            _copy(wav, parts, target)
            return Path(target), parts
    except Exception as e:
        logger.warning("Transcribing with all the silence: %s", e)
        if target:
            from src.transcriber import _unlink_temporary_audio

            _unlink_temporary_audio(Path(target), "whisper.cpp")
        return source, None


def original_times(parts: list[Part], start: float, end: float) -> tuple[float, float]:
    """The times in the recording of a segment of the shortened audio, in seconds.

    whisper.cpp may start a segment where the one before ended, or end it where the
    next one starts, so that it reaches across a silence. It then counts for the
    part that it has more sound of, and only for as long as there is sound.
    """
    def placed(part: Part) -> tuple[float, float]:
        shift = part.start - part.offset
        return round(start * SAMPLE_RATE) + shift, round(end * SAMPLE_RATE) + shift

    def sound(part: Part) -> float:
        first, last = placed(part)
        return min(last, part.sound_end) - max(first, part.sound_start)

    part = max(parts, key=sound)
    first, last = (min(max(at, part.sound_start), part.sound_end) for at in placed(part))
    return first / SAMPLE_RATE, last / SAMPLE_RATE
