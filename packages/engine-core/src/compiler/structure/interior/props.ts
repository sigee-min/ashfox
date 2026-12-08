import { clamp01 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import { diningChairPoses, snapRotateFacing } from './zoneRect';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropKind,
  type InteriorPropSpec,
  type MountSurface,
  type PlayableInteriorHook,
  type StyleDna,
  type SubVoxelBoxIR,
} from './contract';
import {
  NO_JOINS,
  box16,
  buildCounterBoxes,
  buildSofaBoxes,
  buildTableBoxes,
  finalizeLocalBoxes,
  materialsForStyle,
  signedSeed,
  type JoinEdges,
  type LocalBoxDraft,
  type StyleMaterials,
} from './propsGeo';
import { buildCraftPropBoxes, buildFireplaceBoxes, isCraftPropKind } from './propsCraft';
import {
  buildBedBoxes,
  buildCeilingLightBoxes,
  buildChairBoxes,
  buildCushionBoxes,
  buildNightstandBoxes,
  buildRugBoxes,
  buildShelvingBoxes,
  buildStoolBoxes,
  buildStorageBoxes,
  buildTerminalBoxes,
} from './propsUnits';
import type { CustomPropMount } from './types';

interface PropCompileResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly surface_y_16: number;
}

interface CompiledPropsBundle {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly surface_y_map: ReadonlyMap<string, number>;
}

const SURFACE_HEIGHT_MAP: ReadonlyMap<string, number> = new Map(
  'table:16,dining_set:16,low_table:8,counter:14,l_counter:14,terminal:12,console_terminal:12,fireplace:25,cooking_stove:15.2,pot_rack:14,washstand:12.6,loom:26.6,woodpile:9.4,grain_sacks:10.2,linen_basket:10.2,spice_shelf:6.6,tool_rack:18.4,quench_trough:11.2,anvil:15,bench:8.6,cabinet:24,wardrobe:30.5,nightstand:12.4,bed:9.4,display_case:25.5,shelving:28,wall_shelf:1.5,barrel_rack:14,sofa:8.5,chair:8.5,swivel_chair:9,stool:11.4,cushion:2.8,rug:0.75,holo_screen:3,pendant:12,chandelier:16,custom_prop:8'
    .split(',')
    .map((row) => {
      const [k, v] = row.split(':');
      return [k!, Number(v)];
    }),
);

export const propSurfaceHeight16 = (kind: InteriorPropKind, mountOn?: MountSurface): number =>
  mountOn === 'wall' && kind === 'shelving' ? 1.5 : (SURFACE_HEIGHT_MAP.get(kind) ?? 8);

const SEAT_KINDS: ReadonlySet<string> = new Set(
  'chair,swivel_chair,stool,sofa,cushion,dining_set,bench'.split(','),
);
const STATION_KINDS: ReadonlySet<string> = new Set(
  'table,low_table,counter,l_counter,terminal,console_terminal,dining_set,bed,nightstand,cooking_stove,washstand,loom,anvil,quench_trough'.split(
    ',',
  ),
);
const CASUAL_FLOOR_JITTER_KINDS = new Set('woodpile,grain_sacks,linen_basket,bench'.split(','));
const SEMANTIC_TAG_PROP_KINDS = new Set(
  'rug,pendant,chandelier,pot_rack,spice_shelf,tool_rack'.split(','),
);
const MOVABLE_SEAT_KINDS = new Set('chair,swivel_chair,stool,cushion'.split(','));

const JOIN_GROUPS: Partial<Record<InteriorPropKind, string>> = {
  table: 'table',
  sofa: 'sofa',
  terminal: 'terminal',
  console_terminal: 'terminal',
};

const facingAxes = (
  facing: CardinalFacing,
): { right: readonly [number, number]; back: readonly [number, number] } => {
  if (facing === 'east') return { right: [0, 1], back: [-1, 0] };
  if (facing === 'south') return { right: [-1, 0], back: [0, -1] };
  if (facing === 'west') return { right: [0, -1], back: [1, 0] };
  return { right: [1, 0], back: [0, 1] };
};

interface OrganicTransform {
  readonly rotation_y_deg: number;
  readonly offset_x_16: number;
  readonly offset_z_16: number;
}

/** Deterministic organic micro-rotation and sub-voxel offset calibrated by organic in [0, 1]. */
export const computeOrganicTransform = (
  seed: number,
  id: string,
  organic: number,
  explicitDeg?: number,
  isMovableSeat = false,
  isCasualFloorProp = false,
): OrganicTransform => {
  const level = clamp01(organic);
  if (explicitDeg !== undefined) {
    return { rotation_y_deg: explicitDeg, offset_x_16: 0, offset_z_16: 0 };
  }
  if (level <= 0 || (!isMovableSeat && !isCasualFloorProp)) {
    return { rotation_y_deg: 0, offset_x_16: 0, offset_z_16: 0 };
  }
  const ampYaw = isMovableSeat ? 16 : 8;
  const ampOff = isMovableSeat ? 2 : 1.1;
  const yaw = Math.round(signedSeed(seed, `${id}:yaw`) * ampYaw * level * 10) / 10;
  const ox = Math.round(signedSeed(seed, `${id}:ox`) * ampOff * level * 10) / 10;
  const oz = Math.round(signedSeed(seed, `${id}:oz`) * ampOff * level * 10) / 10;
  return { rotation_y_deg: yaw, offset_x_16: ox, offset_z_16: oz };
};

const detectNeighbors = (spec: InteriorPropSpec, all: readonly InteriorPropSpec[]): JoinEdges => {
  const group = JOIN_GROUPS[spec.kind];
  if (!group || spec.auto_join === false) return NO_JOINS;
  const [wB, dB] = spec.size ?? [1, 1];
  const { right, back } = facingAxes(spec.facing);
  const near = (dx: number, dz: number): boolean =>
    all.some((other) => {
      if (other.id === spec.id || JOIN_GROUPS[other.kind] !== group || other.auto_join === false)
        return false;
      if (Math.abs(other.at[1] - spec.at[1]) > 0.25) return false;
      return (
        Math.abs(other.at[0] - (spec.at[0] + dx)) < 0.35 &&
        Math.abs(other.at[2] - (spec.at[2] + dz)) < 0.35
      );
    });
  return {
    left: near(-right[0], -right[1]),
    right: near(right[0] * wB, right[1] * wB),
    front: near(-back[0], -back[1]),
    back: near(back[0] * dB, back[1] * dB),
  };
};

interface DraftCtx {
  readonly spec: InteriorPropSpec;
  readonly w16: number;
  readonly d16: number;
  readonly mat: StyleMaterials;
  readonly joins: JoinEdges;
  readonly style: StyleDna['furn'];
  readonly seed: number;
}

const PROP_DRAFT_BUILDERS: Readonly<
  Partial<Record<InteriorPropKind, (c: DraftCtx) => readonly LocalBoxDraft[]>>
> = {
  table: (c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, false, c.style),
  dining_set: (c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, false, c.style),
  low_table: (c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, true, c.style),
  counter: (c) => buildCounterBoxes(c.w16, c.d16, c.mat, false, c.style),
  l_counter: (c) => buildCounterBoxes(c.w16, c.d16, c.mat, true, c.style),
  sofa: (c) => buildSofaBoxes(c.w16, c.mat, c.joins, c.style),
  chair: (c) => buildChairBoxes(c.mat, false),
  swivel_chair: (c) => buildChairBoxes(c.mat, true),
  stool: (c) => buildStoolBoxes(c.mat),
  cushion: (c) => buildCushionBoxes(c.mat),
  rug: (c) => buildRugBoxes(c.w16, c.d16, c.mat),
  bed: (c) => buildBedBoxes(c.w16, c.d16, c.mat),
  nightstand: (c) => buildNightstandBoxes(c.mat),
  shelving: (c) => buildShelvingBoxes(c.w16, c.mat, c.spec.mount_on === 'wall', c.seed),
  wall_shelf: (c) => buildShelvingBoxes(c.w16, c.mat, true, c.seed),
  terminal: (c) => buildTerminalBoxes(c.w16, c.mat, c.joins),
  console_terminal: (c) => buildTerminalBoxes(c.w16, c.mat, c.joins),
  fireplace: (c) => buildFireplaceBoxes(c.w16, c.mat),
  barrel_rack: (c) => buildStorageBoxes('barrel_rack', c.w16, c.mat),
  display_case: (c) => buildStorageBoxes('display_case', c.w16, c.mat),
  cabinet: (c) => buildStorageBoxes('cabinet', c.w16, c.mat),
  wardrobe: (c) => buildStorageBoxes('wardrobe', c.w16, c.mat),
  holo_screen: (c) => buildStorageBoxes('holo_screen', c.w16, c.mat),
  hearth_lounge: (c) => [box16('hearth_base', 0, 0, 0, c.w16, 1, c.d16, c.mat.fabric)],
  study_nook: (c) => [box16('nook_base', 0, 0, 0, c.w16, 1, c.d16, c.mat.wood)],
  tavern_bar: (c) => [box16('bar_base', 0, 0, 0, c.w16, 1, c.d16, c.mat.wood)],
  bedroom_suite: (c) => [box16('suite_base', 0, 0, 0, c.w16, 1, c.d16, c.mat.wood)],
  pendant: (c) => buildCeilingLightBoxes('pendant', c.mat, c.spec.drop_b),
  chandelier: (c) => buildCeilingLightBoxes('chandelier', c.mat, c.spec.drop_b),
  custom_prop: (c) => [box16('mount_base', 4, 0, 4, 12, 8, 12, c.mat.accent)],
};

const draftsForSimpleKind = (
  spec: InteriorPropSpec,
  w16: number,
  d16: number,
  mat: StyleMaterials,
  joins: JoinEdges,
  style: StyleDna['furn'],
  seed: number,
): readonly LocalBoxDraft[] =>
  isCraftPropKind(spec.kind)
    ? buildCraftPropBoxes(spec.kind, w16, mat)
    : PROP_DRAFT_BUILDERS[spec.kind]!({
        spec,
        w16,
        d16,
        mat,
        joins,
        style,
        seed,
      });

const buildOrganicDetailBoxes = (
  spec: InteriorPropSpec,
  origin16: Vec3,
  w16: number,
  mat: StyleMaterials,
  organic: number,
  seed: number,
): readonly SubVoxelBoxIR[] => {
  if (organic < 0.35) return [];
  if (spec.kind === 'fireplace') {
    const yaw = 14 + Math.round(signedSeed(seed, `${spec.id}:sword`) * 4);
    const lean = [box16('leaning_blade', w16 - 3, 0, 2, w16 - 1.5, 19, 3.5, mat.metal)];
    return finalizeLocalBoxes(
      `${spec.id}:organic`,
      lean,
      origin16,
      w16,
      16,
      spec.facing,
      yaw,
      spec.zone_id,
    );
  }
  if (spec.kind === 'shelving' && spec.mount_on !== 'wall') {
    const yaw = Math.round(7 * organic * 10) / 10;
    const stack = [box16('skew_books', 4, 28, 10, 8, 30.5, 14, mat.fabric)];
    return finalizeLocalBoxes(
      `${spec.id}:organic`,
      stack,
      origin16,
      w16,
      16,
      spec.facing,
      yaw,
      spec.zone_id,
    );
  }
  return [];
};

const buildDiningChairs = (
  spec: InteriorPropSpec,
  styleDna: StyleDna,
  seed: number,
  organic: number,
): { boxes: SubVoxelBoxIR[]; hooks: PlayableInteriorHook[] } => {
  const mat = materialsForStyle(spec.style_override ?? styleDna.furn, styleDna.mood);
  const boxes: SubVoxelBoxIR[] = [];
  const hooks: PlayableInteriorHook[] = [];
  diningChairPoses(spec).forEach((pose, idx) => {
    const chairId = `${spec.id}:chair_${idx}`;
    const j = computeOrganicTransform(seed, chairId, organic, undefined, true);
    const origin16: Vec3 = [
      (pose.cx - 0.5) * SUBVOXEL_UNITS_PER_BLOCK + j.offset_x_16,
      spec.at[1] * SUBVOXEL_UNITS_PER_BLOCK,
      (pose.cz - 0.5) * SUBVOXEL_UNITS_PER_BLOCK + j.offset_z_16,
    ];
    const organicYaw =
      Math.abs(j.rotation_y_deg) < 4 && organic >= 0.5
        ? 12 * (idx % 2 === 0 ? 1 : -1)
        : j.rotation_y_deg;
    boxes.push(
      ...finalizeLocalBoxes(
        chairId,
        buildChairBoxes(mat, false),
        origin16,
        16,
        16,
        pose.facing,
        pose.remDeg + organicYaw,
        spec.zone_id,
      ),
    );
    hooks.push({
      kind: 'sit',
      id: `${chairId}:sit`,
      position: [pose.cx, spec.at[1], pose.cz],
      facing: pose.facing,
      seat_height_16: 8.5,
      prop_id: chairId,
    });
  });
  return { boxes, hooks };
};

const emitLitPropHooks = (
  spec: InteriorPropSpec,
  centerPos: Vec3,
  mat: StyleMaterials,
  hooks: PlayableInteriorHook[],
): void => {
  if (spec.kind === 'pendant' || spec.kind === 'chandelier') {
    hooks.push({
      kind: 'toggle_light',
      id: `${spec.id}:light`,
      position: centerPos,
      color: mat.emissiveColor,
      default_on: true,
      light_id: `${spec.id}:glow`,
    });
    return;
  }
  const isFire = spec.kind === 'fireplace' || spec.kind === 'cooking_stove';
  if (
    !isFire &&
    spec.kind !== 'terminal' &&
    spec.kind !== 'console_terminal' &&
    spec.kind !== 'holo_screen'
  ) {
    return;
  }
  hooks.push(
    {
      kind: 'toggle_light',
      id: `${spec.id}:light`,
      position: centerPos,
      color: isFire ? mat.emberCoreColor : mat.emissiveColor,
      default_on: true,
      light_id: `${spec.id}:glow`,
    },
    {
      kind: 'audio_emitter',
      id: `${spec.id}:audio`,
      cue_kind: isFire ? 'fire_loop' : 'tech_hum',
      sound_id: isFire ? 'hearth_fire_loop' : 'console_tech_hum',
      position: centerPos,
      radius: isFire ? 7 : 5,
      gain_db: isFire ? -12 : -18,
    },
  );
};

const collectPropHooks = (
  spec: InteriorPropSpec,
  centerPos: Vec3,
  mat: StyleMaterials,
): readonly PlayableInteriorHook[] => {
  const hookFacing =
    spec.rotation_deg !== undefined
      ? snapRotateFacing(spec.facing, spec.rotation_deg).facing
      : spec.facing;
  const hooks: PlayableInteriorHook[] = [];
  if (SEAT_KINDS.has(spec.kind) && spec.kind !== 'dining_set') {
    hooks.push({
      kind: 'sit',
      id: `${spec.id}:sit`,
      position: centerPos,
      facing: hookFacing,
      seat_height_16: propSurfaceHeight16(spec.kind),
      prop_id: spec.id,
    });
  }
  if (STATION_KINDS.has(spec.kind)) {
    hooks.push({
      kind: 'station',
      id: `${spec.id}:station`,
      position: centerPos,
      facing: hookFacing,
      station_kind: spec.kind,
    });
  }
  if (spec.kind === 'cabinet' || spec.kind === 'wardrobe' || spec.kind === 'display_case') {
    hooks.push({
      kind: 'hinge',
      id: `hinge_${spec.id}`,
      position: centerPos,
      facing: hookFacing,
      pivot: centerPos,
      travel: 90,
      target_id: spec.id,
    });
  }
  emitLitPropHooks(spec, centerPos, mat, hooks);
  return hooks;
};

const buildCustomMounts = (
  spec: InteriorPropSpec,
  origin16: Vec3,
  w16: number,
  d16: number,
  rotDeg: number,
): readonly CustomPropMount[] => {
  if (!spec.asset_alias && spec.kind !== 'custom_prop') return [];
  const [rw16, rd16] = spec.facing === 'east' || spec.facing === 'west' ? [d16, w16] : [w16, d16];
  return [
    {
      id: spec.id,
      asset_alias: spec.asset_alias ?? spec.id,
      at_16: [origin16[0] + rw16 / 2, origin16[1], origin16[2] + rd16 / 2],
      mount_on: spec.mount_on ?? 'floor',
      facing: spec.facing,
      rotation_y_deg: rotDeg,
      ...(spec.zone_id ? { zone_id: spec.zone_id } : {}),
    },
  ];
};

/** Compiles a single parametric 1/16 interior prop with organic micro-jitter and mounts. */
export const compileInteriorProp = (
  spec: InteriorPropSpec,
  styleDna: StyleDna,
  seed: number,
  joins: JoinEdges = NO_JOINS,
): PropCompileResult => {
  const arch = spec.style_override ?? styleDna.furn;
  const mat = materialsForStyle(arch, styleDna.mood);
  const organic = clamp01(spec.organic_jitter ?? styleDna.organic);
  const [wB, dB] = spec.size ?? [1, 1];
  const [w16, d16] = [wB * SUBVOXEL_UNITS_PER_BLOCK, dB * SUBVOXEL_UNITS_PER_BLOCK];
  const tr = computeOrganicTransform(
    seed,
    spec.id,
    organic,
    spec.rotation_deg,
    MOVABLE_SEAT_KINDS.has(spec.kind),
    CASUAL_FLOOR_JITTER_KINDS.has(spec.kind),
  );
  const origin16: Vec3 = [
    spec.at[0] * SUBVOXEL_UNITS_PER_BLOCK + tr.offset_x_16,
    spec.at[1] * SUBVOXEL_UNITS_PER_BLOCK,
    spec.at[2] * SUBVOXEL_UNITS_PER_BLOCK + tr.offset_z_16,
  ];
  const drafts = draftsForSimpleKind(spec, w16, d16, mat, joins, arch, seed);
  const tagAll = SEMANTIC_TAG_PROP_KINDS.has(spec.kind);
  const boxes = [
    ...finalizeLocalBoxes(
      spec.id,
      drafts,
      origin16,
      w16,
      d16,
      spec.facing,
      tr.rotation_y_deg,
      spec.zone_id,
    ),
    ...buildOrganicDetailBoxes(spec, origin16, w16, mat, organic, seed),
  ].map((b) => (tagAll ? { ...b, semantic_tag: spec.kind } : b));
  const [fw, fd] = spec.facing === 'east' || spec.facing === 'west' ? [dB, wB] : [wB, dB];
  const hooks = [
    ...collectPropHooks(spec, [spec.at[0] + fw / 2, spec.at[1], spec.at[2] + fd / 2], mat),
  ];
  if (spec.kind === 'dining_set') {
    const chairs = buildDiningChairs(spec, styleDna, seed, organic);
    boxes.push(...chairs.boxes);
    hooks.push(...chairs.hooks);
  }
  return {
    boxes,
    custom_mounts: buildCustomMounts(spec, origin16, w16, d16, tr.rotation_y_deg),
    hooks,
    surface_y_16: origin16[1] + propSurfaceHeight16(spec.kind, spec.mount_on),
  };
};

/** Compiles an entire list of room props with automatic neighbor joining and surface lookup. */
export const compileInteriorProps = (
  specs: readonly InteriorPropSpec[],
  styleDna: StyleDna,
  seed: number,
): CompiledPropsBundle => {
  const boxes: SubVoxelBoxIR[] = [];
  const custom_mounts: CustomPropMount[] = [];
  const hooks: PlayableInteriorHook[] = [];
  const surface_y_map = new Map<string, number>();
  for (const spec of specs) {
    const joins = detectNeighbors(spec, specs);
    const res = compileInteriorProp(spec, styleDna, seed, joins);
    boxes.push(...res.boxes);
    custom_mounts.push(...res.custom_mounts);
    hooks.push(...res.hooks);
    surface_y_map.set(spec.id, res.surface_y_16);
  }
  return { boxes, custom_mounts, hooks, surface_y_map };
};
