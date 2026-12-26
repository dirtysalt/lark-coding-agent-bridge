import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';
import { checkToken, HttpError, isLocalRequest, readJsonBody, sendJson } from '../ui/http';
import type { AttachService } from './service';

/** Discovery record at `<profileDir>/attach-api.json` (0600). */
export interface AttachApiSidecar {
  url: string;
  token: string;
  pid: number;
}

export interface AttachApiHandle {
  url: string;
  close(): Promise<void>;
}

/**
 * Per-profile localhost API used by `lark-channel-bridge attach|notify|detach`
 * (and therefore by the Claude Code skill / Stop hook). Same guard as the web
 * console: 127.0.0.1 only, random per-process token.
 */
export async function startAttachApi(
  service: AttachService,
  sidecarFile: string,
): Promise<AttachApiHandle> {
  const token = randomBytes(32).toString('hex');
  const server = createServer((req, res) => {
    handle(req, res, service, token).catch((err) => {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      log.warn('attach', 'request-failed', { err: String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: String(err) });
      else res.end();
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  const url = `http://127.0.0.1:${port}`;
  const sidecar: AttachApiSidecar = { url, token, pid: process.pid };
  await writeFileAtomic(sidecarFile, `${JSON.stringify(sidecar, null, 2)}\n`, { mode: 0o600 });
  log.info('attach', 'api-listening', { url });
  return {
    url,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await removeIfOwned(sidecarFile);
    },
  };
}

export async function readAttachApiSidecar(file: string): Promise<AttachApiSidecar | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<AttachApiSidecar>;
    if (!parsed.url || !parsed.token || typeof parsed.pid !== 'number') return undefined;
    return parsed as AttachApiSidecar;
  } catch {
    return undefined;
  }
}

async function removeIfOwned(file: string): Promise<void> {
  const current = await readAttachApiSidecar(file);
  if (current && current.pid !== process.pid) return;
  await rm(file, { force: true }).catch(() => undefined);
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  service: AttachService,
  token: string,
): Promise<void> {
  if (!isLocalRequest(req)) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!checkToken(req, url, token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  const method = req.method ?? 'GET';
  const path = url.pathname;

  if (path === '/sessions' && method === 'GET') {
    sendJson(res, 200, { hubChatId: service.hubChatId ?? null, sessions: service.list() });
    return;
  }
  if (method !== 'POST') {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  const body = (await readJsonBody(req)) as Record<string, unknown>;
  const str = (key: string): string => {
    const v = body[key];
    if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `missing ${key}`);
    return v;
  };

  if (path === '/attach') {
    const result = await service.attach({
      sessionId: str('sessionId'),
      cwd: str('cwd'),
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
    });
    sendJson(res, 200, result);
    return;
  }
  if (path === '/reattach') {
    const entry = await service.reattach(str('sessionId'));
    sendJson(res, 200, { entry });
    return;
  }
  if (path === '/cleanup') {
    sendJson(res, 200, { sessionIds: await service.cleanupInactive() });
    return;
  }
  if (path === '/retain') {
    const days = Number(body.days);
    if (!Number.isFinite(days) || days < 0) throw new HttpError(400, 'invalid days');
    service.setRetainDays(days);
    sendJson(res, 200, { retainDays: service.retainDays });
    return;
  }
  if (path === '/notify') {
    const entry = await service.notify({
      sessionId: str('sessionId'),
      text: typeof body.text === 'string' ? body.text : '',
    });
    sendJson(res, 200, { entry });
    return;
  }
  if (path === '/detach') {
    const sessionId = str('sessionId');
    const entry = await service.detach(sessionId);
    if (!entry) {
      sendJson(res, 404, { error: 'not attached' });
      return;
    }
    if (body.deleteGroup === true) {
      const purged = await service.purge(entry.sessionId);
      sendJson(res, 200, { entry, groupDeleted: purged.disbanded });
      return;
    }
    sendJson(res, 200, { entry, groupDeleted: false });
    return;
  }
  sendJson(res, 404, { error: 'not found' });
}
