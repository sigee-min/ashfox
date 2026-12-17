import { facingToNormal } from '../../../hooks/transform';
import { add3, addScaled3, normalize3 } from '../../../math/vec3';
import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES } from '../../../model/scene';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { MAX_DRAPERY_PANELS, MAX_DRAPERY_PLEATS } from '../../../project/structure/interiorItems';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type BayGlazingFootprint,
  type InteriorDraperySpec,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type InteriorSunShaftConfig,
  type InteriorSunShaftQuad,
  type OpeningGlazingBox,
  type StructureGrid,
  type StructureOpeningMeta,
  type SubVoxelBoxIR,
  type TranslucentWindowPane,
} from '../contract';
import { voxelAt } from '../spatial';
import { defaultBlock, describeBlockState, isGlazedPane, type StructureCatalog } from '../tiles';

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

const flatGlazing = (op: InteriorOpeningSpan): readonly OpeningGlazingBox[] => {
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

const INWARD_VEC: Readonly<Record<CardinalFacing, Vec3>> = {
  north: [0, 0, 1],
  south: [0, 0, -1],
  east: [-1, 0, 0],
  west: [1, 0, 0],
};

const TANGENT_VEC: Readonly<Record<CardinalFacing, Vec3>> = {
  north: [1, 0, 0],
  south: [1, 0, 0],
  east: [0, 0, 1],
  west: [0, 0, 1],
};

const normalize = (v: Vec3): Vec3 => normalize3(v, 1e-6, [0, -1, 0]);

const isLitOpening = (op: InteriorOpeningSpan): boolean =>
  op.kind === 'window' || op.kind === 'bay_window' || op.kind === 'arch' || op.kind === 'arcade';

const defaultSunForRoom = (room: InteriorRoomInput, cfg: InteriorSunShaftConfig): Vec3 => {
  const win = room.openings.find(isLitOpening);
  if (!win) return normalize(cfg.sun_dir);
  const inward = INWARD_VEC[win.wall];
  return normalize([inward[0] * 0.65 + 0.12, -0.72, inward[2] * 0.65 + 0.12]);
};

const buildShaftSliceQuad = (
  room: InteriorRoomInput,
  op: InteriorOpeningSpan,
  rayDir: Vec3,
  cfg: InteriorSunShaftConfig,
  sliceIdx: number,
): InteriorSunShaftQuad => {
  const inward = INWARD_VEC[op.wall];
  const tangent = TANGENT_VEC[op.wall];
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
    id: `${room.room_id}_shaft_${op.id}_${sliceIdx}`,
    opening_id: op.id,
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
  for (const opening of room.openings) {
    if (!isLitOpening(opening)) continue;
    const inward = INWARD_VEC[opening.wall];
    if (
      effectiveSun[0] * inward[0] + effectiveSun[1] * inward[1] + effectiveSun[2] * inward[2] <=
      0.05
    )
      continue;
    quads.push(
      buildShaftSliceQuad(room, opening, effectiveSun, cfg, 0),
      buildShaftSliceQuad(room, opening, effectiveSun, cfg, 1),
    );
  }
  return quads;
};

const buildPaneForGlazing = (
  roomId: string,
  op: InteriorOpeningSpan,
  glazing: OpeningGlazingBox,
  index: number,
  total: number,
  glazingTile: string,
): TranslucentWindowPane => {
  const color = op.stained_glass_color ?? '#9ad6eb';
  const suffix = total === 1 && glazing.role === 'front' ? '' : `_${glazing.role}_${index}`;
  const id = `${roomId}_pane_${op.id}${suffix}`;
  return {
    id,
    opening_id: op.id,
    ...(op.glazing ? { role: glazing.role } : {}),
    double_sided: true,
    alpha: op.stained_glass_color ? 0.48 : 0.28,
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
  room.openings.flatMap((op) => {
    const boxes = op.glazing ?? flatGlazing(op);
    return boxes.map((glazing, index) =>
      buildPaneForGlazing(room.room_id, op, glazing, index, boxes.length, glazingTile),
    );
  });

interface DraperyTiles {
  readonly trim: string;
  readonly metal: string;
  readonly highlight: string;
  readonly fabric: string;
  readonly screen: string;
  readonly foliage: string;
  readonly emissive: string;
  readonly pipeAccent: string;
}

export const resolveDraperyTiles = (catalog: StructureCatalog, arch: string): DraperyTiles => {
  const style = catalog.style(arch);
  const trim = catalog.trim.profiles[style.trim_profile];
  const foliageBlock = defaultBlock(catalog.blocks, 'overgrowth');
  const foliage = catalog.blocks.get(foliageBlock.block)?.value.surface;
  if (!trim || !foliage) {
    throw new Error(`Missing drapery surface metadata for architecture "${arch}".`);
  }
  return {
    trim: style.furnishings.trim,
    metal: style.furnishings.metal,
    highlight: style.furnishings.highlight_tile,
    fabric: style.furnishings.fabric,
    screen: style.wall_tile,
    foliage,
    emissive: trim.slots.opening.paneTile,
    pipeAccent: trim.slots.details.pipeBracketTile,
  };
};

const DRAPERY_STIFFNESS = 1.6;

const DRAPERY_SAG_DENOM = Math.cosh(DRAPERY_STIFFNESS) - 1;

/** Computes a true hyperbolic catenary sag displacement at t in [0, 1]. */
const catenarySagFactor = (t: number): number => {
  const u = Math.max(0, Math.min(1, t));
  return (
    (Math.cosh(DRAPERY_STIFFNESS) - Math.cosh(DRAPERY_STIFFNESS * (2 * u - 1))) / DRAPERY_SAG_DENOM
  );
};

/** Samples a 3D point in 1/16 coordinates along a catenary curve sagging downward in -Y. */
const sampleCatenaryPoint = (from16: Vec3, to16: Vec3, sag16: number, t: number): Vec3 => {
  const u = Math.max(0, Math.min(1, t));
  const drop = Math.max(0, sag16) * catenarySagFactor(u);
  return [
    from16[0] + (to16[0] - from16[0]) * u,
    from16[1] + (to16[1] - from16[1]) * u - drop,
    from16[2] + (to16[2] - from16[2]) * u,
  ];
};

const makeBox = (
  id: string,
  from: Vec3,
  to: Vec3,
  tile: string,
  tag: string,
  color?: string,
): SubVoxelBoxIR => ({
  id,
  from_16: [Math.min(from[0], to[0]), Math.min(from[1], to[1]), Math.min(from[2], to[2])],
  to_16: [Math.max(from[0], to[0]), Math.max(from[1], to[1]), Math.max(from[2], to[2])],
  collides: false,
  contactShade: false,
  lightSource: false,
  fixture: 'fabric',
  tile_id: tile,
  layer: 'opaque',
  ...(color ? { color_tint: color } : {}),
  semantic_tag: tag,
});

const makePaddedBox = (
  id: string,
  from: Vec3,
  to: Vec3,
  radius: number,
  tile: string,
  tag: string,
  color?: string,
): SubVoxelBoxIR =>
  makeBox(
    id,
    [
      Math.min(from[0], to[0]) - radius,
      Math.min(from[1], to[1]) - radius,
      Math.min(from[2], to[2]) - radius,
    ],
    [
      Math.max(from[0], to[0]) + radius,
      Math.max(from[1], to[1]) + radius,
      Math.max(from[2], to[2]) + radius,
    ],
    tile,
    tag,
    color,
  );

/** Resolve the signed normal of the cardinal routing frame in authored coordinates.
 * Facing wins; otherwise the ordered dominant span determines the tangent.
 * Diagonal ties rotate with the span, and a vertical span defaults to south.
 */
export const resolveRoutingFacing = (
  from: Vec3,
  to: Vec3,
  facing?: CardinalFacing,
): CardinalFacing => {
  if (facing) return facing;
  const dx = to[0] - from[0];
  const dz = to[2] - from[2];
  if (dx === 0 && dz === 0) return 'south';
  const ax = Math.abs(dx);
  const az = Math.abs(dz);
  const alongX = ax === az ? Math.sign(dx) === Math.sign(dz) : ax > az;
  if (alongX) return dx > 0 ? 'south' : 'north';
  return dz > 0 ? 'west' : 'east';
};

const spanAxes = (from16: Vec3, to16: Vec3, facing?: CardinalFacing) => {
  const dx = Math.abs(to16[0] - from16[0]);
  const dz = Math.abs(to16[2] - from16[2]);
  const alongX = facing ? facing === 'north' || facing === 'south' : dx >= dz;
  const u0 = alongX ? Math.min(from16[0], to16[0]) : Math.min(from16[2], to16[2]);
  const u1 = alongX ? Math.max(from16[0], to16[0]) : Math.max(from16[2], to16[2]);
  const fixed = alongX ? (from16[2] + to16[2]) / 2 : (from16[0] + to16[0]) / 2;
  const yTop = Math.max(from16[1], to16[1]);
  const yBot = Math.min(from16[1], to16[1]);
  return { alongX, u0, u1, fixed, yTop, yBot, width: Math.max(4, u1 - u0) };
};

const axisBox = (
  id: string,
  alongX: boolean,
  u: readonly [number, number],
  y: readonly [number, number],
  n: readonly [number, number],
  tile: string,
  tag: string,
  color?: string,
): SubVoxelBoxIR =>
  alongX
    ? makeBox(id, [u[0], y[0], n[0]], [u[1], y[1], n[1]], tile, tag, color)
    : makeBox(id, [n[0], y[0], u[0]], [n[1], y[1], u[1]], tile, tag, color);

const curtainPleatOffset = (pleatCount: number, r: number, p: number, c: number): number =>
  pleatCount === 1
    ? Math.sin((r + p) * 1.6) * 0.8
    : (c % 2 === 0 ? 0.7 : -0.7) + Math.sin((r + p) * 1.6) * 0.3;

type PanelSpan = readonly [number, number];

const positivePanelSpan = (id: string, from: number, to: number): PanelSpan => {
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from))
    throw new RangeError(`Drapery ${id}: split_panels cannot fit positive widths within the span`);
  return [from, to];
};

const slicePanel = (id: string, panel: PanelSpan, start: number, end: number): PanelSpan => {
  const [u0, u1] = panel;
  const width = u1 - u0;
  return positivePanelSpan(id, u0 + width * start, end === 1 ? u1 : u0 + width * end);
};

const resolvePanelSpans = (spec: InteriorDraperySpec, bounds: PanelSpan): readonly PanelSpan[] => {
  const curtains = spec.kind === 'curtains';
  const count = spec.split_panels ?? (curtains ? 2 : 3);
  if (!Number.isInteger(count) || count < 1 || count > MAX_DRAPERY_PANELS) {
    throw new RangeError(`Drapery ${spec.id}: split_panels within 1..${MAX_DRAPERY_PANELS}`);
  }
  const span = positivePanelSpan(spec.id, ...bounds);
  const width = span[1] - span[0];
  // Curtains retain their drawn-open silhouette; noren slits shrink with the available span.
  const gap = Math.min(0.8 / width, 1 / (2 * count - 1));
  const fraction = curtains
    ? Math.min(8 / width, 1 / (count + 1))
    : (1 - (count - 1) * gap) / count;
  const stride = count === 1 ? 0 : (1 - fraction) / (count - 1);
  return Array.from({ length: count }, (_, p) => {
    const start = p * stride;
    const end = count > 1 && p === count - 1 ? 1 : start + fraction;
    return slicePanel(spec.id, span, start, end);
  });
};

const curtainRowSpan = (id: string, panel: PanelSpan, tied: boolean, isLeft: boolean): PanelSpan =>
  tied ? slicePanel(id, panel, isLeft ? 0 : 0.35, isLeft ? 0.65 : 1) : panel;

const curtainBoxId = (id: string, p: number, r: number, c: number, pleatCount: number): string =>
  pleatCount === 1 ? `${id}:p${p}_${r}` : `${id}:p${p}_${r}_${c}`;

const buildCurtainPanel = (
  spec: InteriorDraperySpec,
  p: number,
  panel: PanelSpan,
  isLeft: boolean,
  alongX: boolean,
  fixed: number,
  yTop: number,
  drop: number,
  tile: string,
): readonly SubVoxelBoxIR[] => {
  const rows = 4;
  const pleatCount = Math.max(1, Math.min(MAX_DRAPERY_PLEATS, Math.floor(spec.pleats ?? 1)));
  const out: SubVoxelBoxIR[] = [];
  for (let r = 0; r < rows; r += 1) {
    const row = curtainRowSpan(spec.id, panel, Boolean(spec.tieback && r === 2), isLeft);
    const [y0, y1] = [yTop - 1 - ((r + 1) * drop) / rows, yTop - 1 - (r * drop) / rows];
    for (let c = 0; c < pleatCount; c += 1) {
      const pleat = curtainPleatOffset(pleatCount, r, p, c);
      out.push(
        axisBox(
          curtainBoxId(spec.id, p, r, c, pleatCount),
          alongX,
          slicePanel(spec.id, row, c / pleatCount, (c + 1) / pleatCount),
          [y0, y1],
          [fixed - 1 + pleat, fixed + 1 + pleat],
          tile,
          'drapery:curtains',
          spec.color,
        ),
      );
    }
  }
  return out;
};

const buildCurtainHardware = (
  id: string,
  alongX: boolean,
  u0: number,
  u1: number,
  fixed: number,
  yTop: number,
  tiles: DraperyTiles,
): SubVoxelBoxIR[] => [
  axisBox(
    `${id}:rod`,
    alongX,
    [u0 - 1.2, u1 + 1.2],
    [yTop - 1.0, yTop - 0.1],
    [fixed - 0.5, fixed + 0.5],
    tiles.trim,
    'drapery:curtains',
  ),
  ...(
    [
      ['fin_l', u0 - 2.0, u0 - 1.2],
      ['fin_r', u1 + 1.2, u1 + 2.0],
    ] as const
  ).map(([name, a, b]) =>
    axisBox(
      `${id}:${name}`,
      alongX,
      [a, b],
      [yTop - 1.3, yTop + 0.2],
      [fixed - 0.8, fixed + 0.8],
      tiles.metal,
      'drapery:curtains',
    ),
  ),
];

const buildPanelHardware = (
  spec: InteriorDraperySpec,
  p: number,
  panel: PanelSpan,
  isLeft: boolean,
  alongX: boolean,
  fixed: number,
  yTop: number,
  drop: number,
  tiles: DraperyTiles,
): SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const width = panel[1] - panel[0];
  const ring = Math.min(0.7 / width, 0.25);
  const inset = Math.min(1 / width, 0.125);
  for (const [rk, start] of [inset, 1 - inset - ring].entries()) {
    out.push(
      axisBox(
        `${spec.id}:ring_${p}_${rk}`,
        alongX,
        slicePanel(spec.id, panel, start, start + ring),
        [yTop - 1.3, yTop + 0.1],
        [fixed - 0.7, fixed + 0.7],
        tiles.metal,
        'drapery:curtains',
      ),
    );
  }
  if (spec.tieback) {
    const ty = yTop - 1 - drop * 0.62;
    out.push(
      axisBox(
        `${spec.id}:tie_${p}`,
        alongX,
        curtainRowSpan(spec.id, panel, true, isLeft),
        [ty - 0.5, ty + 0.5],
        [fixed - 1.2, fixed + 1.2],
        tiles.highlight,
        'drapery:curtains',
      ),
    );
  }
  return out;
};

const buildCurtains = (
  spec: InteriorDraperySpec,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const { alongX, u0, u1, fixed, yTop, yBot } = spanAxes(spec.from_16, spec.to_16, spec.facing);
  const drop = Math.max(12, yTop - yBot);
  const tile = spec.tile_id ?? (spec.color ? tiles.screen : tiles.fabric);
  const panels = resolvePanelSpans(spec, [u0, u1]);
  const out = buildCurtainHardware(spec.id, alongX, u0, u1, fixed, yTop, tiles);
  for (const [p, panel] of panels.entries()) {
    const isLeft = p < panels.length / 2;
    out.push(...buildPanelHardware(spec, p, panel, isLeft, alongX, fixed, yTop, drop, tiles));
    out.push(...buildCurtainPanel(spec, p, panel, isLeft, alongX, fixed, yTop, drop, tile));
  }
  return out;
};

const buildNoren = (spec: InteriorDraperySpec, tiles: DraperyTiles): readonly SubVoxelBoxIR[] => {
  const { alongX, u0, u1, fixed, yTop } = spanAxes(spec.from_16, spec.to_16, spec.facing);
  const panels = resolvePanelSpans(spec, [u0, u1]);
  const tile = spec.tile_id ?? (spec.color ? tiles.screen : tiles.fabric);
  const drop = Math.max(8, Math.min(14, Math.abs(spec.from_16[1] - spec.to_16[1]) || 10));
  const out: SubVoxelBoxIR[] = [
    axisBox(
      `${spec.id}:pole`,
      alongX,
      [u0 - 0.5, u1 + 0.5],
      [yTop - 1, yTop],
      [fixed - 0.6, fixed + 0.6],
      tiles.trim,
      'drapery:noren',
    ),
  ];
  for (const [i, panel] of panels.entries()) {
    const flutter = ((i % 2) * 2 - 1) * 0.4;
    const hemDip = catenarySagFactor((i + 0.5) / panels.length) * Math.min(2, spec.sag_16 * 0.3);
    out.push(
      axisBox(
        `${spec.id}:slit_${i}`,
        alongX,
        panel,
        [yTop - 1 - drop - hemDip, yTop - 1],
        [fixed - 0.5 + flutter, fixed + 0.5 + flutter],
        tile,
        'drapery:noren',
        spec.color,
      ),
    );
  }
  return out;
};

const buildTrailingVine = (
  spec: InteriorDraperySpec,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const { alongX, u0, fixed, yTop, width } = spanAxes(spec.from_16, spec.to_16, spec.facing);
  const strands = Math.max(3, Math.min(64, Math.floor(width / 4)));
  const tile = spec.tile_id ?? tiles.foliage;
  const out: SubVoxelBoxIR[] = [];
  for (let s = 0; s < strands; s += 1) {
    const u = u0 + ((s + 0.5) * width) / strands;
    const len = 6 + ((s * 7) % Math.max(4, Math.round(spec.sag_16 + 6)));
    const steps = Math.max(3, Math.ceil(len / 3));
    for (let k = 0; k < steps; k += 1) {
      const y1 = yTop - (k * len) / steps;
      const y0 = yTop - ((k + 1) * len) / steps;
      const sway = Math.sin(s * 1.7 + k * 0.9) * 0.9;
      out.push(
        axisBox(
          `${spec.id}:v${s}_${k}`,
          alongX,
          [u - 0.9 + sway, u + 0.9 + sway],
          [y0, y1],
          [fixed - 0.9, fixed + 0.9],
          tile,
          'drapery:trailing_vine',
          spec.color,
        ),
      );
    }
  }
  return out;
};

const buildWallHanging = (
  spec: InteriorDraperySpec,
  isBanner: boolean,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const { alongX, u0, u1, fixed, yTop, yBot, width } = spanAxes(
    spec.from_16,
    spec.to_16,
    spec.facing,
  );
  const drop = Math.max(12, yTop - yBot);
  const tile = spec.tile_id ?? tiles.fabric;
  const out: SubVoxelBoxIR[] = [
    axisBox(
      `${spec.id}:bar`,
      alongX,
      [u0 - 1, u1 + 1],
      [yTop - 1, yTop],
      [fixed - 0.7, fixed + 0.7],
      tiles.trim,
      `drapery:${spec.kind}`,
    ),
  ];
  const segs = 4;
  for (let i = 0; i < segs; i += 1) {
    const t = (i + 0.5) / segs;
    const billow = catenarySagFactor(t) * Math.min(2.5, spec.sag_16 * 0.4);
    const y1 = yTop - 1 - (i * drop) / segs;
    const y0 = yTop - 1 - ((i + 1) * drop) / segs;
    const inset = isBanner && i === segs - 1 ? width * 0.2 : 0;
    out.push(
      axisBox(
        `${spec.id}:seg_${i}`,
        alongX,
        [u0 + inset, u1 - inset],
        [y0, y1],
        [fixed - 0.6 + billow, fixed + 0.6 + billow],
        tile,
        `drapery:${spec.kind}`,
        spec.color,
      ),
    );
  }
  return out;
};

const buildCatenaryStrand = (
  id: string,
  from16: Vec3,
  to16: Vec3,
  sag16: number,
  radius: number,
  tile: string,
  tag: string,
  color?: string,
  links = false,
): readonly SubVoxelBoxIR[] => {
  const span = Math.hypot(...to16.map((v, i) => v - from16[i]!));
  const steps = Math.max(4, Math.min(24, Math.ceil(span / 2.5)));
  const out: SubVoxelBoxIR[] = [];
  for (let i = 0; i < steps; i += 1) {
    const p0 = sampleCatenaryPoint(from16, to16, sag16, i / steps);
    const p1 = sampleCatenaryPoint(from16, to16, sag16, (i + 1) / steps);
    const r = links && i % 2 === 1 ? radius * 1.25 : radius;
    out.push(makePaddedBox(`${id}_${i}`, p0, p1, r, tile, tag, color));
  }
  return out;
};

const buildCables = (
  spec: InteriorDraperySpec,
  normal: Vec3,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const tile = spec.tile_id ?? tiles.metal;
  const main = buildCatenaryStrand(
    `${spec.id}:main`,
    spec.from_16,
    spec.to_16,
    spec.sag_16,
    0.9,
    tile,
    'drapery:cables',
  );
  const subOffset: Vec3 = [normal[0], -0.5, normal[2]];
  const sub = buildCatenaryStrand(
    `${spec.id}:sub`,
    add3(spec.from_16, subOffset),
    add3(spec.to_16, subOffset),
    spec.sag_16 + 1.5,
    0.6,
    tiles.emissive,
    'drapery:cables',
    spec.color ?? '#4ce8ff',
  );
  return [...main, ...sub];
};

const buildPipes = (
  spec: InteriorDraperySpec,
  alongX: boolean,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const tile = spec.tile_id ?? tiles.metal;
  const { from_16: from, to_16: to } = spec;
  const axis = alongX ? 0 : 2;
  const mid = (from[axis] + to[axis]) / 2;
  const a: Vec3 = alongX ? [mid, from[1], from[2]] : [from[0], from[1], mid];
  const b: Vec3 = alongX ? [mid, to[1], to[2]] : [to[0], to[1], mid];
  return [
    makePaddedBox(`${spec.id}:run_a`, from, a, 1, tile, 'drapery:pipes', spec.color),
    makePaddedBox(`${spec.id}:elbow`, a, b, 1.3, tiles.pipeAccent, 'drapery:pipes'),
    makePaddedBox(`${spec.id}:run_b`, b, to, 1, tile, 'drapery:pipes', spec.color),
  ];
};

const buildCablesOrPipes = (
  spec: InteriorDraperySpec,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  const normal = facingToNormal(resolveRoutingFacing(spec.from_16, spec.to_16, spec.facing));
  return spec.kind === 'cables'
    ? buildCables(spec, normal, tiles)
    : buildPipes(spec, normal[0] === 0, tiles);
};

const openingFabric = (box: SubVoxelBoxIR): SubVoxelBoxIR => ({
  ...box,
  fixture: 'curtain',
});

export const compileDrapery = (
  spec: InteriorDraperySpec,
  tiles: DraperyTiles,
): readonly SubVoxelBoxIR[] => {
  if (spec.kind === 'curtains') return buildCurtains(spec, tiles).map(openingFabric);
  if (spec.kind === 'noren') return buildNoren(spec, tiles).map(openingFabric);
  if (spec.kind === 'trailing_vine') return buildTrailingVine(spec, tiles);
  if (spec.kind === 'tapestry' || spec.kind === 'banner') {
    return buildWallHanging(spec, spec.kind === 'banner', tiles);
  }
  if (spec.kind === 'chains') {
    const { id, from_16: a, to_16: b, sag_16: sag, color } = spec;
    const tile = spec.tile_id ?? tiles.metal;
    return buildCatenaryStrand(id, a, b, sag, 0.85, tile, 'drapery:chains', color, true);
  }
  return buildCablesOrPipes(spec, tiles);
};
