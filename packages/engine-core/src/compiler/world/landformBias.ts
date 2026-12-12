import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import {
  WORLD_CLIMATES,
  type WorldClimate,
  type WorldLandform,
  type WorldRegionSpec,
} from '../../project/world/contract';
import { createMulberry32 } from '../../math/rng';
import { fbm2d, hash2d, ridgedMultifractal2d, smax } from './noise';

const ARCHIPELAGO_ISLANDS = 7;
const WARP_PRIMARY = 0.25;
const WARP_DETAIL = 0.09;
const LOBES = [0.13, 0.1, 0.07, 0.04] as const;
const MAX_LOBE = LOBES.reduce<number>((sum, weight) => sum + weight, 0);
const warpStrength = (coastWarp: number) => (coastWarp <= 1e-4 ? 0 : coastWarp / 0.3);
const warpRadius = (radius: number) => Math.max(16, radius);

const CLIMATE_BASE_TEMP = new Float64Array([0.18, 0.52, 0.85, 0.88, 0.72]);
const CLIMATE_BASE_MOIST = new Float64Array([0.42, 0.58, 0.16, 0.88, 0.28]);

export interface CompiledRegionField {
  readonly landform: WorldLandform;
  readonly ax: number;
  readonly az: number;
  readonly radius: number;
  readonly aboveSea: number;
  readonly biasCutoff: number;
  readonly biasRadiusSq: number;
  readonly coastWarp: number;
  readonly coastalPlain: number;
  readonly ruggedness: number;
  readonly climateScale: number;
  readonly elevBias: number;
  readonly rOuterW: number;
  readonly rInnerW: number;
  readonly climateIdx: number;
  readonly baseTemp: number;
  readonly baseMoist: number;
  readonly regionSeed: number;
  readonly isMassif: boolean;
  readonly highRelief: boolean;
  readonly islands?: Float64Array;
}

interface RegionBias {
  readonly targetC: number;
  readonly targetE: number;
  readonly pvGain: number;
  readonly strata: number;
}

export const clampSigned = (v: number): number => (v < -1 ? -1 : v > 1 ? 1 : v);

const precomputeArchipelago = (radius: number, seed: number): Float64Array => {
  const rng = createMulberry32(seed + 109, true);
  const data = new Float64Array(ARCHIPELAGO_ISLANDS * 3);
  for (let i = 0; i < ARCHIPELAGO_ISLANDS; i += 1) {
    const angle = (i / ARCHIPELAGO_ISLANDS) * Math.PI * 2 + rng() * 0.7;
    const offR = (0.14 + rng() * 0.54) * radius;
    const subR = (0.24 + rng() * 0.22) * radius;
    data[i * 3] = Math.cos(angle) * offR;
    data[i * 3 + 1] = Math.sin(angle) * offR;
    data[i * 3 + 2] = subR;
  }
  return data;
};

/** Precompiles region elevation, climate, and landform constants for field evaluation. */
export const compileRegionField = (
  spec: WorldRegionSpec,
  seaLevel: number,
  seed: number,
  ri: number,
  highRelief: boolean,
): CompiledRegionField => {
  const regionSeed = seed + ri * 7919;
  const climateIdx = Math.max(0, WORLD_CLIMATES.indexOf(spec.climate as WorldClimate));
  const biasCutoff = 1.36 + spec.blend / Math.max(1, spec.radius);
  // Bound radial expansion and both displacement axes independently.
  const strength = warpStrength(spec.coastWarp);
  const maxScale = 1 + MAX_LOBE * strength;
  const displacement = Math.SQRT2 * (WARP_PRIMARY + WARP_DETAIL) * strength;
  const reach = warpRadius(spec.radius) * (biasCutoff * maxScale + displacement);
  return {
    landform: spec.landform,
    ax: spec.at[0],
    az: spec.at[1],
    radius: spec.radius,
    aboveSea: Math.max(1, spec.elevation - seaLevel),
    biasCutoff,
    biasRadiusSq: Math.ceil(reach * reach),
    coastWarp: spec.coastWarp,
    coastalPlain: spec.coastalPlain,
    ruggedness: spec.ruggedness,
    climateScale: Math.max(1, spec.radius + spec.blend * 0.5),
    elevBias: Math.max(0, spec.elevation) * 0.004,
    rOuterW: spec.radius + spec.blend * 0.4,
    rInnerW: spec.radius * 0.3,
    climateIdx,
    baseTemp: CLIMATE_BASE_TEMP[climateIdx] ?? 0.52,
    baseMoist: CLIMATE_BASE_MOIST[climateIdx] ?? 0.58,
    regionSeed,
    isMassif: spec.landform === 'ridged_spire' || spec.landform === 'caldera',
    highRelief,
    ...(spec.landform === 'archipelago'
      ? { islands: precomputeArchipelago(spec.radius, regionSeed) }
      : {}),
  };
};

/** Computes domain-warped normalized distance inside a region for organic coastlines. */
export const warpedRegionDist = (
  dx: number,
  dz: number,
  radius: number,
  seed: number,
  coastWarp: number,
): number => {
  const safeR = warpRadius(radius);
  const rawDist = Math.hypot(dx, dz) / safeR;
  const warpScale = warpStrength(coastWarp);
  if (!warpScale) return rawDist;
  const coastFade = smoothstep(0.54, 0.9, rawDist);
  const interiorFade = smoothstep(0.25, 0.65, rawDist);
  const f1 = 1.45 / safeR;
  const f2 = 3.2 / safeR;
  const warpX =
    fbm2d(dx * f1, dz * f1, seed + 17, 3) * (safeR * WARP_PRIMARY * warpScale * interiorFade) +
    fbm2d(dx * f2, dz * f2, seed + 59, 2) * (safeR * WARP_DETAIL * warpScale * coastFade);
  const warpZ =
    fbm2d(dx * f1, dz * f1, seed + 37, 3) * (safeR * WARP_PRIMARY * warpScale * interiorFade) +
    fbm2d(dx * f2, dz * f2, seed + 83, 2) * (safeR * WARP_DETAIL * warpScale * coastFade);
  const theta = Math.atan2(dz, dx);
  const macroLobe =
    LOBES[0] *
    Math.sin(theta * 2 + hash2d(seed, 13, 101) * Math.PI * 2) *
    smoothstep(0.2, 0.58, rawDist);
  const bayLobe =
    (LOBES[1] * Math.sin(theta * 3 + hash2d(seed, 29, 211) * Math.PI * 2) +
      LOBES[2] * Math.sin(theta * 5 + hash2d(seed, 47, 307) * Math.PI * 2) +
      LOBES[3] * Math.cos(theta * 7 + hash2d(seed, 71, 409) * Math.PI * 2)) *
    coastFade;
  const radialScale = Math.max(0.55, 1 + (macroLobe + bayLobe) * warpScale);
  return Math.hypot(dx + warpX, dz + warpZ) / (safeR * radialScale);
};

type LandformBiasFn = (
  r: CompiledRegionField,
  dx: number,
  dz: number,
  wDist: number,
  baseC: number,
  baseE: number,
) => RegionBias;

const biasContinent: LandformBiasFn = (r, _dx, _dz, wDist, baseC, baseE) => {
  const cp = clamp01(r.coastalPlain);
  const shelf = smoothstep(1.2, 0.72, wDist);
  const inland = smoothstep(0.95 - cp * 0.52, 0.16, wDist);
  const warpScale = Math.min(1.4, r.coastWarp / 0.3);
  const noiseMod = (baseC + 0.5) * 0.2 * warpScale;
  const plainE = 0.46 * cp * shelf * (1 - inland * 0.75);
  return {
    targetC: clampSigned(-0.14 + shelf * 0.38 + inland * 0.64 + noiseMod * shelf),
    targetE: clampSigned(baseE * 0.62 + plainE - 0.22 * inland),
    pvGain: (0.35 + 0.75 * r.ruggedness) * smoothstep(1.06, 0.32, wDist),
    strata: 0,
  };
};

const biasIsland: LandformBiasFn = (r, _dx, _dz, wDist, baseC, baseE) => {
  const shore = smoothstep(1.14, 0.52, wDist);
  const crest = smoothstep(0.68, 0.1, wDist);
  const warpScale = Math.min(1.4, r.coastWarp / 0.3);
  return {
    targetC: clampSigned(-0.18 + shore * 0.42 + crest * 0.54 + (baseC + 0.5) * 0.16 * warpScale),
    targetE: clampSigned(baseE * 0.55 + 0.24 * shore * (1 - crest) - 0.36 * crest),
    pvGain: (0.4 + 0.95 * r.ruggedness) * shore,
    strata: 0,
  };
};

const biasArchipelago: LandformBiasFn = (r, dx, dz, wDist, _baseC, baseE) => {
  const islands = r.islands!;
  let subLand = 0;
  for (let i = 0; i < ARCHIPELAGO_ISLANDS; i += 1) {
    const base = i * 3;
    const sx = dx - islands[base]!;
    const sz = dz - islands[base + 1]!;
    const d = warpedRegionDist(sx, sz, islands[base + 2]!, r.regionSeed + i * 29, r.coastWarp);
    subLand = smax(subLand, smoothstep(1.12, 0.2, d), 0.16);
  }
  const reef = smoothstep(1.22, 0.68, wDist) * 0.28;
  const land = Math.min(1, subLand + reef * 0.35);
  return {
    targetC: clampSigned(-0.18 + land * 0.96),
    targetE: clampSigned(baseE * 0.5 + 0.22 * (1 - subLand) - 0.44 * subLand),
    pvGain: (0.45 + 0.9 * r.ruggedness) * (0.3 + 0.7 * subLand),
    strata: 0,
  };
};

const biasBasin: LandformBiasFn = (r, dx, dz, wDist, _baseC, baseE) => {
  const safeR = Math.max(16, r.radius);
  const outer = smoothstep(1.26, 0.62, wDist);
  const floor = smoothstep(0.84, 0.25, wDist);
  const rimBand = smoothstep(0.58, 0.88, wDist) * smoothstep(1.22, 0.92, wDist);
  const inOutlet = dz > 0 ? 1 - smoothstep(0.14, 0.42, Math.abs(dx / safeR)) : 0;
  const rim = rimBand * (1 - inOutlet);
  const rimCrest = ridgedMultifractal2d(dx * 0.015, dz * 0.015, r.regionSeed + 233, 4);
  const drain = dz > 0 ? smoothstep(0, 0.95, dz / safeR) * inOutlet * 0.14 : 0;
  return {
    targetC: clampSigned(0.16 + outer * 0.18 + rim * (0.42 + rimCrest * 0.24) - drain),
    targetE: clampSigned(
      0.54 * floor + baseE * 0.28 * (1 - floor * 0.6) - (0.52 + rimCrest * 0.22) * rim,
    ),
    pvGain: (0.28 + 0.78 * r.ruggedness) * (0.25 + 0.75 * rim * (0.7 + rimCrest * 0.45)),
    strata: 0,
  };
};

const biasAlpineValley: LandformBiasFn = (r, dx, dz, wDist, _baseC, baseE) => {
  const safeR = Math.max(16, r.radius);
  const bend = fbm2d(0, dz * 0.006, r.regionSeed + 131, 2) * safeR * 0.22;
  if (!r.highRelief) {
    const outer = smoothstep(1.22, 0.62, wDist);
    const trough = smoothstep(0.18, 1.0, Math.abs(dx - bend) / (safeR * 0.34));
    return {
      targetC: clampSigned(0.14 + outer * (0.06 + trough * 0.66)),
      targetE: clampSigned(0.56 * (1 - trough) + (baseE * 0.35 - 0.62) * trough),
      pvGain: (0.3 + 1.0 * r.ruggedness) * (0.2 + 0.8 * trough),
      strata: 0,
    };
  }
  const outer = smoothstep(1.24, 0.58, wDist);
  const trough = smoothstep(0.16, 0.96, Math.abs(dx - bend) / (safeR * 0.34));
  const arete = ridgedMultifractal2d(dx * 0.018, dz * 0.018, r.regionSeed + 317, 5);
  return {
    targetC: clampSigned(0.14 + outer * (0.06 + trough * (0.64 + arete * 0.24))),
    targetE: clampSigned(0.58 * (1 - trough) + (baseE * 0.3 - 0.72 - arete * 0.22) * trough),
    pvGain: (0.38 + 1.18 * r.ruggedness) * (0.2 + 0.9 * trough * (0.7 + arete * 0.5)),
    strata: trough * 0.18,
  };
};

const biasCanyon: LandformBiasFn = (r, dx, dz, wDist, _baseC, _baseE) => {
  const safeR = Math.max(16, r.radius);
  const mesa = smoothstep(1.08, 0.46, wDist);
  const wave = Math.sin((dz / safeR) * 3.4) * safeR * 0.16;
  const meander = fbm2d(dz * 0.006, dx * 0.003, r.regionSeed + 181, 3) * safeR * 0.34 + wave;
  if (!r.highRelief) {
    const gorgeCut = smoothstep(0.28, 1.08, Math.abs(dx - meander) / (safeR * 0.18));
    return {
      targetC: clampSigned(0.08 + mesa * (0.06 + 0.58 * gorgeCut)),
      targetE: clampSigned(0.52 * (1 - gorgeCut) - 0.42 * mesa * gorgeCut),
      pvGain: (0.35 + 0.75 * r.ruggedness) * mesa * gorgeCut,
      strata: mesa * gorgeCut * 0.88,
    };
  }
  const distToChannel = Math.abs(dx - meander) / (safeR * 0.22);
  const gorgeCut = smoothstep(0.22, 0.82, distToChannel);
  const sideRavine = ridgedMultifractal2d(dx * 0.014, dz * 0.024, r.regionSeed + 409, 4) * gorgeCut;
  return {
    targetC: clampSigned(0.06 + mesa * (0.04 + 0.68 * gorgeCut + 0.12 * sideRavine)),
    targetE: clampSigned(0.58 * (1 - gorgeCut) - (0.56 + sideRavine * 0.22) * mesa * gorgeCut),
    pvGain: (0.4 + 0.85 * r.ruggedness) * mesa * gorgeCut,
    strata: mesa * gorgeCut * 0.94,
  };
};

const biasCaldera: LandformBiasFn = (r, _dx, _dz, wDist, _baseC, baseE) => {
  const outer = smoothstep(1.18, 0.56, wDist);
  const rimArg = (wDist - 0.46) / 0.18;
  const rim = Math.exp(-(rimArg * rimArg));
  const crater = smoothstep(0.4, 0.14, wDist);
  return {
    targetC: clampSigned(0.14 + outer * 0.26 + rim * 0.72 - crater * 0.3),
    targetE: clampSigned(baseE * 0.4 - 0.56 * rim + 0.44 * crater),
    pvGain: (0.28 + 0.55 * r.ruggedness) * (0.2 + 0.8 * outer),
    strata: 0,
  };
};

const biasRidgedSpire: LandformBiasFn = (r, dx, dz, wDist, _baseC, baseE) => {
  const core = smoothstep(0.82, 0.16, wDist);
  const apron = smoothstep(0.96, 0.4, wDist);
  if (!r.highRelief) {
    return {
      targetC: clampSigned(0.14 + apron * 0.18 + core * 0.58),
      targetE: clampSigned(-0.88 * core + baseE * 0.24 * (1 - core)),
      pvGain: 0.45 + (0.65 + 0.75 * r.ruggedness) * core,
      strata: 0,
    };
  }
  const ridgeSpurs = ridgedMultifractal2d(dx * 0.016, dz * 0.016, r.regionSeed + 503, 5);
  const theta = Math.atan2(dz, dx);
  const radialArete = Math.abs(Math.cos(theta * 3 + hash2d(r.regionSeed, 7, 41) * 6.28));
  const crest = clamp01(ridgeSpurs * 0.72 + radialArete * 0.28);
  return {
    targetC: clampSigned(0.14 + apron * 0.18 + core * (0.52 + crest * 0.24)),
    targetE: clampSigned((-0.82 - crest * 0.18) * core + baseE * 0.24 * (1 - core)),
    pvGain: 0.48 + (0.72 + 0.86 * r.ruggedness) * core * (0.65 + crest * 0.6),
    strata: core * 0.14,
  };
};

export const LANDFORM_BIASES: Readonly<Record<WorldLandform, LandformBiasFn>> = {
  continent: biasContinent,
  island: biasIsland,
  archipelago: biasArchipelago,
  basin: biasBasin,
  alpine_valley: biasAlpineValley,
  canyon: biasCanyon,
  caldera: biasCaldera,
  ridged_spire: biasRidgedSpire,
};
