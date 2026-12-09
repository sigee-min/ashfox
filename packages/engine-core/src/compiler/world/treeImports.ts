import type { SourceSpan } from '../../project/source/contract';
import {
  WORLD_BIOME_IDS,
  type WorldScatterBiome,
  type WorldSourceUnit,
} from '../../project/world/contract';
import { failWorldImport } from '../../project/world/parseSpec';
import {
  TREE_PALETTE_ASSET,
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  resolveTreeAsset,
  type TreeSpeciesId,
} from './treeCatalog';
import type { WorldTreeCatalog } from './treeVariant';

/** An authored `scatter` / `poi` asset reference the tree import check reads. */
interface TreeAssetUse {
  readonly kind: 'scatter' | 'poi';
  readonly name: string;
  readonly asset: string;
  readonly biomes: readonly WorldScatterBiome[];
  readonly span: SourceSpan;
}

const importHint = (id: TreeSpeciesId): string =>
  `add import "../structures/${TREE_SPECIES_META[id].structureRef}.ashfox" as ${id}`;

const bareAssetId = (asset: string): string => asset.slice(asset.lastIndexOf('/') + 1);

const paletteGrows = (
  biomes: readonly WorldScatterBiome[],
  available: readonly TreeSpeciesId[],
): boolean => {
  const listed = biomes.includes('any') ? WORLD_BIOME_IDS : biomes;
  return available.some((id) =>
    listed.some((biome) => biome !== 'any' && (TREE_SPECIES_META[id].biomeWeights[biome] ?? 0) > 0),
  );
};

const checkTreeAssetUse = (
  use: TreeAssetUse,
  available: readonly TreeSpeciesId[],
  file: string,
): void => {
  const where = `${use.kind} ${use.name} asset ${use.asset}`;
  const ref = resolveTreeAsset(use.asset);
  if (ref) {
    if (available.includes(ref.speciesId)) return;
    failWorldImport(
      file,
      use.span,
      `${where} to resolve through an imported tree species (${importHint(ref.speciesId)})`,
      `${ref.speciesId} not imported`,
    );
  }
  const bare = bareAssetId(use.asset);
  if (bare === TREE_PALETTE_ASSET) {
    if (use.kind === 'scatter' && paletteGrows(use.biomes, available)) return;
    failWorldImport(
      file,
      use.span,
      `${where} to draw from imported tree species growing in ${use.biomes.join(', ')}`,
      available.length > 0 ? `imported ${available.join(', ')}` : 'no tree species imported',
      [...TREE_SPECIES_IDS],
    );
  }
  if (bare.endsWith('_tree')) {
    failWorldImport(
      file,
      use.span,
      `${where} to name a catalog tree species, a species asset alias or ${TREE_PALETTE_ASSET}`,
      `unknown tree asset ${bare}`,
      [...TREE_SPECIES_IDS, TREE_PALETTE_ASSET],
    );
  }
};

/**
 * Fails closed when an authored scatter or POI names a tree (species id, asset alias, the
 * `wild_tree` palette or any other `*_tree` id) that no imported `role = tree` species
 * stamps: world tree stamping draws only `trees`, so such a rule would place nothing.
 */
export const assertWorldTreeImports = (
  source: WorldSourceUnit,
  trees: WorldTreeCatalog,
  file: string,
): void => {
  const available = TREE_SPECIES_IDS.filter((id) => trees[id] !== undefined);
  for (const s of source.scatters) {
    checkTreeAssetUse({ kind: 'scatter', ...s }, available, file);
  }
  for (const p of source.pois) {
    checkTreeAssetUse({ kind: 'poi', ...p, biomes: [] }, available, file);
  }
};
