import { voxelAt } from '../../structure/gridQuery';
import { structureFrameOffset } from '../../structure/meta/frame';
import { describeBlockState } from '../../structure/tiles/blocks';
import type { WorldCompiledPlacement, WorldStructureRef } from '../contract';
import { isPointInPlacement, placementLocalOffset } from '../footprint';
import type { PlannedPlacementEntry, Xz } from './contract';

type Grid = NonNullable<WorldStructureRef['grid']>;

/** Headroom a person or a stack of barrels needs over open ground. */
const HEADROOM = 3;
/** Porches and eaves deeper than this belong to the building, not to the street. */
const MAX_RECESS = 3;

/** First grid layer standing on the ground; basements lie below it. */
export const groundLayer = (grid: Grid): number => -(grid.originY ?? 0);

export const isOpenVoxel = (grid: Grid, x: number, y: number, z: number): boolean =>
  voxelAt(grid, x, y, z) < 1;

/** True for a full opaque block that can carry a bracket, a rope or a leaning stack. */
export const isMasonry = (
  ref: WorldStructureRef,
  grid: Grid,
  x: number,
  y: number,
  z: number,
): boolean => {
  const state = voxelAt(grid, x, y, z);
  if (state < 1) return false;
  const block = ref.blockDescriptors?.[state] ?? describeBlockState(grid.states[state]!);
  return block.solidOpaque;
};

const gridCell = (
  placement: WorldCompiledPlacement,
  grid: Grid,
  wx: number,
  wy: number,
  wz: number,
) => {
  const [ox, oy, oz] = structureFrameOffset(grid);
  const [lx, lz] = placementLocalOffset(placement, wx, wz);
  return [
    Math.floor(lx - ox),
    Math.floor(wy - placement.position[1] - oy),
    Math.floor(lz - oz),
  ] as const;
};

const isOpenColumn = (grid: Grid, x: number, y: number, z: number): boolean => {
  for (let h = 0; h < HEADROOM; h += 1) if (!isOpenVoxel(grid, x, y + h, z)) return false;
  return true;
};

/**
 * Whether a world point inside a building's footprint is really open ground: under its eaves or
 * beside a recessed wall. A building without voxels fills its whole footprint.
 */
export const isUnbuiltGround = (
  entry: Pick<PlannedPlacementEntry, 'placement' | 'structureRef'>,
  [wx, wz]: Xz,
): boolean => {
  if (!isPointInPlacement(entry.placement, wx, wz)) return true;
  const grid = entry.structureRef?.grid;
  if (!grid) return false;
  const { placement } = entry;
  return isOpenColumn(grid, ...gridCell(placement, grid, wx, placement.padElevation, wz));
};

/** Outward heading of a wall in the building's own frame; the front looks along +Z. */
export type WallSide = 'front' | 'right' | 'back' | 'left';

/** A straight length of outer wall with open ground at its foot, in the structure frame. */
export interface WallRun {
  readonly side: WallSide;
  /** Distance of the wall face from the building's centre, along the outward heading. */
  readonly faceM: number;
  /** Extent along the wall; `x` for front and back walls, `z` for the two sides. */
  readonly from: number;
  readonly to: number;
  /** Solid to two metres: nothing tall stands in front of a window. */
  readonly blind: boolean;
}

interface SideFrame {
  readonly side: WallSide;
  readonly out: Xz;
}

const SIDES: readonly SideFrame[] = [
  { side: 'front', out: [0, 1] },
  { side: 'right', out: [1, 0] },
  { side: 'back', out: [0, -1] },
  { side: 'left', out: [-1, 0] },
];

export const wallOutward = (side: WallSide): Xz => SIDES.find((s) => s.side === side)!.out;

interface WallCell {
  readonly face: number;
  readonly blind: boolean;
}

/** First wall block met walking in from outside along one lane of cells. */
const wallCell = (
  ref: WorldStructureRef,
  grid: Grid,
  [nx, nz]: Xz,
  along: number,
): WallCell | null => {
  const depth = nx !== 0 ? grid.size[0] : grid.size[2];
  const y = groundLayer(grid);
  for (let i = 0; i <= MAX_RECESS; i += 1) {
    const at = nx + nz > 0 ? depth - 1 - i : i;
    const [x, z] = nx !== 0 ? [at, along] : [along, at];
    if (isOpenColumn(grid, x, y, z)) continue;
    if (!isMasonry(ref, grid, x, y, z)) return null;
    return { face: depth * 0.5 - i, blind: isMasonry(ref, grid, x, y + 1, z) };
  }
  return null;
};

const sideRuns = (ref: WorldStructureRef, grid: Grid, { side, out }: SideFrame): WallRun[] => {
  const length = out[0] !== 0 ? grid.size[2] : grid.size[0];
  const runs: WallRun[] = [];
  for (let along = 0; along < length; along += 1) {
    const cell = wallCell(ref, grid, out, along);
    if (!cell) continue;
    const from = along - length * 0.5;
    const last = runs[runs.length - 1];
    if (last && last.to === from && last.faceM === cell.face && last.blind === cell.blind) {
      runs[runs.length - 1] = { ...last, to: from + 1 };
    } else {
      runs.push({
        side,
        faceM: cell.face,
        from,
        to: from + 1,
        blind: cell.blind,
      });
    }
  }
  return runs;
};

/** The outer walls of a building as it was really built, or its footprint if it has no voxels. */
export const wallRuns = (
  ref: WorldStructureRef | undefined,
  footprint: WorldCompiledPlacement['footprint'],
): readonly WallRun[] => {
  const grid = ref?.grid;
  if (grid) return SIDES.flatMap((s) => sideRuns(ref, grid, s));
  return SIDES.map(({ side, out }) => {
    const [half, faceM] = out[0] !== 0 ? [footprint[1], footprint[0]] : footprint;
    return {
      side,
      faceM: faceM * 0.5,
      from: -half * 0.5,
      to: half * 0.5,
      blind: true,
    };
  });
};

/** What a building has standing at a world height above one point. */
type WallHit = 'open' | 'solid' | 'fragile';

/** Looks up the block a building has at `(wx, wy, wz)`; ropes may only be tied to `solid` ones. */
export const buildingAt = (
  { placement, structureRef }: Pick<PlannedPlacementEntry, 'placement' | 'structureRef'>,
  wx: number,
  wy: number,
  wz: number,
): WallHit => {
  if (!isPointInPlacement(placement, wx, wz)) return 'open';
  const grid = structureRef?.grid;
  if (!grid) {
    const above = wy - placement.position[1];
    return above >= 0 && above < (structureRef?.size[1] ?? 0) * 0.5 ? 'solid' : 'open';
  }
  const [x, y, z] = gridCell(placement, grid, wx, wy, wz);
  if (isOpenVoxel(grid, x, y, z)) return 'open';
  return isMasonry(structureRef, grid, x, y, z) ? 'solid' : 'fragile';
};
