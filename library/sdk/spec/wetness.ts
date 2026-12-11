/** Reflection quality tier a host may grant to wet surfaces and puddles. */
export type AshfoxReflectionTier = 'off' | 'puddle_env' | 'ssr';

/** Global rain wetness state shared by every engine SDK; all scalars are in [0, 1]. */
export interface AshfoxWetnessState {
  readonly rainIntensity: number;
  readonly surfaceWetness: number;
  readonly puddleCoverage: number;
  readonly reflectionTier: AshfoxReflectionTier;
}

export const DEFAULT_WETNESS_STATE: AshfoxWetnessState = Object.freeze({
  rainIntensity: 0,
  surfaceWetness: 0,
  puddleCoverage: 0,
  reflectionTier: 'puddle_env',
});

/**
 * Porosity, puddle, roughness and time constants for the wetness model.
 * Time constants are exponential e-folding times in seconds.
 */
export const WETNESS_TUNING = Object.freeze({
  porosityDarkening: 0.42,
  roughnessDrop: 0.65,
  minWetRoughness: 0.08,
  normalFlatten: 0.7,
  wetSaturationRain: 0.4,
  puddleThreshold: 0.55,
  puddleMaxCoverage: 0.85,
  rainRampSec: 4,
  wettingSec: 18,
  dryingSec: 90,
  puddleFillSec: 60,
  puddleDrainSec: 240,
  rippleFrequency: 9,
  rippleSpeed: 1.6,
  verticalSheenGain: 0.35,
  skyExposureDryCutoff: 0.02,
});

/** Canonical engine-agnostic wetness tuning contract (Layer 1 spec SSOT). */
export type WetnessTuningSpec = typeof WETNESS_TUNING;

/** Integration time constants and puddle curve projected from `WETNESS_TUNING` for runtime controllers. */
export const WETNESS_DYNAMICS = Object.freeze({
  wetSaturationRain: WETNESS_TUNING.wetSaturationRain,
  puddleThreshold: WETNESS_TUNING.puddleThreshold,
  puddleMaxCoverage: WETNESS_TUNING.puddleMaxCoverage,
  rainRampSec: WETNESS_TUNING.rainRampSec,
  wettingSec: WETNESS_TUNING.wettingSec,
  dryingSec: WETNESS_TUNING.dryingSec,
  puddleFillSec: WETNESS_TUNING.puddleFillSec,
  puddleDrainSec: WETNESS_TUNING.puddleDrainSec,
});

export type WetnessDynamicsSpec = typeof WETNESS_DYNAMICS;

/** Canonical uniform names every engine binds for the wetness shader core. */
export const WETNESS_UNIFORMS = Object.freeze({
  rainIntensity: 'uAshfoxRainIntensity',
  surfaceWetness: 'uAshfoxSurfaceWetness',
  puddleCoverage: 'uAshfoxPuddleCoverage',
  rippleTime: 'uAshfoxRippleTime',
  reflectionTier: 'uAshfoxReflectionTier',
});

const REFLECTION_TIERS: readonly AshfoxReflectionTier[] = ['off', 'puddle_env', 'ssr'];

/** Maps a reflection tier to its shader uniform scalar (`0 = off`, `1 = puddle_env`, `2 = ssr`). */
export const reflectionTierIndex = (tier: AshfoxReflectionTier): number => {
  const idx = REFLECTION_TIERS.indexOf(tier);
  return idx >= 0 ? idx : 1;
};

const toUnit = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
};

/** Canonical precipitation kind shared between compiled weather presets and runtime weather VFX. */
export type WorldPrecipKind = 'none' | 'rain' | 'snow';

/** Maps a world weather preset name and precipitation intensity to target liquid-rain intensity. */
export const weatherRainTarget = (
  preset: string,
  precipIntensity = 0,
  precipKind?: WorldPrecipKind,
): number => {
  const isRain = precipKind !== undefined ? precipKind === 'rain' : preset === 'rain';
  if (!isRain) return 0;
  return precipIntensity > 0 ? toUnit(precipIntensity, 1) : 1;
};

/** Maps a world weather preset name and precipitation intensity to target snowfall intensity. */
export const weatherSnowTarget = (
  preset: string,
  precipIntensity = 0,
  precipKind?: WorldPrecipKind,
): number => {
  const isSnow = precipKind !== undefined ? precipKind === 'snow' : preset === 'snowstorm';
  if (!isSnow) return 0;
  return precipIntensity > 0 ? toUnit(precipIntensity, 1) : 1;
};

/** Largest internal sub-step; caps partition error far below perceptible levels. */
const WETNESS_SUBSTEP_SEC = 0.25;
/** Sub-step ceiling so pathological `dt` stays bounded; the integrator stays stable beyond it. */
const WETNESS_MAX_SUBSTEPS = 2048;

/**
 * Exact solution of `y' = (g(t) - y) / timeSec` over `dt` when the target `g`
 * moves linearly from `g0` to `g1`; reduces to plain exponential decay when
 * the target is constant.
 */
const approachMoving = (
  y0: number,
  g0: number,
  g1: number,
  dt: number,
  timeSec: number,
): number => {
  const decay = Math.exp(-dt / timeSec);
  const lag = ((g1 - g0) * timeSec * (1 - decay)) / dt;
  return g1 + (y0 - g0) * decay - lag;
};

/** Advances `y` toward a linearly moving target with separate rise and fall time constants. */
const approachAsymmetric = (
  y0: number,
  g0: number,
  g1: number,
  dt: number,
  riseSec: number,
  fallSec: number,
): number => approachMoving(y0, g0, g1, dt, (g0 + g1) / 2 > y0 ? riseSec : fallSec);

const puddleTargetFor = (wetness: number, t: WetnessDynamicsSpec): number =>
  (Math.max(0, wetness - t.puddleThreshold) / (1 - t.puddleThreshold)) * t.puddleMaxCoverage;

/**
 * Advances puddle coverage while surface wetness moves linearly from `w0` to
 * `w1`, splitting the interval where wetness crosses the puddle threshold so
 * the piecewise-linear puddle target is integrated exactly on each side.
 */
const advancePuddles = (
  p0: number,
  w0: number,
  w1: number,
  dt: number,
  t: WetnessDynamicsSpec,
): number => {
  const advance = (p: number, wa: number, wb: number, h: number): number =>
    h > 0
      ? approachAsymmetric(
          p,
          puddleTargetFor(wa, t),
          puddleTargetFor(wb, t),
          h,
          t.puddleFillSec,
          t.puddleDrainSec,
        )
      : p;
  const crosses = (w0 - t.puddleThreshold) * (w1 - t.puddleThreshold) < 0;
  if (!crosses) return advance(p0, w0, w1, dt);
  const split = (dt * (t.puddleThreshold - w0)) / (w1 - w0);
  return advance(advance(p0, w0, t.puddleThreshold, split), t.puddleThreshold, w1, dt - split);
};

/** Clamps a partial wetness state onto `base`, rejecting non-finite scalars and unknown tiers. */
export const normalizeWetnessState = (
  partial: Partial<AshfoxWetnessState>,
  base: AshfoxWetnessState = DEFAULT_WETNESS_STATE,
): AshfoxWetnessState => {
  const tier = partial.reflectionTier;
  return Object.freeze({
    rainIntensity: toUnit(partial.rainIntensity, base.rainIntensity),
    surfaceWetness: toUnit(partial.surfaceWetness, base.surfaceWetness),
    puddleCoverage: toUnit(partial.puddleCoverage, base.puddleCoverage),
    reflectionTier:
      tier !== undefined && REFLECTION_TIERS.includes(tier) ? tier : base.reflectionTier,
  });
};

/**
 * Advances the wetness state by `dt` seconds toward `targetRainIntensity`.
 *
 * Pure and frame-rate independent: rain ramps in closed form, and surface
 * wetness and puddle coverage integrate their moving targets over the whole
 * interval (fixed-size internal sub-steps, exact for linearly moving targets,
 * split at puddle-threshold crossings), so one long step and many short steps
 * over the same elapsed time agree. Surfaces wet quickly and dry slowly, while
 * puddles only fill once wetness exceeds the puddle threshold and lag behind it.
 */
export const stepWetnessState = (
  state: AshfoxWetnessState,
  targetRainIntensity: number,
  dt: number,
  dynamics: WetnessDynamicsSpec = WETNESS_DYNAMICS,
): AshfoxWetnessState => {
  const current = normalizeWetnessState(state);
  if (!Number.isFinite(dt) || dt <= 0) return current;
  const t = dynamics;
  const targetRain = toUnit(targetRainIntensity, 0);
  const rainAt = (elapsed: number): number =>
    targetRain + (current.rainIntensity - targetRain) * Math.exp(-elapsed / t.rainRampSec);
  const wetTargetAt = (elapsed: number): number =>
    Math.min(1, rainAt(elapsed) / t.wetSaturationRain);
  const steps = Math.min(WETNESS_MAX_SUBSTEPS, Math.max(1, Math.ceil(dt / WETNESS_SUBSTEP_SEC)));
  const h = dt / steps;
  let wetness = current.surfaceWetness;
  let puddles = current.puddleCoverage;
  for (let i = 0; i < steps; i += 1) {
    const w0 = wetness;
    wetness = approachAsymmetric(
      w0,
      wetTargetAt(i * h),
      wetTargetAt((i + 1) * h),
      h,
      t.wettingSec,
      t.dryingSec,
    );
    puddles = advancePuddles(puddles, w0, wetness, h, t);
  }
  return Object.freeze({
    rainIntensity: rainAt(dt),
    surfaceWetness: Math.min(1, Math.max(0, wetness)),
    puddleCoverage: Math.min(1, Math.max(0, puddles)),
    reflectionTier: current.reflectionTier,
  });
};

const WETNESS_RIPPLE_WRAP_SEC = 3600;

/**
 * Canonical global rain wetness runtime controller shared across worlds and downstream rain VFX.
 * Integrates rain ramp, surface wetting/drying, puddle lag/drainage, and ripple phase time.
 */
export class WetnessController {
  private state: AshfoxWetnessState;
  private targetRain: number;
  private snowIntensity = 0;
  private targetSnow = 0;
  private rippleTime = 0;
  private readonly dynamics: WetnessDynamicsSpec;

  constructor(
    initial: Partial<AshfoxWetnessState> = DEFAULT_WETNESS_STATE,
    dynamics: WetnessDynamicsSpec = WETNESS_DYNAMICS,
  ) {
    this.state = normalizeWetnessState(initial);
    this.targetRain = this.state.rainIntensity;
    this.dynamics = dynamics;
  }

  getState(): AshfoxWetnessState {
    return this.state;
  }

  getTargetRain(): number {
    return this.targetRain;
  }

  getSnowIntensity(): number {
    return this.snowIntensity;
  }

  getTargetSnow(): number {
    return this.targetSnow;
  }

  getRippleTime(): number {
    return this.rippleTime;
  }

  setTargetRain(intensity: number): void {
    this.targetRain = toUnit(intensity, 0);
  }

  setTargetSnow(intensity: number): void {
    this.targetSnow = toUnit(intensity, 0);
  }

  setSnowIntensity(intensity: number): number {
    const clamped = toUnit(intensity, 0);
    this.snowIntensity = clamped;
    this.targetSnow = clamped;
    return clamped;
  }

  setWetness(partial: Partial<AshfoxWetnessState>): AshfoxWetnessState {
    this.state = normalizeWetnessState(partial, this.state);
    if (partial.rainIntensity !== undefined) {
      this.targetRain = this.state.rainIntensity;
    }
    return this.state;
  }

  update(dt: number): AshfoxWetnessState {
    if (!Number.isFinite(dt) || dt <= 0) return this.state;
    this.state = stepWetnessState(this.state, this.targetRain, dt, this.dynamics);
    if (this.snowIntensity !== this.targetSnow) {
      const decay = Math.exp(-dt / this.dynamics.rainRampSec);
      this.snowIntensity = this.targetSnow + (this.snowIntensity - this.targetSnow) * decay;
      if (Math.abs(this.snowIntensity - this.targetSnow) < 1e-6) {
        this.snowIntensity = this.targetSnow;
      }
    }
    if (this.state.rainIntensity > 0 || this.state.surfaceWetness > 0) {
      this.rippleTime = (this.rippleTime + dt) % WETNESS_RIPPLE_WRAP_SEC;
    }
    return this.state;
  }
}

/** Static scatter probes use exported TRS origin, independent of mesh bounds, LOD and scale. */
export const SCATTER_WET_PROBE_Y = 0.5;
export interface WetShelterBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly kind: string;
}
export interface WetShelterPartition {
  readonly size: number;
  readonly chunkSize: number;
}
export interface WetShelterChunk {
  readonly cx: number;
  readonly cz: number;
  readonly boxColliders: readonly WetShelterBox[];
  readonly subData?: {
    readonly subRes: number;
    readonly byCell: ReadonlyMap<
      number,
      readonly { readonly floorY: number; readonly ceilingY: number }[]
    >;
  };
}
/** Half-open metre partitions select shelter from the same probe coordinates at export and runtime. */
export function wetShelterChunkAt(
  partition: WetShelterPartition,
  x: number,
  z: number,
): readonly [number, number] {
  const half = partition.size * 0.5;
  return [
    Math.floor((x + half) / partition.chunkSize),
    Math.floor((z + half) / partition.chunkSize),
  ];
}

export function createWetShelterSampler(
  partition: WetShelterPartition,
  chunkAt: (cx: number, cz: number) => WetShelterChunk | undefined,
): (x: number, y: number, z: number) => number {
  const lookup = (x: number, z: number) => chunkAt(...wetShelterChunkAt(partition, x, z));
  return (x, y, z) =>
    queryChunkWetExposure(lookup(x, z), partition, x, y, z, (nx, nz) => {
      const adjacent = lookup(nx, nz);
      return adjacent ? getShelterColumnGrid(adjacent.boxColliders) : null;
    });
}

export interface ShelterColumnGrid {
  readonly minX: number;
  readonly minZ: number;
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  readonly maxTopY: Float32Array;
}

const SHELTER_GRID_CACHE = new WeakMap<readonly WetShelterBox[], ShelterColumnGrid | null>();
const SHELTER_CELL_M = 0.5;
const SHELTER_MAX_GRID_DIM = 128;
const ROOF_HEADROOM_M = 0.35;
const OVERHANG_EAVE_M = 0.5;
const OVERHANG_EAVE_EXPOSURE = 0.28;

function buildShelterColumnGrid(colliders: readonly WetShelterBox[]): ShelterColumnGrid | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let count = 0;
  for (let i = 0; i < colliders.length; i += 1) {
    const c = colliders[i]!;
    if (c.kind !== 'structure' && c.kind !== 'overhang' && c.kind !== 'bridge') continue;
    count += 1;
    if (c.min[0] < minX) minX = c.min[0];
    if (c.max[0] > maxX) maxX = c.max[0];
    if (c.min[2] < minZ) minZ = c.min[2];
    if (c.max[2] > maxZ) maxZ = c.max[2];
  }
  if (count === 0) return null;
  const spanX = Math.max(SHELTER_CELL_M, maxX - minX);
  const spanZ = Math.max(SHELTER_CELL_M, maxZ - minZ);
  const cellSize = Math.max(
    SHELTER_CELL_M,
    Math.ceil((Math.max(spanX, spanZ) / SHELTER_MAX_GRID_DIM) * 2) * 0.5,
  );
  const originX = Math.floor(minX / cellSize) * cellSize;
  const originZ = Math.floor(minZ / cellSize) * cellSize;
  const cols = Math.max(1, Math.ceil((maxX - originX) / cellSize));
  const rows = Math.max(1, Math.ceil((maxZ - originZ) / cellSize));
  const maxTopY = new Float32Array(cols * rows);
  maxTopY.fill(-Infinity);
  for (let i = 0; i < colliders.length; i += 1) {
    const c = colliders[i]!;
    if (c.kind !== 'structure' && c.kind !== 'overhang' && c.kind !== 'bridge') continue;
    let gx0 = Math.max(0, Math.floor((c.min[0] - originX) / cellSize));
    let gx1 = Math.min(cols - 1, Math.floor((c.max[0] - 1e-4 - originX) / cellSize));
    let gz0 = Math.max(0, Math.floor((c.min[2] - originZ) / cellSize));
    let gz1 = Math.min(rows - 1, Math.floor((c.max[2] - 1e-4 - originZ) / cellSize));
    if (gx1 < gx0)
      gx0 = gx1 = Math.max(
        0,
        Math.min(cols - 1, Math.floor(((c.min[0] + c.max[0]) * 0.5 - originX) / cellSize)),
      );
    if (gz1 < gz0)
      gz0 = gz1 = Math.max(
        0,
        Math.min(rows - 1, Math.floor(((c.min[2] + c.max[2]) * 0.5 - originZ) / cellSize)),
      );
    const topY = c.max[1];
    for (let gz = gz0; gz <= gz1; gz += 1) {
      const rowOff = gz * cols;
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const idx = rowOff + gx;
        if (topY > maxTopY[idx]!) maxTopY[idx] = topY;
      }
    }
  }
  return { minX: originX, minZ: originZ, cellSize, cols, rows, maxTopY };
}

export function getShelterColumnGrid(
  colliders: readonly WetShelterBox[],
): ShelterColumnGrid | null {
  if (SHELTER_GRID_CACHE.has(colliders)) return SHELTER_GRID_CACHE.get(colliders) ?? null;
  const grid = buildShelterColumnGrid(colliders);
  SHELTER_GRID_CACHE.set(colliders, grid);
  return grid;
}

export type ShelterGridAt = (x: number, z: number) => ShelterColumnGrid | null;

function isColumnOpenAtY(
  grid: ShelterColumnGrid,
  gx: number,
  gz: number,
  y: number,
  neighbor?: ShelterGridAt,
): boolean {
  if (gx >= 0 && gx < grid.cols && gz >= 0 && gz < grid.rows) {
    return grid.maxTopY[gz * grid.cols + gx]! < y + ROOF_HEADROOM_M;
  }
  const x = grid.minX + (gx + 0.5) * grid.cellSize;
  const z = grid.minZ + (gz + 0.5) * grid.cellSize;
  const adjacent = neighbor?.(x, z);
  if (!adjacent || adjacent === grid) return true;
  return isColumnOpenAtY(
    adjacent,
    Math.floor((x - adjacent.minX) / adjacent.cellSize),
    Math.floor((z - adjacent.minZ) / adjacent.cellSize),
    y,
  );
}

function isInsideSubterraneanSpan(
  chunk: WetShelterChunk,
  manifest: WetShelterPartition,
  x: number,
  y: number,
  z: number,
): boolean {
  const sub = chunk.subData;
  if (!sub || sub.subRes <= 0) return false;
  const halfSz = manifest.size * 0.5;
  const ox = -halfSz + chunk.cx * manifest.chunkSize;
  const oz = -halfSz + chunk.cz * manifest.chunkSize;
  const lx = Math.max(
    0,
    Math.min(sub.subRes - 1, Math.floor(((x - ox) / manifest.chunkSize) * sub.subRes)),
  );
  const lz = Math.max(
    0,
    Math.min(sub.subRes - 1, Math.floor(((z - oz) / manifest.chunkSize) * sub.subRes)),
  );
  const spans = sub.byCell.get(lz * sub.subRes + lx);
  if (!spans) return false;
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i]!;
    if (y >= s.floorY - 0.8 && y <= s.ceilingY + 0.35) return true;
  }
  return false;
}

/**
 * O(1) dynamic-entity overhead roof-occlusion query backed by a cached per-chunk column-roof
 * lookup grid built from chunk `boxColliders` (`structure`, `overhang`, `bridge`) plus `subData`.
 * Returns `0` beneath overhead roof slabs, bridges, overhangs, or subterranean caves, a smooth
 * eave transition within `0.5m` of an open-sky rim, and `1` on rooftops or under open sky.
 */
export function queryChunkWetExposure(
  chunk: WetShelterChunk | undefined,
  manifest: WetShelterPartition,
  x: number,
  y: number,
  z: number,
  neighbor?: ShelterGridAt,
): number {
  if (!chunk) return 1;
  if (isInsideSubterraneanSpan(chunk, manifest, x, y, z)) return 0;
  const colliders = chunk.boxColliders;
  if (!colliders.length) return 1;
  const grid = getShelterColumnGrid(colliders);
  if (!grid) return 1;
  const fx = (x - grid.minX) / grid.cellSize;
  const fz = (z - grid.minZ) / grid.cellSize;
  const gx = Math.floor(fx);
  const gz = Math.floor(fz);
  if (gx < 0 || gx >= grid.cols || gz < 0 || gz >= grid.rows) return 1;
  if (grid.maxTopY[gz * grid.cols + gx]! < y + ROOF_HEADROOM_M) return 1;
  const cellMinX = grid.minX + gx * grid.cellSize;
  const cellMinZ = grid.minZ + gz * grid.cellSize;
  let minOpenEdge = Infinity;
  if (isColumnOpenAtY(grid, gx - 1, gz, y, neighbor))
    minOpenEdge = Math.min(minOpenEdge, x - cellMinX);
  if (isColumnOpenAtY(grid, gx + 1, gz, y, neighbor))
    minOpenEdge = Math.min(minOpenEdge, cellMinX + grid.cellSize - x);
  if (isColumnOpenAtY(grid, gx, gz - 1, y, neighbor))
    minOpenEdge = Math.min(minOpenEdge, z - cellMinZ);
  if (isColumnOpenAtY(grid, gx, gz + 1, y, neighbor))
    minOpenEdge = Math.min(minOpenEdge, cellMinZ + grid.cellSize - z);
  if (minOpenEdge < OVERHANG_EAVE_M) {
    return OVERHANG_EAVE_EXPOSURE * (1 - Math.max(0, minOpenEdge) / OVERHANG_EAVE_M);
  }
  return 0;
}

function subCeilingTopAt(
  chunk: WetShelterChunk,
  manifest: WetShelterPartition,
  x: number,
  z: number,
): number {
  const sub = chunk.subData;
  if (!sub || sub.subRes <= 0) return -Infinity;
  const halfSz = manifest.size * 0.5;
  const ox = -halfSz + chunk.cx * manifest.chunkSize;
  const oz = -halfSz + chunk.cz * manifest.chunkSize;
  const lx = Math.max(
    0,
    Math.min(sub.subRes - 1, Math.floor(((x - ox) / manifest.chunkSize) * sub.subRes)),
  );
  const lz = Math.max(
    0,
    Math.min(sub.subRes - 1, Math.floor(((z - oz) / manifest.chunkSize) * sub.subRes)),
  );
  const spans = sub.byCell.get(lz * sub.subRes + lx);
  if (!spans) return -Infinity;
  let topY = -Infinity;
  for (let i = 0; i < spans.length; i += 1) {
    if (spans[i]!.ceilingY > topY) topY = spans[i]!.ceilingY;
  }
  return topY;
}

/**
 * O(1) column-top occluder height query backed by the cached per-chunk `ShelterColumnGrid`
 * (`structure`, `overhang`, `bridge`) plus `subData` cave ceilings. Returns `-Infinity` when
 * no overhead occluder exists at `(x, z)`.
 */
export function queryChunkOccluderTop(
  chunk: WetShelterChunk | undefined,
  manifest: WetShelterPartition,
  x: number,
  z: number,
): number {
  if (!chunk) return -Infinity;
  let topY = subCeilingTopAt(chunk, manifest, x, z);
  const colliders = chunk.boxColliders;
  if (!colliders.length) return topY;
  const grid = getShelterColumnGrid(colliders);
  if (!grid) return topY;
  const gx = Math.floor((x - grid.minX) / grid.cellSize);
  const gz = Math.floor((z - grid.minZ) / grid.cellSize);
  if (gx >= 0 && gx < grid.cols && gz >= 0 && gz < grid.rows) {
    const y = grid.maxTopY[gz * grid.cols + gx]!;
    if (y > topY) topY = y;
  }
  return topY;
}
