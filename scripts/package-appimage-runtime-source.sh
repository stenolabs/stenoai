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
# From the Alpine Linux 3.21 packages at the end of 2025, when the runtime was built.
# The program itself shows the versions of zstd and zlib.
ZSTD_VERSION=1.5.6
ZLIB_VERSION=1.3.1
MIMALLOC_VERSION=2.1.7
MUSL_VERSION=1.2.5
ALPINE_APORTS=3eefe013233a0474c75a51fdc0ba509d01efeb79

OUT_DIR="${1:?usage: package-appimage-runtime-source.sh <output-dir>}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
NAME="steno-appimage-runtime-${RUNTIME_COMMIT:0:7}-source"
mkdir -p "$WORK/$NAME"
cd "$WORK/$NAME"

fetch() {  # url, file, sha256
    for _ in 1 2 3; do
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
# Not the project's release file: this is the one the runtime's build script checks.
fetch "https://github.com/vasi/squashfuse/archive/$SQUASHFUSE_VERSION.tar.gz" \
    "squashfuse-$SQUASHFUSE_VERSION.tar.gz" db0238c5981dabbd80ee09ae15387f390091668ca060a7bc38047912491443d3
fetch "https://github.com/facebook/zstd/releases/download/v$ZSTD_VERSION/zstd-$ZSTD_VERSION.tar.gz" \
    "zstd-$ZSTD_VERSION.tar.gz" 8c29e06cf42aacc1eafc4077ae2ec6c6fcb96a626157e0593d5e82a34fd403c1
fetch "https://github.com/madler/zlib/releases/download/v$ZLIB_VERSION/zlib-$ZLIB_VERSION.tar.xz" \
    "zlib-$ZLIB_VERSION.tar.xz" 38ef96b8dfe510d42707d9c781877914792541133e1870841463bfa73f883e32
# mimalloc has no release files.
fetch "https://github.com/microsoft/mimalloc/archive/refs/tags/v$MIMALLOC_VERSION.tar.gz" \
    "mimalloc-$MIMALLOC_VERSION.tar.gz" 0eed39319f139afde8515010ff59baf24de9e47ea316a315398e8027d198202d
fetch "https://musl.libc.org/releases/musl-$MUSL_VERSION.tar.gz" \
    "musl-$MUSL_VERSION.tar.gz" a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4

# Alpine's build recipes for the last four, with its patches. The commit is the checksum.
# No user or system git configuration (tar.umask, attributes) reaches the archive.
# The fetch keeps it, for a proxy or a CA the machine needs.
git_clean() {
    env -u GIT_CONFIG_COUNT -u GIT_CONFIG_PARAMETERS \
        GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
        git -c tar.umask=0022 -c core.attributesFile=/dev/null "$@"
}
git_clean init -q --template= "$WORK/aports"
for attempt in 1 2 3; do
    git -C "$WORK/aports" fetch -q --depth 1 https://github.com/alpinelinux/aports.git "$ALPINE_APORTS" && break
    [ "$attempt" != 3 ] || exit 1
    sleep 2
done
git_clean -C "$WORK/aports" archive -o "$PWD/alpine-recipes.tar.gz" "$ALPINE_APORTS" \
    main/zstd main/zlib community/mimalloc2 main/musl

cat > README.txt <<README
Steno's AppImage starts with the AppImage type 2 runtime, a small program that
mounts the rest of the file. electron-builder provides it as a finished binary.
libfuse $FUSE_VERSION is linked into it statically. The library is licensed under the
GNU Lesser General Public License, version 2.1, whose text is in its tarball.

  type2-runtime.tar.gz        the runtime at commit $RUNTIME_COMMIT,
                              with its patch for libfuse and its build scripts
  fuse-$FUSE_VERSION.tar.xz          libfuse, before the patch
  squashfuse-$SQUASHFUSE_VERSION.tar.gz     squashfuse
  zstd-$ZSTD_VERSION.tar.gz, zlib-$ZLIB_VERSION.tar.xz, mimalloc-$MIMALLOC_VERSION.tar.gz, musl-$MUSL_VERSION.tar.gz
                              the libraries that came from Alpine Linux packages
  alpine-recipes.tar.gz       Alpine's build recipes for them, with its patches

The AppImage project changed lib/mount.c of libfuse on 22 August 2023 and
24 November 2024: it takes the path of the fusermount program from the environment
variable FUSERMOUNT_PROG, which the runtime sets. The change is
patches/libfuse/mount.c.diff in type2-runtime.tar.gz.

The runtime was built at the end of 2025 with the packages of Alpine Linux 3.21:
zstd-static 1.5.6-r2, zlib-static 1.3.1-r2, mimalloc2-dev 2.1.7-r0 and musl-dev
1.2.5-r9. The program itself shows 1.5.6 and 1.3.1; the rest follows from the history
of Alpine's packages.


Building the runtime with a changed libfuse
-------------------------------------------

You need Docker, and the folder this file is in as the current directory. The build
takes zstd, zlib, mimalloc and musl from today's Alpine Linux 3.21 packages, which can
be newer than the versions above.

1. Unpack libfuse and the runtime, and make your changes in fuse-$FUSE_VERSION/:

     tar -xf fuse-$FUSE_VERSION.tar.xz
     mkdir runtime
     tar -xf type2-runtime.tar.gz -C runtime --strip-components=1

2. Put your libfuse where the build can reach it, with the squashfuse from here:

     tar -cJf runtime/patches/fuse-$FUSE_VERSION.tar.xz fuse-$FUSE_VERSION
     cp squashfuse-$SQUASHFUSE_VERSION.tar.gz runtime/patches/$SQUASHFUSE_VERSION.tar.gz

3. Have the build use these two files. By default it downloads the originals and
   checks their checksums, which would reject a changed libfuse:

     sed -i -e 's|^wget .*/\([^/"]*\)"*\$|cp "\$this_dir"/../../patches/\1 .|' \\
         -e '/sha256sum -c/d' runtime/scripts/common/install-dependencies.sh

4. Build. The result is out/runtime-x86_64:

     mkdir out
     (cd out && ARCH=x86_64 ../runtime/scripts/docker/build-with-docker.sh)

5. Put it at the start of a Steno AppImage, here called Steno.AppImage, in place of the
   old one:

     chmod +x Steno.AppImage
     OFFSET=\$(./Steno.AppImage --appimage-offset)
     tail -c +\$((OFFSET + 1)) Steno.AppImage > payload.squashfs
     cat out/runtime-x86_64 payload.squashfs > Steno-changed.AppImage
     chmod +x Steno-changed.AppImage
README
# Same pins, same bytes: no time, owner or order of this run goes into the archive.
tar --sort=name --format=gnu --mtime=@0 --owner=0 --group=0 --numeric-owner \
    --mode=u=rwX,go=rX -C "$WORK" -cf "$OUT_DIR/$NAME.tar" "$NAME"
echo "$OUT_DIR/$NAME.tar"
