"""Verify that Linux bundles ship the Ollama GPU backends Steno keeps, once each."""

from __future__ import annotations

import argparse
import hashlib
import os
import sys
from pathlib import Path, PurePosixPath
from typing import Iterable, Optional


_GPU_FAMILIES = ("cuda", "rocm", "vulkan")
_GPU_LIBRARY_PREFIXES = {
    "cuda": "libggml-cuda.so",
    "rocm": "libggml-hip.so",
    "vulkan": "libggml-vulkan.so",
}

# GPU families that Steno leaves out of the Linux packages. The CUDA runners need
# NVIDIA's proprietary libraries and add 0.9 GB or more per CUDA version. Ollama
# runs NVIDIA cards through Vulkan instead, or on the CPU without a driver for it.
_LINUX_OMITTED_FAMILIES = ("cuda",)

# File names of CUDA libraries, which no Linux bundle may carry in any folder.
_CUDA_LIBRARY_PREFIXES = ("libggml-cuda", "libcublas", "libcudart")

# The backend a Linux package must ship. It covers NVIDIA, AMD and Intel cards.
_LINUX_REQUIRED_FAMILIES = ("vulkan",)

# Bundled files of at least this size must not exist twice.
_DUPLICATE_MIN_BYTES = 1_000_000


def ollama_gpu_family(relative_path: os.PathLike[str] | str) -> Optional[str]:
    """Return the Ollama GPU family represented by a relative payload path."""
    parts = PurePosixPath(str(relative_path).replace("\\", "/").lower()).parts
    for index in range(len(parts) - 2):
        if parts[index : index + 2] != ("lib", "ollama"):
            continue
        runner_dir = parts[index + 2]
        for family in _GPU_FAMILIES:
            if runner_dir == family or runner_dir.startswith(f"{family}_"):
                return family
    return None


def is_omitted_on_linux(relative_path: os.PathLike[str] | str) -> bool:
    """True for a GPU runner that Steno does not ship in its Linux packages."""
    return ollama_gpu_family(relative_path) in _LINUX_OMITTED_FAMILIES


def should_prune_ollama_gpu_path(
    relative_path: os.PathLike[str] | str,
    *,
    platform: str = sys.platform,
    prune_all: bool = False,
) -> bool:
    """Prune all GPU backends on Windows and only CUDA on Linux.

    ``prune_all`` is the CI-only override (``STENOAI_PRUNE_OLLAMA_GPU=1`` in
    stenoai.spec): GitHub-hosted runners have no GPU, so the e2e bundle leaves
    out the Vulkan runner too. Release builds never set it.
    """
    if ollama_gpu_family(relative_path) is None:
        return False
    if platform == "linux" and is_omitted_on_linux(relative_path):
        return True
    return prune_all or platform == "win32"


def _payload_files(root: Path) -> list[Path]:
    return sorted(
        path
        for path in root.rglob("*")
        if (path.is_file() or path.is_symlink())
        and ollama_gpu_family(path.relative_to(root)) is not None
    )


def _tree_bytes(paths: Iterable[Path]) -> int:
    """Return logical bytes, following valid symlinks like the loader does."""
    return sum(path.stat().st_size for path in paths)


def _all_files(root: Path) -> list[Path]:
    return [path for path in root.rglob("*") if path.is_file()]


def _duplicate_files(root: Path) -> list[tuple[Path, ...]]:
    """Return groups of large regular files with the same content.

    PyInstaller's dependency search once copied Ollama's CUDA libraries to the
    top of the bundle, which added 1.5 GB unnoticed. Symlinks are fine.
    """
    by_size: dict[int, list[Path]] = {}
    for path in _all_files(root):
        if path.is_symlink():
            continue
        size = path.stat().st_size
        if size >= _DUPLICATE_MIN_BYTES:
            by_size.setdefault(size, []).append(path)

    groups: list[tuple[Path, ...]] = []
    for paths in by_size.values():
        if len(paths) < 2:
            continue
        by_digest: dict[str, list[Path]] = {}
        for path in paths:
            digest = hashlib.sha256()
            with path.open("rb") as handle:
                while chunk := handle.read(1024 * 1024):
                    digest.update(chunk)
            by_digest.setdefault(digest.hexdigest(), []).append(path)
        groups.extend(tuple(sorted(same)) for same in by_digest.values() if len(same) > 1)
    return sorted(groups)


def _reject_duplicate_files(bundle_root: Path) -> None:
    groups = _duplicate_files(bundle_root)
    if groups:
        raise ValueError(
            "Bundle contains the same file more than once: "
            + "; ".join(
                " = ".join(path.relative_to(bundle_root).as_posix() for path in group)
                for group in groups
            )
        )


def _payload_problem(path: Path, root: Path) -> Optional[str]:
    try:
        resolved_root = root.resolve(strict=True)
        resolved_path = path.resolve(strict=True)
    except (OSError, RuntimeError):
        return "missing or broken"
    if resolved_root not in resolved_path.parents:
        return "resolves outside the Ollama tree"
    if not resolved_path.is_file():
        return "not a file"
    if resolved_path.stat().st_size == 0:
        return "empty"
    return None


def _verify_source_gpu_payloads(
    source_root: Path,
    *,
    required_families: tuple[str, ...],
) -> tuple[list[Path], set[str]]:
    """Validate the DOWNLOADED Ollama tree's GPU payloads.

    Shared by the release check (payloads must reach the bundle) and the CI
    pruned check (payloads must NOT reach the bundle) so a truncated or
    re-laid-out Ollama download is caught in both lanes.
    """
    if not source_root.is_dir():
        raise FileNotFoundError(f"Ollama source tree not found: {source_root}")

    source_payloads = _payload_files(source_root)
    invalid_source_payloads = [
        f"{path.relative_to(source_root).as_posix()} ({problem})"
        for path in source_payloads
        if (problem := _payload_problem(path, source_root)) is not None
    ]
    if invalid_source_payloads:
        raise FileNotFoundError(
            "Downloaded Ollama GPU payload is invalid: "
            + ", ".join(invalid_source_payloads)
        )

    source_families = {
        family
        for path in source_payloads
        if (family := ollama_gpu_family(path.relative_to(source_root))) is not None
    }
    source_backend_families = {
        family
        for path in source_payloads
        if (family := ollama_gpu_family(path.relative_to(source_root))) is not None
        and path.name.startswith(_GPU_LIBRARY_PREFIXES[family])
    }
    missing_families = sorted(set(required_families) - source_backend_families)
    if missing_families:
        raise FileNotFoundError(
            "Downloaded Ollama tree has no payload for required GPU families: "
            + ", ".join(missing_families)
        )
    return source_payloads, source_families


def _shipped_gpu_payloads(
    source_root: Path,
    *,
    required_families: tuple[str, ...],
) -> tuple[list[Path], set[str]]:
    """Validate the download and return the GPU payloads a Linux package ships.

    Every required family must be in the download, so a new archive layout
    cannot silently remove GPU support.
    """
    downloaded_payloads, _families = _verify_source_gpu_payloads(
        source_root, required_families=required_families
    )
    payloads = [
        path
        for path in downloaded_payloads
        if not is_omitted_on_linux(path.relative_to(source_root))
    ]
    families = {
        family
        for path in payloads
        if (family := ollama_gpu_family(path.relative_to(source_root))) is not None
    }
    return payloads, families


def _reject_stray_gpu_libraries(source_root: Path, bundle_root: Path) -> None:
    """Reject Ollama GPU libraries anywhere outside the bundled Ollama tree.

    A single stray copy is no duplicate when its runner was left out, so the
    duplicate check alone would miss it.
    """
    gpu_names = {path.name for path in _payload_files(source_root)}
    ollama_root = bundle_root / "_internal" / "ollama"
    stray = sorted(
        path.relative_to(bundle_root).as_posix()
        for path in bundle_root.rglob("*")
        if path.name in gpu_names and ollama_root not in path.parents
    )
    if stray:
        raise ValueError(
            "Bundle carries Ollama GPU libraries outside the Ollama tree: " + ", ".join(stray)
        )


def _reject_cuda_libraries(bundle_root: Path) -> None:
    """Reject CUDA libraries by name, wherever they are.

    The runner folders are recognized by their names, so an Ollama release with
    a new layout could otherwise bring CUDA back unnoticed.
    """
    found = sorted(
        path.relative_to(bundle_root).as_posix()
        for path in bundle_root.rglob("*")
        if path.name.lower().startswith(_CUDA_LIBRARY_PREFIXES)
    )
    if found:
        raise ValueError("Bundle carries CUDA libraries: " + ", ".join(found))


def _reject_changed_ollama_layout(
    source_root: Path, target_root: Path, *, gpu_pruned: bool = False
) -> None:
    """Require every shipped Ollama library, its symlinks and an executable binary.

    This includes the CPU runners and shared base libraries next to the GPU
    runner directories, which every backend needs to load.
    """
    invalid: list[str] = []
    changed: list[str] = []
    for path in sorted((source_root / "lib" / "ollama").rglob("*")):
        relative_path = path.relative_to(source_root)
        if should_prune_ollama_gpu_path(relative_path, platform="linux", prune_all=gpu_pruned):
            continue
        target_path = target_root / relative_path
        if path.is_symlink() and not _is_same_link(path, target_path):
            changed.append(relative_path.as_posix())
        elif (path.is_symlink() or path.is_file()) and (
            problem := _payload_problem(target_path, target_root)
        ) is not None:
            invalid.append(f"{relative_path.as_posix()} ({problem})")
    if invalid:
        raise FileNotFoundError(
            "Bundled Ollama libraries are missing or broken: " + ", ".join(invalid)
        )
    if changed:
        raise ValueError(
            "Bundled Ollama symlinks differ from the download: " + ", ".join(changed)
        )
    if not os.access(target_root / "ollama", os.X_OK):
        raise ValueError(f"Bundled Ollama binary is missing or not executable: {target_root / 'ollama'}")


def _is_same_link(source: Path, target: Path) -> bool:
    return target.is_symlink() and os.readlink(source) == os.readlink(target)


def verify_ollama_gpu_pruned(
    source_root: Path,
    bundle_root: Path,
    *,
    required_families: tuple[str, ...] = _LINUX_REQUIRED_FAMILIES,
) -> dict[str, object]:
    """CI counterpart of verify_ollama_gpu_bundle for STENOAI_PRUNE_OLLAMA_GPU=1.

    The download half is identical (the source tree must still carry valid GPU
    payloads, so a broken Ollama archive fails here too); the bundle half is
    inverted: no GPU payload may survive, and the CPU runner must be present
    so the e2e summariser still has something to run on.
    """
    target_root = bundle_root / "_internal" / "ollama"
    if not target_root.is_dir():
        raise FileNotFoundError(f"Bundled Ollama tree not found: {target_root}")

    _source_payloads, shipped_families = _shipped_gpu_payloads(
        source_root, required_families=required_families
    )

    leaked = sorted(
        path.relative_to(target_root).as_posix() for path in _payload_files(target_root)
    )
    if leaked:
        raise FileNotFoundError(
            "Bundled Ollama tree still carries GPU payloads that CI pruning should "
            "have dropped: " + ", ".join(leaked[:10])
            + (f" (+{len(leaked) - 10} more)" if len(leaked) > 10 else "")
        )

    _reject_stray_gpu_libraries(source_root, bundle_root)
    _reject_cuda_libraries(bundle_root)
    _reject_changed_ollama_layout(source_root, target_root, gpu_pruned=True)
    _reject_duplicate_files(bundle_root)

    cpu_runners = [
        path
        for path in _all_files(target_root)
        if path.name.startswith("libggml-cpu") or path.name.startswith("ggml-cpu")
    ]
    if not cpu_runners:
        raise FileNotFoundError(
            "Bundled Ollama tree has no CPU runner (libggml-cpu*): pruning removed too much"
        )

    return {
        "families": tuple(sorted(shipped_families)),
        "pruned_families": tuple(sorted(shipped_families)),
        "cpu_runner_count": len(cpu_runners),
        "ollama_logical_bytes": _tree_bytes(_all_files(target_root)),
        "bundle_logical_bytes": _tree_bytes(_all_files(bundle_root)),
    }


def verify_ollama_gpu_bundle(
    source_root: Path,
    bundle_root: Path,
    *,
    required_families: tuple[str, ...] = _LINUX_REQUIRED_FAMILIES,
) -> dict[str, object]:
    """Require every GPU payload Steno ships on Linux in a PyInstaller bundle.

    The bundle must carry exactly the GPU files of the download without the
    families in _LINUX_OMITTED_FAMILIES, and those must cover every required family.
    """
    target_root = bundle_root / "_internal" / "ollama"
    if not source_root.is_dir():
        raise FileNotFoundError(f"Ollama source tree not found: {source_root}")
    if not target_root.is_dir():
        raise FileNotFoundError(f"Bundled Ollama tree not found: {target_root}")

    source_payloads, shipped_families = _shipped_gpu_payloads(
        source_root, required_families=required_families
    )

    shipped_paths = {path.relative_to(source_root) for path in source_payloads}
    unexpected = sorted(
        path.relative_to(target_root).as_posix()
        for path in _payload_files(target_root)
        if path.relative_to(target_root) not in shipped_paths
    )
    if unexpected:
        raise ValueError(
            "Bundled Ollama tree carries GPU files that Steno does not ship: "
            + ", ".join(unexpected)
        )

    invalid_target_payloads: list[str] = []
    target_payloads: list[Path] = []
    for source_path in source_payloads:
        relative_path = source_path.relative_to(source_root)
        target_path = target_root / relative_path
        if (problem := _payload_problem(target_path, target_root)) is not None:
            invalid_target_payloads.append(f"{relative_path.as_posix()} ({problem})")
            continue
        target_payloads.append(target_path)

    if invalid_target_payloads:
        raise FileNotFoundError(
            "Bundled Ollama GPU payload is incomplete: "
            + ", ".join(invalid_target_payloads)
        )

    _reject_stray_gpu_libraries(source_root, bundle_root)
    _reject_cuda_libraries(bundle_root)
    _reject_changed_ollama_layout(source_root, target_root)
    _reject_duplicate_files(bundle_root)

    return {
        "families": tuple(sorted(shipped_families)),
        "payload_count": len(target_payloads),
        "gpu_logical_bytes": _tree_bytes(target_payloads),
        "ollama_logical_bytes": _tree_bytes(_all_files(target_root)),
        "bundle_logical_bytes": _tree_bytes(_all_files(bundle_root)),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_root", type=Path, help="Downloaded Ollama tree, normally bin/")
    parser.add_argument("bundle_root", type=Path, help="PyInstaller bundle root")
    parser.add_argument(
        "--expect-pruned",
        action="store_true",
        help=(
            "CI mode for a bundle built with STENOAI_PRUNE_OLLAMA_GPU=1: the download "
            "must still carry valid GPU payloads, the bundle must carry none."
        ),
    )
    args = parser.parse_args()

    try:
        if args.expect_pruned:
            result = verify_ollama_gpu_pruned(args.source_root, args.bundle_root)
        else:
            result = verify_ollama_gpu_bundle(args.source_root, args.bundle_root)
    except (OSError, ValueError) as error:
        print(f"verify_ollama_gpu_bundle: FAIL - {error}", file=sys.stderr)
        return 1

    families = ",".join(result["families"])
    if args.expect_pruned:
        print(
            "verify_ollama_gpu_bundle: PASS (pruned) - "
            f"dropped_families={families}; cpu_runners={result['cpu_runner_count']}; "
            f"ollama_logical_bytes={result['ollama_logical_bytes']}; "
            f"bundle_logical_bytes={result['bundle_logical_bytes']}"
        )
        return 0
    print(
        "verify_ollama_gpu_bundle: PASS - "
        f"families={families}; payloads={result['payload_count']}; "
        f"gpu_logical_bytes={result['gpu_logical_bytes']}; "
        f"ollama_logical_bytes={result['ollama_logical_bytes']}; "
        f"bundle_logical_bytes={result['bundle_logical_bytes']}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
