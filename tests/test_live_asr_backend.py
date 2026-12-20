"""The live-transcription backend setting (live_asr_backend).

Live transcription is chosen independently of the batch engine: these tests
pin the upgrade migration, validation, the CLI's model-readiness gate, and
that the live pipeline reads the live setting rather than the batch engine.
"""

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from click.testing import CliRunner

import simple_recorder
from src.config import Config


class LiveAsrBackendConfigTests(unittest.TestCase):
    def _config(self, tmp_dir, payload=None):
        path = Path(tmp_dir) / "config.json"
        if payload is not None:
            path.write_text(json.dumps(payload))
        return path, Config(config_path=path)

    def test_fresh_install_defaults_to_parakeet(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            _path, config = self._config(tmp_dir)
            self.assertEqual(config.get_live_asr_backend(), "parakeet")

    def test_upgrade_keeps_live_on_for_parakeet_users(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path, config = self._config(tmp_dir, {"transcription_engine": "parakeet"})
            self.assertEqual(config.get_live_asr_backend(), "parakeet")
            self.assertEqual(json.loads(path.read_text())["live_asr_backend"], "parakeet")

    def test_upgrade_keeps_live_off_for_other_batch_engines(self):
        for engine in ("whisper", "openai-asr"):
            with self.subTest(engine=engine), tempfile.TemporaryDirectory() as tmp_dir:
                path, config = self._config(tmp_dir, {"transcription_engine": engine})
                self.assertEqual(config.get_live_asr_backend(), "off")
                self.assertEqual(json.loads(path.read_text())["live_asr_backend"], "off")

    def test_existing_value_is_not_remigrated(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            _path, config = self._config(tmp_dir, {
                "transcription_engine": "whisper", "live_asr_backend": "parakeet",
            })
            self.assertEqual(config.get_live_asr_backend(), "parakeet")

    def test_batch_engine_change_leaves_live_setting_alone(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path, config = self._config(tmp_dir)
            self.assertTrue(config.set_transcription_engine("whisper"))
            self.assertEqual(Config(config_path=path).get_live_asr_backend(), "parakeet")

    def test_round_trip_and_rejects_unknown(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path, config = self._config(tmp_dir)
            self.assertTrue(config.set_live_asr_backend("off"))
            self.assertEqual(Config(config_path=path).get_live_asr_backend(), "off")
            self.assertFalse(config.set_live_asr_backend("whisper"))
            self.assertEqual(Config(config_path=path).get_live_asr_backend(), "off")

    def test_unknown_stored_value_reads_as_off(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            _path, config = self._config(tmp_dir, {
                "transcription_engine": "parakeet", "live_asr_backend": "bogus",
            })
            # The migration only fills a missing/invalid key from the engine.
            self.assertEqual(config.get_live_asr_backend(), "parakeet")
            config._config["live_asr_backend"] = "bogus"
            self.assertEqual(config.get_live_asr_backend(), "off")

    def test_fluidaudio_is_macos_only(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path, config = self._config(tmp_dir)
            with patch("src.config.sys.platform", "win32"):
                self.assertFalse(config.set_live_asr_backend("fluidaudio-parakeet"))
                config._config["live_asr_backend"] = "fluidaudio-parakeet"
                self.assertEqual(config.get_live_asr_backend(), "parakeet")
            with patch("src.config.sys.platform", "darwin"):
                self.assertTrue(config.set_live_asr_backend("fluidaudio-parakeet"))
                self.assertEqual(
                    Config(config_path=path).get_live_asr_backend(), "fluidaudio-parakeet"
                )


class LiveAsrBackendCliTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.path = Path(self._tmp.name) / "config.json"
        self.config = Config(config_path=self.path)
        patcher = patch("src.config.get_config", return_value=self.config)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_set_refuses_backend_without_model(self):
        with patch("simple_recorder.sys.platform", "darwin"), \
             patch("simple_recorder._live_asr_models_ready", return_value=False):
            result = CliRunner().invoke(simple_recorder.cli, ["set-live-asr-backend", "fluidaudio-parakeet"])
        self.assertEqual(result.exit_code, 1)
        self.assertEqual(json.loads(result.output)["code"], "model_missing")
        self.assertEqual(Config(config_path=self.path).get_live_asr_backend(), "parakeet")

    def test_set_saves_when_model_ready(self):
        with patch("simple_recorder.sys.platform", "darwin"), \
             patch("src.config.sys.platform", "darwin"), \
             patch("simple_recorder._live_asr_models_ready", return_value=True):
            result = CliRunner().invoke(simple_recorder.cli, ["set-live-asr-backend", "fluidaudio-parakeet"])
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertEqual(Config(config_path=self.path).get_live_asr_backend(), "fluidaudio-parakeet")

    def test_off_never_needs_a_model(self):
        result = CliRunner().invoke(simple_recorder.cli, ["set-live-asr-backend", "off"])
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertEqual(Config(config_path=self.path).get_live_asr_backend(), "off")

    def test_set_rejects_unknown_and_non_mac_backend(self):
        result = CliRunner().invoke(simple_recorder.cli, ["set-live-asr-backend", "whisper"])
        self.assertEqual(result.exit_code, 1)
        with patch("simple_recorder.sys.platform", "win32"):
            result = CliRunner().invoke(
                simple_recorder.cli, ["set-live-asr-backend", "fluidaudio-parakeet"])
            self.assertEqual(result.exit_code, 1)
            listing = CliRunner().invoke(simple_recorder.cli, ["get-live-asr-backend"])
        self.assertNotIn("fluidaudio-parakeet", json.loads(listing.output)["valid_backends"])

    def test_fluid_status_asks_the_sidecar_for_the_asr_cache(self):
        sidecar_result = subprocess.CompletedProcess(
            args=[], returncode=3,
            stdout="E5RT noise " + json.dumps({
                "ready": False,
                "cache_directory": "/tmp/isolated/models/asr/parakeet-v3",
                "required_models": ["parakeet-tdt-0.6b-v3/Encoder.mlmodelc"],
                "missing_models": ["parakeet-tdt-0.6b-v3/Encoder.mlmodelc"],
            }) + "\n",
            stderr="",
        )
        with patch("simple_recorder.sys.platform", "darwin"), \
             patch("src.transcriber._resolve_steno_diarize", return_value="/fake/steno-diarize"), \
             patch("subprocess.run", return_value=sidecar_result) as run:
            result = CliRunner().invoke(
                simple_recorder.cli, ["live-asr-model-status", "--backend", "fluidaudio-parakeet"])
        self.assertEqual(result.exit_code, 0, result.output)
        payload = json.loads(result.output)
        self.assertTrue(payload["success"])
        self.assertFalse(payload["ready"])
        self.assertEqual(payload["backend"], "fluidaudio-parakeet")
        self.assertEqual(
            run.call_args.args[0],
            ["/fake/steno-diarize", "asr-model-status", "--model", "parakeet-v3"],
        )

    @unittest.skipIf(sys.platform == "win32", "runs a /bin/sh fake sidecar")
    def test_fluid_prepare_relays_sidecar_progress(self):
        payload = {
            "ready": True,
            "cache_directory": "/tmp/isolated/models/asr/parakeet-v3",
            "required_models": ["parakeet-tdt-0.6b-v3/Encoder.mlmodelc"],
            "missing_models": [],
        }
        with tempfile.TemporaryDirectory() as tmp:
            sidecar = Path(tmp) / "steno-diarize"
            sidecar.write_text(
                "#!/bin/sh\n"
                "[ \"$1\" = asr-prepare-models ] || exit 2\n"
                "echo 'STENO_PROGRESS {\"percent\":12,\"phase\":\"downloading\"}' >&2\n"
                "echo 'CoreML noise /private/path' >&2\n"
                "echo 'STENO_PROGRESS {\"percent\":100,\"phase\":\"compiling\"}' >&2\n"
                f"echo '{json.dumps(payload)}'\n"
            )
            sidecar.chmod(0o755)
            with patch("simple_recorder.sys.platform", "darwin"), \
                 patch("src.transcriber._resolve_steno_diarize", return_value=str(sidecar)):
                result = CliRunner().invoke(
                    simple_recorder.cli,
                    ["prepare-live-asr-models", "--backend", "fluidaudio-parakeet"],
                )
        self.assertEqual(result.exit_code, 0, result.output)
        lines = result.output.strip().splitlines()
        self.assertEqual(lines[:-1], [
            'LIVE_ASR_MODEL_PROGRESS:{"percent": 12, "phase": "downloading"}',
            'LIVE_ASR_MODEL_PROGRESS:{"percent": 100, "phase": "compiling"}',
        ])
        self.assertEqual(
            json.loads(lines[-1]),
            {"success": True, **payload, "backend": "fluidaudio-parakeet"},
        )
        self.assertNotIn("CoreML", result.output)

    def test_parakeet_status_uses_the_shared_batch_model(self):
        with patch("src.parakeet_models.is_installed", return_value=True):
            result = CliRunner().invoke(
                simple_recorder.cli, ["live-asr-model-status", "--backend", "parakeet"])
        self.assertTrue(json.loads(result.output)["ready"])


class LiveGateTests(unittest.TestCase):
    """_LiveVadPipeline._load_shared reads live_asr_backend, not the batch engine."""

    def _load_shared(self, payload, models_ready=True):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            path.write_text(json.dumps(payload))
            config = Config(config_path=path)
            out = io.StringIO()
            with patch("src.config.get_config", return_value=config), \
                 patch("simple_recorder._live_asr_models_ready", return_value=models_ready), \
                 contextlib.redirect_stdout(out):
                result = simple_recorder._LiveVadPipeline._load_shared(None, "stdin")
        errors = [
            json.loads(line[len("LIVE_ERROR:"):])
            for line in out.getvalue().splitlines() if line.startswith("LIVE_ERROR:")
        ]
        return result, errors

    def test_off_reports_disabled(self):
        result, errors = self._load_shared(
            {"transcription_engine": "parakeet", "live_asr_backend": "off"})
        self.assertIsNone(result)
        self.assertEqual(errors[0]["stage"], "live_disabled")

    def test_whisper_batch_no_longer_blocks_live(self):
        # Before the split this failed with engine_not_supported_for_live.
        # Now the gate gets as far as the model check.
        result, errors = self._load_shared(
            {"transcription_engine": "whisper", "live_asr_backend": "parakeet"},
            models_ready=False,
        )
        self.assertIsNone(result)
        self.assertEqual(errors[0]["stage"], "live_model_missing")
        self.assertEqual(errors[0]["backend"], "parakeet")

    def test_missing_fluid_model_is_reported_not_downloaded(self):
        result, errors = self._load_shared(
            {"transcription_engine": "parakeet", "live_asr_backend": "fluidaudio-parakeet"},
            models_ready=False,
        )
        self.assertIsNone(result)
        self.assertEqual(errors[0]["stage"], "live_model_missing")
        self.assertEqual(errors[0]["backend"], "fluidaudio-parakeet")


if __name__ == "__main__":
    unittest.main()
