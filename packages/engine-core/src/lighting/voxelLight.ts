import { WORLD_LIGHT_BAKE } from '../../../../packages/library/sdk/spec/worldManifest';

const LEVELS = WORLD_LIGHT_BAKE.blockLightLevels;

/** Block-light levels lost per cell at horizontal step `stepM` (one level per block). */
const blockDecay = (stepM: number): number => Math.max(1, Math.round(stepM));

/** A cell value that stops all light; any other stops it only at the faces set in it. */
export const LIGHT_SOLID = 1;

/** The bit of one face of a cell: the low or the high side along axis 0, 1 or 2 (X, Y, Z). */
export const lightFace = (axis: number, high: number): number => 2 << (2 * axis + high);

const [WEST, EAST, DOWN, UP, NORTH, SOUTH] = [0, 1, 2, 3, 4, 5].map((at) =>
  lightFace(at >> 1, at & 1),
) as [number, number, number, number, number, number];

/** Cells a block-light seed reaches at `stepM`. */
export const blockReach = (stepM: number): number => Math.ceil(LEVELS / blockDecay(stepM));

/** Half-open chunk-frame box: core columns `x0..x1`, `z0..z1` and chunk layers `y0..y1`. */
export interface CellBox {
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly z0: number;
  readonly z1: number;
}

/**
 * Block-light window: occupancy, every cell a seed's light can reach. Its cells
 * are `((z - z0) * sx + (x - x0)) * height + (ly - y0)`.
 */
interface BlockWindow {
  readonly sx: number;
  readonly sz: number;
  readonly height: number;
  /** Per cell `LIGHT_SOLID` or the `lightFace` bits light cannot cross. */
  readonly closed: ArrayLike<number>;
  readonly level: Uint8Array;
}

/**
 * The part of `box` within `reach` cells of some seed: light never travels further, and the
 * flood still stops at `box`'s faces, so flooding it lights exactly the cells flooding `box` does.
 */
export const litBox = (box: CellBox, seeds: readonly number[], reach: number): CellBox => {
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

/** Breadth-first flood frontier: `queue[0..tail)` holds window cells in visit order. */
interface FloodQueue {
  readonly queue: Int32Array;
  tail: number;
}

/**
 * Raises cell `c`, entered through `face`, to `level` and enqueues it when that brightens it.
 */
const relax = (w: BlockWindow, q: FloodQueue, c: number, level: number, face: number): void => {
  if (w.closed[c]! & (LIGHT_SOLID | face) || w.level[c]! >= level) return;
  w.level[c] = level;
  q.queue[q.tail] = c;
  q.tail += 1;
};

/** Relaxes the in-window neighbours of window cell `idx` past the faces that `shut` leaves. */
const relaxNeighbours = (
  w: BlockWindow,
  q: FloodQueue,
  idx: number,
  level: number,
  shut: number,
): void => {
  const h = w.height;
  const colStep = w.sx * h;
  const ly = idx % h;
  const col = (idx - ly) / h;
  const px = col % w.sx;
  const pz = (col - px) / w.sx;
  if (ly + 1 < h && !(shut & UP)) relax(w, q, idx + 1, level, DOWN);
  if (ly > 0 && !(shut & DOWN)) relax(w, q, idx - 1, level, UP);
  if (px + 1 < w.sx && !(shut & EAST)) relax(w, q, idx + h, level, WEST);
  if (px > 0 && !(shut & WEST)) relax(w, q, idx - h, level, EAST);
  if (pz + 1 < w.sz && !(shut & SOUTH)) relax(w, q, idx + colStep, level, NORTH);
  if (pz > 0 && !(shut & NORTH)) relax(w, q, idx - colStep, level, SOUTH);
};

/** Floods `w.level` from `queue[0..seeds)`, losing `decay` levels per cell. */
const floodWindow = (w: BlockWindow, queue: Int32Array, seeds: number, decay: number): void => {
  const q: FloodQueue = { queue, tail: seeds };
  for (let head = 0; head < q.tail; head += 1) {
    const idx = queue[head]!;
    const level = w.level[idx]! - decay;
    // A source is inside its emitter: its own shape does not hold its light.
    if (level > 0) relaxNeighbours(w, q, idx, level, head < seeds ? 0 : w.closed[idx]!);
  }
};

/**
 * Floods a dense voxel window with y-contiguous columns. Sources embedded in an emitter spread
 * light; other light passes a face only where the cells on both sides leave it open.
 */
export const propagateBlockLight = (
  size: readonly [number, number, number],
  closed: ArrayLike<number>,
  seeds: readonly number[],
  step: number,
): Uint8Array => {
  const [sx, height, sz] = size;
  const w: BlockWindow = {
    sx,
    height,
    sz,
    closed,
    level: new Uint8Array(closed.length),
  };
  const queue = new Int32Array(closed.length);
  let tail = 0;
  for (const c of seeds) {
    if (w.level[c] === LEVELS) continue;
    w.level[c] = LEVELS;
    queue[tail] = c;
    tail += 1;
  }
  floodWindow(w, queue, tail, blockDecay(step));
  return w.level;
};
