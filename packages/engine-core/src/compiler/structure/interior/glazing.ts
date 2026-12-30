import { brickField, fillBox, type BrickField } from '../bricks';
import { normalize3 } from '../../../math/vec3';
import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES } from '../../../model/scene';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type BayGlazingFootprint,
  type InteriorRoomInput,
  type StructureGrid,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  type RoomOpeningRecord,
  type SubVoxelBoxIR,
} from '../contract';

import { OPPOSITE, OUTWARD, voxelAt } from '../spatial';
import { defaultBlock, describeBlockState, isGlazedPane, type StructureCatalog } from '../tiles';

type OpeningGlazingBox = Pick<SubVoxelBoxIR, 'from_16' | 'to_16'>;

const U = SUBVOXEL_UNITS_PER_BLOCK;
const firstCell = (from: number): number => Math.max(0, Math.floor(from / U));

const endCell = (to: number, limit: number): number =>
  Math.min(limit, Math.floor((to - 0.01) / U) + 1);

const addPane = (coverage: BrickField, size: IntVec3, box: SubVoxelBoxIR): void => {
  const [w, h, d] = size;
  const [fx, fy, fz] = box.from_16;
  const [tx, ty, tz] = box.to_16;
  const x0 = firstCell(fx);
  const x1 = endCell(tx, w);
  const y0 = firstCell(fy);
  const y1 = endCell(ty, h);
  const z0 = firstCell(fz);
  const z1 = endCell(tz, d);
  if (!(x0 < x1 && y0 < y1 && z0 < z1)) return;

  fillBox(coverage, [x0, y0, z0], [x1 - 1, y1 - 1, z1 - 1], 1);
};
export const buildWindowCoverage = (
  grid: Pick<StructureGrid, 'size' | 'openings'>,
  maxY: number,
) => {
  const [w, , d] = grid.size;
  const coverage = brickField([w, Math.ceil(maxY), d]);
  for (const { glazing } of grid.openings)
    for (const box of glazing?.boxes ?? []) addPane(coverage, coverage.size, box);
  return coverage;
};

type HorizontalAxis = 0 | 2;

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
  return { from_16: from, to_16: to };
};

const isReplaceable = (grid: StructureGrid, x: number, y: number, z: number): boolean => {
  const v = voxelAt(grid, x, y, z);
  if (v <= 0) return false;
  const [w, , d] = grid.size;
  return (
    !grid.customTags.has((y * d + z) * w + x) && isGlazedPane(describeBlockState(grid.states[v]!))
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
  grid: StructureGrid,
  footprint: BayGlazingFootprint,
  op: StructureOpeningMeta,
): readonly OpeningGlazingBox[] => {
  const { wall } = op;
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
      const along = across(normal);
      const cell = along === 0 ? x : z;
      if (cell < op.from[along] || cell > op.to[along] || y < op.from[1] || y > op.to[1])
        return undefined;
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

const inwardVec = (wall: CardinalFacing): Vec3 => {
  const [x, z] = OUTWARD[OPPOSITE[wall]];
  return [x, 0, z];
};

const normalize = (v: Vec3): Vec3 => normalize3(v, 1e-6, [0, -1, 0]);

const isLitOpening = (op: StructureOpeningMeta): boolean =>
  op.kind === 'window' || op.kind === 'bay_window' || op.kind === 'arch' || op.kind === 'arcade';

/** Counts room openings facing the authored (or default) sun direction for the interior audit. */
export const countSunlitOpenings = (room: InteriorRoomInput, sunDir?: Vec3): number => {
  const firstLit = room.openings.find(isLitOpening);
  if (!firstLit) return 0;
  const effectiveSun = sunDir
    ? normalize(sunDir)
    : (([x, , z]) => normalize([x * 0.65 + 0.12, -0.72, z * 0.65 + 0.12]))(
        inwardVec(firstLit.side),
      );
  let count = 0;
  for (const opening of room.openings) {
    if (!isLitOpening(opening)) continue;
    const inward = inwardVec(opening.side);
    if (
      effectiveSun[0] * inward[0] + effectiveSun[1] * inward[1] + effectiveSun[2] * inward[2] >
      0.05
    ) {
      count += 1;
    }
  }
  return count;
};

// Flat panes span their authored frame behind later masonry. Coverage only
// replaces glass voxels, so the masonry still occludes the window.
const flatGlazing = (op: StructureOpeningMeta): OpeningGlazingBox => {
  const axis = across(wallAxis(op.side));
  const rect = {
    start: op.from[axis],
    end: op.to[axis],
    minY: op.from[1],
    maxY: op.to[1],
    joinsFront: false,
  };
  return paneBox({ role: 'front', from: op.from, to: op.to }, axis, rect, 0);
};

/** Resolve the glazing of one room boundary after all cuts and shared wall splits. */
export const resolveRoomGlazing = (
  catalog: StructureCatalog,
  grid: StructureGrid,
  room: StructureRoomMeta,
  op: StructureOpeningMeta,
  record: RoomOpeningRecord,
  exterior: boolean,
) => {
  const spans = op.glazingFootprint;
  if (!room.enclosed || !spans) return { opening: op, record };
  const boxes: OpeningGlazingBox[] = [];
  let front: OpeningGlazingBox | undefined;
  if (spans === 'flat') {
    front = flatGlazing(op);
    boxes.push(front);
  } else {
    for (const span of spans) {
      const panes = clipFootprint(grid, span, op);
      if (span.role === 'front') front = panes[0];
      boxes.push(...panes);
    }
  }
  if (!boxes.length) return { opening: op, record };
  if (front && exterior) {
    const axis = wallAxis(op.side);
    const center = (front.from_16[axis] + front.to_16[axis]) / 2;
    // A bay front may lie beyond the entire reveal.
    const fraction = (center - record.rect[axis]) / (record.rect[axis + 3]! - record.rect[axis]);
    record = {
      ...record,
      revealSplit: clamp01(record.outward[axis] > 0 ? fraction : 1 - fraction),
    };
  }
  const tile = catalog.blocks.get(defaultBlock(catalog.blocks, 'glazing').block)?.value.surface;
  if (!tile) throw new Error(`Missing glazing surface for room "${op.room}".`);
  const opening: StructureOpeningMeta = {
    ...op,
    glazing: {
      exterior,
      floorY: (room.from[1] + 1) * U,
      boxes: boxes.map(({ from_16, to_16 }, index): SubVoxelBoxIR => ({
        id: `${room.name}_${record.id}_pane_${index}`,
        from_16,
        to_16,
        collides: false,
        contactShade: false,
        lightSource: false,
        fixture: 'pane',
        tile_id: tile,
        layer: 'translucent',
        color_tint: op.stainedGlassColor ?? '#ffffff',
        semantic_tag: 'window_pane_double_sided',
      })),
    },
  };
  return { opening, record };
};
