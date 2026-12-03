import type { TextureAsset } from './texture';

/** WebGL/glTF filter codes; the minification filters include the mipmapped variants. */
export type TextureMagFilter = 9728 | 9729;
export type TextureMinFilter = 9728 | 9729 | 9984 | 9987;

export interface TextureFilter {
  readonly magFilter: TextureMagFilter;
  readonly minFilter: TextureMinFilter;
}

/**
 * Binary cutouts (transparent background) keep a single level so downsampling cannot erode
 * their alpha edges, and packed tile atlases keep one because their 2px gutters bleed
 * neighbouring tiles together from mip level 2; every other texture minifies through a mip chain.
 */
const textureUsesMipmaps = (texture: Pick<TextureAsset, 'raster' | 'packedAtlas'>): boolean =>
  texture.packedAtlas !== true && texture.raster?.backgroundAlpha !== 0;

/** Single filter authority shared by glTF samplers and the Three.js preview. */
export const resolveTextureFilter = (
  sampling: TextureAsset['sampling'],
  mipmaps: boolean,
): TextureFilter => {
  const nearest = sampling === 'nearest';
  const minFilter = mipmaps ? (nearest ? 9984 : 9987) : nearest ? 9728 : 9729;
  return { magFilter: nearest ? 9728 : 9729, minFilter };
};

/** Resolves the filter pair for a texture asset. */
export const resolveAssetTextureFilter = (
  texture: Pick<TextureAsset, 'sampling' | 'raster' | 'packedAtlas'>,
): TextureFilter => resolveTextureFilter(texture.sampling, textureUsesMipmaps(texture));

/** Filter pair for a packed multi-tile atlas (mega, world terrain): single-level until gutters are mip-safe. */
export const resolvePackedAtlasFilter = (sampling: TextureAsset['sampling']): TextureFilter =>
  resolveTextureFilter(sampling, false);

const NEAREST_MIN: readonly number[] = [9728, 9984];
const LINEAR_MIN: readonly number[] = [9729, 9987];

/**
 * Reads a glTF sampler pair back into the filter authority. A missing magFilter is linear and a
 * missing minFilter is the single-level filter of the same family; mixed or unknown codes
 * (e.g. 9985/9986) are not classified.
 */
export const readGltfTextureFilter = (
  magFilter: number | undefined,
  minFilter: number | undefined,
): TextureFilter | null => {
  const mag = magFilter ?? 9729;
  if (mag !== 9728 && mag !== 9729) return null;
  const family = mag === 9728 ? NEAREST_MIN : LINEAR_MIN;
  const min = minFilter ?? mag;
  if (!family.includes(min)) return null;
  return { magFilter: mag, minFilter: min as TextureMinFilter };
};

/** Sampling family of a filter pair, keyed by its magnification filter. */
export const textureFilterSampling = (filter: TextureFilter): TextureAsset['sampling'] =>
  filter.magFilter === 9728 ? 'nearest' : 'linear';
