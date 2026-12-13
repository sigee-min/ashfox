import {
  distToPlacementBox,
  placementLocalOffset,
  placementWorldPoint,
  type PlacementBox,
} from '../footprint';
import type { PlannedPlacementEntry, PlannedVillage, Xz } from './contract';
import type { PropPose } from './propSite';
import { buildingRoleProfile } from './roles';

/** Ground a yard prop can be asked to stand on, in the building's own frame. */
export type YardAnchor = 'door' | 'front' | 'side' | 'back' | 'yard';

/** Open ground of one building: its lot outline around its walls, front on local +Z. */
export interface BuildingYard {
  readonly entry: PlannedPlacementEntry;
  readonly wall: { readonly x: number; readonly z: number };
  readonly doorX: number;
  /** Lot sides and rear in local metres; the front line is the street's. */
  readonly lot: { readonly minX: number; readonly maxX: number; readonly backZ: number };
}

const WALL_OFFSET_M = 0.25;
const SLIDE_M = 0.5;

export const yardPoint = (yard: BuildingYard, x: number, z: number): Xz => {
  const [wx, , wz] = placementWorldPoint(yard.entry.placement, [x, 0, z]);
  return [wx, wz];
};

/** A building without a cut lot keeps the yard its role asks for. */
export const buildingYard = (
  village: PlannedVillage,
  entry: PlannedPlacementEntry,
): BuildingYard => {
  const p = entry.placement;
  const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
  const [doorX] = placementLocalOffset(p, entry.doorThreshold[0], entry.doorThreshold[1]);
  const parcel = village.parcels.find((q) => q.id === entry.parcelId);
  const prof = buildingRoleProfile(p.role);
  if (!parcel) {
    return {
      entry,
      wall: { x: hw, z: hd },
      doorX,
      lot: {
        minX: -hw - prof.sideYardM,
        maxX: hw + prof.sideYardM,
        backZ: -hd - prof.backYardM,
      },
    };
  }
  const [cx, cz] = placementLocalOffset(p, parcel.center[0], parcel.center[1]);
  return {
    entry,
    wall: { x: hw, z: hd },
    doorX,
    lot: {
      minX: cx - parcel.width * 0.5,
      maxX: cx + parcel.width * 0.5,
      backZ: cz - parcel.depth * 0.5,
    },
  };
};

/** Doorway strip kept open so a path, a person and the door leaf all fit. */
export const doorwayBox = (yard: BuildingYard): PlacementBox => {
  const [x, z] = yardPoint(yard, yard.doorX, yard.wall.z + 1.25);
  return {
    position: [x, 0, z],
    facingDeg: yard.entry.placement.facingDeg,
    footprint: [1.3, 2.5],
  };
};

const slide = (from: number, to: number): readonly number[] => {
  const n = Math.max(0, Math.floor(Math.abs(to - from) / SLIDE_M));
  const step = Math.sign(to - from) * SLIDE_M;
  return Array.from({ length: n + 1 }, (_, i) => from + step * i);
};

type LocalPose = readonly [x: number, z: number, turnDeg: number];

const doorPoses = (y: BuildingYard, [hw, hd]: Xz): readonly LocalPose[] =>
  [1.15, -1.15, 1.65, -1.65, 2.15, -2.15, 2.65, -2.65]
    .map((dx): LocalPose => [y.doorX + dx, y.wall.z + WALL_OFFSET_M + hd, 0])
    .filter(([x]) => Math.abs(x) + hw <= y.wall.x + 0.8);

const frontPoses = (y: BuildingYard, [hw, hd]: Xz): readonly LocalPose[] => {
  const away = y.doorX > 0 ? -1 : 1;
  const span = y.wall.x - hw;
  return [away, -away].flatMap((s) =>
    slide(span * s, y.doorX).map((x): LocalPose => [x, y.wall.z + WALL_OFFSET_M + hd, 0]),
  );
};

const sidePoses = (y: BuildingYard, [hw, hd]: Xz, flip: 1 | -1): readonly LocalPose[] =>
  ([flip, -flip] as const).flatMap((s) =>
    slide(y.wall.z - hw - 0.5, -y.wall.z + hw).map((z): LocalPose => [
      s * (y.wall.x + WALL_OFFSET_M + hd),
      z,
      s * 90,
    ]),
  );

const backPoses = (y: BuildingYard, [hw, hd]: Xz, flip: 1 | -1): readonly LocalPose[] =>
  slide(flip * (y.wall.x - hw), -flip * (y.wall.x - hw)).map((x): LocalPose => [
    x,
    -y.wall.z - WALL_OFFSET_M - hd,
    180,
  ]);

const yardPoses = (y: BuildingYard, [hw, hd]: Xz, flip: 1 | -1): readonly LocalPose[] => {
  const [near, far] = [-y.wall.z - 0.6 - hd, y.lot.backZ + 0.45 + hd];
  if (far > near) return [];
  const [a, b] = [y.lot.minX + 0.45 + hw, y.lot.maxX - 0.45 - hw];
  const xs = flip > 0 ? slide(a, b) : slide(b, a);
  return slide(far, near).flatMap((z) => xs.map((x): LocalPose => [x, z, 0]));
};

/** Poses at an anchor in order of preference; `flip` mirrors neighbours so yards differ. */
export const anchorPoses = (
  yard: BuildingYard,
  anchor: YardAnchor,
  half: Xz,
  flip: 1 | -1,
): readonly PropPose[] => {
  const local = {
    door: () => doorPoses(yard, half),
    front: () => frontPoses(yard, half),
    side: () => sidePoses(yard, half, flip),
    back: () => backPoses(yard, half, flip),
    yard: () => yardPoses(yard, half, flip),
  }[anchor]();
  const poses = local.map(([x, z, turn]) => ({
    at: yardPoint(yard, x, z),
    facingDeg: yard.entry.placement.facingDeg + turn,
  }));
  if (anchor === 'yard' || anchor === 'door') return poses;
  // A snapped candidate can lose its wall gap. Retry the next row along the outward normal.
  return [
    ...poses,
    ...local.map(([x, z, turn]) => ({
      at: yardPoint(yard, x + Math.sign(turn % 180), z + (turn === 180 ? -1 : turn === 0 ? 1 : 0)),
      facingDeg: yard.entry.placement.facingDeg + turn,
    })),
  ];
};

/** Open spots behind and beside a building, farthest from its walls first. */
export const treeSpots = (yard: BuildingYard): readonly Xz[] => {
  const out: Xz[] = [];
  for (const z of slide(yard.lot.backZ - 2, yard.wall.z)) {
    for (const x of slide(yard.lot.minX - 3, yard.lot.maxX + 3)) out.push(yardPoint(yard, x, z));
  }
  const box = yard.entry.placement;
  return out.filter(([x, z]) => {
    const d = distToPlacementBox(box, x, z);
    return d >= 3 && d <= 5;
  });
};
