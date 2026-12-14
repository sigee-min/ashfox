import { roomSchemas } from './roomSchema';
import type { TagQuery } from '../program/syntax/tagQuery';
import { readDeclaration, blockSchema, type DeclSchema } from '@ashfox/internal-contracts';
import { enumField } from '../program/syntax/domainFields';
import type { AshfoxBlock, AshfoxNamedBlock, AshfoxBareStmt } from '../program/syntax/blockAst';

import type { SourceSpan } from '../source/contract';
import {
  asBool,
  asFacing,
  asInt,
  asIntVec2,
  asNum,
  asOptStr,
  asStr,
  failAst,
  attributes,
  type AttrEntry,
} from './grammar';
import { MAX_STRUCTURE_DIM, type IntVec2 } from './contract';
import {
  MOUNT_SURFACES,
  STYLE_DNA_ARCHES,
  type InteriorAnchor,
  type InteriorArchKind,
  type InteriorPropAst,
  type MountSurface,
} from './interiorDef';
const placeFields = blockSchema(
  'place',
  [],
  ['asset', 'query', 'at', 'facing', 'against', 'group'],
);
const propFields = blockSchema(
  'prop',
  [],
  [
    'at',
    'size',
    'length',
    'facing',
    'style',
    'seats',
    'auto_join',
    'rotation_deg',
    'organic_jitter',
    'mount_on',
    'asset',
    'drop',
    'on',
  ],
);

export const readPropFields = (stmt: AshfoxNamedBlock, file: string) =>
  attributes(stmt.block, file, propFields);

export const parsePlace = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorPropAst => {
  const attrs = attributes(stmt.block, file, placeFields);
  const { span } = stmt;
  if (Boolean(attrs.asset) === Boolean(attrs.query))
    return failAst(file, span, 'exactly one of asset or query', Object.keys(attrs).join(', '));
  if (attrs.against)
    enumField(
      asStr(file, span, attrs.against, 'against'),
      ['wall'],
      file,
      attrs.against.span,
      'against',
      failAst,
    );
  const query = attrs.query?.source;
  const placement: InteriorPropAst = {
    kind: 'place',
    id: nextId(seq, 'place', stmt.name),
    source: { file, span },
    ...readPropGeometryAttrs('place', attrs, file, span),
    ...(attrs.group ? { arrangement: asStr(file, span, attrs.group, 'group') } : {}),
    ...(attrs.against ? { against: 'wall' } : {}),
  };
  if (!query) return { ...placement, model: asStr(file, span, attrs.asset, 'asset') };
  return { query: readQuery(query, file), ...placement };
};

const readQuery = (query: NonNullable<AttrEntry['source']>, file: string): TagQuery => {
  if (query.kind !== 'map') return failAst(file, query.span, 'tag query', query.kind);
  const result = readDeclaration(roomSchemas.asset_query, query, {
    schemas: {},
    imports: new Set(),
  });
  const error = result.diagnostics[0];
  if (error)
    return failAst(file, error.span, 'tag query', error.actual ?? '', error.expected?.fields);
  return result.value as TagQuery;
};

const scatterFields = blockSchema('scatter', [], ['query', 'on', 'count']);
export const parseScatter = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorPropAst => {
  const { query, on, count } = attributes(stmt.block, file, scatterFields);
  const { span } = stmt;
  if (!query?.source || !count || !on)
    return failAst(file, span, 'query, on and count', 'incomplete scatter');
  return {
    kind: 'place',
    id: nextId(seq, 'scatter', stmt.name),
    source: { file, span },
    query: readQuery(query.source, file),
    scatter: {
      on: asStr(file, span, on, 'on'),
      count: readBoundedInt(file, span, count, 'count', MAX_STRUCTURE_DIM),
    },
  };
};

const ANCHORS = new Set<string>([
  'north',
  'south',
  'east',
  'west',
  'nw',
  'ne',
  'sw',
  'se',
  'center',
]);

export const PROP_KINDS = new Set<string>([
  'table',
  'l_counter',
  'sofa',
  'shelving',
  'terminal',
  'console_terminal',
  'dining_set',
  'hearth_lounge',
  'study_nook',
  'tavern_bar',
  'bedroom_suite',
  'low_table',
  'cushion',
  'chair',
  'swivel_chair',
  'stool',
  'bed',
  'nightstand',
  'wardrobe',
  'fireplace',
  'barrel_rack',
  'display_case',
  'cabinet',
  'holo_screen',
  'counter',
  'wall_shelf',
  'custom_prop',
  'rug',
  'chandelier',
  'pendant',
  'cooking_stove',
  'pot_rack',
  'washstand',
  'loom',
  'woodpile',
  'grain_sacks',
  'linen_basket',
  'spice_shelf',
  'tool_rack',
  'quench_trough',
  'anvil',
  'bench',
  'mount',
  'painting',
]);

export const nextId = (seq: { count: number }, prefix: string, name: string | null): string => {
  seq.count += 1;
  return name ?? `${prefix}_${seq.count}`;
};

export const asNumVec3 = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
  k: string,
): readonly [number, number, number] => {
  const v = entry?.value;
  if (!Array.isArray(v) || v.length !== 3 || v.some((x) => typeof x !== 'number')) {
    failAst(file, entry?.span ?? span, `${k} = (x, y, z)`, String(v));
  }
  return v as readonly [number, number, number];
};

export const asAnchor = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry | undefined,
): InteriorAnchor => {
  const s = asStr(file, span, entry, 'anchor');
  if (!ANCHORS.has(s)) failAst(file, entry?.span ?? span, 'anchor', s);
  return s as InteriorAnchor;
};

export const asAnchorList = (
  file: string,
  entry: AttrEntry | undefined,
): readonly InteriorAnchor[] => {
  if (!entry) return ['center'];
  const raw = Array.isArray(entry.value) ? entry.value : [entry.value];
  return raw.map((item) =>
    typeof item === 'string' && ANCHORS.has(item)
      ? (item as InteriorAnchor)
      : failAst(file, entry.span, 'anchor or anchor list', String(item)),
  );
};

export const splitInteriorBlock = (block: AshfoxBlock, file: string, schema: DeclSchema) => {
  const nested: (AshfoxNamedBlock | AshfoxBareStmt)[] = [];
  const attrs = attributes(block, file, schema, (stmt) => {
    if (stmt.kind === 'named-block' || stmt.kind === 'bare') nested.push(stmt);
    else failAst(file, stmt.span, 'property or nested block', stmt.kind);
  });
  return { attrs, nested };
};
const readBoundedInt = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry,
  name: string,
  max: number,
): number => {
  const v = asInt(file, span, entry, name);
  if (v < 1 || v > max) failAst(file, span, `${name} within 1..${max}`, `${v}`);
  return v;
};

const readBoundedPropSize = (
  file: string,
  span: SourceSpan,
  entry: AttrEntry,
): [number, number] => {
  const [w, d] = asIntVec2(file, span, entry, 'size');
  if (w < 1 || d < 1 || w > MAX_STRUCTURE_DIM || d > MAX_STRUCTURE_DIM) {
    failAst(file, span, `prop size within 1..${MAX_STRUCTURE_DIM}`, `(${w}, ${d})`);
  }
  return [w, d];
};

/** Canonical default XZ footprint (blocks) for an authored or lowered dining_set. */
export const DEFAULT_DINING_SET_SIZE: IntVec2 = [3, 1];

/** Canonical maximum chair count around a dining_set of width wB (long sides + two ends). */
export const diningSeatCapacity = (widthB: number): number => widthB * 2 + 2;

const readPropGeometryAttrs = (
  kind: string,
  attrs: Record<string, AttrEntry>,
  file: string,
  span: SourceSpan,
): Partial<InteriorPropAst> => {
  const out: {
    at?: InteriorPropAst['at'];
    size?: InteriorPropAst['size'];
    length?: number;
    facing?: InteriorPropAst['facing'];
    seat_count?: number;
    auto_join?: boolean;
    rotation_deg?: number;
    organic_jitter?: number;
  } = {};
  if (attrs.at) out.at = asNumVec3(file, span, attrs.at, 'at');
  if (attrs.size) out.size = readBoundedPropSize(file, span, attrs.size);
  if (attrs.length)
    out.length = readBoundedInt(file, span, attrs.length, 'length', MAX_STRUCTURE_DIM);
  if (attrs.facing) out.facing = asFacing(file, span, attrs.facing);
  if (attrs.seats) {
    const maxSeats =
      kind === 'dining_set'
        ? diningSeatCapacity(out.size?.[0] ?? out.length ?? DEFAULT_DINING_SET_SIZE[0])
        : MAX_STRUCTURE_DIM * 2;
    out.seat_count = readBoundedInt(file, attrs.seats.span, attrs.seats, 'seats', maxSeats);
  }
  if (attrs.auto_join) out.auto_join = asBool(file, span, attrs.auto_join, 'auto_join');
  if (attrs.rotation_deg) out.rotation_deg = asNum(file, span, attrs.rotation_deg, 'rotation_deg');
  if (attrs.organic_jitter) {
    out.organic_jitter = asNum(file, span, attrs.organic_jitter, 'organic_jitter');
  }
  return out;
};

const readPropMetaAttrs = (
  attrs: Record<string, AttrEntry>,
  file: string,
  span: SourceSpan,
): Partial<InteriorPropAst> => {
  const out: {
    style_override?: InteriorArchKind;
    mount_on?: MountSurface;
    asset_alias?: string;
    drop?: number;
    on?: InteriorAnchor;
  } = {};
  if (attrs.style) {
    const styleRaw = asStr(file, span, attrs.style, 'style');
    out.style_override = enumField(
      styleRaw,
      STYLE_DNA_ARCHES,
      file,
      attrs.style.span,
      'style_dna arch',
      failAst,
    );
  }
  const assetAlias = asOptStr(file, span, attrs.asset, 'asset');
  if (assetAlias) out.asset_alias = assetAlias;
  if (attrs.mount_on) {
    const mountRaw = asStr(file, span, attrs.mount_on, 'mount_on');
    out.mount_on = enumField(
      mountRaw,
      MOUNT_SURFACES,
      file,
      attrs.mount_on.span,
      'mount_on',
      failAst,
    );
  }
  if (attrs.drop) out.drop = asNum(file, span, attrs.drop, 'drop');
  if (attrs.on) out.on = asAnchor(file, span, attrs.on);
  return out;
};

/** Parses an interior prop directive from normalized attribute entries. */
export const parsePropFromParts = (
  kind: string,
  name: string | null,
  attrs: Record<string, AttrEntry>,
  file: string,
  span: SourceSpan,
  seq: { count: number },
): InteriorPropAst => {
  return {
    id: nextId(seq, kind, name),
    kind,
    source: { file, span },
    ...readPropGeometryAttrs(kind, attrs, file, span),
    ...readPropMetaAttrs(attrs, file, span),
  };
};
