import { readCell, solidColumns, type BrickField } from '../bricks';
import { createLazyValue } from '../../../lazy';
import { hash3d } from '../../../math/noise';
import {
  AIR_STATE,
  stateParts,
  toBlockState,
  type BlockState,
} from '../../../project/structure/block';
import type { IntVec3, WeatheringRule } from '../../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { DIR_OFFSETS6, DIRS4, visitRoomCorners, voxelAt } from '../spatial';
import { defaultBlock, inheritableKeys, resolveGridState, type BlockCatalog } from '../tiles';
import { buildWeatheringExclusions, type WeatheringExclusions } from './exclusions';
import { SupportTracker, type RemovalCells } from './support';

// --- Weathering context & helpers ---

interface WeatheringContext {
  readonly blocks: BlockCatalog;
  readonly groundY: number;
  readonly seed: number;
  readonly size: IntVec3;
  readonly voxels: BrickField;
  readonly states: readonly BlockState[];
  readonly rooms: ReadonlyMap<string, StructureRoomMeta>;
  readonly chimneyTops: readonly IntVec3[];
  readonly openings?: readonly StructureOpeningMeta[];
  readonly protectedAir: BrickField;
  readonly customTags: ReadonlyMap<number, string>;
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
  ctx.customTags.has(cellIndex(ctx.size, x, y, z));
const isProtectedAir = (ctx: WeatheringContext, x: number, y: number, z: number): boolean =>
  (readCell(ctx.protectedAir, cellIndex(ctx.size, x, y, z)) ?? 0) !== 0;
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
  if (into.name === AIR_STATE.block) return intoState;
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
  const v = readCell(ctx.voxels, cellIndex(ctx.size, x, y, z));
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
        const v = readCell(ctx.voxels, cellIndex(ctx.size, cx, y, cz));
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
  const v = readCell(ctx.voxels, cellIndex(ctx.size, x, y, z));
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
  low: number,
  high: number,
  x: number,
  z: number,
  targetState: BlockState | null,
  intoKey: string,
  rule: Extract<WeatheringRule, { kind: 'rust_streak' }>,
): void => {
  for (let y = high - 1; y >= Math.max(1, low); y -= 1) {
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
  const [w] = ctx.size;
  const targetState = rule.target ? ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state : null;
  const intoKey = rule.into ?? defaultBlock(ctx.blocks, 'patina').block;
  ctx.resolve(intoKey, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  const columns = solidColumns(ctx.voxels);
  for (const col of [...columns.keys()].sort((a, b) => a - b))
    for (const { low, high } of columns.get(col)!.reverse())
      applyRustColumn(ctx, low, high, col % w, Math.floor(col / w), targetState, intoKey, rule);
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
