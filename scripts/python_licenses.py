"""Licences of the Python side of the backend bundle (#695).

Used by stenoai.spec at build time; free of PyInstaller imports so the tests
can load it anywhere.
"""

import sys

# Build tools whose Python code must never end up in the bundle's archive.
# PyInstaller's modules are GPL-2.0-or-later; only its bootloader carries the
# exception that allows shipping it with other programs.
BUILD_TOOL_PACKAGES = (
    "PyInstaller",
    "altgraph",
    "_pyinstaller_hooks_contrib",
    "macholib",
    "pefile",
    "ordlookup",  # part of pefile
    "win32ctypes",  # pywin32-ctypes, PyInstaller's helper on Windows
)


def reject_build_tool_modules(pure_toc) -> None:
    """Fail the build when Analysis put a build tool's module into the archive.

    numpy ships a PyInstaller hook as numpy._pyinstaller.hook-numpy; collecting
    all of numpy's submodules once pulled it in, and with it PyInstaller itself.
    """
    found = sorted(
        {entry[0] for entry in pure_toc if entry[0].split(".")[0] in BUILD_TOOL_PACKAGES}
    )
    if found:
        raise SystemExit(
            "Build tool modules would ship in the bundle: " + ", ".join(found[:10])
            + (" ..." if len(found) > 10 else "")
            + ". Find what imports them (often a *._pyinstaller hook) and leave it out."
        )


if __name__ == "__main__":
    sys.exit("This module is used by stenoai.spec.")
