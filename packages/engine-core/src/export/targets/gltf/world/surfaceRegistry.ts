import { parseHexRgbBytes } from '../../../../textures/color';
import { SourceFailureError } from '../../../../project/source/failure';
import {
  surfaceIndex,
  surfaceOf,
  type SurfaceCatalog,
  type WorldSurface,
} from '../../../../compiler/surface/surfaceLookup';
import { compareText } from '@ashfox/internal-contracts';
import { layerMetadata, resolveLayer } from '../../../../compiler/surface/layer';
export { surfaceOf };

import { MAX_SURFACE_TILE_PX } from '../../../../../../../packages/library/sdk/spec/surface';
import type { TerrainTilePx } from '../../../../settings';
import { terrainAtlasSpec } from './worldAtlasSpec';

type Surface = WorldSurface;
const projectMetadata = (records: readonly Surface[], indices: ReadonlyMap<string, number>) => {
  const layers = Object.freeze(
    records.map((record) => Object.freeze(layerMetadata(record, indices))),
  );
  return {
    layers,
    pomDepthM: layers.map((layer) => layer.reliefDepthM),
    emissiveLayers: records.flatMap(({ value: { emissive, tiles }, id }, layer) =>
      emissive && emissive.intensity > 0
        ? [
            {
              layer,
              role: tiles[0] ?? id,
              rgb: emissive.color,
              intensity: emissive.intensity,
            },
          ]
        : [],
    ),
  };
};

const expandChoices = (record: Surface): Surface[] =>
  Array.from({ length: record.value.variants }, (_, index) => {
    if (!index) return record;
    const suffix = '@' + index;
    const { recipe } = record;
    const variant: Surface['recipe'] =
      recipe.schema === 'leaf_cluster'
        ? {
            ...recipe,
            id: recipe.id + suffix,
            value: { ...recipe.value, seed: recipe.value.seed + index },
          }
        : recipe.value.source === 'pbr_maps'
          ? {
              ...recipe,
              id: recipe.id + suffix,
            }
          : {
              ...recipe,
              id: recipe.id + suffix,
              value: { ...recipe.value, seed: (recipe.value.seed ?? 0) + index },
            };
    return {
      ...record,
      id: record.id + suffix,
      recipe: variant,
      value: {
        ...record.value,
        variants: 1,
        tiles: [],
        side: undefined,
      },
    };
  });
const sourceTables = new WeakMap<SurfaceCatalog, ReturnType<typeof buildSourceTable>>();
const buildSourceTable = (world: SurfaceCatalog) => {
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
    // Draft source-slot grid only needs cols/rows; packed atlases still enforce MAX_SURFACE_ATLAS_PX.
    draftSpec: (() => {
      const { cols, rows } = terrainAtlasSpec(16, records.length);
      const tilePx = MAX_SURFACE_TILE_PX;
      return {
        tilePx,
        gutterPx: 0,
        slotPx: tilePx,
        cols,
        rows,
        width: cols * tilePx,
        height: rows * tilePx,
      };
    })(),
    ...projectMetadata(records, indices),
    index: (id: string) => indices.get(id) ?? resolveLayer(indices, surfaceOf(world, id).id),
    id: (slot: number) => records[slot]!.id,
    albedo: records.map(({ recipe }) => {
      const ramp = recipe.value.ramp;
      if (!ramp || ramp.length === 0) return [128, 128, 128] as const;
      const hex = ramp[Math.floor(ramp.length / 2)]!;
      return parseHexRgbBytes(hex)!;
    }),
  };
};
export const sourceTable = (world: SurfaceCatalog) => {
  const cached = sourceTables.get(world);
  if (cached) return cached;
  const table = buildSourceTable(world);
  sourceTables.set(world, table);
  return table;
};

export const buildSurfaceRegistry = (
  world: SurfaceCatalog,
  used: Iterable<string>,
  tilePx: TerrainTilePx,
) => {
  const table = sourceTable(world);
  const recordFor = (id: string) => table.records[table.index(id)]!;
  const names = new Set([...used].map((id) => recordFor(id).id));
  for (const id of [...names]) {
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
    records,
    remap: (slot: number) => resolveLayer(indices, table.id(slot)),
    metadata: {
      cols: spec.cols,
      rows: spec.rows,
      tilePx,
      layerCount: ids.length,
      ...projectMetadata(records, indices),
    },
  };
};
export type SurfaceRegistry = ReturnType<typeof buildSurfaceRegistry>;
