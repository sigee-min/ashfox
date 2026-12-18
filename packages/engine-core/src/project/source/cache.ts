const provenanceByCache = new WeakMap<
  ReadonlyMap<string, unknown>,
  Map<string, { readonly value: unknown; readonly proof: unknown }>
>();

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
  if (!cache) return { hit: false };
  if (!cache.has(key)) {
    if (cache.size === 0) provenanceByCache.delete(cache);
    return { hit: false };
  }
  const record = provenanceByCache.get(cache)?.get(key);
  if (!record || !Object.is(cache.get(key), record.value)) return { hit: false };
  return isValid(record.proof as P) ? { hit: true, value: record.value as V } : { hit: false };
};

/** Store a derived cache value alongside the provenance required to validate reuse. */
export const writeProvenanceEntry = <V, P>(
  cache: Map<string, V> | undefined,
  key: string,
  value: V,
  proof: P,
): V => {
  if (!cache) return value;
  cache.set(key, value);
  let table = provenanceByCache.get(cache);
  if (!table) {
    table = new Map();
    provenanceByCache.set(cache, table);
  }
  table.set(key, { value, proof });
  return value;
};
