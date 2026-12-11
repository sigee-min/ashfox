export const FULL_PUBLIC_BUILD_ENTRY = '@ashfox/asset-build';
export const FULL_PUBLIC_ENGINE_ENTRY = '@ashfox/engine-core';

/**
 * Single source of truth mapping each domain kind to its narrow internal build entry.
 * Both `compileNodeBundle` (worker/executor selection) and `scripts/quality/{products,productSubset}.js`
 * (module-graph closures and std oracle) read this table directly. Unknown kinds or unmapped domains
 * fail closed to the full public index entry.
 */
export const DOMAIN_BUILD_ENTRIES = Object.freeze({
  model: '@ashfox/asset-build/entries/model',
  sprite: '@ashfox/asset-build/entries/sprite',
  vfx: '@ashfox/asset-build/entries/vfx',
  sound: '@ashfox/asset-build/entries/sound',
  structure: '@ashfox/asset-build/entries/structure',
  world: '@ashfox/asset-build/entries/world',
  pack: '@ashfox/asset-build/entries/pack',
  std: '@ashfox/engine-core/exports/std',
} as const);

export type DomainBuildKind = keyof typeof DOMAIN_BUILD_ENTRIES;

export const DOMAIN_NAME_TO_KIND = Object.freeze({
  models: 'model',
  sprites: 'sprite',
  vfx: 'vfx',
  sounds: 'sound',
  structures: 'structure',
  worlds: 'world',
  packs: 'pack',
  std: 'std',
} as const);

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

/**
 * Selects the narrowest entry capable of building all `kinds` in a workspace plan.
 * Any unknown kind fails closed to `FULL_PUBLIC_BUILD_ENTRY`; any `'world'` entry uses the
 * `'world'` entry; a single known non-world kind uses its dedicated entry; multiple non-world
 * kinds share the non-world `'pack'` entry (still excluding `compiler/world/**`).
 */
export const selectBundleBuildEntry = (
  kinds: readonly string[],
  entries: Readonly<Record<string, string | undefined>> = DOMAIN_BUILD_ENTRIES,
): string => {
  const unique = [...new Set(kinds)];
  if (unique.length === 0) return resolveDomainBuildEntry('pack', entries);
  for (const kind of unique) {
    if (kind === 'std' || !hasOwnEntry(entries, kind)) return FULL_PUBLIC_BUILD_ENTRY;
  }
  if (unique.includes('world')) return resolveDomainBuildEntry('world', entries);
  if (unique.length === 1) return resolveDomainBuildEntry(unique[0]!, entries);
  return resolveDomainBuildEntry('pack', entries);
};
