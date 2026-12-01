import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, readFile, readdir, readlink, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { materializeFile } from '@git-stunts/git-cas/files';

let base;
beforeEach(async () => { base = await mkdtemp(path.join(os.tmpdir(), 'cas-materialize-')); });
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

async function* source(text = 'complete') { yield Buffer.from(text); }
const options = (extra = {}) => ({ source: source(), baseDirectory: base, outputPath: 'doc.md', ...extra });
const read = () => readFile(path.join(base, 'doc.md'), 'utf8');
const entries = () => readdir(base);
function gate() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

describe('optional file materialization', () => {
  it('keeps the destination unchanged until the source finishes', async () => {
    await writeFile(path.join(base, 'doc.md'), 'original');
    const entered = gate();
    const finish = gate();
    async function* slow() {
      yield Buffer.from('first');
      entered.resolve();
      await finish.promise;
      yield Buffer.from('last');
    }
    const pending = materializeFile(options({ source: slow() }));
    await entered.promise;
    expect(await read()).toBe('original');
    finish.resolve();
    expect(await pending).toEqual({ bytesWritten: 9 });
    expect(await read()).toBe('firstlast');
    expect(await entries()).toEqual(['doc.md']);
  });

  it.each([false, true])('preserves destination on late source failure, existing=%s', async (existing) => {
    if (existing) { await writeFile(path.join(base, 'doc.md'), 'original'); }
    const failure = new Error('late authentication failure');
    async function* broken() { yield Buffer.from('partial'); throw failure; }
    await expect(materializeFile(options({ source: broken() }))).rejects.toBe(failure);
    if (existing) { expect(await read()).toBe('original'); }
    expect(await entries()).toEqual(existing ? ['doc.md'] : []);
  });

  it('publishes an empty file', async () => {
    expect(await materializeFile(options({ source: source('') }))).toEqual({ bytesWritten: 0 });
    expect(await read()).toBe('');
  });

  it('optionally verifies the full plaintext SHA-256 before publication', async () => {
    const expectedSha256 = createHash('sha256').update('complete').digest('hex').toUpperCase();
    await expect(materializeFile(options({ expectedSha256 }))).resolves.toEqual({ bytesWritten: 8 });
    expect(await read()).toBe('complete');
    await expect(materializeFile(options({ expectedSha256: '0'.repeat(64) })))
      .rejects.toMatchObject({ code: 'INTEGRITY_ERROR' });
    expect(await read()).toBe('complete');
    expect(await entries()).toEqual(['doc.md']);
  });

});

describe('file materialization digest verification', () => {
  it('publishes the bytes whose digest was verified when the producer reuses its buffer', async () => {
    async function* reused() {
      const chunk = Uint8Array.of(65);
      yield chunk;
      chunk[0] = 66;
      yield chunk;
    }
    const expectedSha256 = createHash('sha256').update('AB').digest('hex');
    await materializeFile(options({ source: reused(), expectedSha256 }));
    expect(await read()).toBe('AB');
  });
});

describe('file materialization buffer reuse under backpressure', () => {
  it.each([false, true])('publishes every yielded chunk when the producer reuses one buffer, digest=%s', async (verify) => {
    const expected = Buffer.concat(Array.from({ length: 32 }, (_, index) => Buffer.alloc(32_768, index)));
    async function* reused() {
      const chunk = Buffer.alloc(32_768);
      for (let index = 0; index < 32; index++) {
        chunk.fill(index);
        yield chunk;
      }
    }
    const expectedSha256 = verify ? createHash('sha256').update(expected).digest('hex') : undefined;
    await materializeFile(options({ source: reused(), expectedSha256 }));
    expect((await readFile(path.join(base, 'doc.md'))).equals(expected)).toBe(true);
  });
});

describe('file materialization chunk copy', () => {
  it('copies the bytes of a Uint8Array without calling its valueOf', async () => {
    const chunk = Uint8Array.of(65);
    chunk.valueOf = () => 'B';
    async function* overridden() { yield chunk; }
    await materializeFile(options({ source: overridden() }));
    expect(await read()).toBe('A');
  });
});

describe('file materialization signal brand', () => {
  it('rejects an object that only inherits from AbortSignal.prototype', async () => {
    const signal = Object.create(globalThis.AbortSignal.prototype);
    await expect(materializeFile(options({ signal }))).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    expect(await entries()).toEqual([]);
  });
});

describe('file materialization failure cleanup', () => {
  it('cleans up after the destination refuses rename', async () => {
    await mkdir(path.join(base, 'doc.md'));
    await expect(materializeFile(options())).rejects.toBeDefined();
    expect(await entries()).toEqual(['doc.md']);
    expect(await readdir(path.join(base, 'doc.md'))).toEqual([]);
  });

  it('cleans up and preserves the original after cancellation', async () => {
    const controller = new globalThis.AbortController();
    const entered = gate();
    const finish = gate();
    await writeFile(path.join(base, 'doc.md'), 'original');
    async function* slow() {
      yield Buffer.from('partial');
      entered.resolve();
      await finish.promise;
    }
    const pending = materializeFile(options({ source: slow(), signal: controller.signal }));
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await entered.promise;
    controller.abort();
    finish.resolve();
    await rejected;
    expect(await read()).toBe('original');
    expect(await entries()).toEqual(['doc.md']);
  });

  it('does not pull a source that was already cancelled', async () => {
    const controller = new globalThis.AbortController();
    controller.abort();
    let pulled = false;
    async function* untouched() { pulled = true; yield Buffer.from('no'); }
    await expect(materializeFile(options({ source: untouched(), signal: controller.signal })))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(pulled).toBe(false);
    expect(await entries()).toEqual([]);
  });

});

describe('file materialization input boundary', () => {
  it.each([
    { baseDirectory: undefined }, { outputPath: undefined }, { outputPath: '' },
    { source: null }, { expectedSha256: 'wrong' },
  ])('rejects invalid options before creating output: %j', async (invalid) => {
    await expect(materializeFile(options(invalid))).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    expect(await entries()).toEqual([]);
  });

  it('accepts a file name that begins with two dots', async () => {
    await expect(materializeFile(options({ outputPath: '..cache' }))).resolves.toEqual({ bytesWritten: 8 });
    expect(await readFile(path.join(base, '..cache'), 'utf8')).toBe('complete');
  });

  it('rejects lexical escape', async () => {
    await expect(materializeFile(options({ outputPath: '../escape.md' })))
      .rejects.toMatchObject({ code: 'SECURITY_BOUNDARY_VIOLATION' });
    expect(await entries()).toEqual([]);
  });

  it('rejects a symlink escape without consuming the source', async () => {
    const inner = path.join(base, 'inner');
    await mkdir(inner);
    await symlink(base, path.join(inner, 'escape'));
    let pulled = false;
    async function* untouched() { pulled = true; yield Buffer.from('no'); }
    await expect(materializeFile({ source: untouched(), baseDirectory: inner, outputPath: 'escape/doc.md' }))
      .rejects.toMatchObject({ code: 'SECURITY_BOUNDARY_VIOLATION' });
    expect(pulled).toBe(false);
    expect(await readdir(inner)).toEqual(['escape']);
  });

  it.each([['.', []], ['self', ['self']]])(
    'rejects %j resolving to the base directory without consuming the source', async (outputPath, listing) => {
      const inner = path.join(base, 'inner');
      await mkdir(inner);
      if (outputPath === 'self') { await symlink(inner, path.join(inner, 'self')); }
      let pulled = false;
      async function* untouched() { pulled = true; yield Buffer.from('no'); }
      await expect(materializeFile({ source: untouched(), baseDirectory: inner, outputPath }))
        .rejects.toMatchObject({ code: 'SECURITY_BOUNDARY_VIOLATION' });
      expect(pulled).toBe(false);
      expect(await readdir(base)).toEqual(['inner']);
      expect(await readdir(inner)).toEqual(listing);
    }
  );
});

describe('file materialization source contract', () => {
  it.each([['a string', 'not bytes'], ['undefined', undefined], ['a number', 42]])(
    'rejects a source chunk that is %s and keeps the destination', async (_label, chunk) => {
      await writeFile(path.join(base, 'doc.md'), 'original');
      async function* invalid() { yield chunk; }
      await expect(materializeFile(options({ source: invalid() })))
        .rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
      expect(await read()).toBe('original');
      expect(await entries()).toEqual(['doc.md']);
    }
  );

  it.each([[null], [false], [0], [{}], [{ throwIfAborted() {} }]])(
    'rejects signal %j before creating output', async (signal) => {
      await expect(materializeFile(options({ signal })))
        .rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
      expect(await entries()).toEqual([]);
    }
  );
});

describe('file materialization cancellation and cleanup errors', () => {
  it('settles on cancellation while the producer is blocked', async () => {
    await writeFile(path.join(base, 'doc.md'), 'original');
    const controller = new globalThis.AbortController();
    const entered = gate();
    const blocked = gate();
    async function* stalled() {
      yield Buffer.from('partial');
      entered.resolve();
      await blocked.promise;
      yield Buffer.from('late');
    }
    const pending = materializeFile(options({ source: stalled(), signal: controller.signal }));
    await entered.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    blocked.resolve();
    expect(await read()).toBe('original');
    expect(await entries()).toEqual(['doc.md']);
  });

  it('reports the source failure when temporary cleanup also fails', async () => {
    const failure = new Error('source authentication failed');
    async function* broken() {
      yield Buffer.from('partial');
      await chmod(base, 0o500);
      throw failure;
    }
    try {
      await expect(materializeFile(options({ source: broken() }))).rejects.toBe(failure);
    } finally {
      await chmod(base, 0o700);
    }
  });
});

describe('file materialization source iteration edges', () => {
  it('reports a next failure when the source return throws synchronously', async () => {
    const failure = new Error('authentication failed');
    const throwing = {
      [Symbol.asyncIterator]() { return this; },
      next() { return Promise.reject(failure); },
      return() { throw new Error('cleanup failed'); },
    };
    await expect(materializeFile(options({ source: throwing }))).rejects.toBe(failure);
    expect(await entries()).toEqual([]);
  });

  it('validates the same chunk value that it publishes', async () => {
    let pulls = 0;
    let reads = 0;
    const changing = {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        if (pulls++) { return { done: true }; }
        return { done: false, get value() { reads += 1; return reads === 1 ? Uint8Array.of(65) : 'unchecked text'; } };
      },
    };
    await materializeFile(options({ source: changing }));
    expect(await read()).toBe('A');
    expect(reads).toBe(1);
  });

  it('accepts Uint8Array chunks created in another realm', async () => {
    async function* foreign() { yield runInNewContext('new Uint8Array([65])'); }
    await expect(materializeFile(options({ source: foreign() }))).resolves.toEqual({ bytesWritten: 1 });
    expect(await read()).toBe('A');
  });
});

describe('file materialization source failure values', () => {
  it.each([[null], [undefined], [false], [0], ['']])('propagates a source rejection of %j unchanged', async (failure) => {
    async function* broken() {
      yield Uint8Array.of(65);
      throw failure;
    }
    await expect(materializeFile(options({ source: broken() }))).rejects.toBe(failure);
    expect(await entries()).toEqual([]);
  });

  it('propagates a falsy failure from the source iterator factory unchanged', async () => {
    const refusing = { [Symbol.asyncIterator]() { throw 0; } };
    await expect(materializeFile(options({ source: refusing }))).rejects.toBe(0);
    expect(await entries()).toEqual([]);
  });
});

describe('file materialization abort race retention', () => {
  it('races a fresh abort promise for every pull, so completed pulls retain nothing', async () => {
    const controller = new globalThis.AbortController();
    const raced = new Set();
    let repeats = 0;
    const race = Promise.race.bind(Promise);
    const spy = vi.spyOn(Promise, 'race').mockImplementation((contenders) => {
      for (const contender of contenders) {
        if (raced.has(contender)) { repeats += 1; }
        raced.add(contender);
      }
      return race(contenders);
    });
    async function* many() { for (let index = 0; index < 100; index++) { yield Uint8Array.of(65); } }
    try {
      await materializeFile(options({ source: many(), signal: controller.signal }));
    } finally {
      spy.mockRestore();
    }
    expect(raced.size).toBeGreaterThanOrEqual(200);
    expect(repeats).toBe(0);
  });
});

describe('file materialization async iteration protocol', () => {
  it('uses the next method captured when the iterator is acquired, as for await does', async () => {
    let pulls = 0;
    const replacing = {
      [Symbol.asyncIterator]() { return this; },
      next() {
        this.next = () => { throw new Error('next must be captured once'); };
        pulls += 1;
        return Promise.resolve(pulls > 1 ? { done: true } : { done: false, value: Uint8Array.of(65) });
      },
    };
    await materializeFile(options({ source: replacing }));
    expect(await read()).toBe('A');
  });

  it('reads the source Symbol.asyncIterator method once, as for await does', async () => {
    let reads = 0;
    const once = {
      get [Symbol.asyncIterator]() {
        reads += 1;
        if (reads > 1) { throw new Error('iterator method read twice'); }
        return async function* single() { yield Uint8Array.of(65); };
      },
    };
    await materializeFile(options({ source: once }));
    expect(await read()).toBe('A');
  });
});

describe('file materialization option snapshot', () => {
  it('reads each option once, so a getter cannot disable the validated digest', async () => {
    await writeFile(path.join(base, 'doc.md'), 'original');
    let reads = 0;
    const tricky = {
      source: source(), baseDirectory: base, outputPath: 'doc.md',
      get expectedSha256() { reads += 1; return reads === 1 ? '0'.repeat(64) : undefined; },
    };
    await expect(materializeFile(tricky)).rejects.toMatchObject({ code: 'INTEGRITY_ERROR' });
    expect(await read()).toBe('original');
    expect(reads).toBe(1);
  });
});

describe('file materialization empty chunks', () => {
  it('lets the event loop run after an empty chunk, so cancellation can be scheduled', async () => {
    let macrotaskRan = false;
    let observed = null;
    async function* empties() {
      globalThis.setImmediate(() => { macrotaskRan = true; });
      yield new Uint8Array();
      observed = macrotaskRan;
    }
    await expect(materializeFile(options({ source: empties() }))).resolves.toEqual({ bytesWritten: 0 });
    expect(observed).toBe(true);
  });
});

describe('file materialization cancellation reason', () => {
  async function abortWhileBlocked(chunks) {
    const controller = new globalThis.AbortController();
    const reason = new Error('caller cancelled');
    const entered = gate();
    const blocked = gate();
    async function* stalled() {
      for (const chunk of chunks) { yield chunk; }
      entered.resolve();
      await blocked.promise;
    }
    const pending = materializeFile(options({ source: stalled(), signal: controller.signal }));
    await entered.promise;
    controller.abort(reason);
    try {
      await expect(pending).rejects.toBe(reason);
    } finally {
      blocked.resolve();
    }
  }

  it('rejects with signal.reason when cancelled before the first pull', async () => {
    const controller = new globalThis.AbortController();
    const reason = new Error('caller cancelled');
    controller.abort(reason);
    await expect(materializeFile(options({ signal: controller.signal }))).rejects.toBe(reason);
  });

  it('rejects with signal.reason when cancelled while the producer is blocked', async () => {
    await abortWhileBlocked([Buffer.from('partial')]);
    expect(await entries()).toEqual([]);
  });

  it('rejects with signal.reason when cancelled before any chunk', async () => {
    await abortWhileBlocked([]);
    expect(await entries()).toEqual([]);
  });
});

describe('file materialization destination symlink', () => {
  it('replaces the in-base file a destination symlink names and keeps the link', async () => {
    await writeFile(path.join(base, 'target.md'), 'original');
    await symlink('target.md', path.join(base, 'doc.md'));
    await expect(materializeFile(options())).resolves.toEqual({ bytesWritten: 8 });
    expect(await readFile(path.join(base, 'target.md'), 'utf8')).toBe('complete');
    expect(await readlink(path.join(base, 'doc.md'))).toBe('target.md');
    expect((await entries()).sort()).toEqual(['doc.md', 'target.md']);
  });
});

describe('file materialization late pull after cancellation', () => {
  it('discards a blocked pull that fails after the call settled', async () => {
    const controller = new globalThis.AbortController();
    const entered = gate();
    const blocked = gate();
    const resumed = gate();
    async function* closedLater() {
      yield Buffer.from('partial');
      entered.resolve();
      await blocked.promise;
      resumed.resolve();
      throw Object.assign(new Error('session closed'), { code: 'RESOURCE_CLOSED' });
    }
    const pending = materializeFile(options({ source: closedLater(), signal: controller.signal }));
    await entered.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    blocked.resolve();
    await resumed.promise;
    await new Promise((resolve) => { globalThis.setImmediate(resolve); });
    expect(await entries()).toEqual([]);
  });
});

describe('file materialization dangling destination symlink', () => {
  it('rejects a destination symlink loop without consuming the source', async () => {
    await symlink('b.md', path.join(base, 'doc.md'));
    await symlink('doc.md', path.join(base, 'b.md'));
    let pulled = false;
    async function* untouched() { pulled = true; yield Buffer.from('no'); }
    await expect(materializeFile(options({ source: untouched() }))).rejects.toMatchObject({ code: 'ELOOP' });
    expect(pulled).toBe(false);
  });

  it('creates the missing in-base file a dangling destination symlink names and keeps the link', async () => {
    await symlink('target.md', path.join(base, 'doc.md'));
    await expect(materializeFile(options())).resolves.toEqual({ bytesWritten: 8 });
    expect(await readFile(path.join(base, 'target.md'), 'utf8')).toBe('complete');
    expect(await readlink(path.join(base, 'doc.md'))).toBe('target.md');
    expect((await entries()).sort()).toEqual(['doc.md', 'target.md']);
  });

  it('rejects a dangling destination symlink to outside the base without consuming the source', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'cas-outside-'));
    try {
      await symlink(path.join(outside, 'escape.md'), path.join(base, 'doc.md'));
      let pulled = false;
      async function* untouched() { pulled = true; yield Buffer.from('no'); }
      await expect(materializeFile(options({ source: untouched() })))
        .rejects.toMatchObject({ code: 'SECURITY_BOUNDARY_VIOLATION' });
      expect(pulled).toBe(false);
      expect(await readdir(outside)).toEqual([]);
      expect(await readlink(path.join(base, 'doc.md'))).toBe(path.join(outside, 'escape.md'));
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('file materialization dangling link through an intermediate symlink', () => {
  // link -> dir/../missing, where dir is a symlink: the kernel follows dir before applying "..".
  it('creates the file the kernel would resolve, not the lexically collapsed path', async () => {
    await mkdir(path.join(base, 'sub', 'deep'), { recursive: true });
    await symlink(path.join('sub', 'deep'), path.join(base, 'dir'));
    await symlink('dir/../missing.md', path.join(base, 'doc.md'));
    await expect(materializeFile(options())).resolves.toEqual({ bytesWritten: 8 });
    expect(await readFile(path.join(base, 'sub', 'missing.md'), 'utf8')).toBe('complete');
    expect((await entries()).sort()).toEqual(['dir', 'doc.md', 'sub']);
    expect(await readlink(path.join(base, 'doc.md'))).toBe('dir/../missing.md');
  });

  it('rejects when the kernel would resolve outside the base, without consuming the source', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'cas-outside-'));
    try {
      await mkdir(path.join(outside, 'deep'));
      await symlink(path.join(outside, 'deep'), path.join(base, 'dir'));
      await symlink('dir/../missing.md', path.join(base, 'doc.md'));
      let pulled = false;
      async function* untouched() { pulled = true; yield Buffer.from('no'); }
      await expect(materializeFile(options({ source: untouched() })))
        .rejects.toMatchObject({ code: 'SECURITY_BOUNDARY_VIOLATION' });
      expect(pulled).toBe(false);
      expect((await entries()).sort()).toEqual(['dir', 'doc.md']);
      expect(await readdir(outside)).toEqual(['deep']);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('file materialization link text through a regular file', () => {
  it.each(['regular.txt/../victim.md', 'regular.txt/.', 'regular.txt/'])(
    'rejects %j with ENOTDIR without consuming the source', async (linkText) => {
      await writeFile(path.join(base, 'regular.txt'), 'regular');
      await writeFile(path.join(base, 'victim.md'), 'victim');
      await symlink(linkText, path.join(base, 'doc.md'));
      let pulled = false;
      async function* untouched() { pulled = true; yield Buffer.from('no'); }
      await expect(materializeFile(options({ source: untouched() }))).rejects.toMatchObject({ code: 'ENOTDIR' });
      expect(pulled).toBe(false);
      expect(await readFile(path.join(base, 'victim.md'), 'utf8')).toBe('victim');
      expect(await readFile(path.join(base, 'regular.txt'), 'utf8')).toBe('regular');
      expect((await entries()).sort()).toEqual(['doc.md', 'regular.txt', 'victim.md']);
    }
  );
});
