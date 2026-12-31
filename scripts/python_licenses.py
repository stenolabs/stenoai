"""Licences of the Python side of the backend bundle (#695).

Used by stenoai.spec at build time; free of PyInstaller imports so the tests
can load it anywhere.
"""

import argparse
import importlib.metadata
import os
import platform as platform_module
import re
import sys
import tempfile
from pathlib import Path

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


# The same tools by distribution name, for the licence file.
BUILD_TOOL_DISTRIBUTIONS = {
    "pyinstaller",
    "pyinstaller-hooks-contrib",
    "altgraph",
    "macholib",
    "pefile",
    "pywin32-ctypes",
}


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


# --- The licence file of the bundled Python packages -----------------------
#
#   python scripts/python_licenses.py dist/stenoai --platform linux
#
# run in the environment the bundle was built from (it needs PyInstaller to
# read the archive, and the installed packages' metadata). --site points at
# other site-packages, for a bundle built elsewhere.

OUTPUT = "THIRD_PARTY_PYTHON-{platform}.txt"


def python_licence_datas(repo_root: Path, *, platform: str = sys.platform) -> list:
    """PyInstaller datas for this platform's THIRD_PARTY_PYTHON file; fails when it is missing."""
    name = {"darwin": "macos", "win32": "windows"}.get(platform, "linux")
    path = repo_root / "licenses" / "python" / OUTPUT.format(platform=name)
    if not path.is_file() or path.stat().st_size == 0:
        raise SystemExit(
            f"{path.relative_to(repo_root)} is missing or empty: it holds the licences of the "
            "Python side of the bundle. Write it with scripts/python_licenses.py."
        )
    return [(str(path), "licenses")]


_NOT_TEXT = {".py", ".pyc", ".pyi", ".so", ".pyd", ".dll", ".dylib", ".json", ".png", ".h", ".c", ".js", ".html"}
_LICENSE_NAME = re.compile(r"(licen[cs]e|copying|notice|thirdpartynotices)", re.IGNORECASE)


def bundled_names(dist_dir: Path) -> tuple:
    """The module names in a onedir bundle's archive, and its _internal/ folder."""
    from PyInstaller.archive.readers import CArchiveReader, ZlibArchiveReader

    exe = next(p for p in (dist_dir / "stenoai", dist_dir / "stenoai.exe") if p.is_file())
    modules = set()
    archive = CArchiveReader(str(exe))
    for name, entry in archive.toc.items():
        if entry[-1] != "z":
            continue
        with tempfile.TemporaryDirectory() as tmp:
            pyz = Path(tmp) / "pyz"
            pyz.write_bytes(archive.extract(name))
            modules.update(ZlibArchiveReader(str(pyz)).toc)
    return modules, dist_dir / "_internal"


def _module_name(parts) -> str:
    """numpy/linalg/__init__.py -> numpy.linalg; six.py -> six; anything else -> ''."""
    if not parts or not parts[-1].endswith((".py", ".pyc")):
        return ""
    stem = parts[-1].rsplit(".", 1)[0]
    names = list(parts[:-1]) + ([] if stem == "__init__" else [stem])
    return ".".join(names)


def bundled_distributions(modules: set, internal: Path, paths=None) -> list:
    """The installed distributions with a module in the archive or a file in _internal/.

    A file counts when it sits under _internal/ at the path it has in
    site-packages (extension modules, .libs folders, data). Matching on whole
    module names and paths keeps namespace packages apart: an installed
    opentelemetry-sdk does not count because opentelemetry-api's modules are
    bundled.
    """
    found = {}
    for dist in importlib.metadata.distributions(**({"path": paths} if paths else {})):
        name = dist.metadata["Name"]
        if not name:
            continue  # a stray, empty .dist-info folder
        if re.sub(r"[-_.]+", "-", name).lower() in BUILD_TOOL_DISTRIBUTIONS:
            continue
        for f in dist.files or []:
            parts = f.parts
            if not parts or parts[0] in ("..", "bin") or parts[0].endswith((".dist-info", ".egg-info")):
                continue
            module = _module_name(parts)
            # A module in the archive, or any file (also .py) on disk in _internal/.
            if (module and module in modules) or internal.joinpath(*parts).is_file():
                found.setdefault(name.lower(), dist)
                break
    return [found[k] for k in sorted(found)]


def licence_texts(dist) -> list:
    """The licence files a distribution ships: those its metadata names, and any LICENSE/COPYING/NOTICE."""
    declared = [name.replace("\\", "/") for name in (dist.metadata.get_all("License-File") or [])]
    texts = []
    for f in sorted(dist.files or [], key=str):
        # PEP 639: everything under .dist-info/licenses/ is a licence file.
        pep639 = len(f.parts) > 2 and f.parts[0].endswith(".dist-info") and f.parts[1] == "licenses"
        # License-File is relative to the project; wheels copy it into .dist-info,
        # flat or under licenses/. Match it there by name, or elsewhere by its full path.
        rel = str(f).replace("\\", "/")
        in_dist_info = f.parts[0].endswith(".dist-info")
        named = any(rel == d or (in_dist_info and f.name == d.rsplit("/", 1)[-1]) for d in declared)
        if not (pep639 or _LICENSE_NAME.search(f.name) or named):
            continue
        if any(p in ("tests", "test", "testing", "_tests") for p in f.parts):
            continue
        if f.suffix.lower() in _NOT_TEXT:
            continue
        path = Path(dist.locate_file(f))
        if path.is_file():
            text = path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n").strip()
            if text:
                texts.append((str(f), text))
    return texts


_LICENCE_DIR = Path(__file__).resolve().parent.parent / "licenses" / "python"

# Per platform: CPython's own licence files, and the native code that wheels
# bundle without shipping its licence. Paths are relative to licenses/python/.
PLATFORMS = {
    "linux": {
        "cpython": ("cpython-LICENSE.txt", "cpython-incorporated.rst"),
        "extra": (
            ("whisper.cpp and ggml (libwhisper, libggml* in pywhispercpp.libs)", ("whisper.cpp-LICENSE",)),
            (
                "GNU OpenMP runtime libgomp (pywhispercpp.libs), GPL-3.0-or-later with the GCC Runtime Library Exception 3.1",
                ("gcc-COPYING.RUNTIME", "gcc-COPYING3"),
            ),
        ),
    },
    "windows": {
        # The python.org Windows build's LICENSE.txt also covers the libraries
        # it ships (OpenSSL, libffi, SQLite, bzip2, xz, zlib, Tcl/Tk) and the
        # Microsoft distributable code.
        "cpython": ("cpython-windows-LICENSE.txt", "cpython-incorporated.rst"),
        "extra": (("whisper.cpp and ggml (whisper*.dll, ggml*.dll)", ("whisper.cpp-LICENSE",)),),
    },
    "macos": {
        "cpython": ("cpython-LICENSE.txt", "cpython-incorporated.rst"),
        "extra": (
            ("whisper.cpp and ggml (libwhisper*.dylib, libggml*.dylib)", ("whisper.cpp-LICENSE",)),
            ("ncurses 5.9 (libncursesw.5.dylib of the python.org macOS build)", ("ncurses-5.9.txt",)),
        ),
    },
}


def _read(name: str) -> str:
    return (_LICENCE_DIR / name).read_text(encoding="utf-8").replace("\r\n", "\n").strip()


def render(dists, *, platform: str, python_version: str, bootloader: tuple) -> str:
    config = PLATFORMS[platform]
    head = "\n".join([
        f"Python side of Steno's backend bundle ({platform})",
        "",
        "The backend is a PyInstaller bundle of CPython and the Python packages below.",
        "Each block names a component and holds its licence texts. Written by",
        "scripts/python_licenses.py from a built bundle; see THIRD_PARTY_NOTICES.md.",
    ])
    blocks = [f"CPython {python_version}\n\n" + "\n\n".join(_read(n) for n in config["cpython"])]
    blocks.append(f"PyInstaller {bootloader[0]} bootloader (starts the bundle)\n\n{bootloader[1]}")
    for title, names in config["extra"]:
        blocks.append(title + "\n\n" + "\n\n".join(_read(n) for n in names))
    for dist in dists:
        meta = dist.metadata
        licence = meta.get("License-Expression") or ((meta.get("License") or "").splitlines() or [""])[0]
        texts = licence_texts(dist)
        if not texts:
            raise SystemExit(f"{meta['Name']} {dist.version} is bundled but ships no licence file")
        body = "\n\n".join(f"[{name}]\n\n{text}" for name, text in texts)
        blocks.append(f"{meta['Name']} {dist.version} ({licence[:80] or 'see below'})\n\n{body}")
    return head + _SEPARATOR + _SEPARATOR.join(blocks) + "\n"


_SEPARATOR = "\n\n" + "-" * 72 + "\n"


_EXTRA_TITLES = {title for config in PLATFORMS.values() for title, _ in config["extra"]}
# The fixed titles render() writes, and the head of a package block: "<name> <version> (<licence>)"
# followed by the first "[<licence file>]".
_FIXED_TITLE = re.compile(r"CPython \d+\.\d+\.\d+\S*|PyInstaller \S+ bootloader \(starts the bundle\)")
_PACKAGE_HEAD = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]* [vV]?\d\S* \([^\n]+\)\n\n\[[^\n]+\]\n\n")


def _is_block(piece: str) -> bool:
    """Whether text after a separator starts a block that render() wrote.

    A licence text can contain the separator itself; what follows it there does
    not have the exact head of a block.
    """
    title = piece.split("\n", 1)[0]
    if not piece.startswith(title + "\n\n"):
        return False
    return bool(_FIXED_TITLE.fullmatch(title)) or title in _EXTRA_TITLES or bool(_PACKAGE_HEAD.match(piece))


def block_titles(text: str) -> list:
    """The first line of every block; CPython's without the patch version, which follows the runner."""
    titles = [block.split("\n", 1)[0] for block in text.split(_SEPARATOR)[1:] if _is_block(block)]
    return [re.sub(r"^(CPython \d+\.\d+)\.\d+\S*", r"\1", title) for title in titles]


def compare_titles(current: str, written: str) -> tuple:
    """(blocks of the build that the file lacks entirely, lines for every other difference).

    A component the file does not name at all has no licence text in the release, so
    the check fails on it. Another version of a listed component only warns, since
    requirements.txt has version ranges and the licence rarely changes with them.
    """
    new, old = block_titles(current), block_titles(written)

    def name(title):
        # PEP 503: PyYAML and pyyaml, typing_extensions and typing-extensions are one package.
        return re.sub(r"[-_.]+", "-", title.split(" ", 1)[0]).lower()

    listed = {name(t) for t in old}
    missing = [t for t in new if name(t) not in listed]
    other = [f"- {t}" for t in old if t not in new] + [f"+ {t}" for t in new if t not in old and t not in missing]
    return missing, other


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Write licenses/python/THIRD_PARTY_PYTHON-<platform>.txt")
    parser.add_argument("dist_dir", type=Path, help="the built bundle, dist/stenoai")
    parser.add_argument("--platform", choices=sorted(PLATFORMS),
                        default={"darwin": "macos", "win32": "windows"}.get(sys.platform, "linux"))
    parser.add_argument("--site", action="append", help="site-packages of the bundle's build, if not this one")
    parser.add_argument("--python-version", default=platform_module.python_version())
    parser.add_argument("--check", action="store_true",
                        help="compare the bundle with the file in the repository instead of writing it")
    args = parser.parse_args(argv)

    modules, internal = bundled_names(args.dist_dir)
    dists = bundled_distributions(modules, internal, args.site)
    # The bootloader belongs to the PyInstaller of the bundle's build.
    if args.site:
        pyi = next(iter(importlib.metadata.distributions(name="pyinstaller", path=args.site)), None)
        if pyi is None:
            raise SystemExit(f"No PyInstaller in {args.site}: its bootloader is part of the bundle")
    else:
        pyi = importlib.metadata.distribution("pyinstaller")
    copying = next(f for f in pyi.files if f.name.upper().startswith("COPYING"))
    bootloader = (
        pyi.version,
        Path(pyi.locate_file(copying)).read_text(encoding="utf-8").replace("\r\n", "\n").strip(),
    )
    out = _LICENCE_DIR / OUTPUT.format(platform=args.platform)
    # Render first: a package without a licence stops before the old file is touched.
    text = render(dists, platform=args.platform, python_version=args.python_version, bootloader=bootloader)
    if args.check:
        missing, other = compare_titles(text, out.read_text(encoding="utf-8") if out.is_file() else "")
        ci = bool(os.environ.get("GITHUB_ACTIONS"))
        if missing:
            if ci:
                print(f"::error::{out.name} lacks components this build bundles; see this step's log")
            print(f"{out.name} has no licence for these components of the bundle:")
            print("\n".join(missing))
        if other:
            if ci:
                print(f"::warning::{out.name} differs from this build; see this step's log")
            print(f"{out.name} differs from this bundle in versions or packages it no longer has"
                  " (- in the file only, + in the bundle only):")
            print("\n".join(other))
        if missing or other:
            print("Write it again with scripts/python_licenses.py from this build.")
            return 1 if missing else 0
        print(f"{out.name} matches this bundle: {len(dists)} packages")
        return 0
    with open(out, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    print(f"{out}: CPython {args.python_version}, {len(dists)} packages")
    return 0


if __name__ == "__main__":
    sys.exit(main())
