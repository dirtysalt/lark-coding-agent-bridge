#!/usr/bin/env bash
# One-time setup for pushing terminal Claude Code sessions to Feishu.
#
#   integrations/claude-code/install.sh
#
# 1. builds this repo and points the global `lark-channel-bridge` at it
# 2. adds the Stop hook to ~/.claude/settings.json (idempotent, backup kept)
# 3. restarts (or starts) the bridge
# (the lark-bridge-on / lark-bridge-off skills are installed separately)
# Re-running is safe.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
claude_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
hook="$here/hooks/lark-stop-hook.sh"

echo "==> build $repo"
(cd "$repo" && npx -y pnpm@10.33.0 install --frozen-lockfile >/dev/null && npx -y pnpm@10.33.0 build >/dev/null)

echo "==> global lark-channel-bridge -> $repo"
npm install -g --ignore-scripts "$repo" >/dev/null
command -v lark-channel-bridge

echo "==> Stop hook in $claude_dir/settings.json"
settings="$claude_dir/settings.json"
[ -f "$settings" ] || echo '{}' >"$settings"
cp "$settings" "$settings.bak.$(date +%Y%m%d%H%M%S)"
python3 - "$settings" "$hook" <<'PY'
import json, sys
path, hook = sys.argv[1], sys.argv[2]
with open(path) as f:
    cfg = json.load(f)
stop = cfg.setdefault("hooks", {}).setdefault("Stop", [])
present = any(h.get("command") == hook for group in stop for h in group.get("hooks", []))
if present:
    print("    already present")
else:
    stop.append({"hooks": [{"type": "command", "command": hook}]})
    with open(path, "w") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print("    added")
PY

echo "==> SessionStart (resume) hook in $claude_dir/settings.json"
python3 - "$settings" "$here/hooks/lark-session-start-hook.sh" <<'PY'
import json, sys
path, hook = sys.argv[1], sys.argv[2]
with open(path) as f:
    cfg = json.load(f)
start = cfg.setdefault("hooks", {}).setdefault("SessionStart", [])
present = any(h.get("command") == hook for group in start for h in group.get("hooks", []))
if present:
    print("    already present")
else:
    start.append({"matcher": "resume", "hooks": [{"type": "command", "command": hook}]})
    with open(path, "w") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print("    added")
PY

echo "==> restart bridge"
lark-channel-bridge restart 2>/dev/null || lark-channel-bridge start

cat <<'EOF'

Done. Last step, once: send `/sessions here` in your DM with the bot.
Then:
  /lark-bridge-on | /lark-bridge-off      inside any running session
EOF
