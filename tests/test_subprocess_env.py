"""Helper processes the backend starts never inherit its job credentials.

Electron injects the cloud ASR key and endpoint, the cloud summariser key and
the org adapter token into one backend job. A helper the backend starts
(ffmpeg for setup-check, ps or PowerShell for Ollama's start time, ollama
serve) needs none of them.
"""
import os
import sys
import unittest
from unittest.mock import MagicMock, patch

from click.testing import CliRunner

CREDENTIALS = {
    "STENOAI_OAI_API_KEY": "asr-secret",
    "stenoai_oai_api_origin": "https://asr.example",
    "StEnOaI_OaI_ApI_Url": "https://asr.example/v1",
    "STENOAI_CLOUD_API_KEY": "cloud-secret",
    "stenoai_adapter_token": "adapter-jwt",
}


def _leaked(env):
    names = {name.upper() for name in CREDENTIALS}
    return sorted(name for name in (env or {}) if name.upper() in names)


class CredentialFreeEnvTests(unittest.TestCase):
    def test_strips_every_backend_credential_in_any_case(self):
        from src.subprocess_env import credential_free_env

        with patch.dict(os.environ, {**CREDENTIALS, "KEEP_ME": "1"}):
            env = credential_free_env({"LC_ALL": "C"})
        self.assertEqual(_leaked(env), [])
        self.assertEqual(env["KEEP_ME"], "1")
        self.assertEqual(env["LC_ALL"], "C")

    def test_ollama_env_uses_the_same_set(self):
        from src import ollama_manager

        with patch.dict(os.environ, CREDENTIALS):
            self.assertEqual(_leaked(ollama_manager.get_ollama_env()), [])


class HelperProcessEnvTests(unittest.TestCase):
    def _run_capturing(self, fn):
        calls = []

        def fake_run(args, **kwargs):
            calls.append((args, kwargs))
            return MagicMock(returncode=0, stdout="", stderr="")

        with patch.dict(os.environ, CREDENTIALS), \
                patch("subprocess.run", side_effect=fake_run):
            fn()
        return calls

    def test_process_start_time_lookup_on_macos(self):
        from src import ollama_manager

        with patch.object(sys, "platform", "darwin"):
            calls = self._run_capturing(lambda: ollama_manager._process_start_time(1))
        self.assertEqual(len(calls), 1)
        env = calls[0][1].get("env")
        self.assertIsNotNone(env)
        self.assertEqual(_leaked(env), [])
        self.assertEqual(env["LC_ALL"], "C")
        self.assertEqual(env["TZ"], "UTC")

    def test_process_start_time_lookup_on_windows(self):
        from src import ollama_manager

        with patch.object(sys, "platform", "win32"):
            calls = self._run_capturing(lambda: ollama_manager._process_start_time(1))
        self.assertEqual(len(calls), 1)
        env = calls[0][1].get("env")
        self.assertIsNotNone(env, "PowerShell would inherit the backend's credentials")
        self.assertEqual(_leaked(env), [])

    def test_setup_check_ffmpeg_probe(self):
        import simple_recorder

        results = []
        # Keep setup-check off the real data dirs and, on macOS, off the
        # diarize sidecar, whose env lookup would load the real config.
        with patch("src.config.get_data_dirs", return_value={}), \
                patch.object(simple_recorder, "_run_speaker_model_command",
                             return_value={"success": False}):
            calls = self._run_capturing(
                lambda: results.append(CliRunner().invoke(simple_recorder.setup_check, ["--json"]))
            )
        self.assertEqual(results[0].exit_code, 0, results[0].output)
        probes = [kw for args, kw in calls if args and args[-1] == "-version"]
        self.assertTrue(probes)
        for kwargs in probes:
            self.assertIsNotNone(kwargs.get("env"), "ffmpeg -version inherits the credentials")
            self.assertEqual(_leaked(kwargs["env"]), [])


class TranscriberHelperEnvTests(unittest.TestCase):
    """ffmpeg, taskkill and steno-diarize run during process-streaming and
    retranscribe, where Electron passes the cloud key and adapter token."""

    def test_non_asr_subprocess_env_strips_all_backend_credentials(self):
        from src import transcriber

        with patch.dict(os.environ, {**CREDENTIALS, "KEEP_ME": "1"}):
            env = transcriber._non_asr_subprocess_env({"LC_ALL": "C"})
        self.assertEqual(_leaked(env), [])
        self.assertEqual(env["KEEP_ME"], "1")
        self.assertEqual(env["LC_ALL"], "C")

    def test_steno_diarize_env_strips_all_backend_credentials(self):
        from src import transcriber

        with patch.dict(os.environ, CREDENTIALS):
            env = transcriber._steno_diarize_env(engine="sortformer")
        self.assertEqual(_leaked(env), [])
        self.assertEqual(env["STENOAI_DIARIZE_ENGINE"], "sortformer")

    def test_ffmpeg_resolution_probe(self):
        from src import transcriber

        calls = []

        def fake_run(args, **kwargs):
            calls.append(kwargs)
            return MagicMock(returncode=0, stdout=b"", stderr=b"")

        with patch.dict(os.environ, CREDENTIALS), \
                patch.object(transcriber, "_FFMPEG_PATH_CACHE", None), \
                patch("shutil.which", return_value="/fake/ffmpeg"), \
                patch("subprocess.run", side_effect=fake_run):
            self.assertIsNotNone(transcriber._resolve_ffmpeg())
        self.assertTrue(calls)
        for kwargs in calls:
            self.assertIsNotNone(kwargs.get("env"))
            self.assertEqual(_leaked(kwargs["env"]), [])

    def test_speaker_sample_audio_ffmpeg(self):
        import tempfile
        from pathlib import Path

        from src import speaker_suggestions

        calls = []

        def fake_run(args, **kwargs):
            calls.append(kwargs)
            return MagicMock(returncode=1, stdout=b"", stderr=b"")

        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "in.wav"
            audio.write_bytes(b"x")
            with patch.dict(os.environ, CREDENTIALS), \
                    patch("src.transcriber._resolve_ffmpeg", return_value="/fake/ffmpeg"), \
                    patch("subprocess.run", side_effect=fake_run):
                speaker_suggestions.extract_speaker_sample_audio(
                    audio, "mic", [], Path(tmp) / "out.wav",
                    segment_index={"start": 1.0, "end": 2.0},
                )
        self.assertEqual(len(calls), 1)
        self.assertIsNotNone(calls[0].get("env"), "ffmpeg inherits the credentials")
        self.assertEqual(_leaked(calls[0]["env"]), [])


if __name__ == "__main__":
    unittest.main()
