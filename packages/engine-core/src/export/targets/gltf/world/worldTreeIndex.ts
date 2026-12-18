import type { Growth } from '../../../../compiler/world/growth';
import type {
  WorldHeightfield,
  WorldProduct,
  WorldScatterInstance,
} from '../../../../compiler/world/contract';
import { resolveNaturalPropAsset } from '../../../../compiler/world/naturalCatalog';
import { isTreeAsset } from '../../../../compiler/world/treeCatalog';
import { planBlockStamp, treeChunkMarginM } from '../../../../compiler/world/worldTreePlan';
import { type BlockStampPlan, type TreeStampPlan } from '../../../../compiler/world/treeStamp';

export type PlacedWorldProp = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
> & {
  readonly treeDesign?: string;
  readonly scaleVec?: readonly [number, number, number];
  readonly paints?: readonly string[];
  readonly mountTop?: number;
  readonly riseY?: number;
};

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
  readonly chunksPerAxis: number;
  readonly half: number;
  readonly byChunkWithMargin: ReadonlyMap<string, readonly BlockPropEntry[]>;
  readonly exactScattersByChunk: ReadonlyMap<string, readonly WorldScatterInstance[]>;
  readonly treeCentersByChunk: ReadonlyMap<string, readonly (readonly [number, number])[]>;
  readonly poisByChunk: ReadonlyMap<number, readonly PlacedWorldProp[]>;
  readonly villageByChunk: ReadonlyMap<number, readonly PlacedWorldProp[]>;
}

const INDEX_CACHE = new WeakMap<WorldProduct, WorldScatterChunkIndex>();

/** Returns true when `asset` is fused directly into `ChunkVoxelVolume` / `ChunkLeafVolume`. */
export const isBlockStampedAsset = (growth: Growth, asset: string): boolean =>
  isTreeAsset(growth, asset) || resolveNaturalPropAsset(growth, asset) !== null;

const pushMapList = <K, T>(map: Map<K, T[]>, key: K, item: T): void => {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
};

export const placedStandingPose = (p: {
  readonly treeDesign?: string;
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
  readonly stretchX?: number;
  readonly riseY?: number;
}): PlacedWorldProp => ({
  asset: p.asset,
  ...(p.treeDesign ? { treeDesign: p.treeDesign } : {}),
  position: p.position,
  rotationY: (p.facingDeg * Math.PI) / 180,
  scale: p.scale,
  ...(p.stretchX ? { scaleVec: [p.scale * p.stretchX, p.scale, p.scale] as const } : {}),
  ...(p.riseY ? { riseY: p.riseY } : {}),
});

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

const chunksContaining = (point: number, hf: WorldHeightfield): readonly number[] => {
  const half = hf.size * 0.5;
  const approx = Math.floor((point + half) / hf.chunkSize);
  const matches: number[] = [];
  for (
    let chunk = Math.max(0, approx - 1);
    chunk <= Math.min(hf.chunksPerAxis - 1, approx + 1);
    chunk += 1
  ) {
    const origin = -half + chunk * hf.chunkSize;
    if (point >= origin && point < origin + hf.chunkSize) matches.push(chunk);
  }
  return matches;
};

const addStandingProp = (
  groups: Map<number, PlacedWorldProp[]>,
  hf: WorldHeightfield,
  prop: PlacedWorldProp,
): void => {
  const [x, , z] = prop.position;
  for (const cz of chunksContaining(z, hf)) {
    for (const cx of chunksContaining(x, hf)) {
      pushMapList(groups, cz * hf.chunksPerAxis + cx, prop);
    }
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
  insertAcrossChunks(b, b.treeCentersByChunk, [wx, wz], wx - pad, wx + pad, wz - pad, wz + pad);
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
  const poisByChunk = new Map<number, PlacedWorldProp[]>();
  const villageByChunk = new Map<number, PlacedWorldProp[]>();
  for (const s of product.scatters) {
    const cx = Math.floor((s.position[0] + half) / chunkSize);
    const cz = Math.floor((s.position[2] + half) / chunkSize);
    pushMapList(exactScattersByChunk, `${cx}:${cz}`, s);
    indexBlockPlacement(b, s.asset, s.position, s.rotationY);
  }
  for (const p of product.pois) {
    const posed = placedStandingPose(p);
    addStandingProp(poisByChunk, hf, posed);
    indexBlockPlacement(b, p.asset, p.position, posed.rotationY, p.treeDesign);
  }
  for (const st of product.settlements) {
    for (const vp of st.village?.props ?? []) {
      const posed = placedStandingPose(vp);
      addStandingProp(villageByChunk, hf, posed);
      indexBlockPlacement(b, vp.asset, vp.position, posed.rotationY);
    }
  }
  return {
    chunkSize,
    chunksPerAxis,
    half,
    byChunkWithMargin: b.byChunkWithMargin,
    exactScattersByChunk,
    treeCentersByChunk: b.treeCentersByChunk,
    poisByChunk,
    villageByChunk,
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
const EMPTY_STANDING: readonly PlacedWorldProp[] = [];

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

/** O(1) lookup of authored POI and settlement props standing inside chunk `(cx, cz)`. */
export const chunkStandingProps = (product: WorldProduct, cx: number, cz: number) => {
  const idx = getScatterIndex(product);
  if (cx < 0 || cz < 0 || cx >= idx.chunksPerAxis || cz >= idx.chunksPerAxis) {
    return { pois: EMPTY_STANDING, village: EMPTY_STANDING };
  }
  const key = cz * idx.chunksPerAxis + cx;
  return {
    pois: idx.poisByChunk.get(key) ?? EMPTY_STANDING,
    village: idx.villageByChunk.get(key) ?? EMPTY_STANDING,
  };
};
