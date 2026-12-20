import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';

/**
 * A local agent session (started in a terminal, not by the bridge) whose turns
 * are pushed into the hub chat. Its bridge scope is `attach:<sessionId>`,
 * bound to `sessionId + cwd` in the regular SessionStore / WorkspaceStore, so
 * a reply to one of its pushed messages resumes exactly this session.
 */
export interface AttachEntry {
  sessionId: string;
  cwd: string;
  title: string;
  scope: string;
  host: string;
  createdAt: number;
  updatedAt: number;
  /** Short preview of the last notification, shown by `/sessions`. */
  lastText?: string;
  /**
   * Dedicated Feishu group (bot + owner) this session pushes into. Absent on
   * legacy entries, which push into `hubChatId` and route by reply chain.
   */
  chatId?: string;
  /** Owner open_id invited to the group; only they are routed in it. */
  ownerOpenId?: string;
  /** `inactive` after detach; active (or omitted) means pushing + routing. */
  status?: 'active' | 'inactive';
  /** When the session was detached; drives TTL cleanup. */
  detachedAt?: number;
}

interface AttachFile {
  /** Legacy fallback chat (normally the DM with the bot) for pushes. */
  hubChatId?: string;
  /** Days to keep an inactive session's group before auto-disbanding. */
  retainDays?: number;
  sessions: Record<string, AttachEntry>;
  /** Pushed message id → session id, oldest first; replies route by it. */
  messages: Record<string, string>;
}

export const DEFAULT_RETAIN_DAYS = 7;

export function isActiveEntry(entry: AttachEntry): boolean {
  return entry.status !== 'inactive';
}

/** Enough to route replies to anything pushed in the last few weeks. */
const MAX_TRACKED_MESSAGES = 5000;

export function attachScope(sessionId: string): string {
  return `attach:${sessionId}`;
}

/**
 * Per-profile attach state at `<profileDir>/attached.json`, plus a
 * machine-wide marker dir `<rootDir>/attached/<sessionId>` whose files contain
 * the profile name. The Stop hook only checks the marker (no node startup for
 * sessions that are not attached).
 */
export class AttachStore {
  private data: AttachFile = { sessions: {}, messages: {} };
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly markerDir: string,
    private readonly profile: string,
  ) {}

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<AttachFile>;
      this.data = {
        ...(typeof raw.hubChatId === 'string' ? { hubChatId: raw.hubChatId } : {}),
        ...(typeof raw.retainDays === 'number' && Number.isFinite(raw.retainDays)
          ? { retainDays: raw.retainDays }
          : {}),
        sessions: raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {},
        messages: raw.messages && typeof raw.messages === 'object' ? raw.messages : {},
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  get hubChatId(): string | undefined {
    return this.data.hubChatId;
  }

  setHub(chatId: string): void {
    this.data.hubChatId = chatId;
    this.persist();
  }

  get(sessionId: string): AttachEntry | undefined {
    return this.data.sessions[sessionId];
  }

  list(): AttachEntry[] {
    return Object.values(this.data.sessions).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get retainDays(): number {
    return this.data.retainDays ?? DEFAULT_RETAIN_DAYS;
  }

  setRetainDays(days: number): void {
    this.data.retainDays = days;
    this.persist();
  }

  /** Active entry bound to a dedicated group chat, if any. */
  activeForChat(chatId: string): AttachEntry | undefined {
    for (const entry of Object.values(this.data.sessions)) {
      if (entry.chatId === chatId && isActiveEntry(entry)) return entry;
    }
    return undefined;
  }

  /** Detached entry whose group chat is still kept around, if any. */
  inactiveForChat(chatId: string): AttachEntry | undefined {
    for (const entry of Object.values(this.data.sessions)) {
      if (entry.chatId === chatId && !isActiveEntry(entry)) return entry;
    }
    return undefined;
  }

  async put(entry: AttachEntry): Promise<void> {
    this.data.sessions[entry.sessionId] = entry;
    this.persist();
    await this.writeMarker(entry);
  }

  /** Flip an entry to `inactive` and drop its Stop-hook marker. */
  async markDetached(sessionId: string, now: number): Promise<AttachEntry | undefined> {
    const entry = this.data.sessions[sessionId];
    if (!entry) return undefined;
    entry.status = 'inactive';
    entry.detachedAt = now;
    this.persist();
    await this.writeMarker(entry);
    return entry;
  }

  private async writeMarker(entry: AttachEntry): Promise<void> {
    const marker = join(this.markerDir, entry.sessionId);
    if (isActiveEntry(entry)) {
      await mkdir(this.markerDir, { recursive: true });
      await writeFile(marker, `${this.profile}\n`, { mode: 0o600 });
    } else {
      await rm(marker, { force: true });
    }
  }

  touch(sessionId: string, lastText: string): void {
    const entry = this.data.sessions[sessionId];
    if (!entry) return;
    entry.updatedAt = Date.now();
    entry.lastText = lastText;
    this.persist();
  }

  async remove(sessionId: string): Promise<AttachEntry | undefined> {
    const entry = this.data.sessions[sessionId];
    if (!entry) return undefined;
    delete this.data.sessions[sessionId];
    this.persist();
    await rm(join(this.markerDir, sessionId), { force: true });
    return entry;
  }

  recordMessage(messageId: string, sessionId: string): void {
    const messages = this.data.messages;
    delete messages[messageId];
    messages[messageId] = sessionId;
    const ids = Object.keys(messages);
    for (let i = 0; i < ids.length - MAX_TRACKED_MESSAGES; i++) delete messages[ids[i]!];
    this.persist();
  }

  sessionForMessage(messageId: string): string | undefined {
    return this.data.messages[messageId];
  }

  flush(): Promise<void> {
    return this.saving;
  }

  private persist(): void {
    const snapshot = `${JSON.stringify(this.data, null, 2)}\n`;
    this.saving = this.saving
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true });
        await writeFileAtomic(this.file, snapshot, { mode: 0o600 });
      })
      .catch((err) => log.warn('attach', 'persist-failed', { err: String(err) }));
  }
}
