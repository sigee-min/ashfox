/**
 * Canonical Look P2-C contract (Layer 1 spec SSOT):
 * depth-writing parallax occlusion mapping, exposed-edge micro-bevel,
 * and screen-space water refraction with per-channel Beer-Lambert absorption
 * and single-composite SSR handoff across Three.js, Godot 4, and Unity 6.
 */

import type { LookQualityTier } from '../look.ts';

export const DEPTH_SURFACE_CONTRACT_VERSION = 1 as const;

export type DepthConvention = 'ndc-gl' | 'reversed-z-01' | 'forward-z-01';

export const DEPTH_CONVENTION_CODE: Readonly<Record<DepthConvention, 0 | 1 | 2>> = Object.freeze({
  'ndc-gl': 0,
  'reversed-z-01': 1,
  'forward-z-01': 2,
});

export interface DepthSurfaceTierBudget {
  readonly pomSteps: number;
  readonly pomRefineSteps: number;
  readonly pomShadowSteps: number;
  readonly bevelEnabled: boolean;
  readonly waterRefractMaxPx: number;
  readonly incrementalGpuBudgetMs: number;
}

/** Per-tier P2-C ceilings matching epic #3032 (12/20/32 POM steps on balanced/high/ultra). */
export const DEPTH_SURFACE_TIERS: Readonly<Record<LookQualityTier, DepthSurfaceTierBudget>> =
  Object.freeze({
    mobile: Object.freeze({
      pomSteps: 0,
      pomRefineSteps: 0,
      pomShadowSteps: 0,
      bevelEnabled: false,
      waterRefractMaxPx: 0,
      incrementalGpuBudgetMs: 0,
    }),
    balanced: Object.freeze({
      pomSteps: 12,
      pomRefineSteps: 2,
      pomShadowSteps: 6,
      bevelEnabled: true,
      waterRefractMaxPx: 24,
      incrementalGpuBudgetMs: 0.6,
    }),
    high: Object.freeze({
      pomSteps: 20,
      pomRefineSteps: 2,
      pomShadowSteps: 8,
      bevelEnabled: true,
      waterRefractMaxPx: 24,
      incrementalGpuBudgetMs: 0.9,
    }),
    ultra: Object.freeze({
      pomSteps: 32,
      pomRefineSteps: 3,
      pomShadowSteps: 12,
      bevelEnabled: true,
      waterRefractMaxPx: 24,
      incrementalGpuBudgetMs: 1.2,
    }),
  });

export const DEPTH_SURFACE_TUNING = Object.freeze({
  maxReliefDepthM: 0.05,
  maxDepthRayOffsetM: 0.25,
  minGrazingNdotV: 0.15,
  bevelWidthM: 0.035,
  bevelMaxTilt: 0.65,
  contactShadowStrength: 0.82,
  contactNearRangeM: 0.12,
  waterUvMargin: 0.002,
  waterForegroundBiasM: 0.015,
  waterCenterBiasM: 0.025,
  waterSnellRatio: 0.7501875,
  waterSnellRatioSq: 0.5627813,
  waterFresnelF0: 0.02,
  waterFresnelMax: 0.96,
  pomDepthSwitchMinPx: 0.5,
  pomDepthSwitchFullPx: 1.5,
  pomDepthSwitchStartM: 5.0,
  pomDepthSwitchEndM: 10.0,
} as const);

export const DEPTH_SURFACE_NEUTRAL_DEFAULTS = Object.freeze({
  pomDepthM: 0,
  hitDepthNorm: 0,
  bevelTilt: Object.freeze([0, 0] as const),
  hasSceneDepth: false,
  hasExternalSsr: false,
  ssrWeight: 1,
} as const);

export interface DepthSurfaceDiagnostic {
  readonly path: string;
  readonly message: string;
}

export interface DepthSurfaceValidationResult {
  readonly ok: boolean;
  readonly diagnostics: readonly DepthSurfaceDiagnostic[];
}

export interface DepthSurfaceFrameInput {
  readonly version: number;
  readonly tier: LookQualityTier;
  readonly width: number;
  readonly height: number;
  readonly nearM: number;
  readonly farM: number;
  readonly depthConvention: DepthConvention;
  readonly pomDepthM: number;
}

export interface WaterRefractInput {
  readonly screenUv: readonly [number, number];
  readonly refractOffsetUv: readonly [number, number];
  readonly waterViewZ: number;
  readonly centerSceneDepthM: number;
  readonly refrSceneDepthM: number;
  readonly extinctionRgb: readonly [number, number, number];
  readonly waterWorldY: number;
  readonly centerBedWorldY: number;
  readonly refrBedWorldY: number;
  readonly viewPathCenterM: number;
  readonly viewPathRefrM: number;
  readonly sunDirY: number;
  readonly isValidRefrSample: boolean;
}

export interface WaterRefractOutput {
  readonly usedRefractedUv: boolean;
  readonly safeUv: readonly [number, number];
  readonly rejectReason:
    'none' | 'zero-offset' | 'offscreen' | 'invalid-depth' | 'foreground-crossing';
  readonly vertDepthM: number;
  readonly viewPathM: number;
  readonly sunPathM: number;
  readonly transmittanceRgb: readonly [number, number, number];
}

const dsIsFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const dsClamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const dsSmoothstep = (edge0: number, edge1: number, x: number): number => {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-8) return x >= edge1 ? 1 : 0;
  const t = dsClamp((x - edge0) / denom, 0, 1);
  return t * t * (3 - 2 * t);
};

/** Fail-closed validation of depth-writing POM frame parameters. */
export function validateDepthSurfaceInput(
  input: DepthSurfaceFrameInput,
): DepthSurfaceValidationResult {
  const diagnostics: DepthSurfaceDiagnostic[] = [];
  if (input.version !== DEPTH_SURFACE_CONTRACT_VERSION) {
    diagnostics.push({
      path: 'version',
      message: `Expected version ${DEPTH_SURFACE_CONTRACT_VERSION}, got ${String(input.version)}`,
    });
  }
  if (!Object.prototype.hasOwnProperty.call(DEPTH_SURFACE_TIERS, input.tier)) {
    diagnostics.push({
      path: 'tier',
      message: `Unknown quality tier '${String(input.tier)}'`,
    });
  }
  if (!dsIsFiniteNum(input.width) || !Number.isInteger(input.width) || input.width < 1) {
    diagnostics.push({
      path: 'width',
      message: 'width must be a positive integer',
    });
  }
  if (!dsIsFiniteNum(input.height) || !Number.isInteger(input.height) || input.height < 1) {
    diagnostics.push({
      path: 'height',
      message: 'height must be a positive integer',
    });
  }
  if (!dsIsFiniteNum(input.nearM) || input.nearM <= 0) {
    diagnostics.push({
      path: 'nearM',
      message: 'nearM must be positive and finite',
    });
  }
  if (!dsIsFiniteNum(input.farM) || input.farM <= input.nearM) {
    diagnostics.push({ path: 'farM', message: 'farM must exceed nearM' });
  }
  if (!Object.prototype.hasOwnProperty.call(DEPTH_CONVENTION_CODE, input.depthConvention)) {
    diagnostics.push({
      path: 'depthConvention',
      message: `Unknown depth convention '${String(input.depthConvention)}'`,
    });
  }
  if (
    !dsIsFiniteNum(input.pomDepthM) ||
    input.pomDepthM < 0 ||
    input.pomDepthM > DEPTH_SURFACE_TUNING.maxReliefDepthM
  ) {
    diagnostics.push({
      path: 'pomDepthM',
      message: `pomDepthM must be in [0, ${DEPTH_SURFACE_TUNING.maxReliefDepthM}]`,
    });
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

/**
 * Canonical mapping from legacy LookQualitySpec `pomSteps` (0/6/8/16)
 * to Phase 2 depth-writing POM step counts (0/12/20/32).
 * Matches `ashfoxPomEffectiveSteps` in terrainPom.core.glsl exactly.
 */
export function resolvePomEffectiveSteps(baseSteps: number): number {
  if (!dsIsFiniteNum(baseSteps) || baseSteps <= 0) return 0;
  if (baseSteps <= 6) return 12;
  if (baseSteps <= 8) return 20;
  return 32;
}

/**
 * Bounded view-ray depth displacement in metres matching `ashfoxPomDepthOffsetM`.
 */
export function evalPomDepthOffsetM(hitNorm: number, depthM: number, nDotV: number): number {
  if (!dsIsFiniteNum(hitNorm) || !dsIsFiniteNum(depthM) || !dsIsFiniteNum(nDotV)) return 0;
  const h = dsClamp(hitNorm, 0, 1);
  const d = Math.max(depthM, 0);
  if (h <= 0 || d <= 0) return 0;
  const raw = (h * d) / Math.max(nDotV, DEPTH_SURFACE_TUNING.minGrazingNdotV);
  const cap = Math.min(d * 4, DEPTH_SURFACE_TUNING.maxDepthRayOffsetM);
  return Math.min(raw, cap);
}

/**
 * Exact projected fragment depth matching `ashfoxPomProjectedDepth`.
 * `reversedDepth`: 0 = OpenGL [-1,1]->[0,1], 1 = reversed-Z [1..0], 2 = forward-Z [0..1].
 */
export function evalPomProjectedDepth(
  viewZ: number,
  deltaRayM: number,
  p22: number,
  p32: number,
  reversedDepth: 0 | 1 | 2,
  isOrtho: boolean,
): number {
  const zNew = Math.max(viewZ, 0.001) + Math.max(deltaRayM, 0);
  const clipZ = p22 * -zNew + p32;
  const clipW = isOrtho ? 1 : zNew;
  const ndcZ = clipZ / clipW;
  const out = reversedDepth === 0 ? ndcZ * 0.5 + 0.5 : ndcZ;
  return dsClamp(out, 0, 1);
}

/**
 * Canonical per-draw selection rule for depth-writing POM vs early-Z far variant.
 * Matches Three.js, Godot 4, and Unity 6: true iff nearest distance < fadeEndM and
 * worst-case on-screen displacement exceeds 0.5 px.
 */
export function shouldUseDepthWritePom(
  nearestDistM: number,
  maxReliefDepthM: number,
  viewportHeightPx: number,
  proj11: number,
  fadeEndM: number = DEPTH_SURFACE_TUNING.pomDepthSwitchEndM,
  isOrtho = false,
): boolean {
  if (
    !dsIsFiniteNum(nearestDistM) ||
    !dsIsFiniteNum(maxReliefDepthM) ||
    !dsIsFiniteNum(viewportHeightPx) ||
    !dsIsFiniteNum(proj11) ||
    !dsIsFiniteNum(fadeEndM) ||
    maxReliefDepthM <= 0 ||
    viewportHeightPx <= 0 ||
    proj11 === 0 ||
    fadeEndM <= 0
  ) {
    return false;
  }
  const d = Math.max(nearestDistM, 0.001);
  if (!isOrtho && d >= fadeEndM) return false;
  const projScalePx = 0.5 * viewportHeightPx * Math.abs(proj11);
  const dispPx = isOrtho ? maxReliefDepthM * projScalePx : (maxReliefDepthM * projScalePx) / d;
  return dispPx > DEPTH_SURFACE_TUNING.pomDepthSwitchMinPx;
}

export type PomDepthVariant = 'near' | 'mid' | 'far';

/**
 * Returns the distance-attenuated relief upper bound in metres matching `ashfoxPomDistanceFade`.
 */
export function evalEffectivePomReliefM(
  tileMaxReliefDepthM: number,
  nearestDistM: number,
  fadeStartM: number = DEPTH_SURFACE_TUNING.pomDepthSwitchStartM,
  fadeEndM: number = DEPTH_SURFACE_TUNING.pomDepthSwitchEndM,
  isOrtho = false,
): number {
  if (!dsIsFiniteNum(tileMaxReliefDepthM) || tileMaxReliefDepthM <= 0) return 0;
  if (!dsIsFiniteNum(nearestDistM) || !dsIsFiniteNum(fadeEndM) || fadeEndM <= 0) return 0;
  if (isOrtho) return tileMaxReliefDepthM;
  const distFade =
    1 - dsSmoothstep(fadeStartM, Math.max(fadeEndM, fadeStartM + 0.001), nearestDistM);
  return tileMaxReliefDepthM * distFade;
}

/**
 * Canonical 3-variant per-tile selection rule shared by Three.js, Godot 4, and Unity 6:
 * - 'near': POM + self-shadow + depth write (effective relief projects > 0.5 px)
 * - 'mid':  POM + self-shadow, zero depth write (early-Z/HSR enabled)
 * - 'far':  no POM, no self-shadow, zero depth write (beyond fadeEndM)
 */
export function selectPomDepthVariant(
  nearestDistM: number,
  tileMaxReliefDepthM: number,
  viewportHeightPx: number,
  proj11: number,
  fadeStartM: number = DEPTH_SURFACE_TUNING.pomDepthSwitchStartM,
  fadeEndM: number = DEPTH_SURFACE_TUNING.pomDepthSwitchEndM,
  isOrtho = false,
): PomDepthVariant {
  if (
    !dsIsFiniteNum(nearestDistM) ||
    !dsIsFiniteNum(fadeEndM) ||
    fadeEndM <= 0 ||
    (!isOrtho && nearestDistM >= fadeEndM)
  ) {
    return 'far';
  }
  const effectiveReliefM = evalEffectivePomReliefM(
    tileMaxReliefDepthM,
    nearestDistM,
    fadeStartM,
    fadeEndM,
    isOrtho,
  );
  return shouldUseDepthWritePom(
    nearestDistM,
    effectiveReliefM,
    viewportHeightPx,
    proj11,
    fadeEndM,
    isOrtho,
  )
    ? 'near'
    : 'mid';
}

/**
 * Continuous displacement attenuation across on-screen relief [0.5, 1.5] px
 * matching `ashfoxPomDispFade` so near and far variants meet with zero seam.
 */
export function evalPomDispFade(
  distM: number,
  reliefDepthM: number,
  projScalePx: number,
  isOrtho = false,
): number {
  if (projScalePx <= 0) return 1;
  const d = Math.max(distM, 0.001);
  const dispPx = isOrtho ? reliefDepthM * projScalePx : (reliefDepthM * projScalePx) / d;
  return dsSmoothstep(
    DEPTH_SURFACE_TUNING.pomDepthSwitchMinPx,
    DEPTH_SURFACE_TUNING.pomDepthSwitchFullPx,
    dispPx,
  );
}

/**
 * Tangent-space height gradient slope matching `ashfoxPomHeightGradient`.
 */
export function evalPomHeightGradient(
  hL: number,
  hR: number,
  hD: number,
  hU: number,
  texelSizeM: number,
  depthM: number,
  fade: number,
): readonly [number, number] {
  const scale =
    (Math.max(depthM, 0) * dsClamp(fade, 0, 1)) / Math.max(2 * Math.max(texelSizeM, 0.001), 0.002);
  return [dsClamp((hL - hR) * scale, -1.5, 1.5), dsClamp((hD - hU) * scale, -1.5, 1.5)];
}

/**
 * Bounded world-unit micro-bevel on exposed block edges only matching `ashfoxPomExposedBevel`.
 */
export function evalPomExposedBevel(
  edgeDist: readonly [number, number, number, number],
  edgeKinds: readonly [number, number, number, number],
  convexKind: number,
  widthM = DEPTH_SURFACE_TUNING.bevelWidthM,
  maxTilt = DEPTH_SURFACE_TUNING.bevelMaxTilt,
): readonly [number, number] {
  const w = Math.max(widthM, 0.001);
  const cap = Math.max(maxTilt, 0);
  const band = (d: number, kind: number) =>
    kind === convexKind ? 1 - dsSmoothstep(0, w, Math.max(d, 0)) : 0;
  const b0 = band(edgeDist[0], edgeKinds[0]);
  const b1 = band(edgeDist[1], edgeKinds[1]);
  const b2 = band(edgeDist[2], edgeKinds[2]);
  const b3 = band(edgeDist[3], edgeKinds[3]);
  return [dsClamp((b1 - b0) * cap, -cap, cap), dsClamp((b3 - b2) * cap, -cap, cap)];
}

/**
 * Contact self-shadow factor matching `ashfoxPomContactShadow`.
 */
export function evalPomContactShadow(
  obstruction: number,
  hitDepth: number,
  nDotL: number,
  minT: number,
  fade: number,
): number {
  if (nDotL <= 0 || fade <= 0) return 1;
  const occ = dsClamp(obstruction, 0, 1);
  const near = 1 - dsSmoothstep(0.01, DEPTH_SURFACE_TUNING.contactNearRangeM, Math.max(minT, 0));
  const relief = dsSmoothstep(0.02, 0.28, dsClamp(hitDepth, 0, 1));
  const weight = occ * relief * (0.45 + 0.55 * near) * DEPTH_SURFACE_TUNING.contactShadowStrength;
  return 1 + (dsClamp(1 - weight, 0.14, 1) - 1) * dsClamp(fade, 0, 1);
}

/**
 * Canonical screen-space water refraction with strict offscreen UV,
 * invalid/sky depth, and foreground-crossing rejection plus Beer-Lambert transmittance.
 */
export function evalWaterRefraction(input: WaterRefractInput): WaterRefractOutput {
  const margin = DEPTH_SURFACE_TUNING.waterUvMargin;
  const ox = input.refractOffsetUv[0];
  const oy = input.refractOffsetUv[1];
  const ru = input.screenUv[0] + ox;
  const rv = input.screenUv[1] + oy;

  let usedRefractedUv = false;
  let rejectReason: WaterRefractOutput['rejectReason'] = 'none';
  if (ox * ox + oy * oy <= 0) {
    rejectReason = 'zero-offset';
  } else if (
    !Number.isFinite(ru) ||
    !Number.isFinite(rv) ||
    ru <= margin ||
    ru >= 1 - margin ||
    rv <= margin ||
    rv >= 1 - margin
  ) {
    rejectReason = 'offscreen';
  } else if (
    !input.isValidRefrSample ||
    !Number.isFinite(input.refrSceneDepthM) ||
    input.refrSceneDepthM <= 0 ||
    input.refrSceneDepthM > 1e6
  ) {
    rejectReason = 'invalid-depth';
  } else if (input.refrSceneDepthM < input.waterViewZ - DEPTH_SURFACE_TUNING.waterForegroundBiasM) {
    rejectReason = 'foreground-crossing';
  } else {
    usedRefractedUv = true;
  }

  const safeUv: readonly [number, number] = usedRefractedUv
    ? [ru, rv]
    : [
        dsClamp(input.screenUv[0], margin, 1 - margin),
        dsClamp(input.screenUv[1], margin, 1 - margin),
      ];
  const bedY = usedRefractedUv ? input.refrBedWorldY : input.centerBedWorldY;
  const vertDepthM = Math.max(input.waterWorldY - bedY, 0);
  const rawViewPathM = usedRefractedUv ? input.viewPathRefrM : input.viewPathCenterM;
  const centerOk =
    Number.isFinite(input.centerSceneDepthM) &&
    input.centerSceneDepthM >= input.waterViewZ - DEPTH_SURFACE_TUNING.waterCenterBiasM;
  const viewPathM = usedRefractedUv || centerOk ? Math.max(rawViewPathM, 0) : 0;
  const clampedSunY = Math.max(input.sunDirY, 0);
  const sinSunSq = Math.max(1 - clampedSunY * clampedSunY, 0);
  const cosSunWater = Math.sqrt(
    Math.max(1 - sinSunSq * DEPTH_SURFACE_TUNING.waterSnellRatioSq, 0.06),
  );
  const sunPathM = vertDepthM / cosSunWater;
  const totalPath = viewPathM + sunPathM;
  const transmittanceRgb: readonly [number, number, number] = [
    Math.exp(-Math.max(input.extinctionRgb[0], 0) * totalPath),
    Math.exp(-Math.max(input.extinctionRgb[1], 0) * totalPath),
    Math.exp(-Math.max(input.extinctionRgb[2], 0) * totalPath),
  ];

  return {
    usedRefractedUv,
    safeUv,
    rejectReason,
    vertDepthM,
    viewPathM,
    sunPathM,
    transmittanceRgb,
  };
}

/**
 * Single-composite water lighting combining refracted body, SSR/env-miss reflection,
 * Fresnel reflectance, and direct sun GGX specular exactly once (zero doubled sun lobe).
 */
export function evalWaterCompositeOnce(
  body: readonly [number, number, number],
  envMiss: readonly [number, number, number],
  ssrRgb: readonly [number, number, number],
  ssrConfidence: number,
  fresnelWeight: number,
  sunSpec: readonly [number, number, number],
): readonly [number, number, number] {
  const conf = dsClamp(ssrConfidence, 0, 1);
  const f = dsClamp(fresnelWeight, 0, 1);
  const r0 = envMiss[0] + (ssrRgb[0] - envMiss[0]) * conf;
  const r1 = envMiss[1] + (ssrRgb[1] - envMiss[1]) * conf;
  const r2 = envMiss[2] + (ssrRgb[2] - envMiss[2]) * conf;
  return [
    body[0] + (r0 - body[0]) * f + sunSpec[0],
    body[1] + (r1 - body[1]) * f + sunSpec[1],
    body[2] + (r2 - body[2]) * f + sunSpec[2],
  ];
}

/** Canonical cross-engine parity vectors shared by CPU, Three WebGL2, Godot, and Unity checks. */
export const DEPTH_SURFACE_GOLDEN_VECTORS = Object.freeze({
  pomSteps: Object.freeze([
    { base: 0, expected: 0 },
    { base: 6, expected: 12 },
    { base: 8, expected: 20 },
    { base: 16, expected: 32 },
  ] as const),
  pomDepthOffset: Object.freeze({
    hitNorm: 0.5,
    depthM: 0.04,
    nDotV: 0.5,
    expectedM: 0.04,
    grazingNDotV: 0.05,
    grazingExpectedM: 0.02 / 0.15,
  }),
  projectedDepth: Object.freeze({
    nearM: 0.1,
    farM: 100,
    viewZ: 4.0,
    deltaRayM: 0.04,
  }),
  waterTwoThicknesses: Object.freeze({
    extinctionRgb: Object.freeze([0.45, 0.12, 0.045] as const),
    shallowViewPathM: 0.35,
    deepViewPathM: 2.5,
  }),
});
