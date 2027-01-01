"""Tests for language-specific Whisper models (LANGUAGE_WHISPER_MODELS).

An installed fine-tune such as ivrit.ai's Hebrew model must replace the main
whisper.cpp model only for recordings pinned to or detected as its language,
must never become selectable as the main model, and must fall back to the
main model whenever it can't be used.
"""

import json
import sys
import tempfile
import types
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from click.testing import CliRunner

import simple_recorder
from src import whisper_models
from src.config import Config
from src.transcriber import WhisperTranscriber

HEBREW_MODEL = "ivrit-large-v3-turbo"
ABC_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"


class FakeWhisperModel:
    """Stands in for pywhispercpp's Model: records which instance decoded."""

    def __init__(self, label, detected=("en", 0.9)):
        self.label = label
        self.detected = detected
        self.transcribe_calls = []

    def auto_detect_language(self, media=None, offset_ms=None):
        return self.detected, {}

    def transcribe(self, media=None, new_segment_callback=None, **params):
        # The voice detection is the same for every model, see test_whisper_silence.
        self.transcribe_calls.append({k: v for k, v in params.items() if not k.startswith("vad")})
        return [SimpleNamespace(text=f"from {self.label}", t0=0, t1=100)]


def _make_wav(tmp_dir: str) -> Path:
    path = Path(tmp_dir) / "audio.wav"
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x00\x00" * 16000)
    return path


def _build_transcriber(main_model) -> WhisperTranscriber:
    # Bypass __init__ (ffmpeg probing, engine selection) like the other
    # transcriber tests, and without the _language_models attribute so the
    # lazy-initialisation path is covered too.
    transcriber = WhisperTranscriber.__new__(WhisperTranscriber)
    transcriber.model = main_model
    transcriber.model_size = "large-v3-turbo"
    transcriber.backend = "whisper.cpp"
    return transcriber


class RegistryTests(unittest.TestCase):
    def setUp(self):
        # The download path checks the CA override first; a stale
        # SSL_CERT_FILE in the environment must not decide these tests.
        for target, kwargs in (
            ("src.tls_bootstrap.configure", {}),
            ("src.tls_bootstrap.missing_ca_variables", {"return_value": ()}),
        ):
            patcher = patch(target, **kwargs)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_language_models_are_not_selectable_as_the_main_model(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            config = Config(config_path=Path(tmp_dir) / "config.json")
            self.assertNotIn(HEBREW_MODEL, config.SUPPORTED_WHISPER_MODELS)
            self.assertFalse(config.set_whisper_model(HEBREW_MODEL))

    def test_hebrew_model_url_is_pinned_to_a_commit(self):
        url = whisper_models._download_url(HEBREW_MODEL)
        self.assertTrue(url.startswith("https://huggingface.co/ivrit-ai/"))
        self.assertNotIn("/resolve/main/", url)

    def test_language_model_for_requires_install(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)):
                self.assertIsNone(whisper_models.language_model_for("he"))
                (Path(tmp_dir) / f"ggml-{HEBREW_MODEL}.bin").write_bytes(b"x")
                self.assertEqual(whisper_models.language_model_for("he"), HEBREW_MODEL)
                self.assertIsNone(whisper_models.language_model_for("en"))
                self.assertIsNone(whisper_models.language_model_for(None))

    def test_download_uses_registry_url(self):
        fake_response = MagicMock()
        fake_response.__enter__ = MagicMock(return_value=fake_response)
        fake_response.__exit__ = MagicMock(return_value=False)
        fake_response.headers = {"content-length": "3"}
        fake_response.iter_content = MagicMock(return_value=iter([b"abc"]))
        entry = {**whisper_models.LANGUAGE_WHISPER_MODELS[HEBREW_MODEL], "sha256": ABC_SHA256}
        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch.dict(whisper_models.LANGUAGE_WHISPER_MODELS, {HEBREW_MODEL: entry}), \
                 patch("requests.get", return_value=fake_response) as mock_get:
                ok = whisper_models.download_with_progress(HEBREW_MODEL, lambda *a: None)
            self.assertTrue(ok)
            self.assertEqual(
                mock_get.call_args.args[0],
                whisper_models.LANGUAGE_WHISPER_MODELS[HEBREW_MODEL]["url"],
            )
            self.assertTrue((Path(tmp_dir) / f"ggml-{HEBREW_MODEL}.bin").exists())


    def test_download_rejects_checksum_mismatch(self):
        fake_response = MagicMock()
        fake_response.__enter__ = MagicMock(return_value=fake_response)
        fake_response.__exit__ = MagicMock(return_value=False)
        fake_response.headers = {"content-length": "8"}
        fake_response.iter_content = MagicMock(return_value=iter([b"tampered"]))
        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch("requests.get", return_value=fake_response):
                ok = whisper_models.download_with_progress(HEBREW_MODEL, lambda *a: None)
            self.assertFalse(ok)
            # Neither the final file nor a .part file is left behind.
            self.assertEqual(list(Path(tmp_dir).iterdir()), [])


    def test_download_fails_closed_without_a_registered_hash(self):
        entry = {**whisper_models.LANGUAGE_WHISPER_MODELS[HEBREW_MODEL]}
        entry.pop("sha256")
        with tempfile.TemporaryDirectory() as tmp_dir:
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch.dict(whisper_models.LANGUAGE_WHISPER_MODELS, {HEBREW_MODEL: entry}), \
                 patch("requests.get") as mock_get:
                ok = whisper_models.download_with_progress(HEBREW_MODEL, lambda *a: None)
            self.assertFalse(ok)
            mock_get.assert_not_called()

    def test_download_replaces_a_destination_another_process_installed(self):
        # Two concurrent pulls: the other process finished first. The commit
        # must overwrite rather than raise (Path.rename does on Windows).
        fake_response = MagicMock()
        fake_response.__enter__ = MagicMock(return_value=fake_response)
        fake_response.__exit__ = MagicMock(return_value=False)
        fake_response.headers = {"content-length": "3"}
        with tempfile.TemporaryDirectory() as tmp_dir:
            dest = Path(tmp_dir) / "ggml-large-v3-turbo.bin"

            def chunks():
                yield b"abc"
                dest.write_bytes(b"abc")  # the other process lands mid-download

            fake_response.iter_content = MagicMock(return_value=chunks())
            main = {**whisper_models.SUPPORTED_WHISPER_MODELS["large-v3-turbo"], "sha256": ABC_SHA256}
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch.dict(whisper_models.SUPPORTED_WHISPER_MODELS, {"large-v3-turbo": main}), \
                 patch("requests.get", return_value=fake_response), \
                 patch.object(whisper_models.os, "replace", wraps=whisper_models.os.replace) as replace:
                ok = whisper_models.download_with_progress("large-v3-turbo", lambda *a: None)
            self.assertTrue(ok)
            replace.assert_called_once()
            self.assertEqual(dest.read_bytes(), b"abc")

    def test_verify_keeps_a_good_file_and_removes_a_damaged_one(self):
        entry = {**whisper_models.LANGUAGE_WHISPER_MODELS[HEBREW_MODEL], "sha256": ABC_SHA256}
        with tempfile.TemporaryDirectory() as tmp_dir:
            dest = Path(tmp_dir) / f"ggml-{HEBREW_MODEL}.bin"
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch.dict(whisper_models.LANGUAGE_WHISPER_MODELS, {HEBREW_MODEL: entry}):
                dest.write_bytes(b"abc")
                self.assertTrue(whisper_models.verify_language_model(HEBREW_MODEL))
                self.assertTrue(dest.exists())
                dest.write_bytes(b"ab")  # truncated
                self.assertFalse(whisper_models.verify_language_model(HEBREW_MODEL))
                self.assertFalse(dest.exists())
                self.assertIsNone(whisper_models.language_model_for("he"))

    def test_pull_repairs_a_damaged_language_model(self):
        fake_response = MagicMock()
        fake_response.__enter__ = MagicMock(return_value=fake_response)
        fake_response.__exit__ = MagicMock(return_value=False)
        fake_response.headers = {"content-length": "3"}
        fake_response.iter_content = MagicMock(return_value=iter([b"abc"]))
        entry = {**whisper_models.LANGUAGE_WHISPER_MODELS[HEBREW_MODEL], "sha256": ABC_SHA256}
        with tempfile.TemporaryDirectory() as tmp_dir:
            dest = Path(tmp_dir) / f"ggml-{HEBREW_MODEL}.bin"
            dest.write_bytes(b"damaged")
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch.dict(whisper_models.LANGUAGE_WHISPER_MODELS, {HEBREW_MODEL: entry}), \
                 patch("requests.get", return_value=fake_response) as mock_get:
                ok = whisper_models.download_with_progress(HEBREW_MODEL, lambda *a: None)
            self.assertTrue(ok)
            mock_get.assert_called_once()
            self.assertEqual(dest.read_bytes(), b"abc")


class ConfigTests(unittest.TestCase):
    def test_enabled_by_default_and_round_trips(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            config = Config(config_path=path)
            self.assertTrue(config.get_language_models_enabled())
            self.assertTrue(config.set_language_models_enabled(False))
            self.assertFalse(Config(config_path=path).get_language_models_enabled())

    def test_hebrew_is_a_supported_language(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            config = Config(config_path=Path(tmp_dir) / "config.json")
            self.assertTrue(config.set_language("he"))
            self.assertEqual(config.get_language(), "he")


class RoutingTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.config = Config(config_path=Path(self._tmp.name) / "config.json")
        self.hebrew = FakeWhisperModel("hebrew")
        self.loaded_paths = []

        def fake_model_ctor(path, n_threads=None):
            self.loaded_paths.append(path)
            return self.hebrew

        for p in (
            patch("src.config.get_config", return_value=self.config),
            patch.object(whisper_models, "language_model_for",
                         side_effect=lambda lang: HEBREW_MODEL if lang == "he" else None),
            patch("src.transcriber.WhisperCppModel", side_effect=fake_model_ctor),
            patch.object(whisper_models, "verify_language_model", return_value=True),
        ):
            p.start()
            self.addCleanup(p.stop)

    def _transcribe(self, transcriber, language):
        with tempfile.TemporaryDirectory() as tmp_dir:
            return transcriber._run_whisper_cpp(_make_wav(tmp_dir), language=language)

    def test_detected_hebrew_uses_language_model(self):
        main = FakeWhisperModel("main", detected=("he", 0.97))
        transcriber = _build_transcriber(main)
        result = self._transcribe(transcriber, "auto")
        self.assertEqual(result["text"], "from hebrew")
        self.assertEqual(result["detected_language"], "he")
        self.assertEqual(self.hebrew.transcribe_calls, [{"language": "he"}])
        self.assertEqual(main.transcribe_calls, [])
        self.assertTrue(self.loaded_paths[0].endswith(f"ggml-{HEBREW_MODEL}.bin"))

    def test_low_confidence_hebrew_detection_stays_on_main_model(self):
        transcriber = _build_transcriber(FakeWhisperModel("main", detected=("he", 0.3)))
        result = self._transcribe(transcriber, "auto")
        self.assertEqual(result["text"], "from main")
        self.assertEqual(result["detected_language"], "he")
        self.assertEqual(self.loaded_paths, [])

    def test_pinned_hebrew_uses_language_model(self):
        transcriber = _build_transcriber(FakeWhisperModel("main"))
        self.assertEqual(self._transcribe(transcriber, "he")["text"], "from hebrew")

    def test_english_stays_on_main_model(self):
        main = FakeWhisperModel("main", detected=("en", 0.99))
        transcriber = _build_transcriber(main)
        self.assertEqual(self._transcribe(transcriber, "auto")["text"], "from main")
        self.assertEqual(self.loaded_paths, [])

    def test_disabled_setting_keeps_main_model(self):
        self.config.set_language_models_enabled(False)
        transcriber = _build_transcriber(FakeWhisperModel("main", detected=("he", 0.97)))
        self.assertEqual(self._transcribe(transcriber, "auto")["text"], "from main")
        self.assertEqual(self.loaded_paths, [])

    def test_language_model_loaded_once_across_channels(self):
        transcriber = _build_transcriber(FakeWhisperModel("main", detected=("he", 0.97)))
        self._transcribe(transcriber, "auto")
        self._transcribe(transcriber, "auto")
        self.assertEqual(len(self.loaded_paths), 1)
        self.assertEqual(len(self.hebrew.transcribe_calls), 2)

    def test_load_failure_falls_back_to_main_model(self):
        with patch("src.transcriber.WhisperCppModel", side_effect=RuntimeError("bad ggml")):
            transcriber = _build_transcriber(FakeWhisperModel("main", detected=("he", 0.97)))
            result = self._transcribe(transcriber, "auto")
        self.assertEqual(result["text"], "from main")

    def test_damaged_file_is_never_loaded(self):
        with patch.object(whisper_models, "verify_language_model", return_value=False):
            transcriber = _build_transcriber(FakeWhisperModel("main", detected=("he", 0.97)))
            result = self._transcribe(transcriber, "auto")
        self.assertEqual(result["text"], "from main")
        self.assertEqual(self.loaded_paths, [])


class PinnedLanguageMainModelTests(unittest.TestCase):
    """#660: a pinned language with its own fine-tune never loads the main model."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.config = Config(config_path=Path(self._tmp.name) / "config.json")
        self.hebrew = FakeWhisperModel("hebrew")
        self.main = FakeWhisperModel("main", detected=("en", 0.99))
        self.fine_tune_loads = []
        self.main_loads = 0

        def fake_model_ctor(path, n_threads=None):
            self.fine_tune_loads.append(path)
            return self.hebrew

        for p in (
            patch("src.config.get_config", return_value=self.config),
            patch.object(whisper_models, "language_model_for",
                         side_effect=lambda lang: HEBREW_MODEL if lang == "he" else None),
            patch("src.transcriber.WhisperCppModel", side_effect=fake_model_ctor),
            patch.object(whisper_models, "verify_language_model", return_value=True),
        ):
            p.start()
            self.addCleanup(p.stop)

    def _lazy_transcriber(self, main_load_error=None) -> WhisperTranscriber:
        """A whisper.cpp transcriber whose main model is not loaded yet."""
        transcriber = _build_transcriber(None)

        def fake_load(already_verified=False):
            self.main_loads += 1
            if main_load_error is not None:
                raise main_load_error
            transcriber.model = self.main

        transcriber._load_whisper_cpp = fake_load
        return transcriber

    def _transcribe(self, transcriber, language):
        with tempfile.TemporaryDirectory() as tmp_dir:
            return transcriber._run_whisper_cpp(_make_wav(tmp_dir), language=language)

    # -- the decision at start-up --------------------------------------

    def test_pinned_language_with_fine_tune_skips_the_main_model_at_start(self):
        self.config.set_language("he")
        transcriber = self._lazy_transcriber()
        transcriber._load_main_whisper_unless_pinned(self.config)
        self.assertEqual(self.main_loads, 0)
        self.assertIsNone(transcriber.model)

    def test_auto_detect_loads_the_main_model_at_start(self):
        self.config.set_language("auto")
        transcriber = self._lazy_transcriber()
        transcriber._load_main_whisper_unless_pinned(self.config)
        self.assertEqual(self.main_loads, 1)

    def test_pinned_language_without_fine_tune_loads_the_main_model_at_start(self):
        self.config.set_language("en")
        transcriber = self._lazy_transcriber()
        transcriber._load_main_whisper_unless_pinned(self.config)
        self.assertEqual(self.main_loads, 1)

    def test_language_models_off_loads_the_main_model_at_start(self):
        self.config.set_language("he")
        self.config.set_language_models_enabled(False)
        transcriber = self._lazy_transcriber()
        transcriber._load_main_whisper_unless_pinned(self.config)
        self.assertEqual(self.main_loads, 1)

    def test_no_config_loads_the_main_model_at_start(self):
        transcriber = self._lazy_transcriber()
        transcriber._load_main_whisper_unless_pinned(None)
        self.assertEqual(self.main_loads, 1)

    # -- transcription with the main model not loaded -------------------

    def test_pinned_hebrew_transcribes_without_loading_the_main_model(self):
        transcriber = self._lazy_transcriber()
        self.assertEqual(self._transcribe(transcriber, "he")["text"], "from hebrew")
        self.assertEqual(self._transcribe(transcriber, "he")["text"], "from hebrew")
        self.assertEqual(self.main_loads, 0)
        self.assertEqual(len(self.fine_tune_loads), 1)
        self.assertIsNone(transcriber.model)

    def test_auto_detect_loads_the_main_model_on_first_use(self):
        transcriber = self._lazy_transcriber()
        result = self._transcribe(transcriber, "auto")
        self.assertEqual(result["text"], "from main")
        self.assertEqual(result["detected_language"], "en")
        self._transcribe(transcriber, "auto")
        self.assertEqual(self.main_loads, 1)

    def test_language_without_fine_tune_loads_the_main_model(self):
        transcriber = self._lazy_transcriber()
        self.assertEqual(self._transcribe(transcriber, "en")["text"], "from main")
        self.assertEqual(self.main_loads, 1)
        self.assertEqual(self.fine_tune_loads, [])

    def test_fine_tune_load_failure_falls_back_to_a_lazily_loaded_main_model(self):
        transcriber = self._lazy_transcriber()
        with patch("src.transcriber.WhisperCppModel", side_effect=RuntimeError("bad ggml")):
            result = self._transcribe(transcriber, "he")
        self.assertEqual(result["text"], "from main")
        self.assertEqual(self.main_loads, 1)
        # The decoder was asked for Hebrew; only the model changed.
        self.assertEqual(self.main.transcribe_calls, [{"language": "he"}])

    def test_damaged_fine_tune_falls_back_to_a_lazily_loaded_main_model(self):
        transcriber = self._lazy_transcriber()
        with patch.object(whisper_models, "verify_language_model", return_value=False):
            result = self._transcribe(transcriber, "he")
        self.assertEqual(result["text"], "from main")
        self.assertEqual(self.main_loads, 1)
        self.assertEqual(self.fine_tune_loads, [])

    def test_switching_from_pinned_to_auto_loads_each_model_once(self):
        transcriber = self._lazy_transcriber()
        self.assertEqual(self._transcribe(transcriber, "he")["text"], "from hebrew")
        self.assertEqual(self.main_loads, 0)
        self.assertEqual(self._transcribe(transcriber, "auto")["text"], "from main")
        self.assertEqual(self._transcribe(transcriber, "he")["text"], "from hebrew")
        self.assertEqual(self.main_loads, 1)
        self.assertEqual(len(self.fine_tune_loads), 1)

    def _transcribe_public(self, transcriber, language):
        with tempfile.TemporaryDirectory() as tmp_dir:
            return transcriber.transcribe_audio(_make_wav(tmp_dir), language=language)

    def test_main_model_load_failure_is_a_failed_transcription_not_silence(self):
        # Before #660 this failure stopped the job at start; a lazy load must
        # not turn it into "No speech detected" (which can delete the audio).
        for language in ("auto", "en"):
            with self.subTest(language=language):
                self.main_loads = 0
                transcriber = self._lazy_transcriber(main_load_error=RuntimeError("download failed"))
                result = self._transcribe_public(transcriber, language)
                self.assertTrue(result.get("transcription_failed"))
                self.assertIsNone(result["text"])
                self.assertNotIn("transcription_empty", result)
                self.assertIn("download failed", result.get("error", ""))

    def test_damaged_fine_tune_and_unloadable_main_model_fail_honestly(self):
        transcriber = self._lazy_transcriber(main_load_error=RuntimeError("download failed"))
        with patch.object(whisper_models, "verify_language_model", return_value=False):
            result = self._transcribe_public(transcriber, "he")
        self.assertTrue(result.get("transcription_failed"))
        self.assertNotIn("transcription_empty", result)

    def test_failed_main_model_load_is_not_retried_for_the_second_channel(self):
        # A diarised meeting transcribes both channels on one transcriber; a
        # failed download leaves no file and must not start a second one.
        transcriber = self._lazy_transcriber(main_load_error=RuntimeError("download failed"))
        with patch.object(whisper_models, "is_installed", return_value=False):
            first = self._transcribe_public(transcriber, "auto")
            second = self._transcribe_public(transcriber, "auto")
        self.assertTrue(first.get("transcription_failed"))
        self.assertTrue(second.get("transcription_failed"))
        self.assertEqual(self.main_loads, 1)

    def test_main_model_installed_after_a_failure_loads_on_the_next_call(self):
        transcriber = self._lazy_transcriber(main_load_error=RuntimeError("download failed"))
        with patch.object(whisper_models, "is_installed", return_value=False):
            self.assertTrue(self._transcribe_public(transcriber, "auto").get("transcription_failed"))

        def working_load(already_verified=False):
            self.main_loads += 1
            transcriber.model = self.main

        transcriber._load_whisper_cpp = working_load
        with patch.object(whisper_models, "is_installed", return_value=True):
            self.assertEqual(self._transcribe(transcriber, "auto")["text"], "from main")
        self.assertEqual(self.main_loads, 2)

    def test_parakeet_backend_never_loads_the_main_model_lazily(self):
        # On Parakeet the whisper.cpp model is only the crash-recovery
        # fallback, which _build_whisper_fallback loads without a download.
        transcriber = self._lazy_transcriber()
        transcriber.backend = "parakeet-tdt-v3"
        self.assertIsNone(transcriber._ensure_main_whisper_model())
        self.assertEqual(self.main_loads, 0)


class CliTests(unittest.TestCase):
    def _invoke(self, command, args, config):
        with patch("src.config.get_config", return_value=config):
            result = CliRunner().invoke(command, args)
        self.assertEqual(result.exit_code, 0, result.output)
        return json.loads(result.output.strip().splitlines()[-1])

    def test_list_reports_language_models_separately(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            config = Config(config_path=Path(tmp_dir) / "config.json")
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)):
                out = self._invoke(simple_recorder.list_whisper_models_cmd, [], config)
        self.assertNotIn(HEBREW_MODEL, out["supported_models"])
        entry = out["language_models"][HEBREW_MODEL]
        self.assertEqual(entry["language"], "he")
        self.assertFalse(entry["installed"])
        # The pinned URL is backend-only; the renderer has no use for it.
        self.assertNotIn("url", entry)
        self.assertTrue(out["language_models_enabled"])
        main = out["supported_models"]["large-v3-turbo"]
        self.assertNotIn("url", main)
        self.assertNotIn("sha256", main)
        self.assertFalse(main["installed"])

    def test_set_language_models_enabled_persists(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            config = Config(config_path=path)
            out = self._invoke(simple_recorder.set_language_models_enabled_cmd, ["false"], config)
            self.assertEqual(out, {"success": True, "language_models_enabled": False})
            self.assertFalse(Config(config_path=path).get_language_models_enabled())

    def _pull_with_installed_file(self, content):
        entry = {**whisper_models.LANGUAGE_WHISPER_MODELS[HEBREW_MODEL], "sha256": ABC_SHA256}
        with tempfile.TemporaryDirectory() as tmp_dir:
            (Path(tmp_dir) / f"ggml-{HEBREW_MODEL}.bin").write_bytes(content)
            config = Config(config_path=Path(tmp_dir) / "config.json")
            with patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch.dict(whisper_models.LANGUAGE_WHISPER_MODELS, {HEBREW_MODEL: entry}), \
                 patch.object(whisper_models, "download_with_progress", return_value=True) as download:
                out = self._invoke(simple_recorder.pull_whisper_model_cmd, [HEBREW_MODEL], config)
        return out, download

    def test_pull_accepts_language_model(self):
        out, download = self._pull_with_installed_file(b"abc")
        self.assertEqual(out["success"], True)
        self.assertTrue(out["already_installed"])
        download.assert_not_called()

    def test_pull_redownloads_a_damaged_language_model(self):
        out, download = self._pull_with_installed_file(b"damaged")
        self.assertEqual(out, {"success": True, "model": HEBREW_MODEL})
        download.assert_called_once()



class MainModelLoadTests(unittest.TestCase):
    """The main model is only ever loaded by path after verification."""

    def _load(self, ensure_result):
        transcriber = _build_transcriber(None)
        with tempfile.TemporaryDirectory() as tmp_dir, \
             patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
             patch.object(whisper_models, "ensure_model", return_value=ensure_result) as ensure, \
             patch("src.transcriber.WhisperCppModel") as model_cls:
            try:
                transcriber._load_whisper_cpp()
                error = None
            except RuntimeError as e:
                error = e
            expected_path = str(Path(tmp_dir) / "ggml-large-v3-turbo.bin")
        return ensure, model_cls, error, expected_path

    def test_loads_the_verified_file_by_path(self):
        ensure, model_cls, error, expected_path = self._load((True, True))
        self.assertIsNone(error)
        ensure.assert_called_once()
        self.assertEqual(model_cls.call_args.args[0], expected_path)

    def test_unverified_model_is_never_handed_to_pywhispercpp(self):
        _ensure, model_cls, error, _path = self._load((False, False))
        self.assertIsNotNone(error)
        model_cls.assert_not_called()

    def _fallback(self, verified):
        import src.transcriber as transcriber_mod
        transcriber = _build_transcriber(None)
        transcriber.backend = "parakeet-tdt-v3"
        with patch.object(transcriber_mod, "WHISPER_CPP_AVAILABLE", True), \
             patch.object(whisper_models, "verify_model", return_value=verified) as verify, \
             patch.object(whisper_models, "ensure_model") as ensure, \
             patch("src.transcriber.WhisperCppModel") as model_cls:
            ok = transcriber._build_whisper_fallback()
        return ok, verify, ensure, model_cls

    def test_fallback_never_downloads_or_loads_a_missing_or_damaged_model(self):
        ok, verify, ensure, model_cls = self._fallback(False)
        self.assertFalse(ok)
        verify.assert_called_once_with("large-v3-turbo")
        ensure.assert_not_called()
        model_cls.assert_not_called()

    def test_fallback_loads_a_verified_model_without_hashing_it_again(self):
        ok, verify, ensure, model_cls = self._fallback(True)
        self.assertTrue(ok)
        verify.assert_called_once()
        ensure.assert_not_called()
        model_cls.assert_called_once()

    def test_download_command_uses_the_pinned_download(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            config = Config(config_path=Path(tmp_dir) / "config.json")
            with patch("src.config.get_config", return_value=config), \
                 patch.object(whisper_models, "get_models_dir", return_value=Path(tmp_dir)), \
                 patch.object(whisper_models, "ensure_model", return_value=(True, False)) as ensure, \
                 patch.dict(sys.modules, {
                     "pywhispercpp": types.ModuleType("pywhispercpp"),
                     "pywhispercpp.model": types.SimpleNamespace(Model=MagicMock()),
                 }):
                model_cls = sys.modules["pywhispercpp.model"].Model
                result = CliRunner().invoke(simple_recorder.download_whisper_model, [])
            self.assertEqual(result.exit_code, 0, result.output)
            ensure.assert_called_once()
            self.assertEqual(
                model_cls.call_args.args[0], str(Path(tmp_dir) / "ggml-large-v3-turbo.bin"),
            )


if __name__ == "__main__":
    unittest.main()
