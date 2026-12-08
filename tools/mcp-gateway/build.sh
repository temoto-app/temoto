#!/bin/sh
# Builds the MCP gateway relay (TODO 1378, `npm run build:gateway`). The artifact is out/mcp-gateway/aios-mcp-gateway, and it is not
# committed (out/ is in .gitignore). main points the agent CLI at <appPath>/out/mcp-gateway/aios-mcp-gateway (ARCHITECTURE 7.6).
#
#   sh tools/mcp-gateway/build.sh [--if-stale]
#
#   --if-stale  do nothing when the binary is newer than its source and this script (the dev / start / smoke entries run it every time;
#               the build itself always rebuilds). The table of launch entries and where each gets the relay is ARCHITECTURE 7.6.
#
# Unlike the Swift helpers, a missing compiler FAILS the build: the gateway is always passed to the CLI (constraint 7), and without it
# approvals, search and the viewer tools do not work at all. On macOS the compiler comes with the Command Line Tools, which
# `npm install` already needs (electron-rebuild compiles the two native modules), so a machine that can install can build this.
set -e
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
out="$root/out/mcp-gateway"
bin="$out/aios-mcp-gateway"

if [ "${1:-}" = "--if-stale" ] && [ -x "$bin" ] && [ ! "$here/aios-mcp-gateway.c" -nt "$bin" ] && [ ! "$here/build.sh" -nt "$bin" ]; then
  exit 0
fi

if ! command -v cc >/dev/null 2>&1; then
  echo "build:gateway: no C compiler (cc). On macOS install the Command Line Tools (xcode-select --install)" >&2
  exit 1
fi

mkdir -p "$out"
if [ "$(uname -s)" = "Darwin" ]; then
  # The same floor as the bundled Electron (LSMinimumSystemVersion of Electron.app).
  cc -std=c11 -O2 -Wall -Wextra -Werror -mmacosx-version-min=13.0 -o "$bin" "$here/aios-mcp-gateway.c"
  # Same as the Swift helpers: ad-hoc unless AIOS_SIGN_IDENTITY says otherwise. The distributed build re-signs every Mach-O in the bundle
  # (signApp in scripts/app-shell.mjs), so this only matters for dev and the shell.
  codesign --force --sign "${AIOS_SIGN_IDENTITY:--}" --identifier local.aios.mcp-gateway "$bin" >/dev/null 2>&1 || \
    echo "build:gateway: codesign failed (it may not run)" >&2
else
  cc -std=c11 -O2 -Wall -Wextra -Werror -D_POSIX_C_SOURCE=200809L -o "$bin" "$here/aios-mcp-gateway.c"
fi
echo "build:gateway: $bin"
