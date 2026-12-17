import type {
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
  ProgramTextureDecl,
  ProgramTexturePalette,
} from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { RAMP_PRESETS, relativeLuminance, type RampPreset } from '../../../../textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../../../textures/paletteRamp';

import {
  AssetTextureIssue,
  TextureReporter,
  propertyIssue,
  TextureExpressionContext,
} from './contract';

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
      return {
        ...s,
        statements: lowerChartInlinePaint(s.statements, resources, fillName),
      };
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
  const resources: InlinePaintResources = {
    roles: new Map(palette),
    context,
    report,
  };
  const statements = payload.statements.map((s) =>
    s.kind === 'chart' ? { ...s, statements: lowerChartInlinePaint(s.statements, resources) } : s,
  );
  return { payload: { ...payload, statements }, palette: resources.roles };
};
