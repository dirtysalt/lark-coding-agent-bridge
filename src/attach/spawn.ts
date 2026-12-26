import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { spawnProcess, spawnProcessSync } from '../platform/spawn';
import {
  claudeLaunchScript,
  DEFAULT_PERMISSION_MODE,
  launchClaudeInTmux,
  readClaudeCommand,
} from './tmux-claude';

/**
 * Spawn a background interactive Claude Code session in a git worktree and
 * return once it has registered in ~/.claude/sessions (interactive). Shares
 * the tmux launcher with auto-revive ({@link launchClaudeInTmux}).
 */
export interface SpawnClaudeInput {
  repo?: string;
  branch?: string;
  base?: string;
  worktree?: string;
  name?: string;
  prompt?: string;
  promptFile?: string;
  permissionMode?: string;
  tmuxSession?: string;
  timeoutMs?: number;
  /** cwd used to resolve a relative --repo / default repo. */
  cwd?: string;
  /** Override the external launch command prefix (default: readClaudeCommand()). */
  claudeCommand?: string;
  /** Test seams; default to the real home / sessions dir / spawn. */
  home?: string;
  sessionsDir?: string;
  spawn?: typeof spawnProcess;
  git?: typeof spawnProcessSync;
}

export type SpawnClaudeResult =
  | {
      ok: true;
      sessionId: string;
      name: string;
      worktree: string;
      tmuxSession: string;
      windowName: string;
      launcher: string;
    }
  | { ok: false; detail: string };

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runGit(args: string[], cwd: string, gitFn: typeof spawnProcessSync): GitResult {
  const res = gitFn('git', args, { cwd, encoding: 'utf8' }) as unknown as {
    status?: number | null;
    stdout?: string | Buffer;
    stderr?: string | Buffer;
    error?: Error;
  };
  return {
    ok: res.status === 0,
    stdout: String(res.stdout ?? '').trim(),
    stderr: String(res.stderr ?? '').trim() || (res.error ? String(res.error) : ''),
  };
}

export async function spawnClaudeSession(input: SpawnClaudeInput): Promise<SpawnClaudeResult> {
  const home = input.home ?? process.env.HOME ?? '';
  const baseCwd = input.cwd ?? process.cwd();
  const gitFn = input.git ?? spawnProcessSync;
  const permissionMode = input.permissionMode ?? DEFAULT_PERMISSION_MODE;

  let repo = input.repo ? resolve(baseCwd, input.repo) : baseCwd;
  const top = runGit(['rev-parse', '--show-toplevel'], repo, gitFn);
  if (!top.ok || !top.stdout) {
    return { ok: false, detail: `不是 git 仓库: ${repo}${top.stderr ? ` (${top.stderr})` : ''}` };
  }
  repo = top.stdout;

  let branch = input.branch ?? '';
  let worktree: string;
  if (!input.worktree) {
    if (!branch) return { ok: false, detail: '--branch <branch> is required' };
    worktree = join(repo, '.claude', 'worktrees', branch.replace(/\//g, '-'));
  } else {
    worktree = isAbsolute(input.worktree) ? input.worktree : resolve(baseCwd, input.worktree);
    if (!branch) {
      const cur = runGit(['-C', worktree, 'rev-parse', '--abbrev-ref', 'HEAD'], repo, gitFn);
      branch = cur.ok ? cur.stdout : '';
    }
  }

  if (!existsSync(worktree)) {
    if (!branch) return { ok: false, detail: 'cannot determine branch; pass --branch' };
    await mkdir(dirname(worktree), { recursive: true });
    const exists = runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repo, gitFn);
    const added = exists.ok
      ? runGit(['worktree', 'add', worktree, branch], repo, gitFn)
      : runGit(['worktree', 'add', '-b', branch, worktree, input.base ?? 'HEAD'], repo, gitFn);
    if (!added.ok) {
      return { ok: false, detail: `git worktree add 失败: ${added.stderr.slice(0, 200)}` };
    }
  } else if (!existsSync(join(worktree, '.git'))) {
    return { ok: false, detail: `exists but is not a git worktree: ${worktree}` };
  }
  if (!branch) return { ok: false, detail: 'cannot determine branch; pass --branch' };

  const name = input.name ?? branch;

  // Initial prompt: explicit one wins, otherwise ask the session to pick up an
  // existing handoff.md; if neither exists the session starts idle.
  let prompt = '';
  if (input.promptFile) {
    try {
      prompt = await readFile(resolve(baseCwd, input.promptFile), 'utf8');
    } catch (err) {
      return { ok: false, detail: `prompt file 读不了: ${String(err)}` };
    }
  } else if (input.prompt) {
    prompt = input.prompt;
  }
  if (!prompt) {
    for (const h of ['handoff.md', 'HANDOFF.md', 'Handoff.md']) {
      if (existsSync(join(worktree, h))) {
        prompt = `先读当前目录的 ${h}，按里面的背景和下一步继续工作。`;
        break;
      }
    }
  }

  const sessionId = randomUUID();
  const args = [
    '--session-id', sessionId,
    '--name', name,
    '--permission-mode', permissionMode,
    ...(prompt ? [prompt] : []),
  ];
  const claudeCommand = input.claudeCommand ?? (await readClaudeCommand());
  const launched = await launchClaudeInTmux({
    sessionId,
    cwd: worktree,
    name,
    runLine: claudeLaunchScript(args, args, claudeCommand),
    tmuxSession: input.tmuxSession,
    timeoutMs: input.timeoutMs,
    home,
    sessionsDir: input.sessionsDir,
    spawn: input.spawn,
  });
  if (!launched.ok) return { ok: false, detail: launched.detail };
  return {
    ok: true,
    sessionId,
    name: launched.name,
    worktree,
    tmuxSession: launched.tmuxSession,
    windowName: launched.windowName,
    launcher: launched.launcher,
  };
}
