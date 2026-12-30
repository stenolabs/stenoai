import io
import os
import shutil
import subprocess
import tarfile
import tempfile
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "scripts/package-appimage-runtime-source.sh"


def _tar_command() -> str:
    lines = SCRIPT.read_text().splitlines()
    start = next(i for i, line in enumerate(lines) if line.startswith("tar "))
    command = [lines[start]]
    while command[-1].endswith("\\"):
        start += 1
        command.append(lines[start])
    return "\n".join(command)


def _gnu_tar() -> bool:
    # The release builds on Linux; macOS and Windows have a BSD tar without these options.
    if os.name != "posix" or not shutil.which("bash") or not shutil.which("tar"):
        return False
    version = subprocess.run(["tar", "--version"], capture_output=True, text=True)
    return "GNU tar" in version.stdout


@unittest.skipUnless(_gnu_tar(), "needs bash and GNU tar")
class RuntimeSourceArchiveTests(unittest.TestCase):
    def _archive(self, umask: int, mtime: float, order: tuple) -> bytes:
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        name = "steno-appimage-runtime-dd6cebe-source"
        folder = tmp / "work" / name
        folder.mkdir(parents=True)
        for file in order:
            (folder / file).write_text(file)
            os.chmod(folder / file, 0o666 & ~umask)
        os.chmod(folder, 0o777 & ~umask)
        for path in [folder, *folder.iterdir()]:
            os.utime(path, (mtime, mtime))
        out = tmp / "out"
        out.mkdir()
        env = {**os.environ, "WORK": str(tmp / "work"), "OUT_DIR": str(out), "NAME": name}
        subprocess.run(["bash", "-c", _tar_command()], env=env, check=True)
        return (out / f"{name}.tar").read_bytes()

    def test_the_archive_does_not_depend_on_the_run(self):
        files = ("README.txt", "SHA256SUMS", "alpine-recipes.tar.gz", "musl-1.2.5.tar.gz")
        first = self._archive(0o022, time.time(), files)
        second = self._archive(0o077, 1_000_000_000, tuple(reversed(files)))
        self.assertEqual(first, second)
        with tarfile.open(fileobj=io.BytesIO(first)) as tar:
            members = tar.getmembers()
        self.assertEqual([m.name.rsplit("/", 1)[-1] for m in members[1:]], sorted(files))
        self.assertEqual({(m.mtime, m.uid, m.gid, m.uname, m.gname) for m in members}, {(0, 0, 0, "", "")})
        self.assertEqual(members[0].mode, 0o755)
        self.assertEqual({m.mode for m in members[1:]}, {0o644})

def _git_clean() -> str:
    """The script's git_clean function, which the Alpine recipe archive is made with."""
    source = SCRIPT.read_text()
    start = source.index("git_clean() {")
    return source[start:source.index("\n}\n", start) + 3]


@unittest.skipUnless(os.name == "posix" and shutil.which("bash") and shutil.which("git"), "needs bash and git")
class RecipeArchiveTests(unittest.TestCase):
    def test_git_configuration_does_not_reach_the_archive(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        repo = tmp / "repo"
        clean = {"PATH": os.environ["PATH"], "HOME": str(tmp), "GIT_CONFIG_NOSYSTEM": "1",
                 "GIT_CONFIG_GLOBAL": os.devnull}
        for args in (["init", "-q", str(repo)], ["-C", str(repo), "add", "."],
                     ["-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                      "commit", "-qm", "recipe"]):
            if args[0] == "-C" and args[2] == "add":
                (repo / "main" / "zlib").mkdir(parents=True)
                (repo / "main" / "zlib" / "APKBUILD").write_text("pkgname=zlib\n")
            subprocess.run(["git", *args], env=clean, check=True)
        hostile = tmp / "hostile.gitconfig"
        # core.autocrlf changes the bytes of a text file; tar.umask its mode.
        hostile.write_text("[core]\n\tautocrlf = true\n[tar]\n\tumask = 0077\n")
        command = _git_clean() + 'git_clean -C "$REPO" archive --format=tar HEAD main/zlib'

        def archive(extra, drop=()):
            env = {**clean, "REPO": str(repo), **extra}
            for name in drop:
                env.pop(name)
            return subprocess.run(["bash", "-c", command], env=env, check=True, capture_output=True).stdout

        expected = archive({})
        with tarfile.open(fileobj=io.BytesIO(expected)) as tar:
            member = tar.getmember("main/zlib/APKBUILD")
            self.assertEqual((member.mode, tar.extractfile(member).read()), (0o644, b"pkgname=zlib\n"))
        for source, extra, drop in (
            ("system", {"GIT_CONFIG_SYSTEM": str(hostile)}, ("GIT_CONFIG_NOSYSTEM",)),
            ("global", {"GIT_CONFIG_GLOBAL": str(hostile)}, ()),
            ("count", {"GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "tar.umask", "GIT_CONFIG_VALUE_0": "0077",
                       "GIT_CONFIG_KEY_1": "core.autocrlf", "GIT_CONFIG_VALUE_1": "true"}, ()),
            ("parameters", {"GIT_CONFIG_PARAMETERS": "'core.autocrlf'='true'"}, ()),
        ):
            with self.subTest(source=source):
                self.assertEqual(archive(extra, drop), expected)

if __name__ == "__main__":
    unittest.main()
