import { scale3 } from '../../../math/vec3';
import { canonicalRotatePoint } from '../../../model/transform';
import type { AssetProfile, SupportRect } from '../../assets/contract';
import { northForwardInstanceYaw } from '../gridQuery';
import { failEval } from '../weather/weathering';
import { effectivePropYaw } from './zoneRect';
import { effectivePropFacing, modelPivot, modelVolumes } from './propFootprint';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type CustomPropMount,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type JoinEdges,
} from './contract';
import { NO_JOINS, resolveJoinEdges } from './joins';

export interface CompiledPropSurfacePose {
  readonly surface_y_16: number;
  readonly pivot_16: Vec3;
  readonly facing: CardinalFacing;
  readonly rotation_y_deg: number;
}

const resolveInteriorPropJoins = (specs: readonly InteriorPropSpec[]): readonly JoinEdges[] =>
  resolveJoinEdges(specs, (spec) => {
    if (spec.profile) {
      const { join, id } = spec.profile;
      return join === 'none' ? undefined : { group: id, mode: join, localSizeB: spec.size! };
    }
    return undefined;
  });
const buildCustomMounts = (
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

/** Compiles an entire list of room props with automatic neighbor joining and surface lookup. */
export const compileInteriorProps = (
  specs: readonly InteriorPropSpec[],
): {
  readonly custom_mounts: readonly CustomPropMount[];
  readonly surface_poses: ReadonlyMap<string, CompiledPropSurfacePose>;
} => {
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

const topSurface = (profile: AssetProfile) => {
  let best: SupportRect | undefined;
  let area = 0;
  for (const rect of profile.supportSurfaces) {
    const size = (rect.maxX - rect.minX) * (rect.maxZ - rect.minZ);
    if (rect.y === profile.bounds.max[1] && size > area) {
      best = rect;
      area = size;
    }
  }
  return best;
};

const packRows = (surface: SupportRect) => {
  let x = surface.minX;
  let z = surface.minZ;
  let end = z;
  return ({ min, max }: AssetProfile['bounds']): Vec3 | undefined => {
    const width = max[0] - min[0];
    const depth = max[2] - min[2];
    if (x + width > surface.maxX) {
      x = surface.minX;
      z = end;
    }
    if (width <= 0 || depth <= 0 || x + width > surface.maxX || z + depth > surface.maxZ) return;
    const origin: Vec3 = [x - min[0], surface.y - min[1], z - min[2]];
    x += width;
    end = Math.max(end, z + depth);
    return origin;
  };
};

export const scatterOnSupports = (
  room: InteriorRoomInput,
  specs: readonly InteriorPropSpec[],
  mounts: readonly CustomPropMount[],
  source: string,
) => {
  const items = room.props?.filter((s) => s.scatter);
  if (!items?.length) return mounts;
  const result = [...mounts];
  const models = new Map(specs.map((s) => [s.id, s.profile]));
  const parents = new Map(mounts.map((m) => [m.id, m]));
  const space = new Map<string, ReturnType<typeof packRows>>();
  for (const item of items) {
    const { on } = item.scatter!;
    const mount = parents.get(on);
    const profile = models.get(on);
    if (!profile || !mount || !item.profile)
      return failEval(
        source,
        'structure.missing-support',
        item.id + ' requires a placed asset named ' + on,
      );
    if (!space.has(on)) {
      const rect = topSurface(profile);
      if (rect) space.set(on, packRows(rect));
    }
    const local = space.get(on)?.(item.profile.bounds);
    if (!local)
      return failEval(source, 'structure.insufficient-support', item.id + ' cannot fit on ' + on);
    const yaw = northForwardInstanceYaw(mount.facing, mount.rotation_y_deg);
    const [rx, ry, rz] = canonicalRotatePoint(local, [0, yaw, 0]);
    const U = SUBVOXEL_UNITS_PER_BLOCK;
    const pivot: Vec3 = [mount.at_16[0] + rx * U, mount.at_16[1] + ry * U, mount.at_16[2] + rz * U];
    if (pivot[1] / U + item.profile.bounds.max[1] > room.bounds_to[1])
      return failEval(
        source,
        'structure.insufficient-support',
        item.id + ' exceeds the ceiling above ' + on,
      );
    result.push(
      ...buildCustomMounts(
        { ...item, mount_on: 'counter_top', facing: mount.facing },
        pivot,
        mount.rotation_y_deg,
      ),
    );
  }
  return result;
};
