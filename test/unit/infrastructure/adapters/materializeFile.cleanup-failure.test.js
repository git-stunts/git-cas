import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { materializeFile } from '@git-stunts/git-cas/files';

const cleanup = vi.hoisted(() => ({ fail: false }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original();
  return {
    ...actual,
    rm: (...args) => (cleanup.fail ? Promise.reject(new Error('cleanup refused')) : actual.rm(...args)),
  };
});

let base;
beforeEach(async () => { base = await mkdtemp(path.join(os.tmpdir(), 'cas-materialize-')); });
afterEach(async () => {
  cleanup.fail = false;
  const { rm } = await import('node:fs/promises');
  await rm(base, { recursive: true, force: true });
});

it('resolves once the file is published even if removing the empty staging directory fails', async () => {
  async function* source() { yield Buffer.from('complete'); }
  cleanup.fail = true;
  await expect(materializeFile({ source: source(), baseDirectory: base, outputPath: 'doc.md' }))
    .resolves.toEqual({ bytesWritten: 8 });
  expect(await readFile(path.join(base, 'doc.md'), 'utf8')).toBe('complete');
  const leftovers = (await readdir(base)).filter((name) => name !== 'doc.md');
  expect(leftovers).toHaveLength(1);
  expect(leftovers[0]).toMatch(/^\.git-cas-materialize-/u);
  expect(await readdir(path.join(base, leftovers[0]))).toEqual([]);
  await rmdir(path.join(base, leftovers[0]));
});
