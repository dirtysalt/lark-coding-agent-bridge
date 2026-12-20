import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LarkChannel } from '@larksuite/channel';
import { findLiveClaudeSession, parseSendMessageResult, readRelayCommand } from '../../../src/attach/relay.js';
import { AttachService } from '../../../src/attach/service.js';
import { AttachStore } from '../../../src/attach/store.js';
import { lastTurnText, truncateForNotify } from '../../../src/attach/transcript.js';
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

    await rec(process.pid, { kind: 'print' });
    expect(await findLiveClaudeSession('sid-live-1', dir)).toBeUndefined();
    expect(await findLiveClaudeSession('sid-live-1', join(dir, 'missing'))).toBeUndefined();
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
