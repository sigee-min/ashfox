import { addScaled3, normalize3 } from '../../../math/vec3';
import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES } from '../../../model/scene';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  openingId,
  SUBVOXEL_UNITS_PER_BLOCK,
  type BayGlazingFootprint,
  type InteriorRoomInput,
  type InteriorSunShaftConfig,
  type InteriorSunShaftQuad,
  type StructureGrid,
  type StructureOpeningMeta,
  type SubVoxelBoxIR,
  type TranslucentWindowPane,
} from '../contract';

type OpeningGlazingBox = Pick<SubVoxelBoxIR, 'from_16' | 'to_16'> & {
  readonly role: 'front' | 'side';
};

const resolvedGlazing = new WeakMap<StructureOpeningMeta, readonly OpeningGlazingBox[]>();
import { OPPOSITE, OUTWARD, voxelAt } from '../spatial';
import { describeBlockState, isGlazedPane, type StructureCatalog } from '../tiles';

const U = SUBVOXEL_UNITS_PER_BLOCK;
const firstCell = (from: number): number => Math.max(0, Math.floor(from / U));

const endCell = (to: number, limit: number): number =>
  Math.min(limit, Math.floor((to - 0.01) / U) + 1);

const addPane = (deltas: Int32Array, size: IntVec3, box: SubVoxelBoxIR): void => {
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

  // The leading sentinel on each axis holds the zero prefix before the grid.
  const rowStride = w + 2;
  const layerStride = rowStride * (d + 2);
  const nearBottom = (y0 + 1) * layerStride + (z0 + 1) * rowStride + 1;
  const farBottom = nearBottom + (z1 - z0) * rowStride;
  const nearTop = nearBottom + (y1 - y0) * layerStride;
  const farTop = nearTop + (z1 - z0) * rowStride;
  deltas[nearBottom + x0]! += 1;
  deltas[nearBottom + x1]! -= 1;
  deltas[farBottom + x0]! -= 1;
  deltas[farBottom + x1]! += 1;
  deltas[nearTop + x0]! -= 1;
  deltas[nearTop + x1]! += 1;
  deltas[farTop + x0]! += 1;
  deltas[farTop + x1]! -= 1;
};

const accumulateCoverage = (deltas: Int32Array, [w, h, d]: IntVec3): Uint8Array => {
  const coverage = new Uint8Array(w * h * d);
  const rowStride = w + 2;
  const layerStride = rowStride * (d + 2);
  let voxel = 0;
  for (let y = 1; y <= h; y += 1) {
    for (let z = 1; z <= d; z += 1) {
      const rowStart = y * layerStride + z * rowStride;
      let xPrefix = 0;
      for (let x = 1; x <= w; x += 1) {
        const i = rowStart + x;
        xPrefix += deltas[i]!;
        // Integrate the current X prefix with the already integrated rows and layers.
        const count =
          xPrefix +
          deltas[i - rowStride]! +
          deltas[i - layerStride]! -
          deltas[i - layerStride - rowStride]!;
        deltas[i] = count;
        coverage[voxel++] = count > 0 ? 1 : 0;
      }
    }
  }
  return coverage;
};

/** Marks the union of pane bounds in voxel order in O(panes + visible grid volume). */
export const buildWindowCoverage = (
  grid: Pick<StructureGrid, 'size' | 'interiors'>,
  maxY: number,
): ArrayLike<number> | undefined => {
  if (!grid.interiors?.length || !(maxY > 0)) return undefined;
  const [w, , d] = grid.size;
  const h = Math.ceil(maxY);
  const size: IntVec3 = [w, h, d];
  let deltas: Int32Array | undefined;
  for (const room of grid.interiors) {
    for (const pane of room.window_panes) {
      deltas ??= new Int32Array((w + 2) * (h + 2) * (d + 2));
      addPane(deltas, size, pane.box);
    }
  }
  return deltas && accumulateCoverage(deltas, size);
};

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

const flatGlazing = (op: StructureOpeningMeta): readonly OpeningGlazingBox[] => {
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
export const resolveRoomGlazing = (grid: GlazingGrid, room: InteriorRoomInput): void => {
  for (const opening of room.openings) {
    if (!opening.bayGlazingFootprint) continue;
    resolvedGlazing.set(
      opening,
      opening.bayGlazingFootprint.flatMap((span) => clipFootprint(grid, span, opening.wall)),
    );
  }
};

const inwardVec = (wall: CardinalFacing): Vec3 => {
  const [x, z] = OUTWARD[OPPOSITE[wall]];
  return [x, 0, z];
};

const tangentVec = (wall: CardinalFacing): Vec3 =>
  wall === 'north' || wall === 'south' ? [1, 0, 0] : [0, 0, 1];

const normalize = (v: Vec3): Vec3 => normalize3(v, 1e-6, [0, -1, 0]);

const isLitOpening = (op: StructureOpeningMeta): boolean =>
  op.kind === 'window' || op.kind === 'bay_window' || op.kind === 'arch' || op.kind === 'arcade';

const defaultSunForRoom = (room: InteriorRoomInput, cfg: InteriorSunShaftConfig): Vec3 => {
  const win = room.openings.find(isLitOpening);
  if (!win) return normalize(cfg.sun_dir);
  const inward = inwardVec(win.wall);
  return normalize([inward[0] * 0.65 + 0.12, -0.72, inward[2] * 0.65 + 0.12]);
};

const buildShaftSliceQuad = (
  room: InteriorRoomInput,
  op: StructureOpeningMeta,
  opId: string,
  rayDir: Vec3,
  cfg: InteriorSunShaftConfig,
  sliceIdx: number,
): InteriorSunShaftQuad => {
  const inward = inwardVec(op.wall);
  const tangent = tangentVec(op.wall);
  const cx = (op.from[0] + op.to[0] + 1) * 0.5;
  const cy = (op.from[1] + op.to[1] + 1) * 0.5;
  const cz = (op.from[2] + op.to[2] + 1) * 0.5;
  const span =
    op.wall === 'north' || op.wall === 'south'
      ? op.to[0] - op.from[0] + 1
      : op.to[2] - op.from[2] + 1;
  const halfW = Math.max(0.35, span * 0.42);
  const originCenter: Vec3 = [
    cx + inward[0] * 0.35,
    cy + (sliceIdx === 1 ? 0.25 : 0),
    cz + inward[2] * 0.35,
  ];
  const floorY = room.bounds_from[1] + 1.02;
  const downward = rayDir[1] < 0;
  const patchDistance = downward ? (floorY - originCenter[1]) / rayDir[1] : cfg.shaft_length_b;
  const floorPatch: Vec3 = [
    originCenter[0] + rayDir[0] * patchDistance,
    floorY,
    originCenter[2] + rayDir[2] * patchDistance,
  ];
  const endCenter =
    downward && patchDistance <= cfg.shaft_length_b
      ? floorPatch
      : addScaled3(originCenter, rayDir, cfg.shaft_length_b);
  // Keep both slices parallel to the floor across their width, including the raised slice.
  const spread = halfW * 1.28;
  return {
    id: `${room.room_id}_shaft_${opId}_${sliceIdx}`,
    opening_id: opId,
    corners: [
      addScaled3(originCenter, tangent, -halfW),
      addScaled3(originCenter, tangent, halfW),
      addScaled3(endCenter, tangent, spread),
      addScaled3(endCenter, tangent, -spread),
    ],
    alpha_top: clamp01(cfg.intensity * (sliceIdx === 0 ? 0.55 : 0.38)),
    alpha_bottom: 0.02,
    floor_patch_center: floorPatch,
  };
};

/**
 * Sunlit-opening hints: one volume per sunlit opening slice, aimed along the authored sun
 * direction. They are descriptors only and never reach the baked mesh or `COLOR_0`; the
 * engine renders daylight from its own sun through the compiled openings.
 */
export const generateInteriorSunShafts = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  config?: Partial<InteriorSunShaftConfig>,
): readonly InteriorSunShaftQuad[] => {
  const { mood } = room.style_dna;
  const { sun_dir, intensity, shaft_length_b } = catalog.mood(mood, room.room_id);
  const cfg = { sun_dir, intensity, shaft_length_b, mood, ...config };
  const effectiveSun = config?.sun_dir ? normalize(config.sun_dir) : defaultSunForRoom(room, cfg);
  const quads: InteriorSunShaftQuad[] = [];
  for (const [idx, opening] of room.openings.entries()) {
    if (!isLitOpening(opening)) continue;
    const inward = inwardVec(opening.wall);
    if (
      effectiveSun[0] * inward[0] + effectiveSun[1] * inward[1] + effectiveSun[2] * inward[2] <=
      0.05
    )
      continue;
    const opId = openingId(opening, idx);
    quads.push(
      buildShaftSliceQuad(room, opening, opId, effectiveSun, cfg, 0),
      buildShaftSliceQuad(room, opening, opId, effectiveSun, cfg, 1),
    );
  }
  return quads;
};

const buildPaneForGlazing = (
  roomId: string,
  op: StructureOpeningMeta,
  opId: string,
  hasResolvedGlazing: boolean,
  glazing: OpeningGlazingBox,
  index: number,
  total: number,
  glazingTile: string,
): TranslucentWindowPane => {
  const color = op.stainedGlassColor ?? '#ffffff';
  const suffix = total === 1 && glazing.role === 'front' ? '' : `_${glazing.role}_${index}`;
  const id = `${roomId}_pane_${opId}${suffix}`;
  return {
    id,
    opening_id: opId,
    ...(hasResolvedGlazing ? { role: glazing.role } : {}),
    double_sided: true,
    alpha: op.stainedGlassColor ? 0.48 : 0.28,
    color,
    box: {
      id: `${id}_box`,
      from_16: glazing.from_16,
      to_16: glazing.to_16,
      collides: false,
      contactShade: false,
      lightSource: false,
      fixture: 'pane',
      tile_id: glazingTile,
      layer: 'translucent',
      color_tint: color,
      semantic_tag: 'window_pane_double_sided',
    },
  };
};

/** Generates translucent double-sided window panes in 1/16 sub-voxel IR from realized glazing. */
export const generateTranslucentWindowPanes = (
  room: InteriorRoomInput,
  glazingTile: string,
): readonly TranslucentWindowPane[] =>
  room.openings.flatMap((op, idx) => {
    const realized = resolvedGlazing.get(op);
    const boxes = realized ?? flatGlazing(op);
    const opId = openingId(op, idx);
    return boxes.map((glazing, index) =>
      buildPaneForGlazing(
        room.room_id,
        op,
        opId,
        realized !== undefined,
        glazing,
        index,
        boxes.length,
        glazingTile,
      ),
    );
  });
