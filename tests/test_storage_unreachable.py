"""A chosen storage folder that is not there is reported, never created.

A drive or share that is not connected (or the empty mount point it leaves)
used to be filled with fresh recordings/, transcripts/ and output/ folders,
so notes landed on another disk and vanished from Steno once the drive was
back. get_data_dirs() now raises StorageLocationUnavailable instead.
"""

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from src import config as config_mod


class StorageUnreachableTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        env = {k: v for k, v in os.environ.items() if k != "STENOAI_USER_DATA_DIR"}
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def dirs_for(self, storage_path):
        fake = mock.Mock()
        fake.get_storage_path.return_value = str(storage_path)
        with mock.patch.object(config_mod, "get_config", return_value=fake):
            return config_mod.get_data_dirs()

    def test_a_missing_folder_is_not_created(self):
        gone = self.root / "drive" / "Steno"
        with self.assertRaises(config_mod.StorageLocationUnavailable) as caught:
            self.dirs_for(gone)
        self.assertEqual(caught.exception.path, gone)
        self.assertIn("not reachable", str(caught.exception))
        self.assertFalse((self.root / "drive").exists())

    def test_an_empty_mount_point_is_not_filled(self):
        mount = self.root / "nas"
        mount.mkdir()
        with self.assertRaises(config_mod.StorageLocationUnavailable):
            self.dirs_for(mount)
        self.assertEqual(list(mount.iterdir()), [])

    def test_a_folder_that_is_there_gets_its_missing_subfolders(self):
        chosen = self.root / "Steno"
        (chosen / "output").mkdir(parents=True)
        dirs = self.dirs_for(chosen)
        self.assertEqual(dirs["recordings"], chosen / "recordings")
        self.assertEqual(dirs["transcripts"], chosen / "transcripts")
        self.assertEqual(dirs["output"], chosen / "output")
        for d in dirs.values():
            self.assertTrue(d.is_dir())

    def test_the_e2e_data_dir_still_wins(self):
        os.environ["STENOAI_USER_DATA_DIR"] = str(self.root / "e2e")
        dirs = self.dirs_for(self.root / "drive" / "Steno")
        self.assertEqual(dirs["output"], self.root / "e2e" / "output")

    def test_choosing_a_folder_creates_it(self):
        cfg = config_mod.Config(config_path=self.root / "config.json")
        chosen = self.root / "new" / "Steno"
        self.assertTrue(cfg.set_storage_path(str(chosen)))
        self.assertTrue(config_mod.storage_location_reachable(chosen))


if __name__ == "__main__":
    unittest.main()
