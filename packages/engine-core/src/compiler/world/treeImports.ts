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
  classifyTreeAsset,
  type TreeSpeciesId,
} from './treeCatalog';
import type { WorldTreeCatalog } from './treeVariant';

/**
 * One tree asset reference: an authored `scatter` rule (with its biomes) or `poi`, or a tree
 * that a `village` settlement's dressing plants.
 */
interface TreeAssetUse {
  readonly kind: 'scatter' | 'poi' | 'village';
  readonly name: string;
  readonly asset: string;
  readonly biomes: readonly WorldScatterBiome[];
}

/** The `world.import` expected / actual / candidates triple of an unstampable tree use. */
interface TreeUseDiagnostic {
  readonly expected: string;
  readonly actual: string;
  readonly candidates?: readonly string[];
}

/**
 * Either the imported species a tree use can stamp, or the diagnostic explaining why it can
 * stamp none; `null` for a non-tree asset.
 */
type TreeUseResolution =
  | { readonly species: readonly TreeSpeciesId[] }
  | { readonly diagnostic: TreeUseDiagnostic }
  | null;

const importHint = (id: TreeSpeciesId): string =>
  `add import "../structures/${TREE_SPECIES_META[id].structureRef}.ashfox" as ${id}`;

const paletteSpecies = (
  biomes: readonly WorldScatterBiome[],
  available: readonly TreeSpeciesId[],
): readonly TreeSpeciesId[] => {
  const listed = biomes.includes('any') ? WORLD_BIOME_IDS : biomes;
  return available.filter((id) =>
    listed.some((biome) => biome !== 'any' && (TREE_SPECIES_META[id].biomeWeights[biome] ?? 0) > 0),
  );
};

/**
 * The one tree use resolver: a species id resolves to its species only when imported; the
 * `wild_tree` palette (scatter only) to the imported species growing in its biomes; any other
 * `*_tree` id never resolves.
 */
export const resolveTreeUse = (
  use: TreeAssetUse,
  available: readonly TreeSpeciesId[],
): TreeUseResolution => {
  const where = `${use.kind} ${use.name} asset ${use.asset}`;
  const cls = classifyTreeAsset(use.asset);
  if (cls.kind === 'none') return null;
  if (cls.kind === 'species') {
    const id = cls.speciesId;
    if (available.includes(id)) return { species: [id] };
    return {
      diagnostic: {
        expected: `${where} to resolve through an imported tree species (${importHint(id)})`,
        actual: `${id} not imported`,
      },
    };
  }
  if (cls.kind === 'palette') {
    const species = use.kind === 'scatter' ? paletteSpecies(use.biomes, available) : [];
    if (species.length > 0) return { species };
    return {
      diagnostic: {
        expected: `${where} to draw from imported tree species growing in ${use.biomes.join(', ')}`,
        actual:
          available.length > 0 ? `imported ${available.join(', ')}` : 'no tree species imported',
        candidates: TREE_SPECIES_IDS,
      },
    };
  }
  return {
    diagnostic: {
      expected: `${where} to name a catalog tree species or ${TREE_PALETTE_ASSET}`,
      actual: `unknown tree asset ${cls.id}`,
      candidates: [...TREE_SPECIES_IDS, TREE_PALETTE_ASSET],
    },
  };
};

/** Raises a tree use diagnostic as the one fail-closed `world.import` error. */
export const failTreeUse = (
  { expected, actual, candidates }: TreeUseDiagnostic,
  span: SourceSpan,
  file: string,
): never => failWorldImport(file, span, expected, actual, candidates);

const assertTreeUse = (
  use: TreeAssetUse,
  span: SourceSpan,
  available: readonly TreeSpeciesId[],
  file: string,
): void => {
  const resolved = resolveTreeUse(use, available);
  if (resolved && 'diagnostic' in resolved) failTreeUse(resolved.diagnostic, span, file);
};

/** The catalog species a world imports, in `TREE_SPECIES_IDS` order. */
export const importedTreeSpecies = (trees: WorldTreeCatalog): readonly TreeSpeciesId[] =>
  TREE_SPECIES_IDS.filter((id) => trees[id] !== undefined);

/**
 * Fails closed when an authored scatter or POI names a tree (species id, the
 * `wild_tree` palette or any other `*_tree` id) that no imported `role = tree` species
 * stamps: world tree stamping draws only `trees`, so such a rule would place nothing.
 */
export const assertWorldTreeImports = (
  source: WorldSourceUnit,
  trees: WorldTreeCatalog,
  file: string,
): void => {
  const available = importedTreeSpecies(trees);
  for (const s of source.scatters) {
    assertTreeUse({ kind: 'scatter', ...s }, s.span, available, file);
  }
  for (const p of source.pois) {
    assertTreeUse({ kind: 'poi', ...p, biomes: [] }, p.span, available, file);
  }
};
