"""Find speech that the ASR model skipped, and have it read once more.

Parakeet sometimes leaves out a whole sentence, or stops before the end of the
audio, although it understands the same speech when it gets only that part. This
module looks for stretches without any word, asks a voice activity detector
whether somebody speaks there, and lets the caller transcribe just those parts.

It knows nothing about a particular ASR backend: words are objects with
``start``, ``end`` (seconds), ``text`` (letters and digits, lower case) and
``pause_to`` (seconds between two words).
"""

from __future__ import annotations

import logging
from collections import Counter
from typing import Any, Callable, Optional, Protocol

logger = logging.getLogger(__name__)

_SAMPLE_RATE = 16000
# Silero's fixed input size at 16 kHz (32 ms).
_VAD_SAMPLES = 512
_VAD_THRESHOLD = 0.5
# Audio the detector hears before the stretch it judges, to settle its state.
_VAD_WARM_UP_S = 1.0

# Only a stretch without words at least this long is checked.
_MIN_GAP_S = 1.5
# Word times are off by a frame or two, so the edges of a gap can still contain
# the neighbouring words.
_GAP_EDGE_S = 0.1

# Speech interrupted for less than this is one run, and a shorter run is noise.
_RUN_PAUSE_S = 0.6
_MIN_RUN_S = 0.2
# Within a run, pauses from this length on are places where a long run can be cut.
_CUT_PAUSE_S = 0.1

# Runs with a shorter pause between them are read together, so that a sentence
# stays whole.
_PIECE_PAUSE_S = 2.0
_MIN_PIECE_SPEECH_S = 0.5

# The longest piece, and the audio added on both sides of it so that its first
# and last word are whole. The model can fall silent on a piece as well, and
# whether it does depends on where the audio is cut. So what is still missing
# after the first round is read once more, in other pieces, and then given up.
_ROUNDS = ((20.0, 0.7), (8.0, 1.5))

# How much audio is read again at most, as a share of the recording. The windows
# of a long recording overlap, so the first pass reads 1.33 times its length; this
# keeps the extra time below 40 % of that even if the detector takes hours of music
# for speech. Two minutes are always allowed, they take only seconds.
_MAX_READ_SHARE = 0.5
_MIN_READ_LIMIT_S = 120.0

# Two readings of a word next to a gap start within this time of each other. Before
# the end of a window, the model can place words up to 0.7 s early.
_SAME_WORD_S = 1.0
# The neighbouring word can be misheard in one of the readings, so look further.
_NEIGHBOURS = 3
_CONTEXT = _NEIGHBOURS + 1
# Neighbouring pieces place the word at the cut a few frames apart.
_CUT_TOLERANCE_S = 0.3

# How much audio the detector checks between two signs of life.
_HEARTBEAT_AUDIO_S = 60.0


class SpeechDetector(Protocol):
    """The part of ``src.silero_vad.SileroVAD`` used here."""

    def reset(self) -> None: ...

    def predict(self, chunk: Any) -> float: ...


# Reads the audio between two times and returns each word, timed from the start
# of the recording, with the log-probabilities of its tokens (empty if unknown).
Transcribe = Callable[[float, float], "list[tuple[Any, list[float]]]"]

# Looks at the new words and their log-probabilities and returns why they should
# not be used (one word for the log), or None.
Reject = Callable[[list, "list[float]"], Optional[str]]


def find_skipped_words(
    words: list,
    samples: Any,
    transcribe: Transcribe,
    detector: SpeechDetector,
    reject: Reject = lambda words, logprobs: None,
    heartbeat: Callable[[], None] = lambda: None,
) -> list:
    """Return ``words`` plus those that a second look at the gaps recovers.

    ``samples`` is the 16 kHz mono recording; only slices of it are used. The
    words already there are never changed or removed. ``heartbeat`` is called
    regularly, because this can take a while on a long recording.
    """
    total_s = len(samples) / _SAMPLE_RATE
    read_left_s = max(_MIN_READ_LIMIT_S, _MAX_READ_SHARE * total_s)
    completed = words
    for number, (longest_s, margin_s) in enumerate(_ROUNDS, 1):
        outcomes: Counter = Counter()
        before = len(completed)
        completed, read_left_s = _one_round(
            completed, samples, transcribe, detector, reject, heartbeat,
            longest_s, margin_s, read_left_s, outcomes,
        )
        if not outcomes:
            break
        # Numbers only: the log must not contain what was said.
        logger.info(
            "Speech without words, round %d: %d pieces (%s), %d words added",
            number, sum(outcomes.values()),
            ", ".join(f"{count} {outcome}" for outcome, count in sorted(outcomes.items())),
            len(completed) - before,
        )
        if read_left_s < _MIN_PIECE_SPEECH_S:
            break
    return completed


def _one_round(
    words: list,
    samples: Any,
    transcribe: Transcribe,
    detector: SpeechDetector,
    reject: Reject,
    heartbeat: Callable[[], None],
    longest_s: float,
    margin_s: float,
    read_left_s: float,
    outcomes: Counter,
) -> tuple[list, float]:
    """Look at every gap in ``words`` once and count in ``outcomes`` how it went.

    Returns the completed words and how much audio may still be read again.
    """
    total_s = len(samples) / _SAMPLE_RATE
    completed: list = []
    gap_start = 0.0
    checked_s = 0.0
    for index in range(len(words) + 1):
        following: Optional[Any] = words[index] if index < len(words) else None
        gap_end = following.start if following is not None else total_s
        pieces: list = []
        if gap_end - gap_start >= _MIN_GAP_S:
            runs = _speech_runs(
                detector, samples, gap_start + _GAP_EDGE_S, gap_end - _GAP_EDGE_S, heartbeat
            )
            # Many short gaps take as long as a long one.
            checked_s += gap_end - gap_start
            if checked_s >= _HEARTBEAT_AUDIO_S:
                checked_s = 0.0
                heartbeat()
            pieces = _speech_pieces(runs, longest_s)
        for number, (start, end) in enumerate(pieces):
            read_from = max(0.0, start - margin_s)
            read_to = min(total_s, end + margin_s)
            if read_to - read_from > read_left_s:
                outcomes["over the limit"] += 1
                continue
            read_left_s -= read_to - read_from
            try:
                heard = transcribe(read_from, read_to)
            except Exception as e:
                logger.warning("Second look at %.1f-%.1fs failed: %s", start, end, type(e).__name__)
                outcomes["failed"] += 1
                continue
            finally:
                heartbeat()
            # Neighbouring pieces share their margins. Each word belongs to the
            # piece it is closer to; the later one can add a word at the cut that
            # the earlier one placed beyond it.
            repeated = _repeated_words(
                [word for word, _ in heard], completed[-_CONTEXT:][::-1], read_from, read_to
            )
            heard = heard[repeated:]
            if gap_end - end < max(margin_s, _SAME_WORD_S):
                after = _repeated_words(
                    [word for word, _ in reversed(heard)], words[index:index + _CONTEXT],
                    read_from, read_to,
                )
                heard = heard[:len(heard) - after]
            first, last = gap_start, gap_end
            if number:
                first = (pieces[number - 1][1] + start) / 2 - _CUT_TOLERANCE_S
                if completed and not repeated:
                    first = max(first, (completed[-1].start + completed[-1].end) / 2)
            if number + 1 < len(pieces):
                last = (end + pieces[number + 1][0]) / 2
            inside = [
                (word, logprobs)
                for word, logprobs in heard
                if first < (word.start + word.end) / 2 <= last
            ]
            # Punctuation can stand alone, as in French. At the start it belongs to
            # the word before the gap, and at the end it can be there already.
            while inside and not inside[0][0].text:
                del inside[0]
            if number + 1 == len(pieces) and following is not None and not following.text:
                while inside and not inside[-1][0].text:
                    del inside[-1]
            if not inside:
                outcomes["empty"] += 1
                continue
            new = [word for word, _ in inside]
            reason = reject(new, [value for _, values in inside for value in values])
            if reason:
                outcomes[reason] += 1
                continue
            outcomes["filled"] += 1
            completed += new
        if following is not None:
            completed.append(following)
            gap_start = max(gap_start, following.end)
    return completed, read_left_s


def _speech_runs(
    detector: SpeechDetector,
    samples: Any,
    start_s: float,
    end_s: float,
    heartbeat: Callable[[], None],
) -> list:
    """``(start, end)`` seconds of the speech between two times.

    Speech is split at every pause of ``_CUT_PAUSE_S``; a stretch that is too
    short even without counting pauses up to ``_RUN_PAUSE_S`` is left out.
    """
    first = max(0, int((start_s - _VAD_WARM_UP_S) * _SAMPLE_RATE))
    last = min(len(samples), int(end_s * _SAMPLE_RATE))
    heartbeat_blocks = int(_HEARTBEAT_AUDIO_S * _SAMPLE_RATE / _VAD_SAMPLES)
    block_s = _VAD_SAMPLES / _SAMPLE_RATE
    detector.reset()
    stretches: list = []
    for block, position in enumerate(range(first, last - _VAD_SAMPLES + 1, _VAD_SAMPLES), 1):
        is_speech = detector.predict(samples[position:position + _VAD_SAMPLES]) >= _VAD_THRESHOLD
        time = position / _SAMPLE_RATE
        if is_speech and time >= start_s:
            pause = time - stretches[-1][-1][1] if stretches else _RUN_PAUSE_S + 1
            if pause < _CUT_PAUSE_S:
                stretches[-1][-1][1] = time + block_s
            elif pause <= _RUN_PAUSE_S:
                stretches[-1].append([time, time + block_s])
            else:
                stretches.append([[time, time + block_s]])
        if block % heartbeat_blocks == 0:
            heartbeat()
    return [
        (start, end)
        for stretch in stretches
        if stretch[-1][1] - stretch[0][0] >= _MIN_RUN_S
        for start, end in stretch
    ]


def _speech_pieces(runs: list, longest_s: float) -> list:
    """Join runs into the ``(start, end)`` pieces to read, none over ``longest_s``.

    A piece ends at a pause of ``_PIECE_PAUSE_S``. Where that would make it too
    long, it ends at the longest pause in the second half of what fits. Only
    speech without any pause is cut anywhere. Speech with less than
    ``_MIN_PIECE_SPEECH_S`` between two such pauses is left out.
    """
    groups: list = []
    for start, end in runs:
        if not groups or start - groups[-1][-1][1] >= _PIECE_PAUSE_S:
            groups.append([])
        groups[-1].append((start, end))
    waiting = [
        run
        for group in reversed(groups)
        if sum(end - start for start, end in group) >= _MIN_PIECE_SPEECH_S
        for run in reversed(group)
    ]
    pieces: list = []
    while waiting:
        start, end = waiting.pop()
        if end - start > longest_s:
            waiting.append((start + longest_s, end))
            piece = [(start, start + longest_s)]
        else:
            piece = [(start, end)]
            while (
                waiting
                and waiting[-1][0] - piece[-1][1] < _PIECE_PAUSE_S
                and waiting[-1][1] - start <= longest_s
            ):
                piece.append(waiting.pop())
            if waiting and waiting[-1][0] - piece[-1][1] < _PIECE_PAUSE_S:
                following = [*piece[1:], waiting[-1]]
                pauses = [
                    (after[0] - run[1], count)
                    for count, (run, after) in enumerate(zip(piece, following), 1)
                    if run[1] - start >= longest_s / 2 or count == len(piece)
                ]
                keep = max(pauses)[1]
                waiting += reversed(piece[keep:])
                piece = piece[:keep]
        pieces.append((piece[0][0], piece[-1][1]))
    return pieces


def _repeated_words(
    all_readings: list, known: list, read_from: float, read_to: float
) -> int:
    """How many of ``all_readings`` are words next to the gap that are already there.

    The margins of a piece contain the words next to the gap. Finding them in the
    new reading, instead of relying on the times alone, keeps a word that is
    placed a little differently from being added twice, and a word that really
    was said twice from being lost. ``known`` starts with the word nearest to the
    gap, ``all_readings`` at the end of the piece where the gap begins; for the other
    edge, both are passed in reverse. The piece was read from ``read_from`` to
    ``read_to``.
    """

    def text_before(word: Any, others: list) -> Optional[str]:
        """The word said right before ``word`` (seen from the gap), if any."""
        if not others or word.pause_to(others[0]) >= _SAME_WORD_S:
            return None
        return others[0].text

    # Punctuation can stand alone, as in French.
    places = [place for place, word in enumerate(all_readings) if word.text]
    readings = [all_readings[place] for place in places]
    known = [word for word in known if word.text]
    for skipped, word in enumerate(known[:_NEIGHBOURS]):
        distance, index = min(
            (
                (abs(reading.start - word.start), index)
                for index, reading in enumerate(readings)
                if reading.text == word.text
            ),
            default=(_SAME_WORD_S, 0),
        )
        if distance >= _SAME_WORD_S:
            continue
        drift = readings[index].start - word.start
        # If the readings are that far apart, the word before must match too, unless
        # the piece does not reach that far. Otherwise this is the second "das" of
        # "das ist das Problem".
        if distance >= _CUT_TOLERANCE_S:
            expected = text_before(word, known[skipped + 1:])
            if text_before(readings[index], readings[index - 1:index] if index else []) != expected:
                if index or expected is None:
                    continue
                context = known[skipped + 1]
                if (
                    context.end + drift >= read_from + _CUT_TOLERANCE_S
                    and context.start + drift <= read_to - _CUT_TOLERANCE_S
                ):
                    continue
        # Words between the match and the gap were understood differently. They
        # are at the same place once the drift between the readings is removed.
        count = index + 1
        for nearer in reversed(known[:skipped]):
            if count < len(readings) and abs(
                readings[count].start - nearer.start - drift
            ) < _CUT_TOLERANCE_S:
                count += 1
        return places[count - 1] + 1
    return 0
