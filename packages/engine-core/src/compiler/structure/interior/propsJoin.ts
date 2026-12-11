import type { CardinalFacing } from '../../../project/structure/contract';
import { SUBVOXEL_UNITS_PER_BLOCK, type InteriorPropKind, type InteriorPropSpec } from './contract';
import { NO_JOINS, type JoinEdges } from './propsGeo';
import { orientedPropFootprint } from './zoneRect';

export type PropJoinGroup = 'table' | 'sofa' | 'terminal';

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
  readonly group: PropJoinGroup;
  readonly facing: CardinalFacing;
  readonly y: number;
  readonly dir: CardinalFacing;
  readonly side: LocalJoinEdge;
  readonly plane: number;
  readonly span0: number;
  readonly span1: number;
}

/** 0.4 sub-voxels (< 0.5) guarantees sub-voxel bucket probes never miss across bucket boundaries. */
const JOIN_TOL = 0.025;
const CW_DIRS: readonly CardinalFacing[] = ['north', 'east', 'south', 'west'];
const EDGE_DIR_OFFSET: Readonly<Record<LocalJoinEdge, number>> = {
  front: 0,
  right: 1,
  back: 2,
  left: 3,
};
const GROUP_JOIN_EDGES: Readonly<Record<PropJoinGroup, readonly LocalJoinEdge[]>> = {
  table: ['left', 'right', 'front', 'back'],
  sofa: ['left', 'right'],
  terminal: ['left', 'right'],
};

const subvoxelBucket = (value: number): number => Math.round(value * SUBVOXEL_UNITS_PER_BLOCK) || 0;

const nearbyBuckets = (value: number): readonly number[] => {
  const scaled = value * SUBVOXEL_UNITS_PER_BLOCK;
  const base = Math.round(scaled) || 0;
  const diff = scaled - base;
  return Math.abs(diff) <= 0.09 ? [base] : [base, base + (diff > 0 ? 1 : -1)];
};

const edgeBucketKey = (
  group: PropJoinGroup,
  facing: CardinalFacing,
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
  Math.abs(a.y - b.y) <= JOIN_TOL &&
  Math.abs(a.plane - b.plane) <= JOIN_TOL &&
  Math.abs(a.span0 - b.span0) <= JOIN_TOL &&
  Math.abs(a.span1 - b.span1) <= JOIN_TOL;

const indexPropEdges = (
  spec: InteriorPropSpec,
  propIndex: number,
  group: PropJoinGroup | undefined,
  incoming: Map<string, IndexedJoinEdge[]>,
  outgoing: IndexedJoinEdge[],
): void => {
  if (!group || spec.auto_join === false) return;
  const fp = orientedPropFootprint(spec);
  if (!fp.cardinal || fp.bounds[2] <= fp.bounds[0] || fp.bounds[3] <= fp.bounds[1]) return;
  const facingIdx = CW_DIRS.indexOf(fp.facing);
  for (const side of GROUP_JOIN_EDGES[group]) {
    const dir = CW_DIRS[(facingIdx + EDGE_DIR_OFFSET[side]) % 4]!;
    const [plane, span0, span1] = edgePlaneSpan(fp.bounds, dir);
    const entry: IndexedJoinEdge = {
      propIndex,
      propId: spec.id,
      group,
      facing: fp.facing,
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
      group,
      fp.facing,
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
  joinGroupOf: (kind: InteriorPropKind) => PropJoinGroup | undefined,
): readonly JoinEdges[] => {
  const joins: MutableJoinEdges[] = specs.map(() => ({ ...NO_JOINS }));
  const incoming = new Map<string, IndexedJoinEdge[]>();
  const outgoing: IndexedJoinEdge[] = [];
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    indexPropEdges(spec, i, joinGroupOf(spec.kind), incoming, outgoing);
  }
  for (const edge of outgoing) {
    matchOutgoingEdge(edge, incoming, joins);
  }
  return joins;
};
