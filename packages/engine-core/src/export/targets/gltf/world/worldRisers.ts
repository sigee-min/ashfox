import type { WorldProduct } from '../../../../compiler/world/contract';
import { stackedPlacements } from '../../../../compiler/world/village/towerStack';
import { TERRAIN_ATLAS_TILES, atlasTileIndex } from './worldAtlas';
import { collectMergedCaveAndBasementIntervals, type SolidInterval } from './worldSubCuts';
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

const subtractInterval = (spans: readonly SolidInterval[], cut: SolidInterval): SolidInterval[] => {
  const out: SolidInterval[] = [];
  for (const [lo, hi] of spans) {
    if (cut[1] <= lo || cut[0] >= hi) {
      out.push([lo, hi]);
      continue;
    }
    if (cut[0] > lo) out.push([lo, cut[0]]);
    if (cut[1] < hi) out.push([cut[1], hi]);
  }
  return out;
};

/** Returns solid column Y intervals between `floor` and `top` after subtracting caves and basements. */
export const columnSolidIntervals = (
  product: WorldProduct,
  wx: number,
  wz: number,
  top: number,
  floor: number,
  stepM = 1,
): readonly SolidInterval[] => {
  let intervals: readonly SolidInterval[] = [[floor, top]];
  const cuts = collectMergedCaveAndBasementIntervals(product, wx, wz, stepM);
  for (const cut of cuts) {
    if (cut[0] < top - 0.5 && cut[1] > cut[0] + 0.5) {
      intervals = subtractInterval(intervals, cut);
    }
  }
  return intervals;
};

/** Top-tile `[topCap, midLayer, deepLayer]` atlas indices and fallback cliff tuple. */
export const STRATA_INDICES: readonly (readonly [number, number, number])[] =
  TERRAIN_ATLAS_TILES.map((tile) => {
    const s = TERRAIN_SURFACE_STRATA[tile];
    return [atlasTileIndex(s.topCap), atlasTileIndex(s.midLayer), atlasTileIndex(s.deepLayer)];
  });
export const FALLBACK_STRATA = STRATA_INDICES[atlasTileIndex('alpine_cliff')]!;

const expandCaveSegRange = (
  seg: WorldProduct['caves'][number]['segments'][number],
  ox: number,
  oz: number,
  spanM: number,
  range: [number, number],
): void => {
  const r = seg.radius + 6;
  if (seg.center[0] + r < ox || seg.center[0] - r > ox + spanM) return;
  if (seg.center[2] + r < oz || seg.center[2] - r > oz + spanM) return;
  range[0] = Math.min(range[0], Math.floor(seg.floorY) - 2);
  range[1] = Math.max(range[1], Math.ceil(seg.ceilingY) + 3);
};

const expandSettlementYRange = (
  product: WorldProduct,
  s: WorldProduct['settlements'][number],
  range: [number, number],
): void => {
  for (const p of stackedPlacements(s.placements)) {
    for (const b of p.subterraneanVolumes ?? [])
      range[0] = Math.min(range[0], Math.floor(b.minY) - 2);
    const st = product.structures?.[p.structure];
    const base = Math.floor(p.position[1]) + (st?.grid?.originY ?? 0);
    range[0] = Math.min(range[0], base - 2);
    range[1] = Math.max(range[1], base + (st?.size[1] ?? 16) + 2);
  }
  for (const t of s.village?.fortification?.towers ?? []) {
    range[1] = Math.max(range[1], Math.ceil(t.topY) + 4);
  }
  for (const g of s.village?.fortification?.gatehouses ?? []) {
    range[1] = Math.max(range[1], Math.ceil(g.topY) + 4);
  }
};

/** Expands `[minY, maxY]` bounds for caves, basements, civil blocks, and placed structures. */
export const expandVolumeWorldYRange = (
  product: WorldProduct,
  ox: number,
  oz: number,
  spanM: number,
  range: [number, number],
): void => {
  const pad = 4;
  for (const c of product.caves) {
    for (const seg of c.segments) expandCaveSegRange(seg, ox, oz, spanM, range);
  }
  for (const b of product.civilBlocks ?? []) {
    if (b.x < ox - pad || b.x > ox + spanM + pad || b.z < oz - pad || b.z > oz + spanM + pad) {
      continue;
    }
    range[0] = Math.min(range[0], b.y - 2);
    range[1] = Math.max(range[1], b.y + 3);
  }
  for (const s of product.settlements) expandSettlementYRange(product, s, range);
  for (const prop of getChunkBlockProps(product, ox, oz)) {
    // Catalog trees reach their compiled variant top; natural props keep the fixed headroom
    // the coarse LOD super-voxel rows are aligned to.
    const top = prop.tree ? prop.tree.variant.heightM : NATURAL_PROP_HEADROOM_M;
    range[0] = Math.min(range[0], prop.groundY - 4);
    range[1] = Math.max(range[1], prop.groundY + top);
  }
};
