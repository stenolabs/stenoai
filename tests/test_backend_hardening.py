"""Credential hygiene and input checks on backend commands."""
import email.message
import io
import json
import os
import tempfile
import unittest
import urllib.request
import urllib.response
from pathlib import Path
from unittest import mock

from click.testing import CliRunner

import simple_recorder
from src import speaker_suggestions
from src.transcriber import _non_asr_subprocess_env

SECRETS = {
    "STENOAI_CLOUD_API_KEY": "sk-cloud",
    "STENOAI_ADAPTER_TOKEN": "org-token",
    "STENOAI_OAI_API_KEY": "sk-asr",
}


class NonAsrSubprocessEnvTests(unittest.TestCase):
    def test_cloud_and_org_credentials_are_not_inherited(self):
        with mock.patch.dict(os.environ, {**SECRETS, "KEEP_ME": "1"}):
            env = _non_asr_subprocess_env()
        for name in SECRETS:
            self.assertNotIn(name, env)
        self.assertEqual(env["KEEP_ME"], "1")


class SpeakerSampleAudioEnvTests(unittest.TestCase):
    def test_ffmpeg_runs_without_credentials(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            audio = Path(tmp_dir) / "a.wav"
            audio.write_bytes(b"RIFF")
            with mock.patch.dict(os.environ, SECRETS), \
                 mock.patch("src.transcriber._resolve_ffmpeg", return_value="/usr/bin/ffmpeg"), \
                 mock.patch.object(speaker_suggestions.subprocess, "run") as run:
                run.return_value = mock.Mock(returncode=0)
                speaker_suggestions.extract_speaker_sample_audio(
                    audio, "mic", [{"start": 1.0, "end": 3.0}], Path(tmp_dir) / "out.wav"
                )
            self.assertTrue(run.called)
            env = run.call_args.kwargs.get("env")
            self.assertIsNotNone(env)
            for name in SECRETS:
                self.assertNotIn(name, env)


class FullReprocessStemTests(unittest.TestCase):
    def test_path_like_stem_is_refused_before_any_file_access(self):
        with mock.patch("src.config.get_data_dirs") as dirs:
            result = CliRunner().invoke(simple_recorder.cli, ["full-reprocess", "../outside"])
        self.assertEqual(result.exit_code, 1, result.output)
        line = [ln for ln in result.output.splitlines() if ln.startswith("{")][-1]
        self.assertFalse(json.loads(line)["success"])
        dirs.assert_not_called()


class CheckAdapterUrlTests(unittest.TestCase):
    def test_non_http_url_is_refused_without_a_request(self):
        for url in ("file:///etc/passwd", "ftp://example.com", "example.com", "https://", "http://:80"):
            with self.subTest(url=url), \
                 mock.patch.object(simple_recorder, "_http_only_opener") as opener:
                result = CliRunner().invoke(simple_recorder.cli, ["check-adapter", url])
                self.assertEqual(result.exit_code, 1, result.output)
                self.assertIn("Invalid URL", result.output)
                opener.assert_not_called()

    def test_redirect_to_ftp_is_not_followed(self):
        headers = email.message.Message()
        headers["Location"] = "ftp://example.invalid/health"
        response = urllib.response.addinfourl(
            io.BytesIO(), headers, "https://example.invalid/health", code=302)
        response.msg = "Found"
        with mock.patch("urllib.request.HTTPSHandler.https_open", return_value=response), \
             mock.patch("urllib.request.FTPHandler.ftp_open",
                        side_effect=OSError("ftp was opened")) as ftp_open:
            result = CliRunner().invoke(
                simple_recorder.cli, ["check-adapter", "https://example.invalid"])
        ftp_open.assert_not_called()
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertIn("redirect to a non-HTTP URL refused", result.output)

    def test_redirect_to_http_or_https_is_followed(self):
        handler = next(h for h in simple_recorder._http_only_opener().handlers
                       if isinstance(h, urllib.request.HTTPRedirectHandler))
        req = urllib.request.Request("https://example.invalid/health")
        for url in ("https://example.invalid/new", "http://example.invalid/new"):
            with self.subTest(url=url):
                followed = handler.redirect_request(
                    req, None, 302, "Found", email.message.Message(), url)
                self.assertEqual(followed.full_url, url)


if __name__ == "__main__":
    unittest.main()
