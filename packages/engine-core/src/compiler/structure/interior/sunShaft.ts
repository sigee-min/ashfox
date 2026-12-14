import { clamp01 } from '@ashfox/internal-contracts';
import { addScaled3, normalize3 } from '../../../math/vec3';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import {
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type InteriorSunShaftConfig,
  type InteriorSunShaftQuad,
  type OpeningGlazingBox,
  type StyleDnaMood,
} from './contract';
import type { TranslucentWindowPane } from './types';
import { flatGlazing } from './glazing';

type ShaftTuple = readonly [Vec3, number, number];
const SHAFT_MOODS: Readonly<Record<StyleDnaMood, ShaftTuple>> = {
  warm_hearth: [[0.35, -0.72, 0.6], 0.42, 5.5],
  zen_daylight: [[0.3, -0.75, 0.58], 0.48, 6.0],
  minimal_bright: [[0.32, -0.76, 0.56], 0.38, 5.5],
  cyber_neon: [[0.4, -0.68, 0.61], 0.28, 4.5],
  arcane_dusk: [[0.38, -0.65, 0.65], 0.35, 5.0],
  sunbaked_ochre: [[0.25, -0.78, 0.57], 0.55, 6.0],
};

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

/** Builds a closed InteriorSunShaftConfig calibrated to style mood. */
const defaultSunShaftConfig = (
  mood: StyleDnaMood,
  overrides?: Partial<InteriorSunShaftConfig>,
): InteriorSunShaftConfig => {
  const p = SHAFT_MOODS[mood];
  return { sun_dir: p[0], mood, intensity: p[1], shaft_length_b: p[2], ...overrides };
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
  const distToFloor =
    rayDir[1] < -0.05 ? (floorY - originCenter[1]) / rayDir[1] : cfg.shaft_length_b;
  const endCenter = addScaled3(
    originCenter,
    rayDir,
    Math.max(1.2, Math.min(cfg.shaft_length_b, distToFloor)),
  );
  const axis: Vec3 =
    sliceIdx === 0 ? tangent : normalize([tangent[0] * 0.65, 0.72, tangent[2] * 0.65]);
  const spread = halfW * 1.28;
  return {
    id: `${room.room_id}_shaft_${op.id}_${sliceIdx}`,
    opening_id: op.id,
    corners: [
      addScaled3(originCenter, axis, -halfW),
      addScaled3(originCenter, axis, halfW),
      addScaled3(endCenter, axis, spread),
      addScaled3(endCenter, axis, -spread),
    ],
    alpha_top: clamp01(cfg.intensity * (sliceIdx === 0 ? 0.55 : 0.38)),
    alpha_bottom: 0.02,
    floor_patch_center: [endCenter[0], floorY, endCenter[2]],
  };
};

/**
 * Sunlit-opening hints: one volume per sunlit opening slice, aimed along the authored sun
 * direction. They are descriptors only and never reach the baked mesh or `COLOR_0`; the
 * engine renders daylight from its own sun through the compiled openings.
 */
export const generateInteriorSunShafts = (
  room: InteriorRoomInput,
  config?: Partial<InteriorSunShaftConfig>,
): readonly InteriorSunShaftQuad[] => {
  const cfg = defaultSunShaftConfig(room.style_dna.mood, config);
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
      tile_id: op.stained_glass_color ? 'stained_glass' : 'glass',
      layer: 'translucent',
      color_tint: color,
      semantic_tag: 'window_pane_double_sided',
    },
  };
};

/** Generates translucent double-sided window panes in 1/16 sub-voxel IR from realized glazing. */
export const generateTranslucentWindowPanes = (
  room: InteriorRoomInput,
): readonly TranslucentWindowPane[] =>
  room.openings.flatMap((op) => {
    const boxes = op.glazing ?? flatGlazing(op);
    return boxes.map((glazing, index) =>
      buildPaneForGlazing(room.room_id, op, glazing, index, boxes.length),
    );
  });
