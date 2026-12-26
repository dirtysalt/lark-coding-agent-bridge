---
name: lark-bridge-on
description: Attach this Claude Code session to Feishu via lark-channel-bridge — each finished turn is pushed to a dedicated Feishu group (bot + you), and any message in that group continues this session. Use when the user says "/lark-bridge-on", "接到飞书", "绑定飞书", "我要出门了", "attach to lark".
---

# Attach this session to Feishu

Run this as one Bash call. It reads the session's own name — the last `custom-title` recorded in this session's Claude Code transcript, i.e. the name the session had before (e.g. set by `/rename` or carried over from a resumed session) — and passes it as `--title` so the Feishu group keeps that name instead of the bridge's derived default (like `celerdata-b0`). If the user explicitly gave a label, use `--title "<short label>"` instead of the derived `$TITLE`:

```bash
TRANSCRIPT=$(find "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects" -name "${CLAUDE_SESSION_ID}.jsonl" -type f 2>/dev/null | head -1)
TITLE=""
[ -n "$TRANSCRIPT" ] && TITLE=$(jq -r 'select(.type=="custom-title") | .customTitle' "$TRANSCRIPT" 2>/dev/null | tail -1)
if [ -n "$TITLE" ]; then
  lark-channel-bridge attach --session "${CLAUDE_SESSION_ID}" --cwd "$(pwd)" --title "$TITLE"
else
  lark-channel-bridge attach --session "${CLAUDE_SESSION_ID}" --cwd "$(pwd)"
fi
```

Then tell the user, in one or two sentences:

- the result line the command printed;
- from now on every finished turn is pushed to this session's own Feishu group (named `🔗 <title>`); just send a message in that group to continue this session — no reply/@ needed (in legacy DM mode, reply to a pushed message instead);
- messages from Feishu are delivered into this open terminal session (shown as "Message from @lark-bridge"); keep the terminal open — if it has exited, messages are not run. `/lark-bridge-off` pauses pushes (the group is kept, auto-disbanded after a few days); `/attach` in the group revives a paused session.

If the command fails:

- "bridge 没在运行": tell the user to start it (`lark-channel-bridge start`).
- "建不了专属群" / "还没有设置推送会话": tell the user to send `/sessions here` in the DM with the bot.
- anything else: show the error, do not retry.
