import { createLazyValue } from '../../../lazy';
import type { WorldCompiledParcel } from '../contract';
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
  readonly parcel: WorldCompiledParcel | undefined;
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

export const parcelMapFor = (parcels: readonly WorldCompiledParcel[]) => {
  const index = new Map<string, WorldCompiledParcel>();
  for (const parcel of parcels) {
    const { id } = parcel;
    if (!index.has(id)) index.set(id, parcel);
  }
  return index;
};

export const villageYards = (village: PlannedVillage): readonly BuildingYard[] => {
  const parcels = parcelMapFor(village.parcels);
  return village.entries.map((entry) =>
    buildingYard(entry, entry.parcelId === undefined ? undefined : parcels.get(entry.parcelId)),
  );
};

/** A building without a cut lot keeps the yard its role asks for. */
const buildingYard = (
  entry: PlannedPlacementEntry,
  parcel: WorldCompiledParcel | undefined,
): BuildingYard => {
  const p = entry.placement;
  const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
  const [doorX] = placementLocalOffset(p, entry.doorThreshold[0], entry.doorThreshold[1]);
  const prof = buildingRoleProfile(p.role);
  if (!parcel) {
    return {
      entry,
      parcel,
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
    parcel,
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

function* slide(from: number, to: number): Iterable<number> {
  const n = Math.floor(Math.abs(to - from) / SLIDE_M);
  const step = Math.sign(to - from) * SLIDE_M;
  for (let i = 0; i <= n; i++) yield from + step * i;
}

type LocalPose = readonly [x: number, z: number, turnDeg: number];

const doorPoses = (y: BuildingYard, [hw, hd]: Xz): readonly LocalPose[] =>
  [1.15, -1.15, 1.65, -1.65, 2.15, -2.15, 2.65, -2.65]
    .map((dx): LocalPose => [y.doorX + dx, y.wall.z + WALL_OFFSET_M + hd, 0])
    .filter(([x]) => Math.abs(x) + hw <= y.wall.x + 0.8);

function* localPoses(
  y: BuildingYard,
  anchor: YardAnchor,
  [hw, hd]: Xz,
  flip: 1 | -1,
): Iterable<LocalPose> {
  const span = y.wall.x - hw;
  switch (anchor) {
    case 'door':
      return yield* doorPoses(y, [hw, hd]);
    case 'front': {
      const away = y.doorX > 0 ? -1 : 1;
      for (const sign of [away, -away]) {
        for (const x of slide(span * sign, y.doorX)) yield [x, y.wall.z + WALL_OFFSET_M + hd, 0];
      }
      return;
    }
    case 'side':
      for (const sign of [flip, -flip]) {
        for (const z of slide(y.wall.z - hw - 0.5, -y.wall.z + hw))
          yield [sign * (y.wall.x + WALL_OFFSET_M + hd), z, sign * 90];
      }
      return;
    case 'back':
      for (const x of slide(flip * span, -flip * span))
        yield [x, -y.wall.z - WALL_OFFSET_M - hd, 180];
      return;
    case 'yard':
      return yield* yardPoses(y, [hw, hd], flip);
  }
}

function* yardPoses(y: BuildingYard, [hw, hd]: Xz, flip: 1 | -1): Iterable<LocalPose> {
  const [near, far] = [-y.wall.z - 0.6 - hd, y.lot.backZ + 0.45 + hd];
  if (far > near) return;
  const [a, b] = [y.lot.minX + 0.45 + hw, y.lot.maxX - 0.45 - hw];
  for (const z of slide(far, near)) {
    for (const x of flip > 0 ? slide(a, b) : slide(b, a)) yield [x, z, 0];
  }
}

/** Retry wall anchors one row outward only after exhausting the preferred row. */
export function* anchorPoses(
  yard: BuildingYard,
  anchor: YardAnchor,
  half: Xz,
  flip: 1 | -1,
): Iterable<PropPose> {
  const rows = anchor === 'door' || anchor === 'yard' ? 1 : 2;
  for (let row = 0; row < rows; row++) {
    for (const [x, z, turn] of localPoses(yard, anchor, half, flip)) {
      const dz = turn === 180 ? -1 : turn === 0 ? 1 : 0;
      const at = yardPoint(yard, x + row * Math.sign(turn % 180), z + row * dz);
      yield { at, facingDeg: yard.entry.placement.facingDeg + turn };
    }
  }
}

interface TreeStrip {
  readonly z: number;
  readonly start: number;
  readonly count: number;
}

const clippedStrip = (
  range: Xz,
  x0: number,
  lastX: number,
  z: number,
  valid: (i: number) => boolean,
): TreeStrip | null => {
  let start = Math.max(0, Math.floor((range[0] - x0) / SLIDE_M));
  let end = Math.min(lastX, Math.ceil((range[1] - x0) / SLIDE_M));
  while (start <= end && !valid(start)) start++;
  while (end >= start && !valid(end)) end--;
  return start <= end ? { z, start, count: end - start + 1 } : null;
};

/** Clip on the original half-metre lattice, retaining the world-distance test at both edges. */
function* treeStrips(y: BuildingYard): Iterable<TreeStrip> {
  const x0 = y.lot.minX - 3;
  const z0 = y.lot.backZ - 2;
  const lastX = Math.floor((y.lot.maxX + 3 - x0) / SLIDE_M);
  const firstZ = Math.max(0, Math.floor((-y.wall.z - 5 - z0) / SLIDE_M));
  const lastZ = Math.floor((y.wall.z - z0) / SLIDE_M);
  const box = y.entry.placement;
  for (let row = firstZ; row <= lastZ; row++) {
    const z = z0 + row * SLIDE_M;
    // Cardinal placements keep local axes independent, including rounding after translation.
    const localZ = placementLocalOffset(box, ...yardPoint(y, 0, z))[1];
    const dz = Math.max(0, Math.abs(localZ) - y.wall.z);
    if (dz > 5) continue;
    const outer = y.wall.x + Math.sqrt(25 - dz * dz);
    const inner = y.wall.x + Math.sqrt(Math.max(0, 9 - dz * dz));
    const ranges =
      dz >= 3 ? [[-outer, outer] as const] : [[-outer, -inner] as const, [inner, outer] as const];
    const valid = (i: number) => {
      const d = distToPlacementBox(box, ...yardPoint(y, x0 + i * SLIDE_M, z));
      return d >= 3 && d <= 5;
    };
    for (const range of ranges) {
      const strip = clippedStrip(range, x0, lastX, z, valid);
      if (strip) yield strip;
    }
  }
}

function* stripPoints(y: BuildingYard, skip: number, limit: number): Iterable<Xz> {
  for (const { z, start, count } of treeStrips(y)) {
    for (let i = skip; i < count; i++) {
      yield yardPoint(y, y.lot.minX - 3 + (start + i) * SLIDE_M, z);
      if (--limit === 0) return;
    }
    skip = Math.max(0, skip - count);
  }
}

/** A first attempt needs only its first strip. Later trees rotate by the exact ring length. */
export const treeSpots = (yard: BuildingYard, target: number) => {
  // A lot containing the building always reaches the side ring. For offset lots,
  // exclude empty rings before they can trigger a missing-import diagnostic.
  const { lot, wall } = yard;
  const coversWall = lot.minX <= -wall.x && lot.maxX >= wall.x + SLIDE_M && lot.backZ <= -wall.z;
  if (!coversWall && treeStrips(yard)[Symbol.iterator]().next().done) return null;
  const length = createLazyValue(() => {
    let total = 0;
    for (const strip of treeStrips(yard)) total += strip.count;
    return total;
  });
  return (index: number): Iterable<Xz> => ({
    *[Symbol.iterator]() {
      const n = index === 0 ? 0 : length();
      const offset = n ? (index * Math.max(1, Math.floor(n / target))) % n : 0;
      yield* stripPoints(yard, offset, Infinity);
      if (offset) yield* stripPoints(yard, 0, offset);
    },
  });
};
