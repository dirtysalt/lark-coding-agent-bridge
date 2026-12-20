---
name: lark-bridge-on
description: Attach this Claude Code session to Feishu via lark-channel-bridge — each finished turn is pushed to a dedicated Feishu group (bot + you), and any message in that group continues this session. Use when the user says "/lark-bridge-on", "接到飞书", "绑定飞书", "我要出门了", "attach to lark".
---

# Attach this session to Feishu

Run exactly this command (one Bash call). Omit `--title` so the bridge uses the name Claude Code registered for this session (the same name SendMessage uses); only add `--title "<short label>"` if the user explicitly gave a label:

```bash
lark-channel-bridge attach --session "${CLAUDE_SESSION_ID}" --cwd "$(pwd)"
```

Then tell the user, in one or two sentences:

- the result line the command printed;
- from now on every finished turn is pushed to this session's own Feishu group (named `🔗 <title>`); just send a message in that group to continue this session — no reply/@ needed (in legacy DM mode, reply to a pushed message instead);
- messages from Feishu are delivered into this open terminal session (shown as "Message from @lark-bridge"); keep the terminal open — if it has exited, messages are not run. `/lark-bridge-off` pauses pushes (the group is kept, auto-disbanded after a few days); `/reattach` in the group revives a paused session.

If the command fails:

- "bridge 没在运行": tell the user to start it (`lark-channel-bridge start`).
- "建不了专属群" / "还没有设置推送会话": tell the user to send `/sessions here` in the DM with the bot.
- anything else: show the error, do not retry.
