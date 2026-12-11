import { round2 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { PlayableLight } from '../../structure/contract';
import type { WorldCompiledPlacement, WorldHeightfield, WorldStructureRef } from '../contract';
import { worldChunkIndex } from '../walkability';

/** A compiled building standing in a settlement, with the lights its rooms really hold. */
export interface LitBuilding {
  readonly placement: WorldCompiledPlacement;
  readonly grid: NonNullable<WorldStructureRef['grid']>;
  readonly lights: readonly PlayableLight[];
}

export interface BoundsDraft {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  count: number;
}

export const roundPoint = (p: Vec3): Vec3 => [round2(p[0]), round2(p[1]), round2(p[2])];

export const chunkKey = (hf: WorldHeightfield, x: number, z: number): string =>
  `${worldChunkIndex(hf, x)}_${worldChunkIndex(hf, z)}`;

export const addBoundsPoint = <K>(
  map: Map<K, BoundsDraft>,
  key: K,
  x: number,
  y: number,
  z: number,
): void => {
  const cur = map.get(key);
  if (!cur) {
    map.set(key, { minX: x, minY: y, minZ: z, maxX: x, maxY: y, maxZ: z, count: 1 });
    return;
  }
  cur.minX = Math.min(cur.minX, x);
  cur.minY = Math.min(cur.minY, y);
  cur.minZ = Math.min(cur.minZ, z);
  cur.maxX = Math.max(cur.maxX, x);
  cur.maxY = Math.max(cur.maxY, y);
  cur.maxZ = Math.max(cur.maxZ, z);
  cur.count += 1;
};
