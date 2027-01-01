#!/bin/sh
# Starts this checkout on a named profile: its own data folder, beside the everyday instance (TODO 1574, ARCHITECTURE 3.1).
#
#   scripts/profile.sh <name> [--no-build]
#
#   <name>      letters, digits, "-" and "_", up to 32 (main checks it again and refuses anything else)
#   --no-build  skip the build (when out/ already exists)
#
# The data lives in <app data>/<data name>-profiles/<name>/, made on the first launch. Nothing is copied from the everyday instance.
# An optional profile.json in that folder narrows the index (roots), hides the name in the title bar (hideBadge) and takes in the
# conversations held outside the app (cliTranscripts). It is read at launch only.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
usage() { echo "usage: scripts/profile.sh <name> [--no-build]" >&2; exit 2; }
name='' build=1
for arg in "$@"; do
  case "$arg" in
    --no-build) build=0 ;;
    -*) echo "unknown argument: $arg" >&2; usage ;;
    *) [ -z "$name" ] || usage; name=$arg ;;
  esac
done
[ -n "$name" ] || usage

cd "$root"
if [ "$build" = 1 ]; then npm run build; fi
[ -f out/main/index.js ] || { echo "no build output. Drop --no-build." >&2; exit 1; }
# The same as scripts/dev-instance.sh: the MCP gateway relay is not an electron-vite output.
sh tools/mcp-gateway/build.sh --if-stale

echo "starting: $root (profile=$name)"
exec env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron . --profile="$name"
