import { MinHeap } from '../../../math/minHeap';
import type { Vec3 } from '../../../model/identity';
import type {
  WorldCompiledSettlement,
  WorldNavEdge,
  WorldNavNode,
  WorldVillageProp,
  WorldZ3VoxelBlock,
} from '../contract';
import {
  contactBox,
  isPointInPlacement,
  placementBounds,
  type PlacementBox,
  scaleGeometry,
  WorldSpatialBins,
} from '../footprint';
import {
  isPointWalkable,
  isWalkableLink,
  navSurfaceY,
  snapToWalkable,
  worldGridIndex,
  type WorldWalkContext,
} from '../walkability';
import type { FixtureCatalog } from '../contract';
import { fixtureSpecOf } from './fixtures';
import type { Xz } from './contract';
import { round2 } from '@ashfox/internal-contracts';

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
type NavPoint = readonly [number, number, number];

type VillageLane = NonNullable<WorldCompiledSettlement['village']>['lanes'][number];

type NavAnchor = { readonly id: string; readonly position: NavPoint };

const roundNavPoint = (p: NavPoint): NavPoint => [round2(p[0]), round2(p[1]), round2(p[2])];

const groundedPoint = (ctx: WorldWalkContext, x: number, z: number): NavPoint => {
  const rx = round2(x);
  const rz = round2(z);
  return [rx, round2(navSurfaceY(ctx, rx, rz)), rz];
};

const collectVillageLaneWaypoints = (
  ctx: WorldWalkContext,
  lane: VillageLane | undefined,
  hubPos: NavPoint,
  entPos: NavPoint,
): readonly NavPoint[] => {
  const candidates: NavPoint[] = [];
  let last = hubPos;
  for (const pt of lane?.points ?? []) {
    const snapped = snapToWalkable(ctx, pt[0], pt[2], 2);
    if (!snapped) continue;
    const pos = roundNavPoint(snapped);
    if (Math.hypot(pos[0] - last[0], pos[2] - last[2]) < 0.5) continue;
    candidates.push(pos);
    last = pos;
  }
  const entDist = candidates.length > 0 ? Math.hypot(entPos[0] - last[0], entPos[2] - last[2]) : 1;
  if (entDist >= 0.5 || candidates.length === 0) {
    candidates.push(entPos);
  } else {
    candidates[candidates.length - 1] = entPos;
  }
  return candidates;
};

const furthestWalkableIndex = (
  ctx: WorldWalkContext,
  from: NavPoint,
  candidates: readonly NavPoint[],
  startIdx: number,
): number => {
  for (let i = candidates.length - 1; i >= startIdx; i -= 1) {
    const c = candidates[i]!;
    if (isWalkableLink(ctx, from[0], from[2], c[0], c[2])) return i;
  }
  return -1;
};

const findDetourMidpoint = (ctx: WorldWalkContext, a: NavPoint, b: NavPoint): NavPoint | null => {
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dz);
  if (len < 1e-3) return null;
  const [rx, rz] = [-dz / len, dx / len];
  for (const t of [0.5, 0.35, 0.65]) {
    const mx = a[0] + dx * t;
    const mz = a[2] + dz * t;
    for (const lat of [4, -4, 8, -8, 13, -13, 18, -18, 24, -24]) {
      const snapped = snapToWalkable(ctx, mx + rx * lat, mz + rz * lat, 2);
      if (!snapped) continue;
      if (
        isWalkableLink(ctx, a[0], a[2], snapped[0], snapped[2]) &&
        isWalkableLink(ctx, snapped[0], snapped[2], b[0], b[2])
      ) {
        return roundNavPoint(snapped);
      }
    }
  }
  return null;
};

const linkWithFallbackDetour = (
  ctx: WorldWalkContext,
  prefix: string,
  from: NavAnchor,
  ent: NavAnchor,
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): boolean => {
  if (isWalkableLink(ctx, from.position[0], from.position[2], ent.position[0], ent.position[2])) {
    graph.edges.push({
      from: from.id,
      to: ent.id,
      cost: round2(
        Math.hypot(ent.position[0] - from.position[0], ent.position[2] - from.position[2]),
      ),
      kind: 'road',
    });
    return true;
  }
  const mid = findDetourMidpoint(ctx, from.position, ent.position);
  if (!mid) return false;
  const midId = `${prefix}:detour`;
  graph.nodes.push({ id: midId, kind: 'junction', position: mid });
  graph.edges.push(
    {
      from: from.id,
      to: midId,
      cost: round2(Math.hypot(mid[0] - from.position[0], mid[2] - from.position[2])),
      kind: 'road',
    },
    {
      from: midId,
      to: ent.id,
      cost: round2(Math.hypot(ent.position[0] - mid[0], ent.position[2] - mid[2])),
      kind: 'road',
    },
  );
  return true;
};

interface LaneChainDraft {
  readonly nodes: WorldNavNode[];
  readonly edges: WorldNavEdge[];
  readonly anchors: NavAnchor[];
}

const tryLinkEntryWaypoint = (
  ctx: WorldWalkContext,
  lanePrefix: string,
  cur: NavAnchor,
  entryPt: NavPoint,
  draft: LaneChainDraft,
): NavAnchor | null => {
  const entryId = `${lanePrefix}:entry`;
  const entry: NavAnchor = { id: entryId, position: entryPt };
  if (!linkWithFallbackDetour(ctx, `${lanePrefix}:e`, cur, entry, draft)) return null;
  draft.nodes.push({ id: entryId, kind: 'junction', position: entryPt });
  draft.anchors.push(entry);
  return entry;
};

const stageVillageLaneChain = (
  ctx: WorldWalkContext,
  lanePrefix: string,
  hub: NavAnchor,
  ent: NavAnchor,
  candidates: readonly NavPoint[],
  draft: LaneChainDraft,
): boolean => {
  let cur = hub;
  let startIdx = 0;
  let step = 0;
  while (startIdx < candidates.length) {
    const nextIdx = furthestWalkableIndex(ctx, cur.position, candidates, startIdx);
    if (nextIdx < 0) {
      const entry =
        startIdx === 0 && candidates.length > 1
          ? tryLinkEntryWaypoint(ctx, lanePrefix, cur, candidates[0]!, draft)
          : null;
      if (entry) {
        cur = entry;
        startIdx = 1;
        continue;
      }
      return linkWithFallbackDetour(ctx, lanePrefix, cur, ent, draft);
    }
    const isEnd = nextIdx === candidates.length - 1;
    const nextPos = candidates[nextIdx]!;
    const nextId = isEnd ? ent.id : `${lanePrefix}:${step}`;
    if (!isEnd) {
      draft.nodes.push({ id: nextId, kind: 'junction', position: nextPos });
      draft.anchors.push({ id: nextId, position: nextPos });
    }
    draft.edges.push({
      from: cur.id,
      to: nextId,
      cost: round2(Math.hypot(nextPos[0] - cur.position[0], nextPos[2] - cur.position[2])),
      kind: 'road',
    });
    cur = { id: nextId, position: nextPos };
    startIdx = nextIdx + 1;
    step += 1;
  }
  return cur.id === ent.id;
};

const appendVillageLaneChain = (
  ctx: WorldWalkContext,
  lanePrefix: string,
  hub: NavAnchor,
  ent: NavAnchor,
  candidates: readonly NavPoint[],
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): boolean => {
  const draft: LaneChainDraft = { nodes: [], edges: [], anchors: [] };
  if (!stageVillageLaneChain(ctx, lanePrefix, hub, ent, candidates, draft)) return false;
  graph.nodes.push(...draft.nodes);
  graph.edges.push(...draft.edges);
  streetAnchors.push(...draft.anchors);
  return true;
};

const findWalkableAnchor = (
  ctx: WorldWalkContext,
  anchors: readonly NavAnchor[],
  target: NavPoint,
): NavAnchor | null => {
  let best: NavAnchor | null = null;
  let bestDist = Infinity;
  for (const a of anchors) {
    const d = Math.hypot(a.position[0] - target[0], a.position[2] - target[2]);
    if (d < bestDist && isWalkableLink(ctx, a.position[0], a.position[2], target[0], target[2])) {
      bestDist = d;
      best = a;
    }
  }
  return best;
};

const findNearestNavAnchor = (
  ctx: WorldWalkContext,
  anchors: readonly NavAnchor[],
  target: NavPoint,
): NavAnchor => findWalkableAnchor(ctx, anchors, target) ?? anchors[0]!;

const linkStreetLanePoints = (
  ctx: WorldWalkContext,
  settlementName: string,
  lane: VillageLane,
  startAnchor: NavAnchor,
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): void => {
  let prev = startAnchor;
  lane.points.forEach((pt, idx) => {
    const snapped = snapToWalkable(ctx, pt[0], pt[2], 4);
    if (!snapped) return;
    const pos = roundNavPoint(snapped);
    if (Math.hypot(pos[0] - prev.position[0], pos[2] - prev.position[2]) < 1.5) return;
    let from = prev;
    if (!isWalkableLink(ctx, from.position[0], from.position[2], pos[0], pos[2])) {
      const alt = findWalkableAnchor(ctx, streetAnchors, pos);
      if (alt) {
        from = alt;
      } else {
        const nid = `street:${settlementName}:${lane.id}:${idx}`;
        if (!linkWithFallbackDetour(ctx, nid, from, { id: nid, position: pos }, graph)) return;
        graph.nodes.push({ id: nid, kind: 'junction', position: pos });
        prev = { id: nid, position: pos };
        streetAnchors.push(prev);
        return;
      }
    }
    const nid = `street:${settlementName}:${lane.id}:${idx}`;
    graph.nodes.push({ id: nid, kind: 'junction', position: pos });
    graph.edges.push({
      from: from.id,
      to: nid,
      cost: round2(Math.hypot(pos[0] - from.position[0], pos[2] - from.position[2])),
      kind: 'road',
    });
    prev = { id: nid, position: pos };
    streetAnchors.push(prev);
  });
};

const tryAttachStreetLane = (
  ctx: WorldWalkContext,
  settlementName: string,
  lane: VillageLane,
  hub: NavAnchor,
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
  forceAttach: boolean,
): boolean => {
  const p0 = groundedPoint(ctx, lane.points[0]![0], lane.points[0]![2]);
  const pLast = groundedPoint(
    ctx,
    lane.points[lane.points.length - 1]![0],
    lane.points[lane.points.length - 1]![2],
  );
  const a0 = findWalkableAnchor(ctx, streetAnchors, p0);
  const a1 = a0 ? null : findWalkableAnchor(ctx, streetAnchors, pLast);
  if (!a0 && !a1 && !forceAttach) return false;
  const ordered = a1 ? { ...lane, points: [...lane.points].reverse() } : lane;
  linkStreetLanePoints(ctx, settlementName, ordered, a0 ?? a1 ?? hub, streetAnchors, graph);
  return true;
};

const appendStreetGraphLanes = (
  ctx: WorldWalkContext,
  s: WorldCompiledSettlement,
  hub: NavAnchor,
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): NavAnchor[] => {
  const streetAnchors: NavAnchor[] = [hub];
  const streetLanes = (s.village?.lanes ?? []).filter((l) => !l.targetAlias && l.points.length > 0);
  const done = new Set<string>();
  for (let pass = 0; pass < 3; pass += 1) {
    for (const lane of streetLanes) {
      if (
        !done.has(lane.id) &&
        tryAttachStreetLane(ctx, s.name, lane, hub, streetAnchors, graph, pass === 2)
      ) {
        done.add(lane.id);
      }
    }
  }
  return streetAnchors;
};

interface PendingEntrance {
  readonly alias: string;
  readonly ent: NavAnchor;
  readonly candidates: readonly NavPoint[];
}

const selectSpreadAnchors = (
  anchors: readonly NavAnchor[],
  target: NavPoint,
  limit: number,
  minSpacing: number,
): readonly NavAnchor[] => {
  const sorted = [...anchors].sort(
    (a, b) =>
      Math.hypot(a.position[0] - target[0], a.position[2] - target[2]) -
      Math.hypot(b.position[0] - target[0], b.position[2] - target[2]),
  );
  const picked: NavAnchor[] = [];
  for (const cand of sorted) {
    if (
      picked.some(
        (p) =>
          Math.hypot(p.position[0] - cand.position[0], p.position[2] - cand.position[2]) <
          minSpacing,
      )
    ) {
      continue;
    }
    picked.push(cand);
    if (picked.length >= limit) break;
  }
  return picked;
};

const linkPendingOne = (
  ctx: WorldWalkContext,
  settlementName: string,
  p: PendingEntrance,
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): boolean => {
  const target = p.candidates[0] ?? p.ent.position;
  for (const anchor of selectSpreadAnchors(streetAnchors, target, 16, 3.5)) {
    if (
      appendVillageLaneChain(
        ctx,
        `lane:${settlementName}:${p.alias}:r2`,
        anchor,
        p.ent,
        p.candidates,
        streetAnchors,
        graph,
      )
    ) {
      return true;
    }
  }
  return selectSpreadAnchors(streetAnchors, p.ent.position, 16, 3.5).some((a) =>
    linkWithFallbackDetour(ctx, `lane:${settlementName}:${p.alias}:d`, a, p.ent, graph),
  );
};

const retryPendingEntrances = (
  ctx: WorldWalkContext,
  settlementName: string,
  pending: readonly PendingEntrance[],
  streetAnchors: NavAnchor[],
  graph: { readonly nodes: WorldNavNode[]; readonly edges: WorldNavEdge[] },
): void => {
  for (const p of pending) {
    if (linkPendingOne(ctx, settlementName, p, streetAnchors, graph)) streetAnchors.push(p.ent);
  }
};

/** Appends street-graph junctions and door connector links for a declarative village. */
export const appendVillageNav = (
  ctx: WorldWalkContext,
  s: WorldCompiledSettlement,
  nodes: WorldNavNode[],
  edges: WorldNavEdge[],
): void => {
  if (!s.village) return;
  const hubId = `settlement:${s.name}`;
  const hubPos =
    nodes.find((n) => n.id === hubId)?.position ??
    snapToWalkable(ctx, s.village.plazaCenter[0], s.village.plazaCenter[1], 4) ??
    groundedPoint(ctx, s.village.plazaCenter[0], s.village.plazaCenter[1]);
  const lanesByAlias = new Map(
    s.village.lanes.filter((l) => l.targetAlias).map((l) => [l.targetAlias!, l]),
  );
  const graph = { nodes, edges };
  const streetAnchors = appendStreetGraphLanes(ctx, s, { id: hubId, position: hubPos }, graph);
  const pending: PendingEntrance[] = [];
  for (const p of s.placements) {
    const door = p.doorThreshold ?? [p.position[0], p.position[2]];
    const entId = `entrance:${s.name}:${p.alias}`;
    const entPos = roundNavPoint(
      snapToWalkable(ctx, door[0], door[1], 3) ?? groundedPoint(ctx, door[0], door[1]),
    );
    nodes.push({ id: entId, kind: 'junction', position: entPos });
    const entAnchor: NavAnchor = { id: entId, position: entPos };
    const lane = lanesByAlias.get(p.alias);
    const startPt = lane?.points[0]
      ? groundedPoint(ctx, lane.points[0][0], lane.points[0][2])
      : entPos;
    const anchor = findNearestNavAnchor(ctx, streetAnchors, startPt);
    const candidates = collectVillageLaneWaypoints(ctx, lane, anchor.position, entPos);
    if (
      appendVillageLaneChain(
        ctx,
        `lane:${s.name}:${p.alias}`,
        anchor,
        entAnchor,
        candidates,
        streetAnchors,
        graph,
      )
    ) {
      streetAnchors.push(entAnchor);
    } else {
      pending.push({ alias: p.alias, ent: entAnchor, candidates });
    }
  }
  retryPendingEntrances(ctx, s.name, pending, streetAnchors, graph);
};
