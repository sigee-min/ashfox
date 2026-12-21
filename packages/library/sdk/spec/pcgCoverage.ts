/**
 * Engine-neutral PCG hierarchical coverage selector, floating-origin cell-local
 * coordinate math, projected metric error, clipmap hysteresis and atomic edge
 * stitching (Layer 1 spec SSOT shared by Three.js and Bevy).
 */

import {
  LOD_REFERENCE_FOV_DEG,
  LOD_REFERENCE_QUALITY,
  LOD_REFERENCE_VIEWPORT_HEIGHT_PX,
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from './look.ts';
import {
  PCG_HLOD_MAX_LEVEL,
  PCG_HLOD_SPANS_M,
  assertPcgI32,
  failPcg,
  pcgBoundsXzOverlaps,
  pcgCellBounds,
  pcgCompareTileAddr,
  pcgFloorDiv,
  pcgHlodSpanForLevel,
  pcgNormZero,
  pcgTileKey,
  type PcgBounds3,
  type PcgCoord2,
  type PcgTileAddress,
  type PcgVec3,
} from './pcgTile.ts';

export const PCG_COVERAGE_EDGE_SIDES = Object.freeze(['nx', 'px', 'nz', 'pz'] as const);
export const PCG_COVERAGE_CORNERS = Object.freeze(['nxnz', 'pxnz', 'nxpz', 'pxpz'] as const);
export type PcgCoverageEdgeSide = (typeof PCG_COVERAGE_EDGE_SIDES)[number];
export type PcgCoverageCorner = (typeof PCG_COVERAGE_CORNERS)[number];

/** Base tile span in metres (level 0..2 share this 64 m footprint). */
export const PCG_BASE_TILE_SIZE_M = PCG_HLOD_SPANS_M[0];
const PCG_CHILD_RATIO = 4;

/** Origin-invariant position expressed as signed i32 base cell plus [0, cellSize) local offset. */
export interface PcgCellLocalPos {
  readonly cell: PcgCoord2;
  readonly local: PcgVec3;
}

/** Inward-facing frustum plane expressed relative to an anchor's position (origin-invariant). */
export interface PcgFrustumPlane {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly d: number;
}

export interface PcgAnchor {
  readonly id: string;
  readonly position: PcgCellLocalPos;
  readonly originCell: PcgCoord2;
  readonly forward?: PcgVec3;
  readonly frustum?: readonly PcgFrustumPlane[];
  readonly viewportHeightPx?: number;
  readonly fovDeg?: number;
}

export interface PcgClipmapRing {
  readonly level: number;
  readonly loadRadiusM: number;
  readonly unloadRadiusM: number;
}

export interface PcgCoveragePolicy {
  readonly baseTileSizeM?: number;
  readonly quality?: LookQualityTier;
  readonly hysteresis?: number;
  readonly nearGuardRadiusM?: number;
  readonly rings?: readonly PcgClipmapRing[];
  readonly worldBounds?: PcgBounds3;
  readonly defaultMinY?: number;
  readonly defaultMaxY?: number;
  readonly tileErrorM?: (addr: PcgTileAddress) => number;
  readonly tileBoundsY?: (addr: PcgTileAddress) => readonly [number, number];
  readonly hasTile?: (addr: PcgTileAddress) => boolean;
}

export type PcgTileStitch = Readonly<
  Record<PcgCoverageEdgeSide | PcgCoverageCorner, number | null>
>;

export interface PcgCoveredTile {
  readonly key: string;
  readonly addr: PcgTileAddress;
  readonly spanM: number;
  readonly pinned: boolean;
  readonly stitch: PcgTileStitch;
}

export interface PcgCoverageCommit {
  readonly version: number;
  readonly tiles: readonly PcgCoveredTile[];
  readonly desiredKeys: readonly string[];
  readonly pinnedKeys: readonly string[];
  readonly nodesVisited: number;
}

export interface PcgCoverageAudit {
  readonly ok: boolean;
  readonly duplicateCount: number;
  readonly overlapCount: number;
  readonly stitchMismatchCount: number;
  readonly gapCount: number;
}

export const PCG_DEFAULT_LEVEL_ERRORS_M: readonly number[] = Object.freeze([
  0, 1.5, 3.0, 10.0, 32.0, 96.0,
]);

export const PCG_DEFAULT_CLIPMAP_RINGS: readonly PcgClipmapRing[] = Object.freeze([
  Object.freeze({ level: 0, loadRadiusM: 128, unloadRadiusM: 192 }),
  Object.freeze({ level: 1, loadRadiusM: 256, unloadRadiusM: 320 }),
  Object.freeze({ level: 2, loadRadiusM: 512, unloadRadiusM: 640 }),
  Object.freeze({ level: 3, loadRadiusM: 1280, unloadRadiusM: 1536 }),
  Object.freeze({ level: 4, loadRadiusM: 3584, unloadRadiusM: 4096 }),
  Object.freeze({ level: 5, loadRadiusM: 8192, unloadRadiusM: 9216 }),
]);

/** Normalizes a cell-local position so X and Z lie in `[0, cellSizeM)`. */
export function normalizePcgCellLocal(
  pos: PcgCellLocalPos,
  cellSizeM: number = PCG_BASE_TILE_SIZE_M,
): PcgCellLocalPos {
  if (!(cellSizeM > 0) || !Number.isFinite(cellSizeM))
    failPcg('cellSizeM must be a positive finite number');
  const [lx, ly, lz] = pos.local;
  if (!Number.isFinite(lx) || !Number.isFinite(ly) || !Number.isFinite(lz))
    failPcg('cell-local position must be finite');
  const dx = Math.floor(lx / cellSizeM);
  const dz = Math.floor(lz / cellSizeM);
  return {
    cell: [assertPcgI32(pos.cell[0] + dx, 'cell.x'), assertPcgI32(pos.cell[1] + dz, 'cell.z')],
    local: [pcgNormZero(lx - dx * cellSizeM), pcgNormZero(ly), pcgNormZero(lz - dz * cellSizeM)],
  };
}

/** Converts world-space metres into canonical signed cell-local coordinates. */
export const pcgWorldToCellLocal = (
  world: PcgVec3,
  cellSizeM: number = PCG_BASE_TILE_SIZE_M,
): PcgCellLocalPos => normalizePcgCellLocal({ cell: [0, 0], local: world }, cellSizeM);

/** Expresses a cell-local position as small render-local metres relative to `originCell`. */
export const pcgCellLocalOffset = (
  pos: PcgCellLocalPos,
  originCell: PcgCoord2,
  cellSizeM: number = PCG_BASE_TILE_SIZE_M,
): PcgVec3 => [
  pcgNormZero((pos.cell[0] - originCell[0]) * cellSizeM + pos.local[0]),
  pcgNormZero(pos.local[1]),
  pcgNormZero((pos.cell[1] - originCell[1]) * cellSizeM + pos.local[2]),
];

/** Exact floating-origin-invariant squared distance between two cell-local positions. */
export const pcgCellLocalDistSq = (
  a: PcgCellLocalPos,
  b: PcgCellLocalPos,
  cellSizeM: number = PCG_BASE_TILE_SIZE_M,
): number => {
  const dx = (b.cell[0] - a.cell[0]) * cellSizeM + (b.local[0] - a.local[0]);
  const dy = b.local[1] - a.local[1];
  const dz = (b.cell[1] - a.cell[1]) * cellSizeM + (b.local[2] - a.local[2]);
  return dx * dx + dy * dy + dz * dz;
};

/** Rebases an anchor's floating-origin render frame without altering its canonical cell address. */
export const shiftPcgAnchorOrigin = (anchor: PcgAnchor, newOriginCell: PcgCoord2): PcgAnchor => ({
  ...anchor,
  originCell: [
    assertPcgI32(newOriginCell[0], 'originCell.x'),
    assertPcgI32(newOriginCell[1], 'originCell.z'),
  ],
});

/** Perspective vertical pixel projection scale `H / (2 * tan(fov/2))`. */
export const computePcgProjectionScalePx = (
  viewportHeightPx = LOD_REFERENCE_VIEWPORT_HEIGHT_PX,
  fovDeg = LOD_REFERENCE_FOV_DEG,
): number => {
  const h =
    Number.isFinite(viewportHeightPx) && viewportHeightPx > 0
      ? viewportHeightPx
      : LOD_REFERENCE_VIEWPORT_HEIGHT_PX;
  const f = Number.isFinite(fovDeg) && fovDeg > 1 && fovDeg < 179 ? fovDeg : LOD_REFERENCE_FOV_DEG;
  return (h * (1 / Math.tan((f * Math.PI) / 360))) / 2;
};

/** Projects geometric error (metres) to physical screen pixels at `distanceM`. */
export const projectPcgErrorPx = (
  errorM: number,
  distanceM: number,
  projectionScalePx: number,
): number => {
  if (!(errorM > 0)) return 0;
  if (!(distanceM > 0)) return Infinity;
  return (errorM * projectionScalePx) / distanceM;
};

/** Builds six relative perspective frustum planes facing along normalized `forward`. */
export function buildPcgPerspectiveFrustum(
  forward: PcgVec3,
  fovDeg = LOD_REFERENCE_FOV_DEG,
  aspect = 16 / 9,
  nearM = 0.5,
  farM = 12000,
): readonly PcgFrustumPlane[] {
  const fLen = Math.hypot(forward[0], forward[1], forward[2]) || 1;
  const fx = forward[0] / fLen;
  const fy = forward[1] / fLen;
  const fz = forward[2] / fLen;
  const upRef: PcgVec3 = Math.abs(fy) > 0.99 ? [0, 0, 1] : [0, 1, 0];
  let rx = fy * upRef[2] - fz * upRef[1];
  let ry = fz * upRef[0] - fx * upRef[2];
  let rz = fx * upRef[1] - fy * upRef[0];
  const rLen = Math.hypot(rx, ry, rz) || 1;
  rx /= rLen;
  ry /= rLen;
  rz /= rLen;
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;
  const halfV = (fovDeg * Math.PI) / 360;
  const tanV = Math.tan(halfV);
  const halfH = Math.atan(tanV * aspect);
  const [sv, cv, sh, ch] = [Math.sin(halfV), Math.cos(halfV), Math.sin(halfH), Math.cos(halfH)];
  const normPlane = (nx: number, ny: number, nz: number, d: number): PcgFrustumPlane => {
    const l = Math.hypot(nx, ny, nz) || 1;
    return { nx: nx / l, ny: ny / l, nz: nz / l, d: d / l };
  };
  return [
    normPlane(fx, fy, fz, -nearM),
    normPlane(-fx, -fy, -fz, farM),
    normPlane(fx * sh + rx * ch, fy * sh + ry * ch, fz * sh + rz * ch, 0),
    normPlane(fx * sh - rx * ch, fy * sh - ry * ch, fz * sh - rz * ch, 0),
    normPlane(fx * sv - ux * cv, fy * sv - uy * cv, fz * sv - uz * cv, 0),
    normPlane(fx * sv + ux * cv, fy * sv + uy * cv, fz * sv + uz * cv, 0),
  ];
}

const tileRatioInBaseCells = (level: number): number => {
  const span = pcgHlodSpanForLevel(level);
  if (span === undefined) failPcg(`unsupported tile level ${level}`);
  return span / PCG_BASE_TILE_SIZE_M;
};

/** Returns the parent tile address (levels 0->1->2 share footprint; 2->3->4->5 group 4x4). */
export const pcgParentTileAddr = (addr: PcgTileAddress): PcgTileAddress | undefined => {
  if (addr.level >= PCG_HLOD_MAX_LEVEL) return undefined;
  if (addr.level < 2) return { level: addr.level + 1, tx: addr.tx, tz: addr.tz };
  return {
    level: addr.level + 1,
    tx: pcgFloorDiv(addr.tx, PCG_CHILD_RATIO),
    tz: pcgFloorDiv(addr.tz, PCG_CHILD_RATIO),
  };
};

/** Returns the canonical row-major `(z, x)` children for a tile address. */
export const pcgChildTileAddrs = (addr: PcgTileAddress): readonly PcgTileAddress[] => {
  if (addr.level <= 0) return [];
  if (addr.level <= 2) return [{ level: addr.level - 1, tx: addr.tx, tz: addr.tz }];
  const out: PcgTileAddress[] = [];
  const baseTx = addr.tx * PCG_CHILD_RATIO;
  const baseTz = addr.tz * PCG_CHILD_RATIO;
  for (let dz = 0; dz < PCG_CHILD_RATIO; dz += 1) {
    for (let dx = 0; dx < PCG_CHILD_RATIO; dx += 1) {
      out.push({
        level: addr.level - 1,
        tx: pcgNormZero(baseTx + dx),
        tz: pcgNormZero(baseTz + dz),
      });
    }
  }
  return out;
};

/** Parses a canonical tile key (`level:tx,tz`) back into a `PcgTileAddress`. */
export function parsePcgTileKey(key: string): PcgTileAddress {
  const colon = key.indexOf(':');
  const comma = key.indexOf(',', colon + 1);
  if (colon <= 0 || comma <= colon + 1) failPcg(`invalid tile key '${key}'`);
  const level = Number(key.slice(0, colon));
  const tx = Number(key.slice(colon + 1, comma));
  const tz = Number(key.slice(comma + 1));
  if (pcgHlodSpanForLevel(level) === undefined) failPcg(`invalid tile level in key '${key}'`);
  return { level, tx: assertPcgI32(tx, 'tx'), tz: assertPcgI32(tz, 'tz') };
}

/** Validates clipmap ring thresholds (non-negative, `unloadRadiusM >= loadRadiusM`). */
export function resolvePcgClipmapRings(
  rings?: readonly PcgClipmapRing[],
): readonly PcgClipmapRing[] {
  const src = rings ?? PCG_DEFAULT_CLIPMAP_RINGS;
  if (src.length === 0) failPcg('clipmap rings must be non-empty');
  for (const r of src) {
    if (pcgHlodSpanForLevel(r.level) === undefined) failPcg(`invalid ring level ${r.level}`);
    if (!Number.isFinite(r.loadRadiusM) || !Number.isFinite(r.unloadRadiusM))
      failPcg('ring radii must be finite');
    if (r.loadRadiusM < 0 || r.unloadRadiusM < r.loadRadiusM)
      failPcg(`ring level ${r.level} requires 0 <= loadRadiusM <= unloadRadiusM`);
  }
  return src;
}

interface RelTileBox {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

const relativeTileBox = (
  addr: PcgTileAddress,
  pos: PcgCellLocalPos,
  cellSizeM: number,
  minY: number,
  maxY: number,
): RelTileBox => {
  const ratio = tileRatioInBaseCells(addr.level);
  const spanM = ratio * cellSizeM;
  const minX = (addr.tx * ratio - pos.cell[0]) * cellSizeM - pos.local[0];
  const minZ = (addr.tz * ratio - pos.cell[1]) * cellSizeM - pos.local[2];
  return {
    minX,
    minY: minY - pos.local[1],
    minZ,
    maxX: minX + spanM,
    maxY: maxY - pos.local[1],
    maxZ: minZ + spanM,
  };
};

const relBoxDist = (b: RelTileBox): number => {
  const dx = b.minX > 0 ? b.minX : b.maxX < 0 ? -b.maxX : 0;
  const dy = b.minY > 0 ? b.minY : b.maxY < 0 ? -b.maxY : 0;
  const dz = b.minZ > 0 ? b.minZ : b.maxZ < 0 ? -b.maxZ : 0;
  return Math.hypot(dx, dy, dz);
};

const relBoxInFrustum = (b: RelTileBox, frustum?: readonly PcgFrustumPlane[]): boolean => {
  if (!frustum || frustum.length === 0) return true;
  for (const p of frustum) {
    const px = p.nx >= 0 ? b.maxX : b.minX;
    const py = p.ny >= 0 ? b.maxY : b.minY;
    const pz = p.nz >= 0 ? b.maxZ : b.minZ;
    if (p.nx * px + p.ny * py + p.nz * pz + p.d < 0) return false;
  }
  return true;
};

interface ResolvedPolicy {
  readonly cellSizeM: number;
  readonly refineErrorPx: number;
  readonly coarsenErrorPx: number;
  readonly nearGuardRadiusM: number;
  readonly ringByLevel: ReadonlyMap<number, PcgClipmapRing>;
  readonly maxRadiusM: number;
  readonly worldBounds: PcgBounds3 | undefined;
  readonly defaultMinY: number;
  readonly defaultMaxY: number;
  readonly tileErrorM: (addr: PcgTileAddress) => number;
  readonly tileBoundsY: (addr: PcgTileAddress) => readonly [number, number];
  readonly hasTile: (addr: PcgTileAddress) => boolean;
}

const resolvePolicy = (policy: PcgCoveragePolicy): ResolvedPolicy => {
  const rings = resolvePcgClipmapRings(policy.rings);
  const ringByLevel = new Map<number, PcgClipmapRing>();
  let maxRadiusM = 0;
  for (const r of rings) {
    ringByLevel.set(r.level, r);
    if (r.unloadRadiusM > maxRadiusM) maxRadiusM = r.unloadRadiusM;
  }
  const quality = policy.quality ?? LOD_REFERENCE_QUALITY;
  const hysteresis = policy.hysteresis ?? 0.15;
  if (!(hysteresis >= 0 && hysteresis < 1)) failPcg('hysteresis must lie in [0, 1)');
  const refineErrorPx = LOOK_QUALITY_TIERS[quality].lodPixelErrors[0];
  const minY = policy.defaultMinY ?? -64;
  const maxY = policy.defaultMaxY ?? 256;
  return {
    cellSizeM: policy.baseTileSizeM ?? PCG_BASE_TILE_SIZE_M,
    refineErrorPx,
    coarsenErrorPx: refineErrorPx * (1 - hysteresis),
    nearGuardRadiusM: policy.nearGuardRadiusM ?? PCG_BASE_TILE_SIZE_M,
    ringByLevel,
    maxRadiusM,
    worldBounds: policy.worldBounds,
    defaultMinY: minY,
    defaultMaxY: maxY,
    tileErrorM: policy.tileErrorM ?? ((a) => PCG_DEFAULT_LEVEL_ERRORS_M[a.level] ?? 0),
    tileBoundsY: policy.tileBoundsY ?? (() => [minY, maxY]),
    hasTile: policy.hasTile ?? (() => true),
  };
};

const tileInWorldBounds = (
  addr: PcgTileAddress,
  cellSizeM: number,
  worldBounds?: PcgBounds3,
): boolean => {
  if (!worldBounds) return true;
  const span = tileRatioInBaseCells(addr.level) * cellSizeM;
  const b = pcgCellBounds(addr.tx, addr.tz, span);
  return pcgBoundsXzOverlaps(b, {
    minX: worldBounds.min[0],
    minZ: worldBounds.min[2],
    maxX: worldBounds.max[0],
    maxZ: worldBounds.max[2],
  });
};

const buildAncestorSet = (keys: ReadonlySet<string>): Set<string> => {
  const out = new Set<string>();
  for (const key of keys) {
    let cur = pcgParentTileAddr(parsePcgTileKey(key));
    while (cur) {
      const pk = pcgTileKey(cur);
      if (out.has(pk)) break;
      out.add(pk);
      cur = pcgParentTileAddr(cur);
    }
  }
  return out;
};

const collectRootCandidates = (
  anchors: readonly PcgAnchor[],
  policy: ResolvedPolicy,
): PcgTileAddress[] => {
  const rootRatio = tileRatioInBaseCells(PCG_HLOD_MAX_LEVEL);
  const rootSpan = rootRatio * policy.cellSizeM;
  const reachCells = Math.ceil(policy.maxRadiusM / rootSpan) + 1;
  const seen = new Map<string, PcgTileAddress>();
  for (const anchor of anchors) {
    const cx = pcgFloorDiv(anchor.position.cell[0], rootRatio);
    const cz = pcgFloorDiv(anchor.position.cell[1], rootRatio);
    const rCells = Math.min(reachCells, 16);
    for (let dz = -rCells; dz <= rCells; dz += 1) {
      for (let dx = -rCells; dx <= rCells; dx += 1) {
        const addr: PcgTileAddress = {
          level: PCG_HLOD_MAX_LEVEL,
          tx: pcgNormZero(cx + dx),
          tz: pcgNormZero(cz + dz),
        };
        if (!tileInWorldBounds(addr, policy.cellSizeM, policy.worldBounds)) continue;
        const [minY, maxY] = policy.tileBoundsY(addr);
        const box = relativeTileBox(addr, anchor.position, policy.cellSizeM, minY, maxY);
        const d = relBoxDist(box);
        if (d > policy.maxRadiusM) continue;
        if (d > policy.nearGuardRadiusM && !relBoxInFrustum(box, anchor.frustum)) continue;
        seen.set(pcgTileKey(addr), addr);
      }
    }
  }
  return [...seen.values()].sort(pcgCompareTileAddr);
};

const shouldRefineNode = (
  addr: PcgTileAddress,
  anchors: readonly PcgAnchor[],
  policy: ResolvedPolicy,
  wasRefined: boolean,
): boolean => {
  if (addr.level <= 0) return false;
  const childRing = policy.ringByLevel.get(addr.level - 1);
  const radius = childRing
    ? wasRefined
      ? childRing.unloadRadiusM
      : childRing.loadRadiusM
    : policy.maxRadiusM;
  const errThreshold = wasRefined ? policy.coarsenErrorPx : policy.refineErrorPx;
  const errorM = policy.tileErrorM(addr);
  const [minY, maxY] = policy.tileBoundsY(addr);
  for (const anchor of anchors) {
    const box = relativeTileBox(addr, anchor.position, policy.cellSizeM, minY, maxY);
    const dist = relBoxDist(box);
    if (dist > radius) continue;
    if (dist > policy.nearGuardRadiusM && !relBoxInFrustum(box, anchor.frustum)) continue;
    const scalePx = computePcgProjectionScalePx(anchor.viewportHeightPx, anchor.fovDeg);
    if (projectPcgErrorPx(errorM, dist, scalePx) > errThreshold) return true;
  }
  return false;
};

interface StitchIndex {
  readonly byKey: ReadonlyMap<string, PcgTileAddress>;
  readonly ancestors: ReadonlySet<string>;
}

const createStitchIndex = (tiles: readonly PcgTileAddress[]): StitchIndex => {
  const byKey = new Map<string, PcgTileAddress>();
  for (const t of tiles) byKey.set(pcgTileKey(t), t);
  return { byKey, ancestors: buildAncestorSet(new Set(byKey.keys())) };
};

const coverLevelAtCell = (idx: StitchIndex, bx: number, bz: number): number | null => {
  for (let level = 0; level <= PCG_HLOD_MAX_LEVEL; level += 1) {
    const ratio = tileRatioInBaseCells(level);
    const addr: PcgTileAddress = {
      level,
      tx: pcgFloorDiv(bx, ratio),
      tz: pcgFloorDiv(bz, ratio),
    };
    if (idx.byKey.has(pcgTileKey(addr))) return level;
  }
  return null;
};

const finestLevelInRange = (
  idx: StitchIndex,
  minBx: number,
  minBz: number,
  maxBx: number,
  maxBz: number,
  level: number,
): number | null => {
  const direct = coverLevelAtCell(idx, minBx, minBz);
  const ratio = tileRatioInBaseCells(level);
  const spanBx = maxBx - minBx + 1;
  const spanBz = maxBz - minBz + 1;
  if (direct !== null && direct >= level) return direct;
  if (level <= 0 || (spanBx === 1 && spanBz === 1)) return direct;
  const tx = pcgFloorDiv(minBx, ratio);
  const tz = pcgFloorDiv(minBz, ratio);
  const addr: PcgTileAddress = { level, tx, tz };
  const key = pcgTileKey(addr);
  if (idx.byKey.has(key)) return level;
  if (!idx.ancestors.has(key)) return direct;
  const subRatio = tileRatioInBaseCells(level - 1);
  let best: number | null = null;
  for (let bz = minBz; bz <= maxBz; bz = (pcgFloorDiv(bz, subRatio) + 1) * subRatio) {
    const subMaxZ = Math.min(maxBz, (pcgFloorDiv(bz, subRatio) + 1) * subRatio - 1);
    for (let bx = minBx; bx <= maxBx; bx = (pcgFloorDiv(bx, subRatio) + 1) * subRatio) {
      const subMaxX = Math.min(maxBx, (pcgFloorDiv(bx, subRatio) + 1) * subRatio - 1);
      const found = finestLevelInRange(idx, bx, bz, subMaxX, subMaxZ, level - 1);
      if (found !== null && (best === null || found < best)) best = found;
    }
  }
  return best;
};

/** Computes atomic neighbor edge and corner stitch levels from a single committed cover. */
export const computePcgTileStitch = (addr: PcgTileAddress, idx: StitchIndex): PcgTileStitch => {
  const ratio = tileRatioInBaseCells(addr.level);
  const x0 = addr.tx * ratio;
  const z0 = addr.tz * ratio;
  const x1 = x0 + ratio - 1;
  const z1 = z0 + ratio - 1;
  const queryLevel = Math.max(addr.level, 3);
  return {
    nx: finestLevelInRange(idx, x0 - 1, z0, x0 - 1, z1, queryLevel),
    px: finestLevelInRange(idx, x1 + 1, z0, x1 + 1, z1, queryLevel),
    nz: finestLevelInRange(idx, x0, z0 - 1, x1, z0 - 1, queryLevel),
    pz: finestLevelInRange(idx, x0, z1 + 1, x1, z1 + 1, queryLevel),
    nxnz: coverLevelAtCell(idx, x0 - 1, z0 - 1),
    pxnz: coverLevelAtCell(idx, x1 + 1, z0 - 1),
    nxpz: coverLevelAtCell(idx, x0 - 1, z1 + 1),
    pxpz: coverLevelAtCell(idx, x1 + 1, z1 + 1),
  };
};

const emitPreviousSubtree = (
  addr: PcgTileAddress,
  prevKeys: ReadonlySet<string>,
  prevAncestors: ReadonlySet<string>,
  out: { addr: PcgTileAddress; pinned: boolean }[],
): boolean => {
  const key = pcgTileKey(addr);
  if (prevKeys.has(key)) {
    out.push({ addr, pinned: true });
    return true;
  }
  if (!prevAncestors.has(key) || addr.level <= 0) return false;
  const children = pcgChildTileAddrs(addr);
  const buf: { addr: PcgTileAddress; pinned: boolean }[] = [];
  for (const child of children) {
    if (!emitPreviousSubtree(child, prevKeys, prevAncestors, buf)) return false;
  }
  for (const item of buf) out.push(item);
  return buf.length > 0;
};

interface VisitContext {
  readonly anchors: readonly PcgAnchor[];
  readonly policy: ResolvedPolicy;
  readonly residentKeys: ReadonlySet<string>;
  readonly previousKeys: ReadonlySet<string>;
  readonly prevAncestors: ReadonlySet<string>;
  readonly desired: Set<string>;
  nodesVisited: number;
}

const isUsableTile = (addr: PcgTileAddress, policy: ResolvedPolicy): boolean =>
  tileInWorldBounds(addr, policy.cellSizeM, policy.worldBounds) && policy.hasTile(addr);

const visitCoverageNode = (
  ctx: VisitContext,
  addr: PcgTileAddress,
  out: { addr: PcgTileAddress; pinned: boolean }[],
): boolean => {
  ctx.nodesVisited += 1;
  if (!isUsableTile(addr, ctx.policy)) return true;
  const key = pcgTileKey(addr);
  const wasRefined = ctx.prevAncestors.has(key);
  if (shouldRefineNode(addr, ctx.anchors, ctx.policy, wasRefined)) {
    return refineOrPinNode(ctx, addr, key, out);
  }
  ctx.desired.add(key);
  if (ctx.residentKeys.has(key)) {
    out.push({ addr, pinned: false });
    return true;
  }
  return emitPreviousSubtree(addr, ctx.previousKeys, ctx.prevAncestors, out);
};

const refineOrPinNode = (
  ctx: VisitContext,
  addr: PcgTileAddress,
  key: string,
  out: { addr: PcgTileAddress; pinned: boolean }[],
): boolean => {
  const children = pcgChildTileAddrs(addr).filter((c) => isUsableTile(c, ctx.policy));
  const childOut: { addr: PcgTileAddress; pinned: boolean }[] = [];
  let allCovered = children.length > 0;
  for (const child of children) {
    if (!visitCoverageNode(ctx, child, childOut)) allCovered = false;
  }
  if (allCovered && childOut.length > 0) {
    for (const item of childOut) out.push(item);
    return true;
  }
  if (ctx.residentKeys.has(key)) {
    out.push({ addr, pinned: true });
    return true;
  }
  if (emitPreviousSubtree(addr, ctx.previousKeys, ctx.prevAncestors, out)) return true;
  ctx.desired.add(key);
  return false;
};

/**
 * Selects a crack-free hierarchical cover with parent/child pinning and atomic
 * edge stitching using bounded sparse traversal (zero full-world polling).
 */
export function selectPcgCoverage(
  anchors: readonly PcgAnchor[],
  residentKeys: ReadonlySet<string>,
  previousKeys: ReadonlySet<string>,
  version: number,
  policyInput: PcgCoveragePolicy = {},
): PcgCoverageCommit {
  const policy = resolvePolicy(policyInput);
  const ctx: VisitContext = {
    anchors,
    policy,
    residentKeys,
    previousKeys,
    prevAncestors: buildAncestorSet(previousKeys),
    desired: new Set<string>(),
    nodesVisited: 0,
  };
  const emitted: { addr: PcgTileAddress; pinned: boolean }[] = [];
  for (const root of collectRootCandidates(anchors, policy)) {
    visitCoverageNode(ctx, root, emitted);
  }
  emitted.sort((a, b) => pcgCompareTileAddr(a.addr, b.addr));
  const stitchIdx = createStitchIndex(emitted.map((e) => e.addr));
  const tiles: PcgCoveredTile[] = emitted.map((e) => ({
    key: pcgTileKey(e.addr),
    addr: e.addr,
    spanM: tileRatioInBaseCells(e.addr.level) * policy.cellSizeM,
    pinned: e.pinned,
    stitch: computePcgTileStitch(e.addr, stitchIdx),
  }));
  const pinnedKeys = tiles.filter((t) => t.pinned).map((t) => t.key);
  const desiredKeys = [...ctx.desired].sort((a, b) =>
    pcgCompareTileAddr(parsePcgTileKey(a), parsePcgTileKey(b)),
  );
  return { version, tiles, desiredKeys, pinnedKeys, nodesVisited: ctx.nodesVisited };
}

/** Verifies single-cover, zero-overlap, atomic-stitch and optional gap-free invariants. */
export function auditPcgCoverage(
  commit: PcgCoverageCommit,
  expectedBaseCells?: readonly PcgCoord2[],
): PcgCoverageAudit {
  const seen = new Set<string>();
  let duplicateCount = 0;
  for (const t of commit.tiles) {
    if (seen.has(t.key)) duplicateCount += 1;
    seen.add(t.key);
  }
  const ancestors = buildAncestorSet(seen);
  let overlapCount = 0;
  for (const t of commit.tiles) {
    if (ancestors.has(t.key)) overlapCount += 1;
  }
  const stitchIdx = createStitchIndex(commit.tiles.map((t) => t.addr));
  let stitchMismatchCount = 0;
  for (const t of commit.tiles) {
    const exp = computePcgTileStitch(t.addr, stitchIdx);
    for (const s of PCG_COVERAGE_EDGE_SIDES) {
      if (t.stitch[s] !== exp[s]) stitchMismatchCount += 1;
    }
    for (const c of PCG_COVERAGE_CORNERS) {
      if (t.stitch[c] !== exp[c]) stitchMismatchCount += 1;
    }
  }
  let gapCount = 0;
  if (expectedBaseCells) {
    for (const [bx, bz] of expectedBaseCells) {
      if (coverLevelAtCell(stitchIdx, bx, bz) === null) gapCount += 1;
    }
  }
  const ok =
    duplicateCount === 0 && overlapCount === 0 && stitchMismatchCount === 0 && gapCount === 0;
  return { ok, duplicateCount, overlapCount, stitchMismatchCount, gapCount };
}
