import { round2 } from '@ashfox/internal-contracts';
import { scaleGeometry } from '../placementShape';
import { MinHeap } from '../../../math/minHeap';
import type { Vec3 } from '../../../model/identity';
import type { WorldCompiledSettlement, WorldVillageProp, WorldZ3VoxelBlock } from '../contract';
import { contactBox, placementBounds, isPointInPlacement, type PlacementBox } from '../footprint';
import {
  isPointWalkable,
  navSurfaceY,
  worldGridIndex,
  type WorldWalkContext,
} from '../walkability';
import { WorldSpatialBins } from '../spatialBins';
import type { Xz } from './contract';
import { fixtureSpecOf, type FixtureCatalog } from './propCatalog';

/** Tallest ledge a villager steps over. */
const MAX_STEP_M = 1.05;
/** Half the width of a villager, kept clear of walls and furniture. */
const BODY_M = 0.2;
const SUB = 4;
const ROAD_WALK_MASK = 0.35;
const OFF_ROAD_COST = 1.7;
const CLIMB_COST = 4;
const MARGIN_M = 6;

const NEIGHBOURS: readonly Xz[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

/** One-metre ground cells of a settlement that a villager can stand on and step between. */
export interface VillageWalk {
  cellAt(x: number, z: number): number;
  pointOf(cell: number): Vec3;
  isOpen(cell: number): boolean;
  isPaved(cell: number): boolean;
  /** Every cell that can be walked to from `seed`, and so also back, without leaving `within`. */
  patchFrom(seed: number, within?: ReadonlySet<number>): ReadonlySet<number>;
  /** Cells of the easiest walk between two cells, both included, or null when there is none. */
  pathTo(from: number, goal: number, within?: ReadonlySet<number>): readonly number[] | null;
}

interface Extent {
  readonly x0: number;
  readonly z0: number;
  readonly w: number;
  readonly d: number;
}

const extentOf = (s: WorldCompiledSettlement, worldSize: number): Extent => {
  const xs: number[] = [s.at[0]];
  const zs: number[] = [s.at[1]];
  const add = ([x, z]: Xz): void => {
    xs.push(x);
    zs.push(z);
  };
  for (const p of s.placements) {
    const b = placementBounds(p);
    add([b.minX, b.minZ]);
    add([b.maxX, b.maxZ]);
  }
  for (const l of s.village?.lanes ?? []) for (const [x, , z] of l.points) add([x, z]);
  for (const p of s.village?.props ?? []) add([p.position[0], p.position[2]]);
  // Use whole metre cells on the same lattice as civil blocks, even at fractional world edges.
  const edge = Math.floor(worldSize * 0.5);
  const lo = (v: readonly number[]): number =>
    Math.max(-edge, Math.floor(v.reduce((a, b) => Math.min(a, b)) - MARGIN_M));
  const hi = (v: readonly number[]): number =>
    Math.min(edge, Math.ceil(v.reduce((a, b) => Math.max(a, b)) + MARGIN_M));
  const [x0, z0] = [lo(xs), lo(zs)];
  return { x0, z0, w: hi(xs) - x0, d: hi(zs) - z0 };
};

const PLANT_HALF: Readonly<Record<string, Xz>> = {
  tree: [0.5, 0.5],
  bush: [1.1, 1.1],
  hedge: [1.4, 0.5],
};
/** Ground dressing people walk over or through. */
const PASSABLE: ReadonlySet<string> = new Set(['gate', 'crop']);

export interface VillageWalkContext extends WorldWalkContext {
  readonly fixtures: FixtureCatalog;
}

const obstacleOf = (p: WorldVillageProp, fixtures: FixtureCatalog): PlacementBox | null => {
  const spec = fixtureSpecOf(fixtures, p.asset);
  const half = spec?.half ?? PLANT_HALF[p.kind];
  if (!half || spec?.hangs || spec?.underfoot || PASSABLE.has(p.kind)) return null;
  if (spec?.geometry) return contactBox(p, scaleGeometry(spec.geometry, p.scale));
  return {
    position: p.position,
    facingDeg: p.facingDeg,
    footprint: [half[0] * 2 * p.scale, half[1] * 2 * p.scale],
  };
};

/** Quarter-metre stencil of everything too solid to walk through. */
const stampObstacles = (
  s: WorldCompiledSettlement,
  e: Extent,
  fixtures: FixtureCatalog,
): Uint8Array => {
  const solid = new Uint8Array(e.w * SUB * e.d * SUB);
  const boxes: readonly PlacementBox[] = [
    ...s.placements,
    ...(s.village?.props ?? []).flatMap((p) => obstacleOf(p, fixtures) ?? []),
  ];
  for (const box of boxes) {
    const b = placementBounds(box);
    const from = (v: number, o: number): number => Math.max(0, Math.floor((v - BODY_M - o) * SUB));
    const to = (v: number, o: number, n: number): number =>
      Math.min(n * SUB - 1, Math.ceil((v + BODY_M - o) * SUB));
    for (let iz = from(b.minZ, e.z0); iz <= to(b.maxZ, e.z0, e.d); iz += 1) {
      for (let ix = from(b.minX, e.x0); ix <= to(b.maxX, e.x0, e.w); ix += 1) {
        const [x, z] = [e.x0 + (ix + 0.5) / SUB, e.z0 + (iz + 0.5) / SUB];
        if (isPointInPlacement(box, x, z, BODY_M)) solid[iz * e.w * SUB + ix] = 1;
      }
    }
  }
  return solid;
};

const blockTop = (b: WorldZ3VoxelBlock): number => {
  const isLow = b.shape === 'stair' || (b.shape === 'slab' && b.half !== 'top');
  return b.y + (isLow ? 0.5 : 1);
};

const civilBins = new WeakMap<readonly WorldZ3VoxelBlock[], WorldSpatialBins<WorldZ3VoxelBlock>>();

/** Both slope sampling and masonry use the same local candidates, including neighbouring owners. */
const localSurfaceContext = (ctx: WorldWalkContext, e: Extent): WorldWalkContext => {
  const blocks = ctx.civilBlocks;
  if (!blocks?.length) return ctx;
  let bins = civilBins.get(blocks);
  if (!bins) {
    bins = new WorldSpatialBins<WorldZ3VoxelBlock>(16);
    for (const block of blocks) {
      if (block.kind !== 'foundation') bins.addPoint(block.x, block.z, block);
    }
    civilBins.set(blocks, bins);
  }
  const civilBlocks = bins.query({
    minX: e.x0,
    maxX: e.x0 + e.w - 1,
    minZ: e.z0,
    maxZ: e.z0 + e.d - 1,
  });
  return { ...ctx, civilBlocks };
};

/** Standing height of every cell: ground or deck, raised by whatever masonry is built on it. */
const surfaceLevels = (ctx: WorldWalkContext, e: Extent): Float32Array => {
  const levels = new Float32Array(e.w * e.d);
  for (let i = 0; i < levels.length; i += 1) {
    levels[i] = navSurfaceY(ctx, e.x0 + (i % e.w) + 0.5, e.z0 + Math.floor(i / e.w) + 0.5);
  }
  const built = new Map<number, number>();
  for (const b of ctx.civilBlocks ?? []) {
    const [x, z] = [b.x - e.x0, b.z - e.z0];
    if (x < 0 || z < 0 || x >= e.w || z >= e.d) continue;
    const cell = z * e.w + x;
    built.set(cell, Math.max(built.get(cell) ?? -Infinity, blockTop(b)));
  }
  for (const [cell, top] of built) levels[cell] = Math.max(levels[cell]!, top);
  return levels;
};

const openCells = (ctx: WorldWalkContext, e: Extent, solid: Uint8Array): Uint8Array => {
  const open = new Uint8Array(e.w * e.d);
  for (let i = 0; i < open.length; i += 1) {
    const [cx, cz] = [i % e.w, Math.floor(i / e.w)];
    const mid = (cz * SUB + SUB / 2) * e.w * SUB + cx * SUB + SUB / 2;
    if (solid[mid] || !isPointWalkable(ctx, e.x0 + cx + 0.5, e.z0 + cz + 0.5)) continue;
    open[i] = 1;
  }
  return open;
};

class SettlementWalk implements VillageWalk {
  private readonly e: Extent;
  private readonly solid: Uint8Array;
  private readonly levels: Float32Array;
  private readonly open: Uint8Array;
  private readonly cost: Float32Array;
  /** Scratch of the one search in progress: effort to the goal, and the next cell towards it. */
  private readonly dist: Float64Array;
  private readonly visited: number[] = [];
  private readonly next: Int32Array;
  private readonly heap = new MinHeap(256);

  constructor(ctx: VillageWalkContext, s: WorldCompiledSettlement) {
    const e = extentOf(s, ctx.heightfield.size);
    this.e = e;
    this.solid = stampObstacles(s, e, ctx.fixtures);
    this.levels = surfaceLevels(localSurfaceContext(ctx, e), e);
    this.open = openCells(ctx, e, this.solid);
    this.dist = new Float64Array(this.open.length).fill(Infinity);
    this.next = new Int32Array(this.open.length);
    const { roadMask } = ctx.heightfield;
    this.cost = Float32Array.from(this.levels, (_, i) => {
      const at = worldGridIndex(ctx.heightfield, e.x0 + (i % e.w), e.z0 + Math.floor(i / e.w));
      return roadMask[at]! >= ROAD_WALK_MASK ? 1 : OFF_ROAD_COST;
    });
  }

  cellAt(x: number, z: number): number {
    const [cx, cz] = [Math.floor(x) - this.e.x0, Math.floor(z) - this.e.z0];
    return cx < 0 || cz < 0 || cx >= this.e.w || cz >= this.e.d ? -1 : cz * this.e.w + cx;
  }

  pointOf(cell: number): Vec3 {
    const { x0, z0, w } = this.e;
    return [x0 + (cell % w) + 0.5, round2(this.levels[cell]!), z0 + Math.floor(cell / w) + 0.5];
  }

  isOpen(cell: number): boolean {
    return cell >= 0 && cell < this.open.length && this.open[cell] === 1;
  }

  private canUse(cell: number, within?: ReadonlySet<number>): boolean {
    return this.isOpen(cell) && (!within || within.has(cell));
  }

  isPaved(cell: number): boolean {
    return this.cost[cell] === 1;
  }

  /** Metres-equivalent effort of one step, or Infinity when a wall, fence or ledge is in the way. */
  private stepCost(from: number, dx: number, dz: number): number {
    const { w, d } = this.e;
    const [x, z] = [from % w, Math.floor(from / w)];
    if (x + dx < 0 || z + dz < 0 || x + dx >= w || z + dz >= d) return Infinity;
    const to = from + dz * w + dx;
    if (!this.open[to] || (dx !== 0 && dz !== 0 && !this.canCutCorner(from, to))) {
      return Infinity;
    }
    const climb = Math.abs(this.levels[to]! - this.levels[from]!);
    if (climb > MAX_STEP_M || this.isFenced(x, z, dx, dz)) return Infinity;
    const length = dx && dz ? Math.SQRT2 : 1;
    return length * (this.cost[to]! + this.cost[from]!) * 0.5 + climb * CLIMB_COST;
  }

  /** A diagonal step brushes both cells beside it, so they must be open and level with it. */
  private canCutCorner(from: number, to: number): boolean {
    const { w } = this.e;
    const [fx, tx] = [from % w, to % w];
    return [from - fx + tx, to - tx + fx].every(
      (c) =>
        this.open[c] === 1 &&
        Math.abs(this.levels[c]! - this.levels[from]!) < 0.6 &&
        Math.abs(this.levels[c]! - this.levels[to]!) < 0.6,
    );
  }

  private isFenced(x: number, z: number, dx: number, dz: number): boolean {
    const row = this.e.w * SUB;
    for (let k = 1; k < SUB * 2; k += 1) {
      const t = k / (SUB * 2);
      const ix = Math.floor((x + 0.5 + dx * t) * SUB);
      const iz = Math.floor((z + 0.5 + dz * t) * SUB);
      if (this.solid[iz * row + ix]) return true;
    }
    return false;
  }

  patchFrom(seed: number, within?: ReadonlySet<number>): ReadonlySet<number> {
    if (!this.canUse(seed, within)) return new Set();
    const patch = new Set([seed]);
    // A Set visits members added while it is iterated, so it is its own queue.
    for (const cell of patch) {
      for (const [dx, dz] of NEIGHBOURS) {
        const to = cell + dz * this.e.w + dx;
        if (patch.has(to) || (within && !within.has(to))) continue;
        if (this.stepCost(cell, dx, dz) < Infinity) patch.add(to);
      }
    }
    return patch;
  }

  pathTo(from: number, goal: number, within?: ReadonlySet<number>): readonly number[] | null {
    if (!this.canUse(from, within) || !this.canUse(goal, within)) return null;
    const { dist, next, heap } = this;
    // Include unsettled frontier cells from an early return as well as exhausted searches.
    for (const cell of this.visited) dist[cell] = Infinity;
    this.visited.length = 0;
    this.visited.push(goal);
    heap.clear();
    dist[goal] = 0;
    next[goal] = -1;
    heap.push(goal, 0);
    while (heap.size > 0) {
      const cell = heap.popIndex();
      // Every cell between a popped cell and the goal is settled, so the rest need no search.
      if (cell === from) return this.traceNext(from);
      if (heap.lastPriority <= dist[cell]!) this.relax(cell, within);
    }
    return null;
  }

  private relax(cell: number, within?: ReadonlySet<number>): void {
    const { dist, next, heap } = this;
    for (const [dx, dz] of NEIGHBOURS) {
      const to = cell + dz * this.e.w + dx;
      // A step costs at least one metre, even on a flat paved lane.
      if (dist[to]! <= dist[cell]! + 1 || (within && !within.has(to))) continue;
      const total = dist[cell]! + this.stepCost(cell, dx, dz);
      if (!(total < dist[to]!)) continue;
      if (dist[to] === Infinity) this.visited.push(to);
      dist[to] = total;
      next[to] = cell;
      heap.push(to, total);
    }
  }

  private traceNext(from: number): readonly number[] {
    const path: number[] = [];
    for (let c = from; c >= 0; c = this.next[c]!) path.push(c);
    return path;
  }
}

export const createVillageWalk = (
  ctx: VillageWalkContext,
  s: WorldCompiledSettlement,
): VillageWalk => new SettlementWalk(ctx, s);

export const largestYardPatch = (
  walk: Pick<VillageWalk, 'patchFrom'>,
  cells: readonly number[],
): readonly number[] => {
  const inYard = new Set(cells);
  let best: ReadonlySet<number> = new Set();
  // Scan seeds once in reading order. A tie always belongs to the first patch.
  for (const seed of cells) {
    if (inYard.size <= best.size) break;
    if (!inYard.has(seed)) continue;
    const reached = walk.patchFrom(seed, inYard);
    for (const cell of reached) inYard.delete(cell);
    if (reached.size > best.size) best = reached;
  }
  return cells.filter((cell) => best.has(cell));
};
