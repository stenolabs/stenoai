import unittest
from pathlib import Path

from scripts.python_licenses import BUILD_TOOL_PACKAGES, reject_build_tool_modules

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


if __name__ == "__main__":
    unittest.main()
