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

/**
 * Flood frontier: `cells[head..tail)` in the order they were raised. Every cell of one queue lost
 * the same `decay` on its step, so a queue holds its levels from high to low.
 */
interface FloodQueue {
  readonly cells: Int32Array;
  readonly decay: number;
  head: number;
  tail: number;
}

/**
 * Raises cell `c`, entered through `face` from a cell of level `from`, and enqueues it when that
 * brightens it.
 */
const relax = (w: BlockWindow, q: FloodQueue, c: number, from: number, face: number): void => {
  const level = from - q.decay;
  if (w.closed[c]! & (LIGHT_SOLID | face) || w.level[c]! >= level) return;
  w.level[c] = level;
  q.cells[q.tail] = c;
  q.tail += 1;
};

/** Relaxes the in-window neighbours of window cell `idx` past the faces that `shut` leaves. */
const relaxNeighbours = (
  w: BlockWindow,
  rise: FloodQueue,
  side: FloodQueue,
  idx: number,
  shut: number,
): void => {
  const h = w.height;
  const colStep = w.sx * h;
  const level = w.level[idx]!;
  const ly = idx % h;
  const col = (idx - ly) / h;
  const px = col % w.sx;
  const pz = (col - px) / w.sx;
  if (ly + 1 < h && !(shut & UP)) relax(w, rise, idx + 1, level, DOWN);
  if (ly > 0 && !(shut & DOWN)) relax(w, rise, idx - 1, level, UP);
  if (px + 1 < w.sx && !(shut & EAST)) relax(w, side, idx + h, level, WEST);
  if (px > 0 && !(shut & WEST)) relax(w, side, idx - h, level, EAST);
  if (pz + 1 < w.sz && !(shut & SOUTH)) relax(w, side, idx + colStep, level, NORTH);
  if (pz > 0 && !(shut & NORTH)) relax(w, side, idx - colStep, level, SOUTH);
};

/**
 * Floods `w.level` from the `seeds` cells at the head of `rise`, always from the brighter of the
 * two queues' heads, so that every cell spreads its final level.
 */
const floodWindow = (w: BlockWindow, rise: FloodQueue, side: FloodQueue, seeds: number): void => {
  const at = (q: FloodQueue): number => (q.head < q.tail ? w.level[q.cells[q.head]!]! : -1);
  for (let popped = 0; rise.head < rise.tail || side.head < side.tail; popped += 1) {
    const q = at(rise) >= at(side) ? rise : side;
    const idx = q.cells[q.head]!;
    q.head += 1;
    // A source is inside its emitter: its own shape does not hold its light.
    relaxNeighbours(w, rise, side, idx, popped < seeds ? 0 : w.closed[idx]!);
  }
};

/** Queue room kept from flood to flood, so that a worker does not allocate it for every tile. */
let room = new Int32Array(0);

/**
 * Floods a dense voxel window with y-contiguous columns, `rows` of them to a block of height.
 * Sources embedded in an emitter spread light; other light passes a face only where the cells on
 * both sides leave it open. Light loses the same over a metre in every direction.
 */
export const propagateBlockLight = (
  size: readonly [number, number, number],
  closed: ArrayLike<number>,
  seeds: readonly number[],
  step: number,
  rows = 1,
): Uint8Array => {
  const [sx, height, sz] = size;
  const w: BlockWindow = {
    sx,
    height,
    sz,
    closed,
    level: new Uint8Array(closed.length),
  };
  // Levels are counted in shares of a level, so that a step of one row loses a whole number.
  const decay = blockDecay(step);
  const cells = closed.length;
  if (room.length < 2 * cells) room = new Int32Array(2 * cells);
  const queue = (at: number, lost: number): FloodQueue => ({
    cells: room.subarray(at * cells, (at + 1) * cells),
    decay: lost,
    head: 0,
    tail: 0,
  });
  const rise = queue(0, decay);
  const side = queue(1, decay * rows);
  for (const c of seeds) {
    if (w.level[c] === LEVELS * rows) continue;
    w.level[c] = LEVELS * rows;
    rise.cells[rise.tail] = c;
    rise.tail += 1;
  }
  floodWindow(w, rise, side, rise.tail);
  if (rows > 1) for (let c = 0; c < cells; c += 1) w.level[c] = (w.level[c]! / rows) | 0;
  return w.level;
};
