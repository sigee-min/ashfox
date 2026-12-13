import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import { choices } from '@ashfox/internal-contracts';
import type { ProgramExpr, ProgramProperty } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import {
  type AssetExpectedType,
  type AssetExpressionType,
  type AssetExpressionEvaluationResult,
  type AssetValue,
  type AssetValueDiagnostic,
} from '../value/contract';
import { compileAssetExpression } from '../value/compile';
import { evaluateAssetExpression } from '../value/evaluate';
import { docsHint } from '../../../../project/source/suggest';
import type { AssetTextureIssue } from './contract';

type ExpressionChoices = readonly ['ratio', undefined] | readonly ['bool', 'texel'];

export interface TextureExpressionContext {
  /** The property reader owns the single diagnostic when neither type succeeds. */
  readonly evaluateChoice: (
    expression: ProgramExpr,
    ...choices: ExpressionChoices
  ) => AssetValue | null;
  readonly ownerSpan: SourceSpan;
  readonly types: ReadonlyMap<string, AssetExpressionType>;
  readonly values: ReadonlyMap<string, AssetValue>;
  readonly evaluate: (expression: ProgramExpr, expected?: AssetExpectedType) => AssetValue | null;
}

const safeIssue = (
  issue: AssetTextureIssue,
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
): void => {
  issue(path, span, code, message, hint, details);
};

const diagnosticText = (diagnostic: AssetValueDiagnostic): string => diagnostic.message;

/** Reporting sink for one texture owner's expression diagnostics. */
interface ExpressionScope {
  readonly types: ReadonlyMap<string, AssetExpressionType>;
  readonly values: ReadonlyMap<string, AssetValue>;
  readonly path: string;
  readonly ownerSpan: SourceSpan;
  readonly issue: AssetTextureIssue;
}

const reportMalformed = (scope: ExpressionScope): null => {
  safeIssue(
    scope.issue,
    scope.path,
    scope.ownerSpan,
    'asset.texture.invalid-expression',
    'Texture expression is malformed or exceeds the exact value boundary.',
  );
  return null;
};

const reportDiagnostics = (
  scope: ExpressionScope,
  diagnostics: readonly AssetValueDiagnostic[],
): null => {
  for (const diagnostic of diagnostics)
    safeIssue(
      scope.issue,
      scope.path,
      diagnostic.span,
      diagnostic.code,
      diagnosticText(diagnostic),
    );
  return null;
};

const attempt = (
  scope: ExpressionScope,
  expression: ProgramExpr,
  expected?: AssetExpectedType,
): AssetExpressionEvaluationResult | null => {
  try {
    const compiled = compileAssetExpression(expression, scope.types, expected);
    return compiled.ok ? evaluateAssetExpression(compiled.value, scope.values) : compiled;
  } catch {
    return null;
  }
};

/** Create the expression evaluation context for a surface texture recipe. */
export const createTextureExpressionContext = (
  path: string,
  ownerSpan: SourceSpan,
  issue: AssetTextureIssue,
): TextureExpressionContext => {
  const types = new Map<string, AssetExpressionType>();
  const values = new Map<string, AssetValue>();
  const scope: ExpressionScope = { types, values, path, ownerSpan, issue };
  const evaluate: TextureExpressionContext['evaluate'] = (expression, expected) => {
    const result = attempt(scope, expression, expected);
    if (result === null) return reportMalformed(scope);
    return result.ok ? result.value : reportDiagnostics(scope, result.diagnostics);
  };
  const evaluateChoice: TextureExpressionContext['evaluateChoice'] = (expression, ...choices) => {
    for (const expected of choices) {
      const result = attempt(scope, expression, expected);
      if (result?.ok) return result.value;
    }
    return null;
  };
  return Object.freeze({ ownerSpan, types, values, evaluate, evaluateChoice });
};

const acceptProperty = (
  entry: ProgramProperty,
  allowedSet: ReadonlySet<string>,
  result: Map<string, ProgramProperty>,
  ownerSpan: SourceSpan,
  path: string,
  issue: AssetTextureIssue,
): boolean => {
  if (
    entry === null ||
    typeof entry !== 'object' ||
    typeof entry.name !== 'string' ||
    entry.value === undefined
  ) {
    safeIssue(
      issue,
      path,
      ownerSpan,
      'asset.texture.invalid-property',
      'Texture property is malformed.',
    );
    return false;
  }
  let valid = true;
  if (!allowedSet.has(entry.name)) {
    safeIssue(
      issue,
      path,
      entry.span ?? ownerSpan,
      'asset.texture.unknown-property',
      `Unknown texture property "${entry.name}".`,
      docsHint('surface'),
      choices(entry.name, [...allowedSet]),
    );
    valid = false;
  }
  if (result.has(entry.name)) {
    safeIssue(
      issue,
      path,
      entry.span ?? ownerSpan,
      'asset.texture.duplicate-property',
      'Texture property "' + entry.name + '" is declared more than once.',
    );
    return false;
  }
  result.set(entry.name, entry);
  return valid;
};

export const properties = (
  entries: readonly ProgramProperty[],
  allowed: readonly string[],
  ownerSpan: SourceSpan,
  path: string,
  issue: AssetTextureIssue,
): ReadonlyMap<string, ProgramProperty> | null => {
  if (!Array.isArray(entries)) {
    safeIssue(
      issue,
      path,
      ownerSpan,
      'asset.texture.invalid-properties',
      'Texture properties must be an array.',
    );
    return null;
  }
  const allowedSet = new Set(allowed);
  const result = new Map<string, ProgramProperty>();
  let valid = true;
  for (const entry of entries) {
    if (!acceptProperty(entry, allowedSet, result, ownerSpan, path, issue)) valid = false;
  }
  return valid ? result : null;
};

export const readInteger = (
  expression: ProgramExpr,
  context: TextureExpressionContext,
  expectedUnit: 'plain' | 'texel',
  path: string,
  issue: AssetTextureIssue,
  fallback: SourceSpan,
): bigint | null => {
  const expected: AssetExpectedType = expectedUnit === 'plain' ? 'integer' : 'texel';
  const value = context.evaluate(expression, expected);
  return readIntegerValue(value, expectedUnit, path, issue, expression.span ?? fallback);
};

export const readIntegerValue = (
  value: AssetValue | null,
  expectedUnit: 'plain' | 'texel',
  path: string,
  issue: AssetTextureIssue,
  span: SourceSpan,
): bigint | null => {
  if (
    value?.kind === 'number' &&
    value.value.unit === expectedUnit &&
    value.value.denominator === 1n
  )
    return value.value.numerator;
  safeIssue(
    issue,
    path,
    span,
    'asset.texture.invalid-integer',
    'Texture value requires an integral ' + expectedUnit + ' number.',
  );
  return null;
};

export const toSafeNumber = (value: bigint): number | null => {
  const maximum = BigInt(Number.MAX_SAFE_INTEGER);
  const minimum = -maximum;
  return value < minimum || value > maximum ? null : Number(value);
};

export const readTexelVector = (
  expression: ProgramExpr,
  context: TextureExpressionContext,
  length: 2 | 3,
  path: string,
  issue: AssetTextureIssue,
  fallback: SourceSpan,
): readonly number[] | null => {
  const values: readonly AssetValue[] =
    length === 3 &&
    expression.kind === 'vector' &&
    Array.isArray(expression.values) &&
    expression.values.length === 3
      ? expression.values
          .map((entry) => context.evaluate(entry, 'texel'))
          .filter((entry): entry is AssetValue => entry !== null)
      : (() => {
          const value = context.evaluate(expression, 'vec2<texel>');
          return value?.kind === 'vector' ? value.values : [];
        })();
  if (values.length !== length || values.some((entry) => entry.kind !== 'number')) {
    safeIssue(
      issue,
      path,
      expression.span ?? fallback,
      'asset.texture.invalid-vector',
      'Texture coordinates require an integral texel vector.',
    );
    return null;
  }
  const result: number[] = [];
  for (const entry of values) {
    if (entry.kind !== 'number') return null;
    const converted = toSafeNumber(entry.value.numerator);
    if (entry.value.denominator !== 1n || converted === null) {
      safeIssue(
        issue,
        path,
        expression.span ?? fallback,
        'asset.texture.invalid-vector',
        'Texture coordinates require safe integral texels.',
      );
      return null;
    }
    result.push(converted);
  }
  return Object.freeze(result);
};
