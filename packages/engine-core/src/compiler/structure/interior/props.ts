import { clamp01 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import { diningChairPoses } from './propFootprint';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropKind,
  type InteriorPropSpec,
  type MountSurface,
  type PlayableInteriorHook,
  type StyleDna,
  type StyleDnaArch,
  type SubVoxelBoxIR,
} from './contract';
import { effectivePropFacing, hasPropRole, SEAT_PROP_KINDS } from './facingEnv';
import {
  NO_JOINS,
  box16,
  finalizeLocalBoxes,
  materialsForStyle,
  resolvePropPose,
  signedSeed,
  type JoinEdges,
  type StyleMaterials,
} from './propsGeo';
import { buildChairBoxes } from './propsUnits';
import { propDefinition, resolvePropGeometry } from './propsDefinition';
import { resolveJoinEdges } from './propsJoin';
import type { CustomPropMount } from './types';

export interface CompiledPropSurfacePose {
  readonly surface_y_16: number;
  readonly pivot_16: Vec3;
  readonly facing: CardinalFacing;
  readonly rotation_y_deg: number;
}

interface PropCompileResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly surface_y_16: number;
  readonly surface_pose: CompiledPropSurfacePose;
}

interface CompiledPropsBundle {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly surface_y_map: ReadonlyMap<string, number>;
  readonly surface_poses: ReadonlyMap<string, CompiledPropSurfacePose>;
}

/** Computes reciprocal neighbor join flags once across all props using a contacting-edge index. */
export const resolveInteriorPropJoins = (
  specs: readonly InteriorPropSpec[],
  defaultFurn: StyleDnaArch,
): readonly JoinEdges[] =>
  resolveJoinEdges(specs, (spec) => {
    const { variant, localSizeB } = resolvePropGeometry(spec, defaultFurn);
    return variant.joinGroup ? { group: variant.joinGroup, localSizeB } : undefined;
  });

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

export const propSurfaceHeight16 = (kind: InteriorPropKind, mountOn?: MountSurface): number => {
  const definition = propDefinition(kind);
  return (
    (mountOn === 'wall' ? definition.wallSurfaceHeight16 : undefined) ?? definition.surfaceHeight16
  );
};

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
    const organicYaw =
      Math.abs(j.rotation_y_deg) < 4 && organic >= 0.5
        ? 12 * (idx % 2 === 0 ? 1 : -1)
        : j.rotation_y_deg;
    const resolved = resolvePropPose(
      [pose.cx - 0.5, spec.at[1], pose.cz - 0.5],
      SUBVOXEL_UNITS_PER_BLOCK,
      SUBVOXEL_UNITS_PER_BLOCK,
      pose.facing,
      j.offset_x_16,
      j.offset_z_16,
      pose.remDeg + organicYaw,
    );
    boxes.push(
      ...finalizeLocalBoxes(
        chairId,
        buildChairBoxes(mat, false),
        resolved.origin16,
        SUBVOXEL_UNITS_PER_BLOCK,
        SUBVOXEL_UNITS_PER_BLOCK,
        pose.facing,
        resolved.rotationYDeg,
        spec.zone_id,
      ),
    );
    hooks.push({
      kind: 'sit',
      id: `${chairId}:sit`,
      position: resolved.anchorPos,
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
  if (hasPropRole(spec.kind, 'ceiling_light_hook')) {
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
  const isFire = hasPropRole(spec.kind, 'hearth_hooks');
  if (!isFire && !hasPropRole(spec.kind, 'tech_hooks')) return;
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
  hookFacing: CardinalFacing,
  mat: StyleMaterials,
): readonly PlayableInteriorHook[] => {
  const hooks: PlayableInteriorHook[] = [];
  if (SEAT_PROP_KINDS.has(spec.kind)) {
    hooks.push({
      kind: 'sit',
      id: `${spec.id}:sit`,
      position: centerPos,
      facing: hookFacing,
      seat_height_16: propSurfaceHeight16(spec.kind),
      prop_id: spec.id,
    });
  }
  if (hasPropRole(spec.kind, 'station_hook')) {
    hooks.push({
      kind: 'station',
      id: `${spec.id}:station`,
      position: centerPos,
      facing: hookFacing,
      station_kind: spec.kind,
    });
  }
  if (hasPropRole(spec.kind, 'hinge_hook')) {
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
  pivot16: Vec3,
  rotDeg: number,
): readonly CustomPropMount[] => {
  if (!spec.asset_alias && spec.kind !== 'custom_prop') return [];
  return [
    {
      id: spec.id,
      asset_alias: spec.asset_alias ?? spec.id,
      at_16: pivot16,
      mount_on: spec.mount_on ?? 'floor',
      facing: spec.facing,
      rotation_y_deg: rotDeg,
      ...(spec.zone_id ? { zone_id: spec.zone_id } : {}),
    },
  ];
};

const resolveCompiledPropTransform = (spec: InteriorPropSpec, styleDna: StyleDna, seed: number) => {
  const geometry = resolvePropGeometry(spec, styleDna.furn);
  const organic = clamp01(spec.organic_jitter ?? styleDna.organic);
  const [wB, dB] = geometry.poseSizeB;
  const [w16, d16] = [wB * SUBVOXEL_UNITS_PER_BLOCK, dB * SUBVOXEL_UNITS_PER_BLOCK];
  const localD16 = geometry.localSizeB[1] * SUBVOXEL_UNITS_PER_BLOCK;
  const tr = computeOrganicTransform(
    seed,
    spec.id,
    organic,
    spec.rotation_deg,
    hasPropRole(spec.kind, 'movable_seat'),
    hasPropRole(spec.kind, 'casual_floor_jitter'),
  );
  const resolved = resolvePropPose(
    spec.at,
    w16,
    d16,
    spec.facing,
    tr.offset_x_16,
    tr.offset_z_16,
    tr.rotation_y_deg,
  );
  const surface_pose: CompiledPropSurfacePose = {
    surface_y_16: resolved.origin16[1] + propSurfaceHeight16(spec.kind, spec.mount_on),
    pivot_16: resolved.pivot16,
    facing: effectivePropFacing(spec),
    rotation_y_deg: resolved.rotationYDeg,
  };
  return { geometry, organic, w16, d16, localD16, resolved, surface_pose };
};

/** Resolves the canonical compiled surface pose (height, geometry pivot, effective facing, yaw). */
export const resolvePropSurfacePose = (
  spec: InteriorPropSpec,
  styleDna: StyleDna,
  seed: number,
): CompiledPropSurfacePose => resolveCompiledPropTransform(spec, styleDna, seed).surface_pose;

/** Compiles a single parametric 1/16 interior prop with organic micro-jitter and mounts. */
export const compileInteriorProp = (
  spec: InteriorPropSpec,
  styleDna: StyleDna,
  seed: number,
  joins: JoinEdges = NO_JOINS,
): PropCompileResult => {
  const { geometry, organic, w16, d16, localD16, resolved, surface_pose } =
    resolveCompiledPropTransform(spec, styleDna, seed);
  const { definition, style: arch, variant } = geometry;
  const mat = materialsForStyle(arch, styleDna.mood);
  const drafts = variant.build({ spec, w16, d16: localD16, mat, joins, style: arch, seed });
  const boxes = [
    ...finalizeLocalBoxes(
      spec.id,
      drafts,
      resolved.origin16,
      w16,
      d16,
      spec.facing,
      resolved.rotationYDeg,
      spec.zone_id,
    ),
    ...buildOrganicDetailBoxes(spec, resolved.origin16, w16, mat, organic, seed),
  ].map((b) => (definition.tagAll ? { ...b, semantic_tag: spec.kind } : b));
  const hooks = [...collectPropHooks(spec, resolved.anchorPos, surface_pose.facing, mat)];
  if (spec.kind === 'dining_set') {
    const chairs = buildDiningChairs(spec, styleDna, seed, organic);
    boxes.push(...chairs.boxes);
    hooks.push(...chairs.hooks);
  }
  return {
    boxes,
    custom_mounts: buildCustomMounts(spec, resolved.pivot16, resolved.rotationYDeg),
    hooks,
    surface_y_16: surface_pose.surface_y_16,
    surface_pose,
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
  const surface_poses = new Map<string, CompiledPropSurfacePose>();
  const joinList = resolveInteriorPropJoins(specs, styleDna.furn);
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const res = compileInteriorProp(spec, styleDna, seed, joinList[i]);
    boxes.push(...res.boxes);
    custom_mounts.push(...res.custom_mounts);
    hooks.push(...res.hooks);
    surface_y_map.set(spec.id, res.surface_pose.surface_y_16);
    surface_poses.set(spec.id, res.surface_pose);
  }
  return { boxes, custom_mounts, hooks, surface_y_map, surface_poses };
};
