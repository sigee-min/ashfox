import { SupportTracker, type RemovalCells } from './support';
import type { BlockState } from '../../../project/structure/block';
import { stateParts, toBlockState } from '../../../project/structure/block';
import { AIR, resolveGridState, inheritableKeys } from '../tiles/blocks';
import type { IntVec3 } from '../../../project/structure/contract';
import type { RoomIndex } from '../ops/roomIndex';
import type { StructureOpeningMeta } from '../contract';
import { DIR_OFFSETS6, DIRS4, voxelAt } from '../gridQuery';
import type { WeatheringExclusions } from './exclusions';

import type { BlockCatalog } from '../tiles/catalog';
export interface WeatheringContext {
  readonly blocks: BlockCatalog;
  readonly groundY: number;
  readonly seed: number;
  readonly size: IntVec3;
  readonly voxels: Int32Array;
  readonly states: readonly BlockState[];
  readonly rooms: RoomIndex['rooms'];
  readonly chimneyTops: readonly IntVec3[];
  readonly openings?: readonly StructureOpeningMeta[];
  readonly protectedAir?: Uint8Array;
  readonly customTags?: readonly (string | null)[];
  readonly ownerPath: string;
  readonly resolve: (
    keyOrState: string,
    ownerPath: string,
    pos: IntVec3,
  ) => { readonly state: BlockState; readonly assetAlias: string | null };
  readonly isEmptyWrite: (state: BlockState) => boolean;
  readonly put: (
    x: number,
    y: number,
    z: number,
    state: BlockState,
    assetAlias: string | null,
  ) => void;
  readonly recordBreach?: (x: number, y: number, z: number) => void;
}

export interface IndexedWeatheringContext extends WeatheringContext {
  readonly exclusions: () => WeatheringExclusions;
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

export const matchesOptionalTarget = (
  blocks: WeatheringContext['blocks'],
  actualState: BlockState,
  targetState: BlockState | null,
  tag: 'rustable' | 'breachable' | 'shatterable',
): boolean => {
  const name = actualState.block;
  if (targetState !== null) return name === targetState.block;
  return blocks.get(name)?.value.tags.some((item) => item === tag) ?? false;
};

const compatibleKeys = (
  blocks: BlockCatalog,
  actual: ReturnType<typeof stateParts>,
  name: string,
): readonly string[] => {
  if (actual.name === name) return Object.keys(actual.properties);
  const source = resolveGridState(blocks, { block: actual.name }).descriptor;
  const dest = resolveGridState(blocks, { block: name }).descriptor;
  if (source.shape !== dest.shape) return [];
  const allowed = inheritableKeys(dest);
  return inheritableKeys(source).filter((key) => allowed.includes(key));
};

export const replaceWithPreservedProps = (
  blocks: BlockCatalog,
  actualState: BlockState,
  intoState: BlockState,
): BlockState => {
  const into = stateParts(intoState);
  if (into.name === AIR) return intoState;
  const actual = stateParts(actualState);
  if (!Object.keys(actual.properties).length) return intoState;
  const properties: Record<string, string> = { ...into.properties };
  for (const key of compatibleKeys(blocks, actual, into.name)) {
    const value = actual.properties[key];
    if (value !== undefined) properties[key] ??= value;
  }
  return toBlockState({ name: into.name, properties }, intoState.sourceNamespace);
};

export const findExteriorOutward = (
  ctx: IndexedWeatheringContext,
  x: number,
  y: number,
  z: number,
  purpose: 'growth' | 'exposure',
): readonly [number, number] | null => {
  for (const [dx, dz] of DIRS4) {
    const nx = x + dx;
    const nz = z + dz;
    if (purpose === 'growth' && (nx < 0 || nz < 0 || nx >= ctx.size[0] || nz >= ctx.size[2]))
      continue;
    if (voxelAt(ctx, nx, y, nz) <= 0 && !ctx.exclusions().isRoomInterior(nx, y, nz)) {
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

type Footprints = readonly (number | readonly number[])[];
export type CanRemove = (cells: RemovalCells) => boolean;

export const cellIndex = ([w, , d]: IntVec3, x: number, y: number, z: number): number =>
  (y * d + z) * w + x;

/**
 * Visits removal steps in order, sharing one support tracker between their connectivity checks. The
 * tracker is built by the first check, from the grid and steps left at that point, so a rule that
 * never checks connectivity never pays for it. Glass steps are their own footprints.
 */
export const runRemovalSteps = <T>(
  ctx: IndexedWeatheringContext,
  steps: readonly T[],
  footprints: (first: number) => Footprints,
  visit: (tracked: IndexedWeatheringContext, at: T, canRemove: CanRemove) => void,
): void => {
  let support: SupportTracker | null = null;
  const tracked: IndexedWeatheringContext = {
    ...ctx,
    put: (x, y, z, state, assetAlias) => {
      ctx.put(x, y, z, state, assetAlias);
      support?.sync(cellIndex(ctx.size, x, y, z));
    },
  };
  let step = 0;
  const canRemove: CanRemove = (cells) => {
    support ??= new SupportTracker(ctx, footprints(step), step);
    return support.canRemove(step, cells);
  };
  steps.forEach((at, index) => {
    step = index;
    visit(tracked, at, canRemove);
    support?.settle(step);
  });
};
