import { parseHexRgbBytes } from '../../../../textures/color';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { SourceFailureError } from '../../../../project/source/failure';
import { leafBindings, surfaceIndex, surfaceOf } from '../../../../compiler/surface/surfaceLookup';
export { surfaceOf };
import { compareText } from '@ashfox/internal-contracts';
import { SURFACE_CLASSES } from '../../../../../../../packages/library/sdk/spec/surface';
import { TERRAIN_SURFACE_STRATA } from './worldSurfaceTable';
import { TERRAIN_TILE_PX, terrainAtlasSpec, type TerrainTilePx } from './worldAtlasSpec';

type Catalog = Pick<WorldProduct, 'id' | 'surfaces'>;
type Surface = WorldProduct['surfaces'][number];
export const trimSurfaceLayer = (world: Catalog, id: string) => sourceTable(world).index(id);

type OpticalClass = keyof typeof SURFACE_CLASSES;
const resolveLayer = (indices: ReadonlyMap<string, number>, id: string) => {
  const index = indices.get(id);
  if (index === undefined) throw new Error('Missing collected surface ' + id);
  return index;
};

const layerMetadata = (record: Surface, indices: ReadonlyMap<string, number>) => {
  const { material, variation, border, connect } = record.value;
  const { flags } = record.value;
  const surfaceClass = flags.water
    ? 'glass'
    : flags.foliage
      ? 'foliage'
      : (material as OpticalClass);
  return {
    surfaceClass,
    ...flags,
    triplanar: flags.triplanar && record.value.tiling === 'world',
    variation,
    connectClass: connect,
    borderLayer: border ? resolveLayer(indices, border) : -1,
    weatheringClass: SURFACE_CLASSES[surfaceClass].weatheringClass,
  };
};

const emissionLayers = (records: readonly Surface[]) =>
  records.flatMap(({ value, id }, layer) => {
    const { emissive, emission_color, tiles } = value;
    if (!emissive) return [];
    return [
      {
        layer,
        role: tiles[0] ?? id,
        rgb: emission_color ?? ([1, 1, 1] as const),
        intensity: emissive,
      },
    ];
  });

// A stamped block is solid through both depths. Terrain caps replace those layers
// with their geological profile, resolved once against this world's source slots.
const buildColumnStrata = (records: readonly Surface[], indices: ReadonlyMap<string, number>) => {
  const layers = records.map((_, slot) => [slot, slot] as const);
  for (const { topCap, midLayer, deepLayer } of Object.values(TERRAIN_SURFACE_STRATA)) {
    const slot = indices.get(topCap);
    if (slot === undefined) continue;
    layers[slot] = [resolveLayer(indices, midLayer), resolveLayer(indices, deepLayer)];
  }
  return Object.freeze(layers);
};

const expandChoices = (record: Surface): Surface[] =>
  Array.from({ length: record.value.variants }, (_, index) => {
    if (!index) return record;
    const suffix = '@' + index;
    const { recipe } = record;
    const variant =
      recipe.schema === 'surface_texture'
        ? {
            ...recipe,
            id: recipe.id + suffix,
            value: { ...recipe.value, seed: recipe.value.seed + index },
          }
        : {
            ...recipe,
            id: recipe.id + suffix,
            value: {
              ...recipe.value,
              cluster_layout: recipe.value.cluster_layout.map((row) => {
                const offset = index % row.length;
                return row.slice(offset) + row.slice(0, offset);
              }),
            },
          };
    return {
      ...record,
      id: record.id + suffix,
      recipe: variant,
      value: {
        ...record.value,
        variants: 1,
        tiles: [],
        leaf_blocks: [],
        side: undefined,
        opaque: undefined,
      },
    };
  });
const traitsOf = ({ value, recipe }: Surface, indices: ReadonlyMap<string, number>) => {
  const ref = (id: string | undefined) => (id ? resolveLayer(indices, id) : undefined);
  return {
    side: ref(value.side),
    opaque: ref(value.opaque),
    paneLod: ref(value.pane_lod),
    flipV: value.flip_v,
    hosts: value.hosts,
    verge: value.verge,
    emitsLight: value.emits_light,
    local: value.tiling === 'local',
    variants: value.variants,
    seed: recipe.schema === 'surface_texture' ? recipe.value.seed : 0,
  };
};

const leafSlots = (records: readonly Surface[], surfaces: Catalog['surfaces']) => {
  const slots: number[] = [];
  const codes = new Map<string, number>();
  for (const [slot, record] of records.entries()) {
    if (record.recipe.schema !== 'leaf_texture') continue;
    const code = slots.push(slot);
    for (const name of [record.id, ...record.value.tiles]) codes.set(name, code);
  }
  for (const [block, id] of leafBindings(surfaces)) codes.set(block, codes.get(id)!);
  return { slots, codes };
};
const sourceTables = new WeakMap<Catalog, ReturnType<typeof buildSourceTable>>();
const buildSourceTable = (world: Catalog) => {
  // Keep source slots grouped by declaring module. Packed chunks still sort visible IDs globally.
  surfaceIndex(world);
  const records = [...world.surfaces]
    .sort((a, b) => compareText(a.file, b.file) || compareText(a.id, b.id))
    .flatMap(expandChoices);
  if (records.length > 65535)
    throw new SourceFailureError([
      {
        code: 'surface.count',
        file: world.id,
        message: 'Too many source layers ' + records.length,
      },
    ]);
  const indices = new Map<string, number>();
  for (const [i, r] of records.entries()) {
    indices.set(r.id, i);
    for (const alias of r.value.tiles) indices.set(alias, i);
  }
  return {
    records,
    traits: records.map((r) => traitsOf(r, indices)),
    leaves: leafSlots(records, world.surfaces),
    horizon: new Set(records.flatMap((r, i) => (r.value.horizon ? [i] : []))),
    strata: buildColumnStrata(records, indices),
    draftSpec: terrainAtlasSpec(TERRAIN_TILE_PX, records.length),
    pomDepthM: records.map(({ recipe }) => recipe.value.relief),
    index: (id: string) => indices.get(id) ?? resolveLayer(indices, surfaceOf(world, id).id),
    id: (slot: number) => records[slot]!.id,
    albedo: records.map(({ recipe }) => {
      const ramp = recipe.value.ramp;
      const hex = ramp[Math.floor(ramp.length / 2)]!;
      return parseHexRgbBytes(hex)!;
    }),
    flags: Object.freeze(records.map((r) => Object.freeze({ ...r.value.flags }))),
    layers: Object.freeze(records.map((record) => Object.freeze(layerMetadata(record, indices)))),
    emissiveLayers: emissionLayers(records),
  };
};
export const sourceTable = (world: Catalog) => {
  const cached = sourceTables.get(world);
  if (cached) return cached;
  const table = buildSourceTable(world);
  sourceTables.set(world, table);
  return table;
};

export const buildSurfaceRegistry = (
  world: Catalog,
  used: Iterable<string>,
  tilePx: TerrainTilePx,
) => {
  const table = sourceTable(world);
  const recordFor = (id: string) => table.records[table.index(id)]!;
  const names = new Set([...used].map((id) => recordFor(id).id));
  for (const id of names) {
    const { border } = recordFor(id).value;
    if (border) names.add(surfaceOf(world, border).id);
  }
  const ids = [...names].sort(compareText);
  if (ids.length === 0 || ids.length > 255)
    throw new SourceFailureError([
      {
        code: 'surface.count',
        file: world.id,
        message: 'Expected 1 to 255 surfaces, got ' + ids.length + ': ' + ids.join(', '),
      },
    ]);
  const records = ids.map(recordFor);
  const indices = new Map(ids.map((id, i) => [id, i]));
  for (const [index, record] of records.entries()) {
    for (const tile of record.value.tiles) indices.set(tile, index);
  }

  const spec = terrainAtlasSpec(tilePx, ids.length);
  return {
    ids,
    records,
    draftSpec: table.draftSpec,
    sourceSlots: () => ids.map(sourceTable(world).index),
    spec,
    remap: (slot: number) => resolveLayer(indices, sourceTable(world).id(slot)),
    metadata: {
      cols: spec.cols,
      rows: spec.rows,
      tilePx,
      layerCount: ids.length,
      layers: Object.freeze(records.map((record) => Object.freeze(layerMetadata(record, indices)))),
      pomDepthM: records.map(({ recipe }) => recipe.value.relief),
      emissiveLayers: emissionLayers(records),
    },
  };
};
export type SurfaceRegistry = ReturnType<typeof buildSurfaceRegistry>;
