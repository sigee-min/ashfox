import { createLazyValue } from '../../../../lazy';
import type { WorldAtlasPng } from './atlasPng';
import { resolvePackedAtlasFilter } from '../../../../model/textureFilter';
import {
  LEAF_ATLAS_COLS,
  LEAF_ATLAS_H,
  LEAF_ATLAS_W,
  LEAF_SPECIES_IDS,
  LEAF_TILE_PX,
  buildLeafBlockAtlas,
  type LeafBlockSpecies,
} from '../../../../textures/procedural/leafBlockAtlas';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import type { GltfImage, GltfSampler, GltfTexture } from '../contract';

export type { LeafBlockSpecies };
export { LEAF_SPECIES_IDS };

const getLeafAtlasPng = createLazyValue<WorldAtlasPng>(() => {
  const atlas = buildLeafBlockAtlas();
  return {
    bytes: encodeCanonicalPng(createCanonicalTextureRaster(atlas.width, atlas.height, atlas.rgba)),
    ownership: 'retained',
  };
});

/** Cached 64x64 (4x4 of 16x16) pixel-art cutout leaf block atlas PNG (`chunks/textures/leaf_base.png`). */
export const buildLeafAtlasPng = (): WorldAtlasPng => getLeafAtlasPng();

const UV_EPS_U = 0.05 / LEAF_ATLAS_W;
const UV_EPS_V = 0.05 / LEAF_ATLAS_H;

const tileUvRect = (slot: number): readonly [number, number, number, number] => {
  const col = slot % LEAF_ATLAS_COLS;
  const row = Math.floor(slot / LEAF_ATLAS_COLS);
  const x0 = col * LEAF_TILE_PX;
  const y0 = row * LEAF_TILE_PX;
  return [
    x0 / LEAF_ATLAS_W + UV_EPS_U,
    y0 / LEAF_ATLAS_H + UV_EPS_V,
    (x0 + LEAF_TILE_PX) / LEAF_ATLAS_W - UV_EPS_U,
    (y0 + LEAF_TILE_PX) / LEAF_ATLAS_H - UV_EPS_V,
  ];
};

export const LEAF_SPECIES_UV_RECTS: Readonly<
  Record<LeafBlockSpecies, readonly [number, number, number, number]>
> = Object.fromEntries(LEAF_SPECIES_IDS.map((sp, i) => [sp, tileUvRect(i)])) as Readonly<
  Record<LeafBlockSpecies, readonly [number, number, number, number]>
>;

/** Inner UV rect `[u0, v0, u1, v1]` for one 16x16 species tile in `leaf_base.png`. */
export const leafSpeciesUvRect = (
  species: LeafBlockSpecies,
): readonly [number, number, number, number] => LEAF_SPECIES_UV_RECTS[species];

/** Shared terrain + flora + 16x16 cutout leaf atlas URIs per world bundle, in chunk image order. */
export const TERRAIN_TEXTURE_URIS = [
  ['terrain_base', 'textures/terrain_base.png'],
  ['terrain_mr', 'textures/terrain_mr.png'],
  ['terrain_normal', 'textures/terrain_normal.png'],
  ['terrain_ao_lut', 'textures/terrain_ao_lut.png'],
  ['flora_base', 'textures/flora_base.png'],
  ['leaf_base', 'textures/leaf_base.png'],
] as const;

const samplerForChunkTex = (name: string): number => {
  if (name === 'terrain_ao_lut') return 2;
  if (name === 'flora_base') return 1;
  return name === 'leaf_base' ? 3 : 0;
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
    : TERRAIN_TEXTURE_URIS.filter(([name]) => name !== 'terrain_normal');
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
  // 0: packed terrain/prop sheets (bilinear within a tile, no cross-tile mips), 1: ground flora (nearest mag + mip), 2: AO LUT (linear clamp),
  // 3: 16x16 pixel-art cutout leaf block sheet (strict NEAREST/NEAREST clamp for razor-sharp pores).
  const samplers: GltfSampler[] = [
    { ...resolvePackedAtlasFilter('linear'), wrapS: 33071, wrapT: 33071 },
    { magFilter: 9728, minFilter: 9986, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
    { magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 },
  ];
  if (water) {
    images.push(water.image);
    textures.push(water.texture);
    samplers.push(water.sampler);
  }
  return { images, textures, samplers };
};
