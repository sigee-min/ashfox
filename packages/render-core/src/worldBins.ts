import {
  decodeWorldHeightBin,
  type WorldHeightField,
  type WorldManifestWire,
  worldChunkFile,
} from '@ashfox/engine-core/exports/worldSdk';
import { resolveRelUrl } from '../../../packages/library/sdk/three/adapters/v185';

/** Fetches and decodes every chunk `.height.bin` through the canonical little-endian wire decoder. */
export const loadWorldHeightBins = async (
  manifest: Pick<WorldManifestWire, 'chunks' | 'heightBin'>,
  manifestUrl: string,
  signal?: AbortSignal,
): Promise<Map<string, WorldHeightField>> => {
  const heightBins = new Map<string, WorldHeightField>();
  await Promise.all(
    manifest.chunks.map(async (chunk) => {
      const url = resolveRelUrl(worldChunkFile(chunk.cx, chunk.cz, 'height'), manifestUrl);
      let bytes: Uint8Array | undefined;
      try {
        const res = await fetch(url, { signal });
        if (res.ok) bytes = new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
      }
      if (bytes)
        heightBins.set(`${chunk.cx}_${chunk.cz}`, decodeWorldHeightBin(bytes, manifest.heightBin));
    }),
  );
  return heightBins;
};

export const runWithConcurrency = async <T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, runWorker));
  return results;
};
