import {
  type InteriorPropSpec,
  type PlayableInteriorHook,
  type StyleDna,
  type SubVoxelBoxIR,
} from './contract';
import type { CustomPropMount } from './types';
import {
  type CompiledPropSurfacePose,
  resolveInteriorPropJoins,
  compileInteriorProp,
} from './props';

interface CompiledPropsBundle {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly surface_y_map: ReadonlyMap<string, number>;
  readonly surface_poses: ReadonlyMap<string, CompiledPropSurfacePose>;
}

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
