/**
 * Answers about one column of a regional world from the loaded finest tile that holds it.
 *
 * Owner: three/core. A coarse tile never answers: without the finest one the answer is unknown.
 */
import type { RegionalHeader } from '../../spec/regionalIndex';
import type { RegionalTileData } from './regionalTile';
import { pickAshfoxSubSpan } from './worldSubQuery';
import type { AshfoxWorldVerticalSpan } from './worldTypes';

export type RegionalColumnData = Pick<RegionalTileData, 'height' | 'nav' | 'sub'>;

export const createRegionalQueries = (
  { blockMeters, tileBlocks }: Pick<RegionalHeader, 'blockMeters' | 'tileBlocks'>,
  finestAt: (tx: number, tz: number) => RegionalColumnData | undefined,
) => {
  const column = (wx: number, wz: number) => {
    const bx = Math.floor(wx / blockMeters);
    const bz = Math.floor(wz / blockMeters);
    const tx = Math.floor(bx / tileBlocks);
    const tz = Math.floor(bz / tileBlocks);
    const data = finestAt(tx, tz);
    const cell = (bz - tz * tileBlocks) * tileBlocks + bx - tx * tileBlocks;
    const ticks = data?.height?.[cell];
    return {
      cell,
      data,
      surfaceY: ticks === undefined ? undefined : ticks * 0.5 * blockMeters,
    };
  };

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

  return {
    sampleVerticalSpanAt: (wx: number, wz: number, refY: number) => span(wx, wz, refY, false),
    heightAt: (wx: number, wz: number, refY?: number): number | undefined =>
      refY === undefined ? column(wx, wz).surfaceY : span(wx, wz, refY, true)?.floorY,
    isWalkableAt(wx: number, wz: number, refY?: number): boolean | undefined {
      const { cell, data, surfaceY } = column(wx, wz);
      if (refY !== undefined) {
        const sub = pickAshfoxSubSpan(data?.sub?.byCell.get(cell), surfaceY, refY, false);
        if (sub) return sub.walkable;
      }
      return data?.nav ? ((data.nav[cell >> 3]! >> (cell & 7)) & 1) === 1 : undefined;
    },
    /** How far underground the point is, from 0 to 1. */
    subterraneanFactor(x: number, y: number, z: number): number {
      const found = span(x, z, y, false);
      if (!found?.subterranean || y > found.ceilingY + 0.5) return 0;
      return Math.max(0, Math.min(1, 1 - found.skyAccess));
    },
  };
};
