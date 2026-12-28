import logging
import os
import ssl
import sys
import types
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from src import parakeet_models



def setUpModule():
    # download() refuses when a CA variable points at a bad path, and the
    # bootstrap rewrites os.environ. Keep a developer's own CA settings from
    # deciding these tests, and keep the rewrites from leaking out of them.
    env = patch.dict(os.environ)
    env.start()
    unittest.addModuleCleanup(env.stop)
    for name in ("SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE"):
        os.environ.pop(name, None)
    missing = patch("src.tls_bootstrap.missing_ca_variables", return_value=())
    missing.start()
    unittest.addModuleCleanup(missing.stop)


def _fake_hub_modules(offline: bool = False, reset_sessions=None) -> dict[str, object]:
    hub = types.ModuleType("huggingface_hub")
    constants = types.ModuleType("huggingface_hub.constants")
    constants.HF_HUB_OFFLINE = offline
    utils = types.ModuleType("huggingface_hub.utils")
    http = types.ModuleType("huggingface_hub.utils._http")
    http.reset_sessions = reset_sessions or (lambda: None)
    hub.constants = constants
    hub.utils = utils
    utils._http = http
    return {
        "huggingface_hub": hub,
        "huggingface_hub.constants": constants,
        "huggingface_hub.utils": utils,
        "huggingface_hub.utils._http": http,
    }


_HF_CACHE_VARS = ("HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE", "HF_HOME", "XDG_CACHE_HOME")


class HfCacheDirTests(unittest.TestCase):
    """_hf_cache_dir_for must name the directory huggingface_hub downloads to."""

    MODEL = "istupakov/parakeet-tdt-0.6b-v3-onnx"
    FOLDER = "models--istupakov--parakeet-tdt-0.6b-v3-onnx"

    def _resolve(self, **env):
        # These cases spell out POSIX paths; on Windows expanduser reads
        # USERPROFILE instead of HOME. The parity test below covers Windows.
        if sys.platform == "win32":
            self.skipTest("POSIX path expectations")
        clean = {k: v for k, v in os.environ.items() if k not in _HF_CACHE_VARS}
        clean.update(env)
        clean["HOME"] = "/home/u"
        with patch.dict(os.environ, clean, clear=True):
            return parakeet_models._hf_cache_dir_for(self.MODEL)

    def test_default_is_home_cache(self):
        self.assertEqual(self._resolve(), Path("/home/u/.cache/huggingface/hub") / self.FOLDER)

    def test_xdg_cache_home_is_honoured(self):
        # Flatpak sets XDG_CACHE_HOME to the app's private cache; the hub
        # downloads there, so is_installed and refs/main must look there too.
        self.assertEqual(
            self._resolve(XDG_CACHE_HOME="/home/u/.var/app/x/cache"),
            Path("/home/u/.var/app/x/cache/huggingface/hub") / self.FOLDER,
        )

    def test_hf_home_wins_over_xdg(self):
        self.assertEqual(
            self._resolve(XDG_CACHE_HOME="/xdg", HF_HOME="/hf"),
            Path("/hf/hub") / self.FOLDER,
        )

    def test_hub_cache_vars_win_over_homes(self):
        self.assertEqual(
            self._resolve(XDG_CACHE_HOME="/xdg", HF_HOME="/hf", HUGGINGFACE_HUB_CACHE="/legacy"),
            Path("/legacy") / self.FOLDER,
        )
        self.assertEqual(
            self._resolve(HUGGINGFACE_HUB_CACHE="/legacy", HF_HUB_CACHE="/new"),
            Path("/new") / self.FOLDER,
        )

    def test_tilde_and_vars_expand_like_the_hub(self):
        self.assertEqual(self._resolve(HF_HOME="~/hf"), Path("/home/u/hf/hub") / self.FOLDER)
        self.assertEqual(
            self._resolve(HF_HUB_CACHE="$HOME/hub-cache"), Path("/home/u/hub-cache") / self.FOLDER
        )

    def test_matches_installed_huggingface_hub(self):
        # Parity with the real resolution, where the hub is importable. The hub
        # reads its constants once at import, so load a fresh copy per case.
        try:
            import importlib.util

            spec = importlib.util.find_spec("huggingface_hub.constants")
        except (ImportError, ValueError):
            spec = None
        if spec is None:
            self.skipTest("huggingface_hub not installed")
        import importlib

        cases = [
            {},
            {"XDG_CACHE_HOME": "/xdg"},
            {"XDG_CACHE_HOME": "/xdg", "HF_HOME": "~/hf"},
            {"HF_HOME": "/hf", "HUGGINGFACE_HUB_CACHE": "/legacy"},
            {"HUGGINGFACE_HUB_CACHE": "/legacy", "HF_HUB_CACHE": "$HOME/new"},
        ]
        for env in cases:
            with self.subTest(env=env):
                clean = {k: v for k, v in os.environ.items() if k not in _HF_CACHE_VARS}
                clean.update(env)
                clean["HOME"] = "/home/u"
                with patch.dict(os.environ, clean, clear=True):
                    fresh = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(fresh)
                    self.assertEqual(
                        parakeet_models._hf_cache_dir_for(self.MODEL),
                        Path(fresh.HF_HUB_CACHE) / self.FOLDER,
                    )


class IsInstalledTests(unittest.TestCase):
    def setUp(self):
        self._cache = TemporaryDirectory()
        self._saved_hf_hub_cache = os.environ.get("HF_HUB_CACHE")
        os.environ["HF_HUB_CACHE"] = self._cache.name

    def tearDown(self):
        if self._saved_hf_hub_cache is None:
            os.environ.pop("HF_HUB_CACHE", None)
        else:
            os.environ["HF_HUB_CACHE"] = self._saved_hf_hub_cache
        self._cache.cleanup()

    def _snapshot(self, model_id: str) -> Path:
        snapshot = (
            parakeet_models._hf_cache_dir_for(model_id)
            / "snapshots"
            / "test-revision"
        )
        snapshot.mkdir(parents=True)
        return snapshot

    @staticmethod
    def _write(snapshot: Path, *names: str) -> None:
        for name in names:
            (snapshot / name).write_bytes(b"present")

    def test_mlx_snapshot_requires_nonempty_weights(self):
        model_id = "mlx-community/parakeet-tdt-0.6b-v3"
        snapshot = self._snapshot(model_id)
        self._write(snapshot, "config.json")

        self.assertFalse(parakeet_models.is_installed(model_id))
        (snapshot / "model.safetensors").write_bytes(b"")
        self.assertFalse(parakeet_models.is_installed(model_id))
        self._write(snapshot, "model.safetensors")
        self.assertTrue(parakeet_models.is_installed(model_id))

    def test_onnx_snapshot_requires_every_runtime_file(self):
        model_id = "istupakov/parakeet-tdt-0.6b-v3-onnx"
        snapshot = self._snapshot(model_id)
        self._write(
            snapshot,
            "config.json",
            "encoder-model.int8.onnx",
            "decoder_joint-model.int8.onnx",
        )

        self.assertFalse(parakeet_models.is_installed(model_id))
        self._write(snapshot, "vocab.txt")
        self.assertTrue(parakeet_models.is_installed(model_id))

    def test_unknown_model_never_forces_offline_mode(self):
        model_id = "example/future-model"
        snapshot = self._snapshot(model_id)
        self._write(snapshot, "config.json", "weights.bin")

        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HF_HUB_OFFLINE", None)
            os.environ.pop("TRANSFORMERS_OFFLINE", None)
            self.assertFalse(parakeet_models.is_installed(model_id))
            self.assertFalse(parakeet_models.maybe_enable_offline(model_id))
            self.assertNotIn("HF_HUB_OFFLINE", os.environ)
            self.assertNotIn("TRANSFORMERS_OFFLINE", os.environ)

    def test_unreadable_snapshots_directory_is_not_installed(self):
        model_id = "mlx-community/parakeet-tdt-0.6b-v3"
        self._snapshot(model_id)

        with patch.object(Path, "iterdir", side_effect=PermissionError):
            self.assertFalse(parakeet_models.is_installed(model_id))


class MaybeEnableOfflineTests(unittest.TestCase):
    def setUp(self):
        # Snapshot the two env vars we touch so each test runs from a known
        # clean slate and never leaks state into the rest of the suite.
        self._saved = {
            k: os.environ.get(k)
            for k in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE")
        }
        for k in self._saved:
            os.environ.pop(k, None)

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_enables_offline_when_installed(self):
        with patch("src.parakeet_models.is_installed", return_value=True):
            enabled = parakeet_models.maybe_enable_offline("some/model")
        self.assertTrue(enabled)
        self.assertEqual(os.environ.get("HF_HUB_OFFLINE"), "1")
        self.assertEqual(os.environ.get("TRANSFORMERS_OFFLINE"), "1")

    def test_noop_when_not_installed(self):
        with patch("src.parakeet_models.is_installed", return_value=False):
            enabled = parakeet_models.maybe_enable_offline("some/model")
        self.assertFalse(enabled)
        self.assertIsNone(os.environ.get("HF_HUB_OFFLINE"))
        self.assertIsNone(os.environ.get("TRANSFORMERS_OFFLINE"))

    def test_does_not_override_explicit_operator_value(self):
        os.environ["HF_HUB_OFFLINE"] = "0"
        os.environ["TRANSFORMERS_OFFLINE"] = "0"
        with patch("src.parakeet_models.is_installed", return_value=True):
            parakeet_models.maybe_enable_offline("some/model")
        # setdefault must leave explicit debug overrides (e.g. =0) intact for
        # both flags.
        self.assertEqual(os.environ.get("HF_HUB_OFFLINE"), "0")
        self.assertEqual(os.environ.get("TRANSFORMERS_OFFLINE"), "0")


class DisableImplicitHfTokenTests(unittest.TestCase):
    def setUp(self):
        self._saved = os.environ.get("HF_HUB_DISABLE_IMPLICIT_TOKEN")
        os.environ.pop("HF_HUB_DISABLE_IMPLICIT_TOKEN", None)

    def tearDown(self):
        if self._saved is None:
            os.environ.pop("HF_HUB_DISABLE_IMPLICIT_TOKEN", None)
        else:
            os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = self._saved

    def test_sets_flag_when_unset(self):
        # A stray/expired HF token in the environment would 401 the anonymous
        # public download; the flag forces token-free requests.
        parakeet_models.disable_implicit_hf_token()
        self.assertEqual(os.environ.get("HF_HUB_DISABLE_IMPLICIT_TOKEN"), "1")

    def test_does_not_override_explicit_operator_value(self):
        os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "0"
        parakeet_models.disable_implicit_hf_token()
        # setdefault must leave an explicit operator override (e.g. =0 to reach
        # a private mirror) intact.
        self.assertEqual(os.environ.get("HF_HUB_DISABLE_IMPLICIT_TOKEN"), "0")


class DownloadErrorSurfacingTests(unittest.TestCase):
    def test_masking_filenotfound_is_reported_as_http_failure(self):
        model_id = parakeet_models.DEFAULT_MODEL_ID
        # parakeet-mlx/onnx-asr raise this shape when the HF fetch fails and
        # they fall back to a local path; it must not be parroted verbatim.
        masking = FileNotFoundError(
            2, "No such file or directory", f"{model_id}/config.json"
        )
        with patch("src.parakeet_models.is_installed", return_value=True), patch("src.parakeet.ensure_loaded", side_effect=masking), \
                patch.dict(sys.modules, _fake_hub_modules()), \
                self.assertLogs("src.parakeet_models", level="ERROR") as cm:
            ok = parakeet_models.download(model_id)
        self.assertFalse(ok)
        joined = "\n".join(cm.output)
        self.assertIn("HF_TOKEN", joined)
        self.assertIn("401", joined)

    def test_ssl_certificate_error_gets_certificate_guidance(self):
        error = ssl.SSLCertVerificationError(
            "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: "
            "unable to get local issuer certificate (_ssl.c:1006)"
        )
        with patch("src.parakeet_models.is_installed", return_value=False), patch("src.parakeet_models._download_snapshot", side_effect=error), \
                self.assertLogs("src.parakeet_models", level="ERROR") as cm:
            ok = parakeet_models.download(parakeet_models.DEFAULT_MODEL_ID)
        self.assertFalse(ok)
        joined = "\n".join(cm.output)
        self.assertIn("TLS certificate verification failed", joined)
        self.assertIn("Check certificate validity and hostname", joined)
        self.assertIn("SSL_CERT_FILE", joined)
        self.assertIn("SSL_CERT_DIR", joined)
        self.assertIn("REQUESTS_CA_BUNDLE", joined)
        self.assertNotIn("HF_TOKEN", joined)
        self.assertNotIn("(_ssl.c:1006)", joined)

    def test_structured_certificate_reasons_are_fixed_and_private(self):
        secret = "https://user:secret@example.test/private-ca.pem"
        for code, expected in (
            (9, "certificate is not yet valid"),
            (10, "certificate expired"),
            (62, "certificate hostname mismatch"),
            (20, "certificate issuer is not trusted"),
            (999, None),
        ):
            with self.subTest(code=code):
                cause = ssl.SSLCertVerificationError(f"private diagnostic {secret}")
                cause.verify_code = code
                error = RuntimeError(f"wrapped request {secret}")
                error.__cause__ = cause
                with patch("src.parakeet_models.is_installed", return_value=False), \
                        patch("src.parakeet_models._download_snapshot", side_effect=error), \
                        self.assertLogs("src.parakeet_models", level="ERROR") as cm:
                    self.assertFalse(parakeet_models.download(parakeet_models.DEFAULT_MODEL_ID))
                output = "\n".join(cm.output)
                last_error = parakeet_models.get_last_download_error()
                if expected:
                    self.assertIn(expected, output)
                    self.assertIn(expected, last_error)
                else:
                    self.assertEqual(last_error, "TLS certificate verification failed while contacting Hugging Face")
                self.assertNotIn(secret, output)
                self.assertNotIn(secret, last_error)

    def test_wrapped_ssl_certificate_error_gets_certificate_guidance(self):
        try:
            raise ssl.SSLCertVerificationError("CERTIFICATE_VERIFY_FAILED")
        except ssl.SSLCertVerificationError as cause:
            error = RuntimeError("wrapped hub error")
            error.__cause__ = cause
        self.assertTrue(parakeet_models._is_ssl_certificate_error(error))

    def test_huggingface_ssl_warning_survives_generic_final_error(self):
        for child in ("huggingface_hub.utils._http", "huggingface_hub.file_download"):
            with self.subTest(child=child):
                def fail_after_warning(model_id, emit):
                    logging.getLogger(child).warning(
                        "'[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: "
                        "unable to get local issuer certificate (_ssl.c:1006)' thrown while requesting HEAD"
                    )
                    raise RuntimeError("Generic cache lookup failure")

                with patch("src.parakeet_models.is_installed", return_value=False), patch("src.parakeet_models._download_snapshot", side_effect=fail_after_warning), \
                        self.assertNoLogs("huggingface_hub", level="WARNING"), \
                        self.assertLogs("src.parakeet_models", level="ERROR") as cm:
                    ok = parakeet_models.download(parakeet_models.DEFAULT_MODEL_ID)

                self.assertFalse(ok)
                self.assertEqual(
                    parakeet_models.get_last_download_error(),
                    "TLS certificate verification failed while contacting Hugging Face",
                )
                joined = "\n".join(cm.output)
                self.assertIn("TLS certificate verification failed", joined)
                self.assertNotIn("(_ssl.c:1006)", joined)
                self.assertNotIn(
                    parakeet_models._SSL_WARNING_FILTER,
                    logging.getLogger(child).filters,
                )

    def test_unrelated_error_uses_plain_message(self):
        with patch("src.parakeet_models.is_installed", return_value=True), patch("src.parakeet.ensure_loaded", side_effect=RuntimeError("boom")), \
                patch.dict(sys.modules, _fake_hub_modules()), \
                self.assertLogs("src.parakeet_models", level="ERROR") as cm:
            ok = parakeet_models.download(parakeet_models.DEFAULT_MODEL_ID)
        self.assertFalse(ok)
        joined = "\n".join(cm.output)
        self.assertIn("download/load failed", joined)
        self.assertNotIn("HF_TOKEN", joined)


class DownloadProgressTests(unittest.TestCase):
    def test_stages_and_failure(self):
        for failure in (False, True):
            events = []
            def fetch(model, emit):
                self.assertEqual(events[-1]["stage"], "preparing")
                emit({"stage": "downloading"})
                if failure:
                    raise OSError("offline")
            def load(model):
                from huggingface_hub import constants
                self.assertTrue(constants.HF_HUB_OFFLINE)
                self.assertEqual(events[-1]["stage"], "loading")
            with patch("src.parakeet_models.is_installed", return_value=False), patch("src.parakeet_models._download_snapshot", side_effect=fetch), \
                    patch("src.parakeet.ensure_loaded", side_effect=load) as loaded, \
                    patch.dict(sys.modules, _fake_hub_modules()):
                self.assertEqual(parakeet_models.download(progress_callback=events.append), not failure)
            expected = ["preparing", "downloading"] + ([] if failure else ["loading", "complete"])
            self.assertEqual([e["stage"] for e in events], expected)
            self.assertEqual(loaded.call_count, 0 if failure else 1)

    @patch.dict(os.environ)
    def test_snapshot_progress_and_older_hub_fallback(self):
        for modern in (True, False):
            events, calls = [], []
            def old(repo, filename, revision=None, token=None):
                calls.append((filename, revision, token))
                return "/synthetic/snapshots/abc123/" + filename
            def new(repo, filename, revision=None, token=None, tqdm_class=None):
                with tqdm_class(total=100, initial=40, unit="B", mininterval=0, disable=None, name="download") as bar:
                    bar.update(60)
                return old(repo, filename, revision, token)
            hub = types.ModuleType("huggingface_hub")
            hub.hf_hub_download = new if modern else old
            with patch.dict(sys.modules, {"huggingface_hub": hub}):
                parakeet_models._download_snapshot(parakeet_models.DEFAULT_MODEL_ID, events.append)
            self.assertIsNone(calls[0][1])
            self.assertTrue(all(c[1] == "abc123" for c in calls[1:]))
            self.assertTrue(all(c[2] is False for c in calls))
            self.assertEqual(any(e.get("file_bytes") == 100 for e in events), modern)
            self.assertEqual(events[-1]["completed_files"], len(calls))

    @patch.dict(os.environ)
    def test_snapshot_configures_tls_before_hub_download(self):
        expected_ca = "/synthetic/cacert.pem"
        seen_ca_files = []

        def fake_configure():
            os.environ["SSL_CERT_FILE"] = expected_ca
            os.environ["REQUESTS_CA_BUNDLE"] = expected_ca

        def download(repo, filename, revision=None, token=None):
            seen_ca_files.append(os.environ.get("SSL_CERT_FILE"))
            return "/synthetic/snapshots/abc123/" + filename

        hub = types.ModuleType("huggingface_hub")
        hub.hf_hub_download = download
        with patch("src.tls_bootstrap.configure", side_effect=fake_configure), patch.dict(sys.modules, {"huggingface_hub": hub}):
            parakeet_models._download_snapshot(parakeet_models.DEFAULT_MODEL_ID, lambda event: None)

        self.assertTrue(seen_ca_files)
        self.assertTrue(all(value == expected_ca for value in seen_ca_files))
        self.assertEqual(os.environ["REQUESTS_CA_BUNDLE"], expected_ca)

    @patch.dict(os.environ)
    def test_snapshot_reports_measured_total_bytes(self):
        import types
        import sys
        files = parakeet_models._REQUIRED_SNAPSHOT_FILES[parakeet_models.DEFAULT_MODEL_ID]
        sizes = {name: 100 * (i + 1) for i, name in enumerate(files)}

        def download(repo, filename, revision=None, token=None, tqdm_class=None):
            calls.append((filename, revision))
            with tqdm_class(total=sizes[filename], unit="B", mininterval=0, disable=None) as bar:
                bar.update(sizes[filename] // 2)
                bar.update(sizes[filename] - sizes[filename] // 2)
            return "/synthetic/snapshots/abc123/" + filename

        calls = []

        class Api:
            def model_info(self, repo, token=None):
                return types.SimpleNamespace(sha="pinned123")

            def get_paths_info(self, repo, paths, revision=None, token=None):
                calls.append(("sizes", revision))
                return [types.SimpleNamespace(path=p, size=sizes[p]) for p in paths]

        hub = types.ModuleType("huggingface_hub")
        hub.hf_hub_download, hub.HfApi = download, Api
        events = []
        with patch.dict(sys.modules, {"huggingface_hub": hub}):
            parakeet_models._download_snapshot(parakeet_models.DEFAULT_MODEL_ID, events.append)
        total = sum(sizes.values())
        self.assertTrue(all(e["total_bytes"] == total for e in events))
        downloaded = [e["downloaded_bytes"] for e in events]
        self.assertEqual(downloaded, sorted(downloaded))
        self.assertEqual(downloaded[-1], total)
        # Sizes and every download describe the same pinned snapshot.
        self.assertTrue(all(rev == "pinned123" for _, rev in calls), calls)

    @patch.dict(os.environ)
    def test_snapshot_without_size_metadata_omits_totals(self):
        import types
        import sys

        class BrokenApi:
            def model_info(self, *a, **k):
                raise OSError("offline")

        hub = types.ModuleType("huggingface_hub")
        hub.hf_hub_download = lambda repo, filename, revision=None, token=None: "/s/snapshots/abc/" + filename
        hub.HfApi = BrokenApi
        events = []
        with patch.dict(sys.modules, {"huggingface_hub": hub}):
            parakeet_models._download_snapshot(parakeet_models.DEFAULT_MODEL_ID, events.append)
        self.assertTrue(events)
        self.assertFalse(any("total_bytes" in e for e in events))


class SnapshotSizeFallbackTests(unittest.TestCase):
    def _lookup(self, sha, infos):
        import types
        import sys

        class Api:
            def model_info(self, repo, token=None):
                return types.SimpleNamespace(sha=sha)

            def get_paths_info(self, repo, paths, revision=None, token=None):
                return [types.SimpleNamespace(path=p, size=s) for p, s in infos]

        hub = types.ModuleType("huggingface_hub")
        hub.HfApi = Api
        with patch.dict(sys.modules, {"huggingface_hub": hub}):
            return parakeet_models._snapshot_file_sizes("repo", ("a.json", "b.bin"))

    def test_complete_metadata_pins_revision_and_sizes(self):
        self.assertEqual(self._lookup("abc", [("a.json", 1), ("b.bin", 2)]), ("abc", {"a.json": 1, "b.bin": 2}))

    def test_incomplete_metadata_falls_back(self):
        for sha, infos in [
            (None, [("a.json", 1), ("b.bin", 2)]),   # no revision
            ("abc", [("a.json", 1)]),                # a file missing
            ("abc", [("a.json", 1), ("b.bin", 0)]),  # non-positive size
        ]:
            with self.subTest(sha=sha, infos=infos):
                self.assertEqual(self._lookup(sha, infos), (None, None))


class OfflineLoadTests(unittest.TestCase):
    def test_offline_sessions_restored_after_load_error(self):
        states = []
        modules = _fake_hub_modules(
            offline=False,
            reset_sessions=lambda: states.append(modules["huggingface_hub.constants"].HF_HUB_OFFLINE),
        )
        constants = modules["huggingface_hub.constants"]
        with patch("src.parakeet_models.is_installed", return_value=True), patch.dict(sys.modules, modules), \
                patch("src.parakeet.ensure_loaded", side_effect=RuntimeError("synthetic load error")):
            self.assertFalse(parakeet_models.download())
            self.assertFalse(constants.HF_HUB_OFFLINE)
        self.assertEqual(states, [True, False])


class MainRefTests(unittest.TestCase):
    """The app loads by repo id, which resolves ``main``. Offline, the hub
    needs ``refs/main`` for that, and a download pinned to a commit hash
    never writes it."""

    MODEL = "mlx-community/parakeet-tdt-0.6b-v3"
    SHA = "a" * 40

    def setUp(self):
        self._cache = TemporaryDirectory()
        patcher = patch.dict(os.environ, {"HF_HUB_CACHE": self._cache.name})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self._cache.cleanup)
        self.repo = parakeet_models._hf_cache_dir_for(self.MODEL)

    def _complete_snapshot(self, revision):
        snapshot = self.repo / "snapshots" / revision
        snapshot.mkdir(parents=True)
        for name in parakeet_models._REQUIRED_SNAPSHOT_FILES[self.MODEL]:
            (snapshot / name).write_bytes(b"present")
        return snapshot

    def _main_ref(self):
        ref = self.repo / "refs" / "main"
        return ref.read_text() if ref.is_file() else None

    def _hub(self, sha):
        """A hub whose metadata pins ``sha`` and whose download, like the real
        one given a commit hash, writes the snapshot but no ref."""
        test = self

        class Api:
            def model_info(self, repo, token=None):
                return types.SimpleNamespace(sha=sha)

            def get_paths_info(self, repo, paths, revision=None, token=None):
                return [types.SimpleNamespace(path=p, size=7) for p in paths]

        def hf_hub_download(repo, filename, revision=None, token=None):
            path = test.repo / "snapshots" / revision / filename
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"present")
            return str(path)

        hub = types.ModuleType("huggingface_hub")
        hub.hf_hub_download, hub.HfApi = hf_hub_download, Api
        return hub

    def test_pinned_download_records_main(self):
        with patch.dict(sys.modules, {"huggingface_hub": self._hub(self.SHA)}):
            parakeet_models._download_snapshot(self.MODEL, lambda event: None)
        self.assertEqual(self._main_ref(), self.SHA)

    def test_pinned_download_moves_main_to_the_new_snapshot(self):
        self._complete_snapshot("b" * 40)
        (self.repo / "refs").mkdir()
        (self.repo / "refs" / "main").write_text("b" * 40)
        with patch.dict(sys.modules, {"huggingface_hub": self._hub(self.SHA)}):
            parakeet_models._download_snapshot(self.MODEL, lambda event: None)
        self.assertEqual(self._main_ref(), self.SHA)

    def test_going_offline_repairs_an_install_with_no_ref(self):
        self._complete_snapshot(self.SHA)
        self.assertIsNone(self._main_ref())
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HF_HUB_OFFLINE", None)
            self.assertTrue(parakeet_models.maybe_enable_offline(self.MODEL))
        self.assertEqual(self._main_ref(), self.SHA)

    def test_a_ref_to_a_complete_snapshot_is_left_alone(self):
        self._complete_snapshot("c" * 40)
        self._complete_snapshot(self.SHA)  # newer, but main already loads
        (self.repo / "refs").mkdir()
        (self.repo / "refs" / "main").write_text("c" * 40)
        with patch.dict(os.environ, {}, clear=False):
            parakeet_models.maybe_enable_offline(self.MODEL)
        self.assertEqual(self._main_ref(), "c" * 40)

    def test_ref_to_a_partial_snapshot_moves_to_the_complete_one(self):
        self._complete_snapshot(self.SHA)
        partial = self.repo / "snapshots" / ("d" * 40)
        partial.mkdir(parents=True)
        (partial / "config.json").write_bytes(b"present")
        (self.repo / "refs").mkdir()
        (self.repo / "refs" / "main").write_text("d" * 40)
        parakeet_models._repair_main_ref(self.MODEL)
        self.assertEqual(self._main_ref(), self.SHA)

    def test_ref_to_a_deleted_snapshot_moves_to_the_complete_one(self):
        self._complete_snapshot(self.SHA)
        (self.repo / "refs").mkdir()
        (self.repo / "refs" / "main").write_text("e" * 40)
        parakeet_models._repair_main_ref(self.MODEL)
        self.assertEqual(self._main_ref(), self.SHA)

    def test_incomplete_install_gets_no_ref(self):
        snapshot = self.repo / "snapshots" / self.SHA
        snapshot.mkdir(parents=True)
        (snapshot / "config.json").write_bytes(b"present")
        parakeet_models._repair_main_ref(self.MODEL)
        self.assertIsNone(self._main_ref())

    def test_real_hub_resolves_main_offline_after_repair(self):
        try:
            from huggingface_hub import hf_hub_download
        except ImportError:
            self.skipTest("huggingface_hub unavailable")
        from huggingface_hub.errors import LocalEntryNotFoundError

        self._complete_snapshot(self.SHA)
        with self.assertRaises(LocalEntryNotFoundError):
            hf_hub_download(self.MODEL, "config.json", cache_dir=self._cache.name,
                            local_files_only=True)
        parakeet_models._repair_main_ref(self.MODEL)
        path = hf_hub_download(self.MODEL, "config.json", cache_dir=self._cache.name,
                               local_files_only=True)
        self.assertEqual(Path(path).parent.name, self.SHA)


@patch.dict(os.environ)
class MissingCaOverrideTests(unittest.TestCase):
    def test_missing_ca_variable_refuses_the_download_and_names_it(self):
        with patch("src.tls_bootstrap.missing_ca_variables", return_value=("SSL_CERT_FILE",)), \
                patch("src.parakeet_models.is_installed", return_value=False), \
                patch("src.parakeet_models._download_snapshot") as snapshot, \
                self.assertLogs("src.parakeet_models", level="ERROR"):
            ok = parakeet_models.download(parakeet_models.DEFAULT_MODEL_ID)
        self.assertFalse(ok)
        snapshot.assert_not_called()
        error = parakeet_models.get_last_download_error()
        self.assertIn("SSL_CERT_FILE points at a path that doesn't exist or is the wrong kind", error)

    def test_several_missing_variables_are_all_named(self):
        with patch("src.tls_bootstrap.missing_ca_variables", return_value=("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE")), \
                patch("src.parakeet_models.is_installed", return_value=False), \
                patch("src.parakeet_models._download_snapshot"), \
                self.assertLogs("src.parakeet_models", level="ERROR"):
            parakeet_models.download(parakeet_models.DEFAULT_MODEL_ID)
        self.assertIn(
            "SSL_CERT_FILE and REQUESTS_CA_BUNDLE point at",
            parakeet_models.get_last_download_error(),
        )

    def test_installed_model_still_loads_with_a_missing_ca_variable(self):
        with patch("src.tls_bootstrap.missing_ca_variables", return_value=("SSL_CERT_FILE",)), \
                patch("src.parakeet_models.is_installed", return_value=True), \
                patch("src.parakeet.ensure_loaded") as loaded, \
                patch.dict(sys.modules, _fake_hub_modules()):
            ok = parakeet_models.download(parakeet_models.DEFAULT_MODEL_ID)
        self.assertTrue(ok)
        loaded.assert_called_once()


@patch.dict(os.environ)
class TransientTlsWarningTests(unittest.TestCase):
    """A certificate warning the Hub recovered from must not label a later,
    unrelated failure as a certificate problem."""

    def _download_with(self, hf_hub_download):
        class OfflineApi:
            def model_info(self, *a, **k):
                raise OSError("metadata unavailable")

        hub = types.ModuleType("huggingface_hub")
        hub.hf_hub_download = hf_hub_download
        hub.HfApi = OfflineApi
        with patch("src.parakeet_models.is_installed", return_value=False), \
                patch.dict(sys.modules, {"huggingface_hub": hub}), \
                self.assertLogs("src.parakeet_models", level="ERROR"):
            return parakeet_models.download(parakeet_models.DEFAULT_MODEL_ID)

    @staticmethod
    def _warn_tls():
        logging.getLogger("huggingface_hub.utils._http").warning(
            "'[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: "
            "unable to get local issuer certificate (_ssl.c:1006)' thrown while requesting HEAD"
        )

    def test_warning_then_completed_file_then_disk_full_is_not_tls(self):
        calls = []

        def hf_hub_download(repo, filename, revision=None, token=None):
            calls.append(filename)
            if len(calls) == 1:
                self._warn_tls()  # the Hub retried and the file completed
                return "/s/snapshots/abc/" + filename
            raise OSError(28, "No space left on device")

        self.assertFalse(self._download_with(hf_hub_download))
        self.assertEqual(parakeet_models.get_last_download_error(), "Download failed")

    def test_warning_on_the_failing_file_is_still_tls(self):
        def hf_hub_download(repo, filename, revision=None, token=None):
            self._warn_tls()
            raise RuntimeError("Generic cache lookup failure")

        self.assertFalse(self._download_with(hf_hub_download))
        self.assertIn("TLS certificate verification failed", parakeet_models.get_last_download_error())


if __name__ == "__main__":
    unittest.main()
