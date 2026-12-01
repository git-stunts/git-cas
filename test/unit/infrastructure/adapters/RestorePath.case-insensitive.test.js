import { describe, expect, it, vi } from 'vitest';
import { resolveSafeRestorePath } from '../../../../src/infrastructure/adapters/RestorePath.js';

// A simulated case-insensitive filesystem (as on default macOS volumes): any spelling
// finds an entry, and realpath() returns the stored spelling. Keys are lower case.
const entries = vi.hoisted(() => new Map([
  ['/', { real: '/', directory: true }],
  ['/base', { real: '/Base', directory: true }],
  ['/base/sub', { real: '/Base/Sub', directory: true }],
  ['/base/sub/file.txt', { real: '/Base/Sub/file.txt', directory: false }],
  ['/base/link', { real: '/Base/link', link: '/BASE/SUB/missing.md' }],
]));
vi.mock('node:fs/promises', async (original) => {
  const notFound = (target) => Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
  const find = (target) => entries.get(target.toLowerCase());
  const follow = (target) => {
    const entry = find(target);
    if (!entry) { throw notFound(target); }
    return entry.link ? follow(entry.link) : entry.real;
  };
  return {
    ...await original(),
    lstat: async (target) => {
      const entry = find(target);
      if (!entry) { throw notFound(target); }
      return { isSymbolicLink: () => Boolean(entry.link), isDirectory: () => Boolean(entry.directory) };
    },
    readlink: async (target) => find(target).link,
    realpath: async (target) => follow(target),
  };
});

describe('resolveSafeRestorePath on a case-insensitive filesystem', () => {
  it.each([
    { label: 'an alternate-case base and a new file', baseDirectory: '/base', outputPath: 'sub/new.md', expected: '/Base/Sub/new.md' },
    { label: 'an alternate-case base and an existing file', baseDirectory: '/BASE', outputPath: 'SUB/FILE.TXT', expected: '/Base/Sub/file.txt' },
    { label: 'a dangling link with an alternate-case absolute target', baseDirectory: '/base', outputPath: 'link', expected: '/Base/Sub/missing.md' },
  ])('accepts $label and returns the filesystem spelling', async ({ baseDirectory, outputPath, expected }) => {
    await expect(resolveSafeRestorePath({ baseDirectory, outputPath })).resolves.toBe(expected);
  });
});
