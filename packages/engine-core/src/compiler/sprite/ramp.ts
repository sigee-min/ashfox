import type { SpriteMaterial } from '../../project/sprite/contract';
import { type RampLut, LUT_STEPS, buildRampLut, materialRamp } from './rampLut';

export const sampleRampLut = (lut: RampLut, tone: number): readonly [number, number, number] => {
  const clamped = tone < 0 ? 0 : tone > 4 ? 4 : tone;
  const pos = (clamped / 4) * LUT_STEPS;
  const i0 = Math.min(LUT_STEPS - 1, Math.floor(pos));
  const f = pos - i0;
  const o0 = i0 * 3;
  const o1 = (i0 + 1) * 3;
  return [
    lut.rgb[o0]! + (lut.rgb[o1]! - lut.rgb[o0]!) * f,
    lut.rgb[o0 + 1]! + (lut.rgb[o1 + 1]! - lut.rgb[o0 + 1]!) * f,
    lut.rgb[o0 + 2]! + (lut.rgb[o1 + 2]! - lut.rgb[o0 + 2]!) * f,
  ];
};

export const buildMaterialRamps = (
  materials: readonly SpriteMaterial[],
): ReadonlyMap<string, RampLut> => {
  const map = new Map<string, RampLut>();
  for (const m of materials) map.set(m.id, buildRampLut(materialRamp(m)));
  return map;
};
