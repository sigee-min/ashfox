import { clamp01, lerp, smoothstep } from '@ashfox/internal-contracts';
import {
  DRY_ROUGHNESS_MAX,
  DRY_ROUGHNESS_MIN,
  bindMaterialProfile,
  calibrateMicroRoughness,
  quantizeRgb,
  microSignalHeightDelta,
  microWear,
  mineralAggregate,
  sampleMicroRelief,
  sampleRamp,
  shiftRgbWarmth,
  type MaterialContext,
  type MaterialSample,
} from './shared';

export interface Geometry {
  readonly elevation: number;
  readonly face?: number;
  readonly floor?: number;
  readonly slope?: number;
  readonly unit?: number;
  readonly grain?: number;
  /** Signed distance from the nominal joint and chamfer width in texels. */
  readonly edge?: number;
  readonly metal?: number;
  /** Signed coverage of grain, ridges or inclusions relative to the face. */
  readonly detail?: number;
  readonly bevel?: number;
}

interface Response {
  readonly aggregate: number;
  readonly wear: number;
  readonly rise: number;
  readonly joint: number;
  readonly variation: number;
  readonly flat?: boolean;
  readonly detailGain: number;
  readonly contrast?: number;
}

export const natural: Response = {
  aggregate: 0,
  wear: 0,
  rise: 0,
  joint: 1,
  detailGain: 0.24,
  variation: 0,
};
export const masonry: Response = {
  aggregate: 1,
  wear: 1,
  rise: 0.34,
  joint: 0.68,
  detailGain: 0.12,
  variation: 0.055,
};

// Distances are in texels. Integrate the linear chamfer over the pixel footprint
// so even a bevel narrower than a texel retains its authored area.
const chamferIntegral = (x: number, width: number) =>
  x <= 0 ? 0 : x < width ? (x * x) / (2 * width) : x - width / 2;

export const compose = (
  ctx: MaterialContext,
  c4: boolean,
  response: Response,
  geometry: (u: number, v: number) => Geometry,
) => {
  const { colors, quantizeSteps, seed, size } = ctx;
  const { profile } = ctx;
  // A smoother finish exposes less of the aggregate and deepens the face colour.
  const stone = bindMaterialProfile('wall_stone');
  const polish =
    response.aggregate *
    (1 -
      profile.relief.rmsHeightM / stone.relief.rmsHeightM +
      0.25 * (stone.roughness - profile.roughness));
  const grainScale = 1 - polish * 0.38;

  const joint = colors[0]!;
  return (u: number, v: number, delta = 0): MaterialSample => {
    const g = geometry(u, v);
    const micro = response.flat ? 0 : sampleMicroRelief(u, v, seed, size, profile, c4);
    const relief = microSignalHeightDelta(micro, profile, ctx.reliefDepthM);
    const aggregate =
      response.aggregate &&
      mineralAggregate(u, v, seed + 239, size, c4) * grainScale * response.aggregate;
    const wear =
      response.wear && microWear(u, v, seed + 281, size, c4) * grainScale * response.wear;
    let face = g.face ?? 1;
    let slope = g.slope ?? 0;
    if (g.edge !== undefined) {
      const chips = smoothstep(0.36, 0.78, wear) * 1.1;
      const d = g.edge - aggregate * 0.62 - chips;
      face *= clamp01(d + 0.5);
      const width = g.bevel!;
      slope = chamferIntegral(d + 0.5, width) - chamferIntegral(d - 0.5, width);
    }
    const unit = g.unit ?? 0;
    const rim = 4 * slope * (1 - slope);
    const reliefFace =
      g.elevation + slope * response.rise + unit * 0.05 + aggregate * 0.075 + wear * 0.065 + relief;
    const height = clamp01(
      lerp((g.floor ?? 0.055) + relief * 0.5, Math.min(0.945, reliefFace), face) + delta,
    );
    const tone = sampleRamp(
      colors,
      clamp01(
        0.5 +
          (g.detail ?? 0) * response.detailGain +
          (slope - 0.5) * response.rise * 0.45 +
          unit * response.variation +
          aggregate * 0.1 +
          wear * 0.06 +
          delta * 0.35,
      ),
      quantizeSteps,
    );
    const value =
      1 -
      polish * 0.065 +
      (response.contrast ?? 0) * (g.detail ?? 0) +
      unit * 0.055 +
      aggregate * 0.04 +
      wear * 0.03 +
      delta * 0.3 +
      rim * 0.04;
    const rgb = shiftRgbWarmth(tone, (g.grain ?? 0) * 0.14, value);
    const grout = (1 - face) * response.joint;
    const mortar = 1 + 0.045 * aggregate + 0.03 * wear + delta * 0.25;
    const metal = g.metal ?? 0;
    const color = quantizeRgb(
      [
        lerp(lerp(rgb[0], joint[0] * mortar, grout), 0.075, metal),
        lerp(lerp(rgb[1], joint[1] * mortar, grout), 0.08, metal),
        lerp(lerp(rgb[2], joint[2] * mortar, grout), 0.09, metal),
      ],
      quantizeSteps,
    );
    const rough = calibrateMicroRoughness(
      profile,
      micro,
      -polish * 0.035 - delta * 0.05 - unit * 0.028 - wear * 0.02 + (0.25 - rim) * 0.025,
    );
    return {
      height,
      rgb: color,
      roughness: lerp(lerp(rough, DRY_ROUGHNESS_MAX, 1 - face), DRY_ROUGHNESS_MIN, metal),
    };
  };
};
