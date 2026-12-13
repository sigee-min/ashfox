import type {
  ProgramProperty,
  ProgramTextureDecl,
  ProgramChartStatement,
} from '../../../../project/program/syntax/contract';
import { readPaletteRole, rampRole, type PaletteRole } from './palette';
import type { TextureExpressionContext } from './expressions';
import { propertyIssue, type TextureReporter } from './report';

const tones = new Map<string, 'shadow' | 'light' | 'base'>([
  ['fill.shadow', 'shadow'],
  ['fill.base', 'base'],
  ['fill.light', 'light'],
] as const);
const isPatternPaint = (name: string) => name === 'paint' || name === 'from' || name === 'to';

export const isFillToneProperty = (scope: unknown, item: unknown): boolean => {
  if (!item || typeof item !== 'object' || !('kind' in item) || item.kind !== 'property')
    return false;
  const { name, value } = item as ProgramProperty;
  const paint =
    scope === 'pattern'
      ? isPatternPaint(name)
      : (scope === 'chart' || scope === 'style' || scope === 'face') && name === 'fill';
  return paint && value.kind === 'name' && tones.has(value.value);
};

interface Resources {
  readonly roles: Map<string, PaletteRole>;
  readonly context: TextureExpressionContext;
  readonly report: TextureReporter;
}
const roleFor = (
  p: ProgramProperty,
  fill: PaletteRole | undefined,
  r: Resources,
): ProgramProperty => {
  const { value } = p;
  let role: PaletteRole | null;
  if (value.kind === 'name') {
    const tone = tones.get(value.value);
    if (!tone) return p;
    if (fill?.kind !== 'ramp') {
      r.report.report(p.span, 'asset.texture.ramp-required', 'A fill tone requires a ramp.');
      return p;
    }
    const color = fill[tone];
    role = rampRole(color, color, color);
  } else if (value.kind === 'color' || value.kind === 'call' || value.kind === 'vector') {
    role = readPaletteRole(p, r.context, r.report.path, propertyIssue(r.report));
  } else return p;
  if (!role) return p;
  if (role.kind !== 'ramp') role = rampRole(role.color, role.color, role.color);
  const name = [role.shadow, role.base, role.light].join('/');
  r.roles.set(name, role);
  return { ...p, value: { kind: 'name', value: name, span: value.span } };
};

const lower = (
  statements: readonly ProgramChartStatement[],
  r: Resources,
  parent?: PaletteRole,
) => {
  const field = statements.find((s) => s.kind === 'property' && s.name === 'fill');
  const fill = field?.kind === 'property' ? roleFor(field, parent, r) : undefined;
  const role = fill?.value.kind === 'name' ? r.roles.get(fill.value.value) : parent;
  return statements.map((s): ProgramChartStatement => {
    if (s === field && fill) return fill;
    if (s.kind === 'face') return { ...s, statements: lower(s.statements, r, role) };
    if (s.kind !== 'pattern') return s;
    return {
      ...s,
      properties: s.properties.map((p) => (isPatternPaint(p.name) ? roleFor(p, role, r) : p)),
    };
  });
};

export const lowerInlinePaint = (
  payload: ProgramTextureDecl,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  report: TextureReporter,
) => {
  const r = { roles: new Map(palette), context, report };
  const statements = payload.statements.map((s) =>
    s.kind === 'chart' ? { ...s, statements: lower(s.statements, r) } : s,
  );
  return { payload: { ...payload, statements }, palette: r.roles };
};
