import { clamp01, compareText } from '@ashfox/internal-contracts';
import { fbm2d } from '../../../math/noise';
import type { Vec3 } from '../../../model/identity';
import type { ParcelField } from './parcels';
import {
  hashCoord,
  ownerCell,
  PcgConstraintError,
  tileContains,
  type Bounds2,
  type PcgSourceSpan,
  type TileAddress,
} from './routes';

const inOneRing = (tile: TileAddress, wx: number, wz: number): boolean =>
  wx >= (tile.tx - 1) * tile.tileSize &&
  wx <= (tile.tx + 2) * tile.tileSize &&
  wz >= (tile.tz - 1) * tile.tileSize &&
  wz <= (tile.tz + 2) * tile.tileSize;

export interface SpeciesRule {
  readonly speciesId: string;
  readonly layer: number;
  readonly minSlope?: number;
  readonly maxSlope?: number;
  readonly minMoisture?: number;
  readonly maxMoisture?: number;
  readonly minSun?: number;
  readonly maxSun?: number;
  readonly minVergeDist: number;
  readonly spacing: number;
  readonly canopyRadius: number;
  readonly clusterFreq?: number;
  readonly clusterWeight?: number;
  readonly threshold?: number;
  readonly source: PcgSourceSpan;
}

const SPECIES_DEFAULTS = {
  minSlope: 0,
  maxSlope: 0.5,
  minMoisture: 0.2,
  maxMoisture: 1,
  minSun: 0.3,
  maxSun: 1,
  clusterFreq: 0.08,
  clusterWeight: 0.72,
  threshold: 0.56,
} as const;

type ResolvedSpeciesRule = Required<SpeciesRule>;

export interface VegetationPlacement {
  readonly id: string;
  readonly speciesId: string;
  readonly ownerCell: readonly [number, number];
  readonly position: Vec3;
  readonly scale: number;
  readonly rotationDeg: number;
  readonly suitability: number;
  readonly vergeDist: number;
  readonly canopyRadius: number;
}

export interface EcologyStats {
  readonly count: number;
  readonly density: number;
  readonly meanNearestNeighbor: number;
  readonly expectedPoissonNn: number;
  readonly clarkEvansR: number;
}

export interface EcologyOptions {
  readonly gridStep?: number;
  readonly seed?: number;
}

const suitabilityRange = (val: number, lo: number, hi: number): number => {
  if (val < lo || val > hi) return -1;
  const span = hi - lo;
  if (span <= 1e-6) return 1;
  const mid = (lo + hi) * 0.5;
  return 1 - Math.abs(val - mid) / (span * 0.5);
};

interface CellCandidate {
  readonly gx: number;
  readonly gz: number;
  readonly wx: number;
  readonly wz: number;
  readonly y: number;
  readonly species: ResolvedSpeciesRule;
  readonly score: number;
  readonly priority: number;
  readonly vergeDist: number;
}

const evaluateSpecies = (
  sp: ResolvedSpeciesRule,
  wx: number,
  wz: number,
  slope: number,
  moisture: number,
  sun: number,
  vergeDist: number,
  seed: number,
): number => {
  if (vergeDist < sp.minVergeDist) return -1;
  const sSlope = suitabilityRange(slope, sp.minSlope, sp.maxSlope);
  const sMoist = suitabilityRange(moisture, sp.minMoisture, sp.maxMoisture);
  const sSun = suitabilityRange(sun, sp.minSun, sp.maxSun);
  if (sSlope < 0 || sMoist < 0 || sSun < 0) return -1;
  const patch = clamp01(
    fbm2d(wx * sp.clusterFreq, wz * sp.clusterFreq, seed + sp.layer * 997, 3) * 0.5 + 0.5,
  );
  const env = (sSlope + sMoist + sSun) / 3;
  const total = env * (1 - sp.clusterWeight) + patch * sp.clusterWeight;
  return total >= sp.threshold ? total : -1;
};

const evaluateCell = (
  field: ParcelField,
  rules: readonly ResolvedSpeciesRule[],
  tile: TileAddress,
  seed: number,
  gridStep: number,
  gx: number,
  gz: number,
): CellCandidate | null => {
  const jx = hashCoord(seed, 11, gx, gz);
  const jz = hashCoord(seed, 13, gx, gz);
  const wx = (gx + jx) * gridStep;
  const wz = (gz + jz) * gridStep;
  if (!inOneRing(tile, wx, wz)) return null;
  const sample = field.sample(wx, wz);
  if (sample.rawElevation <= sample.waterLevel) return null;
  if (sample.roadInfluence > 0 || sample.onBridge || sample.insideParcelClearance) return null;
  const slope = Math.hypot(sample.slopeX, sample.slopeZ);
  let best: CellCandidate | null = null;
  for (const sp of rules) {
    const score = evaluateSpecies(
      sp,
      wx,
      wz,
      slope,
      sample.moisture,
      sample.sun,
      sample.vergeDist,
      seed,
    );
    if (score < 0) continue;
    const priority = score + 0.05 * hashCoord(seed, 17 + sp.layer, gx, gz);
    if (
      !best ||
      priority > best.priority ||
      (priority === best.priority && compareText(sp.speciesId, best.species.speciesId) < 0)
    ) {
      best = {
        gx,
        gz,
        wx,
        wz,
        y: sample.elevation,
        species: sp,
        score,
        priority,
        vergeDist: sample.vergeDist,
      };
    }
  }
  return best;
};

const beatsNeighbor = (a: CellCandidate, b: CellCandidate): boolean => {
  if (b.priority !== a.priority) return b.priority > a.priority;
  if (b.gx !== a.gx) return b.gx < a.gx;
  return b.gz < a.gz;
};

const validateSpeciesRules = (rules: readonly SpeciesRule[], tileSize: number): number => {
  let maxSpacing = 0;
  for (const sp of rules) {
    if (!(sp.spacing > 0) || !Number.isFinite(sp.spacing)) {
      throw new PcgConstraintError(
        'invalid_species',
        sp.speciesId,
        sp.source,
        'spacing must be > 0',
      );
    }
    if (sp.spacing > tileSize) {
      throw new PcgConstraintError(
        'support_radius_exceeded',
        sp.speciesId,
        sp.source,
        `species spacing ${sp.spacing}m exceeds tileSize ${tileSize}m`,
      );
    }
    if (sp.spacing > maxSpacing) maxSpacing = sp.spacing;
  }
  return maxSpacing;
};

const isCandidateSuppressed = (
  grid: readonly (CellCandidate | null)[],
  cand: CellCandidate,
  gMinX: number,
  gMaxX: number,
  gMinZ: number,
  gMaxZ: number,
  spanX: number,
  haloCells: number,
): boolean => {
  for (let dz = -haloCells; dz <= haloCells; dz += 1) {
    const nz = cand.gz + dz;
    if (nz < gMinZ || nz > gMaxZ) continue;
    const nrow = (nz - gMinZ) * spanX;
    for (let dx = -haloCells; dx <= haloCells; dx += 1) {
      if (dx === 0 && dz === 0) continue;
      const nx = cand.gx + dx;
      if (nx < gMinX || nx > gMaxX) continue;
      const other = grid[nrow + (nx - gMinX)];
      if (!other) continue;
      const minDist = Math.max(cand.species.spacing, other.species.spacing);
      if (
        Math.hypot(other.wx - cand.wx, other.wz - cand.wz) < minDist &&
        beatsNeighbor(cand, other)
      ) {
        return true;
      }
    }
  }
  return false;
};

/**
 * Solves one tile's vegetation community using deterministic weighted Matérn-II spatial
 * competition strictly bounded to the tile plus a 1-ring halo (`<= tileSize`).
 */
export const solveTileEcology = (
  field: ParcelField,
  rawRules: readonly SpeciesRule[],
  tile: TileAddress,
  options: EcologyOptions = {},
): readonly VegetationPlacement[] => {
  if (rawRules.length === 0) return [];
  const rules: ResolvedSpeciesRule[] = rawRules.map((r) => ({ ...SPECIES_DEFAULTS, ...r }));
  const maxSpacing = validateSpeciesRules(rules, tile.tileSize);
  const seed = options.seed ?? field.routes.base.seed;
  const gridStep = options.gridStep ?? Math.max(1.5, maxSpacing * 0.5);
  const minX = tile.tx * tile.tileSize;
  const maxX = minX + tile.tileSize;
  const minZ = tile.tz * tile.tileSize;
  const maxZ = minZ + tile.tileSize;
  const haloCells = Math.ceil(maxSpacing / gridStep);

  const gMinX = Math.floor(minX / gridStep) - haloCells;
  const gMaxX = Math.ceil(maxX / gridStep) + haloCells;
  const gMinZ = Math.floor(minZ / gridStep) - haloCells;
  const gMaxZ = Math.ceil(maxZ / gridStep) + haloCells;

  const spanX = gMaxX - gMinX + 1;
  const spanZ = gMaxZ - gMinZ + 1;
  const grid: (CellCandidate | null)[] = new Array(spanX * spanZ).fill(null);

  for (let gz = gMinZ; gz <= gMaxZ; gz += 1) {
    const row = (gz - gMinZ) * spanX;
    for (let gx = gMinX; gx <= gMaxX; gx += 1) {
      grid[row + (gx - gMinX)] = evaluateCell(field, rules, tile, seed, gridStep, gx, gz);
    }
  }

  const out: VegetationPlacement[] = [];
  for (let gz = gMinZ; gz <= gMaxZ; gz += 1) {
    const row = (gz - gMinZ) * spanX;
    for (let gx = gMinX; gx <= gMaxX; gx += 1) {
      const cand = grid[row + (gx - gMinX)];
      if (!cand || !tileContains(tile, cand.wx, cand.wz)) continue;
      if (isCandidateSuppressed(grid, cand, gMinX, gMaxX, gMinZ, gMaxZ, spanX, haloCells)) continue;
      out.push({
        id: `${cand.species.speciesId}:${cand.gx}:${cand.gz}`,
        speciesId: cand.species.speciesId,
        ownerCell: ownerCell(cand.wx, cand.wz, tile.tileSize),
        position: [cand.wx, cand.y, cand.wz],
        scale: 0.8 + 0.4 * hashCoord(seed, 31, cand.gx, cand.gz),
        rotationDeg: hashCoord(seed, 37, cand.gx, cand.gz) * 360,
        suitability: cand.score,
        vergeDist: cand.vergeDist,
        canopyRadius: cand.species.canopyRadius,
      });
    }
  }
  return out.sort((a, b) => compareText(a.id, b.id));
};

/** Computes Clark-Evans nearest-neighbor index R (< 1 indicates spatial clustering). */
export const measureEcologyClustering = (
  placements: readonly VegetationPlacement[],
  bounds: Bounds2,
): EcologyStats => {
  const n = placements.length;
  const area = Math.max(1, (bounds.maxX - bounds.minX) * (bounds.maxZ - bounds.minZ));
  const density = n / area;
  if (n < 2) {
    return { count: n, density, meanNearestNeighbor: 0, expectedPoissonNn: 0, clarkEvansR: 1 };
  }
  let sumNn = 0;
  for (let i = 0; i < n; i += 1) {
    const a = placements[i]!;
    let best = Infinity;
    for (let j = 0; j < n; j += 1) {
      if (i === j) continue;
      const b = placements[j]!;
      const d = Math.hypot(a.position[0] - b.position[0], a.position[2] - b.position[2]);
      if (d < best) best = d;
    }
    sumNn += best;
  }
  const meanNearestNeighbor = sumNn / n;
  const expectedPoissonNn = 0.5 / Math.sqrt(density);
  return {
    count: n,
    density,
    meanNearestNeighbor,
    expectedPoissonNn,
    clarkEvansR: expectedPoissonNn > 0 ? meanNearestNeighbor / expectedPoissonNn : 1,
  };
};
