import { modelPivot, modelVolumes, modelExtents } from './modelPlacement';
import { MAX_STRUCTURE_DIM, type CardinalFacing } from '../../../project/structure/contract';

import { SUBVOXEL_UNITS_PER_BLOCK, type InteriorPropSpec } from './contract';
import type { Vec3 } from '../../../model/identity';
import {
  boxCellRange16,
  effectivePropYaw,
  propBoxRotation16,
  rotatedBoxBounds16,
  type ZoneFootprint,
} from './zoneRect';

const CW_FACING: readonly CardinalFacing[] = ['north', 'east', 'south', 'west'];

/** Snaps a cardinal facing to the nearest 90-deg multiple of deg, returning remainder degrees. */
export const snapRotateFacing = (
  facing: CardinalFacing,
  deg: number,
): { readonly facing: CardinalFacing; readonly remDeg: number } => {
  const yaw = effectivePropYaw(deg);
  const steps = Math.round(yaw / 90);
  const idx = CW_FACING.indexOf(facing);
  return {
    facing: CW_FACING[(((idx + steps) % 4) + 4) % 4]!,
    remDeg: yaw - steps * 90,
  };
};

const rotatePt = ([x, y, z]: Vec3, w16: number, d16: number, facing: CardinalFacing): Vec3 => {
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
  const rotW = facing === 'east' || facing === 'west' ? d16 : w16;
  const rotD = facing === 'east' || facing === 'west' ? w16 : d16;
  return [origin16[0] + rotW / 2, origin16[1], origin16[2] + rotD / 2];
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
  const a = rotatePt(from, w16, d16, facing);
  const c = rotatePt(to, w16, d16, facing);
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
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const [w16, d16] = [wB * u, dB * u];
  const origin: Vec3 = [x * u, spec.at[1] * u, z * u];
  const box = orientLocalBox16(
    [0, 0, 0],
    [localSizeB[0] * u, u, localSizeB[1] * u],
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
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const rotation = snapRotateFacing(facing, spec.rotation_deg ?? 0);
  if (spec.profile && !rotation.remDeg) {
    const bounds = modelExtents(spec.profile, { ...spec, facing, at: [x, spec.at[1], z] });
    return {
      bounds,
      facing: rotation.facing,
      cardinal: true,
    };
  }
  const box = orientedPropBox16(spec, localSizeB, facing, x, z);

  const [rx0, rz0, rx1, rz1] = rotatedBoxBounds16(box);
  const bounds = [rx0 / u, rz0 / u, rx1 / u, rz1 / u] as const;
  return { bounds, facing: rotation.facing, cardinal: rotation.remDeg === 0 };
};

/** Inclusive XZ footprint at the authored pose or an explicit candidate facing and position. */
export const propCellRect = (
  spec: InteriorPropSpec,
  facing: CardinalFacing = spec.facing,
  x: number = spec.at[0],
  z: number = spec.at[2],
): ZoneFootprint => {
  const box = orientedPropBox16(spec, spec.size ?? [1, 1], facing, x, z);
  const [x0, z0, x1, z1] = boxCellRange16(box);
  return { x0, x1, z0, z1 };
};

/** Checks whether a prop's rotated XZ footprint fits inside bounds without enumerating cells. */
export const propFitsBounds = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  rect: ZoneFootprint = propCellRect(spec, spec.facing, x, z),
): boolean => {
  if (rect.x0 < bounds.x0 || rect.x1 > bounds.x1 || rect.z0 < bounds.z0 || rect.z1 > bounds.z1)
    return false;
  return true;
};

const occupiedCells = (spec: InteriorPropSpec, x: number, z: number, rect: ZoneFootprint) => {
  const { profile } = spec;
  if (!profile) return;
  // A solid rectangular footprint already occupies every cell in its rotated bounds.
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
    const left = Math.max(rect.x0, Math.floor(from[0] + 1e-8)),
      right = Math.min(rect.x1 + 1, Math.ceil(to[0] - 1e-8));
    if (left >= right) continue;
    for (
      let row = Math.max(rect.z0, Math.floor(from[2] + 1e-8));
      row < Math.min(rect.z1 + 1, Math.ceil(to[2] - 1e-8));
      row++
    ) {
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
  const cx0 = Math.max(bx0, x0),
    cz0 = Math.max(bz0, z0),
    cx1 = Math.min(bx1, x1),
    cz1 = Math.min(bz1, z1);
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
