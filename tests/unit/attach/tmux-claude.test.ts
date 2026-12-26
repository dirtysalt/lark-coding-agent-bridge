import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeLaunchScript,
  readClaudeCommand,
  shellQuote,
  tmuxWindowName,
} from '../../../src/attach/tmux-claude.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  delete process.env.LARK_BRIDGE_CLAUDE_COMMAND;
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tmux-claude-test-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return realpath(dir);
}

describe('readClaudeCommand', () => {
  it('reads the command prefix from the file, ignoring comments and blank lines', async () => {
    const dir = await tempDir();
    const file = join(dir, 'claude-command');
    await writeFile(file, '# comment\n\n  $HOME/bin/run-claude  \n\n');
    expect(await readClaudeCommand(file)).toBe('$HOME/bin/run-claude');
  });

  it('prefers LARK_BRIDGE_CLAUDE_COMMAND over the file', async () => {
    const dir = await tempDir();
    const file = join(dir, 'claude-command');
    await writeFile(file, 'run-claude\n');
    process.env.LARK_BRIDGE_CLAUDE_COMMAND = 'env-command';
    expect(await readClaudeCommand(file)).toBe('env-command');
  });

  it('returns undefined when neither env nor file is present', async () => {
    const dir = await tempDir();
    expect(await readClaudeCommand(join(dir, 'missing'))).toBeUndefined();
  });
});

describe('claudeLaunchScript', () => {
  it('passes args as positional params to the configured command prefix', () => {
    expect(claudeLaunchScript(['--resume', 'it\'s me'], ['--resume', 'it\'s me'], 'run-claude')).toBe(
      [`set -- '--resume' ${shellQuote("it's me")}`, 'run-claude "$@"'].join('\n'),
    );
  });

  it('execs native claude with fallback args when no command prefix is set', () => {
    expect(claudeLaunchScript(['--a', 'x'], ['--model', 'm', '--a', 'x'])).toBe(
      "exec claude '--model' 'm' '--a' 'x'",
    );
  });
});

describe('tmuxWindowName', () => {
  it('sanitizes the name and disambiguates with the session id prefix', () => {
    expect(tmuxWindowName('ryan/foo', () => false, 'abcd1234')).toBe('ryan-foo');
    expect(tmuxWindowName('ryan/foo', () => true, 'abcd1234')).toBe('ryan-foo-abcd');
    expect(tmuxWindowName('', () => false, 'abcd1234')).toBe('claude');
  });
});
