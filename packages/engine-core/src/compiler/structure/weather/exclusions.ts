import type { IntVec3 } from '../../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import {
  classifyFootprintCell,
  visitFootprintBoxes,
  visitRoomCorners,
  visitRoomInteriorBoxes,
} from '../spatial';

// --- 3D prefix-sum weathering exclusions ---

export interface WeatheringExclusions {
  readonly isRoomInterior: (x: number, y: number, z: number) => boolean;
  readonly blocksBreach: (x: number, y: number, z: number) => boolean;
  readonly blocksVinesOrRubble: (x: number, y: number, z: number) => boolean;
}

const ROOM_INTERIOR = 1;
const BREACH_PROTECTION = 2;
const PADDED_OPENING = 4;

const covIdx = (strideZ: number, strideY: number, x: number, y: number, z: number): number =>
  y * strideY + (z + 1) * strideZ + x + 1;

class Coverage {
  readonly strideZ: number;
  readonly strideY: number;
  private readonly deltas: Int32Array;
  readonly flags: Uint8Array;

  constructor(private readonly size: IntVec3) {
    const [w, h, d] = size;
    this.strideZ = w + 3;
    this.strideY = this.strideZ * (d + 3);
    const length = this.strideY * (h + 1);
    this.deltas = new Int32Array(length);
    this.flags = new Uint8Array(length);
  }

  readonly add = ([x0, y0, z0]: IntVec3, [x1, y1, z1]: IntVec3) => {
    const [w, h, d] = this.size;
    const [x, y, z] = [Math.max(-1, x0), Math.max(0, y0), Math.max(-1, z0)];
    const [dx, dy, dz] = [
      Math.min(w, x1) - x + 1,
      Math.min(h - 1, y1) - y + 1,
      Math.min(d, z1) - z + 1,
    ];
    if (dx <= 0 || dy <= 0 || dz <= 0) return;
    const start = covIdx(this.strideZ, this.strideY, x, y, z);
    const [yEnd, zEnd] = [dy * this.strideY, dz * this.strideZ];
    this.markRun(start, dx, 1);
    this.markRun(start + yEnd, dx, -1);
    this.markRun(start + zEnd, dx, -1);
    this.markRun(start + yEnd + zEnd, dx, 1);
  };

  private markRun(start: number, length: number, delta: number): void {
    this.deltas[start] = this.deltas[start]! + delta;
    this.deltas[start + length] = this.deltas[start + length]! - delta;
  }

  private integrate(stride: number, span: number): void {
    const block = stride * span;
    for (let start = 0; start < this.deltas.length; start += block)
      for (let i = start + stride; i < start + block; i += 1)
        this.deltas[i] = this.deltas[i]! + this.deltas[i - stride]!;
  }

  sealLayer(flag: number): void {
    const [, h, d] = this.size;
    this.integrate(1, this.strideZ);
    this.integrate(this.strideZ, d + 3);
    this.integrate(this.strideY, h + 1);
    for (let i = 0; i < this.deltas.length; i += 1)
      if (this.deltas[i]! > 0) this.flags[i] = this.flags[i]! | flag;
    this.deltas.fill(0);
  }
}

const addBreachProtection = (
  add: (from: IntVec3, to: IntVec3) => void,
  { from, to, shape }: StructureRoomMeta,
  h: number,
): void => {
  const room = { from, to, shape };
  visitFootprintBoxes(room, ([x, y, z], [ex, ey, ez]) => {
    add([x, 0, z], [ex, y, ez]);
    add([x, ey, z], [ex, h - 1, ez]);
  });
  visitRoomCorners(room, (x, z) => {
    for (let dx = -1; dx <= 1; dx++)
      for (let dz = -1; dz <= 1; dz++) {
        if (shape !== 'octagon' && dx !== 0 && dz !== 0) continue;
        if (classifyFootprintCell(x + dx, z + dz, from, to, shape) === 'perimeter')
          add([x + dx, from[1] + 1, z + dz], [x + dx, to[1] - 1, z + dz]);
      }
  });
};

export const buildWeatheringExclusions = (
  size: IntVec3,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  openings: readonly StructureOpeningMeta[] | undefined,
): WeatheringExclusions => {
  const [w, h, d] = size;
  if (rooms.size === 0 && !openings?.length) {
    const empty = () => false;
    return { isRoomInterior: empty, blocksBreach: empty, blocksVinesOrRubble: empty };
  }
  const coverage = new Coverage(size);
  if (rooms.size > 0) {
    for (const room of rooms.values()) visitRoomInteriorBoxes(room, [-1, d], coverage.add);
    coverage.sealLayer(ROOM_INTERIOR);
    for (const room of rooms.values()) addBreachProtection(coverage.add, room, h);
    coverage.sealLayer(BREACH_PROTECTION);
  }
  if (openings?.length) {
    for (const { from, to } of openings)
      coverage.add([from[0] - 1, from[1] - 1, from[2] - 1], [to[0] + 1, to[1] + 1, to[2] + 1]);
    coverage.sealLayer(PADDED_OPENING);
  }
  const { flags, strideZ, strideY } = coverage;
  const has = (x: number, y: number, z: number, flag: number): boolean =>
    x >= -1 &&
    x <= w &&
    y >= 0 &&
    y < h &&
    z >= -1 &&
    z <= d &&
    (flags[covIdx(strideZ, strideY, x, y, z)]! & flag) !== 0;
  return {
    isRoomInterior: (x, y, z) => has(x, y, z, ROOM_INTERIOR),
    blocksBreach: (x, y, z) => has(x, y, z, BREACH_PROTECTION | PADDED_OPENING),
    blocksVinesOrRubble: (x, y, z) => has(x, y, z, ROOM_INTERIOR | PADDED_OPENING),
  };
};
