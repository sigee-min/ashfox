/**
 * Deterministic world block-structure stamping SSOT for catalog trees and natural props. Every
 * placed tree (`WorldProduct.trees`, one `role = tree` species import per family) and natural
 * prop (`WorldProduct.naturalProps`, one `role = prop` family import: boulders, fallen logs,
 * shrubs/hedges) stamps its compiled variant block for block: solids (bark, stone, logs) into
 * `ChunkVoxelVolume`, cutout leaves into the chunk `ChunkLeafVolume`. The transform comes from
 * `planTreeStamp` / `planNaturalStamp`, so each chunk that sees a straddling prop stamps
 * identical blocks.
 *
 * - Grounded roots: every solid cell at or below the authored ground plane (and, for natural
 *   props, the lowest solid cell of every column) extends straight down until it meets solid
 *   ground, so slopes never show floating trunks, logs or overhanging boulder rims.
 * - No overwrite: solids skip cells already holding architecture blocks or sub-voxels, and
 *   leaves soft-stamp into air only, so props never carve or clip buildings, roads or lamps.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { WorldTreeVariant } from '../../../../compiler/world/treeVariant';
import {
  TREE_BARK_BLOCKS,
  TREE_LEAF_BLOCKS,
} from '../../../../compiler/structure/tiles/treeBlocks';
import type { LeafBlockSpecies } from '../../../../textures/procedural/leafBlockAtlas';
import { describeBlockState } from '../../../../compiler/structure/tiles/blocks';
import { resolveDescriptorLayer } from './worldArchBlocks';
import { atlasTileIndex, isArchitectureAtlasLayer, resolveAnyTileLayer } from './worldAtlas';
import { getLayerWorld, setVoxelLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';
import {
  createEmptyLeafVolume,
  hasSubVoxelLocal,
  setLeafWorld,
  type ChunkLeafVolume,
} from './worldLeafVolume';
import { getChunkBlockProps, type BlockPropEntry } from './worldTreeIndex';
import { placeTreeOffset, type BlockStampPlan } from './worldTreePlan';

export type { ChunkLeafVolume };

/** Deepest a grounded root column reaches down a slope looking for solid ground (blocks). */
const ROOT_REACH_BLOCKS = 6;
const CANOPY_LAYER = atlasTileIndex('moss');

/** Palette entry of a variant: a solid terrain/architecture layer, or a leaf species. */
type TreeBlockCode = { readonly solid: number } | { readonly leaf: LeafBlockSpecies };

const BARK_SIDE: ReadonlyMap<string, string> = new Map(
  TREE_BARK_BLOCKS.map((b) => [b.name, b.side]),
);
const LEAF_SPECIES: ReadonlyMap<string, LeafBlockSpecies> = new Map(
  TREE_LEAF_BLOCKS.map((b) => [b.name, b.species]),
);
const CODE_CACHE = new WeakMap<WorldTreeVariant, readonly TreeBlockCode[]>();

const variantCodes = (variant: WorldTreeVariant): readonly TreeBlockCode[] => {
  const hit = CODE_CACHE.get(variant);
  if (hit) return hit;
  const codes = variant.palette.map((name): TreeBlockCode => {
    const leaf = LEAF_SPECIES.get(name);
    if (leaf) return { leaf };
    const bark = BARK_SIDE.get(name);
    if (bark) return { solid: resolveAnyTileLayer(bark) };
    return { solid: resolveDescriptorLayer(describeBlockState(name)) };
  });
  CODE_CACHE.set(variant, codes);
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
  if (!scratch || vol.stepM !== 1) return;
  const cx = wx - vol.originX;
  const cz = wz - vol.originZ;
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
): boolean => {
  if (!isInsideWorld(wx, wz, half)) return false;
  const [cx, ly, cz] = localCell(vol, wx, wy, wz);
  if (ly < 0 || ly >= vol.height || cx < -1 || cx > vol.n || cz < -1 || cz > vol.n) return false;
  if (isArchitectureAtlasLayer(getLayerWorld(vol, wx, wy, wz))) return false;
  if (hasSubVoxelLocal(vol, cx, ly, cz)) return false;
  setVoxelLocal(vol, cx, ly, cz, layer);
  return true;
};

/** Soft-stamps one leaf voxel into air unless it falls outside the world bounds. */
const placeLeaf = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  wx: number,
  wy: number,
  wz: number,
  species: LeafBlockSpecies,
  groundY: number,
  half: number,
): void => {
  if (!isInsideWorld(wx, wz, half)) return;
  setLeafWorld(vol, lv, wx, wy, wz, species, groundY);
};

/** Extends a grounded root/trunk cell down through air until it meets solid ground. */
const groundRootColumn = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  layer: number,
  half: number,
) => {
  for (let d = 1; d <= ROOT_REACH_BLOCKS; d += 1) {
    if (getLayerWorld(vol, wx, wy - d, wz) >= 0) return;
    if (!placeBark(vol, wx, wy - d, wz, layer, half)) return;
  }
};

const COLUMN_BASE_CACHE = new WeakMap<WorldTreeVariant, ReadonlySet<number>>();

/** Cell offsets of the lowest solid cell in every `(x, z)` column of a natural variant. */
const naturalColumnBases = (variant: WorldTreeVariant): ReadonlySet<number> => {
  const hit = COLUMN_BASE_CACHE.get(variant);
  if (hit) return hit;
  const codes = variantCodes(variant);
  const lowest = new Map<string, number>();
  const { cells } = variant;
  for (let i = 0; i < cells.length; i += 4) {
    if (!('solid' in codes[cells[i + 3]!]!)) continue;
    const key = `${cells[i]},${cells[i + 2]}`;
    const prev = lowest.get(key);
    if (prev === undefined || cells[i + 1]! < cells[prev + 1]!) lowest.set(key, i);
  }
  const bases = new Set(lowest.values());
  COLUMN_BASE_CACHE.set(variant, bases);
  return bases;
};

const stampBlockSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  plan: BlockStampPlan,
  half: number,
  scratch?: ChunkColumnScratch,
): void => {
  const codes = variantCodes(plan.variant);
  const { cells, trunk } = plan.variant;
  const baseY = e.groundY + plan.yEmbed;
  // Trees root cells on the ground plane; natural props also ground every column's base cell.
  const bases = e.tree ? null : naturalColumnBases(plan.variant);
  for (let i = 0; i < cells.length; i += 4) {
    const code = codes[cells[i + 3]!]!;
    if (!('solid' in code)) continue;
    const ly = cells[i + 1]!;
    const [dx, dz] = placeTreeOffset(plan, cells[i]!, cells[i + 2]!);
    const [wx, wy, wz] = [e.bx + dx, baseY + ly, e.bz + dz];
    if (placeBark(vol, wx, wy, wz, code.solid, half) && (ly <= 0 || bases?.has(i))) {
      groundRootColumn(vol, wx, wy, wz, code.solid, half);
    }
  }
  for (let i = 0; i < trunk.length; i += 3) {
    const [dx, dz] = placeTreeOffset(plan, trunk[i]!, trunk[i + 1]!);
    markGroundOccupied(vol, scratch, e.bx + dx, e.bz + dz);
  }
};

const stampBlockLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  plan: BlockStampPlan,
  half: number,
): void => {
  const codes = variantCodes(plan.variant);
  const { cells } = plan.variant;
  const baseY = e.groundY + plan.yEmbed;
  for (let i = 0; i < cells.length; i += 4) {
    const code = codes[cells[i + 3]!]!;
    if (!('leaf' in code)) continue;
    const [dx, dz] = placeTreeOffset(plan, cells[i]!, cells[i + 2]!);
    placeLeaf(vol, lv, e.bx + dx, baseY + cells[i + 1]!, e.bz + dz, code.leaf, e.groundY, half);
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
  const half = product.heightfield.size * 0.5;
  for (const e of entries) stampBlockSolid(vol, e, e.stamp, half, scratch);
  for (const e of entries) stampBlockLeaves(vol, lv, e, e.stamp, half);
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
    const [ax, , az] = localCell(vol, e.bx, topY, e.bz);
    for (let dz = -r; dz <= r && ly >= 0; dz += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        const [cx, cz] = [ax + dx, az + dz];
        if (dx * dx + dz * dz > r * r || cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n) continue;
        setVoxelLocal(vol, cx, ly, cz, CANOPY_LAYER);
      }
    }
  }
};
