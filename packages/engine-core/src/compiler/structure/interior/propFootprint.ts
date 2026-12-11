import { MAX_STRUCTURE_DIM, type CardinalFacing } from '../../../project/structure/contract';
import { SUBVOXEL_UNITS_PER_BLOCK, type InteriorPropSpec } from './contract';
import { authoredPropSizeB, orientLocalBox16, resolvePropPose } from './propsGeo';
import { boxCellRange16, boxYawCosSin, rotatedBoxBounds16, type ZoneFootprint } from './zoneRect';

const CW_FACING: readonly CardinalFacing[] = ['north', 'east', 'south', 'west'];

const diningSeatOffsets = (
  wB: number,
  dB: number,
  seatCount: number,
): readonly [number, number, CardinalFacing][] => {
  const seats: [number, number, CardinalFacing][] = [];
  for (let i = 0; i < wB && seats.length < seatCount; i += 1) {
    seats.push([i, -1, 'south']);
    if (seats.length < seatCount) seats.push([i, dB, 'north']);
  }
  if (seats.length < seatCount) seats.push([-1, 0, 'east']);
  if (seats.length < seatCount) seats.push([wB, 0, 'west']);
  return seats;
};

const rotateChairOffset = (
  lx: number,
  lz: number,
  relFacing: CardinalFacing,
  wB: number,
  dB: number,
  tableFacing: CardinalFacing,
): readonly [number, number, CardinalFacing] => {
  const rotIdx = CW_FACING.indexOf(tableFacing);
  const nextFacing = CW_FACING[(CW_FACING.indexOf(relFacing) + rotIdx) % 4]!;
  if (tableFacing === 'east') return [dB - 1 - lz, lx, nextFacing];
  if (tableFacing === 'south') return [wB - 1 - lx, dB - 1 - lz, nextFacing];
  if (tableFacing === 'west') return [lz, wB - 1 - lx, nextFacing];
  return [lx, lz, nextFacing];
};

const rotatePointXZ = (
  x: number,
  z: number,
  px: number,
  pz: number,
  deg: number,
): readonly [number, number] => {
  const [cos, sin] = boxYawCosSin(deg);
  if (cos === 1 && sin === 0) return [x, z];
  return [px + (x - px) * cos - (z - pz) * sin, pz + (x - px) * sin + (z - pz) * cos];
};

/** Snaps a cardinal facing to the nearest 90-deg multiple of deg, returning remainder degrees. */
export const snapRotateFacing = (
  facing: CardinalFacing,
  deg: number,
): { readonly facing: CardinalFacing; readonly remDeg: number } => {
  if (Math.abs(deg) <= 1e-4) return { facing, remDeg: 0 };
  const steps = Math.round(deg / 90);
  const idx = CW_FACING.indexOf(facing);
  return {
    facing: CW_FACING[(((idx + steps) % 4) + 4) % 4]!,
    remDeg: deg - steps * 90,
  };
};

interface DiningChairPose {
  readonly cx: number;
  readonly cz: number;
  readonly facing: CardinalFacing;
  readonly remDeg: number;
}

/** Computes world XZ centers and orientations for all chairs of a dining_set at [ox, oz]. */
export const diningChairPoses = (
  spec: InteriorPropSpec,
  ox: number = spec.at[0],
  oz: number = spec.at[2],
): readonly DiningChairPose[] => {
  if (spec.kind !== 'dining_set') return [];
  const [wB, dB] = spec.size ?? [2, 1];
  const [rw, rd] = spec.facing === 'east' || spec.facing === 'west' ? [dB, wB] : [wB, dB];
  const count = spec.seat_count ?? Math.max(2, wB * 2);
  const yaw = spec.rotation_deg ?? 0;
  const [px, pz] = [ox + rw / 2, oz + rd / 2];
  return diningSeatOffsets(wB, dB, count).map(([lx, lz, relFacing]) => {
    const [rx, rz, baseFacing] = rotateChairOffset(lx, lz, relFacing, wB, dB, spec.facing);
    const [cx, cz] = rotatePointXZ(ox + rx + 0.5, oz + rz + 0.5, px, pz, yaw);
    const rot = snapRotateFacing(baseFacing, yaw);
    return { cx, cz, facing: rot.facing, remDeg: rot.remDeg };
  });
};

const orientedPropBox16 = (
  spec: InteriorPropSpec,
  localSizeB: readonly [number, number],
  facing: CardinalFacing,
  x: number,
  z: number,
) => {
  const [wB, dB] = authoredPropSizeB(spec);
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const [w16, d16] = [wB * u, dB * u];
  const pose = resolvePropPose([x, spec.at[1], z], w16, d16, facing, 0, 0, spec.rotation_deg ?? 0);
  const box = orientLocalBox16(
    [0, 0, 0],
    [localSizeB[0] * u, u, localSizeB[1] * u],
    pose.origin16,
    w16,
    d16,
    facing,
  );
  return {
    box: { ...box, pivot_16: pose.pivot16, rotation_y_deg: pose.rotationYDeg },
    rotationYDeg: pose.rotationYDeg,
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
  const { box, rotationYDeg } = orientedPropBox16(spec, localSizeB, facing, x, z);
  const rot = snapRotateFacing(facing, rotationYDeg);
  const [rx0, rz0, rx1, rz1] = rotatedBoxBounds16(box);
  const bounds = [rx0 / u, rz0 / u, rx1 / u, rz1 / u] as const;
  return { bounds, facing: rot.facing, cardinal: Math.abs(rot.remDeg) <= 1e-4 };
};

/** Inclusive XZ footprint at the authored pose or an explicit candidate facing and position. */
export const propCellRect = (
  spec: InteriorPropSpec,
  facing: CardinalFacing = spec.facing,
  x: number = spec.at[0],
  z: number = spec.at[2],
): ZoneFootprint => {
  const { box } = orientedPropBox16(spec, authoredPropSizeB(spec), facing, x, z);
  const [x0, z0, x1, z1] = boxCellRange16(box);
  return { x0, x1, z0, z1 };
};

/** Checks whether a prop's rotated XZ footprint fits inside bounds without enumerating cells. */
export const propFitsBounds = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
): boolean => {
  const { x0: bx0, z0: bz0, x1: bx1, z1: bz1 } = propCellRect(spec, spec.facing, x, z);
  if (bx0 < bounds.x0 || bx1 > bounds.x1 || bz0 < bounds.z0 || bz1 > bounds.z1) return false;
  return diningChairPoses(spec, x, z).every((pose) => {
    const [cx, cz] = [Math.floor(pose.cx), Math.floor(pose.cz)];
    return cx >= bounds.x0 && cx <= bounds.x1 && cz >= bounds.z0 && cz <= bounds.z1;
  });
};

/** Returns occupied block coordinates for a prop at [x, z], clipped to bounds and compilation caps. */
export const propFootprintCoords = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds?: ZoneFootprint,
): readonly (readonly [number, number])[] => {
  const { x0: bx0, z0: bz0, x1: bx1, z1: bz1 } = propCellRect(spec, spec.facing, x, z);
  const cx0 = bounds ? Math.max(bx0, bounds.x0) : bx0;
  const cz0 = bounds ? Math.max(bz0, bounds.z0) : bz0;
  const cx1 = bounds ? Math.min(bx1, bounds.x1) : bx1;
  const cz1 = bounds ? Math.min(bz1, bounds.z1) : bz1;
  const spanArea = cx1 >= cx0 && cz1 >= cz0 ? (cx1 - cx0 + 1) * (cz1 - cz0 + 1) : 0;
  if (spanArea === 0 || spanArea > MAX_STRUCTURE_DIM * MAX_STRUCTURE_DIM) return [];
  const out: [number, number][] = [];
  for (let cz = cz0; cz <= cz1; cz += 1) {
    for (let cx = cx0; cx <= cx1; cx += 1) out.push([cx, cz]);
  }
  for (const pose of diningChairPoses(spec, x, z)) {
    out.push([Math.floor(pose.cx), Math.floor(pose.cz)]);
  }
  return out;
};
