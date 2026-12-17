import type { Growth } from '../../../../compiler/world/flora';
import type { WorldProduct, WorldScatterInstance } from '../../../../compiler/world/contract';
import { resolveNaturalPropAsset } from '../../../../compiler/world/flora';
import { isTreeAsset } from '../../../../compiler/world/flora';
import { treeChunkMarginM } from '../../../../compiler/world/flora';
import { planBlockStamp } from '../../../../compiler/world/placement';
import { type BlockStampPlan, type TreeStampPlan } from '../../../../compiler/world/flora';

export interface BlockPropEntry {
  readonly asset: string;
  /** Resolved block-structure stamp of a catalog tree or natural prop. */
  readonly stamp: BlockStampPlan;
  /** The same plan when the entry is a catalog tree; `null` for every natural prop. */
  readonly tree: TreeStampPlan | null;
  readonly x: number;
  readonly groundY: number;
  readonly z: number;
}

interface WorldScatterChunkIndex {
  readonly chunkSize: number;
  readonly half: number;
  readonly byChunkWithMargin: ReadonlyMap<string, readonly BlockPropEntry[]>;
  readonly exactScattersByChunk: ReadonlyMap<string, readonly WorldScatterInstance[]>;
  readonly treeCentersByChunk: ReadonlyMap<string, readonly (readonly [number, number])[]>;
}

const INDEX_CACHE = new WeakMap<WorldProduct, WorldScatterChunkIndex>();

/** Returns true when `asset` is fused directly into `ChunkVoxelVolume` / `ChunkLeafVolume`. */
export const isBlockStampedAsset = (growth: Growth, asset: string): boolean =>
  isTreeAsset(growth, asset) || resolveNaturalPropAsset(growth, asset) !== null;

const pushMapList = <T>(map: Map<string, T[]>, key: string, item: T): void => {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
};

interface IndexBuild {
  readonly product: WorldProduct;
  readonly margin: number;
  readonly half: number;
  readonly chunkSize: number;
  readonly chunksPerAxis: number;
  readonly byChunkWithMargin: Map<string, BlockPropEntry[]>;
  readonly treeCentersByChunk: Map<string, (readonly [number, number])[]>;
}

/** Pushes `item` into every chunk whose XZ square lies within `pad` of `[x0, x1] x [z0, z1]`. */
const insertAcrossChunks = <T>(
  b: IndexBuild,
  map: Map<string, T[]>,
  item: T,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
): void => {
  const lo = (v: number) => Math.max(0, Math.floor((v + b.half) / b.chunkSize));
  const hi = (v: number) => Math.min(b.chunksPerAxis - 1, Math.floor((v + b.half) / b.chunkSize));
  for (let cz = lo(z0); cz <= hi(z1); cz += 1) {
    for (let cx = lo(x0); cx <= hi(x1); cx += 1) pushMapList(map, `${cx}:${cz}`, item);
  }
};

/** Understory shade reach (m) of a block prop centre for ground flora. */
const TREE_CENTER_PAD_M = 6;

const indexBlockPlacement = (
  b: IndexBuild,
  asset: string,
  pos: readonly [number, number, number],
  rotationY: number,
  treeDesign?: string,
): void => {
  const entry = planBlockStamp(b.product, asset, pos, rotationY, b.product.heightfield, treeDesign);
  if (!entry) return;
  const m = b.margin;
  insertAcrossChunks(
    b,
    b.byChunkWithMargin,
    entry,
    entry.x - m,
    entry.x + m,
    entry.z - m,
    entry.z + m,
  );
  const [wx, wz] = [pos[0], pos[2]];
  const pad = TREE_CENTER_PAD_M;
  const pt: readonly [number, number] = [wx, wz];
  insertAcrossChunks(b, b.treeCentersByChunk, pt, wx - pad, wx + pad, wz - pad, wz + pad);
};

const buildWorldScatterIndex = (product: WorldProduct): WorldScatterChunkIndex => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const { chunkSize, chunksPerAxis } = hf;
  const b: IndexBuild = {
    product,
    margin: treeChunkMarginM(product),
    half,
    chunkSize,
    chunksPerAxis,
    byChunkWithMargin: new Map(),
    treeCentersByChunk: new Map(),
  };
  const exactScattersByChunk = new Map<string, WorldScatterInstance[]>();
  for (const s of product.scatters) {
    const cx = Math.floor((s.position[0] + half) / chunkSize);
    const cz = Math.floor((s.position[2] + half) / chunkSize);
    pushMapList(exactScattersByChunk, `${cx}:${cz}`, s);
    indexBlockPlacement(b, s.asset, s.position, s.rotationY);
  }
  for (const p of product.pois) {
    indexBlockPlacement(b, p.asset, p.position, (p.facingDeg * Math.PI) / 180, p.treeDesign);
  }
  for (const st of product.settlements) {
    for (const vp of st.village?.props ?? []) {
      indexBlockPlacement(b, vp.asset, vp.position, (vp.facingDeg * Math.PI) / 180);
    }
  }
  return {
    chunkSize,
    half,
    byChunkWithMargin: b.byChunkWithMargin,
    exactScattersByChunk,
    treeCentersByChunk: b.treeCentersByChunk,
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

/** O(1) lookup of all block-stamped trees/shrubs/boulders/logs reaching chunk `[ox, oz]`. */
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
