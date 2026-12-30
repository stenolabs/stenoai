import unittest
from pathlib import Path

import tempfile

from scripts.python_licenses import BUILD_TOOL_PACKAGES, OUTPUT, PLATFORMS, python_licence_datas, reject_build_tool_modules

REPO = Path(__file__).resolve().parent.parent


class BuildToolModuleGuardTests(unittest.TestCase):
    """PyInstaller's own Python code is GPL-2.0-or-later and must not ship (#695)."""

    def test_clean_toc_passes(self):
        reject_build_tool_modules([("numpy", "/x/numpy/__init__.py", "PYMODULE"), ("pyinstaller_ish", "", "PYMODULE")])

    def test_build_tool_module_fails(self):
        for name in ("PyInstaller.utils.hooks", "altgraph.Graph", "PyInstaller", "win32ctypes.pywin32", "pefile"):
            with self.subTest(name=name), self.assertRaises(SystemExit) as ctx:
                reject_build_tool_modules([("click", "", "PYMODULE"), (name, "", "PYMODULE")])
            self.assertIn(name, str(ctx.exception))

    def test_known_tools(self):
        self.assertIn("PyInstaller", BUILD_TOOL_PACKAGES)
        self.assertIn("altgraph", BUILD_TOOL_PACKAGES)

    def test_spec_runs_the_guard_and_leaves_numpys_hook_out(self):
        lines = [line.strip() for line in (REPO / "stenoai.spec").read_text(encoding="utf-8").splitlines()]
        self.assertIn("reject_build_tool_modules(a.pure)", lines)
        self.assertNotIn("hiddenimports += collect_submodules('numpy')", lines)


class PythonLicenceFileTests(unittest.TestCase):
    def test_every_platform_has_its_file(self):
        for sys_platform, name in (("linux", "linux"), ("win32", "windows"), ("darwin", "macos")):
            with self.subTest(platform=name):
                (src, dest), = python_licence_datas(REPO, platform=sys_platform)
                self.assertEqual(Path(src).name, OUTPUT.format(platform=name))
                self.assertEqual(dest, "licenses")
                text = Path(src).read_text(encoding="utf-8")
                self.assertIn("\nCPython 3.11.", text)
                self.assertIn("bootloader", text)
                self.assertIn("PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2", text)
                for title, _files in PLATFORMS[name]["extra"]:
                    self.assertIn("\n" + title + "\n", text)
                for package in ("certifi ", "numpy ", "pydantic_core ", "tqdm "):
                    self.assertIn("\n" + package, text)
                self.assertNotRegex(text, r"\n(?i:pyinstaller|altgraph|pefile|pywin32-ctypes) [\d.]+ \(")

    def test_missing_file_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(SystemExit):
                python_licence_datas(Path(tmp), platform="linux")
            path = Path(tmp, "licenses", "python", OUTPUT.format(platform="linux"))
            path.parent.mkdir(parents=True)
            path.write_text("")
            with self.assertRaises(SystemExit):
                python_licence_datas(Path(tmp), platform="linux")

    def test_spec_bundles_it(self):
        lines = [line.strip() for line in (REPO / "stenoai.spec").read_text(encoding="utf-8").splitlines()]
        self.assertIn("datas += python_licence_datas(Path(SPECPATH))", lines)


if __name__ == "__main__":
    unittest.main()
