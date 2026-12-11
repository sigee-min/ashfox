import assert from 'node:assert/strict';
import { analyzeSpriteRaster } from '../../src/audit/sprite/stats';
import { rasterizeTextureSpec } from '../../src/textures/textureRecipe/raster';

// Dark crimson pixels straddle OKLCH hue 0 (#5a0040 ~345deg, #600010 ~22deg); their
// circular mean is ~3deg. A linear mean (~183deg) would report a fake ~160deg shift
// against the light coral (#ff6060 ~24deg).
const raster = rasterizeTextureSpec(8, 8, {
  background: '#000000',
  backgroundAlpha: 0,
  canvasDetails: [
    { id: 'light', color: '#ff6060', alpha: 255, x: 0, y: 0, width: 8, height: 4 },
    { id: 'dark-a', color: '#5a0040', alpha: 255, x: 0, y: 4, width: 4, height: 4 },
    { id: 'dark-b', color: '#600010', alpha: 255, x: 4, y: 4, width: 4, height: 4 },
  ],
});
const stats = analyzeSpriteRaster(raster.rgba.copy(), raster.width, raster.height);
assert.ok(
  stats.hueShiftDegrees > 10 && stats.hueShiftDegrees < 30,
  `hue shift must use the circular mean, got ${stats.hueShiftDegrees}`,
);
