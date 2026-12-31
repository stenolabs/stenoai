"""Speaker separation on Linux, with ONNX Runtime on the CPU.

The Linux counterpart of ``diarize-sidecar/`` (Swift/CoreML, macOS). It runs
as its own process, through the hidden ``speaker-sidecar`` CLI command, and
keeps that sidecar's contract: the same subcommands, JSON on stdout, exit
codes and progress lines on stderr. ``src.transcriber`` and the CLI therefore
never branch on which of the two they started.

Models, both downloaded only by ``prepare-models``, pinned to a revision and
checked against their SHA-256:

* NVIDIA Nemotron 3 Diarization (Streaming Sortformer, up to 8 speakers),
  8-bit ONNX export. The same model is the ``nemotron3`` engine on macOS.
* WeSpeaker ResNet34-LM, for the voiceprint of each speaker. The macOS
  sidecar uses the same weights.

The streaming loop, the speaker cache and the mel features follow NVIDIA
NeMo's ``SortformerModules`` / ``AudioToMelSpectrogramPreprocessor``.
"""

# compress_speaker_cache() and the FIFO and speaker-cache update in
# speaker_probabilities() are adapted from SortformerModules in NVIDIA NeMo's
# nemo/collections/asr/modules/sortformer_modules.py
# (https://github.com/NVIDIA/NeMo, commit df0c0b35b1ac2a5b9771ce1fd758da4124f12bcf):
#   Copyright (c) 2025, NVIDIA CORPORATION & AFFILIATES. All rights reserved.
#   Licensed under the Apache License, Version 2.0; see licenses/nemo/LICENSE.
# Changed by the Steno authors: translated from PyTorch to NumPy, reduced to
# one stream (no batch, no speaker permutation, no training paths), and fixed
# to the settings of the Nemotron 3 Diarization ONNX export.

from __future__ import annotations

import hashlib
import json
import logging
import os
import secrets
import subprocess
import sys
from pathlib import Path
from typing import Callable, NamedTuple, Optional

import numpy as np

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16000


class ModelFile(NamedTuple):
    path: str  # below the cache directory
    url: str
    size: int
    sha256: str


_NEMOTRON_URL = (
    "https://huggingface.co/onnx-community/Nemotron-3-Diarization-ONNX/"
    "resolve/353b6f8ad2cac3580e982d7fbdf0a010786b0406/onnx/"
)
_WESPEAKER_URL = (
    "https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM/"
    "resolve/f0c48c298fd835726c27956a5d617bad7115627e/"
)
_NEMOTRON_MODEL = "nemotron-3-diarization-onnx/model_quantized.onnx"
_WESPEAKER_MODEL = "wespeaker-onnx/voxceleb_resnet34_LM.onnx"

MODEL_FILES = (
    ModelFile(
        _NEMOTRON_MODEL,
        _NEMOTRON_URL + "model_quantized.onnx",
        364375,
        "fff7d18c7439c9fdc1c6c4dfec924cb42d3344264ca879780dfaf7ee886e6c1e",
    ),
    # The graph names its weights file, so the two must stay side by side.
    ModelFile(
        _NEMOTRON_MODEL + "_data",
        _NEMOTRON_URL + "model_quantized.onnx_data",
        120479872,
        "002d7483e1c865c35c82220fdb378f185ff213c6d35922b38ae421c8ec72c338",
    ),
    ModelFile(
        _WESPEAKER_MODEL,
        _WESPEAKER_URL + "voxceleb_resnet34_LM.onnx",
        26530309,
        "7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068",
    ),
)


# --- Models on disk ---------------------------------------------------------

def cache_directory() -> Path:
    override = os.environ.get("STENOAI_DIARIZE_MODEL_DIR", "").strip()
    if override:
        return Path(override)
    from src.config import get_user_data_dir

    return get_user_data_dir() / "models" / "speaker-diarization"


def _is_present(root: Path, model: ModelFile) -> bool:
    try:
        return (root / model.path).stat().st_size == model.size
    except OSError:
        return False


def _files_of(model: str) -> list[ModelFile]:
    """The graph and, beside it, its weights."""
    return [m for m in MODEL_FILES if m.path.startswith(model)]


def can_separate() -> bool:
    """Whether a recording can be processed. Voiceprints are an extra, so
    without their model the speakers are still told apart."""
    root = cache_directory()
    return all(_is_present(root, m) for m in _files_of(_NEMOTRON_MODEL))


def model_status() -> dict:
    """Readiness in the sidecar's ``model-status`` shape. Writes nothing."""
    root = cache_directory()
    missing = [m.path for m in MODEL_FILES if not _is_present(root, m)]
    return {
        "ready": not missing,
        "cache_directory": str(root),
        "required_models": [m.path for m in MODEL_FILES],
        "missing_models": missing,
    }


def _is_intact(root: Path, model: ModelFile) -> bool:
    if not _is_present(root, model):
        return False
    digest = hashlib.sha256()
    with open(root / model.path, "rb") as f:
        while chunk := f.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest() == model.sha256


def _remove_leftovers(directory: Path) -> None:
    """Parts of downloads whose process was killed."""
    for part in directory.glob("*.part-*"):
        try:
            os.kill(int(part.name.rsplit("-", 2)[1]), 0)
        except ProcessLookupError:
            part.unlink(missing_ok=True)
        except (ValueError, OSError):
            pass


def _download(model: ModelFile, dest: Path, on_bytes: Callable[[int], None]) -> None:
    import requests

    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f"{dest.name}.part-{os.getpid()}-{secrets.token_hex(4)}")
    digest = hashlib.sha256()
    received = 0
    try:
        with requests.get(model.url, stream=True, timeout=30) as resp, open(tmp, "wb") as f:
            resp.raise_for_status()
            for chunk in resp.iter_content(chunk_size=256 * 1024):
                received += len(chunk)
                if received > model.size:
                    raise ValueError(f"{model.path} is larger than expected")
                f.write(chunk)
                digest.update(chunk)
                on_bytes(len(chunk))
        if digest.hexdigest() != model.sha256:
            raise ValueError(f"checksum mismatch for {model.path}")
        os.replace(tmp, dest)
    finally:
        tmp.unlink(missing_ok=True)


def prepare_models(on_progress: Callable[[int], None]) -> dict:
    """Download whatever is missing; ``on_progress`` gets a whole percent."""
    from src import tls_bootstrap

    tls_bootstrap.configure()
    root = cache_directory()
    for directory in {(root / m.path).parent for m in MODEL_FILES}:
        _remove_leftovers(directory)
    todo = [m for m in MODEL_FILES if not _is_intact(root, m)]
    total = sum(m.size for m in todo)
    done, last = 0, -1

    def advance(count: int) -> None:
        nonlocal done, last
        done += count
        percent = min(100, done * 100 // total)
        if percent > last:
            last = percent
            on_progress(percent)

    for model in todo:
        _download(model, root / model.path, advance)
    return model_status()


# --- Audio features ---------------------------------------------------------

_N_FFT = 512
_HOP = 160  # 10 ms
_WIN = 400
_MELS = 128


def _slaney_mel_filters() -> np.ndarray:
    def to_mel(f):
        return np.where(f < 1000, f * 3 / 200, 15 + np.log(np.maximum(f, 1e-9) / 1000) / (np.log(6.4) / 27))

    def to_hz(m):
        return np.where(m < 15, m * 200 / 3, 1000 * np.exp((m - 15) * np.log(6.4) / 27))

    points = to_hz(np.linspace(0, to_mel(np.array(8000.0)), _MELS + 2))
    freqs = np.linspace(0, 8000, _N_FFT // 2 + 1)
    low, center, high = points[:-2, None], points[1:-1, None], points[2:, None]
    triangles = np.minimum((freqs - low) / (center - low), (high - freqs) / (high - center))
    return (np.maximum(0, triangles) * 2 / (high - low)).astype(np.float32)


class _MelFeatures:
    """NeMo's log-mel features for any frame range of a recording.

    Computed per chunk, so a recording of several hours never has all of its
    features in memory.
    """

    def __init__(self, pcm: np.ndarray):
        self._pcm = pcm
        self._filters = _slaney_mel_filters().T
        self._window = np.pad(np.hanning(_WIN), (_N_FFT - _WIN) // 2).astype(np.float32)
        self.frames = len(pcm) // _HOP

    def __call__(self, start: int, end: int) -> np.ndarray:
        first = start * _HOP - _N_FFT // 2
        last = (end - 1) * _HOP + _N_FFT // 2
        n = len(self._pcm)
        # One sample earlier than the window needs, for the pre-emphasis.
        a, b = max(0, first - 1), min(n, last)
        x = self._pcm[a:b].astype(np.float32) / 32768.0
        x = x - 0.97 * np.concatenate([np.zeros(1, np.float32), x[:-1]])
        if first - 1 >= 0:
            x = x[1:]
        x = np.pad(x, (max(0, -first), max(0, last - n)))
        frames = np.lib.stride_tricks.sliding_window_view(x, _N_FFT)[::_HOP]
        power = np.abs(np.fft.rfft(frames * self._window)) ** 2
        return np.log(power.astype(np.float32) @ self._filters + 2.0**-24)


# --- Streaming diarization --------------------------------------------------

NUM_SPEAKERS = 8
_SUBSAMPLING = 8  # mel frames (10 ms) per model frame (80 ms)
_CHUNK = 340
_RIGHT_CONTEXT = 40
_FIFO = 40
_CACHE_UPDATE = 300
_CACHE = 264
_EMBEDDING_DIM = 512
_THRESHOLD = 0.5
_SILENCE = float(np.log(2.0**-24))  # what _MelFeatures gives for digital silence
MIN_SEGMENT_S = 0.25


def _session(model: str):
    from src.onnx_runtime import ort

    # onnxruntime does not notice changed weights, it computes with them. And a
    # damaged file counts as installed until it is gone: then Settings offers
    # the download again.
    root = cache_directory()
    damaged = [m for m in _files_of(model) if not _is_intact(root, m)]
    for file in damaged:
        logger.warning("speaker model %s is missing or damaged", file.path)
        (root / file.path).unlink(missing_ok=True)
    if damaged:
        raise RuntimeError(f"speaker model {model} is missing or damaged")

    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, min(4, (os.cpu_count() or 2) // 2))
    options.log_severity_level = 3
    return ort.InferenceSession(str(root / model), options, providers=["CPUExecutionProvider"])


def compress_speaker_cache(
    embeddings: np.ndarray, probs: np.ndarray, silence: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Keep the ``_CACHE`` most telling frames, in time order.

    The cache is how the model knows a speaker again later in the recording,
    so every speaker gets a guaranteed share, with one silence frame each.
    NeMo's ``SortformerModules._compress_spkcache``.
    """
    n = len(embeddings)
    per_speaker = _CACHE // NUM_SPEAKERS - 1
    log_p = np.log(np.maximum(probs, 0.25))
    log_not_p = np.log(np.maximum(1 - probs, 0.25))
    scores = log_p - log_not_p + log_not_p.sum(1, keepdims=True) - np.log(0.5)
    enough_clean = (scores > 0).sum(0) >= int(per_speaker * 0.5)
    scores[(probs <= _THRESHOLD) | ((scores <= 0) & enough_clean)] = -np.inf
    scores[_CACHE:] += 0.05  # prefer newer frames a little
    for count, boost in ((int(per_speaker * 0.75), 2.0), (int(per_speaker * 1.5), 1.0)):
        for speaker in range(NUM_SPEAKERS):
            best = np.argsort(-scores[:, speaker], kind="stable")[:count]
            scores[best, speaker] -= boost * np.log(0.5)
    # Row n is the silence frame: always picked, once per speaker.
    scores = np.vstack([scores, np.full((1, NUM_SPEAKERS), np.inf)])
    flat = scores.T.ravel()
    top = np.argsort(-flat, kind="stable")[:_CACHE]
    unused = flat.size
    top = np.sort(np.where(np.isneginf(flat[top]), unused, top))
    frame = np.where(top == unused, n, top % (n + 1))
    is_silence = (frame >= n)[:, None]
    frame = np.where(frame >= n, 0, frame)
    return (
        np.where(is_silence, silence, embeddings[frame]).astype(np.float32),
        np.where(is_silence, 0, probs[frame]).astype(np.float32),
    )


def speaker_probabilities(
    session, features, on_chunk: Callable[[int, int], None] = lambda i, n: None
) -> np.ndarray:
    """Per 10 ms frame, the probability that each speaker slot is talking."""
    total = features.frames
    stride = _CHUNK * _SUBSAMPLING
    chunks = -(-total // stride)
    cache = fifo = np.zeros((0, _EMBEDDING_DIM), np.float32)
    cache_probs: Optional[np.ndarray] = None
    out = []
    for index in range(chunks):
        start = index * stride
        chunk = features(start, min(total, start + stride + _RIGHT_CONTEXT * _SUBSAMPLING))
        length = -(-len(chunk) // _SUBSAMPLING)
        chunk = np.pad(chunk, ((0, length * _SUBSAMPLING - len(chunk)), (0, 0)), constant_values=_SILENCE)
        context = np.concatenate([cache, fifo])
        logits, embeddings, silence = session.run(
            ["logits", "chunk_embeds", "silence_embeds"],
            {
                "input_features": chunk[None],
                "cached_embeds": context[None],
                "attention_mask": np.ones((1, len(context) + length), np.int64),
            },
        )
        fine = 1 / (1 + np.exp(-logits[0]))
        coarse = fine.reshape(-1, _SUBSAMPLING, NUM_SPEAKERS).mean(1)
        embeddings = embeddings[0]

        keep = min(_CHUNK, length)
        first = len(context)
        out.append(fine[first * _SUBSAMPLING:(first + keep) * _SUBSAMPLING])

        fifo_probs = np.concatenate([coarse[len(cache):len(context)], coarse[first:first + keep]])
        fifo = np.concatenate([fifo, embeddings[:keep]])
        if len(fifo) > _FIFO:
            move = min(max(_CACHE_UPDATE, len(fifo) - _FIFO), len(fifo))
            if cache_probs is None:
                cache_probs = coarse[:len(cache)]
            cache = np.concatenate([cache, fifo[:move]])
            cache_probs = np.concatenate([cache_probs, fifo_probs[:move]])
            fifo = fifo[move:]
            if len(cache) > _CACHE:
                cache, cache_probs = compress_speaker_cache(cache, cache_probs, silence.reshape(-1))
        on_chunk(index + 1, chunks)
    return np.concatenate(out)[:total] if out else np.zeros((0, NUM_SPEAKERS), np.float32)


def _runs(active: np.ndarray) -> list[tuple[int, int]]:
    edges = np.flatnonzero(np.diff(np.concatenate([[0], active.astype(np.int8), [0]])))
    return list(zip(edges[::2].tolist(), edges[1::2].tolist()))


def segments_from_probabilities(probs: np.ndarray, duration: float) -> list[dict]:
    segments = []
    for speaker in range(probs.shape[1]):
        for first, last in _runs(probs[:, speaker] > _THRESHOLD):
            start, end = first / 100, min(last / 100, duration)
            if end - start >= MIN_SEGMENT_S:
                segments.append({"speakerId": f"SPEAKER_{speaker}", "start": start, "end": end})
    return sorted(segments, key=lambda s: s["start"])


# --- Voiceprints ------------------------------------------------------------

_VOICEPRINT_CLIP = 1000  # frames, 10 s
_VOICEPRINT_MIN_RUN = 50
_VOICEPRINT_MIN_TOTAL = 100
# Enough clips for a stable average; more only costs time.
_VOICEPRINT_MAX_CLIPS = 18


def _kaldi_mel_filters() -> np.ndarray:
    def to_mel(f):
        return 1127.0 * np.log(1.0 + f / 700.0)

    points = np.linspace(to_mel(20.0), to_mel(8000.0), 82)
    freqs = to_mel(np.arange(_N_FFT // 2 + 1) * SAMPLE_RATE / _N_FFT)
    low, center, high = points[:-2, None], points[1:-1, None], points[2:, None]
    weights = np.maximum(0, np.minimum((freqs - low) / (center - low), (high - freqs) / (high - center)))
    weights[:, -1] = 0  # Kaldi leaves out the Nyquist bin
    return weights.astype(np.float32)


def _kaldi_fbank(pcm: np.ndarray, filters: np.ndarray) -> np.ndarray:
    """Kaldi's 80-bin fbank (Hamming window, no dither), as WeSpeaker trains on."""
    frames: np.ndarray = np.lib.stride_tricks.sliding_window_view(
        pcm.astype(np.float32), _WIN
    )[::_HOP]
    frames = frames - frames.mean(1, keepdims=True)
    previous = np.concatenate([frames[:, :1], frames[:, :-1]], axis=1)
    frames = (frames - 0.97 * previous) * np.hamming(_WIN).astype(np.float32)
    power = np.abs(np.fft.rfft(frames, _N_FFT)) ** 2
    return np.log(np.maximum(power.astype(np.float32) @ filters.T, np.finfo(np.float32).eps))


def voiceprints(
    session, pcm: np.ndarray, probs: np.ndarray, on_clip: Callable[[int, int], None] = lambda i, n: None
) -> dict[str, list[float]]:
    """One unit-length voiceprint per speaker, from moments nobody else talks."""
    active = probs >= _THRESHOLD
    alone = active.sum(1) == 1
    clips: list[tuple[int, np.ndarray]] = []
    for speaker in range(probs.shape[1]):
        runs = [r for r in _runs(active[:, speaker] & alone) if r[1] - r[0] >= _VOICEPRINT_MIN_RUN]
        # The longest stretches are the cleanest ones.
        runs.sort(key=lambda r: r[0] - r[1])
        picked, budget = [], _VOICEPRINT_CLIP * _VOICEPRINT_MAX_CLIPS
        for first, last in runs:
            if budget <= 0:
                break
            picked.append((first, min(last, first + budget)))
            budget -= last - first
        if sum(last - first for first, last in picked) < _VOICEPRINT_MIN_TOTAL:
            continue
        speech = np.concatenate([pcm[first * _HOP:last * _HOP] for first, last in sorted(picked)])
        size = _VOICEPRINT_CLIP * _HOP
        for at in range(0, len(speech), size):
            clip = speech[at:at + size]
            if at == 0 or len(clip) >= _VOICEPRINT_MIN_TOTAL * _HOP:
                clips.append((speaker, clip))

    filters = _kaldi_mel_filters()
    sums: dict[int, np.ndarray] = {}
    for index, (speaker, clip) in enumerate(clips):
        feats = _kaldi_fbank(clip, filters)
        embedding = session.run(None, {session.get_inputs()[0].name: (feats - feats.mean(0))[None]})[0][0]
        embedding = embedding / max(float(np.linalg.norm(embedding)), 1e-9)
        sums[speaker] = sums.get(speaker, 0) + embedding
        on_clip(index + 1, len(clips))
    return {
        f"SPEAKER_{speaker}": (total / max(float(np.linalg.norm(total)), 1e-9)).astype(float).tolist()
        for speaker, total in sums.items()
    }


# --- The sidecar process ----------------------------------------------------

def _load_pcm(path: str) -> np.ndarray:
    from src.subprocess_env import credential_free_env
    from src.transcriber import _resolve_ffmpeg

    ffmpeg = _resolve_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found")
    result = subprocess.run(
        [ffmpeg, "-nostdin", "-v", "error", "-i", path,
         "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "-"],
        capture_output=True, check=False, env=credential_free_env(),
    )
    if result.returncode != 0:
        raise RuntimeError(f"ffmpeg exited {result.returncode}")
    return np.frombuffer(result.stdout, dtype="<i2")


def diarize(path: str) -> dict:
    pcm = _load_pcm(path)
    if not len(pcm):
        return {"segments": [], "speakers": {}}

    def report(base: int, share: int) -> Callable[[int, int], None]:
        # The parent shows one bar for both steps.
        return lambda i, n: print(
            f"PROGRESS:embedding:{base + share * i // n}/100", file=sys.stderr, flush=True
        )

    # Off while speaker identification is off: nobody would use them.
    with_voiceprints = os.environ.get("STENOAI_DIARIZE_VOICEPRINTS") != "0"
    probs = speaker_probabilities(
        _session(_NEMOTRON_MODEL), _MelFeatures(pcm), report(0, 80 if with_voiceprints else 100)
    )
    segments = segments_from_probabilities(probs, len(pcm) / SAMPLE_RATE)
    if not with_voiceprints:
        return {"segments": segments, "speakers": {}}
    try:
        speakers = voiceprints(_session(_WESPEAKER_MODEL), pcm, probs, report(80, 20))
    except Exception as e:
        # Voiceprints are an extra; the segments stay valid without them.
        logger.warning("voiceprint extraction failed: %s", e)
        speakers = {}
    return {"segments": segments, "speakers": speakers}


def main(command: str, audio_file: Optional[str] = None) -> int:
    """Run one sidecar command; returns the exit code (3 = models missing)."""
    if command == "prepare-models":
        def relay(percent: int) -> None:
            event = json.dumps({"percent": percent, "phase": "downloading"})
            print(f"STENO_PROGRESS {event}", file=sys.stderr, flush=True)

        status = prepare_models(relay)
        print(json.dumps(status))
        return 0 if status["ready"] else 1

    if command == "model-status" or not can_separate():
        status = model_status()
        print(json.dumps(status))
        return 0 if status["ready"] else 3
    if not audio_file:
        raise ValueError("missing audio file")
    print(json.dumps(diarize(audio_file)))
    return 0
