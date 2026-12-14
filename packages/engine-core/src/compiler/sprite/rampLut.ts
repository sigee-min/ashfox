import type { SpriteMaterial } from '../../project/sprite/contract';
import { hexToRgb01, mixOklabHex } from '../../textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../textures/paletteRamp';

type FiveToneRamp = readonly [string, string, string, string, string];

export const LUT_STEPS = 64;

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
