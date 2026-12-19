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

const getBuildingFootprints = (product: WorldProduct): readonly BuildingFootprintBox[] => {
  const hit = BUILDING_FOOTPRINT_CACHE.get(product);
  if (hit) return hit;
  const boxes: BuildingFootprintBox[] = [];
  for (const s of product.settlements) {
    const plinthByAlias = new Map((s.village?.plinths ?? []).map((pl) => [pl.alias, pl] as const));
    for (const p of s.placements) {
      const pl = plinthByAlias.get(p.alias);
      const rad = ((p.facingDeg ?? 0) * Math.PI) / 180;
      const fp = pl ? pl.footprint : p.footprint;
      boxes.push({
        cx: pl ? pl.center[0] : p.position[0],
        cz: pl ? pl.center[1] : p.position[2],
        hx: fp[0] * 0.5,
        hz: fp[1] * 0.5,
        cos: Math.cos(rad),
        sin: Math.sin(rad),
        bottomY: pl ? pl.bottomY : p.padElevation - 2,
        sealTopY: pl ? pl.topY : p.padElevation + 0.25,
        opaqueInterior: !(pl?.hasBasement || (p.subterraneanVolumes?.length ?? 0) > 0),
      });
    }
  }
  BUILDING_FOOTPRINT_CACHE.set(product, boxes);
  return boxes;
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
  for (const b of getBuildingFootprints(product)) {
    if (sealedOnly && !b.opaqueInterior) continue;
    if (h < b.bottomY - 0.5 || h > b.sealTopY + 0.25) continue;
    const dx = wx - b.cx;
    const dz = wz - b.cz;
    const lx = Math.abs(b.cos * dx - b.sin * dz) - b.hx;
    const lz = Math.abs(b.sin * dx + b.cos * dz) - b.hz;
    if (Math.hypot(Math.max(0, lx), Math.max(0, lz)) + Math.min(0, Math.max(lx, lz)) <= -insetM)
      return true;
  }
  return false;
};

const CAVE_MASK_CEILING_PAD = 0.35;
const CAVE_MASK_RADIUS_PAD = 1.2;
const CAVE_CELL_SIZE = 16;
const CAVE_CELL_BIAS = 32768;
const CAVE_CELL_STRIDE = 65536;
const CAVE_MAX_INDEXED_CELLS = 256;

type CaveSegment = WorldProduct['caves'][number]['segments'][number];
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
const coversColumn = (cx: number, cz: number, r: number, wx: number, wz: number): boolean =>
  Math.hypot(wx - cx, wz - cz) <= r;

const getCaveSegmentIndex = (caves: WorldProduct['caves']): CaveSegmentIndex => {
  const hit = CAVE_INDEX_CACHE.get(caves);
  if (hit) return hit;
  const grid = new Map<number, IndexedCaveSeg[]>();
  const wide: IndexedCaveSeg[] = [];
  for (const c of caves) {
    for (const s of c.segments) {
      const r = s.radius + CAVE_MASK_RADIUS_PAD;
      const [cx, , cz] = s.center;
      const entry: IndexedCaveSeg = { cx, cz, r, maxY: s.ceilingY + CAVE_MASK_CEILING_PAD };
      // One guard cell on each side protects inclusive Math.hypot against rounding.
      const x0 = Math.floor((cx - r) / CAVE_CELL_SIZE) - 1;
      const x1 = Math.floor((cx + r) / CAVE_CELL_SIZE) + 1;
      const z0 = Math.floor((cz - r) / CAVE_CELL_SIZE) - 1;
      const z1 = Math.floor((cz + r) / CAVE_CELL_SIZE) + 1;
      if (
        !cellInKeyRange(x0) ||
        !cellInKeyRange(x1) ||
        !cellInKeyRange(z0) ||
        !cellInKeyRange(z1) ||
        (x1 - x0 + 1) * (z1 - z0 + 1) > CAVE_MAX_INDEXED_CELLS
      ) {
        wide.push(entry);
        continue;
      }
      for (let gz = z0; gz <= z1; gz += 1) {
        for (let gx = x0; gx <= x1; gx += 1) {
          const key = caveCellKey(gx, gz);
          let bucket = grid.get(key);
          if (!bucket) grid.set(key, (bucket = []));
          bucket.push(entry);
        }
      }
    }
  }
  const index: CaveSegmentIndex = { grid, wide };
  CAVE_INDEX_CACHE.set(caves, index);
  return index;
};

const anyIndexedSegCovers = (
  segs: readonly IndexedCaveSeg[],
  wx: number,
  wy: number,
  wz: number,
): boolean => segs.some((e) => wy <= e.maxY && coversColumn(e.cx, e.cz, e.r, wx, wz));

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

/** Highest world Y covered by the cave mask in `(wx, wz)`, or `-Infinity`. */
export const caveMaskCeilingAt = (
  segments: readonly CaveSegment[],
  wx: number,
  wz: number,
): number => {
  let top = -Infinity;
  for (const s of segments) {
    if (coversColumn(s.center[0], s.center[2], s.radius + CAVE_MASK_RADIUS_PAD, wx, wz))
      top = Math.max(top, s.ceilingY + CAVE_MASK_CEILING_PAD);
  }
  return top;
};

const SKY_FLOOR = 0.03;
const SKY_DECAY_M = 11;
const SKY_REACH = -SKY_DECAY_M * Math.log(SKY_FLOOR);
const OPENINGS = new WeakMap<WorldProduct['caves'], WorldReachTieredBins<WorldCaveOpening>>();

/** Computes `clamp(exp(-distFromOpening / 11.0), 0.03, 1.0)` when subterranean, else `1.0`. */
export const computePointSkyAccess = (
  product: WorldProduct,
  wx: number,
  wy: number,
  wz: number,
  forceSubterranean = false,
): number => {
  const caves = product.caves;
  if (!forceSubterranean) {
    if (caves.length === 0) return 1.0;
    const { grid, wide } = getCaveSegmentIndex(caves);
    const gx = Math.floor(wx / CAVE_CELL_SIZE);
    const gz = Math.floor(wz / CAVE_CELL_SIZE);
    const bucket =
      cellInKeyRange(gx) && cellInKeyRange(gz) ? grid.get(caveCellKey(gx, gz)) : undefined;
    if (
      !anyIndexedSegCovers(wide, wx, wy, wz) &&
      !(bucket && anyIndexedSegCovers(bucket, wx, wy, wz))
    ) {
      return 1.0;
    }
  }
  let bins = OPENINGS.get(caves);
  if (!bins) {
    bins = new WorldReachTieredBins<WorldCaveOpening>(SKY_REACH);
    for (const cave of caves) {
      for (const op of cave.openings)
        bins.add(op.position[0], op.position[2], op.radius + SKY_REACH, op);
    }
    OPENINGS.set(caves, bins);
  }
  let best = Infinity;
  bins.someNear(wx, wz, 0, ({ position, radius }) => {
    const dx = wx - position[0];
    const dy = wy - position[1];
    const dz = wz - position[2];
    const reach = radius + SKY_REACH;
    if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) > reach) return false;
    best = Math.min(best, Math.max(0, Math.hypot(dx, dy, dz) - radius));
    return best === 0;
  });
  return clamp(Math.exp(-best / SKY_DECAY_M), SKY_FLOOR, 1.0);
};
