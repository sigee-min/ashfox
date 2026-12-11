import { CUBE_FACE_FRAMES } from '../../../model/scene';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { BayGlazingFootprint, StructureGrid, StructureOpeningMeta } from '../contract';
import { voxelAt } from '../gridQuery';
import { describeBlockState, isGlazedPane } from '../tiles/blocks';
import {
  SUBVOXEL_UNITS_PER_BLOCK as U,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type OpeningGlazingBox,
} from './contract';

type HorizontalAxis = 0 | 2;
type GlazingGrid = Omit<
  Pick<StructureGrid, 'size' | 'states' | 'customTags' | 'voxels'>,
  'voxels'
> & {
  readonly voxels: ArrayLike<number>;
};

const FRAME_INSET = 1;
const PANE_INSET = U / 2 - 1;
const wallAxis = (wall: CardinalFacing): HorizontalAxis =>
  CUBE_FACE_FRAMES[wall].axes[0] === 0 ? 0 : 2;
const across = (axis: HorizontalAxis): HorizontalAxis => (axis === 0 ? 2 : 0);

interface PaneRun {
  readonly start: number;
  readonly end: number;
  readonly joinsFront: boolean;
}

interface PaneRect extends PaneRun {
  readonly minY: number;
  maxY: number;
}

const paneBox = (
  footprint: BayGlazingFootprint,
  axis: HorizontalAxis,
  rect: PaneRect,
  frontSign: number,
): OpeningGlazingBox => {
  const normal = across(axis);
  const from: [number, number, number] = [0, 0, 0];
  const to: [number, number, number] = [0, 0, 0];
  from[normal] = footprint.from[normal] * U + PANE_INSET;
  to[normal] = (footprint.from[normal] + 1) * U - PANE_INSET;
  // Only the original outer edges are inset. Adjacent split rectangles share a face.
  from[axis] = rect.start * U + (rect.start === footprint.from[axis] ? FRAME_INSET : 0);
  to[axis] = (rect.end + 1) * U - (rect.end === footprint.to[axis] ? FRAME_INSET : 0);
  from[1] = rect.minY * U + (rect.minY === footprint.from[1] ? FRAME_INSET : 0);
  to[1] = (rect.maxY + 1) * U - (rect.maxY === footprint.to[1] ? FRAME_INSET : 0);
  // A surviving corner runs through the shared face to the near edge of the front pane.
  if (rect.joinsFront) {
    if (frontSign > 0) to[axis] += FRAME_INSET + PANE_INSET;
    else from[axis] -= FRAME_INSET + PANE_INSET;
  }
  return { role: footprint.role, from_16: from, to_16: to };
};

export const flatGlazing = (op: InteriorOpeningSpan): readonly OpeningGlazingBox[] => {
  if (op.kind !== 'window') return [];
  const axis = across(wallAxis(op.wall));
  const rect = {
    start: op.from[axis],
    end: op.to[axis],
    minY: op.from[1],
    maxY: op.to[1],
    joinsFront: false,
  };
  return [paneBox({ role: 'front', from: op.from, to: op.to }, axis, rect, 0)];
};

const isReplaceable = (grid: GlazingGrid, x: number, y: number, z: number): boolean => {
  const v = voxelAt(grid, x, y, z);
  if (v <= 0) return false;
  const [w, , d] = grid.size;
  return (
    grid.customTags[(y * d + z) * w + x] === null &&
    isGlazedPane(describeBlockState(grid.states[v]!))
  );
};

const rowRuns = (
  first: number,
  last: number,
  cellJoin: (u: number) => boolean | undefined,
): readonly PaneRun[] => {
  const runs: PaneRun[] = [];
  let start = first;
  let joinsFront = cellJoin(first);
  for (let u = first + 1; u <= last + 1; u += 1) {
    const next = u <= last ? cellJoin(u) : undefined;
    if (next === joinsFront) continue;
    if (joinsFront !== undefined) runs.push({ start, end: u - 1, joinsFront });
    start = u;
    joinsFront = next;
  }
  return runs;
};

const clipFootprint = (
  grid: GlazingGrid,
  footprint: BayGlazingFootprint,
  wall: CardinalFacing,
): readonly OpeningGlazingBox[] => {
  const side = footprint.role === 'side';
  const normal = wallAxis(wall);
  const axis = side ? normal : across(normal);
  const [dx, , dz] = CUBE_FACE_FRAMES[wall].normal;
  const fixed = footprint.from[across(axis)];
  const rects: PaneRect[] = [];
  let previous = new Map<string, PaneRect>();
  for (let y = footprint.from[1]; y <= footprint.to[1]; y += 1) {
    const runs = rowRuns(footprint.from[axis], footprint.to[axis], (u) => {
      const [x, z] = axis === 0 ? [u, fixed] : [fixed, u];
      if (!isReplaceable(grid, x, y, z)) return undefined;
      return side && isReplaceable(grid, x + dx, y, z + dz);
    });
    const current = new Map<string, PaneRect>();
    for (const run of runs) {
      const key = `${run.start}:${run.end}:${run.joinsFront}`;
      const existing = previous.get(key);
      const rect = existing ?? { ...run, minY: y, maxY: y };
      rect.maxY = y;
      current.set(key, rect);
      if (!existing) rects.push(rect);
    }
    previous = current;
  }
  return rects.map((rect) => paneBox(footprint, axis, rect, CUBE_FACE_FRAMES[wall].normalSign));
};

/** Resolves the planned bay footprint after all room voxel reconciliation has finished. */
export const resolveRoomGlazing = (
  grid: GlazingGrid,
  room: InteriorRoomInput,
  metas: readonly StructureOpeningMeta[],
): InteriorRoomInput => ({
  ...room,
  openings: room.openings.map((opening, i) => {
    const footprint = metas[i]?.bayGlazingFootprint;
    if (!footprint) return opening;
    return {
      ...opening,
      glazing: footprint.flatMap((span) => clipFootprint(grid, span, opening.wall)),
    };
  }),
});
