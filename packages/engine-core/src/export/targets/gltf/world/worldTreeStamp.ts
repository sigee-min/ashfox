/**
 * Deterministic world tree stamping SSOT. Every placed tree stamps its compiled catalog variant
 * (`WorldProduct.trees`, one `role = tree` species import per family) block for block: bark logs
 * into `ChunkVoxelVolume`, cutout leaves into the chunk `ChunkLeafVolume`. The transform comes
 * from `planTreeStamp`, so each chunk that sees a straddling crown stamps identical blocks.
 *
 * - Grounded roots: every bark cell at or below the authored ground plane extends straight down
 *   until it meets solid ground, so slopes never show floating trunks or root buttresses.
 * - No overwrite: bark skips cells already holding architecture blocks or sub-voxels, and
 *   leaves soft-stamp into air only, so trees never carve or clip buildings, roads or lamps.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { WorldTreeVariant } from '../../../../compiler/world/treeVariant';
import {
  TREE_BARK_BLOCKS,
  TREE_LEAF_BLOCKS,
} from '../../../../compiler/structure/tiles/treeBlocks';
import type { LeafBlockSpecies } from '../../../../textures/procedural/leafBlockAtlas';
import { atlasTileIndex, isArchitectureAtlasLayer, resolveAnyTileLayer } from './worldAtlas';
import { worldBlockHash } from './worldBlockHash';
import { getLayerWorld, setVoxelLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';
import {
  createEmptyLeafVolume,
  hasSubVoxelLocal,
  setLeafWorld,
  type ChunkLeafVolume,
} from './worldLeafVolume';
import {
  markGroundOccupied,
  stampNaturalPropLeaves,
  stampNaturalPropSolid,
} from './worldNaturalProps';
import { getChunkBlockProps, type BlockPropEntry } from './worldTreeIndex';
import { placeTreeOffset, type TreeStampPlan } from './worldTreePlan';

export type { ChunkLeafVolume };

/** Deepest a grounded root column reaches down a slope looking for solid ground (blocks). */
const ROOT_REACH_BLOCKS = 6;
const CANOPY_LAYER = atlasTileIndex('moss');

/** Palette entry of a variant: a bark terrain layer, or a leaf species. */
type TreeBlockCode = { readonly bark: number } | { readonly leaf: LeafBlockSpecies };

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
    return { bark: resolveAnyTileLayer(BARK_SIDE.get(name) ?? 'oak_log_side') };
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

/** Places one bark voxel unless it falls outside `vol` or architecture/a sub-voxel owns it. */
const placeBark = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  layer: number,
): boolean => {
  const [cx, ly, cz] = localCell(vol, wx, wy, wz);
  if (ly < 0 || ly >= vol.height || cx < -1 || cx > vol.n || cz < -1 || cz > vol.n) return false;
  if (isArchitectureAtlasLayer(getLayerWorld(vol, wx, wy, wz))) return false;
  if (hasSubVoxelLocal(vol, cx, ly, cz)) return false;
  setVoxelLocal(vol, cx, ly, cz, layer);
  return true;
};

/** Extends a grounded root/trunk cell down through air until it meets solid ground. */
const groundRootColumn = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  layer: number,
) => {
  for (let d = 1; d <= ROOT_REACH_BLOCKS; d += 1) {
    if (getLayerWorld(vol, wx, wy - d, wz) >= 0) return;
    if (!placeBark(vol, wx, wy - d, wz, layer)) return;
  }
};

const stampTreeSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  plan: TreeStampPlan,
  scratch?: ChunkColumnScratch,
): void => {
  const codes = variantCodes(plan.variant);
  const { cells, trunk } = plan.variant;
  const baseY = e.groundY + plan.yEmbed;
  for (let i = 0; i < cells.length; i += 4) {
    const code = codes[cells[i + 3]!]!;
    if (!('bark' in code)) continue;
    const ly = cells[i + 1]!;
    const [dx, dz] = placeTreeOffset(plan, cells[i]!, cells[i + 2]!);
    const [wx, wy, wz] = [e.bx + dx, baseY + ly, e.bz + dz];
    if (placeBark(vol, wx, wy, wz, code.bark) && ly <= 0) {
      groundRootColumn(vol, wx, wy, wz, code.bark);
    }
  }
  for (let i = 0; i < trunk.length; i += 3) {
    const [dx, dz] = placeTreeOffset(plan, trunk[i]!, trunk[i + 1]!);
    markGroundOccupied(vol, scratch, e.bx + dx, e.bz + dz);
  }
};

const stampTreeLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  plan: TreeStampPlan,
): void => {
  const codes = variantCodes(plan.variant);
  const { cells } = plan.variant;
  const baseY = e.groundY + plan.yEmbed;
  for (let i = 0; i < cells.length; i += 4) {
    const code = codes[cells[i + 3]!]!;
    if (!('leaf' in code)) continue;
    const [dx, dz] = placeTreeOffset(plan, cells[i]!, cells[i + 2]!);
    setLeafWorld(vol, lv, e.bx + dx, baseY + cells[i + 1]!, e.bz + dz, code.leaf, e.groundY);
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
  const seed = product.source.terrain.seed;
  for (const e of entries) {
    if (e.tree) stampTreeSolid(vol, e, e.tree, scratch);
    else stampNaturalPropSolid(vol, e, worldBlockHash(e.bx, e.groundY, e.bz, seed + 131), scratch);
  }
  for (const e of entries) {
    if (e.tree) stampTreeLeaves(vol, lv, e, e.tree);
    else stampNaturalPropLeaves(vol, lv, e);
  }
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
