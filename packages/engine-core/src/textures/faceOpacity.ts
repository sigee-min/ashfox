import type { CubeFace, ProjectDocument, TextureAsset } from '../model';
import { rasterizeTexture, type CanonicalTextureRaster } from './textureRecipe/raster';

const textureRasterForOpacity = (
  document: ProjectDocument,
  texture: TextureAsset,
): CanonicalTextureRaster | null => {
  if (
    texture.renderMode !== 'default' ||
    texture.sampling !== 'nearest' ||
    texture.raster === undefined
  ) {
    return null;
  }
  try {
    return rasterizeTexture(document, texture);
  } catch {
    return null;
  }
};

interface TextureOpacity {
  readonly raster: CanonicalTextureRaster | null;
  readonly regions: Map<string, boolean>;
}

type FaceRegion = readonly [left: number, top: number, right: number, bottom: number];

const faceRegion = (uv: CubeFace['uv'], width: number, height: number): FaceRegion | null => {
  if (uv === undefined || !uv.every(Number.isInteger)) return null;
  const left = Math.min(uv[0], uv[2]);
  const top = Math.min(uv[1], uv[3]);
  const right = Math.max(uv[0], uv[2]);
  const bottom = Math.max(uv[1], uv[3]);
  if (left < 0 || top < 0 || right > width || bottom > height || left === right || top === bottom) {
    return null;
  }
  return [left, top, right, bottom];
};

/** Return true when every texel in `[left, right) x [top, bottom)` has alpha 255. */
export const regionIsOpaque = (
  raster: CanonicalTextureRaster,
  [left, top, right, bottom]: FaceRegion,
): boolean => {
  for (let v = top; v < bottom; v += 1) {
    for (let u = left; u < right; u += 1) {
      if (raster.rgba.at((v * raster.width + u) * 4 + 3) !== 255) return false;
    }
  }
  return true;
};

/** Use the final composited alpha of every texel in the face's half-open UV bounds. */
export const createFaceOpacityCheck = (
  document: ProjectDocument,
): ((face: CubeFace) => boolean) => {
  const textures = new Map<TextureAsset, TextureOpacity>();
  return (face) => {
    if (!face.enabled || face.textureId === null || face.materialInstance !== undefined)
      return false;
    const texture = document.textures[face.textureId];
    if (texture === undefined) return false;
    const region = faceRegion(face.uv, texture.width, texture.height);
    if (region === null) return false;
    let opacity = textures.get(texture);
    if (opacity === undefined) {
      opacity = { raster: textureRasterForOpacity(document, texture), regions: new Map() };
      textures.set(texture, opacity);
    }
    if (opacity.raster === null) return false;
    const key = region.join(',');
    const cached = opacity.regions.get(key);
    if (cached !== undefined) return cached;
    const opaque = regionIsOpaque(opacity.raster, region);
    opacity.regions.set(key, opaque);
    return opaque;
  };
};
