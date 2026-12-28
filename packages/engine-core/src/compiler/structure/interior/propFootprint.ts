import { STRUCTURE_COORDINATE_LIMIT } from '../../../project/structure/bounds';
import { resolveMezzanineYOffset } from './shellTypes';
import { type ZoneFootprint } from './shellTypes';
import type { Vec3 } from '../../../model/identity';
import type { AssetProfile } from '../../assets/contract';
import { CLOCKWISE_FACING } from '../../../project/structure/facings';
import { type BlockRotation, type CardinalFacing } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorVolumeSpec,
} from '../contract';

import { northForwardInstanceYaw } from '../spatial';
import { add3, scale3 } from '../../../math/vec3';
import { rotatePt as rotateCardinalPt } from '../ops/transform';

type Placement = Pick<InteriorPropSpec, 'at' | 'facing' | 'rotation_deg' | 'mount_on' | 'against'>;
// Grid frames turn clockwise; north-forward mesh yaw is counterclockwise.
export const turnAngle = (placement: Placement): BlockRotation =>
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
  return scale3(add3(center, rotateCardinalPt(offset, angle)), SUBVOXEL_UNITS_PER_BLOCK);
};

const modelExtents = (profile: AssetProfile, placement: Placement) => {
  const { min, max } = profile.bounds;
  const angle = turnAngle(placement);
  const origin = scale3(modelPivot(profile, placement), 1 / SUBVOXEL_UNITS_PER_BLOCK);
  const l = add3(origin, rotateCardinalPt(min, angle));
  const h = add3(origin, rotateCardinalPt(max, angle));
  return [
    Math.min(l[0], h[0]),
    Math.min(l[2], h[2]),
    Math.max(l[0], h[0]),
    Math.max(l[2], h[2]),
  ] as const;
};

export const modelVolumes = (
  profile: AssetProfile,
  placement: Placement,
  pivot: Vec3,
  physical = false,
) => {
  const { min, max } = profile.bounds;
  const origin = scale3(pivot, 1 / SUBVOXEL_UNITS_PER_BLOCK);
  const angle = turnAngle(placement);
  const boxes =
    (physical && profile.collisionBoxes) ||
    profile.footprint.map(([a, b, c, d]) => ({
      min: [Math.max(min[0], a), min[1], Math.max(min[2], b)] as Vec3,
      max: [Math.min(max[0], c), max[1], Math.min(max[2], d)] as Vec3,
    }));
  return boxes.map((box) => {
    const l = rotateCardinalPt(box.min, angle);
    const h = rotateCardinalPt(box.max, angle);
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
  const [w16, d16] = [wB * SUBVOXEL_UNITS_PER_BLOCK, dB * SUBVOXEL_UNITS_PER_BLOCK];
  const origin: Vec3 = [
    x * SUBVOXEL_UNITS_PER_BLOCK,
    spec.at[1] * SUBVOXEL_UNITS_PER_BLOCK,
    z * SUBVOXEL_UNITS_PER_BLOCK,
  ];
  const box = orientLocalBox16(
    [0, 0, 0],
    [
      localSizeB[0] * SUBVOXEL_UNITS_PER_BLOCK,
      SUBVOXEL_UNITS_PER_BLOCK,
      localSizeB[1] * SUBVOXEL_UNITS_PER_BLOCK,
    ],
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
    bounds: [
      rx0 / SUBVOXEL_UNITS_PER_BLOCK,
      rz0 / SUBVOXEL_UNITS_PER_BLOCK,
      rx1 / SUBVOXEL_UNITS_PER_BLOCK,
      rz1 / SUBVOXEL_UNITS_PER_BLOCK,
    ] as const,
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
  if (spanArea === 0 || spanArea > STRUCTURE_COORDINATE_LIMIT * STRUCTURE_COORDINATE_LIMIT)
    return [];
  const mask = occupiedCells(spec, x, z, { x0: cx0, x1: cx1, z0: cz0, z1: cz1 });
  let index = 0;
  const out: [number, number][] = [];
  for (let cz = cz0; cz <= cz1; cz += 1) {
    for (let cx = cx0; cx <= cx1; cx += 1) if (!mask || mask[index++]) out.push([cx, cz]);
  }
  return out;
};

export const walkingSurfaceY = (room: InteriorRoomInput, zone?: InteriorVolumeSpec): number => {
  const floorY = room.bounds_from[1] + 1;
  if (zone?.kind === 'platform' || zone?.kind === 'sunken') {
    return floorY + zone.height_16 / SUBVOXEL_UNITS_PER_BLOCK;
  }
  if (zone?.kind === 'mezzanine') return floorY + resolveMezzanineYOffset(room, zone.y_offset_b);
  return floorY;
};

interface RotatableBox16 {
  readonly from_16: readonly [number, number, number];
  readonly to_16: readonly [number, number, number];
  readonly pivot_16?: readonly [number, number, number];
  readonly rotation_y_deg?: number;
}

export const effectivePropYaw = (deg = 0): number => (Math.abs(deg) > 0.01 ? deg : 0);

export const propBoxRotation16 = (
  pivot16: readonly [number, number, number],
  rotationYDeg: number,
): Pick<RotatableBox16, 'rotation_y_deg' | 'pivot_16'> => {
  const yaw = effectivePropYaw(rotationYDeg);
  return yaw !== 0 ? { rotation_y_deg: yaw, pivot_16: pivot16 } : {};
};

const QUARTER_TURN_COS_SIN: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

const exactQuarterTurn = (deg: number): 0 | 1 | 2 | 3 | null => {
  if (!Number.isFinite(deg)) return null;
  const turns = Math.round(deg / 90);
  if (turns * 90 !== deg) return null;
  return (((turns % 4) + 4) % 4) as 0 | 1 | 2 | 3;
};

const quarterTurnBounds16 = (
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  px: number,
  pz: number,
  turn: 0 | 1 | 2 | 3,
): readonly [number, number, number, number] => {
  const [loX, hiX] = x0 <= x1 ? [x0, x1] : [x1, x0];
  const [loZ, hiZ] = z0 <= z1 ? [z0, z1] : [z1, z0];
  if (turn === 1) return [px - (hiZ - pz), pz + (loX - px), px - (loZ - pz), pz + (hiX - px)];
  if (turn === 2) return [px - (hiX - px), pz - (hiZ - pz), px - (loX - px), pz - (loZ - pz)];
  if (turn === 3) return [px + (loZ - pz), pz - (hiX - px), px + (hiZ - pz), pz - (loX - px)];
  return [loX, loZ, hiX, hiZ];
};

export const boxYawCosSin = (deg?: number): readonly [number, number] => {
  const angle = deg ?? 0;
  if (!Number.isFinite(angle)) return [1, 0];
  const turn = exactQuarterTurn(angle);
  if (turn !== null) return QUARTER_TURN_COS_SIN[turn]!;
  const rad = ((angle % 360) * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
};

export const rotateBoxCorner = (
  x: number,
  y: number,
  z: number,
  pivot: readonly [number, number, number] | undefined,
  cos: number,
  sin: number,
): readonly [number, number, number] => {
  if (!pivot || (cos === 1 && sin === 0)) return [x, y, z];
  const [dx, dz] = [x - pivot[0], z - pivot[2]];
  return [pivot[0] + dx * cos - dz * sin, y, pivot[2] + dx * sin + dz * cos];
};

export const rotatedBoxBounds16 = (
  box: RotatableBox16,
): readonly [number, number, number, number] => {
  const [x0, , z0] = box.from_16;
  const [x1, , z1] = box.to_16;
  const deg = box.rotation_y_deg ?? 0;
  if (!box.pivot_16) return [x0, z0, x1, z1];
  const turn = exactQuarterTurn(deg);
  const [px, , pz] = box.pivot_16;
  if (turn !== null) return quarterTurnBounds16(x0, z0, x1, z1, px, pz, turn);
  const [cos, sin] = boxYawCosSin(deg);
  let [minX, minZ, maxX, maxZ] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const cx of [x0, x1]) {
    for (const cz of [z0, z1]) {
      const rx = px + (cx - px) * cos - (cz - pz) * sin;
      const rz = pz + (cx - px) * sin + (cz - pz) * cos;
      minX = Math.min(minX, rx);
      minZ = Math.min(minZ, rz);
      maxX = Math.max(maxX, rx);
      maxZ = Math.max(maxZ, rz);
    }
  }
  return [minX, minZ, maxX, maxZ];
};

const rotatedEdgeRoundoff16 = (box: RotatableBox16): readonly [number, number] => {
  if (!box.pivot_16 || exactQuarterTurn(box.rotation_y_deg ?? 0) !== null) return [0, 0];
  const [px, , pz] = box.pivot_16;
  const [x0, , z0] = box.from_16;
  const [x1, , z1] = box.to_16;
  const dx = Math.max(Math.abs(x0 - px), Math.abs(x1 - px));
  const dz = Math.max(Math.abs(z0 - pz), Math.abs(z1 - pz));
  const localError = 8 * Number.EPSILON * (dx + dz);
  return [
    localError + 2 * Number.EPSILON * Math.abs(px),
    localError + 2 * Number.EPSILON * Math.abs(pz),
  ];
};

const snapGridEdge16 = (edge: number, roundoff: number): number => {
  if (roundoff === 0) return edge;
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const line = (Math.round(edge / u) || 0) * u;
  return Math.abs(edge - line) <= roundoff ? line : edge;
};

const firstCell16 = (edge: number): number => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const cell = Math.floor(edge / u);
  return cell * u > edge ? cell - 1 : cell === 0 ? 0 : cell;
};

const lastCell16 = (edge: number): number => {
  const cell = firstCell16(edge);
  return cell * SUBVOXEL_UNITS_PER_BLOCK === edge ? cell - 1 : cell;
};

export const boxCellRange16 = (box: RotatableBox16): readonly [number, number, number, number] => {
  const [rx0, rz0, rx1, rz1] = rotatedBoxBounds16(box);
  const [errX, errZ] = rotatedEdgeRoundoff16(box);
  return [
    firstCell16(snapGridEdge16(rx0, errX)),
    firstCell16(snapGridEdge16(rz0, errZ)),
    lastCell16(snapGridEdge16(rx1, errX)),
    lastCell16(snapGridEdge16(rz1, errZ)),
  ];
};
