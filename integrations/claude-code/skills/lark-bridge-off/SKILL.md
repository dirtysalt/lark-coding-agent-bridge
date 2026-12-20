---
name: lark-bridge-off
description: Stop pushing this Claude Code session's turns to Feishu (lark-channel-bridge). Use when the user says "/lark-bridge-off", "取消飞书", "我回来了", "detach from lark".
---

# Detach this session from Feishu

Run exactly:

```bash
lark-channel-bridge detach --session "${CLAUDE_SESSION_ID}"
```

Report the printed result in one sentence. Pushing pauses; the session's group is kept (renamed `⏸ label`) so history stays, and is disbanded automatically after the retain window (default 7 days; `/sessions cleanup` in Feishu deletes it now). Sending `/reattach` in that group revives it right away (same as running `/lark-bridge-on` again, which reuses the group). In legacy DM mode, messages already pushed can still be replied to. If it fails with "not attached", just say the session was not attached.
