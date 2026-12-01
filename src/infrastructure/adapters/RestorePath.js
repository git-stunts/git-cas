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
  const walk = { resolved: path.parse(targetPath).root, isDirectory: true, pending: splitPath(targetPath), hops: 0 };
  while (walk.pending.length > 0) {
    const part = walk.pending.shift();
    // Any further component, including `.` and `..`, needs the path so far to be a directory.
    if (!walk.isDirectory) { throw fsError('ENOTDIR', `Not a directory: "${walk.resolved}"`); }
    if (part === '..') {
      walk.resolved = path.dirname(walk.resolved);
    } else if (part !== '.') {
      const next = path.join(walk.resolved, part);
      const entry = await inspect(next);
      if (entry === MISSING) { return joinMissing(next, walk.pending); }
      if (typeof entry === 'string') {
        followLink(walk, entry, targetPath);
      } else {
        // `next` is not a symlink and its parent is canonical, so realpath() only
        // returns the filesystem's own spelling, which case-insensitive volumes need.
        walk.resolved = await realpath(next);
        walk.isDirectory = entry.isDirectory();
      }
    }
  }
  return walk.resolved;
}

/**
 * @param {string} candidate
 * @returns {Promise<string | import('node:fs').Stats | typeof MISSING>} Link text for a
 *   symlink, the stats of anything else, or MISSING.
 */
async function inspect(candidate) {
  let stats;
  try {
    stats = await lstat(candidate);
  } catch (err) {
    if (isNotFoundError(err)) { return MISSING; }
    throw err;
  }
  return stats.isSymbolicLink() ? readlink(candidate) : stats;
}

/** Queues the link's own components ahead of the rest, from the root if it is absolute. */
function followLink(walk, linkText, targetPath) {
  walk.hops += 1;
  if (walk.hops > MAX_SYMLINK_HOPS) {
    throw fsError('ELOOP', `Too many symbolic links resolving "${targetPath}"`);
  }
  if (path.isAbsolute(linkText)) { walk.resolved = path.parse(path.resolve(linkText)).root; }
  // A trailing separator requires a directory, as `/.` does.
  const endsWithSeparator = linkText.endsWith('/') || (path.sep === '\\' && linkText.endsWith('\\'));
  const trailing = endsWithSeparator && splitPath(linkText).length > 0 ? ['.'] : [];
  walk.pending.unshift(...splitPath(linkText), ...trailing);
}

/**
 * Past a missing component the kernel cannot look further, so the remaining
 * names are appended as they are. A `.` or `..` there would need a missing directory.
 */
function joinMissing(missing, rest) {
  if (rest.includes('..') || rest.includes('.')) {
    throw fsError(FILE_NOT_FOUND_CODE, `No such directory: "${missing}"`);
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


/**
 * @param {string} code - The errno-style code the kernel would report.
 * @param {string} message
 */
function fsError(code, message) {
  return Object.assign(new Error(message), { code });
}
