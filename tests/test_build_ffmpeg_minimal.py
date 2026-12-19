"""Check the Linux build rejects a missing checksum tool before downloading."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "build-ffmpeg-minimal.sh"


@unittest.skipIf(sys.platform == "win32", "Linux build preflight requires a Unix shell")
class BuildFfmpegPreflightTests(unittest.TestCase):
    def test_linux_requires_sha256sum_before_download(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tools = root / "tools"
            tools.mkdir()
            for name in ("basename", "dirname", "mkdir"):
                (tools / name).symlink_to(shutil.which(name))
            for name in ("musl-gcc", "readelf", "nproc"):
                stub = tools / name
                stub.write_text("#!/bin/sh\nexit 0\n")
                stub.chmod(0o755)
            uname = tools / "uname"
            uname.write_text('#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n')
            uname.chmod(0o755)
            result = subprocess.run(
                [shutil.which("bash"), str(SCRIPT), str(root / "ffmpeg")],
                env={**os.environ, "PATH": str(tools)},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("requires sha256sum", result.stderr)
            self.assertFalse((root / "ffmpeg").exists())

    def test_checksum_mismatch_is_retried_then_stops(self):
        # An upstream error page can arrive as a complete HTTP 200; the pinned
        # checksum rejects it, and the build retries a bounded number of times
        # instead of building from it or giving up after one try.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tools = root / "tools"
            tools.mkdir()
            for name in ("basename", "dirname", "mkdir", "mktemp", "rm", "sha256sum", "cat"):
                (tools / name).symlink_to(shutil.which(name))
            for name in ("musl-gcc", "readelf", "nproc", "sleep"):
                stub = tools / name
                stub.write_text("#!/bin/sh\nexit 0\n")
                stub.chmod(0o755)
            uname = tools / "uname"
            uname.write_text('#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n')
            uname.chmod(0o755)
            calls = root / "curl-calls"
            curl = tools / "curl"
            curl.write_text(
                '#!/bin/sh\n'
                f'echo call >> "{calls}"\n'
                'while [ "$#" -gt 0 ]; do\n'
                '  if [ "$1" = "-o" ]; then printf "<html>upstream error</html>" > "$2"; fi\n'
                '  shift\n'
                'done\n'
            )
            curl.chmod(0o755)
            result = subprocess.run(
                [shutil.which("bash"), str(SCRIPT), str(root / "ffmpeg")],
                env={**os.environ, "PATH": str(tools)},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(len(calls.read_text().splitlines()), 3)
            self.assertIn("Could not download a verified ffmpeg", result.stderr)
            self.assertFalse((root / "ffmpeg").exists())


    def test_a_local_tarball_with_the_wrong_checksum_stops_without_downloading(self):
        # FFMPEG_TARBALL (the source package, an offline build) is checked
        # against the same pin, once: retrying cannot change a local file.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tools = root / "tools"
            tools.mkdir()
            for name in ("basename", "dirname", "mkdir", "mktemp", "rm", "sha256sum", "cat", "cp"):
                (tools / name).symlink_to(shutil.which(name))
            for name in ("musl-gcc", "readelf", "nproc", "sleep"):
                stub = tools / name
                stub.write_text("#!/bin/sh\nexit 0\n")
                stub.chmod(0o755)
            uname = tools / "uname"
            uname.write_text('#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n')
            uname.chmod(0o755)
            calls = root / "curl-calls"
            curl = tools / "curl"
            curl.write_text(f'#!/bin/sh\necho call >> "{calls}"\nexit 1\n')
            curl.chmod(0o755)
            tarball = root / "ffmpeg-tampered.tar.xz"
            tarball.write_bytes(b"not the pinned release")
            result = subprocess.run(
                [shutil.which("bash"), str(SCRIPT), str(root / "ffmpeg")],
                env={**os.environ, "PATH": str(tools), "FFMPEG_TARBALL": str(tarball)},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(calls.exists())
            self.assertIn("does not match the pinned ffmpeg", result.stderr)
            self.assertFalse((root / "ffmpeg").exists())

if __name__ == "__main__":
    unittest.main()
