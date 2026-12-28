#!/bin/bash
# Build a minimal, audio-only ffmpeg for the macOS, Linux or Windows bundle.
#
# The prebuilt static ffmpeg we used to download is a full build (~48 MB):
# every video codec, scaler and device. Steno only ever uses ffmpeg to decode
# the import/recording formats below, run a few audio filters (pan, highpass,
# loudnorm, volume, resampling) and write PCM to wav/raw/caf. Building just
# that from source gives a ~3 MB macOS binary with no third-party download in
# the supply chain beyond ffmpeg.org's own release tarball. Linux uses musl
# for a static binary with no distribution-specific shared-library dependency.
# Windows uses mingw-w64 for a static ffmpeg.exe: natively in an MSYS2 UCRT64
# shell (what scripts/download-ollama.sh uses on Windows), or cross-compiled on
# Linux x86_64 with FFMPEG_TARGET=windows-x86_64.
# No external codec, GPL, or nonfree FFmpeg option is enabled; FFmpeg's default
# LGPL licensing applies (check the produced binary's -L output in CI).
#
# If you add an ffmpeg invocation that needs another demuxer, decoder, filter
# or muxer, add it here -- a missing component fails at runtime with
# "Unknown decoder/filter", and scripts/test-ffmpeg-minimal.sh checks the
# formats the app accepts.
#
# Usage: scripts/build-ffmpeg-minimal.sh [output-path]
#   (default: bin/ffmpeg, bin/ffmpeg.exe on Windows)
#   FFMPEG_TARGET=windows-x86_64  cross-compile ffmpeg.exe on Linux x86_64
#                                 (Debian/Ubuntu mingw-w64, msvcrt runtime);
#                                 default build/ffmpeg-windows-x86_64/ffmpeg.exe
#   FFMPEG_TARBALL=<path>         use an already downloaded source tarball
#                                 (still checked against FFMPEG_SHA256)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# FFMPEG_VERSION, FFMPEG_SHA256, FFMPEG_SOURCE_URL
# shellcheck source=ffmpeg-source.sh
. "$SCRIPT_DIR/ffmpeg-source.sh"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
HOST_OS="$(uname -s)"
HOST_ARCH="$(uname -m)"
# TARGET is what the binary runs on: darwin, linux or windows. CROSS_PREFIX is
# set here only, never taken from the environment.
CROSS_PREFIX=""
case "$HOST_OS" in
    # An MSYS2 UCRT64 (preferred, what CI uses) or MINGW64 shell; the plain
    # MSYS environment and Git Bash have no native Windows compiler.
    MINGW64_NT*|UCRT64_NT*)
        case "${MSYSTEM:-}" in
            UCRT64|MINGW64) TARGET="windows" ;;
            *) TARGET="unsupported" ;;
        esac
        ;;
    Linux)
        if [ "${FFMPEG_TARGET:-}" = "windows-x86_64" ]; then
            TARGET="windows"; CROSS_PREFIX="x86_64-w64-mingw32-"
        else
            TARGET="linux"
        fi
        ;;
    Darwin) TARGET="darwin" ;;
    *) TARGET="unsupported" ;;
esac
if [ -n "${FFMPEG_TARGET:-}" ] && [ "$FFMPEG_TARGET" != "windows-x86_64" ]; then
    echo "Unknown FFMPEG_TARGET '$FFMPEG_TARGET' (only windows-x86_64 is supported)" >&2
    exit 1
fi
if [ -n "${FFMPEG_TARGET:-}" ] && [ "$TARGET" != "windows" ]; then
    echo "FFMPEG_TARGET=$FFMPEG_TARGET needs a Linux x86_64 or MSYS2 host (got $HOST_OS)" >&2
    exit 1
fi
if { [ "$TARGET" != "darwin" ] || [ "$HOST_ARCH" != "arm64" ]; } &&
   { [ "$TARGET" != "linux" ] || [ "$HOST_ARCH" != "x86_64" ]; } &&
   { [ "$TARGET" != "windows" ] || [ "$HOST_ARCH" != "x86_64" ]; }; then
    echo "build-ffmpeg-minimal.sh supports macOS arm64, Linux x86_64 and Windows x86_64 (MSYS2 UCRT64/MINGW64 or a Linux cross-compile); got $HOST_OS $HOST_ARCH" >&2
    exit 1
fi

# A cross-build must not replace the host's own bin/ffmpeg and its notices, and
# stenoai.spec bundles everything below bin/, so it goes to build/ instead.
DEFAULT_OUTPUT="$ROOT_DIR/bin/ffmpeg"
if [ "$TARGET" = "windows" ]; then
    DEFAULT_OUTPUT="$ROOT_DIR/bin/ffmpeg.exe"
    if [ -n "$CROSS_PREFIX" ]; then
        DEFAULT_OUTPUT="$ROOT_DIR/build/ffmpeg-windows-x86_64/ffmpeg.exe"
    fi
fi
OUTPUT="${1:-$DEFAULT_OUTPUT}"
# Absolute before the cd below, or a relative path would land in the temp
# source tree and be deleted by the exit trap.
mkdir -p "$(dirname "$OUTPUT")"
OUTPUT="$(cd "$(dirname "$OUTPUT")" && pwd)/$(basename "$OUTPUT")"

if [ "$TARGET" = "linux" ]; then
    for tool in musl-gcc readelf nproc sha256sum; do
        if ! command -v "$tool" >/dev/null; then
            echo "Linux static ffmpeg build requires $tool (install musl-tools/binutils/coreutils)" >&2
            exit 1
        fi
    done
fi
if [ "$TARGET" = "windows" ]; then
    for tool in "${CROSS_PREFIX}gcc" "${CROSS_PREFIX}strip" "${CROSS_PREFIX}objdump" "${CROSS_PREFIX}nm" nproc sha256sum make cmp; do
        if ! command -v "$tool" >/dev/null; then
            echo "Windows ffmpeg build requires $tool (MSYS2 UCRT64: pacman -S mingw-w64-ucrt-x86_64-gcc make diffutils; Linux: gcc-mingw-w64-x86-64)" >&2
            exit 1
        fi
    done
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "=== Building minimal ffmpeg $FFMPEG_VERSION ==="
verify_source() {
    if [ "$HOST_OS" != "Darwin" ]; then
        echo "$FFMPEG_SHA256  $WORK/ffmpeg.tar.xz" | sha256sum -c -
    else
        echo "$FFMPEG_SHA256  $WORK/ffmpeg.tar.xz" | shasum -a 256 -c -
    fi
}
if [ -n "${FFMPEG_TARBALL:-}" ]; then
    cp "$FFMPEG_TARBALL" "$WORK/ffmpeg.tar.xz"
    if ! verify_source; then
        echo "FFMPEG_TARBALL $FFMPEG_TARBALL does not match the pinned ffmpeg $FFMPEG_VERSION checksum" >&2
        exit 1
    fi
else
    # curl retries transport errors itself, but a proxy or upstream error page
    # can arrive as a complete HTTP 200; the pinned checksum is what catches
    # that, so a mismatch gets a fresh download too. Bounded timeouts keep a
    # dead host from hanging the build (same values as the other binary
    # downloads).
    source_ready=false
    for attempt in 1 2 3; do
        if curl --fail --connect-timeout 20 --max-time 300 --retry 3 --retry-delay 2 --retry-all-errors -L \
            "$FFMPEG_SOURCE_URL" -o "$WORK/ffmpeg.tar.xz" &&
            verify_source; then
            source_ready=true
            break
        fi
        echo "ffmpeg $FFMPEG_VERSION source download attempt $attempt/3 failed or did not match the pinned checksum" >&2
        if [ "$attempt" -lt 3 ]; then sleep 2; fi
    done
    if [ "$source_ready" != true ]; then
        echo "Could not download a verified ffmpeg $FFMPEG_VERSION source tarball" >&2
        exit 1
    fi
fi
tar -xJf "$WORK/ffmpeg.tar.xz" -C "$WORK"
cd "$WORK/ffmpeg-$FFMPEG_VERSION"

# Containers the app imports (app/main.js IMPORT_AUDIO_EXTENSIONS) plus the
# raw PCM formats the pipeline round-trips through.
DEMUXERS="wav,w64,aiff,caf,mp3,aac,mov,matroska,ogg,flac,pcm_s16le,pcm_f32le"
# Audio codecs those containers carry, including the less common ones: ADPCM
# WAV (dictation devices), GSM and MP2 WAV (phone and broadcast recordings),
# 8-bit and 64-bit AIFF, AC-3 and AMR (old phones) in mp4/mov, the codecs of
# old QuickTime files (QDesign, MACE, GSM) and Speex in ogg.
# aac_at uses macOS AudioToolbox only.
DECODERS="pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_f64be,pcm_u8,pcm_alaw,pcm_mulaw,mp3,mp3float,aac,alac,flac,opus,vorbis,adpcm_ima_qt,adpcm_ima_wav,adpcm_ms,adpcm_yamaha,gsm_ms,mp2,pcm_s8,ac3,eac3,speex,amrnb,amrwb,qdm2,qdmc,mace3,mace6,gsm"
PARSERS="aac,mpegaudio,opus,vorbis,flac,ac3"
ENCODERS="pcm_s16le,pcm_f32le"
MUXERS="wav,caf,pcm_s16le,pcm_f32le,null"
# Filters invoked explicitly, plus the ones ffmpeg inserts on its own to
# convert formats/rates between them.
FILTERS="pan,highpass,loudnorm,volume,aresample,aformat,anull,atrim,asetpts,abuffer,abuffersink"

PLATFORM_FLAGS=()
FFMPEG_BIN="ffmpeg"
if [ "$TARGET" = "darwin" ]; then
    DECODERS="${DECODERS},aac_at"
    PLATFORM_FLAGS=(--enable-audiotoolbox --extra-cflags=-mmacosx-version-min=13.0 --extra-ldflags=-mmacosx-version-min=13.0)
elif [ "$TARGET" = "windows" ]; then
    # Static ffmpeg.exe: no mingw or libgcc DLL beside it. Native Windows
    # threads (w32threads); the compiler runtime can still pull in winpthreads,
    # which is checked after the build.
    FFMPEG_BIN="ffmpeg.exe"
    PLATFORM_FLAGS=(--target-os=mingw32 --arch=x86_64 --enable-w32threads --extra-ldflags=-static)
    if [ -n "$CROSS_PREFIX" ]; then
        PLATFORM_FLAGS+=(--enable-cross-compile --cross-prefix="$CROSS_PREFIX")
    fi
else
    PLATFORM_FLAGS=(--cc=musl-gcc --extra-ldflags=-static)
fi

./configure \
    --prefix=/opt/stenoai-ffmpeg \
    --disable-everything \
    --disable-autodetect \
    "${PLATFORM_FLAGS[@]}" \
    --disable-network \
    --disable-doc \
    --disable-debug \
    --disable-ffplay \
    --disable-ffprobe \
    --disable-avdevice \
    --disable-swscale \
    --disable-x86asm \
    --enable-small \
    --enable-static \
    --disable-shared \
    --enable-protocol=file,pipe \
    --enable-demuxer="$DEMUXERS" \
    --enable-decoder="$DECODERS" \
    --enable-parser="$PARSERS" \
    --enable-encoder="$ENCODERS" \
    --enable-muxer="$MUXERS" \
    --enable-filter="$FILTERS" \
    >/dev/null

if [ "$HOST_OS" = "Darwin" ]; then
    JOBS="$(sysctl -n hw.ncpu)"
else
    JOBS="$(nproc)"
fi
make -j"$JOBS" "$FFMPEG_BIN" >/dev/null
# A posix-thread mingw gcc (MSYS2's) can pull winpthreads in statically even
# with w32threads; its MIT/BSD notice then has to travel too. Symbols are only
# in the unstripped ffmpeg_g.exe the build leaves beside it.
LINKS_WINPTHREADS=""
if [ "$TARGET" = "windows" ]; then
    # Native MinGW tools print CRLF; strip it before anchoring on line ends.
    ffmpeg_symbols="$("${CROSS_PREFIX}nm" ffmpeg_g.exe | tr -d '\r')"
    if [ -z "$ffmpeg_symbols" ]; then
        echo "ffmpeg_g.exe has no symbols; cannot tell whether winpthreads is linked" >&2
        exit 1
    fi
    # FFmpeg's own compat/w32pthreads.h defines pthread_* names too, so look
    # for symbols only libwinpthread has.
    # A here-string, not a pipe: with pipefail, grep -q closing the pipe early
    # could fail the writer and hide a match.
    if grep -qE ' _*(pthread_create_wrapper|_pthread_key_dest|__xl_f)$' <<<"$ffmpeg_symbols"; then
        LINKS_WINPTHREADS=1
    fi
fi
"${CROSS_PREFIX}strip" "$FFMPEG_BIN"

if [ "$TARGET" = "windows" ]; then
    # Only DLLs that ship with Windows itself may be imported.
    # objdump failing fails the assignment (set -e, pipefail); CRLF stripped.
    pe_headers="$("${CROSS_PREFIX}objdump" -p "$FFMPEG_BIN" | tr -d '\r')"
    imported_dlls="$(sed -n 's/^[[:space:]]*DLL Name: //p' <<<"$pe_headers")"
    if [ -z "$imported_dlls" ]; then
        echo "Could not read the DLL imports of ffmpeg.exe" >&2
        exit 1
    fi
    unexpected_dlls="$(grep -viE '^(kernel32|user32|advapi32|bcrypt|ole32|shell32|ws2_32|msvcrt|ucrtbase|api-ms-win-[a-z0-9-]+)\.dll$' <<<"$imported_dlls" || true)"
    if [ -n "$unexpected_dlls" ]; then
        echo "Windows ffmpeg.exe imports non-system DLLs:" >&2
        echo "$unexpected_dlls" >&2
        exit 1
    fi
fi

if [ "$TARGET" = "linux" ]; then
    # Capture readelf first: inside the `if`, a failing readelf would only
    # look like "no match" and let an uninspected binary through.
    if ! program_headers="$(readelf -l ffmpeg)" || ! dynamic_section="$(readelf -d ffmpeg 2>&1)"; then
        echo "Could not inspect the Linux ffmpeg with readelf" >&2
        exit 1
    fi
    if grep -q INTERP <<<"$program_headers" || grep -q NEEDED <<<"$dynamic_section"; then
        echo "Linux ffmpeg unexpectedly depends on a dynamic loader or shared library" >&2
        exit 1
    fi
fi

mkdir -p "$(dirname "$OUTPUT")"
cp "$FFMPEG_BIN" "$OUTPUT"
chmod +x "$OUTPUT"

# Licence notices travel with the binary (#604): stenoai.spec bundles
# <output dir>/licenses/ as the app's third-party notices. The FFmpeg texts come
# from the same checksum-verified tarball the binary was built from; musl's from
# the toolchain package the Linux binary was statically linked against, and the
# mingw-w64 runtime's from the toolchain the Windows binary was linked against.
LICENSE_DIR="$(dirname "$OUTPUT")/licenses"
# Only the files these scripts write themselves: the output path is the caller's.
rm -f "$LICENSE_DIR/ffmpeg/COPYING.LGPLv2.1" "$LICENSE_DIR/ffmpeg/LICENSE.md" \
    "$LICENSE_DIR/ffmpeg/LICENSE.txt" "$LICENSE_DIR/musl/COPYRIGHT" \
    "$LICENSE_DIR/mingw-w64/COPYING" "$LICENSE_DIR/mingw-w64/COPYING.winpthreads"
mkdir -p "$LICENSE_DIR/ffmpeg"
cp COPYING.LGPLv2.1 LICENSE.md "$LICENSE_DIR/ffmpeg/"
if [ "$TARGET" = "windows" ]; then
    # MSYS2 installs package licences under $MSYSTEM_PREFIX/share/licenses/
    # (/ucrt64 or /mingw64); Debian/Ubuntu keep one copyright file for all of
    # mingw-w64, winpthreads included, in /usr/share/doc.
    MSYS2_LICENSES="${MSYSTEM_PREFIX:-/nonexistent}/share/licenses"
    DEBIAN_MINGW_COPYRIGHT=/usr/share/doc/mingw-w64-x86-64-dev/copyright
    MINGW_NOTICE=""
    WINPTHREADS_NOTICE=""
    if [ -d "$MSYS2_LICENSES" ]; then
        MINGW_NOTICE="$(find "$MSYS2_LICENSES" -name 'COPYING.MinGW-w64-runtime.txt' -print -quit)"
        WINPTHREADS_NOTICE="$(find "$MSYS2_LICENSES" -path '*winpthread*' -name 'COPYING*' -print -quit)"
    elif [ -f "$DEBIAN_MINGW_COPYRIGHT" ]; then
        MINGW_NOTICE="$DEBIAN_MINGW_COPYRIGHT"
        if grep -q 'winpthreads' "$DEBIAN_MINGW_COPYRIGHT"; then
            WINPTHREADS_NOTICE="$DEBIAN_MINGW_COPYRIGHT"
        fi
    fi
    if [ ! -s "$MINGW_NOTICE" ]; then
        echo "mingw-w64 runtime licence notice not found or empty; the static Windows ffmpeg cannot ship without it" >&2
        exit 1
    fi
    if [ -n "$LINKS_WINPTHREADS" ] && [ ! -s "$WINPTHREADS_NOTICE" ]; then
        echo "ffmpeg.exe links winpthreads but its licence notice was not found or is empty" >&2
        exit 1
    fi
    mkdir -p "$LICENSE_DIR/mingw-w64"
    # COPYING goes last: the bundle guard requires it, so a copy interrupted
    # before that cannot pass with the winpthreads notice missing.
    # Shipped whenever available: the symbol check above is a heuristic, and
    # a missing notice is worse than a spare one.
    if [ -s "$WINPTHREADS_NOTICE" ] && [ "$WINPTHREADS_NOTICE" != "$MINGW_NOTICE" ]; then
        cp "$WINPTHREADS_NOTICE" "$LICENSE_DIR/mingw-w64/COPYING.winpthreads"
    fi
    cp "$MINGW_NOTICE" "$LICENSE_DIR/mingw-w64/COPYING"
fi
if [ "$TARGET" = "linux" ]; then
    MUSL_NOTICE=""
    for candidate in /usr/share/doc/musl/copyright /usr/share/doc/musl-dev/copyright /usr/lib/musl/COPYRIGHT; do
        if [ -f "$candidate" ]; then MUSL_NOTICE="$candidate"; break; fi
    done
    if [ -z "$MUSL_NOTICE" ]; then
        echo "musl licence notice not found; the static Linux ffmpeg cannot ship without it" >&2
        exit 1
    fi
    mkdir -p "$LICENSE_DIR/musl"
    cp "$MUSL_NOTICE" "$LICENSE_DIR/musl/COPYRIGHT"
fi
echo "Built $OUTPUT ($(du -h "$OUTPUT" | cut -f1))"
