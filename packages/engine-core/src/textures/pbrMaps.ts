import type { TexturePbrMapRaster } from '../model/texture';
import { encodeCanonicalPng } from './textureRecipe/png';
import { createCanonicalTextureRaster } from './textureRecipe/raster';

/** Encode a canonical binary PBR map raster deterministically to PNG bytes. */
export const resolvePbrMapPngBytes = (
  raster: TexturePbrMapRaster | undefined,
): Uint8Array | undefined =>
  raster
    ? encodeCanonicalPng(createCanonicalTextureRaster(raster.width, raster.height, raster.rgba))
    : undefined;
