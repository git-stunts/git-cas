/**
 * Real-Git proof that a large blob stream survives a caller who waits before
 * reading it.
 *
 * Plumbing 4 drains a command's stdout while nobody reads it and fails the
 * stream with `UnreadOutputLimitError` once more than 10 MiB is unread. A blob
 * stream must therefore not start `git cat-file` until its caller reads.
 *
 * MUST run inside Docker (GIT_STUNTS_DOCKER=1). Refuses to run on the host.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createGitPlumbing } from '../../src/infrastructure/createGitPlumbing.js';
import GitPersistenceAdapter from '../../src/infrastructure/adapters/GitPersistenceAdapter.js';

if (process.env.GIT_STUNTS_DOCKER !== '1') {
  throw new Error(
    'Integration tests MUST run inside Docker (GIT_STUNTS_DOCKER=1). ' +
      'Use: npm run test:integration:node'
  );
}

vi.setConfig({ testTimeout: 60_000 });

/** Larger than plumbing's 10 MiB unread-output bound. */
const BLOB_BYTES = 12 * 1024 * 1024;

describe.each(['sha1', 'sha256'])('real-Git %s blob stream read after a delay', (objectFormat) => {
  it('returns every byte of a blob over 10 MiB when the caller reads late', async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), `cas-deferred-read-${objectFormat}-`));
    git(repo, ['init', '--bare', `--object-format=${objectFormat}`]);
    const real = await createGitPlumbing({ cwd: repo });
    const started = [];
    const plumbing = observeStreams(real, started);
    const adapter = new GitPersistenceAdapter({ plumbing });

    try {
      const content = randomBytes(BLOB_BYTES);
      const oid = await adapter.writeBlob(content);
      const source = await adapter.readBlobStream(oid);

      // The caller is busy elsewhere until any command already started for
      // this stream has finished on its own.
      await Promise.allSettled(started.map(streamFinished));

      const chunks = [];
      for await (const chunk of source) {
        chunks.push(chunk);
      }
      const restored = Buffer.concat(chunks);
      expect(restored.length).toBe(BLOB_BYTES);
      expect(restored.equals(content)).toBe(true);
    } finally {
      await adapter.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

/**
 * Forwards every plumbing method and records each stream `executeStream()`
 * opens, so the test can wait on the command's own completion.
 */
function observeStreams(plumbing, started) {
  return new Proxy(plumbing, {
    get(target, property) {
      if (property === 'executeStream') {
        return async (options) => {
          const stream = await target.executeStream(options);
          started.push(stream);
          return stream;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function git(repo, args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || 'git failed').trim());
  }
  return result.stdout.trim();
}

function streamFinished(stream) {
  return stream.finished;
}
