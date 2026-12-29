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
import type { VoxelContacts } from './voxel/contacts';
import type { AshfoxSubSpanRecord, AshfoxWorldVerticalSpan } from './worldTypes';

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
  floors: (x: number, z: number) => readonly number[],
  ground: RegionalGround,
  cross: VoxelContacts['crossing'],
): RegionalPathResult => {
  const ends = [from, to].map((point) => {
    const [x, z] = point.length === 2 ? point : [point[0], point[2]];
    const surfaceY = surfaceAt(x, z);
    const reach = REGIONAL_MOVEMENT.climbTicks * 0.5 * blockMeters;
    const bx = Math.floor(x / blockMeters),
      bz = Math.floor(z / blockMeters);
    if (point.length === 2 || (surfaceY !== undefined && Math.abs(point[1] - surfaceY) <= reach))
      return [bx, bz] as const;
    const tick = floors(bx, bz).find((t) => Math.abs(t * 0.5 * blockMeters - point[1]) <= reach);
    return tick === undefined ? undefined : ([bx, bz, tick] as const);
  });
  if (!ends[0] || !ends[1]) return failed('unavailable');
  const way = findRegionalWay(ground, ends[0], ends[1], floors, cross);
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

type RegionalColumnChange = VoxelContacts['column'];
function changedFloors(
  live: NonNullable<ReturnType<RegionalColumnChange>>,
  baked: readonly AshfoxSubSpanRecord[],
  cellIdx: number,
  meters: number,
) {
  const candidates = new Map<number, AshfoxSubSpanRecord | undefined>(
    baked.map((r) => [Math.round((2 * r.floorY) / meters), r]),
  );
  let top = -Infinity;
  for (const r of baked) top = Math.max(top, r.floorY / meters + 1);
  for (const [y, solid] of live.changes) {
    const tick = solid ? y + 2 : y;
    if (!candidates.has(tick)) candidates.set(tick, undefined);
    top = Math.max(top, y / 2 + 1);
  }
  const floors = new Map<number, AshfoxSubSpanRecord>();
  for (const [tick, record] of candidates) {
    const { ticks, walkable } = live.probe(tick);
    if (ticks === null || !walkable) continue;
    const foot = ticks / 2;
    const ceiling = live.trace(foot + 0.001, Math.max(2, top - foot));
    if (ceiling === undefined) continue;
    floors.set(ticks, {
      cellIdx,
      walkable,
      portal: !!record?.portal,
      road: !!record?.road,
      floorY: foot * meters,
      ceilingY: (ceiling ?? Infinity) * meters,
      skyAccess: ceiling === null ? 1 : (record?.skyAccess ?? 0),
    });
  }
  return [...floors.values()].sort((a, b) => a.floorY - b.floorY);
}
const regionalColumnReader = (
  {
    blockMeters,
    tileBlocks,
    floorTick,
  }: Pick<RegionalHeader, 'blockMeters' | 'tileBlocks' | 'floorTick'>,
  /** `null` where the world has no tile, `undefined` while its finest tile is not loaded. */
  finestAt: (tx: number, tz: number) => RegionalColumnData | null | undefined,
  contacts: () => VoxelContacts | undefined,
) => {
  const column = (wx: number, wz: number) => {
    const bx = Math.floor(wx / blockMeters);
    const bz = Math.floor(wz / blockMeters);
    const tx = Math.floor(bx / tileBlocks);
    const tz = Math.floor(bz / tileBlocks);
    const data = finestAt(tx, tz);
    const cell = (bz - tz * tileBlocks) * tileBlocks + bx - tx * tileBlocks;
    const base = data?.height?.[cell];
    const live = base === undefined ? undefined : contacts()?.column(bx, bz, base);
    const ticks =
      live === undefined ? (base === floorTick ? undefined : base) : (live.ticks ?? undefined);
    const baked = data?.sub?.byCell.get(cell);
    return {
      floors: () => (live ? changedFloors(live, baked ?? [], cell, blockMeters) : baked),
      data,
      base,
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
  {
    blockMeters,
    tileBlocks,
    floorTick,
  }: Pick<RegionalHeader, 'blockMeters' | 'tileBlocks' | 'floorTick'>,
  /** `null` where the world has no tile, `undefined` while its finest tile is not loaded. */
  finestAt: (tx: number, tz: number) => RegionalColumnData | null | undefined,
  contacts: () => VoxelContacts | undefined,
) => {
  const column = regionalColumnReader({ blockMeters, tileBlocks, floorTick }, finestAt, contacts);
  const span = (
    wx: number,
    wz: number,
    refY: number,
    requireWalkable: boolean,
  ): AshfoxWorldVerticalSpan | undefined => {
    const { floors, surfaceY } = column(wx, wz);
    const sub = pickAshfoxSubSpan(floors(), surfaceY, refY, requireWalkable);
    if (sub) {
      const { floorY, ceilingY, skyAccess } = sub;
      return { floorY, ceilingY, subterranean: Number.isFinite(ceilingY), skyAccess };
    }
    if (surfaceY === undefined) return undefined;
    return { floorY: surfaceY, ceilingY: Infinity, subterranean: false, skyAccess: 1 };
  };

  const ground: RegionalGround = (bx, bz) => {
    const { data, ticks, walkable } = column((bx + 0.5) * blockMeters, (bz + 0.5) * blockMeters);
    if (data === null || walkable === false) return null;
    return walkable ? ticks : undefined;
  };

  const levels = (x: number, z: number) =>
    column((x + 0.5) * blockMeters, (z + 0.5) * blockMeters)
      .floors()
      ?.filter((s) => s.walkable)
      .map((s) => Math.round((2 * s.floorY) / blockMeters)) ?? [];
  return {
    /** A way over the surface between two points, in the frame of the world. */
    findPath: (from: Point, to: Point): RegionalPathResult =>
      findSurfacePath(
        from,
        to,
        blockMeters,
        (x, z) => column(x, z).surfaceY,
        levels,
        ground,
        (a, b) => contacts()?.crossing(a, b),
      ),
    ground,
    sheltered: (x: number, y: number, z: number) => {
      const { base } = column(x, z);
      if (base === undefined || base === floorTick) return false;
      const bx = Math.floor(x / blockMeters),
        bz = Math.floor(z / blockMeters);
      const top = base / 2;
      return contacts()?.sheltered(bx, y / blockMeters, bz, top) ?? top > y / blockMeters;
    },
    sampleVerticalSpanAt: (wx: number, wz: number, refY: number) => span(wx, wz, refY, false),
    heightAt: (wx: number, wz: number, refY?: number): number | undefined =>
      refY === undefined ? column(wx, wz).surfaceY : span(wx, wz, refY, true)?.floorY,
    isWalkableAt(wx: number, wz: number, refY?: number): boolean | undefined {
      const { floors, surfaceY, walkable } = column(wx, wz);
      if (refY !== undefined) {
        const sub = pickAshfoxSubSpan(floors(), surfaceY, refY, false);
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
