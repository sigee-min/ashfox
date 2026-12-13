import { describeBlockState, type BlockShapeKind } from '../tiles/blocks';
import type { IntVec3 } from '../../../project/structure/contract';
import { formatBlockState, parseBlockState } from '../../../project/structure/state';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { DIR_OFFSETS6, DIRS4, voxelAt } from '../gridQuery';
import type { WeatheringExclusions } from './exclusions';

export interface WeatheringContext {
  readonly groundY: number;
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
  readonly isEmptyWrite: (state: string) => boolean;
  readonly put: (x: number, y: number, z: number, state: string, assetAlias: string | null) => void;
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
  actualState: string,
  targetState: string | null,
  fallbackCheck: (baseName: string) => boolean,
): boolean => {
  const name = parseBlockState(actualState).name;
  if (targetState !== null) return name === parseBlockState(targetState).name;
  return fallbackCheck(name);
};

// Only properties common to every block with the shape can transfer by shape alone.
const connections = ['north', 'east', 'south', 'west', 'waterlogged'];
const sharedProperties: Partial<Record<BlockShapeKind, readonly string[]>> = {
  stair: ['facing', 'half', 'shape', 'waterlogged'],
  fence: connections,
  pane: connections,
  wall: [...connections, 'up'],
  door: ['facing', 'half', 'hinge', 'open', 'powered'],
  trapdoor: ['facing', 'half', 'open', 'powered', 'waterlogged'],
  lantern: ['hanging', 'waterlogged'],
  bed: ['facing', 'occupied', 'part'],
  chest: ['facing', 'type', 'waterlogged'],
  ladder: ['facing', 'waterlogged'],
  campfire: ['facing', 'lit', 'signal_fire', 'waterlogged'],
  anvil: ['facing'],
};

const compatibleKeys = (
  actual: ReturnType<typeof parseBlockState>,
  name: string,
): readonly string[] => {
  if (actual.name === name) return Object.keys(actual.properties);
  const source = describeBlockState(actual.name);
  const dest = describeBlockState(name);
  if (source.shape !== dest.shape) return [];
  // Full cubes share geometry across unrelated states. Only shared traits carry properties.
  if (dest.pillar && source.pillar) return ['axis'];
  if (dest.interact === 'furnace' && source.interact === 'furnace') return ['facing', 'lit'];
  if (dest.shape === 'slab' && !dest.furniture && !source.furniture) return ['type', 'waterlogged'];
  return sharedProperties[dest.shape] ?? [];
};

export const replaceWithPreservedProps = (actualState: string, intoState: string): string => {
  const into = parseBlockState(intoState);
  if (into.name === 'minecraft:air') return into.name;
  if (!actualState.includes('[')) return intoState;
  const actual = parseBlockState(actualState);
  const properties: Record<string, string> = { ...into.properties };
  for (const key of compatibleKeys(actual, into.name)) {
    const value = actual.properties[key];
    if (value !== undefined) properties[key] ??= value;
  }
  return formatBlockState({ name: into.name, properties });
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
