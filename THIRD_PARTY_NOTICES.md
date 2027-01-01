# Third-party software bundled with Steno

The desktop app ships a few native programs, speech samples and fonts next to its own
code. The licence texts of the programs and fonts are bundled under `licenses/` in the app's backend
resources; this file says which component each one covers and where its source comes from.

| Component | Platforms | Licence | Bundled licence text | Source |
| --- | --- | --- | --- | --- |
| FFmpeg 7.1.6, audio-only build | macOS, Linux, Windows | LGPL-2.1-or-later | `licenses/ffmpeg/COPYING.LGPLv2.1`, `licenses/ffmpeg/LICENSE.md` | Unmodified `ffmpeg-7.1.6.tar.xz` from ffmpeg.org (signature checked, SHA-256 pinned in `scripts/ffmpeg-source.sh`), configured by `scripts/build-ffmpeg-minimal.sh` with no GPL or nonfree components. Every GitHub release carries this tarball and the build scripts as `steno-ffmpeg-7.1.6-source.tar` |
| musl libc (statically linked into the Linux FFmpeg) | Linux | MIT | `licenses/musl/COPYRIGHT` | The `musl-dev` package of the build runner |
| mingw-w64 runtime, and winpthreads where linked (statically linked into the Windows FFmpeg) | Windows | ZPL-2.1, MIT, BSD-3-Clause and public domain | `licenses/mingw-w64/COPYING`, `licenses/mingw-w64/COPYING.winpthreads` when MSYS2 ships it separately | The mingw-w64 toolchain of the build (MSYS2 UCRT64 `mingw-w64-ucrt-x86_64-gcc` in CI) |
| Ollama | all | MIT | `licenses/ollama/LICENSE` | https://github.com/ollama/ollama at the tag pinned in `scripts/download-ollama.sh` |
| GNU OpenMP runtime libgomp (in the Ollama archive) | Linux | GPL-3.0-or-later with the GCC Runtime Library Exception 3.1 | `licenses/gcc/COPYING3`, `licenses/gcc/COPYING.RUNTIME` | AlmaLinux 8's own `libgomp` (`/usr/lib64` of Ollama's build image), source RPM `gcc-8.5.0-28.el8_10.alma.1.src.rpm` for Ollama v0.31.1 at https://vault.almalinux.org/8.10/BaseOS/Source/Packages/. The library's debug link names the package; `scripts/download-ollama.sh` reads it and writes it to `licenses/gcc/VERSION` |
| LLVM libc++ with libc++abi, libunwind, libomp and compiler-rt builtins (in the Ollama archive, also copied beside the backend) | Windows | Apache-2.0 WITH LLVM-exception | `licenses/llvm/*-LICENSE.TXT` | https://github.com/llvm/llvm-project at the LLVM tag of the llvm-mingw release in Ollama's release workflow (written to `licenses/llvm/VERSION`) |
| winpthreads (`libwinpthread-1.dll` in the Ollama archive) and the mingw-w64 runtime linked into each of its binaries | Windows | winpthreads: MIT and BSD-3-Clause; the runtime: ZPL-2.1, MIT, BSD-3-Clause and public domain, as listed in its licence file | `licenses/llvm-mingw/COPYING.winpthreads`, `licenses/llvm-mingw/COPYING.MinGW-w64-runtime.txt` | https://github.com/mingw-w64/mingw-w64 at the commit of that llvm-mingw release (written to `licenses/llvm-mingw/VERSION`) |
| metal-cpp (compiled into `libmlx.dylib` in the Ollama archive) | macOS | Apache-2.0 | `licenses/metal-cpp/LICENSE.txt` | https://developer.apple.com/metal/cpp/, the archive MLX's `CMakeLists.txt` names (written to `licenses/metal-cpp/VERSION`) |
| {fmt} (compiled into `libmlx.dylib`) | macOS | MIT | `licenses/fmt/LICENSE` | https://github.com/fmtlib/fmt at the tag in MLX's `CMakeLists.txt` (written to `licenses/fmt/VERSION`) |
| nlohmann/json (compiled into `libmlx.dylib`) | macOS | MIT | `licenses/nlohmann-json/LICENSE.MIT` | https://github.com/nlohmann/json at the release in MLX's `CMakeLists.txt` (written to `licenses/nlohmann-json/VERSION`) |
| llama.cpp and ggml, with nlohmann/json and cpp-httplib (`llama-server`, `libllama*`, `libggml*`, `libmtmd` in the Ollama archive) | all | MIT | `licenses/llama.cpp/LICENSE`, `licenses/llama.cpp/LICENSE-jsonhpp`, `licenses/llama.cpp/LICENSE-cpp-httplib` | https://github.com/ggml-org/llama.cpp at the tag in Ollama's `LLAMA_CPP_VERSION` (written to `licenses/llama.cpp/VERSION`) |
| Vulkan-Hpp (compiled into `libggml-vulkan.so` in the Ollama archive) | Linux | Apache-2.0 or MIT, used under MIT | `licenses/vulkan-hpp/LICENSE.md`, `licenses/vulkan-hpp/LICENSE-MIT` | `vulkan.hpp` from https://github.com/KhronosGroup/Vulkan-Hpp as published in https://github.com/KhronosGroup/Vulkan-Headers, at the `vulkan-sdk-` tag of the Vulkan SDK in Ollama's `Dockerfile` (`VULKANVERSION`, or its `.0` release when that version has no tag of its own; the tag used is written to `licenses/vulkan-hpp/VERSION`) |
| MLX and MLX C (`mlx_metal_v3/` in the Ollama archive), with the code MLX vendors | macOS | MIT; vendored code as listed in its acknowledgements | `licenses/mlx/LICENSE`, `licenses/mlx-c/LICENSE`, `licenses/mlx/ACKNOWLEDGMENTS.md` | https://github.com/ml-explore/mlx and https://github.com/ml-explore/mlx-c at the commits in Ollama's `MLX_VERSION` and `MLX_C_VERSION` (written to `licenses/mlx*/VERSION`) |
| FluidAudio (linked into the speaker detection helper `steno-diarize`) | macOS | Apache-2.0; the code it includes from other projects under the licences in its `ThirdPartyLicenses/` | `licenses/fluidaudio/LICENSE`, `licenses/fluidaudio/ThirdPartyLicenses/` | https://github.com/FluidInference/FluidAudio at the version pinned in `diarize-sidecar/Package.resolved` |
| Silero VAD model weights (`src/data/silero_vad.onnx`, and `src/data/silero_vad_16k.npz` taken from it by `scripts/export_silero_weights.py`) | all | MIT | `licenses/silero-vad/silero_vad.LICENSE` | https://github.com/snakers4/silero-vad, `src/silero_vad/data/silero_vad.onnx` as of v6.2 (unchanged through v6.2.3) |
| Silero VAD v6.2.0 for whisper.cpp (`src/data/ggml-silero-v6.2.0.bin`) | all | MIT | `licenses/silero-vad/silero_vad.LICENSE` | https://github.com/snakers4/silero-vad, converted by the whisper.cpp project: https://huggingface.co/ggml-org/whisper-vad at revision `9ffd54a1e1ee413ddf265af9913beaf518d1639b` |
| Speech samples `src/data/lead_in_*.wav` (one sentence per language) | all | CC-BY-4.0 | https://creativecommons.org/licenses/by/4.0/ | FLEURS, by Google (Conneau et al., 2022), https://huggingface.co/datasets/google/fleurs; from the `dev` split, trimmed to the speech and scaled in volume: de 10128878214126221959, en 10280794863324544626, es 10027710469591428283, fr 10572150933399515603, it 10055650398672901952, nl 6329212200601542666, pt 10777509745863636963, ru 10479628937192443242 |
| Fonts: Ovo (interface and PDF export), Inter and JetBrains Mono (PDF export, Latin subsets) | all | OFL-1.1 | `licenses/fonts/pdfFonts.LICENSE.txt` | Ovo by Sorkin Type Co; `@fontsource-variable/inter` 5.1.0 (https://github.com/rsms/inter); `@fontsource/jetbrains-mono` 5.1.0 (https://github.com/JetBrains/JetBrainsMono) |
| meeting-transcriber, Copyright (c) 2025 pasrom: the voiceprint extraction in the speaker detection helper `steno-diarize` (`diarize-sidecar/Sources/main.swift`), ported from its `FluidDiarizer.swift` and `FluidDiarizer+SortformerEmbeddings.swift`. The voiceprint matching in `src/voiceprint.py` and `src/transcriber.py` follows the method of its `SpeakerMatcher.swift` | all, the helper on macOS | MIT | `licenses/meeting-transcriber/LICENSE` | https://github.com/pasrom/meeting-transcriber at commit 76e942d696d94d36397dea7081ad237d071015ce |
| NVIDIA NeMo, Copyright (c) 2019-2026 NVIDIA CORPORATION & AFFILIATES (the file itself: 2025): the speaker cache and its streaming update in `src/speaker_onnx.py`, translated to NumPy from `SortformerModules` in `nemo/collections/asr/modules/sortformer_modules.py`, with the changes listed in that file | all, used on Linux | Apache-2.0 | `licenses/nemo/LICENSE` | https://github.com/NVIDIA/NeMo at commit df0c0b35b1ac2a5b9771ce1fd758da4124f12bcf |

The Linux and Windows FFmpeg also contain small parts of GCC's own runtime library
(libgcc), GPL-3.0-or-later with the GCC Runtime Library Exception. That exception
allows distributing the compiled program under FFmpeg's own licence.

FFmpeg runs as a separate program; Steno does not link against it. To rebuild the
binary from the same source, run `scripts/build-ffmpeg-minimal.sh` (on Windows in an
MSYS2 UCRT64 shell, or on Linux with `FFMPEG_TARGET=windows-x86_64`).

Not listed here: the Go modules compiled into the `ollama` binary itself. The Python
packages are covered under "Python side of the backend" below. The npm packages the
desktop app ships, with their licence texts, are listed in `THIRD_PARTY_JS.txt` beside
this file (`licenses/` in the source repository). The packages bundled into the Steno
MCP server (the MCP SDK and zod) have their licence texts in `THIRD_PARTY_LICENSES.txt`
beside the server and inside `Steno.mcpb`, written by `app/scripts/build-steno-mcp.mjs`.

llama.cpp also builds in stb_image (MIT or public domain), miniaudio (public domain
or MIT-0) and sheredom's subprocess.h (public domain, Unlicense); their licences sit
in the headers rather than in separate files.

## Python side of the backend

The backend is a PyInstaller bundle of CPython and Python packages. Their licence
texts are in `THIRD_PARTY_PYTHON-<platform>.txt` beside this file (`licenses/python/`
in the source repository), written by `scripts/python_licenses.py` from a built bundle:
CPython 3.11 with the software it incorporates (on Windows also the libraries of the
python.org build and Microsoft's distributable code), the PyInstaller bootloader, and
every bundled package with the licence files it ships.

Some of them are under copyleft licences. They are used unmodified; their source is
available as named:

| Component | Platforms | Licence | Source |
| --- | --- | --- | --- |
| certifi (CA certificate bundle) | all | MPL-2.0 | https://github.com/certifi/python-certifi, the version in the licence file |
| tqdm | all | MPL-2.0 and MIT | https://github.com/tqdm/tqdm, the version in the licence file |
| libgfortran and libquadmath (`numpy.libs`, with OpenBLAS) | Linux | libgfortran: GPL-3.0-or-later with the GCC Runtime Library Exception; libquadmath: LGPL-2.1-or-later | CentOS 7 packages of numpy's manylinux2014 build image. For numpy 2.4.6 they are libgfortran5 8.3.1-2.1.1.el7 (source RPM `gcc-libraries-8.3.1-2.1.1.el7.src.rpm`) and libquadmath 4.8.5-44.el7 (source RPM `gcc-4.8.5-44.el7.src.rpm`), both at https://vault.centos.org/7.9.2009/os/Source/SPackages/ |
| libgomp, GNU OpenMP (`pywhispercpp.libs`) | Linux | GPL-3.0-or-later with the GCC Runtime Library Exception 3.1 | AlmaLinux 8 package of pywhispercpp's manylinux_2_28 build image. For pywhispercpp 1.5.3 it is libgomp of gcc 8.5.0-31.el8_10.alma.1, source RPM `gcc-8.5.0-31.el8_10.alma.1.src.rpm` at https://vault.almalinux.org/8.10/BaseOS/Source/Packages/ |
| PyInstaller bootloader (the program that starts the backend) | all | GPL-2.0-or-later with an exception that allows embedding the compiled bootloader in combinations with other programs and distributing them without restriction coming from it | Folder `bootloader` of https://github.com/pyinstaller/pyinstaller at the tag `v<version>` of the version in the licence file |

PyInstaller's own Python modules are not part of the bundle; `stenoai.spec` fails
the build if they get in.

The wheels take these libraries from the build image and change only the names in
them: auditwheel renames each file and rewrites its SONAME and the references between
them. The new names carry
the first eight hex digits of the original file's SHA-256 (`libgomp-cb35b7ff.so.1.0.0`),
and the packages above are the ones whose library has that prefix. Another numpy or
pywhispercpp version can carry another build; the match then has to be done again.
libquadmath is under the LGPL without the runtime exception; its source is linked here,
not yet attached to the releases.

Not covered yet: hf_xet, jiter and pydantic_core are written in Rust and compile in
crates whose licences their wheels do not ship; the Windows bundle carries Microsoft
Visual C++ runtime files (`msvcp140*.dll`, `vcruntime140*.dll`, `vcomp140*.dll`,
`ucrtbase.dll`, `api-ms-win-*.dll`) from the wheels and the python.org build, which
Microsoft allows to redistribute under its Visual Studio licence terms.

## Electron

The desktop app runs on Electron, which ships Chromium's licences in
`LICENSES.chromium.html` and its own in `LICENSE.electron.txt` beside the app.
`LICENSES.chromium.html` includes FFmpeg, which Electron carries as `libffmpeg.so`, `ffmpeg.dll` or
`libffmpeg.dylib` (LGPL-2.1-or-later). Its source is Chromium's FFmpeg,
https://chromium.googlesource.com/chromium/third_party/ffmpeg, at the revision in the
`DEPS` of the Chromium version of the Electron release in `app/package-lock.json`, with
the patches in `patches/ffmpeg` of that Electron release. For Electron 45.8.3 that is
Chromium 156.0.8078.159 and revision `9db86ce5b5b454dfc96c435f9f0723012980c37f`.
From the next release on, every GitHub release of Steno carries that source with
Electron's patches as `steno-electron-<Electron version>-ffmpeg-source.tar.xz`, made by
`scripts/electron_ffmpeg_source.py`.

## In the Linux packages only

**System libraries.** The app's backend contains the libraries that Python needs from
the Ubuntu 24.04 machine that builds the packages, among them OpenSSL, SQLite, XZ
Utils, zlib, bzip2, libffi, ncurses, libuuid and GCC's libstdc++ and libgcc
(GPL-3.0-or-later with the GCC Runtime Library Exception). The build copies the
copyright file of each one to `licenses/system/<package>/copyright` and the licence
texts these files refer to into `licenses/system/common-licenses/`. A copyright file
covers the whole source package, so it can name the GPL for tools that are not in
Steno. `licenses/system/SOURCES.txt` names the source package and version of each
library and where Ubuntu publishes it.

**AppImage.** The AppImage starts with a small program, the AppImage type 2 runtime. It
comes from electron-builder's AppImage tools (`appimage@1.0.3` of
https://github.com/electron-userland/electron-builder-binaries) and has the other parts
linked in statically. Every GitHub release with an AppImage carries the source of all of
them, with the build scripts, as `steno-appimage-runtime-dd6cebe-source.tar`. The last
four come from the packages of Alpine Linux 3.21; the archive's `README.txt` names the
package versions.

| Component | Licence | Bundled licence text | Source |
| --- | --- | --- | --- |
| AppImage type 2 runtime (Copyright (c) 2004-24 Simon Peter, portions Copyright (c) 2007 Alexander Larsson) | MIT | `licenses/appimage-runtime/type2-runtime.LICENSE` | https://github.com/AppImage/type2-runtime at commit `dd6cebe` |
| libfuse 3.15.0, with the runtime's patch `patches/libfuse/mount.c.diff` | LGPL-2.1-only | `licenses/ffmpeg/COPYING.LGPLv2.1` | https://github.com/libfuse/libfuse/releases/tag/fuse-3.15.0 |
| squashfuse 0.5.2 | BSD-2-Clause | `licenses/appimage-runtime/squashfuse.LICENSE` | https://github.com/vasi/squashfuse |
| Zstandard 1.5.6 | BSD-3-Clause or GPL-2.0, used under BSD-3-Clause | `licenses/appimage-runtime/zstd.LICENSE` | https://github.com/facebook/zstd |
| zlib 1.3.1 | zlib | `licenses/appimage-runtime/zlib.LICENSE` | https://zlib.net |
| mimalloc 2.1.7 | MIT | `licenses/appimage-runtime/mimalloc.LICENSE` | https://github.com/microsoft/mimalloc |
| musl libc 1.2.5 | MIT | `licenses/appimage-runtime/musl.COPYRIGHT` | https://musl.libc.org |

## Speaker models on Linux

Not bundled: Steno downloads them only when asked to, during setup or in Settings.
The exact files are pinned in `src/speaker_onnx.py`.

| Model | Licence | Source |
| --- | --- | --- |
| Nemotron 3 Diarization by NVIDIA, 8-bit ONNX export | OpenMDW-1.1 | https://huggingface.co/onnx-community/Nemotron-3-Diarization-ONNX |
| WeSpeaker ResNet34-LM, trained on VoxCeleb | CC-BY-4.0 | https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM |
