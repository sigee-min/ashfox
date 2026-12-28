/**
 * Answers about one column of a regional world from the loaded finest tile that holds it.
 *
 * Owner: three/core. A coarse tile never answers: without the finest one the answer is unknown.
 */
import type { RegionalHeader } from '../../spec/regionalIndex';
import {
  findRegionalWay,
  REGIONAL_MOVEMENT,
  type RegionalGround,
} from '../../spec/regionalMovement';
import type { RegionalTileData } from './regionalTile';
import { pickAshfoxSubSpan } from './worldSubQuery';
import type { RegionalPathResult } from './regionalTypes';
import type { AshfoxWorldVerticalSpan } from './worldTypes';

type RegionalColumnData = Pick<RegionalTileData, 'height' | 'nav' | 'sub'>;

/** `unavailable`: the loaded ground does not tell whether there is a way. */
type Point = readonly [number, number] | readonly [number, number, number];

const failed = (status: 'no-path' | 'unavailable'): RegionalPathResult => ({
  status,
  found: false,
  totalCost: 0,
  nodeIds: [],
  waypoints: [],
});

const findSurfacePath = (
  from: Point,
  to: Point,
  blockMeters: number,
  surfaceAt: (wx: number, wz: number) => number | undefined,
  ground: RegionalGround,
): RegionalPathResult => {
  const ends = [from, to].map((point) => {
    const [x, z] = point.length === 2 ? point : [point[0], point[2]];
    const surfaceY = surfaceAt(x, z);
    const reach = REGIONAL_MOVEMENT.climbTicks * 0.5 * blockMeters;
    // A point off the surface stands on another span, which the cells do not connect.
    const off =
      point.length === 3 && surfaceY !== undefined && Math.abs(point[1] - surfaceY) > reach;
    return off ? undefined : ([Math.floor(x / blockMeters), Math.floor(z / blockMeters)] as const);
  });
  if (!ends[0] || !ends[1]) return failed('unavailable');
  const way = findRegionalWay(ground, ends[0], ends[1]);
  if (way.status !== 'found') return failed(way.status);
  return {
    status: 'found',
    found: true,
    totalCost: (way.cells.length - 1) * blockMeters,
    nodeIds: way.cells.map(([x, z]) => `${x},${z}`),
    waypoints: way.cells.map(([x, z, tick]) => [
      (x + 0.5) * blockMeters,
      tick * 0.5 * blockMeters,
      (z + 0.5) * blockMeters,
    ]),
  };
};

type RegionalColumnChange = (
  x: number,
  z: number,
  ticks: number,
) => { ticks: number | null; walkable: boolean | undefined } | undefined;
const regionalColumnReader = (
  { blockMeters, tileBlocks }: Pick<RegionalHeader, 'blockMeters' | 'tileBlocks'>,
  /** `null` where the world has no tile, `undefined` while its finest tile is not loaded. */
  finestAt: (tx: number, tz: number) => RegionalColumnData | null | undefined,
  changed?: RegionalColumnChange,
) => {
  const column = (wx: number, wz: number) => {
    const bx = Math.floor(wx / blockMeters);
    const bz = Math.floor(wz / blockMeters);
    const tx = Math.floor(bx / tileBlocks);
    const tz = Math.floor(bz / tileBlocks);
    const data = finestAt(tx, tz);
    const cell = (bz - tz * tileBlocks) * tileBlocks + bx - tx * tileBlocks;
    const base = data?.height?.[cell];
    const live = base === undefined ? undefined : changed?.(bx, bz, base);
    const ticks = live === undefined ? base : (live.ticks ?? undefined);
    return {
      cell,
      data: live && ticks === undefined ? undefined : data,
      ticks,
      walkable: live
        ? live.walkable
        : data?.nav
          ? ((data.nav[cell >> 3]! >> (cell & 7)) & 1) === 1
          : undefined,
      surfaceY: ticks === undefined ? undefined : ticks * 0.5 * blockMeters,
    };
  };

  return column;
};

export const createRegionalQueries = (
  { blockMeters, tileBlocks }: Pick<RegionalHeader, 'blockMeters' | 'tileBlocks'>,
  /** `null` where the world has no tile, `undefined` while its finest tile is not loaded. */
  finestAt: (tx: number, tz: number) => RegionalColumnData | null | undefined,
  changed?: RegionalColumnChange,
) => {
  const column = regionalColumnReader({ blockMeters, tileBlocks }, finestAt, changed);
  const span = (
    wx: number,
    wz: number,
    refY: number,
    requireWalkable: boolean,
  ): AshfoxWorldVerticalSpan | undefined => {
    const { cell, data, surfaceY } = column(wx, wz);
    const sub = pickAshfoxSubSpan(data?.sub?.byCell.get(cell), surfaceY, refY, requireWalkable);
    if (sub) {
      const { floorY, ceilingY, skyAccess } = sub;
      return { floorY, ceilingY, subterranean: true, skyAccess };
    }
    if (surfaceY === undefined) return undefined;
    return { floorY: surfaceY, ceilingY: Infinity, subterranean: false, skyAccess: 1 };
  };

  const ground: RegionalGround = (bx, bz) => {
    const { data, ticks, walkable } = column((bx + 0.5) * blockMeters, (bz + 0.5) * blockMeters);
    if (data === null || walkable === false) return null;
    return walkable ? ticks : undefined;
  };

  return {
    /** A way over the surface between two points, in the frame of the world. */
    findPath: (from: Point, to: Point): RegionalPathResult =>
      findSurfacePath(from, to, blockMeters, (x, z) => column(x, z).surfaceY, ground),
    ground,
    sampleVerticalSpanAt: (wx: number, wz: number, refY: number) => span(wx, wz, refY, false),
    heightAt: (wx: number, wz: number, refY?: number): number | undefined =>
      refY === undefined ? column(wx, wz).surfaceY : span(wx, wz, refY, true)?.floorY,
    isWalkableAt(wx: number, wz: number, refY?: number): boolean | undefined {
      const { cell, data, surfaceY, walkable } = column(wx, wz);
      if (refY !== undefined) {
        const sub = pickAshfoxSubSpan(data?.sub?.byCell.get(cell), surfaceY, refY, false);
        if (sub) return sub.walkable;
      }
      return walkable;
    },
    /** How far underground the point is, from 0 to 1. */
    subterraneanFactor(x: number, y: number, z: number): number {
      const found = span(x, z, y, false);
      if (!found?.subterranean || y > found.ceilingY + 0.5) return 0;
      return Math.max(0, Math.min(1, 1 - found.skyAccess));
    },
  };
};
