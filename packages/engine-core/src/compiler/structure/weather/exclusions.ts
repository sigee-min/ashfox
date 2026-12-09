import type { IntVec3 } from '../../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { isOctagonOutside } from '../ops/octagon';

export interface WeatheringExclusions {
  readonly isRoomInterior: (x: number, y: number, z: number) => boolean;
  readonly blocksBreach: (x: number, y: number, z: number) => boolean;
  readonly blocksVinesOrRubble: (x: number, y: number, z: number) => boolean;
}

const ROOM_INTERIOR = 1;
const BREACH_PROTECTION = 2;
const PADDED_OPENING = 4;

type AddBox = (from: IntVec3, to: IntVec3) => void;

const cellIndex = (strideZ: number, strideY: number, x: number, y: number, z: number): number =>
  y * strideY + (z + 1) * strideZ + x + 1;

/** Accumulate inclusive boxes by their corners, even when many boxes overlap. */
class Coverage {
  readonly strideZ: number;
  readonly strideY: number;
  private readonly deltas: Int32Array;
  readonly flags: Uint8Array;

  constructor(private readonly size: IntVec3) {
    const [w, h, d] = size;
    // XZ include the neighbors just outside the grid. Each axis has an extra end sentinel.
    this.strideZ = w + 3;
    this.strideY = this.strideZ * (d + 3);
    const length = this.strideY * (h + 1);
    this.deltas = new Int32Array(length);
    this.flags = new Uint8Array(length);
  }

  readonly add: AddBox = ([x0, y0, z0], [x1, y1, z1]) => {
    const [w, h, d] = this.size;
    const x = Math.max(-1, x0);
    const y = Math.max(0, y0);
    const z = Math.max(-1, z0);
    const dx = Math.min(w, x1) - x + 1;
    const dy = Math.min(h - 1, y1) - y + 1;
    const dz = Math.min(d, z1) - z + 1;
    if (dx <= 0 || dy <= 0 || dz <= 0) return;

    const start = cellIndex(this.strideZ, this.strideY, x, y, z);
    const yEnd = dy * this.strideY;
    const zEnd = dz * this.strideZ;
    this.markRun(start, dx, 1);
    this.markRun(start + yEnd, dx, -1);
    this.markRun(start + zEnd, dx, -1);
    this.markRun(start + yEnd + zEnd, dx, 1);
  };

  private markRun(start: number, length: number, delta: number): void {
    this.deltas[start] = this.deltas[start]! + delta;
    const end = start + length;
    this.deltas[end] = this.deltas[end]! - delta;
  }

  private integrate(stride: number, span: number): void {
    const block = stride * span;
    for (let start = 0; start < this.deltas.length; start += block) {
      for (let i = start + stride; i < start + block; i += 1) {
        this.deltas[i] = this.deltas[i]! + this.deltas[i - stride]!;
      }
    }
  }

  sealLayer(flag: number): void {
    const [, h, d] = this.size;
    this.integrate(1, this.strideZ);
    this.integrate(this.strideZ, d + 3);
    this.integrate(this.strideY, h + 1);
    for (let i = 0; i < this.deltas.length; i += 1) {
      if (this.deltas[i]! > 0) this.flags[i] = this.flags[i]! | flag;
    }
    this.deltas.fill(0);
  }
}

/** For each octagonal row, find the first interior X and reflect it at the room center. */
const firstOctagonX = ({ from, to }: StructureRoomMeta, z: number): number => {
  let low = from[0] + 1;
  let high = Math.floor((from[0] + to[0]) / 2);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (isOctagonOutside(mid, z, from, to)) low = mid + 1;
    else high = mid;
  }
  return low;
};

const addRoomInterior = (add: AddBox, room: StructureRoomMeta, depth: number): void => {
  const [x0, y0, z0] = room.from;
  const [x1, y1, z1] = room.to;
  if (room.shape !== 'octagon') {
    add([x0 + 1, y0 + 1, z0 + 1], [x1 - 1, y1 - 1, z1 - 1]);
    return;
  }
  for (let z = Math.max(-1, z0 + 1); z <= Math.min(depth, z1 - 1); z += 1) {
    const start = firstOctagonX(room, z);
    add([start, y0 + 1, z], [x1 - (start - x0), y1 - 1, z]);
  }
};

/** A breach protects the whole footprint at or beyond the floor/ceiling and the wall corners. */
const addBreachProtection = (add: AddBox, { from, to }: StructureRoomMeta, h: number): void => {
  const [x0, y0, z0] = from;
  const [x1, y1, z1] = to;
  add([x0, 0, z0], [x1, y0, z1]);
  add([x0, y1, z0], [x1, h - 1, z1]);

  for (const [x, dx] of [
    [x0, 1],
    [x1, -1],
  ] as const) {
    for (const [z, dz] of [
      [z0, 1],
      [z1, -1],
    ] as const) {
      const nearX = Math.min(x1, Math.max(x0, x + dx));
      const nearZ = Math.min(z1, Math.max(z0, z + dz));
      add([Math.min(x, nearX), y0 + 1, z], [Math.max(x, nearX), y1 - 1, z]);
      add([x, y0 + 1, Math.min(z, nearZ)], [x, y1 - 1, Math.max(z, nearZ)]);
    }
  }
};

const padded = ([x, y, z]: IntVec3, delta: number): IntVec3 => [x + delta, y + delta, z + delta];

/** Metadata is fixed during a weathering operation, so every rule can reuse these lookups. */
export const buildWeatheringExclusions = (
  size: IntVec3,
  rooms: readonly StructureRoomMeta[],
  openings: readonly StructureOpeningMeta[] | undefined,
): WeatheringExclusions => {
  const [w, h, d] = size;
  if (rooms.length === 0 && !openings?.length) {
    const empty = () => false;
    return { isRoomInterior: empty, blocksBreach: empty, blocksVinesOrRubble: empty };
  }
  const coverage = new Coverage(size);
  if (rooms.length > 0) {
    for (const room of rooms) addRoomInterior(coverage.add, room, d);
    coverage.sealLayer(ROOM_INTERIOR);
    for (const room of rooms) addBreachProtection(coverage.add, room, h);
    coverage.sealLayer(BREACH_PROTECTION);
  }
  if (openings?.length) {
    for (const opening of openings) coverage.add(padded(opening.from, -1), padded(opening.to, 1));
    coverage.sealLayer(PADDED_OPENING);
  }

  // Capture the flags alone so the temporary counts can be collected after construction.
  const { flags, strideZ, strideY } = coverage;
  const has = (x: number, y: number, z: number, flag: number): boolean => {
    if (x < -1 || x > w || y < 0 || y >= h || z < -1 || z > d) return false;
    return (flags[cellIndex(strideZ, strideY, x, y, z)]! & flag) !== 0;
  };
  return {
    isRoomInterior: (x, y, z) => has(x, y, z, ROOM_INTERIOR),
    blocksBreach: (x, y, z) => has(x, y, z, BREACH_PROTECTION | PADDED_OPENING),
    blocksVinesOrRubble: (x, y, z) => has(x, y, z, ROOM_INTERIOR | PADDED_OPENING),
  };
};
