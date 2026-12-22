import { clamp01 } from '@ashfox/internal-contracts';
import {
  ART_DIRECTION_BOUNDS,
  getArtDirectionMaterial,
  getArtDirectionMicroRelief,
  isArtDirectionMaterialId,
  type ArtDirectionMaterialId,
  type ArtDirectionMaterialSpec,
  type ArtDirectionMicroReliefProfile,
} from '../../../../../library/sdk/spec/artDirection';
import { SURFACE_CLASSES } from '../../../../../library/sdk/spec/surface';
import { hash2d } from '../../../math/noise';
import type { LinearTriple } from '../../procedural/contract';
import { fract, mixRgb } from '../../procedural/noise';

/** Canonical physical repeat extent of one voxel face tile in metres. */
const TILE_REPEAT_EXTENT_M = 1;

/** Peak-frequency multiplier compensating the ~0.377x transfer ratio of the half-period Laplacian. */
const LAPLACIAN_PEAK_MULTIPLIER = 2.65;

/** Inverse empirical std of zero-mean half-period Laplacian band-pass periodic value noise. */
const INV_BANDPASS_LAPLACIAN_STD = 1 / 0.222;

const MICRO_RELIEF_SEED_OFFSET = 613;
const MAX_MICRO_RELIEF_CACHE = 8;
const MAX_MICRO_RELIEF_CELLS = 262144;

/** Prebound canonical palette optics and bake-only micro-relief profile for one material ID. */
export interface BoundMaterialProfile {
  readonly id: ArtDirectionMaterialId;
  readonly roughness: number;
  readonly relief: ArtDirectionMicroReliefProfile;
  readonly spec: ArtDirectionMaterialSpec;
}

/** Full correlated per-texel PBR sample emitted by structured material generators. */
export interface MaterialSample {
  readonly height: number;
  readonly rgb: LinearTriple;
  readonly roughness: number;
}

export interface MaterialContext {
  readonly colors: readonly LinearTriple[];
  readonly seed: number;
  readonly size: number;
  readonly quantizeSteps: number;
  readonly noiseScale: number;
  readonly surfaceMaterial?: string;
  readonly masonryCap?: boolean;
  readonly reliefDepthM?: number;
  readonly metallic?: number;
  readonly profile?: BoundMaterialProfile;
}

type MaterialSymmetryPolicy = 'neutral' | 'masonry' | 'directional';

interface PolicyLayerInput {
  readonly kernel: string;
  readonly scale: number;
  readonly rows?: number;
  readonly stagger?: number;
  readonly bevel?: number;
  readonly amount: number;
}

export const MASONRY_CAP_SUFFIX = '__cap';

export const isMasonryCapTile = (id: string): boolean => id.endsWith(MASONRY_CAP_SUFFIX);

export const baseTileId = (id: string): string =>
  isMasonryCapTile(id) ? id.slice(0, -MASONRY_CAP_SUFFIX.length) : id;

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
  surfaceMaterial?: string,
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
  if (hasTiles) {
    return surfaceMaterial === 'ceramic_tile' || surfaceMaterial === undefined
      ? 'directional'
      : 'neutral';
  }
  return 'neutral';
};

/** True when a surface record gets a paired C4 `cols × cols` cap tile for `±Y` faces. */
export const hasMasonryCapSurface = (record: {
  readonly recipe:
    | { readonly schema: 'leaf_cluster' }
    | {
        readonly schema: 'surface_texture';
        readonly value: { readonly layers: readonly PolicyLayerInput[] };
      };
  readonly value: { readonly side?: string; readonly opaque?: string; readonly material?: string };
}): boolean =>
  record.recipe.schema !== 'leaf_cluster' &&
  !record.value.side &&
  !record.value.opaque &&
  classifyMaterialSymmetry(record.recipe.value.layers, record.value.material) === 'masonry' &&
  record.recipe.value.layers.some((l) => l.amount > 0 && l.kernel === 'masonry_bevel');

const vertexHash = (ix: number, iy: number, px: number, py: number, seed: number, c4: boolean) => {
  if (!c4 || px !== py) return hash2d(ix, iy, seed);
  const x = ix >= 0 && ix < px ? ix : wrapIdx(ix, px);
  const y = iy >= 0 && iy < px ? iy : wrapIdx(iy, px);
  const rx = x === 0 ? 0 : px - x;
  const ry = y === 0 ? 0 : px - y;
  let bx = x;
  let by = y;
  if (ry < bx || (ry === bx && x < by)) {
    bx = ry;
    by = x;
  }
  if (rx < bx || (rx === bx && ry < by)) {
    bx = rx;
    by = ry;
  }
  if (y < bx || (y === bx && rx < by)) {
    bx = y;
    by = rx;
  }
  return hash2d(bx, by, seed);
};

/** Exact C4-symmetric toroidal multi-octave value noise in `[0, 1]`. */
export const c4Fbm2 = (
  u: number,
  v: number,
  basePeriod: number,
  octaves: number,
  seed: number,
): number => {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let p = Math.max(1, Math.round(basePeriod));
  for (let o = 0; o < octaves; o += 1) {
    sum += tileNoiseInt(u, v, p, p, seed + o * 101, true) * amp;
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
};

/** Maps Voronoi cell `(ix, iy)` in `[0, n)^2` to its canonical C4 orbit cell and inverse turn. */
export const c4CanonCell = (
  ix: number,
  iy: number,
  n: number,
): readonly [cx: number, cy: number, invTurn: number, fixed: boolean] => {
  const rx = n - 1 - ix;
  const ry = n - 1 - iy;
  const fixed = ix === rx && iy === ry;
  let bx = ix;
  let by = iy;
  let k = 0;
  if (ry < bx || (ry === bx && ix < by)) {
    bx = ry;
    by = ix;
    k = 1;
  }
  if (rx < bx || (rx === bx && ry < by)) {
    bx = rx;
    by = ry;
    k = 2;
  }
  if (iy < bx || (iy === bx && rx < by)) {
    bx = iy;
    by = rx;
    k = 3;
  }
  return [bx, by, (4 - k) & 3, fixed];
};

/** Canonical dry nonmetal reflectance and roughness bounds sourced from artDirection SSOT. */
export const NONMETAL_ALBEDO_MIN = ART_DIRECTION_BOUNDS.nonmetalAlbedoMin;
export const NONMETAL_ALBEDO_MAX = ART_DIRECTION_BOUNDS.nonmetalAlbedoMax;
export const DRY_ROUGHNESS_MIN = ART_DIRECTION_BOUNDS.dryRoughnessMin;
export const DRY_ROUGHNESS_MAX = ART_DIRECTION_BOUNDS.dryRoughnessMax;

const PROFILE_CACHE = new Map<string, BoundMaterialProfile>();

/** Prebinds canonical palette optics and bake-only micro-relief profile (fails closed on unknown ID). */
export const bindMaterialProfile = (id: string): BoundMaterialProfile => {
  const hit = PROFILE_CACHE.get(id);
  if (hit) return hit;
  const spec = getArtDirectionMaterial(id);
  const relief = getArtDirectionMicroRelief(id);
  const bound: BoundMaterialProfile = Object.freeze({
    id: spec.id as ArtDirectionMaterialId,
    roughness: spec.roughness,
    relief,
    spec,
  });
  PROFILE_CACHE.set(id, bound);
  return bound;
};

/** Closed semantic mapping from `SURFACE_CLASSES` IDs to canonical palette IDs. */
const SURFACE_CLASS_TO_MATERIAL_ID: Readonly<Record<string, ArtDirectionMaterialId>> = {
  stone: 'wall_stone',
  brick: 'wall_brick',
  cobble: 'road_cobble',
  plaster: 'wall_plaster',
  wood: 'wall_timber',
  metal: 'metal_iron',
  glass: 'glass_clear',
  ceramic_tile: 'roof_terracotta',
  soil: 'terrain_soil',
  foliage: 'terrain_meadow',
};

const findPrimaryKernel = (layers: readonly PolicyLayerInput[]): string | undefined => {
  let best: PolicyLayerInput | undefined;
  for (let i = 0; i < layers.length; i += 1) {
    const l = layers[i]!;
    if (l.amount <= 0) continue;
    if (l.kernel === 'masonry_bevel') return 'masonry_bevel';
    if (l.kernel === 'plank_grain') return 'plank_grain';
    if (l.kernel === 'bevel_frame') return 'bevel_frame';
    if (!best || l.amount > best.amount) best = l;
  }
  return best?.kernel;
};

const KERNEL_TO_MATERIAL_ID: Readonly<Record<string, ArtDirectionMaterialId>> = {
  turf: 'terrain_meadow',
  bark: 'wood_bark',
  plank_grain: 'wall_timber',
  planks: 'wall_timber',
  fibers: 'roof_thatch',
  bevel_frame: 'wall_stone',
  strata: 'terrain_rock',
  voronoi: 'terrain_rock',
  cracks: 'terrain_rock',
  micro_fracture: 'terrain_rock',
  ripples: 'road_dirt',
  speckle: 'terrain_soil',
  stripes: 'road_asphalt',
};

const resolveKernelMaterialId = (
  layers: readonly PolicyLayerInput[],
  kernel: string | undefined,
  colors: readonly LinearTriple[],
  surfaceMaterial?: string,
): ArtDirectionMaterialId => {
  if (kernel === 'masonry_bevel') {
    const m = layers.find((l) => l.amount > 0 && l.kernel === 'masonry_bevel')!;
    if ((m.bevel ?? 0.08) >= 0.11) return 'road_cobble';
    return getRampMeta(colors).isWarmClay ? 'wall_brick' : 'wall_stone';
  }
  if (kernel === 'bricks') return getRampMeta(colors).isWarmClay ? 'wall_brick' : 'wall_stone';
  if (kernel === 'tiles') {
    if (classifyMaterialSymmetry(layers, surfaceMaterial) === 'neutral') return 'wall_stone';
    return getRampMeta(colors).isWarmClay ? 'roof_terracotta' : 'roof_slate';
  }
  const direct = kernel !== undefined ? KERNEL_TO_MATERIAL_ID[kernel] : undefined;
  if (direct !== undefined) return direct;
  return getRampMeta(colors).isNaturalStone ? 'wall_stone' : 'wall_plaster';
};

/**
 * Resolves the canonical palette material ID from an explicit `surfaceMaterial`
 * or strictly from validated recipe optics/kernels (zero file-name heuristics).
 * Fails closed on any unknown explicit ID.
 */
export const resolveCanonicalMaterialId = (
  layers: readonly PolicyLayerInput[],
  colors: readonly LinearTriple[],
  metallic = 0,
  surfaceMaterial?: string,
): ArtDirectionMaterialId => {
  if (surfaceMaterial !== undefined) {
    if (isArtDirectionMaterialId(surfaceMaterial)) return surfaceMaterial;
    if (!Object.hasOwn(SURFACE_CLASSES, surfaceMaterial)) {
      throw new RangeError(`Unknown surface material id '${surfaceMaterial}'`);
    }
    const base = SURFACE_CLASS_TO_MATERIAL_ID[surfaceMaterial]!;
    if (metallic >= 0.5 && base !== 'glass_clear') return 'metal_iron';
    if (base === 'wall_timber' && layers.some((l) => l.amount > 0 && l.kernel === 'bark')) {
      return 'wood_bark';
    }
    if (base === 'wall_stone') {
      const k = findPrimaryKernel(layers);
      if (k === 'tiles' || k === 'strata' || k === 'voronoi' || k === 'cracks') {
        return resolveKernelMaterialId(layers, k, colors, surfaceMaterial);
      }
    }
    return base;
  }
  if (metallic >= 0.5) return 'metal_iron';
  return resolveKernelMaterialId(layers, findPrimaryKernel(layers), colors);
};

/** Returns the prebound profile on `ctx`, or resolves it from `ctx`'s semantic material ID. */
export const resolveBoundProfile = (ctx: MaterialContext): BoundMaterialProfile => {
  if (ctx.profile) return ctx.profile;
  return bindMaterialProfile(
    resolveCanonicalMaterialId([], ctx.colors, ctx.metallic ?? 0, ctx.surfaceMaterial),
  );
};

/**
 * Band-limits a physical spatial frequency (cycles/m) strictly below Nyquist per axis
 * for a tile spanning `repeatExtentM` metres at `size` texels.
 */
export const physicalCyclesPerTile = (
  freqCyclesPerM: number,
  size: number,
  repeatExtentM = TILE_REPEAT_EXTENT_M,
  maxNyquistRatio = 0.42,
): number => {
  if (freqCyclesPerM <= 0 || size < 4) return 0;
  const maxCycles = Math.max(1, Math.floor(size * maxNyquistRatio));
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
 * Samples the zero-mean unit-RMS periodic band-limited micro-relief signal scaled by
 * `noiseScale` without per-texel allocation using the precomputed discrete Laplacian lattice.
 * Exact zero mean, exact C4 symmetry when isotropic, and exact zero when `noiseScale === 0`
 * or `profile.policy === 'none'`.
 */
export const sampleMicroRelief = (
  u: number,
  v: number,
  seed: number,
  size: number,
  profile: BoundMaterialProfile,
  c4 = false,
  noiseScale = 1,
  repeatExtentM = TILE_REPEAT_EXTENT_M,
): number => {
  if (noiseScale === 0) return 0;
  const { relief } = profile;
  if (relief.policy === 'none' || relief.rmsHeightM <= 0) return 0;
  const fx = physicalCyclesPerTile(
    relief.freqUCyclesPerM * LAPLACIAN_PEAK_MULTIPLIER,
    size,
    repeatExtentM,
    0.44,
  );
  const fy = physicalCyclesPerTile(
    relief.freqVCyclesPerM * LAPLACIAN_PEAK_MULTIPLIER,
    size,
    repeatExtentM,
    0.44,
  );
  if (fx <= 0 || fy <= 0) return 0;
  const raw = evalMicroReliefGrid(
    getMicroReliefGrid(fx, fy, seed + MICRO_RELIEF_SEED_OFFSET, c4 && fx === fy),
    u,
    v,
  );
  return noiseScale === 1 ? raw : raw * noiseScale;
};

/** Converts a scaled unit-RMS relief signal to normalized `[0, 1]` tile height units. */
export const microSignalHeightDelta = (
  signal: number,
  profile: BoundMaterialProfile,
  reliefDepthM = 0.02,
): number => (reliefDepthM > 0 ? (signal * profile.relief.rmsHeightM) / reliefDepthM : 0);

/**
 * Derives micro-roughness about the resolved material baseline from the same scaled relief
 * signal that drives the normal (positive crests smoother, negative valleys/pores rougher).
 */
export const calibrateMicroRoughness = (
  profile: BoundMaterialProfile,
  signal: number,
  extraOffset = 0,
): number => {
  const rSig = signal < -2.2 ? -2.2 : signal > 2.2 ? 2.2 : signal;
  const raw = profile.roughness - rSig * profile.relief.roughnessFromRelief + extraOffset;
  if (profile.spec.surfaceState === 'dry') return clampDryRoughness(raw);
  return clampChannel(raw, ART_DIRECTION_BOUNDS.metalRoughnessMin, 1);
};

export const clampDryRoughness = (r: number): number =>
  r < DRY_ROUGHNESS_MIN ? DRY_ROUGHNESS_MIN : r > DRY_ROUGHNESS_MAX ? DRY_ROUGHNESS_MAX : r;

const clampChannel = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export const isDryNonmetal = (metallic: number, roughness: number): boolean =>
  metallic === 0 && roughness >= DRY_ROUGHNESS_MIN && roughness <= DRY_ROUGHNESS_MAX;

export const clampDryReflectance = (
  rgb: LinearTriple,
  minLuma = NONMETAL_ALBEDO_MIN,
  maxLuma = NONMETAL_ALBEDO_MAX,
): LinearTriple => {
  const lo = Math.max(NONMETAL_ALBEDO_MIN, minLuma);
  const hi = Math.min(NONMETAL_ALBEDO_MAX, maxLuma);
  const r = clampChannel(rgb[0], lo, hi);
  const g = clampChannel(rgb[1], lo, hi);
  const b = clampChannel(rgb[2], lo, hi);
  return r === rgb[0] && g === rgb[1] && b === rgb[2] ? rgb : [r, g, b];
};

/** Precomputed tile-invariant properties of a linear color ramp. */
interface RampMeta {
  readonly isNeutralMultiplier: boolean;
  readonly isNaturalStone: boolean;
  readonly isWarmClay: boolean;
  readonly mossTint: LinearTriple;
}

const rampMetaCache = new WeakMap<readonly LinearTriple[], RampMeta>();

export const wrapIdx = (value: number, mod: number): number => {
  if (value >= 0) {
    if (value < mod) return value + 0;
    const r = value - mod;
    return r < mod ? r : value % mod;
  }
  if (value >= -mod) {
    const r = value + mod;
    return r === mod ? 0 : r;
  }
  return ((value % mod) + mod) % mod;
};

export const edgeDist = (x: number): number => Math.abs(fract(x + 0.5) - 0.5);

export const signedHash = (x: number, y: number, seed: number): number =>
  hash2d(x, y, seed) * 2 - 1;

const clampRgb = (r: number, g: number, b: number): LinearTriple => [
  clamp01(r),
  clamp01(g),
  clamp01(b),
];

export const scaleRgb = (c: LinearTriple, s: number): LinearTriple =>
  clampRgb(c[0] * s, c[1] * s, c[2] * s);

export const shiftRgbWarmth = (c: LinearTriple, warm: number, value: number): LinearTriple =>
  clampRgb(
    c[0] * value * (1 + warm * 0.16),
    c[1] * value * (1 + warm * 0.03),
    c[2] * value * (1 - warm * 0.14),
  );

export const rgbLuma = (c: LinearTriple): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** Detects neutral high-value multiplier ramps used by vertex-tinted props. */
const isNeutralMultiplierRamp = (colors: readonly LinearTriple[]): boolean => {
  let lumaSum = 0;
  for (const c of colors) {
    const hi = Math.max(c[0], c[1], c[2]);
    const lo = Math.min(c[0], c[1], c[2]);
    if (hi - lo > 0.012) return false;
    lumaSum += rgbLuma(c);
  }
  return lumaSum / Math.max(1, colors.length) > 0.45;
};

let lastRampColors: readonly LinearTriple[] | undefined;
let lastRampMeta: RampMeta | undefined;

/** Returns cached tile-invariant metadata for a linear color ramp. */
export const getRampMeta = (colors: readonly LinearTriple[]): RampMeta => {
  if (colors === lastRampColors) return lastRampMeta!;
  let meta = rampMetaCache.get(colors);
  if (!meta) {
    const isNeutralMultiplier = isNeutralMultiplierRamp(colors);
    const mid = colors[Math.floor(colors.length / 2)]!;
    const hi = Math.max(mid[0], mid[1], mid[2]);
    const lo = Math.min(mid[0], mid[1], mid[2]);
    const sat = hi <= 1e-5 ? 1 : (hi - lo) / hi;
    const isNaturalStone = !isNeutralMultiplier && hi > 1e-5 && sat < 0.34 && rgbLuma(mid) < 0.55;
    const isWarmClay = mid[0] > mid[1] * 1.4 && mid[0] > mid[2] * 1.65;
    const dark = colors[0]!;
    const base = Math.max(0.025, rgbLuma(dark) * 0.9);
    const mossTint = clampRgb(base * 0.72, base * 1.18, base * 0.56);
    meta = { isNeutralMultiplier, isNaturalStone, isWarmClay, mossTint };
    rampMetaCache.set(colors, meta);
  }
  lastRampColors = colors;
  lastRampMeta = meta;
  return meta;
};

/**
 * Calibrates linear diffuse reflectance into the canonical nonmetal envelope while
 * leaving neutral prop multipliers untouched.
 */
export const calibrateDiffuse = (
  rgb: LinearTriple,
  colors: readonly LinearTriple[],
  maxLuma = NONMETAL_ALBEDO_MAX,
  minLuma = NONMETAL_ALBEDO_MIN,
): LinearTriple => {
  if (getRampMeta(colors).isNeutralMultiplier) return rgb;
  return clampDryReflectance(rgb, minLuma, maxLuma);
};

/** Scalar quantize + canonical nonmetal diffuse clamp emitting a single allocated LinearTriple. */
export const finalizeRgb = (
  r: number,
  g: number,
  b: number,
  isNeutralMultiplier: boolean,
  quantizeSteps: number,
  maxLuma = NONMETAL_ALBEDO_MAX,
  minLuma = NONMETAL_ALBEDO_MIN,
): LinearTriple => {
  let qr = r;
  let qg = g;
  let qb = b;
  if (quantizeSteps > 0) {
    qr = Math.round(clamp01(qr) * quantizeSteps) / quantizeSteps;
    qg = Math.round(clamp01(qg) * quantizeSteps) / quantizeSteps;
    qb = Math.round(clamp01(qb) * quantizeSteps) / quantizeSteps;
  }
  if (isNeutralMultiplier) return [qr, qg, qb];
  const lo = Math.max(NONMETAL_ALBEDO_MIN, minLuma);
  const hi = Math.min(NONMETAL_ALBEDO_MAX, maxLuma);
  return [clampChannel(qr, lo, hi), clampChannel(qg, lo, hi), clampChannel(qb, lo, hi)];
};

/** Clamps a noise frequency safely below the tile's Nyquist limit to prevent aliasing. */
export const nyquistFreq = (freq: number, size: number, maxRatio = 0.36): number =>
  Math.max(4, Math.min(Math.round(freq), Math.max(4, Math.floor(size * maxRatio))));

/** High-frequency wear and pitting signal in [-1, 1] band-limited below Nyquist per axis. */
export const microWear = (u: number, v: number, seed: number, size = 256, c4 = false): number => {
  const fPit = nyquistFreq(68, size, 0.32);
  const fFine = nyquistFreq(180, size, 0.42);
  const pit = sampleNoiseRow(wearPitRow, u, v, fPit, fPit, seed + 409, c4) - 0.5;
  const scratchY = c4 ? fFine : Math.max(4, Math.floor(fFine * 0.35));
  const scratch = sampleNoiseRow(wearFineRow, u, v, fFine, scratchY, seed + 467, c4) - 0.5;
  return (pit * 0.65 + scratch * 0.35) * 2;
};

/** Crisp multi-octave mineral aggregate relief in [-1, 1] for stone/brick/plaster faces. */
export const mineralAggregate = (
  u: number,
  v: number,
  seed: number,
  size = 256,
  baseFreq = 28,
  c4 = false,
): number => {
  const f1 = nyquistFreq(baseFreq, size, 0.24);
  const f2 = nyquistFreq(baseFreq * 2.1, size, 0.32);
  const f3 = nyquistFreq(baseFreq * 3.8, size, 0.42);
  const n1 = sampleNoiseRow(aggRow1, u, v, f1, f1, seed + 17, c4) - 0.5;
  const n2 = sampleNoiseRow(aggRow2, u, v, f2, f2, seed + 83, c4) - 0.5;
  const n3 = sampleNoiseRow(aggRow3, u, v, f3, f3, seed + 193, c4) - 0.5;
  return (n1 * 0.5 + n2 * 0.32 + n3 * 0.18) * 2;
};

export const sampleRamp = (
  colors: readonly LinearTriple[],
  t: number,
  quantizeSteps: number,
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

interface NoiseRowSlot {
  px: number;
  py: number;
  seed: number;
  c4: boolean;
  v: number;
  row: Float64Array;
}

const makeNoiseRowSlot = (maxPeriod: number): NoiseRowSlot => ({
  px: -1,
  py: -1,
  seed: 0,
  c4: false,
  v: NaN,
  row: new Float64Array(maxPeriod + 1),
});

const fillNoiseRow = (
  slot: NoiseRowSlot,
  v: number,
  px: number,
  py: number,
  seed: number,
  c4: boolean,
): void => {
  const fy = (v - Math.floor(v)) * py;
  const y0 = Math.floor(fy);
  const ty = fy - y0;
  const sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const iy0 = y0 >= py ? 0 : y0;
  const iy1 = iy0 + 1 >= py ? 0 : iy0 + 1;
  if (slot.row.length <= px) slot.row = new Float64Array(px + 1);
  const row = slot.row;
  for (let ix = 0; ix < px; ix += 1) {
    const a = vertexHash(ix, iy0, px, py, seed, c4);
    row[ix] = a + (vertexHash(ix, iy1, px, py, seed, c4) - a) * sy;
  }
  row[px] = row[0]!;
  slot.px = px;
  slot.py = py;
  slot.seed = seed;
  slot.c4 = c4;
  slot.v = v;
};

const sampleNoiseRow = (
  slot: NoiseRowSlot,
  u: number,
  v: number,
  px: number,
  py: number,
  seed: number,
  c4 = false,
): number => {
  if (slot.px !== px || slot.py !== py || slot.seed !== seed || slot.c4 !== c4 || slot.v !== v) {
    fillNoiseRow(slot, v, px, py, seed, c4);
  }
  const fx = (u >= 0 && u < 1 ? u : u - Math.floor(u)) * px;
  const x0 = fx | 0;
  const tx = fx - x0;
  const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const ix0 = x0 >= px ? 0 : x0;
  const a = slot.row[ix0]!;
  return a + (slot.row[ix0 + 1]! - a) * sx;
};

const wearPitRow = makeNoiseRowSlot(256);
const wearFineRow = makeNoiseRowSlot(256);
const aggRow1 = makeNoiseRowSlot(256);
const aggRow2 = makeNoiseRowSlot(256);
const aggRow3 = makeNoiseRowSlot(256);

interface TileNoiseRowSlot {
  px: number;
  py: number;
  seed: number;
  c4: boolean;
  v: number;
  sy: number;
  row0: Float64Array;
  row1: Float64Array;
}

const TILE_NOISE_SLOTS = 64;
const tileNoisePool: TileNoiseRowSlot[] = Array.from({ length: TILE_NOISE_SLOTS }, () => ({
  px: -1,
  py: -1,
  seed: 0,
  c4: false,
  v: NaN,
  sy: 0,
  row0: new Float64Array(65),
  row1: new Float64Array(65),
}));

const tileNoiseBucket = (px: number, py: number, seed: number, c4: boolean): number =>
  (Math.imul(px ^ (py << 9) ^ (c4 ? 0x5555 : 0), 0x9e3779b1) ^ Math.imul(seed, 0x85ebca6b)) >>> 26;

const fillTileNoiseRows = (
  slot: TileNoiseRowSlot,
  v: number,
  px: number,
  py: number,
  seed: number,
  c4: boolean,
): void => {
  const fy = (v - Math.floor(v)) * py;
  const y0 = Math.floor(fy);
  const ty = fy - y0;
  slot.sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
  const iy0 = y0 >= py ? 0 : y0;
  const iy1 = iy0 + 1 >= py ? 0 : iy0 + 1;
  if (slot.row0.length <= px) {
    slot.row0 = new Float64Array(px + 1);
    slot.row1 = new Float64Array(px + 1);
  }
  const r0 = slot.row0;
  const r1 = slot.row1;
  for (let ix = 0; ix < px; ix += 1) {
    r0[ix] = vertexHash(ix, iy0, px, py, seed, c4);
    r1[ix] = vertexHash(ix, iy1, px, py, seed, c4);
  }
  r0[px] = r0[0]!;
  r1[px] = r1[0]!;
  slot.px = px;
  slot.py = py;
  slot.seed = seed;
  slot.c4 = c4;
  slot.v = v;
};

/** Fast toroidal value noise in [0, 1] using pre-rounded positive integer periods. */
export const tileNoiseInt = (
  u: number,
  v: number,
  px: number,
  py: number,
  seed: number,
  c4 = false,
): number => {
  const bucket = tileNoiseBucket(px, py, seed, c4);
  let slot = tileNoisePool[bucket]!;
  if (slot.px !== px || slot.py !== py || slot.seed !== seed || slot.c4 !== c4 || slot.v !== v) {
    const alt = tileNoisePool[bucket ^ 1]!;
    if (alt.px === px && alt.py === py && alt.seed === seed && alt.c4 === c4 && alt.v === v) {
      slot = alt;
    } else {
      if (slot.v === v) slot = alt;
      fillTileNoiseRows(slot, v, px, py, seed, c4);
    }
  }
  const fx = (u >= 0 && u < 1 ? u : u - Math.floor(u)) * px;
  const x0 = fx | 0;
  const tx = fx - x0;
  const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const ix0 = x0 >= px ? 0 : x0;
  const r0 = slot.row0;
  const r1 = slot.row1;
  const a = r0[ix0]!;
  const ab = a + (r0[ix0 + 1]! - a) * sx;
  const c = r1[ix0]!;
  const cd = c + (r1[ix0 + 1]! - c) * sx;
  return ab + (cd - ab) * slot.sy;
};

/** Precomputed toroidal Voronoi cell grid (bounded cache) matching `periodicVoronoi2` bit-for-bit. */
interface VoronoiGrid {
  readonly cellsX: number;
  readonly cellsY: number;
  readonly jitter: number;
  readonly seed: number;
  readonly c4: boolean;
  readonly dxOff: Float64Array;
  readonly dyOff: Float64Array;
  readonly h1: Float64Array;
  readonly h2: Float64Array;
}

export interface VoronoiOut {
  f1Sq: number;
  f2Sq: number;
  f1: number;
  edge: number;
  cellHash: number;
  cellHash2: number;
}

const MAX_VORONOI_CACHE = 4;
const voronoiCache: VoronoiGrid[] = [];
let lastVoronoiGrid: VoronoiGrid | undefined;

const writeC4VoronoiCell = (
  idx: number,
  ix: number,
  iy: number,
  cellsX: number,
  jitter: number,
  seed: number,
  dxOff: Float64Array,
  dyOff: Float64Array,
  h1: Float64Array,
  h2: Float64Array,
): void => {
  const [cx, cy, invTurn, fixed] = c4CanonCell(ix, iy, cellsX);
  const jx = fixed ? 0 : (hash2d(cx, cy, seed) - 0.5) * jitter;
  const jy = fixed ? 0 : (hash2d(cx, cy, seed + 79) - 0.5) * jitter;
  const rx = [jx, -jy, -jx, jy][invTurn]!;
  const ry = [jy, jx, -jy, -jx][invTurn]!;
  dxOff[idx] = 0.5 + rx;
  dyOff[idx] = 0.5 + ry;
  h1[idx] = hash2d(cx, cy, seed + 193);
  h2[idx] = hash2d(cx, cy, seed + 311);
};

const populateVoronoiCells = (
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
  sym: boolean,
  dxOff: Float64Array,
  dyOff: Float64Array,
  h1: Float64Array,
  h2: Float64Array,
): void => {
  for (let iy = 0; iy < cellsY; iy += 1) {
    const row = iy * cellsX;
    for (let ix = 0; ix < cellsX; ix += 1) {
      const idx = row + ix;
      if (sym) {
        writeC4VoronoiCell(idx, ix, iy, cellsX, jitter, seed, dxOff, dyOff, h1, h2);
        continue;
      }
      dxOff[idx] = 0.5 + (hash2d(ix, iy, seed) - 0.5) * jitter;
      dyOff[idx] = 0.5 + (hash2d(ix, iy, seed + 79) - 0.5) * jitter;
      h1[idx] = hash2d(ix, iy, seed + 193);
      h2[idx] = hash2d(ix, iy, seed + 311);
    }
  }
};

const voronoiGridMatches = (
  entry: VoronoiGrid,
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
  sym: boolean,
): boolean =>
  entry.cellsX === cellsX &&
  entry.cellsY === cellsY &&
  entry.jitter === jitter &&
  entry.seed === seed &&
  entry.c4 === sym;

export const getVoronoiGrid = (
  cellsX: number,
  cellsY: number,
  jitter: number,
  seed: number,
  c4 = false,
): VoronoiGrid => {
  const sym = c4 && cellsX === cellsY;
  if (lastVoronoiGrid && voronoiGridMatches(lastVoronoiGrid, cellsX, cellsY, jitter, seed, sym)) {
    return lastVoronoiGrid;
  }
  const hit = voronoiCache.find((e) => voronoiGridMatches(e, cellsX, cellsY, jitter, seed, sym));
  if (hit) {
    lastVoronoiGrid = hit;
    return hit;
  }
  const total = cellsX * cellsY;
  const dxOff = new Float64Array(total);
  const dyOff = new Float64Array(total);
  const h1 = new Float64Array(total);
  const h2 = new Float64Array(total);
  populateVoronoiCells(cellsX, cellsY, jitter, seed, sym, dxOff, dyOff, h1, h2);
  const grid: VoronoiGrid = { cellsX, cellsY, jitter, seed, c4: sym, dxOff, dyOff, h1, h2 };
  if (total <= 4096) {
    if (voronoiCache.length >= MAX_VORONOI_CACHE) voronoiCache.shift();
    voronoiCache.push(grid);
  }
  lastVoronoiGrid = grid;
  return grid;
};

const evalVoronoiWrap = (
  gx: number,
  gy: number,
  cx: number,
  cy: number,
  grid: VoronoiGrid,
  out: VoronoiOut,
  withF1: boolean,
): void => {
  const { cellsX, cellsY, dxOff, dyOff, h1, h2 } = grid;
  let f1Sq = 81;
  let f2Sq = 81;
  let bestIdx = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy + oy;
    const iy = ry < 0 ? ry + cellsY : ry >= cellsY ? ry - cellsY : ry;
    const row = iy * cellsX;
    const dyBase = ry - gy;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx + ox;
      const ix = rx < 0 ? rx + cellsX : rx >= cellsX ? rx - cellsX : rx;
      const idx = row + ix;
      const dx = rx + dxOff[idx]! - gx;
      const dy = dyBase + dyOff[idx]!;
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        f2Sq = f1Sq;
        f1Sq = d2;
        bestIdx = idx;
      } else if (d2 < f2Sq) {
        f2Sq = d2;
      }
    }
  }
  const f1 = Math.sqrt(f1Sq);
  const f2 = Math.sqrt(f2Sq);
  out.f1Sq = f1Sq;
  out.f2Sq = f2Sq;
  out.f1 = withF1 ? f1 : 0;
  out.edge = f2 - f1;
  out.cellHash = h1[bestIdx]!;
  out.cellHash2 = h2[bestIdx]!;
};

/** Zero-allocation toroidal Voronoi query using a precomputed `VoronoiGrid`. */
export const evalVoronoiGrid = (
  u: number,
  v: number,
  grid: VoronoiGrid,
  out: VoronoiOut,
  withF1 = false,
): void => {
  const { cellsX, cellsY, dxOff, dyOff, h1, h2 } = grid;
  const gx = (u >= 0 && u < 1 ? u : u - Math.floor(u)) * cellsX;
  const gy = (v >= 0 && v < 1 ? v : v - Math.floor(v)) * cellsY;
  const cx = gx | 0;
  const cy = gy | 0;
  if (cx <= 0 || cx + 1 >= cellsX || cy <= 0 || cy + 1 >= cellsY) {
    evalVoronoiWrap(gx, gy, cx, cy, grid, out, withF1);
    return;
  }
  let f1Sq = 81;
  let f2Sq = 81;
  let bestIdx = 0;
  for (let oy = -1; oy <= 1; oy += 1) {
    const ry = cy + oy;
    const row = ry * cellsX;
    const dyBase = ry - gy;
    for (let ox = -1; ox <= 1; ox += 1) {
      const rx = cx + ox;
      const idx = row + rx;
      const dx = rx + dxOff[idx]! - gx;
      const dy = dyBase + dyOff[idx]!;
      const d2 = dx * dx + dy * dy;
      if (d2 < f1Sq) {
        f2Sq = f1Sq;
        f1Sq = d2;
        bestIdx = idx;
      } else if (d2 < f2Sq) {
        f2Sq = d2;
      }
    }
  }
  const f1 = Math.sqrt(f1Sq);
  const f2 = Math.sqrt(f2Sq);
  out.f1Sq = f1Sq;
  out.f2Sq = f2Sq;
  out.f1 = withF1 ? f1 : 0;
  out.edge = f2 - f1;
  out.cellHash = h1[bestIdx]!;
  out.cellHash2 = h2[bestIdx]!;
};
