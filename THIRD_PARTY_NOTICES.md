# Third-party software bundled with Steno

The desktop app ships a few native programs next to its own code. Their licence
texts are bundled under `licenses/` in the app's backend resources; this file says
which component each one covers and where its source comes from.

| Component | Platforms | Licence | Bundled licence text | Source |
| --- | --- | --- | --- | --- |
| FFmpeg 7.1.1, audio-only build | macOS, Linux, Windows | LGPL-2.1-or-later | `licenses/ffmpeg/COPYING.LGPLv2.1`, `licenses/ffmpeg/LICENSE.md` | Unmodified `ffmpeg-7.1.1.tar.xz` from ffmpeg.org (SHA-256 pinned), configured by `scripts/build-ffmpeg-minimal.sh` with no GPL or nonfree components |
| musl libc (statically linked into the Linux FFmpeg) | Linux | MIT | `licenses/musl/COPYRIGHT` | The `musl-tools` package of the build runner |
| mingw-w64 runtime (statically linked into the Windows FFmpeg) | Windows | ZPL-2.1 and public domain | `licenses/mingw-w64/COPYING` | The mingw-w64 toolchain of the build (MSYS2 `mingw-w64-x86_64-gcc` in CI) |
| Ollama | all | MIT | `licenses/ollama/LICENSE` | https://github.com/ollama/ollama at the tag pinned in `scripts/download-ollama.sh` |

FFmpeg runs as a separate program; Steno does not link against it. To rebuild the
binary from the same source, run `scripts/build-ffmpeg-minimal.sh` (on Windows in an
MSYS2 MINGW64 shell, or on Linux with `FFMPEG_TARGET=windows-x86_64`).

Python and JavaScript dependencies keep the licence metadata of their own
packages; they are not listed here.
