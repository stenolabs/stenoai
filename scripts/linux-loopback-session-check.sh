#!/usr/bin/env bash
# Runs the Linux loopback checks in a headless PipeWire session of its own, with
# a null sink as the output device. A running desktop session is left alone: this
# one has its own D-Bus session, home and runtime directory, inherits none of the
# variables that point at the desktop's sound server, and manages no hardware.
#
# Usage: bash scripts/linux-loopback-session-check.sh
# Needs pipewire, wireplumber, pipewire-pulse, pactl, paplay, dbus-run-session.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [ "${1:-}" != --in-session ]; then
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  mkdir -m 700 "$work/run"
  # WirePlumber 0.5 reads the first file, 0.4 the second.
  mkdir -p "$work"/.config/wireplumber/{wireplumber.conf.d,main.lua.d}
  echo 'wireplumber.profiles = { main = {
    hardware.audio = disabled, hardware.bluetooth = disabled, hardware.video-capture = disabled
  } }' > "$work/.config/wireplumber/wireplumber.conf.d/no-hardware.conf"
  printf '%s_monitor.enabled = false\n' alsa v4l2 libcamera \
    > "$work/.config/wireplumber/main.lua.d/51-no-hardware.lua"
  # Longer than all checks together.
  node scripts/make-test-tone.js "$work/tone.wav" 180
  # One dbus session for the whole thing: pipewire, the playback and the
  # capture must share it or they see different graphs. No system bus, which
  # keeps WirePlumber away from Bluetooth, and no server from /etc/pulse.
  env -i PATH="$PATH" HOME="$work" XDG_RUNTIME_DIR="$work/run" \
    DBUS_SYSTEM_BUS_ADDRESS="unix:path=$work/no-system-bus" \
    PULSE_SERVER="unix:$work/run/pulse/native" \
    dbus-run-session -- bash scripts/linux-loopback-session-check.sh --in-session "$work"
  exit
fi
work="$2"
trap 'kill $(jobs -p) 2>/dev/null || true; wait' EXIT

# Start in dependency order and WAIT between each. Launching all
# three at once races: wireplumber connects before pipewire has its
# socket, dies with "disconnected from pipewire", and without a
# session manager there is no default-sink metadata — which then
# surfaces confusingly as `pactl set-default-sink` returning
# "Failure: Not supported".
pipewire &
for i in $(seq 1 30); do
  if pw-cli info 0 > /dev/null 2>&1; then echo "pipewire up after ${i}s"; break; fi
  if [ "$i" = 30 ]; then echo "::error::pipewire did not start"; exit 1; fi
  sleep 1
done

wireplumber &
pipewire-pulse &
for i in $(seq 1 30); do
  if pactl info > /dev/null 2>&1; then echo "pulse layer up after ${i}s"; break; fi
  if [ "$i" = 30 ]; then echo "::error::pipewire-pulse did not start"; exit 1; fi
  sleep 1
done

# A null sink stands in for a real output device. Its monitor is
# what the app captures, so anything played to it is what we should
# get back.
pactl load-module module-null-sink sink_name=steno_test \
  sink_properties=device.description=StenoTest
# Pulse can answer before WirePlumber accepts a default sink.
# Retry the setter and check the active metadata via the same
# getDefaultSinkName() reader used by the capture below.
bash scripts/wait-pipewire-sink.sh steno_test
echo "--- pipewire default metadata ---"
pw-metadata -n default || true
echo "--- sinks ---"
pactl list short sinks

paplay --device=steno_test "$work/tone.wav" &
PLAY_PID=$!
sleep 2

# The real module: resolves the default sink by name via pw-dump,
# spawns pw-record against its monitor, and fails on a silent or
# empty capture.
node scripts/linux-loopback-poc-demo.js "$work/captured.pcm"
node scripts/linux-loopback-tone-check.js "$work/captured.pcm"

# Switching the output mid-recording (plugging in a headset) must
# not silence the capture. Needs a player that follows the default
# output, so the one pinned to steno_test above is replaced.
kill "$PLAY_PID" 2>/dev/null || true
wait "$PLAY_PID" 2>/dev/null || true
paplay "$work/tone.wav" &
PLAY_PID=$!
node scripts/linux-loopback-switch-check.js steno_test

# A meeting app can play on a device of its own choice, past the default output.
kill "$PLAY_PID" 2>/dev/null || true
wait "$PLAY_PID" 2>/dev/null || true
node scripts/linux-loopback-other-output-check.js steno_test "$work/tone.wav"

# It can also use a microphone of its own choice.
node scripts/linux-call-microphone-check.js
