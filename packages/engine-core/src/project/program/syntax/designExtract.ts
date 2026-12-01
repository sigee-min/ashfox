import { freeze } from '../../../immutable';
import type { SourceSpan } from '../../source/contract';
import type { AshfoxExpr, AshfoxNamedBlock, AshfoxStatement, AshfoxUnit } from './blockAst';
import { NUMERIC_DESIGN_BUILTINS, evalDesignBuiltinCall, evalDesignMember } from './designBuiltins';
export { lowerDesignValue } from './designBuiltins';

export type ExportedDesignMap = ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>;

export type DesignCheckFailure = (designName: string, checkName: string, span: SourceSpan) => never;

export interface DesignCheck {
  readonly name: string;
  readonly expr: AshfoxExpr;
  readonly span: SourceSpan;
}

export interface DesignEvalContext {
  readonly external?: (path: string) => EvalValue | null;
  readonly unitKey?: string;
}

export type EvalValue =
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'color'; readonly value: string }
  | {
      readonly kind: 'number';
      readonly numerator: bigint;
      readonly denominator: bigint;
      readonly unit: AshfoxUnit;
    }
  | { readonly kind: 'tuple'; readonly items: readonly EvalValue[] };

type NumberEval = Extract<EvalValue, { readonly kind: 'number' }>;

const gcd = (a: bigint, b: bigint): bigint => {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
};

const makeNumber = (
  numerator: bigint,
  denominator: bigint,
  unit: AshfoxUnit,
  rawUnit = '',
): NumberEval | null => {
  if (denominator === 0n) return null;
  let num = numerator;
  let den = denominator;
  let normUnit = unit;
  if (unit === 'millisecond') {
    den *= 1000n;
    normUnit = 'second';
  } else if (unit === 'cent') {
    den *= 100n;
    normUnit = 'semitone';
  } else if (unit === 'ratio' && rawUnit === '%') {
    den *= 100n;
  }
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const d = gcd(num, den);
  return { kind: 'number', numerator: num / d, denominator: den / d, unit: normUnit };
};

const evalEqual = (left: EvalValue, right: EvalValue): boolean => {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'bool' && right.kind === 'bool') return left.value === right.value;
  if (left.kind === 'string' && right.kind === 'string') return left.value === right.value;
  if (left.kind === 'color' && right.kind === 'color') return left.value === right.value;
  if (left.kind === 'number' && right.kind === 'number') {
    return (
      left.unit === right.unit &&
      left.numerator * right.denominator === right.numerator * left.denominator
    );
  }
  if (left.kind !== 'tuple' || right.kind !== 'tuple') return false;
  return (
    left.items.length === right.items.length &&
    left.items.every((item, idx) => evalEqual(item, right.items[idx]!))
  );
};

const evalRelation = (op: string, left: NumberEval, right: NumberEval): EvalValue | null => {
  if (left.unit !== right.unit) return null;
  const diff = left.numerator * right.denominator - right.numerator * left.denominator;
  if (op === '<') return { kind: 'bool', value: diff < 0n };
  if (op === '<=') return { kind: 'bool', value: diff <= 0n };
  if (op === '>') return { kind: 'bool', value: diff > 0n };
  if (op === '>=') return { kind: 'bool', value: diff >= 0n };
  return null;
};

const evalAddSub = (op: '+' | '-', left: NumberEval, right: NumberEval): NumberEval | null => {
  if (left.unit !== right.unit) return null;
  const num =
    op === '+'
      ? left.numerator * right.denominator + right.numerator * left.denominator
      : left.numerator * right.denominator - right.numerator * left.denominator;
  return makeNumber(num, left.denominator * right.denominator, left.unit);
};

const isDimless = (u: AshfoxUnit): boolean => u === 'plain' || u === 'ratio';

const mulUnit = (l: AshfoxUnit, r: AshfoxUnit): AshfoxUnit | null => {
  if (!isDimless(l) && !isDimless(r)) return null;
  if (l === 'plain') return r;
  if (r === 'plain') return l;
  return l === 'ratio' ? r : l;
};

const divUnit = (l: AshfoxUnit, r: AshfoxUnit): AshfoxUnit | null => {
  if (!isDimless(r) && l !== r) return null;
  if (l === 'ratio' && isDimless(r)) return 'ratio';
  if (l === 'plain' && r === 'ratio') return 'ratio';
  return l === r ? 'plain' : l;
};

const evalMulDivRem = (op: string, left: NumberEval, right: NumberEval): NumberEval | null => {
  if (op === '*') {
    const unit = mulUnit(left.unit, right.unit);
    return unit
      ? makeNumber(left.numerator * right.numerator, left.denominator * right.denominator, unit)
      : null;
  }
  if (op === '/') {
    const unit = divUnit(left.unit, right.unit);
    return unit
      ? makeNumber(left.numerator * right.denominator, left.denominator * right.numerator, unit)
      : null;
  }
  if (op !== '%' || left.unit !== 'plain' || right.unit !== 'plain') return null;
  if (left.denominator !== 1n || right.denominator !== 1n || right.numerator === 0n) return null;
  return makeNumber(left.numerator % right.numerator, 1n, 'plain');
};

const evalArith = (op: string, left: NumberEval, right: NumberEval): NumberEval | null =>
  op === '+' || op === '-' ? evalAddSub(op, left, right) : evalMulDivRem(op, left, right);

const resolvePathExpr = (
  path: string,
  designName: string,
  allDesigns: ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>,
  cache: Map<string, EvalValue | null>,
  active: Set<string>,
  ctx?: DesignEvalContext,
): EvalValue | null => {
  const parts = path.split('.');
  if (parts.some((p) => !p) || parts.length > 3) return null;
  if (parts.length === 3) return ctx?.external ? ctx.external(path) : null;
  const targetDesign = parts.length === 2 ? parts[0]! : designName;
  const fieldName = parts.length === 2 ? parts[1]! : parts[0]!;
  const targetExpr = allDesigns.get(targetDesign)?.get(fieldName);
  if (!targetExpr) return null;
  const key = ctx?.unitKey
    ? `${ctx.unitKey}\u0000${targetDesign}.${fieldName}`
    : `${targetDesign}.${fieldName}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  if (active.has(key)) return null;
  active.add(key);
  const val = evalDesignExpr(targetExpr, targetDesign, allDesigns, cache, active, ctx);
  active.delete(key);
  cache.set(key, val);
  return val;
};

const evalTupleExpr = (
  elements: readonly AshfoxExpr[],
  designName: string,
  allDesigns: ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>,
  cache: Map<string, EvalValue | null>,
  active: Set<string>,
  ctx?: DesignEvalContext,
): EvalValue | null => {
  const items: EvalValue[] = [];
  for (const el of elements) {
    const v = evalDesignExpr(el, designName, allDesigns, cache, active, ctx);
    if (!v) return null;
    items.push(v);
  }
  return { kind: 'tuple', items };
};

const evalBinaryExpr = (
  expr: Extract<AshfoxExpr, { readonly kind: 'binary' }>,
  designName: string,
  allDesigns: ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>,
  cache: Map<string, EvalValue | null>,
  active: Set<string>,
  ctx?: DesignEvalContext,
): EvalValue | null => {
  const left = evalDesignExpr(expr.left, designName, allDesigns, cache, active, ctx);
  const right = evalDesignExpr(expr.right, designName, allDesigns, cache, active, ctx);
  if (!left || !right) return null;
  if (expr.operator === '==') return { kind: 'bool', value: evalEqual(left, right) };
  if (expr.operator === '!=') return { kind: 'bool', value: !evalEqual(left, right) };
  if (left.kind !== 'number' || right.kind !== 'number') return null;
  return evalRelation(expr.operator, left, right) ?? evalArith(expr.operator, left, right);
};

const evalUnaryExpr = (
  expr: Extract<AshfoxExpr, { readonly kind: 'unary' }>,
  designName: string,
  allDesigns: ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>,
  cache: Map<string, EvalValue | null>,
  active: Set<string>,
  ctx?: DesignEvalContext,
): EvalValue | null => {
  const inner = evalDesignExpr(expr.operand, designName, allDesigns, cache, active, ctx);
  if (inner?.kind !== 'number') return null;
  return expr.operator === '-'
    ? makeNumber(-inner.numerator, inner.denominator, inner.unit)
    : inner;
};

const evalCallExpr = (
  expr: Extract<AshfoxExpr, { readonly kind: 'call' }>,
  designName: string,
  allDesigns: ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>,
  cache: Map<string, EvalValue | null>,
  active: Set<string>,
  ctx?: DesignEvalContext,
): EvalValue | null => {
  const args: EvalValue[] = [];
  for (const arg of expr.args) {
    const evaluated = evalDesignExpr(arg, designName, allDesigns, cache, active, ctx);
    if (!evaluated) return null;
    args.push(evaluated);
  }
  return evalDesignBuiltinCall(expr.callee, args, makeNumber);
};

export const evalDesignExpr = (
  expr: AshfoxExpr,
  designName: string,
  allDesigns: ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>,
  cache: Map<string, EvalValue | null>,
  active: Set<string>,
  ctx?: DesignEvalContext,
): EvalValue | null => {
  switch (expr.kind) {
    case 'boolean':
      return { kind: 'bool', value: expr.value };
    case 'string':
      return { kind: 'string', value: expr.value };
    case 'color':
      return { kind: 'color', value: expr.value };
    case 'number':
      return makeNumber(expr.numerator, expr.denominator, expr.unit, expr.rawUnit);
    case 'path':
      return resolvePathExpr(expr.value, designName, allDesigns, cache, active, ctx);
    case 'unary':
      return evalUnaryExpr(expr, designName, allDesigns, cache, active, ctx);
    case 'tuple':
      return evalTupleExpr(expr.elements, designName, allDesigns, cache, active, ctx);
    case 'binary':
      return evalBinaryExpr(expr, designName, allDesigns, cache, active, ctx);
    case 'call':
      return evalCallExpr(expr, designName, allDesigns, cache, active, ctx);
    case 'member': {
      const obj = evalDesignExpr(expr.object, designName, allDesigns, cache, active, ctx);
      return obj ? evalDesignMember(obj, expr.member) : null;
    }
    default:
      return null;
  }
};

const DECLARED_SCALAR_UNITS: ReadonlySet<AshfoxUnit> = new Set([
  'second',
  'millisecond',
  'degree',
  'unit',
  'texel',
  'block',
  'hertz',
  'decibel',
  'lufs',
  'semitone',
  'cent',
  'ratio',
]);

const parseDeclaredFieldUnit = (
  items: readonly Extract<AshfoxStatement, { readonly kind: 'bare' }>['items'][number][],
  eqIndex: number,
): AshfoxUnit | null => {
  const colonIndex = items.findIndex((item) => item.kind === 'symbol' && item.value === ':');
  if (colonIndex < 0 || eqIndex !== colonIndex + 2) return null;
  const typeItem = items[colonIndex + 1];
  if (typeItem?.kind !== 'expr' || typeItem.value.kind !== 'path') return null;
  const name = typeItem.value.value;
  if (name === 'texel_rect') return 'texel';
  return DECLARED_SCALAR_UNITS.has(name as AshfoxUnit) ? (name as AshfoxUnit) : null;
};

const coerceDeclaredUnit = (expr: AshfoxExpr, unit: AshfoxUnit | null): AshfoxExpr => {
  if (!unit) return expr;
  if (expr.kind === 'number') {
    return expr.unit === 'plain' && expr.rawUnit === '' ? { ...expr, unit } : expr;
  }
  if (expr.kind === 'unary') {
    return { ...expr, operand: coerceDeclaredUnit(expr.operand, unit) };
  }
  if (expr.kind === 'tuple') {
    return { ...expr, elements: expr.elements.map((el) => coerceDeclaredUnit(el, unit)) };
  }
  if (expr.kind === 'call' && NUMERIC_DESIGN_BUILTINS.has(expr.callee)) {
    return { ...expr, args: expr.args.map((arg) => coerceDeclaredUnit(arg, unit)) };
  }
  return expr;
};

const extractDesignField = (stmt: AshfoxStatement): readonly [string, AshfoxExpr] | null => {
  if (stmt.kind === 'assign') return [stmt.path, stmt.value];
  if (stmt.kind !== 'bare' || stmt.stmtKind === 'check') return null;
  const eqIndex = stmt.items.findIndex((item) => item.kind === 'symbol' && item.value === '=');
  if (eqIndex < 0) return null;
  const valItem = stmt.items[eqIndex + 1];
  if (valItem?.kind !== 'expr') return null;
  const unit = parseDeclaredFieldUnit(stmt.items, eqIndex);
  return [stmt.stmtKind, coerceDeclaredUnit(valItem.value, unit)];
};

const extractDesignCheck = (stmt: AshfoxStatement): DesignCheck | null => {
  if (stmt.kind !== 'bare' || stmt.stmtKind !== 'check') return null;
  const eqIndex = stmt.items.findIndex((item) => item.kind === 'symbol' && item.value === '=');
  if (eqIndex < 0) return null;
  const valItem = stmt.items[eqIndex + 1];
  if (valItem?.kind !== 'expr') return null;
  const nameItem = stmt.items[0];
  const name =
    nameItem?.kind === 'expr' && nameItem.value.kind === 'path' ? nameItem.value.value : 'check';
  return { name, expr: valItem.value, span: stmt.span };
};

const collectDesignBlock = (
  block: AshfoxNamedBlock,
): {
  readonly fields: ReadonlyMap<string, AshfoxExpr>;
  readonly checks: readonly DesignCheck[];
} => {
  const fields = new Map<string, AshfoxExpr>();
  const checks: DesignCheck[] = [];
  for (const inner of block.block.statements) {
    const check = extractDesignCheck(inner);
    if (check) checks.push(check);
    else {
      const entry = extractDesignField(inner);
      if (entry) fields.set(entry[0], entry[1]);
    }
  }
  return { fields: freeze(fields), checks };
};

export const evalValueToExpr = (val: EvalValue, span: SourceSpan): AshfoxExpr => {
  if (val.kind === 'bool') return { kind: 'boolean', value: val.value, span };
  if (val.kind === 'string') return { kind: 'string', value: val.value, span };
  if (val.kind === 'color') return { kind: 'color', value: val.value, span };
  if (val.kind === 'tuple') {
    return { kind: 'tuple', elements: val.items.map((item) => evalValueToExpr(item, span)), span };
  }
  return {
    kind: 'number',
    numerator: val.numerator,
    denominator: val.denominator,
    text: '',
    unit: val.unit,
    rawUnit: val.unit === 'plain' ? '' : val.unit,
    span,
  };
};

export const resolveFieldsInDesigns = (
  designs: Map<string, ReadonlyMap<string, AshfoxExpr>>,
  cache: Map<string, EvalValue | null>,
  active: Set<string>,
  ctx?: DesignEvalContext,
): void => {
  for (const [designName, fields] of designs) {
    const resolved = new Map<string, AshfoxExpr>();
    for (const [field, expr] of fields) {
      if (
        expr.kind === 'path' ||
        expr.kind === 'unary' ||
        expr.kind === 'binary' ||
        expr.kind === 'tuple' ||
        expr.kind === 'call' ||
        expr.kind === 'member'
      ) {
        const val = evalDesignExpr(expr, designName, designs, cache, active, ctx);
        resolved.set(field, val ? evalValueToExpr(val, expr.span) : expr);
      } else {
        resolved.set(field, expr);
      }
    }
    designs.set(designName, freeze(resolved));
  }
};

export const verifyChecks = (
  out: ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>,
  checksByDesign: readonly {
    readonly designName: string;
    readonly checks: readonly DesignCheck[];
  }[],
  cache: Map<string, EvalValue | null>,
  active: Set<string>,
  onFailure?: DesignCheckFailure,
  ctx?: DesignEvalContext,
): void => {
  for (const { designName, checks } of checksByDesign) {
    for (const check of checks) {
      const res = evalDesignExpr(check.expr, designName, out, cache, active, ctx);
      const passed = ctx ? res?.kind === 'bool' && res.value : res?.kind !== 'bool' || res.value;
      if (passed) continue;
      if (onFailure) onFailure(designName, check.name, check.span);
      throw new Error(`asset.design-check: Design check "${designName}.${check.name}" failed.`);
    }
  }
};

/** Extracts exported `design` AST fields and `check` constraints from an `ashfox 1` module AST. */
export const extractExportedDesignData = (
  statements: readonly AshfoxStatement[],
  onFailure?: DesignCheckFailure,
): {
  readonly designs: ExportedDesignMap;
  readonly checks: Readonly<Record<string, readonly DesignCheck[]>>;
} => {
  const out = new Map<string, ReadonlyMap<string, AshfoxExpr>>();
  const checksByDesign: Array<{
    readonly designName: string;
    readonly checks: readonly DesignCheck[];
  }> = [];
  const checksRecord: Record<string, readonly DesignCheck[]> = {};
  for (const stmt of statements) {
    if (
      stmt.kind !== 'export' ||
      stmt.declaration.blockKind !== 'design' ||
      !stmt.declaration.name
    ) {
      continue;
    }
    const { fields, checks } = collectDesignBlock(stmt.declaration);
    out.set(stmt.declaration.name, fields);
    if (checks.length > 0) {
      checksByDesign.push({ designName: stmt.declaration.name, checks });
      checksRecord[stmt.declaration.name] = checks;
    }
  }
  const cache = new Map<string, EvalValue | null>();
  const active = new Set<string>();
  verifyChecks(out, checksByDesign, cache, active, onFailure);
  resolveFieldsInDesigns(out, cache, active);
  return { designs: freeze(out), checks: checksRecord };
};
