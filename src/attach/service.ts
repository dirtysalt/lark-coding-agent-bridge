import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { log } from '../core/logger';
import { resolveWorkingDirectory } from '../policy/workspace';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { HttpError } from '../ui/http';
import type { ChatAdmin } from './chat-admin';
import { attachScope, isActiveEntry, type AttachEntry, type AttachStore } from './store';
import { findLiveClaudeSession, relayViaCourier, type RelayResult } from './relay';
import { findSessionTranscript, reviveClaudeSession, type ReviveInput, type ReviveResult } from './revive';
import { liveSession } from './tmux-claude';
import { transcriptSnapshot, truncateForNotify, type TranscriptSnapshot } from './transcript';

const SESSION_ID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_-]{7,127}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Group name for an active session; the 🔗 prefix makes state visible in the chat list. */
function activeGroupName(title: string): string {
  return `🔗 ${title}`.slice(0, 60);
}

/** Renamed on detach so ended sessions are recognizable. */
function endedGroupName(title: string): string {
  return `⏸ ${title}`.slice(0, 60);
}

/** Last assistant text recovered from a transcript, as a message block. */
function recoveredBlock(snap: TranscriptSnapshot | undefined): string {
  const text = snap?.turnText;
  if (!text) return '';
  return `\n\n【transcript 里的最后结果】\n${truncateForNotify(text, 2500)}`;
}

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
  /**
   * Launch a background `claude --resume` for a session whose terminal has
   * exited. Injectable for tests; defaults to {@link reviveClaudeSession}.
   */
  revive?: (input: ReviveInput) => Promise<ReviveResult>;
  /** Live-process lookup for relay progress notices (injectable for tests). */
  live?: typeof liveSession;
  /** Raw chat rename / disband calls; omitted in tests = no-op. */
  chatAdmin?: ChatAdmin;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  /** Late-bound: the channel is replaced on in-process restart. */
  channel: () => LarkChannel | undefined;
  host?: string;
}

/**
 * Attach a terminal-started agent session to Feishu.
 *
 * Preferred: each attached session gets its own private group (bot + app
 * owner). Every turn is pushed there, and any message in that group is routed
 * into the session (scope `attach:<sessionId>`), no reply chain or `@` needed.
 *
 * `/lark-bridge-off` (detach) only pauses pushing/routing: the group is kept
 * (renamed `⏸ …`) so history stays available, and is disbanded automatically
 * after `retainDays` (default 7) unless cleaned up earlier.
 *
 * Legacy mode (entries without `chatId`, or when group creation fails): turns
 * are pushed to the hub DM, and a message whose reply chain points at a pushed
 * message resumes that session; plain messages keep the chat's own session.
 */
export class AttachService {
  private readonly host: string;
  /** In-flight revives by session id, so concurrent replies spawn only one. */
  private readonly reviving = new Map<string, Promise<ReviveResult>>();
  /** Last time a group was verified healthy (chat exists + owner still a member). */
  private readonly groupCheckedAt = new Map<string, number>();
  /** Relayed messages awaiting the turn's Stop-hook push (progress / failure notices). */
  private readonly pendingReplies = new Map<string, { startedAt: number; notifiedBusy?: boolean }>();

  constructor(private readonly deps: AttachServiceDeps) {
    this.host = deps.host ?? hostname().split('.')[0] ?? 'local';
  }

  get hubChatId(): string | undefined {
    return this.deps.store.hubChatId;
  }

  setHub(chatId: string): void {
    this.deps.store.setHub(chatId);
  }

  get retainDays(): number {
    return this.deps.store.retainDays;
  }

  setRetainDays(days: number): void {
    this.deps.store.setRetainDays(days);
  }

  list(): AttachEntry[] {
    return this.deps.store.list();
  }

  get(sessionId: string): AttachEntry | undefined {
    return this.deps.store.get(sessionId);
  }

  /** Active session whose dedicated group this chat is, if any. */
  activeEntryForChat(chatId: string): AttachEntry | undefined {
    return this.deps.store.activeForChat(chatId);
  }

  /** Detached session whose kept group this chat is, if any. */
  inactiveEntryForChat(chatId: string): AttachEntry | undefined {
    return this.deps.store.inactiveForChat(chatId);
  }

  /**
   * Scope override for an inbound message: its dedicated group (active), or —
   * legacy hub mode — the attached session its reply chain points at.
   */
  scopeForMessage(msg: Pick<NormalizedMessage, 'chatId' | 'rootId' | 'replyToMessageId'>): string | undefined {
    const byChat = this.deps.store.activeForChat(msg.chatId);
    if (byChat) return attachScope(byChat.sessionId);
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
    const byChat = this.deps.store.activeForChat(chatId);
    if (byChat) return attachScope(byChat.sessionId);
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

  async attach(input: AttachInput): Promise<{ entry: AttachEntry; created: boolean; mode: 'group' | 'hub' }> {
    const sessionId = input.sessionId.trim();
    if (!SESSION_ID_RE.test(sessionId)) throw new HttpError(400, `invalid session id: ${sessionId}`);
    const workspace = await resolveWorkingDirectory(input.cwd);
    if (!workspace.ok) throw new HttpError(400, workspace.userVisible);
    const cwd = workspace.cwdRealpath;

    const existing = this.deps.store.get(sessionId);
    // Prefer the session name Claude Code registered (what SendMessage uses);
    // only look it up when the caller did not give a title.
    const live = (input.title ?? '').trim()
      ? undefined
      : await (this.deps.findLive ?? findLiveClaudeSession)(sessionId).catch(() => undefined);
    const title = (input.title ?? '').trim() || live?.name || existing?.title || defaultTitle(cwd);
    const now = Date.now();

    // Reuse this session's existing group (re-attaching after detach) when it
    // still exists; otherwise create a fresh one. Any failure falls back to
    // the legacy hub chat if one is set.
    let chatId = existing?.chatId && existing.ownerOpenId ? existing.chatId : undefined;
    let ownerOpenId = existing?.ownerOpenId;
    if (chatId && !(await this.chatExists(chatId))) chatId = undefined;
    if (chatId && ownerOpenId && !(await this.ownerIsMember(chatId, ownerOpenId))) {
      log.info('attach', 'chat-owner-gone', { sessionId, chatId });
      chatId = undefined;
      ownerOpenId = undefined;
    }
    if (!chatId) {
      const created = await this.tryCreateGroup(title, sessionId, cwd);
      if (created) {
        chatId = created.chatId;
        ownerOpenId = created.ownerOpenId;
      }
    }
    const mode: 'group' | 'hub' = chatId ? 'group' : 'hub';
    if (!chatId && !this.deps.store.hubChatId) {
      throw new HttpError(
        409,
        '建不了专属群（bot 需要 `im:chat` 权限），也没有设置推送会话：在和 bot 的私聊里发 `/sessions here` 后再试。',
      );
    }

    const entry: AttachEntry = {
      sessionId,
      cwd,
      title,
      scope: attachScope(sessionId),
      host: this.host,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.lastText ? { lastText: existing.lastText } : {}),
      ...(chatId ? { chatId, status: 'active' as const } : {}),
      ...(ownerOpenId ? { ownerOpenId } : {}),
    };
    this.bind(entry);
    await this.deps.store.put(entry);

    if (entry.chatId) {
      // Reused group: restore the active name (title may have changed too).
      if (existing?.chatId === entry.chatId && (existing.status === 'inactive' || existing.title !== title)) {
        await this.renameGroup(entry.chatId, activeGroupName(title));
      }
      const canReceiveAll = await this.canReceiveGroupMessages(entry.chatId);
      await this.push(
        entry.chatId,
        entry,
        [
          `🔗 **已绑定** \`${this.host}\` · \`${cwd}\``,
          '这个群只接这一个终端 session：**直接在这里发消息**就会送进终端里开着的 session，不用回复某条消息，也不用 @ 我。',
          '终端里会显示 `Message from @lark-bridge`。终端退出后消息不会执行。',
          `终端里执行 \`/lark-bridge-off\` 暂停推送（群保留，${this.retainDays} 天后自动清理）。`,
          ...(canReceiveAll
            ? []
            : [
                '⚠️ 当前应用没有 `im:message.group_msg` 权限，飞书不会把群里不带 @ 的消息发给 bot：先 **@我** 发消息即可用；或在开放平台给应用开通该权限（敏感权限，需管理员审批）后就能直接发。',
              ]),
        ].join('\n'),
      ).catch((err) => {
        log.warn('attach', 'welcome-push-failed', { sessionId, err: String(err) });
      });
    } else {
      await this.push(
        this.requireHub(),
        entry,
        [
          `🔗 **已绑定** \`${this.host}\` · \`${cwd}\``,
          '回复这条消息（或之后这个 session 推来的任何一条），就会送进终端里开着的这个 session；直接发的新消息不受影响。',
          '终端里会显示 `Message from @lark-bridge`。终端退出后回复不会执行。',
        ].join('\n'),
      );
    }
    log.info('attach', 'attached', { sessionId, cwd, created: !existing, mode, chatId });
    return { entry, created: !existing, mode };
  }

  async notify(input: NotifyInput): Promise<AttachEntry> {
    const entry = this.deps.store.get(input.sessionId.trim());
    if (!entry) throw new HttpError(404, `session ${input.sessionId} 没有绑定`);
    if (!isActiveEntry(entry)) {
      throw new HttpError(409, `session ${entry.sessionId} 已解除绑定（/lark-bridge-off），先重新 /lark-bridge-on`);
    }
    // A turn finished and pushed its reply: no longer waiting on this relay.
    this.pendingReplies.delete(entry.sessionId);
    const text = truncateForNotify(input.text.trim());
    if (!text) return entry;
    // Never push into a dead group (disbanded, or the owner left/deleted it):
    // leaving the group is the user's signal that they are done with it, so
    // pause the binding instead of quietly recreating groups.
    if (entry.chatId) {
      const health = await this.checkGroupHealth(entry.chatId, entry.ownerOpenId, 5 * 60 * 1000);
      if (health === 'gone' || health === 'owner-left') {
        if (!existsSync(entry.cwd)) {
          await this.deps.store.remove(entry.sessionId);
          log.info('attach', 'notify-group-dead-purged', { sessionId: entry.sessionId, chatId: entry.chatId, reason: health });
          throw new HttpError(409, `专属群已不可用（${health}）且工作目录不存在，已清理该绑定`);
        }
        await this.deps.store.markDetached(entry.sessionId, Date.now());
        log.info('attach', 'notify-group-dead-paused', { sessionId: entry.sessionId, chatId: entry.chatId, reason: health });
        throw new HttpError(409, `专属群已不可用（${health}），已暂停这个 session 的推送；重新连接请执行 /lark-bridge-on`);
      }
    }
    // The local session just produced this turn, so it is the one a reply
    // should continue (the scope may have been /new'ed meanwhile).
    this.bind(entry);
    await this.push(entry.chatId ?? this.requireHub(), entry, text);
    this.deps.store.touch(entry.sessionId, text.slice(0, 120));
    return entry;
  }

  /**
   * Hand a reply to the terminal session itself. When its interactive process
   * is gone, try to revive it in the background (`claude --resume` in a tmux
   * window) and relay once it registers; if that fails, report `gone`.
   */
  async deliver(sessionId: string, text: string): Promise<RelayResult> {
    let live = await (this.deps.findLive ?? findLiveClaudeSession)(sessionId);
    let revived = false;
    if (!live) {
      const entry = this.deps.store.get(sessionId);
      if (!entry || !isActiveEntry(entry)) return { status: 'gone' };
      const revive = await this.reviveOnce(sessionId, {
        sessionId,
        cwd: entry.cwd,
        name: entry.title,
      });
      if (!revive.ok) {
        log.info('attach', 'revive-failed', { sessionId, detail: revive.detail });
        return { status: 'gone', detail: revive.detail };
      }
      log.info('attach', 'revived', { sessionId, name: revive.name });
      live = { pid: 0, name: revive.name };
      revived = true;
    }
    const result = await (this.deps.relay ?? relayViaCourier)(live.name, text);
    if (result.status === 'delivered') {
      this.pendingReplies.set(sessionId, { startedAt: Date.now() });
      this.deps.store.touch(sessionId, `↩ ${text.slice(0, 110)}`);
      if (revived) return { ...result, revived: true };
    }
    return result;
  }

  /** When the relayed message for `sessionId` started waiting for its turn's push, if still pending. */
  pendingSince(sessionId: string): number | undefined {
    return this.pendingReplies.get(sessionId)?.startedAt;
  }

  private async transcriptSnapshotFor(sessionId: string): Promise<TranscriptSnapshot | undefined> {
    try {
      const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
      const path = await findSessionTranscript(sessionId, dir);
      if (!path) return undefined;
      return transcriptSnapshot(await readFile(path, 'utf8'));
    } catch {
      return undefined;
    }
  }

  /**
   * Outcome check for relayed messages: one status notice if still running
   * after ~1 minute (never repeated periodically), and a warning if the session
   * goes away or turns idle without its Stop-hook push (including the last
   * result read from its transcript). /status shows live progress on demand.
   * Called on a timer by the supervisor.
   */
  async pollPendingReplies(now = Date.now()): Promise<void> {
    if (this.pendingReplies.size === 0) return;
    const liveFn = this.deps.live ?? liveSession;
    for (const [sessionId, pending] of [...this.pendingReplies]) {
      const entry = this.deps.store.get(sessionId);
      if (!entry || !isActiveEntry(entry)) {
        this.pendingReplies.delete(sessionId);
        continue;
      }
      const chatId = entry.chatId ?? this.hubChatId;
      if (!chatId) {
        this.pendingReplies.delete(sessionId);
        continue;
      }
      if (entry.chatId) {
        const health = await this.checkGroupHealth(entry.chatId, entry.ownerOpenId, 5 * 60 * 1000);
        if (health === 'gone' || health === 'owner-left') {
          this.pendingReplies.delete(sessionId);
          if (!existsSync(entry.cwd)) {
            await this.deps.store.remove(entry.sessionId);
          } else {
            await this.deps.store.markDetached(entry.sessionId, now);
          }
          continue;
        }
      }
      const ageMs = now - pending.startedAt;
      if (ageMs < 10_000) continue;
      const live = await liveFn(sessionId).catch(() => undefined);
      const send = (markdown: string) =>
        this.push(chatId, entry, markdown).catch((err) =>
          log.warn('attach', 'relay-progress-push-failed', { sessionId, err: String(err) }),
        );
      if (!live) {
        this.pendingReplies.delete(sessionId);
        log.info('attach', 'relay-progress-gone', { sessionId, ageMs });
        const snap = await this.transcriptSnapshotFor(sessionId);
        await send(
          `⚠️ session \`${entry.title}\` 已不在运行（终端/进程退出，已等 ${Math.round(ageMs / 1000)}s），这轮大概率没回复；在群里再发一条消息会尝试自动 resume。${recoveredBlock(snap)}`,
        );
        continue;
      }
      const who = live.name ? `\`${live.name}\` ` : '';
      const ago = (t?: number) =>
        t !== undefined ? `${Math.max(0, Math.round((now - t) / 1000))}s 前` : undefined;
      const detail = [
        live.status ? `status=${live.status}` : 'status=busy',
        ago(live.statusUpdatedAt) ? `状态更新于 ${ago(live.statusUpdatedAt)}` : undefined,
        ago(live.promptedAt) ? `最近被提示于 ${ago(live.promptedAt)}` : undefined,
      ]
        .filter(Boolean)
        .join('，');
      if (live.status === 'idle' && ageMs >= 30_000) {
        this.pendingReplies.delete(sessionId);
        log.info('attach', 'relay-progress-idle-no-push', { sessionId, ageMs });
        const snap = await this.transcriptSnapshotFor(sessionId);
        await send(
          `⚠️ session ${who}已是 idle（约 ${Math.round(ageMs / 1000)}s，${detail}），但没收到这轮的回复推送——可能 Stop hook 或网络出了问题。${recoveredBlock(snap) || '（transcript 里也没有读到最后结果）'}`,
        );
        continue;
      }
      // One-time status notice when the turn is still running after ~1 minute
      // (no repeated periodic updates afterwards; /status is on demand).
      if (ageMs >= 60_000 && !pending.notifiedBusy) {
        pending.notifiedBusy = true;
        log.info('attach', 'relay-progress-busy', { sessionId, ageMs });
        await send(
          `⏳ 已等 ${Math.round(ageMs / 1000)}s 还没回复；session ${who}还在工作（status=${live.status ?? 'busy'}）。完成后会自动把回复推到这个群；想再查可以发 /status。`,
        );
      }

    }
  }

  private reviveOnce(sessionId: string, input: ReviveInput): Promise<ReviveResult> {
    const running = this.reviving.get(sessionId);
    if (running) return running;
    const revive = this.deps.revive ?? reviveClaudeSession;
    const task = revive(input).finally(() => {
      this.reviving.delete(sessionId);
    });
    this.reviving.set(sessionId, task);
    return task;
  }

  /**
   * Stop pushing/routing. A session with its own group keeps the group
   * (renamed `⏸ …`, disbanded later by TTL/cleanup); legacy hub entries are
   * removed outright as before.
   */
  async detach(sessionId: string): Promise<AttachEntry | undefined> {
    const id = sessionId.trim();
    const entry = this.deps.store.get(id);
    if (!entry) return undefined;
    if (!entry.chatId) {
      const removed = await this.deps.store.remove(id);
      if (removed) log.info('attach', 'detached', { sessionId: removed.sessionId, mode: 'hub' });
      return removed;
    }
    const now = Date.now();
    const detached = await this.deps.store.markDetached(id, now);
    if (!detached) return undefined;
    await this.renameGroup(entry.chatId, endedGroupName(entry.title));
    const channel = this.deps.channel();
    if (channel) {
      await channel
        .send(entry.chatId, {
          markdown: [
            `⏸ **已暂停推送** \`${entry.sessionId}\`（${entry.title}）`,
            `在这个群里发 \`/attach\`（或回到终端执行 \`/lark-bridge-on\`）会重新启用；不再需要的话，${this.retainDays} 天后自动解散，或在绑定的私聊里发 \`/sessions cleanup\` 立即清理。`,
            '在这里发消息不会再送进终端。',
          ].join('\n'),
        })
        .catch((err) => log.warn('attach', 'detach-note-failed', { sessionId: id, err: String(err) }));
    }
    log.info('attach', 'detached', { sessionId: id, mode: 'group', chatId: entry.chatId });
    return detached;
  }

  /**
   * Re-enable a paused session from its kept group (group-side `/attach`):
   * flip it back to active, restore the name and tell the group.
   */
  async reattach(sessionId: string): Promise<AttachEntry> {
    const id = sessionId.trim();
    const entry = this.deps.store.get(id);
    if (!entry) throw new HttpError(404, `session ${id} 没有绑定，回到终端重新 /lark-bridge-on`);
    if (isActiveEntry(entry)) return entry;
    if (!entry.chatId) throw new HttpError(410, `session ${id} 已解除绑定，回到终端重新 /lark-bridge-on`);
    if (!(await this.chatExists(entry.chatId))) {
      throw new HttpError(410, '原来的群已经解散，回到终端重新 /lark-bridge-on');
    }
    if (entry.ownerOpenId && !(await this.ownerIsMember(entry.chatId, entry.ownerOpenId))) {
      throw new HttpError(410, '原来的群里已经没有你了（退群/删群了），回到终端重新 /lark-bridge-on');
    }
    const now = Date.now();
    const revived: AttachEntry = { ...entry, status: 'active', updatedAt: now };
    delete revived.detachedAt;
    this.bind(revived);
    await this.deps.store.put(revived);
    await this.renameGroup(revived.chatId!, activeGroupName(revived.title));
    const channel = this.deps.channel();
    if (channel) {
      await channel
        .send(revived.chatId!, {
          markdown: [
            `▶️ **已重新启用** \`${revived.sessionId}\`（${revived.title}）`,
            '直接在这里发消息就会送进终端里开着的 session。',
          ].join('\n'),
        })
        .catch((err) => log.warn('attach', 'reattach-note-failed', { sessionId: id, err: String(err) }));
    }
    log.info('attach', 'reattached', { sessionId: id, chatId: revived.chatId });
    return revived;
  }

  /** Disband one session's group immediately and forget it. */
  async purge(sessionId: string): Promise<{ entry: AttachEntry; disbanded: boolean }> {
    const id = sessionId.trim();
    const entry = this.deps.store.get(id);
    if (!entry) throw new HttpError(404, `session ${id} 没有绑定`);
    let disbanded = false;
    if (entry.chatId) {
      disbanded = await this.disbandGroup(entry.chatId);
    }
    await this.deps.store.remove(id);
    log.info('attach', 'purged', { sessionId: id, chatId: entry.chatId, disbanded });
    return { entry, disbanded };
  }

  /** Disband every inactive session's group now. Returns purged session ids. */
  async cleanupInactive(): Promise<string[]> {
    const removed: string[] = [];
    for (const entry of this.deps.store.list()) {
      if (isActiveEntry(entry)) continue;
      const ok = await this.tryPurge(entry);
      if (ok) removed.push(entry.sessionId);
    }
    return removed;
  }

  /** Disband inactive groups older than `retainDays` (0 disables). */
  async cleanupExpired(now = Date.now()): Promise<string[]> {
    const days = this.deps.store.retainDays;
    if (!(days > 0)) return [];
    const cutoff = now - days * DAY_MS;
    const removed: string[] = [];
    for (const entry of this.deps.store.list()) {
      if (isActiveEntry(entry)) continue;
      if (!entry.detachedAt || entry.detachedAt > cutoff) continue;
      const ok = await this.tryPurge(entry);
      if (ok) removed.push(entry.sessionId);
    }
    return removed;
  }

  flush(): Promise<void> {
    return this.deps.store.flush();
  }

  private async tryPurge(entry: AttachEntry): Promise<boolean> {
    try {
      if (entry.chatId) await this.disbandGroup(entry.chatId);
      await this.deps.store.remove(entry.sessionId);
      log.info('attach', 'cleanup-removed', { sessionId: entry.sessionId, chatId: entry.chatId });
      return true;
    } catch (err) {
      log.warn('attach', 'cleanup-failed', { sessionId: entry.sessionId, err: String(err) });
      return false;
    }
  }

  /** Disband a group; if it is already gone (or we can't tell), still report success. */
  private async disbandGroup(chatId: string): Promise<boolean> {
    if (!(await this.chatExists(chatId))) return false;
    if (!this.deps.chatAdmin) {
      throw new Error('chatAdmin unavailable: cannot disband group');
    }
    await this.deps.chatAdmin.disbandChat(chatId);
    return true;
  }

  /**
   * Health of a bound group: exists, and the owner is still a member (a user
   * who left/deleted the group can't see it). `cacheTtlMs` skips the REST
   * round-trips when the same chat was checked recently.
   */
  private async checkGroupHealth(
    chatId: string,
    ownerOpenId: string | undefined,
    cacheTtlMs = 0,
  ): Promise<'ok' | 'gone' | 'owner-left' | 'unknown'> {
    const cached = this.groupCheckedAt.get(chatId);
    if (cacheTtlMs > 0 && cached !== undefined && Date.now() - cached < cacheTtlMs) return 'ok';
    if (!(await this.chatExists(chatId))) return 'gone';
    if (ownerOpenId && this.deps.chatAdmin) {
      try {
        if (!(await this.deps.chatAdmin.hasMember(chatId, ownerOpenId))) return 'owner-left';
      } catch (err) {
        log.warn('attach', 'chat-member-probe-failed', { chatId, err: String(err) });
        return 'unknown';
      }
    }
    this.groupCheckedAt.set(chatId, Date.now());
    return 'ok';
  }

  /**
   * Sweep active group-backed bindings and clean up the unhealthy ones
   * (group disbanded, or the owner left/deleted it). Leaving a group is the
   * user's signal they are done with it, so never recreate groups here:
   * bindings whose cwd no longer exists are removed; the rest are paused.
   */
  async sweepUnhealthyGroups(): Promise<Array<{ sessionId: string; action: 'paused' | 'purged'; reason: string }>> {
    const changed: Array<{ sessionId: string; action: 'paused' | 'purged'; reason: string }> = [];
    for (const entry of this.list()) {
      if (!isActiveEntry(entry) || !entry.chatId) continue;
      const health = await this.checkGroupHealth(entry.chatId, entry.ownerOpenId).catch((err) => {
        log.warn('attach', 'group-sweep-error', { sessionId: entry.sessionId, err: String(err) });
        return 'unknown' as const;
      });
      if (health !== 'gone' && health !== 'owner-left') continue;
      if (!existsSync(entry.cwd)) {
        await this.deps.store.remove(entry.sessionId);
        changed.push({ sessionId: entry.sessionId, action: 'purged', reason: health });
        log.info('attach', 'group-unhealthy-purged', {
          sessionId: entry.sessionId,
          chatId: entry.chatId,
          reason: health,
          cwd: entry.cwd,
        });
      } else {
        await this.deps.store.markDetached(entry.sessionId, Date.now());
        changed.push({ sessionId: entry.sessionId, action: 'paused', reason: health });
        log.info('attach', 'group-unhealthy-paused', {
          sessionId: entry.sessionId,
          chatId: entry.chatId,
          reason: health,
        });
      }
    }
    return changed;
  }

  private async chatExists(chatId: string): Promise<boolean> {
    const channel = this.deps.channel();
    if (!channel || typeof channel.getChatInfo !== 'function') return true;
    try {
      await channel.getChatInfo(chatId);
      return true;
    } catch {
      return false;
    }
  }

  private async renameGroup(chatId: string, name: string): Promise<void> {
    if (!this.deps.chatAdmin) return;
    await this.deps.chatAdmin.renameChat(chatId, name).catch((err) => {
      log.warn('attach', 'chat-rename-failed', { chatId, name, err: String(err) });
    });
  }

  /** Reused groups must still contain the owner (a user who left/deleted the group can't see it). */
  private async ownerIsMember(chatId: string, ownerOpenId: string): Promise<boolean> {
    if (!this.deps.chatAdmin) return true; // tests / no REST admin: trust the existing chat
    try {
      return await this.deps.chatAdmin.hasMember(chatId, ownerOpenId);
    } catch (err) {
      log.warn('attach', 'chat-member-probe-failed', { chatId, err: String(err) });
      return true;
    }
  }

  private async canReceiveGroupMessages(chatId: string): Promise<boolean> {
    if (!this.deps.chatAdmin) return true;
    try {
      return await this.deps.chatAdmin.canReceiveGroupMessages(chatId);
    } catch {
      return true;
    }
  }

  private async tryCreateGroup(
    title: string,
    sessionId: string,
    cwd: string,
  ): Promise<{ chatId: string; ownerOpenId: string } | undefined> {
    const channel = this.deps.channel();
    if (!channel || typeof channel.createChat !== 'function' || typeof channel.getAppInfo !== 'function') {
      return undefined;
    }
    try {
      const info = await channel.getAppInfo({ lang: 'zh_cn', userIdType: 'open_id' });
      const owner = info?.ownerId;
      if (!owner) {
        log.warn('attach', 'group-create-skipped', { reason: 'no ownerId' });
        return undefined;
      }
      const { chatId } = await channel.createChat({
        name: activeGroupName(title),
        description: `lark-bridge ${sessionId} · ${cwd}`.slice(0, 100),
        inviteUserIds: [owner],
        userIdType: 'open_id',
      });
      return { chatId, ownerOpenId: owner };
    } catch (err) {
      log.warn('attach', 'group-create-failed', { sessionId, err: String(err) });
      return undefined;
    }
  }

  private async push(chatId: string, entry: AttachEntry, body: string): Promise<void> {
    const sent = await this.requireChannel().send(chatId, {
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
