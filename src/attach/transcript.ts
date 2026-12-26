import { readFile } from 'node:fs/promises';

/** Upper bound on a pushed notification; Feishu messages are for skimming. */
export const NOTIFY_MAX_CHARS = 3000;

interface TranscriptLine {
  type?: string;
  message?: { role?: string; content?: unknown };
}

/**
 * Return the assistant text of the last turn in a Claude Code transcript
 * (jsonl). A turn spans every assistant entry after the last *human* user
 * entry; user entries that only carry tool results belong to the turn.
 */
export function lastTurnText(jsonl: string): string {
  const lines = jsonl.split('\n');
  const parts: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    let entry: TranscriptLine;
    try {
      entry = JSON.parse(raw) as TranscriptLine;
    } catch {
      continue;
    }
    if (entry.type === 'user') {
      if (isHumanPrompt(entry.message?.content)) break;
      continue;
    }
    if (entry.type !== 'assistant') continue;
    const text = textBlocks(entry.message?.content);
    if (text) parts.push(text);
  }
  return parts.reverse().join('\n\n').trim();
}

export async function lastTurnTextFromFile(path: string): Promise<string> {
  return lastTurnText(await readFile(path, 'utf8'));
}

export function truncateForNotify(text: string, max = NOTIFY_MAX_CHARS): string {
  if (text.length <= max) return text;
  return `…${text.slice(text.length - max)}`;
}

function isHumanPrompt(content: unknown): boolean {
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) => (block as { type?: string } | null)?.type !== 'tool_result',
  );
}

function textBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => {
      const block = b as { type?: string; text?: unknown } | null;
      return block?.type === 'text' && typeof block.text === 'string';
    })
    .map((b) => b.text)
    .join('\n')
    .trim();
}

export interface TranscriptSnapshot {
  /** Assistant text produced after the last human prompt (current/last turn). */
  turnText: string;
  /** Most recent tool call recorded (name + short input summary). */
  lastTool?: { name: string; summary: string };
  /** Timestamp of the last recorded entry, if present. */
  lastTimestamp?: string;
}

/** Short human-readable summary of a tool_use input (command / path / pattern …). */
export function summarizeToolInput(name: string, input: unknown): string {
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>;
    const pick = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
    const raw =
      pick('command') ?? pick('file_path') ?? pick('path') ?? pick('pattern') ??
      pick('description') ?? pick('prompt') ?? pick('url');
    if (raw) return raw.replace(/\s+/g, ' ').trim().slice(0, 140);
    try {
      return JSON.stringify(o).slice(0, 140);
    } catch {
      /* fall through */
    }
  }
  return typeof input === 'string' ? input.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
}

/**
 * Extract what a session last produced / is currently doing from its
 * transcript: assistant text of the current or last turn, and the most recent
 * tool call (useful while a turn is still running a long tool).
 */
export function transcriptSnapshot(jsonl: string): TranscriptSnapshot {
  const lines = jsonl.split('\n');
  let lastTool: { name: string; summary: string } | undefined;
  let lastTimestamp: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    let entry: {
      type?: string;
      isSidechain?: unknown;
      timestamp?: unknown;
      message?: { content?: unknown };
    };
    try {
      entry = JSON.parse(raw) as typeof entry;
    } catch {
      continue;
    }
    if (!lastTimestamp && typeof entry.timestamp === 'string' && entry.timestamp) {
      lastTimestamp = entry.timestamp;
    }
    if (!lastTool && entry.type === 'assistant' && entry.isSidechain !== true) {
      const content = entry.message?.content;
      if (Array.isArray(content)) {
        for (let j = content.length - 1; j >= 0; j--) {
          const block = content[j] as { type?: string; name?: unknown; input?: unknown } | null;
          if (block?.type === 'tool_use' && typeof block.name === 'string') {
            lastTool = { name: block.name, summary: summarizeToolInput(block.name, block.input) };
            break;
          }
        }
      }
    }
    if (lastTimestamp && lastTool) break;
  }
  return {
    turnText: lastTurnText(jsonl),
    ...(lastTool ? { lastTool } : {}),
    ...(lastTimestamp ? { lastTimestamp } : {}),
  };
}
