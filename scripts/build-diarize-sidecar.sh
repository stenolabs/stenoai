#!/usr/bin/env bash
# Build the Swift diarize-sidecar helper.
#
# Usage: scripts/build-diarize-sidecar.sh [arch]
#   arch defaults to host arch (arm64 / x86_64).
#
# Requires Xcode Command Line Tools and an internet connection on first run
# (SPM fetches the FluidAudio dependency).
set -euo pipefail

ARCH="${1:-$(uname -m)}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG="$ROOT/diarize-sidecar"
OUT="$ROOT/bin/steno-diarize"

mkdir -p "$ROOT/bin"

cd "$PKG"

swift build \
    -c release \
    --arch "$ARCH"

# Ask SPM for the real product directory instead of hardcoding the legacy
# .build/<triple>/release layout -- Swift 6.4's build system moved products
# (e.g. .build/out/Products/Release, with .build/release as a symlink), and
# a stale hardcoded path silently copied a months-old binary into bin/.
BIN_DIR="$(swift build -c release --arch "$ARCH" --show-bin-path)"
BUILD_BIN="$BIN_DIR/diarize-sidecar"
test -x "$BUILD_BIN"
cp "$BUILD_BIN" "$OUT"
# cp onto an existing file keeps the destination's mode, so check the copy
# too -- the release workflow ships $OUT, not the build product.
test -x "$OUT"

# Ad-hoc signature so the binary runs locally; CI re-signs with the Developer
# ID when packaging the .app bundle.
codesign --sign - "$OUT" 2>/dev/null || true

file "$OUT"

# FluidAudio's licence and the ones it keeps for the code it includes, from the
# exact checkout SwiftPM built (#695). Bundled under licenses/ by stenoai.spec.
FLUID_SRC="$PKG/.build/checkouts/FluidAudio"
FLUID_LICENSES="$ROOT/bin/licenses/fluidaudio"
if [ ! -s "$FLUID_SRC/LICENSE" ]; then
    echo "FluidAudio's LICENSE is missing from $FLUID_SRC" >&2
    exit 1
fi
rm -rf "$FLUID_LICENSES"
mkdir -p "$FLUID_LICENSES"
cp "$FLUID_SRC/LICENSE" "$FLUID_LICENSES/LICENSE"
if [ ! -d "$FLUID_SRC/ThirdPartyLicenses" ] || [ -z "$(ls -A "$FLUID_SRC/ThirdPartyLicenses")" ]; then
    echo "FluidAudio's ThirdPartyLicenses/ is missing or empty in $FLUID_SRC" >&2
    exit 1
fi
cp -R "$FLUID_SRC/ThirdPartyLicenses" "$FLUID_LICENSES/ThirdPartyLicenses"
