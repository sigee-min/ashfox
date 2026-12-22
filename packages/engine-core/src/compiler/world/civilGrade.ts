import { compareText } from '@ashfox/internal-contracts';

const CIVIL_EDGE_BLENDS = ['linear', 'smoothstep', 'quintic'] as const;
export type CivilEdgeBlend = (typeof CIVIL_EDGE_BLENDS)[number];

export interface CivilGradeParams {
  readonly noiseDamp: number;
  readonly smoothRadius: number;
  readonly falloffRadius: number;
  readonly retainingThreshold: number;
  readonly edgeBlend: CivilEdgeBlend;
}

export const CIVIL_GRADE_DEFAULTS: CivilGradeParams = {
  noiseDamp: 0,
  smoothRadius: 2,
  falloffRadius: 8,
  retainingThreshold: 2,
  edgeBlend: 'quintic',
};

export interface CivilGradeGrid {
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

export interface CivilGradeBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface CivilGradeRequest extends CivilGradeParams {
  readonly id: string;
  readonly priority: number;
  readonly levelGroup?: number | string;
  readonly targetElevation?: number;
  readonly bounds: CivilGradeBounds;
  /** Signed distance in metres: `<= 0` inside core support, `> 0` in the falloff shoulder. */
  readonly signedDistance: (wx: number, wz: number) => number;
}

export interface RetainingEdgeCell {
  readonly idx: number;
  readonly wx: number;
  readonly wz: number;
  readonly delta: number;
  readonly threshold: number;
  readonly requestId: string;
}

export interface CivilGradeOptions {
  readonly isExcluded?: (idx: number) => boolean;
  readonly levelOf?: (idx: number) => number | string | undefined;
  readonly chunkBounds?: {
    readonly minGx: number;
    readonly maxGx: number;
    readonly minGz: number;
    readonly maxGz: number;
  };
  readonly collectRetaining?: boolean;
}

export interface CivilGradeResult {
  readonly heights: Float32Array;
  readonly touched: Uint8Array;
  readonly retainingEdges: readonly RetainingEdgeCell[];
}

/**
 * Smooth boundary weight curve `u in [0, 1]` -> `[1, 0]` (`u=0` at core edge, `u=1` at outer rim).
 * Both `smoothstep` and `quintic` have zero endpoint slopes.
 */
export const blendCurveWeight = (u: number, curve: CivilEdgeBlend = 'quintic'): number => {
  const t = u <= 0 ? 0 : u >= 1 ? 1 : u;
  if (curve === 'linear') return 1 - t;
  if (curve === 'smoothstep') return 1 - t * t * (3 - 2 * t);
  return 1 - t * t * t * (t * (t * 6 - 15) + 10);
};

/** Legacy endpoint order helper reusing the canonical quintic boundary taper. */
export const quinticFade = (edge0: number, edge1: number, x: number): number => {
  if (edge0 === edge1) return x >= edge1 ? 1 : 0;
  const u = (x - edge0) / (edge1 - edge0);
  return 1 - blendCurveWeight(u, 'quintic');
};

/** Strictly above threshold requires retaining geometry; equal to threshold stays a slope/step. */
export const classifyGradeSupport = (
  delta: number,
  retainingThreshold: number,
): 'slope' | 'retaining' => (Math.abs(delta) > retainingThreshold ? 'retaining' : 'slope');

/** Single validator shared by world source parsing and direct API callers. */
const validateCivilGradeParams = (
  params: Partial<CivilGradeParams>,
  fail: (field: string, expected: string, actual: string) => never,
): CivilGradeParams => {
  const p: CivilGradeParams = {
    noiseDamp: params.noiseDamp ?? CIVIL_GRADE_DEFAULTS.noiseDamp,
    smoothRadius: params.smoothRadius ?? CIVIL_GRADE_DEFAULTS.smoothRadius,
    falloffRadius: params.falloffRadius ?? CIVIL_GRADE_DEFAULTS.falloffRadius,
    retainingThreshold: params.retainingThreshold ?? CIVIL_GRADE_DEFAULTS.retainingThreshold,
    edgeBlend: params.edgeBlend ?? CIVIL_GRADE_DEFAULTS.edgeBlend,
  };
  if (!Number.isFinite(p.noiseDamp) || p.noiseDamp < 0 || p.noiseDamp > 1) {
    fail('noise_damp', 'finite ratio in [0, 1]', String(p.noiseDamp));
  }
  if (!Number.isFinite(p.smoothRadius) || p.smoothRadius < 0) {
    fail('smooth_radius', 'finite non-negative metres', String(p.smoothRadius));
  }
  if (p.noiseDamp > 0 && p.smoothRadius <= 0) {
    fail('smooth_radius', 'positive metres when noise_damp > 0', String(p.smoothRadius));
  }
  if (!Number.isFinite(p.falloffRadius) || p.falloffRadius < 0) {
    fail('falloff_radius', 'finite non-negative metres', String(p.falloffRadius));
  }
  if (!Number.isFinite(p.retainingThreshold) || p.retainingThreshold < 0) {
    fail('retaining_threshold', 'finite non-negative metres', String(p.retainingThreshold));
  }
  if (!CIVIL_EDGE_BLENDS.includes(p.edgeBlend)) {
    fail('edge_blend', CIVIL_EDGE_BLENDS.join(' | '), String(p.edgeBlend));
  }
  return p;
};

const sampleWeight = (req: CivilGradeRequest, dist: number): number => {
  if (dist <= 0) return 1;
  if (req.falloffRadius <= 0) return 0;
  if (dist >= req.falloffRadius) return 0;
  return blendCurveWeight(dist / req.falloffRadius, req.edgeBlend);
};

const compareWinners = (a: CivilGradeRequest, b: CivilGradeRequest): number =>
  b.priority !== a.priority ? b.priority - a.priority : compareText(a.id, b.id);

const det3 = (
  a00: number,
  a01: number,
  a02: number,
  a11: number,
  a12: number,
  a22: number,
): number =>
  a00 * (a11 * a22 - a12 * a12) - a01 * (a01 * a22 - a12 * a02) + a02 * (a01 * a12 - a11 * a02);

/**
 * Fits a weighted local plane `z = c + a*dx + b*dz` over the immutable `preGrade` neighborhood
 * and returns the trend height `c` at `(gx, gz)`. Exact for any flat or inclined plane even on
 * asymmetric boundaries (water banks, locked pads, or chunk seams).
 */
const fitLocalPlane = (
  preGrade: Float32Array,
  grid: CivilGradeGrid,
  gx: number,
  gz: number,
  smoothRadius: number,
  levelGroup: number | string | undefined,
  options: CivilGradeOptions,
): number => {
  const { gridSize, cellSize } = grid;
  const centerIdx = gz * gridSize + gx;
  const centerH = preGrade[centerIdx]!;
  if (smoothRadius <= 0) return centerH;
  const rCells = Math.max(1, Math.ceil(smoothRadius / cellSize));
  const rSq = smoothRadius * smoothRadius;
  const isExcluded = options.isExcluded;
  const levelOf = options.levelOf;

  let sW = 0;
  let sX = 0;
  let sZ = 0;
  let sXX = 0;
  let sXZ = 0;
  let sZZ = 0;
  let sH = 0;
  let sXH = 0;
  let sZH = 0;
  let samples = 0;

  const zMin = Math.max(0, gz - rCells);
  const zMax = Math.min(gridSize - 1, gz + rCells);
  const xMin = Math.max(0, gx - rCells);
  const xMax = Math.min(gridSize - 1, gx + rCells);

  for (let nz = zMin; nz <= zMax; nz += 1) {
    const dz = (nz - gz) * cellSize;
    const dz2 = dz * dz;
    const row = nz * gridSize;
    for (let nx = xMin; nx <= xMax; nx += 1) {
      const dx = (nx - gx) * cellSize;
      const d2 = dx * dx + dz2;
      if (d2 > rSq) continue;
      const nIdx = row + nx;
      if (isExcluded?.(nIdx)) continue;
      if (levelGroup !== undefined && levelOf) {
        const nl = levelOf(nIdx);
        if (nl !== undefined && nl !== levelGroup) continue;
      }
      const w = 1 - d2 / (rSq + 1e-6);
      const h = preGrade[nIdx]!;
      sW += w;
      sX += w * dx;
      sZ += w * dz;
      sXX += w * dx * dx;
      sXZ += w * dx * dz;
      sZZ += w * dz * dz;
      sH += w * h;
      sXH += w * dx * h;
      sZH += w * dz * h;
      samples += 1;
    }
  }
  if (samples === 0 || sW <= 0) return centerH;
  if (samples < 3) return sH / sW;
  const d = det3(sW, sX, sZ, sXX, sXZ, sZZ);
  if (Math.abs(d) <= 1e-9 * sW * sW * sW) return sH / sW;
  const cDet =
    sH * (sXX * sZZ - sXZ * sXZ) - sX * (sXH * sZZ - sXZ * sZH) + sZ * (sXH * sXZ - sXX * sZH);
  const trend = cDet / d;
  return Number.isFinite(trend) ? trend : sH / sW;
};

const clampRange = (
  val: number,
  size: number,
  cellSize: number,
  gridSize: number,
  mode: 'floor' | 'ceil',
): number => {
  const g = (val + size * 0.5) / cellSize;
  const r = mode === 'floor' ? Math.floor(g) : Math.ceil(g);
  return Math.max(0, Math.min(gridSize - 1, r));
};

const requestGridBounds = (
  req: CivilGradeRequest,
  grid: CivilGradeGrid,
  clip: CivilGradeOptions['chunkBounds'],
) => {
  const pad = req.falloffRadius;
  const minGx = Math.max(
    clip?.minGx ?? 0,
    clampRange(req.bounds.minX - pad, grid.size, grid.cellSize, grid.gridSize, 'floor'),
  );
  const maxGx = Math.min(
    clip?.maxGx ?? grid.gridSize - 1,
    clampRange(req.bounds.maxX + pad, grid.size, grid.cellSize, grid.gridSize, 'ceil'),
  );
  const minGz = Math.max(
    clip?.minGz ?? 0,
    clampRange(req.bounds.minZ - pad, grid.size, grid.cellSize, grid.gridSize, 'floor'),
  );
  const maxGz = Math.min(
    clip?.maxGz ?? grid.gridSize - 1,
    clampRange(req.bounds.maxZ + pad, grid.size, grid.cellSize, grid.gridSize, 'ceil'),
  );
  return { minGx, maxGx, minGz, maxGz };
};

const isCellAllowedForRequest = (
  req: CivilGradeRequest,
  idx: number,
  options: CivilGradeOptions,
): boolean => {
  if (options.isExcluded?.(idx)) return false;
  if (req.levelGroup !== undefined && options.levelOf) {
    const cl = options.levelOf(idx);
    if (cl !== undefined && cl !== req.levelGroup) return false;
  }
  return true;
};

interface RequestGridBounds {
  readonly minGx: number;
  readonly maxGx: number;
  readonly minGz: number;
  readonly maxGz: number;
}

interface WinnerWindow {
  readonly minGx: number;
  readonly minGz: number;
  readonly width: number;
  readonly idx: Int32Array;
  readonly weight: Float32Array;
}

const createWinnerWindow = (bounds: readonly RequestGridBounds[]): WinnerWindow | null => {
  let minGx = Infinity;
  let maxGx = -Infinity;
  let minGz = Infinity;
  let maxGz = -Infinity;
  for (const b of bounds) {
    if (b.minGx > b.maxGx || b.minGz > b.maxGz) continue;
    if (b.minGx < minGx) minGx = b.minGx;
    if (b.maxGx > maxGx) maxGx = b.maxGx;
    if (b.minGz < minGz) minGz = b.minGz;
    if (b.maxGz > maxGz) maxGz = b.maxGz;
  }
  if (minGx > maxGx || minGz > maxGz) return null;
  const width = maxGx - minGx + 1;
  const size = width * (maxGz - minGz + 1);
  return {
    minGx,
    minGz,
    width,
    idx: new Int32Array(size).fill(-1),
    weight: new Float32Array(size),
  };
};

const markRequestWinners = (
  req: CivilGradeRequest,
  rank: number,
  grid: CivilGradeGrid,
  bounds: RequestGridBounds,
  options: CivilGradeOptions,
  win: WinnerWindow,
): void => {
  const half = grid.size * 0.5;
  const { minGx, maxGx, minGz, maxGz } = bounds;
  for (let gz = minGz; gz <= maxGz; gz += 1) {
    const wz = gz * grid.cellSize - half;
    const row = gz * grid.gridSize;
    const wRow = (gz - win.minGz) * win.width - win.minGx;
    for (let gx = minGx; gx <= maxGx; gx += 1) {
      const idx = row + gx;
      const wIdx = wRow + gx;
      if (win.idx[wIdx] !== -1 || !isCellAllowedForRequest(req, idx, options)) continue;
      const w = sampleWeight(req, req.signedDistance(gx * grid.cellSize - half, wz));
      if (w <= 0) continue;
      win.idx[wIdx] = rank;
      win.weight[wIdx] = w;
    }
  }
};

const applyWinningCell = (
  req: CivilGradeRequest,
  preGrade: Float32Array,
  grid: CivilGradeGrid,
  gx: number,
  gz: number,
  weight: number,
  options: CivilGradeOptions,
  out: Float32Array,
  touched: Uint8Array,
  retainingEdges: RetainingEdgeCell[],
): void => {
  const idx = gz * grid.gridSize + gx;
  const rawH = preGrade[idx]!;
  let desired = rawH;
  if (req.targetElevation !== undefined) {
    desired = req.targetElevation;
  } else if (req.noiseDamp > 0) {
    const trend = fitLocalPlane(preGrade, grid, gx, gz, req.smoothRadius, req.levelGroup, options);
    desired = rawH - req.noiseDamp * (rawH - trend);
  }
  const nextH = rawH + weight * (desired - rawH);
  out[idx] = nextH;
  touched[idx] = 1;
  if (!options.collectRetaining) return;
  const delta = nextH - rawH;
  if (classifyGradeSupport(delta, req.retainingThreshold) !== 'retaining') return;
  const half = grid.size * 0.5;
  retainingEdges.push({
    idx,
    wx: gx * grid.cellSize - half,
    wz: gz * grid.cellSize - half,
    delta,
    threshold: req.retainingThreshold,
    requestId: req.id,
  });
};

const evaluateRequestCells = (
  req: CivilGradeRequest,
  rank: number,
  preGrade: Float32Array,
  grid: CivilGradeGrid,
  bounds: RequestGridBounds,
  options: CivilGradeOptions,
  win: WinnerWindow,
  out: Float32Array,
  touched: Uint8Array,
  retainingEdges: RetainingEdgeCell[],
): void => {
  const { minGx, maxGx, minGz, maxGz } = bounds;
  for (let gz = minGz; gz <= maxGz; gz += 1) {
    const wRow = (gz - win.minGz) * win.width - win.minGx;
    for (let gx = minGx; gx <= maxGx; gx += 1) {
      const wIdx = wRow + gx;
      if (win.idx[wIdx] !== rank) continue;
      applyWinningCell(
        req,
        preGrade,
        grid,
        gx,
        gz,
        win.weight[wIdx]!,
        options,
        out,
        touched,
        retainingEdges,
      );
    }
  }
};

/**
 * Single canonical Low-Pass Civil Grading operator.
 * Reads strictly from immutable `preGrade`, selects one winning request per cell by
 * `(priority DESC, id ASC)` for exact order independence, preserves terrain outside support
 * bit-for-bit, and emits retaining edge records where drop strictly exceeds `retainingThreshold`.
 */
export const applyCivilGrading = (
  preGrade: Float32Array,
  grid: CivilGradeGrid,
  requests: readonly CivilGradeRequest[],
  options: CivilGradeOptions = {},
): CivilGradeResult => {
  const len = grid.gridSize * grid.gridSize;
  const out = Float32Array.from(preGrade);
  const touched = new Uint8Array(len);
  const retainingEdges: RetainingEdgeCell[] = [];
  if (!requests.length) return { heights: out, touched, retainingEdges };

  const ordered = [...requests].sort(compareWinners).filter((req) => {
    validateCivilGradeParams(req, (field, expected, actual) => {
      throw new Error(
        `Invalid civil grading ${req.id}.${field}: expected ${expected}, got ${actual}`,
      );
    });
    return req.noiseDamp > 0 || req.targetElevation !== undefined;
  });
  const reqBounds = ordered.map((req) => requestGridBounds(req, grid, options.chunkBounds));
  const win = createWinnerWindow(reqBounds);
  if (!win) return { heights: out, touched, retainingEdges };
  ordered.forEach((req, rank) =>
    markRequestWinners(req, rank, grid, reqBounds[rank]!, options, win),
  );
  ordered.forEach((req, rank) =>
    evaluateRequestCells(
      req,
      rank,
      preGrade,
      grid,
      reqBounds[rank]!,
      options,
      win,
      out,
      touched,
      retainingEdges,
    ),
  );
  return { heights: out, touched, retainingEdges };
};
