#!/usr/bin/env bash
# Claude Code SessionStart hook (matcher: resume): when a session is resumed,
# ask the bridge to bring its Feishu connection back (re-activates a paused
# binding for sessions that were attached before; never creates a new group).
# Never blocks or fails the session: the CLI call runs in the background.
set -u

[ "${LARK_CHANNEL:-}" = "1" ] && exit 0

payload="$(cat)"
root="${LARK_CHANNEL_HOME:-$HOME/.lark-channel}"
bin="${LARK_CHANNEL_BRIDGE_BIN:-lark-channel-bridge}"
log="$root/attached/notify-hook.log"
mkdir -p "$root/attached"
printf '%s' "$payload" | nohup "$bin" session-start --quiet >>"$log" 2>&1 &
exit 0
