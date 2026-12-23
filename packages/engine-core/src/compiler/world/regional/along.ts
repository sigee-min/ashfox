/**
 * Objects along a path or plaza. Along a path the sites follow the one network distance, so the
 * rhythm runs on across tiles; along a plaza they follow its border.
 */
import { worldBlockHash } from '../../../math/blockHash';
import { CARDINAL_DIRS } from '../access';
import type { PublicCell } from '../frontage';
import { RESERVED, type Reservations } from './reserve';
import { beside, objectAt, take, type PopulateItem, type Spot } from './spots';
import type { PlacedObject } from './types';

export interface AlongContext {
  readonly seed: number;
  readonly reserved: Reservations;
}

interface Placed {
  readonly objects: PlacedObject[];
  /** Spacing steps with no free cell. */
  readonly skipped: number;
}

const BESIDE_A_PATH = RESERVED.shoulder | RESERVED.hedge;

export const alongPath = (
  { seed, reserved }: AlongContext,
  item: PopulateItem,
  route: readonly PublicCell[],
): Placed => {
  const spacing = item.block.spacing!;
  const slack = Math.min(spacing, 4);
  const objects: PlacedObject[] = [];
  const steps = new Map<number, PublicCell[]>();
  for (const cell of route) {
    if (cell.surface === 'plaza' || cell.networkDistance % spacing >= slack) continue;
    const step = Math.floor(cell.networkDistance / spacing);
    const cells = steps.get(step);
    if (cells) cells.push(cell);
    else steps.set(step, [cell]);
  }
  let skipped = 0;
  for (const [step, cells] of [...steps].sort((a, b) => a[0] - b[0])) {
    const near = ({ origin }: PlacedObject) =>
      objects.some((other) => {
        const gap = Math.abs(other.origin.x - origin.x) + Math.abs(other.origin.z - origin.z);
        return gap < Math.ceil(spacing / 2);
      });
    const order = (spot: Spot) => worldBlockHash(spot.x, step, spot.z, seed);
    const sites = cells
      .sort((a, b) => a.networkDistance - b.networkDistance || a.x - b.x || a.z - b.z)
      .flatMap((cell) =>
        CARDINAL_DIRS.map((away) => beside(item, cell.x, cell.z, away)).sort(
          (a, b) => order(a) - order(b),
        ),
      );
    const before = objects.length;
    let covered = false;
    for (const spot of sites) {
      const object = objectAt(reserved, item, spot, BESIDE_A_PATH);
      if (!object) continue;
      if (near(object)) covered = true;
      else objects.push(take(reserved, object));
    }
    if (objects.length === before && !covered) skipped += 1;
  }
  return { objects, skipped };
};

/** The border sites of the box around the plaza cells, one walk round it. */
const ringOf = (item: PopulateItem, cells: readonly PublicCell[]): Spot[] => {
  const xs = cells.map((cell) => cell.x);
  const zs = cells.map((cell) => cell.z);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...zs);
  const bottom = Math.max(...zs);
  const north = { dx: 0, dz: -1 } as const;
  const east = { dx: 1, dz: 0 } as const;
  const south = { dx: 0, dz: 1 } as const;
  const west = { dx: -1, dz: 0 } as const;
  const ring: Spot[] = [];
  for (let x = left; x <= right; x += 1) ring.push(beside(item, x, top, north));
  for (let z = top; z <= bottom; z += 1) ring.push(beside(item, right, z, east));
  for (let x = right; x >= left; x -= 1) ring.push(beside(item, x, bottom, south));
  for (let z = bottom; z >= top; z -= 1) ring.push(beside(item, left, z, west));
  return ring;
};

export const alongPlaza = (
  { reserved }: AlongContext,
  item: PopulateItem,
  cells: readonly PublicCell[],
): Placed => {
  const spacing = item.block.spacing!;
  const objects: PlacedObject[] = [];
  let due = 0;
  let skipped = 0;
  for (const [at, spot] of ringOf(item, cells).entries()) {
    if (at < due) continue;
    const object = objectAt(reserved, item, spot, BESIDE_A_PATH);
    if (object) {
      objects.push(take(reserved, object));
      due = at + spacing;
    } else if (at >= due + spacing - 1) {
      skipped += 1;
      due += spacing;
    }
  }
  return { objects, skipped };
};
