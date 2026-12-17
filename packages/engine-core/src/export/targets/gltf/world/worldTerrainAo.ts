import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { createLazyValue } from '../../../../lazy';
import type { WorldAtlasPng } from './worldAtlasCustom';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { isWetColumn, lodColumnCentre, sampleVoxelColumnWater } from './worldColumns';

interface AoColumnSample {
  readonly height: number;
  readonly waterTop: number;
  readonly wet: boolean;
}

const LUT_WIDTH = 16;
const LUT_HEIGHT = 4;

const getTerrainAoLutPng = createLazyValue<WorldAtlasPng>(() => {
  const rgba = new Uint8Array(LUT_WIDTH * LUT_HEIGHT * 4);
  for (let y = 0; y < LUT_HEIGHT; y += 1) {
    for (let x = 0; x < LUT_WIDTH; x += 1) {
      const v = Math.round((x / (LUT_WIDTH - 1)) * 255);
      rgba.set([v, v, v, 255], (y * LUT_WIDTH + x) * 4);
    }
  }
  return {
    bytes: encodeCanonicalPng(createCanonicalTextureRaster(LUT_WIDTH, LUT_HEIGHT, rgba)),
    ownership: 'retained',
  };
});

/** Shared 16x4 monotonic linear ramp LUT PNG for glTF 2.0 `occlusionTexture` (0 -> 255). */
export const buildTerrainAoLutPng = (): WorldAtlasPng => getTerrainAoLutPng();

const aoToLutU = (ao: number): number => (0.5 + clamp01(ao) * (LUT_WIDTH - 1)) / LUT_WIDTH;

// Multiplication by 257 expands an 8-bit layer to UNORM16. Its inverse
// modulo 65536 is -255, so larger draft indices also round-trip before
// the bundle assigns the final 0..254 layers.
export const decodeDraftSurface = (v: number) => (Math.round(v * 65535) * -255) & 65535;

/** Builds a 4-corner `TEXCOORD_1` tuple (`x = AO LUT U`, `y = Texture2DArray layer / 255`). */
export const aoQuadUv1 = (
  ao0: number,
  ao1 = ao0,
  ao2 = ao0,
  ao3 = ao0,
  layer = 0,
): readonly [number, number, number, number, number, number, number, number] => {
  if (!Number.isInteger(layer) || layer < 0 || layer >= 65535)
    throw new RangeError('Invalid terrain surface layer ' + layer);
  const layerV = ((layer * 257) & 65535) / 65535;
  return [
    aoToLutU(ao0),
    layerV,
    aoToLutU(ao1),
    layerV,
    aoToLutU(ao2),
    layerV,
    aoToLutU(ao3),
    layerV,
  ];
};

const DRY_OUT_OF_WORLD: AoColumnSample = {
  height: -Infinity,
  waterTop: -1e6,
  wet: false,
};

/** Samples a column in world space, returning `DRY_OUT_OF_WORLD` outside the world bounds. */
export const sampleAoColumn = (
  product: WorldProduct,
  wx: number,
  wz: number,
  stepM: number,
): AoColumnSample => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  if (wx < -half || wx >= half || wz < -half || wz >= half) return DRY_OUT_OF_WORLD;
  const cx = lodColumnCentre(hf, wx, stepM);
  const cz = lodColumnCentre(hf, wz, stepM);
  const col = sampleVoxelColumnWater(product, cx, cz);
  return {
    height: col.height,
    waterTop: col.waterLevel,
    wet: isWetColumn(col.height, col.waterLevel),
  };
};
