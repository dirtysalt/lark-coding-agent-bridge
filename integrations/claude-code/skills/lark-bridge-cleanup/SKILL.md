---
name: lark-bridge-cleanup
description: Disband this Claude Code session's Feishu group right away and stop pushing (lark-channel-bridge). Use as the last step of a post-merge cleanup ("merged and cleanup", "合入了，清理一下", after sr-wt-finish), or when the user says "/lark-bridge-cleanup", "删除飞书群", "解散群". To only pause pushing and keep the group, use lark-bridge-off.
---

# Delete this session's Feishu group

This cannot be undone: the group and its history are gone. A request to clean up a merged task, or to delete the group, is the approval; do not ask again. If the user only wants to pause pushing, use `/lark-bridge-off` instead.

Run it as the very last step, after everything else in the cleanup succeeded: nothing written after it, including the final summary of this turn, reaches Feishu. If the cleanup failed or something still needs the user, keep the group and say so.

Run exactly this. It only touches this session's own group; never pass another session's id, even one attached to the same worktree, unless the user names it:

```bash
lark-channel-bridge detach --session "${CLAUDE_SESSION_ID}" --delete-group
```

Report the printed result in one sentence. If it fails because the session is not attached, there is no group to delete: say nothing in a cleanup, or one sentence if the user asked for this directly. On any other error, show it and do not retry; `/lark-bridge-off` pauses instead, and the group is then disbanded after the retain window.
