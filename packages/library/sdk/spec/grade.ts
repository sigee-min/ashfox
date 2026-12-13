/** Shared scalar kernel. The native shader emitters project the arithmetic
 * between markers. All inputs and outputs are linear, with EV applied by the
 * caller and one sRGB conversion owned by the presentation target. */
export interface GradeRgb {
  r: number;
  g: number;
  b: number;
}

export function neutralGrade(
  inputColor: GradeRgb,
  cool: GradeRgb,
  warm: GradeRgb,
  saturation: number,
  contrast: number,
  result: GradeRgb,
): void {
  // @ashfox:grade-start
  // Khronos PBR Neutral (start compression 0.8 - 0.04, desaturation 0.15).
  const low = Math.min(inputColor.r, Math.min(inputColor.g, inputColor.b));
  const toe = low < 0.08 ? low - 6.25 * low * low : 0.04;
  const peak = Math.max(inputColor.r, Math.max(inputColor.g, inputColor.b)) - toe;
  const shoulder = peak < 0.76 ? peak : 1.0 - 0.0576 / (peak - 0.52);
  const retained = 1.0 / (1.0 + 0.15 * (peak - shoulder));
  const scale = peak > 0.0 ? (retained * shoulder) / peak : 0.0;
  const white = shoulder * (1.0 - retained);
  const nr = (inputColor.r - toe) * scale + white;
  const ng = (inputColor.g - toe) * scale + white;
  const nb = (inputColor.b - toe) * scale + white;
  const blend = nr * 0.2126 + ng * 0.7152 + nb * 0.0722;
  const r = nr * (cool.r + (warm.r - cool.r) * blend);
  const g = ng * (cool.g + (warm.g - cool.g) * blend);
  const b = nb * (cool.b + (warm.b - cool.b) * blend);
  const y = r * 0.2126 + g * 0.7152 + b * 0.0722;
  // Pivot around diffuse middle gray. Roll excess highlights off smoothly.
  const power = y > 0.0 ? 0.18 * Math.pow(y / 0.18, Math.max(contrast, 0.001)) : 0.0;
  const target = power > 0.9 && contrast > 1.0 ? 1.0 - 0.01 / (power - 0.8) : Math.min(power, 1.0);
  const gain = y > 0.0 ? target / y : 0.0;
  const dr = (r - y) * gain * saturation;
  const dg = (g - y) * gain * saturation;
  const db = (b - y) * gain * saturation;
  // Compress along a constant-luminance ray just inside both gamut faces.
  const down = -Math.min(dr, Math.min(dg, db));
  const up = Math.max(dr, Math.max(dg, db));
  const lower = down > target * 0.99 ? (target * 0.99) / down : 1.0;
  const upper = up > (1.0 - target) * 0.99 ? ((1.0 - target) * 0.99) / up : 1.0;
  const chroma = Math.min(lower, upper);
  result.r = target + dr * chroma;
  result.g = target + dg * chroma;
  result.b = target + db * chroma;
  // @ashfox:grade-end
}

function linearTint(channel: number): number {
  // @ashfox:linear-start
  const v = channel / 255.0;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  // @ashfox:linear-end
}
export function gradeTint(rgb: GradeRgb, result: GradeRgb): void {
  // @ashfox:tint-start
  const r = linearTint(rgb.r);
  const g = linearTint(rgb.g);
  const b = linearTint(rgb.b);
  const weight = 0.35 / Math.max(0.2126 * r + 0.7152 * g + 0.0722 * b, 0.001);
  result.r = 0.65 + r * weight;
  result.g = 0.65 + g * weight;
  result.b = 0.65 + b * weight;
  // @ashfox:tint-end
}
