import type { WorldProduct, WorldScatterInstance } from '../../../../compiler/world/contract';
import { isWorldPropAsset } from '../../../../compiler/world/village';
import { classifyPropAsset, type PropVariant } from './worldPropShapes';

const TREE_CHUNK_MARGIN_M = 8;

/** How a broadleaf was grown: left wild, kept for generations on a green, or pruned for fruit. */
type TreeHabit = 'wild' | 'grand' | 'fruit';

const treeHabitOf = (asset: string): TreeHabit => {
  if (asset.startsWith('grand_')) return 'grand';
  return /apple|pear|cherry|plum/.test(asset) ? 'fruit' : 'wild';
};

export interface BlockPropEntry {
  readonly asset: string;
  readonly habit: TreeHabit;
  readonly variant: PropVariant;
  readonly berries: boolean;
  readonly isDesertRock: boolean;
  readonly bx: number;
  readonly groundY: number;
  readonly bz: number;
  readonly rotSteps: 0 | 1 | 2 | 3;
}

interface WorldScatterChunkIndex {
  readonly chunkSize: number;
  readonly half: number;
  readonly byChunkWithMargin: ReadonlyMap<string, readonly BlockPropEntry[]>;
  readonly exactScattersByChunk: ReadonlyMap<string, readonly WorldScatterInstance[]>;
  readonly treeCentersByChunk: ReadonlyMap<string, readonly (readonly [number, number])[]>;
}

const INDEX_CACHE = new WeakMap<WorldProduct, WorldScatterChunkIndex>();

const isBlockStampedVariant = (variant: PropVariant): boolean => variant !== 'marker';

/** Returns true when `asset` is fused directly into `ChunkVoxelVolume` / `ChunkLeafVolume`. */
export const isBlockStampedAsset = (asset: string): boolean =>
  !isWorldPropAsset(asset) && isBlockStampedVariant(classifyPropAsset(asset).variant);

const toRotSteps = (rotationY: number): 0 | 1 | 2 | 3 => {
  const s = ((Math.round(rotationY / (Math.PI * 0.5)) % 4) + 4) % 4;
  return s === 1 ? 1 : s === 2 ? 2 : s === 3 ? 3 : 0;
};

const toBlockPropEntry = (
  asset: string,
  pos: readonly [number, number, number],
  rotationY: number,
): BlockPropEntry | null => {
  if (!isBlockStampedAsset(asset)) return null;
  const cls = classifyPropAsset(asset);
  return {
    asset,
    habit: treeHabitOf(asset),
    variant: cls.variant,
    berries: cls.berries,
    isDesertRock: cls.variant === 'rock' && /sand|desert|canyon/i.test(asset),
    bx: Math.floor(pos[0]),
    groundY: Math.round(pos[1]),
    bz: Math.floor(pos[2]),
    rotSteps: toRotSteps(rotationY),
  };
};

const pushMapList = <T>(map: Map<string, T[]>, key: string, item: T): void => {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
};

const insertEntryAcrossChunks = (
  entry: BlockPropEntry,
  half: number,
  chunkSize: number,
  chunksPerAxis: number,
  byChunkWithMargin: Map<string, BlockPropEntry[]>,
): void => {
  const cx0 = Math.max(0, Math.floor((entry.bx - TREE_CHUNK_MARGIN_M + half) / chunkSize));
  const cx1 = Math.min(
    chunksPerAxis - 1,
    Math.floor((entry.bx + 1 + TREE_CHUNK_MARGIN_M + half) / chunkSize),
  );
  const cz0 = Math.max(0, Math.floor((entry.bz - TREE_CHUNK_MARGIN_M + half) / chunkSize));
  const cz1 = Math.min(
    chunksPerAxis - 1,
    Math.floor((entry.bz + 1 + TREE_CHUNK_MARGIN_M + half) / chunkSize),
  );
  for (let cz = cz0; cz <= cz1; cz += 1) {
    for (let cx = cx0; cx <= cx1; cx += 1) {
      pushMapList(byChunkWithMargin, `${cx}:${cz}`, entry);
    }
  }
};

const insertTreeCenterAcrossChunks = (
  wx: number,
  wz: number,
  half: number,
  chunkSize: number,
  chunksPerAxis: number,
  centers: Map<string, (readonly [number, number])[]>,
): void => {
  const pad = 6;
  const cx0 = Math.max(0, Math.floor((wx - pad + half) / chunkSize));
  const cx1 = Math.min(chunksPerAxis - 1, Math.floor((wx + pad + half) / chunkSize));
  const cz0 = Math.max(0, Math.floor((wz - pad + half) / chunkSize));
  const cz1 = Math.min(chunksPerAxis - 1, Math.floor((wz + pad + half) / chunkSize));
  const pt: readonly [number, number] = [wx, wz];
  for (let cz = cz0; cz <= cz1; cz += 1) {
    for (let cx = cx0; cx <= cx1; cx += 1) pushMapList(centers, `${cx}:${cz}`, pt);
  }
};

const indexBlockPlacement = (
  asset: string,
  pos: readonly [number, number, number],
  rotationY: number,
  half: number,
  chunkSize: number,
  chunksPerAxis: number,
  byChunkWithMargin: Map<string, BlockPropEntry[]>,
  treeCentersByChunk: Map<string, (readonly [number, number])[]>,
): void => {
  const entry = toBlockPropEntry(asset, pos, rotationY);
  if (!entry) return;
  insertEntryAcrossChunks(entry, half, chunkSize, chunksPerAxis, byChunkWithMargin);
  insertTreeCenterAcrossChunks(pos[0], pos[2], half, chunkSize, chunksPerAxis, treeCentersByChunk);
};

const buildWorldScatterIndex = (product: WorldProduct): WorldScatterChunkIndex => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const { chunkSize, chunksPerAxis } = hf;
  const byChunkWithMargin = new Map<string, BlockPropEntry[]>();
  const exactScattersByChunk = new Map<string, WorldScatterInstance[]>();
  const treeCentersByChunk = new Map<string, (readonly [number, number])[]>();
  for (const s of product.scatters) {
    const cx = Math.floor((s.position[0] + half) / chunkSize);
    const cz = Math.floor((s.position[2] + half) / chunkSize);
    pushMapList(exactScattersByChunk, `${cx}:${cz}`, s);
    indexBlockPlacement(
      s.asset,
      s.position,
      s.rotationY,
      half,
      chunkSize,
      chunksPerAxis,
      byChunkWithMargin,
      treeCentersByChunk,
    );
  }
  for (const p of product.pois) {
    indexBlockPlacement(
      p.asset,
      p.position,
      (p.facingDeg * Math.PI) / 180,
      half,
      chunkSize,
      chunksPerAxis,
      byChunkWithMargin,
      treeCentersByChunk,
    );
  }
  for (const st of product.settlements) {
    for (const vp of st.village?.props ?? []) {
      indexBlockPlacement(
        vp.asset,
        vp.position,
        (vp.facingDeg * Math.PI) / 180,
        half,
        chunkSize,
        chunksPerAxis,
        byChunkWithMargin,
        treeCentersByChunk,
      );
    }
  }
  return {
    chunkSize,
    half,
    byChunkWithMargin,
    exactScattersByChunk,
    treeCentersByChunk,
  };
};

const getScatterIndex = (product: WorldProduct): WorldScatterChunkIndex => {
  const hit = INDEX_CACHE.get(product);
  if (hit) return hit;
  const built = buildWorldScatterIndex(product);
  INDEX_CACHE.set(product, built);
  return built;
};

const chunkCoordsForOrigin = (
  idx: WorldScatterChunkIndex,
  originX: number,
  originZ: number,
): readonly [number, number] => [
  Math.round((originX + idx.half) / idx.chunkSize),
  Math.round((originZ + idx.half) / idx.chunkSize),
];

const EMPTY_BLOCK_PROPS: readonly BlockPropEntry[] = [];
const EMPTY_SCATTERS: readonly WorldScatterInstance[] = [];
const EMPTY_CENTERS: readonly (readonly [number, number])[] = [];

/** O(1) lookup of all block-stamped trees/shrubs/boulders/logs overlapping chunk `[ox, oz]` (±8m). */
export const getChunkBlockProps = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): readonly BlockPropEntry[] => {
  const idx = getScatterIndex(product);
  const [cx, cz] = chunkCoordsForOrigin(idx, originX, originZ);
  return idx.byChunkWithMargin.get(`${cx}:${cz}`) ?? EMPTY_BLOCK_PROPS;
};

/** O(1) lookup of scatter instances whose center falls inside chunk `[ox, oz]`. */
export const getExactChunkScatters = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): readonly WorldScatterInstance[] => {
  const idx = getScatterIndex(product);
  const [cx, cz] = chunkCoordsForOrigin(idx, originX, originZ);
  return idx.exactScattersByChunk.get(`${cx}:${cz}`) ?? EMPTY_SCATTERS;
};

/** O(1) lookup of tree centers within ±6m of chunk `[ox, oz]` for understory shade flora. */
export const getChunkTreeCentersIndexed = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): readonly (readonly [number, number])[] => {
  const idx = getScatterIndex(product);
  const [cx, cz] = chunkCoordsForOrigin(idx, originX, originZ);
  return idx.treeCentersByChunk.get(`${cx}:${cz}`) ?? EMPTY_CENTERS;
};
