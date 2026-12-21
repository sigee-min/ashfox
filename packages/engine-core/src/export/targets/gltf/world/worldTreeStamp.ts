import { visitPlacementColumns } from '../../../../compiler/world/placement';
import type { ColumnGrid } from '../../../../compiler/world/columnGrid';
/**
 * Deterministic world voxel tree and natural-prop block stamping into `ChunkVoxelVolume` and
 * `ChunkLeafVolume`. Living trees and natural props flow through the same canonical block grid,
 * chunk volume, greedy mesh, LOD, collision, lighting, and NBT paths.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { WorldTreeVariant } from '../../../../compiler/world/treeVariant';
import {
  voxelIndex,
  getLayerLocal,
  getLayerWorld,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';
import {
  createEmptyLeafVolume,
  hasSubVoxelLocal,
  setLeafWorld,
  type ChunkLeafVolume,
} from './worldLeafVolume';
import { getChunkBlockProps, type BlockPropEntry } from './worldTreeIndex';
import { placementPartBox } from '../../../../compiler/world/footprint';
import { stampCell } from '../../../../compiler/world/stampShape';

export type { ChunkLeafVolume };

/** Palette entry of a compiled tree or natural prop variant: a solid layer, or a leaf species. */
type TreeBlockCode = { readonly solid: string } | { readonly leaf: number };

type SurfaceTable = ChunkVoxelVolume['surface'];
const codeCache = new WeakMap<SurfaceTable, WeakMap<WorldTreeVariant, readonly TreeBlockCode[]>>();
const variantCodes = (
  surface: SurfaceTable,
  variant: WorldTreeVariant,
): readonly TreeBlockCode[] => {
  const cache = codeCache.get(surface) ?? new WeakMap<WorldTreeVariant, readonly TreeBlockCode[]>();
  codeCache.set(surface, cache);
  const hit = cache.get(variant);
  if (hit) return hit;
  const codes = variant.palette.map((name): TreeBlockCode => {
    const leaf = surface.leaves.codes.get(name);
    if (leaf) return { leaf };
    return { solid: name };
  });
  cache.set(variant, codes);
  return codes;
};

const localCell = (vol: ChunkVoxelVolume, wx: number, wy: number, wz: number) =>
  [
    Math.floor((wx - vol.originX) / vol.stepM),
    Math.floor((wy - vol.minY) / vol.stepY),
    Math.floor((wz - vol.originZ) / vol.stepM),
  ] as const;

/** Flags a ground column as occupied so flora and ground cover skip it. */
const markGroundOccupied = (
  vol: ChunkVoxelVolume,
  scratch: ChunkColumnScratch | undefined,
  wx: number,
  wz: number,
): void => {
  if (!scratch) return;
  const cx = Math.floor((wx - vol.originX) / vol.stepM);
  const cz = Math.floor((wz - vol.originZ) / vol.stepM);
  if (cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n) return;
  scratch.flags[cz * vol.n + cx] = (scratch.flags[cz * vol.n + cx]! | 8) & 0xff;
};

const isInsideWorld = (wx: number, wz: number, half: number): boolean =>
  wx >= -half && wx < half && wz >= -half && wz < half;

/** Places one solid voxel unless outside bounds or architecture/sub-voxel owns it. */
const placePropSolid = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  layer: number,
  half: number,
  axis: number,
): boolean => {
  if (!isInsideWorld(wx, wz, half)) return false;
  const [cx, ly, cz] = localCell(vol, wx, wy, wz);
  if (ly < 0 || ly >= vol.height || cx < -1 || cx > vol.n || cz < -1 || cz > vol.n) return false;
  if (vol.surfaceFlags[getLayerWorld(vol, wx, wy, wz)]?.architecture) return false;
  if (hasSubVoxelLocal(vol, cx, ly, cz)) return false;
  setVoxelLocal(vol, cx, ly, cz, layer);
  if (axis >= 0) vol.barkAxes.set(voxelIndex(vol, cx + 1, ly, cz + 1), axis);
  return true;
};

const placeLeaf = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  wx: number,
  wy: number,
  wz: number,
  species: number,
  groundY: number,
  half: number,
): void => {
  if (!isInsideWorld(wx, wz, half)) return;
  setLeafWorld(vol, lv, wx, wy, wz, species, groundY);
};

const stampBox = (entry: BlockPropEntry, i: number) =>
  placementPartBox(
    { position: [entry.x, entry.groundY, entry.z], facingDeg: 0 },
    stampCell(entry.stamp, i),
  );

const stampPropSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  grid: ColumnGrid,
  scratch?: ChunkColumnScratch,
): void => {
  const plan = e.stamp;
  const codes = variantCodes(vol.surface, plan.variant);
  const { cells } = plan.variant;
  for (let i = 0; i < cells.length; i += 4) {
    const code = codes[cells[i + 3]!]!;
    if (!('solid' in code)) continue;
    const grain = plan.variant.grain[cells[i + 3]!]!;
    const axis = grain >= 0 && plan.rotSteps % 2 ? 2 - grain : grain;
    visitPlacementColumns(grid, stampBox(e, i), (wx, wy, wz) => {
      const placed = placePropSolid(
        vol,
        wx,
        wy,
        wz,
        vol.surface.index(code.solid),
        grid.size / 2,
        axis,
      );
      if (placed && wy === e.groundY) markGroundOccupied(vol, scratch, wx, wz);
    });
  }
};

const stampPropLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  grid: ColumnGrid,
): void => {
  const plan = e.stamp;
  const codes = variantCodes(vol.surface, plan.variant);
  const { cells } = plan.variant;
  for (let i = 0; i < cells.length; i += 4) {
    const code = codes[cells[i + 3]!]!;
    if (!('leaf' in code)) continue;
    visitPlacementColumns(grid, stampBox(e, i), (wx, wy, wz) =>
      placeLeaf(vol, lv, wx, wy, wz, code.leaf, e.groundY, grid.size / 2),
    );
  }
};

/**
 * Stamps all catalog trees and natural block props into `vol` (solid bark/rock with log axes)
 * and `lv` (cutout leaf blocks, air-only so bark and authored solids always take priority).
 */
export const stampWorldTrees = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  scratch?: ChunkColumnScratch,
  stampSolids = true,
): ChunkLeafVolume => {
  const lv = createEmptyLeafVolume(vol);
  const entries = getChunkBlockProps(product, vol.originX, vol.originZ);
  if (entries.length === 0) return lv;

  if (stampSolids) {
    for (const e of entries) stampPropSolid(vol, e, product.heightfield, scratch);
  }
  for (const e of entries) stampPropLeaves(vol, lv, e, product.heightfield);
  return lv;
};

interface HorizonTreeCell {
  total: number;
  topLayer: number;
  topCount: number;
  layers?: Map<number, number>;
}

const TREE_NEIGHBORS: readonly (readonly [number, number, number])[] = [
  [0, -1, 0],
  [0, 1, 0],
  [-1, 0, 0],
  [1, 0, 0],
  [0, 0, -1],
  [0, 0, 1],
];

const addHorizonTreeVoxel = (
  bins: Map<number, HorizonTreeCell>,
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  layer: number,
): void => {
  const [cx, ly, cz] = localCell(vol, wx, wy, wz);
  if (cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n || ly < 0 || ly >= vol.height) return;
  const key = (cz * vol.n + cx) * vol.height + ly;
  const cur = bins.get(key);
  if (!cur) {
    bins.set(key, { total: 1, topLayer: layer, topCount: 1 });
    return;
  }
  cur.total += 1;
  if (!cur.layers) {
    if (cur.topLayer === layer) {
      cur.topCount += 1;
      return;
    }
    cur.layers = new Map([[cur.topLayer, cur.topCount]]);
  }
  const next = (cur.layers.get(layer) ?? 0) + 1;
  cur.layers.set(layer, next);
  if (next > cur.topCount) {
    cur.topCount = next;
    cur.topLayer = layer;
  }
};

const stampSupportedTreeCells = (
  vol: ChunkVoxelVolume,
  bins: ReadonlyMap<number, HorizonTreeCell>,
  minFill: number,
): void => {
  const candidates = new Map<number, number>();
  for (const [key, cell] of bins) {
    if (cell.total >= minFill) candidates.set(key, cell.topLayer);
  }
  if (candidates.size === 0) return;
  const queue: number[] = [];
  const reached = new Set<number>();
  for (const key of candidates.keys()) {
    const ly = key % vol.height;
    const xz = (key - ly) / vol.height;
    const cx = xz % vol.n;
    const cz = (xz - cx) / vol.n;
    if (ly === 0 || getLayerLocal(vol, cx, ly - 1, cz) >= 0) {
      reached.add(key);
      queue.push(key);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const key = queue[head]!;
    const ly = key % vol.height;
    const xz = (key - ly) / vol.height;
    const cx = xz % vol.n;
    const cz = (xz - cx) / vol.n;
    if (getLayerLocal(vol, cx, ly, cz) < 0) setVoxelLocal(vol, cx, ly, cz, candidates.get(key)!);
    for (const [dx, dy, dz] of TREE_NEIGHBORS) {
      const [nx, ny, nz] = [cx + dx, ly + dy, cz + dz];
      if (nx < 0 || nx >= vol.n || nz < 0 || nz >= vol.n || ny < 0 || ny >= vol.height) continue;
      const nKey = (nz * vol.n + nx) * vol.height + ny;
      if (!reached.has(nKey) && candidates.has(nKey)) {
        reached.add(nKey);
        queue.push(nKey);
      }
    }
  }
};

/** Horizon helper: projects real occupied tree cells into supported coarse core cells (no floating discs). */
export const stampHorizonTreeSilhouettes = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  const bins = new Map<number, HorizonTreeCell>();
  const spanM = vol.n * vol.stepM;
  const half = product.heightfield.size * 0.5;
  for (const e of getChunkBlockProps(product, vol.originX, vol.originZ)) {
    if (!e.tree) continue;
    const codes = variantCodes(vol.surface, e.stamp.variant);
    const { cells } = e.stamp.variant;
    for (let i = 0; i < cells.length; i += 4) {
      const code = codes[cells[i + 3]!]!;
      const layer =
        'leaf' in code ? vol.surface.leaves.slots[code.leaf - 1]! : vol.surface.index(code.solid);
      visitPlacementColumns(product.heightfield, stampBox(e, i), (wx, wy, wz) => {
        if (!isInsideWorld(wx, wz, half)) return;
        if (
          wx < vol.originX ||
          wx >= vol.originX + spanM ||
          wz < vol.originZ ||
          wz >= vol.originZ + spanM
        )
          return;
        addHorizonTreeVoxel(bins, vol, wx, wy, wz, layer);
      });
    }
  }
  // Require at least one coarse face's worth of real tree voxels so thin isolated crowns never float as cubes.
  const minFill = Math.max(1, vol.stepM * vol.stepY);
  stampSupportedTreeCells(vol, bins, minFill);
};
