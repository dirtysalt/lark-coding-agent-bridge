import { spawnClaudeSession } from '../../attach/spawn';
import { runAttach } from './attach';

export interface SpawnCliOptions {
  repo?: string;
  branch?: string;
  worktree?: string;
  base?: string;
  name?: string;
  title?: string;
  prompt?: string;
  promptFile?: string;
  permissionMode?: string;
  tmux?: string;
  /** commander's `--no-attach` sets this to false; default true. */
  attach?: boolean;
}

export async function runSpawn(opts: SpawnCliOptions): Promise<void> {
  const res = await spawnClaudeSession({
    repo: opts.repo,
    branch: opts.branch,
    worktree: opts.worktree,
    base: opts.base,
    name: opts.name,
    prompt: opts.prompt,
    promptFile: opts.promptFile,
    permissionMode: opts.permissionMode,
    tmuxSession: opts.tmux,
  });
  if (!res.ok) {
    console.error(`error: ${res.detail}`);
    process.exitCode = 1;
    return;
  }
  const title = opts.title ?? res.name;
  console.log(`session_id: ${res.sessionId}`);
  console.log(`session_name: ${res.name}`);
  console.log(`worktree: ${res.worktree}`);
  console.log(`tmux: ${res.tmuxSession}:${res.windowName}`);
  console.log(`launcher: ${res.launcher}`);
  if (opts.attach !== false) {
    try {
      await runAttach({ session: res.sessionId, cwd: res.worktree, title });
    } catch (err) {
      console.error(
        `warning: attach failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  console.log(`takeover: tmux attach -t ${res.tmuxSession} (window: ${res.windowName})`);
}
