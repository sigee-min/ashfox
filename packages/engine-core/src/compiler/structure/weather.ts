import { createLazyValue } from '../../lazy';
import { hash3d } from '../../math/noise';
import {
  AIR_STATE,
  stateParts,
  toBlockState,
  type BlockState,
} from '../../project/structure/block';
import type { IntVec3, WeatheringRule } from '../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from './contract';
import {
  classifyFootprintCell,
  DIR_OFFSETS6,
  DIRS4,
  visitFootprintBoxes,
  visitRoomCorners,
  visitRoomInteriorBoxes,
  voxelAt,
} from './spatial';
import { AIR, defaultBlock, inheritableKeys, resolveGridState, type BlockCatalog } from './tiles';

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

type RemovalCells = number | ReadonlySet<number>;
const includesCell = (cells: RemovalCells, cell: number): boolean =>
  typeof cells === 'number' ? cell === cells : cells.has(cell);

class SupportTracker {
  private readonly forest: PathForest;
  private readonly ground: number;
  private readonly solid: Uint8Array;
  private readonly branches: Uint8Array;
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

// --- 3D prefix-sum weathering exclusions ---

interface WeatheringExclusions {
  readonly isRoomInterior: (x: number, y: number, z: number) => boolean;
  readonly blocksBreach: (x: number, y: number, z: number) => boolean;
  readonly blocksVinesOrRubble: (x: number, y: number, z: number) => boolean;
}

const ROOM_INTERIOR = 1;
const BREACH_PROTECTION = 2;
const PADDED_OPENING = 4;

const covIdx = (strideZ: number, strideY: number, x: number, y: number, z: number): number =>
  y * strideY + (z + 1) * strideZ + x + 1;

class Coverage {
  readonly strideZ: number;
  readonly strideY: number;
  private readonly deltas: Int32Array;
  readonly flags: Uint8Array;

  constructor(private readonly size: IntVec3) {
    const [w, h, d] = size;
    this.strideZ = w + 3;
    this.strideY = this.strideZ * (d + 3);
    const length = this.strideY * (h + 1);
    this.deltas = new Int32Array(length);
    this.flags = new Uint8Array(length);
  }

  readonly add = ([x0, y0, z0]: IntVec3, [x1, y1, z1]: IntVec3) => {
    const [w, h, d] = this.size;
    const [x, y, z] = [Math.max(-1, x0), Math.max(0, y0), Math.max(-1, z0)];
    const [dx, dy, dz] = [
      Math.min(w, x1) - x + 1,
      Math.min(h - 1, y1) - y + 1,
      Math.min(d, z1) - z + 1,
    ];
    if (dx <= 0 || dy <= 0 || dz <= 0) return;
    const start = covIdx(this.strideZ, this.strideY, x, y, z);
    const [yEnd, zEnd] = [dy * this.strideY, dz * this.strideZ];
    this.markRun(start, dx, 1);
    this.markRun(start + yEnd, dx, -1);
    this.markRun(start + zEnd, dx, -1);
    this.markRun(start + yEnd + zEnd, dx, 1);
  };

  private markRun(start: number, length: number, delta: number): void {
    this.deltas[start] = this.deltas[start]! + delta;
    this.deltas[start + length] = this.deltas[start + length]! - delta;
  }

  private integrate(stride: number, span: number): void {
    const block = stride * span;
    for (let start = 0; start < this.deltas.length; start += block)
      for (let i = start + stride; i < start + block; i += 1)
        this.deltas[i] = this.deltas[i]! + this.deltas[i - stride]!;
  }

  sealLayer(flag: number): void {
    const [, h, d] = this.size;
    this.integrate(1, this.strideZ);
    this.integrate(this.strideZ, d + 3);
    this.integrate(this.strideY, h + 1);
    for (let i = 0; i < this.deltas.length; i += 1)
      if (this.deltas[i]! > 0) this.flags[i] = this.flags[i]! | flag;
    this.deltas.fill(0);
  }
}

const addBreachProtection = (
  add: (from: IntVec3, to: IntVec3) => void,
  { from, to, shape }: StructureRoomMeta,
  h: number,
): void => {
  const room = { from, to, shape };
  visitFootprintBoxes(room, ([x, y, z], [ex, ey, ez]) => {
    add([x, 0, z], [ex, y, ez]);
    add([x, ey, z], [ex, h - 1, ez]);
  });
  visitRoomCorners(room, (x, z) => {
    for (let dx = -1; dx <= 1; dx++)
      for (let dz = -1; dz <= 1; dz++) {
        if (shape !== 'octagon' && dx !== 0 && dz !== 0) continue;
        if (classifyFootprintCell(x + dx, z + dz, from, to, shape) === 'perimeter')
          add([x + dx, from[1] + 1, z + dz], [x + dx, to[1] - 1, z + dz]);
      }
  });
};

const buildWeatheringExclusions = (
  size: IntVec3,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  openings: readonly StructureOpeningMeta[] | undefined,
): WeatheringExclusions => {
  const [w, h, d] = size;
  if (rooms.size === 0 && !openings?.length) {
    const empty = () => false;
    return { isRoomInterior: empty, blocksBreach: empty, blocksVinesOrRubble: empty };
  }
  const coverage = new Coverage(size);
  if (rooms.size > 0) {
    for (const room of rooms.values()) visitRoomInteriorBoxes(room, [-1, d], coverage.add);
    coverage.sealLayer(ROOM_INTERIOR);
    for (const room of rooms.values()) addBreachProtection(coverage.add, room, h);
    coverage.sealLayer(BREACH_PROTECTION);
  }
  if (openings?.length) {
    for (const { from, to } of openings)
      coverage.add([from[0] - 1, from[1] - 1, from[2] - 1], [to[0] + 1, to[1] + 1, to[2] + 1]);
    coverage.sealLayer(PADDED_OPENING);
  }
  const { flags, strideZ, strideY } = coverage;
  const has = (x: number, y: number, z: number, flag: number): boolean =>
    x >= -1 &&
    x <= w &&
    y >= 0 &&
    y < h &&
    z >= -1 &&
    z <= d &&
    (flags[covIdx(strideZ, strideY, x, y, z)]! & flag) !== 0;
  return {
    isRoomInterior: (x, y, z) => has(x, y, z, ROOM_INTERIOR),
    blocksBreach: (x, y, z) => has(x, y, z, BREACH_PROTECTION | PADDED_OPENING),
    blocksVinesOrRubble: (x, y, z) => has(x, y, z, ROOM_INTERIOR | PADDED_OPENING),
  };
};

// --- Weathering context & helpers ---

interface WeatheringContext {
  readonly blocks: BlockCatalog;
  readonly groundY: number;
  readonly seed: number;
  readonly size: IntVec3;
  readonly voxels: Int32Array;
  readonly states: readonly BlockState[];
  readonly rooms: ReadonlyMap<string, StructureRoomMeta>;
  readonly chimneyTops: readonly IntVec3[];
  readonly openings?: readonly StructureOpeningMeta[];
  readonly protectedAir?: Uint8Array;
  readonly customTags?: readonly (string | null)[];
  readonly ownerPath: string;
  readonly resolve: (
    keyOrState: string,
    ownerPath: string,
    pos: IntVec3,
  ) => { readonly state: BlockState; readonly assetAlias: string | null };
  readonly isEmptyWrite: (state: BlockState) => boolean;
  readonly put: (
    x: number,
    y: number,
    z: number,
    state: BlockState,
    assetAlias: string | null,
  ) => void;
  readonly recordBreach?: (x: number, y: number, z: number) => void;
}

interface IndexedWeatheringContext extends WeatheringContext {
  readonly exclusions: () => WeatheringExclusions;
}

type CanRemove = (cells: RemovalCells) => boolean;
const cellIndex = ([w, , d]: IntVec3, x: number, y: number, z: number): number =>
  (y * d + z) * w + x;
const isCustomTagged = (ctx: WeatheringContext, x: number, y: number, z: number): boolean =>
  (ctx.customTags?.[cellIndex(ctx.size, x, y, z)] ?? null) !== null;
const isProtectedAir = (ctx: WeatheringContext, x: number, y: number, z: number): boolean =>
  (ctx.protectedAir?.[cellIndex(ctx.size, x, y, z)] ?? 0) !== 0;
const hasExposedCardinal = (ctx: WeatheringContext, x: number, y: number, z: number): boolean =>
  DIRS4.some(([dx, dz]) => voxelAt(ctx, x + dx, y, z + dz) <= 0);
const hasAdjacentSolid = (ctx: WeatheringContext, x: number, y: number, z: number): boolean =>
  DIR_OFFSETS6.some(([dx, dy, dz]) => voxelAt(ctx, x + dx, y + dy, z + dz) > 0);

const matchesOptionalTarget = (
  blocks: BlockCatalog,
  actualState: BlockState,
  targetState: BlockState | null,
  tag: 'rustable' | 'breachable' | 'shatterable',
): boolean =>
  targetState !== null
    ? actualState.block === targetState.block
    : (blocks.get(actualState.block)?.value.tags.includes(tag) ?? false);

const compatibleKeys = (
  blocks: BlockCatalog,
  actual: ReturnType<typeof stateParts>,
  name: string,
): readonly string[] => {
  if (actual.name === name) return Object.keys(actual.properties);
  const source = resolveGridState(blocks, { block: actual.name }).descriptor;
  const dest = resolveGridState(blocks, { block: name }).descriptor;
  if (source.shape !== dest.shape) return [];
  const allowed = inheritableKeys(dest);
  return inheritableKeys(source).filter((key) => allowed.includes(key));
};

const replaceWithPreservedProps = (
  blocks: BlockCatalog,
  actualState: BlockState,
  intoState: BlockState,
): BlockState => {
  const into = stateParts(intoState);
  if (into.name === AIR) return intoState;
  const actual = stateParts(actualState);
  if (!Object.keys(actual.properties).length) return intoState;
  const properties: Record<string, string> = { ...into.properties };
  for (const key of compatibleKeys(blocks, actual, into.name)) {
    const value = actual.properties[key];
    if (value !== undefined) properties[key] ??= value;
  }
  return toBlockState({ name: into.name, properties }, intoState.sourceNamespace);
};

const findExteriorOutward = (
  ctx: IndexedWeatheringContext,
  x: number,
  y: number,
  z: number,
  purpose: 'growth' | 'exposure',
): readonly [number, number] | null => {
  for (const [dx, dz] of DIRS4) {
    const [nx, nz] = [x + dx, z + dz];
    if (purpose === 'growth' && (nx < 0 || nz < 0 || nx >= ctx.size[0] || nz >= ctx.size[2]))
      continue;
    if (voxelAt(ctx, nx, y, nz) <= 0 && !ctx.exclusions().isRoomInterior(nx, y, nz))
      return [dx, dz];
  }
  return null;
};

const scanCells = (
  [w, , d]: IntVec3,
  yMin: number,
  yMax: number,
  stepXZ: number,
  stepY: number,
  fn: (x: number, y: number, z: number) => void,
): void => {
  const pad = stepXZ > 1 ? 1 : 0;
  for (let y = yMax; y >= yMin; y -= stepY)
    for (let z = pad; z < d - pad; z += stepXZ)
      for (let x = pad; x < w - pad; x += stepXZ) fn(x, y, z);
};

const runRemovalSteps = <T>(
  ctx: IndexedWeatheringContext,
  steps: readonly T[],
  footprints: (first: number) => readonly (number | readonly number[])[],
  visit: (tracked: IndexedWeatheringContext, at: T, canRemove: CanRemove) => void,
): void => {
  let support: SupportTracker | null = null;
  const tracked: IndexedWeatheringContext = {
    ...ctx,
    put: (x, y, z, state, assetAlias) => {
      ctx.put(x, y, z, state, assetAlias);
      support?.sync(cellIndex(ctx.size, x, y, z));
    },
  };
  let step = 0;
  const canRemove: CanRemove = (cells) => {
    support ??= new SupportTracker(ctx, footprints(step), step);
    return support.canRemove(step, cells);
  };
  steps.forEach((at, index) => {
    step = index;
    visit(tracked, at, canRemove);
    support?.settle(step);
  });
};

// --- Weathering rule implementations ---

const tryMossCell = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
  worldY: number,
  targetBlock: string,
  intoKey: string,
  prob: number,
): void => {
  const v = ctx.voxels[cellIndex(ctx.size, x, y, z)]!;
  if (v <= 0 || isCustomTagged(ctx, x, y, z) || ctx.states[v]!.block !== targetBlock) return;
  if (hash3d(x, worldY, z, ctx.seed + 11) >= prob) return;
  const into = ctx.resolve(intoKey, ctx.ownerPath, [x, worldY, z]);
  ctx.put(
    x,
    y,
    z,
    replaceWithPreservedProps(ctx.blocks, ctx.states[v]!, into.state),
    into.assetAlias,
  );
};

const applyGroundMoss = (
  ctx: WeatheringContext,
  rule: Extract<WeatheringRule, { kind: 'ground_moss' }>,
): void => {
  const [w, h, d] = ctx.size;
  const target = ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state;
  ctx.resolve(rule.into, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  const maxY = Math.min(h - 1, ctx.groundY + rule.height);
  for (let y = ctx.groundY; y <= maxY; y += 1) {
    const prob = rule.rate * (1 - (y - ctx.groundY) / (rule.height + 1));
    const worldY = y - ctx.groundY;
    for (let z = 0; z < d; z += 1)
      for (let x = 0; x < w; x += 1)
        tryMossCell(ctx, x, y, z, worldY, target.block, rule.into, prob);
  }
};

const applyCornerQuoin = (
  ctx: WeatheringContext,
  rule: Extract<WeatheringRule, { kind: 'corner_quoin' }>,
): void => {
  const target = ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state;
  ctx.resolve(rule.corners, ctx.ownerPath, [0, 0, 0]);
  for (const room of ctx.rooms.values()) {
    visitRoomCorners(room, (cx, cz) => {
      for (let y = room.from[1]; y <= room.to[1]; y += 2) {
        const v = ctx.voxels[cellIndex(ctx.size, cx, y, cz)]!;
        if (v <= 0 || isCustomTagged(ctx, cx, y, cz) || ctx.states[v]!.block !== target.block)
          continue;
        const rep = ctx.resolve(rule.corners, ctx.ownerPath, [cx, y, cz]);
        ctx.put(cx, y, cz, rep.state, rep.assetAlias);
      }
    });
  }
};

const trySootCell = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
  rate: number,
): void => {
  const [w, h, d] = ctx.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return;
  const v = ctx.voxels[cellIndex(ctx.size, x, y, z)]!;
  if (v <= 0 || isCustomTagged(ctx, x, y, z)) return;
  if (!ctx.blocks.get(ctx.states[v]!.block)?.value.tags.includes('sootable')) return;
  if (hash3d(x, y, z, ctx.seed + 37) < rate)
    ctx.put(x, y, z, defaultBlock(ctx.blocks, 'soot'), null);
};

const applyChimneySoot = (
  ctx: WeatheringContext,
  rule: Extract<WeatheringRule, { kind: 'chimney_soot' }>,
): void => {
  if (rule.rate === 0) return;
  for (const [tx, ty, tz] of ctx.chimneyTops)
    for (let dy = -rule.radius; dy <= 1; dy += 1)
      for (let dz = -rule.radius; dz <= rule.radius; dz += 1)
        for (let dx = -rule.radius; dx <= rule.radius; dx += 1)
          trySootCell(ctx, tx + dx, ty + dy, tz + dz, rule.rate);
};

const dripRustDown = (
  ctx: WeatheringContext,
  x: number,
  startY: number,
  z: number,
  targetState: BlockState | null,
  intoKey: string,
  len: number,
): void => {
  for (let dy = 0; dy < len && startY - dy >= 1; dy += 1) {
    const cy = startY - dy;
    const cv = voxelAt(ctx, x, cy, z);
    if (cv <= 0 || isCustomTagged(ctx, x, cy, z) || !hasExposedCardinal(ctx, x, cy, z)) break;
    const curState = ctx.states[cv]!;
    if (!matchesOptionalTarget(ctx.blocks, curState, targetState, 'rustable')) break;
    const res = ctx.resolve(intoKey, ctx.ownerPath, [x, cy, z]);
    ctx.put(x, cy, z, replaceWithPreservedProps(ctx.blocks, curState, res.state), res.assetAlias);
  }
};

const applyRustColumn = (
  ctx: WeatheringContext,
  x: number,
  z: number,
  targetState: BlockState | null,
  intoKey: string,
  rule: Extract<WeatheringRule, { kind: 'rust_streak' }>,
): void => {
  for (let y = ctx.size[1] - 1; y >= 1; y -= 1) {
    const v = voxelAt(ctx, x, y, z);
    if (v <= 0 || isCustomTagged(ctx, x, y, z) || !hasExposedCardinal(ctx, x, y, z)) continue;
    if (!matchesOptionalTarget(ctx.blocks, ctx.states[v]!, targetState, 'rustable')) continue;
    const above = voxelAt(ctx, x, y + 1, z);
    const chance = above <= 0 || above !== v ? rule.rate : rule.rate * 0.35;
    if (hash3d(x, y, z, ctx.seed + 53) < chance)
      dripRustDown(
        ctx,
        x,
        y,
        z,
        targetState,
        intoKey,
        1 + Math.floor(hash3d(x, y, z, ctx.seed + 59) * rule.length),
      );
  }
};

const applyRustStreak = (
  ctx: WeatheringContext,
  rule: Extract<WeatheringRule, { kind: 'rust_streak' }>,
): void => {
  const [w, , d] = ctx.size;
  const targetState = rule.target ? ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state : null;
  const intoKey = rule.into ?? defaultBlock(ctx.blocks, 'patina').block;
  ctx.resolve(intoKey, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  for (let z = 0; z < d; z += 1)
    for (let x = 0; x < w; x += 1) applyRustColumn(ctx, x, z, targetState, intoKey, rule);
};

const placeBreachRubble = (
  ctx: IndexedWeatheringContext,
  bx: number,
  bz: number,
  outDir: readonly [number, number],
  rubbleKey: string | undefined,
): void => {
  const [w, , d] = ctx.size;
  const [rx, rz] = [bx + outDir[0], bz + outDir[1]];
  if (rx < 0 || rx >= w || rz < 0 || rz >= d || ctx.exclusions().blocksVinesOrRubble(rx, 1, rz))
    return;
  if (voxelAt(ctx, rx, 0, rz) <= 0) {
    if (hasAdjacentSolid(ctx, rx, 0, rz) && !isProtectedAir(ctx, rx, 0, rz))
      ctx.put(rx, 0, rz, defaultBlock(ctx.blocks, 'rubble_base'), null);
    return;
  }
  if (voxelAt(ctx, rx, 1, rz) <= 0 && !isProtectedAir(ctx, rx, 1, rz)) {
    const res = rubbleKey
      ? ctx.resolve(rubbleKey, ctx.ownerPath, [rx, 1, rz])
      : {
          state: { ...defaultBlock(ctx.blocks, 'rubble'), properties: { type: 'bottom' } },
          assetAlias: null,
        };
    ctx.put(rx, 1, rz, res.state, res.assetAlias);
  }
};

type WallBreachRule = Extract<WeatheringRule, { kind: 'wall_breach' }>;
type ShatteredGlassRule = Extract<WeatheringRule, { kind: 'shattered_glass' }>;

const canBreachCell = (
  ctx: IndexedWeatheringContext,
  x: number,
  y: number,
  z: number,
  targetState: BlockState | null,
): boolean => {
  const [w, h, d] = ctx.size;
  if (x < 0 || x >= w || y < 1 || y >= h - 1 || z < 0 || z >= d) return false;
  const v = voxelAt(ctx, x, y, z);
  return (
    v > 0 &&
    !isCustomTagged(ctx, x, y, z) &&
    !ctx.exclusions().blocksBreach(x, y, z) &&
    matchesOptionalTarget(ctx.blocks, ctx.states[v]!, targetState, 'breachable')
  );
};

const breachPatchCells = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
  spanX: boolean,
  rule: WallBreachRule,
): readonly IntVec3[] => {
  const bw = 1 + Math.floor(hash3d(x, y, z, ctx.seed + 67) * rule.maxWidth);
  const bh = 1 + Math.floor(hash3d(x, y, z, ctx.seed + 71) * rule.height);
  const cells: IntVec3[] = [];
  for (let dy = 0; dy < bh; dy += 1)
    for (let du = 0; du < bw; du += 1)
      cells.push(spanX ? [x + du, y + dy, z] : [x, y + dy, z + du]);
  return cells;
};

const breachFootprint = (
  ctx: WeatheringContext,
  [x, y, z]: IntVec3,
  rule: WallBreachRule,
): readonly number[] => {
  const [w, h, d] = ctx.size;
  const footprint = new Set<number>();
  for (const spanX of [true, false]) {
    const cells = breachPatchCells(ctx, x, y, z, spanX, rule);
    if (cells.some(([cx, cy, cz]) => cx >= w || cy >= h || cz >= d)) continue;
    for (const [cx, cy, cz] of cells) footprint.add(cellIndex(ctx.size, cx, cy, cz));
  }
  return [...footprint];
};

const tryCarveBreachPatch = (
  ctx: IndexedWeatheringContext,
  x: number,
  y: number,
  z: number,
  targetState: BlockState | null,
  rule: WallBreachRule,
  canRemove: CanRemove,
): void => {
  if (!canBreachCell(ctx, x, y, z, targetState)) return;
  const outDir = findExteriorOutward(ctx, x, y, z, 'exposure');
  if (!outDir) return;
  const cells = breachPatchCells(ctx, x, y, z, outDir[0] === 0, rule);
  if (!cells.every(([cx, cy, cz]) => canBreachCell(ctx, cx, cy, cz, targetState))) return;
  if (!canRemove(new Set(cells.map(([cx, cy, cz]) => cellIndex(ctx.size, cx, cy, cz))))) return;
  for (const [cx, cy, cz] of cells) {
    ctx.put(cx, cy, cz, AIR_STATE, null);
    ctx.recordBreach?.(cx, cy, cz);
  }
  placeBreachRubble(ctx, x, z, outDir, rule.rubble);
};

const applyWallBreach = (ctx: IndexedWeatheringContext, rule: WallBreachRule): void => {
  const targetState = rule.target ? ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state : null;
  if (rule.rubble) ctx.resolve(rule.rubble, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  const steps: IntVec3[] = [];
  scanCells(ctx.size, 1, ctx.size[1] - 2, 2, 2, (x, y, z) => {
    if (hash3d(x, y, z, ctx.seed + 61) >= rule.rate * 0.35) return;
    if ((y !== 1 || voxelAt(ctx, x, y, z) > 0) && !canBreachCell(ctx, x, y, z, targetState)) return;
    steps.push([x, y, z]);
  });
  const footprints = (first: number): readonly (readonly number[])[] => {
    const patches: (readonly number[])[] = [];
    for (let i = first; i < steps.length; i += 1)
      patches[i] = breachFootprint(ctx, steps[i]!, rule);
    return patches;
  };
  runRemovalSteps(ctx, steps, footprints, (tracked, [x, y, z], canRemove) =>
    tryCarveBreachPatch(tracked, x, y, z, targetState, rule, canRemove),
  );
};

const canShatterCell = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
  targetState: BlockState | null,
): boolean => {
  const v = voxelAt(ctx, x, y, z);
  return (
    v > 0 &&
    !isCustomTagged(ctx, x, y, z) &&
    matchesOptionalTarget(ctx.blocks, ctx.states[v]!, targetState, 'shatterable')
  );
};

const stepShatterCell = (
  ctx: IndexedWeatheringContext,
  cell: number,
  targetState: BlockState | null,
  rule: ShatteredGlassRule,
  canRemove: CanRemove,
): void => {
  const [w, , d] = ctx.size;
  const [x, y, z] = [cell % w, Math.floor(cell / (w * d)), Math.floor(cell / w) % d];
  if (!canShatterCell(ctx, x, y, z, targetState)) return;
  const breaks = hash3d(x, y, z, ctx.seed + 73) < rule.rate * 0.7;
  if (!breaks || !canRemove(cell)) {
    if (!rule.shard) return;
    const res = ctx.resolve(rule.shard, ctx.ownerPath, [x, y, z]);
    if (!ctx.isEmptyWrite(res.state)) {
      const current = ctx.states[voxelAt(ctx, x, y, z)]!;
      ctx.put(x, y, z, replaceWithPreservedProps(ctx.blocks, current, res.state), res.assetAlias);
      return;
    }
    if (breaks || !canRemove(cell)) return;
  }
  ctx.put(x, y, z, AIR_STATE, null);
  ctx.recordBreach?.(x, y, z);
  const outDir = findExteriorOutward(ctx, x, y, z, 'exposure');
  if (outDir && rule.shard) placeBreachRubble(ctx, x, z, outDir, rule.shard);
};

const applyShatteredGlass = (ctx: IndexedWeatheringContext, rule: ShatteredGlassRule): void => {
  const targetState = rule.target ? ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state : null;
  if (rule.shard) ctx.resolve(rule.shard, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  const steps: number[] = [];
  scanCells(ctx.size, 1, ctx.size[1] - 2, 1, 1, (x, y, z) => {
    if (hash3d(x, y, z, ctx.seed + 73) >= rule.rate) return;
    if ((y !== 1 || voxelAt(ctx, x, y, z) > 0) && !canShatterCell(ctx, x, y, z, targetState))
      return;
    steps.push(cellIndex(ctx.size, x, y, z));
  });
  runRemovalSteps(
    ctx,
    steps,
    () => steps,
    (tracked, cell, canRemove) => stepShatterCell(tracked, cell, targetState, rule, canRemove),
  );
};

const growVineStrand = (
  ctx: IndexedWeatheringContext,
  vx: number,
  startY: number,
  vz: number,
  intoKey: string | undefined,
  maxLen: number,
): void => {
  for (let dy = 0; dy < maxLen && startY - dy >= 1; dy += 1) {
    const cy = startY - dy;
    if (
      voxelAt(ctx, vx, cy, vz) > 0 ||
      isProtectedAir(ctx, vx, cy, vz) ||
      ctx.exclusions().blocksVinesOrRubble(vx, cy, vz) ||
      !hasAdjacentSolid(ctx, vx, cy, vz)
    )
      break;
    const res = intoKey
      ? ctx.resolve(intoKey, ctx.ownerPath, [vx, cy, vz])
      : {
          state: { ...defaultBlock(ctx.blocks, 'overgrowth'), properties: { persistent: 'true' } },
          assetAlias: null,
        };
    ctx.put(vx, cy, vz, res.state, res.assetAlias);
  }
};

const applyVineOvergrowth = (
  ctx: IndexedWeatheringContext,
  rule: Extract<WeatheringRule, { kind: 'vine_overgrowth' }>,
): void => {
  const targetState = rule.target ? ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state : null;
  if (rule.into) ctx.resolve(rule.into, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  scanCells(ctx.size, 2, ctx.size[1] - 2, 1, 1, (x, y, z) => {
    const v = voxelAt(ctx, x, y, z);
    if (v <= 0 || isCustomTagged(ctx, x, y, z)) return;
    if (!matchesOptionalTarget(ctx.blocks, ctx.states[v]!, targetState, 'breachable')) return;
    if (hash3d(x, y, z, ctx.seed + 83) >= rule.rate * 0.45) return;
    const outDir = findExteriorOutward(ctx, x, y, z, 'growth');
    if (outDir)
      growVineStrand(
        ctx,
        x + outDir[0],
        y,
        z + outDir[1],
        rule.into,
        1 + Math.floor(hash3d(x, y, z, ctx.seed + 89) * rule.height),
      );
  });
};

export const applyWeatheringRules = (
  ctx: WeatheringContext,
  rules: readonly WeatheringRule[],
): void => {
  const indexed: IndexedWeatheringContext = {
    ...ctx,
    exclusions: createLazyValue(() => buildWeatheringExclusions(ctx.size, ctx.rooms, ctx.openings)),
  };
  for (const rule of rules) {
    if (rule.kind === 'ground_moss') applyGroundMoss(ctx, rule);
    else if (rule.kind === 'corner_quoin') applyCornerQuoin(ctx, rule);
    else if (rule.kind === 'chimney_soot') applyChimneySoot(ctx, rule);
    else if (rule.kind === 'rust_streak') applyRustStreak(ctx, rule);
    else if (rule.kind === 'wall_breach') applyWallBreach(indexed, rule);
    else if (rule.kind === 'shattered_glass') applyShatteredGlass(indexed, rule);
    else applyVineOvergrowth(indexed, rule);
  }
};
