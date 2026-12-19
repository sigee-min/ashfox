import {
  evalDesignBuiltin,
  exactQuotient,
  exactScalarBinary,
  mulUnit,
} from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { ProgramBinaryOperator, ProgramExpr } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  ARITHMETIC_OPS,
  COMPARISON_OPS,
  MEMBER_INDEX,
  evalBinary,
  evalCall,
  evalUnary,
  type ExprValue,
} from './valueEval';
import {
  AssetValueNumericLimitError,
  assetBooleanValue,
  assetExactNumber,
  assetNumberValue,
  assetVectorDescriptor,
  assetVectorValue,
  isClosedType,
  isScalarUnit,
  scalarInfo,
  sharedVecComp,
  typeCompatible,
  valueFromExact,
  vecCompUnit,
  vectorType,
  type AssetExactNumber,
  type AssetExpectedType,
  type AssetExpressionEvaluationResult,
  type AssetExpressionType,
  type AssetExpressionTypeEnvironment,
  type AssetNumberValue,
  type AssetValueDiagnostic,
  type AssetValueDiagnosticCode,
  type AssetValueResult,
  type AssetVectorValue,
  type AssetVectorValueType,
  type ScalarExprType,
  type ScalarInfo,
  type ValueEnv,
} from './valueTypes';

export {
  AssetValueNumericLimitError,
  INTEGER_BOUNDARY,
  MAX_SAFE,
  NUMBER_BOUNDARY,
  addExact,
  assetBooleanValue,
  assetExactNumber,
  assetNumberValue,
  assetVectorDescriptor,
  assetVectorValue,
  readExactScalar,
  safeExactQuotient,
  toAssetCanonicalNumber,
} from './valueTypes';
export type {
  AssetBooleanValue,
  AssetColorValue,
  AssetExactNumber,
  AssetExpectedType,
  AssetExpressionEvaluationResult,
  AssetExpressionType,
  AssetExpressionTypeEnvironment,
  AssetNumberValue,
  AssetScalarUnit,
  AssetScalarValueType,
  AssetStringValue,
  AssetValue,
  AssetValueDiagnostic,
  AssetValueDiagnosticCode,
  AssetValueResult,
  AssetVectorValue,
  AssetVectorValueType,
  CanonicalBoundary,
} from './valueTypes';

type TypedSummary = Readonly<{
  type: AssetExpressionType;
  literal?: AssetExactNumber;
}>;
type NodeSummary = Readonly<{
  type: AssetExpressionType;
  literal?: AssetExactNumber;
  value?: ExprValue;
}>;
type Expected = AssetExpressionType | undefined;
type Expectations = Expected | readonly Expected[];

const MAX_EXPRESSION_NODES = 16384;
const NUMERIC_CALL_BOUNDS: Readonly<
  Record<'abs' | 'clamp' | 'min' | 'max', readonly [number, number]>
> = {
  abs: [1, 1],
  clamp: [3, 3],
  min: [1, Infinity],
  max: [1, Infinity],
};
const mirrorSig = {
  inputs: ['vec3<unit>', 'unit'] as const,
  type: 'vec3<unit>' as const,
  contextual: true,
};
const DESIGN_SIGNATURES = {
  texels: { inputs: ['unit', 'integer'] as const, type: 'texel' as const, contextual: false },
  mirror_x: mirrorSig,
  mirror_y: mirrorSig,
  mirror_z: mirrorSig,
  box_origin: {
    inputs: ['vec3<unit>', 'vec3<unit>', 'vec3<ratio>'] as const,
    type: 'vec3<unit>' as const,
    contextual: true,
  },
} as const;

const pushDiag = (
  out: AssetValueDiagnostic[],
  code: AssetValueDiagnosticCode,
  message: string,
  span: SourceSpan,
): null => {
  out.push(freeze({ code, message, span }));
  return null;
};

const fitsExpected = (
  actual: AssetExpressionType,
  expected: Expected,
  span: SourceSpan,
  out: AssetValueDiagnostic[],
): boolean =>
  expected === undefined || typeCompatible(actual, expected)
    ? true
    : (pushDiag(
        out,
        'asset.value.type-mismatch',
        `Expression type "${actual}" does not satisfy expected type "${expected}".`,
        span,
      ),
      false);

export const exprChildren = (expr: ProgramExpr): readonly ProgramExpr[] => {
  if (expr.kind === 'unary') return [expr.operand];
  if (expr.kind === 'binary') return [expr.left, expr.right];
  if (expr.kind === 'member') return [expr.object];
  if (expr.kind === 'vector') return Array.isArray(expr.values) ? expr.values : [];
  if (expr.kind === 'call') return Array.isArray(expr.args) ? expr.args : [];
  return [];
};

export const dottedExprName = (expr: ProgramExpr): string | null => {
  if (expr.kind === 'name') return expr.value;
  if (expr.kind !== 'member') return null;
  const obj = dottedExprName(expr.object);
  return obj === null ? null : `${obj}.${expr.member}`;
};

const vectorArity = (expr: ProgramExpr): number | null =>
  expr.kind === 'vector'
    ? expr.values.length
    : expr.kind === 'call' && (expr.name === 'vec2' || expr.name === 'vec3')
      ? expr.name === 'vec2'
        ? 2
        : 3
      : null;

const expectedComponent = (expected: Expected, arity: number): ScalarExprType | undefined => {
  const info = expected ? assetVectorDescriptor(expected) : null;
  return info?.arity === arity ? info.component : undefined;
};

const expectedBinaryChildren = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (literalUnit === 'ratio' && (expr.operator === '%' || expected === 'integer'))
    return 'integer';
  if (expr.operator === '+' || expr.operator === '-') return expected;
  if (expr.operator === '/' && expected && (scalarInfo(expected)?.unit ?? 'plain') !== 'plain')
    return [expected, undefined];
  if (
    !expected ||
    !assetVectorDescriptor(expected) ||
    (expr.operator !== '*' && expr.operator !== '/')
  )
    return undefined;
  const [la, ra] = [vectorArity(expr.left), vectorArity(expr.right)];
  return la !== null && ra === null
    ? [expected, undefined]
    : ra !== null && la === null
      ? [undefined, expected]
      : undefined;
};

const expectedChildren = (
  expr: ProgramExpr,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (expr.kind === 'unary') return expected && scalarInfo(expected) ? expected : undefined;
  if (expr.kind === 'vector') return expectedComponent(expected, expr.values.length);
  if (expr.kind === 'binary') return expectedBinaryChildren(expr, expected, literalUnit);
  if (expr.kind === 'call') {
    if (Object.hasOwn(DESIGN_SIGNATURES, expr.name)) {
      const { contextual, inputs } = DESIGN_SIGNATURES[expr.name as keyof typeof DESIGN_SIGNATURES];
      if (contextual) return inputs;
      return literalUnit === 'ratio'
        ? inputs.map((t) => (t === 'integer' ? t : undefined))
        : undefined;
    }
    if (expr.name === 'vec2' || expr.name === 'vec3')
      return expectedComponent(expected, expr.name === 'vec2' ? 2 : 3);
    return expected && scalarInfo(expected) ? expected : undefined;
  }
  if (expr.kind !== 'member') return undefined;
  const arity = vectorArity(expr.object);
  const comp = expected ? vecCompUnit(scalarInfo(expected)?.unit ?? 'plain') : null;
  return arity !== null && comp !== null ? (vectorType(arity, comp) ?? undefined) : undefined;
};

// ── Type resolution ──────────────────────────────────────────────────────────────────────────

const scalarTypeFromExact = (exact: AssetExactNumber): ScalarExprType =>
  exact.unit === 'plain' ? (exact.denominator === 1n ? 'integer' : 'plain') : exact.unit;

const toExactSummary = (
  value: { readonly numerator: bigint; readonly denominator: bigint; readonly unit: string },
  fail: (code: AssetValueDiagnosticCode, message: string) => null,
): TypedSummary | null => {
  if (!isScalarUnit(value.unit))
    return fail('asset.value.invalid-type', 'Numeric result is outside the closed value ABI.');
  const literal = freeze({
    numerator: value.numerator,
    denominator: value.denominator,
    unit: value.unit,
  });
  return { type: scalarTypeFromExact(literal), literal };
};

const resolveNumberNode = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
  evalMode: boolean,
  out: AssetValueDiagnostic[],
): NodeSummary | null => {
  const fail = (code: AssetValueDiagnosticCode, message: string): null =>
    pushDiag(out, code, message, expr.span);
  let initial: AssetExactNumber;
  try {
    initial = assetExactNumber(expr.numerator, expr.denominator, expr.unit);
  } catch (err) {
    return err instanceof AssetValueNumericLimitError
      ? fail('asset.value.rational-limit', 'Numeric literal exceeds the exact arithmetic budget.')
      : fail('asset.value.invalid-number', 'Numeric literal has an invalid exact shape or unit.');
  }
  const effExpected =
    literalUnit === 'ratio' && expected === 'integer' && expr.unit !== 'plain'
      ? undefined
      : expected === undefined && expr.unit === 'plain' && literalUnit === 'ratio'
        ? 'ratio'
        : expected;
  let exact = initial;
  let type: ScalarExprType;
  if (effExpected === undefined) {
    type = scalarTypeFromExact(initial);
  } else {
    const info = scalarInfo(effExpected);
    if (!info)
      return fail(
        'asset.value.type-mismatch',
        'A scalar literal cannot satisfy a vector or aggregate type.',
      );
    if (initial.unit === 'plain' && expr.rawUnit === '' && info.unit !== 'plain') {
      exact = freeze({
        numerator: initial.numerator,
        denominator: initial.denominator,
        unit: info.unit,
      });
      type = info.type;
    } else if (initial.unit === info.unit && (!info.integral || initial.denominator === 1n)) {
      type = info.type;
    } else
      return fail(
        'asset.value.unit-mismatch',
        `Numeric literal unit does not satisfy expected type "${effExpected}".`,
      );
  }
  if (!evalMode) return { type, literal: exact };
  if (exact.unit === 'plain' && exact.denominator !== 1n)
    return { type, literal: exact, value: { kind: 'exact', value: exact } };
  const value = valueFromExact(exact);
  return value
    ? { type, literal: exact, value }
    : fail('asset.value.invalid-type', 'Numeric node is outside the closed value ABI.');
};

const resolveExactBinary = (
  op: ProgramBinaryOperator,
  left: AssetExactNumber,
  right: AssetExactNumber,
  fail: (code: AssetValueDiagnosticCode, message: string) => null,
): TypedSummary | null => {
  const res = exactScalarBinary(op, left, right);
  if (!res.ok) return fail(`asset.value.${res.error}`, res.message);
  return res.value.kind === 'number'
    ? toExactSummary(res.value, fail)
    : fail('asset.value.invalid-operator', 'Operator is not valid for exact scalar operands.');
};

const resolveDivisionType = (
  left: NodeSummary,
  right: NodeSummary,
  l: ScalarInfo,
  r: ScalarInfo,
  fail: (code: AssetValueDiagnosticCode, message: string) => null,
): TypedSummary | null => {
  if (r.unit !== 'plain' && r.unit !== 'ratio' && l.unit !== r.unit)
    return fail(
      'asset.value.unit-mismatch',
      'Division requires a plain divisor or matching units.',
    );
  if (l.unit === 'plain' && r.unit === 'ratio') return { type: 'ratio' };
  const hasDivisor =
    left.literal !== undefined && right.literal !== undefined && right.literal.numerator !== 0n;
  if (r.unit !== l.unit || l.unit === 'ratio') {
    if (!hasDivisor || l.unit === 'ratio') return { type: l.type };
    const exact = exactQuotient(left.literal!, right.literal!, l.unit);
    return exact.ok
      ? toExactSummary(exact.value, fail)
      : fail(`asset.value.${exact.error}`, exact.message);
  }
  if (!hasDivisor)
    return fail(
      'asset.value.invalid-type',
      'A plain division result requires an exact integral result or dimensional context.',
    );
  const exact = exactQuotient(left.literal!, right.literal!, 'plain');
  if (!exact.ok) return fail(`asset.value.${exact.error}`, exact.message);
  return exact.value.denominator === 1n
    ? toExactSummary(exact.value, fail)
    : fail('asset.value.invalid-type', 'A plain division result must be an exact integer.');
};

const resolveScalarOpType = (
  op: ProgramBinaryOperator,
  left: NodeSummary,
  right: NodeSummary,
  l: ScalarInfo,
  r: ScalarInfo,
  fail: (code: AssetValueDiagnosticCode, message: string) => null,
): TypedSummary | null => {
  if (op === '+' || op === '-') {
    if (l.unit !== r.unit)
      return fail('asset.value.unit-mismatch', 'Arithmetic operands must use compatible units.');
    return left.literal && right.literal
      ? resolveExactBinary(op, left.literal, right.literal, fail)
      : { type: l.unit === 'plain' && l.integral && r.integral ? 'integer' : l.unit };
  }
  if (op === '*') {
    const unit = mulUnit(l.unit, r.unit);
    if (!unit)
      return fail(
        'asset.value.invalid-operator',
        'Multiplication may have at most one dimensional operand.',
      );
    if (left.literal && right.literal)
      return resolveExactBinary('*', left.literal, right.literal, fail);
    const plainType = l.integral && r.integral ? 'integer' : 'plain';
    return { type: unit === 'plain' ? plainType : unit };
  }
  if (op === '/') return resolveDivisionType(left, right, l, r, fail);
  if (l.unit !== 'plain' || r.unit !== 'plain' || !l.integral || !r.integral)
    return fail('asset.value.invalid-operator', 'Remainder requires exact integer plain operands.');
  return left.literal && right.literal && right.literal.numerator !== 0n
    ? resolveExactBinary('%', left.literal, right.literal, fail)
    : { type: 'integer' };
};

const resolveBinaryType = (
  op: ProgramBinaryOperator,
  span: SourceSpan,
  left: NodeSummary,
  right: NodeSummary,
  out: AssetValueDiagnostic[],
): TypedSummary | null => {
  const fail = (code: AssetValueDiagnosticCode, message: string): null =>
    pushDiag(out, code, message, span);
  const [l, r] = [scalarInfo(left.type), scalarInfo(right.type)];
  if (COMPARISON_OPS.has(op)) {
    const eq = op === '==' || op === '!=';
    const ok =
      l && r
        ? l.unit === r.unit
        : eq && (typeCompatible(left.type, right.type) || typeCompatible(right.type, left.type));
    return ok
      ? { type: 'bool' }
      : fail(
          'asset.value.type-mismatch',
          'Comparison operands must have compatible numeric or equality types.',
        );
  }
  const [lv, rv] = [assetVectorDescriptor(left.type), assetVectorDescriptor(right.type)];
  if ((op === '+' || op === '-') && lv && rv)
    return lv.arity === rv.arity && lv.component === rv.component
      ? { type: lv.type }
      : fail('asset.value.unit-mismatch', 'Vector operands must have the same shape and unit.');
  if ((op === '*' || op === '/') && (lv || rv)) {
    const scalar = lv ? r : l;
    return scalar && (scalar.unit === 'plain' || scalar.unit === 'ratio') && (op !== '/' || lv)
      ? { type: (lv ?? rv)!.type }
      : fail(
          'asset.value.invalid-operator',
          'Vector scaling requires a plain or ratio scalar operand.',
        );
  }
  if (!l || !r || !ARITHMETIC_OPS.has(op))
    return fail(
      'asset.value.invalid-operator',
      `Operator "${op}" is not valid for these operand types.`,
    );
  return resolveScalarOpType(op, left, right, l, r, fail);
};

const resolveVectorExprType = (
  children: readonly NodeSummary[],
  message: string,
  span: SourceSpan,
  out: AssetValueDiagnostic[],
): AssetVectorValueType | null => {
  const comps = children.map((c) => scalarInfo(c.type)?.type ?? null);
  const comp =
    (children.length === 2 || children.length === 3 || children.length === 4) &&
    !comps.includes(null)
      ? sharedVecComp(comps as ScalarExprType[])
      : null;
  return (
    (comp ? vectorType(children.length, comp) : null) ??
    pushDiag(out, 'asset.value.invalid-vector', message, span)
  );
};

const resolveCallType = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  children: readonly NodeSummary[],
  out: AssetValueDiagnostic[],
): TypedSummary | null => {
  const fail = (code: AssetValueDiagnosticCode, message: string): null =>
    pushDiag(out, code, message, expr.span);
  if (Object.hasOwn(DESIGN_SIGNATURES, expr.name)) {
    const { inputs, type } = DESIGN_SIGNATURES[expr.name as keyof typeof DESIGN_SIGNATURES];
    return children.length === inputs.length && children.every((c, i) => c.type === inputs[i])
      ? { type }
      : fail('asset.value.invalid-call', `${expr.name} requires (${inputs.join(', ')}).`);
  }
  if (expr.name === 'vec2' || expr.name === 'vec3') {
    const arity = expr.name === 'vec2' ? 2 : 3;
    if (children.length !== arity)
      return fail('asset.value.invalid-call', `${expr.name} requires exactly ${arity} arguments.`);
    const type = resolveVectorExprType(
      children,
      'Vector arguments must be numeric with one shared unit.',
      expr.span,
      out,
    );
    return type ? { type } : null;
  }
  if (!Object.hasOwn(NUMERIC_CALL_BOUNDS, expr.name))
    return fail('asset.value.unknown-call', `Unknown expression function "${expr.name}".`);
  const [min, max] = NUMERIC_CALL_BOUNDS[expr.name as keyof typeof NUMERIC_CALL_BOUNDS];
  if (children.length < min || children.length > max)
    return fail('asset.value.invalid-call', `${expr.name} received an invalid argument count.`);
  const first = scalarInfo(children[0]!.type);
  if (!first || children.some((c) => scalarInfo(c.type)?.unit !== first.unit))
    return fail(
      'asset.value.unit-mismatch',
      `${expr.name} arguments must use one shared numeric unit.`,
    );
  if (first.unit !== 'plain') return { type: first.type };
  if (children.every((c) => c.literal !== undefined)) {
    const res = evalDesignBuiltin(
      expr.name,
      children.map((c) => ({
        kind: 'number' as const,
        numerator: c.literal!.numerator,
        denominator: c.literal!.denominator,
        unit: c.literal!.unit,
      })),
    );
    if (!res.ok) return fail(`asset.value.${res.error}`, res.message);
    if (res.value.kind === 'number') return toExactSummary(res.value, fail);
  }
  return { type: children.every((c) => scalarInfo(c.type)?.integral) ? 'integer' : 'plain' };
};

// ── Unified single-pass walker ───────────────────────────────────────────────────────────────

interface WalkContext {
  readonly typeEnv?: AssetExpressionTypeEnvironment;
  readonly valueEnv?: ValueEnv;
  readonly literalUnit: 'plain' | 'ratio';
  readonly diagnostics: AssetValueDiagnostic[];
  readonly results: Map<ProgramExpr, Map<string, NodeSummary>>;
  readonly failed: Map<ProgramExpr, Set<string>>;
  readonly active: Map<ProgramExpr, Set<string>>;
}

interface WalkFrame {
  readonly expression: ProgramExpr;
  readonly expected: Expected;
  readonly children: readonly ProgramExpr[];
  readonly expectations: Expectations;
  next: number;
}

const resolveLeaf = (
  c: WalkContext,
  cur: ProgramExpr,
  expected: Expected,
): NodeSummary | null | undefined => {
  if (cur.kind === 'number')
    return resolveNumberNode(cur, expected, c.literalUnit, c.valueEnv !== undefined, c.diagnostics);
  const fail = (code: AssetValueDiagnosticCode, message: string): null =>
    pushDiag(c.diagnostics, code, message, cur.span);
  if (cur.kind === 'name') {
    if (!(c.valueEnv ?? c.typeEnv!).has(cur.value))
      return fail('asset.value.unknown-name', `Unknown expression name "${cur.value}".`);
    if (c.valueEnv !== undefined) {
      const value = c.valueEnv.get(cur.value)!;
      return fitsExpected(value.type, expected, cur.span, c.diagnostics)
        ? { type: value.type, value }
        : null;
    }
    const type = c.typeEnv!.get(cur.value);
    if (type === undefined || !isClosedType(type))
      return fail(
        'asset.value.invalid-environment',
        `Expression name "${cur.value}" has an invalid closed type.`,
      );
    return fitsExpected(type, expected, cur.span, c.diagnostics) ? { type } : null;
  }
  if (
    cur.kind === 'color' &&
    (typeof cur.value !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(cur.value))
  )
    return fail('asset.value.invalid-type', 'Color literal must be a six-digit hexadecimal value.');
  if (cur.kind !== 'boolean' && cur.kind !== 'color' && cur.kind !== 'string') return undefined;
  const type = cur.kind === 'boolean' ? 'bool' : cur.kind;
  if (!fitsExpected(type, expected, cur.span, c.diagnostics)) return null;
  if (c.valueEnv === undefined) return { type };
  return {
    type,
    value:
      cur.kind === 'boolean'
        ? assetBooleanValue(cur.value)
        : cur.kind === 'color'
          ? freeze({ kind: 'color', type: 'color', value: cur.value })
          : freeze({ kind: 'string', type: 'string', value: cur.value }),
  };
};

const resolveCompoundType = (
  expr: ProgramExpr,
  children: readonly NodeSummary[],
  out: AssetValueDiagnostic[],
): TypedSummary | null => {
  if (expr.kind === 'binary')
    return resolveBinaryType(expr.operator, expr.span, children[0]!, children[1]!, out);
  if (expr.kind === 'unary') {
    const info = scalarInfo(children[0]!.type);
    if (!info)
      return pushDiag(
        out,
        'asset.value.invalid-operator',
        'Unary operators require a numeric operand.',
        expr.span,
      );
    if (!children[0]!.literal) return { type: info.type };
    try {
      const literal =
        expr.operator === '+'
          ? children[0]!.literal
          : assetExactNumber(
              -children[0]!.literal.numerator,
              children[0]!.literal.denominator,
              children[0]!.literal.unit,
            );
      return { type: info.type, literal };
    } catch {
      return pushDiag(
        out,
        'asset.value.rational-limit',
        'Unary arithmetic exceeds the exact numeric budget.',
        expr.span,
      );
    }
  }
  if (expr.kind === 'member') {
    const info = assetVectorDescriptor(children[0]!.type);
    const index = MEMBER_INDEX[expr.member];
    return info && index !== undefined && index < info.arity
      ? { type: info.component }
      : pushDiag(
          out,
          'asset.value.invalid-member',
          'Vector member access requires a valid vector component.',
          expr.span,
        );
  }
  if (expr.kind === 'vector') {
    const type = resolveVectorExprType(
      children,
      'Vector components must be numeric with one shared unit.',
      expr.span,
      out,
    );
    return type ? { type } : null;
  }
  return expr.kind === 'call' ? resolveCallType(expr, children, out) : null;
};

const resolveCompound = (
  c: WalkContext,
  expr: ProgramExpr,
  children: readonly NodeSummary[],
  expected: Expected,
): NodeSummary | null => {
  const resolved = resolveCompoundType(expr, children, c.diagnostics);
  if (!resolved || !fitsExpected(resolved.type, expected, expr.span, c.diagnostics)) return null;
  const { type, literal } = resolved;
  const promote = c.literalUnit === 'ratio' && expected === undefined && type === 'integer';
  const promotedLiteral =
    promote && literal
      ? assetExactNumber(literal.numerator, literal.denominator, 'ratio')
      : literal;
  const exactMeta = promotedLiteral ? { literal: promotedLiteral } : {};
  if (c.valueEnv === undefined) return { type: promote ? 'ratio' : type, ...exactMeta };
  const evaluated =
    expr.kind === 'unary'
      ? evalUnary(expr.operator, children[0]!.value!)
      : expr.kind === 'binary'
        ? evalBinary(expr.operator, children[0]!.value!, children[1]!.value!)
        : expr.kind === 'call'
          ? evalCall(
              expr.name,
              children.map((ch) => ch.value!),
            )
          : expr.kind === 'member'
            ? {
                ok: true as const,
                value: (children[0]!.value as AssetVectorValue).values[MEMBER_INDEX[expr.member]!]!,
              }
            : {
                ok: true as const,
                value: assetVectorValue(
                  children.map((ch) => ch.value as AssetNumberValue),
                  type as AssetVectorValueType,
                ),
              };
  if (!evaluated.ok) return pushDiag(c.diagnostics, evaluated.code, evaluated.message, expr.span);
  const val = evaluated.value;
  if (promote && val.kind === 'number')
    return {
      type: 'ratio',
      ...exactMeta,
      value: assetNumberValue(
        assetExactNumber(val.value.numerator, val.value.denominator, 'ratio'),
      ),
    };
  return { type, ...exactMeta, value: val };
};

const recordResult = (
  c: WalkContext,
  node: ProgramExpr,
  key: string,
  value: NodeSummary | null,
): void => {
  if (value === null) {
    let s = c.failed.get(node);
    if (!s) c.failed.set(node, (s = new Set()));
    s.add(key);
    return;
  }
  let m = c.results.get(node);
  if (!m) c.results.set(node, (m = new Map()));
  m.set(key, value);
};

const enterNode = (
  c: WalkContext,
  expression: ProgramExpr,
  expected: Expected,
): WalkFrame | null => {
  const key = expected ?? '';
  if (c.results.get(expression)?.has(key) || c.failed.get(expression)?.has(key)) return null;
  let activeKeys = c.active.get(expression);
  if (activeKeys?.has(key)) {
    pushDiag(
      c.diagnostics,
      'asset.value.expression-cycle',
      'Expression graph contains a cycle.',
      expression.span,
    );
    recordResult(c, expression, key, null);
    return null;
  }
  const leaf = resolveLeaf(c, expression, expected);
  if (leaf !== undefined) {
    recordResult(c, expression, key, leaf);
    return null;
  }
  if (!activeKeys) c.active.set(expression, (activeKeys = new Set()));
  activeKeys.add(key);
  return {
    expression,
    expected,
    children: exprChildren(expression),
    expectations: expectedChildren(expression, expected, c.literalUnit),
    next: 0,
  };
};

const expectedAt = (ex: Expectations, i: number): Expected => (typeof ex === 'object' ? ex[i] : ex);

const finishFrame = (c: WalkContext, p: WalkFrame): void => {
  const key = p.expected ?? '';
  if (c.failed.get(p.expression)?.has(key)) return;
  c.active.get(p.expression)?.delete(key);
  const summaries = p.children.map((ch, i) =>
    c.results.get(ch)?.get(expectedAt(p.expectations, i) ?? ''),
  );
  if (summaries.includes(undefined)) return recordResult(c, p.expression, key, null);
  recordResult(
    c,
    p.expression,
    key,
    resolveCompound(c, p.expression, summaries as NodeSummary[], p.expected),
  );
};

const runAssetExpression = <T>(
  root: ProgramExpr,
  context: Pick<WalkContext, 'typeEnv' | 'valueEnv' | 'literalUnit'>,
  rootExpected: AssetExpectedType | undefined,
  extract: (summary: NodeSummary | undefined) => T | undefined,
  fallbackMessage: string,
): AssetValueResult<T> => {
  const c: WalkContext = {
    ...context,
    diagnostics: [],
    results: new Map(),
    failed: new Map(),
    active: new Map(),
  };
  const pending: WalkFrame[] = [];
  let [expression, expected, visited]: [ProgramExpr, Expected, number] = [root, rootExpected, 0];
  let summary: NodeSummary | undefined;
  while (true) {
    if (++visited > MAX_EXPRESSION_NODES) {
      pushDiag(
        c.diagnostics,
        'asset.value.expression-limit',
        'Expression exceeds the compiler node budget.',
        expression.span,
      );
      break;
    }
    const frame = enterNode(c, expression, expected);
    if (frame !== null) pending.push(frame);
    while (pending.length > 0) {
      const parent = pending[pending.length - 1]!;
      if (parent.next < parent.children.length) {
        expression = parent.children[parent.next]!;
        expected = expectedAt(parent.expectations, parent.next++);
        break;
      }
      finishFrame(c, pending.pop()!);
    }
    if (pending.length === 0) {
      summary = c.results.get(root)?.get(rootExpected ?? '');
      break;
    }
  }
  if (c.diagnostics.length > 0) return freeze({ ok: false, diagnostics: freeze(c.diagnostics) });
  const value = extract(summary);
  return value === undefined
    ? freeze({
        ok: false,
        diagnostics: freeze([
          freeze({ code: 'asset.value.invalid-type', message: fallbackMessage, span: root.span }),
        ]),
      })
    : freeze({ ok: true, value });
};

export const checkAssetExpression = (
  expression: ProgramExpr,
  environment: AssetExpressionTypeEnvironment,
  expected?: AssetExpectedType,
  literalUnit: 'plain' | 'ratio' = 'plain',
): AssetValueResult<AssetExpressionType> =>
  runAssetExpression(
    expression,
    { typeEnv: environment, literalUnit },
    expected,
    (s) => s?.type,
    'Expression could not be typed.',
  );

export const evaluateAssetExpression = (
  expression: ProgramExpr,
  environment: ValueEnv,
  expected?: AssetExpectedType,
  literalUnit: 'plain' | 'ratio' = 'plain',
): AssetExpressionEvaluationResult =>
  runAssetExpression(
    expression,
    { valueEnv: environment, literalUnit },
    expected,
    (s) => (s && s.type !== 'plain' && s.value && s.value.kind !== 'exact' ? s.value : undefined),
    'Expression could not be evaluated.',
  );
