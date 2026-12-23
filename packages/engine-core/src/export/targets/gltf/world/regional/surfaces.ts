/**
 * The ground array of a world and the materials of its tiles: one set of layers, chosen from every
 * surface the world can show, so that all tiles bind the same textures.
 */
import type { RegionalMaterialExtras } from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import { resolveSurfaces } from '../../../../../compiler/surface/surfaces';
import { surfaceOf, type SurfaceCatalog } from '../../../../../compiler/surface/surfaceLookup';
import type { RegionalPlan } from '../../../../../compiler/world/regional';
import type { RecordRegistry } from '../../../../../project/stdlib/records';
import type { WorldBlockRef } from '../../../../../project/world/intent';
import { DEFAULT_ASHFOX_SETTINGS } from '../../../../../settings';
import { SRGB_BYTE_TO_LINEAR } from '../../../../../textures/colorSpace';
import type { GltfMaterial } from '../../contract';
import { buildSurfaceRegistry, sourceTable } from '../surfaceRegistry';
import { buildTerrainAoLutPng } from '../worldTerrainAo';
import { terrainArray, type ArrayPixels } from './arrays';
import { appendWaterMaterialIndices, buildWaterMaterialSlots } from '../worldWaterLook';
import type { CellKind } from './cells';
import { CELL_FLAG } from './types';
import type { RegionalContext, RegionalGround, RegionalLayers, RegionalSurfaces } from './types';

interface SharedSurfaces {
  readonly layers: RegionalLayers;
  readonly ground: RegionalGround;
  readonly layerOf: (name: string) => number;
  readonly media: Pick<RegionalContext, 'materials' | 'images' | 'textures' | 'samplers'>;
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

/**
 * The ground material and the one image a tile carries itself: the contact ramp of a few texels
 * that `TEXCOORD_1.x` reads. Everything else of the ground is in the terrain array of the header.
 */
const groundMedia = (): SharedSurfaces['media'] => {
  const ramp = String.fromCharCode(...buildTerrainAoLutPng().bytes);
  const extras = { ashfoxArray: 'terrain' } satisfies RegionalMaterialExtras;
  const material: GltfMaterial = {
    name: 'world_voxel_terrain_pbr',
    pbrMetallicRoughness: { metallicFactor: 1, roughnessFactor: 1 },
    occlusionTexture: {
      index: 0,
      texCoord: 1,
      strength: DEFAULT_ASHFOX_SETTINGS.world.aoStrength,
    },
    extras,
  };
  const uri = `data:image/png;base64,${btoa(ramp)}`;
  const materials = [material];
  const water = [{ bodyIndex: 0, hasSurface: true, hasCascade: false }];
  appendWaterMaterialIndices(materials, buildWaterMaterialSlots(undefined, false, [], water));
  return {
    materials,
    images: [{ uri, mimeType: 'image/png', name: 'terrain_ao_lut' }],
    textures: [{ source: 0, sampler: 0, name: 'terrain_ao_lut' }],
    samplers: [{ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 }],
  };
};

export const shareSurfaces = (
  id: string,
  surfaces: RegionalSurfaces,
  plan: Pick<RegionalPlan, 'surfaces' | 'ground'>,
  others: Iterable<string>,
): SharedSurfaces => {
  const { records, bridge, foliage, lamp } = surfaces;
  const catalog = { id, surfaces: resolveSurfaces(records, surfaces.pbrAssets) };
  const skins = plan.surfaces.map((surface) =>
    surface.layers.map(({ block }) => skinNames(catalog, records, block)),
  );
  const named = skins.flat().flatMap(({ top, side }) => [top, side]);
  const registry = buildSurfaceRegistry(
    catalog,
    [bridge, foliage, lamp, ...named, ...others],
    DEFAULT_ASHFOX_SETTINGS.world.terrainTilePx,
  );
  const table = sourceTable(catalog);
  const layerOf = (name: string): number => registry.remap(table.index(name));
  const media = groundMedia();
  const glow = new Map(registry.metadata.emissiveLayers.map((entry) => [entry.layer, entry]));
  const kinds = registry.records.map((record, layer): CellKind => {
    const [r, g, b] = table.albedo[table.index(record.id)]!;
    const emission = glow.get(layer);
    const [er, eg, eb] = emission?.rgb ?? [0, 0, 0];
    const gain = emission?.intensity ?? 0;
    const flags = CELL_FLAG.opaque | CELL_FLAG.solid | (emission ? CELL_FLAG.light : 0);
    return {
      flags,
      albedo: [SRGB_BYTE_TO_LINEAR[r]!, SRGB_BYTE_TO_LINEAR[g]!, SRGB_BYTE_TO_LINEAR[b]!],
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
    layerOf,
    kinds,
    ground,
    layers: {
      rock: ground.skins[roles.rock]![0]!.side,
      bridge: layerOf(bridge),
      foliage: layerOf(foliage),
      lamp: layerOf(lamp),
    },
    media,
    terrain: terrainArray(registry),
  };
};
