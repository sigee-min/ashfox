import { add3, scale3 } from '../../../math/vec3';
import type { Vec3 } from '../../../model/identity';
import {
  MAX_STRUCTURE_DIM,
  type BlockRotation,
  type CardinalFacing,
} from '../../../project/structure/contract';
import { CLOCKWISE_FACING } from '../../../project/structure/facings';
import type { AssetProfile, CellMask } from '../../assets/contract';
import { northForwardInstanceYaw } from '../gridQuery';
import { rotatePt as rotateCardinalPt } from '../weather/weathering';
import { SUBVOXEL_UNITS_PER_BLOCK as U, type InteriorPropSpec } from './contract';
import {
  boxCellRange16,
  effectivePropYaw,
  propBoxRotation16,
  rotatedBoxBounds16,
  type ZoneFootprint,
} from './zoneRect';

type Placement = Pick<InteriorPropSpec, 'at' | 'facing' | 'rotation_deg' | 'mount_on' | 'against'>;

const compressRows = (
  counts: Int32Array,
  stride: number,
  depth: number,
  x0: number,
  z0: number,
): [number, number, number, number][] => {
  const out: [number, number, number, number][] = [];
  const runs = new Map<number, [number, number, number, number]>();
  for (let i = stride; i < counts.length; i += 1) counts[i]! += counts[i - stride]!;
  for (let z = 0; z < depth; z += 1) {
    let active = 0;
    let first = 0;
    for (let x = 0; x < stride; x += 1) {
      if (!active) first = x;
      active += counts[z * stride + x]!;
      if (active || x === first) continue;
      const left = first + x0;
      const previous = runs.get(left);
      if (previous?.[2] === x + x0 && previous[3] === z + z0) {
        previous[3] += 1;
        continue;
      }
      const run: [number, number, number, number] = [left, z + z0, x + x0, z + z0 + 1];
      runs.set(left, run);
      out.push(run);
    }
  }
  return out;
};

/** Merges overlapping footprint strips once in model space. */
export const modelMask = (profile: AssetProfile): CellMask => {
  const { min, max } = profile.bounds;
  const x0 = Math.floor(min[0]);
  const z0 = Math.floor(min[2]);
  const width = Math.ceil(max[0]) - x0;
  const depth = Math.ceil(max[2]) - z0;
  if (width > MAX_STRUCTURE_DIM + 1 || depth > MAX_STRUCTURE_DIM + 1) return [];
  if (profile.footprint.length === 1) return profile.footprint;
  const stride = width + 1;
  const counts = new Int32Array(stride * (depth + 1));
  for (const [a, b, c, d] of profile.footprint) {
    const start = (b - z0) * stride - x0;
    const end = (d - z0) * stride - x0;
    counts[start + a]! += 1;
    counts[start + c]! -= 1;
    counts[end + a]! -= 1;
    counts[end + c]! += 1;
  }
  return compressRows(counts, stride, depth, x0, z0);
};

// Grid frames turn clockwise; north-forward mesh yaw is counterclockwise.
const turnAngle = (placement: Placement): BlockRotation =>
  ((360 - northForwardInstanceYaw(placement.facing, placement.rotation_deg)) %
    360) as BlockRotation;

export const modelPivot = (profile: AssetProfile, placement: Placement): Vec3 => {
  const { min, max } = profile.bounds;
  const width = Math.ceil(max[0] - min[0]);
  const depth = Math.ceil(max[2] - min[2]);
  const angle = turnAngle(placement);
  const sideways = angle === 90 || angle === 270;
  const [x, y, z] = placement.at;
  const center: Vec3 = [x + (sideways ? depth : width) / 2, y, z + (sideways ? width : depth) / 2];
  const back = placement.mount_on === 'wall' || placement.against === 'wall';
  const offset: Vec3 = [
    -(min[0] + max[0]) / 2,
    -min[1],
    back ? depth / 2 - max[2] : -(min[2] + max[2]) / 2,
  ];
  return scale3(add3(center, rotateCardinalPt(offset, angle)), U);
};

const modelExtents = (profile: AssetProfile, placement: Placement) => {
  const { min, max } = profile.bounds;
  const angle = turnAngle(placement);
  const origin = scale3(modelPivot(profile, placement), 1 / U);
  const l = add3(origin, rotateCardinalPt(min, angle));
  const h = add3(origin, rotateCardinalPt(max, angle));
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
  const angle = turnAngle(placement);
  return profile.footprint.map(([a, b, c, d]) => {
    const l = rotateCardinalPt([Math.max(min[0], a), min[1], Math.max(min[2], b)], angle);
    const h = rotateCardinalPt([Math.min(max[0], c), max[1], Math.min(max[2], d)], angle);
    return {
      from: add3(origin, [Math.min(l[0], h[0]), l[1], Math.min(l[2], h[2])]),
      to: add3(origin, [Math.max(l[0], h[0]), h[1], Math.max(l[2], h[2])]),
    };
  });
};

/** Snaps a cardinal facing to the nearest 90-deg multiple of deg, returning remainder degrees. */
export const snapRotateFacing = (
  facing: CardinalFacing,
  deg: number,
): { readonly facing: CardinalFacing; readonly remDeg: number } => {
  const yaw = effectivePropYaw(deg);
  const steps = Math.round(yaw / 90);
  const idx = CLOCKWISE_FACING.indexOf(facing);
  return {
    facing: CLOCKWISE_FACING[(((idx + steps) % 4) + 4) % 4]!,
    remDeg: yaw - steps * 90,
  };
};

export const effectiveFacingFor = (facing: CardinalFacing, rotationDeg?: number): CardinalFacing =>
  rotationDeg !== undefined ? snapRotateFacing(facing, rotationDeg).facing : facing;

export const effectivePropFacing = (spec: InteriorPropSpec): CardinalFacing =>
  effectiveFacingFor(spec.facing, spec.rotation_deg);

const rotateLocalPt = ([x, y, z]: Vec3, w16: number, d16: number, facing: CardinalFacing): Vec3 => {
  if (facing === 'east') return [d16 - z, y, x];
  if (facing === 'south') return [w16 - x, y, d16 - z];
  if (facing === 'west') return [z, y, w16 - x];
  return [x, y, z];
};

const resolveBoxPivot16 = (
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): Vec3 => {
  const sideways = facing === 'east' || facing === 'west';
  return [
    origin16[0] + (sideways ? d16 : w16) / 2,
    origin16[1],
    origin16[2] + (sideways ? w16 : d16) / 2,
  ];
};

/** Applies the same authored cardinal frame to geometry and footprint boxes. */
export const orientLocalBox16 = (
  from: Vec3,
  to: Vec3,
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): { readonly from_16: Vec3; readonly to_16: Vec3 } => {
  const a = rotateLocalPt(from, w16, d16, facing);
  const c = rotateLocalPt(to, w16, d16, facing);
  return {
    from_16: [
      origin16[0] + Math.min(a[0], c[0]),
      origin16[1] + Math.min(a[1], c[1]),
      origin16[2] + Math.min(a[2], c[2]),
    ],
    to_16: [
      origin16[0] + Math.max(a[0], c[0]),
      origin16[1] + Math.max(a[1], c[1]),
      origin16[2] + Math.max(a[2], c[2]),
    ],
  };
};

const orientedPropBox16 = (
  spec: InteriorPropSpec,
  localSizeB: readonly [number, number],
  facing: CardinalFacing,
  x: number,
  z: number,
) => {
  const [wB, dB] = spec.size ?? [1, 1];
  const [w16, d16] = [wB * U, dB * U];
  const origin: Vec3 = [x * U, spec.at[1] * U, z * U];
  const box = orientLocalBox16(
    [0, 0, 0],
    [localSizeB[0] * U, U, localSizeB[1] * U],
    origin,
    w16,
    d16,
    facing,
  );
  return {
    ...box,
    ...propBoxRotation16(
      resolveBoxPivot16(origin, w16, d16, facing),
      effectivePropYaw(spec.rotation_deg ?? 0),
    ),
  };
};

/** Resolves a local rectangle in the authored prop pose, independent of its actual depth. */
export const orientedPropFootprint = (
  spec: InteriorPropSpec,
  localSizeB: readonly [number, number],
  facing: CardinalFacing = spec.facing,
  x: number = spec.at[0],
  z: number = spec.at[2],
) => {
  const rotation = snapRotateFacing(facing, spec.rotation_deg ?? 0);
  if (spec.profile && !rotation.remDeg) {
    return {
      bounds: modelExtents(spec.profile, { ...spec, facing, at: [x, spec.at[1], z] }),
      facing: rotation.facing,
      cardinal: true,
    };
  }
  const [rx0, rz0, rx1, rz1] = rotatedBoxBounds16(
    orientedPropBox16(spec, localSizeB, facing, x, z),
  );
  return {
    bounds: [rx0 / U, rz0 / U, rx1 / U, rz1 / U] as const,
    facing: rotation.facing,
    cardinal: rotation.remDeg === 0,
  };
};

/** Inclusive XZ footprint at the authored pose or an explicit candidate facing and position. */
export const propCellRect = (
  spec: InteriorPropSpec,
  facing: CardinalFacing = spec.facing,
  x: number = spec.at[0],
  z: number = spec.at[2],
): ZoneFootprint => {
  const [x0, z0, x1, z1] = boxCellRange16(
    orientedPropBox16(spec, spec.size ?? [1, 1], facing, x, z),
  );
  return { x0, x1, z0, z1 };
};

/** Checks whether a prop's rotated XZ footprint fits inside bounds without enumerating cells. */
export const propFitsBounds = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  rect: ZoneFootprint = propCellRect(spec, spec.facing, x, z),
): boolean =>
  rect.x0 >= bounds.x0 && rect.x1 <= bounds.x1 && rect.z0 >= bounds.z0 && rect.z1 <= bounds.z1;

const occupiedCells = (spec: InteriorPropSpec, x: number, z: number, rect: ZoneFootprint) => {
  const { profile } = spec;
  if (!profile) return;
  const [span] = profile.footprint;
  const { min, max } = profile.bounds;
  if (
    profile.footprint.length === 1 &&
    span &&
    span[0] <= min[0] &&
    span[1] <= min[2] &&
    span[2] >= max[0] &&
    span[3] >= max[2]
  )
    return;
  const placement = { ...spec, at: [x, spec.at[1], z] as const };
  const volumes = modelVolumes(profile, placement, modelPivot(profile, placement));
  const width = rect.x1 - rect.x0 + 1;
  const mask = new Uint8Array(width * (rect.z1 - rect.z0 + 1));
  for (const { from, to } of volumes) {
    const left = Math.max(rect.x0, Math.floor(from[0] + 1e-8));
    const right = Math.min(rect.x1 + 1, Math.ceil(to[0] - 1e-8));
    if (left >= right) continue;
    const zStart = Math.max(rect.z0, Math.floor(from[2] + 1e-8));
    const zEnd = Math.min(rect.z1 + 1, Math.ceil(to[2] - 1e-8));
    for (let row = zStart; row < zEnd; row += 1) {
      const offset = (row - rect.z0) * width - rect.x0;
      mask.fill(1, offset + left, offset + right);
    }
  }
  return mask;
};

/** Returns occupied block coordinates for a prop at [x, z], clipped to bounds and compilation caps. */
export const propFootprintCoords = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds?: ZoneFootprint,
  rect: ZoneFootprint = propCellRect(spec, spec.facing, x, z),
): readonly (readonly [number, number])[] => {
  const { x0: bx0, z0: bz0, x1: bx1, z1: bz1 } = rect;
  const { x0, x1, z0, z1 } = bounds ?? rect;
  const cx0 = Math.max(bx0, x0);
  const cz0 = Math.max(bz0, z0);
  const cx1 = Math.min(bx1, x1);
  const cz1 = Math.min(bz1, z1);
  const spanArea = cx1 >= cx0 && cz1 >= cz0 ? (cx1 - cx0 + 1) * (cz1 - cz0 + 1) : 0;
  if (spanArea === 0 || spanArea > MAX_STRUCTURE_DIM * MAX_STRUCTURE_DIM) return [];
  const mask = occupiedCells(spec, x, z, { x0: cx0, x1: cx1, z0: cz0, z1: cz1 });
  let index = 0;
  const out: [number, number][] = [];
  for (let cz = cz0; cz <= cz1; cz += 1) {
    for (let cx = cx0; cx <= cx1; cx += 1) if (!mask || mask[index++]) out.push([cx, cz]);
  }
  return out;
};
