import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { materializeFile } from '@git-stunts/git-cas/files';

// Hooks run inside the helper's rename and cleanup calls, to reach the publication stage.
const stage = vi.hoisted(() => ({ beforeRename: null, beforeRm: null, failRm: false }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original();
  return {
    ...actual,
    rename: async (...args) => { await stage.beforeRename?.(); return actual.rename(...args); },
    rm: async (...args) => {
      await stage.beforeRm?.();
      if (stage.failRm) { throw new Error('cleanup refused'); }
      return actual.rm(...args);
    },
  };
});

let base;
beforeEach(async () => { base = await mkdtemp(path.join(os.tmpdir(), 'cas-materialize-')); });
afterEach(async () => {
  Object.assign(stage, { beforeRename: null, beforeRm: null, failRm: false });
  const { rm } = await import('node:fs/promises');
  await rm(base, { recursive: true, force: true });
});

async function* source() { yield Buffer.from('complete'); }
const read = () => readFile(path.join(base, 'doc.md'), 'utf8');

describe('file materialization publication stage', () => {
  it('resolves once the file is published even if removing the empty staging directory fails', async () => {
    stage.failRm = true;
    await expect(materializeFile({ source: source(), baseDirectory: base, outputPath: 'doc.md' }))
      .resolves.toEqual({ bytesWritten: 8 });
    expect(await read()).toBe('complete');
    const leftovers = (await readdir(base)).filter((name) => name !== 'doc.md');
    expect(leftovers).toHaveLength(1);
    expect(leftovers[0]).toMatch(/^\.git-cas-materialize-/u);
    expect(await readdir(path.join(base, leftovers[0]))).toEqual([]);
    await rmdir(path.join(base, leftovers[0]));
  });

  it.each([['rename', 'beforeRename'], ['cleanup', 'beforeRm']])(
    'resolves with the published file when cancelled during %s', async (_label, hook) => {
      const controller = new globalThis.AbortController();
      stage[hook] = () => { controller.abort(new Error('too late')); };
      await expect(materializeFile({
        source: source(), baseDirectory: base, outputPath: 'doc.md', signal: controller.signal,
      })).resolves.toEqual({ bytesWritten: 8 });
      expect(controller.signal.aborted).toBe(true);
      expect(await read()).toBe('complete');
      expect(await readdir(base)).toEqual(['doc.md']);
    }
  );
});
