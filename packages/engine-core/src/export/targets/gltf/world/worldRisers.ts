import type { WorldProduct } from '../../../../compiler/world/contract';
import type { WorldKitStamp } from '../../../../compiler/world/contractCivil';
import { placementBounds } from '../../../../compiler/world/footprint';
import type { WorldXzBounds } from '../../../../compiler/world/spatialBins';
import { stackedPlacements } from '../../../../compiler/world/village/towerStack';
import { TERRAIN_ATLAS_TILES, atlasTileIndex } from './worldAtlas';
import {
  architectureRegion,
  chunkRegion,
  intersectsWorldRegion,
  squareBounds,
} from './worldRegion';
import { collectMergedCaveAndBasementIntervals, type SolidInterval } from './worldSubCuts';
import { subterraneanIndex } from './worldSubIndex';
import { TERRAIN_SURFACE_STRATA } from './worldSurfaceTable';
import { getChunkBlockProps } from './worldTreeIndex';

/** Volume Y headroom (blocks) above a natural block prop's ground. */
const NATURAL_PROP_HEADROOM_M = 18;

export interface RiserDir {
  readonly dx: number;
  readonly dz: number;
  readonly axis: 'x' | 'z';
  readonly sign: 1 | -1;
}

export const RISER_DIRS: readonly RiserDir[] = [
  { dx: 1, dz: 0, axis: 'x', sign: 1 },
  { dx: -1, dz: 0, axis: 'x', sign: -1 },
  { dx: 0, dz: 1, axis: 'z', sign: 1 },
  { dx: 0, dz: -1, axis: 'z', sign: -1 },
];

/** Returns solid column Y intervals between `floor` and `top` after subtracting caves and basements. */
export const columnSolidIntervals = (
  product: WorldProduct,
  wx: number,
  wz: number,
  top: number,
  floor: number,
  stepM = 1,
): readonly SolidInterval[] => {
  const intervals: SolidInterval[] = [];
  let cursor = floor;
  for (const [lo, hi] of collectMergedCaveAndBasementIntervals(product, wx, wz, stepM)) {
    if (lo >= top - 0.5) break;
    if (hi <= lo + 0.5 || hi <= cursor) continue;
    if (cursor < lo) intervals.push([cursor, lo]);
    cursor = hi;
    if (cursor >= top) return intervals;
  }
  if (cursor < top) intervals.push([cursor, top]);
  return intervals;
};

/** Core cells round outwards; halo and horizon tops round down. */
export const columnLayerBounds = (
  [lo, hi]: SolidInterval,
  minY: number,
  stepY: number,
  floorTop: boolean,
): readonly [number, number] => [
  Math.floor((lo - minY) / stepY),
  (floorTop ? Math.floor : Math.ceil)((hi - minY) / stepY),
];

/** Top-tile `[topCap, midLayer, deepLayer]` atlas indices and fallback cliff tuple. */
export const STRATA_INDICES: readonly (readonly [number, number, number])[] =
  TERRAIN_ATLAS_TILES.map((tile) => {
    const s = TERRAIN_SURFACE_STRATA[tile];
    return [atlasTileIndex(s.topCap), atlasTileIndex(s.midLayer), atlasTileIndex(s.deepLayer)];
  });
export const FALLBACK_STRATA = STRATA_INDICES[atlasTileIndex('alpine_cliff')]!;

const supportedFloor = (y: number) => Math.floor(y) - 2;

const expandCaveSegRange = (
  seg: WorldProduct['caves'][number]['segments'][number],
  region: WorldXzBounds,
  range: [number, number],
): void => {
  const bounds = squareBounds(seg.center[0], seg.center[2], seg.radius + 6);
  if (!intersectsWorldRegion(region, bounds)) return;
  range[0] = Math.min(range[0], supportedFloor(seg.floorY));
  range[1] = Math.max(range[1], Math.ceil(seg.ceilingY) + 3);
};

const expandCaveRange = (product: WorldProduct, chunk: WorldXzBounds, range: [number, number]) => {
  if (!product.caves.length) return;
  const floor = subterraneanIndex(product).chamberFloorIn(chunk);
  range[0] = Math.min(range[0], supportedFloor(floor));
  for (const cave of product.caves) {
    for (const segment of cave.segments) expandCaveSegRange(segment, chunk, range);
  }
};

const expandPlacementYRange = (
  product: WorldProduct,
  p: WorldProduct['settlements'][number]['placements'][number] | WorldKitStamp,
  region: WorldXzBounds,
  range: [number, number],
): void => {
  for (const b of ('subterraneanVolumes' in p ? p.subterraneanVolumes : undefined) ?? []) {
    const bounds = placementBounds({
      position: [b.center[0], b.minY, b.center[1]],
      facingDeg: b.facingDeg,
      footprint: [2 * b.halfExtents[0], 2 * b.halfExtents[1]],
    });
    if (intersectsWorldRegion(region, bounds)) {
      range[0] = Math.min(range[0], supportedFloor(b.minY));
    }
  }
  if (!intersectsWorldRegion(region, placementBounds(p))) return;
  const st = product.structures?.[p.structure];
  const base = Math.floor(p.position[1]) + (st?.grid?.originY ?? 0);
  range[0] = Math.min(range[0], base - 2);
  range[1] = Math.max(range[1], base + (st?.size[1] ?? 16) + 2);
};

const expandSettlementYRange = (
  product: WorldProduct,
  s: WorldProduct['settlements'][number],
  region: WorldXzBounds,
  range: [number, number],
): void => {
  for (const p of stackedPlacements(s.placements)) {
    expandPlacementYRange(product, p, region, range);
  }
  for (const stamp of s.village?.fortification?.kit ?? []) {
    expandPlacementYRange(product, stamp, region, range);
  }
};

/** Expands `[minY, maxY]` bounds for caves, basements, civil blocks, and placed structures. */
export const expandVolumeWorldYRange = (
  product: WorldProduct,
  ox: number,
  oz: number,
  spanM: number,
  stepM: number,
  range: [number, number],
): void => {
  const chunk = chunkRegion(ox, oz, spanM, 0);
  expandCaveRange(product, chunk, range);
  for (const b of product.civilBlocks ?? []) {
    if (!intersectsWorldRegion(chunk, squareBounds(b.x, b.z, 4))) continue;
    range[0] = Math.min(range[0], b.y - 2);
    range[1] = Math.max(range[1], b.y + 3);
  }
  const region = architectureRegion(ox, oz, spanM, stepM);
  for (const s of product.settlements) expandSettlementYRange(product, s, region, range);
  for (const b of product.bridges) {
    for (const stamp of b.kit ?? []) expandPlacementYRange(product, stamp, region, range);
  }
  for (const prop of getChunkBlockProps(product, ox, oz)) {
    // Catalog trees reach their compiled variant top; natural props keep at least the fixed
    // headroom the coarse LOD super-voxel rows are aligned to.
    const { heightM } = prop.stamp.variant;
    const top = prop.tree ? heightM : Math.max(NATURAL_PROP_HEADROOM_M, heightM);
    range[0] = Math.min(range[0], prop.groundY - 4);
    range[1] = Math.max(range[1], prop.groundY + top);
  }
};
