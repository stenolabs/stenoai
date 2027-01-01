"""Silence and whisper.cpp: what Steno does so that speech after it is kept.

Half a minute of silence could cost nearly all the speech that followed, and was
transcribed as "Thank you.". whisper.cpp can cut silence out with its own voice
detection and map the times back to the recording; the model for it is bundled.
"""

import logging
import wave
from pathlib import Path
from typing import Optional

from src._heartbeat import _emit_heartbeat
from src.silero_vad import (
    DEFAULT_MIN_SPEECH_MS,
    VAD_SAMPLE_RATE,
    SileroProcessor,
    SpeechEnd,
    _resolve_model_path,
)

logger = logging.getLogger(__name__)

# whisper.cpp's default of 250 loses a short "Ja." or "No.". The other defaults
# stay: more padding joins sentences across a pause, which spoils their times.
MIN_SPEECH_MS = 100
_READ_SECONDS = 30


def vad_arguments() -> dict:
    """The arguments that make pywhispercpp's ``transcribe`` cut out silence.

    Turned off if the model is missing: pywhispercpp keeps the arguments of the
    call before. whisper.cpp does not say if it could not load it: that looks
    like a silent recording.
    """
    try:
        import _pywhispercpp as pw

        path = str(_resolve_model_path("ggml-silero-v6.2.0.bin"))
        params = pw.whisper_vad_default_params()
        params.min_speech_duration_ms = MIN_SPEECH_MS
        return {"vad": True, "vad_model_path": path, "vad_params": params}
    except Exception as e:
        logger.warning("Transcribing without voice detection: %s", e)
        return {"vad": False}


def first_speech_ms(wav_path: Path) -> Optional[int]:
    """Where speech starts in a 16 kHz mono WAV, None if none was found.

    A run as short as a word counts only if nothing longer follows: it may as
    well be a noise, and the language is detected from here.
    """
    short = None
    try:
        import numpy as np

        vad = SileroProcessor(min_speech_ms=MIN_SPEECH_MS)
        with wave.open(str(wav_path), 'rb') as wf:
            if (wf.getframerate(), wf.getnchannels(), wf.getsampwidth()) != (VAD_SAMPLE_RATE, 1, 2):
                return None
            while True:
                pcm = wf.readframes(_READ_SECONDS * VAD_SAMPLE_RATE)
                samples = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768.0
                # An end, not a start: a click starts a run as well, but only one
                # long enough to be speech ends with an event.
                for event in vad.process(samples) if pcm else vad.flush():
                    if isinstance(event, SpeechEnd):
                        start, end = (
                            at * 1000 // VAD_SAMPLE_RATE
                            for at in (event.start_timestamp_samples, event.end_timestamp_samples)
                        )
                        if end - start >= DEFAULT_MIN_SPEECH_MS:
                            return start
                        short = start if short is None else short
                if not pcm:
                    return short
                if len(samples) == _READ_SECONDS * VAD_SAMPLE_RATE:
                    _emit_heartbeat(0, 0)  # total unknown
    except Exception as e:
        logger.warning("Could not look for the first speech: %s", e)
        return None
