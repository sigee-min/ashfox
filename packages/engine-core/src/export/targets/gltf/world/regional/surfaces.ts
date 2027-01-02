/**
 * The ground array of a world and the materials of its tiles: one set of layers, chosen from every
 * surface a tile mesh can show, so that all tiles bind the same textures. Crossed blocks share the ground array.
 * Models lend their colour to the light bake.
 */
import type { RegionalMaterialExtras } from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import { blockForRole } from '../../../../../compiler/structure/tiles';
import {
  blockFaces,
  resolveSurfaces,
  surfaceBinding,
} from '../../../../../compiler/surface/surfaces';
import { surfaceOf, type SurfaceCatalog } from '../../../../../compiler/surface/surfaceLookup';
import type { RegionalPlan, RegionalInput } from '../../../../../compiler/world/regional';
import type { RecordRegistry } from '../../../../../project/stdlib/records';
import type { WorldBlockRef } from '../../../../../project/world/intent';
import { SRGB_BYTE_TO_LINEAR } from '../../../../../textures/colorSpace';
import type { GltfMaterial } from '../../contract';
import { buildSurfaceRegistry, sourceTable } from '../surfaceRegistry';
import { terrainArray, type ArrayPixels, type PlantLayer } from './arrays';
import { buildWaterMaterial } from '../worldWaterLook';
import type { CellKind } from './cells';
import { CELL_FLAG } from './types';
import type { RegionalContext, RegionalGround, RegionalLayers, RegionalSurfaces } from './types';

interface SharedSurfaces {
  readonly layers: RegionalLayers;
  readonly ground: RegionalGround;
  /** The linear albedo of a surface, whether or not the array holds it. */
  readonly albedoOf: (name: string) => CellKind['albedo'];
  readonly materials: RegionalContext['materials'];
  readonly terrain: ArrayPixels;
  /** The cell kind of each ground layer. */
  readonly kinds: readonly CellKind[];
}

/** The faces of a layer's block. A surface stands for a block that declares nothing else. */
const skinNames = (catalog: SurfaceCatalog, records: RecordRegistry, ref: WorldBlockRef) => {
  const target = { file: ref.path, id: ref.name, target: ref.path };
  const block = ref.schema === 'block' ? records.get('block', target) : undefined;
  if (!block)
    return blockFaces(catalog, { surface: records.binding(records.get('surface', target)) });
  const { surface, top = surface } = block.value;
  return blockFaces(catalog, {
    surface: surfaceBinding(records, block, surface),
    top: surfaceBinding(records, block, top),
  });
};

/** The ground, which shows the terrain array of the header, and the water of every body. */
const tileMaterials = (): GltfMaterial[] => {
  const extras = { ashfoxArray: 'terrain' } satisfies RegionalMaterialExtras;
  return [
    {
      name: 'world_voxel_terrain_pbr',
      pbrMetallicRoughness: { metallicFactor: 1, roughnessFactor: 1 },
      extras,
    },
    buildWaterMaterial(),
  ];
};

function plantLayers(
  input: RegionalInput,
  plan: RegionalPlan,
  catalog: SurfaceCatalog,
  records: RecordRegistry,
  first: number,
) {
  const used = new Set<string>();
  for (const { decoration } of plan.surfaces) if (decoration?.block) used.add(decoration.block);
  for (const zone of plan.zones)
    for (const object of zone.objects) if (object.kind === 'block') used.add(object.packId);
  const plants = new Map<string, number>();
  const tiles: PlantLayer[] = [];
  const keys = new Map<string, number>();
  for (const pack of input.packs)
    for (const entry of pack.module.exports) {
      if (entry.kind !== 'block' || !used.has(entry.id)) continue;
      const item = pack.content[entry.name];
      if (item?.kind !== 'block') continue;
      const { file, texture } = item;
      const binding = records.binding(records.get('surface', { file, id: texture.surface }));
      const { family, porosity } = surfaceOf(catalog, binding);
      const { surface: _, ...art } = texture;
      const key = JSON.stringify([family, porosity, art]);
      if (!keys.has(key)) {
        keys.set(key, first + tiles.length);
        tiles.push({ family, porosity, texture });
      }
      plants.set(entry.id, keys.get(key)!);
    }
  return { plants, tiles };
}

export const shareSurfaces = (
  id: string,
  surfaces: RegionalSurfaces,
  plan: RegionalPlan,
  input: RegionalInput,
): SharedSurfaces => {
  const { records } = surfaces;
  const defaults = records.all('block');
  const roleSurface = (role: string) => {
    const block = blockForRole(defaults, role);
    return surfaceBinding(records, block, block.value.surface);
  };
  const bridge = roleSurface('deck');
  const lamp = roleSurface('lamp');
  const catalog = { id, surfaces: resolveSurfaces(records, surfaces.pbrAssets) };
  const skins = plan.surfaces.map((surface) =>
    surface.layers.map(({ block }) => skinNames(catalog, records, block)),
  );
  const named = skins.flat().flatMap(({ top, side, under = side }) => [top, side, under]);
  const registry = buildSurfaceRegistry(catalog, [bridge, lamp, ...named]);
  const table = sourceTable(catalog);
  const layerOf = (name: string): number => registry.remap(table.index(name));
  const albedoOf = (name: string): CellKind['albedo'] => {
    const [r, g, b] = table.albedo[table.index(name)]!;
    return [SRGB_BYTE_TO_LINEAR[r]!, SRGB_BYTE_TO_LINEAR[g]!, SRGB_BYTE_TO_LINEAR[b]!];
  };
  const glow = new Map(registry.metadata.emissiveLayers.map((entry) => [entry.layer, entry]));
  const kinds = registry.records.map((record, layer): CellKind => {
    const emission = glow.get(layer);
    const [er, eg, eb] = emission?.rgb ?? [0, 0, 0];
    const gain = emission?.intensity ?? 0;
    const flags = CELL_FLAG.opaque | CELL_FLAG.solid | (emission ? CELL_FLAG.light : 0);
    return {
      flags,
      albedo: albedoOf(record.id),
      emissive: [er! * gain, eg! * gain, eb! * gain],
      extent: 0,
    };
  });
  const under = registry.records.map((_, layer) => layer);
  for (const faces of skins.flat())
    if (faces.under) under[layerOf(faces.side)] = layerOf(faces.under);
  const ids = plan.surfaces.map((surface) => surface.id);
  const roles = plan.ground.domain.surfaceOf;
  const { plants, tiles } = plantLayers(input, plan, catalog, records, registry.records.length);
  const ground: RegionalGround = {
    plants,
    skins: skins.map((layers) =>
      layers.map(({ top, side }) => ({ top: layerOf(top), side: layerOf(side) })),
    ),
    under,
    ids,
  };
  return {
    albedoOf,
    kinds,
    ground,
    layers: {
      rock: under[ground.skins[roles.rock]![0]!.side]!,
      bridge: layerOf(bridge),
      lamp: layerOf(lamp),
    },
    materials: tileMaterials(),
    terrain: terrainArray(registry, input.blocks, tiles),
  };
};
