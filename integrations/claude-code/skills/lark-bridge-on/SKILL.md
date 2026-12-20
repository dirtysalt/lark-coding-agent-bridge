---
name: lark-bridge-on
description: Attach this Claude Code session to Feishu via lark-channel-bridge — each finished turn is pushed to the Feishu DM with the bot, and replying to any of those pushed messages continues this session. Use when the user says "/lark-bridge-on", "接到飞书", "绑定飞书", "我要出门了", "attach to lark".
---

# Attach this session to Feishu

Run exactly this command (one Bash call), choosing a short label (≤ 30 chars) that says what this session is working on; if the user gave one, use theirs:

```bash
lark-channel-bridge attach --session "${CLAUDE_SESSION_ID}" --cwd "$(pwd)" --title "<short label>"
```

Then tell the user, in one or two sentences:

- the result line the command printed;
- from now on every finished turn is pushed to the Feishu DM tagged `[${CLAUDE_SESSION_ID} · label]`, and replying to any pushed message continues this same session;
- replying to a push from Feishu delivers the text into this open terminal session (shown as "Message from @lark-bridge"); keep the terminal open — if it has exited, the reply is not run. `/lark-bridge-off` stops the pushes.

If the command fails:

- "bridge 没在运行": tell the user to start it (`lark-channel-bridge start`).
- "还没有设置推送会话": tell the user to send `/sessions here` in the DM with the bot.
- anything else: show the error, do not retry.
