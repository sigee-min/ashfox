/**
 * Canonical engine-agnostic sun visibility contract (Layer 1 spec SSOT).
 *
 * Covers per-cascade contact-hardening PCSS shadows, projected #3036 cloud shadows
 * on land and water, half-resolution volumetric light shafts, and bilateral depth-
 * rejecting upsampling. All units are SI metres, radians, seconds, and linear radiance.
 */
import type { LookQualityTier } from '../look.ts';

export const SUN_VISIBILITY_DEFAULT_ANGULAR_RADIUS_RAD = 0.00465;
export const SUN_VISIBILITY_MIN_ANGULAR_RADIUS_RAD = 0.0005;
export const SUN_VISIBILITY_MAX_ANGULAR_RADIUS_RAD = 0.05;
export const SUN_VISIBILITY_MIN_PENUMBRA_M = 0.01;
export const SUN_VISIBILITY_MAX_PENUMBRA_M = 2.5;
export const SUN_VISIBILITY_MIN_PENUMBRA_TEXELS = 0.65;
export const SUN_VISIBILITY_BIAS_SCALE = 0.85;
export const SUN_VISIBILITY_NORMAL_BIAS_TEXELS = 1.1;
export const SUN_VISIBILITY_SHAFT_ANISOTROPY_G = 0.72;
export const SUN_VISIBILITY_SHAFT_EXTINCTION = 0.008;
export const SUN_VISIBILITY_SHAFT_MAX_DIST_M = 140;
export const SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M = 0.35;
export const SUN_VISIBILITY_CLOUD_ALT_MIN_M = 60;
export const SUN_VISIBILITY_CLOUD_ALT_MAX_M = 1200;
export const SUN_VISIBILITY_CLOUD_REF_ALT_M = 220;
export const SUN_VISIBILITY_WIND_BASE_DIR_X = 0.82;
export const SUN_VISIBILITY_WIND_BASE_DIR_Z = 0.57;
export const SUN_VISIBILITY_CLOUD_DRIFT_0_X = 0.009;
export const SUN_VISIBILITY_CLOUD_DRIFT_0_Z = 0.0035;
export const SUN_VISIBILITY_CLOUD_DRIFT_1_X = 0.015;
export const SUN_VISIBILITY_CLOUD_DRIFT_1_Z = 0.0055;
export const SUN_VISIBILITY_CLOUD_DRIFT_2_X = 0.024;
export const SUN_VISIBILITY_CLOUD_DRIFT_2_Z = 0.007;

export interface SunVisibilityTierSpec {
  readonly blockerTaps: number;
  readonly filterTaps: number;
  readonly shaftSteps: number;
  readonly shaftScale: number;
  readonly depthAtlasScale: number;
  readonly maxPenumbraTexels: number;
  readonly cloudLayers: 1 | 2 | 3;
}

/** Per-tier budgets aligned with #3048 starting caps; active on balanced/high/ultra. */
export const SUN_VISIBILITY_TIERS: Readonly<Record<LookQualityTier, SunVisibilityTierSpec>> =
  Object.freeze({
    balanced: Object.freeze({
      blockerTaps: 4,
      filterTaps: 8,
      shaftSteps: 8,
      shaftScale: 0.5,
      depthAtlasScale: 0.5,
      maxPenumbraTexels: 6,
      cloudLayers: 2,
    }),
    high: Object.freeze({
      blockerTaps: 8,
      filterTaps: 12,
      shaftSteps: 12,
      shaftScale: 0.5,
      depthAtlasScale: 0.5,
      maxPenumbraTexels: 8,
      cloudLayers: 2,
    }),
    ultra: Object.freeze({
      blockerTaps: 12,
      filterTaps: 16,
      shaftSteps: 16,
      shaftScale: 0.5,
      depthAtlasScale: 0.5,
      maxPenumbraTexels: 12,
      cloudLayers: 3,
    }),
    mobile: Object.freeze({
      blockerTaps: 0,
      filterTaps: 0,
      shaftSteps: 0,
      shaftScale: 0,
      depthAtlasScale: 0,
      maxPenumbraTexels: 0,
      cloudLayers: 1,
    }),
  });

export interface SunVisibilityConfig {
  readonly tier: LookQualityTier;
  readonly solarAngularRadiusRad: number;
  readonly maxPenumbraM: number;
  readonly shaftExtinction: number;
  readonly shaftAnisotropyG: number;
  readonly shaftMaxDistM: number;
  readonly depthRejectSigmaM: number;
  readonly cloudAltitudeM: number;
  readonly cloudCoverage: number;
  readonly cloudDensity: number;
  readonly storm: number;
  readonly windScaleX: number;
  readonly windScaleZ: number;
  readonly clockS: number;
}

export interface SunVisibilityInput {
  readonly tier: string;
  readonly solarAngularRadiusRad?: number;
  readonly maxPenumbraM?: number;
  readonly shaftExtinction?: number;
  readonly shaftAnisotropyG?: number;
  readonly shaftMaxDistM?: number;
  readonly depthRejectSigmaM?: number;
  readonly cloudAltitudeM?: number;
  readonly cloudCoverage?: number;
  readonly cloudDensity?: number;
  readonly storm?: number;
  readonly windScaleX?: number;
  readonly windScaleZ?: number;
  readonly clockS?: number;
}

function requireBounded(name: string, value: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(
      `sunVisibility: '${name}' must be a finite number in [${min}, ${max}], got ${String(value)}`,
    );
  }
  return value;
}

function isQualityTier(value: string): value is LookQualityTier {
  return Object.prototype.hasOwnProperty.call(SUN_VISIBILITY_TIERS, value);
}

/** Fail-closed validation of physical sun visibility declarations and defaults. */
export function validateSunVisibilityConfig(input: SunVisibilityInput): SunVisibilityConfig {
  if (!isQualityTier(input.tier)) {
    throw new RangeError(`sunVisibility: unknown quality tier '${input.tier}'`);
  }
  return Object.freeze({
    tier: input.tier,
    solarAngularRadiusRad: requireBounded(
      'solarAngularRadiusRad',
      input.solarAngularRadiusRad ?? SUN_VISIBILITY_DEFAULT_ANGULAR_RADIUS_RAD,
      SUN_VISIBILITY_MIN_ANGULAR_RADIUS_RAD,
      SUN_VISIBILITY_MAX_ANGULAR_RADIUS_RAD,
    ),
    maxPenumbraM: requireBounded(
      'maxPenumbraM',
      input.maxPenumbraM ?? SUN_VISIBILITY_MAX_PENUMBRA_M,
      SUN_VISIBILITY_MIN_PENUMBRA_M,
      16,
    ),
    shaftExtinction: requireBounded(
      'shaftExtinction',
      input.shaftExtinction ?? SUN_VISIBILITY_SHAFT_EXTINCTION,
      0,
      1,
    ),
    shaftAnisotropyG: requireBounded(
      'shaftAnisotropyG',
      input.shaftAnisotropyG ?? SUN_VISIBILITY_SHAFT_ANISOTROPY_G,
      -0.95,
      0.95,
    ),
    shaftMaxDistM: requireBounded(
      'shaftMaxDistM',
      input.shaftMaxDistM ?? SUN_VISIBILITY_SHAFT_MAX_DIST_M,
      1,
      500,
    ),
    depthRejectSigmaM: requireBounded(
      'depthRejectSigmaM',
      input.depthRejectSigmaM ?? SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M,
      0.001,
      10,
    ),
    cloudAltitudeM: requireBounded(
      'cloudAltitudeM',
      input.cloudAltitudeM ?? SUN_VISIBILITY_CLOUD_REF_ALT_M,
      SUN_VISIBILITY_CLOUD_ALT_MIN_M,
      SUN_VISIBILITY_CLOUD_ALT_MAX_M,
    ),
    cloudCoverage: requireBounded('cloudCoverage', input.cloudCoverage ?? 0, 0, 1),
    cloudDensity: requireBounded('cloudDensity', input.cloudDensity ?? 0, 0, 10),
    storm: requireBounded('storm', input.storm ?? 0, 0, 1),
    windScaleX: requireBounded('windScaleX', input.windScaleX ?? 1, -64, 64),
    windScaleZ: requireBounded('windScaleZ', input.windScaleZ ?? 1, -64, 64),
    clockS: requireBounded('clockS', input.clockS ?? 0, -1e7, 1e7),
  });
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const fract = (v: number): number => v - Math.floor(v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

/** Stabilized normalized shadow depth bias derived from cascade texel size and depth span in metres. */
export function computeCascadeDepthBias(
  texelWidthM: number,
  depthSpanM: number,
  biasScale = SUN_VISIBILITY_BIAS_SCALE,
): number {
  const span = Math.max(depthSpanM, 1e-3);
  return Math.max(0.00005, (Math.max(texelWidthM, 0) * biasScale) / span);
}

/** Linearizes orthographic shadow depth in `[0, 1]` to metres in `[nearM, farM]`. */
export function linearizeOrthoDepth(depth01: number, nearM: number, farM: number): number {
  return nearM + clamp01(depth01) * Math.max(farM - nearM, 0);
}

/** Bounded physical PCSS penumbra radius in metres from linear blocker/receiver distance and sun angle. */
export function computeLinearPenumbraMeters(
  blockerDistM: number,
  receiverDistM: number,
  solarAngularRadiusRad: number,
  maxPenumbraM = SUN_VISIBILITY_MAX_PENUMBRA_M,
): number {
  const gap = Math.max(0, receiverDistM - blockerDistM);
  return clamp(gap * Math.tan(solarAngularRadiusRad), 0, maxPenumbraM);
}

/** Converts world-space penumbra radius in metres into bounded shadow-map UV radius. */
export function computeCascadePenumbraUv(
  penumbraM: number,
  orthoWidthM: number,
  texelSize: number,
  minTexels: number,
  maxTexels: number,
): number {
  const safeWidth = Math.max(orthoWidthM, 1e-3);
  const rawUv = Math.max(0, penumbraM) / safeWidth;
  return clamp(rawUv, minTexels * texelSize, maxTexels * texelSize);
}

/** Exact mirror of `ashfoxHash21` used by #3036 `worldSky.frag.glsl`. */
export function cloudHash21(px: number, py: number): number {
  let x = fract(px * 0.1031);
  let y = fract(py * 0.1031);
  let z = fract(px * 0.1031);
  const d = x * (y + 33.33) + y * (z + 33.33) + z * (x + 33.33);
  x += d;
  y += d;
  z += d;
  return fract((x + y) * z);
}

/** Exact mirror of `ashfoxValueNoise` used by #3036 `worldSky.frag.glsl`. */
export function cloudValueNoise(px: number, py: number): number {
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = cloudHash21(ix, iy);
  const b = cloudHash21(ix + 1, iy);
  const c = cloudHash21(ix, iy + 1);
  const d = cloudHash21(ix + 1, iy + 1);
  return a + (b - a) * ux + (c + (d - c) * ux - (a + (b - a) * ux)) * uy;
}

/** Exact mirror of `ashfoxCloudFbm3` used by #3036 `worldSky.frag.glsl`. */
export function cloudFbm3(px: number, py: number): number {
  let s = 0.55 * cloudValueNoise(px, py);
  let qx = (0.8 * px - 0.6 * py) * 2.04 + 13.7;
  let qy = (0.6 * px + 0.8 * py) * 2.04 + 7.3;
  s += 0.3 * cloudValueNoise(qx, qy);
  const nx = (0.8 * qx - 0.6 * qy) * 2.03 + 5.1;
  const ny = (0.6 * qx + 0.8 * qy) * 2.03 + 19.4;
  s += 0.15 * cloudValueNoise(nx, ny);
  return s;
}

/** Projects a world point along `sunDir` onto the #3036 cloud layer plane with wind advection. */
export function computeCloudShadowUv(
  worldPos: readonly [number, number, number],
  sunDir: readonly [number, number, number],
  cloudAltM: number,
  layerScaleX: number,
  layerScaleZ: number,
  driftRateX: number,
  driftRateZ: number,
  offsetX: number,
  offsetZ: number,
  clockS: number,
  windScaleX: number,
  windScaleZ: number,
): readonly [number, number] {
  const altScale =
    clamp(cloudAltM, SUN_VISIBILITY_CLOUD_ALT_MIN_M, SUN_VISIBILITY_CLOUD_ALT_MAX_M) /
    SUN_VISIBILITY_CLOUD_REF_ALT_M;
  const sy = Math.max(sunDir[1], 0.08);
  const dist = Math.max(0, cloudAltM - worldPos[1]) / sy;
  const hitX = worldPos[0] + sunDir[0] * dist;
  const hitZ = worldPos[2] + sunDir[2] * dist;
  const denom = Math.max(cloudAltM, 1) * 1.15;
  const dirX = hitX / denom;
  const dirZ = hitZ / denom;
  return [
    dirX * (layerScaleX / altScale) + clockS * driftRateX * windScaleX + offsetX,
    dirZ * (layerScaleZ / altScale) + clockS * driftRateZ * windScaleZ + offsetZ,
  ];
}

/** Exact #3036 1..3-layer cloud shadow transmittance projected onto land, water, and shafts. */
export function computeCloudShadowTransmittance(
  worldPos: readonly [number, number, number],
  sunDir: readonly [number, number, number],
  cloudAltM: number,
  coverage: number,
  density: number,
  storm: number,
  clockS: number,
  windScaleX: number,
  windScaleZ: number,
  layerCount: number,
): number {
  const s = clamp01(storm);
  const effCover = coverage + (Math.max(coverage, 0.88) - coverage) * s;
  const effDensity = Math.max(density, 0) * (1 + s * 0.95);
  if (sunDir[1] <= 0.01 || effCover <= 0.001 || effDensity <= 0.001 || layerCount <= 0) {
    return 1;
  }
  let oneMinusA = 1;
  const uv0 = computeCloudShadowUv(
    worldPos,
    sunDir,
    cloudAltM,
    0.42,
    0.42,
    SUN_VISIBILITY_CLOUD_DRIFT_0_X,
    SUN_VISIBILITY_CLOUD_DRIFT_0_Z,
    0,
    0,
    clockS,
    windScaleX,
    windScaleZ,
  );
  const thr0 = 0.66 - effCover * 0.42;
  const d0 = smoothstep(thr0, thr0 + 0.14, cloudFbm3(uv0[0], uv0[1]));
  const a0 = 1 - Math.exp(-d0 * effDensity * 1.65);
  oneMinusA *= 1 - a0;
  if (layerCount >= 2) {
    const uv1 = computeCloudShadowUv(
      worldPos,
      sunDir,
      cloudAltM * 1.65,
      0.72 / 1.65,
      0.72 / 1.65,
      SUN_VISIBILITY_CLOUD_DRIFT_1_X,
      SUN_VISIBILITY_CLOUD_DRIFT_1_Z,
      3.7,
      -2.1,
      clockS,
      windScaleX,
      windScaleZ,
    );
    const thr1 = 0.69 - effCover * 0.36;
    const d1 = smoothstep(thr1, thr1 + 0.16, cloudFbm3(uv1[0], uv1[1]));
    const a1 = 1 - Math.exp(-d1 * effDensity * 1.02);
    oneMinusA *= 1 - a1;
  }
  if (layerCount >= 3) {
    const uv2 = computeCloudShadowUv(
      worldPos,
      sunDir,
      cloudAltM * 2.8,
      1.45 / 2.8,
      0.55 / 2.8,
      SUN_VISIBILITY_CLOUD_DRIFT_2_X,
      SUN_VISIBILITY_CLOUD_DRIFT_2_Z,
      -5.3,
      4.1,
      clockS,
      windScaleX,
      windScaleZ,
    );
    const thr2 = 0.72 - effCover * 0.3;
    const d2 = smoothstep(thr2, thr2 + 0.18, cloudFbm3(uv2[0], uv2[1]));
    const a2 = 1 - Math.exp(-d2 * effDensity * 0.52);
    oneMinusA *= 1 - a2;
  }
  const horizonFade = smoothstep(0.01, 0.14, sunDir[1]);
  const alpha = clamp(1 - oneMinusA, 0, 0.92) * horizonFade;
  return clamp01(1 - alpha * 0.72);
}

/** Normalized Henyey-Greenstein phase function for forward-scattered volumetric shafts. */
export function computeHenyeyGreensteinPhase(cosTheta: number, g: number): number {
  const c = clamp(cosTheta, -1, 1);
  const gg = clamp(g, -0.95, 0.95);
  const g2 = gg * gg;
  return (1 - g2) / (4 * Math.PI * Math.pow(Math.max(1 + g2 - 2 * gg * c, 1e-4), 1.5));
}

/** Single Beer-Lambert raymarch scattering integration step; returns `[dScatter, nextTrans]`. */
export function computeShaftStep(
  sunVis: number,
  cloudTrans: number,
  phase: number,
  extinction: number,
  stepLenM: number,
  viewTrans: number,
): readonly [number, number] {
  const stepExt = Math.max(extinction, 0) * Math.max(stepLenM, 0);
  const stepTrans = Math.exp(-stepExt);
  const scatter =
    viewTrans * clamp01(sunVis) * clamp01(cloudTrans) * Math.max(phase, 0) * (1 - stepTrans);
  return [scatter, viewTrans * stepTrans];
}

/** Depth-rejecting bilateral upsample weight for half-res to full-res shaft compositing. */
export function computeBilateralDepthWeight(
  centerDepthM: number,
  sampleDepthM: number,
  sigmaM = SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M,
): number {
  const diff = Math.abs(sampleDepthM - centerDepthM);
  const s = Math.max(sigmaM, 1e-4);
  const r = diff / s;
  return Math.exp(-r * r * 0.5);
}
