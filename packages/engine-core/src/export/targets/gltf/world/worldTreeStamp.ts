import { visitPlacementColumns } from '../../../../compiler/world/placement';
import type { ColumnGrid } from '../../../../compiler/world/columnGrid';
/**
 * Deterministic world block-structure stamping SSOT for catalog trees and natural props. Every
 * placed tree (`WorldProduct.trees`, one `role = tree` species import per family) and natural
 * prop (`WorldProduct.naturalProps`, one `role = prop` family import: boulders, fallen logs,
 * shrubs/hedges) stamps its compiled variant block for block: solids (bark, stone, logs) into
 * `ChunkVoxelVolume`, cutout leaves into the chunk `ChunkLeafVolume`. The transform comes from
 * `planTreeStamp` / `planNaturalStamp`, so each chunk that sees a straddling prop stamps
 * identical blocks.
 *
 * - The compiler owns root contact. Only authored cells are emitted.
 * - No overwrite: solids skip cells already holding architecture blocks or sub-voxels, and
 *   leaves soft-stamp into air only, so props never carve or clip buildings, roads or lamps.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { WorldTreeVariant } from '../../../../compiler/world/treeVariant';
import { TREE_BARK_BLOCKS } from '../../../../compiler/structure/tiles/treeBlocks';
import { describeBlockState } from '../../../../compiler/structure/tiles/blocks';
import { descriptorTile } from './worldArchBlocks';

import {
  voxelIndex,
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

/** Palette entry of a variant: a solid terrain/architecture layer, or a leaf species. */
type TreeBlockCode = { readonly solid: string } | { readonly leaf: number };

const BARK_SIDE: ReadonlyMap<string, string> = new Map(
  TREE_BARK_BLOCKS.map((b) => [b.name, b.side]),
);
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
    const solid = BARK_SIDE.get(name) ?? descriptorTile(describeBlockState(name));
    const code = surface.leaves.codes.get(solid);
    return code ? { leaf: code } : { solid };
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

/** Places one solid voxel unless it falls outside the world or `vol`, or architecture/a sub-voxel owns it. */
const placeBark = (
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

/** Soft-stamps one leaf voxel into air unless it falls outside the world bounds. */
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

const stampBlockSolid = (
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
      const placed = placeBark(vol, wx, wy, wz, vol.surface.index(code.solid), grid.size / 2, axis);
      if (placed && wy === e.groundY) markGroundOccupied(vol, scratch, wx, wz);
    });
  }
};

const stampBlockLeaves = (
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
 * Stamps every catalog tree and natural prop reaching `vol` (all solids first, then all leaves,
 * so foliage only ever fills air left by every trunk) and returns the chunk's leaf volume.
 */
export const stampWorldTrees = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  scratch?: ChunkColumnScratch,
): ChunkLeafVolume => {
  const lv = createEmptyLeafVolume(vol);
  const entries = getChunkBlockProps(product, vol.originX, vol.originZ);
  if (entries.length === 0) return lv;

  for (const e of entries) stampBlockSolid(vol, e, product.heightfield, scratch);
  for (const e of entries) stampBlockLeaves(vol, lv, e, product.heightfield);
  return lv;
};

/** Horizon helper: one coarse canopy disc per tree at its true variant height and crown width. */
export const stampHorizonTreeSilhouettes = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  for (const e of getChunkBlockProps(product, vol.originX, vol.originZ)) {
    if (!e.tree) continue;
    const { heightM, maxRadius } = e.tree.variant;
    const topY = e.groundY + e.tree.yEmbed + heightM - 1;
    const ly = Math.min(vol.height - 1, Math.floor((topY - vol.minY) / vol.stepY));
    const r = Math.floor(maxRadius / vol.stepM);
    const [ax, , az] = localCell(vol, e.x, topY, e.z);
    for (let dz = -r; dz <= r && ly >= 0; dz += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        const [cx, cz] = [ax + dx, az + dz];
        if (dx * dx + dz * dz > r * r || cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n) continue;
        setVoxelLocal(vol, cx, ly, cz, vol.surface.index('moss'));
      }
    }
  }
};
