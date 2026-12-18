const proofsByCache = new WeakMap<ReadonlyMap<string, unknown>, Map<string, unknown>>();

const attachProofTable = <V>(cache: Map<string, V>): Map<string, unknown> => {
  const existing = proofsByCache.get(cache);
  if (existing) return existing;
  const proofs = new Map<string, unknown>();
  proofsByCache.set(cache, proofs);
  const { set: baseSet, delete: baseDelete, clear: baseClear } = cache;
  Object.defineProperties(cache, {
    set: {
      configurable: true,
      writable: true,
      value(this: Map<string, V>, key: string, value: V) {
        proofs.delete(key);
        return baseSet.call(this, key, value);
      },
    },
    delete: {
      configurable: true,
      writable: true,
      value(this: Map<string, V>, key: string) {
        proofs.delete(key);
        return baseDelete.call(this, key);
      },
    },
    clear: {
      configurable: true,
      writable: true,
      value(this: Map<string, V>) {
        proofs.clear();
        baseClear.call(this);
      },
    },
  });
  return proofs;
};

/** Check whether every recorded [path, source] input still matches the current source reader. */
export const sourcesMatch = (
  sources: ReadonlyMap<string, string | undefined>,
  readSource: (path: string) => string | undefined,
): boolean => {
  for (const [path, previous] of sources) {
    if (readSource(path) !== previous) return false;
  }
  return true;
};

/**
 * Look up a derived cache entry only if it was recorded through this authority,
 * still occupies `cache.get(key)`, and its provenance satisfies `isValid`.
 * Unverified entries inserted outside this authority never authorize reuse.
 */
export const readProvenanceEntry = <V, P>(
  cache: Map<string, V> | undefined,
  key: string,
  isValid: (proof: P) => boolean,
): { readonly hit: true; readonly value: V } | { readonly hit: false } => {
  if (!cache || !cache.has(key)) return { hit: false };
  const proofs = proofsByCache.get(cache);
  if (!proofs?.has(key)) return { hit: false };
  return isValid(proofs.get(key) as P) ? { hit: true, value: cache.get(key) as V } : { hit: false };
};

/** Store a derived cache value alongside the provenance required to validate reuse. */
export const writeProvenanceEntry = <V, P>(
  cache: Map<string, V> | undefined,
  key: string,
  value: V,
  proof: P,
): V => {
  if (!cache) return value;
  const proofs = attachProofTable(cache);
  cache.set(key, value);
  proofs.set(key, proof);
  return value;
};
