#!/bin/bash
# Download Ollama and ffmpeg binaries for bundling with PyInstaller
# Supports macOS, Linux, and Windows

set -e

# bin/ is always for this machine: a cross-build target left in the environment
# must not put another platform's ffmpeg there.
unset FFMPEG_TARGET

OLLAMA_VERSION="v0.31.1"
# Resolve both paths up front: the script cd's into $BIN_DIR further down, after
# which a relative path no longer resolves. BASH_SOURCE rather than $0 so this
# still points at the script when it is sourced instead of executed.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)/bin"

# Assert an extracted artifact exists and is not implausibly small, then report it.
# `curl --fail` only rejects an HTTP error status: a transfer that dies mid-flight
# still exits 200 with a partial file, and `find ... -exec mv` exits 0 even when it
# matched nothing. Both leave a bad or missing binary that only surfaces much later
# in PyInstaller or at runtime. Size is the one post-condition that works on every
# platform -- the Windows binary cannot be executed on the runner that produced it.
assert_binary() {
    local path="$1" min_bytes="$2" size
    if [ ! -f "$path" ]; then
        echo "Expected $path after extract, but it is missing" >&2
        exit 1
    fi
    size=$(wc -c < "$path" | tr -d '[:space:]')
    if [ "$size" -lt "$min_bytes" ]; then
        echo "$path is only ${size} bytes (expected at least ${min_bytes}); download or extract was truncated" >&2
        exit 1
    fi
}

# Extract a zip into a directory, overwriting existing files. Current
# windows-latest images no longer ship unzip in Git Bash, so fall back to
# Python's zipfile (every build job sets up Python), then PowerShell's
# Expand-Archive (every Windows runner has it), then 7-Zip. zipfile drops Unix
# exec bits, which only matters off Windows, and there unzip is present; the
# zips extracted here are Windows-only today anyway. Callers pass paths relative
# to the current directory, so the native Windows tools need no cygpath.
extract_zip() {
    local zip="$1" dest="$2" py
    if command -v unzip > /dev/null 2>&1; then
        unzip -o -q "$zip" -d "$dest"
        return
    fi
    for py in python3 python py; do
        # Skip the Windows Store alias: it exists but only opens the Store.
        if command -v "$py" > /dev/null 2>&1 && "$py" -c 'import zipfile' > /dev/null 2>&1; then
            "$py" -m zipfile -e "$zip" "$dest"
            return
        fi
    done
    if command -v powershell.exe > /dev/null 2>&1; then
        powershell.exe -NoProfile -NonInteractive -Command \
            "\$ProgressPreference='SilentlyContinue'; Expand-Archive -LiteralPath '$zip' -DestinationPath '$dest' -Force"
        return
    fi
    if command -v 7z > /dev/null 2>&1; then
        7z x -y -bd "-o$dest" "$zip" > /dev/null
        return
    fi
    echo "Cannot extract $zip: none of unzip, python3/python/py, PowerShell or 7z is available" >&2
    exit 1
}

# The audio-only source build (every platform) is a few MB; a failed link or
# empty file is far below this.
MIN_BUILT_FFMPEG_BYTES=1000000
MIN_OLLAMA_BYTES=1000000

# --- Download ffmpeg ---
# FFMPEG_VERSION: the single FFmpeg release built on every platform.
# shellcheck source=ffmpeg-source.sh
. "$SCRIPT_DIR/ffmpeg-source.sh"
# CI sets STENOAI_FFMPEG_PREBUILT=true after restoring a cached build of this
# same source and build script into bin/ (with bin/licenses/), so an ffmpeg.org
# outage does not block it (#604). Only the build is skipped: every check
# below still runs on the cached binary.
ffmpeg_prebuilt() { [ "${STENOAI_FFMPEG_PREBUILT:-}" = true ]; }
echo "=== Downloading ffmpeg ==="
case "$(uname -s)" in
    Darwin)
        # Built from ffmpeg.org source as an audio-only binary (~2 MB vs the ~48 MB
        # full static build we used to download) -- see build-ffmpeg-minimal.sh.
        # The mac build is Apple-Silicon only (arm64) since v0.4.0; the build
        # script refuses any other arch rather than shipping a mismatch (#209).
        mkdir -p "$BIN_DIR"
        if ffmpeg_prebuilt; then
            echo "Using the cached ffmpeg build in $BIN_DIR"
        else
            "$SCRIPT_DIR/build-ffmpeg-minimal.sh" "$BIN_DIR/ffmpeg"
        fi
        cd "$BIN_DIR"
        assert_binary ffmpeg "$MIN_BUILT_FFMPEG_BYTES"
        # Validate the binary before bundling it. Two distinct failure modes:
        #  1. Wrong architecture. An x86_64 ffmpeg runs fine HERE under Rosetta and
        #     would sail through the -version check, then crash on a Rosetta-less
        #     user machine (#209). Assert the Mach-O is arm64 so the script
        #     self-enforces the arch rather than leaning only on the external CI
        #     `file ... arm64` guard.
        #  2. A broken build. Run -version and check it is the pinned release; the
        #     output is captured first, so a non-zero ffmpeg exit is not masked.
        # set -e turns either non-zero exit into a loud build failure.
        if ! file ./ffmpeg | grep -q "arm64"; then
            echo "Built ffmpeg is not an arm64 binary: $(file ./ffmpeg)" >&2
            exit 1
        fi
        ffmpeg_version="$(./ffmpeg -version)"
        if ! grep -q "^ffmpeg version $FFMPEG_VERSION " <<<"$ffmpeg_version"; then
            echo "Built ffmpeg is not $FFMPEG_VERSION" >&2
            exit 1
        fi
        echo "ffmpeg $FFMPEG_VERSION (arm64, audio-only) built"
        cd - > /dev/null
        ;;
    Linux)
        # Build the same checksum-pinned audio-only source as macOS. The Linux
        # variant links musl statically, so the packaged binary needs no host
        # ffmpeg or distro-specific shared libraries.
        mkdir -p "$BIN_DIR"
        if ffmpeg_prebuilt; then
            echo "Using the cached ffmpeg build in $BIN_DIR"
        else
            "$SCRIPT_DIR/build-ffmpeg-minimal.sh" "$BIN_DIR/ffmpeg"
        fi
        cd "$BIN_DIR"
        assert_binary ffmpeg "$MIN_BUILT_FFMPEG_BYTES"
        ffmpeg_version="$(./ffmpeg -version)"
        if ! grep -q "^ffmpeg version $FFMPEG_VERSION " <<<"$ffmpeg_version"; then
            echo "Built Linux ffmpeg is not $FFMPEG_VERSION" >&2
            exit 1
        fi
        echo "ffmpeg $FFMPEG_VERSION (x86_64, static, audio-only) built"
        cd - > /dev/null
        ;;
    MINGW*|UCRT64*|MSYS*|CYGWIN*)
        # Windows: the same checksum-pinned, audio-only ffmpeg.org source as
        # macOS and Linux, built as a static ffmpeg.exe with mingw-w64 (LGPL,
        # no external libraries; see build-ffmpeg-minimal.sh). This script runs
        # in Git Bash, which has no compiler, so the build runs in an MSYS2
        # UCRT64 shell: MSYS2_ROOT if set (CI sets it from msys2/setup-msys2,
        # which also installs the toolchain), else the default C:\msys64, which
        # must already have the toolchain (this script never updates MSYS2).
        mkdir -p "$BIN_DIR"
        if ffmpeg_prebuilt; then
            echo "Using the cached ffmpeg.exe build in $BIN_DIR"
        else
            MSYS2_ROOT="${MSYS2_ROOT:-C:/msys64}"
            msys2_bash="$(cygpath -u "$MSYS2_ROOT")/usr/bin/bash.exe"
            if [ ! -x "$msys2_bash" ]; then
                echo "MSYS2 not found at $MSYS2_ROOT; install it from https://www.msys2.org or set MSYS2_ROOT" >&2
                exit 1
            fi
            msys2() {
                MSYSTEM=UCRT64 CHERE_INVOKING=1 MSYS2_PATH_TYPE=minimal "$msys2_bash" -lc "$@"
            }
            if ! msys2 'command -v gcc >/dev/null && command -v make >/dev/null && command -v cmp >/dev/null'; then
                # Installing into a stale MSYS2 is a partial upgrade, and updating
                # someone's MSYS2 is not this script's call: say what is missing.
                echo "The MSYS2 UCRT64 toolchain is missing. In an MSYS2 shell run:" >&2
                echo "  pacman -Syu && pacman -S --needed mingw-w64-ucrt-x86_64-gcc make diffutils" >&2
                exit 1
            fi
            msys2 '"$0" "$1"' "$(cygpath -m "$SCRIPT_DIR/build-ffmpeg-minimal.sh")" "$(cygpath -m "$BIN_DIR/ffmpeg.exe")"
        fi
        cd "$BIN_DIR"
        assert_binary ffmpeg.exe "$MIN_BUILT_FFMPEG_BYTES"
        # Run it here (this is Windows): a broken build fails -version, and the
        # licence is confirmed from the binary itself, not assumed. Each output
        # is captured first, so a non-zero exit fails the script (set -e), and
        # CR is stripped from the Windows line ends.
        ffmpeg_version="$(set -o pipefail; ./ffmpeg.exe -hide_banner -version | tr -d '\r')"
        if ! grep -q "^ffmpeg version $FFMPEG_VERSION " <<<"$ffmpeg_version"; then
            echo "Built ffmpeg.exe is not $FFMPEG_VERSION" >&2
            exit 1
        fi
        if ! grep -q "^configuration:" <<<"$ffmpeg_version"; then
            echo "Built ffmpeg.exe reports no configuration line" >&2
            exit 1
        fi
        if grep -qE -- '--enable-(gpl|nonfree|version3)' <<<"$ffmpeg_version"; then
            echo "Built ffmpeg.exe is not an LGPL-2.1 build" >&2
            exit 1
        fi
        ffmpeg_license="$(set -o pipefail; ./ffmpeg.exe -hide_banner -L | tr -d '\r')"
        if ! grep -q "GNU Lesser General Public" <<<"$ffmpeg_license"; then
            echo "Built ffmpeg.exe does not report the LGPL" >&2
            exit 1
        fi
        echo "ffmpeg $FFMPEG_VERSION (x86_64, static, audio-only) built"
        cd - > /dev/null
        ;;
    *)
        echo "Note: ffmpeg not auto-downloaded for this platform. Please install manually."
        ;;
esac

# --- Download Ollama ---
echo ""
echo "=== Downloading Ollama ==="

# Detect platform
case "$(uname -s)" in
    Darwin)
        OLLAMA_FILE="ollama-darwin.tgz"
        ;;
    Linux)
        # Ollama dropped the .tgz asset; releases now ship .tar.zst (and a
        # separate -rocm variant we don't want).
        OLLAMA_FILE="ollama-linux-amd64.tar.zst"
        ;;
    MINGW*|UCRT64*|MSYS*|CYGWIN*)
        OLLAMA_FILE="ollama-windows-amd64.zip"
        ;;
    *)
        echo "Unsupported platform: $(uname -s)"
        exit 1
        ;;
esac

OLLAMA_URL="https://github.com/ollama/ollama/releases/download/${OLLAMA_VERSION}/${OLLAMA_FILE}"

echo "Platform: $(uname -s)"
echo "Downloading Ollama ${OLLAMA_VERSION} (${OLLAMA_FILE})..."

# Create bin directory
mkdir -p "$BIN_DIR"
cd "$BIN_DIR"

# Download
curl --fail --retry 3 --retry-delay 2 --retry-all-errors -L "$OLLAMA_URL" -o "$OLLAMA_FILE"

# Backup existing ollama binaries so the find below only
# matches the freshly extracted download. Same scope as the lookup below
# (-maxdepth 3, both names): any path the lookup can hit is backed up first.
# Using mv instead of delete preserves the last-known-good binary if the new
# download or extraction fails, allowing easy manual recovery.
find . -maxdepth 3 -type f \( -name ollama -o -name ollama.exe \) -exec mv {} {}.bak \;

# Extract based on file type
if [[ "$OLLAMA_FILE" == *.zip ]]; then
    extract_zip "$OLLAMA_FILE" .
elif [[ "$OLLAMA_FILE" == *.zst ]]; then
    tar --zstd -xf "$OLLAMA_FILE"
else
    tar -xzf "$OLLAMA_FILE"
fi

rm "$OLLAMA_FILE"

# The new .tar.zst Linux release nests the binary under bin/ (with lib/ as a
# sibling of that bin/, not of the binary itself) — unlike every other archive
# here, which puts the binary and lib/ directly at the archive root as
# siblings. src.ollama_manager.get_bundled_ollama_dir() and stenoai.spec both
# assume that flat sibling layout (already relied on by the Windows zip), so
# flatten bin/* up one level to match it exactly.
if [ -d bin ] && [ -f bin/ollama ]; then
    mv bin/* .
    rmdir bin
fi

# The Ollama archives differ in layout between platforms (some nest the binary under
# bin/), so locate it rather than assuming a path, and fail if the extract produced
# nothing at all.  -print -quit stops at the first match (more efficient than piping
# through head, and deterministic because stale binaries were removed above).
OLLAMA_BIN="$(find . -maxdepth 3 -type f \( -name ollama -o -name ollama.exe \) -print -quit)"
if [ -z "$OLLAMA_BIN" ]; then
    echo "No ollama binary found under $BIN_DIR after extracting $OLLAMA_FILE" >&2
    exit 1
fi
assert_binary "$OLLAMA_BIN" "$MIN_OLLAMA_BYTES"

# Clean up any .bak files from the previous run now that the new binary is verified.
find . -maxdepth 3 -name '*.bak' -delete

echo "Ollama downloaded to $BIN_DIR"

# Ollama's release archives include no licence texts; take each one from the
# upstream source at the version this Ollama release was built from (#604, #695).
# Checked under a temporary name, so a failed download leaves no text that the
# bundle guard would accept.
fetch_license() {  # url, destination under licenses/, text it must contain
    local url="$1" dest="licenses/$2" expect="$3" tmp
    mkdir -p "$(dirname "$dest")"
    rm -f "$dest"
    tmp="$(mktemp)"
    curl --fail --retry 3 --retry-delay 2 --retry-all-errors -L "$url" -o "$tmp" || {
        rm -f "$tmp"
        echo "Could not download $url" >&2
        exit 1
    }
    if ! grep -q "$expect" "$tmp"; then
        rm -f "$tmp"
        echo "$url does not look like the expected licence ($expect)" >&2
        exit 1
    fi
    cp "$tmp" "$dest"
    chmod 644 "$dest"  # mktemp files are owner-only
    rm -f "$tmp"
}

# A version pin Ollama keeps in its repository at this tag, such as
# LLAMA_CPP_VERSION. Only a plain tag or commit is accepted, as it goes into a URL.
ollama_pin() {
    local raw pin
    raw="$(curl --fail --retry 3 --retry-delay 2 --retry-all-errors -sSL \
        "https://raw.githubusercontent.com/ollama/ollama/${OLLAMA_VERSION}/$1")" || {
        echo "Could not read $1 of Ollama ${OLLAMA_VERSION}" >&2
        exit 1
    }
    pin="$(printf '%s' "$raw" | tr -d '[:space:]')"
    if [[ ! "$pin" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
        echo "Unexpected $1 in Ollama ${OLLAMA_VERSION}: $pin" >&2
        exit 1
    fi
    printf '%s' "$pin"
}

# The Vulkan SDK version Ollama's Dockerfile builds the Linux release with
# (ARG VULKANVERSION=1.4.321.1). Only plain numbers are accepted, as it goes into a URL.
ollama_vulkan_sdk() {
    local raw version
    raw="$(curl --fail --retry 3 --retry-delay 2 --retry-all-errors -sSL \
        "https://raw.githubusercontent.com/ollama/ollama/${OLLAMA_VERSION}/Dockerfile")" || {
        echo "Could not read the Dockerfile of Ollama ${OLLAMA_VERSION} for VULKANVERSION" >&2
        exit 1
    }
    version="$(printf '%s\n' "$raw" | sed -n 's/^ARG VULKANVERSION=//p' | head -n 1 | tr -d '[:space:]')"
    if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        echo "Unexpected VULKANVERSION in Ollama ${OLLAMA_VERSION}: $version" >&2
        exit 1
    fi
    printf '%s' "$version"
}

# One value from a text file at a fixed address, such as a version pin in a
# build script. The value must match a pattern, as it goes into a URL.
pin_from() {  # url, sed expression, pattern the value must match
    local raw value
    raw="$(curl --fail --retry 3 --retry-delay 2 --retry-all-errors -sSL "$1")" || {
        echo "Could not read $1" >&2
        exit 1
    }
    # Every match must name the same value; two different ones are ambiguous.
    value="$(printf '%s\n' "$raw" | sed -n "$2" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | sort -u)"
    if [ "$(printf '%s\n' "$value" | wc -l | tr -d '[:space:]')" != 1 ]; then
        echo "Unexpected value in $1: $(printf '%s' "$value" | tr '\n' ' ')" >&2
        exit 1
    fi
    if [[ ! "$value" =~ $3 ]]; then
        echo "Unexpected value in $1: $value" >&2
        exit 1
    fi
    printf '%s' "$value"
}

# Texts of an earlier run go first, so a run that stops halfway leaves none the
# guard would accept for this Ollama.
rm -rf licenses/ollama licenses/llama.cpp licenses/mlx licenses/mlx-c licenses/vulkan-hpp \
    licenses/gcc licenses/llvm licenses/llvm-mingw licenses/metal-cpp licenses/fmt licenses/nlohmann-json

fetch_license "https://raw.githubusercontent.com/ollama/ollama/${OLLAMA_VERSION}/LICENSE" \
    ollama/LICENSE "MIT License"

# llama.cpp and ggml (llama-server, libllama*, libggml*, libmtmd), with the
# licences of the libraries llama.cpp keeps as separate files.
LLAMA_CPP_VERSION="$(ollama_pin LLAMA_CPP_VERSION)"
LLAMA_CPP_RAW="https://raw.githubusercontent.com/ggml-org/llama.cpp/${LLAMA_CPP_VERSION}"
fetch_license "$LLAMA_CPP_RAW/LICENSE" llama.cpp/LICENSE "MIT License"
fetch_license "$LLAMA_CPP_RAW/licenses/LICENSE-jsonhpp" llama.cpp/LICENSE-jsonhpp "MIT License"
fetch_license "$LLAMA_CPP_RAW/vendor/cpp-httplib/LICENSE" llama.cpp/LICENSE-cpp-httplib "MIT License"
echo "$LLAMA_CPP_VERSION" > licenses/llama.cpp/VERSION

# Vulkan-Hpp (Apache-2.0 OR MIT), compiled into libggml-vulkan.so from the
# Vulkan SDK headers; Vulkan-Headers publishes vulkan.hpp. Only the Linux
# bundle keeps the Vulkan runner. An SDK update such as 1.4.328.1 has a tag of
# its own only when its headers changed; otherwise its headers are those of .0.
if [ "$(uname -s)" = "Linux" ]; then
    VULKAN_SDK_VERSION="$(ollama_vulkan_sdk)"
    VULKAN_HEADERS_TAG="vulkan-sdk-${VULKAN_SDK_VERSION}"
    status="$(curl --retry 3 --retry-delay 2 -sSL -o /dev/null -w '%{http_code}' \
        "https://raw.githubusercontent.com/KhronosGroup/Vulkan-Headers/${VULKAN_HEADERS_TAG}/LICENSE.md")" || status=""
    case "$status" in
        200) ;;
        404) VULKAN_HEADERS_TAG="vulkan-sdk-${VULKAN_SDK_VERSION%.*}.0" ;;
        *)
            echo "Could not check the Vulkan-Headers tag ${VULKAN_HEADERS_TAG} (HTTP ${status:-none})" >&2
            exit 1
            ;;
    esac
    VULKAN_HEADERS_RAW="https://raw.githubusercontent.com/KhronosGroup/Vulkan-Headers/${VULKAN_HEADERS_TAG}"
    fetch_license "$VULKAN_HEADERS_RAW/LICENSE.md" vulkan-hpp/LICENSE.md "The Khronos Group Inc."
    fetch_license "$VULKAN_HEADERS_RAW/LICENSES/MIT.txt" vulkan-hpp/LICENSE-MIT "MIT License"
    echo "$VULKAN_HEADERS_TAG" > licenses/vulkan-hpp/VERSION

    # libgomp (GPL-3.0-or-later with the GCC Runtime Library Exception). Ollama's
    # Dockerfile copies /usr/lib64/libgomp.so.1 of its AlmaLinux 8 build image;
    # the gcc-toolset there holds only a linker script. The library's debug link
    # names the exact package, as in
    # libgomp.so.1.0.0-8.5.0-28.el8_10.alma.1.x86_64.debug.
    # Every copy in the archive has to name the same package.
    gomps="$(find . -path ./licenses -prune -o -name 'libgomp.so.1*' -type f -print | sort)"
    if [ -z "$gomps" ]; then
        echo "No libgomp in the Ollama archive" >&2
        exit 1
    fi
    GCC_PACKAGE=""
    while IFS= read -r gomp; do
        found="$(grep -aoE 'libgomp\.so\.1\.0\.0-[0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z_.]+\.debug' "$gomp" || true)"
        if [ -z "$found" ]; then
            echo "$gomp names no GCC package" >&2
            exit 1
        fi
        GCC_PACKAGE+="$found"$'\n'
    done <<< "$gomps"
    GCC_PACKAGE="$(printf '%s' "$GCC_PACKAGE" | sed '/^$/d' | sort -u)"
    if [[ "$GCC_PACKAGE" == *$'\n'* ]]; then
        echo "The libgomp files in the Ollama archive name more than one GCC package:" >&2
        echo "$GCC_PACKAGE" >&2
        exit 1
    fi
    GCC_PACKAGE="${GCC_PACKAGE#libgomp.so.1.0.0-}"
    GCC_PACKAGE="${GCC_PACKAGE%.debug}"
    GCC_PACKAGE="${GCC_PACKAGE%.*}"
    if ! [[ "$GCC_PACKAGE" =~ ^[0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z_.]+$ ]]; then
        echo "No libgomp in the Ollama archive names its GCC package" >&2
        exit 1
    fi
    # The licence texts of that GCC release; the package's source RPM adds
    # only the distribution's patches. A version that is no GCC release (as in
    # a gcc-toolset snapshot) has no such folder, and the download stops.
    GCC_RAW="https://raw.githubusercontent.com/gcc-mirror/gcc/releases/gcc-${GCC_PACKAGE%%-*}"
    fetch_license "$GCC_RAW/COPYING3" gcc/COPYING3 "GNU GENERAL PUBLIC LICENSE"
    fetch_license "$GCC_RAW/COPYING.RUNTIME" gcc/COPYING.RUNTIME "GCC RUNTIME LIBRARY EXCEPTION"
    echo "gcc-${GCC_PACKAGE} (source RPM gcc-${GCC_PACKAGE}.src.rpm)" > licenses/gcc/VERSION
fi

# The runtimes of llvm-mingw, which Ollama's Windows release is built with:
# libc++, libunwind and libomp (Apache-2.0 WITH LLVM-exception) and winpthreads.
case "$(uname -s)" in
    MINGW*|UCRT64*|MSYS*|CYGWIN*)
        LLVM_MINGW_TAG="$(pin_from "https://raw.githubusercontent.com/ollama/ollama/${OLLAMA_VERSION}/.github/workflows/release.yaml" \
            's|.*mstorsjo/llvm-mingw/releases/download/\([0-9]*\)/.*|\1|p' '^[0-9]{8}$')"
        LLVM_MINGW_RAW="https://raw.githubusercontent.com/mstorsjo/llvm-mingw/${LLVM_MINGW_TAG}"
        LLVM_TAG="$(pin_from "$LLVM_MINGW_RAW/build-llvm.sh" \
            's|^: ${LLVM_VERSION:=\(llvmorg-[0-9.]*\)}.*|\1|p' '^llvmorg-[0-9]+\.[0-9]+\.[0-9]+$')"
        MINGW_W64_COMMIT="$(pin_from "$LLVM_MINGW_RAW/build-mingw-w64.sh" \
            's|^: ${MINGW_W64_VERSION:=\([0-9a-f]*\)}.*|\1|p' '^[0-9a-f]{40}$')"
        LLVM_RAW="https://raw.githubusercontent.com/llvm/llvm-project/${LLVM_TAG}"
        # libc++abi is linked into libc++.dll and compiler-rt's builtins into
        # every binary; they carry the same licence as the three runtimes.
        for part in libcxx libcxxabi libunwind openmp compiler-rt; do
            fetch_license "$LLVM_RAW/$part/LICENSE.TXT" "llvm/$part-LICENSE.TXT" "LLVM Exceptions"
        done
        echo "$LLVM_TAG" > licenses/llvm/VERSION
        fetch_license "https://raw.githubusercontent.com/mingw-w64/mingw-w64/${MINGW_W64_COMMIT}/mingw-w64-libraries/winpthreads/COPYING" \
            llvm-mingw/COPYING.winpthreads "Permission is hereby granted"
        # Every binary links the mingw-w64 runtime (CRT) statically.
        fetch_license "https://raw.githubusercontent.com/mingw-w64/mingw-w64/${MINGW_W64_COMMIT}/COPYING.MinGW-w64-runtime/COPYING.MinGW-w64-runtime.txt" \
            llvm-mingw/COPYING.MinGW-w64-runtime.txt "MinGW-w64 runtime licensing"
        printf 'llvm-mingw %s, mingw-w64 %s\n' "$LLVM_MINGW_TAG" "$MINGW_W64_COMMIT" > licenses/llvm-mingw/VERSION
        ;;
esac

# MLX and its C API (mlx_metal_v*/libmlx*.dylib), only in the macOS archive.
if [ "$(uname -s)" = "Darwin" ]; then
    MLX_VERSION="$(ollama_pin MLX_VERSION)"
    MLX_C_VERSION="$(ollama_pin MLX_C_VERSION)"
    fetch_license "https://raw.githubusercontent.com/ml-explore/mlx/${MLX_VERSION}/LICENSE" mlx/LICENSE "MIT License"
    fetch_license "https://raw.githubusercontent.com/ml-explore/mlx-c/${MLX_C_VERSION}/LICENSE" mlx-c/LICENSE "MIT License"
    echo "$MLX_VERSION" > licenses/mlx/VERSION
    echo "$MLX_C_VERSION" > licenses/mlx-c/VERSION
    # The licences of what MLX vendors in its sources (PocketFFT and others).
    fetch_license "https://raw.githubusercontent.com/ml-explore/mlx/${MLX_VERSION}/ACKNOWLEDGMENTS.md" \
        mlx/ACKNOWLEDGMENTS.md "Third-Party Software"

    # What MLX's CMakeLists.txt builds into libmlx: metal-cpp, fmt, nlohmann/json.
    MLX_CMAKE="https://raw.githubusercontent.com/ml-explore/mlx/${MLX_VERSION}/CMakeLists.txt"
    FMT_TAG="$(pin_from "$MLX_CMAKE" '/fmtlib\/fmt.git/{n;s|^[[:space:]]*GIT_TAG[[:space:]]*"\{0,1\}\([^[:space:])"]*\).*|\1|p;}' '^[0-9]+\.[0-9]+\.[0-9]+$')"
    JSON_TAG="$(pin_from "$MLX_CMAKE" 's|.*nlohmann/json/releases/download/\([^/]*\)/json\.tar\.xz.*|\1|p' '^v[0-9]+\.[0-9]+\.[0-9]+$')"
    METAL_CPP_ZIP="$(pin_from "$MLX_CMAKE" 's|.*/metal/cpp/files/\([^/[:space:])"]*\)\([[:space:])"].*\)\{0,1\}$|\1|p' '^metal-cpp_[A-Za-z0-9._]+\.zip$')"
    fetch_license "https://raw.githubusercontent.com/fmtlib/fmt/${FMT_TAG}/LICENSE" fmt/LICENSE "Permission is hereby granted"
    echo "$FMT_TAG" > licenses/fmt/VERSION
    fetch_license "https://raw.githubusercontent.com/nlohmann/json/${JSON_TAG}/LICENSE.MIT" nlohmann-json/LICENSE.MIT "MIT License"
    echo "$JSON_TAG" > licenses/nlohmann-json/VERSION
    # metal-cpp is published as a zip only; its licence is inside.
    metal_zip="$(mktemp)"
    curl --fail --retry 3 --retry-delay 2 --retry-all-errors -sSL \
        "https://developer.apple.com/metal/cpp/files/${METAL_CPP_ZIP}" -o "$metal_zip" || {
        rm -f "$metal_zip"
        echo "Could not download ${METAL_CPP_ZIP}" >&2
        exit 1
    }
    mkdir -p licenses/metal-cpp
    metal_ok=1
    # macOS runners have unzip; Python's zipfile covers a machine without it.
    if command -v unzip > /dev/null 2>&1; then
        unzip -p "$metal_zip" metal-cpp/LICENSE.txt > licenses/metal-cpp/LICENSE.txt.tmp || metal_ok=0
    else
        python3 -c 'import sys, zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))' \
            "$metal_zip" metal-cpp/LICENSE.txt > licenses/metal-cpp/LICENSE.txt.tmp || metal_ok=0
    fi
    rm -f "$metal_zip"
    # A truncated archive can print part of the text before unzip fails.
    if [ "$metal_ok" != 1 ] || ! grep -q "Apache License" licenses/metal-cpp/LICENSE.txt.tmp \
        || ! grep -q "END OF TERMS AND CONDITIONS" licenses/metal-cpp/LICENSE.txt.tmp; then
        rm -f licenses/metal-cpp/LICENSE.txt.tmp
        echo "${METAL_CPP_ZIP} has no Apache licence in metal-cpp/LICENSE.txt" >&2
        exit 1
    fi
    mv licenses/metal-cpp/LICENSE.txt.tmp licenses/metal-cpp/LICENSE.txt
    echo "$METAL_CPP_ZIP" > licenses/metal-cpp/VERSION
fi

# Ollama's darwin tarball is universal (x86_64 + arm64) and additionally carries
# the x86_64-only llama.cpp CPU runners for Intel Macs. The mac build is arm64-only
# since v0.4.0, so strip both out before bundling (#427) — ~90 MB. No-op on
# non-darwin hosts and on non-arm64 targets.
"$SCRIPT_DIR/thin-macos-bin.sh"

ls -la "$BIN_DIR"
