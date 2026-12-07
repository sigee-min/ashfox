import { createLazyValue } from '../../../../lazy';
import {
  SHOOT_ATLAS_SIZE,
  SHOOT_QUADRANT_GUTTER,
  SHOOT_QUADRANT_SIZE,
  buildBotanicalShootAtlas,
  type ShootSpecies,
} from '../../../../textures/procedural/shootAtlas';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import type { GltfImage, GltfSampler, GltfTexture } from '../contract';

interface ShootAtlasPngs {
  readonly baseColorPng: Uint8Array;
  readonly metallicRoughnessPng: Uint8Array;
  readonly normalPng: Uint8Array;
}

const getShootAtlasPngs = createLazyValue<ShootAtlasPngs>(() => {
  const atlas = buildBotanicalShootAtlas();
  return {
    baseColorPng: encodeCanonicalPng(
      createCanonicalTextureRaster(atlas.width, atlas.height, atlas.baseRgba),
    ),
    metallicRoughnessPng: encodeCanonicalPng(
      createCanonicalTextureRaster(atlas.width, atlas.height, atlas.ormhRgba),
    ),
    normalPng: encodeCanonicalPng(
      createCanonicalTextureRaster(atlas.width, atlas.height, atlas.normalRgba),
    ),
  };
});

/** Cached 512x512 PBR PNGs (`shoot_base`, `shoot_mr`, `shoot_normal`) for `world_leaf_block`. */
export const buildShootAtlasPngs = (): ShootAtlasPngs => getShootAtlasPngs();

const quadUv = (qx: number, qy: number): readonly [number, number, number, number] => [
  (qx + SHOOT_QUADRANT_GUTTER) / SHOOT_ATLAS_SIZE,
  (qy + SHOOT_QUADRANT_GUTTER) / SHOOT_ATLAS_SIZE,
  (qx + SHOOT_QUADRANT_SIZE - SHOOT_QUADRANT_GUTTER) / SHOOT_ATLAS_SIZE,
  (qy + SHOOT_QUADRANT_SIZE - SHOOT_QUADRANT_GUTTER) / SHOOT_ATLAS_SIZE,
];

export const SHOOT_QUADRANT_UV_RECTS: Readonly<
  Record<ShootSpecies, readonly [number, number, number, number]>
> = {
  oak: quadUv(0, 0),
  birch: quadUv(SHOOT_QUADRANT_SIZE, 0),
  conifer: quadUv(0, SHOOT_QUADRANT_SIZE),
  boxwood: quadUv(SHOOT_QUADRANT_SIZE, SHOOT_QUADRANT_SIZE),
};

/** Gutter-padded inner UV rect `[u0, v0, u1, v1]` for one species quadrant in `shoot_base.png`. */
export const shootQuadrantUvRect = (
  species: ShootSpecies,
): readonly [number, number, number, number] => SHOOT_QUADRANT_UV_RECTS[species];

/** Shared terrain + 512px botanical shoot atlas URIs per world bundle, in chunk image order. */
export const TERRAIN_TEXTURE_URIS = [
  ['terrain_base', 'textures/terrain_base.png'],
  ['terrain_mr', 'textures/terrain_mr.png'],
  ['terrain_normal', 'textures/terrain_normal.png'],
  ['terrain_ao_lut', 'textures/terrain_ao_lut.png'],
  ['flora_base', 'textures/flora_base.png'],
  ['shoot_base', 'textures/shoot_base.png'],
  ['shoot_mr', 'textures/shoot_mr.png'],
  ['shoot_normal', 'textures/shoot_normal.png'],
] as const;

/** Dedicated 512x512 2x2 botanical shoot atlas texture indices (`world_leaf_block`). */
export const CHUNK_SHOOT_TEXTURE_INDICES = {
  baseColor: 5,
  metallicRoughness: 6,
  normal: 7,
} as const;

const samplerForChunkTex = (name: string): number => {
  if (name === 'terrain_ao_lut') return 2;
  if (name === 'flora_base') return 1;
  return name.startsWith('shoot_') ? 3 : 0;
};

interface WaterMediaSlot {
  readonly image: GltfImage;
  readonly texture: GltfTexture;
  readonly sampler: GltfSampler;
}

/** Builds glTF `images`, `textures`, and `samplers` arrays for a terrain/foliage chunk GLB. */
export const buildChunkMediaArrays = (water: WaterMediaSlot | null, includeNormal = true) => {
  const entries = includeNormal
    ? TERRAIN_TEXTURE_URIS
    : TERRAIN_TEXTURE_URIS.filter(
        ([name]) => name !== 'terrain_normal' && !name.startsWith('shoot_'),
      );
  const images: GltfImage[] = entries.map(([name, uri]) => ({
    uri,
    mimeType: 'image/png' as const,
    name,
  }));
  const textures: GltfTexture[] = entries.map(([name], source) => ({
    sampler: samplerForChunkTex(name),
    source,
    name,
  }));
  const samplers: GltfSampler[] = [
    { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 },
    { magFilter: 9728, minFilter: 9986, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
  ];
  if (includeNormal) {
    samplers.push({ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 });
  }
  if (water) {
    images.push(water.image);
    textures.push(water.texture);
    samplers.push(water.sampler);
  }
  return { images, textures, samplers };
};
