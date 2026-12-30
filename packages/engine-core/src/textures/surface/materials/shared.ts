import type { RecordEntry } from '../../../project/stdlib/records';
import { reliefLimit } from '../../procedural/relief';
import { clamp, clamp01 } from '@ashfox/internal-contracts';
import {
  STOCK_ART_TARGETS,
  ART_DIRECTION_BOUNDS,
} from '../../../../../library/sdk/spec/artDirection';
import { hash2d } from '../../../math/noise';
import { weightedSrgbLuminance } from '../../color';
import type { LinearTriple } from '../../procedural/contract';
import { fract, mixRgb, tileNoiseInt, vertexHash } from '../../procedural/noise';

/** Canonical physical repeat extent of one voxel face tile in metres. */
const TILE_REPEAT_EXTENT_M = 1;

/** Peak-frequency multiplier compensating the ~0.377x transfer ratio of the half-period Laplacian. */
const LAPLACIAN_PEAK_MULTIPLIER = 2.65;

/** Inverse empirical std of zero-mean half-period Laplacian band-pass periodic value noise. */
const INV_BANDPASS_LAPLACIAN_STD = 1 / 0.222;

const MICRO_RELIEF_SEED_OFFSET = 613;
const MAX_MICRO_RELIEF_CACHE = 8;
const MAX_MICRO_RELIEF_CELLS = 262144;

export type BoundMaterialProfile = RecordEntry<'palette_material'>['value'];

/** Full correlated per-texel PBR sample emitted by structured material generators. */
export interface MaterialSample {
  readonly height: number;
  readonly rgb: LinearTriple;
  readonly roughness: number;
}

type RawLayer = RecordEntry<'surface_texture'>['value']['layers'][number];
export type Layer = Omit<RawLayer, 'bevel' | 'fracture_density' | 'nails'> &
  Partial<Pick<RawLayer, 'bevel' | 'fracture_density' | 'nails'>>;

export interface MaterialContext {
  readonly colors: readonly LinearTriple[];
  readonly seed: number;
  readonly size: number;
  readonly quantizeSteps: number;
  readonly masonryCap?: boolean;
  readonly reliefDepthM: number;
  readonly profile?: BoundMaterialProfile;
}

type MaterialSymmetryPolicy = 'neutral' | 'masonry' | 'directional';

type PolicyLayerInput = Pick<Layer, 'kernel' | 'scale' | 'rows' | 'stagger' | 'bevel' | 'amount'>;

export const MASONRY_CAP_SUFFIX = '__cap';

export const isMasonryCapTile = (id: string): boolean => id.endsWith(MASONRY_CAP_SUFFIX);

const CLOSED_LEAF_SUFFIX = '__closed_leaf';
export const closedLeafTile = (id: string) => id + CLOSED_LEAF_SUFFIX;
export const isClosedLeaf = (id: string) => id.endsWith(CLOSED_LEAF_SUFFIX);
export const baseTileId = (id: string): string => {
  if (isClosedLeaf(id)) return id.slice(0, -CLOSED_LEAF_SUFFIX.length);
  return isMasonryCapTile(id) ? id.slice(0, -MASONRY_CAP_SUFFIX.length) : id;
};

export const masonryCapTileId = (id: string): string =>
  isMasonryCapTile(id) ? id : `${id}${MASONRY_CAP_SUFFIX}`;

const DIRECTIONAL_KERNELS: ReadonlySet<string> = new Set([
  'overhang',
  'turf',
  'bark',
  'planks',
  'plank_grain',
  'fibers',
  'strata',
  'stripes',
]);

/** Single canonical material-family policy derived solely from active layer & surface semantics. */
export const classifyMaterialSymmetry = (
  layers: readonly PolicyLayerInput[],
  directional = false,
): MaterialSymmetryPolicy => {
  let hasActive = false;
  let masonry: PolicyLayerInput | undefined;
  let hasBricks = false;
  let hasTiles = false;
  for (let i = 0; i < layers.length; i += 1) {
    const l = layers[i]!;
    if (l.amount <= 0) continue;
    hasActive = true;
    const k = l.kernel;
    if (DIRECTIONAL_KERNELS.has(k)) return 'directional';
    if (masonry === undefined && k === 'masonry_bevel') masonry = l;
    else if (k === 'bricks') hasBricks = true;
    else if (k === 'tiles') hasTiles = true;
  }
  if (!hasActive) return 'directional';
  if (masonry) {
    const cols = Math.max(1, Math.round(masonry.scale));
    const rows = Math.max(1, Math.round(masonry.rows ?? 2 * masonry.scale));
    const bevel = masonry.bevel ?? 0.08;
    const stagger = masonry.stagger ?? 0.5;
    return bevel >= 0.11 || (cols === rows && stagger === 0) ? 'neutral' : 'masonry';
  }
  if (hasBricks) return 'masonry';
  if (hasTiles && directional) return 'directional';
  return 'neutral';
};

/** True when a surface record gets a paired C4 `cols × cols` cap tile for `±Y` faces. */
export const hasMasonryCapSurface = (record: {
  readonly recipe:
    | { readonly schema: 'leaf_cluster' }
    | {
        readonly schema: 'surface_texture';
        readonly value: {
          readonly layers: readonly PolicyLayerInput[];
          readonly pigment?: BoundMaterialProfile;
        };
      };
  readonly value: { readonly side?: string };
}): boolean =>
  record.recipe.schema !== 'leaf_cluster' &&
  !record.value.side &&
  classifyMaterialSymmetry(record.recipe.value.layers, record.recipe.value.pigment?.directional) ===
    'masonry' &&
  record.recipe.value.layers.some((l) => l.amount > 0 && l.kernel === 'masonry_bevel');

/** Stock ranges for procedural variation of matte surfaces. */
const NONMETAL_ALBEDO_MIN = STOCK_ART_TARGETS.nonmetalAlbedoMin;
const NONMETAL_ALBEDO_MAX = STOCK_ART_TARGETS.nonmetalAlbedoMax;
export const DRY_ROUGHNESS_MIN = STOCK_ART_TARGETS.dryRoughnessMin;
export const DRY_ROUGHNESS_MAX = STOCK_ART_TARGETS.dryRoughnessMax;

export const primaryLayer = (layers: readonly PolicyLayerInput[]) => {
  let best = -1;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i]!;
    if (l.amount <= 0) continue;
    if (['masonry_bevel', 'plank_grain', 'bevel_frame', 'turf', 'ripples'].includes(l.kernel))
      return i;
    if (best < 0 || l.amount > layers[best]!.amount) best = i;
  }
  return best;
};

/**
 * Band-limits a physical spatial frequency (cycles/m) strictly below Nyquist per axis
 * for a tile spanning `repeatExtentM` metres at `size` texels.
 */
export const physicalCyclesPerTile = (
  freqCyclesPerM: number,
  size: number,
  repeatExtentM = TILE_REPEAT_EXTENT_M,
): number => {
  if (freqCyclesPerM <= 0 || size < 4) return 0;
  const maxCycles = reliefLimit(size);
  return Math.max(1, Math.min(maxCycles, Math.round(freqCyclesPerM * repeatExtentM)));
};

interface MicroReliefGrid {
  readonly fx: number;
  readonly fy: number;
  readonly seed: number;
  readonly c4: boolean;
  readonly stride: number;
  readonly data: Float64Array;
}

const microReliefCache: MicroReliefGrid[] = [];
let lastMicroReliefGrid: MicroReliefGrid | undefined;
let microReliefScratch = new Float64Array(0);

const buildMicroReliefGrid = (
  fx: number,
  fy: number,
  seed: number,
  c4: boolean,
): MicroReliefGrid => {
  const count = fx * fy;
  if (microReliefScratch.length < count) microReliefScratch = new Float64Array(count);
  const raw = microReliefScratch;
  for (let iy = 0; iy < fy; iy += 1) {
    const row = iy * fx;
    for (let ix = 0; ix < fx; ix += 1) {
      raw[row + ix] = vertexHash(ix, iy, fx, fy, seed, c4);
    }
  }
  const stride = fx + 1;
  const data = new Float64Array(stride * (fy + 1));
  for (let iy = 0; iy < fy; iy += 1) {
    const row = iy * fx;
    const rowUp = (iy === 0 ? fy - 1 : iy - 1) * fx;
    const rowDn = (iy + 1 === fy ? 0 : iy + 1) * fx;
    const dst = iy * stride;
    for (let ix = 0; ix < fx; ix += 1) {
      const xl = ix === 0 ? fx - 1 : ix - 1;
      const xr = ix + 1 === fx ? 0 : ix + 1;
      const nb = 0.25 * (raw[row + xr]! + raw[row + xl]! + raw[rowDn + ix]! + raw[rowUp + ix]!);
      data[dst + ix] = (raw[row + ix]! - nb) * INV_BANDPASS_LAPLACIAN_STD;
    }
    data[dst + fx] = data[dst]!;
  }
  data.copyWithin(fy * stride, 0, stride);
  return { fx, fy, seed, c4, stride, data };
};

const getMicroReliefGrid = (fx: number, fy: number, seed: number, c4: boolean): MicroReliefGrid => {
  const last = lastMicroReliefGrid;
  if (last && last.fx === fx && last.fy === fy && last.seed === seed && last.c4 === c4) {
    return last;
  }
  for (let i = 0; i < microReliefCache.length; i += 1) {
    const e = microReliefCache[i]!;
    if (e.fx === fx && e.fy === fy && e.seed === seed && e.c4 === c4) {
      lastMicroReliefGrid = e;
      return e;
    }
  }
  const grid = buildMicroReliefGrid(fx, fy, seed, c4);
  if (fx * fy <= MAX_MICRO_RELIEF_CELLS) {
    if (microReliefCache.length >= MAX_MICRO_RELIEF_CACHE) microReliefCache.shift();
    microReliefCache.push(grid);
  }
  lastMicroReliefGrid = grid;
  return grid;
};

const evalMicroReliefGrid = (grid: MicroReliefGrid, u: number, v: number): number => {
  const { fx, fy, stride, data } = grid;
  const fu = (u >= 0 && u < 1 ? u : u - Math.floor(u)) * fx;
  const fv = (v >= 0 && v < 1 ? v : v - Math.floor(v)) * fy;
  const x0 = fu | 0;
  const y0 = fv | 0;
  const tx = fu - x0;
  const ty = fv - y0;
  const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const ix = x0 >= fx ? 0 : x0;
  const iy = y0 >= fy ? 0 : y0;
  const row0 = iy * stride + ix;
  const row1 = row0 + stride;
  const a = data[row0]!;
  const ab = a + (data[row0 + 1]! - a) * sx;
  const c = data[row1]!;
  const cd = c + (data[row1 + 1]! - c) * sx;
  return ab + (cd - ab) * sy;
};

/**
 * Samples a zero-mean unit-RMS periodic signal on the discrete Laplacian lattice.
 */
export const sampleMicroRelief = (
  u: number,
  v: number,
  seed: number,
  size: number,
  profile: BoundMaterialProfile | undefined,
  c4 = false,
  repeatExtentM = TILE_REPEAT_EXTENT_M,
): number => {
  if (!profile?.frequency || !profile.rms_height) return 0;
  const [freqU, freqV] = profile.frequency as readonly [number, number];
  // Scale the pair together so a capped cross-grain axis still leaves
  // the long grain elongated. Round to periodic lattice counts only at the end.
  const peak = Math.max(freqU, freqV) * repeatExtentM;
  const multiplier = Math.min(LAPLACIAN_PEAK_MULTIPLIER, reliefLimit(size) / peak);
  const fx = physicalCyclesPerTile(freqU * multiplier, size, repeatExtentM);
  const fy = physicalCyclesPerTile(freqV * multiplier, size, repeatExtentM);
  if (fx <= 0 || fy <= 0) return 0;
  return evalMicroReliefGrid(
    getMicroReliefGrid(fx, fy, seed + MICRO_RELIEF_SEED_OFFSET, c4 && fx === fy),
    u,
    v,
  );
};

/** Converts a scaled unit-RMS relief signal to normalized `[0, 1]` tile height units. */
export const microSignalHeightDelta = (
  signal: number,
  profile: BoundMaterialProfile | undefined,
  reliefDepthM: number,
): number => (profile && reliefDepthM > 0 ? (signal * profile.rms_height) / reliefDepthM : 0);

/**
 * Derives micro-roughness about the resolved material baseline from the same scaled relief
 * signal that drives the normal (positive crests smoother, negative valleys/pores rougher).
 */
export const calibrateMicroRoughness = (
  profile: BoundMaterialProfile | undefined,
  signal: number,
  extraOffset = 0,
): number => {
  if (!profile) return 0;
  const rSig = signal < -2.2 ? -2.2 : signal > 2.2 ? 2.2 : signal;
  const raw = profile.roughness - rSig * profile.relief_roughness + extraOffset;
  if (profile.state === 'dry')
    return isDryNonmetal(profile.metallic, profile.roughness)
      ? clampDryRoughness(raw)
      : clamp(raw, 0, 1);
  return clamp(raw, ART_DIRECTION_BOUNDS.metalRoughnessMin, 1);
};

export const clampDryRoughness = (r: number): number =>
  clamp(r, DRY_ROUGHNESS_MIN, DRY_ROUGHNESS_MAX);

export const isDryNonmetal = (metallic: number, roughness: number): boolean =>
  metallic === 0 && roughness >= DRY_ROUGHNESS_MIN && roughness <= DRY_ROUGHNESS_MAX;

export const clampDryReflectance = (rgb: LinearTriple): LinearTriple => {
  const r = clamp(rgb[0], NONMETAL_ALBEDO_MIN, NONMETAL_ALBEDO_MAX);
  const g = clamp(rgb[1], NONMETAL_ALBEDO_MIN, NONMETAL_ALBEDO_MAX);
  const b = clamp(rgb[2], NONMETAL_ALBEDO_MIN, NONMETAL_ALBEDO_MAX);
  return r === rgb[0] && g === rgb[1] && b === rgb[2] ? rgb : [r, g, b];
};

export const edgeDist = (x: number): number => Math.abs(fract(x + 0.5) - 0.5);

export const signedHash = (x: number, y: number, seed: number): number =>
  hash2d(x, y, seed) * 2 - 1;

export const shiftRgbWarmth = (c: LinearTriple, warm: number, value: number): LinearTriple => [
  clamp01(c[0] * value * (1 + warm * 0.16)),
  clamp01(c[1] * value * (1 + warm * 0.03)),
  clamp01(c[2] * value * (1 - warm * 0.14)),
];

/** Detects neutral high-value multiplier ramps used by vertex-tinted props. */
export const isNeutralMultiplierRamp = (colors: readonly LinearTriple[]): boolean => {
  let lumaSum = 0;
  for (const c of colors) {
    const hi = Math.max(c[0], c[1], c[2]);
    const lo = Math.min(c[0], c[1], c[2]);
    if (hi - lo > 0.012) return false;
    lumaSum += weightedSrgbLuminance(c[0], c[1], c[2]);
  }
  return lumaSum / Math.max(1, colors.length) > 0.45;
};

/** Clamps a noise frequency safely below the tile's Nyquist limit to prevent aliasing. */
export const nyquistFreq = (freq: number, size: number, maxRatio = 0.36): number =>
  Math.max(4, Math.min(Math.round(freq), Math.max(4, Math.floor(size * maxRatio))));

/** High-frequency wear and pitting signal in [-1, 1] band-limited below Nyquist per axis. */
export const microWear = (
  u: number,
  v: number,
  seed: number,
  size: number,
  c4: boolean,
): number => {
  const fPit = nyquistFreq(112, size, 0.32);
  const fFine = nyquistFreq(180, size, 0.42);
  const pit = tileNoiseInt(u, v, fPit, fPit, seed + 409, c4) - 0.5;
  const scratchY = c4 ? fFine : Math.max(4, Math.floor(fFine * 0.35));
  const scratch = tileNoiseInt(u, v, fFine, scratchY, seed + 467, c4) - 0.5;
  return (pit * 0.65 + scratch * 0.35) * 2;
};

/** Crisp multi-octave mineral aggregate relief in [-1, 1] for stone/brick/plaster faces. */
export const mineralAggregate = (
  u: number,
  v: number,
  seed: number,
  size: number,
  c4: boolean,
): number => {
  const baseFreq = 48;
  const f1 = nyquistFreq(baseFreq, size, 0.24);
  const f2 = nyquistFreq(baseFreq * 2.1, size, 0.32);
  const f3 = nyquistFreq(baseFreq * 3.8, size, 0.42);
  const n1 = tileNoiseInt(u, v, f1, f1, seed + 17, c4) - 0.5;
  const n2 = tileNoiseInt(u, v, f2, f2, seed + 83, c4) - 0.5;
  const n3 = tileNoiseInt(u, v, f3, f3, seed + 193, c4) - 0.5;
  return (n1 * 0.5 + n2 * 0.32 + n3 * 0.18) * 2;
};

export const sampleRamp = (
  colors: readonly LinearTriple[],
  t: number,
  quantizeSteps = 0,
): LinearTriple => {
  const clamped = clamp01(t);
  const q = quantizeSteps > 0 ? Math.round(clamped * quantizeSteps) / quantizeSteps : clamped;
  const scaled = q * (colors.length - 1);
  const lo = Math.min(Math.floor(scaled), colors.length - 2);
  return mixRgb(colors[lo]!, colors[lo + 1]!, scaled - lo);
};

export const quantizeRgb = (rgb: LinearTriple, steps: number): LinearTriple => {
  if (steps <= 0) return rgb;
  return [
    Math.round(clamp01(rgb[0]) * steps) / steps,
    Math.round(clamp01(rgb[1]) * steps) / steps,
    Math.round(clamp01(rgb[2]) * steps) / steps,
  ];
};
