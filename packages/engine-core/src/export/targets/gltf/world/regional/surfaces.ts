/**
 * The ground array of a world and the materials of its tiles: one set of layers, chosen from every
 * surface a tile mesh can show, so that all tiles bind the same textures. What stands on the ground
 * is drawn by its own models and only lends its colour to the light bake.
 */
import type { RegionalMaterialExtras } from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import { resolveSurfaces } from '../../../../../compiler/surface/surfaces';
import { surfaceOf, type SurfaceCatalog } from '../../../../../compiler/surface/surfaceLookup';
import type { RegionalPlan } from '../../../../../compiler/world/regional';
import type { RecordRegistry } from '../../../../../project/stdlib/records';
import type { WorldBlockRef } from '../../../../../project/world/intent';
import { MAX_SURFACE_TILE_PX } from '../../../../../../../../packages/library/sdk/spec/surface';
import type { AshfoxSettings } from '../../../../../settings';
import { SRGB_BYTE_TO_LINEAR } from '../../../../../textures/colorSpace';
import type { GltfMaterial } from '../../contract';
import { buildSurfaceRegistry, sourceTable } from '../surfaceRegistry';
import { terrainArray, type ArrayPixels } from './arrays';
import { appendWaterMaterialIndices, buildWaterMaterialSlots } from '../worldWaterLook';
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

interface SkinNames {
  readonly top: string;
  readonly side: string;
}

/** The surfaces of a layer's block: a surface names itself, a full block names the one it shows. */
const skinNames = (
  catalog: SurfaceCatalog,
  records: RecordRegistry,
  ref: WorldBlockRef,
): SkinNames => {
  let name = ref.name;
  if (ref.schema === 'block') {
    const block = records.get('block', { file: ref.path, id: ref.name, target: ref.path });
    const bound = block.value.surface;
    name = bound.includes('.') ? records.get('surface', { file: block.file, id: bound }).id : bound;
  }
  return { top: name, side: surfaceOf(catalog, name).value.side ?? name };
};

/** The materials of a tile. What the ground shows is in the terrain array of the header. */
const tileMaterials = (bodies: number): GltfMaterial[] => {
  const extras = { ashfoxArray: 'terrain' } satisfies RegionalMaterialExtras;
  const materials: GltfMaterial[] = [
    {
      name: 'world_voxel_terrain_pbr',
      pbrMetallicRoughness: { metallicFactor: 1, roughnessFactor: 1 },
      extras,
    },
  ];
  const water = Array.from({ length: bodies }, (_, bodyIndex) => ({
    bodyIndex,
    hasSurface: true,
    hasCascade: false,
  }));
  appendWaterMaterialIndices(materials, buildWaterMaterialSlots(undefined, false, [], water));
  return materials;
};

export const shareSurfaces = (
  id: string,
  surfaces: RegionalSurfaces,
  plan: Pick<RegionalPlan, 'surfaces' | 'ground' | 'waterKinds'>,
  blocks?: AshfoxSettings['blocks'],
): SharedSurfaces => {
  const { records, bridge, lamp } = surfaces;
  const catalog = { id, surfaces: resolveSurfaces(records, surfaces.pbrAssets) };
  const skins = plan.surfaces.map((surface) =>
    surface.layers.map(({ block }) => skinNames(catalog, records, block)),
  );
  const named = skins.flat().flatMap(({ top, side }) => [top, side]);
  const registry = buildSurfaceRegistry(catalog, [bridge, lamp, ...named], MAX_SURFACE_TILE_PX);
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
  const ids = plan.surfaces.map((surface) => surface.id);
  const { surfaceOf: roles, soilDepthTicks } = plan.ground;
  const ground: RegionalGround = {
    skins: skins.map((layers) =>
      layers.map(({ top, side }) => ({ top: layerOf(top), side: layerOf(side) })),
    ),
    ids,
    soil: roles.soil,
    rock: roles.rock,
    soilDepthTicks,
  };
  return {
    albedoOf,
    kinds,
    ground,
    layers: {
      rock: ground.skins[roles.rock]![0]!.side,
      bridge: layerOf(bridge),
      lamp: layerOf(lamp),
    },
    materials: tileMaterials(plan.waterKinds.length),
    terrain: terrainArray(registry, blocks),
  };
};
