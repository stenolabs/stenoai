import contextlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts import system_library_licenses as module


@unittest.skipIf(sys.platform == "win32", "Linux paths")
class SystemLibraryLicensesTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.owners = {"/usr/lib/x86_64-linux-gnu/libssl.so.3": "libssl3t64"}
        for patch in (
            mock.patch.object(module, "_DOC", self.root),
            mock.patch.object(module.shutil, "which", return_value="/usr/bin/dpkg-query"),
            mock.patch.object(module.subprocess, "run", self._dpkg),
            mock.patch.dict(module.os.environ, {"CI": "true"}),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def _dpkg(self, command, env, **_kwargs):
        self.assertEqual(env["LC_ALL"], "C")
        if command[1] == "-W":
            self.assertEqual(command[-1], "libssl3t64:amd64")
            out = "openssl 3.0.13-0ubuntu3"
        else:
            out = "diversion by dash from: /usr/bin/sh\nlocal diversion from: /usr/bin/x\n"
            out += "".join(f"{self.owners[p]}:amd64: {p}\n" for p in command[2:] if p in self.owners)
        return subprocess.CompletedProcess(command, 0, stdout=out, stderr="")

    def _collect(self, *paths):
        return {dest: Path(source) for source, dest in module.system_library_licenses(paths, self.root)}

    def _copyright(self, text="licence"):
        (self.root / "libssl3t64").mkdir()
        (self.root / "libssl3t64" / "copyright").write_text(text, encoding="utf-8")

    def test_collects_the_text_and_the_source_of_each_system_library(self):
        self._copyright()
        texts = self._collect(
            # The database lists it below /usr/lib only.
            "/lib/x86_64-linux-gnu/libssl.so.3",
            "/opt/venv/lib/python3.11/site-packages/numpy.libs/libgfortran.so.5",
        )
        self.assertEqual(set(texts), {"licenses/system/libssl3t64/copyright", "licenses/system/SOURCES.txt"})
        self.assertEqual(texts["licenses/system/libssl3t64/copyright"].read_text(), "licence")
        self.assertIn(
            "https://launchpad.net/ubuntu/+source/openssl/3.0.13-0ubuntu3\n",
            texts["licenses/system/SOURCES.txt"].read_text(),
        )

    def test_adds_the_common_licences_a_text_refers_to(self):
        common = self.root / "common"
        common.mkdir()
        (common / "Apache-2.0").write_text("Apache", encoding="utf-8")
        self._copyright("see /usr/share/common-licenses/Apache-2.0.")
        with mock.patch.object(module, "_COMMON", common):
            texts = self._collect("/lib/x86_64-linux-gnu/libssl.so.3")
        self.assertEqual(texts["licenses/system/common-licenses/Apache-2.0"].read_text(), "Apache")

    def test_a_missing_common_licence_stops_the_build_in_ci(self):
        self._copyright("see /usr/share/common-licenses/Apache-2.0.")
        with mock.patch.object(module, "_COMMON", self.root / "missing"):
            with self.assertRaisesRegex(SystemExit, "Apache-2.0, which is missing"):
                self._collect("/lib/x86_64-linux-gnu/libssl.so.3")

    def test_a_package_without_source_fields_is_a_gap(self):
        self._copyright()
        run = self._dpkg

        def no_source(command, env, **kwargs):
            if command[1] == "-W":
                return subprocess.CompletedProcess(command, 1, stdout="", stderr="")
            return run(command, env, **kwargs)

        with mock.patch.object(module.subprocess, "run", no_source):
            with self.assertRaisesRegex(SystemExit, "no source package and version for libssl3t64"):
                self._collect("/lib/x86_64-linux-gnu/libssl.so.3")

    def test_a_gap_stops_the_build_in_ci_and_warns_elsewhere(self):
        def no_dpkg():
            return mock.patch.object(module.shutil, "which", return_value=None)

        for path, message, setup in (
            ("/usr/lib/libstray.so.1", "No package owns", contextlib.nullcontext),
            ("/lib/x86_64-linux-gnu/libssl.so.3", "has no .*copyright", contextlib.nullcontext),
            ("/usr/lib64/libssl.so.3", "Without dpkg", no_dpkg),
        ):
            with self.subTest(message), setup():
                with self.assertRaisesRegex(SystemExit, message):
                    self._collect(path)
                with mock.patch.dict(module.os.environ, {"CI": ""}), mock.patch("builtins.print") as said:
                    self._collect(path)
                self.assertRegex(said.call_args.args[0], message)


if __name__ == "__main__":
    unittest.main()
