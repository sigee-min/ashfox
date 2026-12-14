import { effectivePropYaw } from './zoneRect';
import { STATION_HOOK } from './contract';
import { clamp01 } from '@ashfox/internal-contracts';
import { modelPivot, modelVolumes } from './modelPlacement';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import { diningChairPoses } from './propFootprint';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type PlayableInteriorHook,
  type StyleDna,
  type StyleDnaArch,
  type SubVoxelBoxIR,
} from './contract';
import { effectivePropFacing, hasPropRole, SEAT_PROP_KINDS } from './facingEnv';
import {
  computeOrganicTransform,
  NO_JOINS,
  box16,
  finalizeLocalBoxes,
  materialsForStyle,
  resolvePropPose,
  signedSeed,
  type JoinEdges,
  type StyleMaterials,
} from './propsGeo';
import { buildChairGeometry } from './propsUnits';
import { resolvePropGeometry } from './propsDefinition';
import { resolveJoinEdges } from './joins';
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

/** Computes reciprocal neighbor join flags once across all props using a contacting-edge index. */
export const resolveInteriorPropJoins = (
  specs: readonly InteriorPropSpec[],
  defaultFurn: StyleDnaArch,
): readonly JoinEdges[] =>
  resolveJoinEdges(specs, (spec) => {
    if (spec.profile) {
      const { join, id } = spec.profile;
      return join === 'none' ? undefined : { group: id, mode: join, localSizeB: spec.size! };
    }
    const { variant, localSizeB } = resolvePropGeometry(spec, defaultFurn);
    return variant.joinGroup ? { ...variant.joinGroup, localSizeB } : undefined;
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
  const chair = buildChairGeometry(mat, false);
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
        chair.boxes,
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
      seat_height_16: chair.surfaceY16,
      prop_id: chairId,
    });
  });
  return { boxes, hooks };
};

const emitPropAudioHook = (
  spec: InteriorPropSpec,
  centerPos: Vec3,
  hooks: PlayableInteriorHook[],
): void => {
  const isFire = hasPropRole(spec.kind, 'hearth_hooks');
  if (!isFire && !hasPropRole(spec.kind, 'tech_hooks')) return;
  hooks.push({
    kind: 'audio_emitter',
    id: `${spec.id}:audio`,
    cue_kind: isFire ? 'fire_loop' : 'tech_hum',
    sound_id: isFire ? 'hearth_fire_loop' : 'console_tech_hum',
    position: centerPos,
    radius: isFire ? 7 : 5,
    gain_db: isFire ? -12 : -18,
  });
};

const collectPropHooks = (
  spec: InteriorPropSpec,
  centerPos: Vec3,
  hookFacing: CardinalFacing,
  surfaceY16: number,
): readonly PlayableInteriorHook[] => {
  const hooks: PlayableInteriorHook[] = [];
  if (SEAT_PROP_KINDS.has(spec.kind)) {
    hooks.push({
      kind: 'sit',
      id: `${spec.id}:sit`,
      position: centerPos,
      facing: hookFacing,
      seat_height_16: surfaceY16,
      prop_id: spec.id,
    });
  }
  if (spec.kind && hasPropRole(spec.kind, 'station_hook')) {
    hooks.push({
      kind: STATION_HOOK,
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
  emitPropAudioHook(spec, centerPos, hooks);
  return hooks;
};

export const buildCustomMounts = (
  spec: InteriorPropSpec,
  pivot16: Vec3,
  rotDeg: number,
  joins: JoinEdges = NO_JOINS,
): readonly CustomPropMount[] => {
  if (!spec.asset_alias) return [];
  const at_16 = pivot16;
  const { profile, material } = spec;
  const colliders =
    profile && material && profile.collision !== 'none' && profile.collision !== 'flat'
      ? modelVolumes(profile, spec, at_16).map((box) => ({ ...box, material }))
      : undefined;
  return [
    {
      id: spec.id,
      asset_alias: spec.asset_alias,
      at_16,
      ...(Object.values(joins).some(Boolean) ? { joins } : {}),
      colliders: colliders ?? [],
      mount_on: spec.mount_on ?? 'floor',
      facing: spec.facing,
      rotation_y_deg: rotDeg,
      ...(spec.zone_id ? { zone_id: spec.zone_id } : {}),
    },
  ];
};

const buildPlacedProp = (
  spec: InteriorPropSpec,
  styleDna: StyleDna,
  seed: number,
  joins: JoinEdges,
) => {
  const { definition, style, variant, poseSizeB, localSizeB } = resolvePropGeometry(
    spec,
    styleDna.furn,
  );
  const organic = clamp01(spec.organic_jitter ?? styleDna.organic);
  const [wB, dB] = poseSizeB;
  const [w16, d16] = [wB * SUBVOXEL_UNITS_PER_BLOCK, dB * SUBVOXEL_UNITS_PER_BLOCK];
  const mat = materialsForStyle(style, styleDna.mood);
  const draft = variant.build({
    spec,
    w16,
    d16: localSizeB[1] * SUBVOXEL_UNITS_PER_BLOCK,
    mat,
    joins,
    style,
    seed,
  });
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
    surface_y_16: resolved.origin16[1] + draft.surfaceY16,
    pivot_16: resolved.pivot16,
    facing: effectivePropFacing(spec),
    rotation_y_deg: resolved.rotationYDeg,
  };
  return { definition, mat, draft, organic, w16, d16, resolved, surface_pose };
};

/** Resolves the canonical compiled surface pose (height, geometry pivot, effective facing, yaw). */
export const resolvePropSurfacePose = (
  spec: InteriorPropSpec,
  styleDna: StyleDna,
  seed: number,
): CompiledPropSurfacePose => {
  if (!spec.profile) return buildPlacedProp(spec, styleDna, seed, NO_JOINS).surface_pose;
  const pivot_16 = modelPivot(spec.profile, spec);
  return {
    pivot_16,
    surface_y_16: pivot_16[1] + spec.profile.bounds.max[1] * SUBVOXEL_UNITS_PER_BLOCK,
    facing: effectivePropFacing(spec),
    rotation_y_deg: effectivePropYaw(spec.rotation_deg),
  };
};

/** Compiles a single parametric 1/16 interior prop with organic micro-jitter and mounts. */
export const compileInteriorProp = (
  spec: InteriorPropSpec,
  styleDna: StyleDna,
  seed: number,
  joins: JoinEdges = NO_JOINS,
): PropCompileResult => {
  if (spec.profile) {
    const surface_pose = resolvePropSurfacePose(spec, styleDna, seed);
    const custom_mounts = buildCustomMounts(
      spec,
      surface_pose.pivot_16,
      surface_pose.rotation_y_deg,
      joins,
    );
    return {
      boxes: [],
      hooks: [],
      custom_mounts,
      surface_pose,
      surface_y_16: surface_pose.surface_y_16,
    };
  }
  const { definition, mat, draft, organic, w16, d16, resolved, surface_pose } = buildPlacedProp(
    spec,
    styleDna,
    seed,
    joins,
  );
  const boxes = [
    ...finalizeLocalBoxes(
      spec.id,
      draft.boxes,
      resolved.origin16,
      w16,
      d16,
      spec.facing,
      resolved.rotationYDeg,
      spec.zone_id,
    ),
    ...buildOrganicDetailBoxes(spec, resolved.origin16, w16, mat, organic, seed),
  ].map((b) =>
    definition.fixture
      ? {
          ...b,
          fixture: definition.fixture,
          collides: definition.fixture !== 'cover',
          contactShade: b.contact_ao !== undefined || definition.fixture === 'ledge',
          semantic_tag: spec.kind,
        }
      : b,
  );
  const hooks = [
    ...collectPropHooks(spec, resolved.anchorPos, surface_pose.facing, draft.surfaceY16),
  ];
  if (spec.kind === 'dining_set') {
    const chairs = buildDiningChairs(spec, styleDna, seed, organic);
    boxes.push(...chairs.boxes);
    hooks.push(...chairs.hooks);
  }
  return {
    boxes,
    custom_mounts: [],
    hooks,
    surface_y_16: surface_pose.surface_y_16,
    surface_pose,
  };
};
