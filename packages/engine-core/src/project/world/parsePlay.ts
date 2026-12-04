import type { AshfoxBlock, AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import {
  assertClosedChoice,
  assertClosedProps,
  assertSimpleAssign,
} from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import {
  WORLD_ENCOUNTER_TIMES,
  WORLD_LANDMARK_KINDS,
  type WorldEncounterEntrySpec,
  type WorldEncounterSpec,
  type WorldEncounterTime,
  type WorldLandmarkKind,
  type WorldLandmarkSpec,
  type WorldZoneBounds,
  type WorldZoneSpec,
} from './contract';
import { splitBlockSubBlocks } from './parseExtra';
import {
  collectWorldProps,
  failWorld,
  readCoord2Or3,
  readIdent,
  readNum,
  readPositiveNum,
  readWorldHeight,
  readVec2,
} from './parseSpec';

const LANDMARK_KEYS = new Set(['kind', 'at', 'elevation', 'height', 'visibility_from']);
const ZONE_KEYS = new Set(['kind', 'bounds', 'at', 'radius', 'danger', 'patrol_routes']);
const ENCOUNTER_KEYS = new Set(['cooldown', 'max_active']);
const ENTRY_KEYS = new Set(['weight', 'count', 'time', 'crowd']);

const LANDMARK_HEIGHTS: Readonly<Record<WorldLandmarkKind, number>> = {
  spire_ruin: 24,
  citadel: 32,
  ancient_tree: 22,
  monolith: 18,
  lighthouse: 28,
};

export const parseLandmarkBlock = (stmt: AshfoxNamedBlock, file: string): WorldLandmarkSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'landmark <name>', 'anonymous');
  const { exprs } = collectWorldProps(stmt.block, file, LANDMARK_KEYS);
  const kind: WorldLandmarkKind = exprs.has('kind')
    ? assertClosedChoice(
        readIdent(exprs.get('kind')!, file, 'landmark kind'),
        WORLD_LANDMARK_KINDS,
        file,
        exprs.get('kind')!.span,
        'landmark kind',
        failWorld,
      )
    : 'monolith';
  const at = readCoord2Or3(
    exprs.get('at') ?? failWorld(file, stmt.span, 'landmark at = (x, z);', 'missing'),
    file,
  );
  const visExpr = exprs.get('visibility_from');
  const visItems = !visExpr ? [] : visExpr.kind === 'list' ? visExpr.elements : [visExpr];
  const elevExpr = exprs.get('elevation') ?? exprs.get('height');
  if (elevExpr) readPositiveNum(elevExpr, file, 'landmark elevation');
  const elevation = elevExpr
    ? readWorldHeight(elevExpr, file, 'landmark elevation')
    : LANDMARK_HEIGHTS[kind];
  return {
    name,
    kind,
    at: at.pos,
    hasExplicitY: at.hasY,
    elevation,
    visibilityFrom: visItems.map((el) => readCoord2Or3(el, file).pos),
  };
};

const readEncounterCount = (
  expr: AshfoxExpr | undefined,
  file: string,
): readonly [number, number] => {
  if (!expr) return [1, 1];
  if (expr.kind === 'tuple') {
    const [a, b] = readVec2(expr, file);
    const min = Math.max(1, Math.round(Math.min(a, b)));
    const max = Math.max(min, Math.round(Math.max(a, b)));
    return [min, max];
  }
  const c = Math.max(1, Math.round(readPositiveNum(expr, file, 'entry count')));
  return [c, c];
};

const parseEncounterEntry = (stmt: AshfoxNamedBlock, file: string): WorldEncounterEntrySpec => {
  const model = stmt.name ?? failWorld(file, stmt.span, 'entry <model>', 'anonymous');
  const { exprs } = collectWorldProps(stmt.block, file, ENTRY_KEYS);
  const weight = exprs.has('weight') ? readPositiveNum(exprs.get('weight')!, file, 'weight') : 1;
  const [countMin, countMax] = readEncounterCount(exprs.get('count'), file);
  const timeExpr = exprs.get('time');
  const time: WorldEncounterTime = timeExpr
    ? assertClosedChoice(
        readIdent(timeExpr, file, 'encounter time'),
        WORLD_ENCOUNTER_TIMES,
        file,
        timeExpr.span,
        'day | night | any',
        failWorld,
      )
    : 'any';
  const crowd = exprs.has('crowd')
    ? Math.max(1, Math.round(readPositiveNum(exprs.get('crowd')!, file, 'entry crowd')))
    : undefined;
  return { model, weight, countMin, countMax, time, ...(crowd !== undefined ? { crowd } : {}) };
};

const parseEncounterBlock = (block: AshfoxBlock, file: string): WorldEncounterSpec => {
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  const entries: WorldEncounterEntrySpec[] = [];
  for (const child of block.statements) {
    if (child.kind === 'assign') {
      assertSimpleAssign(child, file, failWorld);
      exprs.set(child.path, child.value);
      spans.set(child.path, child.span);
    } else if (child.kind === 'named-block' && child.blockKind === 'entry') {
      entries.push(parseEncounterEntry(child, file));
    } else {
      failWorld(file, child.span, 'encounter property or entry <model>', child.kind);
    }
  }
  assertClosedProps(
    exprs.keys(),
    ENCOUNTER_KEYS,
    block.span,
    (k) => spans.get(k)!,
    file,
    failWorld,
  );
  const cooldown = exprs.has('cooldown')
    ? readPositiveNum(exprs.get('cooldown')!, file, 'encounter cooldown')
    : 30;
  const maxActive = exprs.has('max_active')
    ? Math.max(1, Math.round(readPositiveNum(exprs.get('max_active')!, file, 'max_active')))
    : 4;
  return { cooldown, maxActive, entries };
};

const readZoneBounds = (exprs: Map<string, AshfoxExpr>, file: string): WorldZoneBounds => {
  const bExpr = exprs.get('bounds');
  if (bExpr) {
    const items = bExpr.kind === 'list' || bExpr.kind === 'tuple' ? bExpr.elements : [];
    if (items.length === 2 && items[0]!.kind === 'tuple' && items[1]!.kind === 'tuple') {
      const p0 = readVec2(items[0]!, file);
      const p1 = readVec2(items[1]!, file);
      const [minX, maxX] = [Math.min(p0[0], p1[0]), Math.max(p0[0], p1[0])];
      const [minZ, maxZ] = [Math.min(p0[1], p1[1]), Math.max(p0[1], p1[1])];
      return {
        minX,
        minZ,
        maxX,
        maxZ,
        centerX: (minX + maxX) * 0.5,
        centerZ: (minZ + maxZ) * 0.5,
        radius: Math.hypot(maxX - minX, maxZ - minZ) * 0.5,
      };
    }
    if (bExpr.kind === 'tuple' && bExpr.elements.length === 4) {
      const nums = bExpr.elements.map((e) => readNum(e, file));
      const [minX, maxX] = [Math.min(nums[0]!, nums[2]!), Math.max(nums[0]!, nums[2]!)];
      const [minZ, maxZ] = [Math.min(nums[1]!, nums[3]!), Math.max(nums[1]!, nums[3]!)];
      return {
        minX,
        minZ,
        maxX,
        maxZ,
        centerX: (minX + maxX) * 0.5,
        centerZ: (minZ + maxZ) * 0.5,
        radius: Math.hypot(maxX - minX, maxZ - minZ) * 0.5,
      };
    }
    failWorld(file, bExpr.span, '((minX, minZ), (maxX, maxZ)) bounds', bExpr.kind);
  }
  const at = exprs.has('at') ? readVec2(exprs.get('at')!, file) : ([0, 0] as const);
  const rad = exprs.has('radius') ? readPositiveNum(exprs.get('radius')!, file, 'zone radius') : 32;
  return {
    minX: at[0] - rad,
    minZ: at[1] - rad,
    maxX: at[0] + rad,
    maxZ: at[1] + rad,
    centerX: at[0],
    centerZ: at[1],
    radius: rad,
  };
};

const readPatrolRoutes = (
  expr: AshfoxExpr | undefined,
  file: string,
): readonly (readonly (readonly [number, number])[])[] => {
  if (!expr) return [];
  if (expr.kind !== 'list') return [[readVec2(expr, file)]];
  if (expr.elements.length === 0) return [];
  if (expr.elements[0]!.kind === 'list') {
    return expr.elements.map((sub) =>
      sub.kind === 'list' ? sub.elements.map((pt) => readVec2(pt, file)) : [readVec2(sub, file)],
    );
  }
  return [expr.elements.map((pt) => readVec2(pt, file))];
};

export const parseZoneBlock = (stmt: AshfoxNamedBlock, file: string): WorldZoneSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'zone <name>', 'anonymous');
  const { exprs, subs } = splitBlockSubBlocks(stmt.block, ZONE_KEYS, ['encounter'], file);
  const kind = exprs.has('kind') ? readIdent(exprs.get('kind')!, file, 'zone kind') : 'wild';
  const danger = exprs.has('danger')
    ? readNum(exprs.get('danger')!, file)
    : kind === 'safe_haven'
      ? 0
      : 1;
  if (!Number.isFinite(danger) || danger < 0) {
    failWorld(file, stmt.span, 'zone danger >= 0', String(danger));
  }
  const encBlock = subs.get('encounter');
  return {
    name,
    kind,
    bounds: readZoneBounds(exprs, file),
    danger,
    patrolRoutes: readPatrolRoutes(exprs.get('patrol_routes'), file),
    ...(encBlock ? { encounter: parseEncounterBlock(encBlock, file) } : {}),
  };
};
