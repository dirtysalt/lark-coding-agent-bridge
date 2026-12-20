import { hostname } from 'node:os';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { log } from '../core/logger';
import { resolveWorkingDirectory } from '../policy/workspace';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { HttpError } from '../ui/http';
import { attachScope, type AttachEntry, type AttachStore } from './store';
import { findLiveClaudeSession, relayViaCourier, type RelayResult } from './relay';
import { truncateForNotify } from './transcript';

const SESSION_ID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_-]{7,127}$/;

export interface AttachInput {
  sessionId: string;
  cwd: string;
  title?: string;
}

export interface NotifyInput {
  sessionId: string;
  text: string;
}

export interface AttachServiceDeps {
  store: AttachStore;
  /** Injectable for tests; defaults to the real lookup / courier. */
  findLive?: typeof findLiveClaudeSession;
  relay?: typeof relayViaCourier;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  /** Late-bound: the channel is replaced on in-process restart. */
  channel: () => LarkChannel | undefined;
  host?: string;
}

/**
 * Push terminal-started agent sessions into one hub chat (normally the DM
 * with the bot) and route replies back to them.
 *
 * Every pushed message is tagged with the full session id and remembered.
 * A message whose reply chain (`rootId` / `replyToMessageId`) points at a
 * pushed message runs in scope `attach:<sessionId>`, which is bound to the
 * session + cwd, so the normal run path resumes exactly that session. Plain
 * messages (not replies) keep the chat's own session as before.
 */
export class AttachService {
  private readonly host: string;

  constructor(private readonly deps: AttachServiceDeps) {
    this.host = deps.host ?? hostname().split('.')[0] ?? 'local';
  }

  get hubChatId(): string | undefined {
    return this.deps.store.hubChatId;
  }

  setHub(chatId: string): void {
    this.deps.store.setHub(chatId);
  }

  list(): AttachEntry[] {
    return this.deps.store.list();
  }

  get(sessionId: string): AttachEntry | undefined {
    return this.deps.store.get(sessionId);
  }

  /**
   * Scope override for an inbound message: the attached session it replies
   * to, if any. Works after `/detach` too — detach only stops pushes.
   */
  scopeForMessage(msg: Pick<NormalizedMessage, 'chatId' | 'rootId' | 'replyToMessageId'>): string | undefined {
    if (!this.deps.store.hubChatId || msg.chatId !== this.deps.store.hubChatId) return undefined;
    for (const id of [msg.replyToMessageId, msg.rootId]) {
      if (!id) continue;
      const sessionId = this.deps.store.sessionForMessage(id);
      if (sessionId) return attachScope(sessionId);
    }
    return undefined;
  }

  /**
   * Same as {@link scopeForMessage} for a card click, where only the carrier
   * card's message id is known: read its reply chain from the API. Only hits
   * the API for clicks inside the hub chat.
   */
  async scopeForCarrier(chatId: string, messageId: string): Promise<string | undefined> {
    if (!this.deps.store.hubChatId || chatId !== this.deps.store.hubChatId) return undefined;
    const direct = this.deps.store.sessionForMessage(messageId);
    if (direct) return attachScope(direct);
    try {
      const [item] = await this.requireChannel().fetchRawMessage(messageId);
      const raw = item as { root_id?: string; parent_id?: string } | undefined;
      return this.scopeForMessage({ chatId, rootId: raw?.root_id, replyToMessageId: raw?.parent_id });
    } catch (err) {
      log.warn('attach', 'carrier-lookup-failed', { messageId, err: String(err) });
      return undefined;
    }
  }

  async attach(input: AttachInput): Promise<{ entry: AttachEntry; created: boolean }> {
    const sessionId = input.sessionId.trim();
    if (!SESSION_ID_RE.test(sessionId)) throw new HttpError(400, `invalid session id: ${sessionId}`);
    const workspace = await resolveWorkingDirectory(input.cwd);
    if (!workspace.ok) throw new HttpError(400, workspace.userVisible);
    const cwd = workspace.cwdRealpath;
    const hub = this.requireHub();

    const existing = this.deps.store.get(sessionId);
    const now = Date.now();
    const entry: AttachEntry = {
      sessionId,
      cwd,
      title: (input.title ?? '').trim() || existing?.title || defaultTitle(cwd),
      scope: attachScope(sessionId),
      host: this.host,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.lastText ? { lastText: existing.lastText } : {}),
    };
    this.bind(entry);
    await this.deps.store.put(entry);
    await this.push(hub, entry, [
      `🔗 **已绑定** \`${this.host}\` · \`${cwd}\``,
      '回复这条消息（或之后这个 session 推来的任何一条），就会送进终端里开着的这个 session；直接发的新消息不受影响。',
      '终端里会显示 `Message from @lark-bridge`。终端退出后回复不会执行。',
    ].join('\n'));
    log.info('attach', 'attached', { sessionId, cwd, created: !existing });
    return { entry, created: !existing };
  }

  async notify(input: NotifyInput): Promise<AttachEntry> {
    const entry = this.deps.store.get(input.sessionId.trim());
    if (!entry) throw new HttpError(404, `session ${input.sessionId} 没有绑定`);
    const text = truncateForNotify(input.text.trim());
    if (!text) return entry;
    // The local session just produced this turn, so it is the one a reply
    // should continue (the scope may have been /new'ed meanwhile).
    this.bind(entry);
    await this.push(this.requireHub(), entry, text);
    this.deps.store.touch(entry.sessionId, text.slice(0, 120));
    return entry;
  }

  /**
   * Hand a reply to the terminal session itself: only while its interactive
   * process is running. A session whose terminal has exited is not resumed
   * in the background — the caller tells the user instead.
   */
  async deliver(sessionId: string, text: string): Promise<RelayResult> {
    const live = await (this.deps.findLive ?? findLiveClaudeSession)(sessionId);
    if (!live) return { status: 'gone' };
    const result = await (this.deps.relay ?? relayViaCourier)(live.name, text);
    if (result.status === 'delivered') this.deps.store.touch(sessionId, `↩ ${text.slice(0, 110)}`);
    return result;
  }

  async detach(sessionId: string): Promise<AttachEntry | undefined> {
    const entry = await this.deps.store.remove(sessionId.trim());
    if (entry) log.info('attach', 'detached', { sessionId: entry.sessionId });
    return entry;
  }

  flush(): Promise<void> {
    return this.deps.store.flush();
  }

  private async push(hub: string, entry: AttachEntry, body: string): Promise<void> {
    const sent = await this.requireChannel().send(hub, {
      markdown: `**[${entry.sessionId} · ${entry.title}]**\n\n${body}`,
    });
    this.deps.store.recordMessage(sent.messageId, entry.sessionId);
    for (const id of sent.chunkIds ?? []) this.deps.store.recordMessage(id, entry.sessionId);
  }

  private bind(entry: AttachEntry): void {
    this.deps.workspaces.setCwd(entry.scope, entry.cwd);
    this.deps.sessions.set(entry.scope, entry.sessionId, entry.cwd);
  }

  private requireHub(): string {
    const hub = this.deps.store.hubChatId;
    if (!hub) {
      throw new HttpError(409, '还没有设置推送会话：在和 bot 的私聊里发 `/sessions here`。');
    }
    return hub;
  }

  private requireChannel(): LarkChannel {
    const channel = this.deps.channel();
    if (!channel) throw new HttpError(503, 'bridge 还没连上飞书');
    return channel;
  }
}

function defaultTitle(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/') || cwd;
}
