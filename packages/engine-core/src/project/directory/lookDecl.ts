import { normalizeLookColor, opaqueLookColor } from '../program/syntax/lookFields';
import { type LookPresetId } from '../../../../../packages/library/sdk/spec/look';
import type {
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxUnit,
} from '../program/syntax/blockAst';
import {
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
  readonly density?: number;
  readonly contrast?: number;
}

export interface LookWeatherSpec {
  readonly rain: number;
  readonly wetness: number;
  readonly puddleLevel: number;
  readonly rippleRate: number;
}

export interface LookValleyMistSpec {
  readonly altitude: number;
  readonly density: number;
}

/** `look { preset = ... }` target: a std `presets` design id or an imported user design. */
export type LookPresetRef =
  | { readonly kind: 'default'; readonly id?: LookPresetId }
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
  readonly fogHeightFalloff?: number;
  readonly clouds?: LookCloudsSpec;
  readonly valleyMist?: LookValleyMistSpec;
  readonly weather?: LookWeatherSpec;
}

/** Look preset reference before a unit's imports bind a design alias to its module. */
export type ParsedLookPresetRef =
  | { readonly kind: 'default'; readonly id?: LookPresetId }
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
const CLOUDS_KEYS = new Set(['altitude', 'coverage', 'density', 'contrast']);
const FOG_KEYS = new Set(['density', 'height_falloff']);
const MIST_KEYS = new Set(['altitude', 'density']);
const WEATHER_KEYS = new Set(['rain', 'wetness', 'puddle_level', 'ripple_rate']);
type NumericLookKind = 'ratio' | 'degree' | 'altitude' | 'nonnegativeRatio' | 'coverage';
// Design arithmetic can yield a plain dimensionless value even in a ratio field.
const RATIO_UNITS: ReadonlySet<AshfoxUnit> = new Set(['plain', 'ratio']);
const LOOK_NUMERIC_UNITS: Readonly<Record<NumericLookKind, ReadonlySet<AshfoxUnit>>> = {
  ratio: RATIO_UNITS,
  degree: new Set(['plain', 'degree']),
  altitude: new Set(['plain', 'unit', 'block']),
  nonnegativeRatio: RATIO_UNITS,
  coverage: RATIO_UNITS,
};

const readLookNumber = (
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

/** The look of a source without a `look` block: the default std preset, no overrides. */
export const defaultLookBlock = (span: SourceSpan): LookBlockSpec => ({
  preset: { kind: 'default' },
  span,
});

const optNum = (
  map: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  kind: NumericLookKind,
  label: string,
  fallback: number,
  file: string,
  fail: FailLookSyntax,
) => (map.has(key) ? readLookNumber(map.get(key)!, kind, label, file, fail) : fallback);

const readLookSubBlocks = (
  subs: ReadonlyMap<string, AshfoxBlock>,
  file: string,
  fail: FailLookSyntax,
): Pick<LookBlockSpec, 'clouds' | 'fogDensity' | 'fogHeightFalloff' | 'valleyMist' | 'weather'> => {
  const read = (
    map: ReadonlyMap<string, AshfoxExpr>,
    key: string,
    kind: NumericLookKind,
    label: string,
  ) => readLookNumber(map.get(key)!, kind, label, file, fail);
  const cloudsBlock = subs.get('clouds');
  const fogBlock = subs.get('fog');
  const mistBlock = subs.get('valley_mist');
  const weatherBlock = subs.get('weather');
  const out: {
    clouds?: LookCloudsSpec;
    fogDensity?: number;
    fogHeightFalloff?: number;
    valleyMist?: LookValleyMistSpec;
    weather?: LookWeatherSpec;
  } = {};
  if (cloudsBlock) {
    const { exprs: ce } = collectLookProps(cloudsBlock, file, CLOUDS_KEYS, fail);
    out.clouds = {
      altitude: optNum(ce, 'altitude', 'altitude', 'cloud_altitude', 95, file, fail),
      coverage: optNum(ce, 'coverage', 'coverage', 'cloud_coverage', 0.45, file, fail),
      ...(ce.has('density')
        ? { density: read(ce, 'density', 'nonnegativeRatio', 'clouds.density') }
        : {}),
      ...(ce.has('contrast')
        ? { contrast: read(ce, 'contrast', 'nonnegativeRatio', 'clouds.contrast') }
        : {}),
    };
  }
  if (fogBlock) {
    const { exprs: fe } = collectLookProps(fogBlock, file, FOG_KEYS, fail);
    if (fe.has('density')) out.fogDensity = read(fe, 'density', 'nonnegativeRatio', 'fog.density');
    if (fe.has('height_falloff'))
      out.fogHeightFalloff = read(fe, 'height_falloff', 'nonnegativeRatio', 'fog.height_falloff');
  }
  if (mistBlock) {
    const { exprs: me } = collectLookProps(mistBlock, file, MIST_KEYS, fail);
    out.valleyMist = {
      altitude: optNum(me, 'altitude', 'altitude', 'cloud_altitude', 14, file, fail),
      density: optNum(me, 'density', 'coverage', 'valley_mist.density', 0.35, file, fail),
    };
  }
  if (weatherBlock) {
    const { exprs: we } = collectLookProps(weatherBlock, file, WEATHER_KEYS, fail);
    out.weather = {
      rain: optNum(we, 'rain', 'coverage', 'weather.rain', 0, file, fail),
      wetness: optNum(we, 'wetness', 'coverage', 'weather.wetness', 0, file, fail),
      puddleLevel: optNum(we, 'puddle_level', 'coverage', 'weather.puddle_level', 0, file, fail),
      rippleRate: optNum(
        we,
        'ripple_rate',
        'nonnegativeRatio',
        'weather.ripple_rate',
        0,
        file,
        fail,
      ),
    };
  }
  return out;
};

/**
 * Shared look-block parser for worlds, structures and models: a preset plus sun, fog,
 * clouds, valley-mist and weather overrides. The single authority for `look { ... }` grammar.
 */
export const parseLookBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  fail: FailLookSyntax = failLook,
): ParsedLookBlock => {
  const allowedSubKinds = ['clouds', 'fog', 'valley_mist', 'weather'];
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  const subs = new Map<string, AshfoxBlock>();
  for (const child of stmt.block.statements) {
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
  assertClosedProps(exprs.keys(), LOOK_KEYS, stmt.block.span, (k) => spans.get(k)!, file, fail);
  const fogExpr = exprs.get('fog_density');
  const elevation = exprs.get('sun_elevation');
  const azimuth = exprs.get('sun_azimuth');
  const fogColor = exprs.get('fog_color');
  const fogBlock = subs.get('fog');
  if (fogExpr && fogBlock) {
    fail(file, fogBlock.span, 'either fog_density or fog { ... }', 'duplicate');
  }
  const subProps = readLookSubBlocks(subs, file, fail);
  const presetExpr = exprs.get('preset');
  if (!presetExpr) return fail(file, stmt.span, 'look preset', 'missing');
  const preset: ParsedLookPresetRef =
    presetExpr.kind === 'path' && presetExpr.segments.length === 2
      ? { kind: 'design', alias: presetExpr.segments[0]!, design: presetExpr.segments[1]! }
      : presetExpr.kind === 'path' || presetExpr.kind === 'string'
        ? { kind: 'default', id: presetExpr.value }
        : fail(file, presetExpr.span, 'look preset', presetExpr.kind);
  return {
    preset,
    span: presetExpr.span,
    ...(elevation
      ? { sunElevationDeg: readLookNumber(elevation, 'degree', 'sun_elevation', file, fail) }
      : {}),
    ...(azimuth
      ? { sunAzimuthDeg: readLookNumber(azimuth, 'degree', 'sun_azimuth', file, fail) }
      : {}),
    ...(fogColor
      ? {
          fogColor:
            fogColor.kind !== 'color' && fogColor.kind !== 'string'
              ? fail(file, fogColor.span, opaqueLookColor, fogColor.kind)
              : (normalizeLookColor(fogColor.value) ??
                fail(file, fogColor.span, opaqueLookColor, fogColor.value)),
        }
      : {}),
    ...(fogExpr
      ? { fogDensity: readLookNumber(fogExpr, 'nonnegativeRatio', 'fog_density', file, fail) }
      : {}),
    ...subProps,
  };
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
  const openIdx = lookIndex + 1;
  const open = tokens[openIdx];
  if (!open || open.kind !== 'symbol' || open.value !== '{') {
    return fail(file, open?.span ?? tokens[openIdx - 1]!.span, '{', open?.value ?? 'EOF');
  }
  let closeIdx = -1;
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'symbol' && tok.value === '{') depth += 1;
    else if (tok.kind === 'symbol' && tok.value === '}' && --depth === 0) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx < 0) return fail(file, open.span, '}', 'EOF');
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
 * Binds a parsed `look` block (or omitted block selecting the std default) to its source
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
  if (ref.kind === 'default') return { ...block, preset: ref };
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
