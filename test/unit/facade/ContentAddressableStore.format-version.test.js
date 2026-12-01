import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ContentAddressableStore from '../../../index.js';
import { ManifestSchema } from '../../../src/domain/schemas/ManifestSchema.js';
import {
  MANIFEST_FORMAT_VERSION,
  manifestFormatVersion,
} from '../../../src/package-version.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'),
);

const minimalManifest = {
  slug: 'format-version',
  filename: 'format-version.bin',
  size: 0,
  chunks: [],
};

function mockPlumbing() {
  return {
    execute: vi.fn(),
    executeStream: vi.fn(),
  };
}

describe('manifest formatVersion stamp', () => {
  it('drops prerelease and build identifiers from the package version', () => {
    expect(manifestFormatVersion('8.0.0-rc.1')).toBe('8.0.0');
    expect(manifestFormatVersion('8.0.0-rc.1+abc1234')).toBe('8.0.0');
    expect(manifestFormatVersion('8.0.0+abc1234')).toBe('8.0.0');
    expect(manifestFormatVersion('7.2.0')).toBe('7.2.0');
  });

  it('stamps the core of the package version, which the manifest schema accepts', () => {
    expect(MANIFEST_FORMAT_VERSION).toBe(version.replace(/[-+].*$/u, ''));
    expect(() => ManifestSchema.parse({ ...minimalManifest, formatVersion: MANIFEST_FORMAT_VERSION }))
      .not.toThrow();
  });

  it('gives the facade service the schema-valid stamp', async () => {
    const store = new ContentAddressableStore({ plumbing: mockPlumbing() });
    const service = await store.getService();

    expect(service.formatVersion).toBe(MANIFEST_FORMAT_VERSION);
  });
});

describe('encryption migration formatVersion stamp', () => {
  it('stamps migrated manifests with the schema-valid core version', async () => {
    const { createMigrationContext } = await import('../../../scripts/migrate-encryption.js');
    const context = await createMigrationContext(mockPlumbing());

    expect(context.deps.formatVersion).toBe(MANIFEST_FORMAT_VERSION);
    for (const service of Object.values(context.services)) {
      expect(service.formatVersion).toBe(MANIFEST_FORMAT_VERSION);
    }
  });
});
