/**
 * Owner: #3715 (generic table-driven world intent resolver).
 * Guarantees: single checked metric conversion to integer blocks / half-block ticks;
 * unique world-scoped names, no self-references, path-independent symbols, and defaults
 * parsed through the same grammar path.
 */
import { validRiverWidths } from '../../../math/channels';
import { terrainRing } from '../../../math/terrainMask';
import { deepFreeze } from '../../../immutable';
import { resolveImportPath } from '../../stdlib/resolve';
import type { SourceSpan } from '../../source/contract';
import { compareStrings, indexPackClosure, lookupPackExport } from './packs';
import { normalizeWorld, scopeLabel, type Scope, type Volume } from './district';
import { checkAxis, sweepOf } from './sweep';
import { worldPreview } from './preview';
import {
  createDiagSink,
  hintClosest,
  parseValueText,
  statementFields,
  type ParsedWorldBlock,
  type ParsedWorldDraft,
  type WorldStatement,
} from './parse';
import { WORLD_PACK_TABLE } from './packSchema';
import {
  REGION_TILE_MM,
  validWorldBlock,
  WORLD_BLOCK_KINDS,
  WORLD_BLOCK_RULES,
  WORLD_LENS_TABLE,
  fieldsForBlock,
} from './schema';
import type { TerrainVolume, WorldBlockKind, WorldIntent, WorldNamedBlockKind } from './schema';
import type {
  DiagSink,
  ParsedWorldField,
  ParsedWorldNumber,
  ParsedWorldRef,
  ParsedWorldValue,
  WorldFieldSpec,
  WorldFieldValueKind,
  WorldIntentDiagnostic,
  WorldPackExport,
  WorldPackKind,
  WorldPackModule,
  WorldResolvedRef,
  WorldThreshold,
} from './types';

interface WorldResolveResult {
  readonly originOf?: (span: SourceSpan) => { path: string; label: string } | undefined;
  readonly intent: WorldIntent | null;
  readonly diagnostics: readonly WorldIntentDiagnostic[];
}

type SymbolEntry = {
  readonly kind: WorldNamedBlockKind;
  readonly symbol: string;
};
interface ResolveCtx {
  readonly diags: WorldIntentDiagnostic[];
  readonly fail: DiagSink;
  readonly packs: ReadonlyMap<string, WorldPackModule>;
  readonly imports: Readonly<Record<string, string>>;
  readonly symbols: ReadonlyMap<string, SymbolEntry>;
  readonly blockMm: number;
}
type NumberConverter = (ctx: ResolveCtx, value: ParsedWorldNumber, label: string) => number | null;

const toFloat = (value: ParsedWorldNumber) => Number(value.numerator) / Number(value.denominator);
const failNull = (
  ctx: ResolveCtx,
  code: string,
  msg: string,
  span: SourceSpan,
  hint: string,
): null => {
  ctx.fail(code, msg, span, hint);
  return null;
};

const toMillimetres: NumberConverter = (ctx, value, label) => {
  const scaled = value.numerator * 1000n;
  if (scaled % value.denominator === 0n) return Number(scaled / value.denominator);
  const msg = `Field ${label} value ${toFloat(value)}m cannot be represented in whole millimetres.`;
  return failNull(
    ctx,
    'world.precision-loss',
    msg,
    value.span,
    'Round to whole millimetres, for example 0.5m or 1m.',
  );
};

const toScaled = (
  ctx: ResolveCtx,
  value: ParsedWorldNumber,
  label: string,
  useTicks: boolean,
): number | null => {
  const factor = useTicks ? 2n : 1n;
  if (value.unit === 'block') {
    if ((value.numerator * factor) % value.denominator === 0n)
      return Number((value.numerator * factor) / value.denominator);
    const code = useTicks ? 'world.unaligned-ticks' : 'world.non-integer-blocks';
    const msg = useTicks
      ? `Field ${label} value ${toFloat(value)}b does not fall on a half-block tick.`
      : `Field ${label} value ${toFloat(value)}b is not a whole number of blocks.`;
    const hint = useTicks
      ? 'Use a multiple of 0.5b, for example 0b or 0.5b.'
      : 'Use whole blocks, for example 1b or 12b.';
    return failNull(ctx, code, msg, value.span, hint);
  }
  const mm = toMillimetres(ctx, value, label);
  if (mm === null) return null;
  const scaled = mm * Number(factor);
  if (scaled % ctx.blockMm === 0) return scaled / ctx.blockMm;
  const blockMetres = ctx.blockMm / 1000;
  const code = useTicks ? 'world.unaligned-ticks' : 'world.unaligned-blocks';
  const kindWord = useTicks ? 'half-block ticks' : 'whole blocks';
  const msg = `Field ${label} value ${mm / 1000}m does not align to ${kindWord} for a ${blockMetres}m block.`;
  return failNull(
    ctx,
    code,
    msg,
    value.span,
    `Use a multiple of ${useTicks ? blockMetres / 2 : blockMetres}m or blocks (b).`,
  );
};

const asWritten: NumberConverter = (_, value) => toFloat(value);
const asWhole: NumberConverter = (ctx, value, label) => {
  if (value.numerator % value.denominator === 0n) return toFloat(value);
  const msg = `Field ${label} is ${toFloat(value)}, but a whole integer is required.`;
  const hint = `Use a whole number for ${label}, for example 8.`;
  return failNull(ctx, 'world.invalid-int', msg, value.span, hint);
};
const toBlocks: NumberConverter = (ctx, value, label) => toScaled(ctx, value, label, false);
const toTicks: NumberConverter = (ctx, value, label) => toScaled(ctx, value, label, true);

const readNumber = (
  ctx: ResolveCtx,
  value: ParsedWorldNumber,
  spec: WorldFieldSpec,
  label: string,
  convert?: NumberConverter,
) => {
  const numeric = toFloat(value);
  if (!Number.isFinite(numeric)) {
    ctx.fail(
      'world.out-of-range',
      `Field ${label} must be finite.`,
      value.span,
      'Write a finite number.',
    );
    return;
  }
  let valid = true;
  const belowMin =
    spec.min !== undefined && (spec.minExclusive ? numeric <= spec.min : numeric < spec.min);
  if (belowMin) {
    const op = spec.minExclusive ? '>' : '>=';
    ctx.fail(
      'world.out-of-range',
      `Field ${label} is ${numeric}, but it must be ${op} ${spec.min}.`,
      value.span,
      `Set ${label} to a value ${op} ${spec.min}.`,
    );
    valid = false;
  }
  if (spec.max !== undefined && numeric > spec.max) {
    ctx.fail(
      'world.out-of-range',
      `Field ${label} is ${numeric}, but it must be <= ${spec.max}.`,
      value.span,
      `Set ${label} to a value <= ${spec.max}.`,
    );
    valid = false;
  }
  if (!convert) return valid ? numeric : undefined;
  const converted = convert(ctx, value, label);
  return valid && converted !== null ? converted : undefined;
};

const readPack = (
  ctx: ResolveCtx,
  value: ParsedWorldRef,
  kinds: readonly WorldPackKind[],
  label: string,
): WorldResolvedRef | undefined => {
  if (value.parts.length !== 2) {
    const msg = `Field ${label} expects a pack reference written as alias.name.`;
    ctx.fail(
      'world.invalid-ref',
      msg,
      value.span,
      'Use an imported pack alias and export name, for example kit.unit.',
    );
    return undefined;
  }
  const [alias, name] = value.parts as [string, string];
  const packPath = Object.hasOwn(ctx.imports, alias) && ctx.imports[alias];
  if (!packPath) {
    const msg = `Import alias "${alias}" used in ${label} is not declared.`;
    ctx.fail(
      'world.unknown-pack',
      msg,
      value.span,
      `Add import "./kit.ashfox" as ${alias}; or use an imported alias.`,
    );
    return undefined;
  }
  const found = lookupPackExport(ctx.packs, packPath, name, value.span, new Set(), ctx.fail);
  if (!found) return undefined;
  if (!kinds.includes(found.exp.kind)) {
    const allowedKinds = kinds.join(' or ');
    const msg = `Export "${alias}.${name}" is kind "${found.exp.kind}", but ${label} requires ${allowedKinds}.`;
    ctx.fail(
      'world.wrong-export-kind',
      msg,
      value.span,
      `Reference a ${allowedKinds} export from "${alias}".`,
    );
    return undefined;
  }
  const { kind, id, ports, flightClearance, thresholds } = found.exp;
  const owner = { name: found.exp.name, packPath: found.ownerPath };
  const ref = { kind, alias, ...owner, id, ...(ports ? { ports } : {}) };
  if (thresholds) {
    const read = readThresholds(ctx, thresholds, `${alias}.${name}`, value.span);
    return read && { ...ref, thresholds: read };
  }
  if (!flightClearance) return ref;
  const height = { ...flightClearance, span: value.span };
  const ticks = toTicks(ctx, height, `flight_clearance of ${alias}.${name}`);
  return ticks === null ? undefined : { ...ref, flightClearanceTicks: ticks };
};

/** Converts the thresholds of a terrain by the value kind of their rows, with the world block. */
const readThresholds = (
  ctx: ResolveCtx,
  thresholds: NonNullable<WorldPackExport['thresholds']>,
  owner: string,
  span: SourceSpan,
) => {
  const read = Object.entries(thresholds).map(([name, value]) => {
    const spec = WORLD_PACK_TABLE.terrain[name as WorldThreshold];
    const label = `${name} of ${owner}`;
    return [name, READERS[spec.valueKind](ctx, { ...value, span }, spec, label)] as const;
  });
  if (read.some(([, value]) => value === undefined)) return undefined;
  return Object.fromEntries(read) as WorldResolvedRef['thresholds'];
};

const readLocal = (
  ctx: ResolveCtx,
  name: string,
  span: SourceSpan,
  kinds: NonNullable<WorldFieldSpec['localRefs']>,
  owner: string,
  label: string,
) => {
  if (name === owner) {
    const msg = `Field ${label} references its own block "${owner}".`;
    ctx.fail('world.self-ref', msg, span, `Reference a different ${kinds.join(' or ')} block.`);
    return undefined;
  }
  const entry = ctx.symbols.get(name);
  const allowed: readonly string[] = kinds;
  if (entry && allowed.includes(entry.kind)) return entry.symbol;
  const candidates = [...ctx.symbols.entries()]
    .filter(([, t]) => allowed.includes(t.kind))
    .map(([k]) => k);
  const msg = `Field ${label} references "${name}", which is not a declared ${kinds.join(' or ')}.`;
  ctx.fail('world.dangling-ref', msg, span, hintClosest(name, candidates));
  return undefined;
};

type Reader = (
  ctx: ResolveCtx,
  value: ParsedWorldValue,
  spec: WorldFieldSpec,
  label: string,
) => unknown;
const numberReader =
  (convert?: NumberConverter): Reader =>
  (ctx, value, spec, label) =>
    value.kind === 'number' ? readNumber(ctx, value, spec, label, convert) : undefined;
const readTuple = (
  ctx: ResolveCtx,
  value: ParsedWorldValue,
  spec: WorldFieldSpec,
  label: string,
  converters: NumberConverter[],
) => {
  if (value.kind !== 'tuple') return undefined;
  const items = converters.map((convert, index) =>
    readNumber(ctx, value.items[index]!, spec, `${label}[${index}]`, convert),
  );
  return items.every((item) => item !== undefined) ? items : undefined;
};

const referenceItems = (value: ParsedWorldValue) =>
  value.kind === 'list' ? value.items : value.kind === 'ref' ? [value] : undefined;

const READERS: Record<WorldFieldValueKind, Reader> = {
  int: numberReader(asWhole),
  range: (ctx, value, spec, label) => {
    const convert = spec.units?.includes('metre') ? toMillimetres : asWhole;
    const range = readTuple(ctx, value, spec, label, [convert, convert]);
    if (!range || range[0]! <= range[1]!) return range;
    const msg = `Field ${label} runs from ${range[0]} down to ${range[1]}.`;
    ctx.fail('world.out-of-range', msg, value.span, 'Write the least first, then the most.');
    return undefined;
  },
  numberList: (ctx, value, spec, label) => {
    if (value.kind !== 'numbers') return undefined;
    const convert = spec.units?.includes('block') ? asWhole : undefined;
    const items = value.items.map((item) => readNumber(ctx, item, spec, label, convert));
    return items.every((item) => item !== undefined) ? items : undefined;
  },
  number: numberReader(),
  length: numberReader(toMillimetres),
  height: numberReader(toTicks),
  dist: numberReader(toBlocks),
  size2: (ctx, value, spec, label) => readTuple(ctx, value, spec, label, [toBlocks, toBlocks]),
  coord2: (ctx, value, spec, label) => readTuple(ctx, value, spec, label, [toBlocks, toBlocks]),
  coord3: (ctx, value, spec, label) =>
    readTuple(ctx, value, spec, label, [toBlocks, toTicks, toBlocks]),
  enumList: (ctx, value, spec, label) =>
    value.kind === 'list'
      ? value.items.map((item) => READERS.enum(ctx, { kind: 'ref', ...item }, spec, label))
      : undefined,
  enum: (ctx, value, spec, label) => {
    const allowed = spec.enumValues ?? [];
    const text = value.kind === 'ref' && value.parts.length === 1 ? value.parts[0]! : '';
    if (allowed.includes(text)) return text;
    ctx.fail(
      'world.invalid-enum',
      `Field ${label} has unknown value "${text}".`,
      value.span,
      hintClosest(text, allowed),
    );
    return undefined;
  },
  ref: (ctx, value, spec, label) => {
    if (value.kind !== 'ref') return undefined;
    return spec.packRefs ? readPack(ctx, value, spec.packRefs, label) : value.parts.join('.');
  },
  refList: (_, value) =>
    value.kind === 'list' ? value.items.map((item) => item.parts.join('.')) : undefined,
  refOrList: (ctx, value, spec, label) => {
    const refs = (referenceItems(value) ?? []).map((item) =>
      readPack(ctx, item, spec.packRefs ?? [], label),
    );
    return refs.every((ref) => ref !== undefined) ? refs : undefined;
  },
};

/** The value of a field left out: its default, or the written value of the field it names. */
const defaultValue = (
  ctx: ResolveCtx,
  schema: Readonly<Record<string, WorldFieldSpec>>,
  fields: Readonly<Record<string, ParsedWorldField>>,
  name: string,
  span: SourceSpan,
) => {
  const spec = schema[name]!;
  let text = spec.defaultText;
  if (text === undefined) return null;
  // Reference defaults can themselves inherit a reference (rock → soil → top).
  while (Object.hasOwn(schema, text)) {
    if (fields[text]) return fields[text]!.value;
    text = schema[text]!.defaultText;
    if (text === undefined) return null;
  }
  return parseValueText(text, name, spec, span, ctx.diags, ctx.fail);
};

function checkNeeds(
  kind: string,
  schema: Readonly<Record<string, WorldFieldSpec>>,
  fields: Readonly<Record<string, ParsedWorldField>>,
  fail: DiagSink,
) {
  for (const [name, field] of Object.entries(fields)) {
    const spec = schema[name];
    for (const need of spec?.needs ?? []) {
      if (Object.hasOwn(fields, need)) continue;
      const msg = `The ${kind} block sets ${name}, which also needs ${need}.`;
      fail('world.missing-field', msg, field.span, `Add ${need} = <value>; beside ${name}.`);
    }
  }
}

const resolveFields = (
  ctx: ResolveCtx,
  readers: Readonly<Record<WorldFieldValueKind, Reader>>,
  schema: Readonly<Record<string, WorldFieldSpec>>,
  kind: string,
  fields: Readonly<Record<string, ParsedWorldField>>,
  span: SourceSpan,
) => {
  const output: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(schema)) {
    const field = Object.hasOwn(fields, name) ? fields[name] : undefined;
    const raw = field?.value ?? defaultValue(ctx, schema, fields, name, span);
    if (!raw) {
      if (spec.required && !field) {
        const msg = `Required field "${name}" is missing from ${kind}.`;
        ctx.fail(
          'world.missing-field',
          msg,
          span,
          `Add ${name} = <value>; inside this ${kind} block.`,
        );
      }
      continue;
    }
    const resolved = readers[spec.valueKind](ctx, raw, spec, `${kind}.${name}`);
    if (resolved !== undefined) output[name] = resolved;
  }
  return output;
};

const PACK_READERS: Readonly<Record<WorldFieldValueKind, Reader>> = {
  ...READERS,
  ref: (_, value) => (value.kind === 'ref' ? value : undefined),
  refOrList: (_, value) => referenceItems(value),
  height: numberReader(),
  dist: numberReader(),
  coord2: (ctx, value, spec, label) => readTuple(ctx, value, spec, label, [asWritten, asWritten]),
};

/** Continuous coordinates in blocks. */
const asViewBlocks: NumberConverter = (ctx, value) =>
  value.unit === 'block'
    ? toFloat(value)
    : Number(value.numerator * 1000n) / Number(value.denominator * BigInt(ctx.blockMm));
const POSITION_READERS: Readonly<Record<WorldFieldValueKind, Reader>> = {
  ...READERS,
  coord3: (ctx, value, spec, label) =>
    readTuple(ctx, value, spec, label, [asViewBlocks, toTicks, asViewBlocks]),
};
const PREVIEW_READERS: Readonly<Record<WorldFieldValueKind, Reader>> = {
  ...READERS,
  size2: PACK_READERS.coord2,
  coord3: (ctx, value, spec, label) =>
    readTuple(ctx, value, spec, label, [asViewBlocks, asViewBlocks, asViewBlocks]),
};

/**
 * Checks the fields of a pack block. Lengths stay in metres until the region converts them, and
 * references stay parsed for the pack reader to follow.
 */
export const resolvePackFields = (
  { diags, fail }: Pick<ResolveCtx, 'diags' | 'fail'>,
  kind: keyof typeof WORLD_PACK_TABLE,
  { fields, span }: Pick<ParsedWorldBlock, 'fields' | 'span'>,
) => {
  const none = new Map<string, never>();
  const ctx = {
    diags,
    fail,
    packs: none,
    imports: {},
    symbols: none,
    blockMm: 1,
  };
  checkNeeds(kind, WORLD_PACK_TABLE[kind], fields, fail);
  return resolveFields(ctx, PACK_READERS, WORLD_PACK_TABLE[kind], kind, fields, span);
};

const runRules = (
  kind: WorldBlockKind,
  name: string,
  fields: Readonly<Record<string, ParsedWorldField>>,
  resolved: Readonly<Record<string, unknown>>,
  bySymbol: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  span: SourceSpan,
  fail: DiagSink,
) => {
  checkNeeds(kind, fieldsForBlock(kind), fields, fail);
  for (const rule of WORLD_BLOCK_RULES) {
    if (rule.kind === kind) rule.check({ kind, name, fields, resolved, bySymbol, span, fail });
  }
};

function resolveVolumes(ctx: ResolveCtx, volumes: Volume[], fields: Record<string, unknown>) {
  return volumes.map(({ name, span, values, fail }) => {
    const start = ctx.diags.length;
    const { low, high } = values;
    if (Array.isArray(low) && Array.isArray(high) && Array.isArray(fields.size)) {
      const [width, depth] = fields.size;
      const x = -Math.floor(width / 2),
        z = -Math.floor(depth / 2);
      const lift = Number(fields.datum ?? 0) + (Array.isArray(fields.at) ? fields.at[1] : 0);
      if (
        low.some((n, i) => n >= high[i]) ||
        low[0] < x ||
        high[0] > x + width ||
        low[2] < z ||
        high[2] > z + depth ||
        low[1] + lift < -32767 ||
        high[1] + lift > 32767
      )
        fail(
          'world.out-of-range',
          `Invalid bounds for volume "${name}".`,
          span,
          'Increase each axis within the terrain and signed tick range.',
        );
    }
    const volume = { name, span, ...values } as TerrainVolume;
    if (ctx.diags.length !== start) return volume;
    const sweep = sweepOf(volume, (reason) => {
      fail(
        'world.invalid-volume',
        `Volume "${name}" ${reason}.`,
        span,
        'Check the shape, bounds and profile controls.',
      );
    });
    return sweep ? { ...volume, sweep } : volume;
  });
}

function bindLocals(ctx: ResolveCtx, block: ParsedWorldBlock, values: Record<string, unknown>) {
  for (const [key, spec] of Object.entries(fieldsForBlock(block.kind))) {
    const kinds = spec.localRefs;
    const value = values[key];
    if (!kinds || !block.fields[key]) continue;
    const raw = block.fields[key]!.value;
    const bind = (name: string, i: number) =>
      readLocal(
        ctx,
        name,
        raw.kind === 'list' ? raw.items[i]!.span : raw.span,
        kinds,
        block.name,
        `${block.kind}.${key}`,
      );
    values[key] = Array.isArray(value) ? value.map(bind) : bind(String(value), 0);
  }
}

function resolveBoundary(fields: Record<string, unknown>, fail: DiagSink, span: SourceSpan) {
  if (
    !fields.boundary ||
    !Array.isArray(fields.boundary_x) ||
    !Array.isArray(fields.boundary_z) ||
    !Array.isArray(fields.size)
  )
    return;
  const ring = terrainRing(fields.boundary_x, fields.boundary_z, fields.boundary === 'spline');
  const [w, d] = fields.size;
  const left = -Math.floor(w / 2),
    back = -Math.floor(d / 2);
  if (
    typeof ring === 'string' ||
    ring.bounds.minX < left ||
    ring.bounds.maxX > left + w ||
    ring.bounds.minZ < back ||
    ring.bounds.maxZ > back + d
  ) {
    const reason = typeof ring === 'string' ? ring : 'extends outside the source';
    return fail(
      'world.invalid-terrain',
      'Terrain boundary ' + reason + '.',
      span,
      'Check the boundary controls and size.',
    );
  }
  fields.ring = ring;
}

function resolveBlocks(
  rows: ReturnType<typeof normalizeWorld>['rows'],
  symbol: string,
  baseCtx: ResolveCtx,
  bySymbol: Map<string, Readonly<Record<string, unknown>>>,
) {
  const symbols = new Map(
    rows.map(({ block: e }) => [e.name, { kind: e.kind, symbol: `${symbol}/${e.kind}:${e.name}` }]),
  );
  const ctx: ResolveCtx = { ...baseCtx, symbols };
  const buckets: Record<string, Record<string, unknown>[]> = {};
  for (const kind of WORLD_BLOCK_KINDS) buckets[`${kind}s`] = [];
  rows.sort(
    ({ block: a }, { block: b }) =>
      compareStrings(a.kind, b.kind) || compareStrings(a.name, b.name),
  );
  for (const { block: blk, values: fields, fail } of rows) {
    const blockSymbol = symbols.get(blk.name)!.symbol;
    bindLocals({ ...ctx, fail }, blk, fields);
    if (blk.kind === 'terrain') resolveBoundary(fields, fail, blk.span);
    if (Array.isArray(fields.volumes)) fields.volumes = resolveVolumes(ctx, fields.volumes, fields);
    const resolved = {
      name: blk.name,
      symbol: blockSymbol,
      ...fields,
      span: blk.span,
    };
    bySymbol.set(blockSymbol, resolved);
    const { camera } = blk;
    const lens =
      camera &&
      resolveFields(ctx, PREVIEW_READERS, WORLD_LENS_TABLE, 'camera', camera.fields, camera.span);
    const view = blk.kind === 'preview' && worldPreview(blk, fields, lens, fail);
    buckets[`${blk.kind}s`]!.push((view || resolved) as Record<string, unknown>);
  }
  for (const { block: blk, fail } of rows)
    runRules(
      blk.kind,
      blk.name,
      blk.fields,
      bySymbol.get(symbols.get(blk.name)!.symbol)!,
      bySymbol,
      blk.span,
      fail,
    );

  return buckets;
}

function checkCover(fields: Record<string, unknown>, fail: DiagSink, span: SourceSpan) {
  const { elevation, water_depth, boundary } = fields;
  const invalid = (reason: string) =>
    fail(
      'world.invalid-terrain',
      'Cover ' + reason + '.',
      span,
      'Use an increasing elevation or water_depth range, a clockwise boundary, or both a range and a boundary.',
    );
  if (elevation && water_depth) return invalid('cannot address dry and wet faces together');
  const band = elevation ?? water_depth;
  if (!band && !boundary) return invalid('needs a range or boundary');
  if (Array.isArray(band) && band[0] === band[1]) return invalid('has an empty range');
  for (const key of ['boundary', 'exclude']) {
    const xs = fields[key + '_x'],
      zs = fields[key + '_z'];
    if (!Array.isArray(xs) || !Array.isArray(zs)) continue;
    const ring = terrainRing(xs, zs, boundary === 'spline');
    if (typeof ring === 'string') return invalid(key + ' ' + ring);
    fields[key === 'boundary' ? 'ring' : 'exclude'] = ring;
  }
}

function readStatement(b: ParsedWorldBlock<WorldStatement>, ctx: ResolveCtx) {
  const readers =
    b.kind === 'preview' ? PREVIEW_READERS : b.kind === 'at' ? POSITION_READERS : READERS;
  const schema = statementFields(b.kind);
  if (b.kind === 'volume' || b.kind === 'district' || b.kind === 'cover')
    checkNeeds(b.kind, schema, b.fields, ctx.fail);
  const values = resolveFields(ctx, readers, schema, b.kind, b.fields, b.span);
  if (b.kind === 'cover' && !ctx.diags.length) checkCover(values, ctx.fail, b.span);
  if (b.kind === 'river' && !ctx.diags.length) {
    const levels = b.fields.levels!.value;
    const metres = values.levels as number[];
    const blocks = (length: number) => (1000 * length) / ctx.blockMm;
    const rise = metres.findIndex((level, i) => i > 0 && level > metres[i - 1]!);
    if (rise >= 0 && levels.kind === 'numbers')
      ctx.fail(
        'world.invalid-terrain',
        `River "${b.name}" rises at point ${rise + 1}.`,
        levels.items[rise]!.span,
        'Keep levels flat or descending.',
      );
    values.levels = metres.map((m) => Math.round(2 * blocks(m)));
    values.depth = Math.ceil(2 * blocks(Number(values.depth)));
    values.width = Math.max(1, Math.round(blocks(Number(values.width))));
  }
  return values;
}

/** Replaces the written alias of the water module by its path. */
const readWater = (
  { imports, fail }: ResolveCtx,
  fields: ParsedWorldDraft['fields'],
  values: Record<string, unknown>,
) => {
  const alias = values.water as string | undefined;
  if (alias === undefined) return;
  const { span } = fields.water!;
  if (Object.hasOwn(imports, alias)) values.water = { path: imports[alias], span };
  else {
    const msg = `Field world.water names "${alias}", which imports no visible module.`;
    fail('world.unknown-pack', msg, span, `Add import "./water.ashfox" as ${alias};.`);
  }
};

/** Resolves a parsed world draft and loaded packs into an immutable WorldIntent. */
export const resolveWorldIntent = (
  draft: ParsedWorldDraft,
  packs: readonly WorldPackModule[],
  resolve = resolveImportPath,
  cell?: (ref: WorldResolvedRef) => boolean,
): WorldResolveResult => {
  const diags: WorldIntentDiagnostic[] = [];
  const fail = createDiagSink(draft.sourcePath, diags);
  const imports: Record<string, string> = Object.create(null);
  for (const entry of draft.imports) {
    const target = resolve(draft.sourcePath, entry.path);
    if (target) imports[entry.alias] = target;
    else {
      const msg = `Import "${entry.path}" is not a relative .ashfox path or a declared library export.`;
      const hint = `Write import "./kit.ashfox" as ${entry.alias};.`;
      fail('world.invalid-import', msg, entry.span, hint);
    }
  }
  const packsClosed = indexPackClosure(packs, draft.span, fail);
  const baseCtx: ResolveCtx = {
    diags,
    fail,
    packs: packsClosed,
    imports,
    symbols: new Map(),
    blockMm: 1,
  };
  const worldFields = resolveFields(
    baseCtx,
    READERS,
    fieldsForBlock('world'),
    'world',
    draft.fields,
    draft.span,
  );
  readWater(baseCtx, draft.fields, worldFields);
  const bySymbol = new Map<string, Readonly<Record<string, unknown>>>();
  runRules('world', draft.name, draft.fields, worldFields, bySymbol, draft.span, fail);
  const { seed, block } = worldFields;
  if (typeof seed !== 'number' || typeof block !== 'number' || !validWorldBlock(block)) {
    return deepFreeze({ intent: null, diagnostics: diags });
  }
  const fileOf = ({ path, use }: Scope, span: SourceSpan) =>
    use?.spans.has(span) ? draft.sourcePath : path;
  const report = (scope: Scope): DiagSink => {
    const label = scopeLabel(scope);
    if (!label) return fail;
    return (code, message, span, hint) =>
      createDiagSink(fileOf(scope, span), diags)(code, `[${label}] ${message}`, span, hint);
  };
  const { rows, origins, covers } = normalizeWorld(draft.blocks, draft.sourcePath, {
    packs: packsClosed,
    read: (b, mod, fail) =>
      readStatement(b, {
        ...baseCtx,
        blockMm: block,
        fail,
        imports: mod ? (mod.imports ?? {}) : imports,
      }),
    report,
    source: (value, fail) =>
      READERS.ref(
        { ...baseCtx, fail },
        value,
        fieldsForBlock('terrain').source!,
        'terrain.source',
      ) as WorldResolvedRef | undefined,
    cell,
    failed: () => diags.length > 0,
  });
  if (diags.length) return deepFreeze({ intent: null, diagnostics: diags });
  // Report the first excess declaration before canonical name ordering.
  const excess = rows.filter(({ block }) => block.kind === 'terrain')[64];
  if (excess) {
    excess.fail(
      'world.invalid-terrain',
      `Terrain "${excess.block.name}" exceeds the total limit of 64 terrain sources.`,
      excess.block.span,
      'Count the domain as one source.',
    );
    return deepFreeze({ intent: null, diagnostics: diags });
  }
  const symbol = `w:${seed}:${draft.name}`;
  const buckets = resolveBlocks(rows, symbol, { ...baseCtx, blockMm: block }, bySymbol);
  if (diags.length > 0) return deepFreeze({ intent: null, diagnostics: diags });
  const intent = {
    name: draft.name,
    symbol,
    sourcePath: draft.sourcePath,
    blocksPerTile: REGION_TILE_MM / block,
    imports: draft.imports,
    ...worldFields,
    ...buckets,
    ...(covers.length && { covers }),
    span: draft.span,
  } as WorldIntent;
  const originOf = (span: SourceSpan) => {
    const scope = origins.get(span);
    return scope && { path: fileOf(scope, span), label: scopeLabel(scope) };
  };
  const located: DiagSink = (code, msg, span, hint) => {
    const scope = origins.get(span);
    (scope ? report(scope) : fail)(code, msg, span, hint);
  };
  checkTerrainSources(intent, located);
  for (const t of intent.terrains)
    if (t.volumes && t.priority === undefined) checkConnections(t.volumes, intent, located);
  return deepFreeze({
    intent: diags.length ? null : intent,
    diagnostics: diags,
    originOf,
  });
};

// Dependencies resolve aperture definitions, not physical travel. A ring of
// passages between independent mouths has no reference cycle.
function connectionShape(v: TerrainVolume) {
  if (v.op === 'fill') {
    if (!v.body || (v.shape && v.shape !== 'box') || v.noise || v.start || v.outward)
      return 'needs a rectangular fill with a body';
  } else if (v.body || v.preset || v.outlet || v.effect || v.material)
    return 'needs a fill for medium fields';
  if (v.start && !v.sweep) return 'needs a sweep for a required route';
  if (v.outward && (v.op !== 'subtract' || (v.shape && v.shape !== 'box')))
    return 'needs a rectangular cut for a mouth';
}

function apertureRef(
  nodes: Map<string, TerrainVolume>,
  places: Set<string>,
  id: string,
  member?: string,
) {
  const node = nodes.get(id);
  if (places.has(id)) return member && !node;
  if (!node) return false;
  if (!member) return node.outward;
  return node.sweep && (member === 'start' || member === 'end');
}

function receivingFill(v: TerrainVolume, nodes: Map<string, TerrainVolume>) {
  if (!v.outlet || v.outlet === 'open') return;
  const target = nodes.get(v.outlet);
  return target?.op === 'fill' && target.high[1] <= v.high[1] ? target : null;
}

function checkConnections(volumes: readonly TerrainVolume[], intent: WorldIntent, fail: DiagSink) {
  const places = new Set(intent.places.map((p) => p.name));
  const nodes = new Map(volumes.map((v) => [v.name, v]));
  const done = new Set<string>();
  const visit = (v: TerrainVolume, chain: Set<string>): void => {
    if (done.has(v.name)) return;
    const reject = (reason: string) =>
      fail(
        'world.invalid-route',
        `Route "${v.name}" ${reason}.`,
        v.span,
        'Use bounded mouths or named structure sockets.',
      );
    const reason = connectionShape(v);
    if (reason) return reject(reason);
    if (chain.has(v.name)) return reject('has a cyclic reference through ' + [...chain].join(', '));
    if (chain.size >= 64) return reject('exceeds the reference depth');
    chain.add(v.name);
    const outlet = receivingFill(v, nodes);
    if (outlet === null) return reject('needs a receiving fill at or below its surface');
    if (outlet) visit(outlet, chain);
    for (const ref of [v.start, v.end]) {
      if (!ref) continue;
      const [id, member, extra] = ref.split('.');
      const target = nodes.get(id!);
      if (target) visit(target, chain);
      if (extra || !apertureRef(nodes, places, id!, member)) reject(`cannot resolve "${ref}"`);
    }
    chain.delete(v.name);
    done.add(v.name);
  };
  for (const v of volumes) visit(v, new Set());
}

function checkRivers(source: WorldIntent['terrains'][number], rivers: Set<string>, fail: DiagSink) {
  for (const r of source.rivers ?? []) {
    const invalid = (reason: string, i = 0) =>
      fail(
        'world.invalid-terrain',
        `River "${r.name}" in "${source.name}" at point ${i + 1} ${reason}.`,
        r.fieldSpans[i] ?? r.span,
        'Check the river controls and outlet.',
      );
    if (rivers.has(r.name)) return invalid('has a duplicate name');
    rivers.add(r.name);
    if ((r.outlet === 'river') !== !!r.receiver)
      return invalid('needs a receiver exactly for a river outlet', r.levels.length - 1);
    const error = checkAxis(r.axis_x, r.axis_z, [r.levels]);
    if (error) return invalid(error);
    if (!Number.isSafeInteger(r.width)) return invalid('exceeds the source width');
    let prior = Infinity;
    for (const [i, ticks] of r.levels.entries()) {
      if (!Number.isSafeInteger(ticks) || ticks - r.depth < -32766 || ticks > 32766)
        return invalid('exceeds signed heights', i);
      if (ticks > prior) return invalid('rises downstream', i);
      prior = ticks;
      const outside = (x: number, n: number) => x < -Math.floor(n / 2) || x >= Math.ceil(n / 2);
      if (outside(r.axis_x[i]!, source.size[0]) || outside(r.axis_z[i]!, source.size[1]))
        return invalid('lies outside the source', i);
    }
  }
}

function checkTerrainSources(intent: WorldIntent, fail: DiagSink) {
  const { terrains } = intent;
  const rivers = new Set<string>();
  const domains = terrains.filter((s) => s.priority === undefined);
  if (terrains.length && domains.length !== 1) {
    const at = domains[1] ?? terrains.at(-1)!;
    return fail(
      'world.terrain-domain',
      'Name one unscoped terrain as the world domain.',
      at.span,
      'Set priority and a world origin on each additional source.',
    );
  }
  for (const source of terrains) {
    const { span } = source;
    const invalid = (reason: string) =>
      fail(
        'world.invalid-terrain',
        `Terrain "${source.name}" ${reason}.`,
        span,
        'Check the source bounds and profile values.',
      );
    checkRivers(source, rivers, fail);
    if (source.water_policy && source !== domains[0])
      invalid('can only set a water policy on the domain');
    if (source.cover_patch_period !== undefined && source !== domains[0])
      invalid('can only set a cover patch period on the domain');
    if (source.outcrop_slope !== undefined && source !== domains[0])
      invalid('can only shape outcrops on the domain');
    validateProfile(source, invalid, domains[0]);
  }
}

function terrainAxisError({
  gullies: g,
  profile,
  axis_x,
  axis_z,
  width,
  relief,
  falloff,
}: WorldIntent['terrains'][number]) {
  if (g && (g.length !== 2 || (profile !== 'spine' && profile !== 'scarp')))
    return 'needs gully spacing and depth on a spine or scarp';
  if (!profile && ![axis_x, axis_z, width, relief, falloff].some(Boolean)) return;
  const rows = !profile || profile === 'slope' ? [width, relief, falloff] : [width, relief];
  const error = checkAxis(axis_x, axis_z, rows);
  if (error) return error;
  if (profile && profile !== 'slope' && falloff) return 'only takes falloff on a slope';
  if (profile === 'canyon' && relief!.some((value) => value >= 0))
    return 'needs negative canyon relief and no falloff';
}

function validateProfile(
  source: WorldIntent['terrains'][number],
  invalid: (reason: string) => void,
  domain: WorldIntent['terrains'][number] | undefined,
) {
  const { altitude, depth, climate, phase, terrace, river_widths: w } = source;
  if (w && (source.priority !== undefined || !validRiverWidths(w)))
    invalid('needs three nondecreasing river widths on the domain');
  if (source.runoff && [altitude, depth].some(Boolean))
    invalid('needs a surface source for runoff');
  for (const band of [altitude, depth, climate])
    if (band && band[0] === band[1]) invalid('has an empty band');
  if (phase !== undefined && phase >= terrace!) invalid('needs phase smaller than terrace');
  const error = terrainAxisError(source);
  if (error) invalid(error);
  if (source.priority !== undefined) {
    if (source.frame !== 'world' || source.volumes?.some((v) => v.op !== 'fill'))
      invalid('needs a world origin and can only select fill profiles');
    for (const v of source.volumes ?? []) {
      const owner = domain?.volumes?.find((f) => f.name === v.name && f.op === 'fill');
      if (
        connectionShape(v) ||
        !owner ||
        owner.body !== v.body ||
        v.outlet ||
        v.effect ||
        !v.preset
      )
        invalid('needs a preset for a matching domain fill');
    }
  }
}
