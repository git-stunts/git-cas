import { lstat, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import CasError from '../../domain/errors/CasError.js';
import { ErrorCodes } from '../../domain/errors/index.js';

const FILE_NOT_FOUND_CODE = 'ENOENT';
/** Matches the usual kernel limit on symlinks followed while resolving one path. */
const MAX_SYMLINK_HOPS = 40;
/** Marks a path component that does not exist. */
const MISSING = Symbol('missing');

/**
 * @param {{ baseDirectory: string, outputPath: string }} options
 * @returns {Promise<string>}
 */
export async function resolveSafeRestorePath({ baseDirectory, outputPath }) {
  const resolvedBase = path.resolve(baseDirectory);
  const resolvedPath = path.resolve(resolvedBase, outputPath);
  const canonicalBase = await realpath(resolvedBase);
  const canonicalPath = await canonicalizeTargetPath(resolvedPath);

  if (!isInsideBaseDirectory(canonicalPath, canonicalBase)) {
    throw new CasError(
      `Restoration path "${outputPath}" escapes base directory "${baseDirectory}"`,
      ErrorCodes.SECURITY_BOUNDARY_VIOLATION,
      { outputPath, baseDirectory }
    );
  }
  return canonicalPath;
}

/**
 * Resolves a target path one component at a time, as the kernel does: every
 * symlink, including a dangling one, is followed before any later `..` is
 * applied, and `..` steps to the physical parent. The leaf, and any missing
 * components after it, need not exist yet. A dangling link resolves to the
 * path it names, so that path is what the boundary check sees.
 *
 * @param {string} targetPath - Absolute, lexically normalised path.
 * @returns {Promise<string>}
 */
async function canonicalizeTargetPath(targetPath) {
  const walk = { resolved: path.parse(targetPath).root, pending: splitPath(targetPath), hops: 0 };
  while (walk.pending.length > 0) {
    const part = walk.pending.shift();
    if (part === '..') {
      walk.resolved = path.dirname(walk.resolved);
    } else if (part !== '.') {
      const next = path.join(walk.resolved, part);
      const linkText = await readLinkOrNull(next);
      if (linkText === MISSING) { return joinMissing(next, walk.pending); }
      if (linkText === null) { walk.resolved = next; } else { followLink(walk, linkText, targetPath); }
    }
  }
  return walk.resolved;
}

/**
 * @param {string} candidate
 * @returns {Promise<string | null | typeof MISSING>} Link text, null for a non-link, or MISSING.
 */
async function readLinkOrNull(candidate) {
  let stats;
  try {
    stats = await lstat(candidate);
  } catch (err) {
    if (isNotFoundError(err)) { return MISSING; }
    throw err;
  }
  return stats.isSymbolicLink() ? readlink(candidate) : null;
}

/** Queues the link's own components ahead of the rest, from the root if it is absolute. */
function followLink(walk, linkText, targetPath) {
  walk.hops += 1;
  if (walk.hops > MAX_SYMLINK_HOPS) {
    throw Object.assign(new Error(`Too many symbolic links resolving "${targetPath}"`), { code: 'ELOOP' });
  }
  if (path.isAbsolute(linkText)) { walk.resolved = path.parse(path.resolve(linkText)).root; }
  walk.pending.unshift(...splitPath(linkText));
}

/**
 * Past a missing component the kernel cannot look further, so the remaining
 * names are appended as they are. A `..` there would need a missing directory.
 */
function joinMissing(missing, rest) {
  if (rest.includes('..')) {
    throw Object.assign(new Error(`No such directory: "${missing}"`), { code: FILE_NOT_FOUND_CODE });
  }
  return path.join(missing, ...rest);
}

/**
 * Splits without normalising: link text such as `dir/../x` must keep its `..`
 * until `dir` has been followed.
 *
 * @param {string} value
 */
function splitPath(value) {
  const separators = path.sep === '\\' ? /[\\/]/u : /\//u;
  return value.slice(path.parse(value).root.length).split(separators).filter((part) => part.length > 0);
}

/**
 * @param {string} resolvedPath
 * @param {string} resolvedBase
 * @returns {boolean}
 */
function isInsideBaseDirectory(resolvedPath, resolvedBase) {
  const relativePath = path.relative(resolvedBase, resolvedPath);
  const escapes = relativePath === '..' || relativePath.startsWith(`..${path.sep}`);
  return !escapes && !path.isAbsolute(relativePath);
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isNotFoundError(err) {
  return Boolean(err && typeof err === 'object' && err.code === FILE_NOT_FOUND_CODE);
}

