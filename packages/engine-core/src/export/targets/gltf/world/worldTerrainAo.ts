import { clamp01 } from '@ashfox/internal-contracts';
import { REGIONAL_CONTACT_AO } from '../../../../../../../packages/library/sdk/spec/regionalIndex';

const LUT_WIDTH = REGIONAL_CONTACT_AO.texels;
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
