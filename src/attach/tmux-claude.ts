import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveAppPaths } from '../config/app-paths';
import { spawnProcess } from '../platform/spawn';
import { isAlive } from '../runtime/registry';

/**
 * Shared launcher for background interactive Claude Code sessions (used by
 * both `spawn` and auto-`revive`): one dedicated tmux session (default
 * `claudehub`), one window per Claude session, tagged with the
 * `@claude_session_id` window option so tools like ClaudeHub can attach to the
 * same window. The Claude process starts under `zsh -lic` (the user's normal
 * login environment) with the wrapping Claude/bridge env stripped.
 */
export const DEFAULT_TMUX_SESSION = 'claudehub';
export const DEFAULT_PERMISSION_MODE = 'bypassPermissions';
export const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 500;

interface TmuxResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runTmux(args: string[], spawnFn: typeof spawnProcess = spawnProcess): Promise<TmuxResult> {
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
export function tmuxWindowName(
  name: string,
  taken: (candidate: string) => boolean,
  sessionId: string,
): string {
  const base = name.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32) || 'claude';
  if (!taken(base)) return base;
  return `${base.slice(0, 27)}-${sessionId.slice(0, 4)}`;
}

export interface LiveSessionState {
  pid: number;
  name?: string;
  kind?: string;
  /** Claude Code's session status: `busy` while a turn runs, `idle` otherwise. */
  status?: string;
  updatedAt?: number;
  statusUpdatedAt?: number;
  promptedAt?: number;
}

/** Live Claude process (interactive or bg) for `sessionId` (name may be missing), if any. */
export async function liveSession(
  sessionId: string,
  sessionsDir = join(homedir(), '.claude', 'sessions'),
): Promise<LiveSessionState | undefined> {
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
        status?: unknown;
        updatedAt?: unknown;
        statusUpdatedAt?: unknown;
        promptedAt?: unknown;
      };
      if (rec.sessionId !== sessionId || (rec.kind !== 'interactive' && rec.kind !== 'bg')) continue;
      if (typeof rec.pid !== 'number' || !isAlive(rec.pid)) continue;
      const name = typeof rec.name === 'string' && rec.name ? rec.name : undefined;
      const num = (v: unknown): number | undefined =>
        typeof v === 'number' && Number.isFinite(v) ? v : undefined;
      return {
        pid: rec.pid,
        ...(name ? { name } : {}),
        ...(typeof rec.kind === 'string' ? { kind: rec.kind } : {}),
        ...(typeof rec.status === 'string' ? { status: rec.status } : {}),
        ...(num(rec.updatedAt) !== undefined ? { updatedAt: num(rec.updatedAt) } : {}),
        ...(num(rec.statusUpdatedAt) !== undefined ? { statusUpdatedAt: num(rec.statusUpdatedAt) } : {}),
        ...(num(rec.promptedAt) !== undefined ? { promptedAt: num(rec.promptedAt) } : {}),
      };
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Name of the live interactive Claude session for `sessionId`, if any. */
export async function liveSessionName(
  sessionId: string,
  sessionsDir = join(homedir(), '.claude', 'sessions'),
): Promise<string | undefined> {
  return (await liveSession(sessionId, sessionsDir))?.name;
}

/**
 * Optional shell prefix that replaces `claude` for interactive sessions the
 * bridge spawns / resumes — same convention as `relay-command`:
 *
 *   ~/.lark-channel/claude-command          (or env LARK_BRIDGE_CLAUDE_COMMAND)
 *   $HOME/.private/files/bin/run-claude
 *
 * Lines starting with `#` are ignored. Flags are appended as "$@". Read on
 * every launch, so edits apply without a restart.
 */
export async function readClaudeCommand(
  file = join(resolveAppPaths({ rootDir: process.env.LARK_CHANNEL_HOME }).rootDir, 'claude-command'),
): Promise<string | undefined> {
  const raw = process.env.LARK_BRIDGE_CLAUDE_COMMAND ?? (await readFile(file, 'utf8').catch(() => ''));
  const cmd = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .join('\n');
  return cmd || undefined;
}

/**
 * Shell script body for launch.zsh. With a configured `command` prefix the
 * args are passed through positional params (`set -- ...; <prefix> "$@"`);
 * otherwise the native `claude` CLI runs with `fallbackArgs` (defaults to
 * `args`).
 */
export function claudeLaunchScript(
  args: string[],
  fallbackArgs: string[] = args,
  command?: string,
): string {
  if (command) {
    return [
      `set -- ${args.map(shellQuote).join(' ')}`,
      `${command} "$@"`,
    ].join('\n');
  }
  return `exec claude ${fallbackArgs.map(shellQuote).join(' ')}`;
}

/** Default tmux session holding the launched windows (env override supported). */
export function defaultTmuxSession(): string {
  return process.env.LARK_BRIDGE_TMUX_SESSION?.trim() || DEFAULT_TMUX_SESSION;
}

export interface LaunchClaudeInput {
  sessionId: string;
  cwd: string;
  /** Session name (window-name source and fallback display name). */
  name: string;
  /** zsh snippet (usually from {@link claudeLaunchScript}) run after `cd cwd`. */
  runLine: string;
  tmuxSession?: string;
  timeoutMs?: number;
  /** Test seams; default to the real home / sessions dir / spawn. */
  home?: string;
  sessionsDir?: string;
  spawn?: typeof spawnProcess;
}

export type LaunchClaudeResult =
  | { ok: true; name: string; tmuxSession: string; windowName: string; winId: string; launcher: string }
  | { ok: false; detail: string };

export async function launchClaudeInTmux(input: LaunchClaudeInput): Promise<LaunchClaudeResult> {
  const home = input.home ?? homedir();
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude');
  const sessionsDir = input.sessionsDir ?? join(claudeConfigDir, 'sessions');
  const spawnFn = input.spawn ?? spawnProcess;
  const tmuxSession = input.tmuxSession?.trim() || defaultTmuxSession();
  const timeoutMs = input.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;

  const dir = join(home, 'tmp', 'lark-spawn', input.sessionId);
  await mkdir(dir, { recursive: true });
  const launchZsh = join(dir, 'launch.zsh');
  const launcher = join(dir, 'launcher.sh');
  await writeFile(
    launchZsh,
    [
      '#!/bin/zsh',
      `cd ${shellQuote(input.cwd)} || exit 1`,
      input.runLine,
      '',
    ].join('\n'),
  );
  // Strip the daemon's env of anything that would make the new claude look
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
  let windowName = '';
  if (has.code === 0) {
    const listed = await runTmux(['list-windows', '-t', `=${tmuxSession}`, '-F', '#W'], spawnFn);
    const names = new Set(listed.stdout.split('\n').map((w) => w.trim()).filter(Boolean));
    windowName = tmuxWindowName(input.name, (c) => names.has(c), input.sessionId);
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
    windowName = tmuxWindowName(input.name, () => false, input.sessionId);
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

  const windowAlive = async (): Promise<boolean> => {
    if (!winId) return true;
    const listed = await runTmux(['list-windows', '-a', '-F', '#{window_id}'], spawnFn);
    return listed.stdout.split('\n').map((w) => w.trim()).includes(winId);
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const name = await liveSessionName(input.sessionId, sessionsDir);
    if (name) return { ok: true, name, tmuxSession, windowName, winId, launcher };
    if (!(await windowAlive())) {
      return { ok: false, detail: `tmux window 提前退出（看 ${launcher}）` };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return { ok: false, detail: `claude 没在 ${Math.round(timeoutMs / 1000)}s 内注册成 interactive session` };
}
