import type { IntVec3 } from '../../../project/structure/contract';
import { formatBlockState, parseBlockState } from '../../../project/structure/state';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { DIR_OFFSETS6, DIRS4, isInsideAnyRoom, voxelAt } from '../gridQuery';

export interface WeatheringContext {
  readonly seed: number;
  readonly size: IntVec3;
  readonly voxels: Int32Array;
  readonly states: readonly string[];
  readonly rooms: readonly StructureRoomMeta[];
  readonly roofCells: readonly IntVec3[];
  readonly chimneyTops: readonly IntVec3[];
  readonly openings?: readonly StructureOpeningMeta[];
  readonly protectedAir?: Uint8Array;
  readonly customTags?: readonly (string | null)[];
  readonly ownerPath: string;
  readonly resolve: (
    keyOrState: string,
    ownerPath: string,
    pos: IntVec3,
  ) => { readonly state: string; readonly assetAlias: string | null };
  readonly put: (x: number, y: number, z: number, state: string, assetAlias: string | null) => void;
  readonly recordBreach?: (x: number, y: number, z: number) => void;
}

export const seededNoise = (seed: number, x: number, y: number, z: number): number => {
  let h =
    (seed ^ Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

export const isCustomTagged = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, , d] = ctx.size;
  return (ctx.customTags?.[(y * d + z) * w + x] ?? null) !== null;
};

export const isProtectedAir = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, , d] = ctx.size;
  return (ctx.protectedAir?.[(y * d + z) * w + x] ?? 0) !== 0;
};

export const hasExposedCardinal = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
): boolean => {
  for (const [dx, dz] of DIRS4) {
    if (voxelAt(ctx, x + dx, y, z + dz) <= 0) return true;
  }
  return false;
};

export const hasAdjacentSolid = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
): boolean => {
  for (const [dx, dy, dz] of DIR_OFFSETS6) {
    if (voxelAt(ctx, x + dx, y + dy, z + dz) > 0) return true;
  }
  return false;
};

export const isNearOpening = (
  openings: readonly StructureOpeningMeta[] | undefined,
  x: number,
  y: number,
  z: number,
  pad = 1,
): boolean => {
  if (!openings) return false;
  return openings.some(
    (o) =>
      x >= o.from[0] - pad &&
      x <= o.to[0] + pad &&
      y >= o.from[1] - pad &&
      y <= o.to[1] + pad &&
      z >= o.from[2] - pad &&
      z <= o.to[2] + pad,
  );
};

export const matchesOptionalTarget = (
  actualState: string,
  targetState: string | null,
  fallbackCheck: (baseName: string) => boolean,
): boolean => {
  const name = parseBlockState(actualState).name;
  if (targetState !== null) return name === parseBlockState(targetState).name;
  return fallbackCheck(name);
};

export const replaceWithPreservedProps = (actualState: string, intoState: string): string => {
  const actual = parseBlockState(actualState);
  const into = parseBlockState(intoState);
  if (Object.keys(into.properties).length > 0 || Object.keys(actual.properties).length === 0) {
    return intoState;
  }
  return formatBlockState({ name: into.name, properties: actual.properties });
};

export const findExteriorOutward = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
): readonly [number, number] | null => {
  for (const [dx, dz] of DIRS4) {
    const nx = x + dx;
    const nz = z + dz;
    if (voxelAt(ctx, nx, y, nz) <= 0 && !isInsideAnyRoom(ctx.rooms, nx, y, nz)) {
      return [dx, dz];
    }
  }
  return null;
};

const scanPlane = (
  w: number,
  d: number,
  y: number,
  pad: number,
  stepXZ: number,
  fn: (x: number, y: number, z: number) => void,
): void => {
  for (let z = pad; z < d - pad; z += stepXZ) {
    for (let x = pad; x < w - pad; x += stepXZ) fn(x, y, z);
  }
};

export const scanCells = (
  [w, , d]: IntVec3,
  yMin: number,
  yMax: number,
  stepXZ: number,
  stepY: number,
  fn: (x: number, y: number, z: number) => void,
): void => {
  const pad = stepXZ > 1 ? 1 : 0;
  for (let y = yMax; y >= yMin; y -= stepY) scanPlane(w, d, y, pad, stepXZ, fn);
};
