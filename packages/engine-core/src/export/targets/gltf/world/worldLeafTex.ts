import { resolvePackedAtlasFilter } from '../../../../model/textureFilter';
import type { GltfImage, GltfSampler, GltfTexture } from '../contract';
export {
  LEAF_SPECIES_IDS,
  type LeafBlockSpecies,
} from '../../../../compiler/structure/tiles/treeBlocks';
export const TERRAIN_TEXTURE_URIS = [
  ['terrain_base', 'textures/terrain_base.png'],
  ['terrain_mr', 'textures/terrain_mr.png'],
  ['terrain_normal', 'textures/terrain_normal.png'],
  ['terrain_ao_lut', 'textures/terrain_ao_lut.png'],
  ['flora_base', 'textures/flora_base.png'],
] as const;

const samplerForChunkTex = (name: string): number => {
  if (name === 'terrain_ao_lut') return 2;
  if (name === 'flora_base') return 1;
  return 0;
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
  textures.push({ source: 0, sampler: 3, name: 'terrain_cutout' });
  if (water) {
    images.push(water.image);
    textures.push(water.texture);
    samplers.push(water.sampler);
  }
  return { images, textures, samplers };
};
