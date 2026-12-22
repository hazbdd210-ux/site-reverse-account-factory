#!/bin/bash
set -u
N="$1"
DIR="/tmp/cc-p9-${N}"
OUT="/tmp/cc-p9-${N}-out.log"
ERR="/tmp/cc-p9-${N}-err.log"
BLOG="/tmp/cc-p9-${N}-bridge.log"
rm -rf "$DIR"; mkdir -p "$DIR"
rm -f "$OUT" "$ERR" "$BLOG"
PROMPT="You are executing an ordered checklist of $((N+1)) tool calls, one per assistant response, sequentially. Do NOT parallelize.

Step 1: Call the Bash tool exactly once, with this exact command:
mkdir -p $DIR; for i in \$(seq 1 $N); do echo \"file-\$i line1\" > $DIR/file-\$i.txt; done

Step 2: After the Bash result, make $N separate Read tool calls, one per assistant response, in this exact order:"
for i in $(seq 1 "$N"); do PROMPT="$PROMPT
$i. $DIR/file-$i.txt"; done
PROMPT="$PROMPT

RULES:
- Responses 1 through $((N+1)) must contain EXACTLY ONE tool call each: the single Bash call first, then exactly one Read call per response, in order.
- Do NOT write ANY text in responses 1 through $((N+1)). Those responses must contain ONLY the single tool call.
- Never put two tool calls in the same response. No parallel calls, no batching.
- After each tool result, immediately issue the next response with the next tool call.
- Use only Bash (step 1 only) and Read.
- If a Read errors, retry that same file once and continue.
- After the final Read result for $DIR/file-$N.txt, output exactly DONE-$N and stop.
Stopping before all $N Reads is a failure. Begin now with the single Bash call."

before=$(wc -l < /opt/opencode-bridge/bridge.log)
START=$(date -u +%s)
TOK=$(jq -r .auth_token /opt/opencode-bridge/config.json)
cd /root/.claude/skills/site-reverse-account-factory && env -i HOME=/root PATH="$PATH" TERM=xterm LANG=C.UTF-8 CLAUDE_CONFIG_DIR=/tmp/cc-bridge-cfg \
  ANTHROPIC_BASE_URL=http://127.0.0.1:5052 \
  ANTHROPIC_AUTH_TOKEN="$TOK" ANTHROPIC_API_KEY="$TOK" \
  ANTHROPIC_MODEL=deepseek-v4.1-flash-free \
  ANTHROPIC_SMALL_FAST_MODEL=deepseek-v4.1-flash-free \
  ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-v4.1-flash-free \
  ANTHROPIC_DEFAULT_OPUS_MODEL=deepseek-v4.1-flash-free \
  ANTHROPIC_DEFAULT_HAIKU_MODEL=deepseek-v4.1-flash-free \
  CLAUDE_CODE_MAX_CONTEXT_TOKENS=2000000 \
  CLAUDE_CODE_AUTO_COMPACT_WINDOW=1900000 \
  CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1 \
  CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000 \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  timeout 540 claude -p "$PROMPT" --model deepseek-v4.1-flash-free --tools "Bash,Read" --allowedTools "Bash,Read" --output-format stream-json --verbose --append-system-prompt "MANDATORY SEQUENTIAL TOOL LOOP: While any listed step remains, EVERY assistant response must contain exactly one tool call and no text. Never produce a text-only response and never end the turn until all steps are done. Only after the final Read tool result, output DONE-$N." < /dev/null > "$OUT" 2> "$ERR"
EXIT=$?
END=$(date -u +%s)
tail -n +$((before+1)) /opt/opencode-bridge/bridge.log > "$BLOG"
echo "EXIT=$EXIT DURATION=$((END-START))s FILES=$(ls $DIR 2>/dev/null | wc -l)" | tee "/tmp/cc-p9-${N}-summary.txt"
