import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import { fbm2d, hash2d, valueNoise2d } from '../../math/noise';
import { createMulberry32 } from '../../math/rng';
import type {
  WorldLandform,
  WorldRegionSpec,
  WorldSourceUnit,
  WorldTerrainEdge,
} from '../../project/world/contract';
import { computeWorldBaseStep } from '../../project/world/limits';
import type { TerrainProfiles } from './contract';
import type { WorldHeightfield } from './contract';
import { hasStandingWater } from './contract';

type Xz = readonly [number, number];
type Point2 = readonly [number, number];
type Point3 = readonly [number, number, number];
type Point = Point2 | Point3;

export const hasHighReliefRegion = (regions: readonly WorldRegionSpec[]): boolean =>
  regions.some((region) => region.elevation >= 76);

const clampSigned = (v: number): number => (v < -1 ? -1 : v > 1 ? 1 : v);

const smin = (a: number, b: number, k: number): number => {
  if (k <= 1e-5) return Math.min(a, b);
  const h = clamp01(0.5 + (0.5 * (b - a)) / k);
  return b * (1 - h) + a * h - k * h * (1 - h);
};

const smax = (a: number, b: number, k: number): number => -smin(-a, -b, k);

/** Musgrave ridged multifractal noise in [0, 1] for sharp alpine arêtes and drainage divides. */
export const ridgedMultifractal2d = (
  x: number,
  z: number,
  seed: number,
  octaves = 5,
  lacunarity = 2.08,
  gain = 0.52,
): number => {
  let [sum, amp, freq, weight, norm] = [0, 0.5, 1, 1, 0];
  for (let i = 0; i < octaves; i += 1) {
    const n = valueNoise2d(x * freq, z * freq, seed + i * 1619, { signed: true });
    let signal = 1 - Math.abs(n);
    signal = signal * signal * weight;
    weight = clamp01(signal * 1.9);
    sum += amp * signal;
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? clamp01(sum / norm) : 0;
};

/** Domain-warped ridged multifractal returning [0, 1] for tectonic ridges and spurs. */
export const warpedRidged2d = (
  wx: number,
  wz: number,
  freq: number,
  seed: number,
  warpAmpM = 18,
  octaves = 5,
): number => {
  const dx = fbm2d(wx * freq * 0.55, wz * freq * 0.55, seed + 313, 3) * warpAmpM;
  const dz = fbm2d(wx * freq * 0.55, wz * freq * 0.55, seed + 617, 3) * warpAmpM;
  return ridgedMultifractal2d((wx + dx) * freq, (wz + dz) * freq, seed + 911, octaves);
};

export type ColumnGrid = Pick<WorldHeightfield, 'size' | 'chunkSize' | 'gridSize'>;
export type ColumnTerrain = Pick<
  WorldHeightfield,
  'size' | 'gridSize' | 'heights' | 'waterLevel' | 'seaLevel' | 'cellSize'
>;

export const worldLod0ColumnGrid = (
  hf: ColumnGrid,
): { readonly baseStep: number; readonly n: number; readonly step: number } => {
  const baseStep = computeWorldBaseStep(hf.size, hf.chunkSize, hf.gridSize);
  const n = Math.max(1, Math.round(hf.chunkSize / baseStep));
  return { baseStep, n, step: hf.chunkSize / n };
};

export const columnAddress = (grid: ColumnGrid, value: number, step: number): number =>
  Math.floor((value + grid.size / 2) / step + 1e-9);

export const columnCoordinate = (grid: ColumnGrid, index: number, step: number): number => {
  const n = Math.round(grid.chunkSize / step);
  const chunk = Math.floor(index / n);
  const origin = -grid.size / 2 + (chunk / Math.round(grid.size / grid.chunkSize)) * grid.size;
  return origin + (index - chunk * n + 0.5) * step;
};

export const lodColumnCentre = (grid: ColumnGrid, value: number, step: number): number => {
  const last = Math.round(grid.size / step) - 1;
  return columnCoordinate(
    grid,
    Math.max(0, Math.min(last, columnAddress(grid, value, step))),
    step,
  );
};

export const blockCentre = (grid: ColumnGrid, [x, z]: Xz): Xz => {
  const { step } = worldLod0ColumnGrid(grid);
  const center = (v: number) => columnCoordinate(grid, columnAddress(grid, v, step), step);
  return [center(x), center(z)];
};

export type HeightGrid = Float32Array | ((index: number) => number);

const readGridCell = (grid: HeightGrid, index: number): number =>
  typeof grid === 'function' ? grid(index) : grid[index]!;

export const sampleCellBilinear = (
  heights: HeightGrid,
  gridSize: number,
  x: number,
  z: number,
  gradient?: Float64Array,
): number => {
  const ix = Math.min(gridSize - 2, Math.floor(x));
  const iz = Math.min(gridSize - 2, Math.floor(z));
  const [u, v] = [x - ix, z - iz];
  const row0 = iz * gridSize;
  const row1 = row0 + gridSize;
  const [h00, h10] = [readGridCell(heights, row0 + ix), readGridCell(heights, row0 + ix + 1)];
  const [h01, h11] = [readGridCell(heights, row1 + ix), readGridCell(heights, row1 + ix + 1)];
  if (gradient) {
    gradient[0] = (h10 - h00) * (1 - v) + (h11 - h01) * v;
    gradient[1] = (h01 - h00) * (1 - u) + (h11 - h10) * u;
  }
  return h00 * (1 - u) * (1 - v) + h10 * u * (1 - v) + h01 * (1 - u) * v + h11 * u * v;
};

export const sampleGridBilinear = (
  grid: HeightGrid,
  gridSize: number,
  size: number,
  wx: number,
  wz: number,
): number => {
  if (gridSize === 1) return readGridCell(grid, 0);
  const [half, last] = [size * 0.5, gridSize - 1];
  const cellSize = size / last;
  const gx = wx >= half ? last : Math.max(0, (wx + half) / cellSize);
  const gz = wz >= half ? last : Math.max(0, (wz + half) / cellSize);
  return sampleCellBilinear(grid, gridSize, gx, gz);
};

export const gridWorldCoord = (index: number, gridSize: number, size: number): number =>
  -size * 0.5 + (index / (gridSize - 1)) * size;

export const sampleVoxelColumnElevation = (
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
  wx: number,
  wz: number,
): number => {
  const grid = { size, chunkSize, gridSize };
  const { step } = worldLod0ColumnGrid(grid);
  return (
    Math.round(
      sampleGridBilinear(
        heights,
        gridSize,
        size,
        lodColumnCentre(grid, wx, step),
        lodColumnCentre(grid, wz, step),
      ),
    ) || 0
  );
};

export const columnGridIndex = (hf: ColumnTerrain, wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const invCell = 1 / hf.cellSize;
  const maxGrid = hf.gridSize - 1;
  const clamp = (v: number) => (v < 0 ? 0 : v > maxGrid ? maxGrid : v);
  return (
    clamp(Math.round((wz + half) * invCell)) * hf.gridSize +
    clamp(Math.round((wx + half) * invCell))
  );
};

const maxWetNeighborLevel = (hf: ColumnTerrain, idx: number, wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const cellSize = hf.size / (hf.gridSize - 1);
  const x0 = Math.floor(Math.max(0, Math.min(hf.gridSize - 1.0001, (wx + half) / cellSize)));
  const z0 = Math.floor(Math.max(0, Math.min(hf.gridSize - 1.0001, (wz + half) / cellSize)));
  let maxWater = -Infinity;
  const check = (ci: number) => {
    const wl = hf.waterLevel[ci]!;
    if (hasStandingWater(wl, Math.round(hf.heights[ci]!)) && wl > maxWater) maxWater = wl;
  };
  for (const dz of [0, 1]) {
    const row = (z0 + dz) * hf.gridSize;
    for (const dx of [0, 1]) check(row + x0 + dx);
  }
  const ix = idx % hf.gridSize;
  const iz = (idx - ix) / hf.gridSize;
  if (ix > 0) check(idx - 1);
  if (ix + 1 < hf.gridSize) check(idx + 1);
  if (iz > 0) check(idx - hf.gridSize);
  if (iz + 1 < hf.gridSize) check(idx + hf.gridSize);
  return maxWater;
};

export const columnTopHeight = (hf: ColumnTerrain, idx: number, wx: number, wz: number): number => {
  const rawH = Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz));
  const bedTop = Math.round(hf.heights[idx]!);
  if (hasStandingWater(hf.waterLevel[idx]!, bedTop)) return Math.min(rawH, bedTop);
  const maxWet = maxWetNeighborLevel(hf, idx, wx, wz);
  if (maxWet > rawH - 0.05) {
    if (bedTop > rawH) return Math.max(rawH, Math.min(bedTop, Math.ceil(maxWet)));
    if (bedTop === hf.seaLevel) return hf.seaLevel + 1;
  }
  return rawH;
};

const sampleOverlandArc = (
  points: readonly (readonly [number, number, number])[],
  heights: Float32Array,
  riverMask: Float32Array,
  gridSize: number,
  size: number,
  skipDeck?: (x: number, z: number) => boolean,
  sampleTunnelY?: (x: number, z: number) => number | null,
) => {
  const [arc, elev]: [number[], number[]] = [[], []];
  let totalArc = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]!;
    if (i > 0) totalArc += Math.hypot(p[0] - points[i - 1]![0], p[2] - points[i - 1]![2]);
    if (sampleGridBilinear(riverMask, gridSize, size, p[0], p[2]) >= 0.02 || skipDeck?.(p[0], p[2]))
      continue;
    arc.push(totalArc);
    elev.push(
      sampleTunnelY?.(p[0], p[2]) ?? sampleGridBilinear(heights, gridSize, size, p[0], p[2]),
    );
  }
  return { arc, elev };
};

export const measureRoadTerrainSlope = (
  points: readonly (readonly [number, number, number])[],
  maxSlopeLimit: number,
  heights: Float32Array,
  riverMask: Float32Array,
  gridSize: number,
  size: number,
  skipDeck?: (x: number, z: number) => boolean,
  sampleTunnelY?: (x: number, z: number) => number | null,
): number => {
  if (points.length < 2) return 0;
  const { arc, elev } = sampleOverlandArc(
    points,
    heights,
    riverMask,
    gridSize,
    size,
    skipDeck,
    sampleTunnelY,
  );
  if (arc.length < 2) return 0;
  const totalLen = arc[arc.length - 1]! - arc[0]!;
  if (totalLen <= 1e-4) return 0;
  const minSpan = Math.max(
    8,
    Math.min(totalLen, Math.ceil(1.0 / Math.max(0.04, maxSlopeLimit * 0.22))),
  );
  let [maxSlope, j] = [0, 1];
  for (let i = 0; i < arc.length - 1; i += 1) {
    while (j < arc.length - 1 && arc[j]! - arc[i]! < minSpan - 1e-4) j += 1;
    const ds = arc[j]! - arc[i]!;
    if (ds >= minSpan - 1e-4 || (i === 0 && j === arc.length - 1)) {
      maxSlope = Math.max(maxSlope, Math.abs(elev[j]! - elev[i]!) / ds);
    }
  }
  return maxSlope;
};

export const computeSoilDepth = (
  slope: number,
  erosion: number,
  sediment: number,
  altAboveSea = 0,
): number => {
  const depth =
    0.62 +
    erosion * 0.28 +
    Math.max(-0.35, Math.min(0.65, sediment * 0.25)) -
    Math.max(0, slope - 0.52) * 0.78 -
    Math.max(0, altAboveSea - 48) * 0.0065;
  return depth > 0 ? depth : 0;
};

interface SplinePoint {
  readonly x: number;
  readonly y: number;
}

const CONTINENTALNESS_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: -1.0 },
  { x: -0.55, y: -0.82 },
  { x: -0.22, y: -0.26 },
  { x: -0.05, y: 0.0 },
  { x: 0.03, y: 0.04 },
  { x: 0.25, y: 0.072 },
  { x: 0.36, y: 0.16 },
  { x: 0.56, y: 0.44 },
  { x: 0.8, y: 0.78 },
  { x: 1.0, y: 1.0 },
];
const EROSION_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: 1.32 },
  { x: -0.55, y: 1.06 },
  { x: -0.2, y: 0.68 },
  { x: 0.15, y: 0.24 },
  { x: 0.5, y: 0.06 },
  { x: 1.0, y: 0.03 },
];
const EROSION_UPLIFT_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: 0.34 },
  { x: -0.55, y: 0.25 },
  { x: -0.15, y: 0.11 },
  { x: 0.2, y: 0.02 },
  { x: 1.0, y: 0.0 },
];
const PV_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: -0.24 },
  { x: -0.55, y: -0.05 },
  { x: -0.15, y: 0.0 },
  { x: 0.2, y: 0.05 },
  { x: 0.55, y: 0.54 },
  { x: 0.84, y: 0.88 },
  { x: 1.0, y: 1.0 },
];
const ALPINE_EROSION_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: 1.62 },
  { x: -0.55, y: 1.18 },
  ...EROSION_SPLINE.slice(2),
];
const ALPINE_UPLIFT_SPLINE: readonly SplinePoint[] = [
  { x: -1.0, y: 0.48 },
  { x: -0.55, y: 0.28 },
  ...EROSION_UPLIFT_SPLINE.slice(2),
];
const ALPINE_PV_SPLINE: readonly SplinePoint[] = [
  ...PV_SPLINE.slice(0, 5),
  { x: 0.84, y: 0.92 },
  { x: 1.0, y: 1.12 },
];

const foldPeaksValleys = (weirdness: number): number => 1 - Math.abs(3 * Math.abs(weirdness) - 2);

const knotSlope = (points: readonly SplinePoint[], idx: number, secant: number): number => {
  if (idx === 0 || idx >= points.length - 1) return secant;
  const [prev, cur, next] = [points[idx - 1]!, points[idx]!, points[idx + 1]!];
  const sPrev = (cur.y - prev.y) / Math.max(1e-8, cur.x - prev.x);
  const sNext = (next.y - cur.y) / Math.max(1e-8, next.x - cur.x);
  return sPrev * sNext <= 0 ? 0 : (2 * sPrev * sNext) / (sPrev + sNext);
};

const evalSpline = (points: readonly SplinePoint[], x: number): number => {
  const n = points.length;
  if (n === 0) return 0;
  if (n === 1 || x <= points[0]!.x) return points[0]!.y;
  if (x >= points[n - 1]!.x) return points[n - 1]!.y;
  let seg = n - 2;
  for (let i = 0; i < n - 1; i += 1) {
    if (x <= points[i + 1]!.x) {
      seg = i;
      break;
    }
  }
  const [p0, p1] = [points[seg]!, points[seg + 1]!];
  const dx = p1.x - p0.x;
  if (dx <= 1e-8) return p0.y;
  const secant = (p1.y - p0.y) / dx;
  const m0 = seg === 0 ? secant : knotSlope(points, seg, secant);
  const m1 = seg + 1 === n - 1 ? secant : knotSlope(points, seg + 1, secant);
  const t = (x - p0.x) / dx;
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    (2 * t3 - 3 * t2 + 1) * p0.y +
    (t3 - 2 * t2 + t) * dx * m0 +
    (-2 * t3 + 3 * t2) * p1.y +
    (t3 - t2) * dx * m1
  );
};

const ARCHIPELAGO_ISLANDS = 7;
const WARP_PRIMARY = 0.25;
const WARP_DETAIL = 0.09;
const LOBES = [0.13, 0.1, 0.07, 0.04] as const;
const MAX_LOBE = 0.34;
const warpStrength = (coastWarp: number) => (coastWarp <= 1e-4 ? 0 : coastWarp / 0.3);
const warpRadius = (radius: number) => Math.max(16, radius);

interface CompiledRegionField {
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

const precomputeArchipelago = (radius: number, seed: number): Float64Array => {
  const rng = createMulberry32(seed + 109, true);
  const data = new Float64Array(ARCHIPELAGO_ISLANDS * 3);
  for (let i = 0; i < ARCHIPELAGO_ISLANDS; i += 1) {
    const angle = (i / ARCHIPELAGO_ISLANDS) * Math.PI * 2 + rng() * 0.7;
    const offR = (0.14 + rng() * 0.54) * radius;
    data[i * 3] = Math.cos(angle) * offR;
    data[i * 3 + 1] = Math.sin(angle) * offR;
    data[i * 3 + 2] = (0.24 + rng() * 0.22) * radius;
  }
  return data;
};

const compileRegionField = (
  profiles: TerrainProfiles,
  spec: WorldRegionSpec,
  seaLevel: number,
  seed: number,
  ri: number,
  highRelief: boolean,
): CompiledRegionField => {
  const regionSeed = seed + ri * 7919;
  const climateIdx =
    spec.climate === undefined ? profiles.primary : profiles.labels.indexOf(spec.climate);
  const biasCutoff = 1.36 + spec.blend / Math.max(1, spec.radius);
  const strength = warpStrength(spec.coastWarp);
  const reach =
    warpRadius(spec.radius) *
    (biasCutoff * (1 + MAX_LOBE * strength) + Math.SQRT2 * (WARP_PRIMARY + WARP_DETAIL) * strength);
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
    baseTemp: profiles.climates[climateIdx]!.temperature,
    baseMoist: profiles.climates[climateIdx]!.humidity,
    regionSeed,
    isMassif: spec.landform === 'ridged_spire' || spec.landform === 'caldera',
    highRelief,
    ...(spec.landform === 'archipelago'
      ? { islands: precomputeArchipelago(spec.radius, regionSeed) }
      : {}),
  };
};

const warpedRegionDist = (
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
  const [f1, f2] = [1.45 / safeR, 3.2 / safeR];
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
  return (
    Math.hypot(dx + warpX, dz + warpZ) /
    (safeR * Math.max(0.55, 1 + (macroLobe + bayLobe) * warpScale))
  );
};

type LandformBiasFn = (
  r: CompiledRegionField,
  dx: number,
  dz: number,
  wDist: number,
  baseC: number,
  baseE: number,
) => RegionBias;

const LANDFORM_BIASES: Readonly<Record<WorldLandform, LandformBiasFn>> = {
  continent: (r, _dx, _dz, wDist, baseC, baseE) => {
    const cp = clamp01(r.coastalPlain);
    const shelf = smoothstep(1.2, 0.72, wDist);
    const inland = smoothstep(0.95 - cp * 0.52, 0.16, wDist);
    const noiseMod = (baseC + 0.5) * 0.2 * Math.min(1.4, r.coastWarp / 0.3);
    return {
      targetC: clampSigned(-0.14 + shelf * 0.38 + inland * 0.64 + noiseMod * shelf),
      targetE: clampSigned(baseE * 0.62 + 0.46 * cp * shelf * (1 - inland * 0.75) - 0.22 * inland),
      pvGain: (0.35 + 0.75 * r.ruggedness) * smoothstep(1.06, 0.32, wDist),
      strata: 0,
    };
  },
  island: (r, _dx, _dz, wDist, baseC, baseE) => {
    const shore = smoothstep(1.14, 0.52, wDist);
    const crest = smoothstep(0.68, 0.1, wDist);
    return {
      targetC: clampSigned(
        -0.18 +
          shore * 0.42 +
          crest * 0.54 +
          (baseC + 0.5) * 0.16 * Math.min(1.4, r.coastWarp / 0.3),
      ),
      targetE: clampSigned(baseE * 0.55 + 0.24 * shore * (1 - crest) - 0.36 * crest),
      pvGain: (0.4 + 0.95 * r.ruggedness) * shore,
      strata: 0,
    };
  },
  archipelago: (r, dx, dz, wDist, _baseC, baseE) => {
    const islands = r.islands!;
    let subLand = 0;
    for (let i = 0; i < ARCHIPELAGO_ISLANDS; i += 1) {
      const b = i * 3;
      const d = warpedRegionDist(
        dx - islands[b]!,
        dz - islands[b + 1]!,
        islands[b + 2]!,
        r.regionSeed + i * 29,
        r.coastWarp,
      );
      subLand = smax(subLand, smoothstep(1.12, 0.2, d), 0.16);
    }
    const land = Math.min(1, subLand + smoothstep(1.22, 0.68, wDist) * 0.28 * 0.35);
    return {
      targetC: clampSigned(-0.18 + land * 0.96),
      targetE: clampSigned(baseE * 0.5 + 0.22 * (1 - subLand) - 0.44 * subLand),
      pvGain: (0.45 + 0.9 * r.ruggedness) * (0.3 + 0.7 * subLand),
      strata: 0,
    };
  },
  basin: (r, dx, dz, wDist, _baseC, baseE) => {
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
  },
  alpine_valley: (r, dx, dz, wDist, _baseC, baseE) => {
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
  },
  canyon: (r, dx, dz, wDist) => {
    const safeR = Math.max(16, r.radius);
    const mesa = smoothstep(1.08, 0.46, wDist);
    const meander =
      fbm2d(dz * 0.006, dx * 0.003, r.regionSeed + 181, 3) * safeR * 0.34 +
      Math.sin((dz / safeR) * 3.4) * safeR * 0.16;
    if (!r.highRelief) {
      const gorgeCut = smoothstep(0.28, 1.08, Math.abs(dx - meander) / (safeR * 0.18));
      return {
        targetC: clampSigned(0.08 + mesa * (0.06 + 0.58 * gorgeCut)),
        targetE: clampSigned(0.52 * (1 - gorgeCut) - 0.42 * mesa * gorgeCut),
        pvGain: (0.35 + 0.75 * r.ruggedness) * mesa * gorgeCut,
        strata: mesa * gorgeCut * 0.88,
      };
    }
    const gorgeCut = smoothstep(0.22, 0.82, Math.abs(dx - meander) / (safeR * 0.22));
    const sideRavine =
      ridgedMultifractal2d(dx * 0.014, dz * 0.024, r.regionSeed + 409, 4) * gorgeCut;
    return {
      targetC: clampSigned(0.06 + mesa * (0.04 + 0.68 * gorgeCut + 0.12 * sideRavine)),
      targetE: clampSigned(0.58 * (1 - gorgeCut) - (0.56 + sideRavine * 0.22) * mesa * gorgeCut),
      pvGain: (0.4 + 0.85 * r.ruggedness) * mesa * gorgeCut,
      strata: mesa * gorgeCut * 0.94,
    };
  },
  caldera: (r, _dx, _dz, wDist, _baseC, baseE) => {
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
  },
  ridged_spire: (r, dx, dz, wDist, _baseC, baseE) => {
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
    const radialArete = Math.abs(
      Math.cos(Math.atan2(dz, dx) * 3 + hash2d(r.regionSeed, 7, 41) * 6.28),
    );
    const crest = clamp01(ridgeSpurs * 0.72 + radialArete * 0.28);
    return {
      targetC: clampSigned(0.14 + apron * 0.18 + core * (0.52 + crest * 0.24)),
      targetE: clampSigned((-0.82 - crest * 0.18) * core + baseE * 0.24 * (1 - core)),
      pvGain: 0.48 + (0.72 + 0.86 * r.ruggedness) * core * (0.65 + crest * 0.6),
      strata: core * 0.14,
    };
  },
};

const evalRimLift = (
  wx: number,
  wz: number,
  half: number,
  dwX: number,
  dwZ: number,
  seed: number,
  highRelief: boolean,
) => {
  const [nx, nz] = [(wx + dwX * 0.65) / half, (wz + dwZ * 0.65) / half];
  const edgeNoise = fbm2d(wx * 0.011, wz * 0.011, seed + 211, 3) * 0.1;
  const rawLift = smoothstep(
    0.56,
    0.96,
    0.6 * Math.max(Math.abs(nx), Math.abs(nz)) + 0.4 * Math.hypot(nx, nz) * 0.78 + edgeNoise,
  );
  const ridgeBoost =
    highRelief && rawLift > 0.2
      ? ridgedMultifractal2d(wx * 0.013, wz * 0.013, seed + 307, 4) * 0.22 * rawLift
      : 0;
  return Math.min(1, rawLift + ridgeBoost) * (nz > 0.2 ? smoothstep(0.14, 0.36, Math.abs(nx)) : 1);
};

const sampleClimate = (
  wx: number,
  wz: number,
  regions: readonly CompiledRegionField[],
  seed: number,
) => {
  let [bestWeight, bestClimateIdx, weightSum, tempSum, moistSum] = [
    -1,
    regions[0]?.climateIdx ?? 1,
    0,
    0,
    0,
  ];
  const jitter = fbm2d(wx * 0.018, wz * 0.018, seed + 433, 3);
  for (const r of regions) {
    const dist = Math.max(0, Math.hypot(wx - r.ax, wz - r.az) + jitter * r.radius * 0.22);
    const scaled = dist / r.climateScale;
    const w = Math.exp(-(scaled * scaled));
    tempSum += r.baseTemp * w;
    moistSum += r.baseMoist * w;
    weightSum += w;
    const localW = w * (1 + r.elevBias * smoothstep(r.rOuterW, r.rInnerW, dist));
    if (localW > bestWeight) {
      bestWeight = localW;
      bestClimateIdx = r.climateIdx;
    }
  }
  return {
    climateIdx: bestClimateIdx,
    temp: weightSum > 1e-6 ? tempSum / weightSum : 0.52,
    moist: weightSum > 1e-6 ? moistSum / weightSum : 0.55,
  };
};

const accumulateRegionBias = (
  wx: number,
  wz: number,
  baseC: number,
  baseE: number,
  regions: readonly CompiledRegionField[],
  acc: Float64Array,
): void => {
  let [maxW, sumPW, sumC, sumE, sumPvG, sumStrata, sumElev] = [0, 0, 0, 0, 0, 0, 0];
  for (const r of regions) {
    const [dx, dz] = [wx - r.ax, wz - r.az];
    if (dx * dx + dz * dz > r.biasRadiusSq) continue;
    const wDist = warpedRegionDist(dx, dz, r.radius, r.regionSeed, r.coastWarp);
    const w = smoothstep(r.biasCutoff, 0.82, wDist);
    if (w <= 1e-4) continue;
    const core = smoothstep(1.12, 0.28, wDist);
    const pW = w * (0.25 + core * 1.2 + (r.isMassif ? 1.4 * core : 0));
    const bias = LANDFORM_BIASES[r.landform](r, dx, dz, wDist, baseC, baseE);
    if (w > maxW) maxW = w;
    sumPW += pW;
    sumC += bias.targetC * pW;
    sumE += bias.targetE * pW;
    sumPvG += bias.pvGain * pW;
    sumStrata += bias.strata * pW;
    sumElev += r.aboveSea * pW;
  }
  acc.set([maxW, sumPW, sumC, sumE, sumPvG, sumStrata, sumElev]);
};

const applyBasinAndTalusPolish = (
  wx: number,
  wz: number,
  dwX: number,
  dwZ: number,
  edge: WorldTerrainEdge,
  rimLift: number,
  seed: number,
  cep: Float64Array,
): void => {
  let [c, e, pvG] = [cep[0]!, cep[1]!, cep[2]!];
  if (edge === 'landlocked') {
    const floorW = smoothstep(0.42, 0.04, rimLift);
    if (floorW > 1e-3) {
      const moraine = fbm2d((wx + dwX * 0.4) * 0.014, (wz - dwZ * 0.4) * 0.014, seed + 521, 3);
      const drumlin = fbm2d(wx * 0.022, wz * 0.022, seed + 641, 2);
      c += (moraine * 0.024 + drumlin * 0.01) * floorW;
      e += (-Math.abs(moraine) * 0.04 + drumlin * 0.06) * floorW;
      pvG += Math.max(0, moraine) * 0.05 * floorW;
    }
  }
  const cliffToe = smoothstep(-0.62, -0.34, e) * smoothstep(0.02, -0.22, e);
  const rimToe =
    edge === 'landlocked' ? smoothstep(0.06, 0.24, rimLift) * smoothstep(0.62, 0.28, rimLift) : 0;
  const talusW = Math.max(cliffToe * 0.65, rimToe);
  if (talusW > 1e-3) {
    const scree = fbm2d((wx + dwX * 0.5) * 0.028, (wz + dwZ * 0.5) * 0.028, seed + 709, 3);
    const fan = 1 - Math.abs(fbm2d(wx * 0.042, wz * 0.042, seed + 823, 2));
    c += scree * 0.036 * talusW;
    e += (0.045 + scree * 0.07 + fan * 0.05) * talusW;
    pvG += fan * 0.14 * talusW;
  }
  cep[0] = c;
  cep[1] = e;
  cep[2] = pvG;
};

const blendRegionAndRim = (
  baseC: number,
  baseE: number,
  rimLift: number,
  acc: Float64Array,
  out: Float64Array,
) => {
  const [maxW, sumPW, sumC, sumE, sumPvG, sumStrata, sumElev] = acc;
  const hasReg = sumPW! > 1e-5;
  let c = hasReg ? baseC * (1 - maxW!) + (sumC! / sumPW!) * maxW! : baseC;
  let e = hasReg ? baseE * (1 - maxW!) + (sumE! / sumPW!) * maxW! : baseE;
  let pvG = hasReg ? 1 - maxW! + (sumPvG! / sumPW!) * maxW! : 1;
  let elev = hasReg ? 72 * (1 - maxW!) + (sumElev! / sumPW!) * maxW! : 72;
  if (rimLift > 0) {
    c = Math.max(c, c * (1 - rimLift) + 0.86 * rimLift);
    e = e * (1 - rimLift * 0.75) - 0.68 * (rimLift * 0.75);
    pvG = Math.max(pvG, pvG * (1 - rimLift) + 0.95 * rimLift);
    elev = Math.max(elev, elev * (1 - rimLift) + 84 * rimLift);
  }
  out[0] = c;
  out[1] = e;
  out[2] = pvG;
  return { elev, strata: hasReg ? (sumStrata! / sumPW!) * maxW! : 0 };
};

const evalCellFields = (
  wx: number,
  wz: number,
  half: number,
  edge: WorldTerrainEdge,
  seed: number,
  highRelief: boolean,
  regions: readonly CompiledRegionField[],
  out: Float64Array,
  acc: Float64Array,
): void => {
  const dwX = fbm2d(wx * 0.0055, wz * 0.0055, seed + 101, 3) * 26;
  const dwZ = fbm2d(wx * 0.0055, wz * 0.0055, seed + 131, 3) * 26;
  const rimLift = edge === 'landlocked' ? evalRimLift(wx, wz, half, dwX, dwZ, seed, highRelief) : 0;
  let baseC: number;
  if (edge === 'landlocked') {
    const southChannel =
      wz > half * 0.62
        ? smoothstep(half * 0.62, half * 0.96, wz) *
          (1 - smoothstep(half * 0.14, half * 0.36, Math.abs(wx + dwX * 0.65)))
        : 0;
    const valleyC =
      0.16 +
      fbm2d((wx + dwX) * 0.0065, (wz + dwZ) * 0.0065, seed + 17, 4) * 0.13 -
      southChannel * 0.14;
    baseC = valleyC * (1 - rimLift) + 0.88 * rimLift;
  } else {
    baseC = -0.82 + fbm2d((wx + dwX) * 0.006, (wz + dwZ) * 0.006, seed + 17, 4) * 0.18;
  }
  const rawE = fbm2d((wx - dwZ * 0.6) * 0.0085, (wz + dwX * 0.6) * 0.0085, seed + 137, 4) * 0.82;
  const baseE =
    edge === 'landlocked'
      ? (rawE + 0.18 * (1 - rimLift)) * (1 - rimLift * 0.85) - 0.68 * (rimLift * 0.85)
      : rawE;
  accumulateRegionBias(wx, wz, baseC, baseE, regions, acc);
  const { elev, strata } = blendRegionAndRim(baseC, baseE, rimLift, acc, out);
  applyBasinAndTalusPolish(wx, wz, dwX, dwZ, edge, rimLift, seed, out);
  const finalPvG = out[2]!;
  const w0 = fbm2d((wx + dwX * 1.15) * 0.011, (wz + dwZ * 1.15) * 0.011, seed + 271, 4);
  const w1 =
    fbm2d((wx * 0.866 - wz * 0.5) * 0.024, (wx * 0.5 + wz * 0.866) * 0.024, seed + 353, 3) *
    (finalPvG > 1 ? 0.36 : 0.26);
  const ridgeMix = highRelief ? smoothstep(0.85, 1.45, finalPvG) * 0.55 : 0;
  const foldedPv = foldPeaksValleys(clampSigned((w0 * 0.92 + w1) * 1.85));
  const arete = ridgeMix > 0.01 ? warpedRidged2d(wx, wz, 0.012, seed + 757, 22, 5) * 2 - 1 : 0;
  out[0] = clampSigned(out[0]!);
  out[1] = clampSigned(out[1]!);
  out[2] = clampSigned(foldedPv * (1 - ridgeMix) + arete * ridgeMix);
  out[3] = finalPvG;
  out[4] = strata;
  out[5] = elev;
};

const applyStrataTerracing = (landH: number, strata: number, highRelief: boolean): number => {
  const step = highRelief ? 7 : 6;
  const phase = landH / step;
  const [base, frac] = [Math.floor(phase), phase - Math.floor(phase)];
  if (!highRelief) {
    const terraced = (base + smoothstep(0.66, 1, frac) * 0.72 + frac * 0.28) * step;
    return landH * (1 - strata * 0.45) + terraced * (strata * 0.45);
  }
  const bench = (base + smoothstep(0.62, 1, frac) * 0.78 + frac * 0.22) * step;
  const subPhase = landH / 3;
  const subFrac = subPhase - Math.floor(subPhase);
  const micro = (Math.floor(subPhase) + smoothstep(0.7, 1, subFrac) * 0.65 + subFrac * 0.35) * 3;
  return landH * (1 - strata * 0.56) + (bench * 0.72 + micro * 0.28) * (strata * 0.56);
};

const evalGeomorphHeight = (
  wx: number,
  wz: number,
  seed: number,
  c: number,
  e: number,
  pv: number,
  pvGain: number,
  strata: number,
  elevScale: number,
  seaLevel: number,
  oceanFloor: number,
  highRelief: boolean,
): number => {
  const cVal = evalSpline(CONTINENTALNESS_SPLINE, c);
  if (cVal <= 0) return seaLevel + cVal * (seaLevel - oceanFloor);
  const eMult = evalSpline(highRelief ? ALPINE_EROSION_SPLINE : EROSION_SPLINE, e);
  const eUplift = evalSpline(highRelief ? ALPINE_UPLIFT_SPLINE : EROSION_UPLIFT_SPLINE, e);
  const pvVal = evalSpline(highRelief ? ALPINE_PV_SPLINE : PV_SPLINE, pv) * pvGain;
  const cragW = highRelief ? smoothstep(0.55, 1.35, pvGain) * smoothstep(0.0, -0.55, e) : 0;
  const crag =
    cragW > 0.01
      ? (ridgedMultifractal2d(wx * 0.028, wz * 0.028, seed + 613, 4) - 0.35) * cragW * 0.24
      : 0;
  const normLand = highRelief
    ? Math.max(0.015, cVal * 0.64 + eUplift * 0.44 + pvVal * eMult * 0.3 + crag)
    : Math.max(0.015, cVal * 0.66 + eUplift * 0.42 + pvVal * eMult * 0.28);
  const landH = seaLevel + normLand * elevScale;
  return strata > 0.01 ? applyStrataTerracing(landH, strata, highRelief) : landH;
};

/** Generates 3-field spline geomorphology heightfield and climate fields from `WorldSourceUnit`. */
export const generateMacroTerrain = (
  profiles: TerrainProfiles,
  source: WorldSourceUnit,
  highRelief: boolean,
) => {
  const { size, seaLevel, oceanFloor, seed, chunkSize, chunkQuads, edge } = source.terrain;
  const regions = source.regions.map((r, ri) =>
    compileRegionField(profiles, r, seaLevel, seed, ri, highRelief),
  );
  const gridSize = Math.round(size / chunkSize) * chunkQuads + 1;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;
  const climates = new Uint8Array(count);
  const erosionField = new Float32Array(count);
  const heights = new Float32Array(count);
  const temperature = new Float32Array(count);
  const moisture = new Float32Array(count);
  const scratch = new Float64Array(6);
  const acc = new Float64Array(7);
  const half = size * 0.5;
  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    const rowBase = gz * gridSize;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const idx = rowBase + gx;
      evalCellFields(wx, wz, half, edge, seed, highRelief, regions, scratch, acc);
      const cl = sampleClimate(wx, wz, regions, seed);
      const [c, e, pv, pvGain, strata, elevScale] = [
        Math.fround(scratch[0]!),
        Math.fround(scratch[1]!),
        Math.fround(scratch[2]!),
        Math.fround(scratch[3]!),
        Math.fround(scratch[4]!),
        Math.fround(scratch[5]!),
      ];
      climates[idx] = cl.climateIdx;
      erosionField[idx] = e;
      const h = evalGeomorphHeight(
        wx,
        wz,
        seed,
        c,
        e,
        pv,
        pvGain,
        strata,
        elevScale,
        seaLevel,
        oceanFloor,
        highRelief,
      );
      heights[idx] = h;
      const alt = Math.max(0, h - seaLevel);
      const noiseM = fbm2d(wx * 0.004, wz * 0.004, seed + 401, 3) * 0.14;
      temperature[idx] = clamp01(Math.fround(cl.temp) - alt * 0.0048);
      moisture[idx] = clamp01(Math.fround(cl.moist) + noiseM + (alt < 12 ? 0.1 : -alt * 0.001));
    }
  }
  return {
    gridSize,
    cellSize,
    heights,
    erosionField,
    temperature,
    moisture,
    climates,
    climateProfiles: profiles.climates,
    primaryClimate: profiles.primary,
  };
};

interface CellGrid {
  readonly size: number;
  readonly end: number;
  readonly worldAt: (cell: number) => number;
}
interface SettlementProtection {
  readonly at: readonly [number, number];
  readonly radius: number;
  readonly safeZone: number;
}
interface ZoneProtection {
  readonly bounds: {
    readonly minX: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxZ: number;
  };
}

const firstMatching = (start: number, end: number, matches: (cell: number) => boolean): number => {
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (matches(mid)) end = mid;
    else start = mid + 1;
  }
  return start;
};

const nearestCell = ({ end, worldAt }: CellGrid, center: number): number => {
  const right = firstMatching(1, end, (cell) => worldAt(cell) >= center);
  if (right === 1 || right === end) return Math.min(right, end - 1);
  return center - worldAt(right - 1) <= worldAt(right) - center ? right - 1 : right;
};

const discSpan = (
  nearest: number,
  end: number,
  contains: (cell: number) => boolean,
): readonly [number, number] | undefined =>
  contains(nearest)
    ? [
        firstMatching(1, nearest, contains),
        firstMatching(nearest + 1, end, (cell) => !contains(cell)),
      ]
    : undefined;

const addDisc = (events: Int32Array, grid: CellGrid, settlement: SettlementProtection): void => {
  const { end, size, worldAt } = grid;
  const [cx, cz] = settlement.at;
  const rSq = (Math.max(settlement.radius, settlement.safeZone) + 4) ** 2;
  const [nearestX, nearestZ] = [nearestCell(grid, cx), nearestCell(grid, cz)];
  const dxAtCenter = worldAt(nearestX) - cx;
  const zSpan = discSpan(nearestZ, end, (z) => dxAtCenter ** 2 + (worldAt(z) - cz) ** 2 <= rSq);
  if (!zSpan) return;
  for (let z = zSpan[0]; z < zSpan[1]; z += 1) {
    const dz = worldAt(z) - cz;
    const xSpan = discSpan(nearestX, end, (x) => (worldAt(x) - cx) ** 2 + dz * dz <= rSq);
    if (xSpan) {
      events[z * size + xSpan[0]]! += 1;
      events[z * size + xSpan[1]]! -= 1;
    }
  }
};

const buildCragProtection = (
  size: number,
  cellSize: number,
  settlements: readonly SettlementProtection[],
  zones: readonly ZoneProtection[],
): Uint8Array => {
  const mask = new Uint8Array(size * size);
  if (settlements.length === 0 && zones.length === 0) return mask;
  const end = size - 1;
  const halfWorld = end * cellSize * 0.5;
  const grid: CellGrid = { size, end, worldAt: (cell) => cell * cellSize - halfWorld };
  const events = new Int32Array(mask.length);
  for (const s of settlements) addDisc(events, grid, s);
  for (const { bounds: b } of zones) {
    const left = firstMatching(1, end, (x) => grid.worldAt(x) >= b.minX - 2);
    const right = firstMatching(left, end, (x) => grid.worldAt(x) > b.maxX + 2);
    if (left === right) continue;
    const top = firstMatching(1, end, (z) => grid.worldAt(z) >= b.minZ - 2);
    const bottom = firstMatching(top, end, (z) => grid.worldAt(z) > b.maxZ + 2);
    for (let z = top; z < bottom; z += 1) {
      events[z * size + left]! += 1;
      events[z * size + right]! -= 1;
    }
  }
  for (let z = 1; z < end; z += 1) {
    const row = z * size;
    let coverage = 0;
    for (let x = 1; x < end; x += 1) {
      coverage += events[row + x]!;
      mask[row + x] = coverage > 0 ? 1 : 0;
    }
  }
  return mask;
};

interface CragProtectMask {
  readonly lockedPads: Uint8Array;
  readonly riverMask: Float32Array;
  readonly roadMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly seaLevel: number;
  readonly protectedAreas: Uint8Array;
}

const hasNearbyWater = (
  x: number,
  z: number,
  gridSize: number,
  riverMask: Float32Array,
  waterLevel: Float32Array,
): boolean => {
  const [z0, z1] = [Math.max(0, z - 2), Math.min(gridSize - 1, z + 2)];
  const [x0, x1] = [Math.max(0, x - 2), Math.min(gridSize - 1, x + 2)];
  for (let nz = z0; nz <= z1; nz += 1) {
    const row = nz * gridSize;
    for (let nx = x0; nx <= x1; nx += 1) {
      if ((riverMask[row + nx] ?? 0) > 0.05 || (waterLevel[row + nx] ?? -1e6) > -1e5) return true;
    }
  }
  return false;
};

const isProtectedCragCell = (
  x: number,
  z: number,
  gridSize: number,
  idx: number,
  snapH: number,
  mask: CragProtectMask,
): boolean =>
  mask.protectedAreas[idx] === 1 ||
  Boolean(mask.lockedPads[idx]) ||
  (mask.riverMask[idx] ?? 0) > 0.05 ||
  (mask.roadMask[idx] ?? 0) > 0.05 ||
  snapH <= mask.seaLevel + 3 ||
  (mask.waterLevel[idx] ?? -1e6) > -1e5 ||
  hasNearbyWater(x, z, gridSize, mask.riverMask, mask.waterLevel);

/** Injects 1 m domain-warped crag/fracture noise on steep unprotected slopes prior to quantization. */
export const applyProtectedCragFracture = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  seed: number,
  seaLevel: number,
  zones: readonly ZoneProtection[],
  hydro: { readonly riverMask: Float32Array; readonly waterLevel: Float32Array },
  layout: {
    readonly settlements: readonly SettlementProtection[];
    readonly lockedPads: Uint8Array;
    readonly roadMask: Float32Array;
  },
): void => {
  if (gridSize < 16) return;
  const mask: CragProtectMask = {
    lockedPads: layout.lockedPads,
    riverMask: hydro.riverMask,
    roadMask: layout.roadMask,
    waterLevel: hydro.waterLevel,
    seaLevel,
    protectedAreas: buildCragProtection(gridSize, cellSize, layout.settlements, zones),
  };
  const delay = 2;
  const pending = Array.from({ length: delay + 1 }, () => new Float32Array(gridSize));
  const commit = (row: number) => heights.set(pending[row % pending.length]!, row * gridSize);
  const [inv2Cell, invCell, maxIdx] = [
    0.5 / Math.max(1, cellSize),
    1 / Math.max(1, cellSize),
    gridSize - 1,
  ];
  const minFloor = seaLevel + 3;
  for (let z = 1; z < maxIdx; z += 1) {
    const rowBase = z * gridSize;
    const output = pending[z % pending.length]!;
    output.set(heights.subarray(rowBase, rowBase + gridSize));
    const wz = z * cellSize;
    for (let x = 1; x < maxIdx; x += 1) {
      const idx = rowBase + x;
      if (isProtectedCragCell(x, z, gridSize, idx, heights[idx]!, mask)) continue;
      const slope = Math.hypot(
        (heights[idx + 1]! - heights[idx - 1]!) * inv2Cell,
        (heights[idx + gridSize]! - heights[idx - gridSize]!) * inv2Cell,
      );
      if (slope <= 0.55) continue;
      const t = Math.min(1, (slope - 0.55) / 1.45);
      const weight = t * t * (3 - 2 * t);
      const wx = x * cellSize;
      const dwX = fbm2d(wx * 0.18, wz * 0.18, seed + 511, 3) * 1.5 * weight;
      const dwZ = fbm2d(wx * 0.18, wz * 0.18, seed + 577, 3) * 1.5 * weight;
      const warped = sampleCellBilinear(
        heights,
        gridSize,
        Math.max(0, Math.min(maxIdx, x + dwX * invCell)),
        Math.max(0, Math.min(maxIdx, z + dwZ * invCell)),
      );
      const ridge = Math.abs(fbm2d((wx + dwX) * 0.34, (wz + dwZ) * 0.34, seed + 613, 3));
      const fracture = (1 - ridge * 2) * 0.65 + (hash2d(x, z, seed + 887) - 0.5) * 0.12;
      output[x] = Math.max(-511, Math.min(511, Math.max(minFloor, warped + fracture * weight)));
    }
    if (z > delay) commit(z - delay);
  }
  for (let z = maxIdx - delay; z < maxIdx; z += 1) commit(z);
};

interface KdEntry<T, P extends Point> {
  readonly pos: P;
  readonly value: T;
  readonly order: number;
}
interface KdNode<T, P extends Point> {
  readonly entry: KdEntry<T, P>;
  readonly axis: number;
  readonly left: KdNode<T, P> | undefined;
  readonly right: KdNode<T, P> | undefined;
}

const buildKd = <T, P extends Point>(entries: KdEntry<T, P>[]): KdNode<T, P> | undefined => {
  if (!entries.length) return undefined;
  let [axis, widest] = [0, -1];
  for (let i = 0; i < entries[0]!.pos.length; i += 1) {
    let [min, max] = [Infinity, -Infinity];
    for (const { pos } of entries) {
      min = Math.min(min, pos[i]!);
      max = Math.max(max, pos[i]!);
    }
    if (max - min > widest) [widest, axis] = [max - min, i];
  }
  entries.sort((a, b) => a.pos[axis]! - b.pos[axis]!);
  const mid = Math.floor(entries.length / 2);
  return {
    entry: entries[mid]!,
    axis,
    left: buildKd(entries.slice(0, mid)),
    right: buildKd(entries.slice(mid + 1)),
  };
};

const isCloserEntry = (d: number, distance: number, order: number, first: number): boolean =>
  d < distance || (d === distance && order < first);

const queryNearestKd = <T, P extends Point>(
  root: KdNode<T, P> | undefined,
  target: P,
  distanceOf: (a: P, b: P) => number,
) => {
  let best: KdEntry<T, P> | undefined;
  let [distance, first, competitor] = [Infinity, Infinity, Infinity];
  const visit = (node: KdNode<T, P> | undefined): void => {
    if (!node) return;
    const { axis, entry, left, right } = node;
    const d = distanceOf(entry.pos, target);
    if (isCloserEntry(d, distance, entry.order, first)) {
      competitor = Math.min(competitor, distance);
      [distance, first, best] = [d, entry.order, entry];
    } else competitor = Math.min(competitor, d);
    const delta = target[axis]! - entry.pos[axis]!;
    visit(delta < 0 ? left : right);
    const far = delta < 0 ? right : left;
    if (!far) return;
    if (Math.abs(delta) <= distance) visit(far);
    else competitor = Math.min(competitor, Math.abs(delta));
  };
  visit(root);
  return best && { value: best.value, distance, gap: competitor - distance };
};

const indexPoints = <T, P extends Point>(
  points: readonly { readonly pos: P; readonly value: T }[],
  distanceOf: (a: P, b: P) => number,
) => {
  const root = buildKd(points.map((point, order) => ({ ...point, order })));
  return (target: P) => queryNearestKd(root, target, distanceOf);
};

export const indexNearestPoint = <T>(
  points: readonly { readonly pos: Point3; readonly value: T }[],
) => indexPoints(points, (p, t) => Math.hypot(p[0] - t[0], p[1] - t[1], p[2] - t[2]));

export const indexNearestPoint2d = <T>(
  points: readonly { readonly pos: Point2; readonly value: T }[],
) => indexPoints(points, (p, t) => Math.hypot(p[0] - t[0], p[1] - t[1]));
