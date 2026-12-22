#!/bin/sh
# Start the opencode-bridge with the bundled Bun runtime of the opencode binary.
cd /opt/opencode-bridge
exec env BUN_BE_BUN=1 /root/.opencode/bin/opencode /opt/opencode-bridge/bridge.mjs
