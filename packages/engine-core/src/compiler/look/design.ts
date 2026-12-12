import { readLookColorHex } from '../../project/directory/lookDecl';
import {
  LOOK_ANCHOR_STAGES,
  type LookAnchorStage,
  type LookRgb8,
} from '../../../../../library/sdk/spec/look';
import type {
  AshfoxExpr,
  AshfoxNumberExpr,
  AshfoxUnit,
} from '../../project/program/syntax/blockAst';
import { assertClosedChoice, decodeUnitNumber } from '../../project/program/syntax/blockLowering';
import { parseAshfoxProgram } from '../../project/program/syntax/blockParser';
import { extractExportedDesignData } from '../../project/program/syntax/designExtract';
import { failWorld } from '../../project/world/parseSpec';

type NumericLookKind = 'ratio' | 'degree' | 'altitude' | 'nonnegativeRatio' | 'coverage';
type LookFieldKind = 'color' | 'text' | NumericLookKind;
type LiteralKind = 'number' | 'text';

/** Closed field set of a look design: every std preset and imported user look declares exactly these. */
const LOOK_DESIGN_FIELDS: Readonly<Record<string, LookFieldKind>> = {
  zenith: 'color',
  horizon: 'color',
  sun_halo: 'color',
  horizon_glow: 'ratio',
  alpenglow: 'ratio',
  mie_halo: 'ratio',
  sun_key_r: 'ratio',
  sun_key_g: 'ratio',
  sun_key_b: 'ratio',
  sun_elevation: 'degree',
  sun_azimuth: 'degree',
  sky_bounce_r: 'ratio',
  sky_bounce_g: 'ratio',
  sky_bounce_b: 'ratio',
  ground_bounce: 'color',
  ambient_r: 'ratio',
  ambient_g: 'ratio',
  ambient_b: 'ratio',
  fog_color: 'color',
  fog_density: 'nonnegativeRatio',
  fog_warm_mix: 'ratio',
  fog_height_falloff: 'nonnegativeRatio',
  cloud_altitude: 'altitude',
  cloud_coverage: 'coverage',
  exposure_ev: 'ratio',
  grade_warm: 'color',
  grade_cool: 'color',
  grade_contrast: 'ratio',
  grade_saturation: 'ratio',
  bloom_threshold: 'ratio',
  bloom_intensity: 'ratio',
  block_light: 'color',
  night_emissive_gain: 'nonnegativeRatio',
  anchor_stage: 'text',
};

/** Typed accessors over one evaluated look design. */
export interface LookDesignValues {
  readonly hex: (name: string) => string;
  readonly rgb8: (name: string) => LookRgb8;
  readonly num: (name: string) => number;
  readonly anchorStage: LookAnchorStage;
}

/** Reports a look design that cannot resolve: what was expected and what was found. */
type LookDesignFail = (expected: string, actual: string) => never;

const fieldKind = (expr: AshfoxExpr): LiteralKind | null => {
  if (expr.kind === 'number') return 'number';
  if (expr.kind === 'string') return 'text';
  return null;
};

const exprNumber = (expr: AshfoxExpr): number => {
  if (expr.kind !== 'number') return Number.NaN;
  const decoded = decodeUnitNumber(expr, 'any');
  return decoded.ok ? decoded.value : Number.NaN;
};

const exprText = (expr: AshfoxExpr): string => {
  return expr.kind === 'string' ? expr.value : '';
};

const hexRgb8 = (hex: string): LookRgb8 => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];

// Design arithmetic can yield a plain dimensionless value even in a ratio field.
const RATIO_UNITS: readonly AshfoxUnit[] = ['plain', 'ratio'];
const LOOK_NUMERIC_UNITS: Readonly<Record<NumericLookKind, readonly AshfoxUnit[]>> = {
  ratio: RATIO_UNITS,
  degree: ['plain', 'degree'],
  altitude: ['plain', 'unit', 'block'],
  nonnegativeRatio: RATIO_UNITS,
  coverage: RATIO_UNITS,
};

const checkNumericField = (
  expr: AshfoxNumberExpr,
  kind: NumericLookKind,
  label: string,
  file: string,
): void => {
  const units = LOOK_NUMERIC_UNITS[kind];
  if (!units.includes(expr.unit)) {
    failWorld(file, expr.span, `${label} unit in ${units.join(', ')}`, expr.unit);
  }
  const value = exprNumber(expr);
  if (!Number.isFinite(value)) failWorld(file, expr.span, `${label} finite number`, String(value));
  if (kind === 'nonnegativeRatio' && value < 0) {
    failWorld(file, expr.span, `${label} >= 0`, String(value));
  }
  if (kind === 'coverage' && (value < 0 || value > 1)) {
    failWorld(file, expr.span, `${label} in [0, 1]`, String(value));
  }
};

const checkLookField = (
  name: string,
  expr: AshfoxExpr,
  designName: string,
  file: string,
  colors: Map<string, string>,
): void => {
  const kind = LOOK_DESIGN_FIELDS[name];
  if (!Object.hasOwn(LOOK_DESIGN_FIELDS, name)) {
    failWorld(
      file,
      expr.span,
      `look design field (${Object.keys(LOOK_DESIGN_FIELDS).join(', ')})`,
      name,
    );
  }
  const label = `${designName}.${name}`;
  if (kind === 'color') {
    colors.set(name, readLookColorHex(expr, file, failWorld));
    return;
  }
  if (kind === 'text') {
    if (fieldKind(expr) !== kind)
      failWorld(file, expr.span, `${label} as a literal ${kind}`, expr.kind);
    return;
  }
  if (expr.kind !== 'number') {
    return failWorld(file, expr.span, `${label} as a numeric value`, expr.kind);
  }
  checkNumericField(expr, kind, label, file);
};

const checkLookFields = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  designName: string,
  file: string,
  fail: LookDesignFail,
): ReadonlyMap<string, string> => {
  const colors = new Map<string, string>();
  for (const [name, expr] of fields) checkLookField(name, expr, designName, file, colors);
  for (const name of Object.keys(LOOK_DESIGN_FIELDS)) {
    if (!fields.has(name)) fail(`${designName}.${name}`, 'missing');
  }
  return colors;
};

const moduleDesigns = (source: string, modulePath: string, fail: LookDesignFail) => {
  const parsed = parseAshfoxProgram(source, modulePath);
  const diagnostic = parsed.diagnostics[0];
  if (diagnostic) {
    return failWorld(modulePath, diagnostic.span, 'valid look module source', diagnostic.message);
  }
  const top = parsed.file?.top;
  if (!top || top.kind !== 'module') return fail(`look module ${modulePath}`, 'not a module');
  return extractExportedDesignData(top.block.statements).designs;
};

type Designs = ReturnType<typeof moduleDesigns>;

/** Share only evaluated modules. Selection and diagnostics belong to each caller. */
export const createLookDesignReader = () => {
  const modules = new Map<string, { readonly source: string; readonly designs: Designs }>();
  return (
    source: string,
    modulePath: string,
    designName: string,
    fail: LookDesignFail,
  ): LookDesignValues => {
    let entry = modules.get(modulePath);
    if (entry?.source !== source) {
      entry = { source, designs: moduleDesigns(source, modulePath, fail) };
      modules.set(modulePath, entry);
    }
    return selectLookDesign(entry.designs, modulePath, designName, fail);
  };
};

const selectLookDesign = (
  designs: Designs,
  modulePath: string,
  designName: string,
  fail: LookDesignFail,
): LookDesignValues => {
  const fields = designs.get(designName);
  if (!fields) return fail(`exported look design in ${modulePath}`, designName);
  const colors = checkLookFields(fields, designName, modulePath, fail);
  const hex = (name: string): string => {
    const value = colors.get(name);
    if (!value) throw new Error(`Unknown look color field ${name}`);
    return value;
  };
  const field = (name: string, kind: LiteralKind): AshfoxExpr => {
    const expr = fields.get(name);
    if (!expr || fieldKind(expr) !== kind) throw new Error(`Unknown look ${kind} field ${name}`);
    return expr;
  };
  const anchor = field('anchor_stage', 'text');
  return {
    hex,
    rgb8: (name) => hexRgb8(hex(name)),
    num: (name) => exprNumber(field(name, 'number')),
    anchorStage: assertClosedChoice(
      exprText(anchor),
      LOOK_ANCHOR_STAGES,
      modulePath,
      anchor.span,
      `${designName}.anchor_stage`,
      failWorld,
    ),
  };
};
