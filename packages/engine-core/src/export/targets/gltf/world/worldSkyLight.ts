import { clamp } from '@ashfox/internal-contracts';
import { WorldReachTieredBins } from '../../../../compiler/world/spatialBins';
import type { WorldCaveOpening, WorldProduct } from '../../../../compiler/world/contract';

interface BuildingFootprintBox {
  readonly cx: number;
  readonly cz: number;
  readonly hx: number;
  readonly hz: number;
  readonly cos: number;
  readonly sin: number;
  readonly bottomY: number;
  readonly sealTopY: number;
  readonly opaqueInterior: boolean;
}

const BUILDING_FOOTPRINT_CACHE = new WeakMap<WorldProduct, readonly BuildingFootprintBox[]>();

const placementToFootprintBox = (
  p: WorldProduct['settlements'][number]['placements'][number],
  pl: NonNullable<WorldProduct['settlements'][number]['village']>['plinths'][number] | undefined,
): BuildingFootprintBox => {
  const rad = ((p.facingDeg ?? 0) * Math.PI) / 180;
  const fp = pl ? pl.footprint : p.footprint;
  return {
    cx: pl ? pl.center[0] : p.position[0],
    cz: pl ? pl.center[1] : p.position[2],
    hx: fp[0] * 0.5,
    hz: fp[1] * 0.5,
    cos: Math.cos(rad),
    sin: Math.sin(rad),
    bottomY: pl ? pl.bottomY : p.padElevation - 2,
    sealTopY: pl ? pl.topY : p.padElevation + 0.25,
    opaqueInterior: !(pl?.hasBasement || (p.subterraneanVolumes?.length ?? 0) > 0),
  };
};

const pushSettlementFootprints = (
  settlement: WorldProduct['settlements'][number],
  boxes: BuildingFootprintBox[],
): void => {
  const plinthByAlias = new Map(
    (settlement.village?.plinths ?? []).map((pl) => [pl.alias, pl] as const),
  );
  for (const p of settlement.placements)
    boxes.push(placementToFootprintBox(p, plinthByAlias.get(p.alias)));
};

const getBuildingFootprints = (product: WorldProduct): readonly BuildingFootprintBox[] => {
  const hit = BUILDING_FOOTPRINT_CACHE.get(product);
  if (hit) return hit;
  const boxes: BuildingFootprintBox[] = [];
  for (const s of product.settlements) pushSettlementFootprints(s, boxes);
  BUILDING_FOOTPRINT_CACHE.set(product, boxes);
  return boxes;
};

/** Computes local signed distance (m) outside an oriented 2D building box (`<= 0` when inside). */
const distanceToBuildingBox2d = (box: BuildingFootprintBox, wx: number, wz: number): number => {
  const dx = wx - box.cx;
  const dz = wz - box.cz;
  const lx = Math.abs(box.cos * dx - box.sin * dz) - box.hx;
  const lz = Math.abs(box.sin * dx + box.cos * dz) - box.hz;
  return Math.hypot(Math.max(0, lx), Math.max(0, lz)) + Math.min(0, Math.max(lx, lz));
};

/** Returns true when `(wx, wz, h)` is `>= insetM` inside a sealed non-basement building footprint. */
export const isBuriedInsideBuildingFootprint = (
  product: WorldProduct,
  wx: number,
  wz: number,
  h: number,
  insetM = 1.0,
  sealedOnly = true,
): boolean => {
  const buildings = getBuildingFootprints(product);
  for (let i = 0; i < buildings.length; i += 1) {
    const b = buildings[i]!;
    if (sealedOnly && !b.opaqueInterior) continue;
    if (
      h >= b.bottomY - 0.5 &&
      h <= b.sealTopY + 0.25 &&
      distanceToBuildingBox2d(b, wx, wz) <= -insetM
    ) {
      return true;
    }
  }
  return false;
};

/** Vertical and horizontal padding of the cave mask around each segment's vault. */
const CAVE_MASK_CEILING_PAD = 0.35;
const CAVE_MASK_RADIUS_PAD = 1.2;

type CaveSegment = WorldProduct['caves'][number]['segments'][number];

const CAVE_CELL_SIZE = 16;
const CAVE_CELL_BIAS = 32768;
const CAVE_CELL_STRIDE = 65536;
/**
 * Segments whose padded footprint spans more cells than this are not bucketed: they go to the
 * wide tier that every query scans, so index memory stays O(segments) for any authored radius.
 */
const CAVE_MAX_INDEXED_CELLS = 256;

interface IndexedCaveSeg {
  readonly cx: number;
  readonly cz: number;
  readonly r: number;
  readonly maxY: number;
}

interface CaveSegmentIndex {
  readonly grid: ReadonlyMap<number, readonly IndexedCaveSeg[]>;
  readonly wide: readonly IndexedCaveSeg[];
}

const CAVE_INDEX_CACHE = new WeakMap<WorldProduct['caves'], CaveSegmentIndex>();

const cellInKeyRange = (g: number): boolean => g >= -CAVE_CELL_BIAS && g < CAVE_CELL_BIAS;

const caveCellKey = (gx: number, gz: number): number =>
  (gx + CAVE_CELL_BIAS) * CAVE_CELL_STRIDE + (gz + CAVE_CELL_BIAS);

/** Inclusive column predicate shared by the indexed point query and the column mask. */
const coversColumn = (cx: number, cz: number, r: number, wx: number, wz: number): boolean =>
  Math.hypot(wx - cx, wz - cz) <= r;

const indexCaveSeg = (
  grid: Map<number, IndexedCaveSeg[]>,
  wide: IndexedCaveSeg[],
  s: CaveSegment,
): void => {
  const r = s.radius + CAVE_MASK_RADIUS_PAD;
  const cx = s.center[0];
  const cz = s.center[2];
  const entry: IndexedCaveSeg = { cx, cz, r, maxY: s.ceilingY + CAVE_MASK_CEILING_PAD };
  // One guard cell on each side keeps the bucket range conservative against rounding in
  // `Math.hypot` and in the cell division, so the inclusive predicate never loses a candidate.
  const x0 = Math.floor((cx - r) / CAVE_CELL_SIZE) - 1;
  const x1 = Math.floor((cx + r) / CAVE_CELL_SIZE) + 1;
  const z0 = Math.floor((cz - r) / CAVE_CELL_SIZE) - 1;
  const z1 = Math.floor((cz + r) / CAVE_CELL_SIZE) + 1;
  const bucketable =
    cellInKeyRange(x0) &&
    cellInKeyRange(x1) &&
    cellInKeyRange(z0) &&
    cellInKeyRange(z1) &&
    (x1 - x0 + 1) * (z1 - z0 + 1) <= CAVE_MAX_INDEXED_CELLS;
  if (!bucketable) {
    wide.push(entry);
    return;
  }
  for (let gz = z0; gz <= z1; gz += 1) {
    for (let gx = x0; gx <= x1; gx += 1) {
      const key = caveCellKey(gx, gz);
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(entry);
    }
  }
};

const getCaveSegmentIndex = (caves: WorldProduct['caves']): CaveSegmentIndex => {
  const hit = CAVE_INDEX_CACHE.get(caves);
  if (hit) return hit;
  const grid = new Map<number, IndexedCaveSeg[]>();
  const wide: IndexedCaveSeg[] = [];
  for (const c of caves) {
    for (const s of c.segments) indexCaveSeg(grid, wide, s);
  }
  const index: CaveSegmentIndex = { grid, wide };
  CAVE_INDEX_CACHE.set(caves, index);
  return index;
};

const segmentCoversColumn = (s: CaveSegment, wx: number, wz: number): boolean =>
  coversColumn(s.center[0], s.center[2], s.radius + CAVE_MASK_RADIUS_PAD, wx, wz);

const anyIndexedSegCovers = (
  segs: readonly IndexedCaveSeg[],
  wx: number,
  wy: number,
  wz: number,
): boolean => {
  for (let i = 0; i < segs.length; i += 1) {
    const e = segs[i]!;
    if (wy <= e.maxY && coversColumn(e.cx, e.cz, e.r, wx, wz)) return true;
  }
  return false;
};

const isPointInsideAnyCave = (
  caves: WorldProduct['caves'],
  wx: number,
  wy: number,
  wz: number,
): boolean => {
  const { grid, wide } = getCaveSegmentIndex(caves);
  if (anyIndexedSegCovers(wide, wx, wy, wz)) return true;
  const gx = Math.floor(wx / CAVE_CELL_SIZE);
  const gz = Math.floor(wz / CAVE_CELL_SIZE);
  // Every bucketed segment lies inside the key range, so a query outside it can only hit `wide`.
  if (!cellInKeyRange(gx) || !cellInKeyRange(gz)) return false;
  const bucket = grid.get(caveCellKey(gx, gz));
  return bucket !== undefined && anyIndexedSegCovers(bucket, wx, wy, wz);
};

/** Cave segments whose mask can reach the XZ box `[minX, maxX] x [minZ, maxZ]`. */
export const collectCaveMaskSegments = (
  caves: WorldProduct['caves'],
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): readonly CaveSegment[] => {
  const out: CaveSegment[] = [];
  for (const c of caves) {
    for (const s of c.segments) {
      const r = s.radius + CAVE_MASK_RADIUS_PAD;
      const [x, , z] = s.center;
      if (x + r >= minX && x - r <= maxX && z + r >= minZ && z - r <= maxZ) out.push(s);
    }
  }
  return out;
};

/**
 * Highest world Y covered by the cave mask (the subterranean test behind `_SKY_ACCESS`) in the
 * column `(wx, wz)`, or `-Infinity` when no segment covers it.
 */
export const caveMaskCeilingAt = (
  segments: readonly CaveSegment[],
  wx: number,
  wz: number,
): number => {
  let top = -Infinity;
  for (const s of segments) {
    if (segmentCoversColumn(s, wx, wz)) top = Math.max(top, s.ceilingY + CAVE_MASK_CEILING_PAD);
  }
  return top;
};

const SKY_FLOOR = 0.03;
const SKY_DECAY_M = 11;
const SKY_REACH = -SKY_DECAY_M * Math.log(SKY_FLOOR);
const OPENINGS = new WeakMap<WorldProduct['caves'], WorldReachTieredBins<WorldCaveOpening>>();

const openingIndex = (caves: WorldProduct['caves']) => {
  const cached = OPENINGS.get(caves);
  if (cached) return cached;
  const bins = new WorldReachTieredBins<WorldCaveOpening>(SKY_REACH);
  for (const cave of caves) {
    for (const op of cave.openings) {
      bins.add(op.position[0], op.position[2], op.radius + SKY_REACH, op);
    }
  }
  OPENINGS.set(caves, bins);
  return bins;
};

const minCaveOpeningDist = (
  caves: WorldProduct['caves'],
  wx: number,
  wy: number,
  wz: number,
): number => {
  let best = Infinity;
  openingIndex(caves).someNear(wx, wz, 0, ({ position, radius }) => {
    const dx = wx - position[0];
    const dy = wy - position[1];
    const dz = wz - position[2];
    const reach = radius + SKY_REACH;
    if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) > reach) return false;
    best = Math.min(best, Math.max(0, Math.hypot(dx, dy, dz) - radius));
    return best === 0;
  });
  return best;
};

/**
 * Computes exact 3D portal & skylight optical attenuation:
 * `vSkyAccess = clamp(exp(-distFromOpening / 11.0), 0.03, 1.0)` when subterranean, else `1.0`.
 */
export const computePointSkyAccess = (
  product: WorldProduct,
  wx: number,
  wy: number,
  wz: number,
  forceSubterranean = false,
): number => {
  const caves = product.caves;
  if (!forceSubterranean && caves.length === 0) return 1.0;
  const inSub = forceSubterranean || isPointInsideAnyCave(caves, wx, wy, wz);
  if (!inSub) return 1.0;
  const bestDist = minCaveOpeningDist(caves, wx, wy, wz);
  return clamp(Math.exp(-bestDist / SKY_DECAY_M), SKY_FLOOR, 1.0);
};
