import type { LookRgb8 } from '../../../../../library/sdk/spec/look';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { parseAshfoxTokens } from '../../project/program/syntax/blockParser';
import { extractExportedDesignData } from '../../project/program/syntax/designExtract';
import { lexProgramSource } from '../../project/program/syntax/lex';

type LookFieldKind = 'color' | 'number' | 'text';

/** Closed field set of a look design: every std preset and imported user look declares exactly these. */
const LOOK_DESIGN_FIELDS: Readonly<Record<string, LookFieldKind>> = {
  zenith: 'color',
  horizon: 'color',
  sun_halo: 'color',
  horizon_glow: 'number',
  alpenglow: 'number',
  mie_halo: 'number',
  sun_key_r: 'number',
  sun_key_g: 'number',
  sun_key_b: 'number',
  sun_elevation: 'number',
  sun_azimuth: 'number',
  sky_bounce_r: 'number',
  sky_bounce_g: 'number',
  sky_bounce_b: 'number',
  ground_bounce: 'color',
  ambient_r: 'number',
  ambient_g: 'number',
  ambient_b: 'number',
  fog_color: 'color',
  fog_density: 'number',
  fog_warm_mix: 'number',
  fog_height_falloff: 'number',
  cloud_altitude: 'number',
  cloud_coverage: 'number',
  exposure_ev: 'number',
  grade_warm: 'color',
  grade_cool: 'color',
  grade_contrast: 'number',
  grade_saturation: 'number',
  bloom_threshold: 'number',
  bloom_intensity: 'number',
  block_light: 'color',
  night_emissive_gain: 'number',
  anchor_stage: 'text',
};

/** Typed accessors over one evaluated look design. */
export interface LookDesignValues {
  readonly hex: (name: string) => string;
  readonly rgb8: (name: string) => LookRgb8;
  readonly num: (name: string) => number;
  readonly text: (name: string) => string;
}

/** Reports a look design that cannot resolve: what was expected and what was found. */
type LookDesignFail = (expected: string, actual: string) => never;

const fieldKind = (expr: AshfoxExpr): LookFieldKind | null => {
  if (expr.kind === 'color') return 'color';
  if (expr.kind === 'number') return 'number';
  if (expr.kind === 'string') return 'text';
  return null;
};

const exprNumber = (expr: AshfoxExpr): number =>
  expr.kind === 'number' ? Number(expr.numerator) / Number(expr.denominator) : Number.NaN;

const exprText = (expr: AshfoxExpr): string => {
  if (expr.kind === 'color') return expr.value.toLowerCase();
  return expr.kind === 'string' ? expr.value : '';
};

const hexRgb8 = (hex: string): LookRgb8 => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];

const checkLookFields = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  designName: string,
  fail: LookDesignFail,
): void => {
  for (const [name, expr] of fields) {
    const kind = LOOK_DESIGN_FIELDS[name];
    if (!kind) fail(`look design field (${Object.keys(LOOK_DESIGN_FIELDS).join(', ')})`, name);
    if (fieldKind(expr) !== kind) fail(`${designName}.${name} as a literal ${kind}`, expr.kind);
  }
  for (const name of Object.keys(LOOK_DESIGN_FIELDS)) {
    if (!fields.has(name)) fail(`${designName}.${name}`, 'missing');
  }
};

const moduleDesigns = (source: string, modulePath: string, fail: LookDesignFail) => {
  const parsed = parseAshfoxTokens(lexProgramSource(source).tokens, source, modulePath);
  const top = parsed.file?.top;
  if (parsed.diagnostics.length > 0 || !top || top.kind !== 'module') {
    return fail(`look module ${modulePath}`, parsed.diagnostics[0]?.message ?? 'not a module');
  }
  return extractExportedDesignData(top.block.statements).designs;
};

/** Evaluates exported design `designName` of a look module and checks its closed field set. */
export const readLookDesign = (
  source: string,
  modulePath: string,
  designName: string,
  fail: LookDesignFail,
): LookDesignValues => {
  const designs = moduleDesigns(source, modulePath, fail);
  const fields = designs.get(designName);
  if (!fields) return fail(`exported look design in ${modulePath}`, designName);
  checkLookFields(fields, designName, fail);
  const field = (name: string, kind: LookFieldKind): AshfoxExpr => {
    if (LOOK_DESIGN_FIELDS[name] !== kind) throw new Error(`Unknown look ${kind} field ${name}`);
    return fields.get(name)!;
  };
  return {
    hex: (name) => exprText(field(name, 'color')),
    rgb8: (name) => hexRgb8(exprText(field(name, 'color'))),
    num: (name) => exprNumber(field(name, 'number')),
    text: (name) => exprText(field(name, 'text')),
  };
};
