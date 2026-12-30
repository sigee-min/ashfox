import { openingBlocked } from './occupancy';
import type { openingSpace } from './opening';
import {
  boxYawCosSin,
  rotateBoxCorner,
  rotatedBoxBounds16,
  modelVolumes,
  orientedPropFootprint,
} from './propFootprint';
import type { Vec3 } from '../../../model/identity';
import { type CardinalFacing } from '../../../project/structure/contract';
import {
  type CustomPropMount,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type JoinEdges,
  SUBVOXEL_UNITS_PER_BLOCK,
  type SubVoxelBoxIR,
} from '../contract';
import { type CellSolids } from '../meta/physics';
import { northForwardInstanceYaw, failEval } from '../spatial';
import { packCellKey } from '../tiles';
import { add3, scale3 } from '../../../math/vec3';
import { canonicalRotatePoint } from '../../../model/transform';
import type { AssetProfile, SupportRect } from '../../assets/contract';

export const mountBoxes = (mounts: readonly CustomPropMount[]) =>
  mounts.flatMap((m) =>
    m.colliders.map((c) => ({
      from_16: scale3(c.from, SUBVOXEL_UNITS_PER_BLOCK),
      to_16: scale3(c.to, SUBVOXEL_UNITS_PER_BLOCK),
      collides: true,
    })),
  );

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

const supportCells = (surface: SupportRect) => {
  const occupied: AssetProfile['bounds'][] = [];
  return (
    { min, max }: AssetProfile['bounds'],
    available: (point: Vec3) => boolean,
  ): Vec3 | undefined => {
    const y = surface.y - min[1];
    if (!Number.isInteger(y)) return;
    let best: Vec3 | undefined;
    for (let z = Math.ceil(surface.minZ - min[2]); z + max[2] <= surface.maxZ; z++)
      for (let x = Math.ceil(surface.minX - min[0]); x + max[0] <= surface.maxX; x++) {
        if (best && x * x + z * z >= best[0] ** 2 + best[2] ** 2) continue;
        if (
          occupied.some(
            (b) =>
              x + min[0] < b.max[0] &&
              x + max[0] > b.min[0] &&
              z + min[2] < b.max[2] &&
              z + max[2] > b.min[2],
          )
        )
          continue;
        if (available([x, y, z])) best = [x, y, z];
      }
    if (best) occupied.push({ min: add3(best, min), max: add3(best, max) });
    return best;
  };
};

export const scatterOnSupports = (
  room: InteriorRoomInput,
  specs: readonly InteriorPropSpec[],
  mounts: readonly CustomPropMount[],
  source: string,
  openings: ReturnType<typeof openingSpace>,
) => {
  const items = room.props?.filter((s) => s.scatter);
  if (!items?.length) return mounts;
  const result = [...mounts];
  const models = new Map(specs.map((s) => [s.id, s.profile]));
  const parents = new Map(mounts.map((m) => [m.id, m]));
  const space = new Map<string, ReturnType<typeof supportCells>>();
  for (const item of items) {
    const { on } = item.scatter!;
    const mount = parents.get(on);
    const profile = models.get(on);
    if (!profile || !mount || !item.profile)
      return failEval(
        source,
        'structure.missing-support',
        item.id + ' requires a placed asset named ' + on,
      );
    if (!space.has(on)) {
      const rect = topSurface(profile);
      if (rect) space.set(on, supportCells(rect));
    }
    const yaw = northForwardInstanceYaw(mount.facing, mount.rotation_y_deg);
    const U = SUBVOXEL_UNITS_PER_BLOCK;
    const world = (local: Vec3) =>
      add3(mount.at_16, scale3(canonicalRotatePoint(local, [0, yaw, 0]), U));
    const pose: InteriorPropSpec = { ...item, mount_on: 'counter_top', facing: mount.facing };
    let selected: readonly CustomPropMount[] = [];
    const local = space.get(on)?.(item.profile.bounds, (at) => {
      const point = world(at);
      if (result.some(({ at_16 }) => at_16.every((n, i) => n === point[i]))) return false;
      const candidate = buildCustomMounts(pose, point, mount.rotation_y_deg);
      const boxes = mountBoxes(candidate);
      if (room.openings.some((op) => openingBlocked(op, boxes)) || openings?.scatter(pose, point))
        return false;
      selected = candidate;
      return true;
    });
    if (!local)
      return failEval(source, 'structure.insufficient-support', item.id + ' cannot fit on ' + on);
    const pivot = world(local);
    if (pivot[1] / U + item.profile.bounds.max[1] > room.bounds_to[1])
      return failEval(
        source,
        'structure.insufficient-support',
        item.id + ' exceeds the ceiling above ' + on,
      );
    result.push(...selected);
  }
  return result;
};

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

const anchored = new Set([
  'trim',
  'overhead',
  'grate',
  'rail',
  'truss',
  'mounted',
  'recess',
  'curtain',
  'fabric',
  'pane',
  'door',
]);

const isSelfSupported = (box: SubVoxelBoxIR): boolean =>
  box.fixture !== undefined &&
  (anchored.has(box.fixture) || (box.fixture === 'divider' && box.layer === 'translucent'));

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
  mounts: readonly CustomPropMount[] = [],
): number => {
  const supported: Prism16[] = [];
  const pending = new Set<Prism16>();
  const register = (box: PrismSource, anchored: boolean) => {
    const prism = prismOf(box);
    if (anchored || touchesSolidShell(room, solids, prism)) supported.push(prism);
    else pending.add(prism);
  };
  for (const box of ir.boxes) register(box, isSelfSupported(box));
  // Model colliders transmit support but are not themselves room boxes.
  const boxes = [...pending];
  for (const collider of mountBoxes(mounts)) register(collider, false);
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
  return boxes.filter((box) => pending.has(box)).length;
};

const NO_JOINS: JoinEdges = {
  left: false,
  right: false,
  front: false,
  back: false,
};

interface PropJoinTarget {
  readonly group: string;
  readonly mode: 'run' | 'corner';
  readonly localSizeB: readonly [number, number];
}

type LocalJoinEdge = keyof JoinEdges;

interface MutableJoinEdges {
  left: boolean;
  right: boolean;
  front: boolean;
  back: boolean;
}

interface IndexedJoinEdge {
  readonly propIndex: number;
  readonly propId: string;
  readonly group: string;
  readonly facing: CardinalFacing | undefined;
  readonly y: number;
  readonly dir: CardinalFacing;
  readonly side: LocalJoinEdge;
  readonly plane: number;
  readonly span0: number;
  readonly span1: number;
}

/** Flush contact roundoff tolerance in blocks (1e-4 sub-voxels, matching mesher flush epsilon). */
const CONTACT_EPS = 1e-4 / SUBVOXEL_UNITS_PER_BLOCK;

/** Probe adjacent sub-voxel bucket whenever a value sits near a half-subvoxel rounding boundary. */
const BUCKET_PROBE_HALF = 0.5 - CONTACT_EPS * SUBVOXEL_UNITS_PER_BLOCK * 4;

const CW_DIRS: readonly CardinalFacing[] = ['north', 'east', 'south', 'west'];

const EDGE_DIR_OFFSET: Readonly<Record<LocalJoinEdge, number>> = {
  front: 0,
  right: 1,
  back: 2,
  left: 3,
};

const joinEdges = { run: ['left', 'right'], corner: ['left', 'right', 'front', 'back'] } as const;

const subvoxelBucket = (value: number): number => Math.round(value * SUBVOXEL_UNITS_PER_BLOCK) || 0;

const nearbyBuckets = (value: number): readonly number[] => {
  const scaled = value * SUBVOXEL_UNITS_PER_BLOCK;
  const base = Math.round(scaled) || 0;
  const diff = scaled - base;
  if (Math.abs(diff) <= BUCKET_PROBE_HALF) return [base];
  return [base, base + (diff > 0 ? 1 : -1) || 0];
};

const edgeBucketKey = (
  group: string,
  facing: CardinalFacing | undefined,
  dir: CardinalFacing,
  levelB: number,
  planeB: number,
  span0B: number,
): string => `${group}|${facing}|${dir}|${levelB}|${planeB}|${span0B}`;

const edgePlaneSpan = (
  bounds: readonly [number, number, number, number],
  dir: CardinalFacing,
): readonly [number, number, number] => {
  const [x0, z0, x1, z1] = bounds;
  if (dir === 'west') return [x0, z0, z1];
  if (dir === 'east') return [x1, z0, z1];
  if (dir === 'north') return [z0, x0, x1];
  return [z1, x0, x1];
};

const edgesContact = (a: IndexedJoinEdge, b: IndexedJoinEdge): boolean =>
  a.propIndex !== b.propIndex &&
  a.propId !== b.propId &&
  Math.abs(a.y - b.y) <= CONTACT_EPS &&
  Math.abs(a.plane - b.plane) <= CONTACT_EPS &&
  Math.abs(a.span0 - b.span0) <= CONTACT_EPS &&
  Math.abs(a.span1 - b.span1) <= CONTACT_EPS;

const indexPropEdges = (
  spec: InteriorPropSpec,
  propIndex: number,
  target: PropJoinTarget | undefined,
  incoming: Map<string, IndexedJoinEdge[]>,
  outgoing: IndexedJoinEdge[],
): void => {
  if (!target) return;
  const fp = orientedPropFootprint(spec, target.localSizeB);
  if (!fp.cardinal || fp.bounds[2] <= fp.bounds[0] || fp.bounds[3] <= fp.bounds[1]) return;
  const facingIdx = CW_DIRS.indexOf(fp.facing);
  const orientation = spec.profile?.join === 'corner' ? undefined : fp.facing;
  for (const side of joinEdges[target.mode]) {
    const dir = CW_DIRS[(facingIdx + EDGE_DIR_OFFSET[side]) % 4]!;
    const [plane, span0, span1] = edgePlaneSpan(fp.bounds, dir);
    const entry: IndexedJoinEdge = {
      propIndex,
      propId: spec.id,
      group: target.group,
      facing: orientation,
      y: spec.at[1],
      dir,
      side,
      plane,
      span0,
      span1,
    };
    if (dir === 'east' || dir === 'south') {
      outgoing.push(entry);
      continue;
    }
    const key = edgeBucketKey(
      target.group,
      orientation,
      dir,
      subvoxelBucket(spec.at[1]),
      subvoxelBucket(plane),
      subvoxelBucket(span0),
    );
    const list = incoming.get(key);
    if (list) list.push(entry);
    else incoming.set(key, [entry]);
  }
};

const applyEdgeMatches = (
  edge: IndexedJoinEdge,
  bucket: readonly IndexedJoinEdge[] | undefined,
  joins: readonly MutableJoinEdges[],
): void => {
  if (!bucket) return;
  for (const other of bucket) {
    if (!edgesContact(edge, other)) continue;
    joins[edge.propIndex]![edge.side] = true;
    joins[other.propIndex]![other.side] = true;
  }
};

const matchOutgoingEdge = (
  edge: IndexedJoinEdge,
  incoming: ReadonlyMap<string, readonly IndexedJoinEdge[]>,
  joins: readonly MutableJoinEdges[],
): void => {
  const oppDir: CardinalFacing = edge.dir === 'east' ? 'west' : 'north';
  for (const lb of nearbyBuckets(edge.y)) {
    for (const pb of nearbyBuckets(edge.plane)) {
      for (const sb of nearbyBuckets(edge.span0)) {
        const key = edgeBucketKey(edge.group, edge.facing, oppDir, lb, pb, sb);
        applyEdgeMatches(edge, incoming.get(key), joins);
      }
    }
  }
};

/** Computes reciprocal neighbor join flags once across all props using a contacting-edge index. */
export const resolveJoinEdges = (
  specs: readonly InteriorPropSpec[],
  joinTargetOf: (spec: InteriorPropSpec) => PropJoinTarget | undefined,
): readonly JoinEdges[] => {
  const joins: MutableJoinEdges[] = specs.map(() => ({ ...NO_JOINS }));
  const incoming = new Map<string, IndexedJoinEdge[]>();
  const outgoing: IndexedJoinEdge[] = [];
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    indexPropEdges(spec, i, joinTargetOf(spec), incoming, outgoing);
  }
  for (const edge of outgoing) {
    matchOutgoingEdge(edge, incoming, joins);
  }
  return joins;
};

export const buildCustomMounts = (
  spec: InteriorPropSpec,
  pivot16: Vec3,
  rotDeg: number,
  joins: JoinEdges = NO_JOINS,
): readonly CustomPropMount[] => {
  if (!spec.asset_alias) return [];
  const at_16 = pivot16;
  const { profile } = spec;
  const material = profile?.contact;
  const colliders =
    profile && material && profile.collision !== 'none' && profile.collision !== 'flat'
      ? modelVolumes(profile, spec, at_16, true).map((box) => ({
          ...box,
          material,
        }))
      : undefined;
  return [
    {
      id: spec.id,
      asset_alias: spec.asset_alias,
      at_16,
      ...(Object.values(joins).some(Boolean) ? { joins } : {}),
      colliders: colliders ?? [],
      mount_on: spec.mount_on ?? 'floor',
      facing: spec.facing,
      rotation_y_deg: rotDeg,
      ...(spec.zone_id ? { zone_id: spec.zone_id } : {}),
    },
  ];
};

/** Resolves the canonical compiled surface pose (height, geometry pivot, effective facing, yaw). */
