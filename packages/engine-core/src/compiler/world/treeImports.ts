import { forestTier } from '../../../../library/sdk/language/world';
import type { Growth } from './growth';
import type { SourceSpan } from '../../project/source/contract';
import {
  type WorldScatterBiome,
  type WorldScatterAvoid,
  type WorldSourceUnit,
} from '../../project/world/contract';
import { failWorldLayout } from '../../project/world/parseSpec';
import { failWorldImport } from '../../project/world/failure';
import {
  TREE_PALETTE_ASSET,
  TREE_SCALE_TIERS,
  classifyTreeAsset,
  type TreeSpeciesId,
} from './treeCatalog';
import { forestCrownIntersectsSettlement, hitsSettlementFootprint } from './landUse';
import type { WorldCompiledPoi, WorldCompiledRoad, WorldCompiledSettlement } from './contract';

import type { WorldTreeCatalog } from './treeVariant';
import {
  firstStreetTreeObstacleViolation,
  isStreetTreeAsset,
  indexPoiObstacles,
} from './village/streetTreeObstacles';
import {
  checkStreetPlantingElevation,
  fixedStreetTreeCentres,
  markStreetTreeGrateCell,
  streetTreeSiteViolation,
  type StreetTreeTerrainView,
} from './village/streetTreeSite';

/**
 * One tree asset reference: an authored `scatter` rule (with its biomes) or `poi`, or a tree
 * that a `village` settlement's dressing plants.
 */
type TreeAssetUse = {
  readonly name: string;
  readonly asset: string;
  readonly biomes: readonly WorldScatterBiome[];
} & (
  | {
      readonly kind: 'scatter';
      readonly avoid: readonly WorldScatterAvoid[];
      readonly hasExplicitAvoid: boolean;
    }
  | { readonly kind: 'poi' | 'village' }
);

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
  id === 'urban_street_tree'
    ? `add import "std/asset/street/${id}" as ${id}`
    : `add import "std/asset/tree/${id}" as ${id}`;

const paletteSpecies = (
  growth: Growth,
  biomes: readonly WorldScatterBiome[],
  available: readonly TreeSpeciesId[],
): readonly TreeSpeciesId[] => {
  const any = biomes.includes('any');
  return available.filter((id) => {
    const weights = growth.species[id]!.biomeWeights;
    return (any ? Object.keys(weights) : biomes).some((b) => (weights[b] ?? 0) > 0);
  });
};

/**
 * The one tree use resolver: a species id resolves to its species only when imported; the
 * `wild_tree` palette (scatter only) to the imported species growing in its biomes; any other
 * `*_tree` id never resolves.
 */
export const resolveTreeUse = (
  growth: Growth,
  use: TreeAssetUse,
  available: readonly TreeSpeciesId[],
): TreeUseResolution => {
  const where = `${use.kind} ${use.name} asset ${use.asset}`;
  const cls = classifyTreeAsset(growth, use.asset);
  if (cls.kind === 'none') return null;
  if (cls.kind === 'species') {
    const id = cls.speciesId;
    if (available.some((candidate) => candidate === id)) return { species: [id] };
    return {
      diagnostic: {
        expected: `${where} to resolve through an imported tree species (${importHint(id)})`,
        actual: `${id} not imported`,
      },
    };
  }
  if (cls.kind === 'palette') {
    const species = use.kind === 'scatter' ? paletteSpecies(growth, use.biomes, available) : [];
    if (species.length > 0) return { species };
    return {
      diagnostic: {
        expected: `${where} to draw from imported tree species growing in ${use.biomes.join(', ')}`,
        actual:
          available.length > 0 ? `imported ${available.join(', ')}` : 'no tree species imported',
        candidates: Object.keys(growth.species),
      },
    };
  }
  return {
    diagnostic: {
      expected: `${where} to name a catalog tree species or ${TREE_PALETTE_ASSET}`,
      actual: `unknown tree asset ${cls.id}`,
      candidates: [...Object.keys(growth.species), TREE_PALETTE_ASSET],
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
  growth: Growth,
  use: TreeAssetUse,
  span: SourceSpan,
  available: readonly TreeSpeciesId[],
  file: string,
): void => {
  const resolved = resolveTreeUse(growth, use, available);
  if (!resolved) return;
  if ('diagnostic' in resolved) return failTreeUse(resolved.diagnostic, span, file);
  if (
    use.kind === 'scatter' &&
    resolved.species.some((id) => growth.species[id]!.tier === forestTier) &&
    (!use.hasExplicitAvoid || !use.avoid.includes('settlements'))
  ) {
    failTreeUse(
      {
        expected: `scatter ${use.name} forest tree asset ${use.asset} to declare avoid = [settlements]`,
        actual: use.hasExplicitAvoid ? 'missing settlements avoidance' : 'omitted avoid clause',
      },
      span,
      file,
    );
  }
};

/** The catalog species a world imports, in `Object.keys(growth.species)` order. */
export const importedTreeSpecies = (
  growth: Growth,
  trees: WorldTreeCatalog,
): readonly TreeSpeciesId[] => Object.keys(growth.species).filter((id) => trees[id] !== undefined);

/**
 * Fails closed when an authored scatter or POI names a tree (species id, the
 * `wild_tree` palette or any other `*_tree` id) that no imported tree-tagged species
 * stamps: world tree stamping draws only `trees`, so such a rule would place nothing.
 */
export const assertWorldTreeImports = (
  growth: Growth,
  source: WorldSourceUnit,
  trees: WorldTreeCatalog,
  file: string,
): void => {
  const available = importedTreeSpecies(growth, trees);
  for (const s of source.scatters) {
    assertTreeUse(growth, { kind: 'scatter', ...s }, s.span, available, file);
  }
  for (const p of source.pois) {
    assertTreeUse(growth, { kind: 'poi', ...p, biomes: [] }, p.span, available, file);
  }
};
type TreeTerrain = StreetTreeTerrainView &
  Pick<import('./contract').WorldProduct, 'fixtures' | 'growth'>;
const streetTreePoiViolation = (
  poi: WorldSourceUnit['pois'][number],
  at: readonly [number, number],
  inSettlement: boolean,
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  terrain: TreeTerrain,
  poiViolation: ReturnType<typeof indexPoiObstacles>,
  excludePoiId: number,
): string | null =>
  (poi.hasExplicitY ? checkStreetPlantingElevation(at, poi.at[1], terrain) : null) ??
  streetTreeSiteViolation(at, {
    settlements,
    roads,
    poiViolation,
    excludePoiId,
    fixtures: terrain.fixtures,
    growth: terrain.growth,
    ...(inSettlement ? { terrain } : {}),
    ...(poi.hasExplicitY ? { groundY: poi.at[1] } : {}),
  });

const assertStreetTreePoiClearance = (
  poi: WorldSourceUnit['pois'][number],
  poiViolation: ReturnType<typeof indexPoiObstacles>,
  excludePoiId: number,
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  terrain: TreeTerrain,
  file: string,
): void => {
  const at = [poi.at[0], poi.at[2]] as const;
  const streetHalfSpread = TREE_SCALE_TIERS.street.maxSpreadM * 0.5;
  const inSettlement = hitsSettlementFootprint(at[0], at[1], streetHalfSpread, settlements);
  const violation = streetTreePoiViolation(
    poi,
    at,
    inSettlement,
    settlements,
    roads,
    terrain,
    poiViolation,
    excludePoiId,
  );
  if (violation) {
    failWorldLayout(
      file,
      poi.span,
      `poi ${poi.name} street tree crown and grate pit clear of lanes, facades, crowns and lamp heads`,
      `${poi.asset} (${violation})`,
    );
  }
  if (inSettlement) markStreetTreeGrateCell(terrain, at);
};

/**
 * Fixed tree POIs own their site: forest crowns must clear settlements, and street trees must
 * satisfy the same lane, facade, crown, lamp-head and grate-pit contract as settlement dressing.
 * Check the reciprocal case on final resolved POIs too, after settlement and boulevard dressing.
 */
export const assertTreePoiClearance = (
  source: WorldSourceUnit,
  pois: readonly WorldCompiledPoi[],
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  terrain: TreeTerrain,
  file: string,
): void => {
  const fixtures = terrain.fixtures;
  let poiViolation: ReturnType<typeof indexPoiObstacles> | undefined;
  const generatedStreetTrees = fixedStreetTreeCentres(terrain.growth, terrain, settlements, []);
  for (const [i, p] of source.pois.entries()) {
    if (forestCrownIntersectsSettlement(terrain.growth, p.asset, p.at[0], p.at[2], settlements)) {
      failWorldLayout(file, p.span, `poi ${p.name} forest tree crown outside settlements`, p.asset);
    }
    if (isStreetTreeAsset(terrain.growth, p.asset)) {
      poiViolation ??= indexPoiObstacles(pois, fixtures, terrain.growth);
      assertStreetTreePoiClearance(p, poiViolation, i, settlements, roads, terrain, file);
    } else {
      const violation = firstStreetTreeObstacleViolation(
        generatedStreetTrees,
        pois[i]!,
        fixtures,
        terrain.growth,
      );
      if (violation) {
        failWorldLayout(
          file,
          p.span,
          `poi ${p.name} clear of generated street tree crowns and grate pits`,
          `${p.asset} (${violation})`,
        );
      }
    }
  }
};
