import type { SurfaceTilePx } from '../../../../library/sdk/spec/surface';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import { bakePbrSurfaceTile } from './pbrPack';
import type { Texture } from './surfaceField';

export const bakeSurfaceTexture = (
  recipe: Texture,
  size: SurfaceTilePx,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  heightScale = 1,
  surfaceMaterial?: string,
  masonryCap = false,
) => bakePbrSurfaceTile(recipe, size, blocks, heightScale, surfaceMaterial, masonryCap);
