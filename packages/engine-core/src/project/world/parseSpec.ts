import { WORLD_DISTRICTS } from '../../../../library/sdk/language/world';
import type { DeclSchema } from '@ashfox/internal-contracts';
import { enumField, bindFields } from '../program/syntax/domainFields';
import type { AshfoxBlock, AshfoxExpr, AshfoxUnit } from '../program/syntax/blockAst';
import { createDomainFail, decodeSignedNumber } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import {
  WorldInputError,
  type WorldDistrictNames,
  type WorldDistrictRole,
  type WorldWaypointRef,
} from './contract';
import { WORLD_HEIGHT_LIMIT } from './limits';

export const failWorld = createDomainFail('world.syntax', 'world', (detail) => {
  throw new WorldInputError(detail);
});

/** Fails a world `import` that is not a relative structure source consumed by `place`. */
export const failWorldImport = createDomainFail('world.import', 'world', (detail) => {
  throw new WorldInputError(detail);
});

/** Fails an authored world coordinate that lies outside the terrain square. */
export const failWorldBounds = createDomainFail('world.bounds', 'world', (detail) => {
  throw new WorldInputError(detail);
});

/** Fails a settlement layout that the resolved structure footprints make impossible. */
export const failWorldLayout = createDomainFail('world.layout', 'world', (detail) => {
  throw new WorldInputError(detail);
});

const LENGTH_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'unit', 'block', 'metre']);
const ANGLE_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'degree', 'ratio']);
const FACING_DEG: Readonly<Record<string, number>> = {
  north: 180,
  south: 0,
  east: 90,
  west: 270,
};

export const readWorldBlock = (
  block: AshfoxBlock,
  file: string,
  schema: DeclSchema,
  child?: Parameters<typeof bindFields>[4],
  ownerSpan: SourceSpan = block.span,
) => {
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  for (const stmt of bindFields(schema, block, file, failWorld, child)) {
    exprs.set(stmt.path, stmt.value);
    spans.set(stmt.path, stmt.span);
  }
  const req = (key: string, expected: string): AshfoxExpr =>
    exprs.get(key) ?? failWorld(file, ownerSpan, expected, 'missing');
  const opt = <T>(key: string, read: (expr: AshfoxExpr) => T): T | undefined => {
    const expr = exprs.get(key);
    return expr ? read(expr) : undefined;
  };
  const get = <T>(key: string, def: T, read: (expr: AshfoxExpr) => T): T => {
    const expr = exprs.get(key);
    return expr ? read(expr) : def;
  };
  return { exprs, spans, req, opt, get };
};

export const readNum = (
  expr: AshfoxExpr,
  file: string,
  units: ReadonlySet<AshfoxUnit> = LENGTH_UNITS,
): number => {
  const res = decodeSignedNumber(expr, units);
  if (!res.ok) return failWorld(file, res.span, 'finite numeric literal', res.actual);
  return res.value;
};

export const readRange = (
  expr: AshfoxExpr,
  file: string,
  label: string,
  min: number,
  max: number,
): number => {
  const value = readNum(expr, file);
  if (!Number.isFinite(value) || value < min || value > max) {
    return failWorld(file, expr.span, `${label} in [${min}, ${max}]`, String(value));
  }
  return value;
};

export const readPositiveNum = (
  expr: AshfoxExpr,
  file: string,
  label: string,
  max?: number,
): number => {
  const value = readNum(expr, file);
  if (!Number.isFinite(value) || value <= 0) {
    return failWorld(file, expr.span, `positive ${label}`, String(value));
  }
  if (max !== undefined && value > max) {
    return failWorld(file, expr.span, `${label} <= ${max}`, String(value));
  }
  return value;
};

export const readNonNeg = (expr: AshfoxExpr, file: string, label: string): number => {
  const value = readNum(expr, file);
  if (!Number.isFinite(value) || value < 0) {
    return failWorld(file, expr.span, `${label} >= 0`, String(value));
  }
  return value;
};

export const readPositiveInt = (expr: AshfoxExpr, file: string, label: string): number =>
  Math.max(1, Math.round(readPositiveNum(expr, file, label)));

/** Every authored world height shares one closed range, so no typo-scale value reaches meshing. */
export const readWorldHeight = (expr: AshfoxExpr, file: string, label: string): number =>
  readRange(expr, file, label, -WORLD_HEIGHT_LIMIT, WORLD_HEIGHT_LIMIT);

export const readBool = (expr: AshfoxExpr, file: string): boolean => {
  if (expr.kind !== 'boolean') {
    return failWorld(file, expr.span, 'boolean (true or false)', expr.kind);
  }
  return expr.value;
};

export const readIdent = (expr: AshfoxExpr, file: string, expected = 'identifier'): string => {
  if (expr.kind === 'path' || expr.kind === 'string') return expr.value;
  return failWorld(file, expr.span, expected, expr.kind);
};

export const readEnum = <T extends string>(
  expr: AshfoxExpr,
  choices: readonly T[] | ReadonlySet<T>,
  file: string,
  label: string,
  identLabel = label,
): T => enumField(readIdent(expr, file, identLabel), choices, file, expr.span, label, failWorld);

export const readList = <T>(expr: AshfoxExpr, map: (el: AshfoxExpr) => T): readonly T[] =>
  (expr.kind === 'list' ? expr.elements : [expr]).map(map);

export const readVec2 = (expr: AshfoxExpr, file: string): readonly [number, number] => {
  if (expr.kind !== 'tuple' || expr.elements.length !== 2) {
    return failWorld(file, expr.span, '(x, z) tuple', expr.kind);
  }
  return [readNum(expr.elements[0]!, file), readNum(expr.elements[1]!, file)];
};

export const readFacingDeg = (expr: AshfoxExpr, file: string): number => {
  if (expr.kind === 'path' || expr.kind === 'string') {
    return FACING_DEG[
      readEnum(
        expr,
        ['north', 'south', 'east', 'west'] as const,
        file,
        'cardinal facing or degree angle',
      )
    ]!;
  }
  return readNum(expr, file, ANGLE_UNITS);
};

export const readSlopeLimit = (expr: AshfoxExpr, file: string): number => {
  const res = decodeSignedNumber(expr, ANGLE_UNITS);
  if (!res.ok) return failWorld(file, res.span, 'slope ratio or angle (deg/%)', res.actual);
  const raw =
    expr.kind === 'number' && expr.unit === 'degree'
      ? Math.tan((res.value * Math.PI) / 180)
      : res.value;
  if (!Number.isFinite(raw) || raw <= 0 || raw > 2) {
    return failWorld(file, expr.span, 'slope in (0, 2]', String(raw));
  }
  return raw;
};

export const readWaypoint = (expr: AshfoxExpr, file: string): WorldWaypointRef => {
  if (expr.kind === 'tuple') return { kind: 'point', at: readVec2(expr, file) };
  if (expr.kind === 'path' || expr.kind === 'string') {
    return { kind: 'anchor', name: expr.value };
  }
  return failWorld(file, expr.span, 'settlement/region name or (x, z)', expr.kind);
};

const districtRoles = new Map<string, WorldDistrictRole>(
  WORLD_DISTRICTS.map(({ name, role }) => [name, role]),
);
const behaviors = WORLD_DISTRICTS.map(({ role }) => role);

const readDistrict = (el: AshfoxExpr, file: string): readonly [string, WorldDistrictRole] => {
  if (el.kind !== 'tuple') {
    const name = readIdent(el, file, 'district role');
    const role = districtRoles.get(name);
    if (!role) return failWorld(file, el.span, 'district role', name);
    return [name, role];
  }
  if (el.elements.length !== 2) {
    return failWorld(file, el.span, '(district name, behavior)', el.kind);
  }
  const name = readIdent(el.elements[0]!, file, 'district name');
  if (!name.trim() || districtRoles.has(name)) {
    return failWorld(file, el.elements[0]!.span, 'new district name', name);
  }
  return [name, readEnum(el.elements[1]!, behaviors, file, 'district behavior', 'identifier')];
};

export const readDistrictList = (expr: AshfoxExpr, file: string): WorldDistrictNames => {
  const items = expr.kind === 'list' ? expr.elements : [expr];
  if (!items.length) return failWorld(file, expr.span, 'non-empty district list', '[]');
  const names = new Set<string>();
  const roles: Partial<Record<WorldDistrictRole, string>> = {};
  for (const el of items) {
    const [name, role] = readDistrict(el, file);
    if (names.has(name) || roles[role] !== undefined) {
      return failWorld(file, el.span, 'unique district name and behavior', name);
    }
    names.add(name);
    roles[role] = name;
  }
  return roles;
};

export const readCoord2Or3 = (
  expr: AshfoxExpr,
  file: string,
  readY = readNum,
): {
  readonly pos: readonly [number, number, number];
  readonly hasY: boolean;
} => {
  if (expr.kind !== 'tuple') {
    return failWorld(file, expr.span, '(x, z) or (x, y, z) tuple', expr.kind);
  }
  if (expr.elements.length === 2) {
    return {
      pos: [readNum(expr.elements[0]!, file), 0, readNum(expr.elements[1]!, file)],
      hasY: false,
    };
  }
  if (expr.elements.length === 3) {
    return {
      pos: [
        readNum(expr.elements[0]!, file),
        readY(expr.elements[1]!, file),
        readNum(expr.elements[2]!, file),
      ],
      hasY: true,
    };
  }
  return failWorld(file, expr.span, '(x, z) or (x, y, z) tuple', `${expr.elements.length}-tuple`);
};
