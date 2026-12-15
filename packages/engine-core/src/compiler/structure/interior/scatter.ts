import type { Vec3 } from '../../../model/identity';
import { canonicalRotatePoint } from '../../../model/transform';
import type { AssetProfile, SupportRect } from '../../assets/contract';
import { northForwardInstanceYaw } from '../gridQuery';
import { failEval } from '../weather/weathering';
import {
  SUBVOXEL_UNITS_PER_BLOCK as U,
  type InteriorPropSpec,
  type InteriorRoomInput,
} from './contract';
import { buildCustomMounts } from './props';
import type { CustomPropMount } from './types';

// Pack in support-local rows before applying the instance transform. Only the
// uppermost faces are guaranteed free of overhanging model geometry.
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

const rows = (surface: SupportRect) => {
  let x = surface.minX,
    z = surface.minZ,
    end = z;
  return ({ min, max }: AssetProfile['bounds']): Vec3 | undefined => {
    const width = max[0] - min[0],
      depth = max[2] - min[2];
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

const instancePivot = (mount: CustomPropMount, local: Vec3): Vec3 => {
  const yaw = northForwardInstanceYaw(mount.facing, mount.rotation_y_deg);
  const [x, y, z] = canonicalRotatePoint(local, [0, yaw, 0]);
  return [mount.at_16[0] + x * U, mount.at_16[1] + y * U, mount.at_16[2] + z * U];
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
  const space = new Map<string, ReturnType<typeof rows>>();
  for (const item of items) {
    const { on } = item.scatter!;
    const mount = parents.get(on),
      profile = models.get(on);
    if (!profile || !mount || !item.profile)
      return failEval(
        source,
        'structure.missing-support',
        item.id + ' requires a placed asset named ' + on,
      );
    if (!space.has(on)) {
      const rect = topSurface(profile);
      if (rect) space.set(on, rows(rect));
    }
    const local = space.get(on)?.(item.profile.bounds);
    if (!local)
      return failEval(source, 'structure.insufficient-support', item.id + ' cannot fit on ' + on);
    const pivot = instancePivot(mount, local);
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
