import type { AppConfig } from '../config/schema';
import { resolveAppSecret } from '../config/secret-resolver';
import { log } from '../core/logger';

/**
 * Group lifecycle calls the channel SDK doesn't wrap: renaming a chat and
 * disbanding one the bot created. Both go over the plain tenant-token REST API
 * with the profile's app credentials.
 */
export interface ChatAdmin {
  renameChat(chatId: string, name: string): Promise<void>;
  disbandChat(chatId: string): Promise<void>;
  /**
   * Whether the app may receive non-@ group messages. Feishu only delivers
   * them to bots with the `im:message.group_msg` scope; probe by trying to
   * read the group's message list (code 230027 = scope missing).
   */
  canReceiveGroupMessages(chatId: string): Promise<boolean>;
}

interface TokenCache {
  appId: string;
  token: string;
  expiresAt: number;
}

const ENDPOINTS = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
} as const;

function endpointFor(tenant: string): string {
  return tenant === 'lark' ? ENDPOINTS.lark : ENDPOINTS.feishu;
}

export function createChatAdmin(getCfg: () => AppConfig): ChatAdmin {
  let cached: TokenCache | undefined;

  async function tenantToken(): Promise<{ base: string; token: string }> {
    const cfg = getCfg();
    const app = cfg.accounts.app;
    const base = endpointFor(app.tenant);
    if (cached && cached.appId === app.id && cached.expiresAt > Date.now()) {
      return { base, token: cached.token };
    }
    const secret = await resolveAppSecret(cfg);
    const resp = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: app.id, app_secret: secret }),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
    };
    if (!resp.ok || data.code !== 0 || !data.tenant_access_token) {
      throw new Error(`tenant_access_token failed: code=${data.code ?? '?'} msg=${data.msg ?? resp.status}`);
    }
    cached = {
      appId: app.id,
      token: data.tenant_access_token,
      // Refresh a minute early; expire is seconds (usually 7200).
      expiresAt: Date.now() + Math.max(60, (data.expire ?? 7200) - 60) * 1000,
    };
    return { base, token: cached.token };
  }

  async function call(method: 'PUT' | 'DELETE', path: string, body?: unknown): Promise<void> {
    const { base, token } = await tenantToken();
    const resp = await fetch(`${base}/open-apis${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await resp.json().catch(() => ({}))) as { code?: number; msg?: string };
    if (!resp.ok || data.code !== 0) {
      throw new Error(`${method} ${path} failed: code=${data.code ?? '?'} msg=${data.msg ?? resp.status}`);
    }
  }

  return {
    async renameChat(chatId, name) {
      await call('PUT', `/im/v1/chats/${encodeURIComponent(chatId)}`, { name: name.slice(0, 60) });
    },
    async disbandChat(chatId) {
      await call('DELETE', `/im/v1/chats/${encodeURIComponent(chatId)}`);
    },
    async canReceiveGroupMessages(chatId) {
      try {
        const { base, token } = await tenantToken();
        const resp = await fetch(
          `${base}/open-apis/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(chatId)}&page_size=1`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        const data = (await resp.json().catch(() => ({}))) as { code?: number };
        return data.code !== 230027;
      } catch (err) {
        log.warn('attach', 'group-msg-scope-probe-failed', { chatId, err: String(err) });
        return true;
      }
    },
  };
}
