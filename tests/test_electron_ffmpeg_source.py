"""scripts/electron_ffmpeg_source.py: the source archive of Electron's FFmpeg (#695)."""

import base64
import hashlib
import io
import lzma
import os
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

from scripts.electron_ffmpeg_source import (
    _readme,
    archive_name,
    build_archive,
    chromium_version,
    electron_commit,
    electron_version,
    ffmpeg_revision,
    ffmpeg_tree,
    patch_names,
    pins,
)

REVISION = "9db86ce5b5b454dfc96c435f9f0723012980c37f"
LOCK = {"packages": {"node_modules/electron": {"version": "45.8.2"}}}
ELECTRON_COMMIT = "4f7c1b2a9e8d6c5b4a3f2e1d0c9b8a7f6e5d4c3b"
TAG_OBJECT = "0123456789abcdef0123456789abcdef01234567"


def _ls_remote(remote, *refs):
    """An annotated tag: git lists the tag object and, with ^{}, the commit."""
    assert refs == ("refs/tags/v45.8.2", "refs/tags/v45.8.2^{}"), refs
    return f"{TAG_OBJECT}\trefs/tags/v45.8.2\n{ELECTRON_COMMIT}\trefs/tags/v45.8.2^{{}}\n"


def _served(**extra):
    files = {
        "electron/" + ELECTRON_COMMIT + "/DEPS": b"vars = {\n  'chromium_version':\n    '156.0.8078.159',\n}\n",
        "src/+/refs/tags/156.0.8078.159/DEPS?format=TEXT": base64.b64encode(
            f"vars = {{\n  'ffmpeg_revision': '{REVISION}',\n}}\n".encode()
        ),
        "electron/" + ELECTRON_COMMIT + "/patches/ffmpeg/.patches": b"b.patch\na.patch\n",
        "electron/" + ELECTRON_COMMIT + "/patches/ffmpeg/a.patch": b"patch a\n",
        "electron/" + ELECTRON_COMMIT + "/patches/ffmpeg/b.patch": b"patch b\n",
    }
    files.update(extra)

    def get(url):
        for suffix, body in files.items():
            if url.endswith(suffix):
                return body
        raise SystemExit(f"not served: {url}")

    return get


class PinTests(unittest.TestCase):
    def test_versions_come_from_the_lock_and_both_deps(self):
        p = pins(LOCK, _served(), _ls_remote)
        self.assertEqual((p["electron"], p["chromium"], p["ffmpeg"]), ("45.8.2", "156.0.8078.159", REVISION))
        self.assertEqual(list(p["patches"]), ["b.patch", "a.patch"])

    def test_electron_files_are_read_at_the_commit_of_the_tag(self):
        p = pins(LOCK, _served(), _ls_remote)
        self.assertEqual(p["electron_commit"], ELECTRON_COMMIT)
        self.assertIn(f"commit {ELECTRON_COMMIT}", _readme(p))

    def test_a_lightweight_tag_names_its_commit_and_a_missing_one_stops(self):
        self.assertEqual(
            electron_commit("45.8.2", lambda *_: f"{ELECTRON_COMMIT}\trefs/tags/v45.8.2\n"), ELECTRON_COMMIT
        )
        with self.assertRaisesRegex(SystemExit, "no tag v45.8.2"):
            electron_commit("45.8.2", lambda *_: "")

    def test_malformed_or_ambiguous_pins_stop(self):
        with self.assertRaises(SystemExit):
            electron_version({"packages": {"node_modules/electron": {"version": "^45.8.2"}}})
        with self.assertRaises(SystemExit):
            electron_version({})
        with self.assertRaises(SystemExit):
            chromium_version("'chromium_version': '156.0.8078.159', 'chromium_version': '157.0.1.1'")
        with self.assertRaises(SystemExit):
            chromium_version("'chromium_version': 'main'")
        with self.assertRaises(SystemExit):
            ffmpeg_revision("'ffmpeg_revision': 'abc'")
        with self.assertRaises(SystemExit):
            ffmpeg_revision("no pin here")

    def test_patch_names_cannot_leave_the_folder(self):
        for bad in ("../x.patch", "a/b.patch", "x.diff", ".hidden.patch"):
            with self.subTest(name=bad), self.assertRaises(SystemExit):
                patch_names(f"ok.patch\n{bad}\n")
        with self.assertRaises(SystemExit):
            patch_names("a.patch\na.patch\n")
        self.assertEqual(patch_names("\nb.patch\n\na.patch\n"), ["b.patch", "a.patch"])


@unittest.skipUnless(shutil.which("git"), "needs git")
class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        upstream = self.tmp / "upstream"
        upstream.mkdir()

        def git(*args):
            return subprocess.run(
                ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args],
                cwd=upstream, check=True, capture_output=True, text=True,
                env={**os.environ, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
                     "GIT_COMMITTER_DATE": "2026-01-01T00:00:00Z",
                     "GIT_AUTHOR_DATE": "2026-01-01T00:00:00Z"},
            ).stdout.strip()

        git("init", "-q")
        git("config", "uploadpack.allowReachableSHA1InWant", "true")
        (upstream / "COPYING.LGPLv2.1").write_text("GNU LESSER GENERAL PUBLIC LICENSE\n")
        (upstream / "chromium" / "config").mkdir(parents=True)
        (upstream / "chromium" / "config" / "config.h").write_text("#define X 1\n")
        git("add", "-A")
        git("commit", "-q", "-m", "tree")
        self.upstream, self.revision = upstream, git("rev-parse", "HEAD")

    def _tree(self, name):
        work = self.tmp / name
        work.mkdir()
        return ffmpeg_tree(self.revision, work, remote=str(self.upstream))

    def test_the_archive_is_the_same_on_every_run_and_holds_tree_patches_and_readme(self):
        p = pins(LOCK, _served(**{
            "src/+/refs/tags/156.0.8078.159/DEPS?format=TEXT": base64.b64encode(
                f"'ffmpeg_revision': '{self.revision}'".encode()
            ),
        }), _ls_remote)
        first, second = build_archive(p, self._tree("a")), build_archive(p, self._tree("b"))
        self.assertEqual(hashlib.sha256(first).digest(), hashlib.sha256(second).digest())
        with tarfile.open(fileobj=io.BytesIO(lzma.decompress(first))) as tar:
            names = tar.getnames()
            prefix = names[0]
            self.assertTrue(all(name == prefix or name.startswith(prefix + "/") for name in names))
            for rel in ("COPYING.LGPLv2.1", "chromium/config/config.h", "electron-patches/.patches",
                        "electron-patches/a.patch", "electron-patches/b.patch", "STENO-SOURCE.txt"):
                self.assertIn(f"{prefix}/{rel}", names)
            readme = tar.extractfile(f"{prefix}/STENO-SOURCE.txt").read().decode()
            self.assertIn(self.revision, readme)
            self.assertLess(readme.index("b.patch"), readme.index("a.patch"))
            self.assertEqual({(m.uid, m.gid, m.uname, m.gname) for m in tar.getmembers()}, {(0, 0, "", "")})
        self.assertEqual(archive_name(p), "steno-electron-45.8.2-ffmpeg-source.tar.xz")

    def test_paths_that_leave_the_folder_or_hit_ours_stop(self):
        p = {"electron": "45.8.2", "electron_commit": ELECTRON_COMMIT, "chromium": "156.0.8078.159", "ffmpeg": REVISION, "order": "", "patches": {}}
        for name, link in (("../x", ""), ("/x", ""), ("STENO-SOURCE.txt", ""), ("./STENO-SOURCE.txt", ""),
                           ("a/./b", ""), ("l", "inside"), ("d/l", "../../x")):
            out = io.BytesIO()
            with tarfile.open(fileobj=out, mode="w") as tar:
                info = tarfile.TarInfo(name)
                if link:
                    info.type, info.linkname = tarfile.SYMTYPE, link
                tar.addfile(info, io.BytesIO(b""))
            with self.subTest(name=name), self.assertRaises(SystemExit):
                build_archive(p, out.getvalue())

    def test_modes_do_not_depend_on_git_or_umask(self):
        p = {"electron": "45.8.2", "electron_commit": ELECTRON_COMMIT, "chromium": "156.0.8078.159", "ffmpeg": REVISION, "order": "", "patches": {}}
        archives = []
        for mode in (0o664, 0o600, 0o644):
            out = io.BytesIO()
            with tarfile.open(fileobj=out, mode="w") as tar:
                info = tarfile.TarInfo("f")
                info.mode = mode
                tar.addfile(info, io.BytesIO(b""))
            archives.append(build_archive(p, out.getvalue()))
        self.assertEqual(len(set(archives)), 1)

    def test_a_commit_the_remote_does_not_have_stops(self):
        work = self.tmp / "c"
        work.mkdir()
        with self.assertRaises(SystemExit):
            ffmpeg_tree("0" * 40, work, remote=str(self.upstream), tries=1)


if __name__ == "__main__":
    unittest.main()
