#!/usr/bin/env bash
# Thin wrapper: the logic lives in `lark-channel-bridge spawn` (src/attach/spawn.ts)
# and shares the tmux launcher with auto-revive (src/attach/tmux-claude.ts).
exec lark-channel-bridge spawn "$@"
