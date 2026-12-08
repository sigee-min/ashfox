import type { CellSolids } from '../meta/blockPhysics';
import { packCellKey } from '../tiles/voxelKey';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type SubVoxelBoxIR,
} from './contract';
import { boxYawCosSin, rotateBoxCorner, rotatedBoxBounds16 } from './zoneRect';

/** Hung, wall-mounted, or raised fixtures that carry themselves and whatever rests on them. */
const SELF_SUPPORTED_TAGS = [
  'floor',
  'wall',
  'corner_post',
  'ceiling',
  'truss',
  'beam',
  'molding',
  'railing',
  'drape',
  'curtain',
  'noren',
  'banner',
  'cable',
  'pipe',
  'pendant',
  'chandelier',
  'pot_rack',
  'tool_rack',
  'shelf',
  'sconce',
  'alcove_display',
  'alcove_shrine',
  'alcove_altar',
  'alcove_tokonoma',
] as const;

/** Furniture parts need a real contact chain, whatever their part name or material suggests. */
const FURNITURE_PART_PREFIXES = ['prop:', 'clutter:', 'story:'] as const;

const CONTACT_EPS_16 = 1.5;

type PointXZ = readonly [number, number];

/** A vertical prism in room space, with the footprint that the GLB emitter draws. */
interface Prism16 {
  readonly y0: number;
  readonly y1: number;
  readonly corners: readonly PointXZ[];
  /** XZ bounds of `corners`: [minX, minZ, maxX, maxZ]. */
  readonly bounds: readonly [number, number, number, number];
  /** Unit X edge direction of the footprint; the Z edge is its perpendicular. */
  readonly axis: PointXZ;
}

type PrismSource = Pick<SubVoxelBoxIR, 'from_16' | 'to_16' | 'pivot_16' | 'rotation_y_deg'>;

const prismOf = (box: PrismSource): Prism16 => {
  const [x0, y0, z0] = box.from_16;
  const [x1, y1, z1] = box.to_16;
  const [cos, sin] = box.pivot_16 ? boxYawCosSin(box.rotation_y_deg) : [1, 0];
  const corner = (x: number, z: number): PointXZ => {
    const [rx, , rz] = rotateBoxCorner(x, y0, z, box.pivot_16, cos, sin);
    return [rx, rz];
  };
  const corners = [corner(x0, z0), corner(x1, z0), corner(x1, z1), corner(x0, z1)];
  return { y0, y1, corners, bounds: rotatedBoxBounds16(box), axis: [cos, sin] };
};

const gapAlong = (a: Prism16, b: Prism16, [ax, az]: PointXZ): number => {
  const project = (p: Prism16): readonly number[] => p.corners.map(([x, z]) => x * ax + z * az);
  const [pa, pb] = [project(a), project(b)];
  return Math.max(Math.min(...pa) - Math.max(...pb), Math.min(...pb) - Math.max(...pa));
};

/** Separating-axis contact test: no face normal may show a gap wider than the tolerance. */
const prismsTouch = (a: Prism16, b: Prism16): boolean => {
  if (Math.max(a.y0 - b.y1, b.y0 - a.y1) > CONTACT_EPS_16) return false;
  return [a, b].every(
    ({ axis: [x, z] }) =>
      gapAlong(a, b, [x, z]) <= CONTACT_EPS_16 && gapAlong(a, b, [-z, x]) <= CONTACT_EPS_16,
  );
};

const isSelfSupported = (box: SubVoxelBoxIR): boolean => {
  const tag = (box.semantic_tag ?? '').toLowerCase();
  if (FURNITURE_PART_PREFIXES.some((p) => tag.startsWith(p))) return false;
  if (box.layer === 'translucent') return true;
  return SELF_SUPPORTED_TAGS.some((t) => tag.includes(t));
};

const cellOf = (v: number): number => Math.floor(v / SUBVOXEL_UNITS_PER_BLOCK);

/** Block columns overlapped by a prism footprint grown by `grow16`. */
const columnsOf = ({ bounds }: Prism16, grow16: number): readonly PointXZ[] => {
  const [x1, z1] = [cellOf(bounds[2] + grow16), cellOf(bounds[3] + grow16)];
  const columns: PointXZ[] = [];
  for (let z = cellOf(bounds[1] - grow16); z <= z1; z += 1) {
    for (let x = cellOf(bounds[0] - grow16); x <= x1; x += 1) columns.push([x, z]);
  }
  return columns;
};

const cellTouches = (
  solids: CellSolids,
  prism: Prism16,
  x: number,
  y: number,
  z: number,
): boolean => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  return solids(x, y, z).some(({ from, to }) =>
    prismsTouch(
      prism,
      prismOf({
        from_16: [x * u + from[0], y * u + from[1], z * u + from[2]],
        to_16: [x * u + to[0], y * u + to[1], z * u + to[2]],
      }),
    ),
  );
};

/** True when a prism meets a solid floor, wall or placed block; the ceiling layer carries nothing. */
const touchesSolidShell = (
  room: InteriorRoomInput,
  solids: CellSolids,
  prism: Prism16,
): boolean => {
  const y0 = cellOf(prism.y0 - CONTACT_EPS_16);
  const y1 = Math.min(cellOf(prism.y1 + CONTACT_EPS_16), room.bounds_to[1] - 1);
  return columnsOf(prism, CONTACT_EPS_16).some(([x, z]) => {
    for (let y = y0; y <= y1; y += 1) if (cellTouches(solids, prism, x, y, z)) return true;
    return false;
  });
};

const indexByColumn = (prisms: ReadonlySet<Prism16>): Map<number, Prism16[]> => {
  const index = new Map<number, Prism16[]>();
  for (const prism of prisms) {
    for (const [x, z] of columnsOf(prism, 0)) {
      const key = packCellKey(x, z);
      const column = index.get(key);
      if (column) column.push(prism);
      else index.set(key, [prism]);
    }
  }
  return index;
};

/**
 * Counts compiled boxes with no contact chain to the solid room shell or a self-supported fixture.
 * Boxes that only touch each other stay floating, so a raised multi-box prop cannot vouch for itself.
 */
export const countFloatingBoxes = (
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  solids: CellSolids,
): number => {
  const supported: Prism16[] = [];
  const pending = new Set<Prism16>();
  for (const box of ir.boxes) {
    const prism = prismOf(box);
    if (isSelfSupported(box) || touchesSolidShell(room, solids, prism)) supported.push(prism);
    else pending.add(prism);
  }
  const index = indexByColumn(pending);
  for (let i = 0; i < supported.length && pending.size > 0; i += 1) {
    const support = supported[i]!;
    const nearby = columnsOf(support, CONTACT_EPS_16).flatMap(
      ([x, z]) => index.get(packCellKey(x, z)) ?? [],
    );
    for (const prism of nearby) {
      if (!pending.has(prism) || !prismsTouch(prism, support)) continue;
      pending.delete(prism);
      supported.push(prism);
    }
  }
  return pending.size;
};
