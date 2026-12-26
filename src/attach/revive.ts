import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnProcess } from '../platform/spawn';
import {
  claudeLaunchScript,
  DEFAULT_PERMISSION_MODE,
  DEFAULT_TMUX_SESSION,
  launchClaudeInTmux,
  liveSession,
  readClaudeCommand,
} from './tmux-claude';

export { liveSessionName, shellQuote } from './tmux-claude';
export const DEFAULT_REVIVE_TMUX_SESSION = DEFAULT_TMUX_SESSION;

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
  /** Override the external launch command prefix (default: readClaudeCommand()). */
  claudeCommand?: string;
  /** Test seams; default to the real home / Claude config dir / spawn. */
  home?: string;
  claudeConfigDir?: string;
  sessionsDir?: string;
  spawn?: typeof spawnProcess;
}

/** Path of the transcript jsonl for `sessionId` under ~/.claude/projects, if any. */
export async function findSessionTranscript(
  sessionId: string,
  claudeConfigDir = join(homedir(), '.claude'),
): Promise<string | undefined> {
  const projectsDir = join(claudeConfigDir, 'projects');
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(projectsDir, entry.name, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export async function hasSessionTranscript(
  sessionId: string,
  claudeConfigDir = join(homedir(), '.claude'),
): Promise<boolean> {
  return (await findSessionTranscript(sessionId, claudeConfigDir)) !== undefined;
}

export interface TranscriptMeta {
  /** Model of the last main-loop assistant message (e.g. deepseek-flash, claude-opus-5-6). */
  model?: string;
  /** Last custom session title recorded in the transcript. */
  title?: string;
}

/** Read the last model / custom title recorded in a Claude Code transcript jsonl. */
export async function readTranscriptMeta(transcriptPath: string): Promise<TranscriptMeta> {
  let raw: string;
  try {
    raw = await readFile(transcriptPath, 'utf8');
  } catch {
    return {};
  }
  let model: string | undefined;
  let title: string | undefined;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let evt: { type?: unknown; isSidechain?: unknown; customTitle?: unknown; message?: { model?: unknown } };
    try {
      evt = JSON.parse(line) as typeof evt;
    } catch {
      continue;
    }
    if (evt.type === 'custom-title' && typeof evt.customTitle === 'string' && evt.customTitle) {
      title = evt.customTitle;
    } else if (evt.type === 'assistant' && evt.isSidechain !== true) {
      const m = evt.message?.model;
      if (typeof m === 'string' && m && m !== '<synthetic>') model = m;
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(title ? { title } : {}),
  };
}

/**
 * Shell script body for launch.zsh that resumes the session. Uses the
 * external `claude-command` hook when configured (it decides provider/model:
 * e.g. `run-claude --resume <id>` reads the last model from the transcript);
 * otherwise falls back to the native `claude` CLI, passing `--model` only for
 * a claude-* model.
 */
export function buildResumeInvocation(input: {
  sessionId: string;
  name: string;
  permissionMode: string;
  model?: string;
  claudeCommand?: string;
}): string {
  const args = [
    '--resume', input.sessionId,
    '--name', input.name,
    '--permission-mode', input.permissionMode,
  ];
  const model = input.model;
  const fallback = model && model.startsWith('claude-') ? ['--model', model, ...args] : args;
  return claudeLaunchScript(args, fallback, input.claudeCommand);
}

export async function reviveClaudeSession(input: ReviveSessionOptions): Promise<ReviveResult> {
  const home = input.home ?? homedir();
  const claudeConfigDir =
    input.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude');
  const sessionsDir = input.sessionsDir ?? join(claudeConfigDir, 'sessions');
  const permissionMode = input.permissionMode ?? DEFAULT_PERMISSION_MODE;

  if (!existsSync(input.cwd)) {
    return { ok: false, detail: `cwd 不存在: ${input.cwd}` };
  }
  const transcript = await findSessionTranscript(input.sessionId, claudeConfigDir);
  if (!transcript) {
    return { ok: false, detail: `找不到 session transcript (${input.sessionId})` };
  }
  // Never spawn a second process on a transcript that already has a live
  // interactive claude (e.g. resumed in ClaudeHub): only relay to it.
  const existing = await liveSession(input.sessionId, sessionsDir);
  if (existing) {
    return existing.name
      ? { ok: true, name: existing.name }
      : {
          ok: false,
          detail: `session 已有活着的进程 (pid ${existing.pid})，但没有注册 name，未重复 resume`,
        };
  }
  // Resume on the model the session last used (the user mixes Claude and
  // DeepSeek sessions); the transcript's last main-loop assistant message
  // records it, and its last custom-title is the freshest session name.
  const meta = await readTranscriptMeta(transcript);
  const name = meta.title ?? input.name;

  const claudeCommand = input.claudeCommand ?? (await readClaudeCommand());
  const res = await launchClaudeInTmux({
    sessionId: input.sessionId,
    cwd: input.cwd,
    name,
    runLine: buildResumeInvocation({
      sessionId: input.sessionId,
      name,
      permissionMode,
      model: meta.model,
      claudeCommand,
    }),
    tmuxSession: input.tmuxSession,
    timeoutMs: input.timeoutMs,
    home,
    sessionsDir,
    spawn: input.spawn,
  });
  return res.ok ? { ok: true, name: res.name } : { ok: false, detail: res.detail };
}
