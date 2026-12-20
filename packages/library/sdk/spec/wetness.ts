/** Global rain wetness state shared by every engine SDK; scalars are in [0, 1], rippleRate in Hz (>= 0). */
export interface AshfoxWetnessState {
  readonly rainIntensity: number;
  readonly surfaceWetness: number;
  readonly puddleCoverage: number;
  readonly rippleRate?: number;
}

export const DEFAULT_WETNESS_STATE: AshfoxWetnessState = Object.freeze({
  rainIntensity: 0,
  surfaceWetness: 0,
  puddleCoverage: 0,
});

/**
 * Porosity, puddle, roughness and time constants for the wetness model.
 * Time constants are exponential e-folding times in seconds.
 */
export const WETNESS_TUNING = Object.freeze({
  porosityDarkening: 0.42,
  roughnessDrop: 0.65,
  minWetRoughness: 0.08,
  wetRoughnessFloor: 0.12,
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

/** Integration time constants and puddle curve shared from `WETNESS_TUNING`. */
export type WetnessDynamicsSpec = Pick<
  WetnessTuningSpec,
  | 'wetSaturationRain'
  | 'puddleThreshold'
  | 'puddleMaxCoverage'
  | 'rainRampSec'
  | 'wettingSec'
  | 'dryingSec'
  | 'puddleFillSec'
  | 'puddleDrainSec'
>;
export const WETNESS_DYNAMICS: WetnessDynamicsSpec = WETNESS_TUNING;

const toUnit = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
};

/** Canonical precipitation kind shared between compiled weather presets and runtime weather VFX. */
export const WORLD_PRECIP_KINDS = Object.freeze(['none', 'rain', 'snow', 'ash'] as const);
export type WorldPrecipKind = (typeof WORLD_PRECIP_KINDS)[number];

const toNonNeg = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
};

interface WeatherTarget {
  readonly response?: {
    readonly wetness: number;
    readonly rain?: number;
    readonly puddleLevel?: number;
    readonly rippleRate?: number;
  };
  readonly precipKind: WorldPrecipKind;
  readonly precipIntensity?: number;
}

/** Precipitation physics is independent of the display label. */
export const weatherRainTarget = ({
  response,
  precipKind,
  precipIntensity,
}: WeatherTarget): number =>
  response ? toUnit(response.wetness, 0) : precipKind === 'rain' ? toUnit(precipIntensity, 1) : 0;

export const weatherSnowTarget = ({ precipKind, precipIntensity }: WeatherTarget): number =>
  precipKind === 'snow' ? toUnit(precipIntensity, 1) : 0;

/** Largest internal sub-step; caps partition error far below perceptible levels. */
const WETNESS_SUBSTEP_SEC = 0.25;
/** Sub-step ceiling so pathological `dt` stays bounded; the integrator stays stable beyond it. */
const WETNESS_MAX_SUBSTEPS = 2048;

/** Advances `y` toward a linearly moving target with separate rise and fall time constants. */
const approachAsymmetric = (
  y0: number,
  g0: number,
  g1: number,
  dt: number,
  riseSec: number,
  fallSec: number,
): number => {
  const timeSec = (g0 + g1) / 2 > y0 ? riseSec : fallSec;
  const decay = Math.exp(-dt / timeSec);
  return g1 + (y0 - g0) * decay - ((g1 - g0) * timeSec * (1 - decay)) / dt;
};

export const puddleTargetFor = (
  wetness: number,
  t: WetnessDynamicsSpec = WETNESS_DYNAMICS,
): number =>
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
  return Object.freeze({
    rainIntensity: toUnit(partial.rainIntensity, base.rainIntensity),
    surfaceWetness: toUnit(partial.surfaceWetness, base.surfaceWetness),
    puddleCoverage: toUnit(partial.puddleCoverage, base.puddleCoverage),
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
  puddleTarget?: number,
): AshfoxWetnessState => {
  const current = normalizeWetnessState(state);
  if (!Number.isFinite(dt) || dt <= 0) return current;
  const t = dynamics;
  const targetRain = toUnit(targetRainIntensity, 0);
  const targetPuddle =
    typeof puddleTarget === 'number' && Number.isFinite(puddleTarget)
      ? toUnit(puddleTarget, 0)
      : undefined;
  const rainAt = (elapsed: number): number =>
    targetRain + (current.rainIntensity - targetRain) * Math.exp(-elapsed / t.rainRampSec);
  const wetTargetAt = (elapsed: number): number =>
    Math.min(1, rainAt(elapsed) / t.wetSaturationRain);
  const steps = Math.min(WETNESS_MAX_SUBSTEPS, Math.max(1, Math.ceil(dt / WETNESS_SUBSTEP_SEC)));
  const h = dt / steps;
  let wetness = current.surfaceWetness;
  let puddles =
    targetPuddle === undefined
      ? current.puddleCoverage
      : approachAsymmetric(
          current.puddleCoverage,
          targetPuddle,
          targetPuddle,
          dt,
          t.puddleFillSec,
          t.puddleDrainSec,
        );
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
    if (targetPuddle === undefined) puddles = advancePuddles(puddles, w0, wetness, h, t);
  }
  return Object.freeze({
    rainIntensity: rainAt(dt),
    surfaceWetness: Math.min(1, Math.max(0, wetness)),
    puddleCoverage: Math.min(1, Math.max(0, puddles)),
  });
};

const WETNESS_RIPPLE_WRAP_SEC = 3600;

/**
 * Canonical global rain/snow/ash wetness and precipitation state controller.
 * Integrates rain ramp, surface wetting/drying, puddle lag/drainage, and ripple phase time.
 */
export class WetnessController {
  private state: AshfoxWetnessState;
  private targetRain: number;
  private puddleTarget: number | undefined;
  private drops = 0;
  private targetDrops = 0;
  private snowIntensity = 0;
  private targetSnow = 0;
  private ashIntensity = 0;
  private rippleTime = 0;
  private rippleRate = 0;
  private readonly dynamics: WetnessDynamicsSpec;

  constructor(
    initial: Partial<AshfoxWetnessState> = DEFAULT_WETNESS_STATE,
    dynamics: WetnessDynamicsSpec = WETNESS_TUNING,
  ) {
    this.state = normalizeWetnessState(initial);
    this.drops = this.targetDrops = this.targetRain = this.state.rainIntensity;
    this.rippleRate =
      initial.rippleRate !== undefined
        ? toNonNeg(initial.rippleRate, 0)
        : this.state.rainIntensity > 0
          ? WETNESS_TUNING.rippleSpeed
          : 0;
    this.dynamics = dynamics;
  }

  getState(): AshfoxWetnessState {
    return this.state;
  }
  getSnowIntensity(): number {
    return this.snowIntensity;
  }
  getRippleTime(): number {
    return this.rippleTime;
  }
  getRippleRate(): number {
    return this.rippleRate;
  }
  getDropIntensity(): number {
    return this.drops;
  }

  applyProfile(row: WeatherTarget): void {
    this.ashIntensity = row.precipKind === 'ash' ? toUnit(row.precipIntensity, 1) : 0;
    const rainTarget =
      row.response && Object.hasOwn(row.response, 'rain') && row.response.rain !== undefined
        ? toUnit(row.response.rain, 0)
        : row.precipKind === 'rain'
          ? toUnit(row.precipIntensity, 1)
          : 0;
    this.rippleRate =
      row.response &&
      Object.hasOwn(row.response, 'rippleRate') &&
      row.response.rippleRate !== undefined
        ? toNonNeg(row.response.rippleRate, 0)
        : rainTarget > 0
          ? WETNESS_TUNING.rippleSpeed
          : 0;
    const puddle =
      row.response && Object.hasOwn(row.response, 'puddleLevel')
        ? row.response.puddleLevel
        : undefined;
    this.puddleTarget =
      typeof puddle === 'number' && Number.isFinite(puddle) ? toUnit(puddle, 0) : undefined;
    this.setTargetRain(weatherRainTarget(row), rainTarget);
    this.setTargetSnow(weatherSnowTarget(row));
  }

  resolvePrecipitation(
    hint: WorldPrecipKind | undefined,
    epsilon: number,
  ): { readonly kind: WorldPrecipKind; readonly intensity: number } {
    if (this.ashIntensity > epsilon) return { kind: 'ash', intensity: this.ashIntensity };
    if (this.drops <= epsilon && this.snowIntensity <= epsilon)
      return { kind: 'none', intensity: 0 };
    const useSnow =
      (hint === 'snow' && this.snowIntensity > epsilon) ||
      (!(hint === 'rain' && this.drops > epsilon) && this.snowIntensity > this.drops);
    return useSnow
      ? { kind: 'snow', intensity: this.snowIntensity }
      : { kind: 'rain', intensity: this.drops };
  }

  setTargetRain(intensity: number, drops = intensity): void {
    this.targetRain = toUnit(intensity, 0);
    this.targetDrops = toUnit(drops, 0);
  }

  setTargetSnow(intensity: number): void {
    this.targetSnow = toUnit(intensity, 0);
  }

  setWetness(partial: Partial<AshfoxWetnessState>): AshfoxWetnessState {
    this.state = normalizeWetnessState(partial, this.state);
    if (typeof partial.rainIntensity === 'number' && Number.isFinite(partial.rainIntensity)) {
      this.drops = this.targetDrops = this.targetRain = this.state.rainIntensity;
    }
    if (Object.hasOwn(partial, 'rippleRate') && partial.rippleRate !== undefined) {
      this.rippleRate = toNonNeg(partial.rippleRate, this.rippleRate);
    } else if (
      typeof partial.rainIntensity === 'number' &&
      Number.isFinite(partial.rainIntensity)
    ) {
      this.rippleRate = this.state.rainIntensity > 0 ? WETNESS_TUNING.rippleSpeed : 0;
    }
    return this.state;
  }

  update(dt: number): AshfoxWetnessState {
    if (!Number.isFinite(dt) || dt <= 0) return this.state;
    const decay = Math.exp(-dt / this.dynamics.rainRampSec);
    this.state = stepWetnessState(
      this.state,
      this.targetRain,
      dt,
      this.dynamics,
      this.puddleTarget,
    );
    this.drops = this.targetDrops + (this.drops - this.targetDrops) * decay;
    if (this.snowIntensity !== this.targetSnow) {
      this.snowIntensity = this.targetSnow + (this.snowIntensity - this.targetSnow) * decay;
      if (Math.abs(this.snowIntensity - this.targetSnow) < 1e-6) {
        this.snowIntensity = this.targetSnow;
      }
    }
    if (this.rippleRate > 0 && (this.state.rainIntensity > 0 || this.state.surfaceWetness > 0)) {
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

const SHELTER_KINDS = new Set(['structure', 'overhang', 'bridge']);

function shelterAxisRange(
  lo: number,
  hi: number,
  origin: number,
  cellSize: number,
  limit: number,
): readonly [number, number] {
  const a = Math.max(0, Math.floor((lo - origin) / cellSize));
  const b = Math.min(limit - 1, Math.floor((hi - 1e-4 - origin) / cellSize));
  if (b >= a) return [a, b];
  const mid = Math.max(0, Math.min(limit - 1, Math.floor(((lo + hi) * 0.5 - origin) / cellSize)));
  return [mid, mid];
}

export function getShelterColumnGrid(
  colliders: readonly WetShelterBox[],
): ShelterColumnGrid | null {
  if (SHELTER_GRID_CACHE.has(colliders)) return SHELTER_GRID_CACHE.get(colliders) ?? null;
  const boxes = colliders.filter((c) => SHELTER_KINDS.has(c.kind));
  let grid: ShelterColumnGrid | null = null;
  if (boxes.length > 0) {
    let [minX, maxX, minZ, maxZ] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const c of boxes) {
      if (c.min[0] < minX) minX = c.min[0];
      if (c.max[0] > maxX) maxX = c.max[0];
      if (c.min[2] < minZ) minZ = c.min[2];
      if (c.max[2] > maxZ) maxZ = c.max[2];
    }
    const span = Math.max(SHELTER_CELL_M, maxX - minX, maxZ - minZ);
    const cellSize = Math.max(SHELTER_CELL_M, Math.ceil((span / SHELTER_MAX_GRID_DIM) * 2) * 0.5);
    const originX = Math.floor(minX / cellSize) * cellSize;
    const originZ = Math.floor(minZ / cellSize) * cellSize;
    const cols = Math.max(1, Math.ceil((maxX - originX) / cellSize));
    const rows = Math.max(1, Math.ceil((maxZ - originZ) / cellSize));
    const maxTopY = new Float32Array(cols * rows).fill(-Infinity);
    for (const c of boxes) {
      const [gx0, gx1] = shelterAxisRange(c.min[0], c.max[0], originX, cellSize, cols);
      const [gz0, gz1] = shelterAxisRange(c.min[2], c.max[2], originZ, cellSize, rows);
      const topY = c.max[1];
      for (let gz = gz0; gz <= gz1; gz += 1) {
        const rowOff = gz * cols;
        for (let gx = gx0; gx <= gx1; gx += 1) {
          if (topY > maxTopY[rowOff + gx]!) maxTopY[rowOff + gx] = topY;
        }
      }
    }
    grid = { minX: originX, minZ: originZ, cellSize, cols, rows, maxTopY };
  }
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

function subSpansAt(
  chunk: WetShelterChunk,
  manifest: WetShelterPartition,
  x: number,
  z: number,
): readonly { readonly floorY: number; readonly ceilingY: number }[] | undefined {
  const sub = chunk.subData;
  if (!sub || sub.subRes <= 0) return undefined;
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
  return sub.byCell.get(lz * sub.subRes + lx);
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
  const spans = subSpansAt(chunk, manifest, x, z);
  if (spans?.some((s) => y >= s.floorY - 0.8 && y <= s.ceilingY + 0.35)) return 0;
  const grid = chunk.boxColliders.length ? getShelterColumnGrid(chunk.boxColliders) : null;
  if (!grid) return 1;
  const gx = Math.floor((x - grid.minX) / grid.cellSize);
  const gz = Math.floor((z - grid.minZ) / grid.cellSize);
  if (gx < 0 || gx >= grid.cols || gz < 0 || gz >= grid.rows) return 1;
  if (grid.maxTopY[gz * grid.cols + gx]! < y + ROOF_HEADROOM_M) return 1;
  const cellMinX = grid.minX + gx * grid.cellSize;
  const cellMinZ = grid.minZ + gz * grid.cellSize;
  const edges: readonly (readonly [number, number, number])[] = [
    [-1, 0, x - cellMinX],
    [1, 0, cellMinX + grid.cellSize - x],
    [0, -1, z - cellMinZ],
    [0, 1, cellMinZ + grid.cellSize - z],
  ];
  let minOpenEdge = Infinity;
  for (const [dx, dz, dist] of edges) {
    if (isColumnOpenAtY(grid, gx + dx, gz + dz, y, neighbor) && dist < minOpenEdge) {
      minOpenEdge = dist;
    }
  }
  return minOpenEdge < OVERHANG_EAVE_M
    ? OVERHANG_EAVE_EXPOSURE * (1 - Math.max(0, minOpenEdge) / OVERHANG_EAVE_M)
    : 0;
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
  let topY = -Infinity;
  for (const s of subSpansAt(chunk, manifest, x, z) ?? []) {
    if (s.ceilingY > topY) topY = s.ceilingY;
  }
  const grid = chunk.boxColliders.length ? getShelterColumnGrid(chunk.boxColliders) : null;
  if (!grid) return topY;
  const gx = Math.floor((x - grid.minX) / grid.cellSize);
  const gz = Math.floor((z - grid.minZ) / grid.cellSize);
  if (gx >= 0 && gx < grid.cols && gz >= 0 && gz < grid.rows) {
    const y = grid.maxTopY[gz * grid.cols + gx]!;
    if (y > topY) topY = y;
  }
  return topY;
}
