"""Build-time guard for the licence texts of the bundled native binaries (#604)."""

import sys
from pathlib import Path

# What scripts/build-ffmpeg-minimal.sh, scripts/download-ollama.sh and
# scripts/build-diarize-sidecar.sh write to
# bin/licenses/ for each binary on each platform.
_OLLAMA = (
    "ollama/LICENSE",
    # llama.cpp and ggml inside the Ollama archive (#695)
    "llama.cpp/LICENSE",
    "llama.cpp/LICENSE-jsonhpp",
    "llama.cpp/LICENSE-cpp-httplib",
)
_OLLAMA_MAC = (*_OLLAMA, "mlx/LICENSE", "mlx-c/LICENSE")
# Vulkan-Hpp inside libggml-vulkan.so, which only the Linux bundle keeps
_OLLAMA_LINUX = (*_OLLAMA, "vulkan-hpp/LICENSE.md", "vulkan-hpp/LICENSE-MIT")
_FFMPEG_SOURCE_BUILD = ("ffmpeg/COPYING.LGPLv2.1", "ffmpeg/LICENSE.md")
REQUIRED_LICENSES = {
    "darwin": {
        "ffmpeg": _FFMPEG_SOURCE_BUILD,
        "ollama": _OLLAMA_MAC,
        # written by scripts/build-diarize-sidecar.sh; a trailing "/" names a
        # directory that must hold at least one non-empty text
        "steno-diarize": ("fluidaudio/LICENSE", "fluidaudio/ThirdPartyLicenses/"),
    },
    "linux": {"ffmpeg": (*_FFMPEG_SOURCE_BUILD, "musl/COPYRIGHT"), "ollama": _OLLAMA_LINUX},
    # COPYING.winpthreads only exists with some toolchains;
    # build-ffmpeg-minimal.sh checks when it is needed.
    "win32": {"ffmpeg.exe": (*_FFMPEG_SOURCE_BUILD, "mingw-w64/COPYING"), "ollama.exe": _OLLAMA},
}

_SCRIPT = {"steno-diarize": "scripts/build-diarize-sidecar.sh"}

# Licence texts checked into the repository and bundled on every platform:
# path below the repository root, and the command that writes it.
REPO_LICENSES = {
    # the npm packages electron-builder copies into the app (#695)
    "licenses/THIRD_PARTY_JS.txt": "npm run licenses:js (in app/)",
}


def _present(path: Path, *, directory: bool) -> bool:
    if directory:
        # Hidden files such as .DS_Store are no licence texts.
        return path.is_dir() and any(
            p.is_file() and not p.name.startswith(".") and p.stat().st_size > 0 for p in path.rglob("*")
        )
    return path.is_file() and path.stat().st_size > 0


def require_licenses(bin_dir: Path, *, platform: str = sys.platform) -> None:
    """Fail when a binary in ``bin_dir`` lacks one of its licence texts.

    An interrupted download or build can leave some of them missing or empty.
    """
    for binary, texts in REQUIRED_LICENSES.get(platform, {}).items():
        if not (bin_dir / binary).is_file():
            continue
        for text in texts:
            path = bin_dir / "licenses" / text
            if not _present(path, directory=text.endswith("/")):
                raise SystemExit(
                    f"bin/{binary} cannot be bundled: bin/licenses/{text} is missing or empty. "
                    f"Run {_SCRIPT.get(binary, 'scripts/download-ollama.sh')} again."
                )


def require_repo_licenses(repo_root: Path) -> None:
    """Fail when a licence text that the repository carries is missing or empty."""
    for text, command in REPO_LICENSES.items():
        if not _present(repo_root / text, directory=False):
            raise SystemExit(f"{text} is missing or empty and cannot be bundled. Run {command}.")
