#!/bin/sh
# Source this before launching Claude Code against opencode-bridge.
# Replace <bridge-auth-token> with auth_token from /opt/opencode-bridge/config.json
# (same value for ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY). Never commit real values.
export ANTHROPIC_BASE_URL=http://127.0.0.1:5052
export ANTHROPIC_AUTH_TOKEN='<bridge-auth-token>'
export ANTHROPIC_API_KEY='<bridge-auth-token>'
export ANTHROPIC_MODEL=deepseek-v4.1-flash-free
export ANTHROPIC_SMALL_FAST_MODEL=deepseek-v4.1-flash-free
export CLAUDE_CODE_MAX_CONTEXT_TOKENS=2000000
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=1900000
export CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1
export CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
