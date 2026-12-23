#!/bin/bash
# Build a minimal, audio-only ffmpeg for the macOS or Linux bundle.
#
# The prebuilt static ffmpeg we used to download is a full build (~48 MB):
# every video codec, scaler and device. Steno only ever uses ffmpeg to decode
# the import/recording formats below, run a few audio filters (pan, highpass,
# loudnorm, volume, resampling) and write PCM to wav/raw/caf. Building just
# that from source gives a ~3 MB macOS binary with no third-party download in
# the supply chain beyond ffmpeg.org's own release tarball. Linux uses musl
# for a static binary with no distribution-specific shared-library dependency.
# No external codec, GPL, or nonfree FFmpeg option is enabled; FFmpeg's default
# LGPL licensing applies (check the produced binary's -L output in CI).
#
# If you add an ffmpeg invocation that needs another demuxer, decoder, filter
# or muxer, add it here -- a missing component fails at runtime with
# "Unknown decoder/filter", and scripts/test-ffmpeg-minimal.sh checks the
# formats the app accepts.
#
# Usage: scripts/build-ffmpeg-minimal.sh [output-path]   (default: bin/ffmpeg)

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
if { [ "$HOST_OS" != "Darwin" ] || [ "$HOST_ARCH" != "arm64" ]; } &&
   { [ "$HOST_OS" != "Linux" ] || [ "$HOST_ARCH" != "x86_64" ]; }; then
    echo "build-ffmpeg-minimal.sh supports macOS arm64 and Linux x86_64 (got $HOST_OS $HOST_ARCH)" >&2
    exit 1
fi
if [ "$HOST_OS" = "Linux" ]; then
    for tool in musl-gcc readelf nproc sha256sum; do
        if ! command -v "$tool" >/dev/null; then
            echo "Linux static ffmpeg build requires $tool (install musl-tools/binutils/coreutils)" >&2
            exit 1
        fi
    done
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "=== Building minimal ffmpeg $FFMPEG_VERSION ==="
verify_source() {
    if [ "$HOST_OS" = "Linux" ]; then
        echo "$FFMPEG_SHA256  $WORK/ffmpeg.tar.xz" | sha256sum -c -
    else
        echo "$FFMPEG_SHA256  $WORK/ffmpeg.tar.xz" | shasum -a 256 -c -
    fi
}
# curl retries transport errors itself, but a proxy or upstream error page can
# arrive as a complete HTTP 200; the pinned checksum is what catches that, so
# a mismatch gets a fresh download too. Bounded timeouts keep a dead host from
# hanging the build (same values as the other binary downloads).
source_ready=false
for attempt in 1 2 3; do
    if curl --fail --connect-timeout 20 --max-time 300 --retry 3 --retry-delay 2 --retry-all-errors -L \
        "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz" -o "$WORK/ffmpeg.tar.xz" &&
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
if [ "$HOST_OS" = "Darwin" ]; then
    DECODERS="${DECODERS},aac_at"
    PLATFORM_FLAGS=(--enable-audiotoolbox --extra-cflags=-mmacosx-version-min=13.0 --extra-ldflags=-mmacosx-version-min=13.0)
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
make -j"$JOBS" ffmpeg >/dev/null
strip ffmpeg

if [ "$HOST_OS" = "Linux" ]; then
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
cp ffmpeg "$OUTPUT"
chmod +x "$OUTPUT"

# Licence notices travel with the binary (#604): stenoai.spec bundles
# <output dir>/licenses/ as the app's third-party notices. The FFmpeg texts come
# from the same checksum-verified tarball the binary was built from; musl's from
# the toolchain package the Linux binary was statically linked against.
LICENSE_DIR="$(dirname "$OUTPUT")/licenses"
# Only the files these scripts write themselves: the output path is the caller's.
rm -f "$LICENSE_DIR/ffmpeg/COPYING.LGPLv2.1" "$LICENSE_DIR/ffmpeg/LICENSE.md" \
    "$LICENSE_DIR/ffmpeg/LICENSE.txt" "$LICENSE_DIR/musl/COPYRIGHT"
mkdir -p "$LICENSE_DIR/ffmpeg"
cp COPYING.LGPLv2.1 LICENSE.md "$LICENSE_DIR/ffmpeg/"
if [ "$HOST_OS" = "Linux" ]; then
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
