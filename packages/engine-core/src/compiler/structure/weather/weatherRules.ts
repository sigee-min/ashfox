import type { IntVec3, WeatheringRule } from '../../../project/structure/contract';
import { voxelAt } from '../gridQuery';
import { SupportTracker, type RemovalCells } from './support';
import {
  findExteriorOutward,
  hasAdjacentSolid,
  hasExposedCardinal,
  isCustomTagged,
  isProtectedAir,
  matchesOptionalTarget,
  replaceWithPreservedProps,
  scanCells,
  seededNoise,
  type IndexedWeatheringContext,
  type WeatheringContext,
} from './weatherCtx';

type ExtraWeatheringRule = Extract<
  WeatheringRule,
  { kind: 'rust_streak' | 'wall_breach' | 'shattered_glass' | 'vine_overgrowth' }
>;
type WallBreachRule = Extract<ExtraWeatheringRule, { kind: 'wall_breach' }>;
type ShatteredGlassRule = Extract<ExtraWeatheringRule, { kind: 'shattered_glass' }>;

type CanRemove = (cells: RemovalCells) => boolean;

const cellIndex = ([w, , d]: IntVec3, x: number, y: number, z: number): number =>
  (y * d + z) * w + x;

type Footprints = readonly (number | readonly number[])[];

export const removalSchedules = {
  glass: (): number[] => [],
  track: (ctx: IndexedWeatheringContext, footprints: Footprints, first: number) =>
    new SupportTracker(ctx, footprints, first),
};

/**
 * Visits removal steps in order, sharing one support tracker between their connectivity checks. The
 * tracker is built by the first check, from the grid and steps left at that point, so a rule that
 * never checks connectivity never pays for it. Glass steps are their own footprints.
 */
const runRemovalSteps = <T>(
  ctx: IndexedWeatheringContext,
  steps: readonly T[],
  footprints: (first: number) => Footprints,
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
    support ??= removalSchedules.track(ctx, footprints(step), step);
    return support.canRemove(step, cells);
  };
  steps.forEach((at, index) => {
    step = index;
    visit(tracked, at, canRemove);
    support?.settle(step);
  });
};

/** Rubble can fill an empty `y = 1` cell before its turn, so those cells stay eligible. */
const mayHoldRubble = (ctx: WeatheringContext, x: number, y: number, z: number): boolean =>
  y === 1 && voxelAt(ctx, x, y, z) <= 0;

const RUSTABLE_TOKENS =
  'iron_block,copper,concrete,smooth_stone,deepslate,stone_bricks,bricks,terracotta,quartz,andesite'.split(
    ',',
  );

const EXCLUDED_WALL_TOKENS =
  'door,bars,glass,stair,slab,lantern,torch,fence,wall,ladder,chest,bed,furnace,pressure_plate,carpet'.split(
    ',',
  );

const isRustableBlockName = (name: string): boolean =>
  !EXCLUDED_WALL_TOKENS.some((t) => name.includes(t)) &&
  RUSTABLE_TOKENS.some((t) => name.includes(t));

const isBreachableWallName = (name: string): boolean =>
  !EXCLUDED_WALL_TOKENS.some((t) => name.includes(t)) && !name.includes('leaves');

const isGlassName = (name: string): boolean => name.includes('glass');

const dripRustDown = (
  ctx: WeatheringContext,
  x: number,
  startY: number,
  z: number,
  targetState: string | null,
  intoKey: string,
  len: number,
): void => {
  for (let dy = 0; dy < len && startY - dy >= 1; dy += 1) {
    const cy = startY - dy;
    const cv = voxelAt(ctx, x, cy, z);
    if (cv <= 0 || isCustomTagged(ctx, x, cy, z) || !hasExposedCardinal(ctx, x, cy, z)) break;
    const curState = ctx.states[cv]!;
    if (!matchesOptionalTarget(curState, targetState, isRustableBlockName)) break;
    const resolved = ctx.resolve(intoKey, ctx.ownerPath, [x, cy, z]);
    ctx.put(x, cy, z, replaceWithPreservedProps(curState, resolved.state), resolved.assetAlias);
  }
};

const applyRustColumn = (
  ctx: WeatheringContext,
  x: number,
  z: number,
  targetState: string | null,
  intoKey: string,
  rule: Extract<ExtraWeatheringRule, { kind: 'rust_streak' }>,
): void => {
  const [, h] = ctx.size;
  for (let y = h - 1; y >= 1; y -= 1) {
    const v = voxelAt(ctx, x, y, z);
    if (v <= 0 || isCustomTagged(ctx, x, y, z) || !hasExposedCardinal(ctx, x, y, z)) continue;
    if (!matchesOptionalTarget(ctx.states[v]!, targetState, isRustableBlockName)) continue;
    const above = voxelAt(ctx, x, y + 1, z);
    const triggerChance = above <= 0 || above !== v ? rule.rate : rule.rate * 0.35;
    if (seededNoise(ctx.seed + 53, x, y, z) >= triggerChance) continue;
    const len = 1 + Math.floor(seededNoise(ctx.seed + 59, x, y, z) * rule.length);
    dripRustDown(ctx, x, y, z, targetState, intoKey, len);
  }
};

const applyRustStreak = (
  ctx: WeatheringContext,
  rule: Extract<ExtraWeatheringRule, { kind: 'rust_streak' }>,
): void => {
  const [w, , d] = ctx.size;
  const targetState = rule.target ? ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state : null;
  const intoKey = rule.into ?? 'minecraft:exposed_copper';
  ctx.resolve(intoKey, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) applyRustColumn(ctx, x, z, targetState, intoKey, rule);
  }
};

const canBreachCell = (
  ctx: IndexedWeatheringContext,
  x: number,
  y: number,
  z: number,
  targetState: string | null,
): boolean => {
  const [w, h, d] = ctx.size;
  if (x < 0 || x >= w || y < 1 || y >= h - 1 || z < 0 || z >= d) return false;
  const v = voxelAt(ctx, x, y, z);
  if (v <= 0 || isCustomTagged(ctx, x, y, z)) return false;
  if (ctx.exclusions().blocksBreach(x, y, z)) return false;
  return matchesOptionalTarget(ctx.states[v]!, targetState, isBreachableWallName);
};

const placeBreachRubble = (
  ctx: IndexedWeatheringContext,
  bx: number,
  bz: number,
  outDir: readonly [number, number],
  rubbleKey: string,
): void => {
  const [w, , d] = ctx.size;
  const rx = bx + outDir[0];
  const rz = bz + outDir[1];
  if (rx < 0 || rx >= w || rz < 0 || rz >= d) return;
  if (ctx.exclusions().blocksVinesOrRubble(rx, 1, rz)) return;
  if (voxelAt(ctx, rx, 0, rz) <= 0) {
    if (hasAdjacentSolid(ctx, rx, 0, rz) && !isProtectedAir(ctx, rx, 0, rz)) {
      const res = ctx.resolve('minecraft:cobblestone', ctx.ownerPath, [rx, 0, rz]);
      ctx.put(rx, 0, rz, res.state, res.assetAlias);
    }
    return;
  }
  if (voxelAt(ctx, rx, 1, rz) <= 0 && !isProtectedAir(ctx, rx, 1, rz)) {
    const res = ctx.resolve(rubbleKey, ctx.ownerPath, [rx, 1, rz]);
    ctx.put(rx, 1, rz, res.state, res.assetAlias);
  }
};

const breachPatchCells = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
  spanX: boolean,
  rule: WallBreachRule,
): readonly IntVec3[] => {
  const bw = 1 + Math.floor(seededNoise(ctx.seed + 67, x, y, z) * rule.maxWidth);
  const bh = 1 + Math.floor(seededNoise(ctx.seed + 71, x, y, z) * rule.height);
  const cells: IntVec3[] = [];
  for (let dy = 0; dy < bh; dy += 1) {
    for (let du = 0; du < bw; du += 1) {
      cells.push(spanX ? [x + du, y + dy, z] : [x, y + dy, z + du]);
    }
  }
  return cells;
};

/** Union of both patch orientations; a patch that leaves the grid is never carved. */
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
  targetState: string | null,
  rubbleKey: string,
  rule: WallBreachRule,
  canRemove: CanRemove,
): void => {
  const outDir = findExteriorOutward(ctx, x, y, z, 'exposure');
  if (!outDir) return;
  const cells = breachPatchCells(ctx, x, y, z, outDir[0] === 0, rule);
  if (!cells.every(([cx, cy, cz]) => canBreachCell(ctx, cx, cy, cz, targetState))) return;
  if (!canRemove(new Set(cells.map(([cx, cy, cz]) => cellIndex(ctx.size, cx, cy, cz))))) return;
  for (const [cx, cy, cz] of cells) {
    ctx.put(cx, cy, cz, 'minecraft:air', null);
    ctx.recordBreach?.(cx, cy, cz);
  }
  placeBreachRubble(ctx, x, z, outDir, rubbleKey);
};

const applyWallBreach = (ctx: IndexedWeatheringContext, rule: WallBreachRule): void => {
  const targetState = rule.target ? ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state : null;
  const rubbleKey = rule.rubble ?? 'minecraft:cobblestone_slab[type=bottom]';
  ctx.resolve(rubbleKey, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  const steps: IntVec3[] = [];
  scanCells(ctx.size, 1, ctx.size[1] - 2, 2, 2, (x, y, z) => {
    if (seededNoise(ctx.seed + 61, x, y, z) >= rule.rate * 0.35) return;
    if (!mayHoldRubble(ctx, x, y, z) && !canBreachCell(ctx, x, y, z, targetState)) return;
    steps.push([x, y, z]);
  });
  const footprints = (first: number): readonly (readonly number[])[] => {
    const patches: (readonly number[])[] = [];
    for (let i = first; i < steps.length; i += 1)
      patches[i] = breachFootprint(ctx, steps[i]!, rule);
    return patches;
  };
  runRemovalSteps(ctx, steps, footprints, (tracked, [x, y, z], canRemove) => {
    if (!canBreachCell(tracked, x, y, z, targetState)) return;
    tryCarveBreachPatch(tracked, x, y, z, targetState, rubbleKey, rule, canRemove);
  });
};

const shatterRoll = (ctx: WeatheringContext, x: number, y: number, z: number): number =>
  seededNoise(ctx.seed + 73, x, y, z);

const canShatterCell = (
  ctx: WeatheringContext,
  x: number,
  y: number,
  z: number,
  targetState: string | null,
): boolean => {
  const v = voxelAt(ctx, x, y, z);
  if (v <= 0 || isCustomTagged(ctx, x, y, z)) return false;
  return matchesOptionalTarget(ctx.states[v]!, targetState, isGlassName);
};

const stepShatterCell = (
  ctx: IndexedWeatheringContext,
  cell: number,
  targetState: string | null,
  rule: ShatteredGlassRule,
  canRemove: CanRemove,
): void => {
  const [w, , d] = ctx.size;
  const x = cell % w;
  const y = Math.floor(cell / (w * d));
  const z = Math.floor(cell / w) % d;
  if (!canShatterCell(ctx, x, y, z, targetState)) return;
  const breaks = shatterRoll(ctx, x, y, z) < rule.rate * 0.7;
  if (!breaks || !canRemove(cell)) {
    if (!rule.shard) return;
    const res = ctx.resolve(rule.shard, ctx.ownerPath, [x, y, z]);
    if (!ctx.isEmptyWrite(res.state)) {
      const current = ctx.states[voxelAt(ctx, x, y, z)]!;
      ctx.put(x, y, z, replaceWithPreservedProps(current, res.state), res.assetAlias);
      return;
    }
    // A failed break already ruled out removing this cell.
    if (breaks || !canRemove(cell)) return;
  }
  ctx.put(x, y, z, 'minecraft:air', null);
  ctx.recordBreach?.(x, y, z);
  const outDir = findExteriorOutward(ctx, x, y, z, 'exposure');
  if (outDir && rule.shard) placeBreachRubble(ctx, x, z, outDir, rule.shard);
};

const applyShatteredGlass = (ctx: IndexedWeatheringContext, rule: ShatteredGlassRule): void => {
  const targetState = rule.target ? ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state : null;
  if (rule.shard) ctx.resolve(rule.shard, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  const steps = removalSchedules.glass();
  scanCells(ctx.size, 1, ctx.size[1] - 2, 1, 1, (x, y, z) => {
    if (shatterRoll(ctx, x, y, z) >= rule.rate) return;
    if (!mayHoldRubble(ctx, x, y, z) && !canShatterCell(ctx, x, y, z, targetState)) return;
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
  intoKey: string,
  maxLen: number,
): void => {
  for (let dy = 0; dy < maxLen && startY - dy >= 1; dy += 1) {
    const cy = startY - dy;
    if (voxelAt(ctx, vx, cy, vz) > 0 || isProtectedAir(ctx, vx, cy, vz)) break;
    if (ctx.exclusions().blocksVinesOrRubble(vx, cy, vz)) break;
    if (!hasAdjacentSolid(ctx, vx, cy, vz)) break;
    const res = ctx.resolve(intoKey, ctx.ownerPath, [vx, cy, vz]);
    ctx.put(vx, cy, vz, res.state, res.assetAlias);
  }
};

const stepVineCell = (
  ctx: IndexedWeatheringContext,
  x: number,
  y: number,
  z: number,
  targetState: string | null,
  intoKey: string,
  rule: Extract<ExtraWeatheringRule, { kind: 'vine_overgrowth' }>,
): void => {
  const v = voxelAt(ctx, x, y, z);
  if (v <= 0 || isCustomTagged(ctx, x, y, z)) return;
  if (!matchesOptionalTarget(ctx.states[v]!, targetState, isBreachableWallName)) return;
  if (seededNoise(ctx.seed + 83, x, y, z) >= rule.rate * 0.45) return;
  const outDir = findExteriorOutward(ctx, x, y, z, 'growth');
  if (!outDir) return;
  const len = 1 + Math.floor(seededNoise(ctx.seed + 89, x, y, z) * rule.height);
  growVineStrand(ctx, x + outDir[0], y, z + outDir[1], intoKey, len);
};

const applyVineOvergrowth = (
  ctx: IndexedWeatheringContext,
  rule: Extract<ExtraWeatheringRule, { kind: 'vine_overgrowth' }>,
): void => {
  const targetState = rule.target ? ctx.resolve(rule.target, ctx.ownerPath, [0, 0, 0]).state : null;
  const intoKey = rule.into ?? 'minecraft:oak_leaves[persistent=true]';
  ctx.resolve(intoKey, ctx.ownerPath, [0, 0, 0]);
  if (rule.rate === 0) return;
  scanCells(ctx.size, 2, ctx.size[1] - 2, 1, 1, (x, y, z) =>
    stepVineCell(ctx, x, y, z, targetState, intoKey, rule),
  );
};

/** Evaluates non-medieval weathering rules (`rust_streak`, `wall_breach`, `shattered_glass`, `vine_overgrowth`). */
export const applyExtraWeatheringRule = (
  ctx: IndexedWeatheringContext,
  rule: ExtraWeatheringRule,
): void => {
  if (rule.kind === 'rust_streak') applyRustStreak(ctx, rule);
  else if (rule.kind === 'wall_breach') applyWallBreach(ctx, rule);
  else if (rule.kind === 'shattered_glass') applyShatteredGlass(ctx, rule);
  else applyVineOvergrowth(ctx, rule);
};
