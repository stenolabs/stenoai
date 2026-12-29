"""Speaker separation on Linux (src/speaker_onnx.py), without its models."""

import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import numpy as np

from src import speaker_onnx, transcriber


class FakeSession:
    """Stands in for the Nemotron graph: a speaker talks while the mel is loud."""

    def __init__(self):
        self.context = []

    def run(self, _names, inputs):
        features, cached = inputs["input_features"][0], inputs["cached_embeds"][0]
        self.context.append(len(cached))
        assert inputs["attention_mask"].shape[1] == len(cached) + len(features) // 8
        loud = features.mean(1) > -12
        logits = np.full((len(cached) * 8 + len(features), 8), -9.0, np.float32)
        logits[len(cached) * 8:, 2] = np.where(loud, 9, -9)
        embeddings = np.ones((len(features) // 8, 512), np.float32)
        return logits[None], embeddings[None], np.zeros((1, 512), np.float32)


def noise(seconds):
    return (np.random.default_rng(0).normal(size=int(seconds * 16000)) * 3000).astype(np.int16)


class DiarizationTests(unittest.TestCase):
    def test_features_do_not_depend_on_how_the_recording_is_cut(self):
        features = speaker_onnx._MelFeatures(noise(3))
        whole = features(0, features.frames)
        parts = np.concatenate([features(0, 7), features(7, 200), features(200, features.frames)])
        self.assertEqual(whole.shape, (300, 128))
        silence = speaker_onnx._MelFeatures(np.zeros(1600, np.int16))(0, 10)
        np.testing.assert_allclose(silence, speaker_onnx._SILENCE)
        np.testing.assert_allclose(parts, whole, atol=1e-5)

    def test_times_hold_across_chunks_and_the_cache_stays_small(self):
        pcm = np.concatenate([np.zeros(16000 * 20, np.int16), noise(40), np.zeros(16000 * 60, np.int16), noise(5)])
        session = FakeSession()
        steps = []
        probs = speaker_onnx.speaker_probabilities(
            session, speaker_onnx._MelFeatures(pcm), lambda i, n: steps.append((i, n))
        )
        self.assertEqual(len(probs), len(pcm) // 160)
        segments = speaker_onnx.segments_from_probabilities(probs, len(pcm) / 16000)
        self.assertEqual([s["speakerId"] for s in segments], ["SPEAKER_2"] * 2)
        for segment, (start, end) in zip(segments, [(20, 60), (120, 125)]):
            self.assertAlmostEqual(segment["start"], start, delta=0.1)
            self.assertAlmostEqual(segment["end"], end, delta=0.1)
        self.assertEqual(steps, [(i, 5) for i in range(1, 6)])
        self.assertLessEqual(max(session.context), speaker_onnx._CACHE + speaker_onnx._FIFO)

    def test_very_short_sounds_are_no_segment(self):
        probs = np.zeros((200, 8), np.float32)
        probs[10:30, 0] = 1
        probs[100:130, 1] = 1
        self.assertEqual(
            speaker_onnx.segments_from_probabilities(probs, 2.0),
            [{"speakerId": "SPEAKER_1", "start": 1.0, "end": 1.3}],
        )

    def test_the_cache_keeps_every_speaker(self):
        # One speaker talks nearly all the time, another only once, early on.
        n = 600
        probs = np.zeros((n, 8), np.float32)
        probs[:, 0] = 0.9
        probs[40:60] = 0
        probs[40:60, 1] = 0.9
        embeddings = np.repeat(np.arange(n, dtype=np.float32)[:, None], 512, axis=1)
        kept, kept_probs = speaker_onnx.compress_speaker_cache(embeddings, probs, np.full(512, -1, np.float32))
        self.assertEqual(kept.shape, (speaker_onnx._CACHE, 512))
        self.assertGreaterEqual(int((kept_probs[:, 1] > 0.5).sum()), 20)
        self.assertGreater(int((kept_probs[:, 0] > 0.5).sum()), 40)
        self.assertTrue(np.all(kept_probs[kept[:, 0] == -1] == 0))


class VoiceprintTests(unittest.TestCase):
    def test_only_moments_with_one_speaker_count(self):
        probs = np.zeros((1000, 8), np.float32)
        probs[0:400, 0] = 1
        probs[300:700, 1] = 1
        probs[800:830, 2] = 1  # too little to go by
        seen = []

        class Session:
            def get_inputs(self):
                return [type("Input", (), {"name": "feats"})]

            def run(self, _names, inputs):
                seen.append(inputs["feats"].shape)
                return [np.full((1, 256), 2.0, np.float32)]

        prints = speaker_onnx.voiceprints(Session(), noise(10), probs)
        self.assertEqual(sorted(prints), ["SPEAKER_0", "SPEAKER_1"])
        self.assertEqual(seen, [(1, 298, 80)] * 2)
        self.assertAlmostEqual(float(np.linalg.norm(prints["SPEAKER_0"])), 1.0, places=5)


class ModelTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.body = b"model" * 100
        model = speaker_onnx.ModelFile("a/x.onnx", "https://example.invalid/x", 500, hashlib.sha256(self.body).hexdigest())
        for patcher in (
            patch.dict(os.environ, {"STENOAI_DIARIZE_MODEL_DIR": directory.name}),
            patch.object(speaker_onnx, "MODEL_FILES", (model,)),
            patch.object(speaker_onnx, "_NEMOTRON_MODEL", model.path),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_command(self, command, body=None):
        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return None

            def raise_for_status(self):
                return None

            def iter_content(self, chunk_size):
                yield body[:250]
                yield body[250:]

        out, err = io.StringIO(), io.StringIO()
        with patch("requests.get", return_value=Response()), redirect_stdout(out), redirect_stderr(err):
            code = speaker_onnx.main(command, "/recording.wav")
        return code, json.loads(out.getvalue()), err.getvalue()

    def test_download_reports_progress_and_makes_the_models_ready(self):
        code, status, _ = self.run_command("diarize")
        self.assertEqual((code, status["missing_models"]), (3, ["a/x.onnx"]))
        code, status, err = self.run_command("prepare-models", self.body)
        self.assertEqual((code, status["ready"]), (0, True))
        self.assertEqual(err.splitlines(), [
            'STENO_PROGRESS {"percent": 50, "phase": "downloading"}',
            'STENO_PROGRESS {"percent": 100, "phase": "downloading"}',
        ])
        self.assertEqual(self.run_command("model-status")[0], 0)

    def test_a_changed_or_longer_file_is_not_installed(self):
        for body in (b"other" * 100, self.body + b"!"):
            with self.assertRaises(ValueError):
                self.run_command("prepare-models", body)
            self.assertEqual(list(self.root.glob("a/*")), [])

    def test_a_damaged_model_goes_and_can_be_downloaded_again(self):
        self.run_command("prepare-models", self.body)
        (self.root / "a/x.onnx").write_bytes(b"other" * 100)
        self.assertTrue(speaker_onnx.model_status()["ready"])  # the size alone cannot tell
        self.run_command("prepare-models", self.body)
        self.assertEqual((self.root / "a/x.onnx").read_bytes(), self.body)

        (self.root / "a/x.onnx").write_bytes(b"other" * 100)
        with patch("onnxruntime.InferenceSession") as load, \
                self.assertLogs(speaker_onnx.logger, "WARNING"), self.assertRaises(RuntimeError):
            speaker_onnx._session("a/x.onnx")
        load.assert_not_called()  # it would compute with damaged weights
        self.assertFalse(speaker_onnx.model_status()["ready"])

    def test_speakers_are_separated_without_the_voiceprint_model(self):
        self.run_command("prepare-models", self.body)
        voiceprint = speaker_onnx.ModelFile("b/y.onnx", "https://models.invalid/y.onnx", 1, "")
        found = {"segments": [], "speakers": {}}
        with patch.object(speaker_onnx, "MODEL_FILES", (*speaker_onnx.MODEL_FILES, voiceprint)), \
                patch.object(speaker_onnx, "diarize", return_value=found):
            self.assertFalse(speaker_onnx.model_status()["ready"])
            self.assertEqual(self.run_command("diarize")[:2], (0, found))

    @unittest.skipIf(sys.platform == "win32", "Linux only")
    def test_leftovers_of_a_killed_download_are_removed_and_running_ones_are_not(self):
        ended = subprocess.Popen([sys.executable, "-c", ""])
        ended.wait()
        (self.root / "a").mkdir()
        for pid in (ended.pid, os.getpid()):
            (self.root / f"a/x.onnx.part-{pid}-abcd").write_bytes(b"x")
        self.run_command("prepare-models", self.body)
        self.assertEqual(
            sorted(p.name for p in self.root.glob("a/*")), ["x.onnx", f"x.onnx.part-{os.getpid()}-abcd"]
        )


class VoiceprintSettingTests(unittest.TestCase):
    def test_none_are_computed_without_speaker_identification(self):
        loaded = []
        with patch.object(speaker_onnx, "_load_pcm", return_value=noise(5)), \
                patch.object(speaker_onnx, "_session", side_effect=lambda model: loaded.append(model) or FakeSession()), \
                patch.dict(os.environ, {"STENOAI_DIARIZE_VOICEPRINTS": "0"}), redirect_stderr(io.StringIO()) as err:
            result = speaker_onnx.diarize("/x.wav")
        self.assertEqual(loaded, [speaker_onnx._NEMOTRON_MODEL])
        self.assertEqual((len(result["segments"]), result["speakers"]), (1, {}))
        self.assertIn("PROGRESS:embedding:100/100", err.getvalue())

    def test_a_recording_asks_for_them_only_when_they_are_wanted(self):
        segments = [{"start": 0.0, "end": 2.0, "text": "hello"}]
        for clusters in (None, {}):
            with patch("src.transcriber._run_steno_diarize", return_value=None) as run, redirect_stdout(io.StringIO()):
                transcriber._tag_channel_segments(segments, Path("/x.wav"), 2.0, "You", clusters_out=clusters)
            self.assertEqual(run.call_args.kwargs["voiceprints"], clusters is not None)


@unittest.skipIf(sys.platform == "win32", "Linux only")
class TimeoutTests(unittest.TestCase):
    def run_sidecar(self, script):
        with patch("src.transcriber._steno_diarize_command", return_value=[sys.executable, "-c", script]):
            return transcriber._run_steno_diarize(Path("/x.wav"), 1, voiceprints=False)

    def test_the_time_limit_counts_from_the_last_progress(self):
        done = self.run_sidecar(
            "import os, sys, time\n"
            "for i in range(8):\n"
            "    time.sleep(0.25); print(f'PROGRESS:embedding:{i}/8', file=sys.stderr, flush=True)\n"
            "assert os.environ['STENOAI_DIARIZE_VOICEPRINTS'] == '0'\n"
            "print('{\"segments\": [], \"speakers\": {}}')"
        )
        self.assertIsNotNone(done)

    def test_without_progress_it_is_stopped(self):
        with self.assertLogs(transcriber.logger, "WARNING"):
            self.assertIsNone(self.run_sidecar("import time; time.sleep(30)"))


class CommandTests(unittest.TestCase):
    def test_linux_runs_the_backend_itself(self):
        environ = {k: v for k, v in os.environ.items() if k != "STENOAI_DIARIZE_SIDECAR_PATH"}
        with patch("src.transcriber.sys.platform", "linux"), patch.dict(os.environ, environ, clear=True):
            command = transcriber._steno_diarize_command()
            self.assertEqual((command[0], command[-1]), (sys.executable, "speaker-sidecar"))
            self.assertTrue(Path(command[1]).is_file())
            with patch("src.transcriber.sys.frozen", True, create=True):
                self.assertEqual(transcriber._steno_diarize_command(), [sys.executable, "speaker-sidecar"])

    def test_windows_has_none(self):
        with patch("src.transcriber.sys.platform", "win32"):
            self.assertIsNone(transcriber._steno_diarize_command())

    def test_without_models_a_recording_starts_no_process(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(os.environ, {"STENOAI_DIARIZE_MODEL_DIR": directory, "STENOAI_DIARIZE_SIDECAR_PATH": ""}), \
                patch("src.transcriber.sys.platform", "linux"), \
                patch("src.transcriber.subprocess.Popen") as popen:
            self.assertIsNone(transcriber._run_steno_diarize(Path("/x.wav"), 10))
        popen.assert_not_called()


if __name__ == "__main__":
    unittest.main()
