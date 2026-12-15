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
// Resolve once per record so changing registry order cannot change a placement.
const stampIdentity = <T extends string>(structureRef: T, offset = 0) => ({
  structureRef,
  salt: (fnv1a32(structureRef) + offset) | 0,
});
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
    ...stampIdentity(`trees/${id}` as const, v.seed_offset),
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
    families[id] = Object.freeze({
      family: id,
      ...stampIdentity(`nature/${id}` as const, value.seed_offset),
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
