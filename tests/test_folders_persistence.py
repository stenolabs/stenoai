"""Persistence safety for folders.json.

The old _load() caught *every* exception and returned an empty folder
list; the next create_folder() then wrote that list back, so a single
transient read failure permanently destroyed the user's folders. These
tests pin the distinction the fix draws:

- provably invalid content is quarantined and recovery starts from empty;
- any other read failure propagates instead of silently emptying the list;
- a failed save leaves the previous file intact;
- two concurrent editors don't clobber each other (read under the lock).
"""

import json
import errno
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from src.config import Config, _atomic_write_text
from src.folders import FoldersManager


def _seed(tmp_dir: str) -> Path:
    """Write a folders.json with two real folders and return its path."""
    path = Path(tmp_dir) / "folders.json"
    path.write_text(json.dumps({"folders": [
        {"id": "aaa", "name": "Kunden", "color": "#6366f1",
         "icon": "folder", "created_at": "2026-01-01T00:00:00", "order": 0},
        {"id": "bbb", "name": "Intern", "color": "#6366f1",
         "icon": "folder", "created_at": "2026-01-01T00:00:00", "order": 1},
    ]}, indent=2), encoding="utf-8")
    return path


class CorruptFoldersTests(unittest.TestCase):
    def test_corrupt_folders_json_is_quarantined_not_silently_emptied(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "folders.json"
            path.write_text('{"folders": [{"id": "aaa", "name": "Kun')  # torn write
            corrupt_bytes = path.read_bytes()

            mgr = FoldersManager(Path(tmp_dir))

            # Unparseable content can't be recovered by retrying, so we start
            # from empty — but the original is preserved next to it.
            self.assertEqual(mgr.list_folders(), [])
            backup = Path(tmp_dir) / "folders.json.corrupt"
            self.assertTrue(backup.exists())
            self.assertEqual(backup.read_bytes(), corrupt_bytes)

            # Recovery works: a new folder lands in a valid file, and the
            # quarantined copy is still there for manual rescue.
            created = mgr.create_folder("Neu")
            self.assertIsNotNone(created)
            on_disk = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual([f["name"] for f in on_disk["folders"]], ["Neu"])
            self.assertEqual(backup.read_bytes(), corrupt_bytes)

    def test_failed_quarantine_refuses_to_recover(self):
        """The .corrupt copy is the only surviving version of the folder list,
        so recovery must not be reachable when the backup didn't happen — the
        next mutation would write the empty list straight over the original."""
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "folders.json"
            path.write_text('{"folders": [{"id": "aaa", "name": "Kun')  # torn write
            corrupt_bytes = path.read_bytes()

            with patch("src.folders.shutil.copy2", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    FoldersManager(Path(tmp_dir))

            # The corrupt-but-hand-recoverable original is still there, and no
            # empty list was persisted over it.
            self.assertTrue(path.exists())
            self.assertEqual(path.read_bytes(), corrupt_bytes)

    def test_wrong_shape_json_takes_the_corrupt_path(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "folders.json"
            path.write_text("null", encoding="utf-8")  # parses, but unusable

            mgr = FoldersManager(Path(tmp_dir))

            self.assertEqual(mgr.list_folders(), [])
            self.assertTrue((Path(tmp_dir) / "folders.json.corrupt").exists())


class UnreadableFoldersTests(unittest.TestCase):
    """A read failure that is NOT invalid content must never degrade to an
    empty list that a later save persists — the actual data-loss bug."""

    def test_unreadable_file_raises_instead_of_emptying(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = _seed(tmp_dir)
            before = path.read_bytes()

            with patch("src.folders.open", side_effect=PermissionError("denied")):
                with self.assertRaises(PermissionError):
                    FoldersManager(Path(tmp_dir))

            # Nothing was written, nothing was quarantined: the user's real
            # folders are still on disk, and the failure was loud.
            self.assertEqual(path.read_bytes(), before)
            self.assertFalse((Path(tmp_dir) / "folders.json.corrupt").exists())

    def test_read_failure_during_a_mutation_does_not_persist_an_empty_list(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = _seed(tmp_dir)
            mgr = FoldersManager(Path(tmp_dir))
            before = path.read_bytes()

            # The re-read inside create_folder fails. The old code would have
            # appended to an empty list and written it over the two folders.
            with patch("src.folders.open", side_effect=OSError("I/O error")):
                with self.assertRaises(OSError):
                    mgr.create_folder("Neu")

            self.assertEqual(path.read_bytes(), before)
            self.assertEqual(
                [f["name"] for f in json.loads(path.read_text())["folders"]],
                ["Kunden", "Intern"],
            )


class FoldersSaveTests(unittest.TestCase):
    def test_failed_save_preserves_previous_file(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = _seed(tmp_dir)
            mgr = FoldersManager(Path(tmp_dir))
            before = path.read_text(encoding="utf-8")

            with patch("src.config.os.fsync", side_effect=OSError("disk full")):
                self.assertIsNone(mgr.create_folder("Neu"))

            self.assertEqual(path.read_text(encoding="utf-8"), before)
            leftovers = [p for p in Path(tmp_dir).iterdir() if p.suffix == ".tmp"]
            self.assertEqual(leftovers, [])

    def test_concurrent_editors_both_survive(self):
        """Each CLI operation is its own subprocess, so two managers can hold
        the same baseline. Re-reading under the lock is what keeps the second
        write from dropping the first one's folder."""
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = Path(tmp_dir) / "folders.json"
            first = FoldersManager(Path(tmp_dir))
            second = FoldersManager(Path(tmp_dir))  # loaded the same baseline

            self.assertIsNotNone(first.create_folder("Alpha"))
            self.assertIsNotNone(second.create_folder("Beta"))

            names = [f["name"] for f in json.loads(path.read_text())["folders"]]
            self.assertEqual(sorted(names), ["Alpha", "Beta"])

    def test_rename_of_unknown_id_reports_failure_without_writing(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            path = _seed(tmp_dir)
            mgr = FoldersManager(Path(tmp_dir))
            before = path.read_text(encoding="utf-8")

            self.assertFalse(mgr.rename_folder("nope", "Neuer Name"))
            self.assertEqual(path.read_text(encoding="utf-8"), before)

            self.assertTrue(mgr.rename_folder("aaa", "Neuer Name"))
            on_disk = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(on_disk["folders"][0]["name"], "Neuer Name")


class MarkdownFolderFrontmatterTests(unittest.TestCase):
    """_update_md_folders rewrites a note's frontmatter; the body is the user's note."""

    def _mgr(self, tmp_dir: str) -> FoldersManager:
        return FoldersManager(Path(tmp_dir))

    def test_note_without_frontmatter_keeps_body_off_the_closing_fence(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "note.md"
            note.write_text("# Heading\nBody\n", encoding="utf-8")
            self.assertTrue(self._mgr(tmp_dir).add_meeting_to_folder(note, "aaa"))
            self.assertEqual(
                note.read_text(encoding="utf-8"),
                '---\nfolders: ["aaa"]\n---\n# Heading\nBody\n',
            )

    def test_existing_frontmatter_body_is_written_back_verbatim(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "note.md"
            original = '---\ntitle: "A"\nfolders: []\n---\n# Heading\nBody\n'
            note.write_text(original, encoding="utf-8")
            mgr = self._mgr(tmp_dir)
            self.assertTrue(mgr.add_meeting_to_folder(note, "aaa"))
            self.assertTrue(mgr.remove_meeting_from_folder(note, "aaa"))
            self.assertEqual(note.read_text(encoding="utf-8"), original)

    def test_folder_value_with_regex_escapes_is_written_literally(self):
        # The replacement is a lambda, so a backslash in the JSON is not
        # interpreted as a regex group reference.
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "note.md"
            note.write_text('---\nfolders: []\n---\nBody\n', encoding="utf-8")
            self.assertTrue(self._mgr(tmp_dir).add_meeting_to_folder(note, "a\\1b"))
            self.assertIn('folders: ["a\\\\1b"]', note.read_text(encoding="utf-8"))


    def test_value_containing_dashes_does_not_end_the_frontmatter(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "note.md"
            note.write_text('---\ntitle: "Q3 --- Planning"\nfolders: []\n---\nBody\n', encoding="utf-8")
            self.assertTrue(self._mgr(tmp_dir).add_meeting_to_folder(note, "aaa"))
            self.assertEqual(
                note.read_text(encoding="utf-8"),
                '---\ntitle: "Q3 --- Planning"\nfolders: ["aaa"]\n---\nBody\n',
            )

class SummaryFileModeTests(unittest.TestCase):
    """Rewriting a note in place keeps the access the user gave it."""

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_json_summary_keeps_its_mode_through_add_and_remove(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            summary = Path(tmp_dir) / "a_summary.json"
            summary.write_text('{"folders": []}', encoding="utf-8")
            os.chmod(summary, 0o644)
            mgr = FoldersManager(Path(tmp_dir))
            self.assertTrue(mgr.add_meeting_to_folder(summary, "aaa"))
            self.assertEqual(stat.S_IMODE(summary.stat().st_mode), 0o644)
            self.assertTrue(mgr.remove_meeting_from_folder(summary, "aaa"))
            self.assertEqual(stat.S_IMODE(summary.stat().st_mode), 0o644)

    @unittest.skipUnless(sys.platform.startswith("linux") and shutil.which("setfacl"),
                         "needs Linux and setfacl")
    def test_group_gets_no_access_from_the_mask_of_an_acl(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text("before", encoding="utf-8")
            os.chmod(note, 0o600)
            acl = subprocess.run(["setfacl", "-m", "u:65534:r", str(note)],
                                 capture_output=True)
            if acl.returncode != 0:
                self.skipTest("filesystem without ACL support")
            self.assertEqual(stat.S_IMODE(note.stat().st_mode), 0o640)  # the mask
            _atomic_write_text(note, "after")
            self.assertEqual(stat.S_IMODE(note.stat().st_mode), 0o600)

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_mode_is_not_copied_from_a_file_with_an_access_acl(self):
        # The same case without setfacl: only the attribute listing is faked.
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text("before", encoding="utf-8")
            os.chmod(note, 0o640)
            with patch("src.config.os.listxattr", create=True,
                       return_value=["system.posix_acl_access"]):
                _atomic_write_text(note, "after")
            self.assertEqual(stat.S_IMODE(note.stat().st_mode), 0o600)

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_an_unreadable_attribute_list_keeps_the_file_private(self):
        # An I/O error says nothing about an ACL, so the group bits are not trusted.
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text("before", encoding="utf-8")
            os.chmod(note, 0o640)
            with patch("src.config.os.listxattr", create=True,
                       side_effect=OSError(errno.EIO, "I/O error")):
                _atomic_write_text(note, "after")
            self.assertEqual(stat.S_IMODE(note.stat().st_mode), 0o600)

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_a_filesystem_without_attributes_still_keeps_the_mode(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "a_summary.md"
            note.write_text("before", encoding="utf-8")
            os.chmod(note, 0o640)
            with patch("src.config.os.listxattr", create=True,
                       side_effect=OSError(errno.ENOTSUP, "not supported")):
                _atomic_write_text(note, "after")
            self.assertEqual(stat.S_IMODE(note.stat().st_mode), 0o640)

    def test_mode_is_not_copied_where_file_modes_are_not_posix(self):
        # On Windows the mode is only the read-only flag. Copying it onto the
        # temp file would make a failed replace unable to delete the temp.
        from src import config as config_module

        with tempfile.TemporaryDirectory() as tmp_dir:
            target = Path(tmp_dir) / "a.json"
            target.write_text("{}", encoding="utf-8")
            with patch.object(config_module, "_PRESERVE_FILE_MODE", False), \
                 patch.object(config_module.os, "chmod") as chmod, \
                 patch.object(config_module.os, "fchmod", create=True) as fchmod:
                config_module._atomic_write_json(target, {"a": 1})
            chmod.assert_not_called()
            fchmod.assert_not_called()
            self.assertEqual(json.loads(target.read_text(encoding="utf-8")), {"a": 1})

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_mode_is_not_copied_when_the_new_file_has_another_group(self):
        # The same bits under a different owner or group would give access to
        # other people, so the rewrite keeps the private temp mode instead.
        from src import config as config_module

        with tempfile.TemporaryDirectory() as tmp_dir:
            target = Path(tmp_dir) / "a.json"
            target.write_text("{}", encoding="utf-8")
            os.chmod(target, 0o664)
            real_lstat = os.lstat

            def foreign_group(path, *args, **kwargs):
                st = real_lstat(path, *args, **kwargs)
                if Path(path) == target:
                    fields = list(st)
                    fields[stat.ST_GID] = st.st_gid + 1
                    return os.stat_result(fields)
                return st

            with patch.object(config_module.os, "lstat", side_effect=foreign_group):
                config_module._atomic_write_json(target, {"a": 1})
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_new_file_stays_private(self):
        from src import config as config_module

        with tempfile.TemporaryDirectory() as tmp_dir:
            target = Path(tmp_dir) / "new.json"
            config_module._atomic_write_json(target, {"a": 1})
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_symlink_destination_does_not_lend_its_target_mode(self):
        # os.replace swaps the link for a regular file, so the target's mode
        # says nothing about who should read the new file.
        from src import config as config_module

        with tempfile.TemporaryDirectory() as tmp_dir:
            real = Path(tmp_dir) / "real.json"
            real.write_text("{}", encoding="utf-8")
            os.chmod(real, 0o644)
            link = Path(tmp_dir) / "link.json"
            link.symlink_to(real)
            config_module._atomic_write_json(link, {"a": 1})
            self.assertFalse(link.is_symlink())
            self.assertEqual(stat.S_IMODE(link.stat().st_mode), 0o600)

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_special_mode_bits_are_not_copied(self):
        from src import config as config_module

        with tempfile.TemporaryDirectory() as tmp_dir:
            target = Path(tmp_dir) / "a.json"
            target.write_text("{}", encoding="utf-8")
            os.chmod(target, 0o2644)
            if stat.S_IMODE(target.stat().st_mode) != 0o2644:
                self.skipTest("cannot set the setgid bit here")
            config_module._atomic_write_json(target, {"a": 1})
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o644)

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_mode_is_set_before_the_fsync(self):
        # Set on the open file before fsync, so a crash right after the
        # replace cannot bring the note back as 0600.
        from src import config as config_module

        with tempfile.TemporaryDirectory() as tmp_dir:
            target = Path(tmp_dir) / "a.json"
            target.write_text("{}", encoding="utf-8")
            os.chmod(target, 0o644)
            seen = []
            real_fsync = os.fsync

            def record(fd):
                seen.append(stat.S_IMODE(os.fstat(fd).st_mode))
                return real_fsync(fd)

            with patch.object(config_module.os, "fsync", side_effect=record):
                config_module._atomic_write_json(target, {"a": 1})
            self.assertEqual(seen, [0o644])

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_markdown_note_keeps_its_mode(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            note = Path(tmp_dir) / "note.md"
            note.write_text('---\nfolders: []\n---\nBody\n', encoding="utf-8")
            os.chmod(note, 0o640)
            self.assertTrue(FoldersManager(Path(tmp_dir)).add_meeting_to_folder(note, "aaa"))
            self.assertEqual(stat.S_IMODE(note.stat().st_mode), 0o640)


if __name__ == "__main__":
    unittest.main()


class DeleteFolderMcpScopeTests(unittest.TestCase):
    """Deleting a space removes it from the Steno MCP allowlist, so the notes
    that were in it (they keep the folder id in their frontmatter) stop being
    shared with connected assistants."""

    def test_deleted_folder_is_pruned_from_the_allowlist(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            _seed(tmp_dir)
            cfg = Config(config_path=Path(tmp_dir) / "config.json")
            cfg.set_mcp_folder_allowlist(["aaa", "bbb"])
            mgr = FoldersManager(Path(tmp_dir), config=cfg)

            self.assertTrue(mgr.delete_folder("aaa"))

            self.assertEqual([f["id"] for f in mgr.list_folders()], ["bbb"])
            self.assertEqual(cfg.get_mcp_folder_allowlist(), ["bbb"])
            on_disk = json.loads((Path(tmp_dir) / "config.json").read_text())
            self.assertEqual(on_disk["mcp_folder_allowlist"], ["bbb"])

    def test_deleting_the_last_allowed_folder_leaves_an_empty_allowlist(self):
        # Empty means "nothing shared", never a fall-back to every meeting.
        with tempfile.TemporaryDirectory() as tmp_dir:
            _seed(tmp_dir)
            cfg = Config(config_path=Path(tmp_dir) / "config.json")
            cfg.set_mcp_folder_allowlist(["aaa"])
            FoldersManager(Path(tmp_dir), config=cfg).delete_folder("aaa")
            self.assertEqual(cfg.get_mcp_folder_allowlist(), [])

    def test_all_meetings_scope_and_unrelated_folders_are_untouched(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            _seed(tmp_dir)
            cfg = Config(config_path=Path(tmp_dir) / "config.json")
            FoldersManager(Path(tmp_dir), config=cfg).delete_folder("aaa")
            self.assertIsNone(cfg.get_mcp_folder_allowlist())

            cfg.set_mcp_folder_allowlist(["bbb"])
            saves = cfg._save
            with patch.object(cfg, "_save", wraps=saves) as spy:
                FoldersManager(Path(tmp_dir), config=cfg).delete_folder("zzz")
                spy.assert_not_called()
            self.assertEqual(cfg.get_mcp_folder_allowlist(), ["bbb"])
