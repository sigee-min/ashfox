import type { Vec3 } from '../../../model/identity';

// --- Bounds BVH & indexed collider merging ---

export interface ColliderBounds {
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

export const unionColliderBounds = (a: ColliderBounds, b: ColliderBounds): ColliderBounds => ({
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

export class ColliderBoundsIndex {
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

export const mergeIndexedColliders = <T extends ColliderBounds>(
  boxes: readonly T[],
  policy: MergePolicy<T>,
): T[] => (boxes.length < 2 ? [...boxes] : new ColliderMerge(boxes, policy).run());
