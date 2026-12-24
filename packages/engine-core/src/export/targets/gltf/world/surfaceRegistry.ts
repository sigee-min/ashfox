import { parseHexRgbBytes } from '../../../../textures/color';
import { SourceFailureError } from '../../../../project/source/failure';
import {
  isLeafSurface,
  leafBindings,
  surfaceIndex,
  surfaceOf,
  type SurfaceCatalog,
  type WorldSurface,
} from '../../../../compiler/surface/surfaceLookup';
export { surfaceOf };
import { compareText } from '@ashfox/internal-contracts';
import { layerMetadata, resolveLayer } from '../../../../compiler/surface/layer';
import {
  classifyMaterialSymmetry,
  hasMasonryCapSurface,
  masonryCapTileId,
} from '../../../../textures/surface/materials/shared';

import { MAX_SURFACE_TILE_PX } from '../../../../../../../packages/library/sdk/spec/surface';
import type { TerrainTilePx } from '../../../../settings';
import { terrainAtlasSpec } from './worldAtlasSpec';

type Catalog = SurfaceCatalog & {
  readonly heightfield?: {
    readonly biomeProfiles: readonly { readonly strata?: readonly string[] }[];
  };
};
type Surface = WorldSurface;
export const trimSurfaceLayer = (world: Catalog, id: string) => sourceTable(world).index(id);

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

// A stamped block is solid through both depths. Terrain caps replace those layers
// with their geological profile, resolved once against this world's source slots.
const resolveStrata = (indices: ReadonlyMap<string, number>, strata: readonly string[]) =>
  [resolveLayer(indices, strata[0]!), resolveLayer(indices, strata[1] ?? strata[0]!)] as const;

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
        leaf_blocks: [],
        side: undefined,
        opaque: undefined,
      },
    };
  });
const makeCapRecord = (record: Surface): Surface => ({
  ...record,
  id: masonryCapTileId(record.id),
  value: {
    ...record.value,
    variants: 1,
    tiles: record.value.tiles.map(masonryCapTileId),
    leaf_blocks: [],
    side: undefined,
    opaque: undefined,
  },
});

const traitsOf = ({ id, value, recipe }: Surface, indices: ReadonlyMap<string, number>) => {
  const ref = (name: string | undefined) => (name ? resolveLayer(indices, name) : undefined);
  const symmetry =
    recipe.schema === 'leaf_cluster'
      ? ('directional' as const)
      : classifyMaterialSymmetry(recipe.value.layers, value.material);
  return {
    side: ref(value.side),
    cap: indices.get(masonryCapTileId(id)),
    opaque: ref(value.opaque),
    paneLod: ref(value.pane_lod),
    flipV: symmetry === 'directional' && value.flip_v,
    symmetry,
    hosts: value.hosts,
    verge: value.verge,
    emitsLight: value.emits_light,
    local: value.tiling === 'local',
    variants: value.variants,
    seed: recipe.schema === 'leaf_cluster' ? recipe.value.seed : (recipe.value.seed ?? 0),
  };
};

const leafSlots = (records: readonly Surface[], surfaces: Catalog['surfaces']) => {
  const slots: number[] = [];
  const codes = new Map<string, number>();
  for (const [slot, record] of records.entries()) {
    if (!isLeafSurface(record)) continue;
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
  const baseRecords = [...world.surfaces]
    .sort((a, b) => compareText(a.file, b.file) || compareText(a.id, b.id))
    .flatMap(expandChoices);
  const records = [...baseRecords, ...baseRecords.filter(hasMasonryCapSurface).map(makeCapRecord)];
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
    bark: new Set(records.flatMap((r, i) => (r.value.bark ? [i] : []))),
    horizon: new Set(records.flatMap((r, i) => (r.value.horizon ? [i] : []))),
    biomeStrata: world.heightfield?.biomeProfiles.map(({ strata }) =>
      strata?.length ? resolveStrata(indices, strata) : undefined,
    ),
    strata: Object.freeze(
      records.map(({ value }, slot) =>
        value.strata?.length ? resolveStrata(indices, value.strata) : ([slot, slot] as const),
      ),
    ),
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
    flags: Object.freeze(records.map((r) => Object.freeze({ ...r.value.flags }))),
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
    ids,
    records,
    draftSpec: table.draftSpec,
    sourceSlots: () => ids.map(table.index),
    spec,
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
