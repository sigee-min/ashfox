/**
 * Block light of `_LIGHT_BAKE` (`a`): a 15-level occlusion-aware flood from emissive cells,
 * lanterns and world light descriptors, on a chunk-local typed-array window over the cells the
 * owner chunks within reach hold (`worldLightBake`), one block-light reach past the chunk halo.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import { WORLD_LIGHT_BAKE } from '../../../../../../../library/sdk/spec/worldManifest';
import type { WorldXzBounds } from '../../../../compiler/world/spatialBins';
import { hasLightEmittersIn } from './worldArchBlocks';
import type { ChunkVoxelVolume } from './worldChunkVolume';
import { chunkRegion } from './worldRegion';
import { caveSegmentHasLantern } from './worldVolDetail';
import { tileOf, tileSide, type OwnerNeighbourhood } from './worldRegionCache';

const LEVELS = WORLD_LIGHT_BAKE.blockLightLevels;

/** Block-light levels lost per cell at horizontal step `stepM` (one level per block). */
const blockDecay = (stepM: number): number => Math.max(1, Math.round(stepM));

/** Cells a block-light seed reaches at `stepM`. */
const blockReach = (stepM: number): number => Math.ceil(LEVELS / blockDecay(stepM));

/** Cells past the chunk core (one light reach beyond the halo). */
const blockPad = (stepM: number): number => blockReach(stepM) + 1;

/** Owner radius in chunks, covering the halo and every possible block-light path. */
export const blockOwnerRadius = (n: number, stepM: number): number =>
  Math.ceil(blockPad(stepM) / n);

/** Prepared owners and their aligned vertical offsets in the chunk frame. */
export interface BlockSources extends OwnerNeighbourhood {
  readonly tileDy: Int32Array;
}

/** Half-open chunk-frame box: core columns `x0..x1`, `z0..z1` and chunk layers `y0..y1`. */
interface CellBox {
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly z0: number;
  readonly z1: number;
}

/**
 * Block-light window: owner occupancy over `box`, every cell a seed's light can reach. Its cells
 * are `((z - z0) * sx + (x - x0)) * height + (ly - y0)`.
 */
interface BlockWindow {
  readonly box: CellBox;
  readonly sx: number;
  readonly sz: number;
  readonly height: number;
  /** `1` where light cannot pass: owner solids, below an owner's layers, or no owner. */
  readonly solid: Uint8Array;
  readonly level: Uint8Array;
}

/**
 * Reach box of `f`: every cell within block-light reach of the chunk halo, with layers from the
 * lowest owner layer to a reach above the highest, so every path a halo cell's light can take
 * lies inside it, with identical occupancy in every chunk's box.
 */
const reachBox = (f: BlockSources): CellBox => {
  const vol = f.vol;
  const reach = blockReach(vol.stepM);
  const pad = blockPad(vol.stepM);
  let [lo, hi] = [0, vol.height];
  f.tiles.forEach((o, t) => {
    if (!o) return;
    lo = Math.min(lo, -f.tileDy[t]!);
    hi = Math.max(hi, o.height - f.tileDy[t]!);
  });
  return {
    x0: -pad,
    x1: vol.n + pad,
    y0: lo,
    y1: hi + reach,
    z0: -pad,
    z1: vol.n + pad,
  };
};

/** True when chunk-frame cell `(gx, ly, gz)` lies in `box`. */
const inBox = (box: CellBox, gx: number, ly: number, gz: number): boolean =>
  gx >= box.x0 && gx < box.x1 && ly >= box.y0 && ly < box.y1 && gz >= box.z0 && gz < box.z1;

type SeedSink = (gx: number, ly: number, gz: number) => void;

/** Emitter cells and lantern sub-voxels in the core of owner tile `t` (`o`), in chunk frame. */
const ownerSeeds = (f: BlockSources, t: number, o: ChunkVoxelVolume, push: SeedSink): void => {
  const n = f.vol.n;
  const side = tileSide(f.radius);
  const [ox, oz, dy] = [
    ((t % side) - f.radius) * n,
    (Math.floor(t / side) - f.radius) * n,
    f.tileDy[t]!,
  ];
  for (const idx of o.lightEmitters) {
    const ly = idx % o.height;
    const col = (idx - ly) / o.height;
    const px = col % o.stride;
    const pz = (col - px) / o.stride;
    if (px >= 1 && px <= n && pz >= 1 && pz <= n) push(ox + px - 1, ly - dy, oz + pz - 1);
  }
  for (const sv of o.subVoxels) {
    const core = sv.x >= 0 && sv.x < n && sv.z >= 0 && sv.z < n;
    if (sv.kind === 'lantern' && core) push(ox + sv.x, sv.y - dy, oz + sv.z);
  }
};

/** Cells of the world night, interior and subterranean light descriptors, in chunk frame. */
const descriptorSeeds = (vol: ChunkVoxelVolume, product: WorldProduct, push: SeedSink): void => {
  const state = product.worldState;
  const lists = [state.nightLights, state.interiorLights ?? [], state.subterraneanLights ?? []];
  for (const list of lists) {
    for (const {
      position: [x, y, z],
    } of list) {
      const gx = Math.floor((x - vol.originX) / vol.stepM);
      const gz = Math.floor((z - vol.originZ) / vol.stepM);
      push(gx, Math.floor((y - vol.minY) / vol.stepY), gz);
    }
  }
};

/**
 * Block-light seeds in `box` as chunk-frame `gx, ly, gz` triples: emitter cells each owner's
 * stamps recorded in its core (`lightEmitters`), owner lantern sub-voxels, and world light
 * descriptors.
 */
const boxSeeds = (f: BlockSources, box: CellBox, product: WorldProduct): number[] => {
  const seeds: number[] = [];
  const push: SeedSink = (gx, ly, gz) => {
    if (inBox(box, gx, ly, gz)) seeds.push(gx, ly, gz);
  };
  f.tiles.forEach((o, t) => {
    if (o) ownerSeeds(f, t, o, push);
  });
  descriptorSeeds(f.vol, product, push);
  return seeds;
};

/**
 * The part of `box` within `reach` cells of some seed: light never travels further, and the
 * flood still stops at `box`'s faces, so flooding it lights exactly the cells flooding `box` does.
 */
const litBox = (box: CellBox, seeds: number[], reach: number): CellBox => {
  let [x0, y0, z0] = [Infinity, Infinity, Infinity];
  let [x1, y1, z1] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < seeds.length; i += 3) {
    const [gx, ly, gz] = [seeds[i]!, seeds[i + 1]!, seeds[i + 2]!];
    [x0, x1] = [Math.min(x0, gx), Math.max(x1, gx)];
    [y0, y1] = [Math.min(y0, ly), Math.max(y1, ly)];
    [z0, z1] = [Math.min(z0, gz), Math.max(z1, gz)];
  }
  return {
    x0: Math.max(box.x0, x0 - reach),
    x1: Math.min(box.x1, x1 + reach + 1),
    y0: Math.max(box.y0, y0 - reach),
    y1: Math.min(box.y1, y1 + reach + 1),
    z0: Math.max(box.z0, z0 - reach),
    z1: Math.min(box.z1, z1 + reach + 1),
  };
};

/** Copies one window column from its owner (`o`, owner column `(opx, opz)`, layer offset `dy`). */
const fillWindowColumn = (
  w: BlockWindow,
  base: number,
  o: ChunkVoxelVolume | null,
  opx: number,
  opz: number,
  dy: number,
): void => {
  if (!o) {
    w.solid.fill(1, base, base + w.height);
    return;
  }
  const col = (opz * o.stride + opx) * o.height;
  for (let wly = 0; wly < w.height; wly += 1) {
    const oly = wly + w.box.y0 + dy;
    w.solid[base + wly] = oly < 0 ? 1 : oly >= o.height ? 0 : o.layers[col + oly] !== 0 ? 1 : 0;
  }
};

/** Window over `box` with every column's occupancy read from its owner in `f`. */
const blockWindow = (f: BlockSources, box: CellBox): BlockWindow => {
  const n = f.vol.n;
  const side = tileSide(f.radius);
  const [sx, sz, height] = [box.x1 - box.x0, box.z1 - box.z0, box.y1 - box.y0];
  const cells = sx * sz * height;
  const w = {
    box,
    sx,
    sz,
    height,
    solid: new Uint8Array(cells),
    level: new Uint8Array(cells),
  };
  for (let wz = 0; wz < sz; wz += 1) {
    for (let wx = 0; wx < sx; wx += 1) {
      const [gx, gz] = [wx + box.x0, wz + box.z0];
      const [tx, tz] = [tileOf(gx, n, f.radius), tileOf(gz, n, f.radius)];
      const t = tz * side + tx;
      const [opx, opz] = [gx - (tx - f.radius) * n + 1, gz - (tz - f.radius) * n + 1];
      fillWindowColumn(w, (wz * sx + wx) * height, f.tiles[t]!, opx, opz, f.tileDy[t]!);
    }
  }
  return w;
};

/** Window cell of chunk-frame cell `(gx, ly, gz)` in `box`. */
const windowCell = (w: BlockWindow, gx: number, ly: number, gz: number): number =>
  ((gz - w.box.z0) * w.sx + (gx - w.box.x0)) * w.height + (ly - w.box.y0);

/** Breadth-first flood frontier: `queue[0..tail)` holds window cells in visit order. */
interface FloodQueue {
  readonly queue: Int32Array;
  tail: number;
}

/** Raises open cell `c` to `level` and enqueues it when that brightens it. */
const relax = (w: BlockWindow, q: FloodQueue, c: number, level: number): void => {
  if (w.solid[c] !== 0 || w.level[c]! >= level) return;
  w.level[c] = level;
  q.queue[q.tail] = c;
  q.tail += 1;
};

/** Relaxes the in-window face neighbours of window cell `idx` to `level`. */
const relaxNeighbours = (w: BlockWindow, q: FloodQueue, idx: number, level: number): void => {
  const h = w.height;
  const colStep = w.sx * h;
  const ly = idx % h;
  const col = (idx - ly) / h;
  const px = col % w.sx;
  const pz = (col - px) / w.sx;
  if (ly + 1 < h) relax(w, q, idx + 1, level);
  if (ly > 0) relax(w, q, idx - 1, level);
  if (px + 1 < w.sx) relax(w, q, idx + h, level);
  if (px > 0) relax(w, q, idx - h, level);
  if (pz + 1 < w.sz) relax(w, q, idx + colStep, level);
  if (pz > 0) relax(w, q, idx - colStep, level);
};

/** Floods `w.level` from `queue[0..seeds)` through open cells, losing `decay` levels per cell. */
const floodWindow = (w: BlockWindow, queue: Int32Array, seeds: number, decay: number): void => {
  const q: FloodQueue = { queue, tail: seeds };
  for (let head = 0; head < q.tail; head += 1) {
    const idx = queue[head]!;
    const level = w.level[idx]! - decay;
    if (level > 0) relaxNeighbours(w, q, idx, level);
  }
};

/**
 * Floods block light from every seed within reach of the chunk halo, losing `blockDecay` levels
 * per cell through air only, so a one-block wall stops it, and returns the levels of the chunk's
 * cells. Returns `null` when nothing in reach emits.
 */
export const floodBlockLight = (f: BlockSources, product: WorldProduct): Uint8Array | null => {
  const { vol } = f;
  const reach = reachBox(f);
  const seeds = boxSeeds(f, reach, product);
  if (seeds.length === 0) return null;
  const box = litBox(reach, seeds, blockReach(vol.stepM));
  const w = blockWindow(f, box);
  const queue = new Int32Array(w.level.length);
  let tail = 0;
  for (let i = 0; i < seeds.length; i += 3) {
    const c = windowCell(w, seeds[i]!, seeds[i + 1]!, seeds[i + 2]!);
    if (w.level[c] === LEVELS) continue;
    w.level[c] = LEVELS;
    queue[tail] = c;
    tail += 1;
  }
  floodWindow(w, queue, tail, blockDecay(vol.stepM));
  const block = new Uint8Array(vol.layers.length);
  const [y0, y1] = [Math.max(0, box.y0), Math.min(vol.height, box.y1)];
  if (y0 >= y1) return block;
  for (let gz = Math.max(-1, box.z0); gz < Math.min(vol.n + 1, box.z1); gz += 1) {
    for (let gx = Math.max(-1, box.x0); gx < Math.min(vol.n + 1, box.x1); gx += 1) {
      const from = windowCell(w, gx, y0, gz);
      const at = ((gz + 1) * vol.stride + gx + 1) * vol.height + y0;
      block.set(w.level.subarray(from, from + y1 - y0), at);
    }
  }
  return block;
};

const caveLanternsIn = (product: WorldProduct, b: WorldXzBounds): boolean =>
  product.caves.some((cave) =>
    cave.segments.some((seg, si) => {
      const [x, z] = [Math.round(seg.center[0]), Math.round(seg.center[2])];
      return (
        caveSegmentHasLantern(seg, si) && x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ
      );
    }),
  );

const lightsIn = (product: WorldProduct, b: WorldXzBounds): boolean => {
  const state = product.worldState;
  return [state.nightLights, state.interiorLights ?? [], state.subterraneanLights ?? []].some(
    (list) =>
      list.some(
        ({ position: [x, , z] }) => x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ,
      ),
  );
};

/**
 * True when a block-light seed may sit in `bounds`: a world light descriptor, a civil block or
 * structure stamp whose descriptor emits, or a cave segment that hangs a lantern.
 */
const lightSeedsNear = (product: WorldProduct, bounds: WorldXzBounds): boolean =>
  lightsIn(product, bounds) ||
  hasLightEmittersIn(product, bounds) ||
  caveLanternsIn(product, bounds);

/**
 * True when block light may reach the halo of the chunk at `(originX, originZ)` spanning `n`
 * cells of `stepM`: a seed lies within block-light reach of it.
 */
export const blockLightReaches = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
): boolean =>
  lightSeedsNear(product, chunkRegion(originX, originZ, n * stepM, blockPad(stepM) * stepM));
