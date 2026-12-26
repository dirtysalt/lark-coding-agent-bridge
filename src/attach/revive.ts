import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnProcess } from '../platform/spawn';
import { isAlive } from '../runtime/registry';

/**
 * Auto-revive an attached session whose terminal has exited: launch an
 * interactive `claude --resume <sessionId>` in an existing-or-new tmux window
 * (shared dedicated tmux session, default `claudehub`, one window per Claude
 * session, tagged with the `@claude_session_id` window option) and wait for it
 * to register in `~/.claude/sessions/<pid>.json` (kind: interactive) so the
 * bridge can relay messages into it again.
 */
export const DEFAULT_REVIVE_TMUX_SESSION = 'claudehub';
const DEFAULT_PERMISSION_MODE = 'bypassPermissions';
const DEFAULT_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 500;

export interface ReviveInput {
  sessionId: string;
  cwd: string;
  /** Fallback session name passed as `--name` (and window-name source). */
  name: string;
}

export type ReviveResult =
  | { ok: true; name: string }
  | { ok: false; detail: string };

export interface ReviveSessionOptions extends ReviveInput {
  tmuxSession?: string;
  permissionMode?: string;
  timeoutMs?: number;
  /** Test seams; default to the real home / Claude config dir / spawn. */
  home?: string;
  claudeConfigDir?: string;
  sessionsDir?: string;
  spawn?: typeof spawnProcess;
}

interface TmuxResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runTmux(args: string[], spawnFn: typeof spawnProcess): Promise<TmuxResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawnFn('tmux', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: String(err) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** POSIX single-quote a string for sh/zsh. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** tmux window name derived from a session title/name (unique within the tmux session). */
export function reviveWindowName(
  name: string,
  taken: (candidate: string) => boolean,
  sessionId: string,
): string {
  const base = name.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32) || 'resume';
  if (!taken(base)) return base;
  return `${base.slice(0, 27)}-${sessionId.slice(0, 4)}`;
}

export async function hasSessionTranscript(
  sessionId: string,
  claudeConfigDir = join(homedir(), '.claude'),
): Promise<boolean> {
  const projectsDir = join(claudeConfigDir, 'projects');
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (existsSync(join(projectsDir, entry.name, `${sessionId}.jsonl`))) return true;
  }
  return false;
}

/** Name of the live interactive Claude session for `sessionId`, if any. */
export async function liveSessionName(
  sessionId: string,
  sessionsDir = join(homedir(), '.claude', 'sessions'),
): Promise<string | undefined> {
  let files: string[];
  try {
    files = await readdir(sessionsDir);
  } catch {
    return undefined;
  }
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue;
    try {
      const rec = JSON.parse(await readFile(join(sessionsDir, file), 'utf8')) as {
        pid?: unknown;
        sessionId?: unknown;
        kind?: unknown;
        name?: unknown;
      };
      if (rec.sessionId !== sessionId || rec.kind !== 'interactive') continue;
      if (typeof rec.pid !== 'number' || !isAlive(rec.pid)) continue;
      if (typeof rec.name === 'string' && rec.name) return rec.name;
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function reviveClaudeSession(input: ReviveSessionOptions): Promise<ReviveResult> {
  const home = input.home ?? homedir();
  const claudeConfigDir =
    input.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude');
  const sessionsDir = input.sessionsDir ?? join(claudeConfigDir, 'sessions');
  const spawnFn = input.spawn ?? spawnProcess;
  const tmuxSession = input.tmuxSession ?? DEFAULT_REVIVE_TMUX_SESSION;
  const permissionMode = input.permissionMode ?? DEFAULT_PERMISSION_MODE;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!existsSync(input.cwd)) {
    return { ok: false, detail: `cwd 不存在: ${input.cwd}` };
  }
  if (!(await hasSessionTranscript(input.sessionId, claudeConfigDir))) {
    return { ok: false, detail: `找不到 session transcript (${input.sessionId})` };
  }

  const dir = join(home, 'tmp', 'lark-spawn', input.sessionId);
  await mkdir(dir, { recursive: true });
  const launchZsh = join(dir, 'resume.zsh');
  const launcher = join(dir, 'launcher.sh');
  await writeFile(
    launchZsh,
    [
      '#!/bin/zsh',
      `cd ${shellQuote(input.cwd)} || exit 1`,
      `exec claude --resume ${shellQuote(input.sessionId)} --name ${shellQuote(input.name)} --permission-mode ${shellQuote(permissionMode)}`,
      '',
    ].join('\n'),
  );
  // Strip the daemon's env of anything that would make the resumed claude look
  // like a bridge-spawned run; load the user's normal login environment.
  await writeFile(
    launcher,
    [
      '#!/bin/sh',
      'unset CLAUDECODE CLAUDE_CODE_SESSION_ID CLAUDE_CODE_ENTRYPOINT \\',
      '  CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_PID \\',
      '  CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_CHILD_NOTES_DIR \\',
      '  CLAUDE_CODE_SESSION_ATTENDED CLAUDE_CODE_EXECPATH LARK_CHANNEL',
      `LARK_SPAWN_SCRIPT=${shellQuote(launchZsh)}`,
      'export LARK_SPAWN_SCRIPT',
      `exec zsh -lic 'source "$LARK_SPAWN_SCRIPT"'`,
      '',
    ].join('\n'),
  );
  await chmod(launchZsh, 0o755);
  await chmod(launcher, 0o755);

  const tmuxCmd = `/bin/sh ${shellQuote(launcher)}`;
  const has = await runTmux(['has-session', '-t', `=${tmuxSession}`], spawnFn);
  let winId = '';
  if (has.code === 0) {
    const listed = await runTmux(['list-windows', '-t', `=${tmuxSession}`, '-F', '#W'], spawnFn);
    const names = new Set(listed.stdout.split('\n').map((w) => w.trim()).filter(Boolean));
    const windowName = reviveWindowName(input.name, (c) => names.has(c), input.sessionId);
    const created = await runTmux(
      [
        'new-window', '-d', '-P', '-F', '#{window_id}',
        '-t', `=${tmuxSession}`, '-n', windowName, '-c', input.cwd, tmuxCmd,
      ],
      spawnFn,
    );
    if (created.code !== 0) {
      return { ok: false, detail: `tmux new-window 失败: ${created.stderr.trim().slice(0, 200)}` };
    }
    winId = created.stdout.trim();
  } else {
    const windowName = reviveWindowName(input.name, () => false, input.sessionId);
    const created = await runTmux(
      [
        'new-session', '-d', '-P', '-F', '#{window_id}',
        '-s', tmuxSession, '-n', windowName, '-c', input.cwd, tmuxCmd,
      ],
      spawnFn,
    );
    if (created.code !== 0) {
      return { ok: false, detail: `tmux new-session 失败: ${created.stderr.trim().slice(0, 200)}` };
    }
    winId = created.stdout.trim();
  }
  if (winId) {
    await runTmux(['set-option', '-w', '-t', winId, '@claude_session_id', input.sessionId], spawnFn);
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const name = await liveSessionName(input.sessionId, sessionsDir);
    if (name) return { ok: true, name };
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return { ok: false, detail: `claude 没在 ${Math.round(timeoutMs / 1000)}s 内注册成 interactive session` };
}
