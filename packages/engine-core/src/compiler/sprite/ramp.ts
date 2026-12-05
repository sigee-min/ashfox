import type { SpriteMaterial } from '../../project/sprite/contract';
import {
  expandRampFive,
  generateHueShiftedRamp,
  hexToRgb01,
  mixOklabHex,
} from '../../textures/oklch';

type FiveToneRamp = readonly [string, string, string, string, string];

const LUT_STEPS = 64;

/** Precomputed 65-entry OKLab-interpolated RGB table for fast continuous 2D material shading. */
export interface RampLut {
  readonly stops: FiveToneRamp;
  readonly rgb: Uint8Array;
}

/** Build the 5-stop ramp (shared OKLab expansion) for a Sprite material. */
export const materialRamp = (material: SpriteMaterial): FiveToneRamp => {
  if (material.ramp.mode === 'explicit') {
    const c = material.ramp.colors;
    return c.length === 5 ? c : expandRampFive(c);
  }
  return expandRampFive(generateHueShiftedRamp(material.ramp.base, material.ramp.preset));
};

export const buildRampLut = (stops: FiveToneRamp): RampLut => {
  const rgb = new Uint8Array((LUT_STEPS + 1) * 3);
  for (let i = 0; i <= LUT_STEPS; i += 1) {
    const t4 = (i / LUT_STEPS) * 4;
    const seg = Math.min(3, Math.floor(t4));
    const frac = t4 - seg;
    const hex = frac <= 0 ? stops[seg]! : mixOklabHex(stops[seg]!, stops[seg + 1]!, frac);
    const [r, g, b] = hexToRgb01(hex);
    rgb[i * 3] = Math.round(r * 255);
    rgb[i * 3 + 1] = Math.round(g * 255);
    rgb[i * 3 + 2] = Math.round(b * 255);
  }
  return { stops, rgb };
};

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
