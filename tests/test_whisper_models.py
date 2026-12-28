import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from src import whisper_models

MAIN = "large-v3-turbo"


def _pin_main_hash(content: bytes):
    """Patch the main model's registered SHA-256 to match ``content``."""
    entry = {**whisper_models.SUPPORTED_WHISPER_MODELS[MAIN],
             "sha256": hashlib.sha256(content).hexdigest()}
    return patch.dict(whisper_models.SUPPORTED_WHISPER_MODELS, {MAIN: entry})


def _isolate_ca_state(test: unittest.TestCase) -> None:
    """Stub tls_bootstrap and restore the CA environment for one test.

    tls_bootstrap rewrites CA variables in os.environ and records broken ones
    in module state, which other suites can leave populated. Any test that
    reaches the download path needs this so it neither depends on nor changes
    the run order.
    """
    env = patch.dict(os.environ)
    env.start()
    test.addCleanup(env.stop)
    for name in ("SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE"):
        os.environ.pop(name, None)
    for target, kwargs in (
        ("src.tls_bootstrap.configure", {}),
        ("src.tls_bootstrap.missing_ca_variables", {"return_value": ()}),
    ):
        patcher = patch(target, **kwargs)
        patcher.start()
        test.addCleanup(patcher.stop)


class IsInstalledTests(unittest.TestCase):
    def test_false_when_ggml_file_missing(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)):
                self.assertFalse(whisper_models.is_installed("large-v3-turbo"))

    def test_true_when_ggml_file_present(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            (Path(tmp_dir) / "ggml-large-v3-turbo.bin").write_bytes(b"x")
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)):
                self.assertTrue(whisper_models.is_installed("large-v3-turbo"))


class DownloadWithProgressTests(unittest.TestCase):
    def setUp(self):
        _isolate_ca_state(self)

    def test_refuses_download_when_ca_override_is_broken(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch("src.tls_bootstrap.missing_ca_variables", return_value=("SSL_CERT_FILE",)), \
                 patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch("requests.get") as mock_get:
                ok = whisper_models.download_with_progress("large-v3-turbo", lambda *a: None)
            self.assertFalse(ok)
            mock_get.assert_not_called()
            # The CLI reports this reason instead of a bare "Download failed".
            self.assertIn("SSL_CERT_FILE", whisper_models.get_last_download_error() or "")

    def test_installed_model_ignores_broken_ca_override(self):
        # The CA check guards the network fetch only; a model already on disk
        # must keep loading.
        with tempfile.TemporaryDirectory() as tmp_dir:
            (Path(tmp_dir) / "ggml-large-v3-turbo.bin").write_bytes(b"abc")
            with patch("src.tls_bootstrap.missing_ca_variables", return_value=("SSL_CERT_FILE",)), \
                 patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 _pin_main_hash(b"abc"):
                ok = whisper_models.download_with_progress("large-v3-turbo", lambda *a: None)
            self.assertTrue(ok)

    def test_rejects_unknown_model_name(self):
        # Guards the HF URL construction: anything not in the registry must
        # never reach `requests.get`.
        with patch.object(whisper_models, "get_models_dir") as mock_dir:
            ok = whisper_models.download_with_progress("not-a-real-model", lambda *a: None)
            self.assertFalse(ok)
            mock_dir.assert_not_called()

    def test_short_circuits_when_file_exists(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            existing = Path(tmp_dir) / "ggml-large-v3-turbo.bin"
            existing.write_bytes(b"abc")
            callback = MagicMock()
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 _pin_main_hash(b"abc"):
                ok = whisper_models.download_with_progress("large-v3-turbo", callback)
            self.assertTrue(ok)
            # Emits a single 100% so the renderer's progress map flushes to
            # complete, even though no network call happened.
            callback.assert_called_once_with(100, 3, 3)

    def test_writes_bytes_and_renames_part_on_success(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            chunks = [b"abcd", b"efgh", b"ijkl"]
            total_bytes = sum(len(c) for c in chunks)

            fake_response = MagicMock()
            fake_response.__enter__ = MagicMock(return_value=fake_response)
            fake_response.__exit__ = MagicMock(return_value=False)
            fake_response.headers = {"content-length": str(total_bytes)}
            fake_response.iter_content = MagicMock(return_value=iter(chunks))
            fake_response.raise_for_status = MagicMock()

            callback = MagicMock()
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 _pin_main_hash(b"".join(chunks)), \
                 patch("requests.get", return_value=fake_response):
                ok = whisper_models.download_with_progress("large-v3-turbo", callback)

            self.assertTrue(ok)
            dest = Path(tmp_dir) / "ggml-large-v3-turbo.bin"
            self.assertTrue(dest.exists())
            self.assertEqual(dest.read_bytes(), b"abcdefghijkl")
            # The .part file is renamed away on success
            self.assertFalse(dest.with_suffix(".bin.part").exists())
            # Progress fires at least once with the final 100%
            self.assertTrue(callback.called)
            final = callback.call_args_list[-1].args
            self.assertEqual(final[0], 100)
            self.assertEqual(final[2], total_bytes)

    def test_cleans_up_part_file_when_download_interrupts_mid_stream(self):
        # The realistic failure: connection succeeded, headers arrived, some
        # bytes were written to .part, then the socket died mid-iteration.
        # An earlier version of this test raised inside requests.get itself,
        # which short-circuited before any .part file was created and made
        # the cleanup assertion vacuous. Now we let iter_content yield real
        # chunks then explode, so a .part file actually exists at the
        # moment cleanup needs to run.
        def chunks_then_die():
            yield b"some-bytes"
            yield b"more-bytes"
            raise ConnectionResetError("peer closed mid-stream")

        fake_response = MagicMock()
        fake_response.__enter__ = MagicMock(return_value=fake_response)
        fake_response.__exit__ = MagicMock(return_value=False)
        fake_response.headers = {"content-length": "100"}
        fake_response.iter_content = MagicMock(return_value=chunks_then_die())
        fake_response.raise_for_status = MagicMock()

        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch("requests.get", return_value=fake_response):
                ok = whisper_models.download_with_progress("large-v3-turbo", lambda *a: None)

            self.assertFalse(ok)
            # No partial file lingers — would otherwise grow the models dir
            # over repeated aborted attempts.
            self.assertEqual(list(Path(tmp_dir).iterdir()), [])
            # An ordinary network failure keeps the generic message.
            self.assertIsNone(whisper_models.get_last_download_error())

    def test_certificate_failure_reports_a_fixed_reason(self):
        # #601: behind a TLS-inspecting proxy the download used to say only
        # "Download failed". The raw error can carry the URL and a CA path.
        import ssl

        import requests

        cert_error = ssl.SSLCertVerificationError(1, "[SSL: CERTIFICATE_VERIFY_FAILED] /private/ca.pem")
        cert_error.verify_code = 20
        ssl_failure = requests.exceptions.SSLError(cert_error)
        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch("requests.get", side_effect=ssl_failure):
                ok = whisper_models.download_with_progress("large-v3-turbo", lambda *a: None)
        self.assertFalse(ok)
        self.assertEqual(
            whisper_models.get_last_download_error(),
            "TLS certificate verification failed while contacting Hugging Face "
            "(certificate issuer is not trusted)",
        )


class MainModelPinTests(unittest.TestCase):
    def setUp(self):
        _isolate_ca_state(self)

    def test_main_model_url_is_pinned_to_a_commit(self):
        url = whisper_models._download_url(MAIN)
        self.assertRegex(
            url,
            r"^https://huggingface\.co/ggerganov/whisper\.cpp/resolve/[0-9a-f]{40}/ggml-large-v3-turbo\.bin$",
        )

    def test_every_model_has_a_pinned_url_and_hash(self):
        registries = (whisper_models.SUPPORTED_WHISPER_MODELS,
                      whisper_models.LANGUAGE_WHISPER_MODELS)
        for registry in registries:
            for key, meta in registry.items():
                with self.subTest(model=key):
                    # A full commit id, never a moving branch or tag.
                    self.assertRegex(meta["url"], r"/resolve/[0-9a-f]{40}/")
                    self.assertRegex(meta["sha256"], r"^[0-9a-f]{64}$")

    def test_checksum_mismatch_discards_the_download(self):
        fake_response = MagicMock()
        fake_response.__enter__ = MagicMock(return_value=fake_response)
        fake_response.__exit__ = MagicMock(return_value=False)
        fake_response.headers = {"content-length": "3"}
        fake_response.iter_content = MagicMock(return_value=iter([b"xyz"]))
        fake_response.raise_for_status = MagicMock()
        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 _pin_main_hash(b"abc"), \
                 patch("requests.get", return_value=fake_response):
                ok = whisper_models.download_with_progress(MAIN, lambda *a: None)
            self.assertFalse(ok)
            self.assertEqual(list(Path(tmp_dir).iterdir()), [])

    def test_damaged_installed_main_model_is_downloaded_again(self):
        fake_response = MagicMock()
        fake_response.__enter__ = MagicMock(return_value=fake_response)
        fake_response.__exit__ = MagicMock(return_value=False)
        fake_response.headers = {"content-length": "3"}
        fake_response.iter_content = MagicMock(return_value=iter([b"abc"]))
        fake_response.raise_for_status = MagicMock()
        with tempfile.TemporaryDirectory() as tmp_dir:
            dest = Path(tmp_dir) / "ggml-large-v3-turbo.bin"
            dest.write_bytes(b"ab")  # truncated by an earlier, unverified download
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 _pin_main_hash(b"abc"), \
                 patch("requests.get", return_value=fake_response) as mock_get:
                ok = whisper_models.download_with_progress(MAIN, lambda *a: None)
            self.assertTrue(ok)
            mock_get.assert_called_once()
            self.assertEqual(dest.read_bytes(), b"abc")


class EnsureModelTests(unittest.TestCase):
    def test_verified_model_is_not_downloaded(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            (Path(tmp_dir) / "ggml-large-v3-turbo.bin").write_bytes(b"abc")
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 _pin_main_hash(b"abc"), \
                 patch.object(whisper_models, "download_with_progress") as download:
                self.assertEqual(whisper_models.ensure_model(MAIN), (True, True))
            download.assert_not_called()

    def test_missing_model_is_downloaded(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch.object(whisper_models, "download_with_progress", return_value=True) as download:
                self.assertEqual(whisper_models.ensure_model(MAIN), (True, False))
            download.assert_called_once()

    def test_damaged_model_that_cannot_be_removed_is_not_hashed_twice(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            (Path(tmp_dir) / "ggml-large-v3-turbo.bin").write_bytes(b"damaged")
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 _pin_main_hash(b"abc"), \
                 patch.object(Path, "unlink", side_effect=PermissionError("locked")), \
                 patch.object(whisper_models, "download_with_progress") as download:
                self.assertEqual(whisper_models.ensure_model(MAIN), (False, False))
            download.assert_not_called()


if __name__ == "__main__":
    unittest.main()
