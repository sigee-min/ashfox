import { choices, fnv1a32, type DiagnosticDetails } from '@ashfox/internal-contracts';
import type { ObbBasis, TransformLink } from '../../../math/obb';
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
import {
  forEachRect,
  freezeDetailSpan,
  hasRectMargin,
  inBounds,
  ORTHO_OFFSETS,
  wrapIndex,
} from '../../rasterKernel';
import type { AssetSymbolId, AssetTexelValue, TypedSurface } from './ir';
import {
  MAX_SAFE,
  evaluateAssetExpression,
  type AssetExpectedType,
  type AssetExpressionEvaluationResult,
  type AssetValue,
} from './value';

// ── Shared texture contracts & reporter ──────────────────────────────────────────────────────

export interface PlaneBasisSpec {
  readonly u: Vec3;
  readonly v: Vec3;
  readonly normal: Vec3;
}
export interface SceneObb extends ObbBasis {
  readonly id: string;
  readonly chartKey: string | null;
  readonly origin: Vec3;
  readonly pivot: Vec3;
  readonly chain: readonly TransformLink[];
  readonly planeBasis?: PlaneBasisSpec;
  readonly cylinder?: CylinderLayoutShape;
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
type ReportFn<R> = (
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => R;
export type TextureReporter = {
  readonly path: string;
  readonly owner: SourceSpan;
  readonly issue: AssetTextureIssue;
  bad: boolean;
  sinkFailed: boolean;
  report: ReportFn<void>;
  fail: ReportFn<null>;
  reject: ReportFn<false>;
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
    report: (span, code, msg, hint, details) => result.issue(path, span, code, msg, hint, details),
    fail: (span, code, msg, hint, details) => (
      result.issue(path, span, code, msg, hint, details),
      null
    ),
    reject: (span, code, msg, hint, details) => (
      result.issue(path, span, code, msg, hint, details),
      false
    ),
    issue: (sourcePath, span, code, msg, hint, details) => {
      result.bad = true;
      try {
        issue(sourcePath, span, code, msg, hint, details);
      } catch (error) {
        result.sinkFailed = true;
        throw error;
      }
    },
  };
  return result;
};

export const ownEntries = <T>(value: Readonly<Record<string, T>>): readonly [string, T][] =>
  Object.keys(value)
    .sort()
    .map((key) => [key, value[key]!] as [string, T]);

const MAX_SAFE_BIGINT = BigInt(MAX_SAFE);
const toSafeNumber = (value: bigint): number | null =>
  value < -MAX_SAFE_BIGINT || value > MAX_SAFE_BIGINT ? null : Number(value);

export const integerContract = (
  value: AssetTexelValue,
  report: TextureReporter,
  span: SourceSpan,
  label: string,
): number | null => {
  const n = toSafeNumber(value.value.numerator);
  return n === null || n <= 0 || n > TEXTURE_MAX_RESOLUTION
    ? report.fail(span, 'asset.texture.invalid-contract', `${label} is outside the atlas limit.`)
    : n;
};

export const surfacePayload = (
  surface: TypedSurface,
  report: TextureReporter,
): ProgramTextureDecl | null =>
  surface.textureSource?.payload ??
  report.fail(
    surface.textureSource?.span ?? surface.span,
    'asset.missing-surface-texture',
    'A concrete surface must directly own a texture payload.',
  );

// ── Expressions, properties, and unified value readers ───────────────────────────────────────

type ExpressionChoices = readonly ['ratio', undefined] | readonly ['bool', 'texel'];

export interface TextureExpressionContext {
  readonly evaluateChoice: (
    expression: ProgramExpr,
    ...choices: ExpressionChoices
  ) => AssetValue | null;
  readonly ownerSpan: SourceSpan;
  readonly values: ReadonlyMap<string, AssetValue>;
  readonly evaluate: (expression: ProgramExpr, expected?: AssetExpectedType) => AssetValue | null;
}

export const createTextureExpressionContext = (
  ownerSpan: SourceSpan,
  report: TextureReporter,
): TextureExpressionContext => {
  const values = new Map<string, AssetValue>();
  const attempt = (
    expression: ProgramExpr,
    expected?: AssetExpectedType,
  ): AssetExpressionEvaluationResult | null => {
    try {
      return evaluateAssetExpression(expression, values, expected);
    } catch {
      return null;
    }
  };
  return {
    ownerSpan,
    values,
    evaluate: (expression, expected) => {
      const result = attempt(expression, expected);
      if (result === null)
        return report.fail(
          ownerSpan,
          'asset.texture.invalid-expression',
          'Texture expression is malformed or exceeds the exact value boundary.',
        );
      if (result.ok) return result.value;
      for (const d of result.diagnostics) report.report(d.span, d.code, d.message);
      return null;
    },
    evaluateChoice: (expression, ...opts) => {
      for (const expected of opts) {
        const result = attempt(expression, expected);
        if (result?.ok) return result.value;
      }
      return null;
    },
  };
};

export const properties = (
  entries: readonly ProgramProperty[],
  allowed: readonly string[],
  ownerSpan: SourceSpan,
  report: TextureReporter,
): ReadonlyMap<string, ProgramProperty> | null => {
  const allowedSet = new Set(allowed);
  const result = new Map<string, ProgramProperty>();
  let valid = true;
  for (const entry of entries) {
    if (!allowedSet.has(entry.name)) {
      report.report(
        entry.span ?? ownerSpan,
        'asset.texture.unknown-property',
        `Unknown texture property "${entry.name}".`,
        docsHint('surface'),
        choices(entry.name, allowed),
      );
      valid = false;
    } else if (result.has(entry.name)) {
      report.report(
        entry.span ?? ownerSpan,
        'asset.texture.duplicate-property',
        `Texture property "${entry.name}" is declared more than once.`,
      );
      valid = false;
    } else result.set(entry.name, entry);
  }
  return valid ? result : null;
};

const readIntegerValue = (
  value: AssetValue | null,
  expectedUnit: 'plain' | 'texel',
  report: TextureReporter,
  span: SourceSpan,
): bigint | null =>
  value?.kind === 'number' && value.value.unit === expectedUnit && value.value.denominator === 1n
    ? value.value.numerator
    : report.fail(
        span,
        'asset.texture.invalid-integer',
        `Texture value requires an integral ${expectedUnit} number.`,
      );

export const readInteger = (
  expression: ProgramExpr,
  context: TextureExpressionContext,
  expectedUnit: 'plain' | 'texel',
  report: TextureReporter,
  fallback: SourceSpan,
): bigint | null =>
  readIntegerValue(
    context.evaluate(expression, expectedUnit === 'plain' ? 'integer' : 'texel'),
    expectedUnit,
    report,
    expression.span ?? fallback,
  );

const readEnumOption = <T extends string>(
  entry: ProgramProperty | undefined,
  allowed: readonly T[],
  fallback: T,
  code: string,
  message: string,
  report: TextureReporter,
  hint?: string,
): T | null => {
  if (entry === undefined) return fallback;
  const raw = entry.value.kind === 'name' ? entry.value.value : '';
  const match = allowed.find((name) => name === raw);
  return match !== undefined
    ? match
    : report.fail(
        entry.value.span,
        code,
        message,
        hint,
        hint && raw ? choices(raw, allowed) : undefined,
      );
};

export const readTexelVector = (
  expression: ProgramExpr,
  context: TextureExpressionContext,
  length: 2 | 3,
  report: TextureReporter,
  fallback: SourceSpan,
): readonly number[] | null => {
  const span = expression.span ?? fallback;
  let values: readonly AssetValue[];
  if (length === 3 && expression.kind === 'vector' && expression.values.length === 3) {
    values = expression.values
      .map((entry) => context.evaluate(entry, 'texel'))
      .filter((entry): entry is AssetValue => entry !== null);
  } else {
    const value = context.evaluate(expression, 'vec2<texel>');
    values = value?.kind === 'vector' ? value.values : [];
  }
  if (values.length !== length || values.some((entry) => entry.kind !== 'number'))
    return report.fail(
      span,
      'asset.texture.invalid-vector',
      'Texture coordinates require an integral texel vector.',
    );
  const result: number[] = [];
  for (const entry of values) {
    if (entry.kind !== 'number') return null;
    const converted = toSafeNumber(entry.value.numerator);
    if (entry.value.unit !== 'texel' || entry.value.denominator !== 1n || converted === null)
      return report.fail(
        span,
        'asset.texture.invalid-vector',
        'Texture coordinates require safe integral texels.',
      );
    result.push(converted);
  }
  return result;
};

export const createPropReader = (
  entries: ReadonlyMap<string, ProgramProperty>,
  context: TextureExpressionContext,
  report: TextureReporter,
) => ({
  enum: <T extends string>(
    key: string,
    allowed: readonly T[],
    fallback: T,
    msg: string,
    code = 'asset.texture.invalid-pattern',
    hint?: string,
  ): T | null => readEnumOption(entries.get(key), allowed, fallback, code, msg, report, hint),
  int: (
    key: string,
    fallback: number,
    min: number,
    max: number,
    msg: string,
    unit: 'plain' | 'texel' = 'texel',
    code = 'asset.texture.invalid-pattern',
  ): number | null => {
    const entry = entries.get(key);
    if (entry === undefined) return fallback;
    const val = readInteger(entry.value, context, unit, report, entry.span);
    return val === null || val < BigInt(min) || val > BigInt(max)
      ? report.fail(entry.value.span, code, msg)
      : Number(val);
  },
  ratio: <T extends number | undefined>(
    key: string,
    fallback: T,
    use: RatioUse,
  ): number | T | null => readBoundedRatio(entries.get(key), fallback, use, context, report),
  ident: (key: string, code: string, msg: string, nonEmpty = false): string | undefined | null => {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    return entry.value.kind === 'name' && (!nonEmpty || entry.value.value.length > 0)
      ? entry.value.value
      : report.fail(entry.value.span, code, msg);
  },
});

type RatioUse = 'Edge strength' | 'Gradient soft' | 'AO strength' | 'PBR';

export const readBoundedRatio = <T extends number | undefined>(
  entry: ProgramProperty | undefined,
  defaultValue: T,
  use: RatioUse,
  context: TextureExpressionContext,
  report: TextureReporter,
): number | T | null => {
  if (entry === undefined) return defaultValue;
  const pbr = use === 'PBR';
  const failRatio = (reason: string) =>
    pbr
      ? report.fail(
          entry.value.span,
          'asset.texture.invalid-pbr',
          `PBR property "${entry.name}" ${reason}`,
          docsHint('surface'),
        )
      : report.fail(entry.value.span, 'asset.texture.invalid-ratio', `${use} ${reason}`);
  const value = pbr
    ? context.evaluateChoice(entry.value, 'ratio', undefined)
    : context.evaluate(entry.value, 'ratio');
  if (
    value?.kind !== 'number' ||
    !(value.value.unit === 'ratio' || (pbr && value.value.unit === 'plain')) ||
    value.value.denominator <= 0n
  )
    return failRatio('requires a ratio.');
  const { numerator, denominator } = value.value;
  const variation = entry.name === PBR_PROPERTY.roughnessVariation;
  if (numerator < 0n || (variation ? numerator * 10n > denominator * 3n : numerator > denominator))
    return failRatio(`must be between 0 and ${variation ? '0.3' : '1'}.`);
  const ratio = Number(numerator) / Number(denominator);
  return pbr ? Math.round(ratio * 10_000) / 10_000 : ratio;
};

// ── Coherent noise & hashing ─────────────────────────────────────────────────────────────────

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

const lerpInt = (left: number, right: number, offset: number, scale: number): number =>
  Math.floor((left * (scale - offset) + right * offset) / scale);

const coatGrain = ([x, y, z]: Point3, seed: number, fur: boolean): number => {
  const radius = fur ? 0 : 2;
  let sum = 0;
  for (let i = -radius; i <= radius; i += 1) {
    for (let j = -2; j <= 2; j += 1) {
      for (let k = -radius; k <= radius; k += 1) {
        const weight = (radius + 1 - Math.abs(i)) * (3 - Math.abs(j)) * (radius + 1 - Math.abs(k));
        sum += weight * (hash3(x + i, y + j, z + k, seed, fur ? 503 : 419) / 0x100000000 - 0.5);
      }
    }
  }
  return sum / Math.sqrt(fur ? 19 : 19 ** 3);
};

const coherentValue = (
  [px, py, pz]: Point3,
  [sx, sy, sz]: readonly [number, number, number],
  seed: number,
  stream: number,
): number => {
  const [cx, cy, cz] = [Math.floor(px / sx), Math.floor(py / sy), Math.floor(pz / sz)];
  const [fx, fy, fz] = [wrapIndex(px, sx), wrapIndex(py, sy), wrapIndex(pz, sz)];
  const h = (dx: number, dy: number, dz: number) => hash3(cx + dx, cy + dy, cz + dz, seed, stream);
  const plane = (dz: number) =>
    lerpInt(
      lerpInt(h(0, 0, dz), h(1, 0, dz), fx, sx),
      lerpInt(h(0, 1, dz), h(1, 1, dz), fx, sx),
      fy,
      sy,
    );
  return lerpInt(plane(0), plane(1), fz, sz) >>> 0;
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

const rampRole = (
  shadow: string,
  base: string,
  light: string,
): Extract<PaletteRole, { kind: 'ramp' }> => ({
  kind: 'ramp',
  shadow,
  base,
  light,
  tones: expandRampFive([shadow, base, light]),
});

const readPaletteRole = (
  entry: ProgramProperty,
  context: TextureExpressionContext,
  report: TextureReporter,
): PaletteRole | null => {
  if (entry.value.kind === 'call' && entry.value.name === 'ramp') {
    const expression = entry.value;
    if (expression.args.length !== 2)
      return report.fail(
        expression.span,
        'asset.texture.invalid-color',
        'ramp() requires (baseColor, preset).',
      );
    const baseVal = context.evaluate(expression.args[0]!, 'color');
    const presetExpr = expression.args[1]!;
    if (baseVal?.kind !== 'color' || !COLOR_LITERAL.test(baseVal.value))
      return report.fail(
        expression.args[0]!.span,
        'asset.texture.invalid-color',
        'ramp() base must be #RRGGBB.',
      );
    if (presetExpr.kind !== 'name' || !RAMP_PRESETS.includes(presetExpr.value as RampPreset))
      return report.fail(
        presetExpr.span,
        'asset.texture.invalid-ramp',
        `ramp() preset must be one of ${RAMP_PRESETS.join(', ')}.`,
      );
    const [shadow, base, light] = generateHueShiftedRamp(
      baseVal.value.toLowerCase(),
      presetExpr.value as RampPreset,
    );
    return rampRole(shadow, base, light);
  }
  const exprs =
    entry.value.kind === 'vector' && entry.value.values.length === 3
      ? entry.value.values
      : [entry.value];
  const colors: string[] = [];
  for (const expr of exprs) {
    const val = context.evaluate(expr, 'color');
    if (val?.kind !== 'color' || !COLOR_LITERAL.test(val.value))
      return report.fail(
        entry.value.span,
        'asset.texture.invalid-color',
        'Palette roles require one color or a three-color ramp.',
      );
    colors.push(val.value.toLowerCase());
  }
  if (colors.length === 1) return { kind: 'color', color: colors[0]! };
  return relativeLuminance(colors[0]!) < relativeLuminance(colors[1]!) &&
    relativeLuminance(colors[1]!) < relativeLuminance(colors[2]!)
    ? rampRole(colors[0]!, colors[1]!, colors[2]!)
    : report.fail(
        entry.value.span,
        'asset.texture.invalid-ramp',
        'Palette ramp colors must increase from shadow to base to light.',
      );
};

export const readPalette = (
  declaration: ProgramTexturePalette,
  context: TextureExpressionContext,
  report: TextureReporter,
): ReadonlyMap<string, PaletteRole> | null => {
  if (!declaration || typeof declaration !== 'object' || !Array.isArray(declaration.properties))
    return report.fail(
      context.ownerSpan,
      'asset.texture.invalid-palette',
      'Texture palette is malformed.',
    );
  const result = new Map<string, PaletteRole>();
  const seen = new Set<string>();
  let valid = true;
  for (const entry of declaration.properties) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string') {
      report.report(
        declaration.span,
        'asset.texture.invalid-palette-role',
        'Palette role declaration is malformed.',
      );
      valid = false;
      continue;
    }
    if (seen.has(entry.name)) {
      report.report(
        entry.span,
        'asset.texture.duplicate-role',
        `Palette role "${entry.name}" is declared more than once.`,
      );
      valid = false;
      continue;
    }
    seen.add(entry.name);
    const role = readPaletteRole(entry, context, report);
    if (role === null) valid = false;
    else result.set(entry.name, role);
  }
  if (result.size === 0) {
    report.report(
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
  report: TextureReporter,
  fallback: SourceSpan,
): Readonly<{ readonly name: string; readonly role: PaletteRole }> | null => {
  if (expression.kind !== 'name')
    return report.fail(
      expression.span ?? fallback,
      'asset.texture.invalid-role',
      'Paint operations must name a palette role.',
    );
  const selected = palette.get(expression.value);
  if (selected === undefined)
    return report.fail(
      expression.span,
      'asset.texture.unknown-role',
      `Unknown palette role "${expression.value}".`,
    );
  if (requireRamp && selected.kind !== 'ramp')
    return report.fail(
      expression.span,
      'asset.texture.ramp-required',
      'This paint operation requires a three-color palette ramp.',
    );
  return { name: expression.value, role: selected };
};

const readRoleId = (
  expression: ProgramExpr,
  palette: ReadonlyMap<string, PaletteRole>,
  grid: PaintGrid,
  requireRamp: boolean,
  report: TextureReporter,
  fallback: SourceSpan,
): number | null => {
  const role = readRole(expression, palette, requireRamp, report, fallback);
  return role === null ? null : roleId(grid, role.name);
};

const FILL_TONE_MAP = new Map<string, 0 | 2 | 4>([
  ['fill.shadow', 0],
  ['fill.base', 2],
  ['fill.light', 4],
]);
const isPatternPaintProp = (name: string): boolean =>
  name === 'paint' || name === 'from' || name === 'to';

export const isFillToneProperty = (scope: unknown, item: unknown): boolean => {
  if (!item || typeof item !== 'object' || !('kind' in item) || item.kind !== 'property')
    return false;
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
    if (gradient && tone !== 2)
      return { ...prop, value: { ...value, value: fillName! }, fillTone: tone };
    const color = baseFill.tones[tone];
    role = rampRole(color, color, color);
  } else if (value.kind === 'color' || value.kind === 'call' || value.kind === 'vector') {
    role = readPaletteRole(prop, resources.context, resources.report);
  } else return prop;
  if (!role) return prop;
  if (role.kind !== 'ramp') role = rampRole(role.color, role.color, role.color);
  const name = `${role.shadow}/${role.base}/${role.light}`;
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
) => {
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
export interface TextureStamp {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly cells: readonly (Readonly<{ readonly role: string }> | null)[];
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
  const roles: PaletteRole[] = [{ kind: 'color', color: '#000000' }];
  const roleIds = new Map<string, number>();
  for (const name of [...palette.keys()].sort()) {
    roleIds.set(name, roles.length);
    roles.push(palette.get(name)!);
  }
  const lookup = { get: (name: string) => roleIds.get(name) };
  return (width, height) => ({
    width,
    height,
    roles,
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
  return faceTexelToLocal(
    region.direction,
    [0, 0, 0],
    region.boxSize,
    (x + 0.5) / region.width,
    (y + 0.5) / region.height,
  );
};

export const applyAoToGrid = (grid: PaintGrid): void => {
  for (let i = 0; i < grid.ao.length; i += 1) {
    const step = grid.ao[i]!;
    if (step === 0 || grid.fixed[i] !== 0 || grid.roles[grid.values[i]!]?.kind !== 'ramp') continue;
    grid.tones[i] = Math.max(0, grid.tones[i]! - step);
  }
};

export const roleId = (grid: PaintGrid, name: string): number | null =>
  grid.roleIds.get(name) ?? null;

const inGridBounds = (grid: PaintGrid, x: number, y: number): boolean =>
  Number.isSafeInteger(x) && Number.isSafeInteger(y) && inBounds(x, y, grid.width, grid.height);

const paint = (grid: PaintGrid, x: number, y: number, role: number, tone: PaintTone): void => {
  if (!inGridBounds(grid, x, y) || role <= 0 || role >= grid.roles.length) return;
  const index = y * grid.width + x;
  if (grid.gradientSide) grid.gradientSide[index] = 0;
  grid.values[index] = role;
  grid.tones[index] = tone;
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
  const [x0, y0] = [Math.max(0, x), Math.max(0, y)];
  const [w, h] = [Math.min(grid.width, x + width) - x0, Math.min(grid.height, y + height) - y0];
  if (w > 0 && h > 0)
    forEachRect(x0, y0, w, h, grid.width, (lx, ly) => paint(grid, x0 + lx, y0 + ly, role, tone));
};

export const forEachMutableRampTexel = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  visit: (region: TextureRegion, x: number, y: number, idx: number, roleId: number) => void,
): void => {
  for (const r of regions) {
    forEachRect(r.x, r.y, r.width, r.height, grid.width, (x, y, idx) => {
      const rid = grid.values[idx]!;
      if (grid.fixed[idx] === 0 && grid.roles[rid]?.kind === 'ramp') visit(r, x, y, idx, rid);
    });
  }
};

export const boxRegions = (
  size: readonly [number, number, number],
  density: 1 | 2 | 4 = 1,
): readonly TextureRegion[] | null => {
  if (size.length !== 3 || !size.every((v) => Number.isSafeInteger(v) && v > 0)) return null;
  const [w, h, d] = [size[0] * density, size[1] * density, size[2] * density];
  const texels: readonly [number, number, number] = [w, h, d];
  const faces: readonly (readonly [FaceDirection, number, number, number, number])[] = [
    ['north', d, d, w, h],
    ['south', d + w + d, d, w, h],
    ['east', d + w, d, d, h],
    ['west', 0, d, d, h],
    ['up', d, 0, w, d],
    ['down', d + w, 0, w, d],
  ];
  return faces.map(([direction, x, y, width, height]) => ({
    x,
    y,
    width,
    height,
    direction,
    density,
    boxSize: size,
    pointAt: (px: number, py: number) => {
      const p = faceTexelToLocal(
        direction,
        [0, 0, 0],
        texels,
        (px + 0.5) / width,
        (py + 0.5) / height,
      );
      return [
        Math.min(texels[0] - 1, Math.floor(p[0])),
        Math.min(texels[1] - 1, Math.floor(p[1])),
        Math.min(texels[2] - 1, Math.floor(p[2])),
      ] as const;
    },
  }));
};

export const sampleBudget = (
  regions: readonly Pick<TextureRegion, 'width' | 'height'>[],
  cost: number,
): number | null => {
  let total = 0;
  for (const r of regions) {
    const size = r.width * r.height;
    if (!Number.isSafeInteger(size) || size < 0 || total > MAX_TEXTURE_WORK - size * cost)
      return null;
    total += size * cost;
  }
  return total;
};

const requireBudget = (
  regions: readonly Pick<TextureRegion, 'width' | 'height'>[],
  cost: number,
  span: SourceSpan,
  message: string,
  report: TextureReporter,
): boolean =>
  sampleBudget(regions, cost) !== null || report.reject(span, 'asset.texture-budget', message);

export type EmitDetail = (detail: TextureCanvasDetail) => boolean;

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
    let col = 0;
    const rowBase = row * grid.width;
    while (col < grid.width) {
      const selected = grid.values[rowBase + col]!;
      if (selected === 0) {
        col += 1;
        continue;
      }
      const tone = grid.tones[rowBase + col]!;
      let end = col + 1;
      while (
        end < grid.width &&
        grid.values[rowBase + end] === selected &&
        grid.tones[rowBase + end] === tone
      )
        end += 1;
      const key = selected * 5 + tone;
      let color = colorCache[key];
      if (color === undefined) {
        const role = grid.roles[selected]!;
        color = colorCache[key] =
          role.kind === 'color' ? role.color : role.tones[tone as PaintTone];
      }
      if (
        !emit(
          freezeDetailSpan(
            `${owner}:paint:${ordinal}`,
            color,
            originX + col,
            originY + row,
            end - col,
            1,
          ),
        )
      )
        return false;
      ordinal += 1;
      col = end;
    }
  }
  return true;
};

export const maskFor = (
  id: string,
  origin: readonly [number, number],
  width: number,
  height: number,
  bits: string,
): TextureAlphaMask => ({ id, x: origin[0], y: origin[1], width, height, bits });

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
    )
      return false;
    layer.push(value);
    return true;
  };
  return {
    details,
    masks,
    emitDetail: (d) => append(details, d),
    emitMask: (m) => append(masks, m),
  };
};

// ── Face operations & grain ──────────────────────────────────────────────────────────────────

const GRAIN_MODES = ['clustered', 'soft', 'fur', 'wood', 'cloth', 'brushed', 'none'] as const;

export const readGrainModeProperty = (
  statements: readonly ProgramTextureChart['statements'][number][],
  report: TextureReporter,
): GrainMode | null | undefined => {
  const props = statements.filter(
    (entry): entry is ProgramProperty => entry.kind === 'property' && entry.name === 'grain',
  );
  if (props.length === 0) return undefined;
  if (props.length > 1)
    return report.fail(
      props[1]!.span,
      'asset.texture.duplicate-property',
      'Duplicate grain property.',
    );
  return readEnumOption(
    props[0],
    GRAIN_MODES,
    'none',
    'asset.texture.invalid-grain',
    'Grain must be clustered, soft, fur, wood, cloth, brushed, or none.',
    report,
  );
};

export const applyFaceFill = (
  fillProp: ProgramProperty,
  region: TextureRegion,
  palette: ReadonlyMap<string, PaletteRole>,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const id = readRoleId(fillProp.value, palette, grid, true, report, fillProp.span);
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
  if (value.kind !== 'name' || value.value === targetDir)
    return report.reject(
      value.span,
      'asset.texture.invalid-mirror',
      'Face mirror must name a distinct face direction.',
    );
  const src = regions.find((c) => c.direction === value.value);
  if (src === undefined)
    return report.reject(
      value.span,
      'asset.texture.invalid-mirror',
      'Face mirror target has no geometry-owned region.',
    );
  if (src.width !== targetRegion.width || src.height !== targetRegion.height)
    return report.reject(
      value.span,
      'asset.texture.invalid-mirror',
      'Mirrored faces must have identical texel dimensions.',
    );
  forEachRect(
    targetRegion.x,
    targetRegion.y,
    targetRegion.width,
    targetRegion.height,
    grid.width,
    (x, y, dstIdx) => {
      const srcIdx = (src.y + y) * grid.width + (src.x + src.width - 1 - x);
      if (grid.gradientSide) grid.gradientSide[dstIdx] = grid.gradientSide[srcIdx]!;
      grid.values[dstIdx] = grid.values[srcIdx]!;
      grid.tones[dstIdx] = grid.tones[srcIdx]!;
      grid.fixed[dstIdx] = grid.fixed[srcIdx]!;
      grid.ao[dstIdx] = grid.ao[srcIdx]!;
    },
  );
  return true;
};

const UINT32 = 0x100000000;
const HALF_UINT32 = UINT32 / 2;
const GRAIN_SKIP = 255;

const GRAIN_QUANT: readonly (readonly [number, number, number])[] = [
  [0, 0.29, 0.72],
  [0, 0.35, 0.75],
  [1, 0.28, 0.72],
  [2, 0.25, 0.65],
  [2, 0.29, 0.68],
];

const eligibleForGrain = (role: PaletteRole | undefined): boolean =>
  role?.kind === 'ramp' && role.shadow !== role.light;

const relaxGrainCell = (
  current: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  preserveBoundary: boolean,
): number => {
  const val = current[y * width + x]!;
  if (
    val === GRAIN_SKIP ||
    (preserveBoundary && (x === 0 || y === 0 || x === width - 1 || y === height - 1))
  )
    return val;
  let [min, max, count] = [4, 0, 0];
  for (const [dx, dy] of ORTHO_OFFSETS) {
    const [nx, ny] = [x + dx, y + dy];
    if (!inBounds(nx, ny, width, height)) continue;
    const nv = current[ny * width + nx]!;
    if (nv === GRAIN_SKIP) continue;
    min = Math.min(min, nv);
    max = Math.max(max, nv);
    count += 1;
  }
  if (count === 0) return val;
  const [low, high] = [max - 1, min + 1];
  return low <= high ? Math.max(low, Math.min(high, val)) : Math.round((low + high) / 2);
};

const grainRegion = (region: TextureRegion, grid: PaintGrid, seed: number): void => {
  const { width, height } = region;
  const raw = new Uint8Array(width * height).fill(GRAIN_SKIP);
  let firstAnchor: PaintTone | undefined;
  forEachRect(region.x, region.y, width, height, grid.width, (x, y, idx) => {
    if (grid.fixed[idx] !== 0 || !eligibleForGrain(grid.roles[grid.values[idx]!])) return;
    const anchor = grid.tones[idx] as PaintTone;
    firstAnchor ??= anchor;
    const sample = coherentValue(
      region.pointAt(x, y),
      anchor === 2 ? [3, 3, 3] : [2, 2, 2],
      seed,
      anchor === 2 ? 211 : 307,
    );
    const score = HALF_UINT32 + ((sample - HALF_UINT32) * (anchor === 2 ? 3 : 5)) / 2;
    const norm = Math.max(0, Math.min(UINT32 - 1, score)) / UINT32;
    const [offset, t0, t1] = GRAIN_QUANT[anchor]!;
    raw[y * width + x] = (norm < t0 ? offset : norm < t1 ? offset + 1 : offset + 2) as PaintTone;
  });
  if (firstAnchor === undefined) return;
  let current: Uint8Array<ArrayBufferLike> = raw;
  if (firstAnchor === 2) {
    const preserveBoundary = region.direction !== undefined;
    let next: Uint8Array<ArrayBufferLike> = new Uint8Array(raw.length);
    for (let pass = 0; pass < 3; pass += 1) {
      forEachRect(0, 0, width, height, width, (x, y, idx) => {
        next[idx] = relaxGrainCell(current, width, height, x, y, preserveBoundary);
      });
      [current, next] = [next, current];
    }
  }
  forEachRect(region.x, region.y, width, height, grid.width, (x, y, idx) => {
    const val = current[y * width + x]!;
    if (val === GRAIN_SKIP) return;
    grid.tones[idx] = (grid.tones[idx] === 2 ? Math.max(1, Math.min(3, val)) : val) as PaintTone;
  });
};

const DIRECTIONAL_CFG: Readonly<
  Record<'wood' | 'cloth' | 'brushed', readonly [readonly [number, number, number], number, number]>
> = {
  wood: [[4, 1, 4], 601, 0.2],
  cloth: [[2, 2, 2], 701, 0.22],
  brushed: [[3, 1, 3], 809, 0.2],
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
  const [scale, stream, cut] = DIRECTIONAL_CFG[mode];
  const norm = coherentValue(region.pointAt(x, y), scale, seed, stream) / UINT32;
  return norm < cut ? -1 : norm > 1 - cut ? 1 : 0;
};

export const applyGrainModes = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  modeFor: (region: TextureRegion) => GrainMode,
  seed: number,
  paintKey: string,
  span: SourceSpan,
  report: TextureReporter,
): boolean => {
  const active = regions.filter((r) => r.width * r.height > 4 && modeFor(r) !== 'none');
  if (!requireBudget(active, 24, span, 'Clustered grain exceeds the bounded work budget.', report))
    return false;
  const finalSeed = (seed ^ hashText(paintKey)) >>> 0;
  for (const region of active) {
    const mode = modeFor(region);
    if (mode === 'clustered') grainRegion(region, grid, finalSeed);
    else if (mode !== 'none') {
      forEachRect(region.x, region.y, region.width, region.height, grid.width, (x, y, idx) => {
        if (grid.fixed[idx] !== 0 || !eligibleForGrain(grid.roles[grid.values[idx]!])) return;
        const delta = directionalDeltaAt(region, x, y, finalSeed, mode);
        if (delta !== 0)
          grid.tones[idx] = Math.max(0, Math.min(4, grid.tones[idx]! + delta)) as PaintTone;
      });
    }
  }
  return true;
};

export const applyVoxelTone = (grid: PaintGrid, regions: readonly TextureRegion[]): void => {
  forEachMutableRampTexel(grid, regions, (r, x, y, _idx, rid) =>
    paint(grid, r.x + x, r.y + y, rid, r.direction === 'up' ? 4 : r.direction === 'down' ? 0 : 2),
  );
};

// ── Procedural patterns: border, stripe, edge, gradient, blotch ──────────────────────────────

type PatternStatement = Extract<ProgramTextureChart['statements'][number], { kind: 'pattern' }>;
type StripeAxis = 'u' | 'v' | 'x' | 'y' | 'z';
type GradientSpace = 'local' | 'model';

const BORDER_EDGES = ['all', 'top', 'bottom', 'sides'] as const;
const AXES = ['u', 'v', 'x', 'y', 'z'] as const;
const EDGE_MODES = ['highlight', 'wear', 'both'] as const;
const GRADIENT_SPACES = ['local', 'model'] as const;

export interface PatternApplyCtx {
  readonly statement: PatternStatement;
  readonly entries: ReadonlyMap<string, ProgramProperty>;
  readonly chartKey: string;
  readonly regions: readonly TextureRegion[];
  readonly palette: ReadonlyMap<string, PaletteRole>;
  readonly context: TextureExpressionContext;
  readonly grid: PaintGrid;
  readonly scene: TextureSceneContext | undefined;
  readonly report: TextureReporter;
}

export const shiftRampTone = (
  grid: PaintGrid,
  r: TextureRegion,
  x: number,
  y: number,
  idx: number,
  rid: number,
  delta: number,
): void =>
  paint(
    grid,
    r.x + x,
    r.y + y,
    rid,
    Math.max(0, Math.min(4, grid.tones[idx]! + delta)) as PaintTone,
  );

const applyBorderPattern = ({
  statement,
  entries,
  regions,
  palette,
  context,
  grid,
  report,
}: PatternApplyCtx): boolean => {
  const paintProp = entries.get('paint');
  if (paintProp === undefined)
    return report.reject(
      statement.span,
      'asset.texture.missing-property',
      'Border pattern requires a paint role.',
    );
  const r = createPropReader(entries, context, report);
  const id = readRoleId(paintProp.value, palette, grid, true, report, paintProp.span);
  const trim = r.int('width', 1, 1, 16, 'Border width must be between 1px and 16px.');
  const edges = r.enum(
    'edges',
    BORDER_EDGES,
    'all',
    'Border edges must be all, top, bottom, or sides.',
  );
  if (id === null || trim === null || edges === null) return false;
  const skipCap = regions.length > 1 && edges !== 'all';
  const bands: Pick<TextureRegion, 'x' | 'y' | 'width' | 'height'>[] = [];
  for (const reg of regions) {
    if (skipCap && (reg.direction === 'up' || reg.direction === 'down')) continue;
    const { x, y, width, height } = reg;
    const caps = height > (edges === 'all' ? 2 * trim : trim);
    if (caps && (edges === 'all' || edges === 'top')) bands.push({ x, y, width, height: trim });
    if (caps && (edges === 'all' || edges === 'bottom'))
      bands.push({ x, y: y + height - trim, width, height: trim });
    if (width > 2 * trim && (edges === 'all' || edges === 'sides')) {
      const inset = edges === 'all' && caps ? trim : 0;
      const side = { y: y + inset, width: trim, height: height - 2 * inset };
      bands.push({ x, ...side }, { x: x + width - trim, ...side });
    }
  }
  if (
    !requireBudget(
      bands,
      1,
      statement.span,
      'Border pattern exceeds the bounded work budget.',
      report,
    )
  )
    return false;
  for (const band of bands) fill(grid, band.x, band.y, band.width, band.height, id, 2);
  return true;
};

const applyStripePattern = ({
  statement,
  entries,
  regions,
  palette,
  context,
  grid,
  report,
}: PatternApplyCtx): boolean => {
  const [paintProp, axisProp, periodProp] = [
    entries.get('paint'),
    entries.get('axis'),
    entries.get('period'),
  ];
  if (!paintProp || !axisProp || !periodProp)
    return report.reject(
      statement.span,
      'asset.texture.missing-property',
      'Stripe pattern requires paint, axis, and period.',
    );
  const r = createPropReader(entries, context, report);
  const axis = r.enum('axis', AXES, 'u', 'Stripe axis must be u, v, x, y, or z.');
  const id = readRoleId(paintProp.value, palette, grid, true, report, paintProp.span);
  const period = r.int('period', 4, 2, 128, 'Stripe period must be between 2px and 128px.');
  const width = r.int('width', 1, 1, 64, 'Stripe width must be between 1px and 64px.');
  const phaseProp = entries.get('phase');
  const rawPhase = phaseProp
    ? readInteger(phaseProp.value, context, 'plain', report, phaseProp.span)
    : 0n;
  if (axis === null || id === null || period === null || width === null || rawPhase === null)
    return false;
  if (width >= period)
    return report.reject(
      statement.span,
      'asset.texture.invalid-pattern',
      'Stripe width must be smaller than period.',
    );
  if (
    !requireBudget(
      regions,
      2,
      statement.span,
      'Stripe pattern exceeds the bounded work budget.',
      report,
    )
  )
    return false;
  const mod = BigInt(period);
  const phase = Number(((rawPhase % mod) + mod) % mod);
  const axisIdx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  for (const reg of regions) {
    forEachRect(reg.x, reg.y, reg.width, reg.height, grid.width, (x, y) => {
      const coord =
        axis === 'u' ? x : axis === 'v' ? y : Math.floor(boxSurfacePoint(reg, x, y)[axisIdx]!);
      if (wrapIndex(coord + phase, period) < width) paint(grid, reg.x + x, reg.y + y, id, 2);
    });
  }
  return true;
};

const applyEdgePattern = ({
  statement,
  entries,
  regions,
  context,
  grid,
  report,
}: PatternApplyCtx): boolean => {
  const r = createPropReader(entries, context, report);
  const strength = r.ratio('strength', 0.75, 'Edge strength');
  const width = r.int('width', 1, 1, 4, 'Edge width must be 1px..4px.');
  const mode = r.enum('mode', EDGE_MODES, 'both', 'Edge mode must be highlight, wear, or both.');
  if (strength === null || width === null || mode === null) return false;
  if (
    !requireBudget(regions, 2, statement.span, 'Edge pattern exceeds bounded work budget.', report)
  )
    return false;
  const depth = Math.ceil(width * strength);
  if (depth) {
    const eligible = regions.filter((reg) => reg.width >= 3 && reg.height >= 3);
    forEachMutableRampTexel(grid, eligible, (reg, x, y, idx, rid) => {
      const { width: w, height: h } = reg;
      const delta =
        (y < depth || (x < depth && y < h - depth)) && mode !== 'wear'
          ? 1
          : (y >= h - depth || (x >= w - depth && y >= depth)) && mode !== 'highlight'
            ? -1
            : 0;
      if (delta !== 0) shiftRampTone(grid, reg, x, y, idx, rid, delta);
    });
  }
  return true;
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
  if (space !== 'model' || scene === undefined) {
    const point = boxSurfacePoint(region, x, y);
    const span = region.boxSize
      ? region.boxSize[idx]!
      : (idx === 1 ? region.height : region.width) / (region.density ?? 1);
    return span <= 0 ? 0.5 : Math.max(0, Math.min(1, point[idx]! / span));
  }
  const [min, max] = [scene.boundsMin[idx]!, scene.boundsMax[idx]!];
  return max <= min
    ? 0.5
    : Math.max(
        0,
        Math.min(1, (scene.worldPointFor(chartId, region, x, y)[idx]! - min) / (max - min)),
      );
};

const applyGradientPattern = ({
  statement,
  entries,
  chartKey,
  regions,
  palette,
  context,
  grid,
  scene,
  report,
}: PatternApplyCtx): boolean => {
  const [toProp, fromProp, axisProp] = [
    entries.get('to'),
    entries.get('from'),
    entries.get('axis'),
  ];
  if (!toProp || !axisProp)
    return report.reject(
      statement.span,
      'asset.texture.missing-property',
      'Gradient pattern requires to and axis properties.',
    );
  const r = createPropReader(entries, context, report);
  const axis = r.enum('axis', AXES, 'u', 'Gradient axis must be u, v, x, y, or z.');
  const space = r.enum('space', GRADIENT_SPACES, 'local', 'Gradient space must be local or model.');
  const soft = r.ratio('soft', 0.25, 'Gradient soft');
  if (axis === null || space === null || soft === null) return false;
  const toId = readRoleId(toProp.value, palette, grid, true, report, toProp.span);
  const fromId = fromProp
    ? readRoleId(fromProp.value, palette, grid, true, report, fromProp.span)
    : -1;
  if (toId === null || fromId === null) return false;
  const to = { id: toId, tone: (toProp as PaintProperty).fillTone ?? (2 as PaintTone) };
  const from = fromProp
    ? { id: fromId, tone: (fromProp as PaintProperty).fillTone ?? (2 as PaintTone) }
    : null;
  if (
    !requireBudget(
      regions,
      4,
      statement.span,
      'Texture gradient exceeds the bounded work budget.',
      report,
    )
  )
    return false;
  const band = Math.max(0.06, soft * 0.35);
  const startTone = from?.tone ?? 2;
  const invSpan = 1 / (0.5 + soft * 0.5);
  const sides =
    to.tone !== 2 && (!from || from.id === to.id)
      ? null
      : (grid.gradientSide ??= new Uint8Array(grid.values.length));
  for (const reg of regions) {
    forEachRect(reg.x, reg.y, reg.width, reg.height, grid.width, (x, y, idx) => {
      const t = computeGradientRatio(chartKey, reg, axis, space, x, y, scene);
      if (sides === null) {
        const ratio = Math.max(0, Math.min(1, (t - 0.5) * invSpan + 0.5));
        paint(
          grid,
          reg.x + x,
          reg.y + y,
          to.id,
          Math.round(startTone + ratio * (to.tone - startTone)) as PaintTone,
        );
        return;
      }
      const lower = t < 0.5;
      const stop = lower ? from : to;
      if (!stop) {
        sides[idx] = 1;
        return;
      }
      const midTone = lower ? 3 : 1;
      paint(
        grid,
        reg.x + x,
        reg.y + y,
        stop.id,
        Math.abs(t - 0.5) < band && stop.tone === 2 ? midTone : stop.tone,
      );
      sides[idx] = lower ? 1 : 2;
    });
  }
  return true;
};

const applyBlotchPattern = ({
  statement,
  entries,
  regions,
  palette,
  context,
  grid,
  report,
}: PatternApplyCtx): boolean => {
  const [paintProp, densityProp] = [entries.get('paint'), entries.get('density')];
  if (!paintProp || !densityProp)
    return report.reject(
      statement.span,
      'asset.texture.missing-property',
      'Blotch pattern is incomplete.',
    );
  const selected = readRole(paintProp.value, palette, true, report, paintProp.span);
  const scaleProp = entries.get('scale');
  const scaleVec = scaleProp
    ? readTexelVector(scaleProp.value, context, 3, report, scaleProp.span)
    : [1, 1, 1];
  const densityEval = context.evaluate(densityProp.value, 'ratio');
  const densityValue =
    densityEval?.kind === 'number' &&
    densityEval.value.unit === 'ratio' &&
    densityEval.value.denominator > 0n
      ? { numerator: densityEval.value.numerator, denominator: densityEval.value.denominator }
      : report.fail(
          densityProp.value.span ?? densityProp.span,
          'asset.texture.invalid-ratio',
          'Pattern density requires a ratio.',
        );
  const phaseProp = entries.get('phase');
  const phaseValue = phaseProp
    ? readInteger(phaseProp.value, context, 'plain', report, phaseProp.span)
    : 0n;
  if (!selected || !scaleVec || !densityValue || phaseValue === null) return false;
  const scale: readonly [number, number, number] = [scaleVec[0]!, scaleVec[1]!, scaleVec[2]!];
  if (
    !scale.every((v) => v >= 1 && v <= 128) ||
    phaseValue < 0n ||
    phaseValue > 0xffffffffn ||
    densityValue.numerator < 0n ||
    densityValue.numerator > densityValue.denominator
  )
    return report.reject(
      statement.span,
      'asset.texture.invalid-pattern',
      'Blotch settings are outside their closed bounds.',
    );
  if (
    !requireBudget(
      regions,
      8,
      statement.span,
      'Texture pattern samples exceed the bounded work budget.',
      report,
    )
  )
    return false;
  const id = roleId(grid, selected.name);
  if (id === null)
    return report.reject(
      statement.span,
      'asset.texture.unknown-role',
      'Blotch paint role is unavailable.',
    );
  const phase = Number(phaseValue);
  const threshold = Number((densityValue.numerator * 0x100000000n) / densityValue.denominator);
  if (densityValue.numerator > 0n && threshold > 0) {
    for (const r of regions) {
      forEachRect(r.x, r.y, r.width, r.height, grid.width, (x, y) => {
        if (coherentValue(r.pointAt(x, y), scale, phase, 0) < threshold)
          paint(grid, r.x + x, r.y + y, id, 2);
      });
    }
  }
  return true;
};

export const applyRasterPattern = (p: PatternApplyCtx): boolean => {
  if (p.statement.algorithm === 'gradient') return applyGradientPattern(p);
  if (p.statement.algorithm === 'border') return applyBorderPattern(p);
  if (p.statement.algorithm === 'stripe') return applyStripePattern(p);
  if (p.statement.algorithm === 'edge') return applyEdgePattern(p);
  return applyBlotchPattern(p);
};

// ── Stamps preparation & placement ───────────────────────────────────────────────────────────

export const prepareStamps = (
  declarations: readonly ProgramTextureStampDecl[],
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): ReadonlyMap<string, TextureStamp> | null => {
  const result = new Map<string, TextureStamp>();
  let valid = true;
  const sorted = [...declarations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const { source, span, id } of sorted) {
    if (typeof id !== 'string' || result.has(id)) {
      report.report(
        span,
        'asset.texture.duplicate-stamp',
        'Texture stamp identifiers must be unique.',
      );
      valid = false;
      continue;
    }
    if (source.kind !== 'inline') {
      report.report(span, 'asset.texture.invalid-stamp', 'Unresolved stamp definition.');
      valid = false;
      continue;
    }
    const { width, height, layers } = source;
    const work = layers.reduce((sum, { primitive }) => sum + primitiveWork(primitive), 0);
    if (width * height * work > MAX_TEXTURE_WORK) {
      report.report(
        span,
        'asset.texture.invalid-stamp',
        'Stamp exceeds the texture sampling budget.',
      );
      valid = false;
      continue;
    }
    const cells = Array<Readonly<{ readonly role: string }> | null>(width * height).fill(null);
    let ok = true;
    for (const { primitive, fill: fillExpr } of layers) {
      const role = readRole(fillExpr, palette, false, report, span);
      if (!role) {
        ok = false;
        break;
      }
      if (!applyPrimitive(primitive, cells, { role: role.name }, null, width, height, 1)) {
        report.report(
          span,
          'asset.texture.invalid-stamp',
          `Stamp layer ${primitive.id} covers no texels.`,
        );
        ok = false;
        break;
      }
    }
    if (!ok) valid = false;
    else if (!cells.some(Boolean)) {
      report.report(span, 'asset.texture.invalid-stamp', 'Stamp covers no texels.');
      valid = false;
    } else result.set(id, { id, width, height, cells, span });
  }
  return valid ? result : null;
};

const STAMP_ANCHORS: Readonly<Record<string, readonly [number, number]>> = {
  top_left: [0, 0],
  top: [0.5, 0],
  top_right: [1, 0],
  left: [0, 0.5],
  center: [0.5, 0.5],
  right: [1, 0.5],
  bottom_left: [0, 1],
  bottom: [0.5, 1],
  bottom_right: [1, 1],
};
const STAMP_FLIPS = ['none', 'x', 'y', 'xy'] as const;

const readProtectPolicy = (
  protect: ProgramProperty | undefined,
  region: TextureRegion,
  context: TextureExpressionContext,
  report: TextureReporter,
  fallback: SourceSpan,
) => {
  if (protect === undefined) return { padding: 0, protectCells: true, freezeRect: false };
  const evaluated = context.evaluateChoice(protect.value, 'bool', 'texel');
  if (evaluated?.kind === 'boolean')
    return { padding: 0, protectCells: evaluated.value, freezeRect: false };
  const margin = readIntegerValue(evaluated, 'texel', report, protect.value.span ?? protect.span);
  if (margin === null) return null;
  if (margin < 0n || margin > BigInt(Math.max(region.width, region.height)))
    return report.fail(
      protect.value.span ?? fallback,
      'asset.texture.invalid-protection',
      'Stamp protection requires a boolean or nonnegative integral texel margin bounded by its face.',
    );
  return { padding: Number(margin), protectCells: true, freezeRect: true };
};

export const stampUse = (
  statement: ProgramTextureStampUse,
  region: TextureRegion,
  stamps: ReadonlyMap<string, TextureStamp>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): void => {
  const stamp = stamps.get(statement.id);
  if (stamp === undefined)
    return report.report(
      statement.span,
      'asset.texture.unknown-stamp',
      `Unknown texture stamp "${statement.id}".`,
    );
  const entries = properties(statement.properties, STAMP_USE_KEYS, statement.span, report);
  if (entries === null) return;
  const [at, anchor, offset] = [entries.get('at'), entries.get('anchor'), entries.get('offset')];
  if (!((at && !anchor && !offset) || (!at && anchor && offset)))
    return report.report(
      statement.span,
      'asset.texture.stamp-placement',
      'Stamp placement requires exactly at or the pair anchor and offset.',
    );
  const position = at ?? offset!;
  const flip = readEnumOption(
    entries.get('flip'),
    STAMP_FLIPS,
    'none',
    'asset.texture.invalid-flip',
    'Stamp flip must be one of none, x, y, or xy.',
    report,
  );
  if (flip === null) return;
  const delta = readTexelVector(position.value, context, 2, report, position.span);
  if (delta === null) return;
  let [x, y] = [delta[0]!, delta[1]!];
  if (anchor !== undefined) {
    const alignment =
      anchor.value.kind === 'name' && Object.hasOwn(STAMP_ANCHORS, anchor.value.value)
        ? STAMP_ANCHORS[anchor.value.value]
        : undefined;
    if (alignment === undefined)
      return report.report(
        anchor.value.span,
        'asset.texture.invalid-anchor',
        'Stamp anchor must name one of the nine face-local anchors.',
      );
    x += (region.width - stamp.width) * alignment[0];
    y += (region.height - stamp.height) * alignment[1];
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y))
      return report.report(
        anchor.value.span,
        'asset.texture.stamp-off-grid',
        'Centered stamp placement must land on exact integer pixels; change face or stamp parity.',
      );
  }
  const policy = readProtectPolicy(entries.get('protect'), region, context, report, statement.span);
  if (policy === null) return;
  if (!hasRectMargin(x, y, stamp.width, stamp.height, region.width, region.height, policy.padding))
    return report.report(
      position.value.span,
      'asset.texture.stamp-out-of-bounds',
      'Stamp placement and its protection margin must fit entirely within the owning face.',
    );
  if (policy.freezeRect) {
    forEachRect(
      region.x + x - policy.padding,
      region.y + y - policy.padding,
      stamp.width + policy.padding * 2,
      stamp.height + policy.padding * 2,
      grid.width,
      (_lx, _ly, idx) => {
        grid.fixed[idx] = 1;
      },
    );
  }
  const flipX = flip === 'x' || flip === 'xy';
  const flipY = flip === 'y' || flip === 'xy';
  forEachRect(0, 0, stamp.width, stamp.height, stamp.width, (col, row, cellIdx) => {
    const cell = stamp.cells[cellIdx];
    if (!cell) return;
    const id = roleId(grid, cell.role);
    if (id === null) return;
    const tx = region.x + x + (flipX ? stamp.width - 1 - col : col);
    const ty = region.y + y + (flipY ? stamp.height - 1 - row : row);
    paint(grid, tx, ty, id, 2);
    if (policy.protectCells && inGridBounds(grid, tx, ty)) grid.fixed[ty * grid.width + tx] = 1;
  });
};
