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
| Speech samples `src/data/lead_in_*.wav` (one sentence per language) | all | CC-BY-4.0 | https://creativecommons.org/licenses/by/4.0/ | FLEURS, by Google (Conneau et al., 2022), https://huggingface.co/datasets/google/fleurs; from the `dev` split, trimmed to the speech and scaled in volume: de 10128878214126221959, en 10280794863324544626, es 10027710469591428283, fr 10572150933399515603, it 10055650398672901952, nl 6329212200601542666, pt 10777509745863636963, ru 10479628937192443242 |
| Fonts: Ovo (interface and PDF export), Inter and JetBrains Mono (PDF export, Latin subsets) | all | OFL-1.1 | `licenses/fonts/pdfFonts.LICENSE.txt` | Ovo by Sorkin Type Co; `@fontsource-variable/inter` 5.1.0 (https://github.com/rsms/inter); `@fontsource/jetbrains-mono` 5.1.0 (https://github.com/JetBrains/JetBrainsMono) |

The Linux and Windows FFmpeg also contain small parts of GCC's own runtime library
(libgcc), GPL-3.0-or-later with the GCC Runtime Library Exception. That exception
allows distributing the compiled program under FFmpeg's own licence.

FFmpeg runs as a separate program; Steno does not link against it. To rebuild the
binary from the same source, run `scripts/build-ffmpeg-minimal.sh` (on Windows in an
MSYS2 UCRT64 shell, or on Linux with `FFMPEG_TARGET=windows-x86_64`).

Not listed here: the libraries inside the Ollama archive (such as llama.cpp and
ggml, MLX on macOS and the NVIDIA CUDA runtime on Linux), the FluidAudio package
in the macOS speaker detection helper, the Silero VAD model weights, and the Python
and JavaScript dependencies.

## Speaker models on Linux

Not bundled: Steno downloads them only when asked to, during setup or in Settings.
The exact files are pinned in `src/speaker_onnx.py`.

| Model | Licence | Source |
| --- | --- | --- |
| Nemotron 3 Diarization by NVIDIA, 8-bit ONNX export | OpenMDW-1.1 | https://huggingface.co/onnx-community/Nemotron-3-Diarization-ONNX |
| WeSpeaker ResNet34-LM, trained on VoxCeleb | CC-BY-4.0 | https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM |
