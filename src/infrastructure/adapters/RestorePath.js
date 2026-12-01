import { lstat, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import CasError from '../../domain/errors/CasError.js';
import { ErrorCodes } from '../../domain/errors/index.js';

const FILE_NOT_FOUND_CODE = 'ENOENT';
/** Matches the usual kernel limit, so a dangling chain cannot loop forever. */
const MAX_DANGLING_LINK_HOPS = 40;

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
 * Resolves symlinks in the existing path prefix while allowing the leaf path
 * not to exist yet. A dangling symlink is followed to the path it names, as a
 * write through it would be, so its target is what the boundary check sees.
 *
 * @param {string} targetPath
 * @param {number} [hops]
 * @returns {Promise<string>}
 */
async function canonicalizeTargetPath(targetPath, hops = 0) {
  const missingParts = [];
  let current = targetPath;
  while (true) {
    try {
      return path.join(await realpath(current), ...missingParts.reverse());
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
      const followed = await followDanglingLink(current, hops);
      if (followed !== null) {
        return canonicalizeTargetPath(path.join(followed, ...missingParts.reverse()), hops + 1);
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw err;
      }
      missingParts.push(path.basename(current));
      current = parent;
    }
  }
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
 * @param {string} candidate - A path that realpath() reported missing.
 * @returns {Promise<string | null>} The link text if `candidate` is itself a symlink.
 */
async function readDanglingLink(candidate) {
  try {
    if (!(await lstat(candidate)).isSymbolicLink()) { return null; }
    return await readlink(candidate);
  } catch (err) {
    if (isNotFoundError(err)) { return null; }
    throw err;
  }
}

/**
 * @param {string} candidate - A path that realpath() reported missing.
 * @param {number} hops - Dangling links already followed.
 * @returns {Promise<string | null>} The absolute path a dangling link names, or null.
 */
async function followDanglingLink(candidate, hops) {
  const linkTarget = await readDanglingLink(candidate);
  if (linkTarget === null) { return null; }
  if (hops >= MAX_DANGLING_LINK_HOPS) {
    throw Object.assign(new Error(`Too many symbolic links resolving "${candidate}"`), { code: 'ELOOP' });
  }
  // The kernel resolves link text against the link's physical directory, which exists here.
  return path.resolve(await realpath(path.dirname(candidate)), linkTarget);
}
