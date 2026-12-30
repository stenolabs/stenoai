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
        self.doc = Path(tmp.name)
        self.owners = {"/usr/lib/x86_64-linux-gnu/libssl.so.3": "libssl3t64"}
        for patch in (
            mock.patch.object(module, "_DOC", self.doc),
            mock.patch.object(module.shutil, "which", return_value="/usr/bin/dpkg-query"),
            mock.patch.object(module.subprocess, "run", self._dpkg),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def _dpkg(self, command, **_kwargs):
        lines = [f"{self.owners[p]}:amd64: {p}" for p in command[2:] if p in self.owners]
        lines.insert(0, "diversion by dash from: /usr/bin/sh")
        return subprocess.CompletedProcess(command, 0, stdout="\n".join(lines), stderr="")

    def _copyright(self, package, text="licence"):
        (self.doc / package).mkdir()
        (self.doc / package / "copyright").write_text(text, encoding="utf-8")

    def test_collects_the_text_of_each_system_library(self):
        self._copyright("libssl3t64")
        texts = module.system_library_licenses([
            # The database lists it below /usr/lib only.
            "/lib/x86_64-linux-gnu/libssl.so.3",
            "/opt/venv/lib/python3.11/site-packages/numpy.libs/libgfortran.so.5",
        ])
        source = str((self.doc / "libssl3t64" / "copyright").resolve())
        self.assertEqual(texts, [(source, "licenses/system/libssl3t64/copyright")])

    def test_adds_the_common_licences_a_text_refers_to(self):
        common = self.doc / "common"
        common.mkdir()
        (common / "Apache-2.0").write_text("Apache", encoding="utf-8")
        reference = module.re.compile(module.re.escape(str(common)) + r"/([A-Za-z0-9.+-]*[A-Za-z0-9+])")
        self._copyright("libssl3t64", f"see {common}/Apache-2.0.")
        with mock.patch.object(module, "_COMMON", common), mock.patch.object(module, "_COMMON_REFERENCE", reference):
            texts = module.system_library_licenses(["/lib/x86_64-linux-gnu/libssl.so.3"])
        self.assertIn("licenses/system/common-licenses/Apache-2.0", [dest for _source, dest in texts])

    def test_an_unknown_library_or_a_missing_text_stops_the_build(self):
        with self.assertRaisesRegex(SystemExit, "no package owns it"):
            module.system_library_licenses(["/usr/lib/libstray.so.1"])
        with self.assertRaisesRegex(SystemExit, "copyright is missing"):
            module.system_library_licenses(["/lib/x86_64-linux-gnu/libssl.so.3"])

    def test_without_dpkg_there_is_only_a_warning(self):
        with mock.patch.object(module.shutil, "which", return_value=None), mock.patch("builtins.print") as said:
            self.assertEqual(module.system_library_licenses(["/usr/lib64/libssl.so.3"]), [])
        self.assertIn("lacks the licences", said.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
