import type { CardinalFacing } from '../../project/structure/contract';
import { parseBlockState } from '../../project/structure/state';
import type { StructureGrid } from './contract';
import type { PaletteStateMeta } from './paletteMeta';

export interface WatertightResult {
  readonly leakCount: number;
  readonly leakTargets: readonly string[];
}

const DIRS: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

const TURN_LEFT: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'west',
  west: 'south',
  south: 'east',
  east: 'north',
};

const TURN_RIGHT: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'east',
  east: 'south',
  south: 'west',
  west: 'north',
};

const OPPOSITE: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
};

const CARDINAL_STEPS: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

interface StairInfo {
  readonly facing: CardinalFacing;
  readonly half: 'bottom' | 'top';
  readonly shape: string;
}

const readStairInfo = (state: string): StairInfo | null => {
  const parsed = parseBlockState(state);
  if (!parsed.name.endsWith('_stairs')) return null;
  const f = parsed.properties.facing;
  const facing: CardinalFacing = f === 'south' || f === 'east' || f === 'west' ? f : 'north';
  const half = parsed.properties.half === 'top' ? 'top' : 'bottom';
  return { facing, half, shape: parsed.properties.shape ?? 'straight' };
};

const stairAt = (grid: StructureGrid, x: number, y: number, z: number): StairInfo | null => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return null;
  const idx = grid.voxels[(y * d + z) * w + x]!;
  return idx > 0 ? readStairInfo(grid.states[idx]!) : null;
};

const isSolidAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  const st = grid.voxels[(y * d + z) * w + x]!;
  return st > 0 && paletteMeta[st]!.descriptor.solidOpaque;
};

const hasAdjacentOrthogonalStair = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
): boolean => {
  const left = TURN_LEFT[facing];
  const right = TURN_RIGHT[facing];
  for (const [dx, dz] of CARDINAL_STEPS) {
    const nb = stairAt(grid, x + dx, y, z + dz) ?? stairAt(grid, x + dx, y + 1, z + dz);
    if (nb && nb.half === 'bottom' && (nb.facing === left || nb.facing === right)) return true;
  }
  return false;
};

const hasBuriedRoofGap = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
  info: StairInfo,
): boolean => {
  if (info.half !== 'bottom' || y + 1 >= grid.size[1]) return false;
  const [w, _h, d] = grid.size;
  const aboveIdx = grid.voxels[((y + 1) * d + z) * w + x]!;
  if (aboveIdx <= 0) return false;
  const aboveMeta = paletteMeta[aboveIdx]!;
  if (aboveMeta.isSlab) {
    return (
      !isSolidAt(grid, paletteMeta, x, y - 1, z) &&
      hasAdjacentOrthogonalStair(grid, x, y, z, info.facing)
    );
  }
  if (!aboveMeta.isStair) return false;
  const aboveInfo = readStairInfo(grid.states[aboveIdx]!);
  return Boolean(
    aboveInfo &&
    aboveInfo.half === 'bottom' &&
    (aboveInfo.facing === TURN_LEFT[info.facing] || aboveInfo.facing === TURN_RIGHT[info.facing]),
  );
};

const hasUnmiteredValley = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
  info: StairInfo,
): boolean => {
  if (info.half !== 'bottom' || info.shape !== 'straight') return false;
  const [fx, fz] = DIRS[OPPOSITE[info.facing]];
  const front = stairAt(grid, x + fx, y, z + fz);
  if (!front || front.half !== 'bottom') return false;
  const left = TURN_LEFT[info.facing];
  const right = TURN_RIGHT[info.facing];
  if (front.facing !== left && front.facing !== right) return false;
  const [sx, sz] = DIRS[front.facing];
  const side = stairAt(grid, x + sx, y, z + sz);
  return !side || side.half !== 'bottom' || side.facing !== info.facing;
};

const touchesOpenSkyAtY = (
  grid: StructureGrid,
  topCoverY: Int16Array,
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, _h, d] = grid.size;
  for (const [dx, dz] of CARDINAL_STEPS) {
    const nx = x + dx;
    const nz = z + dz;
    if (nx < 0 || nx >= w || nz < 0 || nz >= d) return true;
    if (grid.voxels[(y * d + nz) * w + nx]! <= 0 && topCoverY[nz * w + nx]! <= y) return true;
  }
  return false;
};

const isOpenPocketNeighbor = (
  grid: StructureGrid,
  topCoverY: Int16Array,
  nx: number,
  y: number,
  nz: number,
  belowIsTopStair: boolean,
): boolean => {
  const [w, _h, d] = grid.size;
  if (nx < 0 || nx >= w || nz < 0 || nz >= d) return false;
  if (grid.voxels[((y - 1) * d + nz) * w + nx]! > 0 || topCoverY[nz * w + nx]! <= y - 1) {
    return false;
  }
  return !belowIsTopStair || !touchesOpenSkyAtY(grid, topCoverY, nx, y - 1, nz);
};

const hasUnbackedValleyPocket = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  topCoverY: Int16Array,
  x: number,
  y: number,
  z: number,
  info: StairInfo,
): boolean => {
  if (info.half !== 'bottom' || y < 1) return false;
  if (info.shape !== 'inner_left' && info.shape !== 'inner_right') return false;
  if (isSolidAt(grid, paletteMeta, x, y - 1, z)) return false;
  const [w, _h, d] = grid.size;
  const belowIdx = grid.voxels[((y - 1) * d + z) * w + x]!;
  const belowIsTopStair = belowIdx > 0 && readStairInfo(grid.states[belowIdx]!)?.half === 'top';
  return CARDINAL_STEPS.some(([dx, dz]) =>
    isOpenPocketNeighbor(grid, topCoverY, x + dx, y, z + dz, belowIsTopStair),
  );
};

const isInsideDeclaredRoom = (grid: StructureGrid, x: number, y: number, z: number): boolean =>
  grid.rooms.some(
    (r) =>
      x > r.from[0] && x < r.to[0] && y > r.from[1] && y < r.to[1] && z > r.from[2] && z < r.to[2],
  );

const hasFlankingSlope = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
  dx: number,
  dz: number,
): boolean => {
  const px = -dz;
  const pz = dx;
  const sideA = stairAt(grid, x + px, y - 1, z + pz);
  const sideB = stairAt(grid, x - px, y - 1, z - pz);
  return Boolean(sideA && sideA.half === 'bottom' && sideB && sideB.half === 'bottom');
};

const isOpenRidgePocketDir = (
  grid: StructureGrid,
  topCoverY: Int16Array,
  x: number,
  y: number,
  z: number,
  dx: number,
  dz: number,
): boolean => {
  const [w, _h, d] = grid.size;
  const nx = x + dx;
  const nz = z + dz;
  if (nx < 0 || nx >= w || nz < 0 || nz >= d) return false;
  if (grid.voxels[(y * d + nz) * w + nx]! > 0) return false;
  if (!hasFlankingSlope(grid, x, y, z, dx, dz)) return false;
  const cover = topCoverY[nz * w + nx]!;
  if (cover < 0 || cover > y - 2) return false;
  for (let step = 2; step <= 4; step += 1) {
    const tx = x + dx * step;
    const tz = z + dz * step;
    if (tx < 0 || tx >= w || tz < 0 || tz >= d) break;
    if (topCoverY[tz * w + tx]! >= y - 1) return true;
  }
  return false;
};

const hasOpenRidgePocket = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  topCoverY: Int16Array,
  x: number,
  y: number,
  z: number,
  state: string,
): boolean => {
  if (y < 2 || state.includes('type=top')) return false;
  if (isSolidAt(grid, paletteMeta, x, y - 1, z) && isSolidAt(grid, paletteMeta, x, y - 2, z)) {
    return false;
  }
  return CARDINAL_STEPS.some(([dx, dz]) => isOpenRidgePocketDir(grid, topCoverY, x, y, z, dx, dz));
};

const cellHasValleyLeak = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  topCoverY: Int16Array,
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, _h, d] = grid.size;
  const idx = (y * d + z) * w + x;
  if (interiorMask[idx] === 1 || isInsideDeclaredRoom(grid, x, y, z)) return false;
  const v = grid.voxels[idx]!;
  if (v <= 0) return false;
  const meta = paletteMeta[v]!;
  if (meta.isSlab) {
    return hasOpenRidgePocket(grid, paletteMeta, topCoverY, x, y, z, grid.states[v]!);
  }
  if (!meta.isStair) return false;
  const info = readStairInfo(grid.states[v]!);
  if (!info) return false;
  return (
    hasBuriedRoofGap(grid, paletteMeta, x, y, z, info) ||
    hasUnmiteredValley(grid, x, y, z, info) ||
    hasUnbackedValleyPocket(grid, paletteMeta, topCoverY, x, y, z, info)
  );
};

/** Detects open diagonal valley gaps, buried stair notches, and unmitered roof junctions. */
export const analyzeRoofWatertightness = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  topCoverY: Int16Array,
): WatertightResult => {
  const [w, h, d] = grid.size;
  const targets: string[] = [];
  let leakCount = 0;
  for (let y = 1; y < h; y += 1) {
    for (let z = 0; z < d; z += 1) {
      for (let x = 0; x < w; x += 1) {
        if (!cellHasValleyLeak(grid, paletteMeta, interiorMask, topCoverY, x, y, z)) continue;
        leakCount += 1;
        if (targets.length < 4) targets.push(`valley(${x},${y},${z})`);
      }
    }
  }
  return { leakCount, leakTargets: targets };
};
