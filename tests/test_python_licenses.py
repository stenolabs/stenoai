import tempfile
import unittest
from pathlib import Path

from scripts.python_licenses import (
    BUILD_TOOL_DISTRIBUTIONS,
    BUILD_TOOL_PACKAGES,
    OUTPUT,
    PLATFORMS,
    block_titles,
    bundled_distributions,
    licence_texts,
    python_licence_datas,
    reject_build_tool_modules,
    compare_titles,
)

REPO = Path(__file__).resolve().parent.parent


class BuildToolModuleGuardTests(unittest.TestCase):
    """PyInstaller's own Python code is GPL-2.0-or-later and must not ship (#695)."""

    def test_clean_toc_passes(self):
        reject_build_tool_modules([("numpy", "/x/numpy/__init__.py", "PYMODULE"), ("pyinstaller_ish", "", "PYMODULE")])

    # PyInstaller and the packages it brings along; a name dropped from
    # BUILD_TOOL_PACKAGES fails test_known_tools.
    TOOLS = ("PyInstaller", "altgraph", "_pyinstaller_hooks_contrib", "macholib", "pefile", "ordlookup", "win32ctypes")

    def test_build_tool_module_fails(self):
        for name in ("PyInstaller.utils.hooks", "altgraph.Graph", "win32ctypes.pywin32", *self.TOOLS,
                     *(f"{tool}.sub" for tool in self.TOOLS)):
            with self.subTest(name=name), self.assertRaises(SystemExit) as ctx:
                reject_build_tool_modules([("click", "", "PYMODULE"), (name, "", "PYMODULE")])
            self.assertIn(name, str(ctx.exception))

    def test_known_tools(self):
        self.assertEqual(set(BUILD_TOOL_PACKAGES), set(self.TOOLS))

    def test_spec_runs_the_guard_and_leaves_numpys_hook_out(self):
        lines = [line.strip() for line in (REPO / "stenoai.spec").read_text(encoding="utf-8").splitlines()]
        self.assertIn("reject_build_tool_modules(a.pure)", lines)
        self.assertNotIn("hiddenimports += collect_submodules('numpy')", lines)
        # numpy's submodules are still collected, only without numpy._pyinstaller.
        collect = [line for line in lines if line.startswith("hiddenimports += collect_submodules('numpy'")]
        self.assertEqual(
            collect,
            ["hiddenimports += collect_submodules('numpy', filter=lambda name: not name.startswith('numpy._pyinstaller'))"],
        )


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
                self.assertNotRegex(
                    text, r"\n(?i:pyinstaller|pyinstaller-hooks-contrib|altgraph|macholib|pefile|pywin32-ctypes) [\d.]+ \("
                )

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


def _fake_dist(site: Path, name: str, files: dict, licence_files=()) -> None:
    info = site / f"{name.replace('-', '_')}-1.0.dist-info"
    info.mkdir(parents=True)
    meta = ["Metadata-Version: 2.4", f"Name: {name}", "Version: 1.0"] + [f"License-File: {f}" for f in licence_files]
    (info / "METADATA").write_text("\n".join(meta) + "\n")
    for rel, body in files.items():
        (site / rel).parent.mkdir(parents=True, exist_ok=True)
        (site / rel).write_text(body)
    record = list(files) + [f"{info.name}/METADATA"]
    (info / "RECORD").write_text("".join(f"{r},,\n" for r in record))


class BundledDistributionTests(unittest.TestCase):
    def test_matches_whole_modules_and_bundled_files_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            site, internal = Path(tmp, "site"), Path(tmp, "_internal")
            _fake_dist(site, "ns-api", {"ns/api/__init__.py": "", "ns_api-1.0.dist-info/licenses/LICENSE": "api licence"})
            _fake_dist(site, "ns-sdk", {"ns/sdk/__init__.py": "", "ns/sdk/data.bin": ""})
            _fake_dist(site, "native", {"native/_ext.so": "", "native.libs/libz.so": ""})
            _fake_dist(site, "unused", {"unused.py": ""})
            # Every build tool, even if its modules got into the archive.
            tools = {"pyinstaller": "PyInstaller", "pyinstaller-hooks-contrib": "_pyinstaller_hooks_contrib",
                     "altgraph": "altgraph", "macholib": "macholib", "pefile": "pefile", "pywin32-ctypes": "win32ctypes"}
            self.assertEqual(set(tools), BUILD_TOOL_DISTRIBUTIONS)
            for dist_name, module in tools.items():
                _fake_dist(site, dist_name, {f"{module}/__init__.py": ""})
            (internal / "native.libs").mkdir(parents=True)
            (internal / "native.libs" / "libz.so").write_text("")
            (internal / "ns_sdk-1.0.dist-info").mkdir()  # metadata alone is not code
            found = bundled_distributions({"ns", "ns.api", *tools.values()}, internal, [str(site)])
            self.assertEqual([d.metadata["Name"] for d in found], ["native", "ns-api"])

    def test_licence_files_named_in_metadata_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            site = Path(tmp)
            _fake_dist(site, "odd", {"odd/__init__.py": "", "odd/COPYRIGHT": "odd terms", "odd/tests/LICENSE": "x"}, ["odd/COPYRIGHT"])
            (dist,) = bundled_distributions({"odd"}, site / "none", [str(site)])
            self.assertEqual([name for name, _ in licence_texts(dist)], ["odd/COPYRIGHT"])

    def test_pep639_licence_folder_and_on_disk_modules(self):
        with tempfile.TemporaryDirectory() as tmp:
            site, internal = Path(tmp, "site"), Path(tmp, "_internal")
            _fake_dist(site, "disk", {"disk/__init__.py": "", "disk-1.0.dist-info/licenses/AUTHORS": "authors",
                                      "disk/data/AUTHORS": "not a licence"}, licence_files=["AUTHORS"])
            (internal / "disk").mkdir(parents=True)
            (internal / "disk" / "__init__.py").write_text("")
            (dist,) = bundled_distributions(set(), internal, [str(site)])
            self.assertEqual([name for name, _ in licence_texts(dist)], ["disk-1.0.dist-info/licenses/AUTHORS"])


class StaleFileTests(unittest.TestCase):
    """--check: CI compares a fresh render of the build with the file in the repository."""

    @staticmethod
    def _text(*titles):
        sep = "\n\n" + "-" * 72 + "\n"
        return "head" + sep + sep.join(f"{t}\n\n[LICENSE]\n\nlicence" for t in titles) + "\n"

    def test_same_packages_pass_whatever_the_cpython_patch(self):
        old = self._text("CPython 3.11.9", "PyInstaller 6.1 bootloader (starts the bundle)", "numpy 2.4.6 (BSD)")
        new = self._text("CPython 3.11.18", "PyInstaller 6.1 bootloader (starts the bundle)", "numpy 2.4.6 (BSD)")
        self.assertEqual(compare_titles(new, old), ([], []))

    def test_other_versions_warn_and_new_components_fail(self):
        old = self._text("CPython 3.11.9", "PyInstaller 6.1 bootloader (starts the bundle)", "numpy 2.4.6 (BSD)")
        new = self._text("CPython 3.12.1", "PyInstaller 6.2 bootloader (starts the bundle)", "numpy 2.4.7 (BSD)", "tqdm 4.0 (MIT)")
        missing, other = compare_titles(new, old)
        self.assertEqual(missing, ["tqdm 4.0 (MIT)"])
        self.assertEqual(other, [
            "- CPython 3.11", "- PyInstaller 6.1 bootloader (starts the bundle)", "- numpy 2.4.6 (BSD)",
            "+ CPython 3.12", "+ PyInstaller 6.2 bootloader (starts the bundle)", "+ numpy 2.4.7 (BSD)",
        ])
        self.assertEqual(len(compare_titles(new, "")[0]), 4)
        # Spelling of the name and a CPython pre-release do not count as new.
        renamed = self._text("CPython 3.11.0rc1", "PyInstaller 6.1 bootloader (starts the bundle)", "NumPy 2.4.6 (BSD)")
        self.assertEqual(compare_titles(renamed, old), ([], ["- numpy 2.4.6 (BSD)", "+ NumPy 2.4.6 (BSD)"]))

    def test_a_separator_inside_a_licence_text_is_no_block(self):
        sep = "\n\n" + "-" * 72 + "\n"
        text = ("head" + sep + "CPython 3.11.9\n\nlicence" + sep + "numpy 2.4.6 (BSD)\n\n[LICENSE.txt]\n\nfirst part"
                + sep + "Third-party notices\n\nmore" + sep + "tqdm 4.0 (MIT)\n\n[LICENCE]\n\nMIT\n")
        self.assertEqual(block_titles(text), ["CPython 3.11", "numpy 2.4.6 (BSD)", "tqdm 4.0 (MIT)"])
        prefixed = "head" + sep + "legacy v1.0 (MIT)\n\n[LICENSE]\n\nMIT\n"
        self.assertEqual(block_titles(prefixed), ["legacy v1.0 (MIT)"])
        for fake in ("numpy notices\n\n[1] see below", "CPython is used here\n\ntext",
                     "PyInstaller notes\n\nmore", "numpy notices (continued)\n\n[1]\n\ntext", "numpy 1 (x)\n[LICENSE]\n\nno blank line"):
            with self.subTest(fake=fake):
                self.assertEqual(block_titles("head" + sep + fake + sep + "tqdm 4.0 (MIT)\n\n[L]\n\nMIT\n"),
                                 ["tqdm 4.0 (MIT)"])

    def test_the_files_in_the_repository_parse(self):
        for name in ("linux", "windows", "macos"):
            with self.subTest(platform=name):
                titles = block_titles((REPO / "licenses/python" / OUTPUT.format(platform=name)).read_text(encoding="utf-8"))
                self.assertTrue(any(t.startswith("CPython 3.") for t in titles))
                self.assertTrue(any(t.startswith("PyInstaller ") for t in titles))
                self.assertTrue(any(t.startswith("numpy ") for t in titles))


if __name__ == "__main__":
    unittest.main()
