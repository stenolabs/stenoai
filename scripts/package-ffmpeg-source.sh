#!/bin/bash
# Package the corresponding source of the FFmpeg binary Steno bundles, for the
# GitHub release (LGPL-2.1 section 4: the source is offered from the same
# place as the program). The archive holds ffmpeg.org's release tarball,
# unmodified and checksum-verified, and the scripts that configure and build
# it on macOS, Linux and Windows.
#
# Usage: scripts/package-ffmpeg-source.sh <output-dir>
#   FFMPEG_TARBALL=<path>  use an already downloaded tarball (still verified)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ffmpeg-source.sh
. "$SCRIPT_DIR/ffmpeg-source.sh"

OUT_DIR="${1:?usage: package-ffmpeg-source.sh <output-dir>}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
NAME="steno-ffmpeg-$FFMPEG_VERSION-source"
mkdir -p "$WORK/$NAME"

TARBALL="$WORK/$NAME/ffmpeg-$FFMPEG_VERSION.tar.xz"
verify_source() {
    if command -v sha256sum >/dev/null; then
        echo "$FFMPEG_SHA256  $TARBALL" | sha256sum -c -
    else
        echo "$FFMPEG_SHA256  $TARBALL" | shasum -a 256 -c -
    fi
}
if [ -n "${FFMPEG_TARBALL:-}" ]; then
    cp "$FFMPEG_TARBALL" "$TARBALL"
    verify_source
else
    # This runs after the signed build: bounded, and with a fresh download on a
    # checksum mismatch, as in build-ffmpeg-minimal.sh.
    for attempt in 1 2 3; do
        if curl --fail --connect-timeout 20 --max-time 300 --retry 3 --retry-delay 2 --retry-all-errors -L \
            "$FFMPEG_SOURCE_URL" -o "$TARBALL" && verify_source; then
            break
        fi
        if [ "$attempt" = 3 ]; then
            echo "Could not download a verified ffmpeg $FFMPEG_VERSION source tarball" >&2
            exit 1
        fi
        sleep 2
    done
fi
echo "$FFMPEG_SHA256  ffmpeg-$FFMPEG_VERSION.tar.xz" > "$WORK/$NAME/SHA256SUMS"
cp "$SCRIPT_DIR/build-ffmpeg-minimal.sh" "$SCRIPT_DIR/ffmpeg-source.sh" "$WORK/$NAME/"
cat > "$WORK/$NAME/README.txt" <<README
Steno bundles a minimal, audio-only build of FFmpeg $FFMPEG_VERSION on macOS,
Linux and Windows. FFmpeg is licensed under the GNU Lesser General Public
License, version 2.1 or later; no GPL or nonfree component is enabled.

This archive is the corresponding source of that binary:

  ffmpeg-$FFMPEG_VERSION.tar.xz   the unmodified release from ffmpeg.org
                              (SHA-256 in SHA256SUMS)
  build-ffmpeg-minimal.sh     configures and builds it, per platform
  ffmpeg-source.sh            the version and checksum it builds

To rebuild, keep these files in one directory and run
  FFMPEG_TARBALL=ffmpeg-$FFMPEG_VERSION.tar.xz ./build-ffmpeg-minimal.sh ffmpeg
on macOS (arm64) or Linux (x86_64, needs musl-tools). For Windows, run it
in an MSYS2 UCRT64 shell with mingw-w64-ucrt-x86_64-gcc, make and diffutils,
with ffmpeg.exe as the output, or on Linux with FFMPEG_TARGET=windows-x86_64
and the mingw-w64 cross compiler. The licence texts are in the tarball.
README
tar -C "$WORK" -cf "$OUT_DIR/$NAME.tar" "$NAME"
echo "$OUT_DIR/$NAME.tar"
