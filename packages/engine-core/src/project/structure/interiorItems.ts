import { STRUCTURE_COORDINATE_LIMIT } from './bounds';
import { interiorKinds } from './interiorKinds';

import { enumField } from '../program/syntax/domainFields';
import type { AshfoxBareStmt, AshfoxStatement, AshfoxNamedBlock } from '../program/syntax/blockAst';

import { createDomainFail } from '../program/syntax/blockLowering';
import { StructureInputError } from './contract';
import {
  fields,
  type Field,
  bool,
  facing,
  int,
  pair,
  num,
  text,
  subvoxel,
  optional,
  failAst,
} from './grammar';
import {
  DRAPERY_TARGETS,
  type InteriorDraperyAst,
  type InteriorGroupAst,
  type InteriorStoryAst,
  type InteriorSubItemAst,
  type InteriorVolumeAst,
} from './interiorDef';
import { parsePlace, anchor, anchors, numericVector, nextId } from './interiorProps';
// When no spelling is close, show the valid kinds in declaration order.
const failKind = createDomainFail('structure.syntax', 'structure', (detail) => {
  const fields = detail.details?.expected?.fields;
  const details = detail.details;
  throw new StructureInputError({
    ...detail,
    ...(fields && !details?.suggestions && { details: { ...details, suggestions: fields } }),
  });
});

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

const profile = (f: Field) =>
  f.source ? text(f) : failAst(f.file, f.owner, f.name + ' = <profile>', 'none');
const scaled = (f: Field) => Math.round(num(f) * 16);
const alcove = fields({
  kind: profile,
  wall: facing,
  at: int,
  size: (f: Field) => {
    const dimensions = f.value;
    const triple = Array.isArray(dimensions) && dimensions.length === 3;
    const [width_b, height_b] = pair(triple ? { ...f, value: dimensions.slice(0, 2) } : f);
    return {
      width_b,
      height_b,
      ...(triple ? { depth_16: scaled({ ...f, value: dimensions[2] }) } : {}),
    };
  },
  y_offset: scaled,
});
const story = fields({ on: text, facing, seed: int });
export const parseAlcove = (
  stmt: AshfoxNamedBlock | AshfoxBareStmt,
  file: string,
  seq: { count: number },
): Extract<InteriorVolumeAst, { kind: 'alcove' }> => {
  if (stmt.kind === 'bare') return failAst(file, stmt.span, 'alcove { kind = ... }', 'alcove');
  const { values: v, pick, required } = alcove(stmt, file);
  const size = v.size,
    y = v.y_offset;
  return {
    kind: 'alcove',
    id: nextId(seq, 'alcove', stmt.name),
    source: { file, span: stmt.span },
    alcove_kind: required('kind'),
    ...pick('wall'),
    ...optional('at_u', v.at),
    ...size,
    ...optional('y_offset_16', y),
  };
};
export const parseStory = (
  stmt: AshfoxNamedBlock | AshfoxBareStmt,
  file: string,
  seq: { count: number },
): InteriorStoryAst => {
  if (stmt.kind === 'bare' || !stmt.name)
    return failAst(
      file,
      stmt.span,
      'story <kind> { ... }',
      stmt.kind === 'bare' ? stmt.stmtKind : 'story',
    );
  const { values, pick } = story(stmt, file);
  const kind = enumField(stmt.name, interiorKinds.story, file, stmt.span, 'story kind', failKind);
  return {
    id: nextId(seq, kind, null),
    kind,
    ...optional('on_target', values.on),
    ...pick('facing', 'seed'),
  };
};
const children = (file: string, seq: { count: number }) => {
  const nested: (AshfoxNamedBlock | AshfoxBareStmt)[] = [];
  return {
    child: (stmt: AshfoxStatement) => {
      if (stmt.kind === 'named-block' || stmt.kind === 'bare') nested.push(stmt);
      else failAst(file, stmt.span, 'property or nested block', stmt.kind);
    },
    items: () => nested.map((n) => parseSubItem(n, file, seq)),
  };
};
const platform = fields({
  on: anchor,
  from: pair,
  size: pair,
  height: subvoxel,
  step_facing: facing,
  floor_pattern: text,
  trim_tile: text,
  railing: profile,
});
const mezzanine = fields({
  on: facing,
  depth: int,
  y_offset: int,
  railing: profile,
  stair_at: pair,
  support_pillars: bool,
});
const group = fields({ on: anchors });
export const parsePlatformOrSunken = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst => {
  const kind = stmt.blockKind as 'platform' | 'sunken';
  const { child, items } = children(file, seq);
  const { values: v, pick } = platform(stmt, file, child);
  return {
    kind,
    id: nextId(seq, kind, stmt.name),
    source: { file, span: stmt.span },
    ...pick('on', 'from', 'size'),
    height_16: (kind === 'sunken' ? -1 : 1) * Math.abs(v.height ?? 4),
    ...pick('step_facing', 'floor_pattern', 'trim_tile'),
    ...optional('railStyle', v.railing),
    nested: items(),
  };
};
export const parseMezzanine = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst => {
  const { child, items } = children(file, seq);
  const { values: v, pick, required } = mezzanine(stmt, file, child);
  return {
    kind: 'mezzanine',
    id: nextId(seq, 'mezzanine', stmt.name),
    source: { file, span: stmt.span },
    on: required('on'),
    depth: v.depth ?? 3,
    ...optional('y_offset_b', v.y_offset),
    railStyle: required('railing'),
    ...pick('stair_at', 'support_pillars'),
    nested: items(),
  };
};
export const parseGroupBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorGroupAst => {
  const { child, items } = children(file, seq);
  const { values } = group(stmt, file, child);
  return { id: nextId(seq, 'wall_line', stmt.name), on: values.on ?? ['center'], items: items() };
};
const truss = fields({
  style: profile,
  axis: ({ value, file, owner }: Field) => {
    if (value !== 'x' && value !== 'z')
      return failAst(file, owner, 'axis = x|z', String(value), ['x', 'z']);
    return value;
  },
  bay_spacing: int,
});
export const parseOpenTruss = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst => {
  const { values: v, pick } = truss(stmt, file);
  const axis = v.axis ?? 'x';
  return {
    kind: 'open_truss',
    id: nextId(seq, 'truss', stmt.name),
    source: { file, span: stmt.span },
    ...pick('style'),
    axis,
    ...optional('bay_spacing_b', v.bay_spacing),
  };
};
const coordinate = (f: Field) => {
  const v = int(f);
  if (v < 0 || v > STRUCTURE_COORDINATE_LIMIT)
    failAst(
      f.file,
      f.owner,
      `partition ${f.name} within 0..${STRUCTURE_COORDINATE_LIMIT}`,
      String(v),
    );
  return v;
};
const partition = fields({
  style: profile,
  on: (f: Field) => facing({ ...f, span: f.source!.span }),
  axis: (f: Field) => {
    const span = f.source!.span,
      name = 'axis = x|z';
    return {
      span,
      value: enumField(
        text({ ...f, span, name }),
        ['x', 'z'] as const,
        f.file,
        span,
        name,
        failAst,
      ),
    };
  },
  at: coordinate,
  from: coordinate,
  to: coordinate,
  doorway_at: int,
  doorway_width: int,
  open_ratio: num,
});
export const parsePartition = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorVolumeAst => {
  const { values: v, pick, required } = partition(stmt, file);
  const on = v.on,
    derived = on === 'east' || on === 'west' ? 'z' : 'x';
  const axis = v.axis;
  if (on && axis && axis.value !== derived)
    failAst(file, axis.span, `axis = ${derived} (matching on = ${on})`, axis.value, [derived]);
  const style = required('style'),
    at_pos = v.at ?? 0,
    from = v.from,
    to = v.to;
  if (from !== undefined && to !== undefined && to < from)
    failAst(file, stmt.span, 'partition to >= from', `${from}..${to}`);
  return {
    kind: 'partition',
    id: nextId(seq, 'partition', stmt.name),
    source: { file, span: stmt.span },
    style,
    axis: axis?.value ?? derived,
    at_pos,
    ...optional('span_from', from),
    ...optional('span_to', to),
    ...pick('doorway_at', 'doorway_width', 'open_ratio'),
  };
};
export const MAX_DRAPERY_PANELS = 32;
export const MAX_DRAPERY_PLEATS = 64;
const draperyInt = (max: number) => (f: Field) => {
  const v = int(f);
  if (v < 1 || v > max) failAst(f.file, f.span, `${f.name} within 1..${max}`, String(v));
  return v;
};
const limit = STRUCTURE_COORDINATE_LIMIT * 16;
const draperyVector = (f: Field) => {
  const v = numericVector(f);
  if (v.some((x) => !Number.isFinite(x) || Math.abs(x) > limit))
    failAst(f.file, f.owner, `drapery ${f.name} within -${limit}..${limit}`, `(${v.join(', ')})`);
  return v;
};
const drapery = fields({
  on: (f: Field) => {
    const span = f.source!.span,
      name = DRAPERY_TARGETS.join('|');
    return enumField(text({ ...f, span, name }), DRAPERY_TARGETS, f.file, span, name, failAst);
  },
  from: draperyVector,
  to: draperyVector,
  facing,
  sag: (f: Field) => {
    const v = num(f);
    if (v < 0 || v > limit) failAst(f.file, f.owner, `drapery sag within 0..${limit}`, String(v));
    return v;
  },
  pleats: draperyInt(MAX_DRAPERY_PLEATS),
  tieback: bool,
  split_panels: draperyInt(MAX_DRAPERY_PANELS),
  color: text,
  tile: text,
});
export const parseDrapery = (
  stmt: AshfoxNamedBlock,
  file: string,
  seq: { count: number },
): InteriorDraperyAst => {
  if (!stmt.name) return failAst(file, stmt.span, 'drapery <kind> { ... }', 'drapery');
  const { values: v, pick } = drapery(stmt, file);
  const sag = v.sag,
    from = v.from,
    to = v.to,
    pleats = v.pleats,
    split = v.split_panels;
  return {
    id: nextId(seq, 'drape', null),
    kind: stmt.name,
    source: { file, span: stmt.span },
    on_target: v.on ?? 'windows',
    ...optional('from_16', from),
    ...optional('to_16', to),
    ...pick('facing'),
    ...optional('sag_16', sag),
    ...optional('pleats', pleats),
    ...pick('tieback'),
    ...optional('split_panels', split),
    ...pick('color'),
    ...optional('tile_id', v.tile),
  };
};
