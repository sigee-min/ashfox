import { effectivePropYaw } from './zoneRect';

import { modelPivot, modelVolumes } from './modelPlacement';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';

import { SUBVOXEL_UNITS_PER_BLOCK, type InteriorPropSpec } from './contract';
import { effectivePropFacing } from './facingEnv';
import { NO_JOINS } from './joins';
import type { JoinEdges } from './types';

import { resolveJoinEdges } from './joins';
import type { CustomPropMount } from './types';

export interface CompiledPropSurfacePose {
  readonly surface_y_16: number;
  readonly pivot_16: Vec3;
  readonly facing: CardinalFacing;
  readonly rotation_y_deg: number;
}

export const resolveInteriorPropJoins = (
  specs: readonly InteriorPropSpec[],
): readonly JoinEdges[] =>
  resolveJoinEdges(specs, (spec) => {
    if (spec.profile) {
      const { join, id } = spec.profile;
      return join === 'none' ? undefined : { group: id, mode: join, localSizeB: spec.size! };
    }
    return undefined;
  });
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

/** Resolves the canonical compiled surface pose (height, geometry pivot, effective facing, yaw). */
export const resolvePropSurfacePose = (spec: InteriorPropSpec): CompiledPropSurfacePose => {
  if (!spec.profile) throw new Error('Unresolved asset ' + spec.id);
  const pivot_16 = modelPivot(spec.profile, spec);
  return {
    pivot_16,
    surface_y_16: pivot_16[1] + spec.profile.bounds.max[1] * SUBVOXEL_UNITS_PER_BLOCK,
    facing: effectivePropFacing(spec),
    rotation_y_deg: effectivePropYaw(spec.rotation_deg),
  };
};
