import type { SpriteProduct } from '../../sprite/contract';
import { assertFloraCanvas, type FloraCellId } from '../../../project/directory/worldFlora';
import type { WorldFloraProduct } from './contract';

import { floraKey, type RecordScope, type RecordEntry } from '../../../project/stdlib/records';
import type { FloraQuery } from '../../../project/world/contract';
import type { BiomeFloraProfile } from './contract';
import { orderedRecords } from '../weather';
import { tagMatcher } from '../../assets/tagQuery';
import { standardFloraCellIds, assertFloraCapacity } from '../../../project/directory/worldFlora';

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
