import { worldFields } from '../../../../library/sdk/language/world';
import type { AshfoxBlock, AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import { WORLD_LANDMARK_KINDS, type WorldLandmarkKind, type WorldLandmarkSpec } from './contract';
import {
  WORLD_ENCOUNTER_TIMES,
  type WorldEncounterEntrySpec,
  type WorldEncounterSpec,
  type WorldZoneBounds,
  type WorldZoneSpec,
} from './zone/contract';
import { splitBlockSubBlocks } from './parseExtra';
import {
  readWorldBlock,
  readCoord2Or3,
  readEnum,
  readIdent,
  readList,
  readNonNeg,
  readPositiveInt,
  readPositiveNum,
  readWorldHeight,
  readVec2,
} from './parseSpec';
import { failWorld } from './failure';

const LANDMARK_HEIGHTS: Readonly<Record<WorldLandmarkKind, number>> = {
  spire_ruin: 24,
  citadel: 32,
  ancient_tree: 22,
  monolith: 18,
  lighthouse: 28,
};

export const parseLandmarkBlock = (stmt: AshfoxNamedBlock, file: string): WorldLandmarkSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'landmark <name>', 'anonymous');
  const f = readWorldBlock(stmt.block, file, worldFields.landmark, undefined, stmt.span);
  const kind = f.get('kind', 'monolith' as WorldLandmarkKind, (e) =>
    readEnum(e, WORLD_LANDMARK_KINDS, file, 'landmark kind'),
  );
  const at = readCoord2Or3(f.req('at', 'landmark at = (x, z);'), file);
  const elevExpr = f.exprs.get('elevation');
  if (elevExpr) readPositiveNum(elevExpr, file, 'landmark elevation');
  return {
    name,
    kind,
    at: at.pos,
    hasExplicitY: at.hasY,
    elevation: elevExpr
      ? readWorldHeight(elevExpr, file, 'landmark elevation')
      : LANDMARK_HEIGHTS[kind],
    visibilityFrom: f.get('visibility_from', [], (e) =>
      readList(e, (el) => readCoord2Or3(el, file)),
    ),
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
    return [min, Math.max(min, Math.round(Math.max(a, b)))];
  }
  const c = readPositiveInt(expr, file, 'entry count');
  return [c, c];
};

const parseEncounterEntry = (stmt: AshfoxNamedBlock, file: string): WorldEncounterEntrySpec => {
  const model = stmt.name ?? failWorld(file, stmt.span, 'entry <model>', 'anonymous');
  const f = readWorldBlock(stmt.block, file, worldFields.entry, undefined, stmt.span);
  const [countMin, countMax] = readEncounterCount(f.exprs.get('count'), file);
  const crowd = f.opt('crowd', (e) => readPositiveInt(e, file, 'entry crowd'));
  return {
    model,
    weight: f.get('weight', 1, (e) => readPositiveNum(e, file, 'weight')),
    countMin,
    countMax,
    time: f.get('time', 'any', (e) =>
      readEnum(e, WORLD_ENCOUNTER_TIMES, file, 'day | night | any', 'encounter time'),
    ),
    ...(crowd !== undefined ? { crowd } : {}),
  };
};

const parseEncounterBlock = (block: AshfoxBlock, file: string): WorldEncounterSpec => {
  const entries: WorldEncounterEntrySpec[] = [];
  const f = readWorldBlock(block, file, worldFields.encounter, (child) => {
    if (child.kind === 'named-block' && child.blockKind === 'entry') {
      entries.push(parseEncounterEntry(child, file));
    } else {
      failWorld(file, child.span, 'encounter property or entry <model>', child.kind);
    }
  });
  return {
    cooldown: f.get('cooldown', 30, (e) => readPositiveNum(e, file, 'encounter cooldown')),
    maxActive: f.get('max_active', 4, (e) => readPositiveInt(e, file, 'max_active')),
    entries,
  };
};

const readZoneBounds = (bExpr: AshfoxExpr, file: string): WorldZoneBounds => {
  if (
    bExpr.kind !== 'tuple' ||
    bExpr.elements.length !== 2 ||
    bExpr.elements[0]!.kind !== 'tuple' ||
    bExpr.elements[1]!.kind !== 'tuple'
  ) {
    return failWorld(file, bExpr.span, '((minX, minZ), (maxX, maxZ)) bounds', bExpr.kind);
  }
  const p0 = readVec2(bExpr.elements[0]!, file);
  const p1 = readVec2(bExpr.elements[1]!, file);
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
};

const readPatrolRoutes = (
  expr: AshfoxExpr,
  file: string,
): readonly (readonly (readonly [number, number])[])[] => {
  if (expr.kind !== 'list') {
    return failWorld(file, expr.span, 'patrol_routes = [[(x, z), ...], ...]', expr.kind);
  }
  return expr.elements.map((sub) => {
    if (sub.kind !== 'list') {
      return failWorld(file, sub.span, 'patrol route waypoint list [(x, z), ...]', sub.kind);
    }
    return sub.elements.map((pt) => readVec2(pt, file));
  });
};

export const parseZoneBlock = (stmt: AshfoxNamedBlock, file: string): WorldZoneSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'zone <name>', 'anonymous');
  const f = splitBlockSubBlocks(stmt.block, worldFields.zone, file, stmt.span);
  const kind = f.get('kind', 'wild', (e) => readIdent(e, file, 'zone kind'));
  const encBlock = f.subs.get('encounter');
  return {
    name,
    kind,
    bounds: readZoneBounds(f.req('bounds', 'zone bounds = ((minX, minZ), (maxX, maxZ));'), file),
    danger: f.get('danger', kind === 'safe_haven' ? 0 : 1, (e) =>
      readNonNeg(e, file, 'zone danger'),
    ),
    patrolRoutes: f.get('patrol_routes', [], (e) => readPatrolRoutes(e, file)),
    ...(encBlock ? { encounter: parseEncounterBlock(encBlock, file) } : {}),
  };
};
