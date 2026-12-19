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
  asOptFacing,
  asStr,
  asSubvoxel16,
  failAst,
  pickOptStrs,
  attributes,
  type AttrEntry,
} from './grammar';
import {
  DRAPERY_TARGETS,
  FLOOR_PATTERN_STYLES,
  type InteriorDraperyAst,
  type InteriorDraperyTarget,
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
const fields = {
  alcove: blockSchema('alcove', [], ['kind', 'wall', 'at', 'size', 'y_offset']),
  story: blockSchema('story', [], ['on', 'facing', 'seed']),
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
  truss: blockSchema(
    'truss',
    [],
    ['style', 'axis', 'bay_spacing', 'ridge_height', 'chord_thickness_16'],
  ),
  partition: blockSchema(
    'partition',
    [],
    ['style', 'on', 'axis', 'at', 'from', 'to', 'doorway_at', 'doorway_width', 'open_ratio'],
  ),
  group: blockSchema('group', [], ['on']),
  drapery: blockSchema(
    'drapery',
    [],
    ['on', 'from', 'to', 'facing', 'sag', 'pleats', 'tieback', 'split_panels', 'color', 'tile'],
  ),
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
  const attrs = attributes(stmt.block, file, fields.alcove);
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
  const attrs = attributes(stmt.block, file, fields.story);
  const kind = enumField(stmt.name, interiorKinds.story, file, stmt.span, 'story kind', failKind);
  return {
    id: nextId(seq, kind, null),
    kind,
    ...(attrs.on ? { on_target: asStr(file, stmt.span, attrs.on, 'on') } : {}),
    ...(attrs.facing ? { facing: asFacing(file, stmt.span, attrs.facing) } : {}),
    ...(attrs.seed ? { seed: asInt(file, stmt.span, attrs.seed, 'seed') } : {}),
  };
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

const parseHeight16 = (
  kind: 'platform' | 'sunken',
  attrs: Record<string, AttrEntry>,
  file: string,
  span: SourceSpan,
): number => {
  const scaled = attrs.height ? asSubvoxel16(file, span, attrs.height, 'height') : 4;
  return kind === 'sunken' ? -Math.abs(scaled) : Math.abs(scaled);
};

export const parsePlatformOrSunken = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst => {
  const kind = stmt.blockKind as 'platform' | 'sunken';
  const { attrs, nested } = splitInteriorBlock(stmt.block, file, fields.platform);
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
  return {
    kind,
    id: nextId(seq, kind, stmt.name),
    ...(attrs.on ? { on: asAnchor(file, stmt.span, attrs.on) } : {}),
    ...(attrs.from ? { from: asIntVec2(file, stmt.span, attrs.from, 'from') } : {}),
    ...(attrs.size ? { size: asIntVec2(file, stmt.span, attrs.size, 'size') } : {}),
    height_16: parseHeight16(kind, attrs, file, stmt.span),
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
  const { attrs, nested } = splitInteriorBlock(stmt.block, file, fields.mezzanine);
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

export const parseOpenTruss = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst => {
  const attrs = attributes(stmt.block, file, fields.truss);
  const axis = (attrs.axis?.value ?? 'x') as 'x' | 'z';
  if (axis !== 'x' && axis !== 'z')
    failAst(file, stmt.span, 'axis = x|z', String(axis), ['x', 'z']);
  const ridge16 = readScaled16(attrs.ridge_height, file, stmt.span, 'ridge_height');
  return {
    kind: 'open_truss',
    id: nextId(seq, 'truss', stmt.name),
    style: attrs.style ? choice(attrs.style, file, 'truss') : 'a_frame',
    axis,
    ...(attrs.bay_spacing
      ? { bay_spacing_b: asInt(file, stmt.span, attrs.bay_spacing, 'bay_spacing') }
      : {}),
    ...(ridge16 !== undefined ? { ridge_height_16: ridge16 } : {}),
    ...(attrs.chord_thickness_16
      ? {
          chord_thickness_16: asNum(
            file,
            stmt.span,
            attrs.chord_thickness_16,
            'chord_thickness_16',
          ),
        }
      : {}),
  };
};

const readPartitionCoord = (
  entry: AttrEntry | undefined,
  file: string,
  span: SourceSpan,
  name: string,
): number | undefined => {
  if (!entry) return undefined;
  const v = asInt(file, span, entry, name);
  if (v < 0 || v > MAX_STRUCTURE_DIM)
    failAst(file, span, `partition ${name} within 0..${MAX_STRUCTURE_DIM}`, `${v}`);
  return v;
};

const readPartitionBounds = (
  attrs: Record<string, AttrEntry>,
  file: string,
  span: SourceSpan,
): {
  readonly at_pos: number;
  readonly span_from?: number;
  readonly span_to?: number;
} => {
  const atPos = readPartitionCoord(attrs.at, file, span, 'at') ?? 0;
  const spanFrom = readPartitionCoord(attrs.from, file, span, 'from');
  const spanTo = readPartitionCoord(attrs.to, file, span, 'to');
  if (spanFrom !== undefined && spanTo !== undefined && spanTo < spanFrom) {
    failAst(file, span, 'partition to >= from', `${spanFrom}..${spanTo}`);
  }
  return {
    at_pos: atPos,
    ...(spanFrom !== undefined ? { span_from: spanFrom } : {}),
    ...(spanTo !== undefined ? { span_to: spanTo } : {}),
  };
};

const atValueSpan = (entry: AttrEntry): AttrEntry => ({ ...entry, span: entry.source.span });

const readPartitionAxis = (attrs: Record<string, AttrEntry>, file: string): 'x' | 'z' => {
  const onFacing = attrs.on
    ? asFacing(file, attrs.on.source.span, atValueSpan(attrs.on))
    : undefined;
  const derivedAxis =
    onFacing === undefined ? undefined : onFacing === 'east' || onFacing === 'west' ? 'z' : 'x';
  const explicitAxis = attrs.axis
    ? enumField(
        asStr(file, attrs.axis.source.span, atValueSpan(attrs.axis), 'axis = x|z'),
        ['x', 'z'],
        file,
        attrs.axis.source.span,
        'axis = x|z',
        failAst,
      )
    : undefined;
  if (explicitAxis !== undefined && derivedAxis !== undefined && explicitAxis !== derivedAxis) {
    failAst(
      file,
      attrs.axis!.source.span,
      `axis = ${derivedAxis} (matching on = ${onFacing})`,
      explicitAxis,
      [derivedAxis],
    );
  }
  return explicitAxis ?? derivedAxis ?? 'x';
};

export const parsePartition = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst => {
  const attrs = attributes(stmt.block, file, fields.partition);
  const axis = readPartitionAxis(attrs, file);
  return {
    kind: 'partition',
    id: nextId(seq, 'partition', stmt.name),
    style: attrs.style ? choice(attrs.style, file, 'partition') : 'colonnade',
    axis,
    ...readPartitionBounds(attrs, file, stmt.span),
    ...(attrs.doorway_at
      ? { doorway_at: asInt(file, stmt.span, attrs.doorway_at, 'doorway_at') }
      : {}),
    ...(attrs.doorway_width
      ? { doorway_width: asInt(file, stmt.span, attrs.doorway_width, 'doorway_width') }
      : {}),
    ...(attrs.open_ratio
      ? { open_ratio: asNum(file, stmt.span, attrs.open_ratio, 'open_ratio') }
      : {}),
  };
};

export const parseGroupBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorGroupAst => {
  const { attrs, nested } = splitInteriorBlock(stmt.block, file, fields.group);
  return {
    id: nextId(seq, 'wall_line', stmt.name),
    on: asAnchorList(file, attrs.on),
    items: nested.map((n) => parseSubItem(n, file, seq)),
  };
};

export const MAX_DRAPERY_PANELS = 32;
export const MAX_DRAPERY_PLEATS = 64;
export const PLEATED_DRAPERY_KINDS: ReadonlySet<string> = new Set(['curtains']);

const readDraperyInt = (
  entry: AttrEntry | undefined,
  file: string,
  span: SourceSpan,
  name: string,
  max: number,
): number | undefined => {
  if (!entry) return undefined;
  const v = asInt(file, span, entry, name);
  if (v < 1 || v > max) failAst(file, entry.span, `${name} within 1..${max}`, `${v}`);
  return v;
};

const readDraperyPleats = (
  entry: AttrEntry | undefined,
  kind: string,
  file: string,
  span: SourceSpan,
): number | undefined => {
  if (!entry) return undefined;
  if (!PLEATED_DRAPERY_KINDS.has(kind)) {
    failAst(file, entry.span, 'pleats on drapery curtains only', `${kind}.pleats`);
  }
  return readDraperyInt(entry, file, span, 'pleats', MAX_DRAPERY_PLEATS);
};

const readDraperyVec = (
  entry: AttrEntry | undefined,
  file: string,
  span: SourceSpan,
  name: 'from' | 'to',
): readonly [number, number, number] | undefined => {
  if (!entry) return undefined;
  const vec = asNumVec3(file, span, entry, name);
  const lim = MAX_STRUCTURE_DIM * 16;
  if (vec.some((v) => !Number.isFinite(v) || Math.abs(v) > lim)) {
    failAst(file, span, `drapery ${name} within -${lim}..${lim}`, `(${vec.join(', ')})`);
  }
  return vec;
};

const readDraperySag = (
  entry: AttrEntry | undefined,
  file: string,
  span: SourceSpan,
): number | undefined => {
  if (!entry) return undefined;
  const v = asNum(file, span, entry, 'sag');
  if (v < 0 || v > MAX_STRUCTURE_DIM * 16) {
    failAst(file, span, `drapery sag within 0..${MAX_STRUCTURE_DIM * 16}`, `${v}`);
  }
  return v;
};

export const parseDrapery = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorDraperyAst => {
  if (!stmt.name) return failAst(file, stmt.span, 'drapery <kind> { ... }', 'drapery');
  const attrs = attributes(stmt.block, file, fields.drapery);
  const kind = enumField(
    stmt.name,
    interiorKinds.drapery,
    file,
    stmt.span,
    'drapery kind',
    failKind,
  );
  const sagVal = readDraperySag(attrs.sag, file, stmt.span);
  const from16 = readDraperyVec(attrs.from, file, stmt.span, 'from');
  const to16 = readDraperyVec(attrs.to, file, stmt.span, 'to');
  const pleats = readDraperyPleats(attrs.pleats, kind, file, stmt.span);
  const splitPanels = readDraperyInt(
    attrs.split_panels,
    file,
    stmt.span,
    'split_panels',
    MAX_DRAPERY_PANELS,
  );
  const on_target: InteriorDraperyTarget = attrs.on
    ? enumField(
        asStr(file, attrs.on.source.span, atValueSpan(attrs.on), DRAPERY_TARGETS.join('|')),
        DRAPERY_TARGETS,
        file,
        attrs.on.source.span,
        DRAPERY_TARGETS.join('|'),
        failAst,
      )
    : 'windows';
  return {
    id: nextId(seq, 'drape', null),
    kind,
    on_target,
    ...(from16 ? { from_16: from16 } : {}),
    ...(to16 ? { to_16: to16 } : {}),
    ...(attrs.facing ? { facing: asOptFacing(file, stmt.span, attrs.facing) } : {}),
    ...(sagVal !== undefined ? { sag_16: sagVal } : {}),
    ...(pleats !== undefined ? { pleats } : {}),
    ...(attrs.tieback ? { tieback: asBool(file, stmt.span, attrs.tieback, 'tieback') } : {}),
    ...(splitPanels !== undefined ? { split_panels: splitPanels } : {}),
    ...(attrs.color ? { color: asStr(file, stmt.span, attrs.color, 'color') } : {}),
    ...(attrs.tile ? { tile_id: asStr(file, stmt.span, attrs.tile, 'tile') } : {}),
  };
};
