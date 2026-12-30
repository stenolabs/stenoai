import os
import shutil
import subprocess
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


@unittest.skipUnless(shutil.which("bash") and shutil.which("tar"), "needs bash and GNU tar")
class RuntimeSourceArchiveTests(unittest.TestCase):
    def _archive(self, umask: int, mtime: float) -> bytes:
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        name = "steno-appimage-runtime-dd6cebe-source"
        folder = tmp / "work" / name
        folder.mkdir(parents=True)
        for file, text in (("README", "readme\n"), ("SHA256SUMS", "sums\n"), ("a.tar.gz", "a")):
            (folder / file).write_text(text)
        for path in [folder, *folder.iterdir()]:
            os.chmod(path, 0o777 & ~umask | (0o111 if path.is_dir() else 0))
            os.utime(path, (mtime, mtime))
        out = tmp / "out"
        out.mkdir()
        env = {**os.environ, "WORK": str(tmp / "work"), "OUT_DIR": str(out), "NAME": name}
        subprocess.run(["bash", "-c", _tar_command()], env=env, check=True)
        return (out / f"{name}.tar").read_bytes()

    def test_the_archive_does_not_depend_on_the_run(self):
        first = self._archive(0o022, time.time())
        second = self._archive(0o077, 1_000_000_000)
        self.assertEqual(first, second)


if __name__ == "__main__":
    unittest.main()
