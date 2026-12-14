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
# Windows uses mingw-w64 for a static ffmpeg.exe: natively in an MSYS2 MINGW64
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
# Usage: scripts/build-ffmpeg-minimal.sh [output-path]   (default: bin/ffmpeg)
#   FFMPEG_TARGET=windows-x86_64  cross-compile ffmpeg.exe on Linux x86_64
#   FFMPEG_TARBALL=<path>         use an already downloaded source tarball
#                                 (still checked against FFMPEG_SHA256)

set -euo pipefail

FFMPEG_VERSION="7.1.1"
FFMPEG_SHA256="733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
OUTPUT="${1:-$ROOT_DIR/bin/ffmpeg}"
# Absolute before the cd below, or a relative path would land in the temp
# source tree and be deleted by the exit trap.
mkdir -p "$(dirname "$OUTPUT")"
OUTPUT="$(cd "$(dirname "$OUTPUT")" && pwd)/$(basename "$OUTPUT")"

HOST_OS="$(uname -s)"
HOST_ARCH="$(uname -m)"
# TARGET is what the binary runs on: darwin, linux or windows.
case "$HOST_OS" in
    MINGW64*) TARGET="windows"; CROSS_PREFIX="" ;;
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
if { [ "$TARGET" != "darwin" ] || [ "$HOST_ARCH" != "arm64" ]; } &&
   { [ "$TARGET" != "linux" ] || [ "$HOST_ARCH" != "x86_64" ]; } &&
   { [ "$TARGET" != "windows" ] || [ "$HOST_ARCH" != "x86_64" ]; }; then
    echo "build-ffmpeg-minimal.sh supports macOS arm64, Linux x86_64 and Windows x86_64 (MSYS2 MINGW64 or a Linux cross-compile); got $HOST_OS $HOST_ARCH" >&2
    exit 1
fi
if [ "$TARGET" = "linux" ]; then
    for tool in musl-gcc readelf nproc sha256sum; do
        if ! command -v "$tool" >/dev/null; then
            echo "Linux static ffmpeg build requires $tool (install musl-tools/binutils/coreutils)" >&2
            exit 1
        fi
    done
fi
if [ "$TARGET" = "windows" ]; then
    for tool in "${CROSS_PREFIX}gcc" "${CROSS_PREFIX}strip" "${CROSS_PREFIX}objdump" "${CROSS_PREFIX}nm" nproc sha256sum make; do
        if ! command -v "$tool" >/dev/null; then
            echo "Windows ffmpeg build requires $tool (MSYS2: pacman -S mingw-w64-x86_64-gcc make; Linux: gcc-mingw-w64-x86-64)" >&2
            exit 1
        fi
    done
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "=== Building minimal ffmpeg $FFMPEG_VERSION ==="
if [ -n "${FFMPEG_TARBALL:-}" ]; then
    cp "$FFMPEG_TARBALL" "$WORK/ffmpeg.tar.xz"
else
    curl --fail --retry 3 --retry-delay 2 --retry-all-errors -L \
        "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz" -o "$WORK/ffmpeg.tar.xz"
fi
if [ "$HOST_OS" != "Darwin" ]; then
    echo "$FFMPEG_SHA256  $WORK/ffmpeg.tar.xz" | sha256sum -c -
else
    echo "$FFMPEG_SHA256  $WORK/ffmpeg.tar.xz" | shasum -a 256 -c -
fi
tar -xJf "$WORK/ffmpeg.tar.xz" -C "$WORK"
cd "$WORK/ffmpeg-$FFMPEG_VERSION"

# Containers the app imports (app/main.js IMPORT_AUDIO_EXTENSIONS) plus the
# raw PCM formats the pipeline round-trips through.
DEMUXERS="wav,w64,aiff,caf,mp3,aac,mov,matroska,ogg,flac,pcm_s16le,pcm_f32le"
# Audio codecs those containers carry. aac_at uses macOS AudioToolbox only.
DECODERS="pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_u8,pcm_alaw,pcm_mulaw,mp3,mp3float,aac,alac,flac,opus,vorbis,adpcm_ima_qt"
PARSERS="aac,mpegaudio,opus,vorbis,flac"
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
    # threads (w32threads), so no winpthreads library is linked in.
    FFMPEG_BIN="ffmpeg.exe"
    PLATFORM_FLAGS=(--target-os=mingw32 --arch=x86_64 --enable-w32threads --extra-ldflags=-static)
    if [ -n "$CROSS_PREFIX" ]; then
        PLATFORM_FLAGS+=(--enable-cross-compile --cross-prefix="$CROSS_PREFIX")
    fi
else
    PLATFORM_FLAGS=(--cc=musl-gcc --extra-ldflags=-static)
fi

./configure \
    --prefix="$WORK/out" \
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
    ffmpeg_symbols="$("${CROSS_PREFIX}nm" ffmpeg_g.exe)"
    if [ -z "$ffmpeg_symbols" ]; then
        echo "ffmpeg_g.exe has no symbols; cannot tell whether winpthreads is linked" >&2
        exit 1
    fi
    # FFmpeg's own compat/w32pthreads.h defines pthread_* names too, so look
    # for symbols only libwinpthread has.
    if printf '%s\n' "$ffmpeg_symbols" | grep -qE ' _*(pthread_create_wrapper|_pthread_key_dest|__xl_f)$'; then
        LINKS_WINPTHREADS=1
    fi
fi
"${CROSS_PREFIX:-}strip" "$FFMPEG_BIN"

if [ "$TARGET" = "windows" ]; then
    # Only DLLs that ship with Windows itself may be imported.
    unexpected_dlls="$("${CROSS_PREFIX}objdump" -p "$FFMPEG_BIN" | sed -n 's/^[[:space:]]*DLL Name: //p' |
        grep -viE '^(kernel32|user32|advapi32|bcrypt|ole32|shell32|ws2_32|msvcrt|ucrtbase|api-ms-win-[a-z0-9-]+)\.dll$' || true)"
    if [ -n "$unexpected_dlls" ]; then
        echo "Windows ffmpeg.exe imports non-system DLLs:" >&2
        echo "$unexpected_dlls" >&2
        exit 1
    fi
fi

if [ "$TARGET" = "linux" ]; then
    if readelf -l ffmpeg | grep -q INTERP || readelf -d ffmpeg 2>&1 | grep -q NEEDED; then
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
rm -rf "$LICENSE_DIR/ffmpeg" "$LICENSE_DIR/musl" "$LICENSE_DIR/mingw-w64"
mkdir -p "$LICENSE_DIR/ffmpeg"
cp COPYING.LGPLv2.1 LICENSE.md "$LICENSE_DIR/ffmpeg/"
if [ "$TARGET" = "windows" ]; then
    # MSYS2 installs package licences under /mingw64/share/licenses/<package>/;
    # Debian/Ubuntu keep them in /usr/share/doc.
    MINGW_NOTICE=""
    if [ -d /mingw64/share/licenses ]; then
        MINGW_NOTICE="$(find /mingw64/share/licenses -name 'COPYING.MinGW-w64-runtime.txt' -print -quit)"
    fi
    if [ -z "$MINGW_NOTICE" ]; then
        for candidate in /usr/share/doc/mingw-w64-x86-64-dev/copyright /usr/share/doc/mingw-w64-common/copyright; do
            if [ -f "$candidate" ]; then MINGW_NOTICE="$candidate"; break; fi
        done
    fi
    if [ -z "$MINGW_NOTICE" ]; then
        echo "mingw-w64 runtime licence notice not found; the static Windows ffmpeg cannot ship without it" >&2
        exit 1
    fi
    mkdir -p "$LICENSE_DIR/mingw-w64"
    cp "$MINGW_NOTICE" "$LICENSE_DIR/mingw-w64/COPYING"
    if [ -n "$LINKS_WINPTHREADS" ]; then
        WINPTHREADS_NOTICE=""
        if [ -d /mingw64/share/licenses ]; then
            WINPTHREADS_NOTICE="$(find /mingw64/share/licenses -path '*winpthread*' -name 'COPYING*' -print -quit)"
        fi
        if [ -z "$WINPTHREADS_NOTICE" ]; then
            echo "ffmpeg.exe links winpthreads but its licence notice was not found" >&2
            exit 1
        fi
        cp "$WINPTHREADS_NOTICE" "$LICENSE_DIR/mingw-w64/COPYING.winpthreads"
    fi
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
