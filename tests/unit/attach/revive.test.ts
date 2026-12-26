import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildResumeInvocation, readTranscriptMeta } from '../../../src/attach/revive.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'revive-test-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return realpath(dir);
}

describe('readTranscriptMeta', () => {
  it('reads the last main-loop model and custom title, ignoring sidechains and synthetic entries', async () => {
    const dir = await tempDir();
    const file = join(dir, 'sess.jsonl');
    const lines = [
      { type: 'custom-title', customTitle: 'old title' },
      { type: 'assistant', message: { model: 'claude-opus-5-6' } },
      { type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5' } },
      { type: 'custom-title', customTitle: 'new title' },
      { type: 'assistant', message: { model: 'deepseek-flash' } },
      { type: 'assistant', message: { model: '<synthetic>' } },
    ]
      .map((o) => JSON.stringify(o))
      .join('\n');
    await writeFile(file, lines);
    expect(await readTranscriptMeta(file)).toEqual({ model: 'deepseek-flash', title: 'new title' });
  });

  it('returns an empty object for a missing or unreadable transcript', async () => {
    const dir = await tempDir();
    expect(await readTranscriptMeta(join(dir, 'missing.jsonl'))).toEqual({});
  });
});

describe('buildResumeInvocation', () => {
  const base = { sessionId: 'sid-1', name: 'ryan/x', permissionMode: 'bypassPermissions' };
  const args = "'--resume' 'sid-1' '--name' 'ryan/x' '--permission-mode' 'bypassPermissions'";

  it('uses the external claude-command hook when configured, without pinning a model', () => {
    expect(buildResumeInvocation({ ...base, model: 'deepseek-flash', claudeCommand: 'run-claude' })).toBe(
      [`set -- ${args}`, 'run-claude "$@"'].join('\n'),
    );
    // Even for a claude-* model the hook (run-claude) picks the model itself.
    const claudeOut = buildResumeInvocation({
      ...base,
      model: 'claude-opus-5-6',
      claudeCommand: 'run-claude',
    });
    expect(claudeOut).not.toContain('--model');
  });

  it('falls back to native claude with --model only for claude models', () => {
    expect(buildResumeInvocation({ ...base, model: 'deepseek-flash' })).toBe(`exec claude ${args}`);
    expect(buildResumeInvocation({ ...base, model: 'claude-opus-5-6' })).toBe(
      `exec claude '--model' 'claude-opus-5-6' ${args}`,
    );
  });
});
