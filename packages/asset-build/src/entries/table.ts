export const FULL_PUBLIC_BUILD_ENTRY = '@ashfox/asset-build';
export const FULL_PUBLIC_ENGINE_ENTRY = '@ashfox/engine-core';

type ProductCachePrefix = 'b-mod' | 'b-spr' | 'b-snd' | 'b-str' | 'b-wld';

/**
 * Single serializable source of truth for every Ashfox domain kind.
 * Both `compileNodeBundle` (planning, worker/executor selection, caching, publication)
 * and `scripts/quality/{products,productSubset}.js` (module-graph closures and std oracle)
 * derive their tables directly from this descriptor registry.
 */
export const DOMAIN_DESCRIPTORS = Object.freeze({
  model: Object.freeze({
    domainName: 'models',
    entry: '@ashfox/asset-build/entries/model',
    isProduct: true as const,
    taskKind: 'build-model' as const,
    cachePrefix: 'b-mod' as ProductCachePrefix,
    hasPerformance: true as const,
    hasCueSummary: true as const,
  }),
  sprite: Object.freeze({
    domainName: 'sprites',
    entry: '@ashfox/asset-build/entries/sprite',
    isProduct: true as const,
    taskKind: 'build-sprite' as const,
    cachePrefix: 'b-spr' as ProductCachePrefix,
  }),
  vfx: Object.freeze({
    domainName: 'vfx',
    entry: '@ashfox/asset-build/entries/vfx',
    isProduct: true as const,
    taskKind: 'build-vfx' as const,
    cachePrefix: 'b-mod' as ProductCachePrefix,
  }),
  sound: Object.freeze({
    domainName: 'sounds',
    entry: '@ashfox/asset-build/entries/sound',
    isProduct: true as const,
    taskKind: 'build-sound' as const,
    cachePrefix: 'b-snd' as ProductCachePrefix,
    workerMultiplier: 2 as const,
  }),
  structure: Object.freeze({
    domainName: 'structures',
    entry: '@ashfox/asset-build/entries/structure',
    isProduct: true as const,
    taskKind: 'build-structure' as const,
    cachePrefix: 'b-str' as ProductCachePrefix,
    hasPerformance: true as const,
    hasAudit: true as const,
  }),
  world: Object.freeze({
    domainName: 'worlds',
    entry: '@ashfox/asset-build/entries/world',
    isProduct: true as const,
    taskKind: 'build-world' as const,
    cachePrefix: 'b-wld' as ProductCachePrefix,
  }),
  pack: Object.freeze({
    domainName: 'packs',
    entry: '@ashfox/asset-build/entries/pack',
    isProduct: false as const,
  }),
  std: Object.freeze({
    domainName: 'std',
    entry: '@ashfox/engine-core/exports/std',
    isProduct: false as const,
  }),
});

export type DomainBuildKind = keyof typeof DOMAIN_DESCRIPTORS;

const mapDescriptors = <V>(fn: (kind: DomainBuildKind) => readonly [string, V]) =>
  Object.freeze(Object.fromEntries((Object.keys(DOMAIN_DESCRIPTORS) as DomainBuildKind[]).map(fn)));

export const DOMAIN_BUILD_ENTRIES = mapDescriptors((k) => [k, DOMAIN_DESCRIPTORS[k].entry]) as {
  readonly [K in DomainBuildKind]: (typeof DOMAIN_DESCRIPTORS)[K]['entry'];
};

export const DOMAIN_NAME_TO_KIND = mapDescriptors((k) => [DOMAIN_DESCRIPTORS[k].domainName, k]) as {
  readonly [K in DomainBuildKind as (typeof DOMAIN_DESCRIPTORS)[K]['domainName']]: K;
};

const hasOwnEntry = (record: Readonly<Record<string, string | undefined>>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key) && typeof record[key] === 'string';

/** Resolves the narrow build entry for a single kind, failing closed to the full public index. */
export const resolveDomainBuildEntry = (
  kind: string,
  entries: Readonly<Record<string, string | undefined>> = DOMAIN_BUILD_ENTRIES,
): string =>
  hasOwnEntry(entries, kind)
    ? entries[kind]!
    : kind === 'std'
      ? FULL_PUBLIC_ENGINE_ENTRY
      : FULL_PUBLIC_BUILD_ENTRY;
