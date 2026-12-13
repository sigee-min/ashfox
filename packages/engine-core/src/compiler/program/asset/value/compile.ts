import { freeze } from '../../../../immutable';
import type { ProgramExpr } from '../../../../project/program/syntax/contract';
import {
  assetExactNumber,
  type AssetExpressionCompileResult,
  type AssetExpressionScalarType,
  type AssetExpressionType,
  type AssetExpressionTypeEnvironment,
  type AssetExpectedType,
  type AssetScalarUnit,
  type AssetTypedExpression,
  type AssetValueDiagnostic,
  type AssetVectorComponentType,
  isAssetColorLiteral,
} from './contract';
import { childrenOf, walkExpression, type Branch, expectedAt, type Expectations } from './children';
import { diagnostic, fitsExpected, immutableSpan } from './diagnostic';
import { designCallSignature, isDesignCall } from './signatures';
import { typedBinary } from './typeBinary';
import { assetScalarInfo, assetVectorInfo, assetVectorType, isAssetExpressionType } from './types';
import { numberNode, typedCall, typedMember, typedVector } from './typing';

interface CompileState {
  readonly literalUnit: 'plain' | 'ratio';
  readonly environment: AssetExpressionTypeEnvironment;
  readonly values: Map<ProgramExpr, Map<string, AssetTypedExpression>>;
  readonly failedNodes: Map<ProgramExpr, Set<string>>;
  readonly active: Map<ProgramExpr, Set<string>>;
  readonly diagnostics: AssetValueDiagnostic[];
}

const failed = (diagnostics: readonly AssetValueDiagnostic[]): AssetExpressionCompileResult =>
  freeze({
    ok: false,
    diagnostics: freeze([...diagnostics]),
  });

const succeeded = (value: AssetTypedExpression): AssetExpressionCompileResult =>
  freeze({ ok: true, value });

const expectedScalar = (
  expected: AssetExpressionType | undefined,
): AssetExpressionType | undefined => {
  if (expected === undefined) return undefined;
  return assetScalarInfo(expected) === null ? undefined : expected;
};

const expectedComponent = (
  expected: AssetExpressionType | undefined,
  arity: number,
): AssetExpressionScalarType | undefined => {
  if (expected === undefined) return undefined;
  const info = assetVectorInfo(expected);
  return info !== null && info.arity === arity ? info.component : undefined;
};

const vectorArity = (expression: ProgramExpr): number | null => {
  if (expression.kind === 'vector') return expression.values.length;
  if (expression.kind === 'call') {
    if (expression.name === 'vec2') return 2;
    if (expression.name === 'vec3') return 3;
  }
  return null;
};

const vectorComponent = (unit: AssetScalarUnit): AssetVectorComponentType | null =>
  unit === 'unit' || unit === 'texel' || unit === 'degree' || unit === 'ratio' ? unit : null;

const expectedMemberChildren = (
  object: ProgramExpr,
  expected: AssetExpressionType | undefined,
): Expectations => {
  const arity = vectorArity(object);
  const scalar = expected === undefined ? null : assetScalarInfo(expected);
  const component = scalar === null ? null : vectorComponent(scalar.unit);
  const inferred = arity === null || component === null ? null : assetVectorType(arity, component);
  return inferred ?? undefined;
};

const expectedCallChildren = (
  expression: Extract<ProgramExpr, { readonly kind: 'call' }>,
  expected: AssetExpressionType | undefined,
  literalUnit: CompileState['literalUnit'],
): Expectations => {
  if (isDesignCall(expression.name)) {
    const { contextual, inputs } = designCallSignature(expression.name);
    if (contextual) return inputs;
    // Keep integer operands plain in cues without inferring dimensions for bare numbers.
    if (literalUnit === 'ratio')
      return inputs.map((type) => (type === 'integer' ? type : undefined));
    return undefined;
  }
  const arity = expression.name === 'vec2' ? 2 : expression.name === 'vec3' ? 3 : null;
  return arity === null ? expectedScalar(expected) : expectedComponent(expected, arity);
};

const expectedVectorScaleChildren = (
  expression: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  expected: AssetExpressionType | undefined,
): Expectations => {
  const expectedInfo = expected === undefined ? null : assetVectorInfo(expected);
  if (expectedInfo === null || (expression.operator !== '*' && expression.operator !== '/')) {
    return undefined;
  }
  const leftArity = vectorArity(expression.left);
  const rightArity = vectorArity(expression.right);
  if (leftArity !== null && rightArity === null) return [expected, undefined];
  if (rightArity !== null && leftArity === null) return [undefined, expected];
  return undefined;
};

const expectedBinaryChildren = (
  expression: Extract<ProgramExpr, { readonly kind: 'binary' }>,
  expected: AssetExpressionType | undefined,
  literalUnit: CompileState['literalUnit'],
): Expectations => {
  // A remainder and its operand subtrees still require plain integers.
  if (literalUnit === 'ratio' && (expression.operator === '%' || expected === 'integer'))
    return 'integer';
  if (expression.operator === '+' || expression.operator === '-') return expected;
  if (expression.operator === '/') {
    const info = expected === undefined ? null : assetScalarInfo(expected);
    if (info !== null && info.unit !== 'plain') return [expected, undefined];
  }
  return expectedVectorScaleChildren(expression, expected);
};

const expectedChildren = (
  expression: ProgramExpr,
  expected: AssetExpressionType | undefined,
  literalUnit: CompileState['literalUnit'],
): Expectations => {
  switch (expression.kind) {
    case 'unary':
      return expectedScalar(expected);
    case 'member':
      return expectedMemberChildren(expression.object, expected);
    case 'vector':
      return expectedComponent(expected, expression.values.length);
    case 'call':
      return expectedCallChildren(expression, expected, literalUnit);
    case 'binary':
      return expectedBinaryChildren(expression, expected, literalUnit);
    default:
      return undefined;
  }
};

const addFailed = (
  failedNodes: Map<ProgramExpr, Set<string>>,
  expression: ProgramExpr,
  key: string,
): void => {
  const keys = failedNodes.get(expression) ?? new Set<string>();
  keys.add(key);
  failedNodes.set(expression, keys);
};

const setTyped = (
  values: Map<ProgramExpr, Map<string, AssetTypedExpression>>,
  expression: ProgramExpr,
  expected: AssetExpressionType | undefined,
  value: AssetTypedExpression,
): void => {
  const entries = values.get(expression) ?? new Map<string, AssetTypedExpression>();
  entries.set(expected ?? '', value);
  values.set(expression, entries);
};

const getTyped = (
  values: Map<ProgramExpr, Map<string, AssetTypedExpression>>,
  expression: ProgramExpr,
  expected: AssetExpressionType | undefined,
): AssetTypedExpression | undefined => values.get(expression)?.get(expected ?? '');

const lookupAssetType = (
  environment: AssetExpressionTypeEnvironment,
  name: string,
): Readonly<{
  readonly status: 'missing' | 'invalid' | 'bound';
  readonly value: AssetExpressionType | null;
}> => {
  try {
    if (
      environment === null ||
      typeof environment !== 'object' ||
      typeof environment.has !== 'function' ||
      typeof environment.get !== 'function'
    ) {
      return { status: 'invalid', value: null };
    }
    if (!environment.has(name)) return { status: 'missing', value: null };
    const type = environment.get(name);
    return type === undefined
      ? { status: 'invalid', value: null }
      : { status: 'bound', value: type };
  } catch {
    return { status: 'invalid', value: null };
  }
};

const compileColorNode = (
  current: Extract<ProgramExpr, { readonly kind: 'color' }>,
  expected: AssetExpressionType | undefined,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (!isAssetColorLiteral(current.value)) {
    diagnostics.push(
      diagnostic(
        'asset.value.invalid-type',
        'Color literal must be a six-digit hexadecimal value.',
        current.span,
      ),
    );
    return null;
  }
  if (!fitsExpected('color', expected, current.span, diagnostics)) return null;
  return freeze({
    kind: 'color',
    type: 'color',
    value: current.value,
    span: immutableSpan(current.span),
  });
};

const compileNameNode = (
  current: Extract<ProgramExpr, { readonly kind: 'name' }>,
  expected: AssetExpressionType | undefined,
  state: CompileState,
): AssetTypedExpression | null => {
  const lookup = lookupAssetType(state.environment, current.value);
  const type = lookup.value;
  if (lookup.status === 'missing') {
    state.diagnostics.push(
      diagnostic(
        'asset.value.unknown-name',
        'Unknown expression name "' + current.value + '".',
        current.span,
      ),
    );
    return null;
  }
  if (lookup.status !== 'bound' || type === null || !isAssetExpressionType(type)) {
    state.diagnostics.push(
      diagnostic(
        'asset.value.invalid-environment',
        'Expression name "' + current.value + '" has an invalid closed type.',
        current.span,
      ),
    );
    return null;
  }
  if (!fitsExpected(type, expected, current.span, state.diagnostics)) return null;
  return freeze({
    kind: 'name',
    name: current.value,
    type,
    span: immutableSpan(current.span),
  });
};

const numberExpectation = (
  current: Extract<ProgramExpr, { kind: 'number' }>,
  expected: AssetExpressionType | undefined,
  state: CompileState,
) => {
  // Explicit dimensions may cancel in a quotient inside an integer operand.
  if (state.literalUnit === 'ratio' && expected === 'integer' && current.unit !== 'plain')
    return undefined;
  if (expected !== undefined || current.unit !== 'plain') return expected;
  return state.literalUnit === 'ratio' ? 'ratio' : undefined;
};

const compileLeafNode = (
  current: ProgramExpr,
  expected: AssetExpressionType | undefined,
  state: CompileState,
): boolean => {
  let value: AssetTypedExpression | null;
  if (current.kind === 'number') {
    value = numberNode(current, numberExpectation(current, expected, state), state.diagnostics);
  } else if (current.kind === 'boolean') {
    value = fitsExpected('bool', expected, current.span, state.diagnostics)
      ? freeze({
          kind: 'boolean',
          type: 'bool',
          value: current.value,
          span: immutableSpan(current.span),
        })
      : null;
  } else if (current.kind === 'color') {
    value = compileColorNode(current, expected, state.diagnostics);
  } else if (current.kind === 'string') {
    value = fitsExpected('string', expected, current.span, state.diagnostics)
      ? freeze({
          kind: 'string',
          type: 'string',
          value: current.value,
          span: immutableSpan(current.span),
        })
      : null;
  } else if (current.kind === 'name') {
    value = compileNameNode(current, expected, state);
  } else return false;

  if (value === null) addFailed(state.failedNodes, current, expected ?? '');
  else setTyped(state.values, current, expected, value);
  return true;
};

const typedUnary = (
  current: Extract<ProgramExpr, { readonly kind: 'unary' }>,
  operandNode: AssetTypedExpression,
  expected: AssetExpressionType | undefined,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  const operand = assetScalarInfo(operandNode.type);
  if (operand === null) {
    diagnostics.push(
      diagnostic(
        'asset.value.invalid-operator',
        'Unary operators require a numeric operand.',
        current.span,
      ),
    );
    return null;
  }
  if (!fitsExpected(operand.type, expected, current.span, diagnostics)) return null;
  return freeze({
    kind: 'unary',
    operator: current.operator,
    operand: operandNode,
    type: operand.type,
    span: immutableSpan(current.span),
  });
};

const typedCompound = (
  current: ProgramExpr,
  typed: readonly AssetTypedExpression[],
  expected: AssetExpressionType | undefined,
  diagnostics: AssetValueDiagnostic[],
): AssetTypedExpression | null => {
  if (current.kind === 'unary') return typedUnary(current, typed[0]!, expected, diagnostics);
  if (current.kind === 'vector') return typedVector(current, typed, expected, diagnostics);
  if (current.kind === 'call') return typedCall(current, typed, expected, diagnostics);
  if (current.kind === 'member') return typedMember(current, typed[0]!, expected, diagnostics);
  if (current.kind === 'binary') {
    return typedBinary(current, typed[0]!, typed[1]!, expected, diagnostics);
  }
  return null;
};

const enterCompileNode = (
  current: ProgramExpr,
  expected: AssetExpressionType | undefined,
  state: CompileState,
): Branch<ProgramExpr> | 'done' => {
  const key = expected ?? '';
  if (
    getTyped(state.values, current, expected) !== undefined ||
    state.failedNodes.get(current)?.has(key)
  )
    return 'done';
  const activeKeys = state.active.get(current) ?? new Set<string>();
  if (activeKeys.has(key)) {
    state.diagnostics.push(
      diagnostic(
        'asset.value.expression-cycle',
        'Expression graph contains a cycle.',
        current.span,
      ),
    );
    addFailed(state.failedNodes, current, key);
    return 'done';
  }
  if (compileLeafNode(current, expected, state)) return 'done';
  activeKeys.add(key);
  state.active.set(current, activeKeys);
  return {
    children: childrenOf(current),
    expectations: expectedChildren(current, expected, state.literalUnit),
  };
};

// Remainder and same-unit division produce integers even in a ratio context.
// Promote the result with exact multiplication by 100% after checking its operands.
const promoteInteger = (left: AssetTypedExpression): AssetTypedExpression => {
  const { span } = left;
  const right: AssetTypedExpression = freeze({
    kind: 'number',
    type: 'ratio',
    value: assetExactNumber(1n, 1n, 'ratio'),
    span,
  });
  return freeze({ kind: 'binary', type: 'ratio', operator: '*', left, right, span });
};

const exitCompileNode = (
  current: ProgramExpr,
  expected: AssetExpressionType | undefined,
  { children, expectations }: Branch<ProgramExpr>,
  state: CompileState,
): void => {
  const key = expected ?? '';
  if (state.failedNodes.get(current)?.has(key)) return;
  state.active.get(current)?.delete(key);
  const typedChildren = children.map((child, index) =>
    getTyped(state.values, child, expectedAt(expectations, index)),
  );
  if (typedChildren.some((child) => child === undefined)) {
    addFailed(state.failedNodes, current, key);
    return;
  }
  const value = typedCompound(
    current,
    typedChildren as AssetTypedExpression[],
    expected,
    state.diagnostics,
  );
  if (value === null) addFailed(state.failedNodes, current, key);
  else if (state.literalUnit === 'ratio' && expected === undefined && value.type === 'integer')
    setTyped(state.values, current, expected, promoteInteger(value));
  else setTyped(state.values, current, expected, value);
};

/** Compile a ProgramExpr without evaluating it or resolving global names. */
export const compileAssetExpression = (
  expression: ProgramExpr,
  environment: AssetExpressionTypeEnvironment,
  expected?: AssetExpectedType,
  literalUnit: 'plain' | 'ratio' = 'plain',
): AssetExpressionCompileResult => {
  const state: CompileState = {
    environment,
    literalUnit,
    values: new Map(),
    failedNodes: new Map(),
    active: new Map(),
    diagnostics: [],
  };
  walkExpression<ProgramExpr>(expression, expected, {
    diagnostics: state.diagnostics,
    enter: (current, context) => enterCompileNode(current, context, state),
    exit: (current, context, branch) => exitCompileNode(current, context, branch, state),
  });
  const result = getTyped(state.values, expression, expected);
  if (state.diagnostics.length > 0) return failed(state.diagnostics);
  if (result === undefined) {
    return failed([
      diagnostic('asset.value.invalid-type', 'Expression could not be typed.', expression.span),
    ]);
  }
  return succeeded(result);
};
