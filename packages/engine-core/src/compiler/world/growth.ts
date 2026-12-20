import { fnv1a32 } from '@ashfox/internal-contracts';
import type { RecordScope, RecordEntry } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';

import { orderedRecords } from './weather';
import { type TreeProfiles, type TreeSpeciesMeta } from './treeCatalog';
import type { NaturalProfiles, NaturalPropMeta } from './naturalCatalog';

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
    leafOverride: null,
    barkLayer: v.bark,
    barkBlock: v.block,
    biomeWeights: Object.fromEntries(weights),
  });
};
const applyTreeOverride = (
  scope: RecordScope,
  species: Record<string, TreeSpeciesMeta>,
  overridden: Map<string, string>,
  row: RecordEntry<'tree_override'>,
): void => {
  const { height, leaves } = row.value;
  if (height === undefined && leaves === undefined) {
    reject(row.file, `tree_override ${row.id} must specify height or leaves`);
  }
  if (height !== undefined) {
    const [lo, hi] = height;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo <= 0 || hi < lo) {
      reject(row.file, 'Invalid height range for ' + row.id);
    }
  }
  const target = scope.records.get('tree_species', { file: row.file, id: row.value.species });
  const prev = overridden.get(target.id);
  if (prev !== undefined) {
    reject(row.file, `Ambiguous tree_override for ${target.id} (${prev} and ${row.id})`);
  }
  overridden.set(target.id, row.id);
  const leafOverride =
    leaves === undefined
      ? undefined
      : Object.freeze({
          surface: scope.records.get('surface', { file: row.file, id: leaves }).id,
          file: row.file,
        });
  species[target.id] = Object.freeze({
    ...species[target.id]!,
    ...(height !== undefined ? { minHeightM: height[0], maxHeightM: height[1] } : {}),
    ...(leafOverride !== undefined ? { leafOverride } : {}),
  });
};

export const resolveGrowth = (scope: RecordScope): Growth => {
  const biomes = new Map(scope.records.all('biome').map((b) => [b.id, b.value]));
  const species: Record<string, TreeSpeciesMeta> = Object.create(null);
  const families: Record<string, NaturalPropMeta> = Object.create(null);
  const designs: Record<string, string> = Object.create(null);
  for (const row of orderedRecords(scope, scope.records.all('tree_species'), ''))
    species[row.id] = speciesOf(biomes, row);
  const overridden = new Map<string, string>();
  for (const row of orderedRecords(scope, scope.records.all('tree_override'), ''))
    applyTreeOverride(scope, species, overridden, row);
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
