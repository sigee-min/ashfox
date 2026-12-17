import { choices, fnv1a32, type DiagnosticDetails } from '@ashfox/internal-contracts';
import type { CylinderLayoutShape } from '../../../model/cylinderLayout';
import { faceTexelToLocal } from '../../../model/faceTexel';
import type { Vec3 } from '../../../model/identity';
import type { GrainMode, TextureAuthoringTelemetry } from '../../../model/telemetry';
import type { TextureAlphaMask, TextureAsset, TextureCanvasDetail } from '../../../model/texture';
import type {
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureDecl,
  ProgramTexturePalette,
  ProgramTextureStampDecl,
  ProgramTextureStampUse,
} from '../../../project/program/syntax/contract';
import { PBR_PROPERTY, STAMP_USE_KEYS } from '../../../project/program/syntax/contract';
import { modelSchemas } from '../../../project/program/syntax/modelSchema';
import type { SourceSpan } from '../../../project/source/contract';
import { docsHint } from '../../../project/source/suggest';
import {
  MAX_TEXTURE_WORK,
  PRESERVE_RASTER_MAX_DETAILS,
  PRESERVE_RASTER_MAX_TOTAL_DETAILS,
  TEXTURE_MAX_RESOLUTION,
} from '../../../textures/limits';
import { RAMP_PRESETS, relativeLuminance, type RampPreset } from '../../../textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../../textures/paletteRamp';
import { applyPrimitive, primitiveWork } from '../../../textures/shape/mask';
import type { AssetSymbolId, AssetTexelValue, TypedSurface } from './ir';
import {
  compileAssetExpression,
  evaluateAssetExpression,
  type AssetExpectedType,
  type AssetExpressionEvaluationResult,
  type AssetExpressionType,
  type AssetValue,
  type AssetValueDiagnostic,
} from './value';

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

const readIntegerValue = (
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

type Point3 = readonly [number, number, number];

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

const coatGrain = ([x, y, z]: Point3, seed: number, fur: boolean): number => {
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

const coherentValue = (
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

// ── Palette roles & inline paint lowering ────────────────────────────────────────────────────

export type PaletteRole =
  | Readonly<{ readonly kind: 'color'; readonly color: string }>
  | Readonly<{
      readonly kind: 'ramp';
      readonly shadow: string;
      readonly base: string;
      readonly light: string;
      readonly tones: readonly [string, string, string, string, string];
    }>;

const COLOR_LITERAL = /^#[0-9a-f]{6}$/iu;

const readColorList = (
  expression: ProgramExpr,
  context: TextureExpressionContext,
): readonly string[] | null => {
  if (
    expression.kind === 'vector' &&
    Array.isArray(expression.values) &&
    expression.values.length === 3
  ) {
    const values = expression.values.map((entry) => context.evaluate(entry, 'color'));
    return values.every((value) => value?.kind === 'color' && COLOR_LITERAL.test(value.value))
      ? values.map((value) => (value?.kind === 'color' ? value.value.toLowerCase() : '#000000'))
      : null;
  }
  const value = context.evaluate(expression, 'color');
  return value?.kind === 'color' && COLOR_LITERAL.test(value.value)
    ? [value.value.toLowerCase()]
    : null;
};

const rampRole = (
  shadow: string,
  base: string,
  light: string,
): Extract<PaletteRole, { kind: 'ramp' }> =>
  Object.freeze({
    kind: 'ramp',
    shadow,
    base,
    light,
    tones: expandRampFive([shadow, base, light]),
  });

const readRampCall = (
  expression: Extract<ProgramExpr, { kind: 'call' }>,
  context: TextureExpressionContext,
  path: string,
  issue: AssetTextureIssue,
): PaletteRole | null => {
  if (expression.args.length !== 2) {
    issue(
      path,
      expression.span,
      'asset.texture.invalid-color',
      'ramp() requires (baseColor, preset).',
    );
    return null;
  }
  const baseVal = context.evaluate(expression.args[0]!, 'color');
  const presetExpr = expression.args[1]!;
  if (baseVal?.kind !== 'color' || !COLOR_LITERAL.test(baseVal.value)) {
    issue(
      path,
      expression.args[0]!.span,
      'asset.texture.invalid-color',
      'ramp() base must be #RRGGBB.',
    );
    return null;
  }
  if (presetExpr.kind !== 'name' || !RAMP_PRESETS.includes(presetExpr.value as RampPreset)) {
    issue(
      path,
      presetExpr.span,
      'asset.texture.invalid-ramp',
      `ramp() preset must be one of ${RAMP_PRESETS.join(', ')}.`,
    );
    return null;
  }
  const [shadow, base, light] = generateHueShiftedRamp(
    baseVal.value.toLowerCase(),
    presetExpr.value as RampPreset,
  );
  return rampRole(shadow, base, light);
};

const readPaletteRole = (
  entry: ProgramProperty,
  context: TextureExpressionContext,
  path: string,
  issue: AssetTextureIssue,
): PaletteRole | null => {
  if (entry.value.kind === 'call' && entry.value.name === 'ramp') {
    return readRampCall(entry.value, context, path, issue);
  }
  const colors = readColorList(entry.value, context);
  if (colors === null) {
    issue(
      path,
      entry.value.span,
      'asset.texture.invalid-color',
      'Palette roles require one color or a three-color ramp.',
    );
    return null;
  }
  if (colors.length === 1) return Object.freeze({ kind: 'color', color: colors[0]! });
  if (
    relativeLuminance(colors[0]!) < relativeLuminance(colors[1]!) &&
    relativeLuminance(colors[1]!) < relativeLuminance(colors[2]!)
  ) {
    return rampRole(colors[0]!, colors[1]!, colors[2]!);
  }
  issue(
    path,
    entry.value.span,
    'asset.texture.invalid-ramp',
    'Palette ramp colors must increase from shadow to base to light.',
  );
  return null;
};

const acceptPaletteEntry = (
  entry: ProgramProperty,
  declaration: ProgramTexturePalette,
  seen: Set<string>,
  path: string,
  issue: AssetTextureIssue,
): boolean => {
  if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') {
    issue(
      path,
      declaration.span,
      'asset.texture.invalid-palette-role',
      'Palette role declaration is malformed.',
    );
    return false;
  }
  if (seen.has(entry.name)) {
    issue(
      path,
      entry.span,
      'asset.texture.duplicate-role',
      'Palette role "' + entry.name + '" is declared more than once.',
    );
    return false;
  }
  seen.add(entry.name);
  return true;
};

export const readPalette = (
  declaration: ProgramTexturePalette,
  context: TextureExpressionContext,
  path: string,
  issue: AssetTextureIssue,
): ReadonlyMap<string, PaletteRole> | null => {
  if (
    declaration === null ||
    typeof declaration !== 'object' ||
    !Array.isArray(declaration.properties)
  ) {
    issue(
      path,
      context.ownerSpan,
      'asset.texture.invalid-palette',
      'Texture palette is malformed.',
    );
    return null;
  }
  const result = new Map<string, PaletteRole>();
  const seen = new Set<string>();
  let valid = true;
  for (const entry of declaration.properties) {
    const role = acceptPaletteEntry(entry, declaration, seen, path, issue)
      ? readPaletteRole(entry, context, path, issue)
      : null;
    if (role === null) valid = false;
    else result.set(entry.name, role);
  }
  if (result.size === 0) {
    issue(
      path,
      declaration.span,
      'asset.texture.empty-palette',
      'Texture palette requires at least one valid role.',
    );
    valid = false;
  }
  return valid ? result : null;
};

export const readRole = (
  expression: ProgramExpr,
  palette: ReadonlyMap<string, PaletteRole>,
  requireRamp: boolean,
  path: string,
  issue: AssetTextureIssue,
  fallback: SourceSpan,
): Readonly<{ readonly name: string; readonly role: PaletteRole }> | null => {
  if (expression.kind !== 'name') {
    issue(
      path,
      expression.span ?? fallback,
      'asset.texture.invalid-role',
      'Paint operations must name a palette role.',
    );
    return null;
  }
  const selected = palette.get(expression.value);
  if (selected === undefined) {
    issue(
      path,
      expression.span,
      'asset.texture.unknown-role',
      'Unknown palette role "' + expression.value + '".',
    );
    return null;
  }
  if (requireRamp && selected.kind !== 'ramp') {
    issue(
      path,
      expression.span,
      'asset.texture.ramp-required',
      'This paint operation requires a three-color palette ramp.',
    );
    return null;
  }
  return Object.freeze({ name: expression.value, role: selected });
};

const FILL_TONE_MAP = new Map<string, 0 | 2 | 4>([
  ['fill.shadow', 0],
  ['fill.base', 2],
  ['fill.light', 4],
]);
const isPatternPaintProp = (name: string): boolean =>
  name === 'paint' || name === 'from' || name === 'to';

export const isFillToneProperty = (scope: unknown, item: unknown): boolean => {
  if (!item || typeof item !== 'object' || !('kind' in item) || item.kind !== 'property') {
    return false;
  }
  const { name, value } = item as ProgramProperty;
  const paintProp =
    scope === 'pattern'
      ? isPatternPaintProp(name)
      : (scope === 'chart' || scope === 'style' || scope === 'face') && name === 'fill';
  return paintProp && value.kind === 'name' && FILL_TONE_MAP.has(value.value);
};

interface InlinePaintResources {
  readonly roles: Map<string, PaletteRole>;
  readonly context: TextureExpressionContext;
  readonly report: TextureReporter;
}

interface PaintProperty extends ProgramProperty {
  readonly fillTone?: 0 | 4;
}

const resolveInlineRole = (
  prop: ProgramProperty,
  fillName: string | undefined,
  resources: InlinePaintResources,
  gradient = false,
): PaintProperty => {
  const { value } = prop;
  let role: PaletteRole | null;
  if (value.kind === 'name') {
    const tone = FILL_TONE_MAP.get(value.value);
    if (tone === undefined) return prop;
    const baseFill = resources.roles.get(fillName ?? '');
    if (baseFill?.kind !== 'ramp') {
      resources.report.report(
        prop.span,
        'asset.texture.ramp-required',
        'A fill tone requires a ramp.',
      );
      return prop;
    }
    if (gradient && tone !== 2) {
      return { ...prop, value: { ...value, value: fillName! }, fillTone: tone };
    }
    const color = baseFill.tones[tone];
    role = rampRole(color, color, color);
  } else if (value.kind === 'color' || value.kind === 'call' || value.kind === 'vector') {
    role = readPaletteRole(
      prop,
      resources.context,
      resources.report.path,
      propertyIssue(resources.report),
    );
  } else {
    return prop;
  }
  if (!role) return prop;
  if (role.kind !== 'ramp') role = rampRole(role.color, role.color, role.color);
  const name = [role.shadow, role.base, role.light].join('/');
  resources.roles.set(name, role);
  return { ...prop, value: { kind: 'name', value: name, span: value.span } };
};

const lowerChartInlinePaint = (
  statements: readonly ProgramChartStatement[],
  resources: InlinePaintResources,
  parent?: string,
): readonly ProgramChartStatement[] => {
  const field = statements.find((s) => s.kind === 'property' && s.name === 'fill');
  const fillProp =
    field?.kind === 'property' ? resolveInlineRole(field, parent, resources) : undefined;
  const fillName = fillProp?.value.kind === 'name' ? fillProp.value.value : parent;
  return statements.map((s): ProgramChartStatement => {
    if (s === field && fillProp) return fillProp;
    if (s.kind === 'face')
      return { ...s, statements: lowerChartInlinePaint(s.statements, resources, fillName) };
    if (s.kind !== 'pattern') return s;
    return {
      ...s,
      properties: s.properties.map((p) =>
        isPatternPaintProp(p.name)
          ? resolveInlineRole(p, fillName, resources, s.algorithm === 'gradient')
          : p,
      ),
    };
  });
};

export const lowerInlinePaint = (
  payload: ProgramTextureDecl,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  report: TextureReporter,
): Readonly<{
  readonly payload: ProgramTextureDecl;
  readonly palette: Map<string, PaletteRole>;
}> => {
  const resources: InlinePaintResources = { roles: new Map(palette), context, report };
  const statements = payload.statements.map((s) =>
    s.kind === 'chart' ? { ...s, statements: lowerChartInlinePaint(s.statements, resources) } : s,
  );
  return { payload: { ...payload, statements }, palette: resources.roles };
};

// ── PaintGrid, regions, raster primitives, and atlas layers ──────────────────────────────────

export type PaintTone = 0 | 1 | 2 | 3 | 4;
export type FaceDirection = 'north' | 'south' | 'east' | 'west' | 'up' | 'down';

export interface TextureRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly density?: 1 | 2 | 4;
  readonly direction?: FaceDirection;
  readonly boxSize?: readonly [number, number, number];
  readonly pointAt: (x: number, y: number) => readonly [number, number, number];
}

export interface TextureStampCell {
  readonly role: string;
}

export interface TextureStamp {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly cells: readonly (TextureStampCell | null)[];
  readonly span?: SourceSpan;
}

export interface PaintGrid {
  readonly width: number;
  readonly height: number;
  readonly roles: readonly PaletteRole[];
  readonly roleIds: Readonly<Pick<ReadonlyMap<string, number>, 'get'>>;
  readonly values: Uint16Array;
  readonly tones: Uint8Array;
  gradientSide?: Uint8Array;
  readonly fixed: Uint8Array;
  readonly ao: Uint8Array;
}

export interface PatternSettings {
  readonly paint: string;
  readonly scale: readonly [number, number, number];
  readonly density: ClusterDensity;
  readonly phase: number;
}

export interface TextureSceneContext {
  readonly obbs: readonly SceneObb[];
  readonly byChart: ReadonlyMap<string, readonly SceneObb[]>;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly worldPointFor: (
    chartId: string,
    region: TextureRegion,
    x: number,
    y: number,
  ) => readonly [number, number, number];
}

export type PaintGridFactory = (width: number, height: number) => PaintGrid;

export const createPaintGridFactory = (
  palette: ReadonlyMap<string, PaletteRole>,
): PaintGridFactory => {
  const names = [...palette.keys()].sort();
  const roles: PaletteRole[] = [Object.freeze({ kind: 'color', color: '#000000' })];
  const roleIds = new Map<string, number>();
  for (const name of names) {
    roleIds.set(name, roles.length);
    roles.push(palette.get(name)!);
  }
  const sharedRoles = Object.freeze(roles);
  const lookup = Object.freeze({ get: (name: string) => roleIds.get(name) });
  return (width, height) => ({
    width,
    height,
    roles: sharedRoles,
    roleIds: lookup,
    values: new Uint16Array(width * height),
    tones: new Uint8Array(width * height),
    fixed: new Uint8Array(width * height),
    ao: new Uint8Array(width * height),
  });
};

export const boxSurfacePoint = (
  region: TextureRegion,
  x: number,
  y: number,
): readonly [number, number, number] => {
  if (region.boxSize === undefined || region.direction === undefined) {
    const s = region.density ?? 1;
    return [(x + 0.5) / s, region.height / s - (y + 0.5) / s, 0] as const;
  }
  const [w, h, d] = region.boxSize;
  return faceTexelToLocal(
    region.direction,
    [0, 0, 0],
    [w, h, d],
    (x + 0.5) / region.width,
    (y + 0.5) / region.height,
  );
};

export const applyAoToGrid = (grid: PaintGrid): void => {
  for (let index = 0; index < grid.ao.length; index += 1) {
    const step = grid.ao[index]!;
    if (step === 0 || grid.fixed[index] !== 0) continue;
    if (grid.roles[grid.values[index]!]?.kind !== 'ramp') continue;
    grid.tones[index] = Math.max(0, grid.tones[index]! - step);
  }
};

export const roleId = (grid: PaintGrid, name: string): number | null =>
  grid.roleIds.get(name) ?? null;

const inGridBounds = (grid: PaintGrid, x: number, y: number): boolean =>
  Number.isSafeInteger(x) &&
  Number.isSafeInteger(y) &&
  x >= 0 &&
  y >= 0 &&
  x < grid.width &&
  y < grid.height;

export const paint = (
  grid: PaintGrid,
  x: number,
  y: number,
  role: number,
  tone: PaintTone,
): void => {
  if (!inGridBounds(grid, x, y) || role <= 0 || role >= grid.roles.length) return;
  const index = y * grid.width + x;
  if (grid.gradientSide) grid.gradientSide[index] = 0;
  grid.values[index] = role;
  grid.tones[index] = tone;
};

const paintStamp = (grid: PaintGrid, x: number, y: number, role: number, tone: PaintTone): void => {
  if (!inGridBounds(grid, x, y) || role <= 0 || role >= grid.roles.length) return;
  paint(grid, x, y, role, tone);
  grid.fixed[y * grid.width + x] = 1;
};

export const fill = (
  grid: PaintGrid,
  x: number,
  y: number,
  width: number,
  height: number,
  role: number,
  tone: PaintTone,
): void => {
  for (let row = Math.max(0, y); row < Math.min(grid.height, y + height); row += 1) {
    for (let column = Math.max(0, x); column < Math.min(grid.width, x + width); column += 1) {
      paint(grid, column, row, role, tone);
    }
  }
};

const makeBoxFaceRegion = (
  direction: FaceDirection,
  x: number,
  y: number,
  regionWidth: number,
  regionHeight: number,
  texels: readonly [number, number, number],
  density: 1 | 2 | 4,
  boxSize: readonly [number, number, number],
): TextureRegion =>
  Object.freeze({
    x,
    y,
    width: regionWidth,
    height: regionHeight,
    direction,
    density,
    boxSize,
    pointAt: (px: number, py: number) => {
      const point = faceTexelToLocal(
        direction,
        [0, 0, 0],
        texels,
        (px + 0.5) / regionWidth,
        (py + 0.5) / regionHeight,
      );
      return [
        Math.min(texels[0] - 1, Math.floor(point[0])),
        Math.min(texels[1] - 1, Math.floor(point[1])),
        Math.min(texels[2] - 1, Math.floor(point[2])),
      ] as const;
    },
  });

export const boxRegions = (
  size: readonly [number, number, number],
  density: 1 | 2 | 4 = 1,
): readonly TextureRegion[] | null => {
  if (size.length !== 3 || !size.every((value) => Number.isSafeInteger(value) && value > 0)) {
    return null;
  }
  const width = size[0] * density;
  const height = size[1] * density;
  const depth = size[2] * density;
  const texels: readonly [number, number, number] = [width, height, depth];
  return Object.freeze([
    makeBoxFaceRegion('north', depth, depth, width, height, texels, density, size),
    makeBoxFaceRegion('south', depth + width + depth, depth, width, height, texels, density, size),
    makeBoxFaceRegion('east', depth + width, depth, depth, height, texels, density, size),
    makeBoxFaceRegion('west', 0, depth, depth, height, texels, density, size),
    makeBoxFaceRegion('up', depth, 0, width, depth, texels, density, size),
    makeBoxFaceRegion('down', depth + width, 0, width, depth, texels, density, size),
  ]);
};

export const sampleBudget = (
  regions: readonly Pick<TextureRegion, 'width' | 'height'>[],
  cost: number,
): number | null => {
  let total = 0;
  for (const region of regions) {
    const size = region.width * region.height;
    if (!Number.isSafeInteger(size) || size < 0 || total > MAX_TEXTURE_WORK - size * cost) {
      return null;
    }
    total += size * cost;
  }
  return total;
};

const paintPatternRegion = (
  grid: PaintGrid,
  region: TextureRegion,
  settings: PatternSettings,
  selected: number,
  threshold: number,
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      if (coherentValue(region.pointAt(x, y), settings.scale, settings.phase, 0) < threshold) {
        paint(grid, region.x + x, region.y + y, selected, 2);
      }
    }
  }
};

export const applyPattern = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  settings: PatternSettings,
  issue: AssetTextureIssue,
  path: string,
  span: SourceSpan,
): boolean => {
  if (
    settings.density.denominator <= 0n ||
    settings.density.numerator < 0n ||
    settings.density.numerator > settings.density.denominator
  ) {
    issue(
      path,
      span,
      'asset.texture.invalid-ratio',
      'Blotch density must be between zero and one.',
    );
    return false;
  }
  if (sampleBudget(regions, 8) === null) {
    issue(
      path,
      span,
      'asset.texture-budget',
      'Texture pattern samples exceed the bounded work budget.',
    );
    return false;
  }
  const selected = roleId(grid, settings.paint);
  if (selected === null) {
    issue(path, span, 'asset.texture.unknown-role', 'Blotch paint role is unavailable.');
    return false;
  }
  const threshold = Number(
    (settings.density.numerator * 0x100000000n) / settings.density.denominator,
  );
  if (settings.density.numerator > 0n && threshold > 0) {
    for (const region of regions) paintPatternRegion(grid, region, settings, selected, threshold);
  }
  return true;
};

const cachedToneColor = (
  grid: PaintGrid,
  cache: (string | undefined)[],
  selected: number,
  tone: PaintTone,
): string => {
  const key = selected * 5 + tone;
  let color = cache[key];
  if (color === undefined) {
    const role = grid.roles[selected]!;
    color = role.kind === 'color' ? role.color : role.tones[tone];
    cache[key] = color;
  }
  return color;
};

export type EmitDetail = (detail: TextureCanvasDetail) => boolean;

const emitGridRow = (
  grid: PaintGrid,
  row: number,
  owner: string,
  originX: number,
  originY: number,
  colorCache: (string | undefined)[],
  emit: EmitDetail,
  ordinal: number,
): number | null => {
  let column = 0;
  let nextOrdinal = ordinal;
  const rowBase = row * grid.width;
  while (column < grid.width) {
    const selected = grid.values[rowBase + column]!;
    if (selected === 0) {
      column += 1;
      continue;
    }
    const tone = grid.tones[rowBase + column]!;
    let end = column + 1;
    while (
      end < grid.width &&
      grid.values[rowBase + end] === selected &&
      grid.tones[rowBase + end] === tone
    ) {
      end += 1;
    }
    const ok = emit(
      Object.freeze({
        id: owner + ':paint:' + nextOrdinal,
        color: cachedToneColor(grid, colorCache, selected, tone as PaintTone),
        alpha: 255,
        x: originX + column,
        y: originY + row,
        width: end - column,
        height: 1,
      }),
    );
    if (!ok) return null;
    nextOrdinal += 1;
    column = end;
  }
  return nextOrdinal;
};

export const gridDetails = (
  grid: PaintGrid,
  owner: string,
  originX: number,
  originY: number,
  emit: EmitDetail,
): boolean => {
  let ordinal = 0;
  const colorCache = new Array<string | undefined>(grid.roles.length * 5);
  for (let row = 0; row < grid.height; row += 1) {
    const next = emitGridRow(grid, row, owner, originX, originY, colorCache, emit, ordinal);
    if (next === null) return false;
    ordinal = next;
  }
  return true;
};

export const maskFor = (
  id: string,
  origin: readonly [number, number],
  width: number,
  height: number,
  bits: string,
): TextureAlphaMask => Object.freeze({ id, x: origin[0], y: origin[1], width, height, bits });

export interface AtlasLayers {
  readonly details: readonly TextureCanvasDetail[];
  readonly masks: readonly TextureAlphaMask[];
  readonly emitDetail: EmitDetail;
  readonly emitMask: (mask: TextureAlphaMask) => boolean;
}

export const createAtlasLayers = (): AtlasLayers => {
  const details: TextureCanvasDetail[] = [];
  const masks: TextureAlphaMask[] = [];
  const append = <T>(layer: T[], value: T): boolean => {
    if (
      layer.length >= PRESERVE_RASTER_MAX_DETAILS ||
      details.length + masks.length >= PRESERVE_RASTER_MAX_TOTAL_DETAILS
    ) {
      return false;
    }
    layer.push(value);
    return true;
  };
  return {
    details,
    masks,
    emitDetail: (detail) => append(details, detail),
    emitMask: (mask) => append(masks, mask),
  };
};

// ── Face operations & grain ──────────────────────────────────────────────────────────────────

const GRAIN_MODES = new Set<string>([
  'clustered',
  'soft',
  'fur',
  'wood',
  'cloth',
  'brushed',
  'none',
]);

export const readGrainModeProperty = (
  statements: readonly ProgramTextureChart['statements'][number][],
  report: TextureReporter,
): GrainMode | null | undefined => {
  const props = statements.filter(
    (entry): entry is ProgramProperty => entry.kind === 'property' && entry.name === 'grain',
  );
  if (props.length === 0) return undefined;
  if (props.length > 1) {
    report.report(props[1]!.span, 'asset.texture.duplicate-property', 'Duplicate grain property.');
    return null;
  }
  const value = props[0]!.value;
  if (value.kind === 'name' && GRAIN_MODES.has(value.value)) return value.value as GrainMode;
  report.report(
    value.span,
    'asset.texture.invalid-grain',
    'Grain must be clustered, soft, fur, wood, cloth, brushed, or none.',
  );
  return null;
};

export const applyFaceFill = (
  fillProp: ProgramProperty,
  region: TextureRegion,
  palette: ReadonlyMap<string, PaletteRole>,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const role = readRole(
    fillProp.value,
    palette,
    true,
    report.path,
    propertyIssue(report),
    fillProp.span,
  );
  const id = role === null ? null : roleId(grid, role.name);
  if (id === null) return false;
  fill(grid, region.x, region.y, region.width, region.height, id, 2);
  return true;
};

export const copyMirroredFace = (
  mirrorProp: ProgramProperty,
  targetDir: string,
  targetRegion: TextureRegion,
  regions: readonly TextureRegion[],
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const value = mirrorProp.value;
  if (value.kind !== 'name' || value.value === targetDir) {
    report.report(
      value.span,
      'asset.texture.invalid-mirror',
      'Face mirror must name a distinct face direction.',
    );
    return false;
  }
  const sourceRegion = regions.find((candidate) => candidate.direction === value.value);
  if (sourceRegion === undefined) {
    report.report(
      value.span,
      'asset.texture.invalid-mirror',
      'Face mirror target has no geometry-owned region.',
    );
    return false;
  }
  if (sourceRegion.width !== targetRegion.width || sourceRegion.height !== targetRegion.height) {
    report.report(
      value.span,
      'asset.texture.invalid-mirror',
      'Mirrored faces must have identical texel dimensions.',
    );
    return false;
  }
  for (let y = 0; y < targetRegion.height; y += 1) {
    for (let x = 0; x < targetRegion.width; x += 1) {
      const srcIdx =
        (sourceRegion.y + y) * grid.width + (sourceRegion.x + sourceRegion.width - 1 - x);
      const dstIdx = (targetRegion.y + y) * grid.width + (targetRegion.x + x);
      if (grid.gradientSide) grid.gradientSide[dstIdx] = grid.gradientSide[srcIdx]!;
      grid.values[dstIdx] = grid.values[srcIdx]!;
      grid.tones[dstIdx] = grid.tones[srcIdx]!;
      grid.fixed[dstIdx] = grid.fixed[srcIdx]!;
      grid.ao[dstIdx] = grid.ao[srcIdx]!;
    }
  }
  return true;
};

const UINT32 = 0x100000000;
const HALF_UINT32 = UINT32 / 2;

const grainQuantization = (
  anchor: PaintTone,
): Readonly<{ readonly offset: number; readonly thresholds: readonly number[] }> => {
  if (anchor === 4) return { offset: 2, thresholds: [0.29, 0.68] };
  if (anchor === 3) return { offset: 2, thresholds: [0.25, 0.65] };
  if (anchor === 1) return { offset: 0, thresholds: [0.35, 0.75] };
  if (anchor === 0) return { offset: 0, thresholds: [0.29, 0.72] };
  return { offset: 1, thresholds: [0.28, 0.72] };
};

const rawGrainToneAt = (point: Point3, seed: number, anchor: PaintTone): PaintTone => {
  const coherent = coherentValue(point, [3, 3, 3], seed, 211);
  const micro = coherentValue(point, [2, 2, 2], seed, 307);
  const score =
    anchor === 2
      ? HALF_UINT32 + ((coherent - HALF_UINT32) * 3) / 2
      : HALF_UINT32 + ((micro - HALF_UINT32) * 5) / 2;
  const normalized = Math.max(0, Math.min(UINT32 - 1, score)) / UINT32;
  const range = grainQuantization(anchor);
  for (let tone = 0; tone < range.thresholds.length; tone += 1) {
    if (normalized < range.thresholds[tone]!) return (range.offset + tone) as PaintTone;
  }
  return (range.offset + range.thresholds.length) as PaintTone;
};

const eligibleForGrain = (role: PaletteRole | undefined): boolean =>
  role?.kind === 'ramp' && role.shadow !== role.light;

const neighborToneRange = (
  current: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
): Readonly<{ readonly min: number; readonly max: number }> | null => {
  let min = 4;
  let max = 0;
  let count = 0;
  const offsets: readonly (readonly [number, number])[] = [
    [x - 1, y],
    [x + 1, y],
    [x, y - 1],
    [x, y + 1],
  ];
  for (const [nx, ny] of offsets) {
    if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
    const neighbor = ny * width + nx;
    if (mask[neighbor] === 0) continue;
    min = Math.min(min, current[neighbor]!);
    max = Math.max(max, current[neighbor]!);
    count += 1;
  }
  return count === 0 ? null : { min, max };
};

const relaxGrainCell = (
  current: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  preserveBoundary: boolean,
): number => {
  const index = y * width + x;
  if (mask[index] === 0) return current[index]!;
  if (preserveBoundary && (x === 0 || y === 0 || x === width - 1 || y === height - 1)) {
    return current[index]!;
  }
  const range = neighborToneRange(current, mask, width, height, x, y);
  if (range === null) return current[index]!;
  const low = range.max - 1;
  const high = range.min + 1;
  return low <= high
    ? Math.max(low, Math.min(high, current[index]!))
    : Math.round((low + high) / 2);
};

const relaxGrain = (
  source: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  preserveBoundary: boolean,
): Uint8Array => {
  let current: Uint8Array<ArrayBufferLike> = source;
  let next: Uint8Array<ArrayBufferLike> = new Uint8Array(source.length);
  for (let pass = 0; pass < 3; pass += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        next[y * width + x] = relaxGrainCell(current, mask, width, height, x, y, preserveBoundary);
      }
    }
    const previous = current;
    current = next;
    next = previous;
  }
  return current;
};

const grainRegionWriteBack = (
  region: TextureRegion,
  grid: PaintGrid,
  mask: Uint8Array,
  values: Uint8Array,
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const local = y * region.width + x;
      if (mask[local] === 0) continue;
      const index = (region.y + y) * grid.width + region.x + x;
      const anchor = grid.tones[index]!;
      grid.tones[index] = (
        anchor === 2 ? Math.max(1, Math.min(3, values[local]!)) : values[local]!
      ) as PaintTone;
    }
  }
};

const grainRegion = (region: TextureRegion, grid: PaintGrid, seed: number): void => {
  const size = region.width * region.height;
  const raw = new Uint8Array(size);
  const mask = new Uint8Array(size);
  let firstAnchor: PaintTone | undefined;
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const index = (region.y + y) * grid.width + region.x + x;
      if (grid.fixed[index] !== 0 || !eligibleForGrain(grid.roles[grid.values[index]!])) continue;
      const local = y * region.width + x;
      mask[local] = 1;
      const anchor = grid.tones[index] as PaintTone;
      firstAnchor ??= anchor;
      raw[local] = rawGrainToneAt(region.pointAt(x, y), seed, anchor);
    }
  }
  if (firstAnchor === undefined) return;
  const values =
    firstAnchor === 2
      ? relaxGrain(raw, mask, region.width, region.height, region.direction !== undefined)
      : raw;
  grainRegionWriteBack(region, grid, mask, values);
};

const DIRECTIONAL_SCALES: Readonly<
  Record<'wood' | 'cloth' | 'brushed', readonly [number, number, number]>
> = {
  wood: [4, 1, 4],
  cloth: [2, 2, 2],
  brushed: [3, 1, 3],
};

const DIRECTIONAL_STREAMS: Readonly<Record<'wood' | 'cloth' | 'brushed', number>> = {
  wood: 601,
  cloth: 701,
  brushed: 809,
};

const directionalDeltaAt = (
  region: TextureRegion,
  x: number,
  y: number,
  seed: number,
  mode: 'soft' | 'fur' | 'wood' | 'cloth' | 'brushed',
): number => {
  if (mode === 'soft' || mode === 'fur') {
    const value = coatGrain(region.pointAt(x, y), seed, mode === 'fur');
    return value < -0.43 ? -1 : value > 0.43 ? 1 : 0;
  }
  if (mode === 'cloth' && ((x + y) & 1) === 1) return 0;
  const norm =
    coherentValue(region.pointAt(x, y), DIRECTIONAL_SCALES[mode], seed, DIRECTIONAL_STREAMS[mode]) /
    UINT32;
  const cut = mode === 'cloth' ? 0.22 : 0.2;
  return norm < cut ? -1 : norm > 1 - cut ? 1 : 0;
};

const directionalGrainRegion = (
  region: TextureRegion,
  grid: PaintGrid,
  seed: number,
  mode: 'soft' | 'fur' | 'wood' | 'cloth' | 'brushed',
): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const index = (region.y + y) * grid.width + region.x + x;
      if (grid.fixed[index] !== 0 || !eligibleForGrain(grid.roles[grid.values[index]!])) continue;
      const delta = directionalDeltaAt(region, x, y, seed, mode);
      if (delta !== 0) {
        grid.tones[index] = Math.max(0, Math.min(4, grid.tones[index]! + delta)) as PaintTone;
      }
    }
  }
};

export const applyGrainModes = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  modeFor: (region: TextureRegion) => GrainMode,
  seed: number,
  paintKey: string,
  path: string,
  span: SourceSpan,
  issue: AssetTextureIssue,
): boolean => {
  const active = regions.filter(
    (region) => region.width * region.height > 4 && modeFor(region) !== 'none',
  );
  if (sampleBudget(active, 24) === null) {
    issue(path, span, 'asset.texture-budget', 'Clustered grain exceeds the bounded work budget.');
    return false;
  }
  const finalSeed = (seed ^ hashText(paintKey)) >>> 0;
  for (const region of active) {
    const mode = modeFor(region);
    if (mode === 'clustered') grainRegion(region, grid, finalSeed);
    else if (mode !== 'none') directionalGrainRegion(region, grid, finalSeed, mode);
  }
  return true;
};

const applyRegionVoxelTone = (grid: PaintGrid, region: TextureRegion): void => {
  const tone: PaintTone = region.direction === 'up' ? 4 : region.direction === 'down' ? 0 : 2;
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const index = (region.y + y) * grid.width + region.x + x;
      if (grid.fixed[index] === 0 && grid.roles[grid.values[index]!]?.kind === 'ramp') {
        paint(grid, region.x + x, region.y + y, grid.values[index]!, tone);
      }
    }
  }
};

export const applyVoxelTone = (grid: PaintGrid, regions: readonly TextureRegion[]): void => {
  for (const region of regions) applyRegionVoxelTone(grid, region);
};

// ── Procedural patterns: border, stripe, edge, gradient ──────────────────────────────────────

type PatternStatement = Extract<ProgramTextureChart['statements'][number], { kind: 'pattern' }>;
type BorderEdges = 'all' | 'top' | 'bottom' | 'sides';
type StripeAxis = 'u' | 'v' | 'x' | 'y' | 'z';
type EdgeMode = 'highlight' | 'wear' | 'both';
type GradientSpace = 'local' | 'model';

const BORDER_EDGES = new Set<string>(['all', 'top', 'bottom', 'sides']);
const AXES = ['u', 'v', 'x', 'y', 'z'] as const;
const AXIS_SET = new Set<string>(AXES);
const EDGE_MODES = new Set<string>(['highlight', 'wear', 'both']);
const GRADIENT_SPACES = ['local', 'model'] as const;

const readTexelInt = (
  entry: ProgramProperty | undefined,
  fallback: number,
  min: number,
  max: number,
  context: TextureExpressionContext,
  report: TextureReporter,
  label: string,
): number | null => {
  if (entry === undefined) return fallback;
  const val = readInteger(
    entry.value,
    context,
    'texel',
    report.path,
    propertyIssue(report),
    entry.span,
  );
  if (val === null || val < BigInt(min) || val > BigInt(max)) {
    report.report(
      entry.value.span,
      'asset.texture.invalid-pattern',
      `${label} must be between ${min}px and ${max}px.`,
    );
    return null;
  }
  return Number(val);
};

const borderBands = (
  { x, y, width, height }: TextureRegion,
  trim: number,
  edges: BorderEdges,
): Pick<TextureRegion, 'x' | 'y' | 'width' | 'height'>[] => {
  const bands: Pick<TextureRegion, 'x' | 'y' | 'width' | 'height'>[] = [];
  const caps = height > (edges === 'all' ? 2 * trim : trim);
  if (caps && (edges === 'all' || edges === 'top')) bands.push({ x, y, width, height: trim });
  if (caps && (edges === 'all' || edges === 'bottom')) {
    bands.push({ x, y: y + height - trim, width, height: trim });
  }
  if (width > 2 * trim && (edges === 'all' || edges === 'sides')) {
    const inset = edges === 'all' && caps ? trim : 0;
    const side = { y: y + inset, width: trim, height: height - 2 * inset };
    bands.push({ x, ...side }, { x: x + width - trim, ...side });
  }
  return bands;
};

const readBorderEdges = (
  edgesProp: ProgramProperty | undefined,
  report: TextureReporter,
): BorderEdges | null => {
  if (edgesProp === undefined) return 'all';
  if (edgesProp.value.kind === 'name' && BORDER_EDGES.has(edgesProp.value.value)) {
    return edgesProp.value.value as BorderEdges;
  }
  report.report(
    edgesProp.value.span,
    'asset.texture.invalid-pattern',
    'Border edges must be all, top, bottom, or sides.',
  );
  return null;
};

export const applyBorderPattern = (
  statement: PatternStatement,
  regions: readonly TextureRegion[],
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.border!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return false;
  const paintProp = entries.get('paint');
  if (paintProp === undefined) {
    report.report(
      statement.span,
      'asset.texture.missing-property',
      'Border pattern requires a paint role.',
    );
    return false;
  }
  const role = readRole(
    paintProp.value,
    palette,
    true,
    report.path,
    propertyIssue(report),
    paintProp.span,
  );
  const id = role === null ? null : roleId(grid, role.name);
  const width = readTexelInt(entries.get('width'), 1, 1, 16, context, report, 'Border width');
  const edges = readBorderEdges(entries.get('edges'), report);
  if (id === null || width === null || edges === null) return false;
  const skipCap = regions.length > 1 && edges !== 'all';
  const bands = regions.flatMap((region) =>
    skipCap && (region.direction === 'up' || region.direction === 'down')
      ? []
      : borderBands(region, width, edges),
  );
  if (sampleBudget(bands, 1) === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Border pattern exceeds the bounded work budget.',
    );
    return false;
  }
  for (const band of bands) fill(grid, band.x, band.y, band.width, band.height, id, 2);
  return true;
};

interface StripeConfig {
  readonly roleId: number;
  readonly axis: StripeAxis;
  readonly period: number;
  readonly width: number;
  readonly phase: number;
}

const readStripeConfig = (
  statement: PatternStatement,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): StripeConfig | null => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.stripe!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return null;
  const paintProp = entries.get('paint');
  const axisProp = entries.get('axis');
  const periodProp = entries.get('period');
  if (paintProp === undefined || axisProp === undefined || periodProp === undefined) {
    report.report(
      statement.span,
      'asset.texture.missing-property',
      'Stripe pattern requires paint, axis, and period.',
    );
    return null;
  }
  const axis =
    axisProp.value.kind === 'name' && AXIS_SET.has(axisProp.value.value)
      ? (axisProp.value.value as StripeAxis)
      : null;
  if (axis === null) {
    report.report(
      axisProp.value.span,
      'asset.texture.invalid-pattern',
      'Stripe axis must be u, v, x, y, or z.',
    );
  }
  const role = readRole(
    paintProp.value,
    palette,
    true,
    report.path,
    propertyIssue(report),
    paintProp.span,
  );
  const id = role === null ? null : roleId(grid, role.name);
  const period = readTexelInt(periodProp, 4, 2, 128, context, report, 'Stripe period');
  const width = readTexelInt(entries.get('width'), 1, 1, 64, context, report, 'Stripe width');
  const phaseProp = entries.get('phase');
  const phase =
    phaseProp === undefined
      ? 0n
      : readInteger(
          phaseProp.value,
          context,
          'plain',
          report.path,
          propertyIssue(report),
          phaseProp.span,
        );
  if (axis === null || id === null || period === null || width === null || phase === null)
    return null;
  if (width >= period) {
    report.report(
      statement.span,
      'asset.texture.invalid-pattern',
      'Stripe width must be smaller than period.',
    );
    return null;
  }
  const modulus = BigInt(period);
  return {
    roleId: id,
    axis,
    period,
    width,
    phase: Number(((phase % modulus) + modulus) % modulus),
  };
};

const stripeCoord = (region: TextureRegion, axis: StripeAxis, x: number, y: number): number => {
  if (axis === 'u') return x;
  if (axis === 'v') return y;
  return Math.floor(boxSurfacePoint(region, x, y)[axis === 'x' ? 0 : axis === 'y' ? 1 : 2]!);
};

const paintStripeRegion = (grid: PaintGrid, region: TextureRegion, cfg: StripeConfig): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const coord = stripeCoord(region, cfg.axis, x, y) + cfg.phase;
      const mod = ((coord % cfg.period) + cfg.period) % cfg.period;
      if (mod < cfg.width) paint(grid, region.x + x, region.y + y, cfg.roleId, 2);
    }
  }
};

export const applyStripePattern = (
  statement: PatternStatement,
  regions: readonly TextureRegion[],
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const cfg = readStripeConfig(statement, palette, context, grid, report);
  if (cfg === null) return false;
  if (sampleBudget(regions, 2) === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Stripe pattern exceeds the bounded work budget.',
    );
    return false;
  }
  for (const region of regions) paintStripeRegion(grid, region, cfg);
  return true;
};

const edgeDeltaAt = (
  x: number,
  y: number,
  w: number,
  h: number,
  width: number,
  mode: EdgeMode,
): number => {
  const topOrLeft = y < width || (x < width && y < h - width);
  const bottomOrRight = y >= h - width || (x >= w - width && y >= width);
  if (!topOrLeft && !bottomOrRight) return 0;
  if (topOrLeft && mode !== 'wear') return 1;
  if (bottomOrRight && mode !== 'highlight') return -1;
  return 0;
};

const applyRegionEdge = (
  grid: PaintGrid,
  region: TextureRegion,
  depth: number,
  mode: EdgeMode,
): void => {
  if (region.width < 3 || region.height < 3) return;
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const idx = (region.y + y) * grid.width + region.x + x;
      if (grid.fixed[idx] !== 0) continue;
      const rid = grid.values[idx]!;
      if (grid.roles[rid]?.kind !== 'ramp') continue;
      const delta = edgeDeltaAt(x, y, region.width, region.height, depth, mode);
      if (delta !== 0) {
        paint(
          grid,
          region.x + x,
          region.y + y,
          rid,
          Math.max(0, Math.min(4, grid.tones[idx]! + delta)) as PaintTone,
        );
      }
    }
  }
};

const readEdgeWidthAndMode = (
  entries: ReadonlyMap<string, ProgramProperty>,
  context: TextureExpressionContext,
  report: TextureReporter,
): Readonly<{ readonly width: number; readonly mode: EdgeMode }> | null => {
  const widthProp = entries.get('width');
  let width: number | null = 1;
  if (widthProp !== undefined) {
    const val = readInteger(
      widthProp.value,
      context,
      'texel',
      report.path,
      propertyIssue(report),
      widthProp.span,
    );
    if (val === null || val < 1n || val > 4n) {
      report.report(
        widthProp.value.span,
        'asset.texture.invalid-pattern',
        'Edge width must be 1px..4px.',
      );
      width = null;
    } else width = Number(val);
  }
  const modeProp = entries.get('mode');
  let mode: EdgeMode | null = 'both';
  if (modeProp !== undefined) {
    if (modeProp.value.kind === 'name' && EDGE_MODES.has(modeProp.value.value)) {
      mode = modeProp.value.value as EdgeMode;
    } else {
      report.report(
        modeProp.value.span,
        'asset.texture.invalid-pattern',
        'Edge mode must be highlight, wear, or both.',
      );
      mode = null;
    }
  }
  return width === null || mode === null ? null : { width, mode };
};

export const applyEdgePattern = (
  statement: PatternStatement,
  regions: readonly TextureRegion[],
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.edge!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return false;
  const strength = readBoundedRatio(
    entries.get('strength'),
    0.75,
    'Edge strength',
    context,
    report,
  );
  const wm = readEdgeWidthAndMode(entries, context, report);
  if (wm === null || strength === null) return false;
  if (sampleBudget(regions, 2) === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Edge pattern exceeds bounded work budget.',
    );
    return false;
  }
  const depth = Math.ceil(wm.width * strength);
  if (depth) for (const region of regions) applyRegionEdge(grid, region, depth, wm.mode);
  return true;
};

interface GradientStop {
  readonly id: number;
  readonly tone: PaintTone;
}

interface GradientSpec {
  readonly from: GradientStop | null;
  readonly to: GradientStop;
  readonly axis: StripeAxis;
  readonly space: GradientSpace;
  readonly soft: number;
}

const computeLocalAxisRatio = (
  region: TextureRegion,
  idx: 0 | 1 | 2,
  x: number,
  y: number,
): number => {
  const point = boxSurfacePoint(region, x, y);
  const d = region.density ?? 1;
  const span = region.boxSize
    ? region.boxSize[idx]!
    : (idx === 1 ? region.height : region.width) / d;
  return span <= 0 ? 0.5 : Math.max(0, Math.min(1, point[idx]! / span));
};

const computeGradientRatio = (
  chartId: string,
  region: TextureRegion,
  axis: StripeAxis,
  space: GradientSpace,
  x: number,
  y: number,
  scene: TextureSceneContext | undefined,
): number => {
  if (axis === 'u') return region.width <= 1 ? 0.5 : x / (region.width - 1);
  if (axis === 'v') return region.height <= 1 ? 0.5 : y / (region.height - 1);
  const idx: 0 | 1 | 2 = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  if (space === 'model' && scene !== undefined) {
    const min = scene.boundsMin[idx]!;
    const max = scene.boundsMax[idx]!;
    if (max <= min) return 0.5;
    const worldPoint = scene.worldPointFor(chartId, region, x, y);
    return Math.max(0, Math.min(1, (worldPoint[idx]! - min) / (max - min)));
  }
  return computeLocalAxisRatio(region, idx, x, y);
};

const paintGradientTexel = (
  grid: PaintGrid,
  chartId: string,
  region: TextureRegion,
  x: number,
  y: number,
  spec: GradientSpec,
  band: number,
  scene: TextureSceneContext | undefined,
): void => {
  const t = computeGradientRatio(chartId, region, spec.axis, spec.space, x, y, scene);
  const { from, to } = spec;
  if (to.tone !== 2 && (!from || from.id === to.id)) {
    const start = from?.tone ?? 2;
    const ratio = Math.max(0, Math.min(1, (t - 0.5) / (0.5 + spec.soft * 0.5) + 0.5));
    paint(
      grid,
      region.x + x,
      region.y + y,
      to.id,
      Math.round(start + ratio * (to.tone - start)) as PaintTone,
    );
    return;
  }
  const stop = t < 0.5 ? from : to;
  const sides = (grid.gradientSide ??= new Uint8Array(grid.values.length));
  const index = (region.y + y) * grid.width + region.x + x;
  if (!stop) {
    sides[index] = 1;
    return;
  }
  const middle = Math.abs(t - 0.5) < band && stop.tone === 2;
  paint(grid, region.x + x, region.y + y, stop.id, middle ? (t < 0.5 ? 3 : 1) : stop.tone);
  sides[index] = t < 0.5 ? 1 : 2;
};

const readGradientStop = (
  grid: PaintGrid,
  prop: PaintProperty,
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): GradientStop | null => {
  const role = readRole(prop.value, palette, true, report.path, propertyIssue(report), prop.span);
  if (!role) return null;
  const id = roleId(grid, role.name);
  return id === null ? null : { id, tone: prop.fillTone ?? 2 };
};

const readNameOption = <T extends string>(
  entry: ProgramProperty,
  allowed: readonly T[],
  report: TextureReporter,
  message: string,
): T | null => {
  if (entry.value.kind === 'name') {
    const val = entry.value.value;
    const option = allowed.find((name) => name === val);
    if (option !== undefined) return option;
  }
  report.report(entry.value.span, 'asset.texture.invalid-pattern', message);
  return null;
};

const readGradientSpec = (
  statement: PatternStatement,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): GradientSpec | null => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.gradient!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return null;
  const toProp = entries.get('to');
  const fromProp = entries.get('from');
  const axisProp = entries.get('axis');
  if (toProp === undefined || axisProp === undefined) {
    report.report(
      statement.span,
      'asset.texture.missing-property',
      'Gradient pattern requires to and axis properties.',
    );
    return null;
  }
  const axis = readNameOption(axisProp, AXES, report, 'Gradient axis must be u, v, x, y, or z.');
  const spaceProp = entries.get('space');
  const space =
    spaceProp === undefined
      ? 'local'
      : readNameOption(
          spaceProp,
          GRADIENT_SPACES,
          report,
          'Gradient space must be local or model.',
        );
  const soft = readBoundedRatio(entries.get('soft'), 0.25, 'Gradient soft', context, report);
  if (axis === null || space === null || soft === null) return null;
  const to = readGradientStop(grid, toProp, palette, report);
  if (!to) return null;
  const from = fromProp ? readGradientStop(grid, fromProp, palette, report) : null;
  if (fromProp && !from) return null;
  return { from, to, axis, space, soft };
};

export const applyGradientPattern = (
  statement: PatternStatement,
  chartId: string,
  regions: readonly TextureRegion[],
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  report: TextureReporter,
): boolean => {
  const spec = readGradientSpec(statement, palette, context, grid, report);
  if (spec === null) return false;
  if (sampleBudget(regions, 4) === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Texture gradient exceeds the bounded work budget.',
    );
    return false;
  }
  const band = Math.max(0.06, spec.soft * 0.35);
  for (const region of regions) {
    for (let y = 0; y < region.height; y += 1) {
      for (let x = 0; x < region.width; x += 1) {
        paintGradientTexel(grid, chartId, region, x, y, spec, band, scene);
      }
    }
  }
  return true;
};

// ── Stamps preparation & placement ───────────────────────────────────────────────────────────

const prepareSingleStamp = (
  declaration: ProgramTextureStampDecl,
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): TextureStamp | null => {
  const { source, span, id } = declaration;
  if (source.kind !== 'inline') {
    report.report(span, 'asset.texture.invalid-stamp', 'Unresolved stamp definition.');
    return null;
  }
  const { width, height, layers } = source;
  const work = layers.reduce((sum, { primitive }) => sum + primitiveWork(primitive), 0);
  if (width * height * work > MAX_TEXTURE_WORK) {
    report.report(
      span,
      'asset.texture.invalid-stamp',
      'Stamp exceeds the texture sampling budget.',
    );
    return null;
  }
  const cells = Array<TextureStampCell | null>(width * height).fill(null);
  for (const { primitive, fill: fillExpr } of layers) {
    const role = readRole(fillExpr, palette, false, report.path, propertyIssue(report), span);
    if (!role) return null;
    if (
      !applyPrimitive(primitive, cells, Object.freeze({ role: role.name }), null, width, height, 1)
    ) {
      report.report(
        span,
        'asset.texture.invalid-stamp',
        'Stamp layer ' + primitive.id + ' covers no texels.',
      );
      return null;
    }
  }
  if (!cells.some(Boolean)) {
    report.report(span, 'asset.texture.invalid-stamp', 'Stamp covers no texels.');
    return null;
  }
  return Object.freeze({ id, width, height, cells: Object.freeze(cells), span });
};

export const prepareStamps = (
  declarations: readonly ProgramTextureStampDecl[],
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): ReadonlyMap<string, TextureStamp> | null => {
  const result = new Map<string, TextureStamp>();
  let valid = true;
  const sorted = [...declarations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const declaration of sorted) {
    if (typeof declaration.id !== 'string' || result.has(declaration.id)) {
      report.report(
        declaration.span,
        'asset.texture.duplicate-stamp',
        'Texture stamp identifiers must be unique.',
      );
      valid = false;
      continue;
    }
    const stamp = prepareSingleStamp(declaration, palette, report);
    if (stamp === null) valid = false;
    else result.set(declaration.id, stamp);
  }
  return valid ? result : null;
};

const STAMP_ANCHORS: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  top_left: [0, 0],
  top: [0.5, 0],
  top_right: [1, 0],
  left: [0, 0.5],
  center: [0.5, 0.5],
  right: [1, 0.5],
  bottom_left: [0, 1],
  bottom: [0.5, 1],
  bottom_right: [1, 1],
});

type StampFlip = 'none' | 'x' | 'y' | 'xy';
const STAMP_FLIPS = new Set<string>(['none', 'x', 'y', 'xy']);

const applyStampAnchor = (
  x: number,
  y: number,
  anchor: ProgramProperty,
  region: TextureRegion,
  stamp: TextureStamp,
  report: TextureReporter,
): readonly [number, number] | null => {
  const alignment =
    anchor.value.kind === 'name' &&
    Object.prototype.hasOwnProperty.call(STAMP_ANCHORS, anchor.value.value)
      ? STAMP_ANCHORS[anchor.value.value]
      : undefined;
  if (alignment === undefined) {
    report.report(
      anchor.value.span,
      'asset.texture.invalid-anchor',
      'Stamp anchor must name one of the nine face-local anchors.',
    );
    return null;
  }
  const shiftedX = x + (region.width - stamp.width) * alignment[0];
  const shiftedY = y + (region.height - stamp.height) * alignment[1];
  if (!Number.isSafeInteger(shiftedX) || !Number.isSafeInteger(shiftedY)) {
    report.report(
      anchor.value.span,
      'asset.texture.stamp-off-grid',
      'Centered stamp placement must land on exact integer pixels; change face or stamp parity.',
    );
    return null;
  }
  return [shiftedX, shiftedY];
};

interface ProtectPolicy {
  readonly padding: number;
  readonly protectCells: boolean;
  readonly freezeRect: boolean;
}

const readProtectPolicy = (
  protect: ProgramProperty | undefined,
  region: TextureRegion,
  context: TextureExpressionContext,
  report: TextureReporter,
  fallback: SourceSpan,
): ProtectPolicy | null => {
  if (protect === undefined) return { padding: 0, protectCells: true, freezeRect: false };
  const evaluated = context.evaluateChoice(protect.value, 'bool', 'texel');
  if (evaluated?.kind === 'boolean')
    return { padding: 0, protectCells: evaluated.value, freezeRect: false };
  const margin = readIntegerValue(
    evaluated,
    'texel',
    report.path,
    propertyIssue(report),
    protect.value.span ?? protect.span,
  );
  if (margin === null) return null;
  if (margin < 0n || margin > BigInt(Math.max(region.width, region.height))) {
    report.report(
      protect.value.span ?? fallback,
      'asset.texture.invalid-protection',
      'Stamp protection requires a boolean or nonnegative integral texel margin bounded by its face.',
    );
    return null;
  }
  return { padding: Number(margin), protectCells: true, freezeRect: true };
};

const resolveStampPlacement = (
  entries: ReadonlyMap<string, ProgramProperty>,
  statement: ProgramTextureStampUse,
  region: TextureRegion,
  stamp: TextureStamp,
  context: TextureExpressionContext,
  report: TextureReporter,
): Readonly<{
  readonly coords: readonly [number, number];
  readonly flip: StampFlip;
  readonly positionSpan: SourceSpan;
}> | null => {
  const at = entries.get('at');
  const anchor = entries.get('anchor');
  const offset = entries.get('offset');
  const validPair =
    (at !== undefined && anchor === undefined && offset === undefined) ||
    (at === undefined && anchor !== undefined && offset !== undefined);
  if (!validPair) {
    report.report(
      statement.span,
      'asset.texture.stamp-placement',
      'Stamp placement requires exactly at or the pair anchor and offset.',
    );
    return null;
  }
  const position = at ?? offset!;
  const flipEntry = entries.get('flip');
  let flip: StampFlip = 'none';
  if (flipEntry !== undefined) {
    if (flipEntry.value.kind === 'name' && STAMP_FLIPS.has(flipEntry.value.value)) {
      flip = flipEntry.value.value as StampFlip;
    } else {
      report.report(
        flipEntry.value.span ?? statement.span,
        'asset.texture.invalid-flip',
        'Stamp flip must be one of none, x, y, or xy.',
      );
      return null;
    }
  }
  const delta = readTexelVector(
    position.value,
    context,
    2,
    report.path,
    propertyIssue(report),
    position.span,
  );
  if (delta === null) return null;
  const coords =
    anchor === undefined
      ? ([delta[0]!, delta[1]!] as const)
      : applyStampAnchor(delta[0]!, delta[1]!, anchor, region, stamp, report);
  return coords === null ? null : { coords, flip, positionSpan: position.value.span };
};

const paintSingleStampCell = (
  grid: PaintGrid,
  region: TextureRegion,
  tx: number,
  ty: number,
  roleName: string,
  palette: ReadonlyMap<string, PaletteRole>,
  protectCells: boolean,
  report: TextureReporter,
  span: SourceSpan,
): void => {
  const selected = readRole(
    { kind: 'name', value: roleName, span },
    palette,
    false,
    report.path,
    propertyIssue(report),
    span,
  );
  const id = selected === null ? null : roleId(grid, selected.name);
  if (id === null) return;
  if (protectCells) paintStamp(grid, region.x + tx, region.y + ty, id, 2);
  else paint(grid, region.x + tx, region.y + ty, id, 2);
};

const paintStampCells = (
  grid: PaintGrid,
  region: TextureRegion,
  x: number,
  y: number,
  stamp: TextureStamp,
  flip: StampFlip,
  palette: ReadonlyMap<string, PaletteRole>,
  protectCells: boolean,
  report: TextureReporter,
  span: SourceSpan,
): void => {
  const flipX = flip === 'x' || flip === 'xy';
  const flipY = flip === 'y' || flip === 'xy';
  for (let row = 0; row < stamp.height; row += 1) {
    const targetRow = flipY ? stamp.height - 1 - row : row;
    for (let column = 0; column < stamp.width; column += 1) {
      const cell = stamp.cells[row * stamp.width + column];
      if (cell === null) continue;
      const targetColumn = flipX ? stamp.width - 1 - column : column;
      paintSingleStampCell(
        grid,
        region,
        x + targetColumn,
        y + targetRow,
        cell.role,
        palette,
        protectCells,
        report,
        span,
      );
    }
  }
};

export const stampUse = (
  statement: ProgramTextureStampUse,
  region: TextureRegion,
  stamps: ReadonlyMap<string, TextureStamp>,
  context: TextureExpressionContext,
  palette: ReadonlyMap<string, PaletteRole>,
  grid: PaintGrid,
  report: TextureReporter,
): void => {
  const stamp = stamps.get(statement.id);
  if (stamp === undefined) {
    report.report(
      statement.span,
      'asset.texture.unknown-stamp',
      'Unknown texture stamp "' + statement.id + '".',
    );
    return;
  }
  const entries = properties(
    statement.properties,
    STAMP_USE_KEYS,
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return;
  const resolved = resolveStampPlacement(entries, statement, region, stamp, context, report);
  if (resolved === null) return;
  const policy = readProtectPolicy(entries.get('protect'), region, context, report, statement.span);
  if (policy === null) return;
  const [x, y] = resolved.coords;
  if (
    x - policy.padding < 0 ||
    y - policy.padding < 0 ||
    x + stamp.width + policy.padding > region.width ||
    y + stamp.height + policy.padding > region.height
  ) {
    report.report(
      resolved.positionSpan,
      'asset.texture.stamp-out-of-bounds',
      'Stamp placement and its protection margin must fit entirely within the owning face.',
    );
    return;
  }
  if (policy.freezeRect) {
    for (let row = y - policy.padding; row < y + stamp.height + policy.padding; row += 1) {
      for (let col = x - policy.padding; col < x + stamp.width + policy.padding; col += 1) {
        grid.fixed[(region.y + row) * grid.width + region.x + col] = 1;
      }
    }
  }
  paintStampCells(
    grid,
    region,
    x,
    y,
    stamp,
    resolved.flip,
    palette,
    policy.protectCells,
    report,
    statement.span,
  );
};
