/**
 * The shared texture array of a world and the materials of its tiles: one set of layers, chosen
 * from every surface the world can show, so that all tiles bind the same textures.
 */
import { resolveSurfaces } from '../../../../../compiler/surface/surfaces';
import { surfaceOf, type SurfaceCatalog } from '../../../../../compiler/surface/surfaceLookup';
import type { RegionalPlan } from '../../../../../compiler/world/regional';
import type { RecordRegistry } from '../../../../../project/stdlib/records';
import type { WorldBlockRef } from '../../../../../project/world/intent';
import { DEFAULT_ASHFOX_SETTINGS } from '../../../../../settings';
import { SRGB_BYTE_TO_LINEAR } from '../../../../../textures/colorSpace';
import type { GltfMaterial } from '../../contract';
import { buildSurfaceRegistry, sourceTable } from '../surfaceRegistry';
import type { SurfaceRegistry } from '../surfaceRegistry';
import { buildTerrainLayerIndex, type TerrainLayerIndex } from '../terrainLayers';
import { buildTerrainPbrMaterial } from '../terrainMaterial';
import { packSurfaceAtlas } from '../worldAtlasCustom';
import { buildChunkMediaArrays } from '../worldLeafTex';
import { buildTerrainAoLutPng } from '../worldTerrainAo';
import { appendWaterMaterialIndices, buildWaterMaterialSlots } from '../worldWaterLook';
import type { CellKind } from './cells';
import { CELL_FLAG } from './types';
import type { RegionalContext, RegionalGround, RegionalLayers, RegionalSurfaces } from './types';

/** Base colour, metal and roughness, normal and the contact ramp. */
const TERRAIN_TEXTURES = 4;
const TEXTURE_PATHS = [
  'textures/terrain_base.png',
  'textures/terrain_mr.png',
  'textures/terrain_normal.png',
  'textures/terrain_ao_lut.png',
] as const;

export interface RegionalTexture {
  readonly path: string;
  readonly bytes: Uint8Array;
}

interface SharedSurfaces {
  readonly layers: RegionalLayers;
  readonly ground: RegionalGround;
  readonly layerOf: (name: string) => number;
  readonly media: Pick<RegionalContext, 'materials' | 'images' | 'textures' | 'samplers'>;
  readonly files: readonly RegionalTexture[];
  /** Where each layer of the array sits in the sheets; the encoder cuts them by it. */
  readonly arrayIndex: TerrainLayerIndex;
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

/** The terrain material, bound to the layers of this world and to textures beside the tiles. */
const terrainMaterial = (catalog: SurfaceCatalog, registry: SurfaceRegistry): GltfMaterial => {
  const tilePx = DEFAULT_ASHFOX_SETTINGS.world.terrainTilePx;
  const { aoStrength } = DEFAULT_ASHFOX_SETTINGS.world;
  const material = buildTerrainPbrMaterial(
    catalog,
    aoStrength,
    true,
    undefined,
    TERRAIN_TEXTURES - 1,
    tilePx,
  );
  material.extras = {
    ...material.extras,
    ashfoxTerrainArray: {
      ...material.extras!.ashfoxTerrainArray!,
      ...registry.metadata,
      normalUri: `../${TEXTURE_PATHS[2]}`,
    },
  };
  const { cols, rows } = registry.spec;
  const pbr = material.pbrMetallicRoughness;
  for (const texture of [pbr.baseColorTexture, pbr.metallicRoughnessTexture]) {
    texture!.extensions = {
      KHR_texture_transform: {
        scale: [0, 0],
        offset: [0.5 / cols, 0.5 / rows],
      },
    };
  }
  return material;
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
  const materials: GltfMaterial[] = [terrainMaterial(catalog, registry)];
  const water = [{ bodyIndex: 0, hasSurface: true, hasCascade: false }];
  appendWaterMaterialIndices(materials, buildWaterMaterialSlots(undefined, false, [], water));
  const chunk = buildChunkMediaArrays(true);
  const atlas = packSurfaceAtlas(registry.records);
  const pngs = [
    atlas.baseColorPng,
    atlas.metallicRoughnessPng,
    atlas.normalPng!,
    buildTerrainAoLutPng(),
  ];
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
    media: {
      materials,
      images: chunk.images
        .slice(0, TERRAIN_TEXTURES)
        .map((image, at) => ({ ...image, uri: `../${TEXTURE_PATHS[at]}` })),
      textures: chunk.textures.slice(0, TERRAIN_TEXTURES),
      samplers: chunk.samplers,
    },
    files: TEXTURE_PATHS.map((path, at) => ({ path, bytes: pngs[at]!.bytes })),
    arrayIndex: buildTerrainLayerIndex(
      registry.spec.cols,
      registry.spec.rows,
      registry.spec.tilePx,
      registry.records.keys(),
    ),
  };
};
