import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveAppPaths } from '../../config/app-paths';
import { readActiveProfile } from '../../config/profile-store';
import { readAttachApiSidecar } from '../../attach/server';
import { lastTurnTextFromFile } from '../../attach/transcript';
import { isAlive } from '../../runtime/registry';

interface ProfileOpt {
  profile?: string;
}

export interface AttachCliOptions extends ProfileOpt {
  session: string;
  cwd?: string;
  title?: string;
}

export interface NotifyCliOptions extends ProfileOpt {
  session: string;
  text?: string;
  transcript?: string;
  /** Exit 0 silently when the session is not attached (hook mode). */
  quiet?: boolean;
  /** Read a Claude Code Stop-hook payload (JSON) from stdin. */
  hookInput?: boolean;
}

export interface DetachCliOptions extends ProfileOpt {
  session: string;
  /** Disband the session's group right away instead of keeping it. */
  deleteGroup?: boolean;
}

export interface SessionsCliOptions extends ProfileOpt {
  json?: boolean;
  cleanup?: boolean;
  retain?: string;
}

export async function runAttach(opts: AttachCliOptions): Promise<void> {
  if (process.env.LARK_CHANNEL === '1') {
    console.log('这个 session 是飞书里的 bridge 启动的，本来就在飞书里对话，不需要 attach。');
    return;
  }
  const body = {
    sessionId: opts.session,
    cwd: opts.cwd ?? process.cwd(),
    ...(opts.title ? { title: opts.title } : {}),
  };
  const res = (await call(opts, 'POST', '/attach', body)) as {
    created: boolean;
    mode: 'group' | 'hub';
    entry: { sessionId: string; title: string; chatId?: string };
  };
  if (res.mode === 'group') {
    console.log(
      `✓ ${res.created ? '已绑定' : '已刷新绑定'} session ${res.entry.sessionId}（${res.entry.title}），专属群 ${res.entry.chatId}：每轮结束推送到这个群，直接在群里发消息就会送进这个 session`,
    );
  } else {
    console.log(
      `✓ ${res.created ? '已绑定' : '已刷新绑定'} session ${res.entry.sessionId}（${res.entry.title}），之后每轮结束推送到飞书私聊；回复推送即给这个 session 发消息`,
    );
  }
}

export async function runNotify(opts: NotifyCliOptions): Promise<void> {
  const rootDir = resolveAppPaths({ rootDir: process.env.LARK_CHANNEL_HOME }).rootDir;
  // Fast path for hooks: only attached sessions have a marker; the marker
  // names the owning profile.
  const marker = await readFile(join(rootDir, 'attached', opts.session), 'utf8').catch(() => '');
  if (!marker.trim()) {
    if (opts.quiet) return;
    throw new Error(`session ${opts.session} 没有绑定，先执行 attach`);
  }
  const profile = opts.profile ?? marker.trim();
  let text = opts.text ?? '';
  let transcript = opts.transcript;
  if (opts.hookInput) {
    const payload = parseHookPayload(await readStdin());
    if (!text) text = payload.last_assistant_message ?? '';
    transcript ??= payload.transcript_path;
  }
  if (!text && transcript) text = await lastTurnTextFromFile(transcript).catch(() => '');
  if (!text.trim()) return;
  try {
    await call({ profile }, 'POST', '/notify', { sessionId: opts.session, text });
  } catch (err) {
    if (opts.quiet) {
      // Hooks must never block the session on a bridge problem.
      console.error(`lark-channel-bridge notify: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    throw err;
  }
}

export async function runDetach(opts: DetachCliOptions): Promise<void> {
  const rootDir = resolveAppPaths({ rootDir: process.env.LARK_CHANNEL_HOME }).rootDir;
  const marker = await readFile(join(rootDir, 'attached', opts.session), 'utf8').catch(() => '');
  const profile = opts.profile ?? (marker.trim() || undefined);
  const res = (await call({ profile }, 'POST', '/detach', {
    sessionId: opts.session,
    ...(opts.deleteGroup ? { deleteGroup: true } : {}),
  })) as { entry: { chatId?: string }; groupDeleted: boolean };
  if (opts.deleteGroup && res.groupDeleted) {
    console.log(`✓ 已解除 session ${opts.session} 的终端通知，并解散了专属群`);
  } else if (res.entry.chatId) {
    console.log(`✓ 已暂停 session ${opts.session} 的推送（群 ${res.entry.chatId} 保留，到期自动解散）`);
  } else {
    console.log(`✓ 已解除 session ${opts.session} 的终端通知`);
  }
}

export async function runSessions(opts: SessionsCliOptions): Promise<void> {
  if (opts.cleanup) {
    const res = (await call(opts, 'POST', '/cleanup', {})) as { sessionIds: string[] };
    console.log(res.sessionIds.length > 0 ? `✓ 已清理 ${res.sessionIds.length} 个已暂停的 session: ${res.sessionIds.join(', ')}` : '没有已暂停的 session 需要清理。');
    return;
  }
  if (opts.retain !== undefined) {
    const res = (await call(opts, 'POST', '/retain', { days: Number(opts.retain) })) as { retainDays: number };
    console.log(`✓ 已暂停的 session 群保留 ${res.retainDays} 天后自动解散（0 = 不自动删）`);
    return;
  }
  const res = (await call(opts, 'GET', '/sessions')) as {
    hubChatId: string | null;
    sessions: Array<{
      sessionId: string;
      title: string;
      host: string;
      cwd: string;
      updatedAt: number;
      chatId?: string;
      status?: 'active' | 'inactive';
      detachedAt?: number;
    }>;
  };
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`推送会话: ${res.hubChatId ?? '(未设置，在和 bot 的私聊里发 /sessions here)'}`);
  for (const s of res.sessions) {
    const state = s.status === 'inactive' ? '已暂停' : '活跃';
    const where = s.chatId ? `群 ${s.chatId}` : '私聊回复模式';
    console.log(`${s.sessionId}  ${state}  ${where}  ${new Date(s.updatedAt).toLocaleString()}  ${s.title}  ${s.cwd}`);
  }
}

function parseHookPayload(raw: string): {
  session_id?: string;
  source?: string;
  cwd?: string;
  last_assistant_message?: string;
  transcript_path?: string;
} {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      ...(typeof parsed.session_id === 'string' ? { session_id: parsed.session_id } : {}),
      ...(typeof parsed.source === 'string' ? { source: parsed.source } : {}),
      ...(typeof parsed.cwd === 'string' ? { cwd: parsed.cwd } : {}),
      ...(typeof parsed.last_assistant_message === 'string'
        ? { last_assistant_message: parsed.last_assistant_message }
        : {}),
      ...(typeof parsed.transcript_path === 'string' ? { transcript_path: parsed.transcript_path } : {}),
    };
  } catch {
    return {};
  }
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function call(
  opts: ProfileOpt,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<unknown> {
  const rootDir = process.env.LARK_CHANNEL_HOME;
  const profile = opts.profile ?? (await readActiveProfile(rootDir)) ?? 'claude';
  const appPaths = resolveAppPaths({ rootDir, profile });
  const sidecar = await readAttachApiSidecar(join(appPaths.profileDir, 'attach-api.json'));
  if (!sidecar || !isAlive(sidecar.pid)) {
    throw new Error(
      `profile「${profile}」的 bridge 没在运行（找不到 attach API）。先启动：lark-channel-bridge start --profile ${profile}`,
    );
  }
  const res = await fetch(`${sidecar.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-ui-token': sidecar.token },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(payload.error ?? `HTTP ${res.status}`);
  return payload;
}

export interface SessionStartCliOptions extends ProfileOpt {
  /** Never fail (hook mode). */
  quiet?: boolean;
}

/**
 * Claude Code SessionStart hook: when an existing session is resumed, make sure
 * its Feishu connection comes back. Only sessions attached before are touched
 * (an entry exists in some profile's attached.json); a paused binding is
 * re-activated and its group restored. Never creates a group for a
 * never-attached session.
 */
export async function runSessionStart(opts: SessionStartCliOptions = {}): Promise<void> {
  if (process.env.LARK_CHANNEL === '1') return;
  const raw = await readStdin();
  try {
    const msg = await handleSessionStartPayload(raw, opts);
    if (msg) console.log(msg);
  } catch (err) {
    if (opts.quiet) {
      console.error(`lark-channel-bridge session-start: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    throw err;
  }
}

/** Core of the SessionStart hook (separated from stdin for tests). */
export async function handleSessionStartPayload(
  raw: string,
  opts: SessionStartCliOptions = {},
): Promise<string | undefined> {
  const payload = parseHookPayload(raw);
  if (payload.source !== 'resume') return undefined;
  const sessionId = payload.session_id;
  if (!sessionId) return undefined;
  const rootDir = resolveAppPaths({ rootDir: process.env.LARK_CHANNEL_HOME }).rootDir;
  const profile = opts.profile ?? (await findAttachedProfile(rootDir, sessionId));
  if (!profile) return undefined;
  const res = (await call({ profile }, 'GET', '/sessions')) as {
    sessions: Array<{ sessionId: string; status?: 'active' | 'inactive'; cwd?: string; title?: string }>;
  };
  const entry = res.sessions.find((s) => s.sessionId === sessionId);
  if (!entry || entry.status !== 'inactive') return undefined;
  try {
    await call({ profile }, 'POST', '/reattach', { sessionId });
    return `✓ session ${sessionId} resume：已重新启用飞书推送`;
  } catch {
    // Old group is gone / owner left it: re-attach creates a fresh group.
    if (!entry.cwd) throw new Error(`session ${sessionId} 原群不可用且缺少 cwd，无法重新建群`);
    await call({ profile }, 'POST', '/attach', {
      sessionId,
      cwd: entry.cwd,
      ...(entry.title ? { title: entry.title } : {}),
    });
    return `✓ session ${sessionId} resume：原群不可用，已重新建群并连接`;
  }
}

/** Profile owning a session: from the attached marker, else any profile's attached.json (paused entries have no marker). */
async function findAttachedProfile(rootDir: string, sessionId: string): Promise<string | undefined> {
  const marker = await readFile(join(rootDir, 'attached', sessionId), 'utf8').catch(() => '');
  if (marker.trim()) return marker.trim();
  let profiles: string[];
  try {
    profiles = await readdir(join(rootDir, 'profiles'));
  } catch {
    return undefined;
  }
  for (const p of profiles) {
    try {
      const raw = JSON.parse(
        await readFile(join(rootDir, 'profiles', p, 'attached.json'), 'utf8'),
      ) as { sessions?: Record<string, unknown> };
      if (raw.sessions && Object.prototype.hasOwnProperty.call(raw.sessions, sessionId)) {
        return p;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}
