import { parseHexRgbBytes } from '../../../../textures/color';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { SourceFailureError } from '../../../../project/source/failure';
import { surfaceOf } from '../../../../compiler/surface/surfaceLookup';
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

const sourceTables = new WeakMap<Catalog, ReturnType<typeof buildSourceTable>>();
const buildSourceTable = (world: Catalog) => {
  // Keep source slots grouped by declaring module. Packed chunks still sort visible IDs globally.
  const records = [...world.surfaces].sort(
    (a, b) => compareText(a.file, b.file) || compareText(a.id, b.id),
  );
  const indices = new Map<string, number>();
  for (const [i, r] of records.entries()) {
    indices.set(r.id, i);
    for (const alias of r.value.tiles) indices.set(alias, i);
  }
  return {
    strata: buildColumnStrata(records, indices),
    draftSpec: terrainAtlasSpec(TERRAIN_TILE_PX, records.length),
    pomDepthM: records.map(({ recipe }) => recipe.value.relief),
    index: (id: string) => indices.get(id) ?? resolveLayer(indices, surfaceOf(world, id).id),
    tile: (slot: number) => records[slot]!.value.tiles[0] ?? records[slot]!.id,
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
  const names = new Set([...used].map((id) => surfaceOf(world, id).id));
  for (const id of names) {
    const { border } = surfaceOf(world, id).value;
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
  const records = ids.map((id) => surfaceOf(world, id));
  const indices = new Map(ids.map((id, i) => [id, i]));
  for (const [index, record] of records.entries()) {
    for (const tile of record.value.tiles) indices.set(tile, index);
  }

  const spec = terrainAtlasSpec(tilePx, ids.length);
  return {
    ids,
    records,
    draftSpec: terrainAtlasSpec(TERRAIN_TILE_PX, world.surfaces.length),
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
