#!/bin/bash
# Package the source of the runtime at the start of Steno's AppImage, for the
# GitHub release. The runtime has libfuse linked in statically (LGPL-2.1
# section 6), so the release offers what is needed to change libfuse and link
# the runtime again. After an update of electron-builder's AppImage tools,
# check the versions here, in THIRD_PARTY_NOTICES.md and in build-linux.yml.
#
# Usage: scripts/package-appimage-runtime-source.sh <output-dir>

set -euo pipefail

RUNTIME_COMMIT=dd6cebedcbddde9c82f89b011e8e1d40b6e43868
FUSE_VERSION=3.15.0
SQUASHFUSE_VERSION=0.5.2

OUT_DIR="${1:?usage: package-appimage-runtime-source.sh <output-dir>}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
NAME="steno-appimage-runtime-${RUNTIME_COMMIT:0:7}-source"
mkdir -p "$WORK/$NAME"
cd "$WORK/$NAME"

fetch() {  # url, file, sha256
    local attempt
    for attempt in 1 2 3; do
        if curl --fail --connect-timeout 20 --max-time 120 -L "$1" -o "$2" \
            && echo "$3  $2" | sha256sum -c -; then
            echo "$3  $2" >> SHA256SUMS
            return
        fi
        sleep 2
    done
    echo "Could not download a verified $2" >&2
    exit 1
}
fetch "https://github.com/AppImage/type2-runtime/archive/$RUNTIME_COMMIT.tar.gz" \
    type2-runtime.tar.gz f5fec23be76e50e2445ed2d018bac49b367490fc483c62c4637e99ec705d27ba
fetch "https://github.com/libfuse/libfuse/releases/download/fuse-$FUSE_VERSION/fuse-$FUSE_VERSION.tar.xz" \
    "fuse-$FUSE_VERSION.tar.xz" 70589cfd5e1cff7ccd6ac91c86c01be340b227285c5e200baa284e401eea2ca0
fetch "https://github.com/vasi/squashfuse/archive/$SQUASHFUSE_VERSION.tar.gz" \
    "squashfuse-$SQUASHFUSE_VERSION.tar.gz" db0238c5981dabbd80ee09ae15387f390091668ca060a7bc38047912491443d3

cat > README.txt <<README
Steno's AppImage starts with the AppImage type 2 runtime, a small program that
mounts the rest of the file. electron-builder provides it as a finished binary.
libfuse $FUSE_VERSION is linked into it statically. The library is licensed under the
GNU Lesser General Public License, version 2.1, whose text is in its tarball.

  type2-runtime.tar.gz        the runtime at commit $RUNTIME_COMMIT,
                              with its patch for libfuse and its build scripts
  fuse-$FUSE_VERSION.tar.xz          libfuse, before the patch
  squashfuse-$SQUASHFUSE_VERSION.tar.gz     squashfuse

To build a runtime, for example with a changed libfuse, unpack type2-runtime.tar.gz
and follow its BUILD.md. The build runs in Alpine Linux 3.21, whose packages provide
zstd, zlib, mimalloc and musl. scripts/common/install-dependencies.sh fetches libfuse
and squashfuse by the checksums in SHA256SUMS; have it use your copy instead.

To put your runtime into a Steno AppImage, replace the first bytes of the file. Their
number is what ./stenoAI-linux-<version>-x86_64.AppImage --appimage-offset prints:

  tail -c +\$((OFFSET + 1)) Steno.AppImage > payload.squashfs
  cat your-runtime payload.squashfs > Steno-changed.AppImage
  chmod +x Steno-changed.AppImage
README
tar -C "$WORK" -cf "$OUT_DIR/$NAME.tar" "$NAME"
echo "$OUT_DIR/$NAME.tar"
