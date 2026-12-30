# -*- mode: python ; coding: utf-8 -*-
"""
PyInstaller spec file for StenoAI Python backend.

This bundles the Python backend into a standalone executable that can be
distributed with the Electron app, eliminating the need for users to have
Python installed.

Includes:
- Parakeet TDT v3 for transcription. On Apple Silicon via parakeet-mlx
  (MLX runtime). On Windows / Linux via onnx-asr (ONNX Runtime, CPU).
  Both ship ~50 MB of bundled code; the ~600 MB (MLX fp16) or ~670 MB
  (ONNX int8) weights download on first use.
- whisper.cpp (pywhispercpp) as the user-selectable engine for languages
  Parakeet can't speak (Chinese, Japanese, Korean, Arabic, Hindi, …) and
  for the legacy post-stop batch pipeline.
- Bundled Ollama binary for summarization (~220MB).

No external dependencies required - users only need to download LLM + ASR models.

Usage:
    pip install pyinstaller
    pyinstaller stenoai.spec

The bundled executable will be in dist/stenoai/
"""

import os
import sys
from pathlib import Path
from PyInstaller.utils.hooks import collect_data_files, collect_submodules, collect_dynamic_libs, copy_metadata

# PyInstaller does not consistently put the spec directory on sys.path when
# evaluating a spec on Windows runners. Make the local build guard importable
# explicitly on every platform.
if SPECPATH not in sys.path:
    sys.path.insert(0, SPECPATH)

from scripts.diarize_bundle_guard import require_diarize_sidecar
from scripts.license_bundle_guard import reject_gpl_libraries, require_licenses, require_repo_licenses
from scripts.system_library_licenses import system_library_licenses
from scripts.verify_ollama_gpu_bundle import should_prune_ollama_gpu_path

# Apple Silicon uses parakeet-mlx for ASR; Windows / Linux use onnx-asr via
# ONNX Runtime. The two backends live in src/_parakeet_{mlx,onnx}.py and
# src/parakeet.py dispatches between them at import time. We skip MLX hidden
# imports off-darwin so PyInstaller doesn't blow up trying to find a module
# that isn't installed.
_IS_DARWIN = sys.platform == "darwin"
_IS_WINDOWS = sys.platform == "win32"

# UPX is a binary packer that compresses executables. It's safe on macOS but
# routinely flagged as suspicious by Windows Defender + corporate AVs because
# malware abuses it for the same compression benefits. Leaving it on would
# get the unsigned alpha installer quarantined on download for many users.
# Disable UPX on Windows; the bundle is a few MB larger but actually
# installs. macOS keeps UPX so the DMG stays close to its current size.
_USE_UPX = not _IS_WINDOWS

# Collect all hidden imports
hiddenimports = [
    # whisper.cpp bindings — still used by the post-stop batch pipeline AND
    # as the user-selectable engine for non-European languages (Chinese,
    # Japanese, Korean, Arabic, Hindi, …) that Parakeet can't speak.
    'pywhispercpp',
    'pywhispercpp.model',
    'pywhispercpp.constants',

    # HuggingFace hub (both ASR backends pull weights through this)
    'huggingface_hub',

    # Audio processing. sounddevice is only for `spike-parakeet` on macOS.
    *(['sounddevice'] if _IS_DARWIN else []),
    'soundfile',

    # Ollama client
    'ollama',
    'httpx',

    # Data handling
    'numpy',
    'numpy.core',
    'pydantic',
    'pydantic.fields',
    'pydantic_core',

    # CLI
    'click',

    # Chat attachments: PDF text extraction (src/attachments.py). pypdf
    # imports its codecs and filters lazily, so collect the whole package.
    'pypdf',

    # Date handling
    'dateutil',
    'dateutil.parser',

    # Standard library modules that might be missed
    'json',
    'pathlib',
    'logging',
    'threading',
    'queue',
    'wave',
    'struct',
    'tempfile',
    'shutil',
    'subprocess',
    'platform',
    'multiprocessing',
]

if _IS_DARWIN:
    # Parakeet MLX (ASR) + MLX runtime — Apple Silicon only
    hiddenimports += [
        'parakeet_mlx',
        'parakeet_mlx.audio',
        'parakeet_mlx.tokenizer',
        'parakeet_mlx.attention',
        'parakeet_mlx.cache',
        'mlx',
        'mlx.core',
        'mlx.nn',
        'mlx.utils',
    ]
else:
    # onnx-asr (ASR via ONNX Runtime) — Windows / Linux. The package is laid
    # out so the top-level `onnx_asr` import pulls everything user-facing;
    # collect_submodules below catches the lazily-imported model adapters.
    # ONNX Runtime also runs the Silero VAD model here. macOS runs Silero in
    # numpy instead (src/silero_vad.py) and bundles no onnxruntime at all.
    hiddenimports += [
        'onnx_asr',
        'onnxruntime',
        'onnxruntime.capi',
    ]

# Collect submodules — parakeet-mlx + mlx + huggingface_hub all have
# late-bound imports that PyInstaller's static analysis misses, and a partial
# bundle silently breaks at runtime ("module not found" deep inside model
# load). collect_submodules is the safe sledgehammer.
hiddenimports += collect_submodules('pydantic')
hiddenimports += collect_submodules('pypdf')
# numpy._pyinstaller is numpy's build-time hook; it imports PyInstaller, whose
# GPL-licensed modules would then ship in the archive (#695).
hiddenimports += collect_submodules('numpy', filter=lambda name: not name.startswith('numpy._pyinstaller'))
hiddenimports += collect_submodules('huggingface_hub')

if _IS_DARWIN:
    hiddenimports += collect_submodules('parakeet_mlx')
    hiddenimports += collect_submodules('mlx')
else:
    hiddenimports += collect_submodules('onnx_asr')
    hiddenimports += collect_submodules('onnxruntime')

# Collect data files
datas = []

# Include the src module
datas += [('src', 'src')]

# Include the scripts dir so the spike command can run from the bundle.
# Kept tiny on purpose — the diagnostic spike-parakeet entrypoint reaches
# in here when the user runs `dist/stenoai/stenoai spike-parakeet`.
datas += [('scripts', 'scripts')]

# Collect data files (tokenizers, configs). parakeet-mlx ships tokenizer
# JSON resources that get loaded by path; onnx-asr ships built-in model
# alias configs the same way.
_DATA_PKGS = ['huggingface_hub', 'pywhispercpp']
if _IS_DARWIN:
    _DATA_PKGS += ['parakeet_mlx', 'mlx']
else:
    _DATA_PKGS += ['onnx_asr', 'onnxruntime']
for pkg in _DATA_PKGS:
    try:
        datas += collect_data_files(pkg)
    except Exception:
        pass

# OpenCC ships the Chinese Simplified↔Traditional conversion dictionaries
# (JSON + text) as package data, loaded by path at runtime. Without bundling
# them the s2t/t2s converters raise on init and zh-Hant output silently falls
# back to Simplified. Pure-Python + cross-platform, so this applies to both the
# macOS and Windows bundles (no platform gate). Guarded so a missing/renamed
# package never breaks the build.
try:
    datas += collect_data_files('opencc')
except Exception:
    pass

# Copy package metadata (.dist-info) for packages that read their own version
# via importlib.metadata at import time. onnx_asr/__init__.py does
# `__version__ = importlib.metadata.version("onnx-asr")` on import — without the
# bundled metadata that raises PackageNotFoundError (an ImportError subclass),
# which surfaces as the misleading "onnx-asr is not installed" at first
# transcription. copy_metadata fixes it. huggingface_hub is copied too since the
# onnx-asr [hub] download path leans on it.
# Only needed off-darwin (onnx-asr reads its own version via importlib.metadata
# at import). macOS gets nothing new here so its bundle is unchanged.
_METADATA_PKGS = [] if _IS_DARWIN else ['onnx-asr', 'huggingface_hub']
for pkg in _METADATA_PKGS:
    try:
        datas += copy_metadata(pkg)
    except Exception:
        pass

# Collect dynamic libraries — MLX ships compiled Metal kernels (.metallib)
# and a libmlx dylib. Without collect_dynamic_libs the bundle imports MLX
# but bombs the first time it touches a Metal op. pywhispercpp ships
# libwhisper.dylib via the same mechanism. onnxruntime ships its native
# session DLLs on Windows; PyInstaller's hidden-import / collect-all
# gotcha for onnxruntime is well-documented (microsoft/onnxruntime#25193)
# so we always run collect_dynamic_libs on it off-darwin.
binaries = []
_DYLIB_PKGS = ['pywhispercpp']
if _IS_DARWIN:
    _DYLIB_PKGS += ['mlx', 'parakeet_mlx']
else:
    _DYLIB_PKGS += ['onnxruntime']
for pkg in _DYLIB_PKGS:
    try:
        binaries += collect_dynamic_libs(pkg)
    except Exception:
        pass

# Bundle Ollama binary and libraries. Linux keeps the Vulkan backend,
# Windows prunes all of them for installer limits, and macOS uses its separate Metal runner layout.
# Walk bin/ recursively — Ollama for Windows ships its runner libs under
# lib/ollama/ that must be preserved relative to ollama.exe.
# Ollama's Windows bundle ships GPU runner libs under lib/ollama/. As of
# v0.31.1 that's lib/ollama/{cuda_v12,cuda_v13,vulkan} (rocm is a separate
# archive). They're NVIDIA-/discrete-GPU-only and add multiple GB
# (each cuda_v*/ggml-cuda.dll is ~1.6 GB) — dead weight on the CPU-only path:
# transcription is ONNX-CPU, and the bundled Ollama summarises on the CPU
# runner (ggml-cpu-*.dll / ggml-base.dll, which we keep). Skipping them keeps
# the Windows bundle small enough for the NSIS installer to build (makensis
# can't mmap a multi-GB app .7z). GPU acceleration for NVIDIA users is a
# tracked follow-up (separate build/pack). Linux keeps vulkan, which runs on
# NVIDIA, AMD and Intel cards, and leaves out cuda_v*: 0.9 GB or more each, with
# NVIDIA's proprietary libraries, for little speed over Vulkan. macOS remains a
# no-op because Metal is built into its binary + mlx_metal_v3/ runner.

# On darwin and Linux, Ollama's runner tree is routed into a COLLECT-stage TOC
# (`ollama_datas`) instead of `Analysis.binaries`. This is load-bearing, not a
# style choice - DO NOT "simplify" it back into binaries/Analysis(datas=...):
#   Both Ollama and the pip `mlx` package ship their OWN, ABI-INCOMPATIBLE build
#   of `libmlx.dylib`. Ollama's copies live beside `libmlxc.dylib` in
#   `mlx_metal_v*/` with an `@loader_path` rpath, so each one resolves
#   `@rpath/libmlx.dylib` to its own co-located sibling. If these files go
#   through Analysis's binary-dependency walk, PyInstaller rewrites their
#   LC_RPATHs and dedups `libmlx.dylib` by basename onto ONE shared file at
#   `_internal/libmlx.dylib` (the pip build), so every MLX-tagged Ollama model
#   call dies at runtime with a missing-symbol error (mlx::core::astype). And
#   putting them in `Analysis(datas=...)` doesn't help: PyInstaller 6.x
#   content-sniffs each `datas` entry and silently reclassifies anything that
#   looks like a binary back into `binaries`, re-triggering the same rewrite.
#   Only raw COLLECT-stage TOC entries are copied verbatim (shutil.copyfile, no
#   dependency analysis, no rpath rewrite, no re-signing), preserving Ollama's
#   self-contained runner exactly as shipped. COLLECT still chmods 0o755 any
#   DATA entry whose source has the exec bit, so the ollama binary + dylibs stay
#   executable. Windows keeps the old `binaries` path (no libmlx collision there
#   - the GPU runner libs are pruned above and there's no pip-mlx build).
#   On Linux the same dependency walk would put second copies of Ollama's
#   libraries into `_internal/`. The Linux archive also contains soname
#   symlinks. COLLECT copies a DATA entry's target, so they are added as SYMLINK
#   entries, or each link would become another full copy.
ollama_datas: list[tuple[str, str, str]] = []
ollama_bin_dir = os.path.join(SPECPATH, 'bin')
# CI-only: GitHub-hosted runners have no GPU, so the e2e bundle leaves out the
# Linux package's vulkan runner too. e2e.yml sets this for its Linux bundle and
# verifies the result with `verify_ollama_gpu_bundle.py --expect-pruned`. Release workflows
# (build-linux.yml / build-release.yml) never set it, so shipped bundles keep
# their GPU backends. Windows prunes unconditionally (above).
_PRUNE_OLLAMA_GPU_FOR_CI = os.environ.get('STENOAI_PRUNE_OLLAMA_GPU') == '1'
required_diarize_sidecar = require_diarize_sidecar(
    Path(ollama_bin_dir) / 'steno-diarize',
    platform=sys.platform,
)
if _IS_DARWIN and not (
    os.path.isfile(os.path.join(ollama_bin_dir, 'steno-audio-encode'))
    and os.access(os.path.join(ollama_bin_dir, 'steno-audio-encode'), os.X_OK)
):
    raise SystemExit('Build the native transfer helper with scripts/build-audio-helper.sh first.')
if os.path.exists(ollama_bin_dir):
    for root, _dirs, files in os.walk(ollama_bin_dir):
        for filename in files:
            # Electron ships this Windows observer as a top-level resource.
            # It is not part of Ollama or the Python CLI bundle.
            if _IS_WINDOWS and filename in {"mic-monitor.exe", "mic-monitor.obj", "mic-monitor.pdb"}:
                continue
            filepath = os.path.join(root, filename)
            rel = os.path.relpath(filepath, ollama_bin_dir)
            rel_fs = rel.replace(os.sep, '/').lower()
            if rel_fs.startswith('licenses/'):
                continue  # third-party notices, bundled as data below (#604)
            if should_prune_ollama_gpu_path(
                rel_fs, platform=sys.platform, prune_all=_PRUNE_OLLAMA_GPU_FOR_CI
            ):
                continue  # Windows: all; Linux: CUDA, all under STENOAI_PRUNE_OLLAMA_GPU=1
            if _IS_DARWIN and rel_fs.startswith('mlx_metal_v4/'):
                # Ollama ships two MLX runners: v3 (macOS 14+) and v4 (macOS
                # 26.2+, Metal 4 shaders), preferring v4 when the OS allows.
                # v3 runs every macOS we support (14.4+) and measured the same
                # NVFP4 speed as v4 on an M3 Max (106 tok/s both), so v4's
                # ~170 MB is left out. Revisit if M5-class GPUs show a real gap.
                continue
            rel_dir = os.path.dirname(rel)
            base = os.path.basename(filename).lower()
            if base == 'steno-audio-encode':
                if _IS_DARWIN:
                    binaries.append((filepath, '.'))
                continue
            if base in ('ffmpeg', 'ffmpeg.exe'):
                # Put ffmpeg at the root of the bundle for easy PATH access
                binaries.append((filepath, '.'))
            elif (
                base == 'steno-diarize'
                and _IS_DARWIN
                and required_diarize_sidecar is not None
            ):
                # macOS-only Swift/CoreML diarization sidecar (built by
                # scripts/build-diarize-sidecar.sh). It follows ffmpeg into
                # PyInstaller's _internal directory, which the runtime
                # resolver probes. The guard above intentionally fails a
                # macOS build when this required release artifact is absent.
                binaries.append((filepath, '.'))
            elif not _IS_WINDOWS:
                # COLLECT DATA TOC 3-tuple: (dest_path_including_filename,
                # abs_src_path, 'DATA'). Everything lives under ollama/,
                # preserving subdirs like mlx_metal_v*/ or lib/ollama/vulkan/.
                dest_name = os.path.join('ollama', rel) if rel_dir else os.path.join('ollama', filename)
                if not _IS_DARWIN and os.path.islink(filepath):
                    ollama_datas.append((dest_name, os.readlink(filepath), 'SYMLINK'))
                else:
                    ollama_datas.append((dest_name, filepath, 'DATA'))
            else:
                # Windows: unchanged - everything else lives under ollama/
                # (preserving subdirs like lib/ollama/).
                dest = 'ollama' if not rel_dir else os.path.join('ollama', rel_dir)
                binaries.append((filepath, dest))

# The licences of CPython and the bundled Python packages, written per
# platform by scripts/python_licenses.py (#695).
from scripts.python_licenses import python_licence_datas
datas += python_licence_datas(Path(SPECPATH))

# Third-party notices (#604): the licences scripts/download-ollama.sh and
# scripts/build-ffmpeg-minimal.sh put beside the bundled binaries, plus the
# summary that says which component each one covers.
datas += [(os.path.join(SPECPATH, 'THIRD_PARTY_NOTICES.md'), 'licenses')]
# The licence texts of the npm packages electron-builder ships (#695), generated
# by `npm run licenses:js` in app/ and kept in step by a node test.
require_repo_licenses(Path(SPECPATH))
datas += [(os.path.join(SPECPATH, 'licenses', 'THIRD_PARTY_JS.txt'), 'licenses')]
# The fonts are inside the renderer's bundle; their licence travels here.
datas += [(os.path.join(SPECPATH, 'app', 'renderer', 'src', 'lib', 'pdfFonts.LICENSE.txt'), 'licenses/fonts')]
# The Silero VAD weights live in src/data/ with their licence beside them (#695).
datas += [(os.path.join(SPECPATH, 'src', 'data', 'silero_vad.LICENSE'), 'licenses/silero-vad')]
if sys.platform == 'linux':
    # The program at the start of the AppImage file, which electron-builder adds.
    datas += [(os.path.join(SPECPATH, 'licenses', 'appimage-runtime'), 'licenses/appimage-runtime')]
# Code taken over from other projects into Steno's sources (#695): their
# licences, checked in under licenses/.
from scripts.license_bundle_guard import ported_code_license_datas
datas += ported_code_license_datas(Path(SPECPATH))
_license_dir = os.path.join(ollama_bin_dir, 'licenses')
require_licenses(Path(ollama_bin_dir))
if os.path.isdir(_license_dir):
    for root, _dirs, files in os.walk(_license_dir):
        for filename in files:
            rel_dir = os.path.relpath(root, ollama_bin_dir)
            datas.append((os.path.join(root, filename), rel_dir))

block_cipher = None

a = Analysis(
    ['simple_recorder.py'],
    pathex=[],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    # macOS runs Silero VAD in numpy; keep onnxruntime (~60 MB) out even if
    # something imports it transitively.
    excludes=(['onnxruntime', 'onnx_asr'] if _IS_DARWIN else []) + (
        # Only for typing at a Python prompt, and on Linux it brings GNU
        # Readline (GPL-3.0-or-later) into the bundle.
        ['readline'] if sys.platform == 'linux' else []
    ) + [
        # Exclude PyTorch and related heavy packages (not needed with whisper.cpp)
        'torch',
        'torchvision',
        'torchaudio',
        'tensorflow',
        'keras',
        'transformers',
        # parakeet-mlx's only librosa call (filters.mel) is served by the
        # numpy shim in src/_mel.py; librosa would otherwise pull ~170 MB of
        # numba/llvmlite/scipy/scikit-learn into the bundle.
        'librosa',
        'numba',
        'llvmlite',
        'scipy',
        'sklearn',
        # Exclude other unnecessary packages
        'matplotlib',
        'PIL',
        'tkinter',
        'PyQt5',
        'PyQt6',
        'PySide2',
        'PySide6',
        'IPython',
        'jupyter',
        'notebook',
        'sphinx',
        'pytest',
        # `unittest` is kept in the bundle now — parakeet-mlx (via librosa /
        # scipy) lazy-imports it during from_pretrained; excluding it makes
        # model loading fail with "No module named 'unittest'".
        # openai-whisper (PyTorch) is excluded — we use parakeet for live and
        # whisper.cpp (via pywhispercpp) for batch, neither needs the
        # PyTorch-based reference implementation.
        'whisper',
        'tiktoken',
        'tiktoken_ext',
    ],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

if sys.platform == 'linux':
    reject_gpl_libraries(name for name, _path, _type in a.binaries + ollama_datas)
    a.datas += [
        (dest, source, 'DATA')
        for source, dest in system_library_licenses(
            (path for _name, path, _type in a.binaries), Path(workpath)
        )
    ]

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='stenoai',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=_USE_UPX,
    console=True,  # Keep console for CLI usage
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    # Ollama's runner tree, verbatim (darwin and Linux; empty list on Windows, so
    # this is an unconditional no-op there). See the ollama_datas rationale
    # above for why these MUST bypass Analysis and land at the COLLECT stage.
    ollama_datas,
    strip=False,
    upx=_USE_UPX,
    upx_exclude=[],
    name='stenoai',
)

# No build tool's Python code in the archive (#695): PyInstaller's own modules
# are GPL-2.0-or-later, only its bootloader may ship with other programs.
from scripts.python_licenses import reject_build_tool_modules
reject_build_tool_modules(a.pure)
