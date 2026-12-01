/**
 * Decode-only comparison of the portable JsonCodec and the default RuntimeJsonCodec
 * on identical, deterministic, manifest-shaped bytes. Run with:
 *   docker compose run --build --rm test-node pnpm vitest bench --run test/benchmark/json-decode.bench.js
 */
import { bench, describe } from 'vitest';
import { isDeepStrictEqual } from 'node:util';
import JsonCodec from '../../src/infrastructure/codecs/JsonCodec.js';
import RuntimeJsonCodec from '../../src/infrastructure/adapters/RuntimeJsonCodec.js';

const portable = new JsonCodec();
const runtime = new RuntimeJsonCodec();

/** A deterministic hex digest, so payloads are identical across runs and runtimes. */
function digest(seed) {
  let state = (seed * 2654435761) >>> 0;
  let hex = '';
  while (hex.length < 64) {
    state = (state * 1103515245 + 12345) >>> 0;
    hex += state.toString(16).padStart(8, '0');
  }
  return hex.slice(0, 64);
}

/** Manifest-shaped metadata with non-ASCII names, encoded by the portable codec. */
function manifestBytes(chunkCount) {
  return portable.encode({
    version: 1,
    slug: `bündel/résumé-文档-${chunkCount}`,
    filename: `naïve-ファイル-${chunkCount}.md`,
    size: chunkCount * 262144,
    chunks: Array.from({ length: chunkCount }, (_unused, index) => ({
      index, size: 262144, digest: digest(index), blob: digest(index + 1_000_000).slice(0, 40),
    })),
  });
}

const cases = [['1 chunk', 1], ['64 chunks', 64], ['1024 chunks', 1024]]
  .map(([label, count]) => [label, manifestBytes(count)]);

for (const [label, bytes] of cases) {
  // Checked outside the timed section: both codecs must decode to the same value.
  if (!isDeepStrictEqual(portable.decode(bytes), runtime.decode(bytes))) {
    throw new Error(`JsonCodec and RuntimeJsonCodec disagree for ${label}`);
  }
  describe(`decode ${label} (${bytes.length} bytes)`, () => {
    bench('JsonCodec (portable)', () => { portable.decode(bytes); });
    bench('RuntimeJsonCodec (default)', () => { runtime.decode(bytes); });
  });
}
