export const PACKAGE_VERSION = '8.0.0-rc.2';

/**
 * Returns the `MAJOR.MINOR.PATCH` core of a package version. Manifests record
 * this as `formatVersion`, whose schema (and every earlier reader) accepts
 * only three numeric components, so a prerelease such as `8.0.0-rc.1` stamps
 * `8.0.0`.
 *
 * @param {string} version
 * @returns {string}
 */
export function manifestFormatVersion(version) {
  return version.replace(/[-+].*$/u, '');
}

export const MANIFEST_FORMAT_VERSION = manifestFormatVersion(PACKAGE_VERSION);
