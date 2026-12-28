#!/bin/sh
# Builds the network cost helper (TODO 1535, `npm run build:network-cost`). The artifact is out/network-cost-helper/network-cost-helper, and it is not
# committed (out/ is in .gitignore). main looks for <appPath>/out/network-cost-helper/network-cost-helper.
#
# Outside macOS, or when the Command Line Tools are missing, it warns and does nothing (exit code 0 — it does not fail the whole build).
# An aios without the helper treats every connection as an ordinary one: automatic updates are downloaded over a hotspot too, as before.
set -e
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
out="$root/out/network-cost-helper"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "build:network-cost: not macOS, so the network cost helper is not built" >&2
  exit 0
fi
if ! xcode-select -p >/dev/null 2>&1 || ! command -v swiftc >/dev/null 2>&1; then
  echo "build:network-cost: Command Line Tools (swiftc) not found, so the network cost helper is not built (xcode-select --install)" >&2
  exit 0
fi

mkdir -p "$out"
# Without -target the binary asks for the macOS it was built on. 13.0 is the oldest one the bundled Electron runs on.
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos13.0" -o "$out/network-cost-helper" "$here/network-cost-helper.swift"
codesign --force --sign "${AIOS_SIGN_IDENTITY:--}" --identifier local.aios.network-cost-helper "$out/network-cost-helper" >/dev/null 2>&1 || \
  echo "build:network-cost: codesign failed (it may not run)" >&2
echo "build:network-cost: $out/network-cost-helper"
