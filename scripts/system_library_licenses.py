"""Licence texts of the system libraries that PyInstaller bundles on Linux (#695).

PyInstaller copies the libraries Python needs, such as OpenSSL, from the machine
that builds the package. On Debian and Ubuntu, which the release is built on,
every package has its licence in /usr/share/doc/<package>/copyright.
"""

import os
import re
import shutil
import subprocess
from collections.abc import Iterable
from pathlib import Path

_SYSTEM_DIRS = ("/lib/", "/lib64/", "/usr/lib/", "/usr/lib64/")
_DOC = Path("/usr/share/doc")
# A copyright file names the full text of the GPL and the like by its path here.
_COMMON = Path("/usr/share/common-licenses")
_COMMON_REFERENCE = re.compile(re.escape(str(_COMMON)) + r"/([A-Za-z0-9.+-]*[A-Za-z0-9+])")


def _query(*args: str) -> str:
    return subprocess.run(
        ["dpkg-query", *args], capture_output=True, text=True, check=False, env={**os.environ, "LC_ALL": "C"}
    ).stdout


def _owner(path: Path) -> str:
    """Name of the package the library belongs to, empty if there is none."""
    # /lib is a link to /usr/lib, and the package database knows either name.
    names = {str(path), str(path.resolve())}
    names |= {n.removeprefix("/usr") for n in names} | {f"/usr{n}" for n in names if not n.startswith("/usr")}
    for line in _query("-S", *sorted(names)).splitlines():
        packages, _, _file = line.partition(": ")
        # "diversion by <package> from" and "local diversion to"
        if "diversion " not in packages:
            return packages.split(",")[0]
    return ""


def _gap(problem: str) -> None:
    """A gap must not get into a release, but need not stop a build on a developer's machine."""
    if os.environ.get("CI"):
        raise SystemExit(f"{problem} A release needs its licence.")
    print(f"WARNING: {problem} The bundle lacks its licence.")


def system_library_licenses(paths: Iterable[str], work_dir: Path) -> list[tuple[str, str]]:
    """(source, path in the bundle) of each licence text for the libraries in ``paths``.

    With them goes SOURCES.txt, written to ``work_dir``, which names the source of
    each package. Libraries outside the system's directories come from Python
    packages and are left out.
    """
    libraries = sorted({path for path in paths if path.startswith(_SYSTEM_DIRS)})
    if not libraries:
        return []
    if shutil.which("dpkg-query") is None:
        _gap("Without dpkg, the packages of the system libraries are unknown.")
        return []

    packages = set()
    for library in libraries:
        package = _owner(Path(library))
        if not package:
            _gap(f"No package owns {library}.")
        else:
            packages.add(package)

    texts = {}
    sources = []
    for package in sorted(packages):
        name = package.split(":")[0]
        source = _DOC / name / "copyright"
        if not source.is_file():
            _gap(f"{name} has no {source}.")
            continue
        texts[f"licenses/system/{name}/copyright"] = source
        for common in _COMMON_REFERENCE.findall(source.read_text(encoding="utf-8", errors="replace")):
            if (_COMMON / common).is_file():
                texts[f"licenses/system/common-licenses/{common}"] = _COMMON / common
            else:
                _gap(f"{source} refers to {_COMMON / common}, which is missing.")
        fields = _query("-W", "-f", "${source:Package} ${source:Version}", package).split()
        if len(fields) != 2:
            _gap(f"dpkg-query names no source package and version for {package}.")
            continue
        origin, version = fields
        sources.append(f"{name}: {origin} {version}\n    https://launchpad.net/ubuntu/+source/{origin}/{version}\n")

    listing = work_dir / "SOURCES.txt"
    listing.write_text(
        "The Ubuntu source package of each system library in Steno, with its version:\n\n" + "".join(sources),
        encoding="utf-8",
    )
    texts["licenses/system/SOURCES.txt"] = listing
    return [(str(source.resolve()), dest) for dest, source in texts.items()]
