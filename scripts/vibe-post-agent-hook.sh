#!/bin/sh
# Vibe post_agent hook: enforce tierkeep capture at the END of every main-agent
# turn (write-side memory continuity), WITHOUT requiring any visible marker in
# the agent's reply. Vibe runs this once per turn, after the model's final
# response; the payload on stdin carries the turn context.
#
# Payload fields (JSON on stdin): session_id, transcript_path, cwd, agent_name,
# turn_id, response_text. Used here: turn_id, transcript_path, response_text.
#
# Detection strategy (no marker in the reply needed):
#   1. legacy: response_text still containing TK-CAPTURED / TK-NOTHING passes
#      (backwards compat with older installs);
#   2. turn-scoped: grep the transcript for this turn_id; if any of this
#      turn's lines mention a remember call (mcp_tierkeep.remember /
#      "tierkeep remember" / "tkeep remember"), the capture happened -> allow
#      (and sync the state counter so the next no-capture turn still gets
#      its nag);
#   3. global-count fallback + once-per-turn nag: count all remember matches
#      in the whole transcript and compare against a persisted counter in
#      $VIBE_HOME/cache/tierkeep-post-agent-state (line 1 = count,
#      line 2 = last denied turn_id, updated atomically via tmp + mv). If the
#      count grew since the last check, allow. If this turn_id was already
#      denied once, allow (nag fires at most once per turn). Otherwise deny
#      once so Vibe retries and the agent gets another chance to call
#      mcp_tierkeep.remember. match = "main" in hooks.toml exempts subagents.
#
# Install (see docs/harness-instruction.md):
#   mkdir -p ~/.vibe/hooks
#   cp scripts/vibe-post-agent-hook.sh ~/.vibe/hooks/tierkeep-post-agent.sh
#   chmod +x ~/.vibe/hooks/tierkeep-post-agent.sh
#   ~/.vibe/hooks.toml:
#     [[hooks]]
#     name = "tierkeep-remember-check"
#     type = "post_agent"
#     match = "main"
#     command = "/bin/sh ~/.vibe/hooks/tierkeep-post-agent.sh"
#     timeout = 5.0
#
# Fail-open by design: any error (no jq, bad payload, unreadable transcript or
# state file) exits 0 with empty stdout, so the turn is always allowed through.
set -u

payload=$(cat)

turn_id=$(printf '%s' "$payload" | jq -r '.turn_id // empty' 2>/dev/null) || exit 0
response=$(printf '%s' "$payload" | jq -r '.response_text // empty' 2>/dev/null) || exit 0
transcript=$(printf '%s' "$payload" | jq -r '.transcript_path // empty' 2>/dev/null) || exit 0

REMEMBER_RE='mcp_tierkeep[.]remember|tierkeep remember|tkeep remember'

# Legacy markers still pass.
case "$response" in
  *TK-CAPTURED*|*TK-NOTHING*) exit 0 ;;
esac

# Once-per-turn nag state: $VIBE_HOME/cache/tierkeep-post-agent-state
# line 1 = remember-call count, line 2 = last denied turn_id.
VIBE_HOME="${VIBE_HOME:-$HOME/.vibe}"
umask 077
state_dir="$VIBE_HOME/cache"
state_file="$state_dir/tierkeep-post-agent-state"
mkdir -p "$state_dir" 2>/dev/null || exit 0

write_state() {
  # atomic update: tmp file + mv
  tmp=$(mktemp "$state_file.XXXXXXXX") || return 1
  if printf '%s\n%s\n' "$1" "$2" > "$tmp" 2>/dev/null && mv -f "$tmp" "$state_file" 2>/dev/null; then
    return 0
  fi
  rm -f "$tmp" 2>/dev/null
  return 1
}

# Global count of remember calls across the whole transcript (0 when the
# transcript is empty/missing).
count=0
if [ -n "$transcript" ] && [ -e "$transcript" ]; then
  count=$(grep -rhoE -- "$REMEMBER_RE" "$transcript" 2>/dev/null | wc -l | tr -d '[:space:]')
  case "$count" in ''|*[!0-9]*) count=0 ;; esac
fi

count0=0
turn0=""
if [ -f "$state_file" ]; then
  count0=$(sed -n '1p' "$state_file" 2>/dev/null | tr -d '[:space:]')
  turn0=$(sed -n '2p' "$state_file" 2>/dev/null)
  case "$count0" in ''|*[!0-9]*) count0=0 ;; esac
fi

# Turn-scoped capture detection: did a remember call happen in THIS turn?
turn_hit=0
if [ -n "$transcript" ] && [ -n "$turn_id" ] && [ -e "$transcript" ]; then
  if [ -d "$transcript" ]; then
    if grep -rF -- "$turn_id" "$transcript" 2>/dev/null | grep -qE "$REMEMBER_RE"; then
      turn_hit=1
    fi
  else
    if grep -F -- "$turn_id" "$transcript" 2>/dev/null | grep -qE "$REMEMBER_RE"; then
      turn_hit=1
    fi
  fi
fi

if [ "$turn_hit" -eq 1 ]; then
  # Capture happened in this turn: allow, keep the counter in sync (and the
  # old last-denied turn) so the nag is not delayed by this capture.
  write_state "$count" "$turn0" || exit 0
  exit 0
fi

if [ "$count" -gt "$count0" ]; then
  # New remember calls appeared since the last check: allow, keep old turn0.
  write_state "$count" "$turn0" || exit 0
  exit 0
fi

if [ -n "$turn_id" ] && [ "$turn_id" = "$turn0" ]; then
  # Already nagged once this turn: allow.
  exit 0
fi

# Deny once so the agent retries (Vibe's per-turn retry budget is shared —
# 3 retries per turn — and this nag fires at most once per turn anyway).
write_state "$count" "$turn_id" || exit 0

jq -n --arg reason "tierkeep capture check: before finishing, scan this turn for durable knowledge worth keeping across sessions — a decision, a working solution, a fact or preference about the user or their setup, an open question. If any, call MCP tool mcp_tierkeep.remember (kind, body, scope repo|tree|user; use user only when the memory should be shared across all projects) for each. If nothing qualifies, just finish normally — this check fires at most once per turn." \
  '{decision: "deny", reason: $reason}'
exit 0
