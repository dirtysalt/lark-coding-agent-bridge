import { lstat, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileAtomic } from '../../../src/platform/atomic-write.js';

const cleanups: Array<() => Promise<void>> = [];

describe('atomic write retry', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('retries transient Windows rename failures and removes temp files', async () => {
    const root = await tmpRoot();
    const file = join(root, 'config.json');
    let attempts = 0;

    await writeFileAtomic(file, 'stable\n', {
      mode: 0o600,
      rename: async (from, to, fallbackRename) => {
        attempts++;
        if (attempts < 3) {
          const err = new Error('busy') as NodeJS.ErrnoException;
          err.code = attempts === 1 ? 'EPERM' : 'EBUSY';
          throw err;
        }
        await fallbackRename(from, to);
      },
    });

    expect(attempts).toBe(3);
    await expect(readFile(file, 'utf8')).resolves.toBe('stable\n');
    expect((await readdir(root)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('cleans up temp files when rename retries are exhausted', async () => {
    const root = await tmpRoot();
    const file = join(root, 'config.json');

    await expect(
      writeFileAtomic(file, 'stable\n', {
        mode: 0o600,
        rename: async () => {
          const err = new Error('busy') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        },
        maxRenameAttempts: 2,
        retryDelayMs: 1,
      }),
    ).rejects.toThrow('busy');

    expect((await readdir(root)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });
});

describe('atomic write through symlinks', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('writes to the symlink target and keeps the symlink in place', async () => {
    const root = await tmpRoot();
    const realDir = join(root, 'private');
    await import('node:fs/promises').then((fs) => fs.mkdir(realDir));
    const real = join(realDir, 'config.json');
    const link = join(root, 'config.json');
    await writeFile(real, 'old\n');
    await symlink(real, link);

    await writeFileAtomic(link, 'new\n', { mode: 0o644 });

    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    await expect(readFile(real, 'utf8')).resolves.toBe('new\n');
    await expect(readFile(link, 'utf8')).resolves.toBe('new\n');
  });
});

async function tmpRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'atomic-write-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}
