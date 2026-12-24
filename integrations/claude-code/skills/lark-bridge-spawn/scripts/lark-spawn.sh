#!/usr/bin/env bash
# Spawn a background interactive Claude Code session in a git worktree and
# attach it to Feishu via lark-channel-bridge (a dedicated 专属群 is created
# immediately, so the session can be driven remotely from that group).
#
# All spawned sessions share one dedicated tmux session (default: claudehub),
# one window per spawned Claude session.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: lark-spawn.sh --branch <branch> [options]

Options:
  --repo <path>            repository root (default: git root of cwd)
  --branch <branch>        branch to check out (created from --base if missing)
  --base <ref>             base ref when creating the branch (default: HEAD)
  --worktree <path>        worktree path (default: <repo>/.claude/worktrees/<branch with / -> ->)
  --name <name>            Claude session name (default: branch)
  --title <label>          Feishu attach group label (default: branch)
  --prompt <text>          initial prompt (default: read handoff.md if present)
  --prompt-file <file>     read the initial prompt from a file
  --permission-mode <m>    claude --permission-mode (default: bypassPermissions)
  --tmux <name>            dedicated tmux session holding the windows (default: claudehub)
  --no-attach              skip lark-channel-bridge attach
  -h, --help               show this help
EOF
}

repo=""
branch=""
worktree=""
base=""
name=""
title=""
prompt=""
prompt_file=""
permission_mode="bypassPermissions"
attach=1
tmux_session="claudehub"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) repo="${2:?missing value}"; shift 2 ;;
    --branch) branch="${2:?missing value}"; shift 2 ;;
    --worktree) worktree="${2:?missing value}"; shift 2 ;;
    --base) base="${2:?missing value}"; shift 2 ;;
    --name) name="${2:?missing value}"; shift 2 ;;
    --title) title="${2:?missing value}"; shift 2 ;;
    --prompt) prompt="${2:?missing value}"; shift 2 ;;
    --prompt-file) prompt_file="${2:?missing value}"; shift 2 ;;
    --permission-mode) permission_mode="${2:?missing value}"; shift 2 ;;
    --tmux) tmux_session="${2:?missing value}"; shift 2 ;;
    --no-attach) attach=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

die() { echo "error: $*" >&2; exit 1; }

command -v tmux >/dev/null 2>&1 || die "tmux not found"
command -v claude >/dev/null 2>&1 || die "claude not found"
command -v lark-channel-bridge >/dev/null 2>&1 || die "lark-channel-bridge not found"
[ -n "$branch" ] || [ -n "$worktree" ] || die "--branch <branch> is required"

repo="${repo:-$(git rev-parse --show-toplevel)}"
repo="$(cd "$repo" && git rev-parse --show-toplevel)"

# Default worktree path follows the project convention:
#   <root>/.claude/worktrees/<branch with '/' replaced by '-'>
path_name="${branch//\//-}"
if [ -z "$worktree" ]; then
  worktree="$repo/.claude/worktrees/$path_name"
else
  case "$worktree" in
    /*) ;;
    *) worktree="$PWD/$worktree" ;;
  esac
  if [ -z "$branch" ]; then
    branch="$(git -C "$worktree" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  fi
fi

if [ ! -e "$worktree" ]; then
  [ -n "$branch" ] || die "cannot determine branch; pass --branch"
  path_name="${branch//\//-}"
  mkdir -p "$(dirname "$worktree")"
  if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then
    git -C "$repo" worktree add "$worktree" "$branch" >&2
  else
    git -C "$repo" worktree add -b "$branch" "$worktree" "${base:-HEAD}" >&2
  fi
elif [ ! -e "$worktree/.git" ]; then
  die "exists but is not a git worktree: $worktree"
fi
[ -n "$branch" ] || die "cannot determine branch; pass --branch"
path_name="${branch//\//-}"

name="${name:-$branch}"
title="${title:-$name}"

if command -v uuidgen >/dev/null 2>&1; then
  uuid="$(uuidgen | tr '[:upper:]' '[:lower:]')"
else
  uuid="$(python3 -c 'import uuid; print(uuid.uuid4())')"
fi

# Initial prompt: explicit one wins, otherwise ask the session to pick up an
# existing handoff.md; if neither exists the session starts idle.
if [ -n "$prompt_file" ]; then
  [ -f "$prompt_file" ] || die "prompt file not found: $prompt_file"
  prompt="$(cat "$prompt_file")"
fi
if [ -z "$prompt" ]; then
  for h in handoff.md HANDOFF.md Handoff.md; do
    if [ -f "$worktree/$h" ]; then
      prompt="先读当前目录的 $h，按里面的背景和下一步继续工作。"
      break
    fi
  done
fi

spawn_dir="$HOME/tmp/lark-spawn/$uuid"
mkdir -p "$spawn_dir"
prompt_path=""
if [ -n "$prompt" ]; then
  prompt_path="$spawn_dir/prompt.txt"
  printf '%s' "$prompt" >"$prompt_path"
fi

# launch.zsh runs the interactive claude in the worktree (zsh login+interactive
# so it gets the user's normal terminal environment).
launch_zsh="$spawn_dir/launch.zsh"
{
  echo '#!/bin/zsh'
  printf 'cd %q || exit 1\n' "$worktree"
  if [ -n "$prompt_path" ]; then
    printf 'exec claude --session-id %q --name %q --permission-mode %q "$(cat %q)"\n' \
      "$uuid" "$name" "$permission_mode" "$prompt_path"
  else
    printf 'exec claude --session-id %q --name %q --permission-mode %q\n' \
      "$uuid" "$name" "$permission_mode"
  fi
} >"$launch_zsh"
chmod +x "$launch_zsh"

# launcher.sh runs under tmux: strip the wrapping session's Claude/bridge env
# so the new session is a clean top-level session, then load the login shell
# environment like a normal terminal would.
launcher="$spawn_dir/launcher.sh"
{
  echo '#!/bin/sh'
  echo 'unset CLAUDECODE CLAUDE_CODE_SESSION_ID CLAUDE_CODE_ENTRYPOINT \'
  echo '  CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_PID \'
  echo '  CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_CHILD_NOTES_DIR \'
  echo '  CLAUDE_CODE_SESSION_ATTENDED CLAUDE_CODE_EXECPATH LARK_CHANNEL'
  printf 'LARK_SPAWN_SCRIPT=%q\n' "$launch_zsh"
  echo 'export LARK_SPAWN_SCRIPT'
  echo "exec zsh -lic 'source \"\$LARK_SPAWN_SCRIPT\"'"
} >"$launcher"
chmod +x "$launcher"

# One dedicated tmux session holds all spawned interactive claudes, one window
# per session. Window name mirrors the branch (sanitized, unique within the
# tmux session).
window_name="$(printf '%s' "$path_name" | tr -c 'A-Za-z0-9_-' '-' | cut -c1-32)"
[ -n "$window_name" ] || window_name="claude"
tmux_cmd="/bin/sh '$launcher'"
if tmux has-session -t "=$tmux_session" 2>/dev/null; then
  if tmux list-windows -t "=$tmux_session" -F '#W' | grep -qx "$window_name"; then
    window_name="${window_name}-${uuid:0:4}"
  fi
  win_id="$(tmux new-window -d -P -F '#{window_id}' -t "=$tmux_session" -n "$window_name" -c "$worktree" "$tmux_cmd")"
else
  win_id="$(tmux new-session -d -P -F '#{window_id}' -s "$tmux_session" -n "$window_name" -c "$worktree" "$tmux_cmd")"
fi
# Window option mapping the tmux window to its Claude Code session id; tools
# like ClaudeHub read it via `tmux list-windows -F '#{@claude_session_id}'`.
tmux set-option -w -t "$win_id" @claude_session_id "$uuid"

window_alive() {
  tmux list-windows -a -F '#{window_id}' 2>/dev/null | grep -qx "$win_id"
}

registered=0
for _ in $(seq 1 60); do
  window_alive || break
  if grep -Eqs "\"sessionId\"[[:space:]]*:[[:space:]]*\"$uuid\"" "$HOME/.claude/sessions/"*.json 2>/dev/null; then
    registered=1
    break
  fi
  sleep 0.5
done

if [ "$registered" != 1 ]; then
  echo "warning: session $uuid did not register within 30s (tmux: $tmux_session:$window_name)" >&2
  window_alive || echo "warning: tmux window exited (launcher: $launcher)" >&2
fi

attach_out=""
if [ "$attach" = 1 ]; then
  if attach_out="$(lark-channel-bridge attach --session "$uuid" --cwd "$worktree" --title "$title" 2>&1)"; then
    :
  else
    echo "warning: attach failed: $attach_out" >&2
    attach_out=""
  fi
fi

echo "session_id: $uuid"
echo "session_name: $name"
echo "worktree: $worktree"
echo "tmux: $tmux_session:$window_name"
echo "launcher: $launcher"
[ -n "$attach_out" ] && echo "attach: $attach_out"
echo "takeover: tmux attach -t $tmux_session (window: $window_name)"
