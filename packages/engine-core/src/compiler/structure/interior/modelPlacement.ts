import { add3, scale3 } from '../../../math/vec3';
import type { Vec3 } from '../../../model/identity';
import { MAX_STRUCTURE_DIM, type BlockRotation } from '../../../project/structure/contract';
import type { AssetProfile, CellMask } from '../../assets/contract';
import { northForwardInstanceYaw } from '../gridQuery';
import { rotatePt } from '../weather/weathering';
import { SUBVOXEL_UNITS_PER_BLOCK as U, type InteriorPropSpec } from './contract';

// Merge the union once in model space. Duplicate strips from overlapping parts
// must contribute neither extra reservations nor duplicate physical colliders.
export const modelMask = (profile: AssetProfile): CellMask => {
  const { min, max } = profile.bounds;
  const x0 = Math.floor(min[0]),
    z0 = Math.floor(min[2]);
  const width = Math.ceil(max[0]) - x0,
    depth = Math.ceil(max[2]) - z0;
  if (width > MAX_STRUCTURE_DIM + 1 || depth > MAX_STRUCTURE_DIM + 1) return [];
  if (profile.footprint.length === 1) return profile.footprint;
  const stride = width + 1;
  const counts = new Int32Array(stride * (depth + 1));
  for (const [a, b, c, d] of profile.footprint) {
    const start = (b - z0) * stride - x0,
      end = (d - z0) * stride - x0;
    counts[start + a]!++;
    counts[start + c]!--;
    counts[end + a]!--;
    counts[end + c]!++;
  }
  return compressRows(counts, stride, depth, x0, z0);
};

const compressRows = (
  counts: Int32Array,
  stride: number,
  depth: number,
  x0: number,
  z0: number,
) => {
  const out: [number, number, number, number][] = [];
  const runs = new Map<number, (typeof out)[number]>();
  for (let i = stride; i < counts.length; i++) counts[i]! += counts[i - stride]!;
  for (let z = 0; z < depth; z++) {
    let active = 0,
      first = 0;
    for (let x = 0; x < stride; x++) {
      const index = z * stride + x;

      if (!active) first = x;
      active += counts[index]!;
      if (active || x === first) continue;
      const left = first + x0;
      const previous = runs.get(left);
      if (previous?.[2] === x + x0 && previous[3] === z + z0) {
        previous[3]++;
        continue;
      }
      const run: (typeof out)[number] = [left, z + z0, x + x0, z + z0 + 1];
      runs.set(left, run);
      out.push(run);
    }
  }
  return out;
};

type Placement = Pick<InteriorPropSpec, 'at' | 'facing' | 'rotation_deg' | 'mount_on' | 'against'>;

// Grid frames turn clockwise. North-forward mesh yaw is counterclockwise.
const turn = (placement: Placement) =>
  ((360 - northForwardInstanceYaw(placement.facing, placement.rotation_deg)) %
    360) as BlockRotation;

export const modelPivot = (profile: AssetProfile, placement: Placement): Vec3 => {
  const { min, max } = profile.bounds;
  const width = Math.ceil(max[0] - min[0]),
    depth = Math.ceil(max[2] - min[2]);
  const angle = turn(placement);
  const sideways = angle === 90 || angle === 270;
  const [x, y, z] = placement.at;
  const center: Vec3 = [x + (sideways ? depth : width) / 2, y, z + (sideways ? width : depth) / 2];
  const back = placement.mount_on === 'wall' || placement.against === 'wall';
  const offset: Vec3 = [
    -(min[0] + max[0]) / 2,
    -min[1],
    back ? depth / 2 - max[2] : -(min[2] + max[2]) / 2,
  ];
  return scale3(add3(center, rotatePt(offset, angle)), U);
};

export const modelExtents = (profile: AssetProfile, placement: Placement) => {
  const { min, max } = profile.bounds;
  const angle = turn(placement);
  const origin = scale3(modelPivot(profile, placement), 1 / U);
  const l = add3(origin, rotatePt(min, angle)),
    h = add3(origin, rotatePt(max, angle));
  return [
    Math.min(l[0], h[0]),
    Math.min(l[2], h[2]),
    Math.max(l[0], h[0]),
    Math.max(l[2], h[2]),
  ] as const;
};

export const modelVolumes = (profile: AssetProfile, placement: Placement, pivot: Vec3) => {
  const { min, max } = profile.bounds;
  const origin = scale3(pivot, 1 / U);
  const angle = turn(placement);
  return profile.footprint.map(([a, b, c, d]) => {
    const l = rotatePt([Math.max(min[0], a), min[1], Math.max(min[2], b)], angle);
    const h = rotatePt([Math.min(max[0], c), max[1], Math.min(max[2], d)], angle);
    return {
      from: add3(origin, [Math.min(l[0], h[0]), l[1], Math.min(l[2], h[2])]),
      to: add3(origin, [Math.max(l[0], h[0]), h[1], Math.max(l[2], h[2])]),
    };
  });
};
