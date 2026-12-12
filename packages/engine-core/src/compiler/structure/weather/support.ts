import type { IntVec3 } from '../../../project/structure/contract';
import { DIR_OFFSETS6 } from '../gridQuery';
import { NEVER, NO_NODE, PathForest } from './pathForest';

export type RemovalCells = number | ReadonlySet<number>;

const includesCell = (cells: RemovalCells, cell: number): boolean =>
  typeof cells === 'number' ? cell === cells : cells.has(cell);

/** `DIR_OFFSETS6` lists each axis as a positive/negative pair, so flipping the low bit reverses it. */
const oppositeDir = (dir: number): number => dir ^ 1;

/**
 * Answers "does every remaining solid voxel still reach the ground layer without these cells?" for
 * an ordered schedule of removal steps, without re-traversing the grid for each step.
 *
 * Solid voxels and one virtual ground node (adjacent to every solid voxel at `y = 0`) form a graph.
 * Each voxel is keyed by the next step whose footprint contains it, each edge by its lower endpoint
 * key, and a maximum spanning forest is maintained over those keys. Cells of the current step hold
 * the lowest keys, so the forest only routes through them where no other route exists: dropping
 * their branches leaves a spanning forest of the remaining graph, whose components can be counted
 * from the branch total alone. Keys only ever increase, which needs no replacement-edge search.
 */
export class SupportTracker {
  private readonly forest: PathForest;
  private readonly ground: number;
  private readonly solid: Uint8Array;
  /** Per-node bitmask of `DIR_OFFSETS6` directions that are forest branches. */
  private readonly branches: Uint8Array;
  /** Later steps that contain each cell, ascending. */
  private readonly laterSteps = new Map<number, number[]>();
  private solidCount = 0;
  private branchCount = 0;

  constructor(
    private readonly grid: { readonly size: IntVec3; readonly voxels: Int32Array },
    private readonly footprints: readonly (number | readonly number[])[],
    firstStep = 0,
  ) {
    const [w, h, d] = grid.size;
    const total = w * h * d;
    this.ground = total + 1;
    this.forest = new PathForest(this.ground);
    this.solid = new Uint8Array(total + 2);
    this.solid[this.ground] = 1;
    this.branches = new Uint8Array(total + 2);
    this.scheduleFootprints(firstStep);
    for (let cell = 0; cell < total; cell += 1) this.sync(cell);
  }

  /**
   * Whether removing `cells`, a solid subset of the footprint of `step`, leaves a non-empty grid in
   * which every solid voxel reaches the ground layer. Steps must be queried in schedule order.
   */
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

  /** Reconciles one cell after a grid write; only cells of the current step may become empty. */
  sync(cell: number): void {
    const node = cell + 1;
    const solid = this.grid.voxels[cell]! > 0 ? 1 : 0;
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

  /** Closes `step`, re-keying its footprint to the next step that contains each cell. */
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
    if (this.forest.keyOf(cell + 1) === NEVER) {
      this.forest.setKey(cell + 1, step);
      return;
    }
    const later = this.laterSteps.get(cell);
    if (later) later.push(step);
    else this.laterSteps.set(cell, [step]);
  }

  private advance(step: number, cell: number): void {
    const node = cell + 1;
    if (this.forest.keyOf(node) !== step) return;
    this.forest.setKey(node, this.laterSteps.get(cell)?.pop() ?? NEVER);
    if (this.solid[node] === 1) this.reconnect(node);
  }

  /** Branches touching `cell`, counting a branch shared by two removed cells only once. */
  private ownedBranches(cell: number, removed: RemovalCells): number {
    let count = 0;
    for (let dir = 0; dir < DIR_OFFSETS6.length; dir += 1) {
      if (!this.hasBranch(cell + 1, dir)) continue;
      const other = this.neighbor(cell + 1, dir) - 1;
      if (other > cell || !includesCell(removed, other)) count += 1;
    }
    return count;
  }

  private neighbor(node: number, dir: number): number {
    const [w, h, d] = this.grid.size;
    const [dx, dy, dz] = DIR_OFFSETS6[dir]!;
    const cell = node - 1;
    const x = (cell % w) + dx;
    const z = (Math.floor(cell / w) % d) + dz;
    const y = Math.floor(cell / (w * d)) + dy;
    if (y < 0) return this.ground;
    if (x < 0 || x >= w || y >= h || z < 0 || z >= d) return NO_NODE;
    return (y * d + z) * w + x + 1;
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

  /** Adds an edge to the forest when it joins two trees or outranks the lowest edge of its cycle. */
  private offerBranch(node: number, dir: number, other: number): void {
    const { forest } = this;
    const lowest = forest.lowestBetween(node, other);
    if (lowest !== NO_NODE) {
      const edgeKey = Math.min(forest.keyOf(node), forest.keyOf(other));
      if (forest.keyOf(lowest) >= edgeKey) return;
      this.dropBranch(lowest, this.dirBetween(lowest, forest.precedingOnPath(lowest)));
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

  /** The ground node has unbounded degree, so its branches are recorded on the voxel side only. */
  private toggleBranch(node: number, dir: number, other: number): void {
    this.branches[node]! ^= 1 << dir;
    if (other !== this.ground) this.branches[other]! ^= 1 << oppositeDir(dir);
  }

  private dirBetween(node: number, other: number): number {
    return DIR_OFFSETS6.findIndex((_, dir) => this.neighbor(node, dir) === other);
  }
}
