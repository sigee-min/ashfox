import { interiorKinds } from '../../../../library/sdk/language/interior';
import { blockSchema } from '@ashfox/internal-contracts';
import { enumField } from '../program/syntax/domainFields';
import type { AshfoxBareStmt, AshfoxNamedBlock } from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import { createDomainFail } from '../program/syntax/blockLowering';
import { MAX_STRUCTURE_DIM, StructureInputError } from './contract';
import {
  asBool,
  asFacing,
  asInt,
  asIntVec2,
  asNum,
  asStr,
  asSubvoxel16,
  failAst,
  pickOptStrs,
  attributes,
  readStructSpec,
  sf,
  structSpec,
  type AttrEntry,
} from './grammar';
import {
  FLOOR_PATTERN_STYLES,
  type InteriorDraperyAst,
  type InteriorGroupAst,
  type InteriorStoryAst,
  type InteriorSubItemAst,
  type InteriorVolumeAst,
} from './interiorDef';
import {
  parsePlace,
  asAnchor,
  asAnchorList,
  asNumVec3,
  nextId,
  splitInteriorBlock,
} from './interiorProps';

const containerSchemas = {
  alcove: blockSchema('alcove', [], ['kind', 'wall', 'at', 'size', 'y_offset']),
  platform: blockSchema(
    'platform',
    [],
    ['on', 'from', 'size', 'height', 'step_facing', 'floor_pattern', 'trim_tile', 'railing'],
  ),
  mezzanine: blockSchema(
    'mezzanine',
    [],
    ['on', 'depth', 'y_offset', 'railing', 'stair_at', 'support_pillars'],
  ),
  group: blockSchema('group', [], ['on']),
};

// When no spelling is close, show the valid kinds in declaration order.
const failKind = createDomainFail('structure.syntax', 'structure', (detail) => {
  const fields = detail.details?.expected?.fields;
  const details = detail.details;
  throw new StructureInputError({
    ...detail,
    ...(fields && !details?.suggestions && { details: { ...details, suggestions: fields } }),
  });
});

const choice = <K extends keyof typeof interiorKinds>(entry: AttrEntry, file: string, key: K) =>
  enumField<(typeof interiorKinds)[K][number]>(
    asStr(file, entry.span, entry, key),
    interiorKinds[key],
    file,
    entry.span,
    key,
    failKind,
  );

const readScaled16 = (
  blocks: AttrEntry | undefined,
  file: string,
  span: SourceSpan,
  name: string,
): number | undefined => (blocks ? Math.round(asNum(file, span, blocks, name) * 16) : undefined);

export const parseAlcove = (
  stmt: AshfoxNamedBlock | AshfoxBareStmt,
  file: string,
  seq: { count: number },
): Extract<InteriorVolumeAst, { kind: 'alcove' }> => {
  if (stmt.kind === 'bare')
    return { kind: 'alcove', id: nextId(seq, 'alcove', null), alcove_kind: 'tokonoma' };
  const attrs = attributes(stmt.block, file, containerSchemas.alcove);
  const size = attrs.size;
  const dimensions = size?.value;
  const triple = Array.isArray(dimensions) && dimensions.length === 3;
  const pair = size
    ? asIntVec2(file, stmt.span, triple ? { ...size, value: dimensions.slice(0, 2) } : size, 'size')
    : undefined;
  const d16 =
    triple && size
      ? readScaled16({ ...size, value: dimensions[2] }, file, stmt.span, 'size')
      : undefined;
  const y16 = readScaled16(attrs.y_offset, file, stmt.span, 'y_offset');
  return {
    kind: 'alcove',
    id: nextId(seq, 'alcove', stmt.name),
    alcove_kind: attrs.kind ? choice(attrs.kind, file, 'alcove') : 'fireplace',
    ...(attrs.wall ? { wall: asFacing(file, stmt.span, attrs.wall) } : {}),
    ...(attrs.at ? { at_u: asInt(file, stmt.span, attrs.at, 'at') } : {}),
    ...(pair ? { width_b: pair[0], height_b: pair[1] } : {}),
    ...(d16 !== undefined ? { depth_16: d16 } : {}),
    ...(y16 !== undefined ? { y_offset_16: y16 } : {}),
  };
};

const STORY_SPEC = structSpec<Omit<InteriorStoryAst, 'id' | 'kind'>>('story', {
  on: sf.strOpt('on_target'),
  facing: sf.facingOpt(),
  seed: { optional: true, read: (e, c, k) => asInt(c.file, c.span, e, k) },
});

export const parseStory = (
  stmt: AshfoxNamedBlock | AshfoxBareStmt,
  file: string,
  seq: { count: number },
): InteriorStoryAst => {
  if (stmt.kind === 'bare' || !stmt.name) {
    return failAst(
      file,
      stmt.span,
      'story <kind> { ... }',
      stmt.kind === 'bare' ? stmt.stmtKind : 'story',
    );
  }
  const kind = enumField(stmt.name, interiorKinds.story, file, stmt.span, 'story kind', failKind);
  return { id: nextId(seq, kind, null), kind, ...readStructSpec(STORY_SPEC, stmt, file) };
};

const parseSubItem = (
  stmt: AshfoxNamedBlock | AshfoxBareStmt,
  file: string,
  seq: { count: number },
): InteriorSubItemAst => {
  const kind = stmt.kind === 'named-block' ? stmt.blockKind : stmt.stmtKind;
  if (kind === 'alcove') return { item: 'alcove', spec: parseAlcove(stmt, file, seq) };
  if (kind === 'story') return { item: 'story', spec: parseStory(stmt, file, seq) };
  if (kind === 'place' && stmt.kind === 'named-block')
    return { item: 'prop', spec: parsePlace(stmt, file, seq) };
  return failAst(file, stmt.span, 'interior prop, alcove, or story', kind, [
    'alcove',
    'story',
    'place',
  ]);
};

export const parsePlatformOrSunken = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst => {
  const kind = stmt.blockKind as 'platform' | 'sunken';
  const { attrs, nested } = splitInteriorBlock(stmt.block, file, containerSchemas.platform);
  const floorPattern = attrs.floor_pattern
    ? enumField(
        asStr(file, stmt.span, attrs.floor_pattern, 'floor_pattern'),
        FLOOR_PATTERN_STYLES,
        file,
        attrs.floor_pattern.span,
        'floor_pattern',
        failAst,
      )
    : undefined;
  const scaled = attrs.height ? asSubvoxel16(file, stmt.span, attrs.height, 'height') : 4;
  return {
    kind,
    id: nextId(seq, kind, stmt.name),
    ...(attrs.on ? { on: asAnchor(file, stmt.span, attrs.on) } : {}),
    ...(attrs.from ? { from: asIntVec2(file, stmt.span, attrs.from, 'from') } : {}),
    ...(attrs.size ? { size: asIntVec2(file, stmt.span, attrs.size, 'size') } : {}),
    height_16: kind === 'sunken' ? -Math.abs(scaled) : Math.abs(scaled),
    ...(attrs.step_facing ? { step_facing: asFacing(file, stmt.span, attrs.step_facing) } : {}),
    ...(floorPattern ? { floor_pattern: floorPattern } : {}),
    ...pickOptStrs(file, stmt.span, attrs, [['trim_tile', 'trim_tile']]),
    ...(attrs.railing ? { railStyle: choice(attrs.railing, file, 'railing') } : {}),
    nested: nested.map((n) => parseSubItem(n, file, seq)),
  };
};

export const parseMezzanine = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst => {
  const { attrs, nested } = splitInteriorBlock(stmt.block, file, containerSchemas.mezzanine);
  return {
    kind: 'mezzanine',
    id: nextId(seq, 'mezzanine', stmt.name),
    on: asFacing(file, stmt.span, attrs.on),
    depth: attrs.depth ? asInt(file, stmt.span, attrs.depth, 'depth') : 3,
    ...(attrs.y_offset ? { y_offset_b: asInt(file, stmt.span, attrs.y_offset, 'y_offset') } : {}),
    railStyle: attrs.railing ? choice(attrs.railing, file, 'railing') : 'timber',
    ...(attrs.stair_at ? { stair_at: asIntVec2(file, stmt.span, attrs.stair_at, 'stair_at') } : {}),
    ...(attrs.support_pillars
      ? { support_pillars: asBool(file, stmt.span, attrs.support_pillars, 'support_pillars') }
      : {}),
    nested: nested.map((n) => parseSubItem(n, file, seq)),
  };
};

const TRUSS_SPEC = structSpec<Omit<InteriorVolumeAst, 'id'>>(
  'truss',
  {
    style: { optional: true, default: 'a_frame', read: (e, c) => choice(e!, c.file, 'truss') },
    axis: sf.choice(['x', 'z'], 'axis = x|z', 'x'),
    bay_spacing: {
      optional: true,
      as: 'bay_spacing_b',
      read: (e, c, k) => asInt(c.file, c.span, e, k),
    },
    ridge_height: {
      optional: true,
      as: 'ridge_height_16',
      read: (e, c, k) => readScaled16(e, c.file, c.span, k),
    },
    chord_thickness_16: { optional: true, read: (e, c, k) => asNum(c.file, c.span, e, k) },
  },
  { kind: 'open_truss' },
);

export const parseOpenTruss = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst =>
  ({
    ...readStructSpec(TRUSS_SPEC, stmt, file),
    id: nextId(seq, 'truss', stmt.name),
  }) as InteriorVolumeAst;

const partCoord = (as: string, def?: number) => ({
  optional: true,
  ...(def !== undefined ? { default: def } : {}),
  as,
  read: (
    e: AttrEntry | undefined,
    c: { readonly file: string; readonly span: SourceSpan },
    k: string,
  ) => {
    const v = asInt(c.file, c.span, e, k);
    if (v < 0 || v > MAX_STRUCTURE_DIM)
      failAst(c.file, c.span, `partition ${k} within 0..${MAX_STRUCTURE_DIM}`, `${v}`);
    return v;
  },
});

const PARTITION_SPEC = structSpec<Omit<InteriorVolumeAst, 'id'>>(
  'partition',
  {
    style: {
      optional: true,
      default: 'colonnade',
      read: (e, c) => choice(e!, c.file, 'partition'),
    },
    on: { optional: true, as: '', read: (e) => e?.value },
    axis: {
      optional: true,
      read: (e, c) => {
        const v = e?.value;
        if (v !== 'x' && v !== 'z') failAst(c.file, c.span, 'axis = x|z', String(v), ['x', 'z']);
        return v;
      },
    },
    at: partCoord('at_pos', 0),
    from: partCoord('span_from'),
    to: partCoord('span_to'),
    doorway_at: { optional: true, read: (e, c, k) => asInt(c.file, c.span, e, k) },
    doorway_width: { optional: true, read: (e, c, k) => asInt(c.file, c.span, e, k) },
    open_ratio: { optional: true, read: (e, c, k) => asNum(c.file, c.span, e, k) },
  },
  { kind: 'partition' },
  (o, c) => {
    if (
      o.span_from !== undefined &&
      o.span_to !== undefined &&
      (o.span_to as number) < (o.span_from as number)
    ) {
      failAst(c.file, c.span, 'partition to >= from', `${o.span_from}..${o.span_to}`);
    }
    const onVal = c.stmt.block.statements.find((s) => s.kind === 'assign' && s.path === 'on');
    const axis =
      o.axis ??
      (onVal?.kind === 'assign' &&
      onVal.value.kind === 'path' &&
      (onVal.value.value === 'east' || onVal.value.value === 'west')
        ? 'z'
        : 'x');
    return { ...o, kind: 'partition', axis } as Omit<InteriorVolumeAst, 'id'>;
  },
);

export const parsePartition = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst =>
  ({
    ...readStructSpec(PARTITION_SPEC, stmt, file),
    id: nextId(seq, 'partition', stmt.name),
  }) as InteriorVolumeAst;

export const parseGroupBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorGroupAst => {
  const { attrs, nested } = splitInteriorBlock(stmt.block, file, containerSchemas.group);
  return {
    id: nextId(seq, 'wall_line', stmt.name),
    on: asAnchorList(file, attrs.on),
    items: nested.map((n) => parseSubItem(n, file, seq)),
  };
};

export const MAX_DRAPERY_PANELS = 32;
export const MAX_DRAPERY_PLEATS = 64;
export const PLEATED_DRAPERY_KINDS: ReadonlySet<string> = new Set(['curtains']);

const drapeVec = (as: string) => ({
  optional: true,
  as,
  read: (
    e: AttrEntry | undefined,
    c: { readonly file: string; readonly span: SourceSpan },
    k: string,
  ) => {
    const vec = asNumVec3(c.file, c.span, e, k);
    const lim = MAX_STRUCTURE_DIM * 16;
    if (vec.some((v) => !Number.isFinite(v) || Math.abs(v) > lim)) {
      failAst(c.file, c.span, `drapery ${k} within -${lim}..${lim}`, `(${vec.join(', ')})`);
    }
    return vec;
  },
});

const DRAPERY_SPEC = structSpec<Omit<InteriorDraperyAst, 'id' | 'kind'>>('drapery', {
  on: {
    optional: true,
    default: 'windows',
    as: 'on_target',
    read: (e, c, k) => asStr(c.file, c.span, e, k),
  },
  from: drapeVec('from_16'),
  to: drapeVec('to_16'),
  facing: sf.facingOpt(),
  sag: {
    optional: true,
    as: 'sag_16',
    read: (e, c) => {
      const v = asNum(c.file, c.span, e, 'sag');
      if (v < 0 || v > MAX_STRUCTURE_DIM * 16) {
        failAst(c.file, c.span, `drapery sag within 0..${MAX_STRUCTURE_DIM * 16}`, `${v}`);
      }
      return v;
    },
  },
  pleats: {
    optional: true,
    read: (e, c) => {
      if (!PLEATED_DRAPERY_KINDS.has(c.stmt.name!)) {
        failAst(c.file, e!.span, 'pleats on drapery curtains only', `${c.stmt.name}.pleats`);
      }
      const v = asInt(c.file, c.span, e, 'pleats');
      if (v < 1 || v > MAX_DRAPERY_PLEATS)
        failAst(c.file, e!.span, `pleats within 1..${MAX_DRAPERY_PLEATS}`, `${v}`);
      return v;
    },
  },
  tieback: { optional: true, read: (e, c, k) => asBool(c.file, c.span, e, k) },
  split_panels: {
    optional: true,
    read: (e, c, k) => {
      const v = asInt(c.file, c.span, e, k);
      if (v < 1 || v > MAX_DRAPERY_PANELS)
        failAst(c.file, e!.span, `${k} within 1..${MAX_DRAPERY_PANELS}`, `${v}`);
      return v;
    },
  },
  color: sf.strOpt(),
  tile: sf.strOpt('tile_id'),
});

export const parseDrapery = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorDraperyAst => {
  if (!stmt.name) return failAst(file, stmt.span, 'drapery <kind> { ... }', 'drapery');
  const kind = enumField(
    stmt.name,
    interiorKinds.drapery,
    file,
    stmt.span,
    'drapery kind',
    failKind,
  );
  return { id: nextId(seq, 'drape', null), kind, ...readStructSpec(DRAPERY_SPEC, stmt, file) };
};
