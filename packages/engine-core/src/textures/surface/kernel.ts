import { bakeLeafCluster } from './leafCluster';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import type { ProceduralTileSize } from '../procedural/contract';
import { bakeProceduralSurface } from '../procedural/noise';
import { type Texture, surfaceSampler } from './surfaceField';

export const bakeSurfaceTexture = (
  recipe: Texture,
  size: ProceduralTileSize,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  heightScale = 1,
) =>
  'shape' in recipe
    ? bakeLeafCluster(recipe, size)
    : bakeProceduralSurface(
        size,
        recipe.metallic,
        'surface',
        recipe.relief * heightScale,
        surfaceSampler(recipe, blocks),
      );
