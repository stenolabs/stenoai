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

if __name__ == "__main__":
    unittest.main()
