import { isLookHex } from '../../../../../packages/library/sdk/spec/lookWire';
import {
  DEFAULT_LOOK_PRESET,
  LOOK_PRESET_IDS,
  type LookPresetId,
} from '../../../../../packages/library/sdk/spec/look';
import type {
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxUnit,
} from '../program/syntax/blockAst';
import {
  assertClosedChoice,
  assertClosedProps,
  assertSimpleAssign,
  createDomainFail,
  decodeSignedNumber,
} from '../program/syntax/blockLowering';
import { parseAshfoxTokens } from '../program/syntax/blockParser';
import type { ProgramToken } from '../program/syntax/lex';
import type { SourceSpan } from '../source/contract';
import { SourceInputError } from '../source/failure';

export interface LookCloudsSpec {
  readonly altitude: number;
  readonly coverage: number;
}

export interface LookValleyMistSpec {
  readonly altitude: number;
  readonly density: number;
}

/** `look { preset = ... }` target: a std `presets` design id or an imported user design. */
export type LookPresetRef =
  | { readonly kind: 'std'; readonly id: LookPresetId }
  | {
      readonly kind: 'design';
      readonly alias: string;
      readonly design: string;
      /** Import specifier of the module that exports `design`. */
      readonly path: string;
    };

/** Authored `look` block: one preset plus overrides (absent = preset value). */
export interface LookBlockSpec {
  readonly preset: LookPresetRef;
  /** `preset` value span (unit header when `look` is omitted), for resolution diagnostics. */
  readonly span: SourceSpan;
  readonly sunElevationDeg?: number;
  readonly sunAzimuthDeg?: number;
  readonly fogColor?: string;
  readonly fogDensity?: number;
  readonly clouds?: LookCloudsSpec;
  readonly valleyMist?: LookValleyMistSpec;
}

/** Look preset reference before a unit's imports bind a design alias to its module. */
export type ParsedLookPresetRef =
  | { readonly kind: 'std'; readonly id: LookPresetId }
  | { readonly kind: 'design'; readonly alias: string; readonly design: string };

/** Parsed `look` block before import alias binding. */
export interface ParsedLookBlock extends Omit<LookBlockSpec, 'preset'> {
  readonly preset: ParsedLookPresetRef;
}

type FailLookSyntax = (
  file: string,
  span: SourceSpan,
  expected: string,
  actual: string,
  candidates?: readonly string[],
) => never;

const failLook: FailLookSyntax = createDomainFail('look.syntax', 'world', (detail) => {
  throw new SourceInputError(detail);
});

const LOOK_KEYS = new Set(['preset', 'sun_elevation', 'sun_azimuth', 'fog_color', 'fog_density']);
const CLOUDS_KEYS = new Set(['altitude', 'coverage']);
const MIST_KEYS = new Set(['altitude', 'density']);
type NumericLookKind = 'ratio' | 'degree' | 'altitude' | 'nonnegativeRatio' | 'coverage';
type LookFieldKind = 'color' | 'text' | NumericLookKind;

/** Closed field set of a look design: every std preset and imported user look declares exactly these. */
export const LOOK_DESIGN_FIELDS = {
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
} as const satisfies Readonly<Record<string, LookFieldKind>>;

// Design arithmetic can yield a plain dimensionless value even in a ratio field.
const RATIO_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'ratio']);
const LOOK_NUMERIC_UNITS: Readonly<Record<NumericLookKind, ReadonlySet<AshfoxUnit>>> = {
  ratio: RATIO_UNITS,
  degree: new Set(['plain', 'degree']),
  altitude: new Set(['plain', 'unit', 'block']),
  nonnegativeRatio: RATIO_UNITS,
  coverage: RATIO_UNITS,
};

export const readLookNumber = (
  expr: AshfoxExpr,
  kind: NumericLookKind,
  label: string,
  file: string,
  fail: FailLookSyntax,
): number => {
  const units = LOOK_NUMERIC_UNITS[kind];
  const decoded = decodeSignedNumber(expr, units);
  if (!decoded.ok)
    return fail(
      file,
      decoded.span,
      decoded.reason === 'bad-unit'
        ? `${label} unit in ${[...units].join(', ')}`
        : `${label} as a numeric value`,
      decoded.actual,
    );
  const { value } = decoded;
  if (!Number.isFinite(value)) fail(file, expr.span, `${label} finite number`, String(value));
  if (kind === 'nonnegativeRatio' && value < 0) {
    fail(file, expr.span, `${label} >= 0`, String(value));
  }
  if (kind === 'coverage' && (value < 0 || value > 1)) {
    fail(file, expr.span, `${label} in [0, 1]`, String(value));
  }
  return value;
};

const recordLookProp = (
  exprs: Map<string, AshfoxExpr>,
  spans: Map<string, SourceSpan>,
  stmt: Extract<AshfoxBlock['statements'][number], { kind: 'assign' }>,
  file: string,
  fail: FailLookSyntax,
): void => {
  assertSimpleAssign(stmt, file, fail, 'key = value;');
  if (exprs.has(stmt.path)) {
    fail(file, stmt.span, `unique property "${stmt.path}"`, stmt.path);
  }
  exprs.set(stmt.path, stmt.value);
  spans.set(stmt.path, stmt.span);
};

const collectLookProps = (
  block: AshfoxBlock,
  file: string,
  allowed: ReadonlySet<string>,
  fail: FailLookSyntax,
) => {
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  for (const stmt of block.statements) {
    if (stmt.kind !== 'assign') fail(file, stmt.span, 'property assignment', stmt.kind);
    recordLookProp(exprs, spans, stmt, file, fail);
  }
  assertClosedProps(exprs.keys(), allowed, block.span, (k) => spans.get(k)!, file, fail);
  return { exprs, spans };
};

const splitLookSubBlocks = (
  block: AshfoxBlock,
  file: string,
  fail: FailLookSyntax,
): { readonly exprs: Map<string, AshfoxExpr>; readonly subs: Map<string, AshfoxBlock> } => {
  const allowedSubKinds = ['clouds', 'valley_mist'];
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  const subs = new Map<string, AshfoxBlock>();
  for (const child of block.statements) {
    if (child.kind === 'assign') {
      recordLookProp(exprs, spans, child, file, fail);
    } else if (child.kind === 'named-block' && allowedSubKinds.includes(child.blockKind)) {
      if (subs.has(child.blockKind)) {
        fail(file, child.span, `single ${child.blockKind} block`, 'duplicate');
      }
      subs.set(child.blockKind, child.block);
    } else {
      fail(file, child.span, `property or ${allowedSubKinds.join('/')}`, child.kind);
    }
  }
  assertClosedProps(exprs.keys(), LOOK_KEYS, block.span, (k) => spans.get(k)!, file, fail);
  return { exprs, subs };
};

export const readLookColorHex = (expr: AshfoxExpr, file: string, fail: FailLookSyntax): string => {
  const expected = 'opaque #RRGGBB or #RRGGBBFF color';
  if (expr.kind !== 'color' && expr.kind !== 'string')
    return fail(file, expr.span, expected, expr.kind);
  const hex = expr.value.toLowerCase();
  const rgb = hex.length === 9 && hex.endsWith('ff') ? hex.slice(0, 7) : hex;
  return isLookHex(rgb) ? rgb : fail(file, expr.span, expected, expr.value);
};

const readLookIdent = (expr: AshfoxExpr, file: string, fail: FailLookSyntax): string => {
  if (expr.kind === 'path' || expr.kind === 'string') return expr.value;
  return fail(file, expr.span, 'look preset', expr.kind);
};

const parseCloudsBlock = (
  block: AshfoxBlock,
  file: string,
  fail: FailLookSyntax,
): LookCloudsSpec => {
  const { exprs } = collectLookProps(block, file, CLOUDS_KEYS, fail);
  const altitude = exprs.has('altitude')
    ? readLookNumber(
        exprs.get('altitude')!,
        LOOK_DESIGN_FIELDS.cloud_altitude,
        'cloud_altitude',
        file,
        fail,
      )
    : 95;
  const coverage = exprs.has('coverage')
    ? readLookNumber(
        exprs.get('coverage')!,
        LOOK_DESIGN_FIELDS.cloud_coverage,
        'cloud_coverage',
        file,
        fail,
      )
    : 0.45;
  return { altitude, coverage };
};

const parseValleyMistBlock = (
  block: AshfoxBlock,
  file: string,
  fail: FailLookSyntax,
): LookValleyMistSpec => {
  const { exprs } = collectLookProps(block, file, MIST_KEYS, fail);
  const altitude = exprs.has('altitude')
    ? readLookNumber(
        exprs.get('altitude')!,
        LOOK_DESIGN_FIELDS.cloud_altitude,
        'cloud_altitude',
        file,
        fail,
      )
    : 14;
  const density = exprs.has('density')
    ? readLookNumber(
        exprs.get('density')!,
        LOOK_DESIGN_FIELDS.cloud_coverage,
        'valley_mist.density',
        file,
        fail,
      )
    : 0.35;
  return { altitude, density };
};

const readLookPreset = (
  expr: AshfoxExpr,
  file: string,
  fail: FailLookSyntax,
): ParsedLookPresetRef => {
  if (expr.kind === 'path' && expr.segments.length === 2) {
    return { kind: 'design', alias: expr.segments[0]!, design: expr.segments[1]! };
  }
  const id = assertClosedChoice(
    readLookIdent(expr, file, fail),
    LOOK_PRESET_IDS,
    file,
    expr.span,
    'look preset',
    fail,
  );
  return { kind: 'std', id };
};

/** The look of a source without a `look` block: the default std preset, no overrides. */
export const defaultLookBlock = (span: SourceSpan): LookBlockSpec => ({
  preset: { kind: 'std', id: DEFAULT_LOOK_PRESET },
  span,
});

/**
 * Shared look-block parser for worlds, structures and models: a preset plus sun, fog,
 * clouds and valley-mist overrides. The single authority for `look { ... }` grammar.
 */
export const parseLookBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  fail: FailLookSyntax = failLook,
): ParsedLookBlock => {
  const { exprs, subs } = splitLookSubBlocks(stmt.block, file, fail);
  const fogExpr = exprs.get('fog_density');
  const fogDensity = fogExpr
    ? readLookNumber(fogExpr, LOOK_DESIGN_FIELDS.fog_density, 'fog_density', file, fail)
    : undefined;
  const elevation = exprs.get('sun_elevation');
  const azimuth = exprs.get('sun_azimuth');
  const fogColor = exprs.get('fog_color');
  const clouds = subs.get('clouds');
  const mist = subs.get('valley_mist');
  const overrides = {
    ...(elevation
      ? {
          sunElevationDeg: readLookNumber(
            elevation,
            LOOK_DESIGN_FIELDS.sun_elevation,
            'sun_elevation',
            file,
            fail,
          ),
        }
      : {}),
    ...(azimuth
      ? {
          sunAzimuthDeg: readLookNumber(
            azimuth,
            LOOK_DESIGN_FIELDS.sun_azimuth,
            'sun_azimuth',
            file,
            fail,
          ),
        }
      : {}),
    ...(fogColor ? { fogColor: readLookColorHex(fogColor, file, fail) } : {}),
    ...(fogDensity !== undefined ? { fogDensity } : {}),
    ...(clouds ? { clouds: parseCloudsBlock(clouds, file, fail) } : {}),
    ...(mist ? { valleyMist: parseValleyMistBlock(mist, file, fail) } : {}),
  };
  const presetExpr = exprs.get('preset');
  if (!presetExpr) return fail(file, stmt.span, 'look preset', 'missing');
  return { preset: readLookPreset(presetExpr, file, fail), span: presetExpr.span, ...overrides };
};

const findLookBlockEnd = (
  tokens: readonly ProgramToken[],
  openIdx: number,
  file: string,
  fail: FailLookSyntax,
): number => {
  const open = tokens[openIdx];
  if (!open || open.kind !== 'symbol' || open.value !== '{') {
    const span = open?.span ?? tokens[openIdx - 1]!.span;
    return fail(file, span, '{', open?.value ?? 'EOF');
  }
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'symbol' && tok.value === '{') depth += 1;
    else if (tok.kind === 'symbol' && tok.value === '}' && --depth === 0) return i;
  }
  return fail(file, open.span, '}', 'EOF');
};

/**
 * Lowers a `look { ... }` token slice (starting at the `look` keyword) through the
 * unified block parser into the single `parseLookBlock` authority.
 */
export const parseLookTokens = (
  tokens: readonly ProgramToken[],
  lookIndex: number,
  source: string,
  file: string,
  fail: FailLookSyntax = failLook,
): { readonly look: ParsedLookBlock; readonly nextIndex: number } => {
  const closeIdx = findLookBlockEnd(tokens, lookIndex + 1, file, fail);
  const slice = tokens.slice(lookIndex, closeIdx + 1);
  const span = slice[0]!.span;
  const syn = (kind: ProgramToken['kind'], value: string): ProgramToken => ({ kind, value, span });
  const wrapped: ProgramToken[] = [
    syn('identifier', 'ashfox'),
    syn('number', '1'),
    syn('identifier', 'module'),
    syn('identifier', '_'),
    syn('symbol', '{'),
    ...slice,
    syn('symbol', '}'),
    syn('eof', ''),
  ];
  const parsed = parseAshfoxTokens(wrapped, source, file);
  const stmt = parsed.file?.top.block.statements[0];
  if (parsed.diagnostics.length > 0 || !stmt || stmt.kind !== 'named-block') {
    const diag = parsed.diagnostics[0];
    return fail(file, diag?.span ?? span, 'valid look syntax', diag?.message ?? 'syntax error');
  }
  return { look: parseLookBlock(stmt, file, fail), nextIndex: closeIdx + 1 };
};

/**
 * Binds a parsed `look` block (or omitted block -> `DEFAULT_LOOK_PRESET`) to its source
 * imports so design presets carry their import specifier.
 */
export const bindLookBlock = (
  parsed: ParsedLookBlock | null,
  imports: readonly { readonly alias: string; readonly path: string }[],
  headerSpan: SourceSpan,
  file: string,
  fail: FailLookSyntax = failLook,
): LookBlockSpec => {
  const block = parsed ?? defaultLookBlock(headerSpan);
  const ref = block.preset;
  if (ref.kind === 'std') return { ...block, preset: ref };
  const imp = imports.find((i) => i.alias === ref.alias);
  if (!imp) {
    return fail(
      file,
      block.span,
      'imported look module alias',
      ref.alias,
      imports.map((i) => i.alias),
    );
  }
  return { ...block, preset: { ...ref, path: imp.path } };
};
