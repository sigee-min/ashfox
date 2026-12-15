import { fieldMask } from '../../../../compiler/world/contract';
import type { WorldCaveOpening, WorldProduct } from '../../../../compiler/world/contract';
import { placementLocalOffset } from '../../../../compiler/world/footprint';
import { WorldSpatialBins, type WorldXzBounds } from '../../../../compiler/world/spatialBins';

export interface ExclusionBox {
  readonly cx: number;
  readonly cz: number;
  readonly halfW: number;
  readonly halfD: number;
  readonly facingDeg: number;
}

const FLORA_PADDING_M = 1.5;
const OPENING_TILE_M = 16;
// The narrow-phase distance test can round onto the radius at a tile edge.
const OPENING_BOUNDS_SLACK_M = 1e-6;

const boundsAround = (x: number, z: number, r: number): WorldXzBounds => ({
  minX: x - r,
  maxX: x + r,
  minZ: z - r,
  maxZ: z + r,
});

const clipToExtent = (
  { minX, minZ, maxX, maxZ }: WorldXzBounds,
  extent: number,
): WorldXzBounds => ({
  minX: Math.max(-extent, minX),
  maxX: Math.min(extent, maxX),
  minZ: Math.max(-extent, minZ),
  maxZ: Math.min(extent, maxZ),
});

const overlaps = (a: WorldXzBounds, b: WorldXzBounds): boolean =>
  a.maxX >= b.minX && a.minX <= b.maxX && a.maxZ >= b.minZ && a.minZ <= b.maxZ;

interface BoundedExclusion {
  readonly box: ExclusionBox;
  readonly bounds: WorldXzBounds;
}

interface FloraIndex {
  readonly exclusions: WorldSpatialBins<BoundedExclusion>;
  readonly openings: WorldSpatialBins<WorldCaveOpening>;
}

const FLORA_INDEX = new WeakMap<WorldProduct, FloraIndex>();

const addSettlementExclusions = (
  s: WorldProduct['settlements'][number],
  add: (cx: number, cz: number, hw: number, hd: number, deg: number) => void,
): void => {
  for (const p of s.village?.plinths ?? []) {
    add(
      p.center[0],
      p.center[1],
      p.footprint[0] * 0.5 + 0.8,
      p.footprint[1] * 0.5 + 0.8,
      p.facingDeg,
    );
  }
  for (const m of s.village?.exclusionMasks ?? []) {
    // Streets and the square are already kept clear cell by cell, by land use and road mask.
    if (m.kind === 'wall' || m.kind === fieldMask) {
      add(m.center[0], m.center[1], m.halfSize[0] + 0.5, m.halfSize[1] + 0.5, m.rotationDeg);
    }
  }
  for (const pl of s.placements) {
    add(
      pl.position[0],
      pl.position[2],
      pl.footprint[0] * 0.5 + 0.6,
      pl.footprint[1] * 0.5 + 0.6,
      pl.facingDeg,
    );
    if (pl.doorThreshold) add(pl.doorThreshold[0], pl.doorThreshold[1], 1.5, 1.5, pl.facingDeg);
  }
};

const indexExclusions = (
  product: WorldProduct,
  extent: number,
): WorldSpatialBins<BoundedExclusion> => {
  const bins = new WorldSpatialBins<BoundedExclusion>(product.heightfield.chunkSize);
  const add = (cx: number, cz: number, halfW: number, halfD: number, facingDeg: number) => {
    const bounds = boundsAround(cx, cz, Math.hypot(halfW, halfD) + FLORA_PADDING_M);
    bins.add(clipToExtent(bounds, extent), { box: { cx, cz, halfW, halfD, facingDeg }, bounds });
  };
  for (const b of product.bridges) {
    const deg = (Math.atan2(b.direction[0], b.direction[1]) * 180) / Math.PI;
    add(b.position[0], b.position[2], b.width * 0.5 + 1, b.span * 0.5 + 1, deg);
  }
  for (const s of product.settlements) addSettlementExclusions(s, add);
  return bins;
};

const indexOpenings = (
  product: WorldProduct,
  extent: number,
): WorldSpatialBins<WorldCaveOpening> => {
  const bins = new WorldSpatialBins<WorldCaveOpening>(OPENING_TILE_M);
  for (const cave of product.caves) {
    for (const opening of cave.openings) {
      const [x, , z] = opening.position;
      const bounds = boundsAround(x, z, opening.radius + FLORA_PADDING_M + OPENING_BOUNDS_SLACK_M);
      bins.add(clipToExtent(bounds, extent), opening);
    }
  }
  return bins;
};

const getIndex = (product: WorldProduct): FloraIndex => {
  const cached = FLORA_INDEX.get(product);
  if (cached) return cached;
  // Only in-world chunks emit flora. The extra chunk covers edge rounding and flora probes.
  const extent = product.heightfield.size * 0.5 + product.heightfield.chunkSize;
  const index = {
    exclusions: indexExclusions(product, extent),
    openings: indexOpenings(product, extent),
  };
  FLORA_INDEX.set(product, index);
  return index;
};

interface ChunkFloraFeatures {
  readonly exclusions: readonly ExclusionBox[];
  readonly isNearOpening: (x: number, z: number) => boolean;
}

export const chunkFloraFeatures = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
): ChunkFloraFeatures => {
  const { exclusions, openings } = getIndex(product);
  const bounds = { minX: originX, maxX: originX + spanM, minZ: originZ, maxZ: originZ + spanM };
  return {
    exclusions: exclusions
      .query(bounds)
      .filter((entry) => overlaps(entry.bounds, bounds))
      .map((entry) => entry.box),
    isNearOpening: (x, z) =>
      openings
        .at(x, z)
        ?.some(
          ({ value }) =>
            Math.hypot(x - value.position[0], z - value.position[2]) <=
            value.radius + FLORA_PADDING_M,
        ) ?? false,
  };
};

export const insideAnyBox = (x: number, z: number, boxes: readonly ExclusionBox[]): boolean => {
  for (const box of boxes) {
    const [lx, lz] = placementLocalOffset(
      {
        position: [box.cx, 0, box.cz],
        facingDeg: box.facingDeg,
        footprint: [box.halfW * 2, box.halfD * 2],
      },
      x,
      z,
    );
    if (Math.abs(lx) <= box.halfW && Math.abs(lz) <= box.halfD) return true;
  }
  return false;
};
