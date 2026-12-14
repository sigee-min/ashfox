import { scale3 } from '../../../math/vec3';
import { SUBVOXEL_UNITS_PER_BLOCK, type InteriorPropSpec } from './contract';
import type { CustomPropMount } from './types';
import {
  type CompiledPropSurfacePose,
  resolveInteriorPropJoins,
  resolvePropSurfacePose,
  buildCustomMounts,
} from './props';

interface CompiledPropsBundle {
  readonly custom_mounts: readonly CustomPropMount[];

  readonly surface_poses: ReadonlyMap<string, CompiledPropSurfacePose>;
}

/** Compiles an entire list of room props with automatic neighbor joining and surface lookup. */
export const compileInteriorProps = (specs: readonly InteriorPropSpec[]): CompiledPropsBundle => {
  const custom_mounts: CustomPropMount[] = [];

  const surface_poses = new Map<string, CompiledPropSurfacePose>();
  const joinList = resolveInteriorPropJoins(specs);
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const pose = resolvePropSurfacePose(spec);
    custom_mounts.push(...buildCustomMounts(spec, pose.pivot_16, pose.rotation_y_deg, joinList[i]));
    surface_poses.set(spec.id, pose);
  }
  return { custom_mounts, surface_poses };
};

export const mountBoxes = (mounts: readonly CustomPropMount[]) =>
  mounts.flatMap((m) =>
    m.colliders.map((c) => ({
      from_16: scale3(c.from, SUBVOXEL_UNITS_PER_BLOCK),
      to_16: scale3(c.to, SUBVOXEL_UNITS_PER_BLOCK),
      collides: true,
    })),
  );
