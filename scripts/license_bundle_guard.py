"""Build-time guard for the licence texts of the bundled native binaries (#604)."""

import sys
from pathlib import Path

# What scripts/build-ffmpeg-minimal.sh and scripts/download-ollama.sh write to
# bin/licenses/ for each binary on each platform.
_OLLAMA = ("ollama/LICENSE",)
_FFMPEG_SOURCE_BUILD = ("ffmpeg/COPYING.LGPLv2.1", "ffmpeg/LICENSE.md")
REQUIRED_LICENSES = {
    "darwin": {"ffmpeg": _FFMPEG_SOURCE_BUILD, "ollama": _OLLAMA},
    "linux": {"ffmpeg": (*_FFMPEG_SOURCE_BUILD, "musl/COPYRIGHT"), "ollama": _OLLAMA},
    # COPYING.winpthreads only exists with some toolchains;
    # build-ffmpeg-minimal.sh checks when it is needed.
    "win32": {"ffmpeg.exe": (*_FFMPEG_SOURCE_BUILD, "mingw-w64/COPYING"), "ollama.exe": _OLLAMA},
}


def require_licenses(bin_dir: Path, *, platform: str = sys.platform) -> None:
    """Fail when a binary in ``bin_dir`` lacks one of its licence texts.

    An interrupted download or build can leave some of them missing or empty.
    """
    for binary, texts in REQUIRED_LICENSES.get(platform, {}).items():
        if not (bin_dir / binary).is_file():
            continue
        for text in texts:
            path = bin_dir / "licenses" / text
            if not path.is_file() or path.stat().st_size == 0:
                raise SystemExit(
                    f"bin/{binary} cannot be bundled: bin/licenses/{text} is missing or empty. "
                    "Run scripts/download-ollama.sh again."
                )
