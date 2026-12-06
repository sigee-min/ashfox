import { resolveRelUrl } from '../../../library/sdk/three/v185/helpers';

export const requireWorldManifestSize = (size: unknown): number => {
  if (typeof size === 'number' && Number.isFinite(size) && size > 0) return size;
  throw new Error('World manifest is missing a positive numeric size');
};

export const loadWorldHeightBins = async (
  chunks: readonly { readonly cx: number; readonly cz: number }[],
  manifestUrl: string,
  signal?: AbortSignal,
): Promise<Map<string, Uint16Array>> => {
  const heightBins = new Map<string, Uint16Array>();
  await Promise.all(
    chunks.map(async (chunk) => {
      const url = resolveRelUrl(`chunks/c_${chunk.cx}_${chunk.cz}.height.bin`, manifestUrl);
      try {
        const res = await fetch(url, { signal });
        if (res.ok) {
          heightBins.set(`${chunk.cx}_${chunk.cz}`, new Uint16Array(await res.arrayBuffer()));
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
      }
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
