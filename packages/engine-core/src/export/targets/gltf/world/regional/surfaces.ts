/**
 * The shared texture array of a world and the materials of its tiles: one set of layers, chosen
 * from every surface the world can show, so that all tiles bind the same textures.
 */
import { DEFAULT_ASHFOX_SETTINGS } from '../../../../../settings';
import { SRGB_BYTE_TO_LINEAR } from '../../../../../textures/colorSpace';
import type { GltfMaterial } from '../../contract';
import { buildSurfaceRegistry, sourceTable } from '../surfaceRegistry';
import type { SurfaceRegistry } from '../surfaceRegistry';
import { buildTerrainPbrMaterial } from '../terrainMaterial';
import { packSurfaceAtlas } from '../worldAtlasCustom';
import { buildChunkMediaArrays } from '../worldLeafTex';
import { buildTerrainAoLutPng } from '../worldTerrainAo';
import { appendWaterMaterialIndices, buildWaterMaterialSlots } from '../worldWaterLook';
import type { CellKind } from './cells';
import { CELL_FLAG } from './types';
import type { RegionalContext, RegionalLayers, RegionalSurfaces } from './types';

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
  readonly layerOf: (name: string) => number;
  readonly media: Pick<RegionalContext, 'materials' | 'images' | 'textures' | 'samplers'>;
  readonly files: readonly RegionalTexture[];
  /** The cell kind of each ground layer. */
  readonly kinds: readonly CellKind[];
}

const namedSurfaces = (surfaces: RegionalSurfaces): string[] => [
  surfaces.top,
  surfaces.soil,
  surfaces.rock,
  surfaces.bed,
  surfaces.walk,
  surfaces.road,
  surfaces.bridge,
  surfaces.foliage,
  surfaces.lamp,
  ...Object.values(surfaces.paving).flat(),
];

/** The terrain material, bound to the layers of this world and to textures beside the tiles. */
const terrainMaterial = (surfaces: RegionalSurfaces, registry: SurfaceRegistry): GltfMaterial => {
  const tilePx = DEFAULT_ASHFOX_SETTINGS.world.terrainTilePx;
  const { aoStrength } = DEFAULT_ASHFOX_SETTINGS.world;
  const material = buildTerrainPbrMaterial(
    surfaces.catalog,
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
  surfaces: RegionalSurfaces,
  others: Iterable<string>,
): SharedSurfaces => {
  const { catalog } = surfaces;
  const registry = buildSurfaceRegistry(
    catalog,
    [...namedSurfaces(surfaces), ...others],
    DEFAULT_ASHFOX_SETTINGS.world.terrainTilePx,
  );
  const table = sourceTable(catalog);
  const layerOf = (name: string): number => registry.remap(table.index(name));
  const materials: GltfMaterial[] = [terrainMaterial(surfaces, registry)];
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
  return {
    layerOf,
    kinds,
    layers: {
      top: layerOf(surfaces.top),
      soil: layerOf(surfaces.soil),
      rock: layerOf(surfaces.rock),
      bed: layerOf(surfaces.bed),
      walk: layerOf(surfaces.walk),
      road: layerOf(surfaces.road),
      bridge: layerOf(surfaces.bridge),
      foliage: layerOf(surfaces.foliage),
      lamp: layerOf(surfaces.lamp),
      paving: Object.fromEntries(
        Object.entries(surfaces.paving).map(([id, names]) => [id, names.map(layerOf)]),
      ),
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
  };
};
