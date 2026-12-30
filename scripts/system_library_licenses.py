"""Licence texts of the system libraries that PyInstaller bundles on Linux (#695).

PyInstaller copies the libraries Python needs, such as OpenSSL, from the machine
that builds the package. On Debian and Ubuntu, which the release is built on,
every package has its licence in /usr/share/doc/<package>/copyright.
"""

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


def _owner(path: Path) -> str:
    """Name of the package the library belongs to."""
    # /lib is a link to /usr/lib, and the package database knows either name.
    names = {str(path), str(path.resolve())}
    names |= {n.removeprefix("/usr") for n in names} | {f"/usr{n}" for n in names if not n.startswith("/usr")}
    result = subprocess.run(["dpkg-query", "-S", *sorted(names)], capture_output=True, text=True, check=False)
    for line in result.stdout.splitlines():
        packages, _, _file = line.partition(": ")
        if not line.startswith("diversion by"):
            return packages.split(",")[0].split(":")[0]
    raise SystemExit(f"{path} would be bundled, but no package owns it, so its licence is unknown.")


def system_library_licenses(paths: Iterable[str]) -> list[tuple[str, str]]:
    """(source, path in the bundle) of each licence text for the libraries in ``paths``.

    Libraries outside the system's directories come from Python packages and are
    left out. So is everything on a system without dpkg, which no release is
    built on.
    """
    libraries = sorted({path for path in paths if path.startswith(_SYSTEM_DIRS)})
    if not libraries:
        return []
    if shutil.which("dpkg-query") is None:
        print("WARNING: no dpkg here, so the bundle lacks the licences of its system libraries.")
        return []

    texts = {}
    for package in sorted({_owner(Path(library)) for library in libraries}):
        source = _DOC / package / "copyright"
        if not source.is_file():
            raise SystemExit(f"{package} is bundled, but {source} is missing.")
        texts[f"licenses/system/{package}/copyright"] = source
        for name in _COMMON_REFERENCE.findall(source.read_text(encoding="utf-8", errors="replace")):
            if (_COMMON / name).is_file():
                texts[f"licenses/system/common-licenses/{name}"] = _COMMON / name
    return [(str(source.resolve()), dest) for dest, source in texts.items()]
