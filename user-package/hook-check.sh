#!/usr/bin/env bash
# Muse Bridge hook detector: peeks queue count (~30s interval),
# wakes Muse ONLY when a message waits. No agent turn / quota burn
# while idle. Uses count-only peek token, never the full API key.
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

CONFIG_DIR="${MUSE_BRIDGE_CONFIG_DIR:-$HOME/.config/muse-bridge}"
BASE="${MUSE_BRIDGE_URL:-}"
# Self-host installs save their own Worker URL in base_url.
if [ -z "$BASE" ] && [ -r "$CONFIG_DIR/base_url" ]; then BASE="$(cat "$CONFIG_DIR/base_url")"; fi
BASE="${BASE:-https://muse-bridge.stagmusic4.workers.dev}"
PEEK_FILE="$CONFIG_DIR/peek_key"
HATCH_HOOK_STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/hooks/state}"
STATE="$HATCH_HOOK_STATE_DIR/last-wake"
mkdir -p "$HATCH_HOOK_STATE_DIR"

if [ ! -r "$PEEK_FILE" ]; then
  silent "bridge not paired (no peek key)" '{}'
  exit 0
fi
KEY="$(cat "$PEEK_FILE")"
RESP="$(curl --fail --silent --show-error --max-time 10 \
  -H "Authorization: Bearer $KEY" "$BASE/api/peek" 2>/dev/null || true)"
PENDING="$(printf '%s' "$RESP" | jq -r '.pending // empty' 2>/dev/null || true)"
if [ -z "$PENDING" ]; then
  log "peek inconclusive" '{}'
  silent "peek failed, retry next poll" '{}'
  exit 0
fi
if [ "$PENDING" -eq 0 ]; then
  [ "${HATCH_HOOK_DRY_RUN:-0}" = "1" ] || rm -f "$STATE"
  silent "queue empty" '{"pending":0}'
  exit 0
fi
NOW="$(date +%s)"
LAST="$(cat "$STATE" 2>/dev/null || echo 0)"
# Wake at most once per 10 minutes while messages wait (agent may be
# mid-task); a fresh message after processing wakes immediately
# because processing clears the queue and resets via empty polls.
if [ $((NOW - LAST)) -lt 600 ] && [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
  silent "already woke recently" "{\"pending\":$PENDING}"
  exit 0
fi
if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then echo "$NOW" > "$STATE"; fi
wake "telegram message waiting" "{\"pending\":$PENDING}"
