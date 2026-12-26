---
name: lark-bridge-spawn
description: Spawn a background interactive Claude Code session in a git worktree and immediately attach it to Feishu via lark-channel-bridge (a dedicated 专属群), so the user can keep driving it remotely from that group and later take it over in tmux or resume it in ClaudeHub. Use when the user says "/lark-bridge-spawn", "开一个 worktree 再开一个 session", "后台开个 session 接到飞书", "spawn a background session", or asks this session to create a worktree for a task and continue it remotely.
---

# Spawn a background Claude session in a worktree, attached to Feishu

Creates (or reuses) a git worktree, starts a real **interactive** Claude Code
session inside a detached tmux window, and attaches it to the Feishu bridge
right away (dedicated `🔗 <title>` group). The session then behaves like any
attached terminal session: every finished turn is pushed to the group, and
messages in the group are relayed into it.

## Run

One Bash call — `lark-spawn.sh` is a thin wrapper over `lark-channel-bridge spawn`
(the logic lives in the bridge; it shares the tmux launcher with auto-revive):

```bash
bash ~/.claude/skills/lark-bridge-spawn/scripts/lark-spawn.sh \
  --repo "<repo root>" --branch "<branch>" --base origin/main \
  --prompt "<initial task / instruction>"
```

Options (all optional except `--branch`, see `--help`):

- `--repo <path>` — default: git root of cwd.
- `--branch <branch>` — created from `--base` if missing. Default worktree path is
  `<repo>/.claude/worktrees/<branch with / replaced by ->` (the project convention).
- `--base <ref>` — base for a new branch. For StarRocks/CelerData pass
  `origin/main` unless the user says otherwise. Default: `HEAD`.
- `--prompt "<text>"` / `--prompt-file <file>` — initial prompt. If omitted and the
  worktree contains `handoff.md`, the session is told to read it first and continue;
  otherwise it starts idle waiting for the first Feishu message.
- `--name`, `--title` — Claude session name and Feishu group label (default: branch).
- `--tmux <session>` — dedicated tmux session name (default `claudehub`; each window carries the `@claude_session_id` tmux window option so ClaudeHub can attach to it directly); each spawn
  becomes a window in it.
- `--permission-mode` (default `bypassPermissions`), `--no-attach`.

If there is context to hand over, create the worktree first
(`git worktree add <path> -b <branch> <base>`), write `handoff.md` inside it
(see the worktree-handoff skill), then run the script — it reuses the existing
worktree and auto-detects `handoff.md`.

## Report back

Relay the script output to the user:

- the attach result line (group name / id);
- from now on, send messages in that `🔗 <title>` group to continue the session
  (no reply/@ needed); `/lark-bridge-off` in the group or terminal pauses pushes;
- takeover: `tmux attach -t claudehub` (window named after the branch), or once
  the tmux window is gone, open/resume the session in ClaudeHub — the session id
  stays the same, so the Feishu group keeps working after resuming.
