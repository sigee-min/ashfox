import { cellIndices, readCell, type BrickField } from '../bricks';

import type { IntVec3 } from '../../../project/structure/contract';
import { DIR_OFFSETS6 } from '../spatial';

// --- Link-cut spanning forest & dynamic ground-support tracker ---

const NO_NODE = 0;
const NEVER = 0x7fffffff;

class PathForest {
  private readonly left: Int32Array;
  private readonly right: Int32Array;
  private readonly parent: Int32Array;
  private readonly flipped: Uint8Array;
  private readonly keys: Int32Array;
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

  link(a: number, b: number): void {
    this.evert(a);
    this.parent[a] = b;
  }

  cut(a: number, b: number): void {
    this.evert(a);
    this.access(b);
    this.parent[a] = NO_NODE;
    this.left[b] = NO_NODE;
    this.pull(b);
  }

  lowestBetween(a: number, b: number): number {
    this.evert(a);
    this.access(b);
    return this.parent[a] === NO_NODE ? NO_NODE : this.lowest[b]!;
  }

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
    const [l, r] = [this.left[node]!, this.right[node]!];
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

export type RemovalCells = number | ReadonlySet<number>;
const includesCell = (cells: RemovalCells, cell: number): boolean =>
  typeof cells === 'number' ? cell === cells : cells.has(cell);

export class SupportTracker {
  private readonly forest: PathForest;
  private readonly ground: number;
  private readonly nodes = new Map<number, number>();
  private readonly cells: number[] = [-1];
  private readonly solid: Uint8Array;
  private readonly branches: Uint8Array;
  private readonly laterSteps = new Map<number, number[]>();
  private solidCount = 0;
  private branchCount = 0;

  constructor(
    private readonly grid: { readonly size: IntVec3; readonly voxels: BrickField },
    private readonly footprints: readonly (number | readonly number[])[],
    firstStep = 0,
  ) {
    const add = (cell: number) => {
      if (!this.nodes.has(cell)) this.nodes.set(cell, this.cells.push(cell) - 1);
    };
    for (const i of cellIndices(grid.voxels, 1)) add(i);
    for (let k = firstStep; k < footprints.length; k++) {
      const footprint = footprints[k]!;
      if (typeof footprint === 'number') add(footprint);
      else for (const cell of footprint) add(cell);
    }
    const total = this.nodes.size;
    this.ground = total + 1;
    this.forest = new PathForest(this.ground);
    this.solid = new Uint8Array(total + 2);
    this.solid[this.ground] = 1;
    this.branches = new Uint8Array(total + 2);
    this.scheduleFootprints(firstStep);
    for (const cell of this.nodes.keys()) this.sync(cell);
  }

  canRemove(step: number, cells: RemovalCells): boolean {
    const footprint = this.footprints[step]!;
    if (typeof footprint === 'number') {
      if (!includesCell(cells, footprint)) this.advance(step, footprint);
    } else {
      for (const cell of footprint) {
        if (!includesCell(cells, cell)) this.advance(step, cell);
      }
    }
    if (typeof cells === 'number') return this.staysConnected(1, this.ownedBranches(cells, cells));
    let dropped = 0;
    for (const cell of cells) dropped += this.ownedBranches(cell, cells);
    return this.staysConnected(cells.size, dropped);
  }

  private staysConnected(count: number, dropped: number): boolean {
    const remaining = this.solidCount - count;
    return remaining > 0 && this.branchCount - dropped === remaining;
  }

  sync(cell: number): void {
    const node = this.nodes.get(cell)!;
    const solid = readCell(this.grid.voxels, cell) > 0 ? 1 : 0;
    if (this.solid[node] === solid) return;
    this.solid[node] = solid;
    if (solid === 1) {
      this.solidCount += 1;
      this.reconnect(node);
      return;
    }
    this.solidCount -= 1;
    for (let dir = 0; dir < DIR_OFFSETS6.length; dir += 1) {
      if (this.hasBranch(node, dir)) this.dropBranch(node, dir);
    }
  }

  settle(step: number): void {
    const footprint = this.footprints[step]!;
    if (typeof footprint === 'number') this.advance(step, footprint);
    else for (const cell of footprint) this.advance(step, cell);
  }

  private scheduleFootprints(firstStep: number): void {
    for (let step = firstStep; step < this.footprints.length; step += 1) {
      const footprint = this.footprints[step]!;
      if (typeof footprint === 'number') this.scheduleCell(step, footprint);
      else for (const cell of footprint) this.scheduleCell(step, cell);
    }
    for (const later of this.laterSteps.values()) later.reverse();
  }

  private scheduleCell(step: number, cell: number): void {
    if (this.forest.keyOf(this.nodes.get(cell)!) === NEVER) {
      this.forest.setKey(this.nodes.get(cell)!, step);
      return;
    }
    const later = this.laterSteps.get(cell);
    if (later) later.push(step);
    else this.laterSteps.set(cell, [step]);
  }

  private advance(step: number, cell: number): void {
    const node = this.nodes.get(cell)!;
    if (this.forest.keyOf(node) !== step) return;
    this.forest.setKey(node, this.laterSteps.get(cell)?.pop() ?? NEVER);
    if (this.solid[node] === 1) this.reconnect(node);
  }

  private ownedBranches(cell: number, removed: RemovalCells): number {
    let count = 0;
    for (let dir = 0; dir < DIR_OFFSETS6.length; dir += 1) {
      if (!this.hasBranch(this.nodes.get(cell)!, dir)) continue;
      const other = this.cells[this.neighbor(this.nodes.get(cell)!, dir)] ?? Infinity;
      if (other > cell || !includesCell(removed, other)) count += 1;
    }
    return count;
  }

  private neighbor(node: number, dir: number): number {
    const [w, h, d] = this.grid.size;
    const [dx, dy, dz] = DIR_OFFSETS6[dir]!;
    const cell = this.cells[node]!;
    const x = (cell % w) + dx;
    const z = (Math.floor(cell / w) % d) + dz;
    const y = Math.floor(cell / (w * d)) + dy;
    if (y < 0) return this.ground;
    if (x < 0 || x >= w || y >= h || z < 0 || z >= d) return NO_NODE;
    return this.nodes.get((y * d + z) * w + x) ?? NO_NODE;
  }

  private hasBranch(node: number, dir: number): boolean {
    return (this.branches[node]! & (1 << dir)) !== 0;
  }

  private reconnect(node: number): void {
    for (let dir = 0; dir < DIR_OFFSETS6.length; dir += 1) {
      const other = this.neighbor(node, dir);
      if (this.solid[other] === 1 && !this.hasBranch(node, dir)) this.offerBranch(node, dir, other);
    }
  }

  private offerBranch(node: number, dir: number, other: number): void {
    const { forest } = this;
    const lowest = forest.lowestBetween(node, other);
    if (lowest !== NO_NODE) {
      const edgeKey = Math.min(forest.keyOf(node), forest.keyOf(other));
      if (forest.keyOf(lowest) >= edgeKey) return;
      const dirToPrev = DIR_OFFSETS6.findIndex(
        (_, d) => this.neighbor(lowest, d) === forest.precedingOnPath(lowest),
      );
      this.dropBranch(lowest, dirToPrev);
    }
    forest.link(node, other);
    this.toggleBranch(node, dir, other);
    this.branchCount += 1;
  }

  private dropBranch(node: number, dir: number): void {
    const other = this.neighbor(node, dir);
    this.forest.cut(node, other);
    this.toggleBranch(node, dir, other);
    this.branchCount -= 1;
  }

  private toggleBranch(node: number, dir: number, other: number): void {
    this.branches[node]! ^= 1 << dir;
    if (other !== this.ground) this.branches[other]! ^= 1 << (dir ^ 1);
  }
}
