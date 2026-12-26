import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handleSessionStartPayload } from '../../../src/cli/commands/attach.js';

const cleanups: Array<() => Promise<void>> = [];
const oldHome = process.env.LARK_CHANNEL_HOME;

afterEach(async () => {
  if (oldHome === undefined) delete process.env.LARK_CHANNEL_HOME;
  else process.env.LARK_CHANNEL_HOME = oldHome;
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

async function setup(opts: { status: 'active' | 'inactive'; viaMarker?: boolean; reattachStatus?: number }): Promise<{
  root: string;
  reattached: string[];
  attached: Array<Record<string, unknown>>;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'session-start-test-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  process.env.LARK_CHANNEL_HOME = root;
  const reattached: string[] = [];
  const attached: Array<Record<string, unknown>> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers['x-ui-token'] !== 'tok') {
      res.writeHead(401).end('{}');
      return;
    }
    if (req.method === 'GET' && req.url === '/sessions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hubChatId: null, sessions: [{ sessionId: 'sid-1', status: opts.status, cwd: '/repo', title: 't' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/reattach') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (opts.reattachStatus && opts.reattachStatus !== 200) {
          res.writeHead(opts.reattachStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: '原来的群里已经没有你了' }));
          return;
        }
        reattached.push(JSON.parse(body).sessionId);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ entry: { sessionId: 'sid-1' } }));
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/attach') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        attached.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ created: true, mode: 'group', entry: { sessionId: 'sid-1', title: 't', chatId: 'oc_new' } }));
      });
      return;
    }
    res.writeHead(404).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  const profileDir = join(root, 'profiles', 'p1');
  await mkdir(join(root, 'attached'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await writeFile(
    join(profileDir, 'attach-api.json'),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'tok', port, pid: process.pid }),
  );
  if (opts.viaMarker) {
    await writeFile(join(root, 'attached', 'sid-1'), 'p1\n');
  } else {
    await writeFile(
      join(profileDir, 'attached.json'),
      JSON.stringify({ sessions: { 'sid-1': { sessionId: 'sid-1', status: 'inactive' } }, messages: {} }),
    );
  }
  return { root, reattached, attached };
}

describe('SessionStart(resume) hook', () => {
  it('ignores non-resume sources and unknown sessions', async () => {
    const { reattached } = await setup({ status: 'inactive' });
    expect(
      await handleSessionStartPayload(JSON.stringify({ session_id: 'sid-1', source: 'startup' })),
    ).toBeUndefined();
    expect(
      await handleSessionStartPayload(JSON.stringify({ session_id: 'other', source: 'resume' })),
    ).toBeUndefined();
    expect(reattached).toEqual([]);
  });

  it('does nothing when the binding is already active', async () => {
    const { reattached } = await setup({ status: 'active', viaMarker: true });
    expect(
      await handleSessionStartPayload(JSON.stringify({ session_id: 'sid-1', source: 'resume' })),
    ).toBeUndefined();
    expect(reattached).toEqual([]);
  });

  it('re-activates a paused binding found via attached.json on resume', async () => {
    const { reattached, attached } = await setup({ status: 'inactive' });
    const msg = await handleSessionStartPayload(
      JSON.stringify({ session_id: 'sid-1', source: 'resume' }),
    );
    expect(reattached).toEqual(['sid-1']);
    expect(attached).toEqual([]);
    expect(msg).toContain('已重新启用飞书推送');
  });

  it('falls back to a fresh attach when the old group is unusable on resume', async () => {
    const { reattached, attached } = await setup({ status: 'inactive', reattachStatus: 410 });
    const msg = await handleSessionStartPayload(
      JSON.stringify({ session_id: 'sid-1', source: 'resume' }),
    );
    expect(reattached).toEqual([]);
    expect(attached).toEqual([{ sessionId: 'sid-1', cwd: '/repo', title: 't' }]);
    expect(msg).toContain('已重新建群并连接');
  });
});
