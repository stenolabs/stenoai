"""Write the source of Electron's FFmpeg as one reproducible archive (#695).

Electron ships Chromium's FFmpeg as libffmpeg.so, ffmpeg.dll or libffmpeg.dylib
(LGPL-2.1-or-later). Its source is Chromium's third_party/ffmpeg at the commit
that Chromium's DEPS pins for the Chromium version of the Electron release in
app/package-lock.json, with the patches Electron applies to it
(patches/ffmpeg in the Electron repository). The build files (BUILD.gn and the
generated configuration under chromium/config) are part of that tree.

    python scripts/electron_ffmpeg_source.py OUT_DIR    write the archive and its .sha256
    python scripts/electron_ffmpeg_source.py --print    print the pinned versions only

git checks the FFmpeg commit, and the tar inside the archive depends only on
those versions and the patches' bytes (their SHA-256 is in its STENO-SOURCE.txt):
the tree in name order and then the added files, the commit's time, no owner, modes 755 or 644. The xz
around it is the same with the same liblzma; the .sha256 is of the tar.xz.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import lzma
import os
import posixpath
import re
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Callable

REPO = Path(__file__).resolve().parent.parent
LOCK = REPO / "app" / "package-lock.json"

ELECTRON_RAW = "https://raw.githubusercontent.com/electron/electron/{commit}/{path}"
# A tag can be moved; the files are read at the commit it names now, which the README records.
ELECTRON_GIT = "https://github.com/electron/electron"
CHROMIUM_DEPS = "https://chromium.googlesource.com/chromium/src/+/refs/tags/{chromium}/DEPS?format=TEXT"
FFMPEG_GIT = "https://chromium.googlesource.com/chromium/third_party/ffmpeg"

_VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")
_CHROMIUM = re.compile(r"'chromium_version':\s*'([^']*)'")
_FFMPEG = re.compile(r"'ffmpeg_revision':\s*'([^']*)'")
_PATCH = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*\.patch$")


def _one(pattern: re.Pattern, text: str, what: str, valid: str) -> str:
    found = sorted(set(pattern.findall(text)))
    if len(found) != 1 or not re.fullmatch(valid, found[0]):
        raise SystemExit(f"Unexpected {what}: {found or 'none'}")
    return found[0]


def electron_version(lock: dict) -> str:
    version = lock.get("packages", {}).get("node_modules/electron", {}).get("version", "")
    if not _VERSION.fullmatch(version):
        raise SystemExit(f"Unexpected Electron version in package-lock.json: {version!r}")
    return version


def chromium_version(electron_deps: str) -> str:
    return _one(_CHROMIUM, electron_deps, "chromium_version in Electron's DEPS", r"[0-9]+(\.[0-9]+){3}")


def ffmpeg_revision(chromium_deps: str) -> str:
    return _one(_FFMPEG, chromium_deps, "ffmpeg_revision in Chromium's DEPS", r"[0-9a-f]{40}")


def patch_names(dot_patches: str) -> list:
    names = [line.strip() for line in dot_patches.splitlines() if line.strip()]
    bad = [name for name in names if not _PATCH.fullmatch(name)]
    if bad or len(set(names)) != len(names):
        raise SystemExit(f"Unexpected patch names in patches/ffmpeg/.patches: {bad or names}")
    return names


def fetch(url: str) -> bytes:
    for attempt in range(4):
        try:
            with urllib.request.urlopen(url, timeout=60) as response:
                return response.read()
        except OSError as error:
            if attempt == 3:
                raise SystemExit(f"Could not fetch {url}: {error}") from error
            time.sleep(2 * (attempt + 1))
    raise AssertionError("unreachable")


def _ls_remote(remote: str, *refs: str) -> str:
    return _git("ls-remote", remote, *refs, cwd=Path(tempfile.gettempdir()), tries=4).decode()


def electron_commit(electron: str, ls_remote: Callable[..., str] = _ls_remote) -> str:
    """The commit the tag v<electron> names; for an annotated tag, the commit it points to."""
    tag = f"refs/tags/v{electron}"
    refs = {}
    for line in ls_remote(ELECTRON_GIT, tag, tag + "^{}").splitlines():
        sha, _, ref = line.partition("\t")
        refs[ref] = sha
    commit = refs.get(tag + "^{}") or refs.get(tag, "")
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise SystemExit(f"{ELECTRON_GIT} has no tag v{electron}")
    return commit


def pins(
    lock: dict, get: Callable[[str], bytes] = fetch, ls_remote: Callable[..., str] = _ls_remote
) -> dict:
    """The versions the archive is made from, and Electron's FFmpeg patches."""
    electron = electron_version(lock)
    commit = electron_commit(electron, ls_remote)
    deps = get(ELECTRON_RAW.format(commit=commit, path="DEPS")).decode("utf-8")
    chromium = chromium_version(deps)
    chromium_deps = base64.b64decode(get(CHROMIUM_DEPS.format(chromium=chromium))).decode("utf-8")
    revision = ffmpeg_revision(chromium_deps)
    order = get(ELECTRON_RAW.format(commit=commit, path="patches/ffmpeg/.patches")).decode("utf-8")
    patches = {
        name: get(ELECTRON_RAW.format(commit=commit, path=f"patches/ffmpeg/{name}"))
        for name in patch_names(order)
    }
    return {
        "electron": electron, "electron_commit": commit, "chromium": chromium, "ffmpeg": revision,
        "order": order, "patches": patches,
    }


# No user or system configuration (tar.umask, attributes, filters) reaches git.
_GIT_ENV = {"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_ATTR_NOSYSTEM": "1"}


def _git(*args: str, cwd: Path, tries: int = 1) -> bytes:
    for attempt in range(tries):
        result = subprocess.run(
            ["git", "-c", "core.attributesFile=" + os.devnull, *args],
            cwd=cwd, capture_output=True, env={**os.environ, **_GIT_ENV},
        )
        if result.returncode == 0:
            return result.stdout
        if attempt + 1 < tries:
            time.sleep(5 * (attempt + 1))
    raise SystemExit(f"git {' '.join(args)} failed: {result.stderr.decode(errors='replace').strip()}")


def ffmpeg_tree(revision: str, work: Path, remote: str = FFMPEG_GIT, tries: int = 4) -> bytes:
    """git archive of that commit, fetched and checked by git itself."""
    _git("init", "-q", str(work), cwd=work.parent)
    _git("fetch", "-q", "--depth", "1", remote, revision, cwd=work, tries=tries)
    fetched = _git("rev-parse", "FETCH_HEAD", cwd=work).decode().strip()
    if fetched != revision:
        raise SystemExit(f"{remote} gave {fetched} for {revision}")
    return _git("archive", "--format=tar", revision, cwd=work)


def _readme(p: dict) -> str:
    order = "\n".join(f"  {name}  {hashlib.sha256(body).hexdigest()}" for name, body in p["patches"].items())
    return (
        f"Source of the FFmpeg library in Electron {p['electron']} (libffmpeg.so, ffmpeg.dll,\n"
        "libffmpeg.dylib), which Steno ships unmodified. Licence: LGPL-2.1-or-later, see\n"
        "COPYING.LGPLv2.1 and LICENSE.md in this folder.\n\n"
        f"Chromium {p['chromium']} pins third_party/ffmpeg at commit\n{p['ffmpeg']}\n"
        f"of {FFMPEG_GIT}; this folder is that tree.\n"
        "Its build files are BUILD.gn, ffmpeg_generated.gni and chromium/config.\n\n"
        "Electron applies the patches in electron-patches/ to this tree, in this order\n"
        f"(electron-patches/.patches, from patches/ffmpeg of Electron v{p['electron']},\n"
        f"commit {p['electron_commit']}),\n"
        f"listed with their SHA-256:\n{order}\n"
    )


def build_archive(p: dict, tree: bytes) -> bytes:
    """One tar.xz: the FFmpeg tree, Electron's patches and a README, all with fixed metadata."""
    prefix = f"electron-{p['electron']}-ffmpeg-{p['ffmpeg'][:12]}"
    source = tarfile.open(fileobj=io.BytesIO(tree))
    members = []
    for member in source.getmembers():
        # The tree has only files and folders; anything else (a link) stops,
        # so nothing in the archive can point outside it.
        name = member.name.rstrip("/")
        if not (member.isfile() or member.isdir()):
            raise SystemExit(f"Unexpected entry in the FFmpeg tree: {member.name}")
        if (name != posixpath.normpath(name) or name.startswith("/") or name.split("/")[0] in ("..", ".")
                or name.split("/")[0] in ("STENO-SOURCE.txt", "electron-patches")):
            raise SystemExit(f"Unexpected path in the FFmpeg tree: {member.name}")
        members.append(member)
    members.sort(key=lambda m: m.name.rstrip("/"))
    mtime = max((m.mtime for m in members), default=0)
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w", format=tarfile.PAX_FORMAT) as tar:

        def add(info: tarfile.TarInfo, data: bytes | None = None) -> None:
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            info.mtime = mtime
            info.pax_headers = {}
            tar.addfile(info, io.BytesIO(data) if data is not None else None)

        root = tarfile.TarInfo(prefix)
        root.type, root.mode = tarfile.DIRTYPE, 0o755
        add(root)
        for member in members:
            data = source.extractfile(member).read() if member.isfile() else None
            info = tarfile.TarInfo(f"{prefix}/{member.name}".rstrip("/"))
            info.type = member.type
            info.mode = 0o755 if member.isdir() or member.mode & 0o111 else 0o644
            info.size = len(data) if data is not None else 0
            add(info, data)
        extra = {"STENO-SOURCE.txt": _readme(p).encode(), "electron-patches/.patches": p["order"].encode()}
        extra.update({f"electron-patches/{name}": body for name, body in p["patches"].items()})
        patches_dir = tarfile.TarInfo(f"{prefix}/electron-patches")
        patches_dir.type, patches_dir.mode = tarfile.DIRTYPE, 0o755
        add(patches_dir)
        for name in sorted(extra):
            info = tarfile.TarInfo(f"{prefix}/{name}")
            info.mode, info.size = 0o644, len(extra[name])
            add(info, extra[name])
    return lzma.compress(out.getvalue(), format=lzma.FORMAT_XZ, preset=9 | lzma.PRESET_EXTREME)


def archive_name(p: dict) -> str:
    return f"steno-electron-{p['electron']}-ffmpeg-source.tar.xz"


def main(argv: list | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("out_dir", nargs="?", type=Path)
    parser.add_argument("--print", action="store_true", help="print the pinned versions only")
    args = parser.parse_args(argv)
    p = pins(json.loads(LOCK.read_text(encoding="utf-8")))
    print(f"Electron {p['electron']}, Chromium {p['chromium']}, FFmpeg {p['ffmpeg']}, {len(p['patches'])} patches")
    if args.print:
        return
    if args.out_dir is None:
        parser.error("give OUT_DIR or --print")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp, "ffmpeg")
        work.mkdir()
        data = build_archive(p, ffmpeg_tree(p["ffmpeg"], work))
    args.out_dir.mkdir(parents=True, exist_ok=True)
    out = args.out_dir / archive_name(p)
    out.write_bytes(data)
    digest = hashlib.sha256(data).hexdigest()
    (args.out_dir / (out.name + ".sha256")).write_text(f"{digest}  {out.name}\n", encoding="utf-8")
    print(f"{out}: {len(data)} bytes, sha256 {digest}")


if __name__ == "__main__":
    sys.exit(main())
