---
name: lark-bridge-off
description: Stop pushing this Claude Code session's turns to Feishu (lark-channel-bridge). Use when the user says "/lark-bridge-off", "取消飞书", "我回来了", "detach from lark".
---

# Detach this session from Feishu

Run exactly:

```bash
lark-channel-bridge detach --session "${CLAUDE_SESSION_ID}"
```

Report the printed result in one sentence. Messages already pushed can still be replied to later (delivered into this session while its terminal is open); only new pushes stop. If it fails with "not attached", just say the session was not attached.
