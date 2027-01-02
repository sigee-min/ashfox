import type { AssetValueType } from '../../../project/program/asset/contract';
import type { TypedDesign } from '../../../project/program/syntax/schemas';
import { choices, type DiagnosticDetails } from '@ashfox/internal-contracts';
import type {
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
  ProgramTextureDecl,
  ProgramTexturePalette,
} from '../../../project/program/syntax/contract';
import { PBR_PROPERTY } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { docsHint } from '../../../project/source/suggest';
import { relativeLuminance } from '../../../textures/color';
import { MAX_TEXTURE_WORK, TEXTURE_MAX_RESOLUTION } from '../../../textures/limits';
import { expandRampFive, rampFromProfile } from '../../../textures/oklch';
import type { AssetIssue, AssetTexelValue } from './ir';
import {
  MAX_SAFE,
  evaluateAssetExpression,
  type AssetExpressionEvaluationResult,
  type AssetValue,
} from './value';

// ── Reporter, limits & contract helpers ──────────────────────────────────────────────────────

type ReportFn<R> = (
  span: SourceSpan,
  code: string,
  message: string,
  hint?: string,
  details?: DiagnosticDetails,
) => R;

export type TextureReporter = {
  readonly owner: SourceSpan;
  readonly issue: AssetIssue;
  bad: boolean;
  sinkFailed: boolean;
  report: ReportFn<void>;
  fail: ReportFn<null>;
  reject: ReportFn<false>;
};

export const createTextureReporter = (
  path: string,
  owner: SourceSpan,
  issue: AssetIssue,
): TextureReporter => {
  const r: TextureReporter = {
    owner,
    bad: false,
    sinkFailed: false,
    report: (span, code, msg, hint, details) => r.issue(path, span, code, msg, hint, details),
    fail: (span, code, msg, hint, details) => (r.report(span, code, msg, hint, details), null),
    reject: (span, code, msg, hint, details) => (r.report(span, code, msg, hint, details), false),
    issue: (sourcePath, span, code, msg, hint, details) => {
      r.bad = true;
      try {
        issue(sourcePath, span, code, msg, hint, details);
      } catch (error) {
        r.sinkFailed = true;
        throw error;
      }
    },
  };
  return r;
};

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

export const sampleBudget = (
  regions: readonly { readonly width: number; readonly height: number }[],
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

export const requireBudget = (
  regions: readonly { readonly width: number; readonly height: number }[],
  cost: number,
  span: SourceSpan,
  message: string,
  report: TextureReporter,
): boolean =>
  sampleBudget(regions, cost) !== null || report.reject(span, 'asset.texture-budget', message);

// ── Expressions, properties & single-property readers ────────────────────────────────────────

export interface TextureExpressionContext {
  readonly report: TextureReporter;
  readonly evaluateChoice: (
    expression: ProgramExpr,
    ...choices: readonly ['ratio', undefined] | readonly ['bool', 'texel']
  ) => AssetValue | null;
  readonly evaluate: (expression: ProgramExpr, expected?: AssetValueType) => AssetValue | null;
}

const EMPTY_VALUES: ReadonlyMap<string, AssetValue> = new Map();

export const createTextureExpressionContext = (
  report: TextureReporter,
): TextureExpressionContext => {
  const attempt = (
    expression: ProgramExpr,
    expected?: AssetValueType,
  ): AssetExpressionEvaluationResult | null => {
    try {
      return evaluateAssetExpression(expression, EMPTY_VALUES, expected);
    } catch {
      return null;
    }
  };
  return {
    report,
    evaluate: (expression, expected) => {
      const result = attempt(expression, expected);
      if (result === null)
        return report.fail(
          report.owner,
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
    const span = entry.span ?? ownerSpan;
    if (!allowedSet.has(entry.name)) {
      report.report(
        span,
        'asset.texture.unknown-property',
        `Unknown texture property "${entry.name}".`,
        docsHint('surface'),
        choices(entry.name, allowed),
      );
      valid = false;
    } else if (result.has(entry.name)) {
      report.report(
        span,
        'asset.texture.duplicate-property',
        `Texture property "${entry.name}" is declared more than once.`,
      );
      valid = false;
    } else result.set(entry.name, entry);
  }
  return valid ? result : null;
};

export const readIntegerValue = (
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
  fallback: SourceSpan,
): bigint | null =>
  readIntegerValue(
    context.evaluate(expression, expectedUnit === 'plain' ? 'integer' : 'texel'),
    expectedUnit,
    context.report,
    expression.span ?? fallback,
  );

export const readEnumOption = <T extends string>(
  entry: ProgramProperty | undefined,
  allowed: readonly T[],
  fallback: T,
  message: string,
  report: TextureReporter,
  code = 'asset.texture.invalid-pattern',
  hint?: string,
): T | null => {
  if (entry === undefined) return fallback;
  const raw = entry.value.kind === 'name' ? entry.value.value : '';
  return (
    allowed.find((name) => name === raw) ??
    report.fail(
      entry.value.span,
      code,
      message,
      hint,
      hint && raw ? choices(raw, allowed) : undefined,
    )
  );
};

export const readTexelVector = (
  expression: ProgramExpr,
  context: TextureExpressionContext,
  length: 2 | 3,
  fallback: SourceSpan,
): readonly number[] | null => {
  const span = expression.span ?? fallback;
  if (length === 3 && expression.kind === 'vector' && expression.values.length === 3)
    return texelVector(
      expression.values.map((entry) => context.evaluate(entry, 'texel')),
      length,
      span,
      context.report,
    );
  const value = context.evaluate(expression, 'vec2<texel>');
  return texelVector(value?.kind === 'vector' ? value.values : [], length, span, context.report);
};

export const texelVector = (
  raw: readonly (AssetValue | null)[],
  length: number,
  span: SourceSpan,
  report: TextureReporter,
): readonly number[] | null => {
  const numbers = raw.filter(
    (entry): entry is Extract<AssetValue, { kind: 'number' }> => entry?.kind === 'number',
  );
  if (raw.length !== length || numbers.length !== length)
    return report.fail(
      span,
      'asset.texture.invalid-vector',
      'Texture coordinates require an integral texel vector.',
    );
  const result: number[] = [];
  for (const entry of numbers) {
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

type RatioUse = 'Edge strength' | 'Gradient soft' | 'AO strength' | 'PBR';

export const readBoundedRatio = <T extends number | undefined>(
  entry: ProgramProperty | undefined,
  defaultValue: T,
  use: RatioUse,
  context: TextureExpressionContext,
): number | T | null => {
  if (entry === undefined) return defaultValue;
  const pbr = use === 'PBR';
  const failRatio = (reason: string) =>
    pbr
      ? context.report.fail(
          entry.value.span,
          'asset.texture.invalid-pbr',
          `PBR property "${entry.name}" ${reason}`,
          docsHint('surface'),
        )
      : context.report.fail(entry.value.span, 'asset.texture.invalid-ratio', `${use} ${reason}`);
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

// ── Palette roles & inline paint lowering ────────────────────────────────────────────────────

/** `channel` names the runtime colour that paints this role; `pinned` fixes its tone. */
export type PaletteRole = Readonly<{ channel?: string; pinned?: 0 | 2 | 4 }> &
  (
    | Readonly<{ readonly kind: 'color'; readonly color: string }>
    | Readonly<{
        readonly kind: 'ramp';
        readonly shadow: string;
        readonly base: string;
        readonly light: string;
        readonly tones: readonly [string, string, string, string, string];
      }>
  );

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

export type ResolvedDesignExpr = ProgramExpr & {
  readonly design?: TypedDesign;
  readonly fields?: ReadonlyMap<string, AssetValue | null>;
};

const readRampRole = (
  expr: Extract<ProgramProperty['value'], { kind: 'call' }>,
  context: TextureExpressionContext,
): PaletteRole | null => {
  const { report } = context;
  if (expr.args.length !== 2)
    return report.fail(
      expr.span,
      'asset.texture.invalid-color',
      'ramp() requires (baseColor, profile).',
    );
  const baseVal = context.evaluate(expr.args[0]!, 'color');
  const profileExpr: ResolvedDesignExpr = expr.args[1]!;
  if (baseVal?.kind !== 'color' || !COLOR_LITERAL.test(baseVal.value))
    return report.fail(
      expr.args[0]!.span,
      'asset.texture.invalid-color',
      'ramp() base must be #RRGGBB.',
    );
  if (profileExpr.kind !== 'name' || profileExpr.design?.schema !== 'ramp_profile')
    return report.fail(
      profileExpr.span,
      'asset.texture.invalid-ramp',
      'ramp() requires a local or imported ramp_profile.',
    );
  const [shadow, base, light] = rampFromProfile(
    baseVal.value.toLowerCase(),
    profileExpr.design.value,
  );
  return rampRole(shadow, base, light);
};

export function chartLeafCluster(expr: ResolvedDesignExpr) {
  return expr.design?.schema === 'leaf_cluster' ? expr.design.value : undefined;
}

const readPaletteRole = (
  entry: ProgramProperty,
  context: TextureExpressionContext,
): PaletteRole | null => {
  const { report } = context;
  if (entry.value.kind === 'call' && entry.value.name === 'channel') {
    const [inner, extra] = entry.value.args;
    if (!inner || extra || (inner.kind === 'call' && inner.name !== 'ramp'))
      return report.fail(
        entry.value.span,
        'asset.texture.invalid-color',
        'channel() takes one colour or ramp.',
      );
    const role = readPaletteRole({ ...entry, value: inner }, context);
    return role && { ...role, channel: entry.name };
  }
  if (entry.value.kind === 'call' && entry.value.name === 'ramp')
    return readRampRole(entry.value, context);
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
): ReadonlyMap<string, PaletteRole> | null => {
  const { report } = context;
  const result = new Map<string, PaletteRole>();
  const seen = new Set<string>();
  let valid = true;
  for (const entry of declaration.properties) {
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
    const role = readPaletteRole(entry, context);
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
}
export interface PaintProperty extends ProgramProperty {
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
      resources.context.report.report(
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
    if (baseFill.channel) role = { ...role, channel: baseFill.channel, pinned: tone };
  } else if (value.kind === 'color' || value.kind === 'call' || value.kind === 'vector') {
    role = readPaletteRole(prop, resources.context);
  } else return prop;
  if (!role) return prop;
  if (role.kind !== 'ramp') role = rampRole(role.color, role.color, role.color);
  const name = `${role.shadow}/${role.base}/${role.light}/${role.channel}/${role.pinned}`;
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
) => {
  const resources: InlinePaintResources = { roles: new Map(palette), context };
  const statements = payload.statements.map((s) =>
    s.kind === 'chart' ? { ...s, statements: lowerChartInlinePaint(s.statements, resources) } : s,
  );
  return { payload: { ...payload, statements }, palette: resources.roles };
};
