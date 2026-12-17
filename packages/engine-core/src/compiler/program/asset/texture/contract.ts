import { choices, fnv1a32, type DiagnosticDetails } from '@ashfox/internal-contracts';
import type { CylinderLayoutShape } from '../../../../model/cylinderLayout';
import type { Vec3 } from '../../../../model/identity';
import type { TextureAuthoringTelemetry } from '../../../../model/telemetry';
import type { TextureAsset } from '../../../../model/texture';
import type {
  ProgramExpr,
  ProgramProperty,
  ProgramTextureDecl,
} from '../../../../project/program/syntax/contract';
import { PBR_PROPERTY } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { docsHint } from '../../../../project/source/suggest';
import { TEXTURE_MAX_RESOLUTION } from '../../../../textures/limits';
import type { AssetSymbolId, AssetTexelValue, TypedSurface } from '../ir';
import { compileAssetExpression } from '../valueTyping';
import { evaluateAssetExpression } from '../valueEval';
import {
  type AssetExpectedType,
  type AssetExpressionEvaluationResult,
  type AssetExpressionType,
  type AssetValue,
  type AssetValueDiagnostic,
} from '../value';

// ── Shared texture contracts & reporter ──────────────────────────────────────────────────────

export interface BoneTransform {
  readonly origin: Vec3;
  readonly rotation: Vec3;
}

export interface PlaneBasisSpec {
  readonly u: Vec3;
  readonly v: Vec3;
  readonly normal: Vec3;
}

export interface SceneObb {
  readonly id: string;
  readonly chartKey: string | null;
  readonly origin: Vec3;
  readonly size: Vec3;
  readonly pivot: Vec3;
  readonly position: Vec3;
  readonly rotation: Vec3;
  readonly ownerOrigin: Vec3;
  readonly ancestors: readonly BoneTransform[];
  readonly planeBasis?: PlaneBasisSpec;
  readonly cylinder?: CylinderLayoutShape;
  readonly center: Vec3;
  readonly half: Vec3;
  readonly ax: Vec3;
  readonly ay: Vec3;
  readonly az: Vec3;
  readonly aabbMin: Vec3;
  readonly aabbMax: Vec3;
}

export interface AssetTextureChartPlan {
  readonly id: string;
  readonly layout: 'box' | 'flat';
  readonly origin: readonly [number, number];
  readonly width: number;
  readonly height: number;
  readonly density: 1 | 2 | 4;
  readonly coverage: string | null;
  readonly span: SourceSpan;
}

export interface AssetTextureUsage {
  readonly path: string;
  readonly chart: string;
  readonly shape: Readonly<
    | { readonly kind: 'box'; readonly size: readonly [number, number, number] }
    | { readonly kind: 'flat'; readonly size: readonly [number, number] }
  >;
  readonly span: SourceSpan;
}

export interface AssetTexturePlan {
  readonly surfaceSymbol: AssetSymbolId;
  readonly texture: TextureAsset;
  readonly charts: Readonly<Record<string, AssetTextureChartPlan>>;
  readonly telemetry?: TextureAuthoringTelemetry;
}

export type AssetTextureIssue = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => void;

export type TextureReporter = {
  readonly path: string;
  readonly owner: SourceSpan;
  readonly issue: AssetTextureIssue;
  bad: boolean;
  sinkFailed: boolean;
  report: (
    span: SourceSpan,
    code: string,
    message: string,
    hint?: string,
    details?: DiagnosticDetails,
  ) => void;
};

export const createTextureReporter = (
  path: string,
  owner: SourceSpan,
  issue: AssetTextureIssue,
): TextureReporter => {
  const result: TextureReporter = {
    path,
    owner,
    bad: false,
    sinkFailed: false,
    report: (span, code, message, hint, details) =>
      result.issue(path, span, code, message, hint, details),
    issue: (sourcePath, span, code, message, hint, details) => {
      result.bad = true;
      try {
        issue(sourcePath, span, code, message, hint, details);
      } catch (error) {
        result.sinkFailed = true;
        throw error;
      }
    },
  };
  return result;
};

export const propertyIssue =
  (report: TextureReporter): AssetTextureIssue =>
  (_path, span, code, message, hint, details): void =>
    report.report(span, code, message, hint, details);

export const ownEntries = <T>(value: Readonly<Record<string, T>>): readonly [string, T][] =>
  Object.keys(value)
    .sort()
    .map((key) => [key, value[key]!] as [string, T]);

export const integerContract = (
  value: AssetTexelValue,
  report: TextureReporter,
  span: SourceSpan,
  label: string,
): number | null => {
  const exact = value === null || typeof value !== 'object' ? null : value.value;
  if (
    exact === null ||
    typeof exact !== 'object' ||
    typeof exact.numerator !== 'bigint' ||
    typeof exact.denominator !== 'bigint' ||
    typeof exact.unit !== 'string'
  ) {
    report.report(span, 'asset.texture.invalid-contract', label + ' is malformed.');
    return null;
  }
  if (exact.unit !== 'texel' || exact.denominator !== 1n) {
    report.report(span, 'asset.texture.invalid-contract', label + ' must be an integral texel.');
    return null;
  }
  const converted = toSafeNumber(exact.numerator);
  if (converted === null || converted <= 0 || converted > TEXTURE_MAX_RESOLUTION) {
    report.report(span, 'asset.texture.invalid-contract', label + ' is outside the atlas limit.');
    return null;
  }
  return converted;
};

export const surfacePayload = (
  surface: TypedSurface,
  report: TextureReporter,
): ProgramTextureDecl | null => {
  const source = surface.textureSource;
  if (
    source === null ||
    typeof source !== 'object' ||
    source.payload === null ||
    typeof source.payload !== 'object' ||
    !Array.isArray(source.payload.statements)
  ) {
    report.report(
      source?.span ?? surface.span,
      'asset.missing-surface-texture',
      'A concrete surface must directly own a texture payload.',
    );
    return null;
  }
  return source.payload;
};

// ── Expressions, properties, and bounded ratios ──────────────────────────────────────────────

type ExpressionChoices = readonly ['ratio', undefined] | readonly ['bool', 'texel'];

export interface TextureExpressionContext {
  readonly evaluateChoice: (
    expression: ProgramExpr,
    ...choices: ExpressionChoices
  ) => AssetValue | null;
  readonly ownerSpan: SourceSpan;
  readonly types: ReadonlyMap<string, AssetExpressionType>;
  readonly values: ReadonlyMap<string, AssetValue>;
  readonly evaluate: (expression: ProgramExpr, expected?: AssetExpectedType) => AssetValue | null;
}

interface ExpressionScope {
  readonly types: ReadonlyMap<string, AssetExpressionType>;
  readonly values: ReadonlyMap<string, AssetValue>;
  readonly path: string;
  readonly ownerSpan: SourceSpan;
  readonly issue: AssetTextureIssue;
}

const attemptExpression = (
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

const reportExpressionDiagnostics = (
  scope: ExpressionScope,
  diagnostics: readonly AssetValueDiagnostic[],
): null => {
  for (const diagnostic of diagnostics) {
    scope.issue(scope.path, diagnostic.span, diagnostic.code, diagnostic.message);
  }
  return null;
};

export const createTextureExpressionContext = (
  path: string,
  ownerSpan: SourceSpan,
  issue: AssetTextureIssue,
): TextureExpressionContext => {
  const types = new Map<string, AssetExpressionType>();
  const values = new Map<string, AssetValue>();
  const scope: ExpressionScope = { types, values, path, ownerSpan, issue };
  const evaluate: TextureExpressionContext['evaluate'] = (expression, expected) => {
    const result = attemptExpression(scope, expression, expected);
    if (result === null) {
      scope.issue(
        scope.path,
        scope.ownerSpan,
        'asset.texture.invalid-expression',
        'Texture expression is malformed or exceeds the exact value boundary.',
      );
      return null;
    }
    return result.ok ? result.value : reportExpressionDiagnostics(scope, result.diagnostics);
  };
  const evaluateChoice: TextureExpressionContext['evaluateChoice'] = (expression, ...opts) => {
    for (const expected of opts) {
      const result = attemptExpression(scope, expression, expected);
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
    issue(path, ownerSpan, 'asset.texture.invalid-property', 'Texture property is malformed.');
    return false;
  }
  let valid = true;
  if (!allowedSet.has(entry.name)) {
    issue(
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
    issue(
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
    issue(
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
  ) {
    return value.value.numerator;
  }
  issue(
    path,
    span,
    'asset.texture.invalid-integer',
    'Texture value requires an integral ' + expectedUnit + ' number.',
  );
  return null;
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

const toSafeNumber = (value: bigint): number | null => {
  const maximum = BigInt(Number.MAX_SAFE_INTEGER);
  return value < -maximum || value > maximum ? null : Number(value);
};

const evaluateTexelVectorEntries = (
  expression: ProgramExpr,
  context: TextureExpressionContext,
  length: 2 | 3,
): readonly AssetValue[] => {
  if (
    length === 3 &&
    expression.kind === 'vector' &&
    Array.isArray(expression.values) &&
    expression.values.length === 3
  ) {
    return expression.values
      .map((entry) => context.evaluate(entry, 'texel'))
      .filter((entry): entry is AssetValue => entry !== null);
  }
  const value = context.evaluate(expression, 'vec2<texel>');
  return value?.kind === 'vector' ? value.values : [];
};

export const readTexelVector = (
  expression: ProgramExpr,
  context: TextureExpressionContext,
  length: 2 | 3,
  path: string,
  issue: AssetTextureIssue,
  fallback: SourceSpan,
): readonly number[] | null => {
  const values = evaluateTexelVectorEntries(expression, context, length);
  if (values.length !== length || values.some((entry) => entry.kind !== 'number')) {
    issue(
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
      issue(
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

type RatioUse = 'Edge strength' | 'Gradient soft' | 'AO strength' | 'PBR';

const reportInvalidRatio = (
  entry: ProgramProperty,
  use: RatioUse,
  reason: string,
  report: TextureReporter,
): null => {
  if (use === 'PBR') {
    report.report(
      entry.value.span,
      'asset.texture.invalid-pbr',
      `PBR property "${entry.name}" ${reason}`,
      docsHint('surface'),
    );
  } else {
    report.report(entry.value.span, 'asset.texture.invalid-ratio', `${use} ${reason}`);
  }
  return null;
};

export const readBoundedRatio = <T extends number | undefined>(
  entry: ProgramProperty | undefined,
  defaultValue: T,
  use: RatioUse,
  context: TextureExpressionContext,
  report: TextureReporter,
): number | T | null => {
  if (entry === undefined) return defaultValue;
  const pbr = use === 'PBR';
  const value = pbr
    ? context.evaluateChoice(entry.value, 'ratio', undefined)
    : context.evaluate(entry.value, 'ratio');
  if (
    value?.kind !== 'number' ||
    !(value.value.unit === 'ratio' || (pbr && value.value.unit === 'plain')) ||
    value.value.denominator <= 0n
  ) {
    return reportInvalidRatio(entry, use, 'requires a ratio.', report);
  }
  const { numerator, denominator } = value.value;
  const variation = entry.name === PBR_PROPERTY.roughnessVariation;
  const exceedsLimit = variation ? numerator * 10n > denominator * 3n : numerator > denominator;
  if (numerator < 0n || exceedsLimit) {
    return reportInvalidRatio(
      entry,
      use,
      `must be between 0 and ${variation ? '0.3' : '1'}.`,
      report,
    );
  }
  const ratio = Number(numerator) / Number(denominator);
  return pbr ? Math.round(ratio * 10_000) / 10_000 : ratio;
};

// ── Coherent noise & hashing ─────────────────────────────────────────────────────────────────

export interface ClusterDensity {
  readonly numerator: bigint;
  readonly denominator: bigint;
}

export type Point3 = readonly [number, number, number];

const hash3 = (x: number, y: number, z: number, seed: number, stream: number): number => {
  let value =
    Math.imul(x | 0, 0x45d9f3b) ^
    Math.imul(y | 0, 0x119de1f3) ^
    Math.imul(z | 0, 0x3449f5) ^
    Math.imul(seed | 0, 0x27d4eb2d) ^
    Math.imul(stream | 0, 0x165667b1);
  value ^= value >>> 16;
  value = Math.imul(value, 0x45d9f3b);
  value ^= value >>> 13;
  return (value ^ (value >>> 16)) >>> 0;
};

const modulo = (value: number, divisor: number): number => ((value % divisor) + divisor) % divisor;

const interpolateInt = (left: number, right: number, offset: number, scale: number): number =>
  Math.floor((left * (scale - offset) + right * offset) / scale);

export const coatGrain = ([x, y, z]: Point3, seed: number, fur: boolean): number => {
  const radius = fur ? 0 : 2;
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    for (let j = -2; j <= 2; j++) {
      for (let k = -radius; k <= radius; k++) {
        const weight = (radius + 1 - Math.abs(i)) * (3 - Math.abs(j)) * (radius + 1 - Math.abs(k));
        sum += weight * (hash3(x + i, y + j, z + k, seed, fur ? 503 : 419) / 0x100000000 - 0.5);
      }
    }
  }
  return sum / Math.sqrt(fur ? 19 : 19 ** 3);
};

export const coherentValue = (
  point: Point3,
  scale: readonly [number, number, number],
  seed: number,
  stream: number,
): number => {
  const [px, py, pz] = point;
  const [sx, sy, sz] = scale;
  const cx = Math.floor(px / sx);
  const cy = Math.floor(py / sy);
  const cz = Math.floor(pz / sz);
  const fx = modulo(px, sx);
  const fy = modulo(py, sy);
  const fz = modulo(pz, sz);
  const x00 = interpolateInt(
    hash3(cx, cy, cz, seed, stream),
    hash3(cx + 1, cy, cz, seed, stream),
    fx,
    sx,
  );
  const x10 = interpolateInt(
    hash3(cx, cy + 1, cz, seed, stream),
    hash3(cx + 1, cy + 1, cz, seed, stream),
    fx,
    sx,
  );
  const x01 = interpolateInt(
    hash3(cx, cy, cz + 1, seed, stream),
    hash3(cx + 1, cy, cz + 1, seed, stream),
    fx,
    sx,
  );
  const x11 = interpolateInt(
    hash3(cx, cy + 1, cz + 1, seed, stream),
    hash3(cx + 1, cy + 1, cz + 1, seed, stream),
    fx,
    sx,
  );
  return (
    interpolateInt(interpolateInt(x00, x10, fy, sy), interpolateInt(x01, x11, fy, sy), fz, sz) >>> 0
  );
};

export const hashText = (value: string): number => fnv1a32(value);
