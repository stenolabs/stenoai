# shellcheck shell=bash
# The one FFmpeg source release Steno builds on every platform, sourced by
# build-ffmpeg-minimal.sh, download-ollama.sh and package-ffmpeg-source.sh.
# Bump both values together: the hash is of ffmpeg.org's release tarball, whose
# signature (.asc, FFmpeg release key FCF9 86EA 15E6 E293 A564 4F10 B432 2F04
# D676 58D8) should be checked once when updating.
FFMPEG_VERSION="7.1.6"
FFMPEG_SHA256="d1406dea139dba8b99409d78222272fe25fe30cc5dad7e11c70874f45e4ed17f"
FFMPEG_SOURCE_URL="https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz"
