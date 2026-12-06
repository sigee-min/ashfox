import { decodeBase64Bytes } from '@ashfox/internal-contracts';
import type { TexturePbrMapRaster } from '../model/texture';
import { encodeCanonicalPng } from './textureRecipe/png';
import { createCanonicalTextureRaster } from './textureRecipe/raster';

/** Encode a canonical PBR map raster deterministically to PNG bytes. */
const encodePbrMapPngBytes = (raster: TexturePbrMapRaster): Uint8Array =>
  encodeCanonicalPng(createCanonicalTextureRaster(raster.width, raster.height, raster.rgba));

/** Resolve PNG bytes from a binary PBR raster first, falling back to base64 only for legacy fixtures. */
export const resolvePbrMapPngBytes = (
  raster: TexturePbrMapRaster | undefined,
  base64: string | undefined,
): Uint8Array | undefined => {
  if (raster) return encodePbrMapPngBytes(raster);
  return base64 ? decodeBase64Bytes(base64) : undefined;
};
