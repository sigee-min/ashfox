import { ashfoxNumberRatio } from '@ashfox/internal-contracts';
import type {
  AshfoxAssignStmt,
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxUnit,
} from '../program/syntax/blockAst';
import {
  assertClosedChoice,
  assertClosedProps,
  assertSimpleAssign,
  createDomainFail,
  decodeSignedNumber,
  decodeUnitNumber,
  readVec3,
  suggestUnitExpected,
} from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import { ASHFOX_UNITS } from '../source/suggest';
import {
  StructureInputError,
  type BlockRotation,
  type CardinalFacing,
  type ExprVec2,
  type ExprVec3,
  type IntVec2,
  type StructureDesignRef,
  type MaterialFields,
  type StructureScalarExpr,
} from './contract';

export const failAst = createDomainFail('structure.syntax', 'structure', (detail) => {
  throw new StructureInputError(detail);
});

export const designReference = (expr: AshfoxExpr): StructureDesignRef | undefined => {
  if (expr.kind !== 'path' || expr.segments.length !== 3) return undefined;
  const [alias, design, field] = expr.segments;
  return { kind: 'design-ref', alias, design, field, span: expr.span };
};

export interface AttrEntry {
  readonly source: AshfoxExpr;
  readonly value: unknown;
  readonly span: SourceSpan;
  readonly unit?: AshfoxUnit;
}

const SCALAR_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'block']);
const NUM_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'block', 'degree']);
const NUM_PCT_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'block', 'degree', 'ratio']);
const FACINGS: readonly CardinalFacing[] = ['north', 'south', 'east', 'west'];

const formatBinaryExpr = (op: string, left: AshfoxExpr, right: AshfoxExpr, file: string): string =>
  `(${exprToScalar(left, file)} ${op} ${exprToScalar(right, file)})`;

const scalarNumber = (expr: Extract<AshfoxExpr, { kind: 'number' }>, file: string): number => {
  const decoded = decodeUnitNumber(expr, SCALAR_UNITS);
  if (decoded.ok) return decoded.value;
  return failAst(
    file,
    expr.span,
    suggestUnitExpected('integer or block unit (b)', decoded.rawUnit, ['b', ...ASHFOX_UNITS]),
    decoded.rawUnit,
  );
};

export const exprToScalar = (expr: AshfoxExpr, file: string): StructureScalarExpr => {
  if (expr.kind === 'number') return scalarNumber(expr, file);
  if (expr.kind === 'unary') {
    const inner = exprToScalar(expr.operand, file);
    if (typeof inner === 'number') return expr.operator === '-' ? -inner : inner;
    return `${expr.operator}${inner}`;
  }
  if (expr.kind === 'path') return expr.value;
  if (expr.kind === 'call') {
    return `${expr.callee}(${expr.args.map((a) => exprToScalar(a, file)).join(', ')})`;
  }
  if (expr.kind === 'binary') return formatBinaryExpr(expr.operator, expr.left, expr.right, file);
  return failAst(file, expr.span, 'scalar expression', expr.kind);
};

export const exprToNumber = (expr: AshfoxExpr, file: string, allowPercent = false): number => {
  const decoded = decodeSignedNumber(expr, allowPercent ? NUM_PCT_UNITS : NUM_UNITS);
  if (decoded.ok) return decoded.value;
  if (decoded.reason === 'not-number') return failAst(file, decoded.span, 'number', decoded.actual);
  return failAst(
    file,
    decoded.span,
    suggestUnitExpected('numeric literal', decoded.actual, ['b', 'deg', ...ASHFOX_UNITS]),
    decoded.actual,
  );
};

const BINARY_OPS: Readonly<Partial<Record<string, (a: number, b: number) => number | null>>> = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => (b !== 0 ? a / b : null),
};

const evalBinaryConst = (op: string, left: AshfoxExpr, right: AshfoxExpr): number | null => {
  const fn = BINARY_OPS[op];
  if (!fn) return null;
  const l = evalConstNum(left);
  const r = evalConstNum(right);
  if (l === null || r === null) return null;
  return fn(l, r);
};

const evalConstNum = (expr: AshfoxExpr): number | null => {
  if (expr.kind === 'number') {
    const valid = expr.unit === 'plain' || expr.unit === 'block' || expr.unit === 'degree';
    return valid ? ashfoxNumberRatio(expr) : null;
  }
  if (expr.kind === 'unary') {
    const inner = evalConstNum(expr.operand);
    if (inner === null) return null;
    return expr.operator === '-' ? -inner : inner;
  }
  if (expr.kind === 'binary') return evalBinaryConst(expr.operator, expr.left, expr.right);
  return null;
};

const exprToAttrValue = (expr: AshfoxExpr, file: string): unknown => {
  if (expr.kind === 'string' || expr.kind === 'boolean' || expr.kind === 'color') return expr.value;
  if (expr.kind === 'tuple' || expr.kind === 'list') {
    return expr.elements.map((e) => exprToAttrValue(e, file));
  }
  if (expr.kind === 'map') {
    const out: Record<string, unknown> = {};
    for (const entry of expr.entries) out[entry.key] = exprToAttrValue(entry.value, file);
    return out;
  }
  if (expr.kind === 'number') {
    if (expr.unit === 'ratio' && expr.rawUnit === '%') {
      return Number(expr.numerator) / (Number(expr.denominator) * 100);
    }
    if (expr.unit === 'degree') return ashfoxNumberRatio(expr);
  }
  const num = evalConstNum(expr);
  if (num !== null) return num;
  return exprToScalar(expr, file);
};

const readUnitNumber = (
  expr: AshfoxExpr,
): { readonly value: number; readonly unit: AshfoxUnit } | null => {
  if (expr.kind === 'number' && expr.unit === 'unit') {
    return { value: ashfoxNumberRatio(expr), unit: 'unit' };
  }
  if (expr.kind === 'unary' && expr.operand.kind === 'number' && expr.operand.unit === 'unit') {
    const mag = ashfoxNumberRatio(expr.operand);
    return { value: expr.operator === '-' ? -mag : mag, unit: 'unit' };
  }
  return null;
};

const directNumberUnit = (expr: AshfoxExpr): AshfoxUnit | undefined => {
  if (expr.kind === 'number') return expr.unit;
  if (expr.kind === 'unary' && expr.operand.kind === 'number') return expr.operand.unit;
  return undefined;
};

export const readAssignEntry = (stmt: AshfoxAssignStmt, file: string): AttrEntry => {
  assertSimpleAssign(stmt, file, failAst);
  const unitNum = readUnitNumber(stmt.value);
  if (unitNum)
    return {
      source: stmt.value,
      value: unitNum.value,
      span: stmt.span,
      unit: unitNum.unit,
    };
  const unit = directNumberUnit(stmt.value);
  return {
    source: stmt.value,
    value: exprToAttrValue(stmt.value, file),
    span: stmt.span,
    ...(unit ? { unit } : {}),
  };
};

export const readBlockAssigns = (block: AshfoxBlock, file: string): Record<string, AttrEntry> => {
  const attrs: Record<string, AttrEntry> = {};
  for (const stmt of block.statements) {
    if (stmt.kind !== 'assign') return failAst(file, stmt.span, 'property assignment', stmt.kind);
    if (Object.hasOwn(attrs, stmt.path)) {
      return failAst(file, stmt.span, `unique attribute ${stmt.path}`, stmt.path);
    }
    attrs[stmt.path] = readAssignEntry(stmt, file);
  }
  return attrs;
};

export const splitBlockParts = (
  block: AshfoxBlock,
  file: string,
): { readonly attrs: Record<string, AttrEntry>; readonly blocks: readonly AshfoxNamedBlock[] } => {
  const attrs: Record<string, AttrEntry> = {};
  const blocks: AshfoxNamedBlock[] = [];
  for (const stmt of block.statements) {
    if (stmt.kind === 'assign') {
      if (Object.hasOwn(attrs, stmt.path)) {
        return failAst(file, stmt.span, `unique attribute ${stmt.path}`, stmt.path);
      }
      attrs[stmt.path] = readAssignEntry(stmt, file);
    } else if (stmt.kind === 'named-block') {
      blocks.push(stmt);
    } else {
      return failAst(file, stmt.span, 'attribute or nested block', stmt.kind);
    }
  }
  return { attrs, blocks };
};

export const assertAllowedAttrs = (
  file: string,
  span: SourceSpan,
  attrs: Record<string, AttrEntry>,
  allowed: ReadonlySet<string>,
): void => {
  assertClosedProps(
    Object.keys(attrs),
    allowed,
    span,
    (key) => attrs[key]?.span ?? span,
    file,
    failAst,
  );
};

export const asScalar = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  name: string,
): StructureScalarExpr => {
  if (entry?.unit === 'unit') {
    return failAst(file, entry.span, `${name} in blocks (b), not sub-voxel units (u)`, 'u');
  }
  const val = entry?.value;
  return (typeof val === 'number' && Number.isFinite(val)) ||
    (typeof val === 'string' && val.length > 0)
    ? val
    : failAst(file, entry?.span ?? span, `${name} = <scalar_expr>`, String(val));
};

const asScalarComponent = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  name: string,
  value: unknown,
): StructureScalarExpr =>
  (typeof value === 'number' && Number.isFinite(value)) ||
  (typeof value === 'string' && value.length > 0)
    ? value
    : failAst(file, entry?.span ?? span, `${name} component`, String(value));

export const asVec2 = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  name: string,
): ExprVec2 => {
  const val = entry?.value;
  if (!Array.isArray(val) || val.length !== 2) {
    failAst(file, entry?.span ?? span, `${name} = (x, z)`, String(val));
  }
  const arr = val as readonly unknown[];
  return [
    asScalarComponent(file, span, entry, name, arr[0]),
    asScalarComponent(file, span, entry, name, arr[1]),
  ];
};

export const asVec3 = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  name: string,
): ExprVec3 =>
  readVec3(
    entry?.value,
    (x) => asScalarComponent(file, span, entry, name, x),
    () => failAst(file, entry?.span ?? span, `${name} = (x, y, z)`, String(entry?.value)),
  );

export const asIntVec2 = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  name: string,
): IntVec2 => {
  const val = entry?.value;
  if (!Array.isArray(val) || val.length !== 2) {
    failAst(file, entry?.span ?? span, `${name} = (x, z)`, String(val));
  }
  const [a, b] = val as readonly unknown[];
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) {
    failAst(file, entry?.span ?? span, `${name} = (int, int)`, String(val));
  }
  return [a as number, b as number];
};

export const asBool = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  k: string,
): boolean =>
  typeof entry?.value === 'boolean'
    ? entry.value
    : failAst(file, entry?.span ?? span, `${k} = true|false`, String(entry?.value));

export const asStr = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  expected: string,
): string => {
  const val = entry?.value;
  return typeof val === 'string' && val.length > 0
    ? val
    : failAst(file, entry?.span ?? span, expected, String(val));
};

export const asOptStr = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  expected: string,
): string | undefined => (entry === undefined ? undefined : asStr(file, span, entry, expected));

export const asInt = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  name: string,
): number => {
  if (entry?.unit === 'unit') {
    return failAst(file, entry.span, `${name} in blocks (b), not sub-voxel units (u)`, 'u');
  }
  const val = entry?.value;
  return typeof val === 'number' && Number.isSafeInteger(val)
    ? val
    : failAst(file, entry?.span ?? span, `${name} = <int>`, String(val));
};

export const asNum = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  name: string,
): number => {
  if (entry?.unit === 'unit') {
    return failAst(file, entry.span, `${name} in blocks (b), not sub-voxel units (u)`, 'u');
  }
  const val = entry?.value;
  return typeof val === 'number' && Number.isFinite(val)
    ? val
    : failAst(file, entry?.span ?? span, `${name} = <number>`, String(val));
};

export const asSubvoxel16 = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  name: string,
): number => {
  if (!entry || typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
    return failAst(
      file,
      entry?.span ?? span,
      `${name} = <number>b or <number>u`,
      String(entry?.value),
    );
  }
  if (entry.unit === 'block') return Math.round(entry.value * 16);
  if (entry.unit === 'unit') return Math.round(entry.value);
  return failAst(
    file,
    entry.span,
    `${name} with explicit unit b or u (e.g. 0.25b or 4u)`,
    String(entry.value),
  );
};

export const asFacing = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
): CardinalFacing =>
  assertClosedChoice(
    String(entry?.value),
    FACINGS,
    file,
    entry?.span ?? span,
    'north|south|east|west',
    failAst,
  );

export const asOptFacing = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
): CardinalFacing | undefined =>
  entry === undefined ? undefined : asFacing(file, entry.span ?? span, entry);

export const asRotate = (file: string, entry: AttrEntry | undefined): BlockRotation => {
  if (entry === undefined) return 0;
  const val = entry.value;
  return val === 0 || val === 90 || val === 180 || val === 270
    ? val
    : failAst(file, entry.span, 'rotate = 0|90|180|270', String(val));
};

export const readMaterial = (
  file: string,
  span: SourceSpan,
  attrs: Record<string, AttrEntry>,
  key: string,
): string | StructureDesignRef => {
  const entry = attrs[key];
  return (entry && designReference(entry.source)) ?? asStr(file, span, entry, key);
};

export const pickMaterials = <K extends string>(
  file: string,
  span: SourceSpan,
  attrs: Record<string, AttrEntry>,
  keys: readonly K[],
): MaterialFields<K, StructureDesignRef> => {
  const out: Partial<Record<K, string | StructureDesignRef>> = {};
  for (const key of keys) {
    if (attrs[key]) out[key] = readMaterial(file, span, attrs, key);
  }
  return out;
};

export const pickOptStrs = (
  file: string,
  span: SourceSpan,
  attrs: Record<string, AttrEntry>,
  keys: readonly (readonly [string, string])[],
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [src, dst] of keys) {
    if (attrs[src] !== undefined) out[dst] = asStr(file, span, attrs[src], src);
  }
  return out;
};

const JETTY_ATTR_DIRS: readonly (readonly [string, CardinalFacing])[] = [
  ['jetty_n', 'north'],
  ['jetty_e', 'east'],
  ['jetty_s', 'south'],
  ['jetty_w', 'west'],
];

const readJettyAmount = (file: string, span: SourceSpan, entry: AttrEntry, key: string): number => {
  const n = asInt(file, span, entry, key);
  if (n < 0 || n > 2) failAst(file, entry.span, `${key} within 0..2`, String(n));
  return n;
};

export const parseFloorJetty = (
  file: string,
  span: SourceSpan,
  attrs: Record<string, AttrEntry>,
): Readonly<Partial<Record<CardinalFacing, number>>> | undefined => {
  const out: Partial<Record<CardinalFacing, number>> = {};
  if (attrs.jetty !== undefined) {
    const base = readJettyAmount(file, span, attrs.jetty, 'jetty');
    if (base > 0) {
      out.north = base;
      out.east = base;
      out.south = base;
      out.west = base;
    }
  }
  for (const [key, dir] of JETTY_ATTR_DIRS) {
    const entry = attrs[key];
    if (entry === undefined) continue;
    const val = readJettyAmount(file, span, entry, key);
    if (val > 0) out[dir] = val;
    else delete out[dir];
  }
  return Object.keys(out).length > 0 ? out : undefined;
};
