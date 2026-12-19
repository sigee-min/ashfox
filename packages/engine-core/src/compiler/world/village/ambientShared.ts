import { compareText, round2 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { PlayableLight } from '../../structure/contract';
import type {
  WorldCompiledPlacement,
  WorldCompiledPoi,
  WorldHeightfield,
  WorldScatterInstance,
  WorldStructureRef,
} from '../contract';
import { placementWorldPoint } from '../footprint';
import { worldChunkIndex } from '../walkability';

/** A compiled building standing in a settlement, with the lights its rooms really hold. */
export interface LitBuilding {
  readonly placement: WorldCompiledPlacement;
  readonly grid: NonNullable<WorldStructureRef['grid']>;
  readonly lights: readonly PlayableLight[];
}

export type PropPose = Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'> & {
  readonly stretchX?: number;
};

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

export const propOffsetWorld = (prop: PropPose, [x, y, z]: Vec3): Vec3 =>
  placementWorldPoint(prop, [
    x * prop.scale * (prop.stretchX ?? 1),
    y * prop.scale,
    z * prop.scale,
  ]);

type AnchoredEmitter =
  | {
      readonly preset: string;
      readonly seed: string;
      readonly shape: 'point';
      readonly position: Vec3;
    }
  | {
      readonly preset: string;
      readonly seed: string;
      readonly shape: 'box' | 'surface';
      readonly min: Vec3;
      readonly max: Vec3;
    }
  | {
      readonly preset: string;
      readonly seed: string;
      readonly shape: 'polyline';
      readonly points: readonly Vec3[];
    };

const emitterAnchor = (e: AnchoredEmitter): Vec3 =>
  e.shape === 'point'
    ? e.position
    : e.shape === 'polyline'
      ? e.points[0]!
      : [(e.min[0] + e.max[0]) * 0.5, (e.min[1] + e.max[1]) * 0.5, (e.min[2] + e.max[2]) * 0.5];

export const compareByPresetAnchor = (a: AnchoredEmitter, b: AnchoredEmitter): number => {
  const byPreset = compareText(a.preset, b.preset);
  if (byPreset !== 0) return byPreset;
  const [ax, ay, az] = emitterAnchor(a);
  const [bx, by, bz] = emitterAnchor(b);
  return ax - bx || az - bz || ay - by || compareText(a.seed, b.seed);
};

export const capEmittersPerChunk = <T extends AnchoredEmitter>(
  hf: WorldHeightfield,
  sorted: readonly T[],
  limit: number,
  skipCap?: (e: T) => boolean,
): readonly T[] => {
  const counts = new Map<string, number>();
  const kept: T[] = [];
  for (const e of sorted) {
    const [x, , z] = emitterAnchor(e);
    const key = chunkKey(hf, x, z);
    const count = counts.get(key) ?? 0;
    if (!skipCap?.(e) && count >= limit) continue;
    counts.set(key, count + 1);
    kept.push(e);
  }
  return kept;
};

export const forEachScatterPose = (
  scatters: readonly WorldScatterInstance[],
  visit: (prop: PropPose, key: string, raw: WorldScatterInstance) => void,
): void => {
  scatters.forEach((prop, i) =>
    visit(
      { ...prop, facingDeg: (prop.rotationY * 180) / Math.PI },
      `scatter_${prop.scatterName}_${i}`,
      prop,
    ),
  );
};
