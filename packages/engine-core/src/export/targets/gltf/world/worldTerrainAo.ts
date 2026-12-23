import { clamp01 } from '@ashfox/internal-contracts';
import { createLazyValue } from '../../../../lazy';
import { REGIONAL_CONTACT_AO } from '../../../../../../../packages/library/sdk/spec/regionalIndex';
import type { WorldAtlasPng } from './worldAtlasCustom';
import { encodeAtlasPng } from '../material/atlasPack';

const LUT_WIDTH = REGIONAL_CONTACT_AO.texels;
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
    bytes: encodeAtlasPng(LUT_WIDTH, LUT_HEIGHT, rgba),
    ownership: 'retained',
  };
});

/** Shared 16x4 monotonic linear ramp LUT PNG for glTF 2.0 `occlusionTexture` (0 -> 255). */
export const buildTerrainAoLutPng = (): WorldAtlasPng => getTerrainAoLutPng();

const aoToLutU = (ao: number): number => (0.5 + clamp01(ao) * (LUT_WIDTH - 1)) / LUT_WIDTH;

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
