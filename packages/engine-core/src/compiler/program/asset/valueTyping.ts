import { exactQuotient, isExactWithinBudget } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';

import {
  AssetExpressionScalarType,
  AssetExpectedType,
  AssetExactNumber,
  AssetValueNumericLimitError,
  AssetExpressionTypeEnvironment,
  AssetValueDiagnostic,
  AssetExpressionCompileResult,
  NumericCallName,
  AssetTypedExpression,
  ScalarInfo,
  VectorInfo,
  COMPARISON_OPS,
  ARITHMETIC_OPS,
  DESIGN_SIGNATURES,
  isDesignCall,
  isNumericCall,
  isAssetColorLiteral,
  isValidExactInput,
  describeAssetType,
  assetScalarInfo,
  assetVectorInfo,
  assetVectorType,
  assetTypeCompatible,
  vectorComponentUnit,
  sharedVectorComponent,
  assetExactNumber,
  immutableSpan,
  diag,
  fitsExpected,
  Expected,
  Expectations,
  childrenOf,
  expectedAt,
  walkExpression,
} from './value';

// --- Expression type-checking (compileAssetExpression) ---

const vectorArity = (expr: ProgramExpr): number | null => {
  if (expr.kind === 'vector') return expr.values.length;
  if (expr.kind === 'call' && (expr.name === 'vec2' || expr.name === 'vec3')) {
    return expr.name === 'vec2' ? 2 : 3;
  }
  return null;
};

const expectedVectorScale = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  expected: Expected,
): Expectations => {
  const vecInfo = expected ? assetVectorInfo(expected) : null;
  if (!vecInfo || (expr.operator !== '*' && expr.operator !== '/')) return undefined;
  const la = vectorArity(expr.left);
  const ra = vectorArity(expr.right);
  if (la !== null && ra === null) return [expected, undefined];
  return ra !== null && la === null ? [undefined, expected] : undefined;
};

const expectedBinaryChildren = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (literalUnit === 'ratio' && (expr.operator === '%' || expected === 'integer'))
    return 'integer';
  if (expr.operator === '+' || expr.operator === '-') return expected;
  if (expr.operator === '/' && expected) {
    const info = assetScalarInfo(expected);
    if (info && info.unit !== 'plain') return [expected, undefined];
  }
  return expectedVectorScale(expr, expected);
};

const expectedComponent = (
  expected: Expected,
  arity: number,
): AssetExpressionScalarType | undefined => {
  const info = expected ? assetVectorInfo(expected) : null;
  return info && info.arity === arity ? info.component : undefined;
};

const expectedCallChildren = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (isDesignCall(expr.name)) {
    const { contextual, inputs } = DESIGN_SIGNATURES[expr.name];
    if (contextual) return inputs;
    return literalUnit === 'ratio'
      ? inputs.map((t) => (t === 'integer' ? t : undefined))
      : undefined;
  }
  if (expr.name === 'vec2') return expectedComponent(expected, 2);
  if (expr.name === 'vec3') return expectedComponent(expected, 3);
  return expected && assetScalarInfo(expected) ? expected : undefined;
};

const expectedMemberChildren = (object: ProgramExpr, expected: Expected): Expectations => {
  const arity = vectorArity(object);
  const scalar = expected ? assetScalarInfo(expected) : null;
  const comp = scalar ? vectorComponentUnit(scalar.unit) : null;
  return arity !== null && comp !== null ? (assetVectorType(arity, comp) ?? undefined) : undefined;
};

const expectedChildren = (
  expr: ProgramExpr,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expectations => {
  if (expr.kind === 'unary') return expected && assetScalarInfo(expected) ? expected : undefined;
  if (expr.kind === 'member') return expectedMemberChildren(expr.object, expected);
  if (expr.kind === 'vector') return expectedComponent(expected, expr.values.length);
  if (expr.kind === 'call') return expectedCallChildren(expr, expected, literalUnit);
  if (expr.kind === 'binary') return expectedBinaryChildren(expr, expected, literalUnit);
  return undefined;
};

const validateNumberLiteral = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  diagnostics: AssetValueDiagnostic[],
): AssetExactNumber | null => {
  if (!isValidExactInput(expr.numerator, expr.denominator, expr.unit) || expr.denominator === 0n) {
    diagnostics.push(
      diag(
        'asset.value.invalid-number',
        'Numeric literal has an invalid exact shape or unit.',
        expr.span,
      ),
    );
    return null;
  }
  if (!isExactWithinBudget(expr.numerator, expr.denominator)) {
    diagnostics.push(
      diag(
        'asset.value.rational-limit',
        'Numeric literal exceeds the exact arithmetic budget.',
        expr.span,
      ),
    );
    return null;
  }
  try {
    return assetExactNumber(expr.numerator, expr.denominator, expr.unit);
  } catch (error) {
    const limited = error instanceof AssetValueNumericLimitError;
    diagnostics.push(
      diag(
        limited ? 'asset.value.rational-limit' : 'asset.value.invalid-number',
        limited
          ? 'Numeric literal exceeds the exact arithmetic budget.'
          : 'Numeric literal has an invalid exact shape or unit.',
        expr.span,
      ),
    );
    return null;
  }
};

const typeNumberNode = (
  expr: Extract<ProgramExpr, { readonly kind: 'number' }>,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const initial = validateNumberLiteral(expr, diagnostics);
  if (!initial) return null;
  const defaultType: AssetExpressionScalarType =
    initial.unit === 'plain' ? (initial.denominator === 1n ? 'integer' : 'plain') : initial.unit;
  if (expected === undefined) {
    return freeze({
      kind: 'number',
      type: defaultType,
      value: initial,
      span: immutableSpan(expr.span),
    });
  }
  const expectedInfo = assetScalarInfo(expected);
  if (!expectedInfo) {
    diagnostics.push(
      diag(
        'asset.value.type-mismatch',
        'A scalar literal cannot satisfy a vector or aggregate type.',
        expr.span,
      ),
    );
    return null;
  }
  if (initial.unit === 'plain' && expr.rawUnit === '' && expectedInfo.unit !== 'plain') {
    return freeze({
      kind: 'number',
      type: expectedInfo.type,
      value: assetExactNumber(initial.numerator, initial.denominator, expectedInfo.unit),
      span: immutableSpan(expr.span),
    });
  }
  if (
    initial.unit === expectedInfo.unit &&
    (!expectedInfo.integral || initial.denominator === 1n)
  ) {
    return freeze({
      kind: 'number',
      type: expectedInfo.type,
      value: initial,
      span: immutableSpan(expr.span),
    });
  }
  diagnostics.push(
    diag(
      'asset.value.unit-mismatch',
      `Numeric literal unit does not satisfy expected type "${expected}".`,
      expr.span,
    ),
  );
  return null;
};

const typedScalarDivision = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  l: ScalarInfo,
  r: ScalarInfo,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  if (r.unit !== 'plain' && r.unit !== 'ratio' && l.unit !== r.unit) {
    diagnostics.push(
      diag(
        'asset.value.unit-mismatch',
        'Division requires a plain divisor or matching units.',
        expr.span,
      ),
    );
    return null;
  }
  if (l.unit === 'plain' && r.unit === 'ratio') return 'ratio';
  if (r.unit !== l.unit || l.unit === 'ratio') return l.type;
  const ln = left.kind === 'number' ? left.value : null;
  const rn = right.kind === 'number' ? right.value : null;
  if (!ln || !rn || rn.numerator === 0n) {
    diagnostics.push(
      diag(
        'asset.value.invalid-type',
        'A plain division result requires an exact integral result or dimensional context.',
        expr.span,
      ),
    );
    return null;
  }
  const exact = exactQuotient(ln, rn, 'plain');
  if (!exact.ok) {
    diagnostics.push(diag(`asset.value.${exact.error}`, exact.message, expr.span));
    return null;
  }
  if (exact.value.denominator !== 1n) {
    diagnostics.push(
      diag(
        'asset.value.invalid-type',
        'A plain division result must be an exact integer.',
        expr.span,
      ),
    );
    return null;
  }
  return 'integer';
};

const resolveScalarMulType = (
  span: SourceSpan,
  l: ScalarInfo,
  r: ScalarInfo,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  const lDim = l.unit !== 'plain' && l.unit !== 'ratio';
  const rDim = r.unit !== 'plain' && r.unit !== 'ratio';
  if (lDim && rDim) {
    diagnostics.push(
      diag(
        'asset.value.invalid-operator',
        'Multiplication may have at most one dimensional operand.',
        span,
      ),
    );
    return null;
  }
  if (l.unit === 'plain') return r.type;
  if (r.unit === 'plain') return l.type;
  return l.unit === 'ratio' ? r.type : l.type;
};

const resolveScalarOpType = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  l: ScalarInfo,
  r: ScalarInfo,
  diagnostics: AssetValueDiagnostic[],
): AssetExpressionScalarType | null => {
  if (expr.operator === '+' || expr.operator === '-') {
    if (l.unit !== r.unit) {
      diagnostics.push(
        diag(
          'asset.value.unit-mismatch',
          'Arithmetic operands must use compatible units.',
          expr.span,
        ),
      );
      return null;
    }
    return l.unit === 'plain' && l.integral && r.integral ? 'integer' : l.unit;
  }
  if (expr.operator === '*') return resolveScalarMulType(expr.span, l, r, diagnostics);
  if (expr.operator === '/') return typedScalarDivision(expr, left, right, l, r, diagnostics);
  if (l.unit !== 'plain' || r.unit !== 'plain' || !l.integral || !r.integral) {
    diagnostics.push(
      diag(
        'asset.value.invalid-operator',
        'Remainder requires exact integer plain operands.',
        expr.span,
      ),
    );
    return null;
  }
  return 'integer';
};

const typedScalarBinary = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const l = assetScalarInfo(left.type);
  const r = assetScalarInfo(right.type);
  if (!l || !r || !ARITHMETIC_OPS.has(expr.operator)) {
    diagnostics.push(
      diag(
        'asset.value.invalid-operator',
        `Operator "${expr.operator}" is not valid for these operand types.`,
        expr.span,
      ),
    );
    return null;
  }
  const type = resolveScalarOpType(expr, left, right, l, r, diagnostics);
  if (!type || !fitsExpected(type, expected, expr.span, diagnostics)) return null;
  return freeze({
    kind: 'binary',
    operator: expr.operator,
    left,
    right,
    type,
    span: immutableSpan(expr.span),
  });
};

const typedComparison = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const op = expr.operator;
  const l = assetScalarInfo(left.type);
  const r = assetScalarInfo(right.type);
  const eq = op === '==' || op === '!=';
  const ok =
    l && r
      ? l.unit === r.unit
      : eq &&
        (assetTypeCompatible(left.type, right.type) || assetTypeCompatible(right.type, left.type));
  if (!ok || (!eq && (!l || !r))) {
    diagnostics.push(
      diag(
        'asset.value.type-mismatch',
        'Comparison operands must have compatible numeric or equality types.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected('bool', expected, expr.span, diagnostics)
    ? freeze({
        kind: 'binary',
        operator: op,
        left,
        right,
        type: 'bool',
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedVectorPair = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  lv: VectorInfo,
  rv: VectorInfo,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (lv.arity !== rv.arity || lv.component !== rv.component) {
    diagnostics.push(
      diag(
        'asset.value.unit-mismatch',
        'Vector operands must have the same shape and unit.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(lv.type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'binary',
        operator: expr.operator,
        left,
        right,
        type: lv.type,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedVectorScale = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  lv: VectorInfo | null,
  rv: VectorInfo | null,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const vec = (lv ?? rv)!;
  const scalar = lv ? assetScalarInfo(right.type) : assetScalarInfo(left.type);
  if (
    !scalar ||
    (scalar.unit !== 'plain' && scalar.unit !== 'ratio') ||
    (expr.operator === '/' && !lv)
  ) {
    diagnostics.push(
      diag(
        'asset.value.invalid-operator',
        'Vector scaling requires a plain or ratio scalar operand.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(vec.type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'binary',
        operator: expr.operator,
        left,
        right,
        type: vec.type,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedBinary = (
  expr: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  left: AssetTypedExpression,
  right: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const op = expr.operator;
  if (COMPARISON_OPS.has(op)) return typedComparison(expr, left, right, expected, diagnostics);
  const lv = assetVectorInfo(left.type);
  const rv = assetVectorInfo(right.type);
  if ((op === '+' || op === '-') && lv && rv)
    return typedVectorPair(expr, left, right, lv, rv, expected, diagnostics);
  if ((op === '*' || op === '/') && (lv || rv))
    return typedVectorScale(expr, left, right, lv, rv, expected, diagnostics);
  return typedScalarBinary(expr, left, right, expected, diagnostics);
};

const typedVectorCall = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  name: 'vec2' | 'vec3',
  children: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const arity = name === 'vec2' ? 2 : 3;
  if (children.length !== arity) {
    diagnostics.push(
      diag('asset.value.invalid-call', `${name} requires exactly ${arity} arguments.`, expr.span),
    );
    return null;
  }
  const comps = children.map((c) => assetScalarInfo(c.type)?.type ?? null);
  const comp = comps.some((c) => c === null)
    ? null
    : sharedVectorComponent(comps as AssetExpressionScalarType[]);
  const type = comp ? assetVectorType(arity, comp) : null;
  if (!type) {
    diagnostics.push(
      diag(
        'asset.value.invalid-vector',
        'Vector arguments must be numeric with one shared unit.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'call',
        name,
        args: freeze([...children]),
        type,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedNumericCall = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  name: NumericCallName,
  children: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const arityOk =
    name === 'abs'
      ? children.length === 1
      : name === 'clamp'
        ? children.length === 3
        : children.length >= 1;
  if (!arityOk) {
    diagnostics.push(
      diag('asset.value.invalid-call', `${name} received an invalid argument count.`, expr.span),
    );
    return null;
  }
  const first = assetScalarInfo(children[0]!.type);
  if (!first || children.some((c) => assetScalarInfo(c.type)?.unit !== first.unit)) {
    diagnostics.push(
      diag(
        'asset.value.unit-mismatch',
        `${name} arguments must use one shared numeric unit.`,
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(first.type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'call',
        name,
        args: freeze([...children]),
        type: first.type,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedCall = (
  expr: Extract<ProgramExpr, { readonly kind: 'call' }>,
  children: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (isDesignCall(expr.name)) {
    const { inputs, type } = DESIGN_SIGNATURES[expr.name];
    if (children.length !== inputs.length || children.some((c, i) => c.type !== inputs[i])) {
      diagnostics.push(
        diag(
          'asset.value.invalid-call',
          `${expr.name} requires (${inputs.join(', ')}).`,
          expr.span,
        ),
      );
      return null;
    }
    return fitsExpected(type, expected, expr.span, diagnostics)
      ? freeze({
          kind: 'call',
          name: expr.name,
          args: freeze([...children]),
          type,
          span: immutableSpan(expr.span),
        })
      : null;
  }
  if (expr.name === 'vec2' || expr.name === 'vec3')
    return typedVectorCall(expr, expr.name, children, expected, diagnostics);
  if (isNumericCall(expr.name))
    return typedNumericCall(expr, expr.name, children, expected, diagnostics);
  diagnostics.push(
    diag('asset.value.unknown-call', `Unknown expression function "${expr.name}".`, expr.span),
  );
  return null;
};

const typedVectorExpr = (
  expr: Extract<ProgramExpr, { readonly kind: 'vector' }>,
  typed: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const comps = typed.map((c) => assetScalarInfo(c.type)?.type ?? null);
  const comp =
    (typed.length === 2 || typed.length === 3 || typed.length === 4) &&
    !comps.some((c) => c === null)
      ? sharedVectorComponent(comps as AssetExpressionScalarType[])
      : null;
  const type = comp ? assetVectorType(typed.length, comp) : null;
  if (!type) {
    diagnostics.push(
      diag(
        'asset.value.invalid-vector',
        'Vector components must be numeric with one shared unit.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(type, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'vector',
        type,
        values: freeze([...typed]),
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedMemberExpr = (
  expr: Extract<ProgramExpr, { readonly kind: 'member' }>,
  object: AssetTypedExpression,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const info = assetVectorInfo(object.type);
  const index = expr.member === 'x' ? 0 : expr.member === 'y' ? 1 : 2;
  if (!info || index >= info.arity) {
    diagnostics.push(
      diag(
        'asset.value.invalid-member',
        'Vector member access requires a valid vector component.',
        expr.span,
      ),
    );
    return null;
  }
  return fitsExpected(info.component, expected, expr.span, diagnostics)
    ? freeze({
        kind: 'member',
        object,
        member: expr.member,
        type: info.component,
        span: immutableSpan(expr.span),
      })
    : null;
};

const typedCompound = (
  expr: ProgramExpr,
  typed: readonly AssetTypedExpression[],
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (expr.kind === 'unary') {
    const operand = assetScalarInfo(typed[0]!.type);
    if (!operand) {
      diagnostics.push(
        diag(
          'asset.value.invalid-operator',
          'Unary operators require a numeric operand.',
          expr.span,
        ),
      );
      return null;
    }
    return fitsExpected(operand.type, expected, expr.span, diagnostics)
      ? freeze({
          kind: 'unary',
          operator: expr.operator,
          operand: typed[0]!,
          type: operand.type,
          span: immutableSpan(expr.span),
        })
      : null;
  }
  if (expr.kind === 'vector') return typedVectorExpr(expr, typed, expected, diagnostics);
  if (expr.kind === 'call') return typedCall(expr, typed, expected, diagnostics);
  if (expr.kind === 'member') return typedMemberExpr(expr, typed[0]!, expected, diagnostics);
  if (expr.kind === 'binary') return typedBinary(expr, typed[0]!, typed[1]!, expected, diagnostics);
  return null;
};

const compileColorLeaf = (
  current: Extract<ProgramExpr, { readonly kind: 'color' }>,
  expected: Expected,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (!isAssetColorLiteral(current.value)) {
    diagnostics.push(
      diag(
        'asset.value.invalid-type',
        'Color literal must be a six-digit hexadecimal value.',
        current.span,
      ),
    );
    return null;
  }
  return fitsExpected('color', expected, current.span, diagnostics)
    ? freeze({
        kind: 'color',
        type: 'color',
        value: current.value,
        span: immutableSpan(current.span),
      })
    : null;
};

const compileNameLeaf = (
  current: Extract<ProgramExpr, { readonly kind: 'name' }>,
  expected: Expected,
  environment: AssetExpressionTypeEnvironment,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (!environment.has(current.value)) {
    diagnostics.push(
      diag(
        'asset.value.unknown-name',
        'Unknown expression name "' + current.value + '".',
        current.span,
      ),
    );
    return null;
  }
  const type = environment.get(current.value);
  if (type === undefined || describeAssetType(type) === null) {
    diagnostics.push(
      diag(
        'asset.value.invalid-environment',
        'Expression name "' + current.value + '" has an invalid closed type.',
        current.span,
      ),
    );
    return null;
  }
  if (!fitsExpected(type, expected, current.span, diagnostics)) return null;
  return freeze({
    kind: 'name',
    name: current.value,
    type,
    span: immutableSpan(current.span),
  });
};

const promoteRatioInteger = (left: AssetTypedExpression): AssetTypedExpression => {
  const { span } = left;
  const right: AssetTypedExpression = freeze({
    kind: 'number',
    type: 'ratio',
    value: assetExactNumber(1n, 1n, 'ratio'),
    span,
  });
  return freeze({
    kind: 'binary',
    type: 'ratio',
    operator: '*',
    left,
    right,
    span,
  });
};

const numberExpectation = (
  current: Extract<ProgramExpr, { readonly kind: 'number' }>,
  expected: Expected,
  literalUnit: 'plain' | 'ratio',
): Expected => {
  if (literalUnit === 'ratio' && expected === 'integer' && current.unit !== 'plain')
    return undefined;
  if (expected !== undefined || current.unit !== 'plain') return expected;
  return literalUnit === 'ratio' ? 'ratio' : undefined;
};

const compileLeaf = (
  current: ProgramExpr,
  expected: Expected,
  environment: AssetExpressionTypeEnvironment,
  literalUnit: 'plain' | 'ratio',
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null | undefined => {
  if (current.kind === 'number') {
    return typeNumberNode(current, numberExpectation(current, expected, literalUnit), diagnostics);
  }
  if (current.kind === 'boolean') {
    return fitsExpected('bool', expected, current.span, diagnostics)
      ? freeze({
          kind: 'boolean',
          type: 'bool',
          value: current.value,
          span: immutableSpan(current.span),
        })
      : null;
  }
  if (current.kind === 'color') return compileColorLeaf(current, expected, diagnostics);
  if (current.kind === 'string') {
    return fitsExpected('string', expected, current.span, diagnostics)
      ? freeze({
          kind: 'string',
          type: 'string',
          value: current.value,
          span: immutableSpan(current.span),
        })
      : null;
  }
  if (current.kind === 'name') return compileNameLeaf(current, expected, environment, diagnostics);
  return undefined;
};

interface CompileCtx {
  readonly environment: AssetExpressionTypeEnvironment;
  readonly literalUnit: 'plain' | 'ratio';
  readonly values: Map<ProgramExpr, Map<string, AssetTypedExpression>>;
  readonly failedNodes: Map<ProgramExpr, Set<string>>;
  readonly active: Map<ProgramExpr, Set<string>>;
  readonly diagnostics: AssetValueDiagnostic[];
}

const markCompileFail = (c: CompileCtx, node: ProgramExpr, key: string) => {
  const s = c.failedNodes.get(node) ?? new Set<string>();
  s.add(key);
  c.failedNodes.set(node, s);
};

const setCompileVal = (
  c: CompileCtx,
  node: ProgramExpr,
  key: string,
  val: AssetTypedExpression,
) => {
  const m = c.values.get(node) ?? new Map<string, AssetTypedExpression>();
  m.set(key, val);
  c.values.set(node, m);
};

const enterCompile = (c: CompileCtx, current: ProgramExpr, ctx: Expected) => {
  const key = ctx ?? '';
  if (c.values.get(current)?.has(key) || c.failedNodes.get(current)?.has(key))
    return 'done' as const;
  const activeKeys = c.active.get(current) ?? new Set<string>();
  if (activeKeys.has(key)) {
    c.diagnostics.push(
      diag('asset.value.expression-cycle', 'Expression graph contains a cycle.', current.span),
    );
    markCompileFail(c, current, key);
    return 'done' as const;
  }
  const leaf = compileLeaf(current, ctx, c.environment, c.literalUnit, c.diagnostics);
  if (leaf !== undefined) {
    if (leaf === null) markCompileFail(c, current, key);
    else setCompileVal(c, current, key, leaf);
    return 'done' as const;
  }
  activeKeys.add(key);
  c.active.set(current, activeKeys);
  return {
    children: childrenOf(current),
    expectations: expectedChildren(current, ctx, c.literalUnit),
  };
};

const exitCompile = (
  c: CompileCtx,
  current: ProgramExpr,
  ctx: Expected,
  {
    children,
    expectations,
  }: {
    readonly children: readonly ProgramExpr[];
    readonly expectations: Expectations;
  },
) => {
  const key = ctx ?? '';
  if (c.failedNodes.get(current)?.has(key)) return;
  c.active.get(current)?.delete(key);
  const typedChildren = children.map((ch, i) =>
    c.values.get(ch)?.get(expectedAt(expectations, i) ?? ''),
  );
  if (typedChildren.some((ch) => ch === undefined)) return markCompileFail(c, current, key);
  const val = typedCompound(current, typedChildren as AssetTypedExpression[], ctx, c.diagnostics);
  if (!val) return markCompileFail(c, current, key);
  setCompileVal(
    c,
    current,
    key,
    c.literalUnit === 'ratio' && ctx === undefined && val.type === 'integer'
      ? promoteRatioInteger(val)
      : val,
  );
};

export const compileAssetExpression = (
  expression: ProgramExpr,
  environment: AssetExpressionTypeEnvironment,
  expected?: AssetExpectedType,
  literalUnit: 'plain' | 'ratio' = 'plain',
): AssetExpressionCompileResult => {
  const c: CompileCtx = {
    environment,
    literalUnit,
    values: new Map(),
    failedNodes: new Map(),
    active: new Map(),
    diagnostics: [],
  };
  walkExpression<ProgramExpr>(
    expression,
    expected,
    c.diagnostics,
    (cur, ctx) => enterCompile(c, cur, ctx),
    (cur, ctx, branch) => exitCompile(c, cur, ctx, branch),
  );
  const result = c.values.get(expression)?.get(expected ?? '');
  if (c.diagnostics.length > 0) return freeze({ ok: false, diagnostics: freeze(c.diagnostics) });
  if (!result) {
    return freeze({
      ok: false,
      diagnostics: freeze([
        diag('asset.value.invalid-type', 'Expression could not be typed.', expression.span),
      ]),
    });
  }
  return freeze({ ok: true, value: result });
};
