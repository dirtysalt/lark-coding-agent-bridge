import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LarkChannel } from '@larksuite/channel';
import { findLiveClaudeSession, listLiveClaudeSessions, parseSendMessageResult, readRelayCommand } from '../../../src/attach/relay.js';
import { AttachService } from '../../../src/attach/service.js';
import { AttachStore } from '../../../src/attach/store.js';
import { lastTurnText, transcriptSnapshot, truncateForNotify } from '../../../src/attach/transcript.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';

const cleanups: Array<() => Promise<void>> = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'attach-test-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return realpath(dir);
}

const line = (o: unknown): string => JSON.stringify(o);

describe('lastTurnText', () => {
  it('joins assistant text of the last turn, skipping tool results and tool calls', () => {
    const jsonl = [
      line({ type: 'user', message: { role: 'user', content: 'old prompt' } }),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'old answer' }] } }),
      line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'new prompt' }] } }),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'looking' }, { type: 'tool_use', id: 't' }] } }),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } }),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } }),
      line({ type: 'last-prompt', lastPrompt: 'x' }),
      '',
    ].join('\n');
    expect(lastTurnText(jsonl)).toBe('looking\n\ndone');
  });

  it('truncates from the front so the conclusion survives', () => {
    expect(truncateForNotify('abcdef', 3)).toBe('…def');
    expect(truncateForNotify('abc', 3)).toBe('abc');
  });
});

describe('AttachService', () => {
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  async function setup() {
    const dir = await tempDir();
    const cwd = await tempDir();
    const store = new AttachStore(join(dir, 'attached.json'), join(dir, 'attached'), 'claude');
    const sessions = new SessionStore(join(dir, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(dir, 'workspaces.json'));
    let n = 0;
    const send = vi.fn(async () => ({ messageId: `om_${++n}` }));
    const fetchRawMessage = vi.fn(async () => [{ root_id: 'om_2', parent_id: 'om_user' }]);
    const channel = { send, fetchRawMessage } as unknown as LarkChannel;
    const service = new AttachService({ store, sessions, workspaces, channel: () => channel, host: 'mac' });
    // Drain async writes before the temp dirs registered above are removed.
    cleanups.unshift(async () => {
      await Promise.all([store.flush(), sessions.flush(), workspaces.flush()]);
    });
    return { dir, cwd, store, sessions, workspaces, send, service };
  }

  it('requires a hub chat before attaching', async () => {
    const { service, cwd } = await setup();
    await expect(service.attach({ sessionId: 'aaaaaaaa-1111', cwd })).rejects.toThrow(/sessions here/);
  });

  it('binds attach:<sid> to the session + cwd and pushes a tagged message', async () => {
    const { service, store, sessions, workspaces, send, cwd, dir } = await setup();
    service.setHub('oc_dm');
    const sid = 'aaaaaaaa-1111-2222-3333-444444444444';

    const first = await service.attach({ sessionId: sid, cwd, title: 'fix bug' });
    expect(first.created).toBe(true);
    expect(first.entry.scope).toBe(`attach:${sid}`);
    expect(sessions.resumeFor(`attach:${sid}`, cwd)).toBe(sid);
    expect(workspaces.cwdFor(`attach:${sid}`)).toBe(cwd);
    expect(send).toHaveBeenLastCalledWith('oc_dm', {
      markdown: expect.stringContaining(`[${sid} · fix bug]`),
    });
    expect(await readFile(join(dir, 'attached', sid), 'utf8')).toBe('claude\n');

    const again = await service.attach({ sessionId: sid, cwd });
    expect(again.created).toBe(false);
    expect(again.entry.title).toBe('fix bug');

    await store.flush();
    const persisted = JSON.parse(await readFile(join(dir, 'attached.json'), 'utf8'));
    expect(persisted.hubChatId).toBe('oc_dm');
    expect(persisted.messages).toEqual({ om_1: sid, om_2: sid });
  });

  it('routes replies by reply chain, only inside the hub chat', async () => {
    const { service, cwd } = await setup();
    service.setHub('oc_dm');
    await service.attach({ sessionId: 'aaaaaaaa-1111', cwd });
    await service.attach({ sessionId: 'bbbbbbbb-2222', cwd });
    await service.notify({ sessionId: 'aaaaaaaa-1111', text: 'turn a' }); // om_3

    expect(service.scopeForMessage({ chatId: 'oc_dm', replyToMessageId: 'om_3' })).toBe('attach:aaaaaaaa-1111');
    expect(service.scopeForMessage({ chatId: 'oc_dm', replyToMessageId: 'om_bot_card', rootId: 'om_2' })).toBe(
      'attach:bbbbbbbb-2222',
    );
    expect(service.scopeForMessage({ chatId: 'oc_dm' })).toBeUndefined();
    expect(service.scopeForMessage({ chatId: 'oc_other', replyToMessageId: 'om_3' })).toBeUndefined();
    expect(await service.scopeForCarrier('oc_dm', 'om_run_card')).toBe('attach:bbbbbbbb-2222');
    expect(await service.scopeForCarrier('oc_other', 'om_run_card')).toBeUndefined();
  });

  it('notify re-binds the scope to the session', async () => {
    const { service, sessions, cwd } = await setup();
    service.setHub('oc_dm');
    const sid = 'cccccccc-1111';
    await service.attach({ sessionId: sid, cwd });
    sessions.clear(`attach:${sid}`); // e.g. /new sent as a reply

    await service.notify({ sessionId: sid, text: 'turn finished' });
    expect(sessions.resumeFor(`attach:${sid}`, cwd)).toBe(sid);
  });

  it('detach stops pushes but keeps old pushes routable', async () => {
    const { service, cwd, dir } = await setup();
    service.setHub('oc_dm');
    const sid = 'dddddddd-1111';
    await service.attach({ sessionId: sid, cwd });

    expect((await service.detach(sid))?.sessionId).toBe(sid);
    await expect(stat(join(dir, 'attached', sid))).rejects.toThrow();
    await expect(service.notify({ sessionId: sid, text: 'x' })).rejects.toThrow(/没有绑定/);
    expect(service.scopeForMessage({ chatId: 'oc_dm', replyToMessageId: 'om_1' })).toBe(`attach:${sid}`);
  });
});

describe('AttachService with dedicated groups', () => {
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  async function setupGroup(
    overrides: Partial<
      Pick<ConstructorParameters<typeof AttachService>[0], 'relay' | 'live' | 'revive'>
    > = {},
  ) {
    const dir = await tempDir();
    const cwd = await tempDir();
    const store = new AttachStore(join(dir, 'attached.json'), join(dir, 'attached'), 'claude');
    const sessions = new SessionStore(join(dir, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(dir, 'workspaces.json'));
    let n = 0;
    const send = vi.fn(async () => ({ messageId: `om_${++n}` }));
    let groups = 0;
    const liveChats = new Set<string>();
    const createChat = vi.fn(async () => {
      const chatId = `oc_group_${++groups}`;
      liveChats.add(chatId);
      return { chatId };
    });
    const getAppInfo = vi.fn(async () => ({ ownerId: 'ou_owner' }));
    const getChatInfo = vi.fn(async (chatId: string) => {
      if (!liveChats.has(chatId)) throw new Error('not found');
      return { chatId, name: 'x', chatMode: 'group' as const };
    });
    const fetchRawMessage = vi.fn(async () => [{ root_id: 'om_2', parent_id: 'om_user' }]);
    const channel = { send, fetchRawMessage, createChat, getAppInfo, getChatInfo } as unknown as LarkChannel;
    const renameChat = vi.fn(async () => undefined);
    const disbandChat = vi.fn(async (chatId: string) => {
      liveChats.delete(chatId);
    });
    const canReceiveGroupMessages = vi.fn(async () => true);
    const hasMember = vi.fn(async () => true);
    const chatAdmin = { renameChat, disbandChat, canReceiveGroupMessages, hasMember };
    const findLive = vi.fn(async (sessionId: string) =>
      sessionId === 'abcdabcd-name' ? { pid: 1, name: 'ryan/live-name' } : undefined,
    );
    const service = new AttachService({
      store,
      sessions,
      workspaces,
      channel: () => channel,
      chatAdmin,
      findLive,
      host: 'mac',
      ...overrides,
    });
    cleanups.unshift(async () => {
      await Promise.all([store.flush(), sessions.flush(), workspaces.flush()]);
    });
    return { dir, cwd, store, send, createChat, renameChat, disbandChat, canReceiveGroupMessages, hasMember, liveChats, service };
  }

  it('creates a fresh group when the owner is no longer a member of the old one', async () => {
    const { service, cwd, createChat, hasMember } = await setupGroup();
    const sid = 'eeeeeeee-1111-2222-3333-444444444444';
    const first = await service.attach({ sessionId: sid, cwd, title: 'fix bug' });
    expect(first.entry.chatId).toBe('oc_group_1');

    hasMember.mockResolvedValueOnce(false);
    const second = await service.attach({ sessionId: sid, cwd, title: 'fix bug' });
    expect(second.entry.chatId).toBe('oc_group_2');
    expect(createChat).toHaveBeenCalledTimes(2);
  });

  it('pauses the binding instead of recreating the group when the owner left', async () => {
    const { service, cwd, send, createChat, hasMember } = await setupGroup();
    const sid = 'eeeeeeee-1111-2222-3333-444444444444';
    await service.attach({ sessionId: sid, cwd, title: 'fix bug' });
    hasMember.mockResolvedValue(false);
    await expect(service.notify({ sessionId: sid, text: 'hello' })).rejects.toThrow('已暂停');
    expect(createChat).toHaveBeenCalledTimes(1);
    expect(service.get(sid)?.status).toBe('inactive');
    expect(send).not.toHaveBeenCalledWith(
      'oc_group_1',
      expect.objectContaining({ markdown: expect.stringContaining('hello') }),
    );
  });

  it('stays quiet while a relayed message is running, and clears once the reply is pushed', async () => {
    const live = vi.fn(async () => ({ pid: 1, name: 'ryan/live-name', kind: 'interactive', status: 'busy' }));
    const relay = vi.fn(async (target: string) => ({ status: 'delivered' as const, target, detail: 'ok' }));
    const { service, cwd, send } = await setupGroup({ live, relay });
    const sid = 'abcdabcd-name';
    await service.attach({ sessionId: sid, cwd, title: 'busy one' });
    await service.deliver(sid, 'hello');
    expect(service.pendingSince(sid)).toBeTypeOf('number');

    // One status notice after ~1 minute, then silent (no periodic updates).
    send.mockClear();
    await service.pollPendingReplies(Date.now() + 61_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      'oc_group_1',
      expect.objectContaining({ markdown: expect.stringContaining('还没回复') }),
    );
    send.mockClear();
    await service.pollPendingReplies(Date.now() + 6 * 60_000);
    expect(send).not.toHaveBeenCalled();

    await service.notify({ sessionId: sid, text: 'done' });
    expect(service.pendingSince(sid)).toBeUndefined();
  });

  it('warns when the session goes idle or away without pushing its reply', async () => {
    const live = vi.fn(async () => ({ pid: 1, name: 'ryan/live-name', kind: 'interactive', status: 'idle' }));
    const relay = vi.fn(async (target: string) => ({ status: 'delivered' as const, target, detail: 'ok' }));
    const { service, cwd, send } = await setupGroup({ live, relay });
    const sid = 'abcdabcd-name';
    await service.attach({ sessionId: sid, cwd, title: 'idle one' });
    await service.deliver(sid, 'hello');
    await service.pollPendingReplies(Date.now() + 50_000);
    expect(send).toHaveBeenCalledWith(
      'oc_group_1',
      expect.objectContaining({ markdown: expect.stringContaining('idle') }),
    );
    expect(service.pendingSince(sid)).toBeUndefined();

    send.mockClear();
    live.mockResolvedValue(undefined as never);
    await service.deliver(sid, 'again');
    await service.pollPendingReplies(Date.now() + 20_000);
    expect(send).toHaveBeenCalledWith(
      'oc_group_1',
      expect.objectContaining({ markdown: expect.stringContaining('不在运行') }),
    );
  });

  it('sweep pauses owner-left bindings and purges ones whose cwd is gone', async () => {
    const { service, cwd, store, hasMember, createChat } = await setupGroup();
    const sid = 'eeeeeeee-1111-2222-3333-444444444444';
    const sidGone = 'ffffffff-1111-2222-3333-444444444444';
    await service.attach({ sessionId: sid, cwd, title: 'fix bug' });
    await service.attach({ sessionId: sidGone, cwd, title: 'gone cwd' });
    const e = service.get(sidGone)!;
    await store.put({ ...e, cwd: join(cwd, 'deleted-worktree') });
    hasMember.mockResolvedValue(false);
    const changed = await service.sweepUnhealthyGroups();
    expect(changed).toHaveLength(2);
    expect(changed).toEqual(
      expect.arrayContaining([
        { sessionId: sid, action: 'paused', reason: 'owner-left' },
        { sessionId: sidGone, action: 'purged', reason: 'owner-left' },
      ]),
    );
    expect(createChat).toHaveBeenCalledTimes(2);
    expect(service.get(sid)?.status).toBe('inactive');
    expect(service.get(sidGone)).toBeUndefined();
  });

  it('creates a group per session and routes any message in it to the session', async () => {
    const { service, cwd, send, createChat, renameChat } = await setupGroup();
    const sid = 'eeeeeeee-1111-2222-3333-444444444444';
    const res = await service.attach({ sessionId: sid, cwd, title: 'fix bug' });
    expect(res.mode).toBe('group');
    expect(res.entry.chatId).toBe('oc_group_1');
    expect(res.entry.status).toBe('active');
    expect(createChat).toHaveBeenCalledWith(
      expect.objectContaining({ name: '🔗 fix bug', inviteUserIds: ['ou_owner'], userIdType: 'open_id' }),
    );
    expect(send).toHaveBeenCalledWith('oc_group_1', {
      markdown: expect.stringContaining(`[${sid} · fix bug]`),
    });
    expect(renameChat).not.toHaveBeenCalled();

    // Any plain message in the group — no reply chain, no @ — runs in the session scope.
    expect(service.scopeForMessage({ chatId: 'oc_group_1' })).toBe(`attach:${sid}`);
    expect(service.scopeForMessage({ chatId: 'oc_other' })).toBeUndefined();
    expect(service.activeEntryForChat('oc_group_1')?.sessionId).toBe(sid);
    expect(service.activeEntryForChat('oc_other')).toBeUndefined();
  });

  it('detach keeps the group (renamed, history intact); re-attach reuses it', async () => {
    const { service, cwd, dir, send, createChat, renameChat, disbandChat } = await setupGroup();
    const sid = 'ffffffff-1111';
    await service.attach({ sessionId: sid, cwd, title: 'fix bug' });

    const detached = await service.detach(sid);
    expect(detached?.status).toBe('inactive');
    expect(detached?.chatId).toBe('oc_group_1');
    expect(disbandChat).not.toHaveBeenCalled();
    expect(renameChat).toHaveBeenLastCalledWith('oc_group_1', '⏸ fix bug');
    expect(send).toHaveBeenLastCalledWith('oc_group_1', { markdown: expect.stringContaining('已暂停推送') });
    await expect(stat(join(dir, 'attached', sid))).rejects.toThrow();
    await expect(service.notify({ sessionId: sid, text: 'x' })).rejects.toThrow(/已解除绑定/);
    expect(service.scopeForMessage({ chatId: 'oc_group_1' })).toBeUndefined();
    expect(service.inactiveEntryForChat('oc_group_1')?.sessionId).toBe(sid);

    const again = await service.attach({ sessionId: sid, cwd, title: 'fix bug' });
    expect(again.mode).toBe('group');
    expect(again.created).toBe(false);
    expect(again.entry.chatId).toBe('oc_group_1');
    expect(again.entry.status).toBe('active');
    expect(createChat).toHaveBeenCalledTimes(1);
    expect(renameChat).toHaveBeenLastCalledWith('oc_group_1', '🔗 fix bug');
    expect(await readFile(join(dir, 'attached', sid), 'utf8')).toBe('claude\n');
    expect(service.scopeForMessage({ chatId: 'oc_group_1' })).toBe(`attach:${sid}`);
  });

  it('reattach revives a paused session from its kept group; fails once the group is gone', async () => {
    const { service, cwd, dir, send, renameChat, liveChats } = await setupGroup();
    const sid = 'abababab-reattach';
    await service.attach({ sessionId: sid, cwd, title: 'r' });
    await service.detach(sid);
    await expect(stat(join(dir, 'attached', sid))).rejects.toThrow();

    const revived = await service.reattach(sid);
    expect(revived.status).toBe('active');
    expect(revived.detachedAt).toBeUndefined();
    expect(renameChat).toHaveBeenLastCalledWith('oc_group_1', '🔗 r');
    expect(send).toHaveBeenLastCalledWith('oc_group_1', { markdown: expect.stringContaining('已重新启用') });
    expect(await readFile(join(dir, 'attached', sid), 'utf8')).toBe('claude\n');
    expect(service.scopeForMessage({ chatId: 'oc_group_1' })).toBe(`attach:${sid}`);
    await expect(service.notify({ sessionId: sid, text: 'back online' })).resolves.toMatchObject({ status: 'active' });

    await service.detach(sid);
    liveChats.delete('oc_group_1'); // group disbanded
    await expect(service.reattach(sid)).rejects.toThrow(/解散/);
  });

  it('TTL cleanup disbands only inactive groups past retainDays', async () => {
    const { service, cwd, store, disbandChat } = await setupGroup();
    const sidA = 'aaaaaaaa-ttl1';
    const sidB = 'bbbbbbbb-ttl2';
    await service.attach({ sessionId: sidA, cwd, title: 'a' });
    await service.attach({ sessionId: sidB, cwd, title: 'b' });
    const t0 = Date.now();
    await service.detach(sidA);
    // sidA detachedAt is ~now; simulate age by editing the store entry directly.
    store.get(sidA)!.detachedAt = t0 - 8 * 24 * 60 * 60 * 1000;
    await service.detach(sidB);

    const removed = await service.cleanupExpired(t0);
    expect(removed).toEqual([sidA]);
    expect(disbandChat).toHaveBeenCalledWith('oc_group_1');
    expect(store.get(sidA)).toBeUndefined();
    expect(store.get(sidB)?.status).toBe('inactive');

    // retainDays=0 disables automatic cleanup.
    service.setRetainDays(0);
    expect(await service.cleanupExpired(t0 + 365 * 24 * 60 * 60 * 1000)).toEqual([]);
    // manual cleanup removes the rest.
    expect(await service.cleanupInactive()).toEqual([sidB]);
    expect(store.get(sidB)).toBeUndefined();
  });

  it('defaults the title to the session name Claude Code registered and warns when the app lacks group_msg scope', async () => {
    const { service, cwd, send, createChat, canReceiveGroupMessages } = await setupGroup();
    canReceiveGroupMessages.mockResolvedValueOnce(false);
    const sid = 'abcdabcd-name';
    const res = await service.attach({ sessionId: sid, cwd });
    expect(res.entry.title).toBe('ryan/live-name');
    expect(createChat).toHaveBeenCalledWith(expect.objectContaining({ name: '🔗 ryan/live-name' }));
    expect(send).toHaveBeenLastCalledWith('oc_group_1', {
      markdown: expect.stringContaining('im:message.group_msg'),
    });
  });

  it('purge disbands the group and forgets the session; falls back to hub when group creation fails', async () => {
    const { service, cwd, createChat, disbandChat, send } = await setupGroup();
    const sid = 'cccccccc-group';
    await service.attach({ sessionId: sid, cwd, title: 'c' });
    const purged = await service.purge(sid);
    expect(purged.disbanded).toBe(true);
    expect(disbandChat).toHaveBeenCalledWith('oc_group_1');
    expect(service.get(sid)).toBeUndefined();

    createChat.mockRejectedValueOnce(new Error('no im:chat scope'));
    service.setHub('oc_dm');
    const fallback = await service.attach({ sessionId: 'dddddddd-hub', cwd, title: 'd' });
    expect(fallback.mode).toBe('hub');
    expect(fallback.entry.chatId).toBeUndefined();
    expect(send).toHaveBeenLastCalledWith('oc_dm', { markdown: expect.stringContaining('已绑定') });
  });
});

describe('findLiveClaudeSession', () => {
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  it('returns only the live interactive process of the session', async () => {
    const dir = join(await tempDir(), 'sessions');
    await mkdir(dir);
    const rec = (pid: number, extra: Record<string, unknown>) =>
      writeFile(join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: 'sid-live-1', name: 'ryan/x', ...extra }));
    await rec(process.pid, { kind: 'interactive' });
    await rec(2_147_000_000, { kind: 'interactive', name: 'dead' });
    await writeFile(join(dir, `${process.pid}.abc.key`), '{}');
    expect(await findLiveClaudeSession('sid-live-1', dir)).toEqual({ pid: process.pid, name: 'ryan/x' });
    expect(await findLiveClaudeSession('other', dir)).toBeUndefined();

    // Background sessions are live sessions too.
    await rec(process.pid, { kind: 'bg' });
    expect(await findLiveClaudeSession('sid-live-1', dir)).toEqual({ pid: process.pid, name: 'ryan/x' });

    await rec(process.pid, { kind: 'print' });
    expect(await findLiveClaudeSession('sid-live-1', dir)).toBeUndefined();
    expect(await findLiveClaudeSession('sid-live-1', join(dir, 'missing'))).toBeUndefined();
  });
});

describe('listLiveClaudeSessions', () => {
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  it('lists live interactive sessions with name, cwd and status', async () => {
    const dir = join(await tempDir(), 'sessions');
    await mkdir(dir);
    await writeFile(
      join(dir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: 'sid-a', kind: 'interactive', name: 'pa', cwd: '/repo', status: 'idle' }),
    );
    await writeFile(
      join(dir, '2147000000.json'),
      JSON.stringify({ pid: 2_147_000_000, sessionId: 'sid-dead', kind: 'interactive', name: 'dead' }),
    );
    await writeFile(
      join(dir, '999999999.json'),
      JSON.stringify({ pid: process.pid, sessionId: 'sid-print', kind: 'print', name: 'print' }),
    );
    expect(await listLiveClaudeSessions(dir)).toEqual([
      { pid: process.pid, sessionId: 'sid-a', name: 'pa', cwd: '/repo', status: 'idle' },
    ]);
    expect(await listLiveClaudeSessions(join(dir, 'missing'))).toEqual([]);
  });
});

describe('transcriptSnapshot', () => {
  it('extracts the current turn text, most recent tool call, and last timestamp', () => {
    const jsonl = [
      JSON.stringify({ type: 'user', message: { content: 'old' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-26T08:00:00Z', message: { content: [{ type: 'text', text: 'old answer' }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'new question' }] } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-26T08:01:00Z',
        message: {
          content: [
            { type: 'text', text: 'working on it' },
            { type: 'tool_use', name: 'Bash', input: { command: 'npm test\n--watch' } },
          ],
        },
      }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'running' }] } }),
    ].join('\n');
    expect(transcriptSnapshot(jsonl)).toEqual({
      turnText: 'working on it',
      lastTool: { name: 'Bash', summary: 'npm test --watch' },
      lastTimestamp: '2026-12-26T08:01:00Z',
    });
  });

  it('ignores sidechain tool calls and tolerates malformed lines', () => {
    const jsonl = [
      'not json',
      JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/x' } }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/y' } }] } }),
    ].join('\n');
    expect(transcriptSnapshot(jsonl).lastTool).toEqual({ name: 'Read', summary: '/y' });
  });
});

describe('AttachService.deliver', () => {
  it('relays to the live terminal and never runs anything once it is gone', async () => {
    const dir = await tempDir();
    const store = new AttachStore(join(dir, 'attached.json'), join(dir, 'attached'), 'claude');
    const sessions = new SessionStore(join(dir, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(dir, 'workspaces.json'));
    cleanups.unshift(async () => {
      await Promise.all([store.flush(), sessions.flush(), workspaces.flush()]);
    });
    let live: { pid: number; name: string } | undefined = { pid: 1, name: 'ryan/x' };
    const relay = vi.fn(async (target: string) => ({ status: 'delivered' as const, target, detail: 'Delivered' }));
    const service = new AttachService({
      store,
      sessions,
      workspaces,
      channel: () => undefined,
      findLive: async () => live,
      relay,
    });
    expect(await service.deliver('sid-1', 'hello')).toMatchObject({ status: 'delivered', target: 'ryan/x' });
    expect(relay).toHaveBeenCalledWith('ryan/x', 'hello');

    live = undefined;
    expect(await service.deliver('sid-1', 'again')).toEqual({ status: 'gone' });
    expect(relay).toHaveBeenCalledTimes(1);
  });

  it('revives a gone session in the background, then relays to the resumed name', async () => {
    const dir = await tempDir();
    const store = new AttachStore(join(dir, 'attached.json'), join(dir, 'attached'), 'claude');
    const sessions = new SessionStore(join(dir, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(dir, 'workspaces.json'));
    cleanups.unshift(async () => {
      await Promise.all([store.flush(), sessions.flush(), workspaces.flush()]);
    });
    const sid = 'sid-revive-1';
    await store.put({
      sessionId: sid,
      cwd: dir,
      title: 'ryan/revive',
      scope: `attach:${sid}`,
      host: 'mac',
      createdAt: 1,
      updatedAt: 1,
      status: 'active',
      chatId: 'oc_group_1',
      ownerOpenId: 'ou_owner',
    });
    const relay = vi.fn(async (target: string) => ({ status: 'delivered' as const, target, detail: 'Delivered' }));
    const revive = vi.fn(async () => ({ ok: true as const, name: 'ryan/revive' }));
    const service = new AttachService({
      store,
      sessions,
      workspaces,
      channel: () => undefined,
      findLive: async () => undefined,
      relay,
      revive,
    });
    expect(await service.deliver(sid, 'hello')).toMatchObject({
      status: 'delivered',
      target: 'ryan/revive',
      revived: true,
    });
    expect(revive).toHaveBeenCalledWith({ sessionId: sid, cwd: dir, name: 'ryan/revive' });
    expect(relay).toHaveBeenCalledWith('ryan/revive', 'hello');
  });

  it('reports gone with the revive failure detail when the session cannot be resumed', async () => {
    const dir = await tempDir();
    const store = new AttachStore(join(dir, 'attached.json'), join(dir, 'attached'), 'claude');
    const sessions = new SessionStore(join(dir, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(dir, 'workspaces.json'));
    cleanups.unshift(async () => {
      await Promise.all([store.flush(), sessions.flush(), workspaces.flush()]);
    });
    const sid = 'sid-revive-2';
    await store.put({
      sessionId: sid,
      cwd: dir,
      title: 'ryan/revive2',
      scope: `attach:${sid}`,
      host: 'mac',
      createdAt: 1,
      updatedAt: 1,
      status: 'active',
      chatId: 'oc_group_1',
      ownerOpenId: 'ou_owner',
    });
    const relay = vi.fn();
    let resolves = 0;
    const revive = vi.fn(async () => {
      resolves += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { ok: false as const, detail: '找不到 session transcript' };
    });
    const service = new AttachService({
      store,
      sessions,
      workspaces,
      channel: () => undefined,
      findLive: async () => undefined,
      relay,
      revive,
    });
    // Concurrent replies share one in-flight revive.
    const [a, b] = await Promise.all([service.deliver(sid, 'one'), service.deliver(sid, 'two')]);
    expect(a).toEqual({ status: 'gone', detail: '找不到 session transcript' });
    expect(b).toEqual({ status: 'gone', detail: '找不到 session transcript' });
    expect(resolves).toBe(1);
    expect(relay).not.toHaveBeenCalled();
  });
});

describe('parseSendMessageResult', () => {
  const line = (o: unknown) => JSON.stringify(o);
  const use = line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'SendMessage', input: {} }] } });
  const result = (text: string) =>
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text }] }] } });

  it('uses the tool verdict, not the prose', () => {
    const ok = [use, result('{"success":true,"message":"Message sent to ryan/x"}'), line({ type: 'result', result: '已发送，但不确定' })];
    expect(parseSendMessageResult(ok.join('\n'))).toEqual({ success: true, message: 'Message sent to ryan/x' });
    const bad = [use, result('{"success":false,"message":"No agent named x is reachable."}'), line({ type: 'result', result: 'delivered' })];
    expect(parseSendMessageResult(bad.join('\n'))?.success).toBe(false);
  });

  it('returns undefined when SendMessage was never called', () => {
    expect(parseSendMessageResult(line({ type: 'result', result: 'Delivered' }))).toBeUndefined();
  });
});

describe('readRelayCommand', () => {
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  it('reads the shell prefix, ignoring comments; absent means plain claude', async () => {
    const file = join(await tempDir(), 'relay-command');
    expect(await readRelayCommand(file)).toBeUndefined();
    await writeFile(file, '# courier backend\nsource ~/x.rc; run-claude-ds\n');
    expect(await readRelayCommand(file)).toBe('source ~/x.rc; run-claude-ds');
    await writeFile(file, '# only a comment\n');
    expect(await readRelayCommand(file)).toBeUndefined();
  });
});
