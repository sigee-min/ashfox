import { TREE_SCALE_TIERS } from './contract';
import { forestTier, isTreeReference } from '../../../../library/sdk/language/world';
import { worldBlockHash } from '../../math/blockHash';
import {
  assertFloraCanvas,
  assertFloraCapacity,
  type FloraCellId,
  standardFloraCellIds,
} from '../../project/directory/worldFlora';
import type { SourceSpan } from '../../project/source/contract';
import { SourceFailureError } from '../../project/source/failure';
import { floraKey, type RecordEntry, type RecordScope } from '../../project/stdlib/records';
import type {
  FloraQuery,
  NaturalPropFamily,
  TreeSpeciesId,
  WorldBiomeId,
  WorldScatterAvoid,
  WorldScatterBiome,
  WorldSourceUnit,
} from '../../project/world/contract';
import { failWorldImport } from '../../project/world/parseSpec';
import { tagMatcher } from '../assets/tagQuery';
import type { SpriteProduct } from '../sprite/contract';
import type { StructureGrid } from '../structure/contract';
import { isInteriorVoxelDescriptor } from '../structure/tiles/blocks';
import {
  type CrownLobe,
  extractStructureCrownLobes,
  structureLobesToVariantSpace,
} from '../tree/crownLobes';
import { shiftTreeHierarchyXZ, type TreeHierarchy } from '../tree/treeHierarchy';
import { orderedRecords } from './contract';
import type { BiomeFloraProfile, WorldFloraProduct, WorldProduct } from './contract';
import { placementWorldDirection } from './footprint';
import { fnv1a32 } from '@ashfox/internal-contracts';

export type Growth = TreeProfiles & NaturalProfiles;

export const emptyGrowth: Growth = { species: {}, families: {}, designs: {} };

const reject = (file: string, message: string): never => {
  throw new SourceFailureError([{ file, code: 'world.growth', message }]);
};

const checkVariants = (file: string, id: string, names: readonly string[]) => {
  if (!names.length || new Set(names).size !== names.length)
    reject(file, 'Expected unique designs for ' + id);
};

const speciesOf = (
  biomes: ReadonlyMap<string, RecordEntry<'biome'>['value']>,
  { file, id, value: v }: RecordEntry<'tree_species'>,
): TreeSpeciesMeta => {
  checkVariants(file, id, v.branches);

  for (const [lo, hi] of [v.height, v.crown, v.trunk]) {
    if (lo <= 0 || hi < lo) reject(file, 'Invalid growth range for ' + id);
  }
  const weights = new Map<string, number>();
  for (const { biome, weight } of v.habitats) {
    if (!biomes.has(biome) || weights.has(biome))
      reject(file, 'Invalid or duplicate biome ' + biome);
    weights.set(biome, weight);
  }
  const yardWeights = v.habitats.flatMap(({ biome, weight }) => {
    const { yard } = biomes.get(biome)!;
    return yard ? [{ ...yard, weight }] : [];
  });
  return Object.freeze({
    yardWeights,
    speciesId: id,
    structureRef: `trees/${id}` as const,
    salt: v.seed_offset ?? 0,
    variants: v.branches,
    tags: v.tags,
    tier: v.tier,
    minHeightM: v.height[0],
    maxHeightM: v.height[1],
    minSpreadM: v.crown[0],
    maxSpreadM: v.crown[1],
    minTrunkSectionM2: v.trunk[0],
    maxTrunkSectionM2: v.trunk[1],
    minClearanceM: v.clearance,
    defaultLeafSpecies: v.leaves ?? null,
    barkLayer: v.bark,
    barkBlock: v.block,
    biomeWeights: Object.fromEntries(weights),
  });
};

export const resolveGrowth = (scope: RecordScope): Growth => {
  const biomes = new Map(scope.records.all('biome').map((b) => [b.id, b.value]));
  const species: Record<string, TreeSpeciesMeta> = Object.create(null);
  const families: Record<string, NaturalPropMeta> = Object.create(null);
  const designs: Record<string, string> = Object.create(null);
  for (const row of orderedRecords(scope, scope.records.all('tree_species'), ''))
    species[row.id] = speciesOf(biomes, row);
  for (const { id, file, value } of orderedRecords(
    scope,
    scope.records.all('natural_family'),
    '',
  )) {
    checkVariants(file, id, value.variants);

    if (species[id]) reject(file, 'Duplicate structure ' + id);
    for (const name of value.variants) {
      if (designs[name] || species[name]) reject(file, 'Ambiguous natural design ' + name);
      designs[name] = id;
    }
    const structureRef = `nature/${id}` as const;
    families[id] = Object.freeze({
      family: id,
      structureRef,
      salt: (fnv1a32(structureRef) + (value.seed_offset ?? 0)) | 0,
      variants: value.variants,
      species: value.form,
      tags: value.tags,
    });
  }
  return {
    species: Object.freeze(species),
    families: Object.freeze(families),
    designs: Object.freeze(designs),
  };
};
export interface NaturalProfiles {
  readonly designs: Readonly<Record<string, string>>;
  readonly families: Readonly<Record<string, NaturalPropMeta>>;
}

export type { NaturalPropFamily };

/** Collision/flora class of a natural family: rocks and logs block movement, shrubs do not. */
export type NaturalPropSpecies = 'rock' | 'log' | 'shrub';

export interface NaturalPropMeta {
  readonly family: NaturalPropFamily;
  readonly salt: number;
  readonly structureRef: `nature/${NaturalPropFamily}`;
  /** Own `export design` names in declaration order; each is a placeable asset id. */
  readonly variants: readonly string[];
  readonly tags: readonly string[];
  readonly species: NaturalPropSpecies;
}

/**
 * Compiled natural props a world stamps (`WorldProduct.naturalProps`, one entry per imported
 * family), variants in design declaration order.
 */
export type WorldNaturalCatalog = Readonly<
  Partial<Record<NaturalPropFamily, readonly WorldTreeVariant[]>>
>;

/** One placeable natural asset: its family and the family design it names. */
interface NaturalPropAsset {
  readonly family: NaturalPropFamily;
  readonly design: string;
}

const bareAssetId = (asset: string): string => asset.slice(asset.lastIndexOf('/') + 1);

/** Resolves a placed asset id (any `pkg/` prefix) to its natural family design; else `null`. */
export const resolveNaturalPropAsset = (
  growth: NaturalProfiles,
  asset: string,
): NaturalPropAsset | null => {
  const design = bareAssetId(asset);
  const family = Object.hasOwn(growth.designs, design) ? growth.designs[design] : undefined;
  return family ? { family, design } : null;
};

/** Families a world imports, in registry order. */
const importedNaturalFamilies = (catalog: WorldNaturalCatalog): readonly NaturalPropFamily[] =>
  Object.keys(catalog);

/** The `world.import` hint that makes a natural family stampable. */
const naturalImportHint = (family: NaturalPropFamily): string =>
  `add import "../structures/nature/${family}.ashfox" as ${family}`;
/**
 * Fails closed when an authored scatter or POI names a natural block prop (`sandstone_rock`,
 * `oak_log`, `field_hedge`, ...) whose prop-tagged family the world does not import: natural
 * stamping draws only `naturalProps`, so such a rule would place nothing.
 */
export const assertWorldNaturalImports = (
  growth: Growth,
  source: WorldSourceUnit,
  naturalProps: WorldNaturalCatalog,
  file: string,
): void => {
  const available = importedNaturalFamilies(naturalProps);
  const uses = [
    ...source.scatters.map((s) => ({ kind: 'scatter', ...s })),
    ...source.pois.map((p) => ({ kind: 'poi', ...p })),
  ];
  for (const use of uses) {
    const hit = resolveNaturalPropAsset(growth, use.asset);
    if (!hit || available.includes(hit.family)) continue;
    failWorldImport(
      file,
      use.span,
      `${use.kind} ${use.name} asset ${use.asset} to resolve through an imported natural family (${naturalImportHint(hit.family)})`,
      `${hit.family} not imported`,
    );
  }
};
export interface TreeProfiles {
  readonly species: Readonly<Record<string, TreeSpeciesMeta>>;
}

export type { TreeSpeciesId };

export type StreetOrCourtyardSpeciesId = TreeSpeciesId;

/** Scale envelopes in metres; forest retains the existing species-specific bounds. */

type TreeScaleTier = keyof typeof TREE_SCALE_TIERS;

export interface TreeSpeciesMeta {
  readonly tags: readonly string[];
  readonly tier: TreeScaleTier;
  readonly salt: number;
  readonly speciesId: TreeSpeciesId;
  readonly structureRef: `trees/${TreeSpeciesId}`;
  /** Own `export design` variant names of the species structure, in declaration order. */
  readonly variants: readonly string[];
  /** Overall height bounds: top voxel above the authored ground plane `y = 0`. */
  readonly minHeightM: number;
  readonly maxHeightM: number;
  /** Crown spread bounds: widest horizontal extent of the tree above its root flare. */
  readonly minSpreadM: number;
  readonly maxSpreadM: number;
  /** Trunk girth bounds: bark cross-section (m², 1 block = 1 m²) standing through breast height. */
  readonly minTrunkSectionM2: number;
  readonly maxTrunkSectionM2: number;
  /** Lowest permitted canopy underside above ground (pedestrian / vehicle clearance). */
  readonly minClearanceM: number;
  /** Default foliage surface tile; `null` only for leafless deadwood snags. */
  readonly defaultLeafSpecies: string | null;
  readonly barkLayer: string;
  readonly barkBlock: string;
  /** Relative scatter weight per biome in `0..1`; absent biomes never host the species. */
  readonly yardWeights: readonly {
    readonly min?: number;
    readonly below?: number;
    readonly weight: number;
  }[];
  readonly biomeWeights: Readonly<Partial<Record<WorldBiomeId, number>>>;
}

/** Scatter/POI asset id that draws the world's imported species from a biome palette. */
const TREE_PALETTE_ASSET = 'wild_tree';

/** Resolves a catalog species id (any `pkg/` prefix) to its species; else `null`. */
export const resolveTreeAsset = (growth: TreeProfiles, asset: string): TreeSpeciesId | null => {
  const id = bareAssetId(asset);
  return Object.hasOwn(growth.species, id) ? id : null;
};

export const isVillageTree = (growth: TreeProfiles, asset: string): boolean => {
  const id = resolveTreeAsset(growth, asset);
  return id !== null && id === asset && growth.species[id]!.tier !== forestTier;
};

/** How world tree stamping reads one asset id (any `pkg/` prefix stripped). */
type TreeAssetClass =
  | { readonly kind: 'species'; readonly speciesId: TreeSpeciesId }
  | { readonly kind: 'palette' }
  | { readonly kind: 'unknown_tree'; readonly id: string }
  | { readonly kind: 'none' };

/**
 * The one tree asset classifier: a catalog species id, the `wild_tree` biome palette, any
 * other `*_tree` id (never stampable), or a non-tree asset.
 */
export const classifyTreeAsset = (growth: TreeProfiles, asset: string): TreeAssetClass => {
  const speciesId = resolveTreeAsset(growth, asset);
  if (speciesId) return { kind: 'species', speciesId };
  const id = bareAssetId(asset);
  if (id === TREE_PALETTE_ASSET) return { kind: 'palette' };
  return isTreeReference(id) ? { kind: 'unknown_tree', id } : { kind: 'none' };
};

/** True for every asset world tree stamping owns: species ids and the biome palette. */
export const isTreeAsset = (growth: TreeProfiles, asset: string): boolean => {
  const { kind } = classifyTreeAsset(growth, asset);
  return kind === 'species' || kind === 'palette';
};

/**
 * Deterministic biome palette pick: draws one of `available` species weighted by its
 * `biomeWeights[biome]` using the caller's uniform `u` in `[0, 1)`. Returns `null` when no
 * available species grows in `biome` (an empty palette places no tree).
 */
export const pickTreePaletteSpecies = (
  growth: TreeProfiles,
  biome: WorldBiomeId,
  available: readonly TreeSpeciesId[],
  u: number,
  insideSettlement: boolean,
): TreeSpeciesId | null => {
  const weighted = available
    .map((id) => [id, growth.species[id]!.biomeWeights[biome] ?? 0] as const)
    .filter(([id, w]) => w > 0 && (!insideSettlement || isVillageTree(growth, id)));
  const total = weighted.reduce((sum, [, w]) => sum + w, 0);
  if (total <= 0) return null;
  let acc = Math.min(Math.max(u, 0), 1 - Number.EPSILON) * total;
  for (const [id, w] of weighted) {
    if (acc < w) return id;
    acc -= w;
  }
  return weighted[weighted.length - 1]![0];
};

/** Crown clearance radius of a tree asset (half its widest catalog spread), else `null`. */
export const treeCrownRadiusM = (
  growth: TreeProfiles,
  asset: string,
  palette?: readonly string[],
): number | null => {
  const speciesId = resolveTreeAsset(growth, asset);
  if (speciesId) return growth.species[speciesId]!.maxSpreadM / 2;
  return classifyTreeAsset(growth, asset).kind === 'palette'
    ? Math.max(
        0,
        ...(palette ?? Object.keys(growth.species)).map((id) => growth.species[id]!.maxSpreadM),
      ) / 2
    : null;
};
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
/** One placement of a compiled block or tapered tree variant. */
export interface BlockStampPlan {
  readonly variant: WorldTreeVariant;
  /** Cardinal turn for block-stamped natural props (`0..3`); continuous trees use `yawRad`. */
  readonly rotSteps: 0 | 1 | 2 | 3;
  /** Continuous yaw in `[0, 2π)` for tapered tree hierarchies. */
  readonly yawRad?: number;
  /** Continuous scale multiplier for tapered tree hierarchies (bounded per tier). */
  readonly scale?: number;
  readonly mirrorX: boolean;
  /** `-1` sinks a forest tree one block; small-tier roots are already authored below grade. */
  readonly yEmbed: -1 | 0;
}

export interface TreeStampPlan extends BlockStampPlan {
  readonly speciesId: TreeSpeciesId;
  readonly yawRad: number;
  readonly scale: number;
}

const scaleRangeForTier = (tier: keyof typeof TREE_SCALE_TIERS): readonly [number, number] => {
  if (tier === 'street') return [0.96, 1.04];
  if (tier === 'courtyard') return [0.94, 1.08];
  return [0.84, 1.16];
};

/**
 * Resolves a placed tree asset to its catalog stamp with deterministic continuous yaw and scale
 * derived from the placement seed `(worldSeed + species.salt, bx, bz)`.
 */
export const planTreeStamp = (
  product: Pick<WorldProduct, 'growth' | 'trees' | 'source'>,
  asset: string,
  bx: number,
  bz: number,
  design?: string,
): TreeStampPlan | null => {
  const speciesId = resolveTreeAsset(product.growth, asset);
  const variants = speciesId ? product.trees?.[speciesId] : undefined;
  if (!speciesId || !variants || variants.length === 0) return null;
  const salt = product.growth.species[speciesId]!.salt;
  const h = worldBlockHash(bx, 0, bz, product.source.terrain.seed + salt);
  const h2 = worldBlockHash(bx, 17, bz, product.source.terrain.seed + salt + 0x9e37);
  const variant =
    design === undefined
      ? variants[h % variants.length]
      : variants.find((v) => v.design === design);
  if (!variant) throw new Error('Unknown tree design ' + design);
  const tier = product.growth.species[speciesId]!.tier;
  const canEmbed = TREE_SCALE_TIERS[tier].rootEmbedM === 1;
  const yawRad = ((h2 & 0xffff) / 65536) * Math.PI * 2;
  const [minScale, maxScale] = scaleRangeForTier(tier);
  const scale = minScale + (((h2 >>> 16) & 0xffff) / 65535) * (maxScale - minScale);
  const rotSteps = (Math.round(yawRad / (Math.PI * 0.5)) & 3) as 0 | 1 | 2 | 3;
  return {
    speciesId,
    variant,
    rotSteps,
    yawRad,
    scale,
    mirrorX: ((h >>> 12) & 1) === 1,
    yEmbed: canEmbed && ((h >>> 13) & 3) === 0 ? -1 : 0,
  };
};
/**
 * One compiled `export design` variant of a catalog tree species or natural prop family: sparse
 * block offsets from its anchor (`lx = lz = 0` the centre column, `ly = 0` the authored ground plane, `ly < 0`
 * buried roots). Plain arrays so the world product stays JSON-transferable to chunk workers.
 */
export interface WorldTreeVariant extends VariantCells {
  /** Palette-aligned local grain axes, 0=x, 1=y, 2=z, -1=non-bark. */
  readonly grain: readonly number[];
  readonly design: string;
  /** Bare block names the variant places (bark logs and cutout leaves for trees). */
  readonly palette: readonly string[];
  /** Flat `[lx, lz, topLy]` solid columns standing on the ground plane (trunk/footprint). */
  readonly trunk: readonly number[];
  /** Variant-local seeded crown lobes anchored at the trunk origin (omitted for leafless props). */
  readonly lobes?: readonly CrownLobe[];
  /** Variant-local deterministic subvoxel tree hierarchy (present for all tapered tree variants). */
  readonly hierarchy?: TreeHierarchy;
}

/**
 * Catalog trees a world stamps (`WorldProduct.trees`, one entry per imported tree-tagged
 * species), keyed by species; variants in design declaration order.
 */
export type WorldTreeCatalog = Readonly<
  Partial<Record<TreeSpeciesId, readonly WorldTreeVariant[]>>
>;

type Cell = StructureGrid['states'][number];

type KeepBlock = (state: Cell) => boolean;

const keepPropBlock: KeepBlock = ({ descriptor }) =>
  descriptor.shape !== 'air' && !isInteriorVoxelDescriptor(descriptor);

interface VariantPalette {
  readonly names: string[];
  readonly grain: number[];
  /** Grid state index -> palette index (`-1` for air and non-tree states). */
  readonly remap: Int32Array;
}

const grainAxis = (state: Cell) => (state.descriptor.bark ? (state.axis ?? 'y') : null);

const buildPalette = (
  grid: StructureGrid,
  keep: KeepBlock,
  leafBlocks: ReadonlyMap<string, string>,
): VariantPalette => {
  const names: string[] = [];
  const grain: number[] = [];
  const byName = new Map<string, number>();
  const remap = new Int32Array(grid.states.length).fill(-1);
  grid.states.forEach((state, i) => {
    const name = state.block;
    if (i === 0 || !keep(state)) return;
    const axis = grainAxis(state);
    const key = axis ? name + ':' + axis : name;
    let idx = byName.get(key);
    if (idx === undefined) {
      idx = names.length;
      names.push(leafBlocks.has(name) ? name : state.descriptor.side);
      grain.push(axis === null ? -1 : 'xyz'.indexOf(axis));
      byName.set(key, idx);
    }
    remap[i] = idx;
  });
  return { names, remap, grain };
};

/**
 * Grounded columns standing on the ground plane (tree stem, collar and buttresses; log axis is
 * ignored because overlapping limbs rewrite it): flat `[lx, lz, topLy]` triples, `topLy` the
 * top of the contiguous `isGrounded` run above the ground row.
 */
const collectTrunk = (
  grid: StructureGrid,
  stateAt: (x: number, y: number, z: number) => Cell | null,
  isGrounded: (state: Cell | null) => boolean,
  ax: number,
  az: number,
): number[] => {
  const [w, h, d] = grid.size;
  const oy = grid.originY ?? 0;
  const trunk: number[] = [];
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!isGrounded(stateAt(x, 0, z))) continue;
      let top = 0;
      while (top + 1 < h + oy && isGrounded(stateAt(x, top + 1, z))) top += 1;
      trunk.push(x - ax, z - az, top);
    }
  }
  return trunk;
};

/**
 * Compacts one evaluated tree-tagged design grid into the sparse block list world stamping
 * places: offsets from the trunk anchor (the grid's centre column, `ly = 0` the authored
 * ground plane), bark logs and cutout leaves only, in deterministic `(y, z, x)` order.
 */
interface VariantCells {
  /** Occupied local bounds, inclusive. Empty variants and bare snags have no canopy. */
  readonly bounds: readonly [number, number, number, number, number, number] | null;
  readonly canopyClearanceM: number | null;
  /** All solid root columns at or below grade, flat [x,z] pairs. */
  readonly rootFootprint: readonly number[];
  /** Flat [x,y,z,paletteIndex] quads in y,z,x order. */
  readonly cells: readonly number[];
  readonly heightM: number;
  readonly maxRadius: number;
}

/** Sparse `[lx, ly, lz, paletteIndex]` quads of every bark/leaf voxel, plus height and reach. */
const collectCells = (
  grid: StructureGrid,
  palette: VariantPalette,
  ax: number,
  az: number,
  leafBlocks: ReadonlyMap<string, string>,
): VariantCells => {
  const [w, , d] = grid.size;
  const oy = grid.originY ?? 0;
  const cells: number[] = [];
  const roots = new Set<number>();
  const rootFootprint: number[] = [];
  const leaves = palette.names.map((name) => leafBlocks.has(name));
  let low = Infinity,
    x0 = Infinity,
    x1 = -Infinity,
    z0 = Infinity,
    z1 = -Infinity;
  let [top, maxRadius] = [0, 0];
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const v = grid.voxels[i]!;
    const code = v > 0 ? palette.remap[v]! : -1;
    if (code < 0) continue;
    const [x, z, y] = [i % w, Math.floor(i / w) % d, Math.floor(i / (w * d)) + oy];
    cells.push(x - ax, y, z - az, code);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    z0 = Math.min(z0, z);
    z1 = Math.max(z1, z);
    if (leaves[code]) low = Math.min(low, y);
    else if (y <= 0 && !roots.has(z * w + x)) {
      roots.add(z * w + x);
      rootFootprint.push(x - ax, z - az);
    }
    top = Math.max(top, y + 1);
    maxRadius = Math.max(maxRadius, Math.abs(x - ax), Math.abs(z - az));
  }
  return {
    cells,
    heightM: top,
    maxRadius,
    rootFootprint,
    canopyClearanceM: Number.isFinite(low) ? low : null,
    bounds: cells.length
      ? [x0 - ax, cells[1]!, z0 - az, x1 - ax, cells[cells.length - 3]!, z1 - az]
      : null,
  };
};

const compileBlockVariant = (
  design: string,
  grid: StructureGrid,
  leafBlocks: ReadonlyMap<string, string>,
  keep: KeepBlock,
  isGrounded: KeepBlock,
): WorldTreeVariant => {
  const [w, , d] = grid.size;
  const oy = grid.originY ?? 0;
  const [ax, az] = [Math.floor(w / 2), Math.floor(d / 2)];
  const palette = buildPalette(grid, keep, leafBlocks);
  const stateAt = (x: number, y: number, z: number): Cell | null => {
    const v = grid.voxels[((y - oy) * d + z) * w + x]!;
    return v > 0 ? grid.states[v]! : null;
  };
  const grounded = (state: Cell | null): boolean => state !== null && isGrounded(state);

  const lobes = structureLobesToVariantSpace(
    extractStructureCrownLobes(grid, leafBlocks),
    grid.size,
  );
  return {
    design,
    palette: palette.names,
    grain: palette.grain,
    ...collectCells(grid, palette, ax, az, leafBlocks),
    trunk: collectTrunk(grid, stateAt, grounded, ax, az),
    ...(lobes.length > 0 ? { lobes } : {}),
  };
};

const collectHierarchyPalette = (
  hierarchy: TreeHierarchy,
): { readonly palette: readonly string[]; readonly grain: readonly number[] } => {
  const palette: string[] = [];
  const grain: number[] = [];
  const seen = new Set<string>();
  const add = (name: string, axis: number): void => {
    if (seen.has(name)) return;
    seen.add(name);
    palette.push(name);
    grain.push(axis);
  };
  for (const limb of hierarchy.limbs) add(limb.barkSurface, 1);
  for (const lobe of hierarchy.lobes) add(lobe.species, -1);
  return { palette, grain };
};

const collectHierarchyRootFootprint = (hierarchy: TreeHierarchy): readonly number[] => {
  const rootSet = new Set<string>();
  const rootFootprint: number[] = [];
  const pushRoot = (rx: number, rz: number): void => {
    const key = `${rx},${rz}`;
    if (rootSet.has(key)) return;
    rootSet.add(key);
    rootFootprint.push(rx, rz);
  };
  pushRoot(0, 0);
  for (const [rx, rz] of hierarchy.rootAnchors) pushRoot(Math.round(rx), Math.round(rz));
  for (const limb of hierarchy.limbs) {
    for (const s of limb.samples) {
      if (s.pos[1] <= 0.25) pushRoot(Math.round(s.pos[0]), Math.round(s.pos[2]));
    }
  }
  return rootFootprint;
};

const compileHierarchyTreeVariant = (design: string, grid: StructureGrid): WorldTreeVariant => {
  const [w, , d] = grid.size;
  const dx = w * 0.5 - Math.floor(w / 2) - 0.5;
  const dz = d * 0.5 - Math.floor(d / 2) - 0.5;
  const hierarchy = shiftTreeHierarchyXZ(grid.treeHierarchy!, dx, dz);
  const { palette, grain } = collectHierarchyPalette(hierarchy);
  const rootFootprint = collectHierarchyRootFootprint(hierarchy);
  const trunkTop = hierarchy.limbs
    .filter((l) => l.kind === 'trunk')
    .reduce((top, l) => Math.max(top, ...l.samples.map((s) => s.pos[1])), 0);
  const trunk = trunkTop > 0 ? [0, 0, Math.floor(trunkTop)] : [];
  return {
    design,
    palette,
    grain,
    cells: [],
    bounds: hierarchy.limbs.length > 0 || hierarchy.lobes.length > 0 ? hierarchy.bounds : null,
    heightM: hierarchy.heightM,
    maxRadius: hierarchy.maxRadius,
    canopyClearanceM: hierarchy.canopyClearanceM,
    rootFootprint,
    trunk,
    ...(hierarchy.lobes.length > 0 ? { lobes: hierarchy.lobes } : {}),
    hierarchy,
  };
};

/**
 * Compiles one evaluated tree-tagged design grid into a canonical `WorldTreeVariant` backed by
 * its continuous `TreeHierarchy` (with zero live voxel block stamping).
 */
export const compileWorldTreeVariant = (
  design: string,
  grid: StructureGrid,
  leafBlocks: ReadonlyMap<string, string>,
): WorldTreeVariant => {
  if (grid.treeHierarchy) return compileHierarchyTreeVariant(design, grid);
  return compileBlockVariant(
    design,
    grid,
    leafBlocks,
    (state) => state.descriptor.bark || leafBlocks.has(state.block),
    (state) => state.descriptor.bark,
  );
};

/**
 * Compacts one evaluated prop-tagged natural design grid (boulder, fallen log, shrub/hedge)
 * the same way: every solid block from the centre column anchor; its footprint is every
 * column holding a block on the authored ground plane.
 */
export const compileWorldPropVariant = (
  design: string,
  grid: StructureGrid,
  leafBlocks: ReadonlyMap<string, string>,
): WorldTreeVariant => compileBlockVariant(design, grid, leafBlocks, keepPropBlock, keepPropBlock);
export interface NaturalStampPlan extends BlockStampPlan {
  readonly species: NaturalPropSpecies;
}

/** Chunk margin floor (m) for catalog-less worlds. */
const MIN_CHUNK_MARGIN_M = 8;

const MARGIN_CACHE = new WeakMap<WorldProduct, number>();

const toRotSteps = (rotationY: number): 0 | 1 | 2 | 3 =>
  (((Math.round(rotationY / (Math.PI * 0.5)) % 4) + 4) % 4) as 0 | 1 | 2 | 3;

/**
 * Resolves a placed natural asset (`sandstone_rock`, `field_hedge`, ...) to the design of its
 * imported family, turned by the placement's quarter turn; `null` when the asset is not natural
 * or its family is not imported.
 */
export const planNaturalStamp = (
  product: Pick<WorldProduct, 'growth' | 'naturalProps' | 'source'>,
  asset: string,
  bx: number,
  bz: number,
  rotationY: number,
): NaturalStampPlan | null => {
  const hit = resolveNaturalPropAsset(product.growth, asset);
  const variant = hit && product.naturalProps?.[hit.family]?.find((v) => v.design === hit.design);
  if (!hit || !variant) return null;
  const family = product.growth.families[hit.family]!;

  const h = worldBlockHash(bx, 0, bz, product.source.terrain.seed + family.salt);
  return {
    species: family.species,
    variant,
    rotSteps: toRotSteps(rotationY),
    mirrorX: (h & 1) === 1,
    yEmbed: 0,
  };
};

/** World `(dx, dz)` of a variant's local `(lx, lz)` under continuous yaw/scale or prop quarter-turn. */
export const placeTreeOffset = (
  plan: BlockStampPlan,
  lx: number,
  lz: number,
): readonly [number, number] => {
  const mx = plan.mirrorX ? -lx : lx;
  if (plan.yawRad !== undefined && plan.variant.hierarchy) {
    const scale = plan.scale ?? 1;
    const sx = mx * scale;
    const sz = lz * scale;
    const c = Math.cos(plan.yawRad);
    const s = Math.sin(plan.yawRad);
    return [sx * c + sz * s, -sx * s + sz * c];
  }
  const [x, , z] = placementWorldDirection({ facingDeg: plan.rotSteps * 90 }, [mx, 0, lz]);
  return [x, z];
};

/**
 * Cross-chunk index margin: `max(8, widest scaled catalog crown or prop + 2)` so every chunk (and
 * its one-block apron) sees each tree whose canopy reaches it with zero seams.
 */
export const treeChunkMarginM = (product: WorldProduct): number => {
  const hit = MARGIN_CACHE.get(product);
  if (hit !== undefined) return hit;
  let reach = 0;
  for (const variants of Object.values(product.trees ?? {})) {
    for (const v of variants ?? []) reach = Math.max(reach, Math.ceil(v.maxRadius * 1.16));
  }
  for (const variants of Object.values(product.naturalProps ?? {})) {
    for (const v of variants ?? []) reach = Math.max(reach, v.maxRadius);
  }
  const margin = Math.max(MIN_CHUNK_MARGIN_M, reach + 2);
  MARGIN_CACHE.set(product, margin);
  return margin;
};
export const resolvePlants = (scope: RecordScope) => ({
  plants: scope.records.all('flora'),
  cover: scope.records
    .all('biome')
    .flatMap(
      ({ id, value }) => value.flora?.map((rule) => ({ ...rule, habitat: id, asset: '' })) ?? [],
    ),
  patches: orderedRecords(scope, scope.records.all('flora_patch'), '').map(({ file, value }) => ({
    ...value,
    species: value.species.map(({ plant, weight }) => ({
      plant: scope.records.get('flora', { file, id: plant }),
      weight,
    })),
  })),
});

type Plants = ReturnType<typeof resolvePlants>;

type Plant = RecordEntry<'flora'>;

type Share = { plant: Plant; weight: number };

export const plantSelector = (q: FloraQuery) => {
  const matches = q.query && tagMatcher(q.query);
  return (file: string, id: string, tags: readonly string[]) =>
    matches ? matches(tags) : q.asset === floraKey(file, id);
};

const select = (plants: Plants['plants'], q: FloraQuery) => {
  const matches = plantSelector(q);
  const species = plants
    .filter((p) => matches(p.file, p.id, p.value.tags))
    .map((p) => ({ plant: p, weight: 1 }));
  if (!species.length || q.density > 1) throw new Error('Invalid flora selection for ' + q.habitat);
  return { habitats: [q.habitat], density: q.density, species };
};

const resolveCells = (selected: readonly Share[], sprites?: ReadonlyMap<string, SpriteProduct>) => {
  const ids = new Set<string>();
  for (const {
    plant: { value, id },
  } of selected) {
    if (value.height && (value.height[0] <= 0 || value.height[1] < value.height[0]))
      throw new Error('Invalid flora height ' + id);
    ids.add(value.texture.split('.').pop()!);
    if (value.upper) ids.add(value.upper);
  }
  const available = new Set([...standardFloraCellIds(), ...(sprites?.keys() ?? [])]);
  const cells = [...available].filter((id) => ids.has(id));
  if (cells.length !== ids.size)
    throw new Error(
      'Missing flora sprite ' + [...ids].filter((id) => !available.has(id)).join(', '),
    );
  assertFloraCapacity(cells.length);
  return cells;
};

export const compileWorldFloraFields = (
  floraSprites: ReadonlyMap<FloraCellId, SpriteProduct> | undefined,
  { plants, patches, cover }: Plants,
  queries: readonly FloraQuery[] = [],
): WorldFloraProduct => {
  for (const [id, { raster }] of floraSprites ?? [])
    assertFloraCanvas(id, raster.width, raster.height);
  const rules = [
    ...(queries.length ? queries.map((q) => select(plants, q)) : patches),
    ...cover.map((q) => select(plants, q)),
  ];
  const cells = resolveCells(
    rules.flatMap((r) => r.species),
    floraSprites,
  );
  const habitats: Record<string, BiomeFloraProfile[]> = Object.create(null);
  for (const rule of rules) {
    const species = rule.species.map(({ plant, weight }) => {
      const { card_width, ...value } = plant.value;
      return {
        ...value,
        ...(card_width === undefined ? {} : { width: card_width }),
        weight,
        cell: cells.indexOf(value.texture.split('.').pop()!),
        ...(value.upper && { upperCell: cells.indexOf(value.upper) }),
      };
    });
    if (rule.density && !species.length) throw new Error('Empty flora patch');
    const profile = { ...rule, species };
    for (const id of rule.habitats) (habitats[id] ??= []).push(profile);
  }
  return { flora: { cells, habitats }, ...(floraSprites?.size && { floraSprites }) };
};
