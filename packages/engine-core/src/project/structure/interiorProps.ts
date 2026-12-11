import type { AshfoxBlock, AshfoxNamedBlock, AshfoxBareStmt } from '../program/syntax/blockAst';
import { assertClosedChoice } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import {
  asBool,
  asFacing,
  asInt,
  asIntVec2,
  asNum,
  asOptStr,
  asStr,
  assertAllowedAttrs,
  failAst,
  readAssignEntry,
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

const PROP_ALLOWED_KEYS = new Set([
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

export const splitInteriorBlock = (block: AshfoxBlock, file: string) => {
  const attrs: Record<string, AttrEntry> = {};
  const nested: (AshfoxNamedBlock | AshfoxBareStmt)[] = [];
  for (const stmt of block.statements) {
    if (stmt.kind === 'assign') {
      if (Object.hasOwn(attrs, stmt.path))
        failAst(file, stmt.span, `unique attribute ${stmt.path}`, stmt.path);
      attrs[stmt.path] = readAssignEntry(stmt, file);
    } else if (stmt.kind === 'named-block' || stmt.kind === 'bare') nested.push(stmt);
    else failAst(file, stmt.span, 'property or nested block', stmt.kind);
  }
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
    out.style_override = assertClosedChoice(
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
    out.mount_on = assertClosedChoice(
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
  assertAllowedAttrs(file, span, attrs, PROP_ALLOWED_KEYS);
  return {
    id: nextId(seq, kind, name),
    kind,
    source: { file, span },
    ...readPropGeometryAttrs(kind, attrs, file, span),
    ...readPropMetaAttrs(attrs, file, span),
  };
};
