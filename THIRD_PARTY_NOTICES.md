# Third-party software bundled with Steno

The desktop app ships a few native programs next to its own code. Their licence
texts are bundled under `licenses/` in the app's backend resources; this file says
which component each one covers and where its source comes from.

| Component | Platforms | Licence | Bundled licence text | Source |
| --- | --- | --- | --- | --- |
| FFmpeg 7.1.1, audio-only build | macOS, Linux | LGPL-2.1-or-later | `licenses/ffmpeg/COPYING.LGPLv2.1`, `licenses/ffmpeg/LICENSE.md` | Unmodified `ffmpeg-7.1.1.tar.xz` from ffmpeg.org (SHA-256 pinned), configured by `scripts/build-ffmpeg-minimal.sh` with no GPL or nonfree components |
| musl libc (statically linked into the Linux FFmpeg) | Linux | MIT | `licenses/musl/COPYRIGHT` | The `musl-dev` package of the build runner |
| FFmpeg, BtbN static build | Windows | GPL-3.0-or-later (GPL build) | `licenses/ffmpeg/LICENSE.txt` | https://github.com/BtbN/FFmpeg-Builds, downloaded by `scripts/download-ollama.sh` |
| Ollama | all | MIT | `licenses/ollama/LICENSE` | https://github.com/ollama/ollama at the tag pinned in `scripts/download-ollama.sh` |

FFmpeg runs as a separate program; Steno does not link against it. To rebuild the
macOS or Linux binary from the same source, run `scripts/build-ffmpeg-minimal.sh`.

Not listed here: the libraries inside the Ollama archive (such as llama.cpp and
ggml, MLX on macOS and the NVIDIA CUDA runtime on Linux), the FluidAudio package
in the macOS speaker detection helper, the Silero VAD model weights, and the Python
and JavaScript dependencies.
