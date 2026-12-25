#!/bin/sh
# Start the opencode-bridge with the bundled Bun runtime of the opencode binary.
# Works from any checkout path: resolves its own directory. Override the binary with OPENCODE_BIN.
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$DIR" || exit 1
exec env BUN_BE_BUN=1 "${OPENCODE_BIN:-/root/.opencode/bin/opencode}" "$DIR/bridge.mjs"
