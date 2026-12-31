"""Persistence safety for config.json.

config.json is read and written by many concurrent short-lived CLI
subprocesses. These tests pin down the two guarantees that prevent a
settings wipe (the "org user silently reset to local llama" bug):

1. _save() is atomic — a reader never sees a torn file, and a failed
   save leaves the previous file intact.
2. A corrupt (or torn) existing file is never overwritten by the
   load-time migrations persisting in-memory defaults.
"""

import json
import multiprocessing
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import filelock

from src.config import Config, TranscriptionEngineChangedError, _atomic_write_json


def _worker_set_key(path_str: str, key: str, value, barrier) -> None:
    """Top-level (picklable) worker for the multiprocess stress test: load the
    shared config, wait at the barrier so every worker has loaded the SAME
    baseline, then write one distinct key. The barrier forces the concurrent
    read-modify-write the race needs — without it the workers would serialize
    and even the old whole-file save would pass."""
    cfg = Config(config_path=Path(path_str))
    barrier.wait(timeout=30)
    cfg.set(key, value)


class AtomicSaveTests(unittest.TestCase):
    def test_save_leaves_valid_json_and_no_tmp_files(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            config = Config(config_path=path)
            self.assertTrue(config.set_ai_provider("cloud"))

            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["ai_provider"], "cloud")
            leftovers = [p for p in Path(tmp_dir).iterdir() if p.suffix == ".tmp"]
            self.assertEqual(leftovers, [])

    def test_failed_save_preserves_previous_file(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            config = Config(config_path=path)
            self.assertTrue(config.set_ai_provider("cloud"))
            before = path.read_text()

            with patch("src.config.json.dump", side_effect=OSError("disk full")):
                success = config.set_ai_provider("remote")

            self.assertFalse(success)
            # On-disk file is the previous, fully-valid version — not torn.
            self.assertEqual(path.read_text(), before)
            self.assertEqual(json.loads(before)["ai_provider"], "cloud")


class TranscriptionSelectionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "config.json"
        self.old_model = "previous-model"
        self.new_model = "large-v3-turbo"
        supported_models = patch.object(Config, "SUPPORTED_WHISPER_MODELS", [self.old_model, self.new_model])
        supported_models.start()
        self.addCleanup(supported_models.stop)
        self.config = Config(config_path=self.path)
        self.assertTrue(self.config.set_transcription_engine("parakeet"))
        self.assertTrue(self.config.set_whisper_model(self.old_model))

    def assert_selection(self, engine: str, model: str):
        self.assertEqual(self.config.get_transcription_engine(), engine)
        self.assertEqual(self.config.get_whisper_model(), model)
        on_disk = json.loads(self.path.read_text())
        self.assertEqual(on_disk["transcription_engine"], engine)
        self.assertEqual(on_disk["whisper_model"], model)

    def test_invalid_whisper_model_preserves_both_settings(self):
        self.assertFalse(self.config.set_transcription_engine("whisper", whisper_model="unknown"))
        self.assert_selection("parakeet", self.old_model)

    def test_failed_whisper_selection_preserves_both_settings(self):
        with patch("src.config.json.dump", side_effect=OSError("disk full")):
            self.assertFalse(self.config.set_transcription_engine("whisper", whisper_model=self.new_model))
        self.assert_selection("parakeet", self.old_model)
        with patch("src.config._atomic_write_json", wraps=_atomic_write_json) as write:
            self.assertTrue(self.config.set_transcription_engine("whisper", whisper_model=self.new_model))
        write.assert_called_once()
        self.assert_selection("whisper", self.new_model)

    def test_repeating_the_saved_whisper_selection_skips_the_write(self):
        self.assertTrue(self.config.set_transcription_engine("whisper", whisper_model=self.new_model))
        with patch("src.config._atomic_write_json") as write:
            self.assertTrue(self.config.set_transcription_engine("whisper", whisper_model=self.new_model))
        write.assert_not_called()
        self.assert_selection("whisper", self.new_model)

    def test_paired_selection_uses_the_locked_config_instead_of_a_stale_snapshot(self):
        self.assertTrue(self.config.set_transcription_engine("whisper", whisper_model=self.new_model))
        other = Config(config_path=self.path)
        self.assertTrue(other.set_transcription_engine("parakeet"))
        self.assertTrue(other.set_whisper_model(self.old_model))
        self.assertTrue(other.set("language", "fr"))

        self.assertTrue(self.config.set_transcription_engine("whisper", whisper_model=self.new_model))

        self.assert_selection("whisper", self.new_model)
        self.assertEqual(json.loads(self.path.read_text())["language"], "fr")

    def test_guard_rejects_an_engine_change_by_another_instance(self):
        other = Config(config_path=self.path)
        self.assertTrue(other.set_transcription_engine("whisper", whisper_model=self.new_model))
        before = self.path.read_bytes()

        with patch("src.config._atomic_write_json") as write:
            with self.assertRaises(TranscriptionEngineChangedError):
                self.config.set_transcription_engine("openai-asr", expected_engine="parakeet")
            write.assert_not_called()

        self.assertEqual(self.path.read_bytes(), before)
        self.assert_selection("whisper", self.new_model)
        self.assertTrue(self.config.set_transcription_engine("openai-asr", expected_engine="whisper"))
        self.assert_selection("openai-asr", self.new_model)

    def test_concurrent_guarded_engine_changes_have_one_winner(self):
        configs = [Config(config_path=self.path), Config(config_path=self.path)]
        barrier = threading.Barrier(2, timeout=10)

        def select(config, engine):
            barrier.wait()
            try:
                return config.set_transcription_engine(engine, expected_engine="parakeet")
            except TranscriptionEngineChangedError as error:
                return error

        engines = ("whisper", "openai-asr")
        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(select, config, engine) for config, engine in zip(configs, engines)]
            results = [future.result(timeout=20) for future in futures]

        self.assertEqual(sum(result is True for result in results), 1)
        self.assertEqual(sum(isinstance(result, TranscriptionEngineChangedError) for result in results), 1)
        winner = engines[results.index(True)]
        self.assertEqual(json.loads(self.path.read_text())["transcription_engine"], winner)

    def test_stale_guard_rejects_a_paired_model_write(self):
        with self.assertRaises(TranscriptionEngineChangedError):
            self.config.set_transcription_engine(
                "whisper", whisper_model=self.new_model, expected_engine="openai-asr"
            )
        self.assert_selection("parakeet", self.old_model)

        self.assertTrue(self.config.set_transcription_engine(
            "whisper", whisper_model=self.new_model, expected_engine="parakeet"
        ))
        self.assert_selection("whisper", self.new_model)


class CorruptConfigTests(unittest.TestCase):
    def _write_corrupt(self, tmp_dir: str) -> Path:
        path = Path(tmp_dir) / "config.json"
        path.write_text('{"ai_provider": "adapter", "model": "llam')  # torn write
        return path

    def test_corrupt_config_is_not_overwritten_by_migrations(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = self._write_corrupt(tmp_dir)
            corrupt_bytes = path.read_bytes()

            with patch("src.config.time.sleep"):
                config = Config(config_path=path)

            self.assertTrue(config._load_failed)
            # The recoverable original is untouched and backed up.
            self.assertEqual(path.read_bytes(), corrupt_bytes)
            backup = Path(tmp_dir) / "config.json.corrupt"
            self.assertTrue(backup.exists())
            self.assertEqual(backup.read_bytes(), corrupt_bytes)
            # In-memory we run on defaults.
            self.assertEqual(config.get_ai_provider(), "local")

    def test_unreadable_config_blocks_transcription_changes(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = self._write_corrupt(tmp_dir)
            corrupt_bytes = path.read_bytes()
            with patch("src.config.time.sleep"):
                config = Config(config_path=path)

            self.assertTrue(config.load_failed)
            self.assertFalse(config.set_transcription_engine("openai-asr"))
            self.assertFalse(config.set_whisper_model("large-v3-turbo"))
            self.assertEqual(path.read_bytes(), corrupt_bytes)

    def test_non_dict_json_takes_corrupt_path(self):
        # `null` and `[]` parse as valid JSON but would crash every config
        # accessor — they must route through the corrupt-file recovery too.
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            path.write_text("null")

            with patch("src.config.time.sleep"):
                config = Config(config_path=path)

            self.assertTrue(config._load_failed)
            self.assertEqual(path.read_text(), "null")
            self.assertTrue((Path(tmp_dir) / "config.json.corrupt").exists())
            self.assertEqual(config.get_ai_provider(), "local")

    def test_torn_read_retry_heals(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            path.write_text(json.dumps({"ai_provider": "adapter", "cloud_models": {}}))

            real_load = json.load
            calls = {"n": 0}

            def flaky_load(f):
                calls["n"] += 1
                if calls["n"] == 1:
                    raise json.JSONDecodeError("torn", "", 0)
                return real_load(f)

            with patch("src.config.json.load", side_effect=flaky_load), \
                    patch("src.config.time.sleep"):
                config = Config(config_path=path)

            self.assertFalse(config._load_failed)
            self.assertEqual(config.get_ai_provider(), "adapter")

    def test_set_after_corrupt_load_writes_valid_file(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = self._write_corrupt(tmp_dir)
            with patch("src.config.time.sleep"):
                config = Config(config_path=path)

            self.assertTrue(config.set_ai_provider("cloud"))
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["ai_provider"], "cloud")
            # The pre-wipe original stays available for recovery.
            self.assertTrue((Path(tmp_dir) / "config.json.corrupt").exists())


class MigrationStillRunsOnHealthyLoadTests(unittest.TestCase):
    def test_legacy_cloud_model_still_migrates(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            path.write_text(json.dumps({
                "cloud_model": "gpt-6.2-sol",
                "cloud_provider": "openai",
            }))

            config = Config(config_path=path)

            self.assertEqual(config._config["cloud_models"], {"openai": "gpt-6.2-sol"})
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_models"], {"openai": "gpt-6.2-sol"})


class RetiredAnthropicModelTests(unittest.TestCase):
    def _load(self, tmp_dir, data):
        path = Path(tmp_dir) / "config.json"
        path.write_text(json.dumps(data))
        return Config(config_path=path), path

    def test_retired_models_move_to_their_successor(self):
        for old, new in (
            ("claude-sonnet-4-5-20250929", "claude-sonnet-5-6"),
            ("claude-sonnet-4-5", "claude-sonnet-5-6"),
            ("claude-opus-4-1-20250805", "claude-opus-5-5"),
            ("claude-opus-4-1", "claude-opus-5-5"),
        ):
            with self.subTest(old=old), tempfile.TemporaryDirectory() as tmp_dir:
                config, path = self._load(tmp_dir, {
                    "cloud_provider": "anthropic",
                    "cloud_model": old,
                    "cloud_models": {"anthropic": old, "openai": "gpt-6-luna"},
                })
                self.assertEqual(config.get_cloud_model(), new)
                on_disk = json.loads(path.read_text())
                self.assertEqual(on_disk["cloud_model"], new)
                self.assertEqual(on_disk["cloud_models"], {"anthropic": new, "openai": "gpt-6-luna"})

    def test_legacy_single_model_field_is_covered(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            config, _ = self._load(tmp_dir, {
                "cloud_provider": "anthropic",
                "cloud_model": "claude-opus-4-1-20250805",
            })
            self.assertEqual(config.get_cloud_model(), "claude-opus-5-5")

    def test_inactive_provider_moves_without_touching_the_active_model(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            _, path = self._load(tmp_dir, {
                "cloud_provider": "openai",
                "cloud_model": "gpt-6-luna",
                "cloud_models": {"anthropic": "claude-sonnet-4-5-20250929", "openai": "gpt-6-luna"},
            })
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_model"], "gpt-6-luna")
            self.assertEqual(on_disk["cloud_models"],
                             {"anthropic": "claude-sonnet-5-6", "openai": "gpt-6-luna"})

    def test_other_models_and_providers_stay(self):
        models = {
            "anthropic": "claude-opus-4-8",
            "bedrock": "anthropic.claude-sonnet-4-5-20250929-v1:0",
            "openrouter": "anthropic/claude-sonnet-4.5",
            "custom": "claude-sonnet-4-5-20250929",
        }
        with tempfile.TemporaryDirectory() as tmp_dir:
            _, path = self._load(tmp_dir, {
                "cloud_provider": "custom",
                "cloud_model": "claude-sonnet-4-5-20250929",
                "cloud_models": models,
            })
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_models"], models)
            self.assertEqual(on_disk["cloud_model"], "claude-sonnet-4-5-20250929")

    def test_bedrock_sonnet_45_moves_to_the_id_bedrock_knows(self):
        # The curated list offered "-v2:0", which Bedrock has never served for
        # Sonnet 4.5 (its model card lists "-v1:0"), so every request failed.
        with tempfile.TemporaryDirectory() as tmp_dir:
            config, path = self._load(tmp_dir, {
                "cloud_provider": "bedrock",
                "cloud_model": "anthropic.claude-sonnet-4-5-20250929-v2:0",
                "cloud_models": {"bedrock": "anthropic.claude-sonnet-4-5-20250929-v2:0"},
            })
            self.assertEqual(config.get_cloud_model(), "anthropic.claude-sonnet-4-5-20250929-v1:0")
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_models"],
                             {"bedrock": "anthropic.claude-sonnet-4-5-20250929-v1:0"})
            self.assertEqual(on_disk["cloud_model"], "anthropic.claude-sonnet-4-5-20250929-v1:0")

    def test_bedrock_list_offers_sonnet_45_by_its_bedrock_id(self):
        self.assertIn("anthropic.claude-sonnet-4-5-20250929-v1:0", Config.SUPPORTED_BEDROCK_MODELS)
        self.assertNotIn("anthropic.claude-sonnet-4-5-20250929-v2:0", Config.SUPPORTED_BEDROCK_MODELS)

    def _current_config(self, tmp_dir):
        """An up-to-date config with a retired model: no other migration saves."""
        path = Path(tmp_dir) / "config.json"
        config = Config(config_path=path)
        config.set_cloud_provider("anthropic")
        config.set_cloud_model("claude-opus-4-1-20250805")
        return path

    def _load_after(self, path, change):
        """Load while `change` runs between our read and our locked write."""
        persist = Config._persist_retired_model_migration

        def racing(config):
            with patch.object(Config, "_persist_retired_model_migration", persist):
                change()
            return persist(config)

        with patch.object(Config, "_persist_retired_model_migration", racing):
            return Config(config_path=path)

    def test_migration_saves_on_its_own(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = self._current_config(tmp_dir)
            with patch.object(Config, "_save", side_effect=AssertionError("unexpected save")):
                Config(config_path=path)
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_model"], "claude-opus-5-5")
            self.assertEqual(on_disk["cloud_models"]["anthropic"], "claude-opus-5-5")

    def test_model_chosen_meanwhile_wins(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = self._current_config(tmp_dir)
            config = self._load_after(
                path, lambda: Config(config_path=path).set_cloud_model("claude-haiku-4-5-20251001"))
            self.assertEqual(config.get_cloud_model(), "claude-haiku-4-5-20251001")
            self.assertTrue(config.set_language("de"))
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_model"], "claude-haiku-4-5-20251001")
            self.assertEqual(on_disk["cloud_models"]["anthropic"], "claude-haiku-4-5-20251001")

    def test_provider_switched_meanwhile_keeps_its_model(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = self._current_config(tmp_dir)

            def switch():
                data = json.loads(path.read_text())
                data["cloud_provider"] = "openai"
                data["cloud_model"] = data["cloud_models"]["openai"] = "gpt-6-luna"
                path.write_text(json.dumps(data))

            config = self._load_after(path, switch)
            self.assertTrue(config.set_language("de"))
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_provider"], "openai")
            self.assertEqual(on_disk["cloud_model"], "gpt-6-luna")
            self.assertEqual(on_disk["cloud_models"],
                             {"anthropic": "claude-opus-5-5", "openai": "gpt-6-luna"})

    def test_file_damaged_meanwhile_is_left_alone(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = self._current_config(tmp_dir)
            config = self._load_after(path, lambda: path.write_text("{broken"))
            self.assertEqual(path.read_text(), "{broken")
            self.assertEqual(config.get_cloud_model(), "claude-opus-5-5")

    def test_busy_lock_still_uses_the_successor_and_retries(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = self._current_config(tmp_dir)
            before = path.read_text()
            with filelock.FileLock(str(path) + ".lock"), \
                    patch.object(Config, "_SAVE_LOCK_TIMEOUT", 0.05):
                config = Config(config_path=path)
            self.assertEqual(config.get_cloud_model(), "claude-opus-5-5")
            self.assertEqual(path.read_text(), before)
            Config(config_path=path)
            self.assertEqual(json.loads(path.read_text())["cloud_model"], "claude-opus-5-5")


class RetiredOpenAIModelTests(unittest.TestCase):
    def _load(self, tmp_dir, data):
        path = Path(tmp_dir) / "config.json"
        path.write_text(json.dumps(data))
        return Config(config_path=path), path

    def test_retired_models_move_to_their_successor(self):
        for old, new in (
            ("gpt-5", "gpt-6.1-terra"),
            ("gpt-5-mini", "gpt-6.1-terra"),
            ("gpt-5-nano", "gpt-6-luna"),
            ("gpt-4o", "gpt-6-luna"),
            ("gpt-4o-mini", "gpt-6-luna"),
            ("gpt-4.1", "gpt-6-luna"),
            ("gpt-4.1-mini", "gpt-6-luna"),
            ("gpt-4o-mini-2024-07-18", "gpt-6-luna"),
            ("gpt-4o-2024-08-06", "gpt-6-luna"),
            ("gpt-5-2025-08-07", "gpt-6.1-terra"),
            (" gpt-4.1-mini-2025-04-14 ", "gpt-6-luna"),
        ):
            with self.subTest(old=old), tempfile.TemporaryDirectory() as tmp_dir:
                config, path = self._load(tmp_dir, {
                    "cloud_provider": "openai",
                    "cloud_model": old,
                    "cloud_models": {"openai": old, "anthropic": "claude-opus-4-8"},
                })
                self.assertEqual(config.get_cloud_model(), new)
                on_disk = json.loads(path.read_text())
                self.assertEqual(on_disk["cloud_model"], new)
                self.assertEqual(on_disk["cloud_models"], {"openai": new, "anthropic": "claude-opus-4-8"})

    def test_legacy_single_model_field_is_covered(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            config, path = self._load(tmp_dir, {"cloud_provider": "openai", "cloud_model": "gpt-5-mini"})
            self.assertEqual(config.get_cloud_model(), "gpt-6.1-terra")
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_model"], "gpt-6.1-terra")
            self.assertEqual(on_disk["cloud_models"], {"openai": "gpt-6.1-terra"})

    def test_config_without_provider_mirrors_the_openai_successor(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            config, path = self._load(tmp_dir, {"cloud_model": "gpt-4o-mini"})
            self.assertEqual(config.get_cloud_model(), "gpt-6-luna")
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_model"], "gpt-6-luna")
            self.assertEqual(on_disk["cloud_models"], {"openai": "gpt-6-luna"})

    def test_inactive_provider_moves_without_touching_the_active_model(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            _, path = self._load(tmp_dir, {
                "cloud_provider": "anthropic",
                "cloud_model": "claude-opus-4-8",
                "cloud_models": {"anthropic": "claude-opus-4-8", "openai": "gpt-5-mini"},
            })
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_model"], "claude-opus-4-8")
            self.assertEqual(on_disk["cloud_models"],
                             {"anthropic": "claude-opus-4-8", "openai": "gpt-6.1-terra"})

    def test_both_providers_move_in_one_load(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            config, path = self._load(tmp_dir, {
                "cloud_provider": "openai",
                "cloud_model": "gpt-4.1",
                "cloud_models": {"openai": "gpt-4.1", "anthropic": "claude-sonnet-4-5"},
            })
            self.assertEqual(config.get_cloud_model(), "gpt-6-luna")
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_models"],
                             {"openai": "gpt-6-luna", "anthropic": "claude-sonnet-5-6"})

    def test_other_models_and_providers_stay(self):
        models = {
            "openai": "gpt-6.2-sol",
            "openrouter": "openai/gpt-4o-mini",
            "custom": "gpt-4o-mini",
            "bedrock": "openai.gpt-oss-120b-1:0",
        }
        with tempfile.TemporaryDirectory() as tmp_dir:
            _, path = self._load(tmp_dir, {
                "cloud_provider": "custom",
                "cloud_model": "gpt-4o-mini",
                "cloud_models": models,
            })
            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_models"], models)
            self.assertEqual(on_disk["cloud_model"], "gpt-4o-mini")

    def test_busy_lock_keeps_mirror_and_map_in_step(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            path.write_text(json.dumps({
                "cloud_provider": "anthropic",
                "cloud_model": "claude-opus-4-1",
                "cloud_models": {"anthropic": "claude-opus-4-1", "openai": "gpt-4o"},
            }))
            with filelock.FileLock(str(path) + ".lock"), \
                    patch.object(Config, "_SAVE_LOCK_TIMEOUT", 0.05):
                config = Config(config_path=path)
            self.assertEqual(config._config["cloud_models"],
                             {"anthropic": "claude-opus-5-5", "openai": "gpt-6-luna"})
            self.assertEqual(config._config["cloud_model"], "claude-opus-5-5")
            self.assertEqual(config.get_cloud_model(), "claude-opus-5-5")

    def test_busy_lock_keeps_mirror_when_active_provider_has_no_saved_model(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            path.write_text(json.dumps({
                "cloud_provider": "anthropic",
                "cloud_model": "claude-sonnet-5-6",
                "cloud_models": {"openai": "gpt-4o"},
            }))
            with filelock.FileLock(str(path) + ".lock"), \
                    patch.object(Config, "_SAVE_LOCK_TIMEOUT", 0.05):
                config = Config(config_path=path)
            self.assertEqual(config._config["cloud_models"], {"openai": "gpt-6-luna"})
            self.assertEqual(config._config["cloud_model"], "claude-sonnet-5-6")

    def test_fine_tuned_and_unknown_ids_stay(self):
        for kept in ("ft:gpt-4o-mini-2024-07-18:acme::abc123", "gpt-4o-audio-preview", "gpt-4o-2024"):
            with self.subTest(kept=kept), tempfile.TemporaryDirectory() as tmp_dir:
                config, _ = self._load(tmp_dir, {
                    "cloud_provider": "openai",
                    "cloud_model": kept,
                    "cloud_models": {"openai": kept},
                })
                self.assertEqual(config.get_cloud_model(), kept)


class LostUpdateTests(unittest.TestCase):
    """Two writers changing DIFFERENT keys must not revert each other.

    The app has no daemon — every operation is a fresh CLI subprocess doing
    load-whole-config -> mutate one key -> write-whole-file. Without the
    snapshot-diff merge under a file lock, the second writer's whole-file
    write reverts the first writer's unrelated key (classic lost update).
    """

    def test_two_writers_different_keys_both_survive(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            # Seed a baseline file both writers load from.
            Config(config_path=path)

            c1 = Config(config_path=path)
            c2 = Config(config_path=path)
            # Two live handles that both loaded the same starting config, then
            # each change a different key (the interleaving a real double-write
            # produces). Pre-fix, c2's save reverted c1's language back to "en".
            self.assertTrue(c1.set_language("de"))
            self.assertTrue(c2.set_notifications_enabled(False))

            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["language"], "de")
            self.assertIs(on_disk["notifications_enabled"], False)

    def test_second_save_in_same_process_diffs_correctly(self):
        # After a save adopts the merged result, a second save on the SAME
        # handle must still overlay only its own new change, not resurrect the
        # pre-first-save snapshot.
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            Config(config_path=path)

            c1 = Config(config_path=path)
            c2 = Config(config_path=path)

            self.assertTrue(c1.set_language("de"))
            self.assertTrue(c2.set_notifications_enabled(False))
            # c1 writes a second, unrelated key after c2 already wrote.
            self.assertTrue(c1.set_keep_recordings(True))

            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["language"], "de")
            self.assertIs(on_disk["notifications_enabled"], False)
            self.assertIs(on_disk["keep_recordings"], True)


    def test_concurrent_edits_to_same_nested_dict_both_survive(self):
        # Two processes editing DIFFERENT sub-keys of the SAME top-level dict
        # (per-provider cloud_models) must not clobber each other. A top-level-
        # only merge would overlay the whole cloud_models dict and lose the
        # other provider's entry; the recursive merge keeps both.
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            Config(config_path=path)  # baseline with cloud_models = {}

            c1 = Config(config_path=path)
            c1.set_cloud_provider("openai")
            c2 = Config(config_path=path)
            c2.set_cloud_provider("anthropic")

            # Each writes its own provider's model into the shared cloud_models.
            self.assertTrue(c1.set_cloud_model("gpt-4o"))
            self.assertTrue(c2.set_cloud_model("claude-x"))

            on_disk = json.loads(path.read_text())
            self.assertEqual(on_disk["cloud_models"]["openai"], "gpt-4o")
            self.assertEqual(on_disk["cloud_models"]["anthropic"], "claude-x")

    def test_nested_deletion_still_propagates(self):
        # The recursive merge must not resurrect a nested key this process
        # deleted (reset_template drops a template_overrides entry — config's
        # only nested-deletion path). Guards against the recursion silently
        # keeping disk's stale sub-key.
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            path.write_text(json.dumps({
                "template_overrides": {"brief": {"name": "B", "prompt": "p"}},
                "templates_seeded": True,
            }))

            config = Config(config_path=path)
            self.assertIn("brief", config._config["template_overrides"])

            self.assertTrue(config.reset_template("brief"))
            on_disk = json.loads(path.read_text())
            self.assertNotIn("brief", on_disk.get("template_overrides", {}))


class MigrationVsSetterTests(unittest.TestCase):
    def test_load_time_migration_and_concurrent_setter_both_survive(self):
        # A pre-migration config: legacy flat cloud_model triggers the
        # cloud_models migration (a load-time _save) in c1's __init__. A second
        # handle changes an unrelated key; neither write may clobber the other.
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            path.write_text(json.dumps({
                "cloud_model": "gpt-6-luna",
                "cloud_provider": "openai",
                "language": "en",
            }))

            # c2 loads the pre-migration file first (its snapshot has no
            # cloud_models), then c1's construction migrates + saves.
            c2 = Config(config_path=path)
            c1 = Config(config_path=path)  # __init__ migrates cloud_models + saves

            # c2 now writes an unrelated key on top of the migrated file.
            self.assertTrue(c2.set_language("de"))

            on_disk = json.loads(path.read_text())
            # Migration result survives c2's later write.
            self.assertEqual(on_disk["cloud_models"], {"openai": "gpt-6-luna"})
            # And c2's setter survives.
            self.assertEqual(on_disk["language"], "de")
            del c1  # keep linters quiet; construction was the point


class MultiprocessStressTests(unittest.TestCase):
    def test_concurrent_processes_each_key_survives(self):
        # Real OS processes prove the file lock serializes cross-process, not
        # just cross-handle in one interpreter. spawn matches the frozen app's
        # subprocess model and is the only portable start method on macOS/Windows.
        try:
            ctx = multiprocessing.get_context("spawn")
        except ValueError:  # pragma: no cover - spawn is available on mac/win/linux
            self.skipTest("spawn start method unavailable")

        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "config.json"
            # Seed a baseline so every worker loads the same starting file.
            Config(config_path=path)

            n = 6
            barrier = ctx.Barrier(n)
            procs = [
                ctx.Process(
                    target=_worker_set_key,
                    args=(str(path), f"stress_key_{i}", i, barrier),
                )
                for i in range(n)
            ]
            for p in procs:
                p.start()
            try:
                for p in procs:
                    p.join(timeout=60)
            finally:
                # Never leave live children behind (CI/Windows cleanup) if a
                # worker hung on the barrier or the lock.
                for p in procs:
                    if p.is_alive():
                        p.terminate()
                        p.join(timeout=10)

            for p in procs:
                self.assertEqual(p.exitcode, 0)

            on_disk = json.loads(path.read_text())
            for i in range(n):
                self.assertEqual(on_disk[f"stress_key_{i}"], i)


if __name__ == "__main__":
    unittest.main()
