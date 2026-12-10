import type { Vec3 } from '../../../model/identity';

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

// Accept rounding in either operand order. The narrow-phase predicates decide eligibility.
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
  const x = to[0] - from[0];
  const y = to[1] - from[1];
  const z = to[2] - from[2];
  if (y > x && y >= z) return 1;
  return z > x ? 2 : 0;
};

const buildTree = (nodes: BoundsLeaf[]): BoundsNode => {
  if (nodes.length === 1) return nodes[0]!;
  const bounds = nodes.reduce<ColliderBounds | undefined>(
    (acc, node) => combinedBounds(acc, node.bounds),
    undefined,
  )!;
  const axis = widestAxis(bounds);
  nodes.sort((a, b) => center(a.bounds!, axis) - center(b.bounds!, axis));
  const middle = nodes.length >> 1;
  const left = buildTree(nodes.slice(0, middle));
  const right = buildTree(nodes.slice(middle));
  const node: BoundsBranch = { bounds, children: [left, right], parent: undefined };
  left.parent = node;
  right.parent = node;
  return node;
};

const center = ({ from, to }: ColliderBounds, axis: 0 | 1 | 2): number =>
  from[axis] + (to[axis] - from[axis]) * 0.5;

const visit = (
  node: BoundsNode,
  query: ColliderBounds,
  pad: number,
  matches: (id: number) => boolean,
): boolean => {
  if (!node.bounds || !mayOverlap(query, node.bounds, pad)) return false;
  if ('id' in node) return matches(node.id);
  return (
    visit(node.children[0], query, pad, matches) || visit(node.children[1], query, pad, matches)
  );
};

/** Median-partitioned bounds tree with stable leaf IDs and local refits. */
export class ColliderBoundsIndex {
  private readonly leaves: BoundsLeaf[];
  private readonly root: BoundsNode | undefined;

  constructor(bounds: readonly ColliderBounds[]) {
    this.leaves = bounds.map((box, id) => ({
      bounds: { from: box.from, to: box.to },
      parent: undefined,
      id,
    }));
    this.root = this.leaves.length === 0 ? undefined : buildTree([...this.leaves]);
  }

  set(id: number, bounds: ColliderBounds | undefined): void {
    const leaf = this.leaves[id]!;
    leaf.bounds = bounds;
    for (let node = leaf.parent; node; node = node.parent) {
      const [left, right] = node.children;
      node.bounds = combinedBounds(left.bounds, right.bounds);
    }
  }

  some(bounds: ColliderBounds, pad: number, matches: (id: number) => boolean): boolean {
    return this.root !== undefined && visit(this.root, bounds, pad, matches);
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
