import { evaluateNumeric } from '../program/syntax/exprCore';
import { bindFields, enumField, openExpressions } from '../program/syntax/domainFields';
import { blockSchema, ashfoxNumberRatio } from '@ashfox/internal-contracts';
import { CARDINAL_FACINGS, CARDINAL_LABEL } from './facings';
import type {
  AshfoxAssignStmt,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxUnit,
} from '../program/syntax/blockAst';
import { createDomainFail, decodeSignedNumber, readVec3 } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';

import {
  StructureInputError,
  type BlockRotation,
  type CardinalFacing,
  type ExprVec2,
  type ExprVec3,
  type IntVec2,
  type StructureDesignRef,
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

const NUM_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'block', 'degree']);
const NUM_PCT_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'block', 'degree', 'ratio']);

export const exprToNumber = (expr: AshfoxExpr, file: string, allowPercent = false): number => {
  const decoded = decodeSignedNumber(expr, allowPercent ? NUM_PCT_UNITS : NUM_UNITS);
  if (decoded.ok) return decoded.value;
  if (decoded.reason === 'not-number') return failAst(file, decoded.span, 'number', decoded.actual);
  return failAst(file, decoded.span, 'numeric literal', decoded.actual, ['b', 'deg']);
};

const constants = {
  literal: (n: Extract<AshfoxExpr, { kind: 'number' }>) =>
    NUM_UNITS.has(n.unit) ? ashfoxNumberRatio(n) : null,
};
const deferred = (
  value: unknown,
): value is Extract<AshfoxExpr, { kind: 'binary' | 'unary' | 'call' }> =>
  typeof value === 'object' &&
  value !== null &&
  'kind' in value &&
  (value.kind === 'binary' || value.kind === 'unary' || value.kind === 'call');
const literalValue = (expr: AshfoxExpr, file: string): unknown => {
  if (
    expr.kind === 'path' ||
    expr.kind === 'string' ||
    expr.kind === 'boolean' ||
    expr.kind === 'color'
  )
    return expr.value;
  if (expr.kind === 'tuple' || expr.kind === 'list') {
    return expr.elements.map((e) => literalValue(e, file));
  }
  if (expr.kind === 'map') {
    const out: Record<string, unknown> = {};
    for (const entry of expr.entries) out[entry.key] = literalValue(entry.value, file);
    return out;
  }
  if (expr.kind === 'number') {
    if (expr.unit === 'ratio' && expr.rawUnit === '%') {
      return Number(expr.numerator) / (Number(expr.denominator) * 100);
    }
    if (expr.unit === 'degree') return ashfoxNumberRatio(expr);
  }
  const num = evaluateNumeric(expr, constants);
  if (num !== null) return num;
  if (deferred(expr)) return expr;
  return failAst(file, expr.span, 'scalar expression', expr.kind);
};

export interface Field {
  file: string;
  name: string;
  owner: SourceSpan;
  span: SourceSpan;
  source?: AshfoxExpr;
  value: unknown;
  unit?: AshfoxUnit;
}
type Reader = (field: Field) => unknown;
type Child = Parameters<typeof bindFields>[4];

const assignmentLiteral = (expr: AshfoxExpr, file: string) => {
  const number = expr.kind === 'unary' ? expr.operand : expr;
  const unit = number.kind === 'number' ? number.unit : undefined;
  const value =
    number.kind === 'number' && unit === 'unit'
      ? ashfoxNumberRatio(number) * (expr.kind === 'unary' && expr.operator === '-' ? -1 : 1)
      : literalValue(expr, file);
  return { value, unit };
};

type Values<R extends Record<string, Reader>> = { [K in keyof R]: ReturnType<R[K]> };

// A placement may ignore a mutually exclusive field. Surface conversion failures
// only when construction consumes that field, in the same order as missing fields.
const bindValue = <R extends Record<string, Reader>>(
  readers: R,
  values: Partial<Values<R>>,
  field: Field,
) => {
  const { name } = field;
  if (!Object.hasOwn(readers, name)) return;
  try {
    values[name as keyof R] = readers[name]!(field) as Values<R>[keyof R];
  } catch (error) {
    if (!(error instanceof StructureInputError)) throw error;
    Object.defineProperty(values, name, {
      enumerable: true,
      get() {
        throw error;
      },
    });
  }
};

export const fields = <R extends Record<string, Reader>>(readers: R, open = false) => {
  const schema = open ? openExpressions : blockSchema('structure', [], Object.keys(readers));
  return (stmt: AshfoxNamedBlock, file: string, child?: Child) => {
    const values: Partial<Values<R>> = Object.create(null);
    const owner = stmt.span;
    let invalid: StructureInputError | undefined;
    // A duplicate or unknown key takes precedence over literal errors.
    const bind = ({ path: name, value: source, span }: AshfoxAssignStmt) => {
      if (invalid || (open && Object.hasOwn(values, name))) return;
      let decoded;
      try {
        decoded = assignmentLiteral(source, file);
      } catch (error) {
        if (!(error instanceof StructureInputError)) throw error;
        invalid = error;
        return;
      }
      bindValue(readers, values, { file, name, owner, source, span, ...decoded });
    };
    bindFields(schema, stmt.block, file, failAst, child, bind);
    if (invalid) throw invalid;
    const required = <K extends keyof R & string>(name: K): Values<R>[K] =>
      values[name] ??
      (readers[name]!({ file, name, owner, span: owner, value: undefined }) as Values<R>[K]);
    const pick = <K extends keyof R>(...keys: K[]) => {
      const out: Partial<Pick<Values<R>, K>> = {};
      for (const key of keys) if (Object.hasOwn(values, key)) out[key] = values[key]!;
      return out;
    };
    return { values, required, pick };
  };
};

export const sameFields = <K extends string, T extends Reader>(keys: readonly K[], read: T) =>
  Object.fromEntries(keys.map((k) => [k, read])) as Record<K, T>;

export const optional = <K extends string, T>(name: K, value: T | undefined) =>
  (value === undefined ? {} : { [name]: value }) as Partial<Record<K, T>>;

export const nestedBlocks =
  (file: string, blocks: AshfoxNamedBlock[]): Child =>
  (child) => {
    if (child.kind !== 'named-block')
      return failAst(file, child.span, 'attribute or nested block', child.kind);
    blocks.push(child);
  };

const rejectUnit = ({ unit, file, span, name }: Field) => {
  if (unit === 'unit') failAst(file, span, `${name} in blocks (b), not sub-voxel units (u)`, 'u');
};
const component = ({ file, span, name }: Field, value: unknown): StructureScalarExpr =>
  (typeof value === 'number' && Number.isFinite(value)) ||
  (typeof value === 'string' && value.length > 0) ||
  deferred(value)
    ? value
    : failAst(file, span, `${name} component`, String(value));

export const scalar = (f: Field) => {
  rejectUnit(f);
  return component(f, f.value);
};
export const vec2 = (f: Field): ExprVec2 => {
  const v = f.value;
  if (!Array.isArray(v) || v.length !== 2)
    return failAst(f.file, f.span, `${f.name} = (x, z)`, String(v));
  return [component(f, v[0]), component(f, v[1])];
};
export const vec3 = (f: Field): ExprVec3 =>
  readVec3(
    f.value,
    (x) => component(f, x),
    () => failAst(f.file, f.span, `${f.name} = (x, y, z)`, String(f.value)),
  );
export const pair = ({ value: v, file, span, name }: Field): IntVec2 => {
  if (!Array.isArray(v) || v.length !== 2)
    return failAst(file, span, `${name} = (x, z)`, String(v));
  if (!v.every(Number.isSafeInteger)) return failAst(file, span, `${name} = (int, int)`, String(v));
  return [v[0], v[1]];
};
export const bool = ({ value, file, span, name }: Field) =>
  typeof value === 'boolean' ? value : failAst(file, span, `${name} = true|false`, String(value));
export const text = ({ value, file, span, name }: Field) =>
  typeof value === 'string' && value.length ? value : failAst(file, span, name, String(value));
export const material = (f: Field) => (f.source && designReference(f.source)) ?? text(f);
export const facing = (f: Field): CardinalFacing =>
  enumField(
    text({ ...f, name: 'scalar ' + CARDINAL_LABEL }),
    CARDINAL_FACINGS,
    f.file,
    f.span,
    CARDINAL_LABEL,
    failAst,
  );
const numeric = (f: Field, label: string, valid: (n: number) => boolean) => {
  rejectUnit(f);
  return typeof f.value === 'number' && valid(f.value)
    ? f.value
    : failAst(f.file, f.span, `${f.name} = <${label}>`, String(f.value));
};
export const int = (f: Field) => numeric(f, 'int', Number.isSafeInteger);
export const num = (f: Field) => numeric(f, 'number', Number.isFinite);
export const subvoxel = ({ value, unit, name, file, span }: Field) => {
  if (typeof value !== 'number' || !Number.isFinite(value))
    return failAst(file, span, `${name} = <number>b or <number>u`, String(value));
  if (unit === 'block' || unit === 'unit') return Math.round(value * (unit === 'block' ? 16 : 1));
  return failAst(file, span, `${name} with explicit unit b or u (e.g. 0.25b or 4u)`, String(value));
};
export const rotate = ({ value, file, span }: Field): BlockRotation =>
  value === 0 || value === 90 || value === 180 || value === 270
    ? value
    : failAst(file, span, 'rotate = 0|90|180|270', String(value));
