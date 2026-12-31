/**
 * Depth-surface tuning, neutral defaults and the per-draw parallax variant selection.
 * The shader sources own the pixel formulas.
 */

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

const dsIsFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const dsClamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const dsSmoothstep = (edge0: number, edge1: number, x: number): number => {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-8) return x >= edge1 ? 1 : 0;
  const t = dsClamp((x - edge0) / denom, 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * Canonical per-draw selection rule for depth-writing POM vs early-Z far variant.
 * Matches Three.js WebGL2: true iff nearest distance < fadeEndM and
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
 * Canonical 3-variant per-tile selection rule:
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
