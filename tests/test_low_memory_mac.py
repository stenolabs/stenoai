"""A Mac with too little memory for the NVFP4 builds, and "Set up notes later".

On such a Mac (under LOW_MEMORY_GIB) a summary model runs from its GGUF build;
first-run setup can leave notes to be set up later, which must download
nothing. Macs with more memory, other platforms and other providers are
unchanged.
"""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from click.testing import CliRunner


def _low(total=8.0, apple=True):
    return (
        mock.patch("src.config.is_apple_silicon", return_value=apple),
        mock.patch("src.config.total_memory_gib", return_value=total),
    )


class IsLowMemoryMacTests(unittest.TestCase):
    def test_a_mac_under_twelve_gib(self):
        from src.config import is_low_memory_mac
        for total, low in ((8.0, True), (11.9, True), (12.0, False), (16.0, False), (None, False)):
            a, b = _low(total)
            with a, b:
                self.assertEqual(is_low_memory_mac(), low, total)

    def test_never_off_apple_silicon(self):
        from src.config import is_low_memory_mac
        a, b = _low(8.0, apple=False)
        with a, b:
            self.assertFalse(is_low_memory_mac())

    def test_the_e2e_override_applies_only_under_e2e(self):
        from src.config import total_memory_gib
        with mock.patch.dict(os.environ, {"STENOAI_E2E": "1", "STENOAI_E2E_TOTAL_MEMORY_GB": "8"}):
            self.assertEqual(total_memory_gib(), 8.0)
        with mock.patch.dict(os.environ, {"STENOAI_E2E": "", "STENOAI_E2E_TOTAL_MEMORY_GB": "8"}):
            real = total_memory_gib()
            self.assertTrue(real is None or real > 0)

    def test_a_figure_that_is_not_a_size_reads_as_unknown(self):
        from src.config import is_low_memory_mac, total_memory_gib
        for value in ("0", "-1", "-inf", "nan", "inf"):
            with mock.patch.dict(os.environ, {"STENOAI_E2E": "1", "STENOAI_E2E_TOTAL_MEMORY_GB": value}):
                self.assertIsNone(total_memory_gib(), value)
        with mock.patch.dict(os.environ, {"STENOAI_E2E": ""}), \
                mock.patch("src.config.os.sysconf", return_value=-1), \
                mock.patch("src.config.is_apple_silicon", return_value=True):
            self.assertIsNone(total_memory_gib())
            self.assertFalse(is_low_memory_mac())


class LowMemoryRuntimeTagTests(unittest.TestCase):
    def _tag(self, installed, total=8.0, name="gemma4:e2b-nvfp4"):
        from src.summarizer import _low_memory_runtime_tag
        a, b = _low(total)
        with a, b:
            return _low_memory_runtime_tag(name, installed)

    def test_nothing_installed_gets_the_gguf_build(self):
        self.assertEqual(self._tag([]), "gemma4:e2b-it-qat")

    def test_gguf_installed_is_used(self):
        self.assertEqual(self._tag(["gemma4:e2b-it-qat", "gemma4:e2b-nvfp4"]), "gemma4:e2b-it-qat")

    def test_only_nvfp4_installed_is_kept_so_nothing_is_downloaded(self):
        self.assertEqual(self._tag(["gemma4:e2b-nvfp4"]), "gemma4:e2b-nvfp4")

    def test_tags_match_exactly_as_the_summarizer_does(self):
        # A look-alike tag is not the build: counting it would pull NVFP4 again.
        self.assertEqual(self._tag(["gemma4:e2b-nvfp4-extra"]), "gemma4:e2b-it-qat")

    def test_the_summarizer_downloads_nothing_when_only_nvfp4_is_installed(self):
        from src.summarizer import OllamaSummarizer
        summarizer = OllamaSummarizer.__new__(OllamaSummarizer)
        summarizer.model_name = "gemma4:e2b-nvfp4"
        listed = mock.Mock(models=[mock.Mock(model="gemma4:e2b-nvfp4")])
        a, b = _low(8.0)
        with a, b, mock.patch("src.summarizer.ollama.list", return_value=listed), \
                mock.patch("src.summarizer.ollama.pull") as pull:
            self.assertTrue(summarizer._ensure_model_available())
        pull.assert_not_called()
        self.assertEqual(summarizer.model_name, "gemma4:e2b-nvfp4")

    def test_enough_memory_is_unchanged(self):
        self.assertEqual(self._tag([], total=16.0), "gemma4:e2b-nvfp4")

    def test_a_model_without_nvfp4_build_is_unchanged(self):
        self.assertEqual(self._tag([], name="qwen3.5:9b"), "qwen3.5:9b")


class LowMemoryCliTests(unittest.TestCase):
    def test_resolve_setup_model_pulls_the_gguf_build(self):
        from simple_recorder import cli
        a, b = _low(8.0)
        with a, b, mock.patch("src.ollama_manager.start_ollama_server", return_value=True), \
                mock.patch("ollama.list", return_value=mock.Mock(models=[])):
            result = CliRunner().invoke(cli, ["resolve-setup-model"])
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertEqual(json.loads(result.output)["pull_target"], "gemma4:e2b-it-qat")

    def test_resolve_setup_model_does_not_count_an_nvfp4_build_as_installed(self):
        from simple_recorder import cli
        a, b = _low(8.0)
        installed = mock.Mock(models=[mock.Mock(model="gemma4:e2b-nvfp4")])
        with a, b, mock.patch("src.ollama_manager.start_ollama_server", return_value=True), \
                mock.patch("ollama.list", return_value=installed):
            result = CliRunner().invoke(cli, ["resolve-setup-model"])
        self.assertEqual(result.exit_code, 0, result.output)
        data = json.loads(result.output)
        self.assertIsNone(data["installed"])
        self.assertEqual(data["pull_target"], "gemma4:e2b-it-qat")

    def test_list_models_offers_no_nvfp4_build(self):
        from simple_recorder import cli
        a, b = _low(8.0)
        with a, b, mock.patch("ollama.list", return_value=mock.Mock(models=[])):
            result = CliRunner().invoke(cli, ["list-models"])
        self.assertEqual(result.exit_code, 0, result.output)
        for entry in json.loads(result.output)["supported_models"].values():
            self.assertNotIn("mlx_tag", entry)


    def _listed(self, gb, installed):
        from simple_recorder import cli
        a, b = _low(gb)
        models = mock.Mock(models=[mock.Mock(model=name) for name in installed])
        with a, b, mock.patch("ollama.list", return_value=models):
            result = CliRunner().invoke(cli, ["list-models"])
        self.assertEqual(result.exit_code, 0, result.output)
        return json.loads(result.output)["supported_models"]

    def test_list_models_reports_an_unused_nvfp4_build_for_deleting(self):
        entry = self._listed(8.0, ["gemma4:e4b-nvfp4"])["gemma4:e4b-it-qat"]
        self.assertEqual(entry["unused_mlx_tag"], "gemma4:e4b-nvfp4")
        self.assertEqual(entry["unused_mlx_size"], "9.5GB")
        # Not installed, not offered to run: Select pulls the GGUF build.
        self.assertFalse(entry["installed"])
        self.assertNotIn("mlx_tag", entry)
        self.assertNotIn("mlx_installed", entry)

    def test_the_only_build_of_the_configured_model_is_not_unused(self):
        # It is what runs (_low_memory_runtime_tag), so it is not offered for deleting.
        with mock.patch("src.config.Config.get_model", return_value="gemma4:e4b-it-qat"):
            entry = self._listed(8.0, ["gemma4:e4b-nvfp4"])["gemma4:e4b-it-qat"]
        self.assertNotIn("unused_mlx_tag", entry)

    def _listed_with(self, configured, installed):
        with mock.patch("src.config.Config.get_model", return_value=configured):
            return self._listed(8.0, installed)["gemma4:e4b-it-qat"]

    def test_the_nvfp4_build_next_to_the_gguf_one_of_the_configured_model_is_unused(self):
        # Select pulled the GGUF build, which now runs: the NVFP4 one can go.
        entry = self._listed_with("gemma4:e4b-it-qat", ["gemma4:e4b-it-qat", "gemma4:e4b-nvfp4"])
        self.assertEqual(entry["unused_mlx_tag"], "gemma4:e4b-nvfp4")

    def test_the_build_that_runs_is_never_offered_for_deleting(self):
        # Each case as the summarizer resolves it (_low_memory_runtime_tag):
        # the NVFP4 build runs, so it is not unused.
        for configured, installed in (
            # The NVFP4 tag itself in config.json.
            ("gemma4:e4b-nvfp4", ["gemma4:e4b-nvfp4"]),
            # A GGUF build only under a longer name: the summarizer matches
            # exactly, so it runs the NVFP4 one.
            ("gemma4:e4b-it-qat", ["gemma4:e4b-it-qat-custom", "gemma4:e4b-nvfp4"]),
        ):
            with self.subTest(configured=configured, installed=installed):
                self.assertNotIn("unused_mlx_tag", self._listed_with(configured, installed))

    def test_no_combination_offers_the_tag_the_summarizer_runs(self):
        import itertools
        from src.config import resolve_runtime_tag
        from src.summarizer import OllamaSummarizer
        tags = ["gemma4:e4b-it-qat", "gemma4:e4b-it-qat-custom", "gemma4:e4b-nvfp4"]
        for configured in ("gemma4:e4b-it-qat", "gemma4:e4b-nvfp4"):
            for n in range(len(tags) + 1):
                for installed in itertools.combinations(tags, n):
                    with self.subTest(configured=configured, installed=installed):
                        entry = self._listed_with(configured, list(installed))
                        a, b = _low(8.0)
                        summarizer = OllamaSummarizer.__new__(OllamaSummarizer)
                        with a, b:
                            summarizer.model_name = resolve_runtime_tag(configured)
                            models = mock.Mock(models=[mock.Mock(model=t) for t in installed])
                            with mock.patch("src.summarizer.ollama.list", return_value=models), \
                                    mock.patch("src.summarizer.ollama.pull"):
                                summarizer._ensure_model_available()
                        self.assertNotEqual(entry.get("unused_mlx_tag"), summarizer.model_name)

    def test_with_the_nvfp4_tag_configured_and_gguf_installed_the_nvfp4_build_is_unused(self):
        entry = self._listed_with("gemma4:e4b-nvfp4", ["gemma4:e4b-it-qat", "gemma4:e4b-nvfp4"])
        self.assertEqual(entry["unused_mlx_tag"], "gemma4:e4b-nvfp4")

    def _delete(self, tag, configured, installed, deferred=False, list_error=False):
        from click.testing import CliRunner
        from simple_recorder import cli
        a, b = _low(8.0)
        models = mock.Mock(models=[mock.Mock(model=t) for t in installed])
        with a, b, mock.patch("src.config.Config.get_model", return_value=configured), \
                mock.patch("src.config.Config.get_ai_provider", return_value="local"), \
                mock.patch("src.config.Config.get_summaries_deferred", return_value=deferred), \
                mock.patch("ollama.list", return_value=models,
                           side_effect=ConnectionError("connection refused") if list_error else None), \
                mock.patch("ollama.delete") as delete:
            result = CliRunner().invoke(cli, ["delete-model", tag])
        return json.loads(result.output), delete

    def test_delete_refuses_the_build_that_runs(self):
        data, delete = self._delete("gemma4:e4b-it-qat", "gemma4:e4b-nvfp4",
                                    ["gemma4:e4b-it-qat", "gemma4:e4b-nvfp4"])
        self.assertFalse(data["success"])
        delete.assert_not_called()

    def test_delete_takes_the_unused_build(self):
        data, delete = self._delete("gemma4:e4b-nvfp4", "gemma4:e4b-it-qat",
                                    ["gemma4:e4b-it-qat", "gemma4:e4b-nvfp4"])
        self.assertTrue(data["success"])
        delete.assert_called_once_with(model="gemma4:e4b-nvfp4")

    def test_delete_of_another_model_does_not_ask_ollama(self):
        data, delete = self._delete("gemma4:12b-it-qat", "gemma4:e4b-it-qat", [], list_error=True)
        self.assertTrue(data["success"])
        delete.assert_called_once_with(model="gemma4:12b-it-qat")

    def test_delete_without_ollama_reports_the_error(self):
        data, delete = self._delete("gemma4:e4b-nvfp4", "gemma4:e4b-it-qat", [], list_error=True)
        self.assertFalse(data["success"])
        self.assertIn("connection refused", data["error"])
        delete.assert_not_called()

    def test_delete_takes_the_default_after_set_up_notes_later(self):
        data, delete = self._delete("gemma4:e4b-it-qat", "gemma4:e4b-it-qat",
                                    ["gemma4:e4b-it-qat"], deferred=True)
        self.assertTrue(data["success"])
        delete.assert_called_once_with(model="gemma4:e4b-it-qat")

    def test_after_set_up_notes_later_the_default_models_only_nvfp4_build_is_unused(self):
        # Nothing runs yet, so the old NVFP4 build can go (delete-model agrees).
        with mock.patch("src.config.Config.get_summaries_deferred", return_value=True):
            entry = self._listed_with("gemma4:e4b-it-qat", ["gemma4:e4b-nvfp4"])
        self.assertEqual(entry["unused_mlx_tag"], "gemma4:e4b-nvfp4")
        data, delete = self._delete("gemma4:e4b-nvfp4", "gemma4:e4b-it-qat",
                                    ["gemma4:e4b-nvfp4"], deferred=True)
        self.assertTrue(data["success"])
        delete.assert_called_once_with(model="gemma4:e4b-nvfp4")

    def test_without_set_up_notes_later_the_only_nvfp4_build_stays_protected(self):
        with mock.patch("src.config.Config.get_summaries_deferred", return_value=False):
            entry = self._listed_with("gemma4:e4b-it-qat", ["gemma4:e4b-nvfp4"])
        self.assertNotIn("unused_mlx_tag", entry)
        data, delete = self._delete("gemma4:e4b-nvfp4", "gemma4:e4b-it-qat", ["gemma4:e4b-nvfp4"])
        self.assertFalse(data["success"])
        delete.assert_not_called()

    def test_a_longer_tag_is_not_taken_for_the_nvfp4_build(self):
        entry = self._listed(8.0, ["gemma4:e4b-nvfp4-extra"])["gemma4:e4b-it-qat"]
        self.assertNotIn("unused_mlx_tag", entry)

    def test_list_models_reports_no_unused_build_that_is_not_there(self):
        for entry in self._listed(8.0, ["gemma4:e4b-it-qat"]).values():
            self.assertNotIn("unused_mlx_tag", entry)

    def test_with_enough_memory_an_nvfp4_build_is_used_as_before(self):
        entry = self._listed(16.0, ["gemma4:e4b-nvfp4"])["gemma4:e4b-it-qat"]
        self.assertNotIn("unused_mlx_tag", entry)
        self.assertEqual(entry["mlx_tag"], "gemma4:e4b-nvfp4")
        self.assertTrue(entry["installed"])


class SummariesDeferredTests(unittest.TestCase):
    def setUp(self):
        from src.config import Config
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.config = Config(config_path=Path(tmp.name) / "config.json")
        patcher = mock.patch("src.config.get_config", return_value=self.config)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_off_by_default(self):
        self.assertFalse(self.config.get_summaries_deferred())

    def test_defer_summaries_records_it_and_set_model_clears_it(self):
        from simple_recorder import cli
        runner = CliRunner()
        self.config.set_auto_summarize_enabled(True)
        result = runner.invoke(cli, ["defer-summaries"])
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertTrue(self.config.get_summaries_deferred())
        # Auto-summarize stays as it was: a provider chosen later writes notes.
        self.assertTrue(self.config.get_auto_summarize_enabled())
        got = runner.invoke(cli, ["get-summaries-deferred"])
        self.assertEqual(json.loads(got.output), {"summaries_deferred": True})
        runner.invoke(cli, ["set-model", "gemma4:e2b-it-qat"])
        self.assertFalse(self.config.get_summaries_deferred())

    def test_a_model_on_the_users_own_server_keeps_it_deferred(self):
        from simple_recorder import cli
        self.config.set_summaries_deferred(True)
        self.config.set_ai_provider("remote")
        result = CliRunner().invoke(cli, ["set-model", "qwen3.5:9b"])
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertTrue(self.config.get_summaries_deferred())

    def test_set_model_writes_the_model_and_the_end_of_deferred_in_one_save(self):
        from simple_recorder import cli
        self.config.set_model("gemma4:e2b-it-qat")
        self.config.set_summaries_deferred(True)
        saves = []
        real_save = self.config._save

        def save():
            saves.append((self.config._config.get("model"), self.config._config.get("summaries_deferred")))
            return real_save()

        with mock.patch.object(self.config, "_save", side_effect=save):
            result = CliRunner().invoke(cli, ["set-model", "qwen3.5:9b"])
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertEqual(saves, [("qwen3.5:9b", False)])

    def test_a_failed_save_changes_neither_on_disk(self):
        from src.config import Config
        from simple_recorder import cli
        self.config.set_model("gemma4:e2b-it-qat")
        self.config.set_summaries_deferred(True)
        before = self.config.config_path.read_bytes()
        # The write itself fails, as in AtomicSaveTests, so the real save runs.
        with mock.patch("src.config.json.dump", side_effect=OSError("disk full")):
            result = CliRunner().invoke(cli, ["set-model", "qwen3.5:9b"])
        self.assertNotEqual(result.exit_code, 0, result.output)
        self.assertEqual(self.config.config_path.read_bytes(), before)
        on_disk = Config(config_path=self.config.config_path)
        self.assertEqual(on_disk.get_model(), "gemma4:e2b-it-qat")
        self.assertTrue(on_disk.get_summaries_deferred())

    def test_notes_are_written_only_when_not_deferred_on_local(self):
        from simple_recorder import _notes_generated_automatically
        self.config.set_auto_summarize_enabled(True)
        self.assertTrue(_notes_generated_automatically(self.config))
        self.config.set_summaries_deferred(True)
        self.config.set_ai_provider("local")
        self.assertFalse(_notes_generated_automatically(self.config))
        self.config.set_ai_provider("cloud")
        self.assertTrue(_notes_generated_automatically(self.config))
        self.config.set_auto_summarize_enabled(False)
        self.assertFalse(_notes_generated_automatically(self.config))

    def test_the_local_summarizer_refuses_before_starting_ollama(self):
        from src.ai_errors import ModelNotAvailableError
        from src.summarizer import OllamaSummarizer
        self.config.set_ai_provider("local")
        self.config.set_summaries_deferred(True)
        with mock.patch.object(OllamaSummarizer, "_ensure_ollama_ready") as ready, \
                self.assertRaises(ModelNotAvailableError):
            OllamaSummarizer(config=self.config)
        ready.assert_not_called()

    def test_a_remote_server_is_not_affected(self):
        from src.summarizer import OllamaSummarizer
        self.config.set_ai_provider("remote")
        self.config.set_remote_ollama_url("http://192.0.2.10:11434")
        self.config.set_summaries_deferred(True)
        with mock.patch("src.summarizer.ollama.Client"):
            OllamaSummarizer(config=self.config)


if __name__ == "__main__":
    unittest.main()
