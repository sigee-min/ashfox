import type { SpriteProduct } from '../../sprite/contract';
import { assertFloraCanvas, type FloraCellId } from '../../../project/directory/worldFlora';
import type { WorldFloraProduct } from './contract';

import type { RecordScope, RecordEntry } from '../../../project/stdlib/records';
import type { FloraQuery } from '../../../project/world/contract';
import type { BiomeFloraProfile } from './contract';
import { orderedRecords } from '../weather';
import { tagMatcher } from '../../assets/tagQuery';
import { FLORA_CELL_IDS, assertFloraCapacity } from '../../../project/directory/worldFlora';

export const resolvePlants = (scope: RecordScope) => ({
  plants: scope.records.all('flora'),
  patches: orderedRecords(scope, scope.records.all('flora_patch'), '').map((row) => row.value),
});
type Plants = ReturnType<typeof resolvePlants>;
type Plant = RecordEntry<'flora'>['value'];
type Share = { plant: string; weight: number };
export const plantSelector = (q: FloraQuery) => {
  const matches = q.query && tagMatcher(q.query);
  return (id: string, tags: readonly string[]) => (matches ? matches(tags) : q.asset === id);
};
const select = (plants: Plants['plants'], q: FloraQuery) => {
  const matches = plantSelector(q);
  const species = plants
    .filter((p) => matches(p.id, p.value.tags))
    .map((p) => ({ plant: p.id, weight: 1 }));
  if (!species.length || q.density > 1) throw new Error('Invalid flora selection for ' + q.habitat);
  return { habitats: [q.habitat], density: q.density, species };
};
const resolveCells = (
  selected: readonly Share[],
  pool: Map<string, Plant>,
  sprites?: ReadonlyMap<string, SpriteProduct>,
) => {
  const ids = new Set<string>();
  for (const { plant } of selected) {
    const value = pool.get(plant);
    if (!value) throw new Error('Missing flora design ' + plant);
    if (value.height && (value.height[0] <= 0 || value.height[1] < value.height[0]))
      throw new Error('Invalid flora height ' + plant);
    ids.add(value.texture.split('.').pop()!);
    if (value.upper) ids.add(value.upper);
  }
  const available = new Set([...FLORA_CELL_IDS, ...(sprites?.keys() ?? [])]);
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
  { plants, patches }: Plants,
  queries: readonly FloraQuery[] = [],
): WorldFloraProduct => {
  for (const [id, { raster }] of floraSprites ?? [])
    assertFloraCanvas(id, raster.width, raster.height);
  const pool = new Map(plants.map((row) => [row.id, row.value]));
  const rules = queries.length ? queries.map((q) => select(plants, q)) : patches;
  const cells = resolveCells(
    rules.flatMap((r) => r.species),
    pool,
    floraSprites,
  );
  const habitats: Record<string, BiomeFloraProfile[]> = Object.create(null);
  for (const rule of rules) {
    const species = rule.species.map(({ plant, weight }) => {
      const value = pool.get(plant)!;
      return {
        ...value,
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
