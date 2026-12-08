/** Absent-node sentinel; real nodes are numbered from 1. */
export const NO_NODE = 0;
/** Key of a node that never expires, and of the absent-node sentinel. */
export const NEVER = 0x7fffffff;

/**
 * Link-cut forest over integer-keyed nodes. Every operation is amortized `O(log n)`, so callers can
 * edit a spanning forest and find the lowest-keyed node between two nodes without walking the path.
 */
export class PathForest {
  private readonly left: Int32Array;
  private readonly right: Int32Array;
  private readonly parent: Int32Array;
  private readonly flipped: Uint8Array;
  private readonly keys: Int32Array;
  /** Lowest-keyed node in each splay subtree. */
  private readonly lowest: Int32Array;
  private readonly spine: Int32Array;

  constructor(nodeCount: number) {
    const slots = nodeCount + 1;
    this.left = new Int32Array(slots);
    this.right = new Int32Array(slots);
    this.parent = new Int32Array(slots);
    this.flipped = new Uint8Array(slots);
    this.keys = new Int32Array(slots).fill(NEVER);
    this.lowest = Int32Array.from({ length: slots }, (_, node) => node);
    this.spine = new Int32Array(slots);
  }

  keyOf(node: number): number {
    return this.keys[node]!;
  }

  setKey(node: number, key: number): void {
    this.splay(node);
    this.keys[node] = key;
    this.pull(node);
  }

  /** Joins two nodes that are currently in different trees. */
  link(a: number, b: number): void {
    this.evert(a);
    this.parent[a] = b;
  }

  /** Removes the existing tree edge between two adjacent nodes. */
  cut(a: number, b: number): void {
    this.evert(a);
    this.access(b);
    this.parent[a] = NO_NODE;
    this.left[b] = NO_NODE;
    this.pull(b);
  }

  /** Lowest-keyed node on the path between distinct nodes, or `NO_NODE` when they are disconnected. */
  lowestBetween(a: number, b: number): number {
    this.evert(a);
    this.access(b);
    return this.parent[a] === NO_NODE ? NO_NODE : this.lowest[b]!;
  }

  /** Path neighbor preceding an interior node of the path last exposed by `lowestBetween`. */
  precedingOnPath(node: number): number {
    this.splay(node);
    let cur = this.left[node]!;
    this.push(cur);
    while (this.right[cur] !== NO_NODE) {
      cur = this.right[cur]!;
      this.push(cur);
    }
    this.splay(cur);
    return cur;
  }

  private evert(node: number): void {
    this.access(node);
    this.flipped[node]! ^= 1;
  }

  private access(node: number): void {
    let below = NO_NODE;
    for (let cur = node; cur !== NO_NODE; cur = this.parent[cur]!) {
      this.splay(cur);
      this.right[cur] = below;
      this.pull(cur);
      below = cur;
    }
    this.splay(node);
  }

  private isSplayRoot(node: number): boolean {
    const p = this.parent[node]!;
    return p === NO_NODE || (this.left[p] !== node && this.right[p] !== node);
  }

  private push(node: number): void {
    if (this.flipped[node] === 0) return;
    const l = this.left[node]!;
    const r = this.right[node]!;
    this.left[node] = r;
    this.right[node] = l;
    if (l !== NO_NODE) this.flipped[l]! ^= 1;
    if (r !== NO_NODE) this.flipped[r]! ^= 1;
    this.flipped[node] = 0;
  }

  private pull(node: number): void {
    const l = this.lowest[this.left[node]!]!;
    const r = this.lowest[this.right[node]!]!;
    const child = this.keys[l]! < this.keys[r]! ? l : r;
    this.lowest[node] = this.keys[child]! < this.keys[node]! ? child : node;
  }

  private rotate(node: number): void {
    const p = this.parent[node]!;
    const g = this.parent[p]!;
    const [near, far] = this.left[p] === node ? [this.left, this.right] : [this.right, this.left];
    if (!this.isSplayRoot(p)) (this.left[g] === p ? this.left : this.right)[g] = node;
    const inner = far[node]!;
    near[p] = inner;
    if (inner !== NO_NODE) this.parent[inner] = p;
    far[node] = p;
    this.parent[p] = node;
    this.parent[node] = g;
    this.pull(p);
    this.pull(node);
  }

  private splay(node: number): void {
    let depth = 0;
    let top = node;
    this.spine[depth] = top;
    while (!this.isSplayRoot(top)) {
      top = this.parent[top]!;
      depth += 1;
      this.spine[depth] = top;
    }
    for (; depth >= 0; depth -= 1) this.push(this.spine[depth]!);
    while (!this.isSplayRoot(node)) {
      const p = this.parent[node]!;
      if (!this.isSplayRoot(p)) {
        const straight = (this.left[p] === node) === (this.left[this.parent[p]!] === p);
        this.rotate(straight ? p : node);
      }
      this.rotate(node);
    }
  }
}
