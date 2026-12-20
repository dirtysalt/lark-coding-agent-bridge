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
