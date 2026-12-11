import type { CardinalFacing } from '../../project/structure/contract';
import type { AuditSuggestedFix } from '../contract';
import type { StructureGrid } from '../../compiler/structure/contract';
import { classifyRoomCell } from '../../compiler/structure/ops/octagon';
import type { PaletteStateMeta, StairInfo } from './paletteMeta';

export interface WatertightResult {
  readonly leakCount: number;
  readonly leakTargets: readonly string[];
  readonly suggestedFix?: AuditSuggestedFix;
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

const stairAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): StairInfo | null => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return null;
  const idx = grid.voxels[(y * d + z) * w + x]!;
  return idx > 0 ? paletteMeta[idx]!.stairInfo : null;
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
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
): boolean => {
  const left = TURN_LEFT[facing];
  const right = TURN_RIGHT[facing];
  for (const [dx, dz] of CARDINAL_STEPS) {
    const nb =
      stairAt(grid, paletteMeta, x + dx, y, z + dz) ??
      stairAt(grid, paletteMeta, x + dx, y + 1, z + dz);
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
      hasAdjacentOrthogonalStair(grid, paletteMeta, x, y, z, info.facing)
    );
  }
  const aboveInfo = aboveMeta.stairInfo;
  return Boolean(
    aboveInfo &&
    aboveInfo.half === 'bottom' &&
    (aboveInfo.facing === TURN_LEFT[info.facing] || aboveInfo.facing === TURN_RIGHT[info.facing]),
  );
};

const hasUnmiteredValley = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
  info: StairInfo,
): boolean => {
  if (info.half !== 'bottom' || info.shape !== 'straight') return false;
  const [fx, fz] = DIRS[OPPOSITE[info.facing]];
  const front = stairAt(grid, paletteMeta, x + fx, y, z + fz);
  if (!front || front.half !== 'bottom') return false;
  const left = TURN_LEFT[info.facing];
  const right = TURN_RIGHT[info.facing];
  if (front.facing !== left && front.facing !== right) return false;
  const [sx, sz] = DIRS[front.facing];
  const side = stairAt(grid, paletteMeta, x + sx, y, z + sz);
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
  const belowIsTopStair = belowIdx > 0 && paletteMeta[belowIdx]!.stairInfo?.half === 'top';
  return CARDINAL_STEPS.some(([dx, dz]) =>
    isOpenPocketNeighbor(grid, topCoverY, x + dx, y, z + dz, belowIsTopStair),
  );
};

const isInsideDeclaredRoom = (grid: StructureGrid, x: number, y: number, z: number): boolean =>
  grid.rooms.some((r) => classifyRoomCell(r, x, y, z) === 'interior');

const hasFlankingSlope = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
  dx: number,
  dz: number,
): boolean => {
  const px = -dz;
  const pz = dx;
  const sideA = stairAt(grid, paletteMeta, x + px, y - 1, z + pz);
  const sideB = stairAt(grid, paletteMeta, x - px, y - 1, z - pz);
  return Boolean(sideA && sideA.half === 'bottom' && sideB && sideB.half === 'bottom');
};

const isOpenRidgePocketDir = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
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
  if (!hasFlankingSlope(grid, paletteMeta, x, y, z, dx, dz)) return false;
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

const findOpenRidgePocketCoord = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  topCoverY: Int16Array,
  x: number,
  y: number,
  z: number,
  isTopSlab: boolean,
): readonly [number, number, number] | null => {
  if (y < 2 || isTopSlab) return null;
  if (isSolidAt(grid, paletteMeta, x, y - 1, z) && isSolidAt(grid, paletteMeta, x, y - 2, z)) {
    return null;
  }
  for (const [dx, dz] of CARDINAL_STEPS) {
    if (isOpenRidgePocketDir(grid, paletteMeta, topCoverY, x, y, z, dx, dz))
      return [x + dx, y, z + dz];
  }
  return null;
};

const detectCellValleyFix = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  topCoverY: Int16Array,
  x: number,
  y: number,
  z: number,
): AuditSuggestedFix | null => {
  const [w, _h, d] = grid.size;
  const idx = (y * d + z) * w + x;
  const v = grid.voxels[idx]!;
  if (v <= 0) return null;
  const meta = paletteMeta[v]!;
  if (!meta.isSlab && !meta.isStair) return null;
  if (interiorMask[idx] === 1 || isInsideDeclaredRoom(grid, x, y, z)) return null;
  const target = `valley(${x},${y},${z})`;
  if (meta.isSlab) {
    const gap = findOpenRidgePocketCoord(grid, paletteMeta, topCoverY, x, y, z, meta.isTopSlab);
    if (!gap) return null;
    return {
      target,
      field: 'ridge_cap',
      delta: gap,
      hint: `Fill open ridge pocket gap at voxel (${gap[0]}, ${gap[1]}, ${gap[2]}) adjacent to slab (${x}, ${y}, ${z}).`,
    };
  }
  const info = meta.stairInfo;
  if (!info) return null;
  if (hasBuriedRoofGap(grid, paletteMeta, x, y, z, info)) {
    return {
      target,
      field: 'roof_pitch',
      delta: [x, y + 1, z],
      hint: `Remove buried orthogonal roof block above stair at voxel (${x}, ${y + 1}, ${z}) or raise stair at (${x}, ${y}, ${z}).`,
    };
  }
  if (hasUnmiteredValley(grid, paletteMeta, x, y, z, info)) {
    return {
      target,
      field: 'stair_shape',
      delta: [x, y, z],
      hint: `Miter valley stair at voxel (${x}, ${y}, ${z}) with shape=inner_left or shape=inner_right.`,
    };
  }
  if (hasUnbackedValleyPocket(grid, paletteMeta, topCoverY, x, y, z, info)) {
    return {
      target,
      field: 'rafter_backing',
      delta: [x, y - 1, z],
      hint: `Place solid rafter backing block under valley stair at voxel (${x}, ${y - 1}, ${z}).`,
    };
  }
  return null;
};

interface WatertightAcc {
  leakCount: number;
  readonly targets: string[];
  suggestedFix?: AuditSuggestedFix;
}

const scanWatertightRow = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  topCoverY: Int16Array,
  y: number,
  z: number,
  acc: WatertightAcc,
): void => {
  const w = grid.size[0];
  for (let x = 0; x < w; x += 1) {
    const fix = detectCellValleyFix(grid, paletteMeta, interiorMask, topCoverY, x, y, z);
    if (!fix) continue;
    acc.leakCount += 1;
    if (!acc.suggestedFix) acc.suggestedFix = fix;
    if (acc.targets.length < 4) acc.targets.push(`valley(${x},${y},${z})`);
  }
};

/** Detects open diagonal valley gaps, buried stair notches, and unmitered roof junctions. */
export const analyzeRoofWatertightness = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  topCoverY: Int16Array,
): WatertightResult => {
  const [, h, d] = grid.size;
  const acc: WatertightAcc = { leakCount: 0, targets: [] };
  for (let y = 1; y < h; y += 1) {
    for (let z = 0; z < d; z += 1) {
      scanWatertightRow(grid, paletteMeta, interiorMask, topCoverY, y, z, acc);
    }
  }
  return {
    leakCount: acc.leakCount,
    leakTargets: acc.targets,
    ...(acc.suggestedFix ? { suggestedFix: acc.suggestedFix } : {}),
  };
};
