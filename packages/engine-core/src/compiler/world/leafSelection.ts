import {
  assertLeafSurface,
  leafBindings,
  surfaceOf,
  type WorldSurface,
} from '../surface/surfaceLookup';
import type { Growth } from './growth';
import type { TreeSpeciesId } from './treeCatalog';
import type { WorldTreeCatalog, WorldTreeVariant } from './treeVariant';

const rebindVariantLeaves = (
  variant: WorldTreeVariant,
  leafBlocks: ReadonlyMap<string, string>,
  surfaceId: string,
): WorldTreeVariant => {
  if (!variant.palette.some((name) => leafBlocks.has(name))) return variant;
  return Object.freeze({
    ...variant,
    palette: Object.freeze(
      variant.palette.map((name) => (leafBlocks.has(name) ? surfaceId : name)),
    ),
  });
};

/**
 * Resolves explicit project `tree_override.leaves` selections once at world catalog assembly.
 * Returns `trees` untouched when no species overrides foliage; otherwise returns new frozen
 * variants whose leaf palette entries point at the selected `leaf_cluster` surface id.
 */
export const resolveSpeciesTrees = (
  growth: Growth,
  trees: WorldTreeCatalog | undefined,
  surfaces: readonly WorldSurface[],
): WorldTreeCatalog | undefined => {
  const overrides = Object.entries(growth.species).filter(
    (
      entry,
    ): entry is [
      TreeSpeciesId,
      (typeof entry)[1] & { leafOverride: NonNullable<(typeof entry)[1]['leafOverride']> },
    ] => entry[1].leafOverride !== null,
  );
  if (overrides.length === 0) return trees;
  const leafBlocks = leafBindings(surfaces);
  let next: Record<TreeSpeciesId, readonly WorldTreeVariant[] | undefined> | undefined;
  for (const [speciesId, meta] of overrides) {
    const { surface: surfaceId, file } = meta.leafOverride;
    const target = assertLeafSurface(
      surfaceOf({ id: file, surfaces }, surfaceId),
      file,
      `tree_override for ${speciesId}`,
    );
    const variants = trees?.[speciesId];
    if (!variants) continue;
    const rebound = variants.map((variant) => rebindVariantLeaves(variant, leafBlocks, target.id));
    if (rebound.every((variant, i) => variant === variants[i])) continue;
    next ??= { ...trees };
    next[speciesId] = Object.freeze(rebound);
  }
  return next ? Object.freeze(next) : trees;
};
