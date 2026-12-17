import { crc32, decodeUtf8 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../model/identity';
import { stateParts } from '../../project/structure/block';
import {
  computeValidatedStructureVolume,
  MAX_STRUCTURE_VOLUME,
  type CardinalFacing,
  type IntVec3,
} from '../../project/structure/contract';
import type { ParsedBlockState } from '../../project/structure/state';
import type { SurfaceCatalog } from '../surface/surfaceLookup';
import type {
  DecodedStructureNbt,
  PlayableCollider,
  PlayableInteractable,
  PlayableLight,
  PlayableStructureMeta,
  PlayableZone,
  StructureGrid,
  StructureOpeningMeta,
  StructureSocketMeta,
} from './contract';
import { ironBarsBoxes, shapeBoxSpecs } from './mesh/subvoxel';
import { doorHingeCorner } from './mesh/subvoxel';
import {
  readFacing,
  rotatedBoxBounds16,
  socketFramePoint,
  structureFrameOffset,
  voxelAt,
} from './spatial';
import {
  describeBlockState,
  isInteriorVoxelDescriptor,
  packVoxelKey,
  tileSemantics,
  type BlockDescriptor,
  type GridState,
} from './tiles';

// --- Block physics & collision boxes ---

export interface LocalBox16 {
  readonly from: Vec3;
  readonly to: Vec3;
}

export interface PhysicsState {
  readonly parsed: ParsedBlockState;
  readonly facing: CardinalFacing;
}

export const MAX_STEP_HEIGHT = 0.5;
const BARRIER_HEIGHT_16 = 24;
const FULL_BOX: readonly LocalBox16[] = [{ from: [0, 0, 0], to: [16, 16, 16] }];
const BOUNDED_SHAPES = new Set<BlockDescriptor['shape']>(['boxes', 'post']);

const boundsOf = (boxes: readonly LocalBox16[]): readonly LocalBox16[] => {
  if (boxes.length <= 1) return boxes;
  const from: [number, number, number] = [16, 16, 16];
  const to: [number, number, number] = [0, 0, 0];
  for (const b of boxes) {
    for (let a = 0; a < 3; a += 1) {
      from[a] = Math.min(from[a]!, b.from[a]!);
      to[a] = Math.max(to[a]!, b.to[a]!);
    }
  }
  return [{ from, to }];
};

const raiseBarrier = (boxes: readonly LocalBox16[]): readonly LocalBox16[] => {
  const seen = new Set<string>();
  const out: LocalBox16[] = [];
  for (const b of boxes) {
    const box: LocalBox16 = {
      from: [b.from[0], 0, b.from[2]],
      to: [b.to[0], BARRIER_HEIGHT_16, b.to[2]],
    };
    const key = `${box.from.join(',')}:${box.to.join(',')}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(box);
    }
  }
  return out;
};

const stripBoxes = (boxes: readonly LocalBox16[]): readonly LocalBox16[] =>
  boxes.map((b) => ({ from: b.from, to: b.to }));

const blockSolidBoxes = (desc: BlockDescriptor, state: PhysicsState): readonly LocalBox16[] => {
  if (desc.passable || desc.shape === 'air') return [];
  if (desc.shape === 'full') return FULL_BOX;
  if (desc.shape === 'pane') return stripBoxes(ironBarsBoxes(state.parsed.properties));
  return stripBoxes(shapeBoxSpecs(desc, state.parsed, state.facing));
};

const blockCollisionBoxes = (desc: BlockDescriptor, state: PhysicsState): readonly LocalBox16[] => {
  const solids = blockSolidBoxes(desc, state);
  if (desc.shape === 'fence' || desc.shape === 'wall') return raiseBarrier(solids);
  return BOUNDED_SHAPES.has(desc.shape) ? boundsOf(solids) : solids;
};

export const physicsStates = (states: readonly GridState[]): readonly PhysicsState[] =>
  states.map((s) => {
    const parsed = stateParts(s);
    return { parsed, facing: readFacing(parsed.properties) };
  });

type PhysicsVoxelGrid = Pick<StructureGrid, 'size'> & { readonly voxels: ArrayLike<number> };
type CellBlock = BlockDescriptor | undefined;

const inBoundsBlockAt = (
  grid: PhysicsVoxelGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): CellBlock => {
  const [w, , d] = grid.size;
  const v = grid.voxels[(y * d + z) * w + x]!;
  return v > 0 ? descriptors[v] : undefined;
};

const cellCollisionBoxes = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  states: readonly PhysicsState[],
  x: number,
  y: number,
  z: number,
): readonly LocalBox16[] => {
  const [w, , d] = grid.size;
  const v = grid.voxels[(y * d + z) * w + x]!;
  return v <= 0 ? [] : blockCollisionBoxes(descriptors[v]!, states[v]!);
};

export type CellSolids = (x: number, y: number, z: number) => readonly LocalBox16[];

export interface GridOccupancyQuery {
  readonly solidAt: CellSolids;
  readonly collisionAt: (x: number, y: number, z: number) => readonly LocalBox16[];
  readonly isFloorSupported: (x: number, y: number, z: number) => boolean;
}

export const evaluationBlockAt = (
  grid: PhysicsVoxelGrid & { readonly states: readonly GridState[] },
  x: number,
  y: number,
  z: number,
): CellBlock => {
  const index = voxelAt(grid, x, y, z);
  return index > 0 ? describeBlockState(grid.states[index]!) : undefined;
};

export const hasStandSupport = (below: CellBlock, feet: CellBlock): boolean =>
  below?.standable === true || feet?.climbable === true;

export const bodyObstruction = (feet: CellBlock, head: CellBlock): 0 | 1 | undefined =>
  feet && !feet.passable ? 0 : head && !head.passable ? 1 : undefined;

export const gridOccupancyQuery = (
  grid: PhysicsVoxelGrid & { readonly states: readonly GridState[] },
): GridOccupancyQuery => {
  const descriptors = grid.states.map(describeBlockState);
  const states = physicsStates(grid.states);
  const [w, h, d] = grid.size;
  return {
    solidAt: (x, y, z) => {
      const v = voxelAt(grid, x, y, z);
      return v <= 0 ? [] : blockSolidBoxes(descriptors[v]!, states[v]!);
    },
    collisionAt: (x, y, z) => {
      const v = voxelAt(grid, x, y, z);
      return v <= 0 ? [] : blockCollisionBoxes(descriptors[v]!, states[v]!);
    },
    isFloorSupported: (x, y, z) =>
      x >= 0 &&
      x < w &&
      y >= 1 &&
      y < h &&
      z >= 0 &&
      z < d &&
      hasStandSupport(
        inBoundsBlockAt(grid, descriptors, x, y - 1, z),
        inBoundsBlockAt(grid, descriptors, x, y, z),
      ),
  };
};

export const isStandCell = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 1 || y + 1 >= h || z < 0 || z >= d) return false;
  const feet = inBoundsBlockAt(grid, descriptors, x, y, z);
  if (bodyObstruction(feet, inBoundsBlockAt(grid, descriptors, x, y + 1, z)) !== undefined)
    return false;
  return hasStandSupport(inBoundsBlockAt(grid, descriptors, x, y - 1, z), feet);
};

const columnTops = (boxes: readonly LocalBox16[]): readonly number[] => {
  const tops = new Array<number>(16).fill(0);
  for (let j = 0; j < 4; j += 1) {
    for (let i = 0; i < 4; i += 1) {
      const [cx, cz] = [i * 4 + 2, j * 4 + 2];
      for (const b of boxes) {
        if (cx >= b.from[0] && cx <= b.to[0] && cz >= b.from[2] && cz <= b.to[2])
          tops[j * 4 + i] = Math.max(tops[j * 4 + i]!, b.to[1]);
      }
    }
  }
  return tops;
};

const edgeHeight = (
  boxes: readonly LocalBox16[],
  dx: number,
  dz: number,
  pick: 'min' | 'max',
): number => {
  const tops = columnTops(boxes);
  const vals = [0, 1, 2, 3].map(
    (k) => tops[dz < 0 ? k : dz > 0 ? 12 + k : dx > 0 ? k * 4 + 3 : k * 4]!,
  );
  return (pick === 'min' ? Math.min(...vals) : Math.max(...vals)) / 16;
};

export const stepRise = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  states: readonly PhysicsState[],
  [cx, cy, cz]: readonly [number, number, number],
  nx: number,
  nz: number,
  dy: 0 | 1,
): number => {
  const [dx, dz] = [nx - cx, nz - cz];
  const support = cellCollisionBoxes(grid, descriptors, states, cx, cy - 1, cz);
  const leave = cy - 1 + (support.length > 0 ? edgeHeight(support, dx, dz, 'max') : 1);
  const targetY = cy + dy - 1;
  const target = cellCollisionBoxes(grid, descriptors, states, nx, targetY, nz);
  const enter = targetY + (target.length > 0 ? edgeHeight(target, -dx, -dz, 'min') : 1);
  return enter - leave;
};

// --- Bounds BVH & indexed collider merging ---

interface ColliderBounds {
  readonly from: Vec3;
  readonly to: Vec3;
}

interface IndexedBounds {
  bounds: ColliderBounds | undefined;
  parent: BoundsBranch | undefined;
}
interface BoundsLeaf extends IndexedBounds {
  readonly id: number;
}
interface BoundsBranch extends IndexedBounds {
  readonly children: readonly [BoundsNode, BoundsNode];
}
type BoundsNode = BoundsLeaf | BoundsBranch;

const unionColliderBounds = (a: ColliderBounds, b: ColliderBounds): ColliderBounds => ({
  from: [
    Math.min(a.from[0], b.from[0]),
    Math.min(a.from[1], b.from[1]),
    Math.min(a.from[2], b.from[2]),
  ],
  to: [Math.max(a.to[0], b.to[0]), Math.max(a.to[1], b.to[1]), Math.max(a.to[2], b.to[2])],
});

const withinPad = (low: number, high: number, pad: number): boolean =>
  low <= high + pad || high >= low - pad;

const mayOverlap = (a: ColliderBounds, b: ColliderBounds, pad: number): boolean =>
  withinPad(a.from[0], b.to[0], pad) &&
  withinPad(b.from[0], a.to[0], pad) &&
  withinPad(a.from[1], b.to[1], pad) &&
  withinPad(b.from[1], a.to[1], pad) &&
  withinPad(a.from[2], b.to[2], pad) &&
  withinPad(b.from[2], a.to[2], pad);

const combinedBounds = (a?: ColliderBounds, b?: ColliderBounds): ColliderBounds | undefined =>
  a && b ? unionColliderBounds(a, b) : (a ?? b);

const widestAxis = ({ from, to }: ColliderBounds): 0 | 1 | 2 => {
  const [x, y, z] = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  return y > x && y >= z ? 1 : z > x ? 2 : 0;
};

const centerOf = ({ from, to }: ColliderBounds, axis: 0 | 1 | 2): number =>
  from[axis] + (to[axis] - from[axis]) * 0.5;

const buildBoundsTree = (nodes: BoundsLeaf[]): BoundsNode => {
  if (nodes.length === 1) return nodes[0]!;
  const bounds = nodes.reduce<ColliderBounds | undefined>(
    (acc, node) => combinedBounds(acc, node.bounds),
    undefined,
  )!;
  const axis = widestAxis(bounds);
  nodes.sort((a, b) => centerOf(a.bounds!, axis) - centerOf(b.bounds!, axis));
  const middle = nodes.length >> 1;
  const left = buildBoundsTree(nodes.slice(0, middle));
  const right = buildBoundsTree(nodes.slice(middle));
  const node: BoundsBranch = { bounds, children: [left, right], parent: undefined };
  left.parent = node;
  right.parent = node;
  return node;
};

const visitBoundsTree = (
  node: BoundsNode,
  query: ColliderBounds,
  pad: number,
  matches: (id: number) => boolean,
): boolean => {
  if (!node.bounds || !mayOverlap(query, node.bounds, pad)) return false;
  if ('id' in node) return matches(node.id);
  return (
    visitBoundsTree(node.children[0], query, pad, matches) ||
    visitBoundsTree(node.children[1], query, pad, matches)
  );
};

class ColliderBoundsIndex {
  private readonly leaves: BoundsLeaf[];
  private readonly root: BoundsNode | undefined;

  constructor(bounds: readonly ColliderBounds[]) {
    this.leaves = bounds.map((box, id) => ({
      bounds: { from: box.from, to: box.to },
      parent: undefined,
      id,
    }));
    this.root = this.leaves.length === 0 ? undefined : buildBoundsTree([...this.leaves]);
  }

  set(id: number, bounds: ColliderBounds | undefined): void {
    const leaf = this.leaves[id]!;
    leaf.bounds = bounds;
    for (let node = leaf.parent; node; node = node.parent) {
      node.bounds = combinedBounds(node.children[0].bounds, node.children[1].bounds);
    }
  }

  some(bounds: ColliderBounds, pad: number, matches: (id: number) => boolean): boolean {
    return this.root !== undefined && visitBoundsTree(this.root, bounds, pad, matches);
  }

  neighbors(bounds: ColliderBounds, pad: number): number[] {
    const result: number[] = [];
    this.some(bounds, pad, (id) => {
      result.push(id);
      return false;
    });
    return result;
  }
}

interface MergeCandidate<T> {
  readonly first: number;
  readonly second: number;
  readonly partner: T;
  readonly score: number;
}

interface MergePolicy<T> {
  readonly pad: number;
  readonly tieOrder: 1 | -1;
  score(a: T, b: T): number | undefined;
  merge(a: T, b: T): T;
}

const preferredCandidate = <T>(
  a: MergeCandidate<T> | undefined,
  b: MergeCandidate<T> | undefined,
  tieOrder: 1 | -1,
): MergeCandidate<T> | undefined => {
  if (!a || !b) return a ?? b;
  const order = a.score - b.score || tieOrder * (a.first - b.first || a.second - b.second);
  return order <= 0 ? a : b;
};

class CandidateTree<T> {
  private readonly nodes: (MergeCandidate<T> | undefined)[];
  constructor(
    private readonly size: number,
    private readonly tieOrder: 1 | -1,
  ) {
    this.nodes = Array.from({ length: size * 2 });
  }
  get best(): MergeCandidate<T> | undefined {
    return this.nodes[1];
  }
  offer(candidate: MergeCandidate<T>): void {
    if (
      preferredCandidate(this.nodes[this.size + candidate.first], candidate, this.tieOrder) ===
      candidate
    )
      this.set(candidate.first, candidate);
  }
  set(id: number, candidate: MergeCandidate<T> | undefined): void {
    let pos = this.size + id;
    this.nodes[pos] = candidate;
    while (pos > 1) {
      pos >>= 1;
      const winner = preferredCandidate(
        this.nodes[2 * pos],
        this.nodes[2 * pos + 1],
        this.tieOrder,
      );
      if (this.nodes[pos] === winner) break;
      this.nodes[pos] = winner;
    }
  }
}

class ColliderMerge<T extends ColliderBounds> {
  private readonly boxes: (T | undefined)[];
  private readonly index: ColliderBoundsIndex;
  private readonly candidates: CandidateTree<T>;

  constructor(
    boxes: readonly T[],
    private readonly policy: MergePolicy<T>,
  ) {
    this.boxes = [...boxes];
    this.index = new ColliderBoundsIndex(boxes);
    this.candidates = new CandidateTree(boxes.length, policy.tieOrder);
  }

  private offer(first: number, second: number): void {
    const score = this.policy.score(this.boxes[first]!, this.boxes[second]!);
    if (score !== undefined)
      this.candidates.offer({ first, second, partner: this.boxes[second]!, score });
  }

  private refresh(first: number): void {
    this.candidates.set(first, undefined);
    for (const other of this.index.neighbors(this.boxes[first]!, this.policy.pad))
      if (first < other) this.offer(first, other);
  }

  private combine({ first, second, partner }: MergeCandidate<T>): void {
    const merged = this.policy.merge(this.boxes[first]!, partner);
    this.boxes[first] = merged;
    this.boxes[second] = undefined;
    this.index.set(second, undefined);
    this.index.set(first, merged);
    this.candidates.set(first, undefined);
    this.candidates.set(second, undefined);
    for (const other of this.index.neighbors(merged, this.policy.pad))
      if (other !== first) this.offer(Math.min(first, other), Math.max(first, other));
  }

  run(): T[] {
    for (let id = 0; id < this.boxes.length; id += 1) this.refresh(id);
    for (let best = this.candidates.best; best; best = this.candidates.best) {
      if (this.boxes[best.second] !== best.partner) this.refresh(best.first);
      else this.combine(best);
    }
    return this.boxes.filter((box): box is T => box !== undefined);
  }
}

const mergeIndexedColliders = <T extends ColliderBounds>(
  boxes: readonly T[],
  policy: MergePolicy<T>,
): T[] => (boxes.length < 2 ? [...boxes] : new ColliderMerge(boxes, policy).run());

// --- Interior & grid collider collection and merging ---

type ColliderMaterial = PlayableCollider['material'];

interface InteriorColliderInput {
  readonly roomIndex: number;
  readonly id: string;
  readonly tag: string;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly material: ColliderMaterial;
}

interface MergeCluster {
  readonly from: Vec3;
  readonly to: Vec3;
  readonly sumVol: number;
  readonly domVol: number;
  readonly material: ColliderMaterial;
}

const STRICT_MAX_WASTE = 1.45;
const FURNITURE_MAX_WASTE = 3.6;
const INTERIOR_GAP_PAD = 0.04;
const TRUSS_GAP_PAD = 0.12;
const COMPACT_PROP_MAX_XZ = 1.25;
const SLAB_PROP_MIN_XZ = 0.8;
const MERGE_EPS = 1e-5;
const SWEEP_EPS = 1e-6;

const boxVolume = (from: Vec3, to: Vec3): number =>
  Math.max(1e-6, to[0] - from[0]) *
  Math.max(1e-6, to[1] - from[1]) *
  Math.max(1e-6, to[2] - from[2]);

const boxesClose = (a: MergeCluster, b: MergeCluster, pad: number): boolean =>
  a.from[0] <= b.to[0] + pad &&
  a.to[0] >= b.from[0] - pad &&
  a.from[1] <= b.to[1] + pad &&
  a.to[1] >= b.from[1] - pad &&
  a.from[2] <= b.to[2] + pad &&
  a.to[2] >= b.from[2] - pad;

const interiorGroupKey = (item: InteriorColliderInput): string => {
  if (item.id.includes(':')) return `${item.roomIndex}:prop:${item.id.split(':')[0]}`;
  if (item.id.startsWith('tr_'))
    return `${item.roomIndex}:truss:${item.id.replace(/_[lrt]\d*$|_[tb]$/, '')}`;
  if (item.id.startsWith('alc_') || item.id.startsWith('vol_') || item.id.startsWith('pt_'))
    return `${item.roomIndex}:vol:${item.id.split('_').slice(0, 3).join('_')}`;
  return `${item.roomIndex}:${item.tag || item.id}`;
};

const overlapsCell = (from: Vec3, to: Vec3, cell: Vec3): boolean =>
  from[0] < cell[0] + 1 - MERGE_EPS &&
  to[0] > cell[0] + MERGE_EPS &&
  from[1] < cell[1] + 2 - MERGE_EPS &&
  to[1] > cell[1] + MERGE_EPS &&
  from[2] < cell[2] + 1 - MERGE_EPS &&
  to[2] > cell[2] + MERGE_EPS;

const walkwayCellBounds = (cell: Vec3): ColliderBounds => ({
  from: cell,
  to: [cell[0] + 1, cell[1] + 2, cell[2] + 1],
});

class WalkwayIndex {
  private index: ColliderBoundsIndex | undefined;
  constructor(private readonly cells: readonly Vec3[]) {}
  some(
    bounds: ColliderBounds,
    matches: (cell: Vec3, cellBounds: ColliderBounds) => boolean,
  ): boolean {
    this.index ??= new ColliderBoundsIndex(this.cells.map(walkwayCellBounds));
    return this.index.some(bounds, 0, (id) => {
      const cell = this.cells[id]!;
      return overlapsCell(bounds.from, bounds.to, cell) && matches(cell, walkwayCellBounds(cell));
    });
  }
}

const interiorWaste = (
  a: MergeCluster,
  b: MergeCluster,
  walkCells: WalkwayIndex,
  maxWaste: number,
  requireSameMaterial: boolean,
): number | undefined => {
  if ((requireSameMaterial && a.material !== b.material) || !boxesClose(a, b, INTERIOR_GAP_PAD))
    return undefined;
  const union = unionColliderBounds(a, b);
  const waste = boxVolume(union.from, union.to) / (a.sumVol + b.sumVol);
  if (waste > maxWaste + 1e-6) return undefined;
  const blocks = walkCells.some(
    union,
    (cell) => !overlapsCell(a.from, a.to, cell) && !overlapsCell(b.from, b.to, cell),
  );
  return blocks ? undefined : waste;
};

const mergeClusterList = (
  clusters: readonly MergeCluster[],
  walkCells: WalkwayIndex,
  maxWaste: number,
  requireSameMaterial: boolean,
): MergeCluster[] =>
  mergeIndexedColliders(clusters, {
    pad: INTERIOR_GAP_PAD,
    tieOrder: -1,
    score: (a, b) => interiorWaste(a, b, walkCells, maxWaste, requireSameMaterial),
    merge: (a, b) => {
      const dom = a.domVol >= b.domVol ? a : b;
      return {
        ...unionColliderBounds(a, b),
        sumVol: a.sumVol + b.sumVol,
        domVol: dom.domVol,
        material: dom.material,
      };
    },
  });

const canCollapseCompactComponent = (
  comp: readonly MergeCluster[],
  walkCells: WalkwayIndex,
): MergeCluster | null => {
  if (comp.length <= 1) return null;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let sumVol = 0;
  let bestDom = -1;
  let material = comp[0]!.material;
  for (const c of comp) {
    sumVol += c.sumVol;
    if (c.domVol > bestDom) {
      bestDom = c.domVol;
      material = c.material;
    }
    for (let i = 0; i < 3; i += 1) {
      min[i] = Math.min(min[i]!, c.from[i]!);
      max[i] = Math.max(max[i]!, c.to[i]!);
    }
  }
  const [dx, dz] = [max[0] - min[0], max[2] - min[2]];
  if (Math.max(dx, dz) > COMPACT_PROP_MAX_XZ && Math.min(dx, dz) > SLAB_PROP_MIN_XZ) return null;
  const index = new ColliderBoundsIndex(comp);
  const blocks = walkCells.some(
    { from: min, to: max },
    (cell, bounds) =>
      !index.some(bounds, 0, (id) => overlapsCell(comp[id]!.from, comp[id]!.to, cell)),
  );
  return blocks ? null : { from: min, to: max, sumVol, domVol: sumVol, material };
};

const splitConnectedComponents = (
  clusters: readonly MergeCluster[],
  gapPad: number,
): MergeCluster[][] => {
  const index = new ColliderBoundsIndex(clusters);
  const unseen = new Set(clusters.keys());
  const comps: MergeCluster[][] = [];
  for (const first of unseen) {
    const comp: MergeCluster[] = [];
    const queue = [first];
    unseen.delete(first);
    index.set(first, undefined);
    for (let q = 0; q < queue.length; q += 1) {
      const cluster = clusters[queue[q]!]!;
      comp.push(cluster);
      for (const id of index.neighbors(cluster, gapPad).sort((a, b) => a - b)) {
        if (!boxesClose(cluster, clusters[id]!, gapPad)) continue;
        unseen.delete(id);
        index.set(id, undefined);
        queue.push(id);
      }
    }
    comps.push(comp);
  }
  return comps;
};

const mergeGroupClusters = (
  key: string,
  items: readonly InteriorColliderInput[],
  walkCells: WalkwayIndex,
): PlayableCollider[] => {
  const initial: MergeCluster[] = items.map((item) => {
    const v = boxVolume(item.from, item.to);
    return { from: item.from, to: item.to, sumVol: v, domVol: v, material: item.material };
  });
  const strict = mergeClusterList(initial, walkCells, STRICT_MAX_WASTE, true);
  const isTruss = key.includes(':truss:');
  const isFurniture = key.includes(':prop:');
  if (!isFurniture && !isTruss)
    return strict.map(({ from, to, material }) => ({ from, to, material }));
  const finalClusters = splitConnectedComponents(
    strict,
    isTruss ? TRUSS_GAP_PAD : INTERIOR_GAP_PAD,
  ).flatMap((comp) => {
    const collapsed = isFurniture ? canCollapseCompactComponent(comp, walkCells) : null;
    return collapsed
      ? [collapsed]
      : mergeClusterList(comp, walkCells, isTruss ? 8.0 : FURNITURE_MAX_WASTE, false);
  });
  return finalClusters.map(({ from, to, material }) => ({ from, to, material }));
};

const canCoplanarMerge = (a: PlayableCollider, b: PlayableCollider): boolean => {
  if (a.material !== b.material) return false;
  for (const ax of [0, 1, 2] as const) {
    const [o1, o2] = [((ax + 1) % 3) as 0 | 1 | 2, ((ax + 2) % 3) as 0 | 1 | 2];
    const sameOther =
      Math.abs(a.from[o1] - b.from[o1]) < MERGE_EPS &&
      Math.abs(a.to[o1] - b.to[o1]) < MERGE_EPS &&
      Math.abs(a.from[o2] - b.from[o2]) < MERGE_EPS &&
      Math.abs(a.to[o2] - b.to[o2]) < MERGE_EPS;
    if (sameOther && a.from[ax] <= b.to[ax] + MERGE_EPS && a.to[ax] >= b.from[ax] - MERGE_EPS)
      return true;
  }
  return false;
};

const mergeCoplanarColliders = (
  colliders: readonly PlayableCollider[],
): readonly PlayableCollider[] =>
  mergeIndexedColliders(colliders, {
    pad: MERGE_EPS,
    tieOrder: 1,
    score: (a, b) => (canCoplanarMerge(a, b) ? 0 : undefined),
    merge: (a, b) => ({ ...unionColliderBounds(a, b), material: a.material }),
  });

const isOccludedSolidVoxel = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x <= 0 || x + 1 >= w || y <= 0 || y + 1 >= h || z <= 0 || z + 1 >= d) return false;
  const solid = (nx: number, ny: number, nz: number) => {
    const v = grid.voxels[(ny * d + nz) * w + nx]!;
    return v > 0 && mats[v] !== null;
  };
  return (
    solid(x - 1, y, z) &&
    solid(x + 1, y, z) &&
    solid(x, y - 1, z) &&
    solid(x, y + 1, z) &&
    solid(x, y, z - 1) &&
    solid(x, y, z + 1)
  );
};

const spanMatches = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  b: readonly [number, number, number, number, number, number],
  mat: ColliderMaterial,
): boolean => {
  const [w, , d] = grid.size;
  for (let y = b[1]; y < b[4]; y += 1) {
    for (let z = b[2]; z < b[5]; z += 1) {
      for (let x = b[0]; x < b[3]; x += 1) {
        const i = (y * d + z) * w + x;
        if (visited[i] || grid.voxels[i]! <= 0 || mats[grid.voxels[i]!] !== mat) return false;
      }
    }
  }
  return true;
};

const AXIS_PERMS: readonly (readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2])[] = [
  [0, 2, 1],
  [0, 1, 2],
  [2, 0, 1],
  [2, 1, 0],
  [1, 0, 2],
  [1, 2, 0],
];

const tryAxisOrder = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  x0: number,
  y0: number,
  z0: number,
  mat: ColliderMaterial,
  perm: readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2],
) => {
  const b: [number, number, number, number, number, number] = [x0, y0, z0, x0 + 1, y0 + 1, z0 + 1];
  for (const ax of perm) {
    const limit = grid.size[ax]!;
    while (b[ax + 3]! < limit) {
      const slice: [number, number, number, number, number, number] = [...b];
      slice[ax] = b[ax + 3]!;
      slice[ax + 3] = b[ax + 3]! + 1;
      if (!spanMatches(grid, mats, visited, slice, mat)) break;
      b[ax + 3]! += 1;
    }
  }
  return b;
};

const expandColliderBox = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  x0: number,
  y0: number,
  z0: number,
  mat: ColliderMaterial,
) => {
  const [w, , d] = grid.size;
  let best = tryAxisOrder(grid, mats, visited, x0, y0, z0, mat, AXIS_PERMS[0]!);
  let bestVol = (best[3] - best[0]) * (best[4] - best[1]) * (best[5] - best[2]);
  for (let i = 1; i < AXIS_PERMS.length; i += 1) {
    const cand = tryAxisOrder(grid, mats, visited, x0, y0, z0, mat, AXIS_PERMS[i]!);
    const vol = (cand[3] - cand[0]) * (cand[4] - cand[1]) * (cand[5] - cand[2]);
    if (vol > bestVol) {
      best = cand;
      bestVol = vol;
    }
  }
  for (let y = best[1]; y < best[4]; y += 1)
    for (let z = best[2]; z < best[5]; z += 1)
      for (let x = best[0]; x < best[3]; x += 1) visited[(y * d + z) * w + x] = 1;
  return best;
};

const sweepAxis = (boxes: readonly PlayableCollider[], ax: 0 | 1 | 2): PlayableCollider[] => {
  const [o1, o2] = [(ax + 1) % 3, (ax + 2) % 3] as const;
  const sorted = boxes
    .map((b) => ({ key: `${b.material}|${b.from[o1]}|${b.to[o1]}|${b.from[o2]}|${b.to[o2]}`, b }))
    .sort((p, q) => (p.key < q.key ? -1 : p.key > q.key ? 1 : p.b.from[ax]! - q.b.from[ax]!));
  const out: PlayableCollider[] = [];
  let prevKey = '';
  for (const { key, b } of sorted) {
    const last = out[out.length - 1];
    if (last && key === prevKey && b.from[ax]! <= last.to[ax]! + SWEEP_EPS) {
      const to: [number, number, number] = [last.to[0], last.to[1], last.to[2]];
      to[ax] = Math.max(to[ax]!, b.to[ax]!);
      out[out.length - 1] = { from: last.from, to, material: last.material };
      continue;
    }
    out.push(b);
    prevKey = key;
  }
  return out;
};

const shapedColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  originY: number,
): PlayableCollider[] => {
  const [w, h, d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const states = physicsStates(grid.states);
  const out: PlayableCollider[] = [];
  for (let idx = 0; idx < w * h * d; idx += 1) {
    const v = grid.voxels[idx]!;
    if (v <= 0 || descriptors[v]!.shape === 'full') continue;
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    for (const box of cellCollisionBoxes(grid, descriptors, states, x, y, z)) {
      out.push({
        from: [
          x + box.from[0] / 16 - hw,
          y + box.from[1] / 16 + originY,
          z + box.from[2] / 16 - hd,
        ],
        to: [x + box.to[0] / 16 - hw, y + box.to[1] / 16 + originY, z + box.to[2] / 16 - hd],
        material: descriptors[v]!.material,
      });
    }
  }
  return out;
};

const collectFullBlockColliders = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  exact: boolean,
  originY: number,
): PlayableCollider[] => {
  const [w, , d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const colliders: PlayableCollider[] = [];
  for (let idx = 0; idx < visited.length; idx += 1) {
    const v = visited[idx] ? 0 : grid.voxels[idx]!;
    const mat = v > 0 ? mats[v]! : null;
    if (!mat) continue;
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    if (!exact && isOccludedSolidVoxel(grid, mats, x, y, z)) continue;
    const b = expandColliderBox(grid, mats, visited, x, y, z, mat);
    colliders.push({
      from: [b[0] - hw, b[1] + originY, b[2] - hd],
      to: [b[3] - hw, b[4] + originY, b[5] - hd],
      material: mat,
    });
  }
  return colliders;
};

const mergeGridColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  staticShell: boolean,
): readonly PlayableCollider[] => {
  const [w, h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const palette = staticShell
    ? descriptors.map((desc): BlockDescriptor => ({
        ...desc,
        material: 'stone',
        passable: desc.passable || isInteriorVoxelDescriptor(desc),
      }))
    : descriptors;
  const mats: (ColliderMaterial | null)[] = palette.map((desc, idx) =>
    idx === 0 || desc.passable || desc.shape !== 'full' ? null : desc.material,
  );
  const visited = new Uint8Array(w * h * d);
  const colliders = collectFullBlockColliders(grid, mats, visited, staticShell, originY);
  const shaped = shapedColliders(grid, palette, originY);
  const full = mergeCoplanarColliders(colliders);
  if (shaped.length === 0) return full;
  let work: readonly PlayableCollider[] = full.length === 0 ? shaped : [...full, ...shaped];
  for (let pass = 0; pass < 2; pass += 1)
    for (const ax of [0, 2, 1] as const) work = sweepAxis(work, ax);
  return work;
};

const collectTreeHierarchyColliders = (grid: StructureGrid): PlayableCollider[] => {
  const out: PlayableCollider[] = [];
  for (const limb of grid.treeHierarchy?.limbs ?? []) {
    if (limb.kind !== 'trunk') continue;
    let [minX, minY, minZ] = [Infinity, Infinity, Infinity];
    let [maxX, maxY, maxZ] = [-Infinity, -Infinity, -Infinity];
    for (const s of limb.samples) {
      minX = Math.min(minX, s.pos[0] - s.radius);
      maxX = Math.max(maxX, s.pos[0] + s.radius);
      minY = Math.min(minY, s.pos[1]);
      maxY = Math.max(maxY, s.pos[1]);
      minZ = Math.min(minZ, s.pos[2] - s.radius);
      maxZ = Math.max(maxZ, s.pos[2] + s.radius);
    }
    if (Number.isFinite(minX) && maxY > Math.max(0, minY))
      out.push({ from: [minX, Math.max(0, minY), minZ], to: [maxX, maxY, maxZ], material: 'wood' });
  }
  return out;
};

export const collectStaticBlockColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): readonly Pick<PlayableCollider, 'from' | 'to'>[] => mergeGridColliders(grid, descriptors, true);

const FIXED_INTERIOR_FIXTURES = new Set(['deck', 'platform', 'edge', 'rail', 'pillar', 'divider']);
const interiorBoxBounds = (
  grid: StructureGrid,
  box: NonNullable<StructureGrid['interiors']>[number]['ir']['boxes'][number],
): Pick<PlayableCollider, 'from' | 'to'> => {
  const [w, , d] = grid.size;
  const originY = grid.originY ?? 0;
  const [x0, z0, x1, z1] = rotatedBoxBounds16(box);
  return {
    from: [x0 / 16 - w / 2, box.from_16[1] / 16 + originY, z0 / 16 - d / 2],
    to: [x1 / 16 - w / 2, box.to_16[1] / 16 + originY, z1 / 16 - d / 2],
  };
};

export const collectStaticInteriorColliders = (
  grid: StructureGrid,
): readonly Pick<PlayableCollider, 'from' | 'to'>[] =>
  (grid.interiors ?? []).flatMap((room) =>
    room.ir.boxes
      .filter((box) => box.collides && box.fixture && FIXED_INTERIOR_FIXTURES.has(box.fixture))
      .map((box) => interiorBoxBounds(grid, box)),
  );

const collectRoomInteriorBoxes = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  room: NonNullable<StructureGrid['interiors']>[number],
  roomIndex: number,
  raw: InteriorColliderInput[],
): void => {
  for (const box of room.ir.boxes) {
    if (!box.collides) continue;
    const material: ColliderMaterial =
      box.layer === 'translucent' ? 'glass' : tileSemantics(catalog, box.tile_id).material;
    raw.push({
      roomIndex,
      id: box.id,
      tag: box.semantic_tag ?? '',
      ...interiorBoxBounds(grid, box),
      material,
    });
  }
};

const collectInteriorColliders = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
): readonly PlayableCollider[] => {
  const interiors = grid.interiors;
  if (!interiors) return [];
  const [hw, hd] = [grid.size[0] / 2, grid.size[2] / 2];
  const [, originY] = structureFrameOffset(grid);
  const raw: InteriorColliderInput[] = [];
  const clearCells: Vec3[] = [];
  const mounted: PlayableCollider[] = [];
  interiors.forEach((room, roomIndex) => {
    for (const [cx, cy, cz] of room.ir.clear_path_cells)
      clearCells.push([cx - hw, cy + originY, cz - hd]);
    for (const c of room.custom_mounts.flatMap((m) => m.colliders)) {
      mounted.push({
        from: [c.from[0] - hw, c.from[1] + originY, c.from[2] - hd],
        to: [c.to[0] - hw, c.to[1] + originY, c.to[2] - hd],
        material: c.material,
      });
    }
    collectRoomInteriorBoxes(catalog, grid, room, roomIndex, raw);
  });
  const groups = new Map<string, InteriorColliderInput[]>();
  for (const item of raw) {
    const key = interiorGroupKey(item);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  const walkCells = new WalkwayIndex(clearCells);
  return [...groups]
    .flatMap(([key, list]) => mergeGroupClusters(key, list, walkCells))
    .concat(mounted);
};

// --- Interior lights & playable structure metadata ---

const tintHexWarm = (color: string, warmth: number) => {
  if (!warmth || !/^#[0-9a-f]{6}$/i.test(color)) return color;
  const ch = (start: number, loss: number) =>
    Math.round(parseInt(color.slice(start, start + 2), 16) * (1 - warmth * loss))
      .toString(16)
      .padStart(2, '0');
  return color.slice(0, 3) + ch(3, 0.2) + ch(5, 0.5);
};

const applyRoomLightTarget = (
  out: PlayableLight[],
  start: number,
  target: { readonly level: number; readonly warmth: number },
): void => {
  let total = 0;
  for (let n = start; n < out.length; n++) total += out[n]!.intensity;
  if (!total) return;
  for (let n = start; n < out.length; n++) {
    const light = out[n]!;
    out[n] = {
      ...light,
      color: tintHexWarm(light.color, target.warmth),
      intensity: target.level * (light.intensity / total),
    };
  }
};

export const collectInteriorLights = (
  grid: StructureGrid,
  existing: readonly PlayableLight[],
): readonly PlayableLight[] => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const seen = new Set(existing.map((l) => l.id));
  const out: PlayableLight[] = [...existing];
  for (const room of grid.interiors ?? []) {
    const start = out.length;
    for (const hook of room.playable_meta.hooks) {
      if (hook.kind !== 'toggle_light' || seen.has(hook.light_id)) continue;
      seen.add(hook.light_id);
      out.push({
        id: hook.light_id,
        position: [hook.position[0] + dx, hook.position[1] + dy, hook.position[2] + dz],
        intensity: 12,
        kind: 'emissive_prop',
        radius: 6,
        ...hook.emission,
        color: hook.color,
      });
    }
    if (room.input.program?.light) applyRoomLightTarget(out, start, room.input.program.light);
  }
  return out;
};

const indexDoorOpenings = (
  openings: readonly StructureOpeningMeta[],
): ReadonlyMap<number, StructureOpeningMeta> => {
  const byCell = new Map<number, StructureOpeningMeta>();
  for (const opening of openings) {
    if (opening.kind !== 'door') continue;
    for (let y = opening.from[1]; y <= opening.to[1]; y += 1)
      for (let z = opening.from[2]; z <= opening.to[2]; z += 1)
        for (let x = opening.from[0]; x <= opening.to[0]; x += 1) {
          const key = packVoxelKey(x, y, z);
          byCell.set(key, byCell.get(key) ?? opening);
        }
  }
  return byCell;
};

const buildInteractablePalette = (
  states: readonly GridState[],
  descriptors: readonly BlockDescriptor[],
) =>
  states.map((s, idx) => {
    if (idx === 0) return null;
    const props = stateParts(s).properties;
    const desc = descriptors[idx]!;
    const kind =
      (desc.interact === 'door' && props.half === 'upper') ||
      (desc.interact === 'bed' && props.part === 'foot')
        ? null
        : desc.interact;
    return kind
      ? {
          kind: kind as PlayableInteractable['kind'],
          facing: readFacing(props),
          hinge: props.hinge,
        }
      : null;
  });

const buildInteractables = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): readonly PlayableInteractable[] => {
  const [w, h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const palette = buildInteractablePalette(grid.states, descriptors);
  const doorsByCell = indexDoorOpenings(grid.openings);
  const out: PlayableInteractable[] = [];
  for (let idx = 0; idx < w * h * d; idx += 1) {
    const v = grid.voxels[idx]!;
    const meta = v > 0 ? palette[v]! : null;
    if (!meta) continue;
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    const [wx, wy, wz] = [x - w / 2 + 0.5, y + originY, z - d / 2 + 0.5];
    const connectsZones =
      meta.kind === 'door' ? doorsByCell.get(packVoxelKey(x, y, z))?.connectsRooms : undefined;
    const [cx, , cz] = meta.kind === 'door' ? doorHingeCorner(meta.facing, meta.hinge) : [0, 0, 0];
    out.push({
      id: `${meta.kind}_${out.length}`,
      kind: meta.kind,
      position: [wx, wy, wz],
      facing: meta.facing,
      ...(meta.kind === 'door' ? { hingePivot: [wx + cx / 16 - 0.5, wy, wz + cz / 16 - 0.5] } : {}),
      ...(connectsZones ? { connectsZones } : {}),
    });
  }
  return out;
};

const buildNavigation = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): PlayableStructureMeta['navigation'] => {
  const [w, h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const entryCells: IntVec3[] = [];
  const floorSet = new Set<number>(grid.floors.map((f) => f.y + originY));
  let walkableCellCount = 0;
  for (let idx = w * d; idx < (h - 1) * w * d; idx += 1) {
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    const v = grid.voxels[idx]!;
    if (v > 0 && descriptors[v]!.shape === 'door' && grid.states[v]!.properties?.half !== 'upper')
      entryCells.push([x, y + originY, z]);
    if (isStandCell(grid, descriptors, x, y, z)) {
      walkableCellCount += 1;
      if (grid.floors.length === 0) floorSet.add(y - 1 + originY);
    }
  }
  if (floorSet.size === 0) floorSet.add(originY);
  return { entryCells, walkableCellCount, floorLevels: [...floorSet].sort((a, b) => a - b) };
};

export const buildPlayableStructureMeta = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lights: readonly PlayableLight[],
  descriptors: readonly BlockDescriptor[] = grid.states.map(describeBlockState),
): PlayableStructureMeta => {
  const [w, h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const boundsMin: Vec3 = [-w / 2, originY, -d / 2];
  const boundsMax: Vec3 = [w / 2, h + originY, d / 2];
  const zones: PlayableZone[] = grid.rooms.map((r) => ({
    id: r.name,
    kind: r.kind,
    from: [r.from[0] - w / 2, r.from[1] + originY, r.from[2] - d / 2],
    to: [r.to[0] + 1 - w / 2, r.to[1] + 1 + originY, r.to[2] + 1 - d / 2],
    enclosed: r.enclosed,
    acousticSpace: r.acousticSpace,
  }));
  const subVols = zones
    .filter((z) => z.from[1] < 0)
    .map((z) => ({ id: z.id, min: z.from, max: [z.to[0], Math.min(0, z.to[1]), z.to[2]] as Vec3 }));
  if (subVols.length === 0 && boundsMin[1] < 0)
    subVols.push({ id: 'subterranean', min: boundsMin, max: [boundsMax[0], 0, boundsMax[2]] });
  const sockets: StructureSocketMeta[] = grid.sockets.map((s) => {
    const position = socketFramePoint(grid, s);
    return { ...s, position, ...(position[1] < 0 ? { subterranean: true } : {}) };
  });
  return {
    schemaVersion: 1,
    id: grid.id,
    unitsPerBlock: 1,
    bounds: { min: boundsMin, max: boundsMax },
    ...(subVols.length > 0 ? { subterraneanVolumes: subVols } : {}),
    colliders: [
      ...mergeGridColliders(grid, descriptors, false),
      ...collectTreeHierarchyColliders(grid),
      ...collectInteriorColliders(catalog, grid),
    ],
    zones,
    lights: collectInteriorLights(grid, lights),
    interactables: buildInteractables(grid, descriptors),
    sockets,
    navigation: buildNavigation(grid, descriptors),
    ...(grid.interiors?.length ? { interiors: grid.interiors.map((i) => i.playable_meta) } : {}),
  };
};

// --- Structure NBT binary decoder ---

export const TAG_END = 0;
export const TAG_INT = 3;
export const TAG_STRING = 8;
export const TAG_LIST = 9;
export const TAG_COMPOUND = 10;

function requireNbt(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`Invalid structure NBT: ${detail}`);
}

const gunzipStored = (gz: Uint8Array): Uint8Array => {
  const end = gz.length - 8;
  requireNbt(
    end >= 15 && gz[0] === 31 && gz[1] === 139 && gz[2] === 8 && gz[3] === 0,
    'gzip header',
  );
  const view = new DataView(gz.buffer, gz.byteOffset, gz.byteLength);
  const size = view.getUint32(end + 4, true);
  requireNbt(size <= end - 15, 'gzip size');
  const out = new Uint8Array(size);
  let [offset, cursor] = [10, 0];
  while (true) {
    requireNbt(offset + 5 <= end, 'truncated stored block');
    const flags = gz[offset]!;
    const len = view.getUint16(offset + 1, true);
    requireNbt(
      (flags & 6) === 0 && view.getUint16(offset + 3, true) === (len ^ 65535),
      'stored block header',
    );
    offset += 5;
    requireNbt(offset + len <= end && cursor + len <= size, 'stored block length');
    out.set(gz.subarray(offset, offset + len), cursor);
    cursor += len;
    offset += len;
    if (flags & 1) break;
  }
  requireNbt(
    offset === end && cursor === size && crc32(out) === view.getUint32(end, true),
    'gzip trailer',
  );
  return out;
};

type PaletteEntry = DecodedStructureNbt['palette'][number];
type NbtBlock = DecodedStructureNbt['blocks'][number];
type BlockList = NbtBlock[] | ((size: IntVec3) => NbtBlock[]);

class NbtReader {
  private readonly view: DataView;
  private pos = 0;
  private size: IntVec3 | undefined;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private take(length: number): number {
    const start = this.pos;
    requireNbt(length <= this.buf.length - start, 'truncated payload');
    this.pos += length;
    return start;
  }

  private u8 = () => this.view.getUint8(this.take(1));
  private i32 = () => this.view.getInt32(this.take(4), false);
  private str = () => {
    const len = this.view.getUint16(this.take(2), false);
    const start = this.take(len);
    return decodeUtf8(this.buf.subarray(start, this.pos));
  };

  private compound(read: (name: string, tag: number) => void): void {
    const seen = new Set<string>();
    for (let tag = this.u8(); tag !== TAG_END; tag = this.u8()) {
      const name = this.str();
      requireNbt(!seen.has(name), 'duplicate field');
      seen.add(name);
      read(name, tag);
    }
  }

  private strings(): Record<string, string> {
    const values: Record<string, string> = {};
    this.compound((name, tag) => {
      requireNbt(tag === TAG_STRING, 'expected string');
      Object.defineProperty(values, name, { value: this.str(), enumerable: true });
    });
    return values;
  }

  private vector(): IntVec3 {
    requireNbt(this.u8() === TAG_INT && this.i32() === 3, 'expected three integers');
    return [this.i32(), this.i32(), this.i32()];
  }

  private paletteEntry(): PaletteEntry {
    let Name: string | undefined;
    let Properties: Record<string, string> | undefined;
    this.compound((name, tag) => {
      if (name === 'Name' && tag === TAG_STRING) Name = this.str();
      else if (name === 'Properties' && tag === TAG_COMPOUND) Properties = this.strings();
      else requireNbt(false, 'palette field');
    });
    requireNbt(Name, 'missing palette name');
    return Properties ? { Name, Properties } : { Name };
  }

  private block(): NbtBlock {
    let pos: IntVec3 | undefined;
    let state: number | undefined;
    let nbt: Record<string, string> | undefined;
    this.compound((name, tag) => {
      if (name === 'pos' && tag === TAG_LIST) pos = this.vector();
      else if (name === 'state' && tag === TAG_INT) state = this.i32();
      else if (name === 'nbt' && tag === TAG_COMPOUND) nbt = this.strings();
      else requireNbt(false, 'block field');
    });
    requireNbt(pos && state !== undefined, 'incomplete block');
    return { pos, state, ...(nbt && { nbt }) };
  }

  private count(minimumBytes: number): number {
    requireNbt(this.u8() === TAG_COMPOUND, 'expected compound list');
    const count = this.i32();
    requireNbt(
      count >= 0 &&
        count <= MAX_STRUCTURE_VOLUME &&
        count * minimumBytes <= this.buf.length - this.pos,
      'list length',
    );
    return count;
  }

  private skipBlock(): void {
    for (let tag = this.u8(); tag !== TAG_END; tag = this.u8()) {
      this.take(this.view.getUint16(this.take(2), false));
      if (tag === TAG_INT) this.take(4);
      else if (tag === TAG_LIST) {
        requireNbt(this.u8() === TAG_INT && this.i32() === 3, 'expected three integers');
        this.take(12);
      } else if (tag === TAG_COMPOUND) {
        for (let pt = this.u8(); pt !== TAG_END; pt = this.u8()) {
          requireNbt(pt === TAG_STRING, 'expected string');
          this.take(this.view.getUint16(this.take(2), false));
          this.take(this.view.getUint16(this.take(2), false));
        }
      } else requireNbt(false, 'block field');
    }
  }

  private readBlocks(size: IntVec3, count: number): NbtBlock[] {
    const volume = computeValidatedStructureVolume(size);
    requireNbt(volume !== null && count <= volume, 'grid size');
    const [w, h, d] = size;
    const seen = new Set<number>();
    const blocks: NbtBlock[] = [];
    for (let i = 0; i < count; i++) {
      const block = this.block();
      const [x, y, z] = block.pos;
      requireNbt(x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d, 'block position');
      const key = packVoxelKey(x, y, z);
      requireNbt(!seen.has(key), 'duplicate position');
      seen.add(key);
      blocks.push(block);
    }
    return blocks;
  }

  private blockList(): BlockList {
    const count = this.count(36);
    if (this.size) return this.readBlocks(this.size, count);
    const offset = this.pos;
    for (let i = 0; i < count; i++) this.skipBlock();
    return (size) => {
      this.pos = offset;
      return this.readBlocks(size, count);
    };
  }

  private finalizeBlocks(records: BlockList, size: IntVec3, states: number): NbtBlock[] {
    const blocks = typeof records === 'function' ? records(size) : records;
    for (const { state } of blocks) requireNbt(state >= 0 && state < states, 'palette index');
    return blocks;
  }

  read(): DecodedStructureNbt {
    requireNbt(this.u8() === TAG_COMPOUND, 'root tag');
    this.str();
    let dataVersion: number | undefined;
    let palette: PaletteEntry[] | undefined;
    let records: BlockList | undefined;
    this.compound((name, tag) => {
      if (name === 'DataVersion' && tag === TAG_INT) dataVersion = this.i32();
      else if (name === 'size' && tag === TAG_LIST) this.size = this.vector();
      else if (name === 'palette' && tag === TAG_LIST)
        palette = Array.from({ length: this.count(11) }, () => this.paletteEntry());
      else if (name === 'blocks' && tag === TAG_LIST) records = this.blockList();
      else if (name === 'entities' && tag === TAG_LIST)
        requireNbt(this.u8() === TAG_END && this.i32() === 0, 'entities');
      else requireNbt(false, 'root field');
    });
    requireNbt(this.pos === this.buf.length, 'trailing bytes');
    requireNbt(
      dataVersion !== undefined && records && palette?.length && this.size,
      'missing root fields',
    );
    return {
      dataVersion,
      size: this.size,
      palette,
      blocks: this.finalizeBlocks(records, this.size, palette.length),
    };
  }
}

export const decodeStructureNbt = (bytes: Uint8Array): DecodedStructureNbt =>
  new NbtReader(gunzipStored(bytes)).read();
