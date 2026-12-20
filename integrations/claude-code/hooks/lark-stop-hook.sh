#!/usr/bin/env bash
# Claude Code Stop hook: push the end of a local turn to the Feishu DM for
# sessions attached with `lark-channel-bridge attach`.
#
# - Sessions that are not attached cost one file test, no node startup.
# - Runs the bridge spawns itself (`claude -p`, env LARK_CHANNEL=1) are skipped:
#   the bridge already posts their result itself.
# - Never blocks or fails the session: the notify runs in the background.
set -u

[ "${LARK_CHANNEL:-}" = "1" ] && exit 0

payload="$(cat)"
sid="$(printf '%s' "$payload" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
[ -n "$sid" ] || exit 0

root="${LARK_CHANNEL_HOME:-$HOME/.lark-channel}"
[ -f "$root/attached/$sid" ] || exit 0

bin="${LARK_CHANNEL_BRIDGE_BIN:-lark-channel-bridge}"
log="$root/attached/notify-hook.log"
printf '%s' "$payload" | nohup "$bin" notify --session "$sid" --hook-input --quiet >>"$log" 2>&1 &
exit 0
